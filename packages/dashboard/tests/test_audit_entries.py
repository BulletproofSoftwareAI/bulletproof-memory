"""Every audited action in the dashboard has its entry, also without an embedding and at another
vector size; a delete says when its entry could not be written, and the page shows it."""
import asyncio
import json
import shutil

import httpx
import pytest

from test_delete_erasure import SECRET, X, cid, env  # noqa: F401  (fixture)
from test_template_xss import _run

LT, HOT, LOG = "claude_memories", "memories_hot", "audit_log"


@pytest.fixture
def log(env, monkeypatch):  # noqa: F811
    """audit_log with a vector size (None: it cannot be read); keeps the vectors written to it."""
    main, real = env["main"], env["main"].qdrant_request
    state = {"size": 2, "refuse": False, "vectors": [], "hang": set(), "puts": 0}

    async def request(method, path, body=None, *a, **k):
        if path == f"/collections/{LOG}" and method == "GET":
            return {"status": {"error": "down"}} if state["size"] is None else {"result": {"config": {"params": {"vectors": {"size": state["size"]}}}}}
        if path.startswith(f"/collections/{LOG}/points") and method == "PUT":
            state["puts"] += 1
            if state["hang"] & {p["id"] for p in body["points"]}:
                raise httpx.ReadTimeout("timed out")
            if (state["refuse"] and all(p["payload"].get("action") != "delete_started" for p in body["points"])) or any(len(p["vector"]) != (state["size"] or 768) for p in body["points"]):
                return {"status": {"error": "Wrong input"}}
            state["vectors"] += [p["vector"] for p in body["points"]]
        if path.startswith(f"/collections/{LOG}/points/payload") and any(f'"has_id": ["{x}"]' in json.dumps(body) for x in state["hang"]):
            raise httpx.ReadTimeout("timed out")  # an entry that is there is changed in place
        return await real(method, path, body, *a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)
    for c in (LT, HOT):
        env["store"][c][X] = {"content": SECRET}
    return state


def _neutral(v):
    return v[0] == 1 and not any(v[1:])


@pytest.mark.parametrize("size, down", [(2, True), (3, False), (3, True), (None, True)])
@pytest.mark.parametrize("action", ["edit", "confirm", "release", "delete"])
def test_an_entry_is_written_without_an_embedding_and_at_another_size(env, log, action, size, down):  # noqa: F811
    log["size"], env["state"]["embed_down"] = size, down
    assert asyncio.run(env["main"]._log_audit(action, X, LT, {"content": "a"}, {"content": "b"})) is True
    assert [p["action"] for p in env["store"][LOG].values()] == [f"dashboard_{action}"]
    assert [(len(v), _neutral(v)) for v in log["vectors"]] == [(size or 768, True)]


@pytest.mark.parametrize("action, wait", [("edit", "?wait=true"), ("confirm", "?wait=true"), ("release", "?wait=true"), ("delete", "")])
def test_the_answer_to_a_change_waits_until_its_entry_is_applied(env, log, action, wait):  # noqa: F811
    env["state"]["calls"].clear()
    asyncio.run(env["main"]._log_audit(action, X, LT, {"content": "a"}, {"content": "b"}))
    first = ["PUT /collections/earlier_wordings/points?wait=true"] if action == "edit" else []  # the text from before, before its entry
    assert [c for c in env["state"]["calls"] if c.startswith("PUT")] == [*first, f"PUT /collections/{LOG}/points{wait}"]


def test_an_entry_keeps_its_embedding_and_a_refused_one_is_not_written(env, log):  # noqa: F811
    asyncio.run(env["main"]._log_audit("edit", X, LT, {"content": "a"}, {"content": "b"}))
    assert log["vectors"] == [[0.1, 0.2]]
    log["refuse"], log["puts"] = True, 0
    assert asyncio.run(env["main"]._log_audit("edit", X, LT, {"content": "a"}, {"content": "b"})) is False
    assert log["puts"] == 1  # the size was not the reason: not tried again


def test_a_delete_without_an_embedding_is_complete_and_audited_without_the_text(env, log):  # noqa: F811
    env["store"][LOG] = {cid(1): {"action": "store", "details": {"memory_id": X, "content_preview": SECRET}}}
    env["state"]["embed_down"] = True
    r = env["delete"](X)
    assert r.status_code == 200 and r.json()["audit_entries_stripped"] == 1 and "note" not in r.json(), r.text
    entries = [p["details"] for p in env["store"][LOG].values() if p["action"] == "dashboard_delete"]
    assert sorted(e["collection"] for e in entries) == [LT, HOT]
    assert all(e["memory_id"] == X and e["content_sha256"] == env["main"].audit_text.fingerprint(SECRET) and "content_preview" not in e for e in entries)
    assert SECRET not in json.dumps(env["store"][LOG]) and all(map(_neutral, log["vectors"]))
    assert "text_erased_at" in env["store"][LOG][cid(1)]


def test_a_delete_whose_entries_cannot_be_written_stands_and_says_so(env, log):  # noqa: F811
    log["refuse"] = True
    r = env["delete"](X)
    assert r.status_code == 200 and r.json()["audit_entries_missing"] == 2 and r.json()["note"].startswith("Not every audit entry"), r.text
    assert X not in env["store"][LT] and X not in env["store"][HOT]


