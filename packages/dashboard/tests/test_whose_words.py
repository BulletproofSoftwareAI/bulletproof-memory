"""Whose words a deleted text is, and what counts as text at all (packages/mcp-server/tests/whose-words.test.ts)."""
import json
import pathlib

import pytest

from test_edit_and_copies import HOT, LT, X, cid, env  # noqa: F401

B, C, F, Z, OPEN, T = cid(80), cid(81), cid(82), cid(83), "open_deletes", "2026-01-01T00:00:00Z"
FIRST, NOW = "the spare key of the boat house lies under the third flower pot on the left", "the boat house has a new lock since spring"
SUM = "[SUMMARIZED from 2 memories]\n\n[1] "
# The same cases as the server runs (packages/mcp-server/tests/whose-words.test.ts).
PIECES = json.loads((pathlib.Path(__file__).parents[2] / "mcp-server/tests/fixtures/pieces.json").read_text())["rows"]
CASES = json.loads((pathlib.Path(__file__).parents[2] / "mcp-server/tests/fixtures/what-counts.json").read_text())


@pytest.fixture
def store(env):  # noqa: F811
    for pts in env["store"].values():
        pts.clear()
    env["store"].setdefault(OPEN, {})
    return env["store"]


def _mem(content, **more):
    return {"content": content, "type": "fact", "project": "p", "created_at": T, **more}


def _query(store, n, text):
    store["audit_log"][cid(n)] = {"action": "recall", "timestamp": T, "project": "p", "details": {"query": text}}


def _record(store, x, texts):
    store[OPEN][cid(89)] = {"memory_id": x, "ids": [x], "related": [], "started_at": T, "mark": "m", "texts": texts}


def _edited(store):
    store["audit_log"][cid(84)] = {"action": "dashboard_edit", "timestamp": T, "project": "p", "details": {"memory_id": X, "changes": {"content": {"from": FIRST, "to": NOW}}}}
    store[LT][C] = _mem("a note of somebody else", release_note=f"because {FIRST}")


def test_a_quote_of_the_earlier_wording_goes_when_the_memory_says_its_own_words(env, store):  # noqa: F811
    store[LT][X] = _mem(NOW)
    _edited(store)
    r = env["delete"]()
    assert r.status_code == 200 and "may_quote" not in r.json(), r.text
    assert store[LT][C]["release_note"].startswith("sha256:")


def test_it_stays_and_is_named_when_one_copy_was_made_from_several(env, store):  # noqa: F811
    store[LT][X], store[HOT][X] = _mem(NOW, is_merged=True, source_ids=[B, Z]), _mem(NOW)
    _edited(store)
    r = env["delete"]()
    assert r.status_code == 200 and [(m["memory_id"], m["field"]) for m in r.json()["may_quote"]] == [(C, "release_note")], r.text
    assert store[LT][C]["release_note"] == f"because {FIRST}"


def test_the_text_that_goes_is_on_record_before_it_goes(env, store, monkeypatch):  # noqa: F811
    """The memory is edited after the delete put its text on record: the wording that is removed is on record too."""
    main, inner, seen = env["main"], env["main"].qdrant_request, []
    store[LT][X] = _mem(FIRST)

    async def request(method, path, body=None, *a, **k):
        if method == "POST" and path.split("?")[0] == f"/collections/{LT}/points/delete" and X in store[LT]:
            seen.append(store[LT][X]["content"] in json.dumps(store[OPEN]))
        answer = await inner(method, path, body, *a, **k)
        if X in store[LT] and store[LT][X]["content"] == FIRST and FIRST in json.dumps(store[OPEN]):
            store[LT][X]["content"] = NOW
        return answer
    monkeypatch.setattr(main, "qdrant_request", request)
    assert env["delete"]().status_code == 200
    assert seen and all(seen)
    assert X not in store[LT]


