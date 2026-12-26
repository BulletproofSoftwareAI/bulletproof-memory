"""The dashboard's delete follows the same rule as the server's (packages/mcp-server/tests/overlap.test.ts and
delete-answers.test.ts): two deletes at once, a text that is only in a merged memory, and what the answer says."""
import asyncio
import hashlib
import json
import re
import time

import pytest

from test_edit_and_copies import HOT, LT, X, cid, env  # noqa: F401
from test_open_delete import OPEN, SERVER

T = "2026-01-01T00:00:00Z"
B, C, M, D, S, H = (cid(n) for n in range(70, 76))
TX, TB, TC, TD = "the greenhouse key hangs behind the blue door", "the harbour gate is shut at nine", "a third one that stays", "a memory about a garden shed"
Q = "memory_quarantine"


def _summary(texts, ids, **more):
    body = f"[SUMMARIZED from {len(texts)} memories]\n\n" + "\n\n---\n\n".join(f"[{i + 1}] {t}" for i, t in enumerate(texts))
    return {"content": body, "is_summary": True, "summarized_from": ids, "created_at": T, **more}


def _merged(texts, ids, **more):
    return {"content": "\n\n---\n\n".join(texts), "is_merged": True, "source_ids": ids, "created_at": T, **more}


def _clear(env):  # noqa: F811
    for pts in env["store"].values():
        pts.clear()
    for c in ("audit_log", "causal_analysis", "self_assessments", OPEN, Q):
        env["store"].setdefault(c, {}).clear()
    return env["store"]


def _where(env, text):  # noqa: F811
    return [f"{c}/{i[-3:]}" for c, pts in env["store"].items() for i, p in pts.items() if text in json.dumps(p)]


async def _delete(main, pid):
    r = await main.api_delete_memory(pid)
    return r if isinstance(r, dict) else json.loads(r.body)


def _done(r) -> bool:
    return r.get("status") == "ok" or bool(r.get("finished"))


def test_two_deletes_at_once_do_not_hold_each_other_up(env, monkeypatch):  # noqa: F811
    main, inner, bad, n = env["main"], env["main"].qdrant_request, [], 1

    async def run(n):
        state = {"seen": 0, "busy": False, "other": None}

        async def request(method, path, body=None, *a, **k):
            if not state["busy"]:
                state["seen"] += 1
                if state["seen"] == n:
                    state["busy"] = True
                    state["other"] = await asyncio.create_task(_delete(main, B))  # its own request: its own context
                    state["busy"] = False
            return await inner(method, path, body, *a, **k)
        monkeypatch.setattr(main, "qdrant_request", request)
        one = await _delete(main, X)
        monkeypatch.setattr(main, "qdrant_request", inner)
        if state["other"] is None:
            return False
        for text, pid, r in ((TX, X, one), (TB, B, state["other"])):
            for _ in range(2):
                if _done(r):
                    break
                r = await _delete(main, pid)
            if not _done(r):
                bad.append(f"{n}: {pid[-3:]} stays incomplete: {json.dumps(r)[:200]}")
            elif _where(env, text):
                bad.append(f"{n}: {pid[-3:]} says done, left in {_where(env, text)}")
        if not _where(env, TC) or env["store"][LT].get(D, {}).get("content") != TD:
            bad.append(f"{n}: another memory is lost")
        if env["store"][OPEN]:
            bad.append(f"{n}: a delete stays open")
        return True
    while True:
        s = _clear(env)
        s[LT].update({X: {"content": TX, "created_at": T}, B: {"content": TB, "created_at": T}, C: {"content": TC, "created_at": T},
                      S: _summary([TX, TB, TC], [X, B, C]), D: {"content": TD, "created_at": T, "release_note": f"because {TX}", "source_query": TB}})
        s[Q][H] = _summary([TX, TB, TC], [X, B, C], quarantine_status="quarantined", quarantined_from=LT)
        if not asyncio.run(run(n)):
            break
        n += 3
    assert bad == []
    assert n > 60


@pytest.mark.parametrize("marked", [True, False])
def test_a_text_that_is_only_in_a_merged_memory_is_searched_for_with_its_part(env, marked):  # noqa: F811
    s = _clear(env)
    s[LT].update({M: _merged([TX, TB], [X, B], **({"section_sha256": [_sha(TX), _sha(TB)]} if marked else {})), D: {"content": TD, "created_at": T, "release_note": f"because {TX}"}})
    r = env["delete"]()
    assert r.status_code == 200 and s[LT][M]["content"] == TB, r.text
    if marked:
        assert _where(env, TX) == [] and s[LT][D]["release_note"].startswith("sha256:")
    else:  # only its place says whose part it was: the note stays, and the answer names it
        assert s[LT][D]["release_note"] == f"because {TX}" and r.json()["may_quote"] == [{"memory_id": D, "collection": LT, "field": "release_note"}]


def test_one_that_cannot_be_told_apart_is_named_and_stays(env):  # noqa: F811
    s, odd = _clear(env), f"{TB}\n\n---\n\nand opens at six"
    s[LT].update({M: _merged([TX, odd], [X, B]), D: {"content": TD, "created_at": T, "release_note": f"because {TX}"}})
    for _ in range(2):
        r = env["delete"]()
        assert r.status_code == 500 and r.json()["merged_to_check"] == [{"memory_id": X, "collection": LT, "id": M}], r.text
        assert r.json()["error"].startswith(f"Incomplete. Not finished: {M} was merged") and "Store the part you want to keep as a new memory, delete the merged memory" in r.json()["error"]
        assert "search_unfinished" not in r.json() and TB in s[LT][M]["content"]
    # Nobody can tell whether the other source, which is not found, says it too: the note stays, and the answer names it.
    r = asyncio.run(_delete(env["main"], M))
    assert _done(r) and r["may_quote"] == [{"memory_id": D, "collection": LT, "field": "release_note"}]
    assert _done(asyncio.run(_delete(env["main"], X))) and _done(asyncio.run(_delete(env["main"], D))) and _where(env, TX) == []
    # A new merge says where its parts end (section_sha256): then only the part goes.
    s = _clear(env)
    s[LT].update({M: _merged([TX, odd], [X, B], section_sha256=[f"sha256:{env['main']._sha(t)}" for t in (TX, odd)]), D: {"content": TD, "created_at": T, "release_note": f"because {TX}"}})
    assert env["delete"]().status_code == 200 and _where(env, TX) == []
    assert s[LT][M]["content"] == odd and s[LT][M]["section_sha256"] == [f"sha256:{env['main']._sha(odd)}"]


def test_deleting_only_the_merged_memory_names_what_it_was_made_from(env):  # noqa: F811
    s = _clear(env)
    s[LT][M] = _merged([TX, TB], [X, B])
    r = asyncio.run(_delete(env["main"], M))
    assert r["status"] == "ok" and r["sources_not_deleted"] == {M: sorted([X, B])}
    assert r["sources_note"] == f"The memories it was made from were not deleted: {', '.join(sorted([X, B]))}. A merge removes its originals, so those of a merged memory may be gone already."


def test_the_server_says_it_in_the_same_words(env):  # noqa: F811
    src = (SERVER / "src/erasure.ts").read_text()
    assert f'INSEPARABLE = "{env["main"]._INSEPARABLE}"' in src
    assert f'INSEPARABLE_NOT_READ = "{env["main"]._INSEPARABLE_NOT_READ}"' in src
    for part in ("was merged from several memories, the deleted one among them, and does not show which part is from it. One of these memories exists only there, so nothing was removed from it. Store the part you want to keep as a new memory, delete the merged memory, and then repeat this delete.",
                 "The memories it was made from were not deleted: "):
        assert part in src and part in (SERVER.parent / "dashboard/app/main.py").read_text()


