"""An edit in the dashboard, and what a later confirm or delete of the memory does.

The memory may have copies in other tiers. An edit is stored and audited whatever happens to
them, a confirm of it is not blocked by them, and a delete finds every text it had.
"""
import importlib
import json
import secrets
import sys

import httpx
from datetime import datetime, timezone
import pytest
from fastapi.testclient import TestClient
from itsdangerous import URLSafeTimedSerializer

from test_delete_erasure import KEEP, MEMORY_COLLECTIONS, X, Y, _matches, canon, cid

LT, HOT = "claude_memories", "memories_hot"
OLD = "The greenhouse key hangs behind the blue door in the hall"
NEW = "The key is somewhere else now"


@pytest.fixture
def env(monkeypatch):
    key = secrets.token_hex(32)
    monkeypatch.setenv("SESSION_SECRET", key)
    monkeypatch.setenv("DASHBOARD_USER", "admin")
    monkeypatch.delenv("DASHBOARD_READ_ONLY", raising=False)
    for m in ("main", "routes_extended"):
        sys.modules.pop(m, None)
    main = importlib.import_module("main")
    store = {c: {} for c in (*MEMORY_COLLECTIONS, "audit_log")}
    state = {"embed": True, "refuse": lambda *_: False, "error": lambda *_: False, "vectors": [], "size": 2, "before_vector": lambda: None}

    async def qdrant(method, path, body=None, *a, **k):
        coll, *rest = path.split("?")[0].strip("/").split("/")[1:]
        pts = store.setdefault(coll, {})
        if state["refuse"](method, coll, rest):
            raise httpx.ReadTimeout("slow")
        if state["error"](method, coll, rest):
            return {"status": {"error": "Service internal error"}}
        done = {"result": {"status": "completed"}}

        def chosen():
            return [canon(i) for i in body["points"]] if "points" in body else [i for i, p in pts.items() if _matches(i, p, body["filter"])]
        if method == "GET":
            return {"result": {"id": rest[1], "payload": dict(pts[rest[1]])}} if rest else {"result": {"config": {"params": {"vectors": {"size": state["size"]}}}}}
        if method == "PUT" and rest == ["points"]:
            if coll == "audit_log" and any(len(p["vector"]) != state["size"] for p in body["points"]):
                return {"status": {"error": "Wrong input: Vector dimension error"}}
            pts.update({canon(p["id"]): json.loads(json.dumps(p["payload"])) for p in body["points"]})
            return done
        if rest == ["points", "vectors"]:
            state["before_vector"]()
            state["vectors"] += [p["id"] for p in body["points"] if _matches(p["id"], pts[p["id"]], body.get("update_filter"))]
            return done
        if rest == ["points"]:
            return {"result": [{"id": i, "payload": dict(pts[i])} for i in map(canon, body["ids"]) if i in pts]}
        if rest == ["points", "scroll"]:
            hits = [h for h in sorted(pts.items()) if _matches(*h, body.get("filter")) and h[0] >= canon(body.get("offset") or "")]
            return {"result": {"points": [{"id": i, "payload": json.loads(json.dumps(p))} for i, p in hits[: body["limit"]]]}}
        for i in [i for i in chosen() if i in pts]:
            if rest == ["points", "delete"]:
                del pts[i]
            else:
                pts[i] = {k2: v for k2, v in {**pts[i], **body["payload"]}.items() if v is not None or k2 not in body["payload"]}
        return done

    async def embed(_text):
        return [0.1, 0.2] if state["embed"] else None

    async def screen(_coll, payload):
        return {"payload": payload, "guard": None, "max_chars": 20000}
    monkeypatch.setattr(main, "qdrant_request", qdrant)
    monkeypatch.setattr(main, "embed_text", embed)
    monkeypatch.setattr(main, "_guard_screen", screen)
    client = TestClient(main.app, raise_server_exceptions=False, cookies={"session": URLSafeTimedSerializer(key).dumps(main.DASH_USER)})
    for c in (LT, HOT):
        store[c][X] = {"content": OLD, "type": "fact"}

    def seen():  # the page was loaded just now
        return {"content_sha256": main._content_sha256(store[LT].get(X, {}))}
    return {"main": main, "store": store, "state": state, "client": client, "edit": lambda: client.put(f"/api/memories/{X}", json={"content": NEW, **seen()}),
            "confirm": lambda: client.post(f"/api/memories/{X}/confirm", json=seen()), "delete": lambda: client.delete(f"/api/memories/{X}"),
            "edits": lambda: [p for p in store["audit_log"].values() if p["action"] == "dashboard_edit"]}


