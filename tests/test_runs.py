"""Run tokens: issuing, signature, expiry, single use, plausibility, daily days, rank."""

from __future__ import annotations

import logging
import os
import re
import stat
from datetime import datetime, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select

import app.main as main_module
from app.db import SessionLocal
from app.main import (
    DUPLICATE_RUN_MESSAGE,
    EXPIRED_RUN_MESSAGE,
    IMPLAUSIBLE_MESSAGE,
    INVALID_RUN_MESSAGE,
    RUN_TOKEN_TTL_SECONDS,
    run_limiter,
)
from app.models import Score
from app.security import _b64encode, _signature, load_run_secret, sign_run_token, verify_run_token

from conftest import FROZEN_NOW, RUN_AGE_SECONDS

VALID = {"name": "Ripley", "score": 100, "level": 1}


def _utc(*args: int) -> float:
    return datetime(*args, tzinfo=timezone.utc).timestamp()


def _signed(claims: dict) -> str:
    return sign_run_token(main_module.run_token_secret, claims)


def _claims(**overrides) -> dict:
    claims = {"v": 1, "rid": "A" * 22, "m": "classic", "d": None, "iat": int(FROZEN_NOW) - 600}
    claims.update(overrides)
    return claims


def _count() -> int:
    with SessionLocal() as session:
        return session.scalar(select(func.count()).select_from(Score))


# --- POST /api/runs -----------------------------------------------------------


def test_classic_run_shape(client: TestClient):
    response = client.post("/api/runs", json={"mode": "classic"})
    assert response.status_code == 201
    data = response.json()
    assert set(data) == {"token", "mode", "day", "seed"}
    assert data["mode"] == "classic"
    assert data["day"] is None
    assert data["seed"] is None
    assert 0 < len(data["token"]) <= 512


def test_daily_run_uses_prague_day_and_seed(client: TestClient, clock):
    data = client.post("/api/runs", json={"mode": "daily"}).json()
    assert data == {"token": data["token"], "mode": "daily", "day": "2026-12-14", "seed": 20261214}


@pytest.mark.parametrize(
    ("now", "day"),
    [
        (_utc(2026, 12, 14, 22, 59), "2026-12-14"),  # 23:59 CET
        (_utc(2026, 12, 14, 23, 0), "2026-12-15"),  # 00:00 CET
        (_utc(2026, 7, 1, 21, 59), "2026-07-01"),  # 23:59 CEST
        (_utc(2026, 7, 1, 22, 0), "2026-07-02"),  # 00:00 CEST
    ],
)
def test_daily_day_switches_at_prague_midnight(client: TestClient, clock, now: float, day: str):
    clock.now = now
    data = client.post("/api/runs", json={"mode": "daily"}).json()
    assert data["day"] == day
    assert data["seed"] == int(day.replace("-", ""))


def test_prague_date_fallback_matches_tz_database(monkeypatch: pytest.MonkeyPatch):
    reference = main_module.PRAGUE_TZ
    assert reference is not None
    timestamps = [
        _utc(2026, 3, 28, 22, 30),
        _utc(2026, 3, 29, 0, 59),  # just before the spring switch (01:00 UTC)
        _utc(2026, 3, 29, 1, 0),
        _utc(2026, 3, 29, 22, 30),
        _utc(2026, 10, 24, 22, 30),
        _utc(2026, 10, 25, 0, 59),
        _utc(2026, 10, 25, 23, 0),  # 00:00 CET after the autumn switch
        _utc(2027, 3, 27, 23, 30),
        _utc(2026, 12, 31, 23, 0),
    ]
    expected = [datetime.fromtimestamp(ts, reference).date() for ts in timestamps]
    monkeypatch.setattr(main_module, "PRAGUE_TZ", None)
    assert [main_module._prague_date(ts) for ts in timestamps] == expected


