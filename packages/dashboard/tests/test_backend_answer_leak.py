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

Review 4: a credential as DATA in a well-formed answer. A shape check cannot stop a
payload string or a row's text cell (the right type) that holds a credential the process
holds. The HTTP listener's "payload" kind answers a populated store whose payload text is
built from the key it received; the PostgreSQL fake's "rows" mode answers every query
with rows whose text and json cells are set by the test. Expected: the answer is refused
whole (no response and no log line holds the credential, raw or in a covered encoding),
and ordinary data still passes.
"""
import asyncio
import base64
import html
import importlib
import json
import logging
import os
import re
import secrets
import socket
import struct
import sys
import threading
import urllib.parse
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
    # "payload": a populated store, well formed; every point's payload text is
    # payload_of(the key received).
    payload_of = staticmethod(lambda got: got)

    def _populated(self, path, got):
        text = type(self).payload_of(got)
        payload = {"content": text, "summary": text, "title": text, "decision": text, "type": "decision",
                   "project": "demo", "tags": ["demo"], "created_at": "2026-01-01T00:00:00Z"}
        point = {"id": POINT_ID, "payload": payload}
        if path.startswith("/api/"):
            return {"embedding": [0.0] * 768, "embeddings": [[0.0] * 768], "models": []}
        segs = [s for s in path.split("/") if s]
        if segs == ["collections"]:
            return {"collections": [{"name": "claude_memories"}]}
        if len(segs) == 2:
            return {"status": "green", "points_count": 1, "config": {"params": {"vectors": {"size": 768}}}}
        op = segs[3] if len(segs) > 3 else ""
        if op == "search":
            return [dict(point, score=0.9)]
        if op == "scroll":
            return {"points": [point], "next_page_offset": None}
        if op == "count":
            return {"count": 1}
        if self.command == "GET" and op:
            return point
        if self.command == "POST" and not op:
            return [point]
        return {"operation_id": 1, "status": "completed"}

    def _answer(self):
        type(self).hits += 1
        got = self.headers.get("api-key") or self.headers.get("x-api-key") or SECRET
        n = int(self.headers.get("content-length") or 0)
        if n:
            self.rfile.read(n)
        path = self.path.split("?", 1)[0]
        if path == "/guard/screen" and type(self).kind == "payload":
            text = type(self).payload_of(got)
            body = json.dumps({"payload": {"content": text, "tags": ["demo"]}, "max_chars": 20000, "guard": {
                "version": 1, "mode": "enforce", "outcome": "allow", "rules": [], "redacted": [],
                "screened_at": "2026-01-01T00:00:00Z"}}).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        listing = path.endswith("/points/search") or path.endswith("/points") or (
            "/points/" in path and not path.rsplit("/", 1)[-1].isalpha())
        if type(self).kind == "payload":
            if path.startswith("/api/"):
                body = json.dumps(self._populated(path, got)).encode()
            else:
                body = json.dumps({"status": "ok", "time": 0, "result": self._populated(path, got)}).encode()
        elif type(self).kind == "not JSON":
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


class _Pg:
    # "error": every query is answered with an ErrorResponse quoting the password.
    # "rows": every query is answered with rows; a table's text and json cells are set by
    # the test (None: the password received / an empty object).
    mode = "error"
    text_cell = None
    json_cell = None


_TEXT, _JSON, _INT8, _INT4 = 25, 114, 20, 23


def _pg_result(query, password):
    """(columns, rows) the "rows" mode answers `query` with; None for a command."""
    q = " ".join(query.split())
    text = password if _Pg.text_cell is None else _Pg.text_cell
    if q.upper().startswith(("UPDATE", "INSERT", "DELETE")):
        return None
    if q == "SELECT 1" or "information_schema.tables" in q:
        return [("?column?", _INT4)], [[struct.pack("!i", 1)]]
    if "count(*)" in q:
        return [("count", _INT8)], [[struct.pack("!q", 1)]]
    if "pg_class" in q:
        return ([("schema", _TEXT), ("tbl", _TEXT), ("rows", _INT8)],
                [[b"memory", b"session_transcripts", struct.pack("!q", 1)]])
    if "recall_trace" in q:
        return ([("trace_id", _TEXT), ("query", _TEXT)],
                [[POINT_ID.encode(), text.encode()]])
    return ([("id", _INT8), ("content", _TEXT), ("meta", _JSON)],
            [[struct.pack("!q", 1), text.encode(), (_Pg.json_cell or "{}").encode()]])


def _pg_params(query):
    n = max([int(d) for d in re.findall(r"\$(\d+)", query)] or [0])
    return [_INT8 if "LIMIT $1" in query else _TEXT] * n


def _pg_rows_answer(kind, body, statements, state, password):
    """The "rows" mode's answer to one extended-protocol (or simple Query) message."""
    if kind == b"P":
        name, rest = body.split(b"\0", 1)
        statements[name] = rest.split(b"\0", 1)[0].decode()
        return _msg(b"1")
    if kind == b"D":
        query = statements.get(body[1:].rstrip(b"\0"), "")
        params = _pg_params(query)
        out = _msg(b"t", struct.pack("!h", len(params)) + b"".join(struct.pack("!i", o) for o in params))
        result = _pg_result(query, password)
        if result is None:
            return out + _msg(b"n")
        cols = b"".join(_cstr(n) + struct.pack("!ihihih", 0, 0, oid, -1, -1, 1) for n, oid in result[0])
        return out + _msg(b"T", struct.pack("!h", len(result[0])) + cols)
    if kind == b"B":
        state["query"] = statements.get(body.split(b"\0", 2)[1], "")
        return _msg(b"2")
    if kind == b"E":
        result = _pg_result(state.get("query", ""), password)
        if result is None:
            return _msg(b"C", _cstr("UPDATE 1"))
        rows = b"".join(
            _msg(b"D", struct.pack("!h", len(r)) + b"".join(struct.pack("!i", len(c)) + c for c in r))
            for r in result[1])
        return rows + _msg(b"C", _cstr(f"SELECT {len(result[1])}"))
    if kind == b"C":
        return _msg(b"3")
    if kind == b"S":
        return _msg(b"Z", b"I")
    if kind == b"Q":  # the pool's reset on release
        return _msg(b"C", _cstr("RESET")) + _msg(b"Z", b"I")
    return b""


