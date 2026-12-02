"""What the dashboard sends to Qdrant stays under qdrant_url (CodeQL py/partial-ssrf).

qdrant_request joins qdrant_url and a path, and parts of that path come from a request: a
memory id from PUT /api/memories/{id}, a collection name from POST /api/search. Each
segment is percent-encoded on its own and the result must match an allow-list, so a value
holding "../", "@", "#", "?", "\\" or an encoded form of them cannot move the request to
another host, another path or another query. The edit route accepts a point id only (as
the delete route does), and search sends only a collection name Qdrant itself listed.
"""
import asyncio
import importlib
import secrets
import sys
from urllib.parse import urlsplit

import pytest
from fastapi.testclient import TestClient
from itsdangerous import URLSafeTimedSerializer

BASE = "http://qdrant.test:6333"
POINT = "aaaaaaaa-2222-4ccc-8ddd-eeeeeeeeeeee"


class _Resp:
    status_code = 200
    text = '{"status": "ok", "result": {}}'

    def json(self):
        return {"status": "ok", "result": {}}


class _Recorder:
    """Stands in for the shared httpx client: records every URL and answers 200."""

    def __init__(self):
        self.urls = []

    async def request(self, method, url, **kwargs):
        self.urls.append(url)
        return _Resp()


@pytest.fixture
def main(monkeypatch):
    key = secrets.token_hex(32)
    monkeypatch.setenv("SESSION_SECRET", key)
    monkeypatch.delenv("DASHBOARD_USER", raising=False)
    sys.modules.pop("main", None)
    sys.modules.pop("routes_extended", None)
    m = importlib.import_module("main")
    m._test_session_key = key
    rec = _Recorder()
    monkeypatch.setattr(m, "qdrant_url", BASE)
    monkeypatch.setattr(m, "http_client", rec)
    m._test_recorder = rec
    return m


def _sent(main, path):
    asyncio.run(main.qdrant_request("GET", path))
    return main._test_recorder.urls[-1]


def _assert_under_base(url):
    parts = urlsplit(url)
    assert (parts.scheme, parts.netloc) == ("http", "qdrant.test:6333"), url
    assert parts.username is None and parts.password is None, url
    assert parts.fragment == "", url
    assert parts.query in ("", "wait=true"), url
    assert ".." not in parts.path.split("/"), url


@pytest.mark.parametrize("path", [
    "/collections",
    "/collections/claude_memories/points/scroll",
    f"/collections/claude_memories/points/{POINT}",
    "/collections/claude_memories/points/delete?wait=true",
    "/collections/audit_log/points?wait=true",
])
def test_the_paths_callers_send_are_unchanged(main, path):
    assert _sent(main, path) == BASE + path


@pytest.mark.parametrize("segment,sent", [
    ("@evil.example", "%40evil.example"),
    ("x#frag", "x%23frag"),
    ("x\\y", "x%5Cy"),
    ("%2e%2e", "%252e%252e"),
    ("%2F..%2Fx", "%252F..%252Fx"),
    ("%40evil.example", "%2540evil.example"),
    ("%23frag", "%2523frag"),
    ("%3Fx=1", "%253Fx%3D1"),
    ("a b", "a%20b"),
])
def test_a_segment_is_encoded_and_stays_a_segment(main, segment, sent):
    url = _sent(main, f"/collections/c/points/{segment}")
    assert url == f"{BASE}/collections/c/points/{sent}"
    _assert_under_base(url)


@pytest.mark.parametrize("path", [
    "@evil.example/x",                       # not rooted: the host would move
    "//evil.example/x",
    "/\\evil.example/x",
    "/collections/../../admin",
    "/collections/c/points/../x",
    "/collections/c/points/x?with_vector=true",
    "/collections/c/points/x?wait=true&with_vector=true",
    "/collections/c/points/x\r\nHost: evil",
])
def test_a_path_outside_the_allow_list_is_refused_before_any_request(main, path):
    with pytest.raises(ValueError):
        asyncio.run(main.qdrant_request("GET", path))
    assert main._test_recorder.urls == []


def _client(main):
    c = TestClient(main.app)
    c.cookies.set("session", URLSafeTimedSerializer(main._test_session_key).dumps(main.DASH_USER))
    return c


@pytest.mark.parametrize("memory_id", [
    "x%40evil.example", "x%23frag", "x%3Fwait%3Dtrue", "x%2F..%2Fy", "%2e%2e", "..%5C..", "not-an-id",
])
def test_edit_refuses_an_id_that_is_not_a_point_id(main, memory_id):
    r = _client(main).put(f"/api/memories/{memory_id}", json={"content": "x"})
    assert r.status_code == 404
    assert main._test_recorder.urls == []


@pytest.mark.parametrize("memory_id", [POINT, POINT.upper(), POINT.replace("-", ""), "42"])
def test_edit_sends_a_point_id_in_canonical_form(main, monkeypatch, memory_id):
    async def no_embedding(text):
        return None

    monkeypatch.setattr(main, "embed_text", no_embedding)
    _client(main).put(f"/api/memories/{memory_id}", json={"type": "fact"})
    want = POINT if memory_id != "42" else "42"
    assert main._test_recorder.urls[0] == f"{BASE}/collections/claude_memories/points/{want}"
    for url in main._test_recorder.urls:
        _assert_under_base(url)


@pytest.mark.parametrize("asked", ["claude_memories", "@evil.example", "../x", "x#y", "x?y=1", ["a"], None])
def test_search_sends_only_a_collection_qdrant_listed(main, monkeypatch, asked):
    sent = []

    async def fake_qdrant(method, path, body=None, timeout=10):
        sent.append(path)
        if path == "/collections":
            return {"status": "ok", "result": {"collections": [{"name": "claude_memories"}, {"name": "learnings"}]}}
        return {"status": "ok", "result": []}

    async def embedding(text):
        return [0.1, 0.2]

    monkeypatch.setattr(main, "qdrant_request", fake_qdrant)
    monkeypatch.setattr(main, "embed_text", embedding)
    r = _client(main).post("/api/search", json={"query": "q", "collection": asked})
    assert r.status_code == 200, r.text
    assert sent[-1] == "/collections/claude_memories/points/search"
