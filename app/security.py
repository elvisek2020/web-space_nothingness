"""HTTP hardening: security headers with CSP nonce, request body limit, rate limiting,
signed run tokens."""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import logging
import os
import secrets
import threading
import time
from collections import deque
from collections.abc import Callable
from pathlib import Path
from typing import Any

from starlette.types import ASGIApp, Message, Receive, Scope, Send

LOGGER = logging.getLogger(__name__)
# HMAC keys shorter than this are rejected (an explicit env secret must be strong).
RUN_SECRET_MIN_LENGTH = 32

# Pointer lock and fullscreen stay allowed; hardware/sensitive APIs are off.
PERMISSIONS_POLICY = (
    "camera=(), microphone=(), geolocation=(), payment=(), usb=(), "
    "serial=(), bluetooth=(), magnetometer=(), gyroscope=(), accelerometer=()"
)


def build_csp(nonce: str) -> str:
    """CSP for the game shell: only same-origin assets, inline importmap via nonce."""
    return "; ".join(
        (
            "default-src 'self'",
            f"script-src 'self' 'nonce-{nonce}'",
            "style-src 'self'",
            "img-src 'self' data: blob:",
            "connect-src 'self'",
            "font-src 'self'",
            "media-src 'self'",
            "object-src 'none'",
            "base-uri 'self'",
            "form-action 'self'",
            "frame-ancestors 'none'",
        )
    )


def security_headers(nonce: str) -> list[tuple[bytes, bytes]]:
    """Raw ASGI header pairs sent with every response."""
    return [
        (b"content-security-policy", build_csp(nonce).encode("latin-1")),
        (b"x-content-type-options", b"nosniff"),
        (b"x-frame-options", b"DENY"),
        (b"referrer-policy", b"strict-origin-when-cross-origin"),
        (b"permissions-policy", PERMISSIONS_POLICY.encode("latin-1")),
        (b"cross-origin-opener-policy", b"same-origin"),
    ]


