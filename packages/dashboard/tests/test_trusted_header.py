"""Trusted-header sign-in (bulletproofsoftware stack, Task 3.4, plan option 2).

The stack's front door signs the user in once and passes the name to the dashboard in a
header. ``DASHBOARD_TRUSTED_HEADER_FILE`` names a root-owned file holding that header's
name; the header is honoured only from a loopback socket peer and only when its value is
DASHBOARD_USER. Off by default; a file that fails a check refuses to start.

The tests run as an ordinary user, who cannot make a root-owned file. To reach the
checks after the owner check, they set ``trusted_header.REQUIRED_OWNER_UID`` to their own
uid before main.py is imported (directories of the path are then accepted when owned
by uid 0 or by that uid); the owner checks themselves are tested with the real value, or
with a system file owned by root.
"""
import hashlib
import importlib
import logging
import os
import secrets
import subprocess
import sys

import pytest
from fastapi.testclient import TestClient
from itsdangerous import URLSafeTimedSerializer

APP_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "app"))
DOCKERFILE = os.path.join(os.path.dirname(__file__), "..", "Dockerfile")
SESSION = "k" * 48
HEADER = "X-Remote-User"
USER = "admin"
LOOPBACK = ("127.0.0.1", 50000)
LOOPBACK6 = ("::1", 50000)
OUTSIDE = ("203.0.113.5", 50000)
QDRANT_OK = {"status": "ok", "result": {"points": [], "next_page_offset": None, "count": 0, "collections": []}}
_IS_ROOT = hasattr(os, "getuid") and os.getuid() == 0
_ENV = ("DASHBOARD_TRUSTED_HEADER", "DASHBOARD_TRUSTED_HEADER_FILE", "DASHBOARD_TRUSTED_HEADER_SECRET",
        "DASHBOARD_TRUSTED_HEADER_SECRET_FILE", "DASHBOARD_READ_TOKEN",
        "DASHBOARD_READ_TOKEN_FILE", "SESSION_SECRET", "SESSION_SECRET_FILE", "BPM_REQUIRED_VARS",
        "DASHBOARD_USER", "DASHBOARD_USER_FILE", "FORWARDED_ALLOW_IPS",
        "UVICORN_FORWARDED_ALLOW_IPS", "UVICORN_PROXY_HEADERS")


def _header_file(tmp_path, content=HEADER + "\n", mode=0o644, name="trusted-header"):
    p = os.path.join(os.path.realpath(tmp_path), name)
    with open(p, "w") as f:
        f.write(content)
    os.chmod(p, mode)
    return p


def _import_main(monkeypatch, owner_uid=None, **env):
    for name in _ENV:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("SESSION_SECRET", SESSION)
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    for mod in ("main", "routes_extended", "secret_files", "trusted_header"):
        sys.modules.pop(mod, None)
    th = importlib.import_module("trusted_header")
    if owner_uid is not None:
        monkeypatch.setattr(th, "REQUIRED_OWNER_UID", owner_uid)
    return importlib.import_module("main")


def _load_main(monkeypatch, tmp_path, mode_on=True, **env):
    if mode_on and "DASHBOARD_TRUSTED_HEADER_FILE" not in env:
        env["DASHBOARD_TRUSTED_HEADER_FILE"] = _header_file(tmp_path)
    env.setdefault("DASHBOARD_USER", USER)  # there is no preset name
    main = _import_main(monkeypatch, owner_uid=os.getuid(), **env)

    async def fake_qdrant(method, path, body=None, timeout=10):
        return QDRANT_OK

    monkeypatch.setattr(main, "qdrant_request", fake_qdrant)
    main._stats_cache["data"] = None
    return main


def _client(main, peer=LOOPBACK, app=None):
    return TestClient(app or main.app, raise_server_exceptions=False, client=peer, follow_redirects=False)


def _hdr(value=USER, **extra):
    return {HEADER: value, **extra}


def _cookie():
    return {"session": URLSafeTimedSerializer(SESSION).dumps(USER)}


def _is_signed_out(r):
    return r.status_code == 401 or (r.status_code in (302, 303, 307) and r.headers.get("location") == "/login")


# --- mode off ------------------------------------------------------------------------

def test_mode_off_ignores_the_header_and_still_requires_login(monkeypatch, tmp_path):
    main = _load_main(monkeypatch, tmp_path, mode_on=False)
    assert main.TRUSTED_HEADER is None
    c = _client(main)
    assert c.get("/api/stats", headers=_hdr()).status_code == 401
    r = c.get("/", headers=_hdr())
    assert r.status_code == 307 and r.headers["location"] == "/login"
    assert c.get("/login", headers=_hdr()).status_code == 200  # the login form, not a redirect


def test_empty_setting_is_off(monkeypatch, tmp_path):
    main = _load_main(monkeypatch, tmp_path, mode_on=False, DASHBOARD_TRUSTED_HEADER_FILE="")
    assert main.TRUSTED_HEADER is None
    assert _client(main).get("/api/stats", headers=_hdr()).status_code == 401


