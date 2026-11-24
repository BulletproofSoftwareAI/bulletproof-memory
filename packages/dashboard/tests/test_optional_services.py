"""What an install does not have is not shown as a fault (W24 follow-up, 1.1.27).

- n8n is optional, like Memgraph: without N8N_HEALTH_URL, /health says "disabled" (not
  "unreachable"), nothing is dialled, and no page shows an n8n line or card for it.
- Analytics shows no tile for a collection the store does not have; it names those once.
"""
import importlib
import os
import shutil
import sys

import pytest
from fastapi.testclient import TestClient

import test_template_xss as txss

APP_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "app"))


def _load(monkeypatch, **env):
    for k in ("N8N_HEALTH_URL", "MEMGRAPH_PROBE_ENABLED", "SESSION_SECRET_FILE", "BPM_REQUIRED_VARS"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("SESSION_SECRET", "m" * 40)
    monkeypatch.setenv("OLLAMA_URL", "http://127.0.0.1:1")
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    for mod in ("main", "routes_extended", "secret_files"):
        sys.modules.pop(mod, None)
    main = importlib.import_module("main")

    async def fake_qdrant(method, path, body=None, timeout=10):
        return {"status": "ok", "result": {"collections": []}}

    monkeypatch.setattr(main, "qdrant_request", fake_qdrant)
    main.ollama_url = "http://127.0.0.1:1"
    gets = []
    real_get = main.httpx.AsyncClient.get

    async def recording_get(self, url, *a, **kw):
        gets.append(str(url))
        return await real_get(self, url, *a, **kw)

    monkeypatch.setattr(main.httpx.AsyncClient, "get", recording_get)
    return main, gets


def test_n8n_unset_is_disabled_and_not_dialled(monkeypatch):
    main, gets = _load(monkeypatch)
    body = TestClient(main.app).get("/health").json()
    assert body["n8n"] == "disabled"
    assert not [u for u in gets if "5678" in u or "n8n" in u]


def test_n8n_set_but_down_is_unreachable(monkeypatch):
    main, gets = _load(monkeypatch, N8N_HEALTH_URL="http://127.0.0.1:1/healthz")
    body = TestClient(main.app).get("/health").json()
    assert body["n8n"] == "unreachable"
    assert "http://127.0.0.1:1/healthz" in gets


def _texts(tmp_path, template, health, stats=None):
    if shutil.which("node") is None:
        pytest.skip("node is not installed")
    responses = {"/health": health, "/api/graph-data": {"count": 0, "nodes": []},
                 "/api/recent": {"memories": []}, "/api/pg2/tables": {"tables": []}}
    if stats is not None:
        responses["/api/stats"] = stats
    return txss._run(template, responses, tmp_path)["texts"]


HEALTH = {"status": "ok", "qdrant": "ok", "ollama": "ok", "decisions_db": "ok",
          "claude_memory_pg": "ok", "drm_canary": "ok", "memgraph": "disabled"}


@pytest.mark.parametrize("template", ["dashboard.html", "analytics.html"])
def test_header_has_no_n8n_when_it_is_not_part_of_the_install(tmp_path, template):
    texts = _texts(tmp_path, template, {**HEALTH, "n8n": "disabled"})
    assert not [t for t in texts if "n8n" in t]
    assert "Decisions DB: ok" in texts


@pytest.mark.parametrize("template", ["dashboard.html", "analytics.html"])
def test_header_still_shows_a_configured_n8n_that_is_down(tmp_path, template):
    texts = _texts(tmp_path, template, {**HEALTH, "n8n": "unreachable"})
    assert "n8n: unreachable" in texts


def test_system_page_has_no_card_for_a_service_the_install_does_not_use(tmp_path):
    texts = _texts(tmp_path, "system.html", {**HEALTH, "n8n": "disabled"})
    assert "n8n" not in texts and "Memgraph" not in texts and "disabled" not in texts
    assert "Qdrant" in texts
    texts = _texts(tmp_path, "system.html", {**HEALTH, "n8n": "unreachable", "memgraph": "ok"})
    assert "n8n" in texts and "unreachable" in texts and "Memgraph" in texts


STATS = {"collections_answered": True, "unread": [], "meta_count": 3, "hot_count": 2, "stale_count": 0,
         "pipeline": {"unprocessed": 0, "processed": 5},
         "counts": {"long_term": 120, "links": 40, "episodes": None}}


def test_analytics_names_absent_collections_once_instead_of_tiles(tmp_path):
    texts = _texts(tmp_path, "analytics.html", {**HEALTH, "n8n": "disabled"}, STATS)
    assert "not in this store" not in texts
    line = [t for t in texts if t.startswith("Not used by this install: ")]
    assert len(line) == 1
    for absent in ("Learnings", "Procedures", "Benchmarks", "Recordings", "Sandboxes", "World Model"):
        assert absent in line[0]
        assert absent not in texts  # no tile label for it
    # tiles stay for what the store has, and for a count that could not be read
    assert "Memories" in texts and "Links" in texts and "Episodes" in texts
    assert "120" in texts and "40" in texts and "could not be read" in texts
    assert "Episodes" not in line[0]


def test_analytics_keeps_every_tile_when_qdrant_gave_no_listing(tmp_path):
    stats = {**STATS, "collections_answered": False, "counts": {}}
    texts = _texts(tmp_path, "analytics.html", HEALTH, stats)
    assert not [t for t in texts if t.startswith("Not used by this install")]
    assert "Benchmarks" in texts and texts.count("could not be read") >= 18
