"""Database engine and request-scoped sessions."""

from __future__ import annotations

import os
from collections.abc import Generator
from pathlib import Path

from sqlalchemy import Engine, create_engine, event, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker


class Base(DeclarativeBase):
    """Base for SQLAlchemy models."""


def _database_path() -> Path:
    return Path(os.getenv("DB_PATH", "/app/data/scores.db")).expanduser().resolve()


DB_PATH = _database_path()
DB_PATH.parent.mkdir(parents=True, exist_ok=True)

engine = create_engine(
    f"sqlite:///{DB_PATH}",
    connect_args={"check_same_thread": False},
)
SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


@event.listens_for(Engine, "connect")
def _configure_sqlite(dbapi_connection: object, _connection_record: object) -> None:
    """Enable integrity and concurrency features on every SQLite connection."""
    cursor = dbapi_connection.cursor()  # type: ignore[attr-defined]
    cursor.execute("PRAGMA foreign_keys=ON")
    cursor.execute("PRAGMA journal_mode=WAL")
    cursor.execute("PRAGMA busy_timeout=5000")
    cursor.close()


def get_db() -> Generator[Session, None, None]:
    """Yield one database session and always close it."""
    session = SessionLocal()
    try:
        yield session
    finally:
        session.close()


# Columns added after the first release; existing SQLite files only have
# scores(id, name, score, level, created_at). DDL fragments are constants.
_SCORE_COLUMN_MIGRATIONS: tuple[tuple[str, str], ...] = (
    ("mode", "TEXT NOT NULL DEFAULT 'classic'"),
    ("day", "TEXT NULL"),
    ("victory", "BOOLEAN NOT NULL DEFAULT 0"),
    ("run_id", "TEXT NULL"),
)


def migrate_schema(bind: Engine) -> None:
    """Bring an older ``scores`` table up to date. Idempotent; run after create_all."""
    with bind.begin() as connection:
        columns = {row[1] for row in connection.execute(text("PRAGMA table_info(scores)"))}
        if not columns:
            return
        for name, definition in _SCORE_COLUMN_MIGRATIONS:
            if name not in columns:
                statement = f"ALTER TABLE scores ADD COLUMN {name} {definition}"
                try:
                    connection.execute(text(statement))
                except OperationalError as exc:
                    # Another worker starting at the same moment may have won the race.
                    if "duplicate column" not in str(exc).lower():
                        raise
        connection.execute(
            text("CREATE UNIQUE INDEX IF NOT EXISTS ix_scores_run_id ON scores (run_id)")
        )
        connection.execute(
            text("CREATE INDEX IF NOT EXISTS ix_scores_board ON scores (mode, day, score)")
        )