def test_another_unfinished_delete_gets_its_text_before_the_memory_that_has_it_goes(env, store, monkeypatch):  # noqa: F811
    main, inner, seen = env["main"], env["main"].qdrant_request, []
    store[LT][X] = _mem(f"{FIRST}\n\n---\n\n{NOW}", is_merged=True, source_ids=[Z, B])
    _record(store, Z, [])
    store["audit_log"][main._note_id(Z)] = {"action": "delete_started", "started_at": T, "timestamp": T, "ids": [Z], "memory_id": Z}

    async def request(method, path, body=None, *a, **k):
        if method == "POST" and path.split("?")[0] == f"/collections/{LT}/points/delete" and X in store[LT]:
            seen.append(any(FIRST in json.dumps(p) for p in store[OPEN].values() if p["memory_id"] == Z))
        return await inner(method, path, body, *a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)
    r = env["delete"]()
    assert r.status_code == 200, r.text
    assert seen == [True]


def test_another_delete_is_not_named_for_a_text_that_only_went_along(env, store):  # noqa: F811
    store[LT][X], store[LT][F] = _mem(NOW), _mem(FIRST, source_episode_ids=[X], abstraction_tier="fact")
    _record(store, Z, [{"id": Z, "content": FIRST, "own": True}])
    r = env["delete"]()
    assert r.status_code == 200 and F not in store[LT] and "kept_for_unfinished" not in r.json(), r.text


# Written by the program: a field that only the program fills, a link or a time in its own field, or a whole value that the program writes there.
@pytest.mark.parametrize("name, more, said", CASES["program"], ids=[c[0] for c in CASES["program"]])
def test_what_the_program_writes_is_not_the_text_of_a_memory(env, store, name, more, said):  # noqa: F811
    store[LT][X] = _mem(FIRST) | more
    _query(store, 85, said)
    assert env["delete"]().status_code == 200
    assert store["audit_log"][cid(85)]["details"] == {"query": said}


# Written by somebody, whatever it looks like: a key in the form of an id, a time, a word the program also uses.
@pytest.mark.parametrize("name, more, said", CASES["somebody"], ids=[c[0] for c in CASES["somebody"]])
def test_what_somebody_wrote_is(env, store, name, more, said):  # noqa: F811
    store[LT][X] = _mem(FIRST) | more
    _query(store, 85, said)
    assert env["delete"]().status_code == 200
    assert list(store["audit_log"][cid(85)]["details"]) == ["query_sha256"]


def test_a_passage_of_the_text_is_listed_before_notes_that_only_say_the_same_as_another_field(env, store):  # noqa: F811
    batch = "released with the monday batch of the harbour office"
    # The passage is also what another field of the deleted memory says as a whole: it is a passage all the same.
    store[LT][X] = _mem(FIRST, release_note=batch, notes="the spare key of the boat house")
    for n in range(60):
        store[LT][cid(2000 + n)] = _mem(f"a memory of its own, number {n}", release_note=batch)
    store[LT][cid(9000)] = _mem("a note of somebody else", release_note="the spare key of the boat house")  # read after all the others
    body = env["delete"]().json()
    assert (body["may_quote_count"], len(body["may_quote"]), body["may_quote"][0]["memory_id"], body["may_quote"][0]["field"]) == (61, 50, cid(9000), "release_note")


def test_the_id_of_the_memory_that_replaced_it_stays_in_the_entries_of_that_one(env, store):  # noqa: F811
    entry = {"action": "store", "timestamp": T, "project": "p", "details": {"memory_id": B, "content_preview": "a newer text"}}
    store[LT][X], store[LT][B] = _mem(FIRST, status="superseded", superseded_by=B), _mem("a newer text")
    store[LT][C] = _mem("a note of somebody else", release_note=f"see {B} about this")
    store["audit_log"][cid(86)] = json.loads(json.dumps(entry))
    _query(store, 87, f"is {B} right?")
    r = env["delete"]()
    assert r.status_code == 200 and "may_quote" not in r.json(), r.text
    assert store["audit_log"][cid(86)] == entry and store["audit_log"][cid(87)]["details"] == {"query": f"is {B} right?"}
    assert store[LT][C]["release_note"] == f"see {B} about this"


