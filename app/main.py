"""FastAPI entry point for Vetřelčí stanice."""

from __future__ import annotations

import json
import logging
import math
import os
import re
import secrets
import time
import unicodedata
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone, tzinfo
from pathlib import Path
from typing import Annotated, Any, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import Depends, FastAPI, HTTPException, Request, status
from fastapi.exception_handlers import http_exception_handler
from fastapi.responses import HTMLResponse, JSONResponse, PlainTextResponse, Response
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import and_, func, or_, select, text
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.types import Scope

from .db import DB_PATH, Base, engine, get_db, migrate_schema
from .models import Score
from .security import (
    BodySizeLimitMiddleware,
    RateLimiter,
    SecurityHeadersMiddleware,
    load_run_secret,
    security_headers,
    sign_run_token,
    verify_run_token,
)

LOGGER = logging.getLogger(__name__)
BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
VERSION_JSON = STATIC_DIR / "version.json"
APP_NAME = os.getenv("APP_NAME", "Vetřelčí stanice")


class NoCacheStaticFiles(StaticFiles):
    """Serve static assets with revalidation so deploys never mix ES module versions."""

    async def get_response(self, path: str, scope: Scope) -> Response:
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-cache"
        return response


def _env_int(name: str, default: int, minimum: int = 1) -> int:
    try:
        value = int(os.getenv(name, str(default)))
    except ValueError:
        LOGGER.warning("Invalid %s value; using %s", name, default)
        return default
    return value if value >= minimum else default


def _positive_env_int(name: str, default: int) -> int:
    return _env_int(name, default, minimum=1)


def _env_float(name: str, default: float) -> float:
    try:
        value = float(os.getenv(name, str(default)))
    except ValueError:
        LOGGER.warning("Invalid %s value; using %s", name, default)
        return default
    if not math.isfinite(value) or value <= 0:
        LOGGER.warning("Invalid %s value; using %s", name, default)
        return default
    return value


def _env_bool(name: str, default: bool = False) -> bool:
    return os.getenv(name, str(default)).strip().lower() in {"1", "true", "yes", "on"}


LEVEL_COUNT = 9
GAME_MODES = ("classic", "daily")
SCORE_MAX = _positive_env_int("SCORE_MAX", 1_000_000)
# Score submissions per client IP per minute (one game run takes minutes).
SCORE_RATE_LIMIT = _positive_env_int("SCORE_RATE_LIMIT", 10)
# New runs per client IP per minute (a run is started on every "play" click).
RUN_RATE_LIMIT = _positive_env_int("RUN_RATE_LIMIT", 30)
# A run token is accepted for this long after it was issued.
RUN_TOKEN_TTL_SECONDS = 6 * 60 * 60

# --- Plausibility limits ------------------------------------------------------
# The defaults are mirrored in app/static/js/config/limits.js and recomputed from the
# game configuration by app/static/js/score-ceiling.js (v7 station: kills, environment
# bonuses, combo, survivors and sector bonuses of every sector, x safety factor 1.5).
# tests/unit/score-ceiling.test.js and tests/test_runs.py::test_limits_match_frontend
# fail when the three drift apart.
#
# Fastest believable pace through one sector. Clearing a v7 sector means killing
# every enemy including the boss; the shortest route start -> boss is >= 120 m
# (17 s of pure running at 7.2 m/s), so 30 s is still far below a real run.
# 0 disables the check (e2e tests that skip sectors through the test API).
MIN_SECONDS_PER_SECTOR = _env_int("MIN_SECONDS_PER_SECTOR", 30, minimum=0)
# Cumulative score ceiling of a run that reached sector N (index N - 1). Each entry is the
# sum of the per-sector ceilings of sectors 1..N computed from the game configuration by
# score-ceiling.js#runCeilingByLevel (honest maximum of every sector x safety factor 1.5),
# rounded up to 1000. A run that died in sector 1 can no longer claim the points of the
# worst sector (the old flat rule allowed 17 000 x reached sector).
#   per-sector ceilings: S1 3969, S2 5521.5, S3 5631.75, S4 6762.75, S5 7233,
#   S6 9203.25, S7 10907.25, S8 12297.75, S9 16017.75 (S9: 65 enemies incl. the queen,
#   environment bonus per enemy, combo x2, rounding, no-damage 250 x 9, exploration
#   100 + terminal 150 = 10678.5 x 1.5)
SCORE_CEILING_BY_LEVEL: tuple[int, ...] = (
    4_000,
    10_000,
    16_000,
    22_000,
    30_000,
    39_000,
    50_000,
    62_000,
    78_000,
)
# Optional global multiplier of the table (operators can loosen it after a balance change
# without a deploy); 1 = the computed table.
SCORE_CEILING_SCALE = _env_float("SCORE_CEILING_SCALE", 1.0)
if os.getenv("SCORE_PER_SECTOR_MAX"):
    LOGGER.warning("SCORE_PER_SECTOR_MAX is no longer used; the ceiling follows SCORE_CEILING_BY_LEVEL")