@pytest.mark.parametrize("was,to,date,then", [
    ("restricted", "internal", "old", None), ("sensitive", "public", "old", None), ("restricted", "sensitive", "old", 90),
    ("internal", "public", "old", None), ("sensitive", "restricted", "old", "old"), ("internal", "sensitive", None, None), ("sensitive", "secret", "old", "old"),
    ("sensitive", ["internal"], "old", "old"),
])
def test_a_lowered_sensitivity_takes_the_expiry_date_of_the_new_level(env, was, to, date, then):
    env["store"][LT][X].update({"sensitivity": was, **({"expires_at": date} if date else {})})
    body = {"sensitivity": to, "content_sha256": env["main"]._content_sha256(env["store"][LT][X])}
    assert env["client"].put(f"/api/memories/{X}", json=body).status_code == 200
    now = env["store"][LT][X]
    assert now["sensitivity"] == to
    if then == 90:
        left = datetime.fromisoformat(now["expires_at"].replace("Z", "+00:00")) - datetime.now(timezone.utc)
        assert abs(left.total_seconds() - 90 * 86400) < 600
    else:
        assert now.get("expires_at") == then


@pytest.mark.parametrize("embedder", [True, False])
def test_a_delete_after_an_edit_finds_the_earlier_text(env, embedder):
    env["store"]["audit_log"][cid(1)] = {"action": "recall", "details": {"query": OLD}}
    env["state"]["embed"] = embedder
    assert env["edit"]().status_code == 200
    env["state"]["embed"] = True
    r = env["delete"]()
    assert r.status_code == 200, r.text
    assert OLD not in json.dumps(env["store"])


def test_a_delete_after_an_edit_keeps_the_rest_of_a_summary(env):
    lt = env["store"][LT]
    lt[KEEP] = {"content": "the other memory"}
    lt[Y] = {"content": f"[SUMMARIZED from 2 memories]\n\n[1] {OLD}\n\n---\n\n[2] the other memory", "is_summary": True, "summarized_from": [X, KEEP]}
    assert env["edit"]().status_code == 200
    r = env["delete"]()
    assert r.status_code == 200, r.text
    assert Y in lt and "the other memory" in lt[Y]["content"] and OLD not in lt[Y]["content"]


@pytest.mark.parametrize("refuse", [
    pytest.param(lambda m, c, rest: c == HOT, id="another tier does not answer"),
    pytest.param(lambda m, c, rest: c == LT and rest == ["points"] and m == "POST", id="it cannot be read back"),
])
def test_an_edit_that_was_stored_is_audited(env, refuse):
    env["state"]["refuse"] = refuse
    r = env["edit"]()
    assert r.status_code != 500, r.text
    assert env["store"][LT][X]["content"] == NEW and len(env["edits"]()) == 1


@pytest.mark.parametrize("other", [OLD, "another text under this id"])
def test_an_edited_memory_can_be_confirmed(env, other):
    env["store"][HOT][X]["content"] = other
    assert env["edit"]().status_code == 200
    r = env["confirm"]()
    assert r.status_code == 200, r.text
    assert env["store"][LT][X]["can_use_as_instruction"] is True


SEARCH = "search still ranks it by the old text"


def test_a_new_vector_goes_only_to_the_text_it_was_made_from(env):
    r = env["edit"]()
    assert r.status_code == 200 and SEARCH not in r.text and env["state"]["vectors"] == [X], r.text
    env["store"][LT][X]["content"] = OLD
    env["state"]["before_vector"] = lambda: env["store"][LT][X].update(content="edited once more")
    env["edit"]()
    assert env["state"]["vectors"] == [X]


@pytest.mark.parametrize("change", [
    pytest.param({"embed": False}, id="no embedding"),
    pytest.param({"error": lambda m, c, rest: rest == ["points", "vectors"]}, id="refused"),
    pytest.param({"refuse": lambda m, c, rest: rest == ["points", "vectors"]}, id="no answer"),
])
def test_an_edit_without_a_new_vector_says_so(env, change):
    env["state"].update(change)
    r = env["edit"]()
    assert r.status_code == 200 and SEARCH in r.json()["note"], r.text
    assert env["store"][LT][X]["content"] == NEW and len(env["edits"]()) == 1


def test_an_audit_entry_that_is_refused_is_not_counted_as_written(env):
    env["state"]["error"] = lambda m, c, rest: c == "audit_log"
    r = env["edit"]()
    assert r.status_code == 503 and "audit entry could not be written" in r.json()["error"], r.text
    r = env["confirm"]()
    assert r.status_code == 502 and "audit entry could not be written" in r.text, r.text


