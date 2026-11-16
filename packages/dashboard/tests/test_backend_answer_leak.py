"""Independent review 3 (dashboard): a SUCCESSFUL answer carries no backend text either.

Round 2 kept a store's text out of logs and responses for error answers. A store that
received a credential can also answer 2xx with a body that is not JSON and begins with
that credential, or with well-formed JSON whose typed fields (a point id, a count, the
collection list, the next-page offset) are the credential; and a PostgreSQL server that
accepted the password can quote it in the ErrorResponse to any later query (asyncpg puts
the server's message, detail and hint in the exception; a traceback prints them).

Real local listeners on 127.0.0.1 only: an HTTP server answering every request 200 with
the api-key it received, and a PostgreSQL wire fake that accepts the cleartext password
and answers every query with an ErrorResponse quoting it. Every API route is called with
an authenticated session. Expected: no exception escapes the application (an escaping
exception is what the server logs with its text), and the secret appears in no response
and no log line. Same rule as packages/mcp-server/tests/backend-answer-leak.test.ts.
"""
import asyncio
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
POINT_ID = "0010b423-70fd-4849-8c33-ac78a7663ba0"


def assert_no_leak(text, secret=SECRET):
    t, s = str(text).lower(), secret.lower()
    assert s not in t, "the secret"
    assert s[:6] not in t, "the secret's first 6 characters"
    assert s[-6:] not in t, "the secret's last 6 characters"


# --------------------------------------------------------------------------- HTTP listener
class _Answer(BaseHTTPRequestHandler):
    # "not JSON": the body begins with the key. "shape": well-formed JSON whose typed
    # fields are the key. "valid": an empty store (for the Postgres test).
    kind = "not JSON"
    # The routes page a scroll until next_page_offset is null: an offset that never
    # ends would only make the sweep hang before the fix. Its own check is direct.
    offset_is_key = False
    hits = 0

    def _answer(self):
        type(self).hits += 1
        got = self.headers.get("api-key") or SECRET
        n = int(self.headers.get("content-length") or 0)
        if n:
            self.rfile.read(n)
        path = self.path.split("?", 1)[0]
        listing = path.endswith("/points/search") or path.endswith("/points") or (
            "/points/" in path and not path.rsplit("/", 1)[-1].isalpha())
        if type(self).kind == "not JSON":
            body = f"{got} {got.upper()} {got[:8]} {{\"result\":".encode()
        elif type(self).kind == "valid":
            if path.startswith("/api/"):
                body = json.dumps({"embedding": [0.0] * 768, "embeddings": [[0.0] * 768], "models": []}).encode()
            elif self.command == "GET" and "/points/" in path:
                body = json.dumps({"status": "ok", "time": 0, "result": None}).encode()
            elif listing:
                body = json.dumps({"status": "ok", "time": 0, "result": []}).encode()
            else:
                body = json.dumps({"status": "ok", "time": 0, "result": {
                    "points": [], "count": 0, "collections": [], "next_page_offset": None}}).encode()
        elif listing:
            body = json.dumps({"status": "ok", "time": 0, "result": [{"id": got, "score": got, "payload": got}]}).encode()
        elif path.startswith("/api/"):
            body = json.dumps({"embedding": got, "embeddings": [got], "models": got}).encode()
        else:
            body = json.dumps({"status": got, "time": 0, "result": {
                "points": got, "count": got, "collections": got,
                "next_page_offset": got if type(self).offset_is_key else None,
                "points_count": got, "status": got, "config": got,
            }}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = do_PUT = do_DELETE = _answer

    def log_message(self, *a):
        pass


@pytest.fixture(scope="module")
def answer_http():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Answer)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()
    srv.server_close()


# --------------------------------------------------------------------------- Postgres wire fake
def _msg(kind, body=b""):
    return kind + struct.pack("!i", len(body) + 4) + body


def _cstr(s):
    return s.encode() + b"\0"


def _recv_exact(conn, n):
    buf = b""
    while len(buf) < n:
        chunk = conn.recv(n - len(buf))
        if not chunk:
            raise ConnectionError
        buf += chunk
    return buf


