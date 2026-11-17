"""Final-review round 2, findings 1 and 2 (dashboard): no backend text in logs or responses.

A store that received a credential can send it back in its own error text: a Qdrant 500
body, a PostgreSQL ErrorResponse after asking for the password in cleartext. Real local
listeners on 127.0.0.1 only: an HTTP server that answers 500 with the api-key it
received (also upper-cased and truncated), and a minimal PostgreSQL wire fake that
requests a cleartext password and reflects it in an ErrorResponse (SQLSTATE 28P01). The
secret must appear nowhere (as written, case-folded, or by its first or last 6
characters): not in a response, not in the log. Same rule as the server
(packages/mcp-server/tests/backend-error-leak.test.ts).
"""
import asyncio
import errno
import importlib
import json
import logging
import os
import secrets
import socket
import struct
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from fastapi.testclient import TestClient

APP_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "app"))
if APP_DIR not in sys.path:
    sys.path.insert(0, APP_DIR)

SECRET = "Sk-" + secrets.token_hex(16)


def assert_no_leak(text, secret=SECRET):
    t, s = str(text).lower(), secret.lower()
    assert s not in t, "the secret"
    assert s[:6] not in t, "the secret's first 6 characters"
    assert s[-6:] not in t, "the secret's last 6 characters"


def test_the_leak_check_catches_every_form():
    for leaked in (SECRET, SECRET.upper(), SECRET[:6], "x" + SECRET[-7:]):
        with pytest.raises(AssertionError):
            assert_no_leak("error: " + leaked)
    assert_no_leak("Qdrant answered HTTP 500")


# --------------------------------------------------------------------------- listeners
class _EchoKey(BaseHTTPRequestHandler):
    hits = 0

    def _answer(self):
        type(self).hits += 1
        got = self.headers.get("api-key") or self.headers.get("x-api-key") or ""
        n = int(self.headers.get("content-length") or 0)
        if n:
            self.rfile.read(n)
        body = json.dumps({"status": {"error": f"bad key {got} {got.upper()} {got[:8]}"}, "time": 0}).encode()
        self.send_response(500)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = do_PUT = _answer

    def log_message(self, *a):
        pass


@pytest.fixture(scope="module")
def echo_http():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _EchoKey)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()
    srv.server_close()


def _pg_error(message):
    fields = b"SFATAL\0VFATAL\0C28P01\0" + b"M" + message.encode() + b"\0" + b"\0"
    return b"E" + struct.pack("!i", len(fields) + 4) + fields


def _recv_exact(conn, n):
    buf = b""
    while len(buf) < n:
        chunk = conn.recv(n - len(buf))
        if not chunk:
            raise ConnectionError
        buf += chunk
    return buf


def _serve_pg(conn, seen):
    try:
        while True:
            (length,) = struct.unpack("!i", _recv_exact(conn, 4))
            rest = _recv_exact(conn, length - 4)
            (code,) = struct.unpack("!i", rest[:4])
            if code == 80877103:  # SSLRequest: no TLS
                conn.sendall(b"N")
                continue
            break
        conn.sendall(b"R" + struct.pack("!ii", 8, 3))  # AuthenticationCleartextPassword
        kind = _recv_exact(conn, 1)
        (length,) = struct.unpack("!i", _recv_exact(conn, 4))
        body = _recv_exact(conn, length - 4)
        if kind == b"p":
            password = body.rstrip(b"\0").decode()
            seen.append(password)
            conn.sendall(_pg_error(f"password authentication failed: got {password} {password.upper()} {password[:8]}"))
    except (ConnectionError, OSError, struct.error):
        pass
    finally:
        conn.close()


@pytest.fixture(scope="module")
def echo_pg():
    seen = []
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    sock.listen(16)
    stop = threading.Event()

    def accept():
        sock.settimeout(0.2)
        while not stop.is_set():
            try:
                conn, _ = sock.accept()
            except (socket.timeout, OSError):
                continue
            threading.Thread(target=_serve_pg, args=(conn, seen), daemon=True).start()

    threading.Thread(target=accept, daemon=True).start()
    yield sock.getsockname()[1], seen
    stop.set()
    sock.close()


# --------------------------------------------------------------------------- the app
@pytest.fixture
def app_env(monkeypatch, echo_http, echo_pg):
    port, seen = echo_pg
    seen.clear()
    for k, v in {
        "SESSION_SECRET": secrets.token_hex(32),
        "QDRANT_URL": echo_http,
        "QDRANT_API_KEY": SECRET,
        "OLLAMA_URL": echo_http,
        "DECISIONS_PG_HOST": "127.0.0.1", "DECISIONS_PG_PORT": str(port),
        "DECISIONS_PG_USER": "memory", "DECISIONS_PG_DB": "memory", "DECISIONS_PG_PASSWORD": SECRET,
        "MEMPG_HOST": "127.0.0.1", "MEMPG_PORT": str(port),
        "MEMPG_USER": "memory", "MEMPG_DB": "memory", "MEMPG_PASSWORD": SECRET,
    }.items():
        monkeypatch.setenv(k, v)
    for k in ("DASHBOARD_USER", "CONFIG_PATH", "DASHBOARD_PASS_HASH"):
        monkeypatch.delenv(k, raising=False)
    sys.modules.pop("main", None)
    sys.modules.pop("routes_extended", None)
    main = importlib.import_module("main")
    return main, seen


def test_postgres_errors_at_start_do_not_log_the_reflected_password(app_env, caplog):
    main, seen = app_env
    caplog.set_level(logging.DEBUG)
    with TestClient(main.app):
        pass
    assert SECRET in seen  # the fake really received it (and sent it back)
    assert "failed" in caplog.text  # the failure is still logged
    assert_no_leak(caplog.text)


def test_a_qdrant_error_body_reaches_neither_the_response_nor_the_log(app_env, caplog):
    main, _ = app_env
    main.get_session_user = lambda request: "admin"  # an authenticated session
    caplog.set_level(logging.DEBUG)
    before = _EchoKey.hits
    with TestClient(main.app) as client:
        r = client.get("/api/decisions")
    assert _EchoKey.hits > before
    assert r.status_code == 502
    assert_no_leak(r.text)
    assert_no_leak(caplog.text)


def test_qdrant_request_returns_no_backend_text(app_env):
    main, _ = app_env
    main.qdrant_url = os.environ["QDRANT_URL"]
    main.qdrant_api_key = SECRET
    main.http_client = None
    got = asyncio.run(main.qdrant_request("POST", "/collections/claude_memories/points/scroll", {"limit": 1}))
    assert_no_leak(json.dumps(got))
    assert main._qdrant_error(got) not in (None, "missing")


def test_the_helper_gives_a_class_never_the_message():
    import backend_errors

    class FakePgError(Exception):
        sqlstate = "28P01"

    e = FakePgError(f"password authentication failed: {SECRET}")
    text = backend_errors.safe_backend_error(e, "postgres", "connect")
    assert_no_leak(text)
    assert text == "postgres connect failed (SQLSTATE 28P01)"
    assert backend_errors.safe_backend_error(ConnectionRefusedError(errno.ECONNREFUSED, SECRET)) == "ECONNREFUSED"
    assert_no_leak(backend_errors.safe_backend_error(RuntimeError(SECRET)))