@pytest.mark.parametrize(
    "payload",
    [{}, {"mode": "hard"}, {"mode": "Classic"}, {"mode": 1}, {"mode": None}, {"mode": "classic", "seed": 1}],
)
def test_run_payload_is_strict(client: TestClient, payload: dict):
    assert client.post("/api/runs", json=payload).status_code == 422


def test_run_endpoint_methods(client: TestClient):
    assert client.get("/api/runs").status_code == 405


def test_runs_are_rate_limited_separately(
    client: TestClient, post_score, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(run_limiter, "limit", 2)
    run_token = client.post("/api/runs", json={"mode": "classic"}).json()["token"]
    assert client.post("/api/runs", json={"mode": "daily"}).status_code == 201
    response = client.post("/api/runs", json={"mode": "classic"})
    assert response.status_code == 429
    assert int(response.headers["retry-after"]) >= 1
    assert response.json()["detail"]
    # Score submissions have their own budget.
    assert post_score({**VALID, "token": run_token}).status_code == 201


def test_run_ids_are_unique(client: TestClient):
    secret = main_module.run_token_secret
    run_ids = {
        verify_run_token(secret, client.post("/api/runs", json={"mode": "classic"}).json()["token"])["rid"]
        for _ in range(20)
    }
    assert len(run_ids) == 20


# --- Token signature ------------------------------------------------------------


@pytest.mark.parametrize(
    "mutate",
    [
        lambda t: t[:5] + ("A" if t[5] != "A" else "B") + t[6:],  # body byte
        lambda t: t[:-2] + ("A" if t[-2] != "A" else "B") + t[-1],  # signature byte
        lambda t: t.split(".")[0],  # signature removed
        lambda t: t + ".x",
        lambda t: "." + t.split(".")[1],
        lambda t: "garbage",
        lambda t: "ěščř.ž",
    ],
)
def test_tampered_token_rejected(client: TestClient, token, mutate):
    response = client.post("/api/scores", json={**VALID, "token": mutate(token())})
    assert response.status_code == 422
    assert response.json() == {"detail": INVALID_RUN_MESSAGE}
    assert _count() == 0


def test_token_from_other_secret_rejected(client: TestClient, token, monkeypatch: pytest.MonkeyPatch):
    run_token = token()
    monkeypatch.setattr(main_module, "run_token_secret", b"z" * 48)
    response = client.post("/api/scores", json={**VALID, "token": run_token})
    assert response.status_code == 422
    assert response.json()["detail"] == INVALID_RUN_MESSAGE


def test_forged_token_with_wrong_key_rejected(client: TestClient):
    forged = sign_run_token(b"attacker-key-attacker-key-attacker-key", _claims(iat=0))
    response = client.post("/api/scores", json={**VALID, "token": forged})
    assert response.json()["detail"] == INVALID_RUN_MESSAGE


@pytest.mark.parametrize(
    "overrides",
    [
        {"v": 2},
        {"rid": "short"},
        {"rid": "A" * 21 + "!"},
        {"rid": 123},
        {"iat": "1765700000"},
        {"iat": True},
        {"iat": 1.5},
        {"m": "hard"},
        {"m": "classic", "d": "2026-12-14"},
        {"m": "daily", "d": None},
        {"m": "daily", "d": "2026-13-01"},
        {"m": "daily", "d": "14.12.2026"},
    ],
)
def test_signed_but_malformed_claims_rejected(client: TestClient, clock, overrides: dict):
    response = client.post("/api/scores", json={**VALID, "token": _signed(_claims(**overrides))})
    assert response.status_code == 422
    assert response.json()["detail"] == INVALID_RUN_MESSAGE


@pytest.mark.parametrize("raw", [b"[1,2]", b'"text"', b"not json", b"\xff\xfe"])
def test_signed_non_object_payload_rejected(raw: bytes):
    secret = b"s" * 32
    body = _b64encode(raw)
    token = f"{body}.{_signature(secret, body.encode('ascii')).decode('ascii')}"
    assert verify_run_token(secret, token) is None


# --- Expiry & single use ------------------------------------------------------------


def test_token_expires_after_six_hours(post_score):
    response = post_score(VALID, age=RUN_TOKEN_TTL_SECONDS + 5)
    assert response.status_code == 422
    assert response.json() == {"detail": EXPIRED_RUN_MESSAGE}
    assert post_score(VALID, age=RUN_TOKEN_TTL_SECONDS - 60).status_code == 201


def test_token_can_be_used_once(client: TestClient, token):
    run_token = token()
    assert client.post("/api/scores", json={**VALID, "token": run_token}).status_code == 201
    second = client.post("/api/scores", json={**VALID, "name": "Hicks", "token": run_token})
    assert second.status_code == 409
    assert second.json() == {"detail": DUPLICATE_RUN_MESSAGE}
    assert _count() == 1


def test_rejected_submission_does_not_consume_token(client: TestClient, token):
    run_token = token()
    too_high = client.post("/api/scores", json={**VALID, "score": 5001, "token": run_token})
    assert too_high.status_code == 422
    assert client.post("/api/scores", json={**VALID, "token": run_token}).status_code == 201


def test_run_id_is_stored(client: TestClient, token):
    run_token = token()
    score_id = client.post("/api/scores", json={**VALID, "token": run_token}).json()["id"]
    with SessionLocal() as session:
        saved = session.get(Score, score_id)
        assert saved.run_id == verify_run_token(main_module.run_token_secret, run_token)["rid"]
        assert saved.mode == "classic"
        assert saved.day is None
        assert saved.victory is False


# --- Plausibility ----------------------------------------------------------------------


def test_too_fast_run_rejected(post_score, clock):
    # Sector 3 needs at least 2 * 30 s since the run started.
    assert main_module.MIN_SECONDS_PER_SECTOR == 30
    response = post_score({**VALID, "level": 3}, age=59)
    assert response.status_code == 422
    assert response.json() == {"detail": IMPLAUSIBLE_MESSAGE}
    assert post_score({**VALID, "level": 3}, age=60).status_code == 201
    assert post_score({**VALID, "level": 1}, age=0).status_code == 201


def test_min_seconds_per_sector_zero_disables_pace_check(post_score, clock, monkeypatch):
    monkeypatch.setattr(main_module, "MIN_SECONDS_PER_SECTOR", 0)
    assert post_score({**VALID, "level": 9}, age=0).status_code == 201


def test_score_ceiling_by_reached_sector(post_score, monkeypatch: pytest.MonkeyPatch):
    """SEC-1: the cumulative table of score-ceiling.js, not 17 000 x reached sector."""
    monkeypatch.setattr(main_module, "SCORE_MAX", 1_000_000)
    table = main_module.SCORE_CEILING_BY_LEVEL
    bonus = main_module.VICTORY_BONUS_MAX
    assert table == (4_000, 10_000, 16_000, 22_000, 30_000, 39_000, 50_000, 62_000, 78_000)
    assert bonus == 2_000
    # The honest sector-1 maximum (3 969 with the 1.5x margin) passes, the old flat 17 000 not.
    assert post_score({**VALID, "score": 3_969}).status_code == 201
    assert post_score({**VALID, "score": table[0]}).status_code == 201
    for score in (table[0] + 1, 17_000):
        response = post_score({**VALID, "score": score})
        assert response.status_code == 422
        assert response.json() == {"detail": IMPLAUSIBLE_MESSAGE}
    assert post_score({**VALID, "level": 5, "score": table[4]}).status_code == 201
    assert post_score({**VALID, "level": 5, "score": table[4] + 1}).status_code == 422
    assert post_score({**VALID, "level": 9, "score": table[8] + 1}).status_code == 422
    winner = {**VALID, "level": 9, "victory": True}
    assert post_score({**winner, "score": table[8] + bonus}).status_code == 201
    assert post_score({**winner, "score": table[8] + bonus + 1}).status_code == 422


def test_score_ceiling_scale_multiplies_the_table(post_score, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(main_module, "SCORE_MAX", 1_000_000)
    monkeypatch.setattr(main_module, "SCORE_CEILING_SCALE", 1.5)
    assert main_module.score_ceiling(1, False) == 6_000
    assert main_module.score_ceiling(9, True) == 117_000 + 2_000
    assert post_score({**VALID, "score": 6_000}).status_code == 201
    assert post_score({**VALID, "score": 6_001}).status_code == 422


@pytest.mark.parametrize("raw", ["0", "-1", "abc", "nan", "inf"])
def test_score_ceiling_scale_rejects_invalid_values(monkeypatch: pytest.MonkeyPatch, raw: str):
    monkeypatch.setenv("SCORE_CEILING_SCALE", raw)
    assert main_module._env_float("SCORE_CEILING_SCALE", 1.0) == 1.0


def test_early_sector_one_score_needs_minimum_run_time(post_score, clock):
    threshold = main_module.EARLY_SCORE_THRESHOLD
    assert threshold == 500
    # Up to the threshold a fresh token is fine (a quick death in sector 1).
    assert post_score({**VALID, "score": threshold}, age=0).status_code == 201
    response = post_score({**VALID, "score": threshold + 1}, age=29)
    assert response.status_code == 422
    assert response.json() == {"detail": IMPLAUSIBLE_MESSAGE}
    assert post_score({**VALID, "score": threshold + 1}, age=30).status_code == 201


def test_limits_match_frontend():
    """The backend defaults equal the frontend mirror computed from the game config (05 §8.3)."""
    source = (Path(__file__).resolve().parents[1] / "app/static/js/config/limits.js").read_text(encoding="utf-8")

    def frontend(key: str) -> int:
        match = re.search(rf"\b{key}:\s*([\d_]+)", source)
        assert match, f"{key} missing in config/limits.js"
        return int(match.group(1).replace("_", ""))

    table = re.search(r"\bscoreCeilingByLevel:\s*Object\.freeze\(\[([^\]]*)\]\)", source)
    assert table, "scoreCeilingByLevel missing in config/limits.js"
    frontend_table = tuple(int(item.strip().replace("_", "")) for item in table.group(1).split(",") if item.strip())

    # conftest removes the env overrides, so these are the defaults of app/main.py.
    assert main_module.SCORE_CEILING_BY_LEVEL == frontend_table
    assert len(main_module.SCORE_CEILING_BY_LEVEL) == main_module.LEVEL_COUNT
    assert main_module.SCORE_CEILING_SCALE == 1.0
    assert main_module.VICTORY_BONUS_MAX == frontend("victoryBonusMax")
    assert main_module.MIN_SECONDS_PER_SECTOR == frontend("minSecondsPerSector")
    assert main_module.EARLY_SCORE_THRESHOLD == frontend("earlyScoreThreshold")
    # A full 9-sector run of the default test token age passes the pace check.
    assert main_module.MIN_SECONDS_PER_SECTOR * (main_module.LEVEL_COUNT - 1) < RUN_AGE_SECONDS


def test_score_max_still_enforced(post_score):
    response = post_score({**VALID, "score": 5001})
    assert response.status_code == 422
    assert response.json()["detail"] == "Skóre překračuje povolený limit 5000."


def test_victory_only_at_last_sector(post_score):
    for level in (1, 8):
        response = post_score({**VALID, "level": level, "victory": True})
        assert response.status_code == 422
        assert response.json()["detail"] == IMPLAUSIBLE_MESSAGE
    response = post_score({**VALID, "level": 9, "victory": True})
    assert response.status_code == 201
    assert response.json()["victory"] is True


def test_token_rules_do_not_depend_on_test_api(client: TestClient, post_score, monkeypatch):
    monkeypatch.setattr(main_module, "TEST_API_ENABLED", True)
    assert client.post("/api/scores", json=VALID).status_code == 422
    assert post_score(VALID, age=RUN_TOKEN_TTL_SECONDS + 5).status_code == 422
    assert post_score({**VALID, "level": 9}, age=10).status_code == 422


# --- Daily missions ------------------------------------------------------------------------


def test_daily_score_is_stored_with_day(post_score, clock):
    response = post_score({**VALID, "score": 321}, mode="daily")
    assert response.status_code == 201
    data = response.json()
    assert data["mode"] == "daily"
    assert data["day"] == "2026-12-14"
    assert data["rank"] == 1


def test_daily_token_from_yesterday_accepted(post_score, clock):
    clock.now = _utc(2026, 12, 14, 23, 30)  # 00:30 on 15 Dec in Prague
    response = post_score(VALID, mode="daily", age=3600)  # started 23:30 on 14 Dec
    assert response.status_code == 201
    assert response.json()["day"] == "2026-12-14"


@pytest.mark.parametrize("day", ["2026-12-12", "2026-12-15", "2025-12-14"])
def test_daily_token_for_other_day_rejected(client: TestClient, clock, day: str):
    forged = _signed(_claims(m="daily", d=day))
    response = client.post("/api/scores", json={**VALID, "token": forged})
    assert response.status_code == 422
    assert response.json()["detail"] == EXPIRED_RUN_MESSAGE


# --- Rank ---------------------------------------------------------------------------------------


def test_rank_in_response(post_score, clock):
    def rank(score: int, mode: str = "classic") -> int:
        response = post_score({**VALID, "score": score}, mode=mode)
        assert response.status_code == 201
        return response.json()["rank"]

    assert rank(100) == 1
    assert rank(300) == 1
    assert rank(200) == 2
    assert rank(300) == 2  # tie: the earlier run stays ahead
    assert rank(50) == 5
    assert rank(10, mode="daily") == 1  # daily board is separate
    assert rank(20, mode="daily") == 1
    clock.now += 24 * 3600
    assert rank(5, mode="daily") == 1  # a new day starts a new board


def test_score_response_shape(post_score):
    data = post_score(VALID).json()
    assert set(data) == {"id", "name", "score", "level", "victory", "mode", "day", "rank"}
    assert data["victory"] is False


# --- Secret handling -------------------------------------------------------------------------------


def test_app_secret_file_is_private():
    secret_file = Path(os.environ["DB_PATH"]).parent / ".run-secret"
    assert secret_file.read_bytes().strip() == main_module.run_token_secret
    assert stat.S_IMODE(secret_file.stat().st_mode) == 0o600


def test_env_secret_wins_and_skips_file(tmp_path: Path):
    path = tmp_path / ".run-secret"
    assert load_run_secret("k" * 32, path) == b"k" * 32
    assert not path.exists()


def test_short_env_secret_ignored(tmp_path: Path, caplog: pytest.LogCaptureFixture):
    path = tmp_path / ".run-secret"
    with caplog.at_level(logging.WARNING):
        secret = load_run_secret("too-short", path)
    assert "RUN_TOKEN_SECRET" in caplog.text
    assert secret != b"too-short" and len(secret) >= 32
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert load_run_secret(None, path) == secret  # persisted across "restarts"
    assert list(tmp_path.iterdir()) == [path]  # no temp files left behind


def test_truncated_secret_file_is_replaced(tmp_path: Path):
    path = tmp_path / ".run-secret"
    path.write_bytes(b"abc")
    secret = load_run_secret("", path)
    assert len(secret) >= 32
    assert path.read_bytes() == secret


def test_unusable_secret_location_falls_back_to_ephemeral(tmp_path: Path):
    path = tmp_path / "missing-dir" / ".run-secret"
    first = load_run_secret(None, path)
    assert len(first) >= 32
    assert first != load_run_secret(None, path)