def test_a_short_text_that_is_part_of_an_id_does_not_change_it(env, store):  # noqa: F811
    other = "00000000-beef-4000-8000-000000000001"
    store[LT][X] = _mem("beef")
    store["audit_log"][cid(88)] = {"action": "store", "timestamp": T, "project": "p", "details": {"memory_id": other, "note": "beef for the cook"}}
    assert env["delete"]().status_code == 200
    details = store["audit_log"][cid(88)]["details"]
    assert details["memory_id"] == other and list(details) == ["memory_id", "note_sha256"]


def test_words_under_an_id_key_of_an_entry_are_text_and_so_is_a_list_there(env, store):  # noqa: F811
    store[LT][X] = _mem(FIRST)
    store["audit_log"][cid(86)] = {"action": "store", "timestamp": T, "project": "p", "details": {"memory_id": B, "session_id": f"at {FIRST}", "run_ids": [B, FIRST]}}
    assert env["delete"]().status_code == 200
    details = store["audit_log"][cid(86)]["details"]
    assert details["memory_id"] == B and details["run_ids"][0] == B
    assert details["session_id"].startswith("hmac-sha256:") and details["run_ids"][1].startswith("hmac-sha256:")


def test_the_note_of_another_memory_that_is_a_digest_somebody_wrote_down_in_both_is_named(env, store):  # noqa: F811
    digest = "sha256:" + "ab" * 32
    store[LT][X] = _mem(f"{FIRST} {digest}", notes=digest)
    store[LT][C] = _mem("a note of somebody else", release_note=digest, conflict_reason=digest, conflict_related_id=X)
    body = env["delete"]().json()
    assert sorted((m["memory_id"], m["field"]) for m in body["may_quote"]) == [(C, "conflict_reason"), (C, "release_note")]
    assert (store[LT][C]["release_note"], store[LT][C]["conflict_reason"]) == (digest, digest)  # it may be what an earlier delete left there: never replaced again


def test_a_first_line_like_a_summarys_in_the_wording_from_before_an_edit_is_text_when_the_memory_says_its_own_words(env, store):  # noqa: F811
    store[LT][X] = _mem(NOW)
    store["audit_log"][cid(84)] = {"action": "dashboard_edit", "timestamp": T, "project": "p", "details": {"memory_id": X, "changes": {"content": {"from": SUM + FIRST, "to": NOW}}}}
    _query(store, 85, "[SUMMARIZED from 2 memories] [1] other words")
    assert env["delete"]().status_code == 200
    assert list(store["audit_log"][cid(85)]["details"]) == ["query_sha256"]


def test_the_first_line_of_a_summary_that_goes_along_with_its_only_source_is_not_text(env, store):  # noqa: F811
    said = "[SUMMARIZED from 1 memories] [1] other words"
    store[LT][X] = _mem(FIRST)
    store[LT][F] = _mem(f"[SUMMARIZED from 1 memories]\n\n[1] {FIRST}", type="context", is_summary=True, summarized_from=[X])
    _query(store, 85, said)
    assert env["delete"]().status_code == 200
    assert F not in store[LT] and store["audit_log"][cid(85)]["details"] == {"query": said}


def test_a_passage_is_listed_first_among_the_log_entries_of_edits_too(env, store):  # noqa: F811
    batch = "released with the monday batch of the harbour office"
    store[LT][X] = _mem(FIRST, release_note=batch)
    for n, said in [*((3000 + n, batch) for n in range(60)), (9000, "see: the spare key of the boat house")]:
        store["audit_log"][cid(n)] = {"action": "dashboard_edit", "timestamp": T, "project": "p", "details": {"memory_id": cid(n + 10000), "changes": {"content": {"from": said, "to": "something else now"}}}}
    body = env["delete"]().json()
    assert (body["may_quote_count"], len(body["may_quote"]), body["may_quote"][0]["entry_id"], body["may_quote"][0]["field"]) == (61, 50, cid(9000), "changes.content.from")


