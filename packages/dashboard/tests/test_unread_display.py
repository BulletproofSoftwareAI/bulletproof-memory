"""What a page shows when Qdrant did not answer or a count could not be read (1.1.24).

Never "-1", never 0 for a count that is not known, and never a collection silently
dropped: Explorer and Search say that Qdrant did not answer (the API's 503), a count that
could not be read reads "could not be read", and Search still offers such a collection.
The pages run in the DOM harness (template_dom_harness.mjs); the API parts run in-process.
"""
import shutil

import pytest

import test_template_xss as txss
from test_frame_and_prefix import LISTING, _client, _cookie, _load, _qdrant_answering

DOWN = {"__http_status": 503, "error": "Qdrant did not answer"}


# summary.html writes its table head as one constant string (no data in it).
SUMMARY_HEAD = '<thead><tr><th style="width:160px">When</th><th>Summary</th></tr></thead>'


def _page(tmp_path, template, responses):
    if shutil.which("node") is None:
        pytest.skip("node is not installed")
    out = txss._run(template, responses, tmp_path)
    assert all(s == SUMMARY_HEAD for s in out["html_sinks"]), out["html_sinks"]
    return out["texts"]


def test_explorer_says_qdrant_did_not_answer(tmp_path):
    texts = _page(tmp_path, "explorer.html", {"/api/collections": DOWN})
    assert "Qdrant did not answer" in texts
    assert "none" not in texts
    assert any("could not load its data (HTTP 503)" in t for t in texts)


def test_explorer_shows_an_unread_count_and_total_as_unread(tmp_path):
    texts = _page(tmp_path, "explorer.html", {
        "/api/collections": {"collections": [{"name": "claude_memories", "count": -1}]},
        "/api/collection/": {"total": None, "points": [{"id": "p1", "payload": {"content": "x"}}]},
    })
    assert "claude_memories (count could not be read)" in texts
    assert "Page 1 · total could not be read" in texts
    assert not any("-1" in t or "0 total" in t for t in texts)


def test_explorer_says_so_when_the_rows_get_a_503(tmp_path):
    texts = _page(tmp_path, "explorer.html", {
        "/api/collections": {"collections": [{"name": "claude_memories", "count": 2}]},
        "/api/collection/": DOWN,
    })
    assert "Qdrant did not answer" in texts


def test_explorer_known_total_is_unchanged(tmp_path):
    texts = _page(tmp_path, "explorer.html", {
        "/api/collections": {"collections": [{"name": "claude_memories", "count": 2}]},
        "/api/collection/": {"total": 2, "points": [{"id": "p1", "payload": {"content": "x"}}]},
    })
    assert "claude_memories (2)" in texts and "Page 1 · 2 total" in texts


def test_search_says_the_collections_could_not_be_listed(tmp_path):
    texts = _page(tmp_path, "search.html", {"/health": {"ollama": "ok"}, "/api/collections": DOWN})
    assert ("The collections could not be listed (Qdrant did not answer), "
            "so only the default collection is offered.") in texts


def test_search_offers_a_collection_whose_count_could_not_be_read(tmp_path):
    texts = _page(tmp_path, "search.html", {"/health": {"ollama": "ok"}, "/api/collections": {"collections": [
        {"name": "claude_memories", "label": "Long-Term Memories", "group": "tiers", "count": -1, "vector_size": 768},
        {"name": "episodes", "label": "Episodes", "group": "knowledge", "count": 0, "vector_size": 768},
    ]}})
    assert "Long-Term Memories (count could not be read)" in texts
    assert not any("Episodes" in t for t in texts)  # an empty collection is still not offered


def test_search_shows_who_sees_a_result(tmp_path):
    whose = "Shared by ana with everybody in alpha"
    texts = _page(tmp_path, "search.html", {
        "/health": {"ollama": "ok"}, "/api/collections": {"collections": []}, "__query": "words", "__press_id": "search-btn",
        "/api/search": {"count": 1, "results": [{"id": "p1", "type": "fact", "score": 0.9, "content": "x", "sharing": {"text": whose, "shared": True}}]},
    })
    assert whose in texts


