"""The documented manual install runs the app from a source checkout, not /app.

main.py hardcoded /app/config.yaml and /app/templates, so outside the container
the lifespan raised FileNotFoundError and every page raised TemplateNotFound.
"""
import importlib
import sys

from fastapi.testclient import TestClient


def test_login_page_renders_from_a_source_checkout(monkeypatch):
    monkeypatch.setenv("DASHBOARD_USER", "admin")
    # Unreachable backends: the lifespan's pool attempts fail fast and are tolerated.
    for key, value in {
        "SESSION_SECRET": "s" * 64,
        "QDRANT_URL": "http://127.0.0.1:9",
        "OLLAMA_URL": "http://127.0.0.1:9",
        "DECISIONS_PG_HOST": "127.0.0.1",
        "DECISIONS_PG_PORT": "9",
        "MEMPG_HOST": "127.0.0.1",
        "MEMPG_PORT": "9",
    }.items():
        monkeypatch.setenv(key, value)
    monkeypatch.delenv("CONFIG_PATH", raising=False)
    sys.modules.pop("main", None)
    sys.modules.pop("routes_extended", None)
    main = importlib.import_module("main")
    with TestClient(main.app) as client:  # runs the lifespan, which loads config.yaml
        assert isinstance(main.config, dict) and main.config
        resp = client.get("/login")
    assert resp.status_code == 200
    assert "<form" in resp.text.lower()


PAGES = ["/", "/memories", "/search", "/graph", "/decisions", "/analytics", "/tiers",
         "/knowledge", "/governance", "/sessions", "/explorer", "/system"]


def test_every_page_renders_for_a_logged_in_user(monkeypatch):
    """Starlette 1.0 (what a fresh image installs: fastapi pins starlette>=0.46 only)
    removed TemplateResponse(name, context); the old call raised TypeError on every page."""
    secret = "p" * 64
    monkeypatch.setenv("SESSION_SECRET", secret)
    monkeypatch.setenv("DASHBOARD_USER", "admin")
    monkeypatch.delenv("CONFIG_PATH", raising=False)
    sys.modules.pop("main", None)
    sys.modules.pop("routes_extended", None)
    main = importlib.import_module("main")
    client = TestClient(main.app, raise_server_exceptions=False)
    client.cookies.set("session", main.create_session_token(main.DASH_USER))
    bad = {}
    for path in PAGES:
        resp = client.get(path, follow_redirects=False)
        if resp.status_code != 200 or "<html" not in resp.text.lower():
            bad[path] = resp.status_code
    assert bad == {}
