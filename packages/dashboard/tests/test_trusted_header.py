"""Trusted-header sign-in (bulletproofsoftware stack, Task 3.4, plan option 2).

The stack's front door signs the user in once and passes the name to the dashboard in a
header. ``DASHBOARD_TRUSTED_HEADER_FILE`` names a root-owned file holding that header's
name; the header is honoured only from a loopback socket peer and only when its value is
DASHBOARD_USER. Off by default; a file that fails a check refuses to start.

The tests run as an ordinary user, who cannot make a root-owned file. To reach the
checks after the owner check, they set ``trusted_header.REQUIRED_OWNER_UID`` to their own
uid before main.py is imported; the owner check itself is tested with the real value.
"""
import hashlib
import importlib
import os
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
_ENV = ("DASHBOARD_TRUSTED_HEADER", "DASHBOARD_TRUSTED_HEADER_FILE", "DASHBOARD_READ_TOKEN",
        "DASHBOARD_READ_TOKEN_FILE", "SESSION_SECRET", "SESSION_SECRET_FILE", "BPM_REQUIRED_VARS",
        "DASHBOARD_USER", "DASHBOARD_USER_FILE", "FORWARDED_ALLOW_IPS")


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
    main = _load_main(monkeypatch, tmp_path)
    routes = _plain_get_routes(main)
    assert len(routes) > 10, routes
    with_cookie = _client(main)
    with_cookie.cookies.update(_cookie())
    with_header = _client(main)
    anonymous = _client(main)
    for path in routes:
        a = with_cookie.get(path)
        b = with_header.get(path, headers=_hdr())
        assert _is_signed_out(anonymous.get(path)), path
        assert not _is_signed_out(a), path
        assert b.status_code == a.status_code, (path, a.status_code, b.status_code)


def test_header_opens_the_write_routes_too(monkeypatch, tmp_path):
    main = _load_main(monkeypatch, tmp_path)
    c = _client(main)
    for method, path in (("PUT", "/api/memories/abc"), ("DELETE", "/api/memories/abc"), ("POST", "/api/search")):
        assert c.request(method, path).status_code == 401, (method, path)
        assert c.request(method, path, headers=_hdr()).status_code != 401, (method, path)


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
    assert c.get("/login", headers=_hdr()).status_code == 200


def test_non_loopback_peer_with_a_cookie_is_handled_as_without_the_header(monkeypatch, tmp_path):
    main = _load_main(monkeypatch, tmp_path)
    c = _client(main, OUTSIDE)
    c.cookies.update(_cookie())
    assert c.get("/api/stats", headers=_hdr("root")).status_code == 200
    assert c.get("/api/stats").status_code == 200


@pytest.mark.parametrize("xff", ["127.0.0.1", "::1", "127.0.0.1, 127.0.0.1", "203.0.113.9, 127.0.0.1"])
def test_x_forwarded_for_claiming_loopback_from_outside_is_ignored(monkeypatch, tmp_path, xff):
    main = _load_main(monkeypatch, tmp_path)
    c = _client(main, OUTSIDE)
    for extra in ({"X-Forwarded-For": xff}, {"X-Real-IP": "127.0.0.1"}, {"Forwarded": "for=127.0.0.1"}):
        assert c.get("/api/stats", headers=_hdr(**extra)).status_code == 401, extra


def test_x_forwarded_for_through_uvicorns_default_proxy_middleware_is_ignored(monkeypatch, tmp_path):
    """uvicorn's default proxy-header handling trusts X-Forwarded-For only from 127.0.0.1
    and ::1, so a forged one from outside does not move the peer."""
    from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

    main = _load_main(monkeypatch, tmp_path)
    wrapped = ProxyHeadersMiddleware(main.app, trusted_hosts="127.0.0.1,::1")
    c = _client(main, OUTSIDE, app=wrapped)
    assert c.get("/api/stats", headers=_hdr(**{"X-Forwarded-For": "127.0.0.1"})).status_code == 401


def test_why_the_image_turns_proxy_headers_off(monkeypatch, tmp_path):
    """Mutant: with uvicorn's proxy headers on and FORWARDED_ALLOW_IPS widened, a forged
    X-Forwarded-For from outside becomes request.client and the header signs in. The
    image therefore runs uvicorn with --no-proxy-headers, so request.client is the TCP
    peer whatever FORWARDED_ALLOW_IPS says."""
    from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

    main = _load_main(monkeypatch, tmp_path)
    wrapped = ProxyHeadersMiddleware(main.app, trusted_hosts="*")
    c = _client(main, OUTSIDE, app=wrapped)
    assert c.get("/api/stats", headers=_hdr(**{"X-Forwarded-For": "127.0.0.1"})).status_code == 200
    cmd = [line for line in open(DOCKERFILE).read().splitlines() if line.startswith("CMD ")]
    assert len(cmd) == 1 and '"uvicorn"' in cmd[0]
    assert '"--no-proxy-headers"' in cmd[0]
    assert "--proxy-headers\"" not in cmd[0] and "forwarded-allow-ips" not in cmd[0]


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


def test_login_form_still_works_when_the_header_is_absent(monkeypatch, tmp_path):
    main = _load_main(monkeypatch, tmp_path)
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


@pytest.mark.parametrize("mode", [0o644, 0o444, 0o600, 0o640, 0o400])
def test_accepted_modes(monkeypatch, tmp_path, mode):
    main = _load_main(monkeypatch, tmp_path, DASHBOARD_TRUSTED_HEADER_FILE=_header_file(tmp_path, mode=mode))
    assert main.TRUSTED_HEADER == HEADER


# --- start refused --------------------------------------------------------------------

def _refused(monkeypatch, path, **env):
    with pytest.raises(SystemExit) as exc:
        _import_main(monkeypatch, owner_uid=os.getuid(), DASHBOARD_TRUSTED_HEADER_FILE=path, **env)
    msg = str(exc.value.code)
    assert msg.startswith("memory-dashboard: refusing to start: ")
    return msg


@pytest.mark.parametrize("mode", [0o664, 0o646, 0o666, 0o662, 0o606, 0o620, 0o602, 0o777])
def test_group_or_other_writable_file_refuses_to_start(monkeypatch, tmp_path, mode):
    msg = _refused(monkeypatch, _header_file(tmp_path, mode=mode))
    assert "DASHBOARD_TRUSTED_HEADER_FILE" in msg and "write" in msg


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


def test_hard_link_is_still_a_regular_file_and_keeps_the_checks(monkeypatch, tmp_path):
    target = _header_file(tmp_path, mode=0o664)
    hard = os.path.join(os.path.realpath(tmp_path), "hard")
    os.link(target, hard)
    assert "write" in _refused(monkeypatch, hard)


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


def test_file_not_owned_by_root_refuses_to_start(tmp_path):
    """End to end with the real owner rule, in a fresh process: the file the test
    makes is not owned by uid 0 (as root, it is handed to another uid first)."""
    p = _header_file(tmp_path)
    if _IS_ROOT:
        os.chown(p, 65534, 65534)
    env = {k: v for k, v in os.environ.items() if k not in _ENV}
    env.update(SESSION_SECRET=SESSION, DASHBOARD_TRUSTED_HEADER_FILE=p)
    proc = subprocess.run([sys.executable, "-c", "import main"], cwd=APP_DIR, env=env,
                          capture_output=True, text=True, timeout=60)
    assert proc.returncode != 0
    assert "refusing to start: DASHBOARD_TRUSTED_HEADER_FILE: the file must be owned by uid 0" in proc.stderr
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
