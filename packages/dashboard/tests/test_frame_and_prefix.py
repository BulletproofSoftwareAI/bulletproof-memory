"""Shown inside a front door's frame, under a path prefix, read-only (1.1.24).

A front door (the bulletproofsoftware stack's Caddy) can show these pages inside its own
frame at /memory/, on its own origin, with its own sign-in. Four settings and rules make
that work, each tested here:

* DASHBOARD_BASE_PATH: the prefix the front door strips before it relays a request. The
  routes and the auth rules still see the unprefixed path; only the URLs the pages write
  (links, fetches, redirects, the cookie's Path) carry the prefix. Empty: as before.
* Every answer carries ``Content-Security-Policy: frame-ancestors 'self'`` and
  ``X-Frame-Options: SAMEORIGIN``.
* Scripts come from /static/vendor/ (test_supply_chain_pins.py pins the files).
* DASHBOARD_READ_ONLY=true refuses PUT, PATCH and DELETE with 403 before any route runs,
  and the Memories page shows no Edit or Delete.
"""
import importlib
import os
import re
import sys

import pytest
from fastapi.testclient import TestClient
from itsdangerous import URLSafeTimedSerializer

import test_trusted_header as tth

SESSION = "k" * 48
QDRANT_OK = {"status": "ok", "result": {"points": [], "next_page_offset": None, "count": 0, "collections": []}}
PAGES = ["/", "/analytics", "/memories", "/search", "/tiers", "/knowledge", "/graph", "/decisions",
         "/governance", "/sessions", "/explorer", "/system"]
TEMPLATES = os.path.join(os.path.dirname(__file__), "..", "app", "templates")
_ENV = ("DASHBOARD_BASE_PATH", "DASHBOARD_READ_ONLY", "DASHBOARD_TRUSTED_HEADER", "DASHBOARD_TRUSTED_HEADER_FILE",
        "DASHBOARD_READ_TOKEN", "DASHBOARD_READ_TOKEN_FILE", "SESSION_SECRET", "SESSION_SECRET_FILE",
        "BPM_REQUIRED_VARS", "DASHBOARD_USER", "DASHBOARD_USER_FILE", "DASHBOARD_PASS_HASH", "FORWARDED_ALLOW_IPS")


def _import(monkeypatch, **env):
    for name in _ENV:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("SESSION_SECRET", SESSION)
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    for mod in ("main", "routes_extended", "secret_files", "trusted_header"):
        sys.modules.pop(mod, None)
    return importlib.import_module("main")


class Calls:
    def __init__(self):
        self.qdrant = []


def _load(monkeypatch, **env):
    main = _import(monkeypatch, **env)
    calls = Calls()

    async def fake_qdrant(method, path, body=None, timeout=10):
        calls.qdrant.append((method, path))
        return QDRANT_OK

    monkeypatch.setattr(main, "qdrant_request", fake_qdrant)
    main._stats_cache["data"] = None
    return main, calls


def _client(main):
    return TestClient(main.app, raise_server_exceptions=False, follow_redirects=False)


def _cookie(user="admin"):
    return {"session": URLSafeTimedSerializer(SESSION).dumps(user)}


def _urls(html):
    return re.findall(r"""\b(?:href|src|action)=["']([^"']*)["']""", html)


# ---------------------------------------------------------------------------
# DASHBOARD_BASE_PATH
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("value", ["memory", "/memory/", "/Memory", "/a/b", "/" + "a" * 33, "/mem ory",
                                   "/mem_ory", "//memory", "/", "/memory\n"])
def test_a_bad_base_path_refuses_to_start(monkeypatch, value):
    with pytest.raises(SystemExit) as exc:
        _import(monkeypatch, DASHBOARD_BASE_PATH=value)
    assert "DASHBOARD_BASE_PATH" in str(exc.value)


@pytest.mark.parametrize("value", ["", "/memory", "/m", "/memory-2", "/" + "a" * 32])
def test_a_good_base_path_starts(monkeypatch, value):
    main = _import(monkeypatch, DASHBOARD_BASE_PATH=value)
    assert main.BASE_PATH == value