def test_one_that_takes_long_stays_marked_as_at_work(env, monkeypatch):  # noqa: F811
    main, inner, now, ages = env["main"], env["main"].qdrant_request, [time.time()], []
    s = _clear(env)
    s[LT][X] = {"content": TX, "created_at": T}
    s["audit_log"].update({cid(1000 + i): {"action": "recall", "timestamp": T, "details": {"query": TX}} for i in range(40)})
    monkeypatch.setattr(main.time, "time", lambda: now[0])
    renewed = {}

    async def request(method, path, body=None, *a, **k):
        r = await inner(method, path, body, *a, **k)
        if OPEN in path and (method == "PUT" or path.split("?")[0].endswith("/payload")):
            renewed["at"] = now[0]
        if "/audit_log/points" in path and s[OPEN]:
            ages.append(now[0] - renewed["at"])
            now[0] += 240  # each of them takes four minutes
        return r
    monkeypatch.setattr(main, "qdrant_request", request)
    assert env["delete"]().status_code == 200
    assert len(ages) > 40 and max(ages) < 600, (len(ages), max(ages))
    assert _where(env, TX) == []


@pytest.mark.parametrize("had", [[f"saw: {TX}", "an old one"], f"saw: {TX}", [f"saw: {TX}", {"date": T, "notes": "fine"}]])
def test_a_history_another_writer_stored_as_text_loses_its_quote(env, had):  # noqa: F811
    s = _clear(env)
    s[LT].update({X: {"content": TX, "created_at": T}, D: {"content": TD, "created_at": T, "verification_history": had}})
    r = env["delete"]()
    assert r.status_code == 200 and _where(env, TX) == [], r.text
    assert len(s[LT][D]["verification_history"]) == (len(had) if isinstance(had, list) else 1)


def test_a_reason_written_anew_meanwhile_is_kept(env, monkeypatch):  # noqa: F811
    main, inner, renewed = env["main"], env["main"].qdrant_request, []
    s = _clear(env)
    s[LT].update({X: {"content": TX, "created_at": T}, D: {"content": TD, "created_at": T, "conflict_related_id": X, "conflict_reason": f"it says {TX}"}})

    async def request(method, path, body=None, *a, **k):
        if not renewed and "conflict_reason" in ((body or {}).get("payload") or {}):
            renewed.append(1)
            s[LT][D] = {**s[LT][D], "conflict_reason": "they name another day"}
        return await inner(method, path, body, *a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)
    assert env["delete"]().status_code == 200 and renewed and s[LT][D]["conflict_reason"] == "they name another day"


def _sha(text):
    return "sha256:" + hashlib.sha256(text.encode()).hexdigest()


def _note(env, pid, **more):  # noqa: F811
    env["store"]["audit_log"][env["main"]._note_id(pid)] = {
        "action": "delete_started", "timestamp": T, "started_at": T, "details": {"memory_id": pid, "memory_ids": [pid]}, **more}


def _quoting():
    return {"content": TD, "created_at": T, "conflict_reason": f"it says {TX}", "release_note": f"because {TB}"}


class _Gone(Exception):
    pass


@pytest.mark.parametrize("dies", [True, False])
def test_a_delete_that_stops_or_waits_and_then_the_delete_of_the_other_source(env, monkeypatch, dies):  # noqa: F811
    main, inner, bad, runs = env["main"], env["main"].qdrant_request, [], 0

    async def run(n):
        store, state = _clear(env), {"seen": 0, "busy": False, "reached": False}
        store[LT][M], store[LT][D] = _merged([TX, TB], [X, B], section_sha256=[_sha(TX), _sha(TB)]), _quoting()

        async def request(method, path, body=None, *a, **k):
            if state["reached"] and dies and not state["busy"]:
                raise _Gone()
            if not state["busy"]:
                state["seen"] += 1
                if state["seen"] == n:
                    state["reached"] = True
                    if dies:
                        raise _Gone()
                    state["busy"] = True
                    state["other"] = await asyncio.create_task(_delete(main, B))
                    state["busy"] = False
            return await inner(method, path, body, *a, **k)
        monkeypatch.setattr(main, "qdrant_request", request)
        try:
            await _delete(main, X)
        except _Gone:
            pass
        monkeypatch.setattr(main, "qdrant_request", inner)
        if not state["reached"]:
            return False
        for pid in (B, X):
            for _ in range(3):
                r = await _delete(main, pid)
                if r.get("status") == "ok" or r.get("finished") or r.get("error") == "Memory not found":
                    break
            else:
                bad.append(f"{n}: {pid[-3:]} stays incomplete: {json.dumps(r)[:200]}")
        for text in (TX, TB):
            if _where(env, text):
                bad.append(f"{n}: left in {_where(env, text)}")
        return True
    for n in range(1, 400):
        if not asyncio.run(run(n)):
            break
        runs += 1
    assert runs > 20
    assert bad == []


@pytest.mark.parametrize("marked", [True, False])
@pytest.mark.parametrize("changes", [{"content": {"from": "an old wording of it", "to": TX}}, {"tags": {"from": ["old"], "to": ["new"]}}])
def test_a_memory_edited_before_the_merge_loses_its_part_only(env, changes, marked):  # noqa: F811
    store = _clear(env)
    store[LT][M], store[LT][D] = _merged([TX, TB], [X, B], **({"section_sha256": [_sha(TX), _sha(TB)]} if marked else {})), _quoting()
    store["audit_log"][cid(90)] = {"action": "dashboard_edit", "timestamp": T, "details": {"memory_id": X, "changes": changes}}
    r = asyncio.run(_delete(env["main"], X))
    assert _done(r) and store[LT][M]["content"] == TB
    assert store[LT][D]["release_note"] == f"because {TB}"
    if marked:
        assert _where(env, TX) == []
    else:  # nothing shows that the part was the memory's own text: what quotes it stays and is named
        assert {w.split("/")[1][:3] for w in _where(env, TX)} == {D[-3:]} and {x["memory_id"] for x in r["may_quote"]} == {D}


@pytest.mark.parametrize("marked", [True, False])
def test_an_older_wording_that_only_the_summary_has_is_searched_for_as_well(env, marked):  # noqa: F811
    store = _clear(env)
    store[LT][X], store[LT][B] = {"content": "what it says now", "created_at": T}, {"content": TB, "created_at": T}
    store[LT][M], store[LT][D] = _merged([TX, TB], [X, B], **({"section_sha256": [_sha(TX), _sha(TB)]} if marked else {})), _quoting()
    r = asyncio.run(_delete(env["main"], X))
    assert _done(r) and store[LT][M]["content"] == TB  # its part goes and the other stays, with or without digests
    if marked:
        assert _where(env, TX) == []
    else:
        assert {w.split("/")[1][:3] for w in _where(env, TX)} == {D[-3:]} and {x["memory_id"] for x in r["may_quote"]} == {D}


def test_a_memory_stored_again_under_a_deleted_id_keeps_its_part(env):  # noqa: F811
    store = _clear(env)
    _note(env, B, text_read=True, finished_at=T)
    store[LT][X] = {"content": TX, "created_at": T}
    store[LT][M], store[LT][D] = _merged([TX, TB], [X, B]) | {"created_at": "2026-01-10T00:00:00Z"}, _quoting()
    assert _done(asyncio.run(_delete(env["main"], X)))
    assert (store[LT][M]["content"], store[LT][D]["release_note"]) == (TB, f"because {TB}")


def test_the_last_text_of_another_memory_stays_when_the_parts_cannot_be_told_apart(env):  # noqa: F811
    store, odd = _clear(env), f"{TB}\n\n---\n\nand opens at six"
    store[LT][X] = {"content": TX, "created_at": T}
    store[LT][M] = _merged(["another wording", odd], [X, B])
    r = asyncio.run(_delete(env["main"], X))
    assert not _done(r) and [m["id"] for m in r["merged_to_check"]] == [M]
    assert odd in store[LT][M]["content"]


def test_deleting_the_merged_memory_names_every_quote_and_without_these_nothing_is_left(env):  # noqa: F811
    store = _clear(env)
    store[LT][M], store[LT][D] = _merged([TX, TB], [X, B]), _quoting()
    r = asyncio.run(_delete(env["main"], M))
    assert _done(r) and {q["memory_id"] for q in r["may_quote"]} == {D}
    for pid in (X, D):
        asyncio.run(_delete(env["main"], pid))
    assert _where(env, TX) == []


