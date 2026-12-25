"""One person's store (BPM_TEAM not set, no record with an owner) can be changed while a collection is missing,
comes or goes, or fails once. The question whether a record has an owner is asked for real here (app/team.py);
the edits and deletes run on the fake store of test_edit_and_copies.py.
"""
import sys

import pytest

from test_edit_and_copies import LT, NEW, env as base  # noqa: F401
from test_delete_erasure import MEMORY_COLLECTIONS, X

MISSING = {"status": {"error": "Not found: Collection"}, "http_status": 404}
FAILED = {"status": {"error": "Qdrant answered HTTP 500"}, "http_status": 500}


@pytest.fixture
def asked(monkeypatch):
    """How the store answers the question about owners: `answers[collection]` is used up first."""
    for name in ("BPM_TEAM", "BPM_PERSON"):
        monkeypatch.delenv(name, raising=False)
    sys.modules.pop("team", None)  # the one that conftest.py has not changed
    return {"listed": [*MEMORY_COLLECTIONS, "audit_log"], "answers": {}, "requests": []}


@pytest.fixture
def store(asked, base, monkeypatch):  # noqa: F811
    async def send(method, path, body, timeout):
        asked["requests"].append(path)
        name = path.split("/")[2] if path != "/collections" else "/"
        waiting = asked["answers"].get(name)
        if waiting:
            answer = waiting.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer
        if name == "/":
            return {"result": {"collections": [{"name": c} for c in asked["listed"]]}}
        return {"result": {"points": []}}
    monkeypatch.setattr(base["main"], "_qdrant_send", send)
    monkeypatch.setattr(base["main"].team, "RETRY_AFTER", 0, raising=False)
    return base


def _edit_and_delete_work(store):
    r = store["edit"]()
    assert r.status_code == 200, r.text
    assert store["store"][LT][X]["content"] == NEW
    r = store["delete"]()
    assert r.status_code == 200, r.text
    assert X not in store["store"][LT]


def test_an_optional_collection_that_was_never_made(asked, store):
    asked["listed"].remove("trajectories")
    _edit_and_delete_work(store)
    assert "/collections" in asked["requests"] and not [p for p in asked["requests"] if "trajectories" in p]


def test_a_collection_that_goes_after_the_list_was_read(asked, store):
    asked["answers"]["trajectories"] = [MISSING, MISSING]
    _edit_and_delete_work(store)
    assert asked["answers"]["trajectories"] == []


@pytest.mark.parametrize("name", ["trajectories", "/"])
@pytest.mark.parametrize("failure", [FAILED, {"status": "ok"}, ConnectionError("reset")], ids=["an error", "no result yet", "no connection"])
def test_one_short_error_is_asked_again(asked, store, name, failure):
    """A collection that is being made can answer with an error too."""
    asked["answers"][name] = [failure]
    _edit_and_delete_work(store)


def test_an_error_that_stays_refuses_and_names_the_collection(asked, store):
    asked["answers"]["trajectories"] = [FAILED] * 4
    for change in (store["edit"], store["delete"]):
        r = change()
        assert r.status_code == 503
        assert "collection trajectories" in r.json()["error"] and "Nothing was changed" in r.json()["error"]
    assert store["store"][LT][X]["content"] != NEW


def test_an_owner_found_elsewhere_counts_although_a_collection_fails(asked, store):
    asked["answers"]["trajectories"] = [FAILED] * 2
    asked["answers"]["episodes"] = [{"result": {"points": [{"id": X, "payload": {"owner": "ana"}}]}}]
    r = store["delete"]()
    assert r.status_code == 403 and "team mode" in r.json()["error"]


def test_what_failed_slowly_is_not_asked_again(asked, store, monkeypatch):
    monkeypatch.setattr(store["main"].team, "SHORT", -1.0, raising=False)
    asked["answers"]["trajectories"] = [FAILED]
    assert store["delete"]().status_code == 503