@pytest.mark.parametrize("page", PAGES)
def test_every_page_writes_its_urls_under_the_base(monkeypatch, page):
    main, _ = _load(monkeypatch, DASHBOARD_BASE_PATH="/memory")
    r = _client(main).get(page, cookies=_cookie())
    assert r.status_code == 200, r.text
    assert 'var BASE = "/memory";' in r.text
    urls = _urls(r.text)
    assert urls, page
    for url in urls:
        assert url.startswith("/memory/"), (page, url)


@pytest.mark.parametrize("page", PAGES)
def test_without_a_base_the_pages_write_root_paths(monkeypatch, page):
    main, _ = _load(monkeypatch)
    r = _client(main).get(page, cookies=_cookie())
    assert r.status_code == 200, r.text
    assert 'var BASE = "";' in r.text
    for url in _urls(r.text):
        assert url.startswith("/") and not url.startswith("//"), (page, url)


def test_the_navigation_lists_all_twelve_pages_under_the_base(monkeypatch):
    main, _ = _load(monkeypatch, DASHBOARD_BASE_PATH="/memory")
    html = _client(main).get("/", cookies=_cookie()).text
    nav = set(re.findall(r'<a href="([^"]+)" class="nav-item', html))
    assert nav == {"/memory" + p for p in PAGES}


def test_no_script_writes_a_root_path_of_its_own():
    # Every URL a script builds starts from BASE: no fetch('/...'), no '/api...' or
    # link target that does not follow BASE +.
    for name in sorted(os.listdir(TEMPLATES)):
        text = open(os.path.join(TEMPLATES, name)).read()
        for script in re.findall(r"<script>(.*?)</script>", text, flags=re.S):
            for line in script.splitlines():
                if re.search(r"""['"]/(api|static|health|login|logout|graph|memories|search)\b""", line):
                    assert "BASE + " in line, (name, line.strip())


def test_the_summary_pages_fetch_their_api_under_the_base(monkeypatch):
    main, _ = _load(monkeypatch, DASHBOARD_BASE_PATH="/memory")
    html = _client(main).get("/governance", cookies=_cookie()).text
    assert 'var ENDPOINT = "/api/governance";' in html
    assert "fetch(BASE + ENDPOINT)" in html


def test_redirect_to_sign_in_carries_the_base(monkeypatch):
    main, _ = _load(monkeypatch, DASHBOARD_BASE_PATH="/memory")
    r = _client(main).get("/memories")
    assert r.status_code == 307
    assert r.headers["location"] == "/memory/login"


def test_signed_in_login_page_redirects_to_the_base(monkeypatch):
    main, _ = _load(monkeypatch, DASHBOARD_BASE_PATH="/memory")
    r = _client(main).get("/login", cookies=_cookie())
    assert r.status_code == 307
    assert r.headers["location"] == "/memory/"


def test_the_login_form_posts_under_the_base(monkeypatch):
    main, _ = _load(monkeypatch, DASHBOARD_BASE_PATH="/memory")
    html = _client(main).get("/login").text
    assert '<form method="post" action="/memory/login">' in html


def test_login_cookie_and_logout_use_the_base_as_path(monkeypatch):
    password = "correct horse battery staple"
    hashed = _import(monkeypatch).hash_password(password)
    main, _ = _load(monkeypatch, DASHBOARD_BASE_PATH="/memory", DASHBOARD_PASS_HASH=hashed)
    c = _client(main)
    r = c.post("/login", data={"username": "admin", "password": password})
    assert r.status_code == 303
    assert r.headers["location"] == "/memory/"
    assert "Path=/memory" in r.headers["set-cookie"]
    r = c.post("/login", data={"username": "admin", "password": "wrong"})
    assert r.headers["location"] == "/memory/login?error=invalid"
    r = c.get("/logout")
    assert r.status_code == 303
    assert r.headers["location"] == "/memory/login"
    assert "Path=/memory" in r.headers["set-cookie"]


def test_without_a_base_the_cookie_path_is_the_root(monkeypatch):
    main, _ = _load(monkeypatch)
    r = _client(main).get("/logout")
    assert r.headers["location"] == "/login"
    assert "Path=/" in r.headers["set-cookie"]