def test_a_note_that_a_broken_off_move_put_back_goes_before_the_next_delete(env):  # noqa: F811
    store, clean = _clear(env), _sha(f"because {TX}")
    both = {"content": TD, "created_at": T}
    store[LT][D] = {**both, "release_note": clean, "conflict_reason": "one"}
    store[HOT][D] = {**both, "release_note": f"because {TX}", "conflict_reason": "another", "verification_history": [{"date": T, "notes": f"because {TX}"}]}
    asyncio.run(_delete(env["main"], X))
    assert _where(env, TX) == []
    assert (store[HOT][D]["release_note"], store[HOT][D]["conflict_reason"], store[HOT][D]["verification_history"][0]["notes"]) == (clean, "another", clean)


def test_a_delete_whose_text_is_nowhere_any_more_says_so_once_and_is_closed(env):  # noqa: F811
    store = _clear(env)
    _note(env, X)
    store[LT][D] = _quoting()
    r = asyncio.run(_delete(env["main"], X))
    assert not _done(r) and r["error"] == f"{env['main']._TEXT_GONE}." and "Repeat the delete" not in r["error"]
    assert store["audit_log"][env["main"]._note_id(X)].get("finished_at") and store[LT][D] == _quoting()
    assert env["main"]._TEXT_GONE not in json.dumps(asyncio.run(_delete(env["main"], X)))
    _clear(env)
    _note(env, X, text_read=True)  # it had read it and stopped at its very end
    r = asyncio.run(_delete(env["main"], X))
    assert env["main"]._TEXT_GONE not in json.dumps(r)
    assert env["store"]["audit_log"][env["main"]._note_id(X)].get("finished_at")


def test_a_last_copy_that_a_delete_from_one_collection_took_meanwhile_is_not_passed_over(env, monkeypatch):  # noqa: F811
    main, inner, seen = env["main"], env["main"].qdrant_request, set()

    async def run(n):
        state = {"seen": 0}

        async def request(method, path, body=None, *a, **k):
            state["seen"] += 1
            if state["seen"] == n:
                store[LT].pop(X, None)
            return await inner(method, path, body, *a, **k)
        monkeypatch.setattr(main, "qdrant_request", request)
        return await _delete(main, X), state["seen"] >= n
    for n in range(1, 400):
        store = _clear(env)
        store[LT][X], store[LT][D] = {"content": TX, "created_at": T}, _quoting()
        r, took = asyncio.run(run(n))
        if not took:
            break
        if main._TEXT_GONE in json.dumps(r):
            seen.add("gone")
            again, _ = asyncio.run(run(10_000))
            assert not _done(r) and _done(again) and main._MAY_STILL_QUOTE in again["note"]
        elif _where(env, TX):
            seen.add("may")
            assert _done(r) and main._MAY_STILL_QUOTE in r["note"] and "Nothing is left" not in r["note"], n
    assert seen == {"gone", "may"} and n > 10


def test_a_newer_wording_that_another_delete_took_meanwhile_is_not_passed_over(env, monkeypatch):  # noqa: F811
    main, inner, newer, seen = env["main"], env["main"].qdrant_request, "it hangs in the drawer of the kitchen now", 0

    async def run(n):
        state = {"seen": 0}

        async def request(method, path, body=None, *a, **k):
            state["seen"] += 1
            if state["seen"] == n:  # edited, and what the edit wrote deleted by a server delete from one collection
                store[LT].pop(X, None)
            return await inner(method, path, body, *a, **k)
        monkeypatch.setattr(main, "qdrant_request", request)
        return await _delete(main, X), state["seen"] >= n
    for n in range(1, 400):
        store = _clear(env)
        store[LT][X], store[LT][D] = {"content": TX, "created_at": T}, {"content": TD, "created_at": T, "release_note": f"because {newer}"}
        r, took = asyncio.run(run(n))
        if not took:
            break
        if _done(r) and X not in r.get("deleted_from", []) and LT not in r.get("deleted_from", []):
            seen += 1
            assert main._MAY_STILL_QUOTE in r["note"], n
    assert seen > 3
    assert "note" not in r  # the last run removed the memory itself


def test_an_edit_whose_memory_a_merge_took_right_after_it_was_stored_stays_on_record(env, monkeypatch):  # noqa: F811
    main, inner, new = env["main"], env["main"].qdrant_request, "it hangs in the drawer now"

    async def screen(_coll, payload):
        return {"payload": payload, "guard": None, "max_chars": 10_000}
    monkeypatch.setattr(main, "_guard_screen", screen)
    store = _clear(env)
    store[LT][X], store[LT][D] = {"content": TX, "type": "fact", "created_at": T}, _quoting()

    async def request(method, path, body=None, *a, **k):
        r = await inner(method, path, body, *a, **k)
        if store[LT].get(X, {}).get("content") == new:  # stored, and not read back yet
            store[LT].pop(X)
            store[LT][M] = _merged([new, TB], [X, B], section_sha256=[_sha(new), _sha(TB)])
        return r
    monkeypatch.setattr(main, "qdrant_request", request)
    r = asyncio.run(main.api_edit_memory(X, _Request({"content": new, "content_sha256": hashlib.sha256(TX.encode()).hexdigest()})))
    assert r.status_code == 404 and new in store[LT][M]["content"]
    assert b"Nothing was saved" not in r.body and b"look for your edit in the merged memory" in r.body
    entry, = [p for p in store["audit_log"].values() if p["action"] == "dashboard_edit"]
    assert entry["details"]["changes"]["content"]["from"].startswith("hmac-sha256:") and entry["details"]["outcome"] == "unknown"
    monkeypatch.setattr(main, "qdrant_request", inner)
    r = asyncio.run(_delete(main, X))
    assert _done(r) and "earlier_wording_not_checked" not in r and _where(env, TX) == []
    assert new not in json.dumps(store[LT]) and store[LT][M]["content"] == TB


def test_both_sides_have_the_same_note_fields_and_words(env):  # noqa: F811
    main, src = env["main"], (SERVER / "src/erasure.ts").read_text()
    fields = re.search(r"export const NOTE_FIELDS = \[(.*?)\]", src).group(1)
    assert tuple(re.findall(r'"(\w+)"', fields)) == main._NOTE_FIELDS
    assert re.search(r'export const TEXT_GONE = "([^"]*)"', src).group(1) == main._TEXT_GONE
    assert re.search(r'export const MAY_STILL_QUOTE = "([^"]*)"', src).group(1) == main._MAY_STILL_QUOTE


class _Request:
    def __init__(self, body):
        self.body = body

    async def json(self):
        return self.body


def test_an_edit_that_a_delete_overtakes_leaves_nothing_of_the_memory_in_the_log(env, monkeypatch):  # noqa: F811
    """The delete runs completely at each step of the edit in turn, the embedding steps among them."""
    main, inner, embed, bad, runs, NEW = env["main"], env["main"].qdrant_request, env["main"].embed_text, [], 0, "it hangs in the drawer now"
    QUOTES = "00000000-0000-4000-8000-000000000977"

    async def screen(_coll, payload):
        return {"payload": payload, "guard": None, "max_chars": 10_000}
    monkeypatch.setattr(main, "_guard_screen", screen)

    async def run(n):
        store, state = _clear(env), {"seen": 0, "said": None, "busy": False}
        store[LT][X] = {"content": TX, "type": "fact", "created_at": T}
        store[LT][QUOTES] = {"content": "a memory of its own", "type": "fact", "created_at": T, "release_note": f"because {TX}"}

        async def step():
            if state["busy"]:
                return
            state["seen"] += 1
            if state["seen"] == n:
                state["busy"] = True
                state["said"] = await asyncio.create_task(_delete(main, X))
                state["busy"] = False

        async def request(*a, **k):
            await step()
            return await inner(*a, **k)

        async def vector(*a, **k):
            await step()
            return await embed(*a, **k)
        monkeypatch.setattr(main, "qdrant_request", request)
        monkeypatch.setattr(main, "embed_text", vector)
        await main.api_edit_memory(X, _Request({"content": NEW, "content_sha256": hashlib.sha256(TX.encode()).hexdigest()}))
        monkeypatch.setattr(main, "qdrant_request", inner)
        monkeypatch.setattr(main, "embed_text", embed)
        if state["said"] is None:
            return False
        if _done(state["said"]) and (_where(env, TX) or _where(env, NEW)):
            bad.append(f"{n}: left in {_where(env, TX) + _where(env, NEW)}")
        return True
    for n in range(1, 60):
        if not asyncio.run(run(n)):
            break
        runs += 1
    assert runs > 4
    assert bad == []


