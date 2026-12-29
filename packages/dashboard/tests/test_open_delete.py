"""A delete removes the memory first and searches for its quotes after that; what the search needs is kept in one internal
record until it is done (main.py _OpenDelete, open-delete.ts): "ok" only when the text is nowhere, and a repeat finishes."""
import asyncio
import json
import pathlib
import re
import shutil

import pytest

from test_edit_and_copies import HOT, LT, X, cid, env  # noqa: F401
from test_template_xss import _run

SERVER = pathlib.Path(__file__).parents[2] / "mcp-server"
OPEN, T = "open_deletes", "2026-01-01T00:00:00Z"
WORD = "zanzibarquokka"
TEXT, BEFORE = f"the {WORD} opens the north door of the old mill", f"an earlier {WORD} text that was edited away"
COPY, B, NEW, SUM = cid(60), cid(61), cid(62), cid(63)


def _fill(env):  # noqa: F811
    for pts in env["store"].values():
        pts.clear()
    s = env["store"]
    for c in ("audit_log", "causal_analysis", "self_assessments", OPEN):
        s.setdefault(c, {}).clear()
    s[LT][X] = {"content": TEXT, "created_at": T, "tags": ["north"]}
    s[HOT][X] = {"content": TEXT, "created_at": T}
    s["memories_warm"][COPY] = {"content": TEXT, "original_id": X, "created_at": T}
    s[LT][SUM] = {"content": f"[Summary of 2 memories]\n\n1. {TEXT}\n\n2. another memory", "created_at": T, "source_ids": [X, B], "summarized_from": [X, B]}
    s[LT][B] = {"content": "another memory", "created_at": T, "conflict_related_id": X, "conflict_reason": f"the other one says {TEXT}"}
    s[LT][NEW] = {"content": "the newer one", "supersedes": [X], "previously": [{"id": X, "preview": TEXT, "superseded_at": T}]}
    s["audit_log"][cid(64)] = {"action": "recall", "timestamp": T, "details": {"query": TEXT}}
    s["audit_log"][cid(65)] = {"action": "dashboard_edit", "timestamp": T, "details": {"memory_id": X, "changes": {"content": {"from": BEFORE, "to": TEXT}}}}
    s["audit_log"][cid(66)] = {"action": "recall", "timestamp": T, "details": {"query": BEFORE}}
    s["causal_analysis"][cid(67)] = {"memories_available_not_recalled": [{"id": X, "content": TEXT}], "divergence_assessment": f"so {TEXT}"}
    s["self_assessments"][cid(68)] = {"error_patterns": [{"pattern": TEXT.lower(), "mitigation": "m", "last_occurred": T}]}


def _left(env):  # noqa: F811
    return [f"{c}/{i}" for c, pts in env["store"].items() for i, p in pts.items() if WORD in json.dumps(p).lower()]


def _open_notes(env):  # noqa: F811
    return [p for p in env["store"]["audit_log"].values() if p.get("action") == "delete_started" and "finished_at" not in p]


REFUSED = {"status": {"error": "Service internal error"}}


@pytest.mark.parametrize("how", ["refused", "applied, but answered with an error", "the process dies", "a read fails"])
def test_a_delete_disturbed_at_any_request_and_repeated_leaves_nothing(env, monkeypatch, how):  # noqa: F811
    main, inner, bad, n, incomplete = env["main"], env["main"].qdrant_request, [], 0, 0
    while True:
        n += 1
        _fill(env)
        state = {"count": 0, "dead": False}

        async def request(method, path, body=None, *a, **k):
            if state["dead"]:
                return REFUSED
            write = method == "PUT" or bool(re.search(r"/points/(delete|payload|vectors)", path))
            if write == (how == "a read fails"):
                return await inner(method, path, body, *a, **k)
            state["count"] += 1
            if state["count"] != n:
                return await inner(method, path, body, *a, **k)
            state["dead"] = how == "the process dies"
            if how.startswith("applied"):
                await inner(method, path, body, *a, **k)
            return REFUSED
        monkeypatch.setattr(main, "qdrant_request", request)
        first = env["delete"]()
        monkeypatch.setattr(main, "qdrant_request", inner)
        if state["count"] < n:
            break
        if first.status_code == 200 and _left(env):
            bad.append(f"{n}: ok with {_left(env)}")
        if first.status_code != 200:
            incomplete += 1
            again = env["delete"]()
            if not (again.status_code == 200 or again.json().get("finished")):
                bad.append(f"{n}: the repeat says {again.text[:300]}")
        if _left(env) or env["store"][OPEN] or _open_notes(env):
            bad.append(f"{n}: left {_left(env)}, records {len(env['store'][OPEN])}, notes {len(_open_notes(env))} | {first.text[:200]}")
        if not {B, NEW} <= set(env["store"][LT]):
            bad.append(f"{n}: another memory is lost")
    assert bad == []
    assert n > 15 and incomplete > 5, (n, incomplete)