# --- mode on, loopback peer, the configured user ---------------------------------------

@pytest.mark.parametrize("peer", [LOOPBACK, LOOPBACK6])
def test_mode_on_loopback_peer_with_the_user_is_signed_in_without_a_second_login(monkeypatch, tmp_path, peer):
    main = _load_main(monkeypatch, tmp_path)
    assert main.TRUSTED_HEADER == HEADER
    c = _client(main, peer)
    r = c.get("/api/stats", headers=_hdr())
    assert r.status_code == 200, r.text
    page = c.get("/", headers=_hdr())
    assert page.status_code == 200
    # Already signed in: the login page sends the user on instead of asking again.
    login = c.get("/login", headers=_hdr())
    assert login.status_code == 307 and login.headers["location"] == "/"
    # No long-lived cookie is issued from the header: it is checked on every request.
    for resp in (r, page, login):
        assert "set-cookie" not in resp.headers
    assert not c.cookies
    # The next request without the header is signed out again.
    assert c.get("/api/stats").status_code == 401


def test_header_name_is_matched_in_any_case(monkeypatch, tmp_path):
    main = _load_main(monkeypatch, tmp_path)
    assert _client(main).get("/api/stats", headers={HEADER.lower(): USER}).status_code == 200


def _plain_get_routes(main):
    out = []
    for route in main.app.routes:
        path = getattr(route, "path", "")
        if "GET" in (getattr(route, "methods", None) or ()) and "{" not in path:
            if path not in ("/login", "/logout", "/health") and not path.startswith("/static"):
                out.append(path)
    return sorted(set(out))


def test_header_opens_every_route_the_cookie_login_opens(monkeypatch, tmp_path):
    # The cookie's answers come from the dashboard with the mode off (with it on, no
    # cookie is accepted); the header's from the same code with the mode on.
    off = _load_main(monkeypatch, tmp_path, mode_on=False)
    routes = _plain_get_routes(off)
    assert len(routes) > 10, routes
    with_cookie = _client(off)
    with_cookie.cookies.update(_cookie())
    by_cookie = {}
    for path in routes:
        assert _is_signed_out(_client(off).get(path)), path
        r = with_cookie.get(path)
        assert not _is_signed_out(r), path
        by_cookie[path] = r.status_code
    on = _load_main(monkeypatch, tmp_path)
    assert _plain_get_routes(on) == routes
    with_header = _client(on)
    anonymous = _client(on)
    for path in routes:
        assert _is_signed_out(anonymous.get(path)), path
        b = with_header.get(path, headers=_hdr())
        assert b.status_code == by_cookie[path], (path, by_cookie[path], b.status_code)


def test_header_opens_the_write_routes_too(monkeypatch, tmp_path):
    main = _load_main(monkeypatch, tmp_path)
    c = _client(main)
    for method, path in (("PUT", "/api/memories/abc"), ("DELETE", "/api/memories/abc"), ("POST", "/api/search")):
        assert c.request(method, path).status_code == 401, (method, path)
        assert c.request(method, path, headers=_hdr()).status_code != 401, (method, path)


def test_the_start_log_names_the_setting_not_the_header(monkeypatch, tmp_path, caplog):
    """The line saying the mode is on names the setting the header comes from; the header
    name itself is half of what signs a loopback peer in and stays out of the log."""
    caplog.set_level(logging.INFO, logger="memory-dashboard")
    main = _load_main(monkeypatch, tmp_path)
    assert main.TRUSTED_HEADER == HEADER
    lines = [r.getMessage() for r in caplog.records if r.name == "memory-dashboard"]
    assert any("Trusted-header sign-in is on" in line and "DASHBOARD_TRUSTED_HEADER_FILE" in line for line in lines)
    assert HEADER.lower() not in caplog.text.lower()


# --- the front door's secret beside the header (optional) --------------------------------

SECRET_HEADER = "X-Dashboard-Proxy-Secret"


def _with_secret(monkeypatch, tmp_path, content=None, mode=0o600, **env):
    value = secrets.token_hex(32)
    path = _header_file(tmp_path, content=(value + "\n") if content is None else content, mode=mode, name="proxy-value")
    return value, _load_main(monkeypatch, tmp_path, DASHBOARD_TRUSTED_HEADER_SECRET_FILE=path, **env)