def test_a_delete_after_an_edit_that_broke_off_still_knows_the_earlier_text(env, monkeypatch):  # noqa: F811
    """The dashboard ends at each step of the edit in turn; then the memory is deleted."""
    main, inner, bad, runs, QUOTES = env["main"], env["main"].qdrant_request, [], 0, "00000000-0000-4000-8000-000000000977"

    async def screen(_coll, payload):
        return {"payload": payload, "guard": None, "max_chars": 10_000}
    monkeypatch.setattr(main, "_guard_screen", screen)

    class Ended(BaseException):
        pass

    async def run(n):
        store, seen = _clear(env), [0]
        store[LT][X] = {"content": TX, "type": "fact", "created_at": T}
        store[LT][QUOTES] = {"content": "a memory of its own", "type": "fact", "created_at": T, "release_note": f"because {TX}"}

        async def request(*a, **k):
            seen[0] += 1
            if seen[0] == n:
                raise Ended
            return await inner(*a, **k)
        monkeypatch.setattr(main, "qdrant_request", request)
        ended = False
        try:
            await main.api_edit_memory(X, _Request({"content": "it hangs in the drawer now", "content_sha256": hashlib.sha256(TX.encode()).hexdigest()}))
        except Ended:
            ended = True
        monkeypatch.setattr(main, "qdrant_request", inner)
        said = await _delete(main, X) if ended else {}
        if ended and _done(said) and _where(env, TX):
            bad.append(f"{n}: left in {_where(env, TX)}")
        return ended
    for n in range(1, 60):
        if not asyncio.run(run(n)):
            break
        runs += 1
    assert runs > 3
    assert bad == []


EVERYDAY = "The results of the database move were good, and the backup job runs in the morning on the new server"
OTHERS = ["boosted because it is needed in the morning stand-up", "the new server room key is with reception", "both are ok but the newer one wins", "summarized from the wiki page"]


@pytest.mark.parametrize("text", [EVERYDAY, "ok"])
def test_a_note_that_only_shares_everyday_words_stays(env, text):  # noqa: F811
    store = _clear(env)
    store[LT][X] = {"content": text, "created_at": T}
    before = {cid(80 + i): {"content": f"an entry of its own, {i}", "created_at": T, "conflict_reason": n, "release_note": n, "verification_history": [{"date": T, "notes": n}]} for i, n in enumerate(OTHERS)}
    store[LT].update(json.loads(json.dumps(before)))
    r = asyncio.run(_delete(env["main"], X))
    assert _done(r) and {k: store[LT][k] for k in before} == before and "may_quote" not in r


@pytest.mark.parametrize("derived", [
    {"tier": "fact", "source_episode_ids": [X, B], "content": f"Somebody has a key, and {TB}, so it was said"},
    {"is_merged": True, "source_ids": [X, B], "content": f"{TX}\n\n---\n\nand a line\n\n---\n\n{TB}"},
])
def test_what_a_text_made_from_several_memories_says_is_not_what_the_deleted_one_said(env, derived):  # noqa: F811
    store = _clear(env)
    store[LT][X], store[LT][B] = {"content": "what it says now", "created_at": T}, {"content": TB, "created_at": T}
    store[LT][M] = {"created_at": T, **derived}
    note = {"content": TD, "created_at": T, "release_note": f"because {TB}", "conflict_reason": f"it says {TB}", "conflict_related_id": B}
    store[LT][D] = dict(note)
    assert _done(asyncio.run(_delete(env["main"], X))) and store[LT][D] == note


def test_words_that_a_living_memory_says_too_stay_and_are_named(env):  # noqa: F811
    store = _clear(env)
    same = "the library opens at nine in the morning and closes at"
    store[LT][X], store[LT][B] = {"content": f"{same} five", "created_at": T}, {"content": f"{same} six", "created_at": T}
    store[LT][D] = {"content": TD, "created_at": T, "conflict_reason": f"it says {same} six", "conflict_related_id": B, "release_note": f"it says {same} five"}
    r = asyncio.run(_delete(env["main"], X))
    assert _done(r) and store[LT][D]["conflict_reason"] == f"it says {same} six" and store[LT][D]["release_note"].startswith("sha256:")
    assert r["may_quote"] == [{"memory_id": D, "collection": LT, "field": "conflict_reason"}] and r["may_quote_count"] == 1


def test_a_failed_read_does_not_open_a_finished_delete_or_one_of_nothing_for_good(env, monkeypatch):  # noqa: F811
    main, inner = env["main"], env["main"].qdrant_request
    for there in (True, False):
        for n in range(40):
            store = _clear(env)
            if there:
                store[LT][X] = {"content": TX, "created_at": T}
                assert _done(asyncio.run(_delete(main, X)))
            seen = []

            async def request(method, path, body=None, *a, **k):
                seen.append(path)
                if len(seen) == n + 1:
                    return {"status": {"error": "it is busy"}}
                return await inner(method, path, body, *a, **k)
            monkeypatch.setattr(main, "qdrant_request", request)
            asyncio.run(_delete(main, X))
            monkeypatch.setattr(main, "qdrant_request", inner)
            if len(seen) <= n:
                break
            again = asyncio.run(_delete(main, X))
            assert main._TEXT_GONE not in json.dumps(again) and "Repeat" not in json.dumps(again.get("error", "")), (there, n, again)


def test_another_unfinished_delete_that_keeps_text_of_the_memory_is_named(env):  # noqa: F811
    store = _clear(env)
    _note(env, M)
    store[LT][X], store[LT][M] = {"content": TX, "created_at": T}, _merged([TX], [X], created_at="2026-11-01T00:00:00.000Z")
    r = asyncio.run(_delete(env["main"], X))
    assert _done(r) and r["kept_for_unfinished"] == [M] and f"not finished: {M}. Repeat that delete" in r["sources_note"]
    assert _done(asyncio.run(_delete(env["main"], M))) and _where(env, TX) == []


def test_the_wording_an_edit_replaced_goes_to_a_delete_that_has_not_read_the_memory_yet(env):  # noqa: F811
    store = _clear(env)
    _note(env, X)
    store[LT][D] = {"content": TD, "created_at": T, "release_note": f"because {TX}"}
    old = {"content": TX, "created_at": T}
    assert asyncio.run(env["main"]._log_audit("edit", X, LT, old, {"content": "it is in the drawer"}))
    store[LT][X] = {"content": "it is in the drawer", "created_at": T}  # saved after its entry
    assert _done(asyncio.run(_delete(env["main"], X))) and store[LT][D]["release_note"].startswith("sha256:")
    assert _where(env, TX) == [] and store[OPEN] == {}


@pytest.mark.parametrize("marks", [{}, {"is_compacted": True}])
def test_an_earlier_wording_on_the_record_is_the_memorys_own_when_the_memory_is(env, marks):  # noqa: F811
    store = _clear(env)
    _note(env, X)  # begun by the server, which left the earlier wording there before anybody had read the memory
    store[LT][X], store[LT][D] = {"content": "it is in the drawer", "created_at": T, **marks}, {"content": TD, "created_at": T, "release_note": f"because {TX}"}
    store[OPEN][cid(95)] = {"memory_id": X, "ids": [X], "started_at": T, "texts": [{"id": X, "content": TX, "texts": [], "earlier": True}]}
    r = asyncio.run(_delete(env["main"], X))
    assert _done(r) and store[LT][D]["release_note"].startswith("because" if marks else "sha256:")
    assert r.get("may_quote", []) == ([{"memory_id": D, "collection": LT, "field": "release_note"}] if marks else [])


