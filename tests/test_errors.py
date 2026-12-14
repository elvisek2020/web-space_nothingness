"""Czech error pages for HTML, plain text for HTMX, JSON for the API."""

from __future__ import annotations

import re
from collections.abc import Callable, Iterator

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.exc import OperationalError

import app.main as main_module
from app.main import APP_NAME, APP_VERSION, SERVER_ERROR_MESSAGE, app

NOT_FOUND_MESSAGE = "Tahle část stanice neexistuje."
LEAK = "disk I/O error at /secret/path"


def _assert_safe_html(html: str) -> None:
    assert html.lstrip().lower().startswith("<!doctype html>")
    assert '<html lang="cs">' in html
    assert "<script" not in html.lower()
    assert not re.search(r"\sstyle\s*=", html, re.IGNORECASE)
    assert not re.search(r"\son[a-z]+\s*=", html, re.IGNORECASE)
    assert "<style" not in html.lower()
    assert f'href="/static/css/app.css?v={APP_VERSION}"' in html
    assert f'href="/static/css/game.css?v={APP_VERSION}"' in html
    assert '<a class="btn btn-primary" href="/">Zpět do hry</a>' in html


@pytest.fixture
def failing_route() -> Iterator[Callable[[str], None]]:
    """Register temporary routes that raise a database error; removed afterwards."""
    added = []

    def boom():
        raise OperationalError("SELECT 1", {}, Exception(LEAK))

    def register(path: str) -> None:
        app.add_api_route(path, boom, methods=["GET"])
        added.append(app.router.routes[-1])

    yield register
    for route in added:
        app.router.routes.remove(route)


@pytest.fixture
def lenient_client() -> Iterator[TestClient]:
    with TestClient(app, raise_server_exceptions=False) as test_client:
        yield test_client


def test_404_html_page(client: TestClient):
    response = client.get("/neexistuje")
    assert response.status_code == 404
    assert response.headers["content-type"].startswith("text/html")
    html = response.text
    _assert_safe_html(html)
    assert f"<title>Stránka nenalezena — {APP_NAME}</title>" in html
    assert NOT_FOUND_MESSAGE in html
    assert "content-security-policy" in response.headers


def test_404_for_htmx_is_plain_text(client: TestClient):
    response = client.get("/neexistuje", headers={"HX-Request": "true"})
    assert response.status_code == 404
    assert response.headers["content-type"].startswith("text/plain")
    assert response.text == NOT_FOUND_MESSAGE


@pytest.mark.parametrize("path", ["/api/neexistuje", "/api"])
def test_api_404_stays_json(client: TestClient, path: str):
    response = client.get(path, headers={"HX-Request": "true"})
    assert response.status_code == 404
    assert response.headers["content-type"].startswith("application/json")
    assert response.json() == {"detail": "Not Found"}


def test_api_errors_keep_their_detail_and_headers(client: TestClient):
    response = client.get("/api/scores")
    assert response.status_code == 405
    assert response.json() == {"detail": "Method Not Allowed"}


def test_unknown_static_file_is_404(client: TestClient):
    response = client.get("/static/css/neexistuje.css")
    assert response.status_code == 404
    assert NOT_FOUND_MESSAGE in response.text


def test_405_html_keeps_allow_header(client: TestClient):
    response = client.post("/")
    assert response.status_code == 405
    assert "GET" in response.headers.get("allow", "")
    _assert_safe_html(response.text)
    assert "Tuhle akci tady nelze provést." in response.text


def test_500_html_page_does_not_leak(lenient_client: TestClient, failing_route):
    failing_route("/__test-boom")
    response = lenient_client.get("/__test-boom")
    assert response.status_code == 500
    html = response.text
    _assert_safe_html(html)
    assert SERVER_ERROR_MESSAGE in html
    assert f"<title>Porucha stanice — {APP_NAME}</title>" in html
    assert "disk" not in html and "secret" not in html and "Traceback" not in html
    # Security headers are added although the response bypasses the middleware.
    assert "content-security-policy" in response.headers
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["x-frame-options"] == "DENY"


def test_500_for_htmx_is_plain_text(lenient_client: TestClient, failing_route):
    failing_route("/__test-boom")
    response = lenient_client.get("/__test-boom", headers={"HX-Request": "true"})
    assert response.status_code == 500
    assert response.headers["content-type"].startswith("text/plain")
    assert response.text == SERVER_ERROR_MESSAGE


def test_500_api_is_json(lenient_client: TestClient, failing_route):
    failing_route("/api/__test-boom")
    response = lenient_client.get("/api/__test-boom")
    assert response.status_code == 500
    assert response.json() == {"detail": SERVER_ERROR_MESSAGE}
    assert "content-security-policy" in response.headers


def test_500_survives_broken_template(
    lenient_client: TestClient, failing_route, monkeypatch: pytest.MonkeyPatch
):
    def broken(*_args, **_kwargs):
        raise RuntimeError("template engine down")

    monkeypatch.setattr(main_module.templates, "TemplateResponse", broken)
    failing_route("/__test-boom")
    response = lenient_client.get("/__test-boom")
    assert response.status_code == 500
    assert response.text == SERVER_ERROR_MESSAGE
    assert "template engine" not in response.text


def test_temporary_route_was_removed(client: TestClient):
    assert client.get("/__test-boom").status_code == 404