def test_with_a_secret_the_header_alone_no_longer_signs_in(monkeypatch, tmp_path, caplog):
    caplog.set_level(logging.INFO)
    value, main = _with_secret(monkeypatch, tmp_path)
    c = _client(main)
    assert c.get("/api/stats", headers=_hdr(**{SECRET_HEADER: value})).status_code == 200
    wrong = [{}, {SECRET_HEADER: ""}, {SECRET_HEADER: value[:-1]}, {SECRET_HEADER: value + "x"},
             {SECRET_HEADER: value.upper() if value.upper() != value else "x" * 64}, {SECRET_HEADER: USER}]
    for extra in wrong:
        assert c.get("/api/stats", headers=_hdr(**extra)).status_code == 401, len(extra)
        assert c.put("/api/memories/abc", headers=_hdr(**extra)).status_code == 401, len(extra)
    twice = [(HEADER, USER), (SECRET_HEADER, value), (SECRET_HEADER, value)]
    assert c.get("/api/stats", headers=twice).status_code == 401
    # The secret alone signs nobody in, nor does it from outside.
    assert c.get("/api/stats", headers={SECRET_HEADER: value}).status_code == 401
    assert _client(main, OUTSIDE).get("/api/stats", headers=_hdr(**{SECRET_HEADER: value})).status_code == 401
    assert value not in caplog.text


def test_without_a_secret_the_header_signs_in_as_before_and_the_log_says_so(monkeypatch, tmp_path, caplog):
    caplog.set_level(logging.INFO, logger="memory-dashboard")
    c = _client(_load_main(monkeypatch, tmp_path))
    assert c.get("/api/stats", headers=_hdr()).status_code == 200
    assert c.get("/api/stats", headers=_hdr(**{SECRET_HEADER: "anything"})).status_code == 200
    assert "DASHBOARD_TRUSTED_HEADER_SECRET_FILE is not set" in caplog.text


@pytest.mark.parametrize("content, mode, why", [
    ("", 0o600, "empty"), ("short", 0o600, "32 to 512"), ("a b" * 20, 0o600, "32 to 512"),
    ("line\n" * 20, 0o600, "32 to 512"), ("z" * 40, 0o644, "mode")])
def test_an_unusable_secret_refuses_to_start(monkeypatch, tmp_path, content, mode, why):
    with pytest.raises(SystemExit) as refused:
        _with_secret(monkeypatch, tmp_path, content=content, mode=mode)
    said = str(refused.value)
    assert "DASHBOARD_TRUSTED_HEADER_SECRET_FILE" in said and why in said
    assert not content or content not in said


def test_a_secret_that_would_not_be_asked_for_refuses_to_start(monkeypatch, tmp_path):
    with pytest.raises(SystemExit, match="set both or neither"):
        _with_secret(monkeypatch, tmp_path, mode_on=False)
    with pytest.raises(SystemExit, match="read only from DASHBOARD_TRUSTED_HEADER_SECRET_FILE"):
        _load_main(monkeypatch, tmp_path, DASHBOARD_TRUSTED_HEADER_SECRET="z" * 40)
    with pytest.raises(SystemExit, match="choose a dedicated name"):
        _load_main(monkeypatch, tmp_path, DASHBOARD_TRUSTED_HEADER_FILE=_header_file(tmp_path, "X-Dashboard-Proxy-Secret"))


# --- mode on, anything else is no header ------------------------------------------------

@pytest.mark.parametrize("value", ["root", "Admin", "ADMIN", "admin ", " admin", "admin,admin", "adminx",
                                   "admi", "", "admin\t"])
def test_mode_on_loopback_peer_with_another_value_is_ignored(monkeypatch, tmp_path, value):
    main = _load_main(monkeypatch, tmp_path)
    c = _client(main)
    assert c.get("/api/stats", headers=_hdr(value)).status_code == 401
    r = c.get("/", headers=_hdr(value))
    assert r.status_code == 307 and r.headers["location"] == "/login"


def test_another_value_never_becomes_a_user(monkeypatch, tmp_path):
    main = _load_main(monkeypatch, tmp_path, DASHBOARD_USER="operator")
    c = _client(main)
    assert c.get("/api/stats", headers=_hdr("admin")).status_code == 401
    assert c.get("/api/stats", headers=_hdr("operator")).status_code == 200


def test_two_copies_of_the_header_are_ignored(monkeypatch, tmp_path):
    """A proxy that appends its copy next to the client's, instead of replacing it,
    leaves two: which one is the front door's cannot be told, so neither counts."""
    main = _load_main(monkeypatch, tmp_path)
    c = _client(main)
    r = c.get("/api/stats", headers=[(HEADER, USER), (HEADER, USER)])
    assert r.status_code == 401


@pytest.mark.parametrize("peer", [OUTSIDE, ("10.0.0.7", 1), ("172.17.0.1", 1), ("127.0.0.2", 1),
                                  ("::ffff:127.0.0.1", 1), ("localhost", 1), ("testclient", 1)])
def test_mode_on_non_loopback_peer_is_ignored(monkeypatch, tmp_path, peer):
    """A forged header from outside: handled exactly as with no header."""
    main = _load_main(monkeypatch, tmp_path)
    c = _client(main, peer)
    assert c.get("/api/stats", headers=_hdr()).status_code == 401
    r = c.get("/", headers=_hdr())
    assert r.status_code == 307 and r.headers["location"] == "/login"
    assert c.get("/login", headers=_hdr()).status_code == 403  # no password form in header mode