def _serve_pg(conn, seen, queries):
    """Accept the cleartext password; answer every query with an ErrorResponse quoting it
    ("error" mode) or with rows ("rows" mode)."""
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
        statements, state = {}, {}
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
            elif _Pg.mode == "rows" and kind != b"X":
                if kind in (b"E", b"Q"):
                    queries.append(kind)
                answer = _pg_rows_answer(kind, body, statements, state, password)
                if answer:
                    conn.sendall(answer)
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
    _Pg.mode, _Pg.text_cell, _Pg.json_cell = "error", None, None
    _Answer.payload_of = staticmethod(lambda got: got)
    for k, v in {
        "SESSION_SECRET": secrets.token_hex(32),
        "QDRANT_URL": answer_http,
        "QDRANT_API_KEY": SECRET,
        "OLLAMA_URL": answer_http,
        "GOVERNANCE_URL": answer_http, "GOVERNANCE_API_KEY": SECRET,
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


# --------------------------------------------------------------------------- a credential as data
# Credentials with the characters that are escaped in JSON and HTML: a response or a log
# line that carries one shows it escaped, so the checks below look for those forms too.
NASTY = "Qk/" + secrets.token_hex(16) + '+ ?&"\\%=:'
PG_NASTY = "Pw/" + secrets.token_hex(16) + '+ <&"\\%=:'


def _b64(prefix, credential, url=False):
    raw = prefix.encode() + credential.encode() + b" and more"
    return (base64.urlsafe_b64encode(raw) if url else base64.b64encode(raw)).decode()


# name -> the text a store answers with, built from the credential.
FORMS = {
    "raw": lambda c: f"the key is {c} today",
    "upper case": lambda c: c.upper(),
    "lower case": lambda c: c.lower(),
    "percent": lambda c: "k=" + urllib.parse.quote(c, safe="!~*'()"),
    "percent, strict": lambda c: "k=" + urllib.parse.quote(c, safe=""),
    "form (+ for a space)": lambda c: "k=" + urllib.parse.quote_plus(c),
    "hex": lambda c: "0x" + c.encode().hex(),
    "hex, upper case": lambda c: c.encode().hex().upper(),
    "JSON text": lambda c: json.dumps({"k": c}),
    "base64": lambda c: _b64("", c),
    "base64, 1 byte in": lambda c: _b64("a", c),
    "base64, 2 bytes in": lambda c: _b64("ab", c),
    "base64url, 1 byte in": lambda c: _b64("a", c, url=True),
    "base64url, 2 bytes in": lambda c: _b64("ab", c, url=True),
}


def _shown(text):
    """`text` as it stands in a JSON body, in HTML, and in both."""
    j = json.dumps(text)[1:-1]
    return {text, j, json.dumps(text, ensure_ascii=False)[1:-1], html.escape(text), html.escape(j), json.dumps(j)[1:-1]}


def assert_absent(haystack, credential, carried=None):
    """Neither the credential nor the text that carried it, whole or its ends (a route may
    cut a long text), as written or escaped, in any letter case. The hex run in the middle
    of the credential has no character any escaping touches: it is there whenever the raw
    credential is."""
    h = str(haystack)
    low = h.lower()
    for text in (credential, carried):
        if text is None:
            continue
        for form in _shown(text):
            assert form not in h, "the text, as written or escaped"
            assert form.lower() not in low, "the text in another letter case"
            assert form[:16] not in h and form[-16:] not in h, "an end of the text"
    core = re.search(r"[0-9a-f]{32}", credential)
    if core:
        assert core.group(0) not in low, "the middle of the credential"


def _reimport(monkeypatch, **env):
    """main again, with these settings on top of app_env's."""
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    sys.modules.pop("main", None)
    sys.modules.pop("routes_extended", None)
    main = importlib.import_module("main")
    main.get_session_user = lambda request: "admin"
    return main


def _nasty_app(monkeypatch):
    return _reimport(monkeypatch, QDRANT_API_KEY=NASTY, MEMPG_PASSWORD=PG_NASTY, DECISIONS_PG_PASSWORD=PG_NASTY)


async def _one_qdrant_request(main, method, path):
    main.qdrant_url = os.environ["QDRANT_URL"]
    main.qdrant_api_key = os.environ["QDRANT_API_KEY"]
    main.http_client = None
    return await main.qdrant_request(method, path, {"limit": 1})


# The routes that show a Qdrant payload's text, and a PostgreSQL row's, when the data is
# ordinary. test_ordinary_data_still_passes checks each one does, so the sweeps are not
# vacuous.
SHOWS_QDRANT_DATA = ["GET /api/memories", "GET /api/recent", "POST /api/search", "GET /api/decisions",
                     "GET /api/collection/claude_memories"]
SHOWS_PG_DATA = ["GET /api/sessions", "GET /api/pg2/table/memory/session_transcripts"]
WITHHELD = {"status": {"error": "Qdrant answer withheld (credential in answer)"}, "http_status": 200}


@pytest.mark.parametrize("form", sorted(FORMS))
def test_a_qdrant_payload_holding_the_key_reaches_no_response_or_log(app_env, monkeypatch, caplog, form):
    main = _nasty_app(monkeypatch)
    _Answer.kind = "payload"
    _Answer.payload_of = staticmethod(FORMS[form])
    carried = FORMS[form](NASTY)
    before = _Answer.hits
    escaped, texts = _call_every_route(main, caplog)
    assert _Answer.hits > before  # Qdrant was really asked
    assert escaped == [], "an exception escaped the application"
    for where, _status, text in texts:
        assert_absent(f"{where} {text}", NASTY, carried)
    assert_absent(caplog.text, NASTY, carried)
    # Refused whole, and said so in the fixed text only.
    got = asyncio.run(_one_qdrant_request(main, "POST", "/collections/claude_memories/points/scroll"))
    assert got == WITHHELD
    assert main._qdrant_error(got) not in (None, "missing")


@pytest.mark.parametrize("form", ["raw", "base64, 1 byte in", "JSON text"])
def test_a_qdrant_payload_holding_another_held_credential_is_refused(app_env, monkeypatch, caplog, form):
    """Qdrant was never sent the PostgreSQL password; it must not hand it back either."""
    main = _nasty_app(monkeypatch)
    carried = FORMS[form](PG_NASTY)
    _Answer.kind = "payload"
    _Answer.payload_of = staticmethod(lambda got: carried)
    escaped, texts = _call_every_route(main, caplog)
    assert escaped == [], "an exception escaped the application"
    for where, _status, text in texts:
        assert_absent(f"{where} {text}", PG_NASTY, carried)
    assert_absent(caplog.text, PG_NASTY, carried)
    assert asyncio.run(_one_qdrant_request(main, "POST", "/collections/claude_memories/points/search")) == WITHHELD


def _u_escaped(credential):
    return '{"note": "' + "".join(f"\\u{ord(ch):04x}" for ch in credential) + '"}'


# name -> (the credential, the text cell, the json cell)
PG_CELLS = {
    "the role's password in a text cell": (PG_NASTY, PG_NASTY, None),
    "the role's password, base64, in a text cell": (PG_NASTY, _b64("ab", PG_NASTY), None),
    "the role's password in a json cell with u escapes": (PG_NASTY, "plain", _u_escaped(PG_NASTY)),
    "the Qdrant key in a text cell": (NASTY, NASTY, None),
    "the Qdrant key in a json cell": (NASTY, "plain", json.dumps({"k": [NASTY]})),
}


@pytest.mark.parametrize("case", sorted(PG_CELLS))
def test_a_postgres_row_holding_a_credential_reaches_no_response_or_log(app_env, monkeypatch, caplog, case):
    credential, text_cell, json_cell = PG_CELLS[case]
    _, seen, queries = app_env
    main = _nasty_app(monkeypatch)
    _Answer.kind = "valid"
    _Pg.mode, _Pg.text_cell, _Pg.json_cell = "rows", text_cell, json_cell
    escaped, texts = _call_every_route(main, caplog)
    assert PG_NASTY in seen and queries  # the fake received the password and answered rows
    assert escaped == [], "an exception escaped the application"
    carried = json_cell if json_cell else text_cell
    for where, _status, text in texts:
        assert_absent(f"{where} {text}", credential, carried)
    assert_absent(caplog.text, credential, carried)
    # Like any other backend failure: a fixed phrase to the caller, the class in the log.
    by_route = {where: (status, text) for where, status, text in texts}
    status, text = by_route["GET /api/sessions"]
    assert status == 200 and json.loads(text)["transcripts"]["error"] == "session transcripts unavailable; see server logs"
    assert "session_transcripts query failed: postgres session_transcripts failed (credential in answer)" in caplog.text
    status, text = by_route["GET /api/pg2/table/memory/session_transcripts"]
    assert (status, json.loads(text)) == (500, {"error": "Internal error"})
    assert "Unhandled error in GET /api/pg2/table/{schema}/{table}: credential in answer" in caplog.text
    assert "Traceback" not in caplog.text


def test_ordinary_data_still_passes(app_env, monkeypatch, caplog):
    main = _nasty_app(monkeypatch)
    ordinary = "an ordinary memory about base64, 0x1f and k=v%20w"
    _Answer.kind = "payload"
    _Answer.payload_of = staticmethod(lambda got: ordinary)
    _Pg.mode, _Pg.text_cell, _Pg.json_cell = "rows", "an ordinary transcript", '{"note": "caf\\u00e9"}'
    escaped, texts = _call_every_route(main, caplog)
    assert escaped == []
    by_route = {where: (status, text) for where, status, text in texts}
    for where in SHOWS_QDRANT_DATA:
        status, text = by_route[where]
        assert status == 200 and ordinary in text, where
    for where in SHOWS_PG_DATA:
        status, text = by_route[where]
        assert status == 200 and "an ordinary transcript" in text, where
    assert "credential in answer" not in caplog.text
    # (The listener never deletes, so the DELETE's own verification reports it incomplete.)
    assert [w for w, s, _ in texts if s >= 500 and not w.startswith("DELETE ")] == []


def test_a_credential_under_8_characters_is_not_looked_for(app_env, monkeypatch, caplog):
    """It would match ordinary text: answers that hold it still pass."""
    short_key, short_password = "abc1234", "pw12345"
    main = _reimport(monkeypatch, QDRANT_API_KEY=short_key, MEMPG_PASSWORD=short_password,
                     DECISIONS_PG_PASSWORD=short_password)
    _Answer.kind = "payload"
    _Answer.payload_of = staticmethod(lambda got: f"ticket {got} and {short_password} closed")
    _Pg.mode, _Pg.text_cell = "rows", f"said {short_password} and {short_key}"
    escaped, texts = _call_every_route(main, caplog)
    assert escaped == []
    by_route = {where: (status, text) for where, status, text in texts}
    for where in SHOWS_QDRANT_DATA:
        status, text = by_route[where]
        assert status == 200 and f"ticket {short_key} and {short_password} closed" in text, where
    for where in SHOWS_PG_DATA:
        status, text = by_route[where]
        assert status == 200 and f"said {short_password} and {short_key}" in text, where
    assert "credential in answer" not in caplog.text


def test_the_app_reads_rows_only_through_the_guarded_methods():
    """The connection class guards fetch, fetchrow, fetchval, fetchmany and execute; a
    cursor, a prepared statement or a COPY would hand rows out past it."""
    for name in ("main.py", "discovery.py", "routes_extended.py"):
        with open(os.path.join(APP_DIR, name)) as f:
            source = f.read()
        assert not re.search(r"\.(cursor|prepare|copy_from_query|copy_from_table)\(", source), name
    with open(os.path.join(APP_DIR, "main.py")) as f:
        assert f.read().count("connection_class=") == 2  # both pools' parameters


def test_echoes_credential_itself(monkeypatch):
    import backend_errors as be
    # The copy backend_errors reads: other tests pop secret_files from sys.modules, so a
    # fresh `import secret_files` here can be a different module object.
    secret_files = be.secret_files

    for s in secret_files.DASHBOARD_FILE_SETTINGS:
        monkeypatch.delenv(s.name, raising=False)
    monkeypatch.setattr(secret_files, "_loaded", {})
    monkeypatch.setattr(be, "_registered", set())
    key = NASTY
    assert not be.echoes_credential({"content": key}), "nothing held, nothing found"
    assert be.echoes_credential({"content": key}, [key]), "sent"
    assert not be.echoes_credential({"content": key}, [None, 7, ""]), "sent holds no credential"

    monkeypatch.setenv("QDRANT_API_KEY", key)
    for name, form in FORMS.items():
        assert be.echoes_credential(form(key)), name
        assert be.echoes_credential({"a": [1, None, {"b": ("x", form(key))}]}), f"{name}, nested"
        assert be.echoes_credential({form(key): 1}), f"{name}, as a key"
        assert be.echoes_credential(form(key).encode()), f"{name}, bytes"
    assert be.echoes_credential(bytearray(b"\xff\xfe" + key.encode())), "bytes that are not UTF-8"
    assert be.echoes_credential(json.loads(_u_escaped(key))), "u escapes, parsed"
    assert not be.echoes_credential(_u_escaped(key)), "u escapes in a string: only a row's cell is read as JSON"

    for ordinary in ("", "short", key[:7], key[::-1], 12345678, 1.5, True, None, [], {}, b"",
                     {"content": "an ordinary memory", "tags": ["a", "b"], "n": [0.1] * 8},
                     base64.b64encode(b"some other value entirely").decode()):
        assert not be.echoes_credential(ordinary), repr(ordinary)[:20]

    # Read live, from the environment and from a file already loaded; a hash is not looked for.
    monkeypatch.setenv("QDRANT_API_KEY", "another-key-entirely")
    assert not be.echoes_credential(key)
    pass_hash = "pbkdf2_sha256$600000$00ff$" + "ab" * 32
    monkeypatch.setattr(secret_files, "_loaded", {"MEMPG_PASSWORD": key, "DASHBOARD_PASS_HASH": pass_hash})
    assert be.echoes_credential(key)
    assert not be.echoes_credential(pass_hash)
    assert sorted(secret_files.held_secret_values()) == sorted(["another-key-entirely", key])
    monkeypatch.setattr(secret_files, "_loaded", None)
    assert secret_files.held_secret_values() == ["another-key-entirely"]
    assert secret_files._loaded is None, "asking never reads the files"

    # Under 8 characters: not looked for, held or sent.
    monkeypatch.setenv("QDRANT_API_KEY", "abc1234")
    assert not be.echoes_credential("abc1234 abc1234", ["pw12345"])

    # Depth: 64 levels pass, deeper is refused unread.
    monkeypatch.setenv("QDRANT_API_KEY", key)

    def nested(n):
        v = "ordinary"
        for _ in range(n):
            v = [v]
        return v

    assert not be.echoes_credential(nested(64))
    assert be.echoes_credential(nested(66))

    # A credential the process registered (the random session key).
    registered = "Rg-" + secrets.token_hex(16)
    assert not be.echoes_credential(registered)
    be.hold_credential(registered)
    be.hold_credential("short")
    be.hold_credential(None)
    assert be.echoes_credential([registered.upper()])
    assert not be.echoes_credential("short and ordinary")

    # The PostgreSQL side: rows are walked (a Record answers items()), a json cell's text is
    # read as JSON too, and the refusal carries nothing of the rows.
    class Record:
        def __init__(self, **cells):
            self._cells = cells

        def items(self):
            return self._cells.items()

    rows = [Record(id=1, content="ordinary", meta='{"note": "caf\\u00e9"}', broken='{"a": "\\u00')]
    assert be.refuse_credential_rows(rows) is rows
    assert be.refuse_credential_rows(None) is None and be.refuse_credential_rows(7) == 7
    for rows in ([Record(id=1, content=key)], Record(content=key), key, [Record(meta=_u_escaped(key))],
                 [Record(**{key: 1})], [Record(meta=b"\x00" + key.encode())]):
        with pytest.raises(be.CredentialInAnswer) as caught:
            be.refuse_credential_rows(rows)
        assert str(caught.value) == "credential in answer"
        assert caught.value.__cause__ is None and caught.value.__context__ is None
        assert be.failure_class(caught.value) == "credential in answer"
        assert be.safe_backend_error(caught.value, "postgres", "query") == "postgres query failed (credential in answer)"
    assert be.qdrant_credential_answer(200) == WITHHELD


# Review of the fix (HIGH): a credential that is all digits can come back as a JSON NUMBER,
# which is no string: a point's score is a number of the right type.
DIGITS = "4815162342108"
LONG_DIGITS = "123456789012345678901234567"


class _Resp:
    """What _qdrant_answer reads of an httpx response."""

    def __init__(self, text):
        self.status_code, self.text = 200, text

    def json(self):
        return json.loads(self.text)


def _search_answer(score):
    return ('{"status": "ok", "time": 0, "result": [{"id": "%s", "score": %s, "payload": {"content": "an ordinary note"}}]}'
            % (POINT_ID, score))


def test_an_all_digit_key_that_comes_back_as_a_score_is_refused(app_env, monkeypatch):
    main = _reimport(monkeypatch, QDRANT_API_KEY=DIGITS)
    path = "/collections/c/points/search"
    for score in (DIGITS, "0." + DIGITS, DIGITS + ".0"):
        got = main._qdrant_answer(_Resp(_search_answer(score)), "POST", path)
        assert "result" not in got and DIGITS not in json.dumps(got), score
        assert got["status"]["error"] == "Qdrant answer withheld (credential in answer)"
    ordinary = main._qdrant_answer(_Resp(_search_answer("0.93")), "POST", path)
    assert ordinary["result"][0]["score"] == 0.93


def test_a_number_too_long_for_a_float_is_found_in_the_body_text(app_env, monkeypatch):
    """1.2345678901234568e+26 no longer holds the digits; the body's own text does."""
    main = _reimport(monkeypatch, QDRANT_API_KEY=LONG_DIGITS)
    got = main._qdrant_answer(_Resp(_search_answer(LONG_DIGITS + ".5")), "POST", "/collections/c/points/search")
    assert "result" not in got and LONG_DIGITS not in json.dumps(got)


def test_a_number_is_compared_as_its_digits():
    import decimal
    be = importlib.import_module("backend_errors")
    assert be.echoes_credential({"result": [{"score": int(DIGITS)}]}, (DIGITS,))
    assert be.echoes_credential({"n": float("0." + DIGITS)}, (DIGITS,))
    assert be.echoes_credential([decimal.Decimal(DIGITS)], (DIGITS,))
    assert be.echoes_credential({"n": int(LONG_DIGITS)}, (LONG_DIGITS,))
    assert not be.echoes_credential({"n": 4815162342, "ok": True, "z": None}, (DIGITS,))
    be.hold_credential(DIGITS)
    with pytest.raises(be.CredentialInAnswer):
        be.refuse_credential_rows([{"count": int(DIGITS)}])