def _refuse(env, monkeypatch, part):  # noqa: F811
    main, inner = env["main"], env["main"].qdrant_request

    async def request(method, path, body=None, *a, **k):
        return REFUSED if part in path else await inner(method, path, body, *a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)
    return lambda: monkeypatch.setattr(main, "qdrant_request", inner)


def test_a_repeat_leaves_an_unrelated_memory_that_had_the_same_scratch_key_later(env, monkeypatch):  # noqa: F811
    main, inner, key, later = env["main"], env["main"].qdrant_request, cid(70), "2026-02-01T00:00:00Z"
    bad, incomplete = [], 0
    for coll, pid, payload in (("memories_warm", B, {"original_id": key}), ("short_term_memory", key, {}), ("made later", B, {"original_id": key})):
        n = count = 0
        while count >= n:
            n, count = n + 1, 0
            _fill(env)
            for c in (HOT, "memories_warm"):
                env["store"][c].clear()
            env["store"][LT] = {X: {"content": TEXT, "created_at": T, "original_id": key}}
            at = "memories_warm" if coll == "made later" else coll
            other = {"content": "about something else", "created_at": later, **payload}
            if coll != "made later":
                env["store"].setdefault(at, {})[pid] = other

            async def request(method, path, body=None, *a, **k):
                nonlocal count
                if "/points" in path and not re.search(r"/points/(delete|payload|vectors)", path) and method != "PUT" and (coll == "made later" or f"/{at}/" in path):
                    count += 1
                    if count == n:
                        return REFUSED
                return await inner(method, path, body, *a, **k)
            monkeypatch.setattr(main, "qdrant_request", request)
            incomplete += env["delete"]().status_code != 200
            monkeypatch.setattr(main, "qdrant_request", inner)
            if coll == "made later":
                env["store"][at][pid] = {**other, "created_at": "2999-01-01T00:00:00Z"}
            env["delete"]()
            if pid not in env["store"][at]:
                bad.append(f"{coll} {n}: the other memory is lost")
            if _left(env):
                bad.append(f"{coll} {n}: left {_left(env)}")
    assert bad == []
    assert incomplete > 5


LATE, LATER_STILL = "2999-01-01T00:00:00Z", "2999-01-02T00:00:00Z"


def _first_try(env, monkeypatch):  # noqa: F811
    """A first try that removes the memory and does not finish the search in the other records."""
    again = _refuse(env, monkeypatch, "/causal_analysis/points/scroll")
    assert env["delete"]().status_code != 200
    again()


def test_a_repeat_leaves_a_newer_memory_under_the_asked_id(env, monkeypatch):  # noqa: F811
    _fill(env)
    _first_try(env, monkeypatch)
    assert X not in env["store"][LT]
    env["store"][LT][X] = {"content": "about something else", "created_at": LATE}
    env["store"]["memories_warm"][COPY] = {"content": "about something else", "created_at": LATE, "original_id": X}
    again = env["delete"]()
    assert again.status_code == 200 and "were not looked for and may remain" in again.json()["note"] and again.json()["newer_left"] == [COPY, X], again.text
    assert X in env["store"][LT] and COPY in env["store"]["memories_warm"] and not _open_notes(env)
    # What names only the id is the other memory's by now: the answer says that it may hold the text.
    assert _left(env) == [f"causal_analysis/{cid(67)}"]
    notes = [p for p in env["store"]["audit_log"].values() if p.get("action") == "delete_started" and p["details"]["memory_id"] == X]
    assert len(notes) == 1 and notes[0]["started_at"] < LATE
    third = env["delete"]()
    assert third.status_code == 200 and "newer_left" not in third.json() and X not in env["store"][LT]