def test_mode_off_a_cookie_is_handled_as_without_the_header(monkeypatch, tmp_path):
    main = _load_main(monkeypatch, tmp_path, mode_on=False)
    for peer in (LOOPBACK, OUTSIDE):
        c = _client(main, peer)
        c.cookies.update(_cookie())
        assert c.get("/api/stats", headers=_hdr("root")).status_code == 200
        assert c.get("/api/stats").status_code == 200


def test_mode_on_a_cookie_made_before_is_refused(monkeypatch, tmp_path):
    """In header mode the header is the only way in: a dashboard cookie (made with the
    password form before the mode was turned on, or by anyone holding the session
    signing key) is not accepted, from loopback or from outside."""
    main = _load_main(monkeypatch, tmp_path)
    for peer in (LOOPBACK, OUTSIDE):
        c = _client(main, peer)
        c.cookies.update(_cookie())
        assert c.get("/api/stats").status_code == 401, peer
        r = c.get("/")
        assert r.status_code == 307 and r.headers["location"] == "/login"
        assert c.get("/login").status_code == 403
    c = _client(main, OUTSIDE)
    c.cookies.update(_cookie())
    assert c.get("/api/stats", headers=_hdr()).status_code == 401
    c = _client(main, LOOPBACK)
    c.cookies.update(_cookie())
    assert c.get("/api/stats", headers=_hdr()).status_code == 200  # the header, not the cookie


def _forged_xff_requests(c):
    for xff in ("127.0.0.1", "::1", "127.0.0.1, 127.0.0.1", "203.0.113.9, 127.0.0.1"):
        yield c.get("/api/stats", headers=_hdr(**{"X-Forwarded-For": xff})), xff
    for extra in ({"X-Real-IP": "127.0.0.1"}, {"Forwarded": "for=127.0.0.1"}):
        yield c.get("/api/stats", headers=_hdr(**extra)), extra


def test_x_forwarded_for_claiming_loopback_from_outside_is_ignored(monkeypatch, tmp_path):
    """Two layers. Bare app: guards against the dashboard ever reading X-Forwarded-For,
    X-Real-IP or Forwarded itself (the mutant that takes the peer from X-Forwarded-For
    fails here). Through uvicorn's ProxyHeadersMiddleware with its default trusted list
    (127.0.0.1, ::1): a forged value from an outside peer does not move request.client."""
    from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

    main = _load_main(monkeypatch, tmp_path)
    for app in (None, ProxyHeadersMiddleware(main.app, trusted_hosts="127.0.0.1,::1")):
        for r, sent in _forged_xff_requests(_client(main, OUTSIDE, app=app)):
            assert r.status_code == 401, (app, sent)


def _uvicorn_app(app, args):
    """The ASGI app uvicorn would serve for this command line: the arguments parsed by
    uvicorn's own CLI, then uvicorn.Config(...).load(). Nothing is bound or dialled."""
    import uvicorn

    cli = importlib.import_module("uvicorn.main").main
    params = cli.make_context("uvicorn", list(args)).params
    config = uvicorn.Config(app, proxy_headers=params["proxy_headers"],
                            forwarded_allow_ips=params["forwarded_allow_ips"])
    config.load()
    return config.loaded_app


def _dockerfile_cmd():
    import json

    cmd = [line for line in open(DOCKERFILE).read().splitlines() if line.startswith("CMD ")]
    assert len(cmd) == 1
    argv = json.loads(cmd[0][4:])
    assert argv[:2] == ["uvicorn", "main:app"]
    return argv[1:]


def test_the_images_uvicorn_ignores_a_forged_x_forwarded_for(monkeypatch, tmp_path):
    """The image's CMD, parsed by uvicorn's CLI and loaded by uvicorn.Config, even with
    every peer trusted for X-Forwarded-For: a forged X-Forwarded-For: 127.0.0.1 from an
    outside peer does not sign in."""
    main = _load_main(monkeypatch, tmp_path)
    args = _dockerfile_cmd()
    served = _uvicorn_app(main.app, args)
    assert _client(main, OUTSIDE, app=served).get(
        "/api/stats", headers=_hdr(**{"X-Forwarded-For": "127.0.0.1"})).status_code == 401
    monkeypatch.setenv("FORWARDED_ALLOW_IPS", "*")
    wide = _uvicorn_app(main.app, args)
    for r, sent in _forged_xff_requests(_client(main, OUTSIDE, app=wide)):
        assert r.status_code == 401, sent
    # Control: the real loopback peer still signs in through the same app.
    assert _client(main, LOOPBACK, app=wide).get("/api/stats", headers=_hdr()).status_code == 200


def test_why_the_image_turns_proxy_headers_off(monkeypatch, tmp_path):
    """Mutant: the image's CMD without --no-proxy-headers, with FORWARDED_ALLOW_IPS
    widened: the forged X-Forwarded-For becomes request.client and the header signs in.
    Hence the flag in the image, and the start refusal when FORWARDED_ALLOW_IPS is set."""
    main = _load_main(monkeypatch, tmp_path)
    args = [a for a in _dockerfile_cmd() if a != "--no-proxy-headers"]
    monkeypatch.setenv("FORWARDED_ALLOW_IPS", "*")
    served = _uvicorn_app(main.app, args)
    assert _client(main, OUTSIDE, app=served).get(
        "/api/stats", headers=_hdr(**{"X-Forwarded-For": "127.0.0.1"})).status_code == 200


