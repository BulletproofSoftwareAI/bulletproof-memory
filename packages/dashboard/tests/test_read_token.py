"""Read-only token for the dashboard's panel routes (stack integration, item 3).

A second credential class, for a caller that only shows numbers (the bulletproofsoftware
stack's home page): ``Authorization: Bearer <token>`` where the token is read from
``DASHBOARD_READ_TOKEN_FILE``. It is accepted on exactly ``GET /api/stats``,
``GET /api/recent`` and ``GET /api/decisions`` (``/api/stats`` carries
``conflict_count``; there is no separate conflicts route) and refused with 403 on every
other route and method, even next to a valid session. It is compared in constant time
and never logged. Unset, nothing changes: a bearer header is ignored as before.
"""
import hashlib
import importlib
import logging
import os
import subprocess
import sys

import pytest
from fastapi.testclient import TestClient
from itsdangerous import URLSafeTimedSerializer

APP_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "app"))
TOKEN = "rd-" + hashlib.sha256(b"read-token-fixture").hexdigest()
SESSION = "k" * 48
ALLOWED = ["/api/stats", "/api/recent", "/api/decisions"]
QDRANT_OK = {"status": "ok", "result": {"points": [], "next_page_offset": None, "count": 0, "collections": []}}


def _load_main(monkeypatch, tmp_path, token=TOKEN, **env):
    for name in ("DASHBOARD_READ_TOKEN", "DASHBOARD_READ_TOKEN_FILE", "SESSION_SECRET", "SESSION_SECRET_FILE",
                 "BPM_REQUIRED_VARS", "DASHBOARD_USER", "DASHBOARD_USER_FILE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("SESSION_SECRET", SESSION)
    monkeypatch.setenv("DASHBOARD_USER", "admin")
    if token is not None:
        p = tmp_path / "read-token"
        p.write_text(token + "\n")
        p.chmod(0o600)
        monkeypatch.setenv("DASHBOARD_READ_TOKEN_FILE", str(p))
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    for mod in ("main", "routes_extended", "secret_files"):
        sys.modules.pop(mod, None)
    main = importlib.import_module("main")

    async def fake_qdrant(method, path, body=None, timeout=10):
        return QDRANT_OK

    monkeypatch.setattr(main, "qdrant_request", fake_qdrant)
    main._stats_cache["data"] = None
    return main


def _client(main):
    return TestClient(main.app, raise_server_exceptions=False)


def _bearer(t=TOKEN):
    return {"Authorization": f"Bearer {t}"}


def _session_cookie():
    return {"session": URLSafeTimedSerializer(SESSION).dumps("admin")}


@pytest.mark.parametrize("path", ALLOWED)
def test_token_reads_each_panel_route(monkeypatch, tmp_path, path):
    main = _load_main(monkeypatch, tmp_path)
    r = _client(main).get(path, headers=_bearer())
    assert r.status_code == 200, r.text


def test_panel_routes_take_their_query_parameters(monkeypatch, tmp_path):
    main = _load_main(monkeypatch, tmp_path)
    c = _client(main)
    assert c.get("/api/recent?limit=5", headers=_bearer()).status_code == 200
    assert c.get("/api/decisions?project=p&status=active", headers=_bearer()).status_code == 200


@pytest.mark.parametrize("method,path", [
    ("GET", "/api/memories"),
    ("GET", "/api/collections"),
    ("GET", "/api/audit"),
    ("GET", "/api/graph-data"),
    ("GET", "/api/pg2/tables"),
    ("GET", "/"),
    ("GET", "/memories"),
    ("POST", "/api/search"),
    ("PUT", "/api/memories/abc"),
    ("DELETE", "/api/memories/abc"),
    ("POST", "/api/stats"),
    ("HEAD", "/api/stats"),
    ("GET", "/api/stats/"),
])
def test_token_is_refused_everywhere_else(monkeypatch, tmp_path, method, path):
    main = _load_main(monkeypatch, tmp_path)
    r = _client(main).request(method, path, headers=_bearer(), follow_redirects=False)
    assert r.status_code == 403, (method, path, r.status_code)
    assert TOKEN not in r.text


def test_token_next_to_a_valid_session_is_still_refused_off_the_panel_routes(monkeypatch, tmp_path):
    main = _load_main(monkeypatch, tmp_path)
    c = _client(main)
    c.cookies.update(_session_cookie())
    assert c.get("/api/collections", headers=_bearer()).status_code == 403
    # Control: the same session without the token is let through by auth.
    assert c.get("/api/collections").status_code != 401


@pytest.mark.parametrize("value", [
    "Bearer wrong",
    f"Bearer {TOKEN}x",
    f"Bearer {TOKEN[:-1]}",
    f"Basic {TOKEN}",
    TOKEN,
    "Bearer ",
])
def test_anything_but_the_exact_bearer_token_is_not_the_read_class(monkeypatch, tmp_path, value):
    main = _load_main(monkeypatch, tmp_path)
    r = _client(main).get("/api/stats", headers={"Authorization": value})
    assert r.status_code == 401


def test_token_in_the_query_string_is_not_accepted(monkeypatch, tmp_path):
    main = _load_main(monkeypatch, tmp_path)
    assert _client(main).get(f"/api/stats?token={TOKEN}").status_code == 401


def test_non_matching_authorization_header_falls_back_to_the_session(monkeypatch, tmp_path):
    """A reverse proxy that forwards its own Authorization header must keep working."""
    main = _load_main(monkeypatch, tmp_path)
    c = _client(main)
    c.cookies.update(_session_cookie())
    r = c.get("/api/collections", headers={"Authorization": "Basic dXNlcjpwYXNz"})
    assert r.status_code != 401 and r.status_code != 403


def test_unset_token_changes_nothing(monkeypatch, tmp_path):
    main = _load_main(monkeypatch, tmp_path, token=None)
    assert main.READ_TOKEN_CONFIGURED is False
    assert _client(main).get("/api/stats", headers=_bearer()).status_code == 401


def test_compare_is_constant_time(monkeypatch, tmp_path):
    main = _load_main(monkeypatch, tmp_path)
    calls = []
    real = main.hmac.compare_digest

    def spy(a, b):
        calls.append((len(a), len(b)))
        return real(a, b)

    monkeypatch.setattr(main.hmac, "compare_digest", spy)
    _client(main).get("/api/stats", headers=_bearer("short"))
    assert calls, "the read token must be compared with hmac.compare_digest"
    assert all(a == b for a, b in calls), "compare fixed-length digests, not raw strings"


def test_token_is_never_logged(monkeypatch, tmp_path, caplog):
    main = _load_main(monkeypatch, tmp_path)
    c = _client(main)
    with caplog.at_level(logging.DEBUG):
        c.get("/api/stats", headers=_bearer())
        c.get("/api/collections", headers=_bearer())
        c.get("/api/stats", headers=_bearer(TOKEN + "x"))
    assert TOKEN not in caplog.text


def _start(env_overrides):
    env = {k: v for k, v in os.environ.items()
           if k not in ("DASHBOARD_READ_TOKEN", "DASHBOARD_READ_TOKEN_FILE", "BPM_REQUIRED_VARS")}
    env["SESSION_SECRET"] = SESSION
    env.update(env_overrides)
    return subprocess.run([sys.executable, "-c", "import main"], cwd=APP_DIR, env=env,
                          capture_output=True, text=True, timeout=60)


def test_token_in_the_environment_refuses_to_start():
    proc = _start({"DASHBOARD_READ_TOKEN": TOKEN})
    assert proc.returncode != 0
    assert "DASHBOARD_READ_TOKEN_FILE" in proc.stderr
    assert TOKEN not in proc.stderr


@pytest.mark.parametrize("content", ["short-token", "changeme-" + "a" * 40, "\n"])
def test_weak_token_file_refuses_to_start(tmp_path, content):
    p = tmp_path / "t"
    p.write_text(content)
    p.chmod(0o600)
    proc = _start({"DASHBOARD_READ_TOKEN_FILE": str(p)})
    assert proc.returncode != 0
    assert "DASHBOARD_READ_TOKEN" in proc.stderr
    assert content.strip() == "" or content.strip() not in proc.stderr


# Review finding 5: a presented read token is classified before the public-path bypass,
# so it is refused on the public routes too.
@pytest.mark.parametrize("method,path", [
    ("GET", "/health"),
    ("GET", "/login"),
    ("POST", "/login"),
    ("GET", "/logout"),
    ("GET", "/static/app.css"),
])
def test_token_is_refused_on_public_routes_too(monkeypatch, tmp_path, method, path):
    main = _load_main(monkeypatch, tmp_path)
    r = _client(main).request(method, path, headers=_bearer(), follow_redirects=False)
    assert r.status_code == 403, (method, path, r.status_code)


@pytest.mark.parametrize("path", ["/health", "/login"])
def test_public_routes_without_the_token_are_unchanged(monkeypatch, tmp_path, path):
    main = _load_main(monkeypatch, tmp_path)
    r = _client(main).get(path, follow_redirects=False)
    assert r.status_code == 200
