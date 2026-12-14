"""Leaderboard partial: boards per mode, daily day, highlight, victory mark, number format."""

from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from app.db import SessionLocal
from app.main import format_int
from app.models import Score

NNBSP = " "
VICTORY_MARK = '<span class="victory-mark" title="Vítězný běh">★</span>'


def _add(name: str, score: int, *, level: int = 1, mode: str = "classic", day: str | None = None,
         victory: bool = False, created_at: datetime | None = None) -> int:
    with SessionLocal() as session:
        row = Score(name=name, score=score, level=level, mode=mode, day=day, victory=victory)
        if created_at is not None:
            row.created_at = created_at
        session.add(row)
        session.commit()
        return row.id


def _names(html: str) -> list[str]:
    return re.findall(r'<td class="col-name" title="([^"]*)">', html)


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (0, "0"),
        (999, "999"),
        (1000, f"1{NNBSP}000"),
        (12345, f"12{NNBSP}345"),
        (1234567, f"1{NNBSP}234{NNBSP}567"),
        (-4500, f"-4{NNBSP}500"),
        ("abc", "abc"),
    ],
)
def test_fmt_int_filter(value, expected: str):
    assert format_int(value) == expected


def test_classic_board_excludes_daily_scores(client: TestClient, clock):
    _add("Klasik", 100)
    _add("Denní", 900, mode="daily", day="2026-12-14")
    html = client.get("/partials/leaderboard").text
    assert "Celkový žebříček" in html
    assert 'data-mode="classic"' in html
    assert _names(html) == ["Klasik"]


def test_daily_board_shows_only_todays_daily_scores(client: TestClient, clock):
    _add("Klasik", 1000)
    _add("Včera", 900, mode="daily", day="2026-12-13")
    _add("Dnes B", 200, mode="daily", day="2026-12-14")
    _add("Dnes A", 300, mode="daily", day="2026-12-14")
    html = client.get("/partials/leaderboard?mode=daily").text
    assert "Denní mise · 14. 12. 2026" in html
    assert 'data-mode="daily"' in html
    assert _names(html) == ["Dnes A", "Dnes B"]


def test_daily_heading_has_no_leading_zeros(client: TestClient, clock):
    clock.now = datetime(2027, 3, 5, 9, 0, tzinfo=timezone.utc).timestamp()
    assert "Denní mise · 5. 3. 2027" in client.get("/partials/leaderboard?mode=daily").text


def test_empty_states(client: TestClient, clock):
    assert "Dnešní denní mise zatím nemá záznam." in client.get(
        "/partials/leaderboard?mode=daily"
    ).text
    classic = client.get("/partials/leaderboard").text
    assert "Zatím žádné záznamy." in classic
    assert "Celkový žebříček" in classic


@pytest.mark.parametrize("mode", ["", "DAILY", "weekly", "<script>", "classic%00"])
def test_invalid_mode_falls_back_to_classic(client: TestClient, mode: str):
    response = client.get("/partials/leaderboard", params={"mode": mode})
    assert response.status_code == 200
    assert "Celkový žebříček" in response.text
    assert "<script>" not in response.text


def test_highlighted_row(client: TestClient):
    _add("První", 300)
    target = _add("Druhý", 200)
    _add("Třetí", 100)
    html = client.get(f"/partials/leaderboard?highlight={target}").text
    assert html.count('<tr class="is-highlight" aria-current="true">') == 1
    highlighted = html.split('<tr class="is-highlight" aria-current="true">', 1)[1].split("</tr>", 1)[0]
    assert 'title="Druhý"' in highlighted
    assert html.count("<tr>") == 3  # header + two plain rows


@pytest.mark.parametrize("highlight", ["abc", "-1", "1.5", "99999", "9" * 40, ""])
def test_invalid_or_unknown_highlight_is_ignored(client: TestClient, highlight: str):
    _add("Ripley", 100)
    response = client.get("/partials/leaderboard", params={"highlight": highlight})
    assert response.status_code == 200
    assert "is-highlight" not in response.text
    assert "aria-current" not in response.text


def test_victory_mark_only_on_victory_rows(client: TestClient):
    _add("Vítěz", 5000, level=9, victory=True)
    _add("Poražený", 4000, level=7)
    html = client.get("/partials/leaderboard").text
    assert html.count(VICTORY_MARK) == 1
    assert f"Vítěz {VICTORY_MARK}</td>" in html


def test_scores_use_czech_thousands_grouping(client: TestClient):
    _add("Ripley", 123456)
    _add("Hicks", 999)
    html = client.get("/partials/leaderboard").text
    assert f'<td class="col-score">123{NNBSP}456</td>' in html
    assert '<td class="col-score">999</td>' in html


def test_ties_keep_earlier_score_first(client: TestClient):
    start = datetime(2026, 12, 14, 10, 0, tzinfo=timezone.utc)
    _add("Pozdější", 500, created_at=start + timedelta(minutes=5))
    _add("Dřívější", 500, created_at=start)
    assert _names(client.get("/partials/leaderboard").text) == ["Dřívější", "Pozdější"]


def test_victory_name_still_escaped(client: TestClient):
    _add("<b>x</b>", 10, level=9, victory=True)
    html = client.get("/partials/leaderboard").text
    assert "<b>x</b>" not in html
    assert f"&lt;b&gt;x&lt;/b&gt; {VICTORY_MARK}" in html
