"""What a memory said before an edit in the dashboard: the audit log has only a fingerprint of it, and a delete takes the
words from an internal collection (packages/mcp-server/tests/earlier-wordings.test.ts, src/earlier-wordings.ts)."""
import asyncio
import hashlib
import hmac
import json

import pytest

from test_edit_and_copies import cid, env  # noqa: F401  (fixture)

A, B, N = cid(701), cid(703), cid(702)
OLD, NOW = "the lantern hangs behind the blue door of the harbour office", "it is in the drawer now, on the left side"
EW, LT, LOG = "earlier_wordings", "claude_memories", "audit_log"


class Request:
    def __init__(self, body):
        self.body = body

    async def json(self):
        return self.body


@pytest.fixture
def q(env, monkeypatch):  # noqa: F811
    """The fake store, where the collection of the earlier wordings does not exist yet and has a size of its own."""
    main, inner, store = env["main"], env["main"].qdrant_request, env["store"]
    for pts in store.values():
        pts.clear()
    state = {"size": None, "made": 0, "faster": False, "fail": lambda *_: False}

    async def request(method, path, body=None, *a, **k):
        coll, *rest = path.split("?")[0].strip("/").split("/")[1:]
        if state["fail"](method, coll, rest, body):
            return {"status": {"error": "Service internal error"}}
        if coll == EW:
            if method == "PUT" and not rest:
                state["made"] += 1
                taken, state["size"] = state["size"] is not None or state["faster"], body["vectors"]["size"]
                store.setdefault(EW, {})
                return {"status": {"error": "Wrong input: Collection `earlier_wordings` already exists!"}} if taken else {"result": True, "status": "ok"}
            if state["size"] is None:
                return {"status": {"error": f"Not found: Collection `{EW}` doesn't exist!"}}
            if method == "GET" and not rest:
                return {"result": {"config": {"params": {"vectors": {"size": state["size"]}}}}}
            if method == "PUT" and any(len(p["vector"]) != state["size"] for p in body["points"]):
                return {"status": {"error": "Wrong input: Vector dimension error"}}
        return await inner(method, path, body, *a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)

    async def screen(_coll, payload):
        return {"payload": payload, "guard": None, "max_chars": 10_000}
    monkeypatch.setattr(main, "_guard_screen", screen)
    state.update(main=main, store=store, env=env)
    return state


def _edit(q, pid=A, new=NOW):
    was = q["store"][LT][pid]["content"]
    return asyncio.run(q["main"].api_edit_memory(pid, Request({"content": new, "content_sha256": hashlib.sha256(was.encode()).hexdigest()})))


def _edited(q, **more):
    q["store"][LT][A] = {"content": OLD, "type": "fact", "project": "p", "created_at": "2026-01-01T00:00:00Z", **more}
    q["store"][LT][N] = {"content": "a memory of its own", "type": "fact", "project": "p", "release_note": f"because {OLD}"}
    r = _edit(q)
    assert getattr(r, "status_code", 200) == 200, r
    assert q["store"][LT][A]["content"] == NOW


def _delete(q, pid=A):
    r = asyncio.run(q["main"].api_delete_memory(pid))
    return (r.status_code, json.loads(r.body)) if hasattr(r, "body") else (200, r)


def _kept(q):
    return q["store"].get(EW, {})


def test_a_delete_after_an_edit_takes_the_earlier_wording_out_of_other_memories_and_leaves_it_nowhere(q):
    _edited(q)
    assert "lantern" not in json.dumps(q["store"][LOG]) and len(_kept(q)) == 1
    code, said = _delete(q)
    assert code == 200 and "earlier_wording_not_checked" not in said, said
    assert "lantern" not in json.dumps(q["store"]) and _kept(q) == {}


def test_a_delete_that_half_fails_keeps_the_wording_and_says_so_and_the_repeat_takes_it(q):
    _edited(q)
    q["fail"] = lambda _m, coll, _rest, body: coll == LT and "release_note" in (body or {}).get("payload", {})
    code, said = _delete(q)
    assert code == 500 and "Repeat the delete" in said["error"] and len(_kept(q)) == 1
    q["fail"] = lambda *_: False
    code, said = _delete(q)
    assert code == 200 and "earlier_wording_not_checked" not in said, said
    assert "lantern" not in json.dumps(q["store"]) and _kept(q) == {}


