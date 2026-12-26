"""Team memory on the dashboard (app/team.py, docs/TEAM-MEMORY.md).

The dashboard knows that somebody may enter, not who it is. In team mode it is therefore a
caller without a person: it shows project memories, counts only those, and changes nothing.
The store here is a fake that answers over the app's own HTTP client, so every request
passes through main.qdrant_request as in production. Nothing is dialled.
"""
import importlib
import glob
import json
import os
import re
import sys

import httpx
import pytest
import yaml
from fastapi import APIRouter
from fastapi.testclient import TestClient

@pytest.fixture
def anyio_backend():
    return "asyncio"


SECRET = "zebra-private-text"
SHARED = "heron-shared-text"
UNOWNED = "otter-unowned-text"
LISTED = ["claude_memories", "memories_hot", "memories_warm", "memory_links", "audit_log", "episodes",
          "session_recordings", "self_assessments", "obsidian_docs"]
WRITES = {"PUT", "PATCH", "DELETE"}


def _uuid(n):
    return f"00000000-0000-4000-8000-{n:012d}"


def _point(n, text, **fields):
    return {"id": _uuid(n), "payload": {
        "content": text, "type": "decision", "project": "blue", "tags": [text], "created_at": "2026-12-01T00:00:00Z",
        "timestamp": "2026-12-01T00:00:00Z", "action": "stored", "details": {"text": text}, "access_count": 9, **fields}}


def _owned(visibility, who="ana"):
    return {"owner": who, "owner_assurance": "verified", "visibility": visibility}


def shared_records():
    out = {c: [_point(1, SHARED, **_owned("project")), _point(2, SHARED + " two", **_owned("project", "ben"))] for c in LISTED}
    # A shared link that names a hidden memory. The link is shared, so its record names the id; the text stays hidden,
    # and the graph draws neither the link nor its end.
    out["memory_links"].append(_point(20, "link", source_id=_uuid(1), target_id=_uuid(10), strength=0.9, **_owned("project")))
    return out


def hidden_records():
    odd = [
        _point(10, SECRET, **_owned("private")),
        _point(11, SECRET, **_owned("PROJECT")),                       # an unknown value counts as private
        _point(12, SECRET, **{**_owned("project"), "project": ""}),    # shared with no project
        _point(13, SECRET, owner="ana"),
        {"id": _uuid(17), "payload": {k: v for k, v in _point(17, SECRET, **_owned("project"))["payload"].items() if k != "project"}},
        _point(14, UNOWNED),
        _point(15, UNOWNED, visibility="project"),                     # nobody is its owner
        _point(16, SECRET, **{**_owned("private"), "project": SECRET}),
    ]
    out = {c: list(odd) for c in LISTED}
    out["episodes"].append(_point(21, SECRET, **_owned("private")))
    return out


def _value(payload, key):
    for part in key.split("."):
        payload = payload.get(part) if isinstance(payload, dict) else None
    return payload


def _holds(cond, point):
    if any(k in cond for k in ("must", "should", "must_not")):
        return (all(_holds(c, point) for c in cond.get("must", []))
                and (not cond.get("should") or any(_holds(c, point) for c in cond["should"]))
                and not any(_holds(c, point) for c in cond.get("must_not", [])))
    if "has_id" in cond:
        return point["id"] in cond["has_id"]
    if "is_empty" in cond:
        return _value(point["payload"], cond["is_empty"]["key"]) in (None, [])
    have = _value(point["payload"], cond["key"])
    have = have if isinstance(have, list) else [have]
    if "match" in cond:
        m = cond["match"]
        wanted = m["any"] if "any" in m else [m["value"]] if "value" in m else None
        return wanted is None or any(h in wanted for h in have)
    return any(isinstance(h, (int, float)) and h >= cond["range"].get("gte", h) for h in have)


