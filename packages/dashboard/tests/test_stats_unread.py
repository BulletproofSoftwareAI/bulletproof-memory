"""/api/stats never turns a number it could not read into 0 (1.1.25).

A count Qdrant did not answer is null and named in "unread"; a collection Qdrant listed
without it is absent from "counts" ("not in this store"); with no listing at all,
"collections_answered" is false. An answer that could not read something is cached for 10 s,
a full one for 60 s.
The Dashboard and Analytics pages show "could not be read" and the unread line.
"""
import shutil

import pytest

import test_template_xss as txss
from test_frame_and_prefix import _client, _cookie, _load

LISTING = {"status": "ok", "result": {"collections": [
    {"name": "claude_memories"}, {"name": "memories_hot"}, {"name": "memory_links"}]}}


def _qdrant(listing=LISTING, count=7, scroll_ok=True):
    async def fake(method, path, body=None, timeout=10):
        if path == "/collections":
            return listing
        if path.endswith("/points/count"):
            if count is None:
                return {"status": {"error": "Qdrant answered HTTP 500"}, "http_status": 500}
            return {"status": "ok", "result": {"count": count}}
        if path.endswith("/points/scroll"):
            if not scroll_ok:
                return {"status": {"error": "Qdrant answered HTTP 500"}, "http_status": 500}
            return {"status": "ok", "result": {"points": [{"id": 1, "payload": {"project": "p", "conflict_status": "conflict"}}],
                                               "next_page_offset": None}}
        return {"status": "ok", "result": {"config": {"params": {"vectors": {"size": 768}}}}}
    return fake


class _Conn:
    async def fetchval(self, sql):
        return 0


class _Pool:
    def acquire(self):
        class _Ctx:
            async def __aenter__(self):
                return _Conn()

            async def __aexit__(self, *a):
                return False
        return _Ctx()


def _with_config_and_pool(monkeypatch, main):
    import os

    import yaml

    with open(os.path.join(os.path.dirname(__file__), "..", "config.yaml")) as f:
        monkeypatch.setattr(main, "config", yaml.safe_load(f))

    async def pool():
        return _Pool()

    monkeypatch.setattr(main, "ensure_mempg_pool", pool)


def _stats(monkeypatch, fake):
    main, _ = _load(monkeypatch)
    _with_config_and_pool(monkeypatch, main)
    monkeypatch.setattr(main, "qdrant_request", fake)
    main._stats_cache["data"] = None
    d = _client(main).get("/api/stats", cookies=_cookie()).json()
    return main, d


def test_everything_read(monkeypatch):
    main, d = _stats(monkeypatch, _qdrant())
    assert d["unread"] == [] and d["collections_answered"] is True
    assert d["counts"]["long_term"] == 7 and d["conflict_count"] == 1
    assert d["tier_counts"]["hot"] == 7
    assert main._stats_cache["data"] is not None and main._stats_cache["ttl"] == 60


def test_a_collection_qdrant_did_not_list_is_absent_and_a_missing_tier_is_zero(monkeypatch):
    _, d = _stats(monkeypatch, _qdrant())
    assert "learnings" not in d["counts"]          # listed without it: not in this store
    assert d["tier_counts"]["warm"] == 0            # a tier collection that does not exist holds 0
    assert d["corpora"]["obsidian_docs"] == 0


def test_qdrant_down_gives_nulls_never_zeros(monkeypatch):
    main, d = _stats(monkeypatch, _qdrant(listing={"status": {"error": "x"}, "http_status": 503}, count=None,
                                          scroll_ok=False))
    assert d["collections_answered"] is False
    assert all(v is None for v in d["counts"].values()) and d["counts"]
    assert all(v is None for v in d["tier_counts"].values())
    assert all(v is None for v in d["type_breakdown"].values())
    assert all(v is None for v in d["sensitivity"].values())
    assert d["conflict_count"] is None and d["meta_count"] is None and d["stale_count"] is None
    assert d["hot_count"] is None
    assert "the collection list" in d["unread"] and any("memories" in u for u in d["unread"])
    assert main._stats_cache["ttl"] == 10, "an answer with unread numbers is kept 10 s only"


def test_a_failed_count_is_null_and_named(monkeypatch):
    _, d = _stats(monkeypatch, _qdrant(count=None))
    assert d["counts"]["long_term"] is None
    assert any(u.startswith("the counts of ") and "claude_memories" in u for u in d["unread"])
    assert "the type breakdown" in d["unread"] and "the tier counts" in d["unread"]


def test_a_failed_scroll_is_named_and_its_numbers_are_null(monkeypatch):
    _, d = _stats(monkeypatch, _qdrant(scroll_ok=False))
    assert d["conflict_count"] is None and d["top_projects"] == [] and d["timeline"] == []
    assert any(u.startswith("the memories") for u in d["unread"])


def test_postgres_down_names_the_pipeline(monkeypatch):
    main, _ = _load(monkeypatch)
    _with_config_and_pool(monkeypatch, main)
    monkeypatch.setattr(main, "qdrant_request", _qdrant())

    async def no_pool():
        return None

    monkeypatch.setattr(main, "ensure_mempg_pool", no_pool)
    main._stats_cache["data"] = None
    d = _client(main).get("/api/stats", cookies=_cookie()).json()
    assert d["pipeline"] == {"unprocessed": None, "processed": None}
    assert "the transcript pipeline" in d["unread"]


