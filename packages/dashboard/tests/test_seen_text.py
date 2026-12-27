"""Edit, confirm and release name the text the operator had on screen (content_sha256):
409 when the memory has another text by now, or when the field is missing."""
import hashlib
import json
import shutil

import pytest

from test_edit_and_copies import HOT, LT, NEW, OLD, X, env  # noqa: F401
from test_template_xss import _run

LATER = "somebody saved this after the page was loaded"
ACTIONS = ["edit", "confirm", "release"]


def sha(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


@pytest.fixture
def send(env):  # noqa: F811
    client = env["client"]

    def go(action, seen=None, **fields):
        body = {**fields, **({} if seen is None else {"content_sha256": seen})}
        if action == "edit":
            return client.put(f"/api/memories/{X}", json={"tags": ["a"], **body})
        return client.post(f"/api/memories/{X}/{action}", json=body)
    return go


def _hold(env, action):  # noqa: F811
    if action == "release":
        for c in (LT, HOT):
            env["store"][c][X]["quarantine_status"] = "quarantined"


@pytest.mark.parametrize("action", ACTIONS)
def test_a_text_that_changed_since_the_page_was_loaded_is_a_409(env, send, action):  # noqa: F811
    _hold(env, action)
    for c in (LT, HOT):
        env["store"][c][X]["content"] = LATER
    before = json.dumps(env["store"])
    r = send(action, sha(OLD), **({"content": OLD, "tags": ["a"]} if action == "edit" else {}))
    assert r.status_code == 409 and "another text" in r.json()["error"], r.text
    assert json.dumps(env["store"]) == before


@pytest.mark.parametrize("seen", [None, "", 7])
@pytest.mark.parametrize("action", ACTIONS)
def test_a_request_that_does_not_name_the_text_is_a_409(env, send, action, seen):  # noqa: F811
    _hold(env, action)
    before = json.dumps(env["store"])
    r = send(action, seen)
    assert r.status_code == 409 and "content_sha256" in r.json()["error"], r.text
    assert json.dumps(env["store"]) == before


@pytest.mark.parametrize("action", ACTIONS)
def test_the_text_on_screen_is_accepted(env, send, action):  # noqa: F811
    _hold(env, action)
    r = send(action, sha(OLD), **({"content": NEW} if action == "edit" else {}))
    assert r.status_code == 200, r.text


@pytest.mark.parametrize("action", ["confirm", "release"])
def test_a_decision_covers_the_copy_that_was_on_screen(env, send, action):  # noqa: F811
    _hold(env, action)
    env["store"][LT][X]["content"] = LATER  # the first copy has another text than the one that was looked at
    r = send(action, sha(OLD))
    assert r.status_code == 200 and LT in r.json()["note"], r.text
    key = {"confirm": "can_use_as_instruction", "release": "released_by"}[action]
    assert [bool(env["store"][c][X].get(key)) for c in (LT, HOT)] == [False, True]


@pytest.mark.parametrize("action", ["confirm", "release"])
def test_a_decision_the_store_refuses_is_not_called_changed(env, send, action):  # noqa: F811
    _hold(env, action)
    env["state"]["error"] = lambda method, coll, rest: rest == ["points", "payload"]
    r = send(action, sha(OLD))
    assert r.status_code == 502 and "refused the decision; 0 of 2" in r.json()["error"], r.text


def test_the_memory_list_gives_the_fingerprint_of_the_whole_text(env, monkeypatch):  # noqa: F811
    long = "word " * 100

    async def scroll(*_a, **_k):
        return [{"id": X, "payload": {"content": long}}], None

    async def count(*_a, **_k):
        return {"result": {"count": 1}}
    monkeypatch.setattr(env["main"], "scroll_points", scroll)
    monkeypatch.setattr(env["main"], "qdrant_request", count)
    rows = env["client"].get("/api/memories?sort=type").json()["memories"]
    assert [(m["full_content"], m["content_sha256"]) for m in rows] == [(long, sha(long))]


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
@pytest.mark.parametrize("held, press, path", [(True, ["Release"], "/release"), (False, ["Confirm as guidance"], "/confirm"), (False, ["Edit", "Save"], "")])
def test_the_page_sends_the_fingerprint_it_was_given(tmp_path, held, press, path):
    row = {"id": "m1", "content": "text", "tags": [], "type": "fact", "content_sha256": "the-digest", "quarantine_status": "quarantined" if held else None}
    answers = {"__click": True, "__press": press, "/api/memories?": {"memories": [row], "total": 1, "page": 1, "pages": 1, "total_pages": 1},
               "/api/": {}, f"/api/memories/m1{path}": {"status": "ok"}}
    sent = [json.loads(s["body"]) for s in _run("memories.html", answers, tmp_path)["sent"] if s["url"].endswith(f"/api/memories/m1{path}")]
    assert [b.get("content_sha256") for b in sent] == ["the-digest"]


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
@pytest.mark.parametrize("team, answer, bodies", [
    (True, {"status": "ok"}, ["the-digest"]),
    (True, {"__http_status": 500, "error": "Not begun", "not_started": True}, ["the-digest", "the-digest"]),
    (True, {"__http_status": 500, "error": "Not finished", "search_unfinished": True}, ["the-digest"]),  # a part of it is gone: the repeat finishes it
    (False, {"status": "ok"}, []),  # one person: as before
])
def test_a_delete_in_a_team_sends_the_fingerprint_until_it_has_begun(tmp_path, team, answer, bodies):
    row = {"id": "m1", "content": "text", "tags": [], "type": "fact", "content_sha256": "the-digest", **({"sharing": {"text": "Private: only you", "mine": True, "shared": False}} if team else {})}
    answers = {"__click": True, "__press": ["Delete"], "__yes": 2, "/api/memories?": {"memories": [row], "total": 1, "page": 1, "pages": 1, "total_pages": 1},
               "/api/": {}, "/api/unfinished-deletes": {"deletes": []}, "/api/memories/m1": answer}
    out = _run("memories.html", answers, tmp_path)
    assert [json.loads(s["body"])["content_sha256"] for s in out["sent"] if s["url"].endswith("/api/memories/m1")] == bodies
    assert out["fetched"].count("/api/memories/m1") == (2 if "error" in answer else 1)


def _answers_an_error(env, applied, readable=True):  # noqa: F811
    """Every change of a payload is answered with an error; `applied`: it was made all the same."""
    main, inner, state = env["main"], env["main"].qdrant_request, {"failed": False}

    async def request(method, path, body=None, *a, **k):
        if path.split("?")[0].endswith("/points/payload"):
            if applied:
                await inner(method, path, body, *a, **k)
            state["failed"] = True
            return {"status": {"error": "Service internal error"}}
        if state["failed"] and not readable and method == "POST" and path.endswith("/points"):
            return {"status": {"error": "Service internal error"}}
        return await inner(method, path, body, *a, **k)
    main.qdrant_request = request


def _entries(env, action):  # noqa: F811
    return [p["details"].get("outcome") for p in env["store"]["audit_log"].values() if p["action"] == f"dashboard_{action}"]


@pytest.mark.parametrize("action", ACTIONS)
def test_a_change_that_was_made_in_spite_of_an_error_answer_is_reported_and_audited(env, send, action):  # noqa: F811
    _hold(env, action)
    _answers_an_error(env, applied=True)
    r = send(action, sha(OLD), **({"content": NEW} if action == "edit" else {}))
    assert r.status_code == 200, r.text
    assert len(_entries(env, action)) == 1


@pytest.mark.parametrize("action", ACTIONS)
def test_a_change_that_was_not_made_is_refused_and_not_audited(env, send, action):  # noqa: F811
    _hold(env, action)
    _answers_an_error(env, applied=False)
    r = send(action, sha(OLD), **({"content": NEW} if action == "edit" else {}))
    assert r.status_code == 502, r.text
    assert _entries(env, action) == []


@pytest.mark.parametrize("action", ACTIONS)
def test_a_change_that_cannot_be_read_back_after_an_error_is_audited_as_unknown(env, send, action):  # noqa: F811
    _hold(env, action)
    _answers_an_error(env, applied=True, readable=False)
    r = send(action, sha(OLD), **({"content": NEW} if action == "edit" else {}))
    assert r.status_code in (502, 503) and "could not be read back" in r.json()["error"], r.text
    assert _entries(env, action) == ["unknown"]


def test_a_memory_that_has_its_text_in_another_field_is_protected_too(env, send):  # noqa: F811
    env["store"][LT][X] = {"text": LATER, "type": "fact"}
    env["store"][HOT].clear()
    assert send("confirm", sha(OLD)).status_code == 409
    assert send("confirm", sha(LATER).upper()).status_code == 200


@pytest.mark.parametrize("gone, code", [(True, 404), (False, 502)])
def test_an_edit_of_a_memory_that_is_gone_or_unreadable_says_so(env, send, gone, code):  # noqa: F811
    if gone:
        async def request(*_a, **_k):
            return {"status": {"error": "Not found: Point with id does not exist!"}}
    else:
        async def request(*_a, **_k):
            return {"status": {"error": "Service internal error"}}
    env["main"].qdrant_request = request
    r = send("edit", sha(OLD))
    assert r.status_code == code and "another text" not in r.json()["error"], r.text
