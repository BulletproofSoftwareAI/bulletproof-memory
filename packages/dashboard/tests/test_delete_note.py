"""The note of a delete: written before the search, by the MCP server and the dashboard alike (deletion-note.ts)."""
import json
import shutil

import pytest

from test_template_xss import _run
from test_edit_and_copies import BEFORE, HOT, LT, OLD, X, _moved, cid, env  # noqa: F401

LOG = "audit_log"


def _notes(env):  # noqa: F811
    return {p["details"]["memory_id"]: p for p in env["store"][LOG].values() if p.get("action") == "delete_started"}


def test_the_note_is_where_the_server_looks_for_it(env):  # noqa: F811
    # The same value stands in packages/mcp-server/tests/deletion-note.test.ts.
    assert env["main"]._note_id("{11111111-1111-4111-8111-11111111111A}") == "949393b8-9bf2-5f18-84e3-8e68cd6a0a16"


def test_a_delete_notes_every_id_the_memory_had_before_it_removes_anything_and_finishes_the_notes(env, monkeypatch):  # noqa: F811
    _moved(env)
    main, inner, first = env["main"], env["main"].qdrant_request, []

    async def request(method, path, body=None, *a, **k):
        if "/points/delete" in path and not first:
            first.append({i: "finished_at" in n for i, n in _notes(env).items()})
        return await inner(method, path, body, *a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)
    assert env["delete"]().status_code == 200
    assert first == [{X: False, BEFORE: False}]
    notes = _notes(env)
    assert all(n["finished_at"] for n in notes.values()) and notes[X]["details"]["memory_ids"] == sorted([X, BEFORE])
    assert OLD not in json.dumps(notes)


def test_a_delete_whose_note_cannot_be_written_is_incomplete(env, monkeypatch):  # noqa: F811
    main, inner = env["main"], env["main"].qdrant_request

    async def request(method, path, body=None, *a, **k):
        if method == "PUT" and f"/{LOG}/" in path:
            return {"status": {"error": "Service internal error"}}
        return await inner(method, path, body, *a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)
    r = env["delete"]()
    assert r.status_code == 500 and r.json()["removed"] is True and r.json()["record_missing"] is True, r.text
    assert r.json()["error"].startswith("The memory is removed, but the record") and "Repeat the delete" in r.json()["error"]
    assert X not in env["store"][LT]
    monkeypatch.setattr(main, "qdrant_request", inner)
    again = env["delete"]()  # the memory is gone, and its delete is finished all the same
    assert again.status_code == 200 and "on record" in again.json()["note"], again.text
    assert all(n["finished_at"] for n in _notes(env).values()) and _notes(env)


@pytest.mark.parametrize("made, gone", [("2020-01-01T00:00:00Z", True), (None, True), ("2999-01-01T00:00:00Z", False)], ids=["old", "without a time", "made since"])
def test_a_repeated_delete_covers_the_ids_of_the_one_that_stopped(env, made, gone):  # noqa: F811
    main, lt = env["main"], env["store"][LT]
    lt.clear()
    env["store"][HOT].clear()
    env["store"][HOT][BEFORE] = {"content": OLD, **({"created_at": made} if made else {})}
    env["store"][LOG][main._note_id(X)] = {"action": "delete_started", "started_at": "2026-01-01T00:00:00+00:00", "details": {"memory_id": X, "memory_ids": [BEFORE, X]}}
    env["delete"]()
    assert (BEFORE not in env["store"][HOT]) == gone


def test_an_unfinished_delete_is_listed_until_it_is_repeated(env):  # noqa: F811
    main = env["main"]
    env["store"][LOG][main._note_id(X)] = {"action": "delete_started", "started_at": "2026-01-01T00:00:00+00:00", "details": {"memory_id": X, "memory_ids": [X]}}
    listed = lambda: [d["id"] for d in env["client"].get("/api/unfinished-deletes").json()["deletes"]]  # noqa: E731
    assert listed() == [X]
    env["delete"]()
    assert listed() == []


def test_a_copy_that_is_not_settled_is_not_shown_but_is_deleted(env):  # noqa: F811
    env["store"][LT][cid(7)] = {"content": OLD, "original_ids": [X], "unfinished_until": "2999-01-01T00:00:00Z", "copied_by": "m"}
    assert cid(7) not in env["client"].get("/api/memories").text
    assert env["delete"]().status_code == 200
    assert cid(7) not in env["store"][LT]


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_the_page_asks_behind_a_path_prefix_too(tmp_path):
    answers = {"/memory/api/memories?": {"items": [], "memories": [], "total": 0}, "/memory/api/projects": [], "/memory/api/tags": [],
               "/memory/api/unfinished-deletes": {"deletes": [{"id": "gone1", "started_at": "x"}]}, "/memory/api/memories/gone1": {"status": "ok"},
               "__base": "/memory", "__press": ["Repeat the delete"]}
    out = _run("memories.html", answers, tmp_path)
    assert "/memory/api/memories/gone1" in out["fetched"] and all(u.startswith("/memory/") for u in out["fetched"]), out["fetched"]


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_the_page_says_that_the_memory_is_removed_and_repeats_the_delete(tmp_path):
    row = {"id": "m1", "content": "text", "tags": [], "type": "fact"}
    answers = {"/api/memories?": {"items": [row], "memories": [row], "total": 1}, "/api/projects": [], "/api/tags": [], "/api/unfinished-deletes": {"deletes": []},
               "/api/memories/m1": {"__http_status": 500, "status": "incomplete", "removed": True, "record_missing": True, "error": "The memory is removed, but"},
               "__click": True, "__press": ["Delete"], "__yes": 2}
    out = _run("memories.html", answers, tmp_path)
    assert out["alerts"] == [] and out["confirms"][1:] == ["The memory is removed, but\n\nRepeat the delete now?"] * 2
    assert out["fetched"].count("/api/memories/m1") == 2  # asked, repeated once, then declined
    answers["/api/memories/m1"] = {"__http_status": 404, "error": "Memory not found", "finished": True, "note": "Nothing is left"}
    assert _run("memories.html", answers, tmp_path)["alerts"] == ["Nothing is left"]


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
@pytest.mark.parametrize("read_only", [False, True])
def test_the_page_names_an_unfinished_delete_and_can_repeat_it(tmp_path, read_only):
    answers = {"/api/memories?": {"items": [], "memories": [], "total": 0}, "/api/projects": [], "/api/tags": [], "/api/unfinished-deletes": {"deletes": [{"id": "gone1", "started_at": "x"}]},
               "/api/memories/gone1": {"status": "ok"}, "__read_only": read_only, "__press": [] if read_only else ["Repeat the delete"]}
    out = _run("memories.html", answers, tmp_path)
    assert any(t.startswith("The delete of gone1 did not finish") for t in out["texts"])
    assert ("/api/memories/gone1" in out["fetched"], "Repeat the delete" in out["texts"]) == (not read_only, not read_only)