def test_a_key_of_the_text_that_stands_as_an_id_in_an_entry_stays_and_the_entry_is_named(env, store):  # noqa: F811
    session = "7c9e6679-7425-40de-944b-e07fc1f90ae7"
    details = {"memory_id": B, "session_id": session, "note_ids": [session, C]}
    store[LT][X] = _mem(f"the door code is {session} for the harbour")
    store["audit_log"][cid(87)] = {"action": "lock", "timestamp": T, "project": "p", "details": {**details, "query": f"is {session} right"}}
    body = env["delete"]().json()
    assert body["may_quote"] == [{"memory_id": B, "collection": "audit_log", "entry_id": cid(87), "field": field} for field in ("session_id", "note_ids")]
    now = store["audit_log"][cid(87)]["details"]
    assert {k: v for k, v in now.items() if k != "query_sha256"} == details and "query_sha256" in now


def test_the_first_line_of_a_summary_is_counted_as_the_server_does_also_with_signs_that_count_double(env):  # noqa: F811
    from app import main
    line = "[COMPACTED: 3 fact memories from p\U0001F642]\n\n"
    t = main._payload_text(X, _mem(f"{line}1. {FIRST}", is_compacted=True, project="p\U0001F642"))
    assert (t["head"], len(line), main._said_by(t)) == (39, 38, f"1. {FIRST}")


def test_a_passage_is_listed_before_entries_that_are_named_only_for_an_id(env, store):  # noqa: F811
    session = "7c9e6679-7425-40de-944b-e07fc1f90ae7"
    store[LT][X] = _mem(f"{FIRST}, noted in session {session}")
    for n in range(60):
        store["audit_log"][cid(3000 + n)] = {"action": "recall", "timestamp": T, "project": "p", "details": {"session_id": session, "query": f"a question of its own, number {n}"}}
    store["audit_log"][cid(9000)] = {"action": "dashboard_edit", "timestamp": T, "project": "p", "details": {"memory_id": B, "changes": {"content": {"from": "see: the spare key of the boat house", "to": "something else now"}}}}
    body = env["delete"]().json()
    assert (body["may_quote_count"], len(body["may_quote"]), body["may_quote"][0]["entry_id"], body["may_quote"][0]["field"]) == (61, 50, cid(9000), "changes.content.from")


def test_words_under_an_id_key_beside_the_deleted_id_go_too_and_a_key_of_the_text_that_stays_there_is_named(env, store):  # noqa: F811
    session = "7c9e6679-7425-40de-944b-e07fc1f90ae7"
    store[LT][X] = _mem(f"{FIRST} {session}")
    store["audit_log"][cid(87)] = {"action": "rollback", "timestamp": T, "project": "p", "details": {"memory_ids": [X], "request_id": f"at {FIRST}", "session_id": "session_1797994065380_ba2924a8", "trace_id": session}}
    body = env["delete"]().json()
    assert body["may_quote"] == [{"collection": "audit_log", "entry_id": cid(87), "field": "trace_id"}]
    now = store["audit_log"][cid(87)]["details"]
    assert now["request_id"].startswith("hmac-sha256:") and {k: v for k, v in now.items() if k != "request_id"} == {"memory_ids": [X], "session_id": "session_1797994065380_ba2924a8", "trace_id": session}


@pytest.mark.parametrize("name, text, piece, named", PIECES, ids=[r[0] for r in PIECES])
def test_a_piece_cut_out_of_the_text(env, store, name, text, piece, named):  # noqa: F811
    entry = {"action": "dashboard_edit", "timestamp": T, "project": "p", "details": {"memory_id": B, "changes": {"content": {"from": f"it said {piece} before", "to": "something else now"}}}}
    store[LT][X] = _mem(text)
    store[LT][C] = _mem("a note of somebody else", release_note=piece)
    store["audit_log"][cid(84)] = json.loads(json.dumps(entry))
    body = env["delete"]().json()
    places = sorted(body.get("may_quote") or [], key=lambda m: m["field"])  # which of the two is first goes by the length of the match
    assert places == ([{"memory_id": B, "collection": "audit_log", "entry_id": cid(84), "field": "changes.content.from"}, {"memory_id": C, "collection": LT, "field": "release_note"}] if named else [])
    assert (store[LT][C]["release_note"], store["audit_log"][cid(84)]) == (piece, entry)  # named, never removed


