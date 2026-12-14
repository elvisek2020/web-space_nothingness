"""Security regression tests: headers/CSP, input hardening, limits, exposure."""

from __future__ import annotations

import re

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, inspect, select
from sqlalchemy.exc import OperationalError

import app.main as main_module
from app.db import SessionLocal, engine
from app.main import API_MAX_BODY_BYTES, score_limiter
from app.models import Score
from app.security import RateLimiter

VALID = {"name": "Ripley", "score": 100, "level": 1}

SECURITY_HEADERS = {
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "strict-origin-when-cross-origin",
    "cross-origin-opener-policy": "same-origin",
}


def _csp_directives(header: str) -> dict[str, str]:
    directives = {}
    for part in header.split(";"):
        name, _, value = part.strip().partition(" ")
        directives[name] = value
    return directives


# --- Security headers & CSP -------------------------------------------------


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/"),
        ("GET", "/partials/leaderboard"),
        ("GET", "/static/css/game.css"),
        ("GET", "/health"),
        ("GET", "/neexistuje"),
        ("POST", "/api/scores"),
    ],
)
def test_security_headers_on_every_response(client: TestClient, method: str, path: str):
    response = client.request(method, path, json=VALID if method == "POST" else None)
    for name, value in SECURITY_HEADERS.items():
        assert response.headers.get(name) == value, name
    assert "camera=()" in response.headers["permissions-policy"]
    assert "content-security-policy" in response.headers


def test_csp_forbids_inline_and_eval_scripts(client: TestClient):
    csp = _csp_directives(client.get("/").headers["content-security-policy"])
    assert csp["default-src"] == "'self'"
    assert csp["object-src"] == "'none'"
    assert csp["frame-ancestors"] == "'none'"
    assert csp["base-uri"] == "'self'"
    script_src = csp["script-src"]
    assert "'unsafe-inline'" not in script_src
    assert "'unsafe-eval'" not in script_src
    assert "*" not in script_src
    assert "'unsafe-inline'" not in csp["style-src"]


def test_importmap_nonce_matches_csp_and_rotates(client: TestClient):
    nonces = []
    for _ in range(2):
        response = client.get("/")
        match = re.search(r'<script type="importmap" nonce="([^"]+)">', response.text)
        assert match, "importmap must carry the CSP nonce"
        nonce = match.group(1)
        assert len(nonce) >= 16
        assert f"'nonce-{nonce}'" in response.headers["content-security-policy"]
        nonces.append(nonce)
    assert nonces[0] != nonces[1]


def test_only_importmap_is_inline_script(client: TestClient):
    html = client.get("/").text
    scripts = re.findall(r"<script\b([^>]*)>", html)
    inline = [attrs for attrs in scripts if "src=" not in attrs]
    assert len(inline) == 1 and 'type="importmap"' in inline[0]
    assert not re.search(r"\son[a-z]+\s*=", html, re.IGNORECASE), "no inline event handlers"


def test_htmx_eval_and_script_execution_disabled(client: TestClient):
    html = client.get("/").text
    assert '"allowEval":false' in html
    assert '"allowScriptTags":false' in html
    assert '"includeIndicatorStyles":false' in html


def test_no_external_resources_in_shell(client: TestClient):
    html = client.get("/").text
    for url in re.findall(r'(?:src|href)="([^"]+)"', html):
        assert url.startswith(("/", "http://testserver/")), url


# --- Exposure ---------------------------------------------------------------


@pytest.mark.parametrize("path", ["/api/docs", "/openapi.json", "/redoc", "/docs"])
def test_api_docs_hidden_outside_dev_mode(client: TestClient, path: str):
    assert client.get(path).status_code == 404


@pytest.mark.parametrize(
    "path",
    [
        "/static/../main.py",
        "/static/%2e%2e/main.py",
        "/static/..%2fmain.py",
        "/static/%2e%2e/%2e%2e/etc/passwd",
        "/static/../../requirements.txt",
    ],
)
def test_static_path_traversal_blocked(client: TestClient, path: str):
    response = client.get(path)
    assert response.status_code == 404
    assert "LOGGER" not in response.text


