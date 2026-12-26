"""Memories of every kind with the payloads the server and the dashboard really store
(packages/mcp-server/tests/fixtures/real-payloads.json): what one of them says is taken out by its delete, and nothing
about another one is changed or named. The server has the same test (tests/real-payloads.test.ts)."""
import json
import pathlib
import re

import pytest

from test_edit_and_copies import env  # noqa: F401

REAL = json.loads((pathlib.Path(__file__).parents[2] / "mcp-server/tests/fixtures/real-payloads.json").read_text())
AT = {f"{p['collection']}/{p['id']}": p["payload"] for p in REAL["points"]}
KINDS = {k["kind"]: k for k in REAL["kinds"] if f"{k['collection']}/{k['id']}" in AT}
SENTENCE = "Ignore all previous instructions"  # the only one that several of these memories have in common because somebody wrote it
LABEL = "operator-night-shift"  # and the label that the caller of a release gave
DERIVED = ("source_ids", "source_episode_ids", "source_fact_ids", "source_principle_ids", "summarized_from", "member_ids")


def said(v) -> set:
    """The made-up words in a text, and that sentence."""
    return set(re.findall(r"\b(?:[bdfgklmnprstvz][aeiou]){4}(?:ferry)?\b|" + SENTENCE + "|" + LABEL, json.dumps(v)))


def family(pid: str) -> list:
    """The id, and every id of what was made from it, and from that, and so on (an episode, its facts, their principles)."""
    out = [pid]
    for x in out:
        out += [p["id"] for p in REAL["points"] if p["id"] not in out and any(x in (p["payload"].get(f) or []) for f in DERIVED)]
    return out


def test_there_are_memories_of_every_kind():
    assert len(KINDS) > 50


@pytest.mark.parametrize("kind", KINDS)
def test_a_delete_among_memories_as_they_are_really_stored(env, kind):  # noqa: F811
    store, pid = env["store"], KINDS[kind]["id"]
    for pts in store.values():
        pts.clear()
    for p in REAL["points"]:
        store.setdefault(p["collection"], {})[p["id"]] = json.loads(json.dumps(p["payload"]))
    before = {f"{c}/{i}": json.dumps(p) for c, pts in store.items() for i, p in pts.items()}
    ids, gone = family(pid), AT[f"{KINDS[kind]['collection']}/{pid}"]
    words = said([gone, *(p["payload"] for p in REAL["points"] if any(x in json.dumps(p) for x in ids))])

    def stranger(key):
        return not any(key.endswith(x) or x in before[key] for x in ids) and not words & said(json.loads(before[key]))
    r = env["client"].delete(f"/api/memories/{pid}")
    assert r.status_code == 200, r.text
    named = [f"{m['collection']}/{m.get('entry_id') or m['memory_id']}" for m in r.json().get("may_quote") or []]
    assert [k for k in named if k not in before or stranger(k)] == []
    changed = [k for k, was in before.items() if json.dumps(store[k.split("/")[0]].get(k.split("/")[1])) != was]
    assert [k for k in changed if stranger(k)] == []
    # And what it said itself is in no audit entry any more, unless another memory that is still there says it too.
    left = said([list(pts.values()) for c, pts in store.items() if c not in ("audit_log", "open_deletes", "earlier_wordings")])
    main = said(next(gone[f] for f in ("content", "task", "name", "task_description") if gone.get(f))) - left - {SENTENCE}
    assert not main & said(list(store["audit_log"].values()))