def _notes(env):  # noqa: F811
    return {p["details"]["memory_id"]: p for p in env["store"]["audit_log"].values() if p.get("action") == "delete_started"}


@pytest.mark.parametrize("link", ["original_id", "source_memory_id"])
@pytest.mark.parametrize("repeat", [False, True])
def test_everything_that_names_the_id_of_another_memory_stays_whatever_its_date(env, monkeypatch, repeat, link):  # noqa: F811
    _fill(env)
    s, key, fact, early, had = env["store"], cid(70), cid(71), cid(72), cid(73)
    s[LT][X]["original_id"] = key
    if repeat:
        _first_try(env, monkeypatch)
    others = {(HOT, had): {"content": "about something else", "created_at": LATE},
              ("memories_warm", cid(74)): {"content": "about something else", "created_at": LATE, link: key, "original_ids": [had]},
              (LT, fact): {"content": "a fact about something else", "source_ids": [key], "created_at": LATER_STILL},
              (LT, early): {"content": "a fact with an early date", "source_ids": [key], "created_at": T}}
    for (coll, pid), payload in others.items():
        s[coll][pid] = dict(payload)
    r = env["delete"]()
    assert r.status_code == 200 and r.json()["newer_left"] == [key], r.text
    assert {k: s[k[0]].get(k[1]) for k in others} == others
    assert X not in s[LT] and not _left(env)


def test_the_finished_note_of_a_reused_id_stays_as_it_was(env):  # noqa: F811
    _fill(env)
    s, key = env["store"], cid(70)
    s[HOT][key] = {"content": "an older one", "created_at": T}
    assert asyncio.run(env["main"].api_delete_memory(key))["status"] == "ok"
    was = _notes(env)[key]
    s[LT][X]["original_id"] = key
    s[HOT][key] = {"content": "about something else", "created_at": LATE}
    assert env["delete"]().json()["newer_left"] == [key]
    assert _notes(env)[key] == was and s[HOT][key]["content"] == "about something else"


@pytest.mark.parametrize("broken", ["audit_log/points", f"{HOT}/points"])
def test_nothing_is_removed_when_a_read_for_the_decision_fails(env, monkeypatch, broken):  # noqa: F811
    _fill(env)
    again = _refuse(env, monkeypatch, "/memories_warm/points/delete")
    assert env["delete"]().status_code != 200
    again()
    env["store"][LT][X] = {"content": "about something else", "created_at": LATE}
    main, inner = env["main"], env["main"].qdrant_request

    async def request(method, path, body=None, *a, **k):
        return REFUSED if path.endswith(f"/{broken}") else await inner(method, path, body, *a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)
    r = env["delete"]()
    assert r.status_code == 500 and r.json()["not_started"] is True, r.text
    monkeypatch.setattr(main, "qdrant_request", inner)
    assert X in env["store"][LT] and COPY in env["store"]["memories_warm"]
    assert env["delete"]().json()["newer_left"] == [X] and X in env["store"][LT] and not _left(env)


def test_without_the_record_nothing_is_removed(env, monkeypatch):  # noqa: F811
    _fill(env)
    again = _refuse(env, monkeypatch, f"/{OPEN}/points?wait")
    r = env["delete"]()
    assert r.status_code == 500 and r.json()["not_started"] is True and "nothing was removed yet, repeat the delete" in r.json()["error"], r.text
    assert X in env["store"][LT] and X in env["store"][HOT] and COPY in env["store"]["memories_warm"]
    again()
    assert env["delete"]().status_code == 200 and _left(env) == []


def test_the_record_is_listed_until_the_search_is_finished_and_the_server_says_the_same(env, monkeypatch):  # noqa: F811
    _fill(env)
    again = _refuse(env, monkeypatch, "/causal_analysis/points/payload")
    r = env["delete"]()
    assert r.status_code == 500 and r.json()["removed"] is True and r.json()["search_unfinished"] is True, r.text
    assert X not in env["store"][LT] and [p["memory_id"] for p in env["store"][OPEN].values()] == [X]
    env["store"][OPEN][cid(69)] = {"memory_id": B, "ids": [B], "collection": HOT, "started_at": T, "mark": "m", "texts": [{"id": B, "content": "t"}]}
    listed = asyncio.run(env["main"].api_unfinished_deletes())["deletes"]
    assert [(d["id"], d.get("collection")) for d in listed] == [(B, HOT), (X, None)] and all(d["started_at"] for d in listed)
    assert WORD not in json.dumps(listed)
    src = (SERVER / "src/erasure.ts").read_text()
    assert f'SEARCH_UNFINISHED = "{r.json()["error"]}"' in src and f'NOTHING_REMOVED = "{env["main"]._NOTHING_REMOVED}"' in src
    again()
    assert env["delete"]().json().get("finished") and _left(env) == [] and list(env["store"][OPEN]) == [cid(69)]