def test_the_read_token_routes_match_the_unprefixed_path_the_front_door_sends(monkeypatch, tmp_path):
    token = "rd-" + "0" * 40
    p = tmp_path / "read-token"
    p.write_text(token + "\n")
    p.chmod(0o600)
    main, _ = _load(monkeypatch, DASHBOARD_BASE_PATH="/memory", DASHBOARD_READ_TOKEN_FILE=str(p))
    r = _client(main).get("/api/stats", headers={"Authorization": f"Bearer {token}"})
    assert r.status_code == 200, r.text


# ---------------------------------------------------------------------------
# Static files
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("file", ["chart-4.4.7.umd.js", "d3-7.9.0.min.js"])
def test_the_vendored_scripts_are_served_without_a_session(monkeypatch, file):
    main, _ = _load(monkeypatch, DASHBOARD_BASE_PATH="/memory")
    r = _client(main).get(f"/static/vendor/{file}")
    assert r.status_code == 200
    assert "javascript" in r.headers["content-type"]
    with open(os.path.join(os.path.dirname(__file__), "..", "app", "static", "vendor", file), "rb") as f:
        assert r.content == f.read()


@pytest.mark.parametrize("path", ["/static/../main.py", "/static/%2e%2e/main.py", "/static/vendor/",
                                  "/static/vendor/nothing.js"])
def test_static_serves_nothing_outside_its_files(monkeypatch, path):
    main, _ = _load(monkeypatch)
    r = _client(main).get(path)
    # 404 from the static files, or (for a path the client normalises out of /static)
    # the sign-in redirect: never the file.
    assert r.status_code in (404, 307), r.status_code
    assert "import" not in r.text


# ---------------------------------------------------------------------------
# Framing headers
# ---------------------------------------------------------------------------
def _assert_framed(r):
    assert r.headers.get_list("content-security-policy") == ["frame-ancestors 'self'"], r.headers
    assert r.headers.get_list("x-frame-options") == ["SAMEORIGIN"], r.headers


@pytest.mark.parametrize("page", PAGES)
def test_every_page_may_be_framed_only_by_its_own_origin(monkeypatch, page):
    main, _ = _load(monkeypatch)
    r = _client(main).get(page, cookies=_cookie())
    assert r.status_code == 200
    _assert_framed(r)


@pytest.mark.parametrize("method,path,status", [
    ("GET", "/health", 200),
    ("GET", "/login", 200),
    ("GET", "/memories", 307),
    ("GET", "/api/stats", 401),
    ("GET", "/static/vendor/d3-7.9.0.min.js", 200),
    ("GET", "/nothing-here", 307),
    ("PUT", "/api/memories/x", 401),
])
def test_every_answer_carries_the_framing_headers(monkeypatch, method, path, status):
    main, _ = _load(monkeypatch)
    r = _client(main).request(method, path)
    assert r.status_code == status
    _assert_framed(r)


def test_the_barriers_own_500_carries_the_framing_headers(monkeypatch):
    main, _ = _load(monkeypatch)

    async def boom():
        raise RuntimeError("store text that must not leak")

    main.app.add_api_route("/api/boom-for-test", boom)
    r = _client(main).get("/api/boom-for-test", cookies=_cookie())
    assert r.status_code == 500
    assert r.json() == {"error": "Internal error"}
    _assert_framed(r)


def test_a_framing_header_a_route_set_is_replaced_not_doubled(monkeypatch):
    from fastapi.responses import PlainTextResponse

    main, _ = _load(monkeypatch)

    async def own():
        return PlainTextResponse("x", headers={"X-Frame-Options": "DENY",
                                               "Content-Security-Policy": "frame-ancestors 'none'"})

    main.app.add_api_route("/api/own-headers-for-test", own)
    _assert_framed(_client(main).get("/api/own-headers-for-test", cookies=_cookie()))


# ---------------------------------------------------------------------------
# DASHBOARD_READ_ONLY
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("value", ["1", "yes", "True", "on", " true", "false\n"])
def test_a_bad_read_only_value_refuses_to_start(monkeypatch, value):
    with pytest.raises(SystemExit) as exc:
        _import(monkeypatch, DASHBOARD_READ_ONLY=value)
    assert "DASHBOARD_READ_ONLY" in str(exc.value)


@pytest.mark.parametrize("value,expected", [("", False), ("false", False), ("true", True)])
def test_read_only_values(monkeypatch, value, expected):
    assert _import(monkeypatch, DASHBOARD_READ_ONLY=value).READ_ONLY is expected