def _log_write(m, c, rest):
    return c == "audit_log" and m == "PUT"


@pytest.mark.parametrize("change", [{"error": _log_write}, {"refuse": _log_write}], ids=["refused", "no answer"])
def test_an_edit_whose_audit_entry_cannot_be_written_saves_nothing_and_can_be_repeated(env, change):
    before = json.loads(json.dumps(env["store"][LT][X]))
    env["state"].update(change)
    r = env["edit"]()
    assert r.status_code == 503 and "Nothing was saved" in r.json()["error"] and "try again" in r.json()["error"].lower(), r.text
    assert env["store"][LT][X] == before and env["state"]["vectors"] == [] and env["edits"]() == []
    env["state"].update({"error": lambda *_: False, "refuse": lambda *_: False})
    r = env["edit"]()
    assert r.status_code == 200 and "note" in r.json() and "audit entry" not in r.json()["note"], r.text
    assert env["store"][LT][X]["content"] == NEW and ["outcome" in e["details"] for e in env["edits"]()] == [False]


def test_an_audit_entry_that_was_written_without_an_answer_is_taken_back(env, monkeypatch):
    main, inner = env["main"], env["main"].qdrant_request

    async def request(method, path, body=None, *a, **k):
        out = await inner(method, path, body, *a, **k)
        if method == "PUT" and path.startswith("/collections/audit_log/points"):
            raise httpx.ReadTimeout("slow")  # stored all the same
        return out
    monkeypatch.setattr(main, "qdrant_request", request)
    r = env["edit"]()
    assert r.status_code == 503 and env["store"][LT][X]["content"] == OLD and env["edits"]() == [], r.text


@pytest.mark.parametrize("stays", [False, True], ids=["removed", "cannot be removed"])
def test_an_edit_that_is_not_stored_leaves_no_entry_that_says_it_was(env, stays):
    env["state"]["error"] = lambda m, c, rest: (c == LT and rest == ["points", "payload"]) or (stays and c == "audit_log" and rest == ["points", "delete"])
    r = env["edit"]()
    assert r.status_code == 502 and "not stored" in r.text and env["store"][LT][X]["content"] == OLD, r.text
    assert [e["details"].get("outcome") for e in env["edits"]()] == (["unknown"] if stays else [])


@pytest.mark.parametrize("size, readable", [(3, True), (768, False)])
def test_an_audit_entry_is_written_at_another_vector_size(env, size, readable):
    env["state"]["size"] = size
    env["state"]["error"] = lambda m, c, rest: m == "GET" and not rest and not readable
    assert env["edit"]().status_code == 200 and env["confirm"]().status_code == 200
    r = env["delete"]()
    assert "dashboard_delete" in [p["action"] for p in env["store"]["audit_log"].values()], r.text


def test_the_entries_of_one_scratch_key_are_told_apart(env):
    read = {"key": "k", "content": "a", "created_at": "2026-01-01"}
    condition = env["main"]._as_read(X, read)
    assert _matches(X, read, condition) and not _matches(X, {**read, "created_at": "2026-01-02"}, condition)


def _summary_of(texts):
    body = "\n\n---\n\n".join(f"[{n}] {t}" for n, t in enumerate(texts.values(), 1))
    return {"content": f"[SUMMARIZED from {len(texts)} memories]\n\n{body}", "is_summary": True, "summarized_from": list(texts)}


@pytest.mark.parametrize("what", ["another delete", "an edit", "edits without end"])
def test_a_summary_that_changes_while_a_delete_rewrites_it(env, monkeypatch, what):
    lt, main, other = env["store"][LT], env["main"], cid(7)
    texts = {X: OLD, other: "the second text", KEEP: "the third text"}
    for i, t in texts.items():
        lt[i] = {"content": t}
    lt[Y] = _summary_of(texts)
    ran, inner = [], main.embed_text

    async def embed(text):
        if "SUMMARIZED" in text and (not ran or what == "edits without end"):
            ran.append(text)
            if what == "another delete":
                res = await main._erase_everywhere(other, main.ERASURE_COLLECTIONS)
                assert res["errors"] == [] and res["still_present"] == []
            else:
                lt[Y]["content"] = lt[Y]["content"].split("the third text")[0] + f"the third text, version {len(ran)}"
        return await inner(text)
    monkeypatch.setattr(main, "embed_text", embed)
    r = env["delete"]()
    assert ran
    if what == "edits without end":
        assert r.status_code == 500 and r.json()["status"] == "incomplete", r.text
        assert lt[Y]["content"].endswith(f"version {len(ran)}")
        return
    assert r.status_code == 200, r.text
    assert OLD not in lt[Y]["content"]
    if what == "another delete":
        assert "the second text" not in lt[Y]["content"] and lt[Y]["summarized_from"] == [KEEP]
    else:
        assert "the third text, version 1" in lt[Y]["content"]