class FakeStore:
    """Enough of Qdrant for the read routes. `deaf`: the filter is ignored, as by a broken store."""

    def __init__(self, *parts, deaf=False):
        self.records = {c: [p for part in parts for p in part.get(c, [])] for c in LISTED}
        self.deaf, self.requests, self.broken = deaf, [], None

    def _shown(self, p, selector):
        out = {"id": p["id"], "version": 1}
        if selector is True:
            out["payload"] = p["payload"]
        elif isinstance(selector, list):
            out["payload"] = {k: v for k, v in p["payload"].items() if k in selector}
        return out

    async def request(self, method, url, json=None, **_):
        path = httpx.URL(url).path
        self.requests.append((method, path, json))
        body, segs = json or {}, path.strip("/").split("/")
        if self.broken and re.search(self.broken, path):
            return httpx.Response(500, json={"status": {"error": "Service internal error"}})
        if path == "/collections":
            return self._ok({"collections": [{"name": c} for c in LISTED]})
        rows = self.records.get(segs[1])
        if rows is None:
            return httpx.Response(404, json={"status": {"error": f"Not found: Collection `{segs[1]}` doesn't exist!"}})
        if len(segs) == 2:
            return self._ok({"status": "green", "points_count": len(rows), "indexed_vectors_count": len(rows), "segments_count": 1,
                             "config": {"params": {"vectors": {"size": 4, "distance": "Cosine"}}}})
        flt = {} if self.deaf else body.get("filter") or {}
        hits = [p for p in rows if _holds(flt, p)] if flt else list(rows)
        if segs[-1] == "count":
            return self._ok({"count": len(hits)})
        if segs[-1] == "scroll":
            return self._ok({"points": [self._shown(p, body.get("with_payload", True)) for p in hits], "next_page_offset": None})
        if segs[-1] == "search":
            return self._ok([{**self._shown(p, body.get("with_payload")), "score": 0.9} for p in hits])
        if method == "POST" and segs[-1] == "points":
            return self._ok([self._shown(p, body.get("with_payload", True)) for p in rows if p["id"] in body["ids"]])
        if method == "GET" and len(segs) == 4:
            found = [p for p in rows if p["id"] == segs[3]]
            return self._ok(self._shown(found[0], True)) if found else httpx.Response(404, json={"status": {"error": "Not found: Point with id"}})
        return self._ok({"operation_id": 1, "status": "completed"})

    @staticmethod
    def _ok(result):
        return httpx.Response(200, json={"status": "ok", "result": result})


class FakeConn:
    asked: list = []

    async def fetchval(self, sql, *a):
        FakeConn.asked.append(sql)
        return 1

    async def fetch(self, sql, *a):
        FakeConn.asked.append(sql)
        return [{"schema": "memory", "tbl": "session_transcripts", "rows": 7, "content": SECRET}]


class FakePool:
    def acquire(self):
        return self

    async def __aenter__(self):
        return FakeConn()

    async def __aexit__(self, *exc):
        return False

    async def close(self):
        pass


@pytest.fixture
def load(monkeypatch):
    def _load(store, **env):
        for name in ("BPM_TEAM", "BPM_PERSON", "BPM_UNOWNED_OWNER", "DASHBOARD_READ_TOKEN_FILE", "SESSION_SECRET_FILE", "BPM_REQUIRED_VARS"):
            monkeypatch.delenv(name, raising=False)
        monkeypatch.setenv("SESSION_SECRET", "k" * 48)
        monkeypatch.setenv("MEMGRAPH_PROBE_ENABLED", "false")
        for k, v in env.items():
            monkeypatch.setenv(k, v)
        for mod in ("main", "routes_extended", "team"):
            sys.modules.pop(mod, None)
        main = importlib.import_module("main")

        async def embed(text):
            return [1.0, 0.0, 0.0, 0.0]

        main.config, main.http_client = main.load_config(), store
        main.pg_pool = main.mempg_pool = FakePool()
        monkeypatch.setattr(main, "embed_text", embed)
        monkeypatch.setattr(main, "get_request_user", lambda request: "admin")
        FakeConn.asked = []
        return main
    return _load