def _serve_pg(conn, seen, queries):
    """Accept the cleartext password; answer every query with an ErrorResponse quoting it."""
    try:
        while True:
            (length,) = struct.unpack("!i", _recv_exact(conn, 4))
            rest = _recv_exact(conn, length - 4)
            (code,) = struct.unpack("!i", rest[:4])
            if code == 80877103:  # SSLRequest: no TLS
                conn.sendall(b"N")
                continue
            break
        conn.sendall(_msg(b"R", struct.pack("!i", 3)))  # AuthenticationCleartextPassword
        password = ""
        errored = False
        while True:
            kind = _recv_exact(conn, 1)
            (length,) = struct.unpack("!i", _recv_exact(conn, 4))
            body = _recv_exact(conn, length - 4)
            if kind == b"p":
                password = body.rstrip(b"\0").decode()
                seen.append(password)
                params = b"".join(
                    _msg(b"S", _cstr(k) + _cstr(v))
                    for k, v in (("server_version", "16.0"), ("client_encoding", "UTF8"),
                                 ("standard_conforming_strings", "on"), ("integer_datetimes", "on"),
                                 ("DateStyle", "ISO, MDY"), ("TimeZone", "UTC"))
                )
                conn.sendall(_msg(b"R", struct.pack("!i", 0)) + params
                             + _msg(b"K", struct.pack("!ii", 1, 2)) + _msg(b"Z", b"I"))
            elif kind in (b"H", b"S", b"Q"):
                # Flush (asyncpg prepares with Parse/Describe/Flush), Sync or a simple
                # Query: the error is sent once per batch, ReadyForQuery on Sync/Query.
                if not errored:
                    queries.append(kind)
                    err = (b"SERROR\0VERROR\0C42P01\0" + _cstr(f'Mrelation "{password}" does not exist')
                           + _cstr(f"Dthe password was {password.upper()}") + _cstr(f"Hdid you mean {password[:8]}")
                           + b"\0")
                    conn.sendall(_msg(b"E", err))
                errored = kind == b"H"
                if kind != b"H":
                    conn.sendall(_msg(b"Z", b"I"))
            elif kind == b"X":
                return
    except (ConnectionError, OSError, struct.error):
        pass
    finally:
        conn.close()


@pytest.fixture(scope="module")
def answer_pg():
    seen, queries = [], []
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    sock.listen(32)
    stop = threading.Event()

    def accept():
        sock.settimeout(0.2)
        while not stop.is_set():
            try:
                conn, _ = sock.accept()
            except (socket.timeout, OSError):
                continue
            threading.Thread(target=_serve_pg, args=(conn, seen, queries), daemon=True).start()

    threading.Thread(target=accept, daemon=True).start()
    yield sock.getsockname()[1], seen, queries
    stop.set()
    sock.close()


@pytest.fixture
def app_env(monkeypatch, answer_http, answer_pg):
    port, seen, queries = answer_pg
    seen.clear()
    queries.clear()
    for k, v in {
        "SESSION_SECRET": secrets.token_hex(32),
        "QDRANT_URL": answer_http,
        "QDRANT_API_KEY": SECRET,
        "OLLAMA_URL": answer_http,
        "DECISIONS_PG_HOST": "127.0.0.1", "DECISIONS_PG_PORT": str(port),
        "DECISIONS_PG_USER": "memory", "DECISIONS_PG_DB": "memory", "DECISIONS_PG_PASSWORD": SECRET,
        "MEMPG_HOST": "127.0.0.1", "MEMPG_PORT": str(port),
        "MEMPG_USER": "memory", "MEMPG_DB": "memory", "MEMPG_PASSWORD": SECRET,
        "MEMGRAPH_PROBE_ENABLED": "false",
    }.items():
        monkeypatch.setenv(k, v)
    for k in ("DASHBOARD_USER", "CONFIG_PATH", "DASHBOARD_PASS_HASH", "N8N_HEALTH_URL"):
        monkeypatch.delenv(k, raising=False)
    sys.modules.pop("main", None)
    sys.modules.pop("routes_extended", None)
    main = importlib.import_module("main")
    main.get_session_user = lambda request: "admin"  # an authenticated session
    return main, seen, queries


ROUTES = [
    ("GET", "/health", None),
    ("GET", "/api/stats", None),
    ("GET", "/api/memories", None),
    ("GET", "/api/recent", None),
    ("POST", "/api/search", {"query": "leak probe"}),
    ("GET", "/api/graph-data", None),
    ("GET", "/api/projects", None),
    ("GET", "/api/tags", None),
    ("GET", "/api/decisions", None),
    ("GET", "/api/audit", None),
    ("GET", "/api/collections", None),
    ("GET", "/api/collection/claude_memories", None),
    ("GET", "/api/tiers", None),
    ("GET", "/api/knowledge", None),
    ("GET", "/api/governance", None),
    ("GET", "/api/sessions", None),
    ("GET", "/api/pg2/tables", None),
    ("GET", "/api/pg2/table/memory/session_transcripts", None),
    ("PUT", f"/api/memories/{POINT_ID}", {"content": "x"}),
    ("DELETE", f"/api/memories/{POINT_ID}", None),
]