@pytest.mark.parametrize("ids", [[X, KEEP], [X]], ids=["the first summary is rewritten", "the first summary is removed"])
@pytest.mark.parametrize("what", ["edited right after", "not read back", "the second one refused"])
def test_a_summary_of_a_summary_when_a_delete_is_disturbed(env, monkeypatch, ids, what):
    lt, main, top = env["store"][LT], env["main"], cid(8)
    texts = {X: OLD, KEEP: "the other text"}
    lt[KEEP] = {"content": texts[KEEP]}
    lt[Y] = _summary_of({i: texts[i] for i in ids})
    lt[top] = _summary_of({Y: lt[Y]["content"], cid(6): "a third text"})
    inner, seen = main.qdrant_request, {"wrote": False, "hit": False}

    async def request(method, path, body=None, *a, **k):
        writes = path.split("?")[0].endswith(("/points/payload", "/points/delete")) or method == "PUT"
        about = json.dumps(body or {})
        if f"/{LT}/" in path and not seen["hit"]:
            if what == "the second one refused" and writes and f'"{top}"' in about:
                seen["hit"] = True
                return {"status": {"error": "Service internal error"}}
            if what == "not read back" and seen["wrote"] and path.endswith("/points") and Y in about:
                seen["hit"] = True
                return {"status": {"error": "Service internal error"}}
        out = await inner(method, path, body, *a, **k)
        if f"/{LT}/" in path and writes and f'"has_id": ["{Y}"]' in about and "/vectors" not in path:
            if what == "edited right after" and not seen["wrote"]:
                seen["hit"] = True
                if Y in lt:
                    lt[Y]["content"] = "edited since"
            seen["wrote"] = True
        return out
    monkeypatch.setattr(main, "qdrant_request", request)
    first = env["delete"]()
    assert seen["hit"]
    if what != "edited right after":
        assert first.status_code == 500 and first.json()["status"] == "incomplete", first.text
        env["delete"]()
    assert OLD not in json.dumps(lt), first.text
    assert "a third text" in lt[top]["content"]


BEFORE = cid(9)  # the id a memory had before it was moved


def _moved(env):
    lt = env["store"][LT]
    env["store"][HOT].clear()
    lt[X] = {"content": OLD, "original_id": BEFORE, "original_ids": [BEFORE]}
    lt[Y] = _summary_of({BEFORE: OLD, KEEP: "the other text"})
    return lt


WORK, MADE, LATER = "working_memory", "2026-01-01T00:00:00+00:00", "2026-01-02T00:00:00.000Z"
NEW = "The next note under the same name is about the bicycle shed"


def _reused(env, entry_made=LATER, memory_made=MADE):
    """A promoted scratch entry (X) whose scratch name is in use again: another entry has its old id (BEFORE)."""
    lt = env["store"][LT]
    env["store"][HOT].clear()
    lt[X] = {"content": OLD, "original_id": BEFORE, "original_ids": [BEFORE], "created_at": memory_made}
    env["store"].setdefault(WORK, {})[BEFORE] = {"content": NEW, "created_at": entry_made}
    return lt


def test_an_entry_made_later_under_an_earlier_id_is_another_memory(env):
    lt = _reused(env)
    second, quote = cid(77), f"they wrote: {NEW}"
    lt[second] = {"content": NEW, "original_id": BEFORE, "original_ids": [BEFORE], "created_at": LATER}  # promoted from the later entry
    env["store"].setdefault("audit_log", {})[cid(78)] = {"action": "note", "timestamp": MADE, "details": {"reason": quote}}
    r = env["delete"]()
    assert r.status_code == 200, r.text
    assert r.json()["newer_left"] == [BEFORE] and OLD not in json.dumps(env["store"]) and X not in lt
    assert env["store"][WORK][BEFORE]["content"] == NEW and lt[second]["content"] == NEW
    assert env["store"]["audit_log"][cid(78)]["details"]["reason"] == quote
    # No note is left on it either: a note would mark it as being deleted, and stop every move of it.
    assert [p["details"]["memory_ids"] for p in env["store"]["audit_log"].values() if p.get("action") == "delete_started"] == [[X]]