def test_a_delete_that_cannot_remove_the_wording_is_not_finished(q):
    _edited(q)
    q["fail"] = lambda _m, coll, rest, _b: coll == EW and rest == ["points", "delete"]
    assert _delete(q)[0] == 500 and len(_kept(q)) == 1
    q["fail"] = lambda *_: False
    assert _delete(q)[0] == 200 and _kept(q) == {}


def test_a_wording_that_cannot_be_read_is_said_to_be_not_checked(q):
    _edited(q)
    q["fail"] = lambda _m, coll, rest, _b: coll == EW and rest == ["points", "scroll"]
    code, said = _delete(q)
    assert code == 500 and said["earlier_wording_not_checked"] == [A]
    q["fail"] = lambda *_: False
    code, said = _delete(q)
    assert code == 200 and "earlier_wording_not_checked" not in said, said
    assert "lantern" not in json.dumps(q["store"])


def test_an_edit_of_which_no_wording_was_kept_is_said_to_be_not_checked(q):
    _edited(q)
    _kept(q).clear()
    code, said = _delete(q)
    assert code == 200 and said["earlier_wording_not_checked"] == [A] and "No copy of that wording is kept" in said["sources_note"], said


def test_a_delete_takes_its_quote_out_of_the_kept_wording_of_another_memory(q):
    q["store"][LT][B] = {"content": OLD, "type": "fact", "project": "p"}
    q["store"][LT][A] = {"content": f"first line. {OLD}", "type": "fact", "project": "p"}
    _edit(q)
    assert "lantern" in json.dumps(_kept(q))
    code, said = _delete(q, B)
    assert code == 200, said
    assert "lantern" not in json.dumps(q["store"]) and len(_kept(q)) == 1


def test_the_record_has_the_id_of_the_entry_and_the_owner_of_the_memory_and_nothing_else_of_it(q):
    _edited(q, owner="p1", owner_assurance="verified", visibility="private", sensitivity="internal", notes="other text")
    (pid, kept), = _kept(q).items()
    assert pid in q["store"][LOG]
    assert {k: v for k, v in kept.items() if k != "timestamp"} == {
        "action": "dashboard_edit", "details": {"memory_id": A, "changes": {"content": {"from": OLD}}},
        "owner": "p1", "owner_assurance": "verified", "visibility": "private", "project": "p", "sensitivity": "internal"}


def test_the_first_edit_makes_the_collection_and_a_faster_program_is_no_error(q):
    q["faster"] = True
    _edited(q)
    assert (q["size"], q["made"], len(_kept(q))) == (4, 1, 1)
    q["store"][LT][B] = {"content": "one more text about the pier", "type": "fact", "project": "p"}
    _edit(q, B)
    assert q["made"] == 1 and len(_kept(q)) == 2


def test_an_edit_whose_earlier_wording_cannot_be_kept_is_not_saved(q):
    q["store"][LT][A] = {"content": OLD, "type": "fact", "project": "p"}
    q["fail"] = lambda method, coll, _rest, _b: coll == EW and method == "PUT"
    r = _edit(q)
    assert r.status_code == 503 and b"Nothing was saved" in r.body
    assert q["store"][LT][A]["content"] == OLD and q["store"][LOG] == {}


def test_an_edit_that_is_not_saved_leaves_no_wording(q):
    q["store"][LT][A] = {"content": OLD, "type": "fact", "project": "p"}
    q["fail"] = lambda _m, coll, _rest, body: coll == LT and "content" in ((body or {}).get("payload") or {})
    assert _edit(q).status_code >= 400
    assert q["store"][LT][A]["content"] == OLD and _kept(q) == {} and q["store"][LOG] == {}


def test_a_change_of_labels_keeps_nothing(q):
    assert asyncio.run(q["main"]._log_audit("edit", A, LT, {"status": "active"}, {"status": "archived"}))
    assert _kept(q) == {} and q["made"] == 0