READS = ["/", "/memories", "/search", "/graph", "/decisions", "/analytics", "/tiers", "/knowledge", "/governance", "/sessions",
         "/explorer", "/system", "/api/stats", "/api/memories", "/api/recent?limit=50", "/api/graph-data", "/api/graph-data?view=project",
         "/api/graph-data?view=memory&min_strength=0", "/api/projects", "/api/tags", "/api/decisions", "/api/audit",
         "/api/unfinished-deletes", "/api/collections", "/api/tiers", "/api/knowledge", "/api/governance", "/api/sessions",
         *[f"/api/collection/{c}" for c in LISTED], "/api/pg2/tables", "/api/pg2/table/memory/session_transcripts"]


def _answers(main):
    client = TestClient(main.app, follow_redirects=False)
    got = {p: client.get(p) for p in READS}
    got["search"] = client.post("/api/search", json={"query": "text", "limit": 50})
    # The nonce of the scripts is another one in every answer (FrameHeaders).
    return {k: (r.status_code, re.sub(r"nonce=\"[^\"]+\"", "nonce", r.text)) for k, r in got.items()}


@pytest.mark.parametrize("deaf", [False, True])
def test_no_answer_shows_or_counts_what_is_not_shared(load, deaf):
    with_hidden = _answers(load(FakeStore(shared_records(), hidden_records(), deaf=deaf), BPM_TEAM="on"))
    for path, (status, text) in with_hidden.items():
        assert status < 500, (path, status, text[:200])
        for word in (SECRET, UNOWNED):
            assert word not in text, (path, word)
        assert path == "/api/collection/memory_links" or _uuid(10) not in text, path
    assert SHARED in with_hidden["/api/memories"][1] and SHARED in with_hidden["search"][1]
    if not deaf:  # and nothing else of an answer tells that there is more: with and without them it is the same
        without = _answers(load(FakeStore(shared_records()), BPM_TEAM="on"))
        for path in with_hidden:
            assert with_hidden[path] == without[path], path


def test_a_shared_link_to_a_hidden_memory_is_not_drawn(load):
    main = load(FakeStore(shared_records(), hidden_records()), BPM_TEAM="on")
    graph = TestClient(main.app).get("/api/graph-data?view=memory&min_strength=0").json()
    assert graph["edges"] == [] and graph["nodes"] == []


@pytest.mark.parametrize("env", [{"BPM_TEAM": "on"}, {"BPM_TEAM": " ON "}, {"BPM_PERSON": "ana"}, {"BPM_TEAM": "off", "BPM_PERSON": "ana"},
                                 {"BPM_TEAM": "yes"}])
def test_settings_that_turn_team_mode_on_and_never_make_a_person(load, env):
    main = load(FakeStore(shared_records(), hidden_records()), **env)
    assert main.team.TEAM is True
    assert SECRET not in TestClient(main.app).get("/api/memories").text


@pytest.mark.parametrize("env", [{}, {"BPM_TEAM": ""}, {"BPM_TEAM": "off"}])
def test_settings_that_leave_it_off(load, env):
    assert load(FakeStore(), **env).team.TEAM is False


def test_nothing_can_be_changed_in_team_mode(load):
    store = FakeStore(shared_records())
    main = load(store, BPM_TEAM="on")
    client = TestClient(main.app)
    one = f"/api/memories/{_uuid(1)}"
    for r in (client.put(one, json={"content": "x"}), client.delete(one), client.post(one + "/confirm", json={}), client.post(one + "/release", json={})):
        assert r.status_code == 403 and "team mode" in r.json()["error"]
    assert store.requests == []


def test_every_route_has_an_entry_and_one_without_is_refused(load):
    main = load(FakeStore(shared_records()), BPM_TEAM="on")
    have = {(m, r.path) for r in main.app.router.routes for m in (getattr(r, "methods", None) or {"*"}) if m != "HEAD"}
    assert have == set(main.team.ROUTES), have ^ set(main.team.ROUTES)

    @main.app.get("/api/brand-new")
    async def brand_new():
        return {"text": SECRET}

    more = APIRouter()
    more.add_api_route("/api/brand-new-too", brand_new)
    main.app.include_router(more)  # one route without a path in newer FastAPI versions

    for path in ("/api/brand-new", "/api/brand-new-too"):
        r = TestClient(main.app).get(path)
        assert r.status_code == 403 and SECRET not in r.text, path


