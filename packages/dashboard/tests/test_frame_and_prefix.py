"""Shown inside a front door's frame, under a path prefix, read-only (1.1.24).

A front door (the bulletproofsoftware stack's Caddy) can show these pages inside its own
frame at /memory/, on its own origin, with its own sign-in. Four settings and rules make
that work, each tested here:

* DASHBOARD_BASE_PATH: the prefix the front door strips before it relays a request. The
  routes and the auth rules still see the unprefixed path; only the URLs the pages write
  (links, fetches, redirects, the cookie's Path) carry the prefix. Empty: as before.
* Every answer carries ``frame-ancestors 'self'`` and a script policy in its
  ``Content-Security-Policy``, and ``X-Frame-Options: SAMEORIGIN``.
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
from test_template_xss import inline_scripts

SESSION = "k" * 48
QDRANT_OK = {"status": "ok", "result": {"points": [], "next_page_offset": None, "count": 0, "collections": []}}
PAGES = ["/", "/analytics", "/memories", "/search", "/tiers", "/knowledge", "/graph", "/decisions",
         "/governance", "/sessions", "/explorer", "/system"]
TEMPLATES = os.path.join(os.path.dirname(__file__), "..", "app", "templates")
_ENV = ("DASHBOARD_BASE_PATH", "DASHBOARD_READ_ONLY", "DASHBOARD_TRUSTED_HEADER", "DASHBOARD_TRUSTED_HEADER_FILE",
        "DASHBOARD_READ_TOKEN", "DASHBOARD_READ_TOKEN_FILE", "SESSION_SECRET", "SESSION_SECRET_FILE",
        "BPM_REQUIRED_VARS", "DASHBOARD_USER", "DASHBOARD_USER_FILE", "DASHBOARD_PASS_HASH", "FORWARDED_ALLOW_IPS")
USER = "admin"


def _import(monkeypatch, **env):
    for name in _ENV:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("SESSION_SECRET", SESSION)
    if USER is not None:
        monkeypatch.setenv("DASHBOARD_USER", USER)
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
    # routes_extended holds the functions main bound at import; the fake goes there too.
    monkeypatch.setitem(sys.modules["routes_extended"]._deps, "qdrant_request", fake_qdrant)
    sys.modules["routes_extended"]._col_cache["data"] = None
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


def _root_literals_without_base(script):
    """Every quoted string in a script that starts with '/' and a letter (a root path)
    and is not written right after ``BASE +``, or inside ``BASE + ( ... )`` on its line."""
    bad = []
    for line in script.splitlines():
        for m in re.finditer(r"""(['"])/[A-Za-z]""", line):
            before = line[:m.start()].rstrip()
            if before.endswith("BASE +") or before.endswith("BASE + (") or (
                    "BASE + (" in before and before.count("(") > before.count(")")):
                continue
            bad.append(line.strip())
    return bad


def test_no_script_writes_a_root_path_of_its_own():
    for name in sorted(os.listdir(TEMPLATES)):
        text = open(os.path.join(TEMPLATES, name)).read()
        for script in inline_scripts(text):
            assert _root_literals_without_base(script) == [], name


@pytest.mark.parametrize("line,hits", [("a.href = '/tiers';", 1), ('fetch("/decisions")', 1),
                                       ("var u = '/x' + BASE;", 1), ("x = cond ? '/api/a' : '/api/b';", 2)])
def test_the_root_path_scan_catches_a_path_written_without_base(line, hits):
    assert _root_literals_without_base(line) == [line] * hits


@pytest.mark.parametrize("line", ["fetch(BASE + '/api/x')", "var url = BASE + (k ? '/api/a' : '/api/b');",
                                  "url = BASE + '/api/c/' + encodeURIComponent(t) + '/' + x;"])
def test_the_root_path_scan_accepts_paths_after_base(line):
    assert _root_literals_without_base(line) == []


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


@pytest.mark.parametrize("path", ["/memories/", "/api/stats/", "/static", "/system/"])
def test_no_slash_redirect_is_made_since_it_would_leave_the_base(monkeypatch, path):
    main, _ = _load(monkeypatch, DASHBOARD_BASE_PATH="/memory")
    r = _client(main).get(path, cookies=_cookie())
    assert r.status_code == 404, (path, r.status_code, r.headers.get("location"))
    assert "location" not in r.headers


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


@pytest.mark.parametrize("path", ["/static/vendor/..%2f..%2fmain.py", "/static/..%2fmain.py",
                                  "/static/vendor/%2e%2e%2f%2e%2e%2fmain.py", "/static/vendor/",
                                  "/static/vendor/nothing.js"])
def test_static_serves_nothing_outside_its_files(monkeypatch, path):
    # Encoded so that the client does not normalise the path: each reaches the mount.
    main, _ = _load(monkeypatch)
    r = _client(main).get(path)
    assert r.status_code == 404, r.status_code
    assert "import" not in r.text


def test_static_bypass_is_the_directory_only(monkeypatch):
    # /static/... is public; a path that merely starts with "/static" is not.
    main, _ = _load(monkeypatch)

    async def page():
        return {"ok": True}

    main.app.add_api_route("/staticky-for-test", page)
    r = _client(main).get("/staticky-for-test")
    assert r.status_code == 307 and r.headers["location"] == "/login"


# ---------------------------------------------------------------------------
# Framing headers
# ---------------------------------------------------------------------------
def _assert_framed(r):
    policies = r.headers.get_list("content-security-policy")
    assert len(policies) == 1, r.headers
    policy = {d.split()[0]: d.split()[1:] for d in policies[0].split(";")}
    assert policy["frame-ancestors"] == ["'self'"], policy
    # The browser runs the dashboard's own files and what carries this answer's nonce, no other script.
    own, nonce = policy["script-src"]
    assert own == "'self'" and re.fullmatch(r"'nonce-[A-Za-z0-9_-]{24}'", nonce), policy
    assert policy["default-src"] == policy["connect-src"] == policy["form-action"] == ["'self'"]
    assert policy["object-src"] == policy["base-uri"] == ["'none'"]
    page = r.text if "text/html" in r.headers.get("content-type", "") else ""
    for tag in re.findall(r"<script\b[^>]*>", page, re.IGNORECASE):
        assert "src=" in tag or f'nonce="{nonce[7:-1]}"' in tag, tag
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
    # The read-only rule is off: the DELETE route itself runs and asks Qdrant.
    main, calls = _load(monkeypatch)
    r = _client(main).request("DELETE", "/api/memories/00000000-0000-4000-8000-000000000001", cookies=_cookie())
    assert "read-only" not in r.text
    assert calls.qdrant, "the route never ran"


def test_the_only_routes_that_write_are_the_ones_read_only_refuses(monkeypatch):
    # A new write route must be added to the read-only rule; this lists what exists.
    main, _ = _load(monkeypatch)
    non_get = set()
    for route in main.app.routes:
        for method in getattr(route, "methods", None) or ():
            if method not in ("GET", "HEAD"):
                non_get.add((method, route.path))
    assert non_get == {("POST", "/login"), ("POST", "/api/search"),
                       ("PUT", "/api/memories/{memory_id}"), ("DELETE", "/api/memories/{memory_id}"),
                       # ASI06 P0: operator trust actions; each refuses read-only mode itself.
                       ("POST", "/api/memories/{memory_id}/confirm"), ("POST", "/api/memories/{memory_id}/release"),
                       # Only for a person (team.ONLY_IN_TEAM_MODE). Sharing refuses read-only mode itself; the others change no memory.
                       ("POST", "/api/memories/{memory_id}/share"), ("POST", "/api/memories/{memory_id}/take-back"),
                       ("POST", "/api/rights"), ("POST", "/api/my-sessions"), ("POST", "/login/key"), ("POST", "/logout/everywhere")}
    assert {m for m, _ in non_get} - {"POST"} <= main._READ_ONLY_REFUSED_METHODS


def test_read_only_memories_page_has_no_edit_or_delete(monkeypatch):
    main, _ = _load(monkeypatch, DASHBOARD_READ_ONLY="true")
    html = _client(main).get("/memories", cookies=_cookie()).text
    assert "var READ_ONLY = true;" in html
    assert "Read-only here" in html
    for action in ("edit", "forget"):
        assert f"if (!READ_ONLY && may(m, '{action}')) {{" in html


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


# ---------------------------------------------------------------------------
# The honest lines: absence only when the store answered
# ---------------------------------------------------------------------------
@pytest.mark.parametrize("answer", [
    {"status": {"error": "Forbidden"}},
    {"error": "Qdrant is not reachable"},
    {"status": "ok", "result": None},
    {"status": "ok", "result": {"collections": "x"}},
])
@pytest.mark.parametrize("api", ["/api/tiers", "/api/knowledge", "/api/governance", "/api/sessions"])
def test_summary_says_the_store_did_not_answer(monkeypatch, api, answer):
    main = _import(monkeypatch)

    async def failing_qdrant(method, path, body=None, timeout=10):
        return answer

    import routes_extended
    monkeypatch.setitem(routes_extended._deps, "qdrant_request", failing_qdrant)
    routes_extended._col_cache["data"] = None
    d = _client(main).get(api, cookies=_cookie()).json()
    assert d["store_answered"] is False
    assert routes_extended._col_cache["data"] is None, "a failed listing must not be cached"


@pytest.mark.parametrize("api", ["/api/tiers", "/api/governance"])
def test_summary_says_the_store_answered_with_an_empty_listing(monkeypatch, api):
    main, _ = _load(monkeypatch)
    import routes_extended
    routes_extended._col_cache["data"] = None
    d = _client(main).get(api, cookies=_cookie()).json()
    assert d["store_answered"] is True
    assert d["cards"] and all(c["present"] is False for c in d["cards"])


def test_sessions_without_postgres_says_why(monkeypatch):
    main, _ = _load(monkeypatch)

    async def no_pool():
        return None

    monkeypatch.setattr(main, "ensure_mempg_pool", no_pool)
    import routes_extended
    monkeypatch.setitem(routes_extended._deps, "ensure_mempg_pool", no_pool)
    d = _client(main).get("/api/sessions", cookies=_cookie()).json()
    assert d["transcripts"]["available"] is False
    assert d["transcripts"]["error"] == "memory Postgres not connected"


def _stores_line(cards, answered):
    import json
    import shutil
    import subprocess

    if shutil.which("node") is None:
        pytest.skip("node is not installed")
    layout = open(os.path.join(TEMPLATES, "layout.html")).read()
    helpers = [s for s in inline_scripts(layout) if "function storesLine" in s]
    assert len(helpers) == 1
    js = helpers[0] + "\nconsole.log(JSON.stringify(storesLine(%s, %s)));" % (json.dumps(cards), json.dumps(answered))
    out = subprocess.run(["node", "-e", js], capture_output=True, text=True, timeout=30)
    assert out.returncode == 0, out.stderr
    return json.loads(out.stdout)


def _card(label, count=0, present=True, unknown=False):
    return {"label": label, "count": count, "present": present, "unknown": unknown}


def test_stores_line_when_the_store_did_not_answer():
    line = _stores_line([_card("A", present=False), _card("B", present=False)], False)
    assert line == ("Qdrant did not answer, so this page cannot say what its 2 Qdrant collections hold; "
                    "that does not mean they are missing.")


def test_stores_line_counts_only_qdrant_cards_when_qdrant_did_not_answer():
    pg = dict(_card("Session Transcripts", 4), notQdrant=True)
    line = _stores_line([_card("A", present=False), _card("B", present=False), pg], False)
    assert "its 2 Qdrant collections" in line


def _qdrant_answering(listing, count_answer):
    async def fake(method, path, body=None, timeout=10):
        if path == "/collections":
            return listing
        if path.endswith("/points/count"):
            if isinstance(count_answer, Exception):
                raise count_answer
            return count_answer
        if path.endswith("/points/scroll"):
            return {"status": "ok", "result": {"points": [], "next_page_offset": None}}
        return {"status": "ok", "result": {"config": {"params": {"vectors": {"size": 768}}}}}
    return fake


LISTING = {"status": "ok", "result": {"collections": [{"name": "memories_hot"}]}}


@pytest.mark.parametrize("count_answer", [
    {"status": {"error": "x"}, "http_status": 500},
    {"status": "ok", "result": None},
    {"status": "ok", "result": {"count": "7"}},
    {"status": "ok", "result": {}},
    RuntimeError("count failed"),
])
def test_a_count_qdrant_did_not_answer_is_unknown_not_empty(monkeypatch, count_answer):
    main, _ = _load(monkeypatch)
    import routes_extended
    monkeypatch.setitem(routes_extended._deps, "qdrant_request", _qdrant_answering(LISTING, count_answer))
    d = _client(main).get("/api/tiers", cookies=_cookie()).json()
    card = [c for c in d["cards"] if c["key"] == "memories_hot"][0]
    assert card["present"] is True and card["count"] == -1, card


def test_a_count_qdrant_answered_is_used(monkeypatch):
    main, _ = _load(monkeypatch)
    import routes_extended
    monkeypatch.setitem(routes_extended._deps, "qdrant_request",
                        _qdrant_answering(LISTING, {"status": "ok", "result": {"count": 0}}))
    d = _client(main).get("/api/tiers", cookies=_cookie()).json()
    card = [c for c in d["cards"] if c["key"] == "memories_hot"][0]
    assert card["present"] is True and card["count"] == 0


@pytest.mark.parametrize("api", ["/api/tiers", "/api/sessions", "/api/collections", "/api/collection/memories_hot"])
def test_qdrant_raising_on_the_listing_is_not_answered(monkeypatch, api):
    import httpx

    main, _ = _load(monkeypatch)
    import routes_extended

    async def unreachable(method, path, body=None, timeout=10):
        raise httpx.ConnectError("connection refused")

    monkeypatch.setitem(routes_extended._deps, "qdrant_request", unreachable)
    r = _client(main).get(api, cookies=_cookie())
    if api in ("/api/tiers", "/api/sessions"):
        assert r.status_code == 200 and r.json()["store_answered"] is False
    else:
        assert r.status_code == 503 and r.json() == {"error": "Qdrant did not answer"}
    assert routes_extended._col_cache["data"] is None


def test_stores_line_when_none_exists():
    line = _stores_line([_card("A", present=False), _card("B", present=False)], True)
    assert line == "None of the 2 collections this page reads exists in this store (A, B), so there is nothing to show here."


def test_stores_line_mixed():
    line = _stores_line([_card("Full", 3), _card("Empty", 0), _card("Gone", present=False),
                         _card("Uncounted", -1), _card("Pg", present=False, unknown=True)], True)
    assert line == ("1 of 5 collections this page reads hold items; 1 exist but are empty (Empty); "
                    "1 do not exist in this store (Gone); 2 could not be read (Uncounted, Pg).")


def test_stores_line_an_unreadable_card_is_never_called_missing():
    line = _stores_line([_card("Pg", present=False, unknown=True)], True)
    assert "do not exist" not in line and "None of" not in line
    assert "could not be read (Pg)" in line


# ---------------------------------------------------------------------------
# The Memories modal, run in the DOM harness: no Edit or Delete when read-only
# ---------------------------------------------------------------------------
MEMORIES = {
    "__click": True,  # open every row: the modal and its buttons are built
    "/api/projects": {"projects": []},
    "/api/tags": {"tags": []},
    "/api/memories": {"total": 1, "page": 1, "total_pages": 1, "memories": [
        {"id": "00000000-0000-4000-8000-000000000001", "content": "a memory", "full_content": "a memory",
         "type": "fact", "project": "p", "tags": [], "created_at": "2026-11-23T00:00:00Z"}]},
    "/api/audit": {"entries": []},
}


def _memories_page(tmp_path, read_only):
    import shutil

    import test_template_xss as txss

    if shutil.which("node") is None:
        pytest.skip("node is not installed")
    return txss._run("memories.html", dict(MEMORIES, __read_only=read_only), tmp_path)


def test_the_opened_memory_has_no_edit_or_delete_when_read_only(tmp_path):
    out = _memories_page(tmp_path, True)
    assert "Audit Log" in out["texts"], "the modal was never opened"
    assert "Edit" not in out["texts"] and "Delete" not in out["texts"]


def test_the_opened_memory_has_edit_and_delete_otherwise(tmp_path):
    out = _memories_page(tmp_path, False)
    assert "Audit Log" in out["texts"]
    assert "Edit" in out["texts"] and "Delete" in out["texts"]