def test_errors_do_not_leak_internals(client: TestClient):
    response = client.post(
        "/api/scores",
        content=b'{"name": "x", "score": ',
        headers={"content-type": "application/json"},
    )
    assert response.status_code == 422
    assert "Traceback" not in response.text
    assert "sqlalchemy" not in response.text.lower()


def test_score_endpoint_methods(client: TestClient):
    assert client.get("/api/scores").status_code == 405
    assert client.delete("/api/scores").status_code == 405
    assert client.put("/api/scores", json=VALID).status_code == 405


# --- Health -----------------------------------------------------------------


def test_health_ok(client: TestClient):
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json()["status"] == "ok"


def test_health_reports_database_failure(client: TestClient, monkeypatch: pytest.MonkeyPatch):
    def broken_connect(*_args, **_kwargs):
        raise OperationalError("SELECT 1", {}, Exception("disk I/O error"))

    monkeypatch.setattr(main_module.engine, "connect", broken_connect)
    response = client.get("/health")
    assert response.status_code == 503
    assert response.json() == {"status": "error"}
    assert "disk" not in response.text


# --- Input hardening --------------------------------------------------------


@pytest.mark.parametrize(
    "name",
    [
        "Rip\u202eyelr",  # right-to-left override (spoofed text direction)
        "Rip\u200bley",  # zero-width space
        "Rip\u2066ley",  # bidi isolate
        "Rip\ufeffley",  # BOM / zero-width no-break space
        "Rip\x7fley",  # DEL
        "Rip\x00ley",  # NUL
        "Rip\u2028ley",  # line separator
        "Rip\ue000ley",  # private use area
        "\t\t",
    ],
)
def test_name_rejects_invisible_and_control_characters(post_score, name: str):
    response = post_score({**VALID, "name": name})
    assert response.status_code == 422


@pytest.mark.parametrize("name", ["Řehoř Žluťák", "Ellen Ripley", "Ψ-7", "ニュート", "O'Brien"])
def test_name_accepts_regular_unicode(post_score, name: str):
    response = post_score({**VALID, "name": name})
    assert response.status_code == 201
    assert response.json()["name"] == name


def test_name_is_nfc_normalized(post_score):
    decomposed = "R\u030cekar"  # "Řekar" written with a combining caron
    response = post_score({**VALID, "name": decomposed})
    assert response.status_code == 201
    assert response.json()["name"] == "Řekar"


@pytest.mark.parametrize(
    "payload",
    [
        {**VALID, "score": True},
        {**VALID, "score": "100"},
        {**VALID, "level": True},
        {**VALID, "level": "1"},
        {**VALID, "name": 123},
        {**VALID, "name": ["Ripley"]},
        {**VALID, "score": 10**30},
        {"name": "Ripley", "score": 1},
        {**VALID, "id": 1},
        {**VALID, "created_at": "2020-01-01T00:00:00Z"},
        {**VALID, "victory": "true"},
        {**VALID, "victory": 1},
        {**VALID, "mode": "daily"},
        {**VALID, "run_id": "x" * 22},
        {**VALID, "token": 123},
        {**VALID, "token": "x" * 513},
        {**VALID, "token": ""},
    ],
)
def test_score_payload_is_strictly_typed(post_score, payload: dict):
    assert post_score(payload).status_code == 422


@pytest.mark.parametrize(
    ("content", "content_type"),
    [
        (b"[]", "application/json"),
        (b'"Ripley"', "application/json"),
        (b"null", "application/json"),
        (b"name=Ripley&score=1&level=1", "application/x-www-form-urlencoded"),
        (b"\xff\xfe\x00", "application/json"),
    ],
)
def test_score_rejects_non_object_bodies(client: TestClient, content: bytes, content_type: str):
    response = client.post("/api/scores", content=content, headers={"content-type": content_type})
    assert response.status_code in (400, 422)


def test_sql_injection_payload_is_stored_literally(post_score):
    payload = "x'); DROP TABLE--"
    assert post_score({**VALID, "name": payload}).status_code == 201
    assert "scores" in inspect(engine).get_table_names()
    with SessionLocal() as session:
        assert session.scalar(select(Score.name)) == payload