class SecurityHeadersMiddleware:
    """Add security headers to every HTTP response and expose a per-request CSP nonce.

    The nonce is stored in ``request.state.csp_nonce`` so templates can mark the
    inline importmap as trusted without allowing ``'unsafe-inline'``.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        nonce = secrets.token_urlsafe(16)
        scope.setdefault("state", {})["csp_nonce"] = nonce
        extra_headers = security_headers(nonce)

        async def send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                existing = {name.lower() for name, _ in message.get("headers", [])}
                headers = list(message.get("headers", []))
                headers.extend(item for item in extra_headers if item[0] not in existing)
                message["headers"] = headers
            await send(message)

        await self.app(scope, receive, send_with_headers)


class BodySizeLimitMiddleware:
    """Reject API request bodies larger than ``max_bytes`` before the app parses them.

    Works for both ``Content-Length`` and chunked uploads: the body is buffered up
    to the limit and replayed to the application.
    """

    def __init__(self, app: ASGIApp, max_bytes: int, path_prefix: str = "/api/") -> None:
        self.app = app
        self.max_bytes = max_bytes
        self.path_prefix = path_prefix

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or not scope["path"].startswith(self.path_prefix):
            await self.app(scope, receive, send)
            return

        for name, value in scope.get("headers", []):
            if name.lower() == b"content-length":
                try:
                    declared = int(value)
                except ValueError:
                    await _send_json(send, 400, {"detail": "Neplatná hlavička Content-Length."})
                    return
                if declared > self.max_bytes:
                    await _send_too_large(send)
                    return

        chunks: list[bytes] = []
        size = 0
        more_body = True
        while more_body:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            chunk = message.get("body", b"")
            size += len(chunk)
            if size > self.max_bytes:
                await _send_too_large(send)
                return
            chunks.append(chunk)
            more_body = message.get("more_body", False)

        body = b"".join(chunks)
        replayed = False

        async def replay() -> Message:
            nonlocal replayed
            if not replayed:
                replayed = True
                return {"type": "http.request", "body": body, "more_body": False}
            return await receive()

        await self.app(scope, replay, send)


async def _send_json(send: Send, status: int, payload: dict, headers: list | None = None) -> None:
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    await send(
        {
            "type": "http.response.start",
            "status": status,
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(body)).encode("latin-1")),
                *(headers or []),
            ],
        }
    )
    await send({"type": "http.response.body", "body": body})


async def _send_too_large(send: Send) -> None:
    await _send_json(send, 413, {"detail": "Požadavek je příliš velký."})


class RateLimiter:
    """Thread-safe in-memory sliding window limiter (per process, per client key)."""

    def __init__(
        self,
        limit: int,
        window_seconds: float,
        clock: Callable[[], float] = time.monotonic,
        max_keys: int = 10_000,
    ) -> None:
        self.limit = limit
        self.window_seconds = window_seconds
        self.clock = clock
        self.max_keys = max_keys
        self._hits: dict[str, deque[float]] = {}
        self._lock = threading.Lock()

    def hit(self, key: str) -> float | None:
        """Record one hit. Return ``None`` when allowed, else seconds until retry."""
        now = self.clock()
        cutoff = now - self.window_seconds
        with self._lock:
            if len(self._hits) >= self.max_keys and key not in self._hits:
                self._prune(cutoff)
            hits = self._hits.setdefault(key, deque())
            while hits and hits[0] <= cutoff:
                hits.popleft()
            if len(hits) >= self.limit:
                return max(0.0, hits[0] + self.window_seconds - now)
            hits.append(now)
            return None

    def reset(self) -> None:
        with self._lock:
            self._hits.clear()

    def _prune(self, cutoff: float) -> None:
        for key in [k for k, v in self._hits.items() if not v or v[-1] <= cutoff]:
            del self._hits[key]
        if len(self._hits) >= self.max_keys:
            # Memory guard under key flooding: forget everything rather than grow.
            self._hits.clear()


# --- Signed run tokens -------------------------------------------------------


def _b64encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64decode(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def _signature(secret: bytes, body: bytes) -> bytes:
    return _b64encode(hmac.new(secret, body, hashlib.sha256).digest()).encode("ascii")


def sign_run_token(secret: bytes, claims: dict[str, Any]) -> str:
    """Encode ``claims`` as ``<base64url JSON>.<base64url HMAC-SHA256>``."""
    body = _b64encode(json.dumps(claims, separators=(",", ":"), sort_keys=True).encode("utf-8"))
    return f"{body}.{_signature(secret, body.encode('ascii')).decode('ascii')}"


def verify_run_token(secret: bytes, token: str) -> dict[str, Any] | None:
    """Return the claims of an authentic token, ``None`` for anything else. Never raises."""
    body, separator, signature = token.partition(".")
    if not separator or not body or not signature:
        return None
    try:
        body_bytes = body.encode("ascii")
        signature_bytes = signature.encode("ascii")
    except UnicodeEncodeError:
        return None
    # Comparing the canonical encoded form also rejects alternative base64 spellings.
    if not hmac.compare_digest(_signature(secret, body_bytes), signature_bytes):
        return None
    try:
        claims = json.loads(_b64decode(body))
    except (ValueError, binascii.Error):
        return None
    return claims if isinstance(claims, dict) else None


def load_run_secret(env_value: str | None, secret_path: Path) -> bytes:
    """Return the HMAC key for run tokens.

    An explicit ``RUN_TOKEN_SECRET`` wins when it is long enough. Otherwise a random
    secret is persisted next to the database (mode 0600) so issued tokens survive
    restarts and are shared by all workers. If the file cannot be used, an ephemeral
    in-memory secret keeps the game working (tokens then die with the process).
    """
    value = (env_value or "").strip()
    if value:
        if len(value) >= RUN_SECRET_MIN_LENGTH:
            return value.encode("utf-8")
        LOGGER.warning(
            "RUN_TOKEN_SECRET is shorter than %d characters; ignoring it", RUN_SECRET_MIN_LENGTH
        )
    try:
        existing = _read_secret_file(secret_path)
        return existing if existing is not None else _persist_new_secret(secret_path)
    except OSError:
        LOGGER.warning(
            "Cannot use run token secret file %s; using an ephemeral secret", secret_path,
            exc_info=True,
        )
        return secrets.token_urlsafe(48).encode("ascii")


def _read_secret_file(path: Path) -> bytes | None:
    try:
        value = path.read_bytes().strip()
    except FileNotFoundError:
        return None
    return value if len(value) >= RUN_SECRET_MIN_LENGTH else None


def _persist_new_secret(path: Path) -> bytes:
    value = secrets.token_urlsafe(48).encode("ascii")
    temporary = path.with_name(f".{path.name}.{secrets.token_hex(6)}.tmp")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(value)
            handle.flush()
            os.fsync(handle.fileno())
        try:
            # Atomic create-if-missing with complete content: concurrently starting
            # workers never see a half-written secret and all end up with one key.
            os.link(temporary, path)
            return value
        except FileExistsError:
            existing = _read_secret_file(path)
            if existing is not None:
                return existing
            # Present but unusable (e.g. truncated): take it over below.
        except OSError:
            pass  # filesystem without hard links
        os.replace(temporary, path)
        return value
    finally:
        temporary.unlink(missing_ok=True)
