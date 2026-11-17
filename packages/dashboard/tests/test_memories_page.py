"""The Memories page shows its rows on a fresh install.

1.1.19 known issue: GET /api/memories answered the total and an empty list until a
column header was clicked. Its default sort is created_at, for which it asked Qdrant to
order the scroll (`order_by`); init/init-collections-v3.sh creates the created_at index
as `keyword`, and Qdrant refuses to order by a keyword index. The refusal came back as
an error answer, which the page read as "no points".

Qdrant is a fake of qdrant_request that answers like the REST API with that index: a
scroll that carries `order_by` is refused with an error answer, a scroll pages by point
id with an inclusive offset, `with_payload` given as a list returns those fields only,
and a retrieve by ids answers in id order, not in the order asked.
"""
import importlib
import json
import secrets
import sys

import pytest
from fastapi.testclient import TestClient


def _pid(n):
    return f"00000000-0000-4000-8000-{n:012d}"


def _matches(payload, flt):
    if not flt:
        return True
    return all(
        (c["match"]["value"] in v if isinstance(v := payload.get(c["key"]), list) else v == c["match"]["value"])
        for c in flt.get("must", [])
    )


@pytest.fixture
def env(monkeypatch):
    monkeypatch.setenv("SESSION_SECRET", secrets.token_hex(32))
    monkeypatch.delenv("DASHBOARD_USER", raising=False)
    monkeypatch.delenv("CONFIG_PATH", raising=False)
    sys.modules.pop("main", None)
    sys.modules.pop("routes_extended", None)
    main = importlib.import_module("main")
    monkeypatch.setattr(main, "config", main.load_config())

    store: dict = {}
    state = {"calls": [], "missing": False, "retrieve_error": False, "scroll": "", "scrolls": 0}

    async def fake_qdrant(method, path, body=None, *a, **k):
        body = json.loads(json.dumps(body))
        state["calls"].append((method, path, body))
        parts = path.strip("/").split("/")
        assert method == "POST" and parts[0] == "collections" and parts[1] == "claude_memories", path
        if state["missing"]:
            return {"status": {"error": "Not found: Collection"}, "http_status": 404}
        op = parts[2:]
        if op == ["points", "count"]:
            return {"result": {"count": sum(1 for p in store.values() if _matches(p, body.get("filter")))}, "status": "ok"}
        if op == ["points", "scroll"]:
            if "order_by" in body:  # what Qdrant answers for a keyword index
                return {"status": {"error": "Qdrant answered HTTP 400"}, "http_status": 400}
            state["scrolls"] += 1
            assert state["scrolls"] <= 50, "the scan did not stop"
            if state["scroll"] == "stuck":  # a well-formed answer that never advances
                return {"result": {"points": [{"id": _pid(1), "payload": {}}], "next_page_offset": _pid(1)},
                        "status": "ok"}
            if state["scroll"] == "endless":  # a well-formed answer that always has one more page
                n = state["scrolls"]
                return {"result": {"points": [{"id": _pid(n), "payload": {}}], "next_page_offset": _pid(n + 1)},
                        "status": "ok"}
            hits = sorted((i, p) for i, p in store.items() if _matches(p, body.get("filter")))
            if body.get("offset") is not None:
                hits = [h for h in hits if h[0] >= body["offset"]]
            limit = body.get("limit", 10)
            page, rest = hits[:limit], hits[limit:]
            fields = body.get("with_payload")
            def view(p):
                return {k: v for k, v in p.items() if k in fields} if isinstance(fields, list) else dict(p)
            return {"result": {"points": [{"id": i, "payload": view(p)} for i, p in page],
                               "next_page_offset": rest[0][0] if rest else None}, "status": "ok"}
        if op == ["points"]:
            if state["retrieve_error"]:
                return {"status": {"error": "Qdrant answered HTTP 500"}, "http_status": 500}
            return {"result": [{"id": i, "payload": dict(store[i])} for i in sorted(body["ids"]) if i in store], "status": "ok"}
        raise AssertionError(f"unexpected Qdrant call: {path}")

    monkeypatch.setattr(main, "qdrant_request", fake_qdrant)
    client = TestClient(main.app)
    client.cookies.set("session", main.create_session_token(main.DASH_USER))
    return {"store": store, "state": state, "client": client, "main": main}


def _seed(store, n, start_day=1):
    """n memories; point n is the newest, and ids are NOT in time order."""
    for i in range(1, n + 1):
        store[_pid((i * 7919) % 100000)] = {
            "content": f"memory {i}", "type": "fact", "project": "p" if i % 2 else "q",
            "created_at": f"2026-10-{start_day + (i - 1) // 24:02d}T{(i - 1) % 24:02d}:00:00.000Z",
        }


def _contents(r):
    return [m["content"] for m in r.json()["memories"]]


def test_the_default_view_lists_the_newest_memories(env):
    _seed(env["store"], 30)
    r = env["client"].get("/api/memories")
    assert r.status_code == 200
    assert r.json()["total"] == 30
    assert _contents(r) == [f"memory {i}" for i in range(30, 5, -1)]