@pytest.mark.parametrize("name,value", [
    ("FORWARDED_ALLOW_IPS", "*"), ("FORWARDED_ALLOW_IPS", "127.0.0.1"), ("FORWARDED_ALLOW_IPS", ""),
    ("UVICORN_FORWARDED_ALLOW_IPS", "*"), ("UVICORN_FORWARDED_ALLOW_IPS", ""),
    ("UVICORN_PROXY_HEADERS", "true"), ("UVICORN_PROXY_HEADERS", "1"), ("UVICORN_PROXY_HEADERS", "")])
def test_uvicorns_proxy_settings_in_the_environment_refuse_to_start(monkeypatch, tmp_path, name, value):
    msg = _refused(monkeypatch, _header_file(tmp_path), **{name: value})
    assert f"and so is {name}:" in msg and "--no-proxy-headers" in msg


@pytest.mark.parametrize("value", ["false", "False", "0", "no", "off"])
def test_uvicorns_proxy_headers_switched_off_starts(monkeypatch, tmp_path, value):
    assert _load_main(monkeypatch, tmp_path, UVICORN_PROXY_HEADERS=value).TRUSTED_HEADER == HEADER


def test_uvicorns_command_line_reads_both_names(monkeypatch):
    """Why the two names with the prefix are refused: uvicorn's own command line takes them."""
    import click
    from uvicorn.main import main as cli

    monkeypatch.setenv("UVICORN_FORWARDED_ALLOW_IPS", "*")
    monkeypatch.setenv("UVICORN_PROXY_HEADERS", "false")
    ctx: click.Context = cli.make_context("uvicorn", ["main:app"], auto_envvar_prefix="UVICORN")
    assert ctx.params["forwarded_allow_ips"] == "*" and ctx.params["proxy_headers"] is False


def test_forwarded_allow_ips_with_the_mode_off_changes_nothing(monkeypatch, tmp_path):
    main = _load_main(monkeypatch, tmp_path, mode_on=False, FORWARDED_ALLOW_IPS="*")
    assert main.TRUSTED_HEADER is None


def test_compare_is_constant_time_over_digests(monkeypatch, tmp_path):
    main = _load_main(monkeypatch, tmp_path)
    th = sys.modules["trusted_header"]
    calls = []
    real = th.hmac.compare_digest

    def spy(a, b):
        calls.append((len(a), len(b)))
        return real(a, b)

    monkeypatch.setattr(th.hmac, "compare_digest", spy)
    c = _client(main)
    c.get("/api/stats", headers=_hdr("a"))
    c.get("/api/stats", headers=_hdr(USER))
    assert len(calls) == 2
    assert all(a == b == hashlib.sha256().digest_size for a, b in calls)


def test_non_ascii_user_is_compared_on_the_bytes_sent(monkeypatch, tmp_path):
    main = _load_main(monkeypatch, tmp_path, DASHBOARD_USER="josé")
    c = _client(main)
    assert c.get("/api/stats", headers={HEADER: "josé".encode("utf-8")}).status_code == 200
    # The same name sent as latin-1 bytes is other bytes (the client used here always
    # sends UTF-8, so this one is checked at the function, with Starlette's decoding).
    th = sys.modules["trusted_header"]
    assert th.signed_in_user(HEADER, "127.0.0.1", [b"jos\xe9".decode("latin-1")], "josé") is None
    assert th.signed_in_user(HEADER, "127.0.0.1", ["josé".encode("utf-8").decode("latin-1")], "josé") == "josé"


# --- logout and the login form ---------------------------------------------------------

def test_logout_in_header_mode_is_harmless(monkeypatch, tmp_path):
    main = _load_main(monkeypatch, tmp_path)
    c = _client(main)
    r = c.get("/logout", headers=_hdr())
    assert r.status_code == 303 and r.headers["location"] == "/login"
    # The front door still sends the header, so the user is still signed in.
    nxt = c.get("/login", headers=_hdr())
    assert nxt.status_code == 307 and nxt.headers["location"] == "/"
    assert c.get("/api/stats", headers=_hdr()).status_code == 200
    # Without the header, logout and the login page are harmless too.
    assert c.get("/logout").status_code == 303
    assert c.get("/login").status_code == 403


@pytest.mark.parametrize("peer", [LOOPBACK, OUTSIDE])
def test_password_form_is_refused_in_header_mode(monkeypatch, tmp_path, peer):
    main = _load_main(monkeypatch, tmp_path)
    monkeypatch.setattr(main, "DASH_PASS_HASH", main.hash_password("pw-for-test", iterations=1000))
    c = _client(main, peer)
    page = c.get("/login")
    assert page.status_code == 403 and "front door" in page.text and "<form" not in page.text
    for headers in ({}, _hdr()):
        r = c.post("/login", data={"username": USER, "password": "pw-for-test"}, headers=headers)
        assert r.status_code == 403, headers
        assert "front door" in r.json()["error"]
        assert "set-cookie" not in r.headers
    # A malformed form is refused the same way, before any form parsing.
    assert c.post("/login", data={}).status_code == 403
    assert not c.cookies