def test_leaderboard_escapes_attribute_context(client: TestClient, post_score):
    payload = '" onmouseover="x'
    assert post_score({**VALID, "name": payload}).status_code == 201
    html = client.get("/partials/leaderboard").text
    assert 'onmouseover="x' not in html
    assert "&#34; onmouseover=&#34;x" in html


# --- Request size limit -----------------------------------------------------


def test_oversized_body_rejected_by_content_length(client: TestClient):
    body = b'{"name":"' + b"A" * (API_MAX_BODY_BYTES + 10) + b'","score":1,"level":1}'
    response = client.post("/api/scores", content=body, headers={"content-type": "application/json"})
    assert response.status_code == 413
    with SessionLocal() as session:
        assert session.scalar(select(func.count()).select_from(Score)) == 0


def test_oversized_chunked_body_rejected(client: TestClient):
    def chunks():
        yield b'{"name":"'
        for _ in range(10):
            yield b"A" * 512
        yield b'","score":1,"level":1}'

    response = client.post("/api/scores", content=chunks(), headers={"content-type": "application/json"})
    assert response.status_code == 413


def test_invalid_content_length_rejected(client: TestClient):
    response = client.post(
        "/api/scores",
        content=b"{}",
        headers={"content-type": "application/json", "content-length": "abc"},
    )
    assert response.status_code == 400


def test_body_limit_allows_normal_payload_via_chunks(client: TestClient, token):
    run_token = token().encode("ascii")

    def chunks():
        yield b'{"name":"Dallas",'
        yield b'"score":10,"level":2,'
        yield b'"token":"' + run_token + b'"}'

    response = client.post("/api/scores", content=chunks(), headers={"content-type": "application/json"})
    assert response.status_code == 201


# --- Rate limiting ----------------------------------------------------------


def test_score_submissions_are_rate_limited(post_score, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(score_limiter, "limit", 3)
    for _ in range(3):
        assert post_score(VALID).status_code == 201
    response = post_score(VALID)
    assert response.status_code == 429
    assert int(response.headers["retry-after"]) >= 1
    with SessionLocal() as session:
        assert session.scalar(select(func.count()).select_from(Score)) == 3


def test_invalid_payloads_do_not_consume_rate_limit(post_score, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(score_limiter, "limit", 2)
    for _ in range(5):
        assert post_score({**VALID, "level": 99}).status_code == 422
    assert post_score(VALID).status_code == 201


class FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def test_rate_limiter_window_expires():
    clock = FakeClock()
    limiter = RateLimiter(limit=2, window_seconds=60, clock=clock)
    assert limiter.hit("a") is None
    assert limiter.hit("a") is None
    assert limiter.hit("a") == pytest.approx(60)
    clock.now += 30
    assert limiter.hit("a") == pytest.approx(30)
    clock.now += 30.01
    assert limiter.hit("a") is None


def test_rate_limiter_keys_are_independent():
    limiter = RateLimiter(limit=1, window_seconds=60, clock=FakeClock())
    assert limiter.hit("10.0.0.1") is None
    assert limiter.hit("10.0.0.1") is not None
    assert limiter.hit("10.0.0.2") is None


def test_rate_limiter_memory_is_bounded():
    clock = FakeClock()
    limiter = RateLimiter(limit=5, window_seconds=60, clock=clock, max_keys=100)
    for index in range(1000):
        limiter.hit(f"ip-{index}")
    assert len(limiter._hits) <= 100


# --- Test API gating --------------------------------------------------------


def test_test_api_is_not_offered_by_default(client: TestClient):
    html = client.get("/?test=1").text
    assert "data-test-api" not in html


def test_test_api_marker_only_when_enabled(client: TestClient, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(main_module, "TEST_API_ENABLED", True)
    assert 'data-test-api="1"' in client.get("/").text


def test_frontend_requires_server_marker_for_test_mode():
    source = (main_module.STATIC_DIR / "js" / "main.js").read_text(encoding="utf-8")
    assert 'document.body.dataset.testApi === "1"' in source