def test_a_note_stays_when_the_memory_it_is_about_cannot_be_read(env, monkeypatch):  # noqa: F811
    main, inner = env["main"], env["main"].qdrant_request
    store = _clear(env)
    same = "the library opens at nine in the morning and closes at"
    note = {"content": TD, "created_at": T, "conflict_reason": f"it says {same} six", "conflict_related_id": B}
    store[LT][X], store[LT][B], store[LT][D] = {"content": f"{same} five", "created_at": T}, {"content": f"{same} six", "created_at": T}, dict(note)

    async def request(method, path, body=None, *a, **k):
        if path.endswith("/points") and method == "POST" and B in ((body or {}).get("ids") or []):
            return {"status": {"error": "it is busy"}}
        return await inner(method, path, body, *a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)
    assert not _done(asyncio.run(_delete(main, X))) and store[LT][D] == note
    monkeypatch.setattr(main, "qdrant_request", inner)
    assert _done(asyncio.run(_delete(main, X))) and store[LT][D] == note


# ── The log entry of an edit of another memory, and quotes of a source that lives on ──

LONG = "the north door opens with the green key that hangs behind the second shelf in the cellar"
OF_B, ONLY = "the south gate is painted every spring by the two gardeners from the village", "nobody has counted the lanterns in the long corridor since the great storm"
E = cid(94)


def _edit(store, of, old, new):
    store["audit_log"][E] = {"action": "dashboard_edit", "timestamp": T, "details": {"memory_id": of, "content_preview": old[:300], "changes": {"content": {"from": old, "to": new}}}}


def test_a_quote_that_was_edited_out_of_another_memory_goes_with_the_memory_it_quotes(env):  # noqa: F811
    store = _clear(env)
    store[LT][X], store[LT][B] = {"content": LONG, "created_at": T}, {"content": "ask the porter", "created_at": T}
    _edit(store, B, f"As Anna says: {LONG}.", "ask the porter")
    r = asyncio.run(_delete(env["main"], X))
    assert _done(r) and "may_quote" not in r and _where(env, LONG) == []
    change = store["audit_log"][E]["details"]["changes"]["content"]
    assert set(change) == {"from_sha256", "to"} and change["to"] == store[LT][B]["content"] == "ask the porter"


def test_so_does_one_of_a_summary_that_is_gone_with_the_memory_it_was_made_from(env):  # noqa: F811
    store = _clear(env)
    store[LT][X] = {"content": LONG, "created_at": T}
    _edit(store, S, f"[1] {LONG}", "a shorter summary")
    assert _done(asyncio.run(_delete(env["main"], X))) and _where(env, LONG) == []


def test_one_of_a_merged_memory_stays_and_is_named(env):  # noqa: F811
    store = _clear(env)
    store[LT][X] = {"content": f"{LONG}\n\nand the lamp is broken since Monday", "merged_from": [B, C], "is_merged": True, "created_at": T}
    _edit(store, B, LONG, f"{LONG}, says Anna")
    before = json.dumps(store["audit_log"][E])
    r = asyncio.run(_delete(env["main"], X))
    assert _done(r) and json.dumps(store["audit_log"][E]) == before
    assert {(q["memory_id"], q["entry_id"], q["field"]) for q in r["may_quote"]} >= {(B, E, "changes.content.from"), (B, E, "changes.content.to")}


@pytest.mark.parametrize("old, now, fields", [
    ("somebody said the north door opens with a code", "ask the porter", ["content_preview", "changes.content.from"]),
    (f"As Anna said: {LONG}", f"As Anna says: {LONG}", ["content_preview", "changes.content.from", "changes.content.to"]),
    ("a green key was lost", "ask the porter", []),
])
def test_an_entry_that_only_may_quote_it_stays_and_is_named_with_its_field(env, old, now, fields):  # noqa: F811
    store = _clear(env)
    store[LT][X], store[LT][B] = {"content": LONG, "created_at": T}, {"content": now, "created_at": T}
    _edit(store, B, old, now)
    before = json.dumps(store["audit_log"][E])
    r = asyncio.run(_delete(env["main"], X))
    assert _done(r) and json.dumps(store["audit_log"][E]) == before
    assert r.get("may_quote", []) == [{"memory_id": B, "collection": "audit_log", "entry_id": E, "field": f} for f in fields]


def _made(env, marks=None):  # noqa: F811
    """B, a text made from it and others, and what quotes B's words and the words only the made text has."""
    store = _clear(env)
    store[LT][B] = {"content": OF_B, "created_at": T}
    store[LT][S] = {"content": f"{OF_B}. {ONLY}", "created_at": T, **({"source_ids": [B]} if marks is None else marks)}
    store[LT][D] = {"content": TD, "created_at": T, "release_note": f"As she said: {OF_B}"}
    store[LT][C] = {"content": TC, "created_at": T, "release_note": f"As she said: {ONLY}"}
    _edit(store, D, f"Because {OF_B}", TD)
    return store


OF_D = [{"memory_id": D, "collection": LT, "field": "release_note"}, *({"memory_id": D, "collection": "audit_log", "entry_id": E, "field": f} for f in ("content_preview", "changes.content.from"))]
OF_C = {"memory_id": C, "collection": LT, "field": "release_note"}


def _stays(store, r, named=(*OF_D, OF_C)):
    """Everything that quotes it is as it was, and the answer names each place."""
    assert _done(r) and store[LT][D]["release_note"] == f"As she said: {OF_B}" and store[LT][C]["release_note"] == f"As she said: {ONLY}"
    assert store["audit_log"][E]["details"]["changes"]["content"]["from"] == f"Because {OF_B}"
    assert r["may_quote_count"] == len(named) and all(q in r["may_quote"] for q in named)
    assert "made from several memories (a summary, a merge), so the words can be those of a memory you still have. They were left" in json.dumps(r)


def _goes(store):
    assert store[LT][D]["release_note"].startswith("sha256:") and "from" not in store["audit_log"][E]["details"]["changes"]["content"]


@pytest.mark.parametrize("marks", [
    *({k: [B]} for k in ("summarized_from", "member_ids", "source_ids", "source_episode_ids", "source_fact_ids", "source_principle_ids", "merged_from")),
    *({k: True} for k in ("is_summary", "is_cluster_summary", "is_merged", "is_compacted")), {"abstraction_tier": "principle"},
    {"source_lineage": [{"id": B, "original_ids": []}]}, {"source_ids": []}, {"source_ids": ["not an id", 1.5, {"a": 1}]},
], ids=lambda m: json.dumps(m)[:40])
def test_a_quote_of_a_text_made_from_several_memories_stays_and_is_named(env, marks):  # noqa: F811
    store = _made(env, marks)
    _stays(store, asyncio.run(_delete(env["main"], S)))


@pytest.mark.parametrize("case", ["being deleted", "deleted before, lives on under another id", "says something else now", "moved to another tier", "pruned", "merged", "not found", "middle summary gone"])
def test_the_same_whatever_became_of_its_source(env, case):  # noqa: F811
    store = _made(env)
    link, new = {"original_id": B, "original_ids": [B]}, cid(79)
    if case == "says something else now":
        store[LT][B]["content"] = "a word about the weather"
    elif case == "being deleted":
        _note(env, B)
    elif case == "middle summary gone":
        store[LT][S]["source_ids"] = [M]
    else:
        p = store[LT].pop(B)
        if case.startswith("deleted before"):
            _note(env, B, finished_at=T)
            store[LT][new] = {**p, **link}
        elif case == "moved to another tier":
            store[HOT][new] = {**p, **link, "transfer_reason": "t"}
        elif case == "pruned":
            store.setdefault("memories_cold", {})[new] = {**p, **link, "original_collection": LT, "cold_status": "soft_deleted"}
        elif case == "merged":
            store[LT][M] = _merged([OF_B, "another part"], [B, H])
    _stays(store, asyncio.run(_delete(env["main"], S)))