def test_login_form_still_works_with_the_mode_off(monkeypatch, tmp_path):
    main = _load_main(monkeypatch, tmp_path, mode_on=False)
    monkeypatch.setattr(main, "DASH_PASS_HASH", main.hash_password("pw-for-test", iterations=1000))
    c = _client(main, OUTSIDE)
    assert c.get("/login").status_code == 200
    r = c.post("/login", data={"username": USER, "password": "pw-for-test"})
    assert r.status_code == 303 and r.headers["location"] == "/"
    assert c.get("/api/stats").status_code == 200
    bad = _client(main, OUTSIDE).post("/login", data={"username": USER, "password": "wrong"})
    assert bad.headers["location"] == "/login?error=invalid"


# --- the file is read once, at start ---------------------------------------------------

def test_file_is_read_once_at_start(monkeypatch, tmp_path):
    p = _header_file(tmp_path)
    main = _load_main(monkeypatch, tmp_path, DASHBOARD_TRUSTED_HEADER_FILE=p)
    with open(p, "w") as f:
        f.write("X-Other-User\n")
    c = _client(main)
    assert c.get("/api/stats", headers=_hdr()).status_code == 200
    assert c.get("/api/stats", headers={"X-Other-User": USER}).status_code == 401


@pytest.mark.parametrize("content", [HEADER, HEADER + "\n", HEADER + "\r\n", "a", "A" * 64, "x-1-2"])
def test_accepted_file_contents(monkeypatch, tmp_path, content):
    main = _load_main(monkeypatch, tmp_path, DASHBOARD_TRUSTED_HEADER_FILE=_header_file(tmp_path, content))
    assert main.TRUSTED_HEADER == content.rstrip("\r\n")


@pytest.mark.parametrize("mode", [0o644, 0o444, 0o600, 0o640, 0o400, 0o744, 0o700])
def test_accepted_modes(monkeypatch, tmp_path, mode):
    main = _load_main(monkeypatch, tmp_path, DASHBOARD_TRUSTED_HEADER_FILE=_header_file(tmp_path, mode=mode))
    assert main.TRUSTED_HEADER == HEADER


# --- start refused --------------------------------------------------------------------

def _refused(monkeypatch, path, **env):
    env.setdefault("DASHBOARD_USER", USER)
    with pytest.raises(SystemExit) as exc:
        _import_main(monkeypatch, owner_uid=os.getuid(), DASHBOARD_TRUSTED_HEADER_FILE=path, **env)
    msg = str(exc.value.code)
    assert msg.startswith("memory-dashboard: refusing to start: ")
    return msg


@pytest.mark.parametrize("mode", [0o664, 0o646, 0o666, 0o662, 0o606, 0o620, 0o602, 0o777])
def test_group_or_other_writable_file_refuses_to_start(monkeypatch, tmp_path, mode):
    msg = _refused(monkeypatch, _header_file(tmp_path, mode=mode))
    assert "DASHBOARD_TRUSTED_HEADER_FILE" in msg and "write" in msg


@pytest.mark.parametrize("mode", [0o4644, 0o2644, 0o1644, 0o645, 0o654, 0o655, 0o4444, 0o641, 0o610])
def test_setuid_setgid_sticky_or_execute_file_refuses_to_start(monkeypatch, tmp_path, mode):
    p = _header_file(tmp_path)
    try:
        os.chmod(p, mode)
    except OSError:
        pass  # a kernel may refuse the sticky bit on a file; skipped below
    if os.stat(p).st_mode & 0o7777 != mode:
        pytest.skip(f"this filesystem does not keep mode {mode:04o} for this user")
    msg = _refused(monkeypatch, p)
    assert f"{mode:04o}" in msg and "setuid" in msg


def _subdir(tmp_path, name, mode):
    d = os.path.join(os.path.realpath(tmp_path), name)
    os.mkdir(d)
    _header_file(d)
    os.chmod(d, mode)
    return os.path.join(d, "trusted-header")


@pytest.mark.parametrize("mode", [0o770, 0o757, 0o777, 0o722, 0o775])
def test_group_or_other_writable_directory_refuses_to_start(monkeypatch, tmp_path, mode):
    msg = _refused(monkeypatch, _subdir(tmp_path, "d", mode))
    assert "directory" in msg and "writable by group or others" in msg


@pytest.mark.parametrize("mode", [0o1777, 0o1770, 0o755, 0o700, 0o750])
def test_sticky_or_unwritable_directory_is_accepted(monkeypatch, tmp_path, mode):
    p = _subdir(tmp_path, "d", mode)
    main = _load_main(monkeypatch, tmp_path, DASHBOARD_TRUSTED_HEADER_FILE=p)
    assert main.TRUSTED_HEADER == HEADER


