"""Startup migration of SQLite files created by the first release."""

from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

import app.main as main_module
from app.db import Base, migrate_schema
from app.models import Score

OLD_SCHEMA = """
CREATE TABLE scores (
    id INTEGER NOT NULL PRIMARY KEY,
    name VARCHAR(20) NOT NULL,
    score INTEGER NOT NULL,
    level INTEGER NOT NULL,
    created_at DATETIME NOT NULL
);
CREATE INDEX ix_scores_rank ON scores (score, created_at);
INSERT INTO scores (name, score, level, created_at) VALUES
    ('Dallas', 300, 3, '2026-07-15 18:00:00.000000'),
    ('Ripley', 900, 9, '2026-07-15 19:00:00.000000');
"""


@pytest.fixture
def old_engine(tmp_path: Path):
    path = tmp_path / "old.db"
    with sqlite3.connect(path) as connection:
        connection.executescript(OLD_SCHEMA)
    connection.close()
    engine = create_engine(f"sqlite:///{path}")
    yield engine
    engine.dispose()


def _columns(engine) -> dict[str, tuple]:
    with engine.connect() as connection:
        return {row[1]: row for row in connection.execute(text("PRAGMA table_info(scores)"))}


def _indexes(engine) -> dict[str, int]:
    with engine.connect() as connection:
        return {row[1]: row[2] for row in connection.execute(text("PRAGMA index_list(scores)"))}


def _upgrade(engine) -> None:
    Base.metadata.create_all(bind=engine)
    migrate_schema(engine)


def test_old_schema_gains_columns_and_indexes(old_engine):
    _upgrade(old_engine)
    _upgrade(old_engine)  # idempotent

    columns = _columns(old_engine)
    assert {"mode", "day", "victory", "run_id"} <= set(columns)
    # PRAGMA table_info: (cid, name, type, notnull, dflt_value, pk)
    assert columns["mode"][3] == 1 and columns["mode"][4] == "'classic'"
    assert columns["victory"][3] == 1 and columns["victory"][4] == "0"
    assert columns["day"][3] == 0
    assert columns["run_id"][3] == 0
    indexes = _indexes(old_engine)
    assert indexes["ix_scores_run_id"] == 1  # unique
    assert indexes["ix_scores_board"] == 0
    assert "ix_scores_rank" in indexes


def test_old_rows_become_classic(old_engine):
    _upgrade(old_engine)
    with Session(old_engine) as session:
        rows = list(session.scalars(select(Score).order_by(Score.score.desc())))
    assert [row.name for row in rows] == ["Ripley", "Dallas"]
    assert all(row.mode == "classic" for row in rows)
    assert all(row.day is None and row.run_id is None for row in rows)
    assert all(row.victory is False for row in rows)


def test_run_id_unique_after_migration(old_engine):
    _upgrade(old_engine)
    with Session(old_engine) as session:
        session.add(Score(name="A", score=1, level=1, mode="classic", run_id="r" * 22))
        session.add(Score(name="B", score=2, level=1, mode="classic"))
        session.add(Score(name="C", score=3, level=1, mode="classic"))  # NULLs never clash
        session.commit()
        session.add(Score(name="D", score=4, level=1, mode="classic", run_id="r" * 22))
        with pytest.raises(IntegrityError):
            session.commit()


def test_fresh_database_has_same_indexes(tmp_path: Path):
    engine = create_engine(f"sqlite:///{tmp_path / 'fresh.db'}")
    try:
        _upgrade(engine)
        indexes = _indexes(engine)
        assert indexes["ix_scores_run_id"] == 1
        assert "ix_scores_board" in indexes
        assert {"mode", "day", "victory", "run_id"} <= set(_columns(engine))
    finally:
        engine.dispose()


def test_lifespan_runs_migration(old_engine, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(main_module, "engine", old_engine)
    with TestClient(main_module.app):
        pass
    assert {"mode", "day", "victory", "run_id"} <= set(_columns(old_engine))