# Victory extra: self-destruct escape time bonus 60 s * 10 = 600, x combo 2,
# x safety 1.5 = 1800 -> rounded up to 2000.
VICTORY_BONUS_MAX = _env_int("VICTORY_BONUS_MAX", 2_000, minimum=0)
# A sector-1 run above this score must be at least MIN_SECONDS_PER_SECTOR old: 500 points
# need dozens of kills, which nobody manages within the first half minute of a run.
EARLY_SCORE_THRESHOLD = 500

# The score payload is tiny; anything bigger is abuse.
API_MAX_BODY_BYTES = 1024
# OpenAPI docs only for local development; production exposes no schema.
DEV_MODE = _env_bool("DEV_MODE")
# window.__game (godmode, level skip) for Playwright only; never in production.
TEST_API_ENABLED = _env_bool("ENABLE_TEST_API")

score_limiter = RateLimiter(limit=SCORE_RATE_LIMIT, window_seconds=60)
run_limiter = RateLimiter(limit=RUN_RATE_LIMIT, window_seconds=60)
run_token_secret: bytes = load_run_secret(
    os.getenv("RUN_TOKEN_SECRET"), DB_PATH.parent / ".run-secret"
)

INVALID_RUN_MESSAGE = "Neplatný záznam běhu."
EXPIRED_RUN_MESSAGE = "Záznam běhu vypršel."
IMPLAUSIBLE_MESSAGE = "Skóre neodpovídá průběhu hry."
ZERO_SCORE_MESSAGE = "Bez bodů se záznam do žebříčku neukládá."
DUPLICATE_RUN_MESSAGE = "Tento běh už je uložený."
SERVER_ERROR_MESSAGE = "Na stanici došlo k poruše. Zkus to prosím znovu."

# Control, format (bidi overrides, zero-width), surrogate, private-use, unassigned
# and line/paragraph separators would let names spoof or break the leaderboard.
_FORBIDDEN_NAME_CATEGORIES = {"Cc", "Cf", "Cs", "Co", "Cn", "Zl", "Zp"}
_RUN_ID_PATTERN = re.compile(r"[A-Za-z0-9_-]{22}")
_DAY_PATTERN = re.compile(r"\d{4}-\d{2}-\d{2}")


def _now() -> float:
    """Unix time; a module-level seam so tests can move the clock."""
    return time.time()


try:
    PRAGUE_TZ: tzinfo | None = ZoneInfo("Europe/Prague")
except ZoneInfoNotFoundError:  # pragma: no cover - depends on the image's tz database
    LOGGER.warning("Time zone database missing; using built-in CET/CEST rules")
    PRAGUE_TZ = None


def _last_sunday_utc(year: int, month: int) -> datetime:
    """01:00 UTC on the last Sunday of ``month`` (EU daylight saving switch)."""
    last_day = datetime(year, month + 1, 1, 1, tzinfo=timezone.utc) - timedelta(days=1)
    return last_day - timedelta(days=(last_day.weekday() + 1) % 7)


def _prague_date(timestamp: float) -> date:
    if PRAGUE_TZ is not None:
        return datetime.fromtimestamp(timestamp, PRAGUE_TZ).date()
    moment = datetime.fromtimestamp(timestamp, timezone.utc)
    summer = _last_sunday_utc(moment.year, 3) <= moment < _last_sunday_utc(moment.year, 10)
    return (moment + timedelta(hours=2 if summer else 1)).date()


def _today() -> date:
    return _prague_date(_now())


def _load_version() -> str:
    try:
        data = json.loads(VERSION_JSON.read_text(encoding="utf-8"))
        version = data.get("version")
        return str(version) if version else ""
    except (OSError, json.JSONDecodeError, TypeError, AttributeError):
        LOGGER.warning("Could not load application version from %s", VERSION_JSON)
        return ""


def format_int(value: Any) -> str:
    """Czech thousands grouping with a narrow no-break space: 12345 -> '12 345'."""
    try:
        number = int(value)
    except (TypeError, ValueError):
        return str(value)
    return f"{number:,}".replace(",", " ")


