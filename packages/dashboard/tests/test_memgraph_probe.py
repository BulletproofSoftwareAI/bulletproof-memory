"""MEMGRAPH_PROBE_ENABLED=false turns the dashboard's Memgraph probe off (stack item 5).

/health opened a TCP connection to MEMGRAPH_HOST:MEMGRAPH_PORT (default
host.docker.internal:7687) on every call, even where no graph tier runs. Off, /health
reports ``"memgraph": "disabled"`` and no connection is attempted. Unset, nothing changes.
Memgraph is not part of the overall status either way.
"""
import importlib
import os
import subprocess
import sys

import pytest
from fastapi.testclient import TestClient

APP_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "app"))


def _load(monkeypatch, **env):
    for k in ("MEMGRAPH_PROBE_ENABLED", "MEMGRAPH_HOST", "MEMGRAPH_PORT", "SESSION_SECRET_FILE", "BPM_REQUIRED_VARS"):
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
    dials = []

    async def fake_open_connection(host, port, *a, **kw):
        dials.append((host, port))
        raise ConnectionRefusedError("test")

    monkeypatch.setattr(main.asyncio, "open_connection", fake_open_connection)
    return main, dials


@pytest.mark.parametrize("value", ["false", "0", "off", "no", "FALSE"])
def test_probe_off_dials_nothing_and_says_disabled(monkeypatch, value):
    main, dials = _load(monkeypatch, MEMGRAPH_PROBE_ENABLED=value)
    body = TestClient(main.app).get("/health").json()
    assert body["memgraph"] == "disabled"
    assert dials == []


def test_default_still_probes_the_default_host(monkeypatch):
    main, dials = _load(monkeypatch)
    body = TestClient(main.app).get("/health").json()
    assert body["memgraph"] == "unreachable"
    assert dials == [("host.docker.internal", 7687)]


@pytest.mark.parametrize("value", ["true", "1", "on", "yes", ""])
def test_probe_on_values(monkeypatch, value):
    main, dials = _load(monkeypatch, MEMGRAPH_PROBE_ENABLED=value, MEMGRAPH_HOST="graph", MEMGRAPH_PORT="7688")
    TestClient(main.app).get("/health")
    assert dials == [("graph", 7688)]


def test_unrecognised_value_refuses_to_start():
    env = {k: v for k, v in os.environ.items() if k != "MEMGRAPH_PROBE_ENABLED"}
    env.update({"SESSION_SECRET": "m" * 40, "MEMGRAPH_PROBE_ENABLED": "maybe"})
    proc = subprocess.run([sys.executable, "-c", "import main"], cwd=APP_DIR, env=env,
                          capture_output=True, text=True, timeout=60)
    assert proc.returncode != 0
    assert "MEMGRAPH_PROBE_ENABLED" in proc.stderr