def _call_every_route(main, caplog):
    """Every route, through the whole application. An exception that escapes the app is
    reported by class only (its text would be the leak under test)."""
    caplog.set_level(logging.DEBUG)
    escaped, texts = [], []
    with TestClient(main.app) as client:
        for method, path, body in ROUTES:
            try:
                r = client.request(method, path, json=body)
            except Exception as exc:  # noqa: BLE001 - the class is the finding
                escaped.append(f"{method} {path}: {type(exc).__name__}")
                continue
            texts.append((f"{method} {path}", r.status_code, r.text))
    return escaped, texts


@pytest.mark.parametrize("kind", ["not JSON", "shape"])
def test_a_2xx_qdrant_answer_reaches_no_response_or_log(app_env, caplog, kind):
    main, _, _ = app_env
    _Answer.kind = kind
    before = _Answer.hits
    escaped, texts = _call_every_route(main, caplog)
    assert _Answer.hits > before  # Qdrant was really asked
    assert escaped == [], "an exception escaped the application"
    for where, _status, text in texts:
        assert_no_leak(f"{where} {text}")
    assert_no_leak(caplog.text)


def test_qdrant_request_answers_a_malformed_body_as_an_error(app_env):
    main, _, _ = app_env
    main.qdrant_url = os.environ["QDRANT_URL"]
    main.qdrant_api_key = SECRET
    main.http_client = None
    _Answer.offset_is_key = True
    try:
        for kind in ("not JSON", "shape"):
            _Answer.kind = kind
            for method, path in (("POST", "/collections/claude_memories/points/scroll"),
                                 ("POST", "/collections/claude_memories/points/search"),
                                 ("POST", "/collections/claude_memories/points/count"),
                                 ("GET", "/collections"),
                                 ("GET", "/collections/claude_memories")):
                got = asyncio.run(main.qdrant_request(method, path, {"limit": 1}))
                assert_no_leak(json.dumps(got))
                assert main._qdrant_error(got) not in (None, "missing"), (kind, method, path)
    finally:
        _Answer.offset_is_key = False


def test_a_postgres_query_error_quoting_the_password_reaches_no_response_or_log(app_env, caplog):
    main, seen, queries = app_env
    _Answer.kind = "valid"
    escaped, texts = _call_every_route(main, caplog)
    assert SECRET in seen  # the fake really received the password
    assert queries  # and was really asked queries after accepting it
    assert escaped == [], "an exception escaped the application"
    for where, _status, text in texts:
        assert_no_leak(f"{where} {text}")
    assert_no_leak(caplog.text)


def test_the_qdrant_shape_check_itself():
    import backend_errors as be

    def ok(method, path, result):
        return be.qdrant_answer_ok(method, path, {"status": "ok", "time": 0, "result": result})

    assert ok("POST", "/collections/c/points/search", [{"id": POINT_ID, "score": 0.5, "payload": {"content": SECRET}}])
    assert ok("POST", "/collections/c/points/scroll", {"points": [{"id": 7, "payload": {}}], "next_page_offset": None})
    assert ok("POST", "/collections/c/points/count", {"count": 3})
    assert ok("GET", "/collections", {"collections": [{"name": "claude_memories"}]})
    assert ok("GET", "/collections/c", {"status": "green", "points_count": 2, "config": {}})
    assert ok("PUT", "/collections/c/points?wait=true", {"operation_id": 1, "status": "completed"})
    assert ok("GET", f"/collections/c/points/{POINT_ID}", {"id": POINT_ID, "payload": {}})

    assert not ok("POST", "/collections/c/points/search", SECRET)
    assert not ok("POST", "/collections/c/points/search", [{"id": SECRET, "score": 1}])
    assert not ok("POST", "/collections/c/points/search", [{"id": POINT_ID, "score": SECRET}])
    assert not ok("POST", "/collections/c/points/scroll", {"points": SECRET})
    assert not ok("POST", "/collections/c/points/scroll", {"points": [], "next_page_offset": SECRET})
    assert not ok("POST", "/collections/c/points/count", {"count": SECRET})
    assert not ok("POST", "/collections/c/points/count", {"count": True})
    assert not ok("GET", "/collections", {"collections": SECRET})
    assert not ok("GET", "/collections/c", {"points_count": SECRET})
    assert not ok("GET", "/collections/c", {"status": SECRET})
    assert not be.qdrant_answer_ok("POST", "/collections/c/points/search", [SECRET])