def test_the_longest_match_is_listed_first(env, store):  # noqa: F811
    page = "https://intranet.example.org/wiki/pages/"
    key = "tokenAbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefghijKLMNOPqrstuvwxyz"
    store[LT][X] = _mem(f"{page}harbour has the key {key}")
    for n in range(60):
        store[LT][cid(2000 + n)] = _mem(f"a memory of its own, number {n}", release_note=f"see {page}other-{n}")
    store[LT][cid(9000)] = _mem("a note of somebody else", release_note=f"it began with {key[3:55]}")  # a longer piece of the text than the 40 characters that the others share with it
    body = env["delete"]().json()
    assert (body["may_quote_count"], len(body["may_quote"]), body["may_quote"][0]) == (61, 50, {"memory_id": cid(9000), "collection": LT, "field": "release_note"})


def test_a_quote_of_the_text_is_listed_before_the_reasons_of_the_conflict_workflow(env, store):  # noqa: F811
    store[LT][X] = _mem(FIRST, conflict_reason=f"tag_duplicate: compare with {B}")
    for n in range(60):
        store[LT][cid(2000 + n)] = _mem(f"a memory of its own, number {n}", conflict_reason=f"tag_duplicate: compare with {cid(5000 + n)}")
    store[LT][cid(9000)] = _mem("a note of somebody else", release_note="see: the spare key of the boat house")
    body = env["delete"]().json()
    assert (body["may_quote_count"] >= 61, len(body["may_quote"]), body["may_quote"][0], body["may_quote"][1]["field"]) == (True, 50, {"memory_id": cid(9000), "collection": LT, "field": "release_note"}, "conflict_reason")


def test_the_list_has_three_groups_the_main_text_another_field_an_id_alone(env, store):  # noqa: F811
    session, batch = "7c9e6679-7425-40de-944b-e07fc1f90ae7", "released with the monday batch of the harbour office"
    store[LT][X] = _mem(f"{FIRST}, noted in session {session}", release_note=batch)
    store[LT][C] = _mem("a note of somebody else", release_note=batch)
    for n in range(60):
        store["audit_log"][cid(3000 + n)] = {"action": "recall", "timestamp": T, "project": "p", "details": {"session_id": session, "query": f"a question of its own, number {n}"}}
    store["audit_log"][cid(9000)] = {"action": "dashboard_edit", "timestamp": T, "project": "p", "details": {"memory_id": B, "session_id": f"at {FIRST}", "changes": {"content": {"from": "see: the spare key of the boat house", "to": batch}}}}
    body = env["delete"]().json()
    assert (body["may_quote_count"], [(m.get("entry_id") or m["memory_id"], m["field"]) for m in body["may_quote"][:4]]) == (
        63, [(cid(9000), "changes.content.from"), (C, "release_note"), (cid(9000), "changes.content.to"), (cid(3000), "session_id")])
    assert store["audit_log"][cid(9000)]["details"]["session_id"].startswith("hmac-sha256:")  # words under an id key of the entry of an edit: a clear quote goes


def test_a_piece_cut_out_of_another_field_of_the_memory_is_named_too(env, store):  # noqa: F811
    store[LT][X] = _mem(FIRST, notes="the licence is X7KQ2-9MWPL-4TRB8-HV3ND-66QZA until May")
    store[LT][C] = _mem("a note of somebody else", release_note="KQ2-9MWPL-4TRB8-HV3N")
    body = env["delete"]().json()
    assert (body["may_quote"], store[LT][C]["release_note"]) == ([{"memory_id": C, "collection": LT, "field": "release_note"}], "KQ2-9MWPL-4TRB8-HV3N")