def test_a_collection_that_cannot_be_read_is_not_said_to_be_empty(env, monkeypatch):  # noqa: F811
    _fill(env)
    again = _refuse(env, monkeypatch, "/collections/memories_warm/")
    r = env["delete"]()
    assert r.status_code == 500 and "removed" not in r.json(), r.text
    assert r.json()["error"] == env["main"]._COPY_MAY_BE_LEFT
    assert f'COPY_MAY_BE_LEFT = "{env["main"]._COPY_MAY_BE_LEFT}"' in (SERVER / "src/erasure.ts").read_text()
    again()
    assert COPY in env["store"]["memories_warm"]
    assert env["delete"]().status_code == 200 and _left(env) == []


def test_a_summary_whose_vector_was_not_written_is_found_by_the_repeat(env, monkeypatch):  # noqa: F811
    _fill(env)
    env["store"][LT][SUM].update(content=f"[SUMMARIZED from 2 memories]\n\n[1] {TEXT}\n\n---\n\n[2] another memory", is_summary=True)
    main, inner, vectors = env["main"], env["main"].qdrant_request, []
    state = {"down": True}

    async def request(method, path, body=None, *a, **k):
        if path.startswith(f"/collections/{LT}/points/vectors"):
            if state["down"]:
                return REFUSED
            vectors.append(body["points"][0]["id"])
        return await inner(method, path, body, *a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)
    r = env["delete"]()
    assert r.status_code == 500 and SUM in [e["id"] for e in r.json()["errors"]], r.text
    state["down"] = False
    assert env["delete"]().status_code == 200
    assert SUM in vectors and _left(env) == []


def test_it_finishes_a_delete_that_the_server_began(env):  # noqa: F811
    _fill(env)
    for c in (LT, HOT):
        del env["store"][c][X]
    env["store"][OPEN][cid(69)] = {"memory_id": X, "ids": [X, COPY], "related": [], "started_at": T, "mark": "m", "texts": [{"id": X, "content": TEXT, "texts": [], "tags": ["north"]}, {"id": X, "content": BEFORE}]}
    assert env["delete"]().status_code == 200
    assert _left(env) == [] and env["store"][OPEN] == {}


# ── Internal collections ─────────────────────────────────────────────────────

def test_the_internal_collections_are_the_same_on_both_sides_and_in_no_list(env):  # noqa: F811
    import discovery
    named = re.search(r'INTERNAL_COLLECTIONS: readonly string\[\] = \["([a-z_]+)", OPEN_DELETES, EARLIER_WORDINGS\]', (SERVER / "src/open-delete.ts").read_text())
    assert discovery.INTERNAL_COLLECTIONS == (named[1], OPEN, env["main"].EARLIER_WORDINGS) and env["main"].OPEN_DELETES == OPEN

    async def qreq(method, path, body=None):
        return {"status": "ok", "result": {"collections": [{"name": c} for c in ("claude_memories", *discovery.INTERNAL_COLLECTIONS)], "count": 1}}
    assert [c["name"] for c in asyncio.run(discovery.list_collections(qreq, {}))] == ["claude_memories"]