def test_no_scroll_asks_qdrant_to_order(env):
    _seed(env["store"], 30)
    env["client"].get("/api/memories")
    env["client"].get("/api/memories?sort=type")
    scrolls = [b for (_, p, b) in env["state"]["calls"] if p.endswith("/points/scroll")]
    assert scrolls and all("order_by" not in b for b in scrolls)


def test_the_second_page_continues_where_the_first_ended_and_ascending_reverses(env):
    _seed(env["store"], 30)
    assert _contents(env["client"].get("/api/memories?page=2")) == [f"memory {i}" for i in range(5, 0, -1)]
    assert _contents(env["client"].get("/api/memories?order=asc")) == [f"memory {i}" for i in range(1, 26)]
    assert _contents(env["client"].get("/api/memories?page=3")) == []


def test_only_the_page_is_fetched_whole(env):
    _seed(env["store"], 30)
    env["client"].get("/api/memories")
    scrolls = [b for (_, p, b) in env["state"]["calls"] if p.endswith("/points/scroll")]
    assert all(b["with_payload"] == ["created_at"] for b in scrolls)
    retrieves = [b for (_, p, b) in env["state"]["calls"] if p.endswith("/points")]
    assert len(retrieves) == 1 and len(retrieves[0]["ids"]) == 25


def test_every_page_of_the_scroll_is_read(env):
    _seed(env["store"], 1203)
    r = env["client"].get("/api/memories")
    assert r.json()["total"] == 1203
    assert _contents(r)[0] == "memory 1203"
    scrolls = [b for (_, p, b) in env["state"]["calls"] if p.endswith("/points/scroll")]
    assert len(scrolls) == 2


def test_a_filter_narrows_the_list_and_the_total(env):
    _seed(env["store"], 30)
    r = env["client"].get("/api/memories?project=q")
    assert r.json()["total"] == 15
    assert _contents(r) == [f"memory {i}" for i in range(30, 0, -2)]


def test_memories_without_a_time_come_last_and_equal_times_keep_a_stable_order(env):
    _seed(env["store"], 3)
    env["store"][_pid(99990)] = {"content": "no time", "type": "fact"}
    env["store"][_pid(99991)] = {"content": "odd time", "type": "fact", "created_at": 17}
    env["store"][_pid(99992)] = {"content": "twin b", "type": "fact", "created_at": "2026-10-01T02:00:00.000Z"}
    first = _contents(env["client"].get("/api/memories"))
    assert first[:2] == ["twin b", "memory 3"] and first[2:4] == ["memory 2", "memory 1"]
    assert sorted(first[4:]) == ["no time", "odd time"]
    assert _contents(env["client"].get("/api/memories")) == first


def test_the_other_sorts_still_work(env):
    _seed(env["store"], 30)
    r = env["client"].get("/api/memories?sort=project&order=asc")
    assert r.status_code == 200 and len(r.json()["memories"]) == 25
    assert [m["project"] for m in r.json()["memories"]] == sorted(m["project"] for m in r.json()["memories"])


def test_an_empty_store_and_a_missing_collection_are_empty_lists(env):
    r = env["client"].get("/api/memories")
    assert r.status_code == 200 and r.json()["memories"] == [] and r.json()["total"] == 0
    env["state"]["missing"] = True
    r = env["client"].get("/api/memories")
    assert r.status_code == 200 and r.json()["memories"] == []


def test_a_failed_retrieve_is_an_empty_page_and_a_fixed_log_line(env, caplog):
    _seed(env["store"], 5)
    env["state"]["retrieve_error"] = True
    with caplog.at_level("WARNING"):
        r = env["client"].get("/api/memories")
    assert r.status_code == 200 and r.json()["memories"] == []
    assert "Memories: Qdrant answered an error to the retrieve" in caplog.text


def test_a_scroll_that_does_not_advance_ends_as_an_empty_page_and_a_fixed_log_line(env, caplog):
    """Codex audit, 2026-11-17: a shape-valid answer that repeats its next_page_offset made the scan
    loop for ever, 1000 keys more each time."""
    _seed(env["store"], 5)
    env["state"]["scroll"] = "stuck"
    with caplog.at_level("WARNING"):
        r = env["client"].get("/api/memories")
    assert r.status_code == 200 and r.json()["memories"] == []
    assert env["state"]["scrolls"] == 2  # the second answer repeats an offset already used
    assert "Memories: Qdrant's scroll did not end" in caplog.text


def test_a_scroll_with_no_end_stops_at_the_page_limit(env, caplog, monkeypatch):
    _seed(env["store"], 5)
    env["state"]["scroll"] = "endless"
    monkeypatch.setattr(env["main"], "MEMORIES_SCAN_MAX_PAGES", 7)
    with caplog.at_level("WARNING"):
        r = env["client"].get("/api/memories")
    assert r.status_code == 200 and r.json()["memories"] == []
    assert env["state"]["scrolls"] == 7
    assert "Memories: Qdrant's scroll did not end" in caplog.text
    assert not [c for c in env["state"]["calls"] if c[1].endswith("/points")], "nothing is fetched after a refused scan"
