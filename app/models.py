"""Persistent leaderboard models."""

from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import Boolean, DateTime, Index, Integer, String, text
from sqlalchemy.orm import Mapped, mapped_column

from .db import Base


class Score(Base):
    """One completed game result."""

    __tablename__ = "scores"
    # Keep names in sync with the ALTER-based migration in db.migrate_schema.
    __table_args__ = (
        Index("ix_scores_rank", "score", "created_at"),
        Index("ix_scores_board", "mode", "day", "score"),
        Index("ix_scores_run_id", "run_id", unique=True),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String(20), nullable=False)
    score: Mapped[int] = mapped_column(Integer, nullable=False)
    level: Mapped[int] = mapped_column(Integer, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(timezone.utc),
    )
    # "classic" or "daily"; rows from before the migration are classic.
    mode: Mapped[str] = mapped_column(
        String(10), nullable=False, default="classic", server_default="classic"
    )
    # Prague calendar day (YYYY-MM-DD) of a daily mission, NULL for classic runs.
    day: Mapped[str | None] = mapped_column(String(10), nullable=True)
    victory: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=text("0")
    )
    # Single-use run identifier from the signed run token (NULL for legacy rows).
    run_id: Mapped[str | None] = mapped_column(String(32), nullable=True)