@pytest.mark.parametrize("copy", [None, "promoted", "moved to another tier", "pruned"])
def test_the_delete_of_the_source_takes_what_quotes_it_also_after_a_move(env, copy):  # noqa: F811
    store = _made(env)
    _stays(store, asyncio.run(_delete(env["main"], S)))
    x = B
    if copy:
        p, x = store[LT].pop(B), cid(79)
        to, more = {"promoted": (LT, {"promoted_from": "short_term"}), "moved to another tier": (HOT, {"transfer_reason": "t"}), "pruned": ("memories_cold", {"original_collection": LT, "cold_status": "soft_deleted"})}[copy]
        store.setdefault(to, {})[x] = {**p, "original_id": B, "original_ids": [B], "source_memory_id": B, **more}
    assert _done(asyncio.run(_delete(env["main"], x)))
    _goes(store)


def _break_off(env, x):  # noqa: F811
    """Breaks the delete of x off at the first read of the log after it is gone; returns the texts on its record."""
    store = env["store"]
    env["state"]["error"] = lambda method, coll, rest: coll == "audit_log" and rest == ["points", "scroll"] and x not in store[LT]
    assert not _done(asyncio.run(_delete(env["main"], x))) and x not in store[LT]
    env["state"]["error"] = lambda *_: False
    record, = store[OPEN].values()
    return record["texts"]


def test_a_repeat_after_a_delete_that_broke_off_knows_which_texts_are_the_memorys_own(env):  # noqa: F811
    store = _made(env)
    assert [t.get("own") for t in _break_off(env, S) if t.get("content")] == [None]
    _stays(store, asyncio.run(_delete(env["main"], S)))
    assert store[OPEN] == {}
    store = _made(env)
    assert [t.get("own") for t in _break_off(env, B) if t.get("content") and not t.get("along")] == [True]
    assert _done(asyncio.run(_delete(env["main"], B)))
    _goes(store)


def test_a_record_without_that_mark_counts_as_made_from_several(env):  # noqa: F811
    store = _made(env)
    del store[LT][S]
    for t in _break_off(env, B):
        t.pop("own", None)
    _stays(store, asyncio.run(_delete(env["main"], B)), OF_D)


def _edited(store, now):
    store[LT][S]["content"] = now
    store["audit_log"][cid(78)] = {"action": "dashboard_edit", "timestamp": T, "details": {"memory_id": S, "changes": {"content": {"from": f"[1] {TX}\n\n---\n\n[2] {OF_B}. {ONLY}", "to": now}}}}


@pytest.mark.parametrize("case", ["deleted", "rewritten without a source", "deleted with a source"])
def test_the_same_for_the_wording_a_summary_had_before_an_edit(env, case):  # noqa: F811
    store = _made(env, {"deleted": None, "rewritten without a source": {"is_summary": True, "summarized_from": [X, B]}, "deleted with a source": {"source_ids": [X, B], "is_compacted": True}}[case])
    if case != "deleted":
        store[LT][X] = {"content": TX, "created_at": T}
    _edited(store, _summary([TX, "a new wording"], [])["content"] if case.startswith("rewritten") else "a new wording that nobody quotes")
    _stays(store, asyncio.run(_delete(env["main"], S if case == "deleted" else X)))
    assert (S in store[LT]) == case.startswith("rewritten")


def test_a_memorys_own_delete_takes_its_quotes_also_when_a_summary_goes_with_it(env):  # noqa: F811
    store = _made(env, {"source_ids": [B, M], "is_compacted": True})
    assert _done(asyncio.run(_delete(env["main"], B))) and S not in store[LT]
    _goes(store)


@pytest.mark.parametrize("move", [False, True])
def test_and_those_of_the_wording_it_had_before_an_edit(env, move):  # noqa: F811
    store = _made(env)
    del store[LT][S]
    store[LT][B]["content"] = "a new wording"
    store["audit_log"][cid(78)] = {"action": "dashboard_edit", "timestamp": T, "details": {"memory_id": B, "changes": {"content": {"from": OF_B, "to": "a new wording"}}}}
    if move:
        store[HOT][cid(79)] = {**store[LT].pop(B), "original_id": B, "original_ids": [B]}
    assert _done(asyncio.run(_delete(env["main"], cid(79) if move else B)))
    _goes(store)


@pytest.mark.parametrize("lineage, own", [(None, True), ([{"id": B, "original_ids": [M]}], True), ([{"id": B, "original_ids": [M], "made_from_several": True}], False)])
def test_a_part_is_the_memorys_own_only_with_a_digest_and_a_source_not_made_from_others(env, lineage, own):  # noqa: F811
    store = _made(env)
    del store[LT][S], store[LT][B]
    store[LT][M] = _merged([OF_B, TX], [B, X], section_sha256=[_sha(OF_B), _sha(TX)], **({"source_lineage": lineage} if lineage else {}))
    r = asyncio.run(_delete(env["main"], B))
    assert store[LT][M]["content"] == TX and store[LT][M]["source_ids"] == [X]
    _goes(store) if own else _stays(store, r, OF_D)


def test_a_merge_that_took_the_deleted_one_in_loses_its_parts(env):  # noqa: F811
    store = _made(env)
    del store[LT][S], store[LT][B]
    store[LT].pop(M, None)  # its originals went into M, and M into D: the lineage alone still names M
    store[LT][D] = _merged([OF_B, TX, TC], [B, X, H], section_sha256=[_sha(OF_B), _sha(TX), _sha(TC)], source_lineage=[{"id": B, "original_ids": [M]}, {"id": X, "original_ids": [M]}])
    store[LT].pop(X, None)
    asyncio.run(_delete(env["main"], M))
    assert store[LT][D]["content"] == TC and store[LT][D]["source_ids"] == [H]


def _body(r):
    return json.loads(r.body) if hasattr(r, "body") else r


@pytest.mark.parametrize("sources, gone, named", [
    ([X], [X], [X]),  # X exists nowhere any more: what the part had of it is named
    ([X], [], []),  # X is still a memory of its own: nothing is lost
])
def test_a_part_made_from_several_goes_whole_and_the_answer_names_the_others(env, sources, gone, named):  # noqa: F811
    store = _made(env)
    del store[LT][S]
    both = OF_B + "\n\n---\n\n" + TX
    store[LT][D] = _merged([both, TC], [M, H], section_sha256=[_sha(both), _sha(TC)], source_lineage=[{"id": M, "original_ids": [B, *sources], "made_from_several": True}])
    for x in gone:
        store[LT].pop(x, None)
    if not gone:
        store[LT][X] = {"content": TX}
    body = _body(asyncio.run(_delete(env["main"], B)))
    assert store[LT][D]["content"] == TC and store[LT][D]["source_ids"] == [H]
    assert [x["of"] for x in body.get("other_text_removed", [])] == ([named] if named else [])
    assert ("Text of other memories went too" in body.get("sources_note", "")) is bool(named)


def test_a_delete_that_stopped_after_it_took_a_whole_part_names_the_others_when_it_is_repeated(env, monkeypatch):  # noqa: F811
    class Stopped(BaseException):
        pass

    store, main = _made(env), env["main"]
    del store[LT][S]
    store[LT].pop(X, None)
    both, inner = OF_B + "\n\n---\n\n" + TX, main.qdrant_request
    store[LT][D] = _merged([both, TC], [M, H], section_sha256=[_sha(both), _sha(TC)], source_lineage=[{"id": M, "original_ids": [B, X], "made_from_several": True}])

    async def request(*a, **k):
        if store[LT][D]["content"] == TC:
            raise Stopped()
        return await inner(*a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)
    with pytest.raises(Stopped):
        asyncio.run(_delete(main, B))
    monkeypatch.setattr(main, "qdrant_request", inner)
    assert [p.get("whole_parts") for p in store[OPEN].values()] == [[{"collection": LT, "id": D, "part": M, "of": [X]}]]  # ids only
    body = _body(asyncio.run(_delete(main, B)))
    assert [(x["id"], x["of"]) for x in body.get("other_text_removed", [])] == [(D, [X])], body
    assert "You have no memory with that id." in json.dumps(body) and not store[OPEN]


