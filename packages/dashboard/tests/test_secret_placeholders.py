"""Placeholder refusal for the dashboard (stack integration, item 2).

Opt-in, so no default changes:
* a value supplied through ``<NAME>_FILE`` is always checked: empty, whitespace-only or a
  known placeholder is refused;
* ``BPM_REQUIRED_VARS`` lists settings that must be present, non-empty and (for a
  credential) not a placeholder, whether they come from the environment or a file.
A refusal names the variable only. The placeholder rule is the MCP server's: both suites
read packages/mcp-server/tests/fixtures/secret-placeholders.json.
"""
import json
import os
import subprocess
import sys

import pytest

APP_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "app"))
REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
FIXTURE = os.path.join(REPO, "packages", "mcp-server", "tests", "fixtures", "secret-placeholders.json")
GOOD = "3f9a1c0e8b7d6a5f4e3d2c1b0a998877665544332211ffeeddccbbaa00112233"

if APP_DIR not in sys.path:
    sys.path.insert(0, APP_DIR)
import secret_files  # noqa: E402

with open(FIXTURE) as _f:
    _FX = json.load(_f)


@pytest.mark.parametrize("value", _FX["placeholders"])
def test_shared_fixture_placeholders_are_refused(value):
    assert secret_files.is_placeholder_secret(value)


@pytest.mark.parametrize("value", _FX["accepted"])
def test_shared_fixture_real_values_are_accepted(value):
    assert not secret_files.is_placeholder_secret(value)


def _refusal(env):
    with pytest.raises(secret_files.SecretConfigError) as info:
        secret_files.resolve(env, secret_files.DASHBOARD_FILE_SETTINGS)
    return str(info.value)


def _write(tmp_path, name, content):
    p = tmp_path / name
    p.write_text(content)
    p.chmod(0o600)
    return str(p)


def test_placeholder_in_file_is_refused_without_echoing_it(tmp_path):
    msg = _refusal({"MEMPG_PASSWORD_FILE": _write(tmp_path, "pw", "changeme\n")})
    assert "MEMPG_PASSWORD" in msg
    assert "changeme" not in msg.lower().replace("mempg_password", "")


def test_template_pass_hash_in_file_is_refused(tmp_path):
    msg = _refusal({"DASHBOARD_PASS_HASH_FILE": _write(tmp_path, "h", "pbkdf2_sha256$600000$<salt>$<digest>\n")})
    assert "DASHBOARD_PASS_HASH" in msg


def test_empty_file_is_refused(tmp_path):
    assert "SESSION_SECRET" in _refusal({"SESSION_SECRET_FILE": _write(tmp_path, "s", "\n")})


def test_placeholder_user_name_from_file_is_fine(tmp_path):
    got = secret_files.resolve({"MEMPG_USER_FILE": _write(tmp_path, "u", "memory\n")}, secret_files.DASHBOARD_FILE_SETTINGS)
    assert got["MEMPG_USER"] == "memory"


def test_default_unchanged_env_placeholder_accepted():
    secret_files.resolve({"MEMPG_PASSWORD": "changeme"}, secret_files.DASHBOARD_FILE_SETTINGS)


def test_required_unset_is_refused():
    assert "QDRANT_API_KEY" in _refusal({"BPM_REQUIRED_VARS": "QDRANT_API_KEY"})


def test_required_placeholder_in_env_is_refused():
    msg = _refusal({"BPM_REQUIRED_VARS": "DECISIONS_PG_PASSWORD", "DECISIONS_PG_PASSWORD": "postgres"})
    assert "DECISIONS_PG_PASSWORD" in msg
    assert "postgres" not in msg.lower()


def test_required_unknown_name_is_refused():
    assert "MEMPG_PASWORD" in _refusal({"BPM_REQUIRED_VARS": "MEMPG_PASWORD"})


def test_required_all_real_is_accepted(tmp_path):
    secret_files.resolve(
        {"BPM_REQUIRED_VARS": "QDRANT_API_KEY SESSION_SECRET", "QDRANT_API_KEY": GOOD,
         "SESSION_SECRET_FILE": _write(tmp_path, "s", GOOD)},
        secret_files.DASHBOARD_FILE_SETTINGS,
    )


def test_dashboard_refuses_to_start_on_required_placeholder():
    env = {k: v for k, v in os.environ.items() if k not in ("SESSION_SECRET", "SESSION_SECRET_FILE", "BPM_REQUIRED_VARS")}
    env.update({"BPM_REQUIRED_VARS": "SESSION_SECRET", "SESSION_SECRET": "changeme-changeme-changeme-changeme"})
    proc = subprocess.run([sys.executable, "-c", "import main"], cwd=APP_DIR, env=env,
                          capture_output=True, text=True, timeout=60)
    assert proc.returncode != 0
    assert "SESSION_SECRET" in proc.stderr
    assert "changeme-changeme" not in proc.stderr