@pytest.mark.parametrize("answered", [True, False])
def test_summary_card_for_a_count_that_could_not_be_read(tmp_path, answered):
    texts = _page(tmp_path, "summary.html", {"__endpoint": "/api/tiers", "/api/tiers": {
        "store_answered": answered,
        "cards": [{"key": "a", "label": "A", "count": -1 if answered else 0, "present": answered}],
        "sections": [],
    }})
    assert "could not be read" in texts
    assert "-1" not in texts and "0" not in texts


def test_summary_cards_for_missing_empty_and_counted(tmp_path):
    texts = _page(tmp_path, "summary.html", {"__endpoint": "/api/governance", "/api/governance": {
        "store_answered": True,
        "cards": [{"key": "a", "label": "A", "count": 0, "present": False},
                  {"key": "b", "label": "B", "count": 3, "present": True},
                  {"key": "c", "label": "C", "count": 0, "present": True}],
        "sections": [],
    }})
    assert {"not in this store", "3", "0"} <= set(texts)


def test_summary_section_title_for_a_count_that_could_not_be_read(tmp_path):
    texts = _page(tmp_path, "summary.html", {"__endpoint": "/api/tiers", "/api/tiers": {
        "store_answered": True,
        "cards": [{"key": "a", "label": "A", "count": -1, "present": True}],
        "sections": [{"key": "a", "label": "A", "count": -1, "recent": [{"payload": {"content": "x"}}]}],
    }})
    assert "A · could not be read" in texts


def test_sessions_card_for_transcripts_that_could_not_be_read(tmp_path):
    texts = _page(tmp_path, "sessions.html", {"/api/sessions": {
        "store_answered": True,
        "cards": [{"key": "tg_sessions", "label": "Telegram Sessions", "count": 0, "present": False}],
        "transcripts": {"available": False, "count": 0, "recent": [], "error": "memory Postgres not connected"},
        "sections": [],
    }})
    assert "not in this store" in texts and "could not be read" in texts
    assert "0" not in texts


@pytest.mark.parametrize("count_answer", [{"status": {"error": "x"}, "http_status": 500},
                                          RuntimeError("count failed")])
def test_explorer_total_is_null_when_the_count_fails(monkeypatch, count_answer):
    main, _ = _load(monkeypatch)
    import routes_extended
    monkeypatch.setitem(routes_extended._deps, "qdrant_request", _qdrant_answering(LISTING, count_answer))
    assert _client(main).get("/api/collection/memories_hot", cookies=_cookie()).json()["total"] is None


def test_explorer_total_when_the_count_is_answered(monkeypatch):
    main, _ = _load(monkeypatch)
    import routes_extended
    monkeypatch.setitem(routes_extended._deps, "qdrant_request",
                        _qdrant_answering(LISTING, {"status": "ok", "result": {"count": 0}}))
    assert _client(main).get("/api/collection/memories_hot", cookies=_cookie()).json()["total"] == 0


def test_explorer_error_clears_the_headers_and_stops_paging(tmp_path):
    texts = _page(tmp_path, "explorer.html", {
        "/api/collections": {"collections": [{"name": "claude_memories", "count": 2}]},
        "/api/collection/": DOWN,
    })
    assert "Qdrant did not answer" in texts
    assert not any("total" in x for x in texts if x.startswith("Page "))


def test_explorer_postgres_table_never_analysed_is_not_estimated_yet(tmp_path):
    texts = _page(tmp_path, "explorer.html", {
        "__kind": "pg", "__target": "memory.episodes",
        "/api/pg2/tables": {"tables": [{"schema": "memory", "table": "episodes", "rows": -1}]},
        "/api/pg2/table/": {"total": 3, "rows": [{"id": 1}]},
    })
    assert "memory.episodes (rows not estimated yet)" in texts
    assert not any("could not be read" in x for x in texts)


