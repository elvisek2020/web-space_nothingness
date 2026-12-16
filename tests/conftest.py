"""Shared pytest setup: isolated SQLite file and deterministic env before app import."""

from __future__ import annotations

import os
import shutil
import tempfile
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path

import pytest

# Own directory so the persisted run-token secret (.run-secret) lands next to the DB.
_test_dir = Path(tempfile.mkdtemp(prefix="vetrelci-tests-"))
os.environ["DB_PATH"] = str(_test_dir / "scores.db")
os.environ["SCORE_MAX"] = "5000"
os.environ["SCORE_RATE_LIMIT"] = "1000"
os.environ["RUN_RATE_LIMIT"] = "1000"
os.environ["DEV_MODE"] = "false"
os.environ["ENABLE_TEST_API"] = "false"
for _name in (
    "RUN_TOKEN_SECRET",
    "MIN_SECONDS_PER_SECTOR",
    "SCORE_PER_SECTOR_MAX",
    "SCORE_CEILING_SCALE",
    "VICTORY_BONUS_MAX",
):
    os.environ.pop(_name, None)

from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import delete  # noqa: E402

import app.main as main_module  # noqa: E402
from app.db import Base, SessionLocal, engine  # noqa: E402
from app.main import app, run_limiter, score_limiter  # noqa: E402
from app.models import Score  # noqa: E402

# Token age used by default: well above the minimum duration of a full 9-sector run.
RUN_AGE_SECONDS = 3600
# 2026-12-14 12:00 in Prague (CET, UTC+1).
FROZEN_NOW = datetime(2026, 12, 14, 11, 0, tzinfo=timezone.utc).timestamp()


def obtain_token(client: TestClient, mode: str = "classic", age: float = RUN_AGE_SECONDS) -> str:
    """Start a run via POST /api/runs as if it had begun ``age`` seconds ago."""
    original_now = main_module._now
    issued_at = original_now() - age
    main_module._now = lambda: issued_at
    try:
        response = client.post("/api/runs", json={"mode": mode})
    finally:
        main_module._now = original_now
    assert response.status_code == 201, response.text
    return response.json()["token"]


@pytest.fixture(autouse=True)
def clean_database():
    Base.metadata.create_all(bind=engine)
    with SessionLocal() as session:
        session.execute(delete(Score))
        session.commit()
    score_limiter.reset()
    run_limiter.reset()
    yield
    score_limiter.reset()
    run_limiter.reset()


@pytest.fixture
def client():
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture
def token(client: TestClient) -> Callable[..., str]:
    """Factory: ``token(mode="classic", age=RUN_AGE_SECONDS)`` -> fresh run token."""

    def factory(mode: str = "classic", age: float = RUN_AGE_SECONDS) -> str:
        return obtain_token(client, mode, age)

    return factory


@pytest.fixture
def post_score(client: TestClient, token: Callable[..., str]):
    """Submit a score payload; adds a fresh run token unless the payload has one."""

    def submit(payload: dict, *, mode: str = "classic", age: float = RUN_AGE_SECONDS):
        body = dict(payload)
        if "token" not in body:
            body["token"] = token(mode, age)
        return client.post("/api/scores", json=body)

    return submit


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch):
    """Controllable server clock frozen at FROZEN_NOW; set ``clock.now`` to move it."""

    class Clock:
        now = FROZEN_NOW

        def __call__(self) -> float:
            return self.now

    fake = Clock()
    monkeypatch.setattr(main_module, "_now", fake)
    return fake


def pytest_sessionfinish(session, exitstatus):
    engine.dispose()
    shutil.rmtree(_test_dir, ignore_errors=True)
