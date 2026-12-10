"""Final-review round 2, finding 3 (dashboard): credentials go only to allowed hosts.

A credential read from <NAME>_FILE is sent only to an allowed host, checked BEFORE the
secret file is read; one from the old plain variable keeps today's behaviour unless
<NAME>_ALLOWED_HOSTS is set. Same rule table and cases as the MCP server
(packages/mcp-server/tests/credential-hosts.test.ts), read from the same fixture.
"""
import json
import os
import secrets
import sys

import pytest

APP_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "app"))
REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
FIXTURE = os.path.join(REPO, "packages", "mcp-server", "tests", "fixtures", "credential-hosts.json")

if APP_DIR not in sys.path:
    sys.path.insert(0, APP_DIR)
import credential_hosts  # noqa: E402
import secret_files  # noqa: E402

with open(FIXTURE) as _f:
    _RULES = json.load(_f)["rules"]

_CASES = [(name, *case) for name, rule in _RULES.items() for case in rule["cases"]]
# Generated per run: no credential-looking literal in the source.
KEY = secrets.token_hex(16)


def test_the_dashboard_table_is_the_fixture_table():
    assert sorted(credential_hosts.CREDENTIAL_HOST_RULES) == ["DECISIONS_PG_PASSWORD", "GOVERNANCE_API_KEY", "MEMPG_PASSWORD", "QDRANT_API_KEY"]
    for name, rule in credential_hosts.CREDENTIAL_HOST_RULES.items():
        f = _RULES[name]
        assert (rule.destination, rule.kind, list(rule.defaults)) == (f["destination"], f["kind"], f["defaults"]), name


@pytest.mark.parametrize("name,source,allowed,destination,want", _CASES,
                         ids=[f"{c[0]}-{c[1]}-{c[2]!r}-{c[3]}" for c in _CASES])
def test_shared_cases(name, source, allowed, destination, want):
    rule = _RULES[name]
    assert credential_hosts.destination_verdict(rule, source, allowed, destination) == want


def _write(tmp_path, name, content):
    p = tmp_path / name
    p.write_text(content)
    p.chmod(0o600)
    return str(os.path.realpath(p))


def test_a_key_file_for_a_host_not_allowed_is_refused_before_it_is_read(tmp_path):
    env = {"QDRANT_API_KEY_FILE": str(tmp_path / "absent"), "QDRANT_URL": "https://qdrant.example.com"}
    with pytest.raises(secret_files.SecretConfigError) as info:
        secret_files.load(env)
    msg = str(info.value)
    assert "QDRANT_API_KEY_FILE" in msg and "QDRANT_URL" in msg and "QDRANT_API_KEY_ALLOWED_HOSTS" in msg
    assert "ENOENT" not in msg and "cannot be opened" not in msg
    assert "qdrant.example.com" not in msg


def test_a_password_file_for_another_postgres_host_is_refused(tmp_path):
    env = {"MEMPG_PASSWORD_FILE": str(tmp_path / "absent"), "MEMPG_HOST": "db.example.com"}
    with pytest.raises(secret_files.SecretConfigError, match=r"MEMPG_PASSWORD_FILE.*MEMPG_HOST.*MEMPG_PASSWORD_ALLOWED_HOSTS"):
        secret_files.load(env)


def test_the_dashboard_defaults_are_accepted(tmp_path):
    # QDRANT_URL unset: config.yaml's http://qdrant:6333; MEMPG_HOST unset: postgres.
    env = {"QDRANT_API_KEY_FILE": _write(tmp_path, "k", KEY + "\n"),
           "MEMPG_PASSWORD_FILE": _write(tmp_path, "p", secrets.token_hex(16) + "\n")}
    got = secret_files.load(env)
    assert set(got) == {"QDRANT_API_KEY", "MEMPG_PASSWORD"}


def test_the_plain_variable_is_unchanged_until_the_allowed_hosts_variable_is_set():
    plain = {"QDRANT_URL": "https://qdrant.example.com"}
    plain["QDRANT_API_KEY"] = KEY
    assert secret_files.load(plain) == {}
    with pytest.raises(secret_files.SecretConfigError, match=r"QDRANT_API_KEY .*QDRANT_URL"):
        secret_files.load({**plain, "QDRANT_API_KEY_ALLOWED_HOSTS": "qdrant"})