@pytest.mark.parametrize("size", [2, 3])  # the size the model has, and another one
@pytest.mark.parametrize("change, erase", [(False, False), (True, False), (False, True), (True, True)])
@pytest.mark.parametrize("action", ["edit", "confirm", "release"])
def test_an_entry_of_a_change_is_written_again_by_the_delete(env, log, action, change, erase, size):  # noqa: F811
    log["size"], env["state"]["embed_down"] = size, change
    # As an earlier version wrote it, with the text: a new entry has none to lose (test_audit_without_text.py).
    details = {"memory_id": X, "collection": LT, "content_preview": SECRET, **({"changes": {"content": {"from": SECRET, "to": "b"}}} if action == "edit" else {})}
    entry = {"action": f"dashboard_{action}", "timestamp": "2026-01-01T00:00:00Z", "session_id": "dashboard", "details": details}
    assert asyncio.run(env["main"]._put_audit_entry(LOG, "0d0d0d0d-0000-4000-8000-00000000000d", None if change else [1.0, 2.0], entry)) is None
    env["state"]["embed_down"] = erase
    r = env["delete"](X)
    assert r.status_code == 200 and r.json()["status"] == "ok" and r.json()["audit_entries_stripped"] == 1 and "note" not in r.json(), r.text
    assert SECRET not in json.dumps(env["store"])


def test_the_count_includes_the_summaries_that_the_delete_changed(env, log):  # noqa: F811
    env["store"][LT][cid(9)] = {"content": f"[SUMMARIZED from 1 memories]\n\n[1] {SECRET}", "is_summary": True, "summarized_from": [X]}
    log["refuse"] = True
    r = env["delete"](X)
    assert r.status_code == 200 and r.json()["audit_entries_missing"] == 3, r.text


@pytest.mark.parametrize("down", [True, False])
def test_an_older_entry_whose_write_times_out_is_reported_and_the_next_ones_lose_the_text(env, log, down):  # noqa: F811
    env["store"][LOG] = {cid(n): {"action": "store", "details": {"memory_id": X, "content_preview": SECRET}} for n in (1, 2, 3)}
    env["state"]["embed_down"] = down
    log["hang"] = {cid(1)}
    r = env["delete"](X)
    assert r.status_code == 500 and r.json()["status"] == "incomplete", r.text
    assert sorted(r.json()["deleted_from"]) == [LT, HOT] and r.json()["audit_entries_stripped"] == 2, r.text
    assert [e["id"] for e in r.json()["errors"]] == [cid(1)] and "still holds" not in r.json()["errors"][0]["error"], r.text
    assert [SECRET in json.dumps(env["store"][LOG][cid(n)]) for n in (1, 2, 3)] == [True, False, False]


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_the_page_shows_the_note_of_an_incomplete_delete(tmp_path):
    row = {"id": "m1", "content": "text", "tags": [], "type": "fact"}
    answers = {"__click": True, "__press": ["Delete"], "/api/memories?": {"memories": [row], "total": 1, "page": 1, "pages": 1, "total_pages": 1},
               "/api/": {}, "/api/memories/m1": {"status": "incomplete", "error": "what failed", "note": "what the answer adds"}}
    assert _run("memories.html", answers, tmp_path)["alerts"] == ["Error: what failed\n\nwhat the answer adds"]
    del answers["/api/memories/m1"]["note"]
    assert _run("memories.html", answers, tmp_path)["alerts"] == ["Error: what failed"]


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
@pytest.mark.parametrize("held, press, path", [(True, ["Release"], "/release"), (False, ["Confirm as guidance"], "/confirm"), (False, ["Edit", "Save"], ""), (False, ["Delete"], "")])
def test_the_page_shows_the_note_of_an_answer(tmp_path, held, press, path):
    row = {"id": "m1", "content": "text", "tags": [], "type": "fact", "quarantine_status": "quarantined" if held else None}
    answers = {"__click": True, "__press": press, "/api/memories?": {"memories": [row], "total": 1, "page": 1, "pages": 1, "total_pages": 1},
               "/api/": {}, f"/api/memories/m1{path}": {"status": "ok", "note": "what the answer adds"}}
    out = _run("memories.html", answers, tmp_path)
    assert out["alerts"] == ["what the answer adds"], out["texts"]
    answers[f"/api/memories/m1{path}"] = {"status": "ok"}
    assert _run("memories.html", answers, tmp_path)["alerts"] == []


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_the_page_shows_why_an_edit_was_refused(tmp_path):
    row = {"id": "m1", "content": "text", "tags": [], "type": "fact"}
    answers = {"__click": True, "__press": ["Edit", "Save"], "/api/memories?": {"memories": [row], "total": 1, "page": 1, "pages": 1, "total_pages": 1},
               "/api/": {}, "/api/memories/m1": {"__http_status": 503, "error": "Nothing was saved: why. Try again in a moment."}}
    alerts = _run("memories.html", answers, tmp_path)["alerts"]
    assert len(alerts) == 1 and "Nothing was saved: why. Try again in a moment." in alerts[0], alerts
