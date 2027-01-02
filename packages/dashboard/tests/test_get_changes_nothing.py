"""No GET route changes a store.

A link on another site can make a signed-in browser send a GET, so a GET must only read. Every
GET route of the app is called here, and every request to Qdrant, to the memory server and to
PostgreSQL is written down. A new GET route fails the first test until it is listed.
"""
import re

from fastapi.testclient import TestClient

from test_team_memory import LISTED, FakeConn, FakePool, _uuid, shared_records
from test_team_memory import load  # noqa: F401 - the fixture: the operator, signed in
from test_team_people import ANA, Browser, FakeTeam, SERVER, records
from test_team_people import load as load_team  # noqa: F401 - the fixture: team mode

# Each GET route, and the addresses it is called at. Two of them exist only in team mode.
CALLS = {
    **{p: [p] for p in ("/", "/memories", "/search", "/graph", "/decisions", "/analytics", "/tiers", "/knowledge", "/governance",
                        "/sessions", "/explorer", "/system", "/login", "/health", "/openapi.json", "/api/stats", "/api/projects",
                        "/api/tags", "/api/unfinished-deletes", "/api/audit", "/api/collections", "/api/pg2/tables", "/api/tiers",
                        "/api/knowledge", "/api/governance", "/api/sessions", "/api/my-sessions")},
    "/api/memories": ["/api/memories", "/api/memories?search=text&project=blue"],
    "/api/recent": ["/api/recent?limit=50"],
    "/api/decisions": ["/api/decisions", "/api/decisions?project=blue"],
    "/api/graph-data": ["/api/graph-data", "/api/graph-data?view=project", "/api/graph-data?view=memory&min_strength=0"],
    "/api/collection/{name}": [f"/api/collection/{c}" for c in LISTED],
    "/api/pg2/table/{schema}/{table}": ["/api/pg2/table/memory/session_transcripts"],
    "/api/my-sessions/{session_id}": ["/api/my-sessions/s-ana"],
    "/logout": ["/logout"],  # last: it ends the browser's own session, and changes no store
}
ONLY_FOR_A_PERSON = {"/api/my-sessions", "/api/my-sessions/{session_id}"}


def _one_persons():
    """The records of a store that one person uses alone: none has an owner."""
    return {c: [{**p, "payload": {k: v for k, v in p["payload"].items() if k not in ("owner", "owner_assurance", "visibility")}} for p in rows]
            for c, rows in shared_records().items()}


def _reads(method, url, body):
    """Whether this request only reads: a GET, a Qdrant query sent as POST, or the memory server's read route."""
    path = re.sub(r"^https?://[^/]+", "", str(url)).split("?")[0]
    if method == "GET":
        return True
    if str(url).startswith(SERVER):
        return (method, path) in {("POST", "/person/read"), ("POST", "/person/rights")}
    # POST .../points fetches by id; a PUT to the same path stores.
    return method == "POST" and re.fullmatch(r"/collections/[^/]+/points(/(scroll|count|search|query))?", path) is not None


def _only_selects(sql):
    return re.match(r"\s*(SELECT|WITH)\b", sql, re.I) and not re.search(
        r"\b(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|GRANT|CALL|DO|COPY|NEXTVAL|SETVAL)\b", sql, re.I)


class Recorder(FakeTeam):
    def __init__(self, *parts):
        super().__init__(*parts)
        self.writes, self.sent = [], 0

    async def request(self, method, url, json=None, **kw):
        self.sent += 1
        if not _reads(method, url, json):
            self.writes.append((method, str(url)))
        return await super().request(method, url, json=json, **kw)


class RecordingConn(FakeConn):
    async def execute(self, sql, *a):
        FakeConn.asked.append(sql)
        return "UPDATE 1"

    async def fetchrow(self, sql, *a):
        FakeConn.asked.append(sql)
        return None


class RecordingPool(FakePool):
    async def __aenter__(self):
        return RecordingConn()


def _watch(main):
    main.pg_pool = main.mempg_pool = RecordingPool()
    FakeConn.asked = []


def _assert_nothing_changed(store, where):
    assert store.writes == [], where
    assert [sql for sql in FakeConn.asked if not _only_selects(sql)] == [], where


def test_every_get_route_is_listed(load):  # noqa: F811
    main = load(Recorder(_one_persons()))
    got = {r.path for r in main.app.routes if "GET" in (getattr(r, "methods", None) or ())}
    assert got == set(CALLS)


def test_no_get_route_changes_a_store(load):  # noqa: F811
    store = Recorder(_one_persons())
    main = load(store)
    _watch(main)
    client = TestClient(main.app, follow_redirects=False)
    for route, addresses in CALLS.items():
        for address in addresses:
            status = client.get(address).status_code
            # Signed in, the sign-in page leads on. Everything else really ran.
            want = 404 if route in ONLY_FOR_A_PERSON else 307 if route == "/login" else 303 if route == "/logout" else 200
            assert status == want, (address, status)
            _assert_nothing_changed(store, address)
    assert store.sent > 20 and len(FakeConn.asked) > 5, "the fakes were not asked, so this test shows nothing"


def test_no_get_route_changes_a_store_for_a_person(load_team):  # noqa: F811
    store = Recorder(*records())
    main = load_team(store)
    _watch(main)
    ana = Browser(main)
    assert ana.sign_in(ANA).headers["location"] == "/"
    for route, addresses in CALLS.items():
        for address in addresses:
            status = ana.get(address).status_code
            assert status < 500 or route.startswith("/api/pg2/"), (address, status)
            if route in ONLY_FOR_A_PERSON:
                assert status == 200, address
            _assert_nothing_changed(store, address)
    assert store.changed == [] and store.sent > 20


def test_the_recorder_sees_a_change(load):  # noqa: F811
    """Control: the same fakes do notice a route that writes."""
    store = Recorder(_one_persons())
    main = load(store)
    _watch(main)
    TestClient(main.app, raise_server_exceptions=False).delete(f"/api/memories/{_uuid(1)}")
    assert store.writes