def test_what_the_deleted_memory_was_made_from_is_not_another_memory(env):  # noqa: F811
    store = _made(env)
    del store[LT][S], store[LT][B]
    store[LT].pop(X, None)
    both = OF_B + "\n\n---\n\n" + TX
    store[LT][M] = _merged([OF_B, TX], [B, X], section_sha256=[_sha(OF_B), _sha(TX)])
    store[LT][D] = _merged([both, TC], [S, H], section_sha256=[_sha(both), _sha(TC)], source_lineage=[{"id": S, "original_ids": [M, B, X], "made_from_several": True}])
    body = _body(asyncio.run(_delete(env["main"], M)))
    assert store[LT][D]["content"] == TC and "other_text_removed" not in body and body["sources_not_deleted"] == {M: sorted([B, X])}


SUMMARIES = [({"is_summary": True}, "summarized_from"), ({"is_cluster_summary": True}, "member_ids"), ({}, "source_ids")]


def _summarized(env, marks, field):  # noqa: F811
    """As a version before this one stored it: S was merged with its sources B and X, and that merge again. S still has a copy in the hot tier."""
    store = _made(env)
    for i in (B, S, X):
        store[LT].pop(i, None)
    part = "\n\n---\n\n".join(["both of them in short", OF_B, "with a line", TX])
    store[LT][D] = _merged([part, TC], [M, H], section_sha256=[_sha(part), _sha(TC)], source_lineage=[{"id": M, "original_ids": [S, B, X], "made_from_several": True}])
    store[HOT][S] = {"content": "both of them in short", "created_at": T, **marks, field: [B, X]}
    return store


@pytest.mark.parametrize("marks, field", SUMMARIES)
def test_a_deleted_summary_names_its_sources_whose_text_went_too(env, marks, field):  # noqa: F811
    store = _summarized(env, marks, field)
    body = _body(asyncio.run(_delete(env["main"], S)))
    assert store[LT][D]["content"] == TC and store[LT][D]["source_ids"] == [H]
    assert [(x["id"], x["of"]) for x in body.get("other_text_removed", [])] == [(D, [B, X])], body
    assert "sources_not_deleted" not in body and "were not deleted" not in body["sources_note"]


@pytest.mark.parametrize("marks, field", SUMMARIES)
def test_a_source_of_a_deleted_summary_that_is_still_there_is_not_named_as_gone(env, marks, field):  # noqa: F811
    store = _summarized(env, marks, field)
    store[LT][X] = {"content": TX, "created_at": T}
    body = _body(asyncio.run(_delete(env["main"], S)))
    assert [x["of"] for x in body["other_text_removed"]] == [[B]] and body["sources_not_deleted"] == {S: [X]}
    assert body["sources_note"].endswith(f"The memories it was made from were not deleted: {X}.") and X in store[LT]


@pytest.mark.parametrize("marks, field", SUMMARIES)
def test_a_delete_of_a_summary_that_stopped_says_the_same_when_it_is_repeated(env, monkeypatch, marks, field):  # noqa: F811
    class Stopped(BaseException):
        pass

    store, main = _summarized(env, marks, field), env["main"]
    inner = main.qdrant_request

    async def request(*a, **k):
        if store[LT][D]["content"] == TC:
            raise Stopped()
        return await inner(*a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)
    with pytest.raises(Stopped):
        asyncio.run(_delete(main, S))
    monkeypatch.setattr(main, "qdrant_request", inner)
    body = _body(asyncio.run(_delete(main, S)))
    assert [(x["id"], x["of"]) for x in body.get("other_text_removed", [])] == [(D, [B, X])], body
    assert "were not deleted" not in json.dumps(body) and not store[OPEN]


def test_a_deleted_merge_with_a_summary_in_it_names_the_sources_of_the_summary(env):  # noqa: F811
    store = _summarized(env, *SUMMARIES[0])
    del store[HOT][S]
    store[LT][D]["source_lineage"][0]["original_ids"] = [C, S, H, B, X]
    store[HOT][C] = _merged(["both of them in short", TB], [S, H], source_lineage=[{"id": S, "original_ids": [B, X], "made_from_several": True}])
    del store[LT][C]
    store[LT][D]["source_ids"] = [M, cid(79)]
    body = _body(asyncio.run(_delete(env["main"], C)))
    assert [x["of"] for x in body.get("other_text_removed", [])] == [[B, X]] and body["sources_not_deleted"] == {C: sorted([S, H])}, body


ELSEWHERE = [HOT, "memories_warm", "memories_cold", Q]


@pytest.mark.parametrize("where", ELSEWHERE)
def test_a_source_in_any_collection_is_not_named_as_gone(env, where):  # noqa: F811
    store = _summarized(env, *SUMMARIES[0])
    store[where][X] = {"content": TX, "created_at": T}
    body = _body(asyncio.run(_delete(env["main"], S)))
    assert [x["of"] for x in body["other_text_removed"]] == [[B]] and body["sources_not_deleted"] == {S: [X]}
    assert X in store[where]


@pytest.mark.parametrize("where", ELSEWHERE)
def test_a_collection_that_cannot_be_read_does_not_make_a_memory_gone(env, monkeypatch, where):  # noqa: F811
    store, main = _summarized(env, *SUMMARIES[0]), env["main"]
    inner = main.qdrant_request

    async def request(method, path, body=None, *a, **k):
        if path == f"/collections/{where}/points" and {B, X}.intersection((body or {}).get("ids", [])):
            return {"status": {"error": "Service internal error"}}
        return await inner(method, path, body, *a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)
    r = asyncio.run(main.api_delete_memory(S))
    body = _body(r)
    assert r.status_code == 500 and "other_text_removed" not in body and "sources_not_deleted" not in body, body
    assert "You have no memory with that id" not in json.dumps(body)
    monkeypatch.setattr(main, "qdrant_request", inner)
    store[where][X] = {"content": TX, "created_at": T}
    body = _body(asyncio.run(_delete(main, S)))
    assert [(x["id"], x["of"]) for x in body.get("other_text_removed", [])] == [(D, [B])], body


def _not_read(env, monkeypatch, where, pid):  # noqa: F811
    """The store does not answer whether `where` has pid, until the returned function is called."""
    main = env["main"]
    inner = main.qdrant_request

    async def request(method, path, body=None, *a, **k):
        if path == f"/collections/{where}/points" and pid in (body or {}).get("ids", []):
            return {"status": {"error": "Service internal error"}}
        return await inner(method, path, body, *a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)
    return lambda: monkeypatch.setattr(main, "qdrant_request", inner)


@pytest.mark.parametrize("where", ELSEWHERE)
def test_a_merged_text_stays_while_the_others_cannot_be_read_and_the_repeat_finishes(env, monkeypatch, where):  # noqa: F811
    store, main = _clear(env), env["main"]
    store[LT].update({B: {"content": TB, "created_at": T}, D: _merged(["an edited text of them"], [X, B])})
    store[where][X] = {"content": TX, "created_at": T}
    readable = _not_read(env, monkeypatch, where, X)
    r = asyncio.run(main.api_delete_memory(B))
    body = _body(r)
    assert r.status_code == 500 and body["merged_to_check"] == [{"memory_id": B, "collection": LT, "id": D, "not_read": True}], body
    assert body["error"].startswith(f"Incomplete. Not finished: {D} was merged") and "It could not be read whether the other memories still exist, so nothing was removed from it. Repeat this delete." in body["error"]
    assert not re.search("exists only there|Store the part|delete the merged|delete this merged", json.dumps(body))
    assert store[LT][D]["content"] == "an edited text of them"
    readable()
    r = asyncio.run(_delete(main, B))
    assert _done(r) and "merged_to_check" not in r and D not in store[LT] and store[where][X]["content"] == TX, r