def test_every_collection_this_side_names_is_known_as_readable_or_internal(env):  # noqa: F811
    import discovery
    server = (SERVER / "tests/open-delete.test.ts").read_text()
    readable = set(re.search(r"READABLE = new Set\(`(.*?)`", server, re.S)[1].split())
    app = pathlib.Path(env["main"].__file__).parent
    named = set(env["main"].ERASURE_COLLECTIONS)
    for f in ("main.py", "routes_extended.py", "discovery.py"):
        src = (app / f).read_text()
        named |= set(re.findall(r'(?:COLLECTION|COLLECTIONS|OPEN_DELETES|EARLIER_WORDINGS)\b[^=\n]*= "([a-z0-9_]+)"', src)) | set(re.findall(r'/collections/([a-z0-9_]+)', src))
        named |= {m for m in re.findall(r'get\("collections", \{\}\)\.get\("[a-z_]+", "([a-z0-9_]+)"\)', src)}
        named |= {m for block in re.findall(r'_collections", \[(.*?)\]', src, re.S) for m in re.findall(r'"([a-z0-9_]+)"', block)}
    # Kept by the n8n workflows and other tools, shown on this page.
    readable |= {"compliance_trends", "agent_behavioral_baselines", "tg_sessions"}
    assert named - readable - set(discovery.INTERNAL_COLLECTIONS) == set()


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_the_page_shows_how_to_finish_a_delete_from_one_collection_and_does_not_offer_to_delete_everywhere(tmp_path):
    answers = {"/api/memories?": {"items": [], "memories": [], "total": 0}, "/api/projects": [], "/api/tags": [],
               "/api/unfinished-deletes": {"deletes": [{"id": "m1", "started_at": "2020-01-01T00:00:00Z", "collection": "memories_hot"}]}}
    out = _run("memories.html", answers, tmp_path)
    said = " ".join(out["texts"])
    assert "Repeat the delete" not in out["texts"] and "days ago" in said
    assert 'memory_forget {"mode":"delete","memory_ids":["m1"],"collection":"memories_hot","confirm":true}' in said


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
@pytest.mark.parametrize("what", ["search_unfinished", "not_started"])
def test_the_page_offers_to_repeat_a_delete_that_is_not_finished(tmp_path, what):
    row = {"id": "m1", "content": "text", "tags": [], "type": "fact"}
    answers = {"/api/memories?": {"items": [row], "memories": [row], "total": 1}, "/api/projects": [], "/api/tags": [], "/api/unfinished-deletes": {"deletes": []},
               "/api/memories/m1": {"__http_status": 500, "status": "incomplete", what: True, "error": "Not finished"}, "__click": True, "__press": ["Delete"], "__yes": 2}
    out = _run("memories.html", answers, tmp_path)
    assert out["alerts"] == [] and out["confirms"][1:] == ["Not finished\n\nRepeat the delete now?"] * 2 and out["fetched"].count("/api/memories/m1") == 2


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
@pytest.mark.parametrize("answer, confirms", [({"status": "ok"}, 1), ({"__http_status": 404, "error": "Memory not found", "finished": True, "note": "On record."}, 1),
                                              ({"__http_status": 500, "status": "incomplete", "search_unfinished": True, "closed": True, "error": "It is closed."}, 1)])
def test_the_page_shows_what_a_delete_left_and_offers_no_repeat_of_a_closed_one(tmp_path, answer, confirms):
    row, bad = {"id": "m1", "content": "text", "tags": [], "type": "fact"}, "<img src=x onerror=alert(1)>"
    left = {"sources_note": f"Look at them {bad}", "may_quote": [{"memory_id": "m2", "collection": "audit_log", "entry_id": "e7", "field": f"changes.{bad}"}], "may_quote_count": 60, "kept_for_unfinished": ["m9"]}
    answers = {"/api/memories?": {"items": [row], "memories": [row], "total": 1}, "/api/projects": [], "/api/tags": [], "/api/unfinished-deletes": {"deletes": []},
               "/api/memories/m1": {**answer, **left}, "__click": True, "__press": ["Delete"], "__yes": 2}
    out = _run("memories.html", answers, tmp_path)
    said = "\n".join(out["texts"])
    assert len(out["confirms"]) == confirms and out["fetched"].count("/api/memories/m1") == 1
    for x in (left["sources_note"], f"memory m2, audit_log, entry e7: changes.{bad}", "59 more", "m9", *(answer[k] for k in ("note",) if k in answer), *(["It is closed."] if "closed" in answer else [])):
        assert x in said, x


# ── A collection that does not exist, and what cannot be read ────────────────

def _creating(env, monkeypatch, made, missing=(), failing=()):  # noqa: F811
    """Collections that do not exist until they are made, or that answer an error; `made` gets what one was made with."""
    main, inner = env["main"], env["main"].qdrant_request

    async def request(method, path, body=None, *a, **k):
        parts = path.split("?")[0].strip("/").split("/")
        if parts[1] in failing:
            return REFUSED
        if method == "PUT" and len(parts) == 2:
            made[parts[1]] = body
            missing.discard(parts[1])
            return {"result": True, "status": "ok"}
        if parts[1] in missing:
            return {"status": {"error": f"Not found: Collection `{parts[1]}` doesn't exist!"}}
        return await inner(method, path, body, *a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)


