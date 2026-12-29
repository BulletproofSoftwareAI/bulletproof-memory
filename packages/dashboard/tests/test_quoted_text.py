"""The preview an earlier version stored on a memory that replaced another one goes with that one (main.py _strip_previews)."""
import json
import pathlib
import re

import pytest

from test_edit_and_copies import HOT, LT, OLD, X, cid, env  # noqa: F401

S, B = cid(70), cid(71)
T = "2026-01-01T00:00:00Z"


def _successor(env, coll):  # noqa: F811
    env["store"][coll][S] = {"content": "the newer one", "supersedes": [X, B], "previously": [
        {"id": X.upper(), "preview": OLD, "superseded_at": T}, {"id": B, "preview": "another preview", "superseded_at": T}]}


def test_every_copy_loses_the_preview_of_the_deleted_one_and_only_that(env):  # noqa: F811
    for c in (LT, HOT):
        _successor(env, c)
    r = env["delete"]()
    assert r.status_code == 200 and r.json()["previews_stripped"] == 2, r.text
    for c in (LT, HOT):
        assert env["store"][c][S] == {"content": "the newer one", "supersedes": [X, B], "previously": [
            {"id": X.upper(), "superseded_at": T}, {"id": B, "preview": "another preview", "superseded_at": T}]}
    assert OLD not in json.dumps(env["store"])


def test_an_entry_that_is_added_meanwhile_stays(env, monkeypatch):  # noqa: F811
    _successor(env, LT)
    main, inner, new = env["main"], env["main"].qdrant_request, {"id": cid(72), "superseded_at": T}

    async def request(method, path, body=None, *a, **k):
        held = env["store"][LT][S]["previously"]
        if "/points/payload" in path and "previously" in (body or {}).get("payload", {}) and new not in held:
            env["store"][LT][S]["previously"] = [*held, new]
        return await inner(method, path, body, *a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)
    assert env["delete"]().status_code == 200
    assert env["store"][LT][S]["previously"][2] == new and "preview" not in env["store"][LT][S]["previously"][0]


def test_the_preview_another_delete_takes_out_meanwhile_does_not_come_back(env, monkeypatch):  # noqa: F811
    _successor(env, LT)
    main, inner = env["main"], env["main"].qdrant_request

    async def request(method, path, body=None, *a, **k):
        if "/points/payload" in path and "previously" in (body or {}).get("payload", {}):
            env["store"][LT][S]["previously"][1].pop("preview", None)
        return await inner(method, path, body, *a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)
    assert env["delete"]().status_code == 200
    assert not any("preview" in e for e in env["store"][LT][S]["previously"])


@pytest.mark.parametrize("how", ["refused", "changes every time"])
def test_a_preview_that_cannot_be_taken_out_makes_the_delete_incomplete(env, monkeypatch, how):  # noqa: F811
    _successor(env, LT)
    main, inner = env["main"], env["main"].qdrant_request

    async def request(method, path, body=None, *a, **k):
        if "/points/payload" in path and "previously" in (body or {}).get("payload", {}):
            if how == "refused":
                return {"status": {"error": "Service internal error"}}
            env["store"][LT][S]["content"] += "."
        return await inner(method, path, body, *a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)
    r = env["delete"]()
    assert r.status_code == 500 and any(e["id"] == S for e in r.json()["errors"]), r.text


C, G = cid(80), cid(81)


def _analysis():
    return {"id": C, "decision_point": "a door", "memories_in_context": [], "memories_available_not_recalled": [
        {"id": X.upper(), "content": OLD, "relevance_score": 0.9}, {"id": B, "content": "another", "relevance_score": 0.8}],
        "divergence_assessment": f"it said {OLD}", "counterfactual_outcome": "so"}


def _assessment(pattern, mitigation="Review trajectory for details"):
    return {"task_type": "t", "error_patterns": [{"pattern": pattern, "mitigation": mitigation, "frequency": 1, "last_occurred": T},
                                                 {"pattern": "somebody else's error that is long", "mitigation": "m", "frequency": 2, "last_occurred": T}]}