def test_no_page_shows_it(q):
    import discovery
    assert EW in discovery.INTERNAL_COLLECTIONS
    _edited(q)
    assert "lantern" not in json.dumps(asyncio.run(q["main"].api_audit(memory_id=None, action=None, limit=50)))


def test_a_delete_puts_the_keyed_fingerprint_in_the_log(q, monkeypatch):
    """A plain sha256 would let anybody who reads the log try out texts against it (keyed-digests.test.ts)."""
    monkeypatch.setenv("BPM_AUDIT_KEY", "k" * 32)
    store, reason, line = q["store"], f"not wanted: {NOW}", f"tag_conflict: says {NOW}"

    def keyed(text):
        return "hmac-sha256:" + hmac.new(b"k" * 32, text.encode(), hashlib.sha256).hexdigest()
    store[LT][A] = {"content": NOW, "type": "fact", "project": "p", "created_at": "2026-01-01T00:00:00Z"}
    store[LT][N] = {"content": "a memory of its own", "type": "fact", "project": "p", "release_note": f"because {NOW}"}
    store[LOG] = {
        cid(1): {"action": "dashboard_edit", "details": {"memory_id": A, "changes": {"content": {"from": OLD, "to": NOW}, "tags": {"from": ["harbour"], "to": None}}}},
        cid(2): {"action": "quarantine_reject", "content_free": True, "details": {"memory_id": B, "reason": reason}},
        cid(3): {"action": "conflict", "details": {"details": [line, "another line"]}},
        cid(4): {"action": "dashboard_edit", "details": {"memory_id": A, "changes": {"content": {"from_sha256": "ab" * 32, "to_sha256": keyed("x")}}}},
    }
    status, _ = _delete(q)
    assert status == 200
    assert store[LOG][cid(1)]["details"]["changes"] == {
        "content": {"from_sha256": keyed(OLD), "to_sha256": keyed(NOW)}, "tags": {"from_sha256": keyed('["harbour"]'), "to_sha256": keyed("null")}}
    assert store[LOG][cid(2)]["details"] == {"memory_id": B, "reason_sha256": keyed(reason)}
    assert store[LOG][cid(3)]["details"]["details"] == [keyed(line), "another line"]
    assert store[LOG][cid(4)]["details"]["changes"]["content"] == {"from_sha256": "ab" * 32, "to_sha256": keyed("x")}
    log = json.dumps(store[LOG])
    assert not [t for t in (OLD, NOW, reason, line) if hashlib.sha256(t.encode()).hexdigest() in log]
    # A note of another memory is compared with a copy of that memory later, so its digest has no key.
    assert store[LT][N]["release_note"] == "sha256:" + hashlib.sha256(f"because {NOW}".encode()).hexdigest()


def test_the_wording_of_a_shared_memory_is_private_to_its_owner(q):
    q["store"][LT][A] = {"content": OLD, "owner": "alice", "owner_assurance": "verified", "visibility": "project", "project": "alpha"}
    q["store"][LT][B] = {"content": OLD, "project": "alpha"}
    main = q["main"]
    for pid in (A, B):
        assert asyncio.run(main._log_audit("edit", pid, LT, q["store"][LT][pid], {"content": NOW}))
    of = {w["details"]["memory_id"]: w for w in q["store"][EW].values()}
    assert {k: of[A].get(k) for k in ("owner", "owner_assurance", "visibility", "project")} == {
        "owner": "alice", "owner_assurance": "verified", "visibility": "private", "project": "alpha"}
    assert "owner" not in of[B] and "visibility" not in of[B]


def test_a_plain_digest_of_a_text_gets_the_key():
    import audit_text
    plain = hashlib.sha256(OLD.encode()).hexdigest()
    kept = audit_text.audit_details({"changes": {"content_sha256": {"from": plain, "to": "x"}}, "released_content_sha256": plain})
    assert plain not in json.dumps(kept)
    assert kept["released_content_sha256"].startswith("hmac-sha256:")