@pytest.mark.anyio
@pytest.mark.parametrize("method,path", [
    ("POST", "/collections/claude_memories/points/recommend"), ("POST", "/collections/claude_memories/facet"),
    ("PUT", "/collections/claude_memories/points"), ("POST", "/collections/claude_memories/points/payload"),
    ("POST", "/collections/claude_memories/points/delete"), ("DELETE", "/collections/claude_memories"), ("GET", "/telemetry")])
async def test_a_store_request_the_rule_does_not_know_is_refused(load, method, path):
    main = load(FakeStore(), BPM_TEAM="on")

    async def send(*a):
        raise AssertionError("sent")

    with pytest.raises(main.team.Refused):
        await main.team.guarded(method, path, {}, send)


@pytest.mark.anyio
async def test_postgres_rows_have_no_owner_and_are_not_read(load):
    main = load(FakeStore(), BPM_TEAM="on")
    for pool in (await main.ensure_mempg_pool(), await main.ensure_pg_pool()):
        async with pool.acquire() as conn:
            assert await conn.fetchval("SELECT 1") == 1
            for call in (conn.fetchval, conn.fetch, conn.fetchrow, conn.execute):
                with pytest.raises(main.team.Refused):
                    await call("SELECT count(*) FROM memory.session_transcripts")


def test_the_page_says_what_is_shown_and_who_else_can_read(load):
    text = TestClient(load(FakeStore(), BPM_TEAM="on").app).get("/memories").text
    note = re.sub(r"\s+", " ", text[text.index('id="team-note"'):][:700])
    assert "project memories" in note and "not encrypted per person" in note and "runs the server" in note
    plain = TestClient(load(FakeStore()).app).get("/memories").text
    assert "team-note" not in plain and re.search(r'<main class="main">\n {12}\n<', plain)  # as before, to the byte


# ── One person ──────────────────────────────────────────────────────────────

def _plain_records():
    return {c: [_point(1, SHARED), _point(14, UNOWNED)] for c in LISTED}


@pytest.mark.anyio
async def test_without_team_mode_requests_and_answers_are_untouched(load):
    main = load(FakeStore())
    answer = {"status": "ok", "result": {"points": _plain_records()["episodes"], "next_page_offset": None}}
    before, seen = json.dumps(answer), []

    async def send(method, path, body):
        seen.append((method, path, body))
        return answer

    for method, path, body in [("POST", "/collections/c/points/scroll", {"limit": 5, "with_payload": True}), ("PUT", "/collections/c/points", {"points": []}),
                               ("POST", "/collections/c/points/count", {"exact": True}), ("GET", "/collections/c", None)]:
        assert await main.team.guarded(method, path, body, send) == json.loads(before)
        assert seen[-1] == (method, path, body)
    raw = main.mempg_pool
    assert await main.ensure_mempg_pool() is raw


def test_without_team_mode_everything_is_shown_and_private_records_of_a_person_are_not(load):
    plain = load(FakeStore(_plain_records()))
    text = TestClient(plain.app).get("/api/memories").text
    assert SHARED in text and UNOWNED in text
    mixed = load(FakeStore(_plain_records(), {c: [_point(10, SECRET, **_owned("private"))] for c in LISTED}))
    for path, (_, text) in _answers(mixed).items():
        if not path.startswith(("/api/pg2", "/api/sessions")):  # rows of Postgres
            assert SECRET not in text, path


# ── Nobody told the dashboard, but the store shows it ───────────────────────

def _changes(client, one):
    return (client.put(one, json={"content": "x"}), client.delete(one), client.post(one + "/confirm", json={}), client.post(one + "/release", json={}))


def test_owners_in_the_store_are_enough(load):
    """No setting: the same answers as in team mode, so what is private is not counted either."""
    told = _answers(load(FakeStore(shared_records(), hidden_records()), BPM_TEAM="on"))
    untold = _answers(load(FakeStore(shared_records(), hidden_records())))
    for path in told:
        assert untold[path] == told[path], path