@pytest.mark.parametrize("count_answer", [{"status": {"error": "x"}, "http_status": 500}, {"status": "ok", "result": {}}])
def test_memories_total_is_null_when_the_count_is_not_answered(monkeypatch, count_answer):
    main, _ = _load(monkeypatch)

    async def fake(method, path, body=None, timeout=10):
        if path.endswith("/points/count"):
            return count_answer
        if path == "/collections":
            return {"status": "ok", "result": {"collections": [{"name": "claude_memories"}]}}
        return {"status": "ok", "result": {"points": [], "next_page_offset": None}}

    monkeypatch.setattr(main, "qdrant_request", fake)
    d = _client(main).get("/api/memories?sort=type", cookies=_cookie()).json()
    assert d["total"] is None and d["total_pages"] is None and d["has_more"] is False


def test_memories_answers_503_when_qdrant_does_not_answer(monkeypatch):
    main, _ = _load(monkeypatch)

    async def down(method, path, body=None, timeout=10):
        return {"status": {"error": "Qdrant answered HTTP 503"}, "http_status": 503}

    monkeypatch.setattr(main, "qdrant_request", down)
    r = _client(main).get("/api/memories?sort=type", cookies=_cookie())
    assert r.status_code == 503 and r.json() == {"error": "Qdrant did not answer"}


def test_memories_a_bare_404_is_not_a_missing_collection(monkeypatch):
    # A proxy or a wrong path answering 404 is not Qdrant saying the collection is missing.
    main, _ = _load(monkeypatch)

    async def bare404(method, path, body=None, timeout=10):
        if path == "/collections":
            return {"status": {"error": "Qdrant answered HTTP 404"}, "http_status": 404}
        return {"status": {"error": "Qdrant answered HTTP 404"}, "http_status": 404}

    monkeypatch.setattr(main, "qdrant_request", bare404)
    r = _client(main).get("/api/memories?sort=type", cookies=_cookie())
    assert r.status_code == 503 and r.json() == {"error": "Qdrant did not answer"}


def test_memories_missing_collection_is_zero(monkeypatch):
    main, _ = _load(monkeypatch)

    async def missing(method, path, body=None, timeout=10):
        return {"status": {"error": "Not found: Collection"}, "http_status": 404}

    monkeypatch.setattr(main, "qdrant_request", missing)
    d = _client(main).get("/api/memories?sort=type", cookies=_cookie()).json()
    assert d["total"] == 0 and d["memories"] == []


def test_memories_page_says_qdrant_did_not_answer(tmp_path):
    texts = _page(tmp_path, "memories.html", {
        "/api/projects": {"projects": []}, "/api/tags": {"tags": []},
        "/api/memories": {"__http_status": 503, "error": "Qdrant did not answer"},
    })
    assert "Qdrant did not answer: nothing here says the store is empty." in texts
    assert "count could not be read" in texts


def test_memories_total_when_the_count_is_answered(monkeypatch):
    main, _ = _load(monkeypatch)

    async def fake(method, path, body=None, timeout=10):
        if path.endswith("/points/count"):
            return {"status": "ok", "result": {"count": 51}}
        return {"status": "ok", "result": {"points": [], "next_page_offset": None}}

    monkeypatch.setattr(main, "qdrant_request", fake)
    d = _client(main).get("/api/memories?sort=type", cookies=_cookie()).json()
    assert d["total"] == 51 and d["total_pages"] == 3


def test_memories_page_says_the_count_could_not_be_read(tmp_path):
    texts = _page(tmp_path, "memories.html", {
        "/api/projects": {"projects": []}, "/api/tags": {"tags": []},
        "/api/memories": {"total": None, "page": 1, "total_pages": None, "has_more": True, "memories": [
            {"id": "00000000-0000-4000-8000-000000000001", "content": "m", "full_content": "m", "type": "fact",
             "project": "p", "tags": [], "created_at": "2026-11-23T00:00:00Z"}]},
    })
    assert "count could not be read" in texts and "Page 1" in texts and "Next" in texts
    assert not any(x.startswith("null") or x == "Page 1 of null" for x in texts)