def test_the_records_of_the_tools_lose_the_texts_of_the_deleted_one(env):  # noqa: F811
    from main import _payload_text  # the texts of the memory as the delete reads them
    held = env["store"][LT][X]
    held.update(content=OLD, resolution="empty the cache by hand first")
    assert OLD == _payload_text(X, held)["content"] and len(OLD) >= 20
    env["store"]["causal_analysis"] = {C: _analysis()}
    env["store"]["self_assessments"] = {G: _assessment(OLD[:100].lower(), "empty the cache by hand first")}
    r = env["delete"]()
    assert r.status_code == 200 and r.json()["tool_records_stripped"] == 2, r.text
    p = env["store"]["causal_analysis"][C]
    assert p["memories_available_not_recalled"] == [{"id": X.upper(), "relevance_score": 0.9}, {"id": B, "content": "another", "relevance_score": 0.8}]
    assert env["store"]["self_assessments"][G]["error_patterns"] == [{"frequency": 1, "last_occurred": T}, _assessment("")["error_patterns"][1]]
    assert OLD.lower() not in json.dumps(env["store"]).lower() and "empty the cache" not in json.dumps(env["store"])


def test_a_tool_record_that_names_the_point_beside_another_id_loses_the_text(env):  # noqa: F811
    env["store"][LT][X].update(content=OLD)
    env["store"]["causal_analysis"] = {C: {**_analysis(), "memories_available_not_recalled": [{"id": "note-7", "point": X, "content": OLD}]}}
    r = env["delete"]()
    assert r.status_code == 200 and r.json()["tool_records_stripped"] == 1, r.text
    assert OLD not in json.dumps(env["store"])


def test_a_short_text_that_is_the_same_is_left_and_its_record_named(env):  # noqa: F811
    env["store"][LT][X]["resolution"] = "timeout"
    env["store"]["self_assessments"] = {G: _assessment("timeout")}
    r = env["delete"]()
    assert r.status_code == 200 and r.json()["self_assessments_to_check"] == [G], r.text
    assert env["store"]["self_assessments"][G] == _assessment("timeout")


def test_a_tool_record_that_cannot_be_written_makes_the_delete_incomplete(env, monkeypatch):  # noqa: F811
    env["store"]["causal_analysis"] = {C: _analysis()}
    main, inner = env["main"], env["main"].qdrant_request

    async def request(method, path, body=None, *a, **k):
        if "causal_analysis/points/payload" in path:
            return {"status": {"error": "Service internal error"}}
        return await inner(method, path, body, *a, **k)
    monkeypatch.setattr(main, "qdrant_request", request)
    r = env["delete"]()
    assert r.status_code == 500 and any(e["collection"] == "causal_analysis" for e in r.json()["errors"]), r.text


def test_both_sides_say_the_same_in_place_of_a_removed_text(env):  # noqa: F811
    import pathlib
    src = (pathlib.Path(__file__).parents[2] / "mcp-server/src/erasure.ts").read_text()
    assert f'REMOVED_TEXT = "{env["main"]._REMOVED_TEXT}"' in src and f'MIN_SAME_TEXT = {env["main"]._MIN_SAME_TEXT};' in src


def test_the_verification_notes_of_another_memory_lose_only_the_quote(env):  # noqa: F811
    for c in (LT, HOT):
        env["store"][c][S] = {"content": "the newer one", "verification_history": [
            {"date": T, "notes": f"checked against: {OLD}"}, {"date": T, "notes": "looked myself"}, {"date": T, "notes": None}]}
    r = env["delete"]()
    assert r.status_code == 200, r.text
    assert OLD not in json.dumps(env["store"])
    for c in (LT, HOT):
        held = env["store"][c][S]["verification_history"]
        assert held[0]["date"] == T and held[0]["notes"].startswith("sha256:")
        assert held[1:] == [{"date": T, "notes": "looked myself"}, {"date": T, "notes": None}]


def test_a_note_kept_on_another_memory_loses_the_quote_and_the_fields_are_the_same_on_both_sides(env):  # noqa: F811
    fields = env["main"]._NOTE_FIELDS
    src = (pathlib.Path(__file__).parents[2] / "mcp-server/src/erasure.ts").read_text()
    assert re.findall(r'"([a-z_]+)"', re.search(r"NOTE_FIELDS = \[(.*?)\]", src, re.S)[1]) == list(fields)
    for i, f in enumerate(fields):
        env["store"][LT][cid(90 + i)] = {"content": f"memory number {i}", f: f"because {OLD}", "other_field": "stays"}
    r = env["delete"]()
    assert r.status_code == 200 and OLD not in json.dumps(env["store"]), r.text
    for i, f in enumerate(fields):
        held = env["store"][LT][cid(90 + i)]
        assert held.pop(f).startswith("sha256:") and held == {"content": f"memory number {i}", "other_field": "stays"}