def format_czech_date(value: date) -> str:
    return f"{value.day}. {value.month}. {value.year}"


APP_VERSION = _load_version()
templates = Jinja2Templates(directory=BASE_DIR / "templates")
templates.env.globals.update(app_name=APP_NAME, app_version=APP_VERSION)
templates.env.filters["fmt_int"] = format_int


class RunCreate(BaseModel):
    """Strict payload for starting a run."""

    model_config = ConfigDict(extra="forbid")

    mode: Literal["classic", "daily"]


class RunCreated(BaseModel):
    token: str
    mode: str
    day: str | None
    seed: int | None


class ScoreCreate(BaseModel):
    """Strict public payload accepted by the score endpoint."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    name: str = Field(min_length=1, max_length=20, strict=True)
    score: int = Field(ge=0, strict=True)
    level: int = Field(ge=1, le=LEVEL_COUNT, strict=True)
    victory: bool = Field(default=False, strict=True)
    token: str = Field(min_length=1, max_length=512, strict=True)

    @field_validator("score")
    @classmethod
    def validate_score(cls, value: int) -> int:
        # Runs without points are never stored (same rule as game/scoring.js): they would
        # only push real results out of the top 10.
        if value == 0:
            raise ValueError(ZERO_SCORE_MESSAGE)
        return value

    @field_validator("name")
    @classmethod
    def validate_name(cls, value: str) -> str:
        value = unicodedata.normalize("NFC", value).strip()
        if not value:
            raise ValueError("Jméno nesmí být prázdné.")
        if any(unicodedata.category(character) in _FORBIDDEN_NAME_CATEGORIES for character in value):
            raise ValueError("Jméno obsahuje nepovolené řídicí znaky.")
        return value


class ScoreCreated(BaseModel):
    id: int
    name: str
    score: int
    level: int
    victory: bool
    mode: str
    day: str | None
    rank: int


@dataclass(frozen=True)
class RunClaims:
    run_id: str
    mode: str
    day: str | None
    issued_at: int


def _valid_day(value: object) -> bool:
    if not isinstance(value, str) or not _DAY_PATTERN.fullmatch(value):
        return False
    try:
        date.fromisoformat(value)
    except ValueError:
        return False
    return True


def _parse_claims(raw: dict[str, Any] | None) -> RunClaims | None:
    if raw is None or raw.get("v") != 1:
        return None
    run_id, mode, day, issued_at = raw.get("rid"), raw.get("m"), raw.get("d"), raw.get("iat")
    if not isinstance(run_id, str) or not _RUN_ID_PATTERN.fullmatch(run_id):
        return None
    if type(issued_at) is not int:
        return None
    if not ((mode == "classic" and day is None) or (mode == "daily" and _valid_day(day))):
        return None
    return RunClaims(run_id=run_id, mode=mode, day=day, issued_at=issued_at)


def _unprocessable(detail: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail=detail)


def _too_many_requests(retry_after: float, detail: str) -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_429_TOO_MANY_REQUESTS,
        detail=detail,
        headers={"Retry-After": str(max(1, math.ceil(retry_after)))},
    )


def _client_key(request: Request) -> str:
    return request.client.host if request.client else "unknown"


def _verify_run(token: str, now: float) -> RunClaims:
    claims = _parse_claims(verify_run_token(run_token_secret, token))
    if claims is None:
        raise _unprocessable(INVALID_RUN_MESSAGE)
    if now - claims.issued_at > RUN_TOKEN_TTL_SECONDS:
        raise _unprocessable(EXPIRED_RUN_MESSAGE)
    if claims.mode == "daily":
        today = _prague_date(now)
        if claims.day not in {today.isoformat(), (today - timedelta(days=1)).isoformat()}:
            raise _unprocessable(EXPIRED_RUN_MESSAGE)
    return claims


def score_ceiling(level: int, victory: bool) -> int:
    """Highest plausible score of a run that reached ``level`` (1-based)."""
    base = SCORE_CEILING_BY_LEVEL[level - 1]
    return math.ceil(base * SCORE_CEILING_SCALE) + (VICTORY_BONUS_MAX if victory else 0)


def _check_plausibility(payload: ScoreCreate, claims: RunClaims, now: float) -> None:
    elapsed = now - claims.issued_at
    required = MIN_SECONDS_PER_SECTOR * (payload.level - 1)
    if payload.level == 1 and payload.score > EARLY_SCORE_THRESHOLD:
        required = MIN_SECONDS_PER_SECTOR
    if (
        (payload.victory and payload.level != LEVEL_COUNT)
        or elapsed < required
        or payload.score > score_ceiling(payload.level, payload.victory)
    ):
        raise _unprocessable(IMPLAUSIBLE_MESSAGE)


def _board_filter(mode: str, day: str | None) -> tuple[Any, ...]:
    if mode == "daily":
        return (Score.mode == "daily", Score.day == day)
    return (Score.mode == "classic",)


def _top_scores(db: Session, mode: str, day: str | None) -> list[Score]:
    query = (
        select(Score)
        .where(*_board_filter(mode, day))
        .order_by(Score.score.desc(), Score.created_at.asc(), Score.id.asc())
        .limit(10)
    )
    return list(db.scalars(query))


def _rank_of(db: Session, score: Score) -> int:
    ahead = or_(
        Score.score > score.score,
        and_(
            Score.score == score.score,
            or_(
                Score.created_at < score.created_at,
                and_(Score.created_at == score.created_at, Score.id < score.id),
            ),
        ),
    )
    query = select(func.count()).select_from(Score).where(*_board_filter(score.mode, score.day), ahead)
    return int(db.scalar(query) or 0) + 1


# --- Error pages --------------------------------------------------------------

_ERROR_TEXTS: dict[int, tuple[str, str]] = {
    400: ("Neplatný požadavek", "Tomuhle požadavku stanice nerozumí."),
    403: ("Přístup odepřen", "Do této části stanice nemáš přístup."),
    404: ("Stránka nenalezena", "Tahle část stanice neexistuje."),
    405: ("Nepovolená akce", "Tuhle akci tady nelze provést."),
    413: ("Příliš velký požadavek", "Požadavek je příliš velký."),
    429: ("Příliš mnoho požadavků", "Stanice nestíhá. Zkus to prosím za chvíli."),
}
_CLIENT_ERROR_TEXT = ("Chyba požadavku", "Požadavek se nepodařilo zpracovat.")
_SERVER_ERROR_TEXT = ("Porucha stanice", SERVER_ERROR_MESSAGE)


def _is_api_path(path: str) -> bool:
    return path == "/api" or path.startswith("/api/")


def _error_response(
    request: Request, status_code: int, headers: dict[str, str] | None = None
) -> Response:
    if status_code >= 500:
        title, message = _SERVER_ERROR_TEXT
    else:
        title, message = _ERROR_TEXTS.get(status_code, _CLIENT_ERROR_TEXT)
    if request.headers.get("hx-request"):
        return PlainTextResponse(message, status_code=status_code, headers=headers)
    try:
        return templates.TemplateResponse(
            request=request,
            name="error.html",
            context={"title": title, "message": message, "status_code": status_code},
            status_code=status_code,
            headers=headers,
        )
    except Exception:  # error reporting must never fail because of the template
        LOGGER.exception("Rendering the error page failed")
        return PlainTextResponse(message, status_code=status_code, headers=headers)


async def _http_error_handler(request: Request, exc: StarletteHTTPException) -> Response:
    if _is_api_path(request.url.path):
        return await http_exception_handler(request, exc)
    return _error_response(request, exc.status_code, exc.headers)


async def _server_error_handler(request: Request, _exc: Exception) -> Response:
    # Runs in ServerErrorMiddleware, outside SecurityHeadersMiddleware: add headers here.
    headers = {
        name.decode("latin-1"): value.decode("latin-1")
        for name, value in security_headers(secrets.token_urlsafe(16))
    }
    if _is_api_path(request.url.path):
        return JSONResponse(
            {"detail": SERVER_ERROR_MESSAGE},
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            headers=headers,
        )
    return _error_response(request, status.HTTP_500_INTERNAL_SERVER_ERROR, headers)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    Base.metadata.create_all(bind=engine)
    migrate_schema(engine)
    yield


app = FastAPI(
    title=APP_NAME,
    docs_url="/api/docs" if DEV_MODE else None,
    openapi_url="/openapi.json" if DEV_MODE else None,
    redoc_url=None,
    lifespan=lifespan,
    exception_handlers={
        StarletteHTTPException: _http_error_handler,
        Exception: _server_error_handler,
    },
)
app.add_middleware(BodySizeLimitMiddleware, max_bytes=API_MAX_BODY_BYTES)
app.add_middleware(SecurityHeadersMiddleware)
app.mount("/static", NoCacheStaticFiles(directory=STATIC_DIR), name="static")


@app.get("/", response_class=HTMLResponse)
def index(request: Request) -> HTMLResponse:
    return templates.TemplateResponse(
        request=request,
        name="index.html",
        context={"app_name": APP_NAME, "test_api_enabled": TEST_API_ENABLED},
    )


@app.get("/health")
def health() -> JSONResponse:
    """Container healthcheck: the app answers and the database is reachable."""
    try:
        with engine.connect() as connection:
            connection.execute(text("SELECT 1"))
    except SQLAlchemyError:
        LOGGER.exception("Health check failed: database unavailable")
        return JSONResponse({"status": "error"}, status_code=status.HTTP_503_SERVICE_UNAVAILABLE)
    return JSONResponse({"status": "ok", "version": APP_VERSION})


@app.get("/partials/leaderboard", response_class=HTMLResponse)
def leaderboard(
    request: Request,
    db: Annotated[Session, Depends(get_db)],
    mode: str = "classic",
    highlight: str | None = None,
) -> HTMLResponse:
    # Lenient parsing: a partial must render even for hand-edited query strings.
    board = mode if mode in GAME_MODES else "classic"
    highlight_id = (
        int(highlight)
        if highlight and highlight.isascii() and highlight.isdigit() and len(highlight) <= 18
        else None
    )
    today = _today()
    day = today.isoformat() if board == "daily" else None
    heading = (
        f"Denní mise · {format_czech_date(today)}" if board == "daily" else "Celkový žebříček"
    )
    empty_text = (
        "Dnešní denní mise zatím nemá záznam."
        if board == "daily"
        else "Zatím žádné záznamy. Stanice čeká na prvního přeživšího."
    )
    return templates.TemplateResponse(
        request=request,
        name="partials/leaderboard.html",
        context={
            "scores": _top_scores(db, board, day),
            "mode": board,
            "heading": heading,
            "empty_text": empty_text,
            "highlight": highlight_id,
        },
    )


@app.post(
    "/api/runs",
    response_model=RunCreated,
    status_code=status.HTTP_201_CREATED,
)
def create_run(payload: RunCreate, request: Request) -> RunCreated:
    retry_after = run_limiter.hit(_client_key(request))
    if retry_after is not None:
        raise _too_many_requests(retry_after, "Příliš mnoho nových běhů najednou. Zkus to za chvíli.")
    now = _now()
    day = _prague_date(now).isoformat() if payload.mode == "daily" else None
    claims = {
        "v": 1,
        "rid": secrets.token_urlsafe(16),
        "m": payload.mode,
        "d": day,
        "iat": int(now),
    }
    return RunCreated(
        token=sign_run_token(run_token_secret, claims),
        mode=payload.mode,
        day=day,
        seed=int(day.replace("-", "")) if day else None,
    )


@app.post(
    "/api/scores",
    response_model=ScoreCreated,
    status_code=status.HTTP_201_CREATED,
)
def create_score(
    payload: ScoreCreate,
    request: Request,
    db: Annotated[Session, Depends(get_db)],
) -> ScoreCreated:
    retry_after = score_limiter.hit(_client_key(request))
    if retry_after is not None:
        raise _too_many_requests(retry_after, "Příliš mnoho záznamů najednou. Zkus to za chvíli.")
    if payload.score > SCORE_MAX:
        raise _unprocessable(f"Skóre překračuje povolený limit {SCORE_MAX}.")

    now = _now()
    claims = _verify_run(payload.token, now)
    _check_plausibility(payload, claims, now)

    duplicate = HTTPException(status_code=status.HTTP_409_CONFLICT, detail=DUPLICATE_RUN_MESSAGE)
    score = Score(
        name=payload.name,
        score=payload.score,
        level=payload.level,
        victory=payload.victory,
        mode=claims.mode,
        day=claims.day,
        run_id=claims.run_id,
    )
    try:
        if db.scalar(select(Score.id).where(Score.run_id == claims.run_id)) is not None:
            raise duplicate
        db.add(score)
        db.commit()
        db.refresh(score)
        rank = _rank_of(db, score)
    except IntegrityError as exc:  # concurrent submission of the same run
        db.rollback()
        raise duplicate from exc
    except SQLAlchemyError as exc:
        db.rollback()
        LOGGER.exception("Failed to persist score")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Výsledek se nyní nepodařilo uložit.",
        ) from exc
    return ScoreCreated(
        id=score.id,
        name=score.name,
        score=score.score,
        level=score.level,
        victory=score.victory,
        mode=score.mode,
        day=score.day,
        rank=rank,
    )
