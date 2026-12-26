"""The dashboard's audit entries say what was done to which memory, without the memory's text: no words in the entry and
none in what is embedded. Entries of earlier versions are still read, and still lose their text in a delete."""
import asyncio
import json

import pytest

from test_delete_erasure import X, env  # noqa: F401  (fixture)

LT, LOG = "claude_memories", "audit_log"
MARK = "zanzibar-lantern"
OLD = {"content": f"The code word is {MARK} for the harbour gate", "tags": [f"tag {MARK}"], "project": "alpha", "type": "fact"}
NEW = {"content": f"The new word is {MARK} two for the harbour gate", "tags": [MARK], "project": "beta"}


@pytest.fixture
def embedded(env, monkeypatch):  # noqa: F811
    seen, real = [], env["main"].embed_text

    async def embed(text, *a, **k):
        seen.append(text)
        return await real(text, *a, **k)
    monkeypatch.setattr(env["main"], "embed_text", embed)
    return seen


def _entries(env):  # noqa: F811
    return list(env["store"][LOG].values())


@pytest.mark.parametrize("action", ["edit", "confirm", "release", "delete"])
def test_an_entry_holds_no_words_of_the_memory(env, embedded, action):  # noqa: F811
    assert asyncio.run(env["main"]._log_audit(action, X, LT, OLD, NEW, {"outcome": "complete", "copies": 1}))
    (entry,) = _entries(env)
    assert MARK not in json.dumps(entry)
    assert embedded == [f"dashboard_{action}"]
    assert entry["content_free"] is True
    assert (entry["action"], entry["details"]["memory_id"], entry["details"]["collection"]) == (f"dashboard_{action}", X, LT)
    assert (entry["details"]["outcome"], entry["details"]["copies"]) == ("complete", 1)


def test_an_edit_entry_shows_labels_and_that_the_text_changed(env):  # noqa: F811
    asyncio.run(env["main"]._log_audit("edit", X, LT, OLD, NEW))
    changes = _entries(env)[0]["details"]["changes"]
    assert changes["project"] == {"from": "alpha", "to": "beta"}
    assert all(v.startswith("hmac-sha256:") for v in changes["content"].values())
    assert changes["content"]["from"] != changes["content"]["to"]


def test_a_label_field_that_holds_a_sentence_is_no_label(env):  # noqa: F811
    asyncio.run(env["main"]._log_audit("edit", X, LT, OLD, {"project": f"see the {MARK} note"}))
    assert MARK not in json.dumps(_entries(env))


def test_the_fingerprint_is_made_with_the_key_as_on_the_server(env, monkeypatch):  # noqa: F811
    import hashlib
    import hmac
    import audit_text
    monkeypatch.setattr(audit_text.secret_files, "value", lambda name, *a: "k" * 40 if name == "BPM_AUDIT_KEY" else None)
    assert audit_text.fingerprint(MARK) == "hmac-sha256:" + hmac.new(b"k" * 40, MARK.encode(), hashlib.sha256).hexdigest()
    assert audit_text.fingerprint(audit_text.fingerprint(MARK)) == audit_text.fingerprint(MARK)


def test_a_delete_leaves_a_new_entry_as_it_is_and_still_cleans_an_old_one(env):  # noqa: F811
    env["store"][LT][X] = dict(OLD)
    asyncio.run(env["main"]._log_audit("edit", X, LT, {**OLD, "content": "before"}, OLD))
    (new_id,) = env["store"][LOG]
    before = json.loads(json.dumps(env["store"][LOG][new_id]["details"]))
    old_id = "0d0d0d0d-0000-4000-8000-00000000000d"
    env["store"][LOG][old_id] = {"action": "dashboard_confirm", "timestamp": "2026-01-01T00:00:00Z",
                                 "details": {"memory_id": X, "collection": LT, "content_preview": OLD["content"]}}
    asyncio.run(env["main"].api_delete_memory(X))
    assert env["store"][LOG][new_id]["details"] == before
    assert MARK not in json.dumps(env["store"][LOG][old_id])


def test_a_delete_says_that_it_could_not_look_for_a_wording_it_has_only_a_fingerprint_of(env):  # noqa: F811
    env["store"][LT][X] = dict(OLD)
    asyncio.run(env["main"]._log_audit("edit", X, LT, {**OLD, "content": "before"}, OLD))
    env["store"]["earlier_wordings"].clear()  # as after an edit by an earlier version
    r = env["delete"](X).json()
    assert r["earlier_wording_not_checked"] == [X] and "before an edit in the dashboard" in r["sources_note"], r