def _page(tmp_path, template, stats):
    if shutil.which("node") is None:
        pytest.skip("node is not installed")
    out = txss._run(template, {"/health": {"qdrant": "ok", "ollama": "ok", "decisions_db": "ok", "n8n": "ok"},
                               "/api/stats": stats, "/api/graph-data": {"count": 0, "nodes": []},
                               "/api/recent": {"memories": []}}, tmp_path)
    return out["texts"]


DOWN = {"counts": {"long_term": None}, "meta_count": None, "hot_count": None, "stale_count": None,
        "pipeline": {"unprocessed": None, "processed": None}, "collections_answered": False,
        "unread": ["the collection list", "the memories (projects)"], "timeline": [], "top_projects": [],
        "top_accessed": []}


def test_analytics_shows_could_not_be_read_never_zero(tmp_path):
    texts = _page(tmp_path, "analytics.html", DOWN)
    assert texts.count("could not be read") >= 8
    assert "0" not in texts
    assert "Could not be read: the collection list; the memories (projects). Those numbers are not shown as 0." in texts


def test_analytics_absent_collection_is_named_not_counted(tmp_path):
    # 1.1.27: a collection the store does not have gets no tile; it is named once in
    # "Not used by this install: ..." (never shown as 0)
    texts = _page(tmp_path, "analytics.html", {"counts": {"long_term": 3}, "meta_count": 0, "hot_count": 2,
                                               "stale_count": 0, "pipeline": {"unprocessed": 0, "processed": 1},
                                               "collections_answered": True, "unread": []})
    assert "3" in texts and "2h" in texts and "not in this store" not in texts
    assert any(t.startswith("Not used by this install: ") and "Links" in t for t in texts)
    assert "Links" not in texts
    assert not any(t.startswith("Could not be read") for t in texts)


def test_dashboard_shows_the_unread_line(tmp_path):
    texts = _page(tmp_path, "dashboard.html", DOWN)
    assert any(t.startswith("Could not be read: the collection list") for t in texts)


def test_an_unread_answer_is_served_from_the_short_cache(monkeypatch):
    calls = []
    inner = _qdrant(listing={"status": {"error": "x"}, "http_status": 503}, count=None, scroll_ok=False)

    async def counting(method, path, body=None, timeout=10):
        calls.append(path)
        return await inner(method, path, body, timeout)

    main, _ = _stats(monkeypatch, counting)
    n = len(calls)
    _client(main).get("/api/stats", cookies=_cookie())
    assert len(calls) == n, "a second load within 10 s asks Qdrant nothing"
    main._stats_cache["ts"] -= 11
    _client(main).get("/api/stats", cookies=_cookie())
    assert len(calls) > n, "after 10 s it is asked again"


def test_a_missing_long_term_collection_is_true_zeros_not_unread(monkeypatch):
    listing = {"status": "ok", "result": {"collections": [{"name": "memories_hot"}]}}

    async def fake(method, path, body=None, timeout=10):
        if path == "/collections":
            return listing
        if "/claude_memories/" in path:
            return {"status": {"error": "Not found: Collection `claude_memories` doesn't exist!"}, "http_status": 404}
        return await _qdrant(listing=listing)(method, path, body, timeout)

    _, d = _stats(monkeypatch, fake)
    assert d["unread"] == [], d["unread"]
    assert all(v == 0 for v in d["type_breakdown"].values())
    assert all(v == 0 for v in d["sensitivity"].values())
    assert d["conflict_count"] == 0 and d["meta_count"] == 0 and d["stale_count"] == 0
    assert "long_term" not in d["counts"]


def test_dashboard_most_accessed_says_could_not_be_read(tmp_path):
    texts = _page(tmp_path, "dashboard.html", DOWN)
    assert "The most accessed memories could not be read." in texts
    assert "No accessed memories yet." not in texts


def test_dashboard_most_accessed_unread_by_its_own_label(tmp_path):
    texts = _page(tmp_path, "dashboard.html", {"counts": {}, "collections_answered": True, "unread": ["the most accessed memories"],
                                               "timeline": [], "top_projects": [], "top_accessed": []})
    assert "The most accessed memories could not be read." in texts
    assert "No accessed memories yet." not in texts


def test_dashboard_most_accessed_empty_store(tmp_path):
    texts = _page(tmp_path, "dashboard.html", {"counts": {}, "collections_answered": True, "unread": [],
                                               "timeline": [], "top_projects": [], "top_accessed": []})
    assert "No accessed memories yet." in texts


def test_analytics_unknown_pipeline_card_is_not_green(tmp_path):
    import json
    import os
    import subprocess

    if shutil.which("node") is None:
        pytest.skip("node is not installed")
    html = open(os.path.join(os.path.dirname(__file__), "..", "app", "templates", "analytics.html")).read()
    assert "unproc == null ? 'var(--text-muted)'" in html  # grey, the light theme's muted ink
    texts = _page(tmp_path, "analytics.html", DOWN)
    assert "could not be read" in texts