def test_a_later_entry_stays_when_the_delete_is_repeated(env, monkeypatch):
    lt = _reused(env)
    env["store"][HOT][X] = {"content": OLD, "created_at": MADE}
    main, inner = env["main"], env["main"].qdrant_request

    async def request(method, path, body=None, *a, **k):
        if f"/{HOT}/points/delete" in path:
            return {"status": {"error": "Service internal error"}}
        return await inner(method, path, body, *a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)
    assert env["delete"]().status_code == 500 and X not in lt
    monkeypatch.setattr(main, "qdrant_request", inner)
    assert env["delete"]().status_code == 200
    assert OLD not in json.dumps(env["store"]) and env["store"][WORK][BEFORE]["content"] == NEW


@pytest.mark.parametrize("dates", [{"entry_made": None}, {"entry_made": "last week"}, {"memory_made": None}, {"entry_made": "2025-01-01T00:00:00Z"}])
def test_an_entry_under_an_earlier_id_with_another_date_stays_and_is_named(env, dates):
    _reused(env, **dates)
    r = env["delete"]()
    assert r.status_code == 200 and r.json()["newer_left"] == [BEFORE] and "were not looked for and may remain" in r.json()["note"], r.text
    assert env["store"][WORK][BEFORE]["content"] == NEW and OLD not in json.dumps(env["store"])


@pytest.mark.parametrize("made", [MADE, None])
def test_an_entry_under_an_earlier_id_with_the_date_of_the_memory_is_a_copy(env, made):
    _reused(env, entry_made=made, memory_made=made)
    r = env["delete"]()
    assert r.status_code == 200 and "newer_left" not in r.json()
    assert BEFORE not in env["store"][WORK] and OLD not in json.dumps(env["store"])


def test_a_delete_reaches_a_summary_that_names_the_memory_by_its_earlier_id(env):
    lt = _moved(env)
    assert env["delete"]().status_code == 200
    assert OLD not in json.dumps(env["store"])
    assert lt[Y]["summarized_from"] == [KEEP] and "the other text" in lt[Y]["content"]


def test_a_delete_that_cannot_change_such_a_summary_keeps_the_memory_and_can_be_repeated(env, monkeypatch):
    lt, main = _moved(env), env["main"]
    embed = main.embed_text

    async def down(*_a, **_k):
        return None
    monkeypatch.setattr(main, "embed_text", down)
    r = env["delete"]()
    assert r.status_code == 500 and r.json()["status"] == "incomplete", r.text
    assert X in lt
    monkeypatch.setattr(main, "embed_text", embed)
    assert env["delete"]().status_code == 200
    assert OLD not in json.dumps(env["store"])


@pytest.mark.parametrize("where", ["the original", "another copy"])
def test_a_delete_of_a_copy_leaves_the_section_of_a_memory_that_lives_on(env, where):
    lt = _moved(env)
    lt[X]["copied_ids"] = [BEFORE]  # a copy of a memory that lives on, not a memory that was moved
    lt[BEFORE if where == "the original" else cid(7)] = {"content": OLD, **({} if where == "the original" else {"original_ids": [BEFORE]})}
    text = lt[Y]["content"]
    assert env["delete"]().status_code == 200
    assert lt[Y]["content"] == text and X not in lt and len(lt) >= 2


def test_a_delete_by_an_earlier_id_reaches_a_merge_that_names_only_the_later_one(env):
    lt = env["store"][LT]
    lt.clear()
    env["store"][HOT].clear()
    lt[Y] = {"content": f"{OLD}\n\n---\n\nthe other text", "is_merged": True, "source_ids": [cid(7), KEEP],
             "source_lineage": [{"id": cid(7), "original_ids": [X]}]}
    assert env["delete"]().status_code == 200
    assert lt[Y]["content"] == "the other text" and lt[Y]["source_ids"] == [KEEP] and lt[Y]["source_lineage"] == []


@pytest.mark.parametrize("left", [{"tier": "hot"}, {"original_ids": [BEFORE], "preloaded_by_pattern": "p"}], ids=["under the earlier id", "a preload"])
def test_a_delete_of_a_moved_memory_removes_what_is_left_under_its_earlier_id(env, left):
    lt = _moved(env)
    env["store"][HOT][BEFORE if "tier" in left else cid(7)] = {"content": OLD, **left}
    assert env["delete"]().status_code == 200
    assert OLD not in json.dumps(env["store"])


def test_a_delete_of_a_copy_from_before_leaves_its_living_source(env):
    lt = _moved(env)
    lt[X]["sync_source"] = "here"
    lt[BEFORE] = {"content": OLD}
    assert env["delete"]().status_code == 200
    assert X not in lt and lt[BEFORE] == {"content": OLD}