def test_directory_writable_above_the_parent_refuses_to_start(monkeypatch, tmp_path):
    outer = os.path.join(os.path.realpath(tmp_path), "outer")
    os.mkdir(outer)
    inner = os.path.join(outer, "inner")
    os.mkdir(inner)
    _header_file(inner)
    os.chmod(outer, 0o777)
    msg = _refused(monkeypatch, os.path.join(inner, "trusted-header"))
    assert f"directory {outer} is writable" in msg


def test_directory_not_owned_by_root_refuses_to_start(monkeypatch, tmp_path):
    """With the owner rule set to a uid that owns nothing here, the first directory of
    the path owned by neither root nor that uid is refused before the file is opened."""
    p = _header_file(tmp_path)
    if _IS_ROOT:
        d = os.path.join(os.path.realpath(tmp_path), "d")
        os.mkdir(d)
        p = _header_file(d)
        os.chown(d, 65534, 65534)
    with pytest.raises(SystemExit) as exc:
        _import_main(monkeypatch, owner_uid=987654, DASHBOARD_TRUSTED_HEADER_FILE=p, DASHBOARD_USER=USER)
    msg = str(exc.value.code)
    assert "the directory" in msg and "must be owned by uid 0 (root)" in msg


def test_every_directory_from_the_root_down_is_checked(monkeypatch, tmp_path):
    p = _header_file(tmp_path)
    for mod in ("secret_files", "trusted_header"):
        sys.modules.pop(mod, None)
    th = importlib.import_module("trusted_header")
    monkeypatch.setattr(th, "REQUIRED_OWNER_UID", os.getuid())
    seen = []
    real = th._check_directory

    def spy(fd, shown):
        seen.append(shown)
        return real(fd, shown)

    monkeypatch.setattr(th, "_check_directory", spy)
    assert th.read_header_name(p) == HEADER
    parts = os.path.dirname(p).strip("/").split("/")
    assert seen == ["/"] + ["/" + "/".join(parts[: i + 1]) for i in range(len(parts))]


def test_symbolic_link_refuses_to_start(monkeypatch, tmp_path):
    target = _header_file(tmp_path)
    link = os.path.join(os.path.realpath(tmp_path), "link")
    os.symlink(target, link)
    msg = _refused(monkeypatch, link)
    assert "symbolic link" in msg


def test_link_in_a_directory_of_the_path_refuses_to_start(monkeypatch, tmp_path):
    real = os.path.join(os.path.realpath(tmp_path), "real")
    os.mkdir(real)
    _header_file(real)
    os.symlink(real, os.path.join(os.path.realpath(tmp_path), "dirlink"))
    msg = _refused(monkeypatch, os.path.join(os.path.realpath(tmp_path), "dirlink", "trusted-header"))
    assert "symbolic link" in msg


def test_hard_linked_file_refuses_to_start(monkeypatch, tmp_path):
    """A second name for the file is refused: a hard link someone made to another
    root-owned file would otherwise pass every other check."""
    target = _header_file(tmp_path)
    hard = os.path.join(os.path.realpath(tmp_path), "hard")
    os.link(target, hard)
    assert "2 hard links" in _refused(monkeypatch, hard)
    assert "2 hard links" in _refused(monkeypatch, target)


@pytest.mark.parametrize("content", [
    "", "\n", "\r\n", " ", "X Remote User", " X-Remote-User", "X-Remote-User ", "X-Remote-User\n\n",
    "X-Remote-User\nX-Other\n", "X_Remote_User", "X-Remote-User:", "A" * 65, "X-Remöte",
    "X-Remote-User\x00", "\nX-Remote-User", "X-Remote-User\r",
])
def test_bad_or_empty_name_refuses_to_start(monkeypatch, tmp_path, content):
    msg = _refused(monkeypatch, _header_file(tmp_path, content))
    assert "DASHBOARD_TRUSTED_HEADER_FILE" in msg
    if content.strip():
        assert content.strip() not in msg  # the content is not echoed
    if content == "":
        assert "the file is empty" in msg


@pytest.mark.parametrize("name", ["Authorization", "cookie", "Host", "X-Forwarded-For", "x-real-ip", "Forwarded"])
def test_a_header_clients_or_proxies_set_refuses_to_start(monkeypatch, tmp_path, name):
    msg = _refused(monkeypatch, _header_file(tmp_path, name + "\n"))
    assert "dedicated name" in msg
    assert name in msg  # a well-known header name, not a secret: named so it can be fixed


def test_directory_missing_and_oversized_refuse_to_start(monkeypatch, tmp_path):
    d = os.path.join(os.path.realpath(tmp_path), "d")
    os.mkdir(d)
    assert "regular file" in _refused(monkeypatch, d)
    assert "cannot be opened" in _refused(monkeypatch, os.path.join(os.path.realpath(tmp_path), "absent"))
    assert "larger" in _refused(monkeypatch, _header_file(tmp_path, "A" * 300))


