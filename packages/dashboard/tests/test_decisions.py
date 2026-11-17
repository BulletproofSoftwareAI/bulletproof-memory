"""The Decisions page lists the decisions the product actually stores.

Until 1.1.17 GET /api/decisions ran `SELECT * FROM memory_decisions` against
Postgres. No schema in this repository creates that table and nothing writes
it, so on the stack docker-compose.yml builds the endpoint answered 500
(asyncpg UndefinedTableError) and the page showed "Error".

A decision is a memory: `memory_store(type: "decision")` writes it to the
long-term Qdrant collection, and the page's own empty state tells the operator
to "store memories with type decision or tag decision". The endpoint reads
those points.

Qdrant is a fake of qdrant_request that answers like the REST API: a filter
match on an array field holds for any element, scroll pages by point id with
an inclusive offset, and an error status comes back as a JSON body.
"""
import importlib
import json
import secrets
import sys

import pytest
from fastapi.testclient import TestClient

HOSTILE = '<img src=x onerror="alert(1)">'


def _pid(n):
    return f"00000000-0000-4000-8000-{n:012d}"


def _field_holds(v, pred):
    return any(pred(x) for x in v) if isinstance(v, list) else pred(v)


def _holds(payload, cond):
    if any(k in cond for k in ("must", "should", "must_not")):
        return _matches(payload, cond)
    return _field_holds(payload.get(cond["key"]), lambda x: x == cond["match"]["value"])


def _matches(payload, flt):
    if not flt:
        return True
    if not all(_holds(payload, c) for c in flt.get("must", [])):
        return False
    should = flt.get("should", [])
    if should and not any(_holds(payload, c) for c in should):
        return False
    return not any(_holds(payload, c) for c in flt.get("must_not", []))


@pytest.fixture
def env(monkeypatch):
    monkeypatch.setenv("SESSION_SECRET", secrets.token_hex(32))
    monkeypatch.delenv("DASHBOARD_USER", raising=False)
    monkeypatch.delenv("CONFIG_PATH", raising=False)
    sys.modules.pop("main", None)
    sys.modules.pop("routes_extended", None)
    main = importlib.import_module("main")
    monkeypatch.setattr(main, "config", main.load_config())

    store = {"claude_memories": {}}
    state = {"calls": [], "error": None, "raise": None}

    async def fake_qdrant(method, path, body=None, *a, **k):
        state["calls"].append((method, path, json.loads(json.dumps(body))))
        if state["raise"]:
            raise state["raise"]
        parts = path.strip("/").split("/")
        assert method == "POST" and parts[0] == "collections" and parts[2:] == ["points", "scroll"], path
        if state["error"]:
            return {"status": {"error": state["error"]}, "time": 0.0}
        if parts[1] not in store:
            return {"status": {"error": f"Not found: Collection `{parts[1]}` doesn't exist!"}, "time": 0.0}
        assert "order_by" not in body, "created_at has a keyword index; Qdrant refuses to order by it"
        hits = sorted((i, p) for i, p in store[parts[1]].items() if _matches(p, body.get("filter")))
        if body.get("offset") is not None:
            hits = [h for h in hits if h[0] >= body["offset"]]
        limit = body.get("limit", 10)
        page, rest = hits[:limit], hits[limit:]
        return {"result": {"points": [{"id": i, "payload": json.loads(json.dumps(p))} for i, p in page],
                           "next_page_offset": rest[0][0] if rest else None}, "status": "ok"}

    async def no_postgres(*a, **k):
        raise AssertionError("the Decisions page must not need a Postgres table")

    monkeypatch.setattr(main, "qdrant_request", fake_qdrant)
    monkeypatch.setattr(main, "ensure_pg_pool", no_postgres)
    monkeypatch.setattr(main, "ensure_mempg_pool", no_postgres)
    client = TestClient(main.app)
    client.cookies.set("session", main.create_session_token(main.DASH_USER))
    return {"store": store["claude_memories"], "stores": store, "state": state, "client": client}


def _seed(store):
    store[_pid(1)] = {"content": "Standardize on Apache-2.0 for all public repos.\nLegal signed off.",
                      "type": "decision", "project": "bulletproof", "tags": ["licensing", "oss"],
                      "created_at": "2026-11-01T10:00:00.000Z"}
    store[_pid(2)] = {"content": "Use Postgres 16 for the cold tier", "type": "fact", "project": "memory",
                      "tags": ["decision", "db"], "created_at": "2026-11-05T09:30:00.000Z", "status": "superseded"}
    store[_pid(3)] = {"content": "The office is closed on Friday", "type": "fact", "project": "bulletproof",
                      "tags": ["calendar"], "created_at": "2026-11-09T00:00:00.000Z"}
    store[_pid(4)] = {"content": "\n  Ship the dashboard fix as a draft PR  \nsecond line", "type": "decision",
                      "project": "memory", "tags": [], "created_at": "2026-11-10T08:00:00.000Z", "status": "active"}


def test_decisions_are_the_memories_stored_as_decisions(env):
    _seed(env["store"])
    r = env["client"].get("/api/decisions")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["total"] == 3
    # Newest first; the plain fact (_pid(3)) is not a decision.
    assert [d["id"] for d in body["decisions"]] == [_pid(4), _pid(2), _pid(1)]
    first, tagged, oldest = body["decisions"]
    assert first == {
        "id": _pid(4), "project": "memory", "title": "Ship the dashboard fix as a draft PR",
        "decision": "\n  Ship the dashboard fix as a draft PR  \nsecond line", "type": "decision",
        "status": "active", "tags": [], "decided_at": "2026-11-10T08:00:00.000Z",
    }
    assert tagged["type"] == "fact" and tagged["tags"] == ["decision", "db"] and tagged["status"] == "superseded"
    # A memory_store payload carries no status: it reads as active, as on the Memories page.
    assert oldest["status"] == "active"
    assert oldest["title"] == "Standardize on Apache-2.0 for all public repos."
    assert oldest["decision"].endswith("Legal signed off.")