@pytest.mark.parametrize("ids", [[X, C, B], [C, X, B]])
def test_a_merged_text_is_kept_for_one_that_is_gone_also_when_another_could_not_be_read(env, monkeypatch, ids):  # noqa: F811
    store = _clear(env)
    store[LT].update({B: {"content": TB, "created_at": T}, D: _merged(["an edited text of them"], ids)})
    _not_read(env, monkeypatch, HOT, X)
    body = _body(asyncio.run(env["main"].api_delete_memory(B)))
    assert body["merged_to_check"] == [{"memory_id": B, "collection": LT, "id": D}], body
    assert "One of these memories exists only there, so nothing was removed from it. Store the part you want to keep" in body["error"] and "It could not be read whether" not in body["error"]
    assert store[LT][D]["content"] == "an edited text of them"


@pytest.mark.parametrize("there", [True, False])
def test_a_part_whose_memory_is_still_there_stays_and_is_named(env, there):  # noqa: F811
    store = _made(env)
    del store[LT][S]
    store[LT][B] = {"content": OF_B, "type": "context"}
    store[LT][M] = _merged([OF_B, TX], [B, X])
    if not there:  # nothing under the id itself: the answer that it was not found says it too
        del store[LT][M]
    store[LT][D] = _merged([OF_B, TC], [B, H], section_sha256=[_sha(OF_B), _sha(TC)], source_lineage=[{"id": B, "original_ids": [M]}])
    body = _body(asyncio.run(_delete(env["main"], M)))
    assert store[LT][D]["source_ids"] == [B, H] and B in store[LT]
    assert [(x["memory_id"], x["id"], x["part_of"]) for x in body["parts_left"]] == [(M, D, B)]
    assert f"keeps the part of {B}" in body["sources_note"]


def test_a_part_taken_out_leaves_the_mark_of_the_others(env):  # noqa: F811
    store = _made(env)
    store[LT][M] = _merged([OF_B, TX, TC], [B, X, H], section_sha256=[_sha(OF_B), _sha(TX), _sha(TC)], source_lineage=[{"id": X, "original_ids": [], "made_from_several": True}])
    asyncio.run(_delete(env["main"], B))
    assert store[LT][M]["source_ids"] == [X, H] and store[LT][M]["source_lineage"] == [{"id": X, "original_ids": [], "made_from_several": True}]


@pytest.mark.parametrize("wrong", ["not an id", "../points", 1.5, "99999999999999999999999", {"a": 1}])
def test_an_id_that_the_store_cannot_have_holds_up_no_delete(env, monkeypatch, wrong):  # noqa: F811
    main, inner = env["main"], env["main"].qdrant_request

    async def request(method, path, body=None, *a, **k):  # as Qdrant does
        if method == "POST" and path.split("?")[0].endswith("/points") and any(not (isinstance(i, int) and i < 2**64) and not re.fullmatch(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}", str(i)) for i in body["ids"]):
            return {"status": {"error": "refused"}}
        return await inner(method, path, body, *a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)
    store = _made(env)
    del store[LT][S]
    store[LT][D]["conflict_related_id"] = wrong
    assert _done(asyncio.run(_delete(main, B)))
    _goes(store)


ALONG_KINDS = {"a fact from one episode": {"source_episode_ids": [B]}, "a fact from two episodes": {"source_episode_ids": [B, M]}, "a principle": {"source_fact_ids": [B], "abstraction_tier": "principle"},
               "a compacted summary": {"is_compacted": True, "source_ids": [B, M]}, "a summary of one memory, without a digest": {"is_summary": True, "summarized_from": [B]}}
# What the record says of S, the same on both sides (server: delete-answers.test.ts ALONG).
ALONG = {"id": S, "content": ONLY, "texts": [], "along": True}


def _along(env, kind):  # noqa: F811
    """B is deleted; S goes with it. C and the log entry quote only what S says."""
    store = _made(env, ALONG_KINDS[kind])
    store[LT][S]["content"] = ONLY
    store[LT][M] = {"content": "a third one that stays too", "created_at": T}
    store[LT][D]["release_note"] = "a word of its own"
    _edit(store, D, f"Because {ONLY}", TD)
    return store


def _kept(store, r):
    assert _done(r) and B not in store[LT] and S not in store[LT] and store[OPEN] == {}
    assert store[LT][C]["release_note"] == f"As she said: {ONLY}" and store["audit_log"][E]["details"]["changes"]["content"]["from"] == f"Because {ONLY}"
    assert r["may_quote_count"] == 3 and all(q in r["may_quote"] for q in (OF_C, *OF_D[1:]))


@pytest.mark.parametrize("kind", ALONG_KINDS)
@pytest.mark.parametrize("breaks", [False, True])
def test_what_quotes_a_text_deleted_along_with_its_source_stays_and_is_named(env, kind, breaks):  # noqa: F811
    store = _along(env, kind)
    if breaks:
        assert [t for t in _break_off(env, B) if t.get("along")] == [{**ALONG, "texts": ["principle"] if "principle" in kind else []}]
    _kept(store, asyncio.run(_delete(env["main"], B)))


def test_but_what_quotes_a_copy_of_the_deleted_one_goes(env):  # noqa: F811
    store = _along(env, "a compacted summary")
    store[LT][S] = {"content": ONLY, "created_at": T, "original_id": B, "original_ids": [B]}
    r = asyncio.run(_delete(env["main"], B))
    assert _done(r) and "may_quote" not in r and store[LT][C]["release_note"].startswith("sha256:") and "from" not in store["audit_log"][E]["details"]["changes"]["content"]


def test_the_same_when_the_server_began_the_delete(env):  # noqa: F811
    store = _along(env, "a compacted summary")
    del store[LT][B], store[LT][S]
    store[OPEN][cid(95)] = {"memory_id": B, "ids": [B], "related": [S], "started_at": T, "mark": "m", "texts": [{"id": B, "content": OF_B, "texts": [], "own": True}, ALONG]}
    _kept(store, asyncio.run(_delete(env["main"], B)))


@pytest.mark.parametrize("about", [B, S])
def test_a_conflict_reason_with_its_words_stays_too(env, about):  # noqa: F811
    store = _along(env, "a compacted summary")
    store[LT][C].update(conflict_related_id=about, conflict_reason=f"it says {ONLY}")
    r = asyncio.run(_delete(env["main"], B))
    assert store[LT][C]["conflict_reason"] == f"it says {ONLY}" and {"memory_id": C, "collection": LT, "field": "conflict_reason"} in r["may_quote"]


def test_another_log_entry_loses_it_as_when_the_text_is_deleted_by_itself(env):  # noqa: F811
    after = []
    for x in (S, B):
        store = _along(env, "a compacted summary")
        store["audit_log"][cid(96)] = {"action": "memory_store", "timestamp": T, "details": {"memory_id": M, "content_preview": ONLY}}
        asyncio.run(_delete(env["main"], x))
        after.append({k: v for k, v in store["audit_log"][cid(96)].items() if k != "text_erased_at"})
    assert after[0] == after[1] and ONLY not in json.dumps(after[0])


def test_the_answer_says_when_its_list_is_cut_off(env):  # noqa: F811
    store = _made(env)
    for n in range(47):
        store[LT][cid(200 + n)] = {"content": TD, "created_at": T, "release_note": f"As she said: {ONLY}"}
    r = asyncio.run(_delete(env["main"], S))
    assert r["may_quote_count"] == 51 and len(r["may_quote"]) == 50 and "; only the first 50 are listed)" in json.dumps(r)


def test_an_unfinished_delete_is_named_only_for_enough_whole_words_of_the_memory(env):  # noqa: F811
    store = _clear(env)

    def keep(text):
        store[OPEN][cid(95)] = {"memory_id": M, "started_at": T, "texts": [{"id": M, "content": text}]}
    store[LT][X] = {"content": "ok", "created_at": T}
    keep("the book is on the shelf")
    assert "kept_for_unfinished" not in asyncio.run(_delete(env["main"], X))
    store[LT][B] = {"content": "the lamp in the cellar is broken", "created_at": T}
    keep("Note: the lamp in the cellar is broken, says Anna")
    assert asyncio.run(_delete(env["main"], B))["kept_for_unfinished"] == [M]