@pytest.mark.parametrize("method", ["PUT", "PATCH", "DELETE"])
@pytest.mark.parametrize("path", ["/api/memories/abc", "/api/memories/abc?scope=all", "/", "/api/stats"])
def test_read_only_refuses_every_write_method_before_any_store_is_asked(monkeypatch, method, path):
    main, calls = _load(monkeypatch, DASHBOARD_READ_ONLY="true")
    r = _client(main).request(method, path, cookies=_cookie(), json={"content": "changed"})
    assert r.status_code == 403
    assert "read-only" in r.json()["error"]
    assert calls.qdrant == []


def test_read_only_still_reads(monkeypatch):
    main, _ = _load(monkeypatch, DASHBOARD_READ_ONLY="true")
    c = _client(main)
    assert c.get("/api/memories", cookies=_cookie()).status_code == 200
    assert c.get("/memories", cookies=_cookie()).status_code == 200


def test_read_only_still_searches(monkeypatch):
    main, _ = _load(monkeypatch, DASHBOARD_READ_ONLY="true")

    async def fake_embed(text):
        return [0.0] * 768

    async def fake_search(collection, vector, limit=20, score_threshold=0.5):
        return []

    monkeypatch.setattr(main, "embed_text", fake_embed)
    monkeypatch.setattr(main, "search_points", fake_search)
    r = _client(main).post("/api/search", cookies=_cookie(), json={"query": "q"})
    assert r.status_code == 200, r.text


def test_write_methods_pass_with_read_only_off(monkeypatch):
    # Not 403 from the read-only rule: the route itself answers (no point found here).
    main, _ = _load(monkeypatch)
    r = _client(main).request("DELETE", "/api/memories/abc", cookies=_cookie())
    assert r.status_code != 403 or "read-only" not in r.text


def test_the_only_routes_that_write_are_the_ones_read_only_refuses(monkeypatch):
    # A new write route must be added to the read-only rule; this lists what exists.
    main, _ = _load(monkeypatch)
    non_get = set()
    for route in main.app.routes:
        for method in getattr(route, "methods", None) or ():
            if method not in ("GET", "HEAD"):
                non_get.add((method, route.path))
    assert non_get == {("POST", "/login"), ("POST", "/api/search"),
                       ("PUT", "/api/memories/{memory_id}"), ("DELETE", "/api/memories/{memory_id}")}
    assert {m for m, _ in non_get} - {"POST"} <= main._READ_ONLY_REFUSED_METHODS


def test_read_only_memories_page_has_no_edit_or_delete(monkeypatch):
    main, _ = _load(monkeypatch, DASHBOARD_READ_ONLY="true")
    html = _client(main).get("/memories", cookies=_cookie()).text
    assert "var READ_ONLY = true;" in html
    assert "Read-only here" in html
    assert "if (!READ_ONLY) {" in html


def test_memories_page_without_read_only_keeps_its_controls(monkeypatch):
    main, _ = _load(monkeypatch)
    html = _client(main).get("/memories", cookies=_cookie()).text
    assert "var READ_ONLY = false;" in html
    assert "Read-only here" not in html
    assert "editBtn.textContent = 'Edit';" in html and "delBtn.textContent = 'Delete';" in html


# ---------------------------------------------------------------------------
# The front door's arrangement: the trusted header, a base and read-only together
# ---------------------------------------------------------------------------
def test_header_mode_with_base_and_read_only(monkeypatch, tmp_path):
    main = tth._load_main(monkeypatch, tmp_path, DASHBOARD_BASE_PATH="/memory", DASHBOARD_READ_ONLY="true")
    c = tth._client(main)
    r = c.get("/memories", headers=tth._hdr())
    assert r.status_code == 200
    _assert_framed(r)
    assert all(u.startswith("/memory/") for u in _urls(r.text))
    assert "set-cookie" not in r.headers
    r = c.request("DELETE", "/api/memories/abc", headers=tth._hdr())
    assert r.status_code == 403
    # Without the header nothing is open, and the redirect stays under the base.
    r = c.get("/memories")
    assert r.status_code == 307 and r.headers["location"] == "/memory/login"