def test_decisions_read_the_configured_long_term_collection(env):
    _seed(env["store"])
    env["client"].get("/api/decisions")
    paths = {path for _, path, _ in env["state"]["calls"]}
    assert paths == {"/collections/claude_memories/points/scroll"}


def test_no_decisions_is_an_empty_list_not_an_error(env):
    env["store"][_pid(3)] = {"content": "not a decision", "type": "fact", "tags": []}
    r = env["client"].get("/api/decisions")
    assert r.status_code == 200, r.text
    assert r.json() == {"decisions": [], "total": 0}


def test_a_stack_whose_collection_is_not_created_yet_has_no_decisions(env):
    del env["stores"]["claude_memories"]
    r = env["client"].get("/api/decisions")
    assert r.status_code == 200, r.text
    assert r.json() == {"decisions": [], "total": 0}


def test_project_and_status_filters(env):
    _seed(env["store"])
    by_project = env["client"].get("/api/decisions", params={"project": "memory"}).json()
    assert [d["id"] for d in by_project["decisions"]] == [_pid(4), _pid(2)]
    assert by_project["total"] == 2
    active = env["client"].get("/api/decisions", params={"status": "active"}).json()
    assert [d["id"] for d in active["decisions"]] == [_pid(4), _pid(1)]
    superseded = env["client"].get("/api/decisions", params={"project": "memory", "status": "superseded"}).json()
    assert [d["id"] for d in superseded["decisions"]] == [_pid(2)]
    assert env["client"].get("/api/decisions", params={"project": "nope"}).json() == {"decisions": [], "total": 0}


def test_every_page_of_the_scroll_is_read(env):
    for n in range(1, 621):
        env["store"][_pid(n)] = {"content": f"decision {n}", "type": "decision",
                                 "created_at": f"2026-01-01T00:00:00.{n:03d}Z"}
    body = env["client"].get("/api/decisions").json()
    assert body["total"] == 620 and len(body["decisions"]) == 620
    assert body["decisions"][0]["id"] == _pid(620) and body["decisions"][-1]["id"] == _pid(1)
    assert len(env["state"]["calls"]) > 1, "one scroll call cannot have returned 620 points"


def test_the_list_is_capped_at_the_newest_and_total_says_how_many_there_are(env):
    main = sys.modules["main"]
    for n in range(1, main.DECISIONS_LIMIT + 6):
        env["store"][_pid(n)] = {"content": f"decision {n}", "type": "decision", "created_at": f"2026-01-01T00:00:{n:08d}Z"}
    body = env["client"].get("/api/decisions").json()
    assert body["total"] == main.DECISIONS_LIMIT + 5
    assert len(body["decisions"]) == main.DECISIONS_LIMIT
    assert body["decisions"][0]["id"] == _pid(main.DECISIONS_LIMIT + 5)


def test_odd_payloads_do_not_break_the_page(env):
    env["store"][_pid(1)] = {"text": "legacy text field", "type": "decision", "tags": "decision", "created_at": None}
    env["store"][_pid(2)] = {"content": None, "type": "decision", "tags": [7, "ok", None], "project": None, "status": ""}
    r = env["client"].get("/api/decisions")
    assert r.status_code == 200, r.text
    by_id = {d["id"]: d for d in r.json()["decisions"]}
    assert by_id[_pid(1)]["decision"] == "legacy text field" and by_id[_pid(1)]["decided_at"] is None
    assert by_id[_pid(1)]["tags"] == []
    assert by_id[_pid(2)] == {"id": _pid(2), "project": "", "title": "", "decision": "", "type": "decision",
                              "status": "active", "tags": ["ok"], "decided_at": None}


def test_stored_text_is_returned_as_json_data_never_as_markup(env):
    env["store"][_pid(1)] = {"content": HOSTILE, "type": "decision", "project": HOSTILE, "tags": [HOSTILE, "decision"]}
    r = env["client"].get("/api/decisions")
    assert r.headers["content-type"].startswith("application/json")
    d = r.json()["decisions"][0]
    assert d["title"] == HOSTILE and d["decision"] == HOSTILE and d["project"] == HOSTILE and d["tags"][0] == HOSTILE
    # The page itself is static: no stored value is rendered into its HTML by the server.
    page = env["client"].get("/decisions")
    assert page.status_code == 200 and "onerror" not in page.text


def test_a_qdrant_error_is_reported_not_shown_as_no_decisions(env):
    env["state"]["error"] = "Service internal error"
    r = env["client"].get("/api/decisions")
    assert r.status_code == 502
    # Final-review round 2: Qdrant's own text is not passed on (it can hold the key it received).
    assert "Service internal error" not in r.json()["error"]
    assert r.json()["error"] == "Qdrant error: Qdrant answered an error"
    assert "decisions" not in r.json()


def test_an_unreachable_qdrant_is_reported(env):
    env["state"]["raise"] = ConnectionError("connection refused to http://qdrant:6333")
    r = env["client"].get("/api/decisions")
    assert r.status_code == 503
    assert r.json() == {"error": "Qdrant is not reachable"}