@pytest.mark.parametrize("where", LISTED)
def test_one_record_with_an_owner_anywhere_stops_every_change(load, where):
    store = FakeStore(_plain_records(), {where: [_point(10, SECRET, **_owned("private"))]})
    client = TestClient(load(store).app)
    for n in (10, 1):  # hers, and one without an owner
        for r in _changes(client, f"/api/memories/{_uuid(n)}"):
            assert r.status_code == 403 and "team mode" in r.json()["error"]
    assert {m for m, _, _ in store.requests} == {"GET", "POST"}
    assert all(p == "/collections" or p.endswith("/points/scroll") for _, p, _ in store.requests)


@pytest.mark.parametrize("broken", ["^/collections$", "episodes/points/scroll"])
def test_a_store_that_cannot_be_asked_changes_nothing(load, broken):
    store = FakeStore(_plain_records(), {"claude_memories": [_point(10, SECRET, **_owned("private"))]} if broken[0] == "^" else {})
    store.broken = broken
    client = TestClient(load(store).app)
    for r in (*_changes(client, f"/api/memories/{_uuid(1)}"), client.get("/api/pg2/tables")):
        said = r.json()["error"]
        assert r.status_code == 503 and "could not be read" in said and "Nothing was changed" in said
        assert ("the list of collections" if broken[0] == "^" else "collection episodes") in said
    assert SECRET not in client.get("/api/memories").text
    assert FakeConn.asked == [] or set(FakeConn.asked) == {"SELECT 1"}
    assert "team-note" not in client.get("/memories").text  # it is not known


def test_the_store_is_asked_again_for_every_request(load):
    store = FakeStore(_plain_records())
    client = TestClient(load(store).app)
    before = client.get("/api/stats").json()
    store.records["claude_memories"].append(_point(10, SECRET, **_owned("private")))
    assert client.delete(f"/api/memories/{_uuid(10)}").status_code == 403
    store.records["claude_memories"].pop()
    assert client.get("/api/stats").json() == before


def test_the_password_account_is_not_shown_a_text_that_was_taken_back(load):
    store = FakeStore(_plain_records(), hidden_records())
    memory = _point(40, "the wording that was taken away", **{**_owned("project"), "access_count": 99})
    store.records["claude_memories"].append(memory)
    client = TestClient(load(store, BPM_TEAM="on").app)
    assert "taken away" in client.get("/api/stats").text
    memory["payload"]["visibility"] = "private"
    assert "taken away" not in client.get("/api/stats").text


CACHED = ["/api/stats", "/api/graph-data?view=project", "/api/collections", "/api/tiers", "/api/knowledge", "/api/governance"]


@pytest.mark.parametrize("path", CACHED)
def test_what_one_person_saw_is_not_kept_for_a_team(load, path):
    """The first record with an owner arrives after a page was shown: the next answer is a team's, not the kept one."""
    store = FakeStore(_plain_records())
    client = TestClient(load(store).app)
    before = client.get(path).json()
    for c, rows in hidden_records().items():
        store.records[c] = [*store.records[c], *rows]
    now = client.get(path)
    assert now.json() == TestClient(load(store, BPM_TEAM="on").app).get(path).json() != before
    assert UNOWNED not in now.text and SECRET not in now.text


@pytest.mark.parametrize("path", CACHED)
def test_an_answer_given_while_the_store_could_not_be_asked_is_not_kept(load, path):
    """One person: a single failed question about owners must not leave zeros on the pages."""
    right = TestClient(load(FakeStore(_plain_records())).app).get(path).json()
    store = FakeStore(_plain_records())
    client = TestClient(load(store).app)
    real, failed = store.request, []

    async def request(method, url, json=None, **k):
        if "episodes/points/scroll" in str(url) and len(failed) < 2:  # the question about owners comes first, and is repeated once
            failed.append(url)
            return httpx.Response(500, json={"status": {"error": "Service internal error"}})
        return await real(method, url, json=json, **k)
    store.request = request
    assert client.get(path).json() != right and failed
    assert client.get(path).json() == right


def test_health_and_sign_in_do_not_ask(load):
    store = FakeStore(_plain_records())
    client = TestClient(load(store).app)
    for path in ("/login", "/health"):
        client.get(path, follow_redirects=False)
    assert not [p for _, p, _ in store.requests if p.endswith("scroll")]