def test_a_missing_collection_counts_as_empty_and_the_audit_log_is_made(env, monkeypatch):  # noqa: F811
    made, bad, gone = {}, [], set()
    _creating(env, monkeypatch, made, gone)
    names = [c for c in dict.fromkeys([*env["main"].ERASURE_COLLECTIONS, "audit_log", "causal_analysis", "self_assessments", "memory_quarantine", OPEN]) if c != LT]
    for missing in [*([c] for c in names), names]:
        _fill(env)
        made.clear()
        for c in missing:
            env["store"].setdefault(c, {}).clear()
        gone.clear()
        gone.update(missing)
        r = env["delete"]()
        notes = [p for p in env["store"]["audit_log"].values() if p.get("action") == "delete_started"]
        if r.status_code != 200 or _left(env) or not notes or _open_notes(env):
            bad.append(f"{missing[0] if len(missing) == 1 else 'all'}: {r.status_code} {r.json().get("errors")} {_left(env)} notes {len(notes)}")
        if "audit_log" in missing and made.get("audit_log") != {"vectors": {"size": 768, "distance": "Cosine"}}:
            bad.append(f"the audit log was made as {made.get('audit_log')}")
    assert bad == []


def test_any_other_error_of_the_audit_log_stays_an_error_and_makes_nothing(env, monkeypatch):  # noqa: F811
    made = {}
    _creating(env, monkeypatch, made, failing=("audit_log",))
    _fill(env)
    assert env["delete"]().status_code == 500 and "audit_log" not in made


def test_a_repeat_that_finishes_a_delete_is_a_success(env, monkeypatch):  # noqa: F811
    _fill(env)
    again = _refuse(env, monkeypatch, "/causal_analysis/points/payload")
    assert env["delete"]().status_code == 500
    again()
    r = env["delete"]()
    assert (r.status_code, r.json()["status"], r.json()["finished"]) == (200, "ok", True), r.text
    assert "Nothing is left under this id" in r.json()["note"] and _left(env) == []


def test_every_unfinished_delete_is_listed_and_a_list_that_cannot_be_read_says_so(env, monkeypatch):  # noqa: F811
    _fill(env)
    main = env["main"]
    for i in range(1300):
        env["store"]["audit_log"][cid(5000 + i)] = {"action": "delete_started", "started_at": T, "details": {"memory_id": cid(7000 + i)}}
    assert len(asyncio.run(main.api_unfinished_deletes())["deletes"]) == 1300
    for c in ("audit_log", OPEN):
        again = _refuse(env, monkeypatch, f"/{c}/points/scroll")
        assert asyncio.run(main.api_unfinished_deletes()).status_code == 503, c
        again()


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_the_page_says_when_the_list_of_unfinished_deletes_cannot_be_read(tmp_path):
    answers = {"/api/memories?": {"items": [], "memories": [], "total": 0}, "/api/projects": [], "/api/tags": [], "/api/unfinished-deletes": {"__http_status": 503, "error": "x"}}
    assert "could not be read" in " ".join(_run("memories.html", answers, tmp_path)["texts"])


def test_an_edit_between_the_read_and_the_removal_is_searched_for_too(env, monkeypatch):  # noqa: F811
    _fill(env)
    main, inner, s = env["main"], env["main"].qdrant_request, env["store"]
    edit, done = "Quite different: harbour gate, south side, code 4711", []  # shares no phrase with the text that was read

    async def request(method, path, body=None, *a, **k):
        if not done and f"/{LT}/points/delete" in path and X in json.dumps(body):
            done.append(True)
            s[LT][X] = {**s[LT][X], "content": edit, "updated_at": "2026-12-01T00:00:00Z"}
            s[LT][B] = {**s[LT][B], "conflict_reason": f"the other one says {edit}"}
            s["audit_log"][cid(80)] = {"action": "recall", "timestamp": T, "details": {"query": edit}}
        return await inner(method, path, body, *a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)
    r = env["delete"]()
    assert r.status_code == 200 and done and _left(env) == [] and edit not in json.dumps(s), r.text[:300]