def test_header_name_in_the_environment_refuses_to_start(monkeypatch, tmp_path):
    msg = _refused(monkeypatch, _header_file(tmp_path), DASHBOARD_TRUSTED_HEADER=HEADER)
    assert "DASHBOARD_TRUSTED_HEADER_FILE" in msg
    with pytest.raises(SystemExit):
        _import_main(monkeypatch, DASHBOARD_TRUSTED_HEADER=HEADER)


def test_empty_dashboard_user_refuses_to_start(monkeypatch, tmp_path):
    msg = _refused(monkeypatch, _header_file(tmp_path), DASHBOARD_USER="")
    assert "DASHBOARD_USER" in msg


def test_unset_dashboard_user_refuses_to_start_instead_of_defaulting_to_admin(monkeypatch, tmp_path):
    with pytest.raises(SystemExit) as exc:
        _import_main(monkeypatch, owner_uid=os.getuid(), DASHBOARD_TRUSTED_HEADER_FILE=_header_file(tmp_path))
    msg = str(exc.value.code)
    assert "DASHBOARD_USER is not" in msg and "explicitly" in msg


def test_dashboard_user_from_a_file_is_explicit(monkeypatch, tmp_path):
    u = os.path.join(os.path.realpath(tmp_path), "user")
    with open(u, "w") as f:
        f.write("operator\n")
    os.chmod(u, 0o600)
    main = _load_main(monkeypatch, tmp_path, DASHBOARD_USER_FILE=u, DASHBOARD_USER="")
    assert main.DASH_USER == "operator"
    assert _client(main).get("/api/stats", headers=_hdr("operator")).status_code == 200


def _root_owned_system_file():
    for p in ("/etc/hosts", "/private/etc/hosts", "/etc/passwd", "/private/etc/passwd"):
        try:
            st = os.lstat(p)
        except OSError:
            continue
        if (os.path.realpath(p) == p and os.path.isfile(p) and st.st_uid == 0 and st.st_nlink == 1
                and not st.st_mode & 0o7033):
            return p
    return None


def test_file_not_owned_by_the_required_uid_refuses_to_start(monkeypatch, tmp_path):
    """In process, on the file's owner: as an ordinary user, a root-owned system file in
    root-owned directories with the owner rule set to the test's uid; as root, a file
    handed to uid 65534 with the real rule."""
    if _IS_ROOT:
        p = _header_file(tmp_path)
        os.chown(p, 65534, 65534)
        owner, uid = 0, 65534
    else:
        p = _root_owned_system_file()
        if p is None:
            pytest.skip("no root-owned 0644 system file without a link in its path")
        owner, uid = os.getuid(), 0
    with pytest.raises(SystemExit) as exc:
        _import_main(monkeypatch, owner_uid=owner, DASHBOARD_TRUSTED_HEADER_FILE=p, DASHBOARD_USER=USER)
    assert f"the file must be owned by uid {owner} (root); it is owned by uid {uid}" in str(exc.value.code)


def test_file_not_owned_by_root_refuses_to_start(tmp_path):
    """End to end with the real owner rule, in a fresh process: the file the test
    makes is not owned by uid 0 (as root, it is handed to another uid first)."""
    p = _header_file(tmp_path)
    if _IS_ROOT:
        os.chown(p, 65534, 65534)
    env = {k: v for k, v in os.environ.items() if k not in _ENV}
    env.update(SESSION_SECRET=SESSION, DASHBOARD_TRUSTED_HEADER_FILE=p, DASHBOARD_USER=USER)
    proc = subprocess.run([sys.executable, "-c", "import main"], cwd=APP_DIR, env=env,
                          capture_output=True, text=True, timeout=60)
    assert proc.returncode != 0
    # Not root: the test's own temporary directory is the first thing not owned by root.
    # Root: the file handed to uid 65534.
    assert "refusing to start: DASHBOARD_TRUSTED_HEADER_FILE: the " in proc.stderr
    assert "must be owned by uid 0 (root)" in proc.stderr
    # A log line as well as the exit message.
    assert "ERROR: refusing to start: DASHBOARD_TRUSTED_HEADER_FILE" in proc.stderr


def test_owner_rule_is_root_by_default():
    for mod in ("secret_files", "trusted_header"):
        sys.modules.pop(mod, None)
    th = importlib.import_module("trusted_header")
    assert th.REQUIRED_OWNER_UID == 0
    assert th.LOOPBACK_PEERS == frozenset({"127.0.0.1", "::1"})


def test_unset_setting_starts_in_a_fresh_process():
    env = {k: v for k, v in os.environ.items() if k not in _ENV}
    env["SESSION_SECRET"] = SESSION
    proc = subprocess.run([sys.executable, "-c", "import main; print(main.TRUSTED_HEADER)"], cwd=APP_DIR,
                          env=env, capture_output=True, text=True, timeout=60)
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout.strip() == "None"