# ── The shipped compose files ───────────────────────────────────────────────

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
# Does not read these settings (packages/mcp-server/src/memory-journal-cli.ts), and shows nobody a memory.
NOT_TOLD = {"memory-journal"}


def test_every_service_that_reads_the_store_gets_the_servers_team_settings():
    readers = set()
    files = glob.glob(os.path.join(REPO, "docker-compose*.yml"))
    assert files
    for f in files:
        for name, svc in yaml.safe_load(open(f))["services"].items():
            env = svc.get("environment") or {}
            env = env if isinstance(env, dict) else dict(e.partition("=")[::2] for e in env)
            if not {"QDRANT_URL", "QDRANT_API_KEY", "CLAUDE_MEMORY_PG_HOST", "MEMPG_HOST"} & set(env) or name in NOT_TOLD:
                continue
            readers.add(name)
            assert (env.get("BPM_TEAM"), env.get("BPM_PERSON")) == ("${BPM_TEAM:-}", "${BPM_PERSON:-}"), (f, name)
    assert readers == {"mcp-server", "n8n", "dashboard"}


# ── Owners that only Postgres knows ─────────────────────────────────────────

class RowsConn(FakeConn):
    """Transcripts in Postgres. "owner": a row names one; "missing": there are no tables; "broken": the question fails."""
    state = "none"

    async def fetchval(self, sql, *a):
        FakeConn.asked.append(sql)
        if "IS NOT NULL)" not in sql:
            return 7
        if RowsConn.state == "broken":
            raise RuntimeError("no answer")
        if RowsConn.state == "missing":
            raise type("NoTable", (Exception,), {"sqlstate": "42P01"})()
        return RowsConn.state == "owner" and "session_transcripts" in sql


class RowsPool(FakePool):
    async def __aenter__(self):
        return RowsConn()


ROW_ROUTES = ["/api/sessions", "/api/pg2/tables", "/api/pg2/table/memory/session_transcripts"]


@pytest.fixture
def rows(load):
    def _start(state):
        main = load(FakeStore(_plain_records()))
        main.mempg_pool = RowsPool()
        RowsConn.state = state
        return main, TestClient(main.app)
    return _start


def test_a_row_with_an_owner_in_postgres_turns_the_rule_on(rows):
    main, client = rows("owner")
    for path in ROW_ROUTES:
        assert SECRET not in client.get(path).text, path
    assert client.get("/api/sessions").json()["transcripts"]["count"] == 0
    assert UNOWNED not in client.get("/api/memories").text  # and every other page keeps the rule from then on
    assert main.team.signs_in()


def test_a_page_that_reads_no_rows_notices_it_too(rows):
    _, client = rows("owner")
    assert UNOWNED not in client.get("/api/memories").text


def test_rows_are_hidden_while_postgres_does_not_say_whether_they_have_owners(rows):
    _, client = rows("broken")
    for path in ROW_ROUTES:
        assert SECRET not in client.get(path).text, path
    said = client.get("/api/sessions").json()["transcripts"]
    assert (said["count"], said["recent"], said["available"]) == (0, [], False)
    # The memories are in the other store, which did say that no record has an owner.
    assert UNOWNED in client.get("/api/memories").text


@pytest.mark.parametrize("state", ["none", "missing"])
def test_one_person_sees_the_rows_as_before(rows, state):
    _, client = rows(state)
    shown = client.get("/api/sessions")
    assert shown.json()["transcripts"]["count"] == 7 and SECRET in shown.text
    assert client.get("/api/pg2/tables").status_code == 200
    assert UNOWNED in client.get("/api/memories").text


def test_pages_without_rows_ask_postgres_at_most_once_a_minute(rows, monkeypatch):
    main, client = rows("none")
    for _ in range(3):
        client.get("/api/memories")
    first = len(FakeConn.asked)
    assert 0 < first <= 4  # one question for each table
    monkeypatch.setattr(main.team, "ROWS_AGAIN", 0)
    client.get("/api/memories")
    assert len(FakeConn.asked) == 2 * first
