"""``*_FILE`` secrets for the dashboard (stack integration, item 1).

Every credential the dashboard reads from the environment can instead be read from a
file named by ``<NAME>_FILE``: the value is the file's content with trailing CR/LF
removed. Setting both ``<NAME>`` and ``<NAME>_FILE`` is an error, and so is a file that
cannot be read; each error names the variable and never the value. Without any
``*_FILE`` variable nothing changes.
"""
import importlib
import os
import subprocess
import sys

import pytest
from fastapi.testclient import TestClient

APP_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "app"))
VALUE = "f1le-v4lue-" + "9" * 40
PASS_HASH = "pbkdf2_sha256$1000$" + "ab" * 16 + "$" + "cd" * 32

FILE_NAMES = [
    "DASHBOARD_PASS_HASH", "SESSION_SECRET", "QDRANT_API_KEY",
    "DECISIONS_PG_PASSWORD", "MEMPG_PASSWORD",
    "DASHBOARD_USER", "MEMPG_USER", "MEMPG_DB", "DECISIONS_PG_USER", "DECISIONS_PG_DB",
]


def _clean(monkeypatch):
    for name in FILE_NAMES + ["DASHBOARD_READ_TOKEN", "BPM_REQUIRED_VARS"]:
        monkeypatch.delenv(name, raising=False)
        monkeypatch.delenv(name + "_FILE", raising=False)


def _load_main(monkeypatch, **env):
    _clean(monkeypatch)
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    sys.modules.pop("main", None)
    sys.modules.pop("routes_extended", None)
    sys.modules.pop("secret_files", None)
    return importlib.import_module("main")


def _write(tmp_path, name, content):
    p = tmp_path / name
    p.write_text(content)
    p.chmod(0o600)
    return str(p)


def _run_import(env_overrides):
    env = {k: v for k, v in os.environ.items()
           if not any(k == n or k == n + "_FILE" for n in FILE_NAMES + ["BPM_REQUIRED_VARS", "DASHBOARD_READ_TOKEN"])}
    env.update(env_overrides)
    return subprocess.run(
        [sys.executable, "-c", "import main"],
        cwd=APP_DIR, env=env, capture_output=True, text=True, timeout=60,
    )


def test_resolver_lists_every_dashboard_credential():
    sys.path.insert(0, APP_DIR)
    import secret_files
    names = {s.name for s in secret_files.DASHBOARD_FILE_SETTINGS}
    assert set(FILE_NAMES) <= names


def test_session_secret_and_pass_hash_come_from_files(monkeypatch, tmp_path):
    secret = "s" * 48
    main = _load_main(
        monkeypatch,
        SESSION_SECRET_FILE=_write(tmp_path, "session", secret + "\n"),
        DASHBOARD_PASS_HASH_FILE=_write(tmp_path, "hash", PASS_HASH + "\r\n"),
        DASHBOARD_USER_FILE=_write(tmp_path, "user", "operator\n"),
    )
    assert main.SESSION_SECRET == secret
    assert main.DASH_PASS_HASH == PASS_HASH
    assert main.DASH_USER == "operator"
    # The values read from files are not copied into the environment.
    assert "SESSION_SECRET" not in os.environ
    assert "DASHBOARD_PASS_HASH" not in os.environ


def test_store_credentials_come_from_files(monkeypatch, tmp_path):
    main = _load_main(
        monkeypatch,
        SESSION_SECRET="x" * 40,
        QDRANT_API_KEY_FILE=_write(tmp_path, "qdrant", VALUE + "\n"),
        MEMPG_PASSWORD_FILE=_write(tmp_path, "mempg", "mem-" + VALUE + "\n"),
        MEMPG_USER_FILE=_write(tmp_path, "mempg-user", "memrole\n"),
        MEMPG_DB_FILE=_write(tmp_path, "mempg-db", "memdb\n"),
        DECISIONS_PG_PASSWORD_FILE=_write(tmp_path, "decpg", "dec-" + VALUE + "\n"),
        DECISIONS_PG_USER_FILE=_write(tmp_path, "decpg-user", "decrole\n"),
        DECISIONS_PG_DB_FILE=_write(tmp_path, "decpg-db", "decdb\n"),
        # Closed loopback ports: the pools fail fast, the parameters are what we check.
        MEMPG_HOST="127.0.0.1", MEMPG_PORT="1",
        DECISIONS_PG_HOST="127.0.0.1", DECISIONS_PG_PORT="1",
        QDRANT_URL="http://127.0.0.1:1", OLLAMA_URL="http://127.0.0.1:1",
    )
    with TestClient(main.app):
        assert main.qdrant_api_key == VALUE
        assert main._mempg_params["password"] == "mem-" + VALUE
        assert main._mempg_params["user"] == "memrole"
        assert main._mempg_params["database"] == "memdb"
        assert main._pg_params["password"] == "dec-" + VALUE
        assert main._pg_params["user"] == "decrole"
        assert main._pg_params["database"] == "decdb"
        # A Postgres that accepts and never answers ends each statement, not the pool (Code
        # Hardener, 2026-11-23: STRIDE-D-001 on the asyncpg calls).
        assert main._mempg_params["command_timeout"] == 30
        assert main._pg_params["command_timeout"] == 30


def test_no_file_variables_keeps_env_behaviour(monkeypatch):
    main = _load_main(monkeypatch, SESSION_SECRET="e" * 40, DASHBOARD_PASS_HASH=PASS_HASH)
    assert main.SESSION_SECRET == "e" * 40
    assert main.DASH_PASS_HASH == PASS_HASH


def test_both_value_and_file_refuse_to_start(tmp_path):
    proc = _run_import({
        "SESSION_SECRET": "y" * 40,
        "SESSION_SECRET_FILE": _write(tmp_path, "session", "z" * 40),
    })
    assert proc.returncode != 0
    assert "SESSION_SECRET_FILE" in proc.stderr
    assert "y" * 40 not in proc.stderr and "z" * 40 not in proc.stderr


def test_empty_value_next_to_file_is_not_both(monkeypatch, tmp_path):
    main = _load_main(
        monkeypatch,
        SESSION_SECRET="",
        SESSION_SECRET_FILE=_write(tmp_path, "session", "q" * 40),
    )
    assert main.SESSION_SECRET == "q" * 40


@pytest.mark.parametrize("name", ["QDRANT_API_KEY", "MEMPG_PASSWORD", "DASHBOARD_PASS_HASH"])
def test_missing_file_refuses_to_start_naming_the_variable(tmp_path, name):
    proc = _run_import({
        "SESSION_SECRET": "w" * 40,
        name + "_FILE": str(tmp_path / "absent"),
    })
    assert proc.returncode != 0
    assert name + "_FILE" in proc.stderr


@pytest.mark.skipif(hasattr(os, "geteuid") and os.geteuid() == 0, reason="root reads any file")
def test_unreadable_file_refuses_to_start(tmp_path):
    p = _write(tmp_path, "unreadable", VALUE)
    os.chmod(p, 0)
    try:
        proc = _run_import({"SESSION_SECRET": "w" * 40, "MEMPG_PASSWORD_FILE": p})
    finally:
        os.chmod(p, 0o600)
    assert proc.returncode != 0
    assert "MEMPG_PASSWORD_FILE" in proc.stderr
    assert VALUE not in proc.stderr
