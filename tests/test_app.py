from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select

from app.db import SessionLocal
from app.main import APP_VERSION
from app.models import Score


def test_index_contains_shell_and_version(client: TestClient):
    response = client.get("/")
    assert response.status_code == 200
    assert 'id="login-screen"' in response.text
    assert f"Verze {APP_VERSION}" in response.text


def test_score_validation_and_trimming(post_score):
    response = post_score({"name": "  Ripley  ", "score": 1250, "level": 4})
    assert response.status_code == 201
    assert response.json()["name"] == "Ripley"
    with SessionLocal() as session:
        saved = session.scalar(select(Score).where(Score.name == "Ripley"))
        assert saved is not None
        assert saved.score == 1250
        assert saved.level == 4

    assert post_score({"name": " ", "score": 1, "level": 1}).status_code == 422


@pytest.mark.parametrize(
    ("payload", "expected"),
    [
        ({"name": "A", "score": 0, "level": 1}, 201),
        ({"name": "X" * 20, "score": 5000, "level": 4}, 201),
        ({"name": "X" * 21, "score": 1, "level": 1}, 422),
        ({"name": "Rip\nley", "score": 1, "level": 1}, 422),
        ({"name": "Ripley", "score": -1, "level": 1}, 422),
        ({"name": "Ripley", "score": 1.5, "level": 1}, 422),
        ({"name": "Ripley", "score": 1, "level": 0}, 422),
        ({"name": "Ripley", "score": 1, "level": 1, "admin": True}, 422),
    ],
)
def test_score_boundary_validation(post_score, payload: dict, expected: int):
    assert post_score(payload).status_code == expected


def test_database_contains_only_accepted_scores(post_score):
    accepted = [
        {"name": "Dallas", "score": 10, "level": 1},
        {"name": "Lambert", "score": 20, "level": 2},
    ]
    for payload in accepted:
        assert post_score(payload).status_code == 201
    assert post_score({"name": "", "score": 99, "level": 1}).status_code == 422
    with SessionLocal() as session:
        assert session.scalar(select(func.count()).select_from(Score)) == len(accepted)
    assert post_score({"name": "Ash", "score": 5001, "level": 1}).status_code == 422
    assert post_score({"name": "Ash", "score": 2, "level": 10}).status_code == 422
    assert post_score({"name": "Ripley", "score": 900, "level": 9}).status_code == 201


def test_score_requires_run_token(client: TestClient):
    response = client.post("/api/scores", json={"name": "Ripley", "score": 10, "level": 1})
    assert response.status_code == 422


def test_leaderboard_is_sorted_limited_and_escaped(client: TestClient, post_score):
    for index in range(12):
        name = "<script>alert(1)</script>" if index == 11 else f"Hráč {index}"
        response = post_score({"name": name[:20], "score": index * 100, "level": 2})
        assert response.status_code == 201

    response = client.get("/partials/leaderboard")
    assert response.status_code == 200
    assert response.text.count("<tr>") == 11  # header + top ten
    assert "1\u202f100" in response.text  # Czech thousands grouping (narrow no-break space)
    assert "Hráč 0" not in response.text
    assert "<script>" not in response.text
    assert "&lt;script&gt;" in response.text


def test_static_assets_send_no_cache_and_index_versions_urls(client: TestClient):
    index = client.get("/")
    assert index.status_code == 200
    assert f"?v={APP_VERSION}" in index.text
    assert "js/main.js" in index.text
    assert "css/game.css" in index.text

    response = client.get("/static/css/game.css")
    assert response.status_code == 200
    assert response.headers.get("cache-control") == "no-cache"
