"""The default stack must not be reachable from other hosts or start on public secrets.

docker-compose.yml used to publish Qdrant, Postgres, Ollama, n8n, Memgraph and the
dashboard on every interface, with working defaults for the Postgres password and
the n8n / webhook / governance keys, and .env.example shipped a fixed Qdrant key
that install.sh copied into every install. Now every publish binds BIND_ADDR
(loopback by default), no secret has a default, and init/ensure-secrets.sh writes
a random value for each one that is missing.
"""
import os
import re
import subprocess

import pytest

REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
ENSURE = os.path.join(REPO, "init", "ensure-secrets.sh")
NAMES = ["QDRANT_API_KEY", "MEMPG_PASSWORD", "N8N_ENCRYPTION_KEY", "WEBHOOK_API_KEY", "GOVERNANCE_API_KEY"]
# Placeholders older releases shipped. They are public, so they are not secrets.
OLD_PLACEHOLDERS = {
    "QDRANT_API_KEY": "bpm-dev-" + "local-key-change-me",
    "MEMPG_PASSWORD": "memory",
    "N8N_ENCRYPTION_KEY": "changeme-" + "encryption-key",
    "WEBHOOK_API_KEY": "changeme-" + "webhook-key",
    "GOVERNANCE_API_KEY": "changeme-" + "governance-key",
}


def _compose():
    return open(os.path.join(REPO, "docker-compose.yml")).read()


def _env(path):
    out = {}
    for line in open(path).read().splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            k, v = line.split("=", 1)
            out[k] = v
    return out


def test_every_published_port_binds_bind_addr_defaulting_to_loopback():
    published = re.findall(r'^\s*-\s*"([^"]*:\d+)"\s*$', _compose(), flags=re.M)
    assert len(published) == 7, published  # qdrant, postgres, ollama, n8n, mcp-server, dashboard, memgraph
    for spec in published:
        assert spec.startswith("${BIND_ADDR:-127.0.0.1}:") or spec.startswith("127.0.0.1:"), spec


@pytest.mark.parametrize("name", NAMES + ["SESSION_SECRET"])
def test_compose_gives_no_secret_a_default(name):
    uses = re.findall(r"\$\{" + name + r"(:?[-?+][^}]*)?\}", _compose())
    assert uses, name
    for modifier in uses:
        assert modifier.startswith(":?"), f"{name} is interpolated as ${{{name}{modifier}}}"


def test_compose_and_env_example_hold_no_published_placeholder():
    for rel in ("docker-compose.yml", ".env.example"):
        text = open(os.path.join(REPO, rel)).read()
        assert "changeme" not in text, rel
        assert "bpm-dev-" not in text, rel
    example = _env(os.path.join(REPO, ".env.example"))
    for name in NAMES + ["SESSION_SECRET"]:
        assert example[name] == "", name
    assert example["BIND_ADDR"] == "127.0.0.1"


@pytest.mark.parametrize(
    "initial",
    ["OTHER=1\n" + "".join(f"{n}=\n" for n in NAMES) + "LAST=2\n",
     "OTHER=1\nLAST=2\n",
     "OTHER=1\n" + "".join(f'{n}=""\n' for n in NAMES) + "LAST=2\n",
     "OTHER=1\n" + "".join(f"{n}=   \n" for n in NAMES) + "LAST=2\n"],
    ids=["empty-lines", "missing-lines", "empty-quotes", "whitespace"],
)
def test_ensure_secrets_generates_each_missing_value(tmp_path, initial):
    env_file = tmp_path / "stack.env"
    env_file.write_text(initial)
    proc = subprocess.run(["bash", ENSURE, str(env_file)], capture_output=True, text=True, timeout=30)
    assert proc.returncode == 0, proc.stderr
    env = _env(env_file)
    values = [env[n] for n in NAMES]
    for v in values:
        assert re.fullmatch(r"[0-9a-f]{64}", v), "expected 64 hex characters"
        assert v not in proc.stdout + proc.stderr, "a generated secret must not be printed"
    assert len(set(values)) == len(NAMES), "each secret gets its own value"
    assert env["OTHER"] == "1" and env["LAST"] == "2"
    text = env_file.read_text()
    for n in NAMES:
        assert len(re.findall(rf"^{n}=", text, flags=re.M)) == 1, n


def test_ensure_secrets_keeps_values_that_are_set(tmp_path):
    env_file = tmp_path / "stack.env"
    keep = {n: f"{i}" * 40 for i, n in enumerate(NAMES)}
    env_file.write_text("".join(f"{n}={v}\n" for n, v in keep.items()))
    proc = subprocess.run(["bash", ENSURE, str(env_file)], capture_output=True, text=True, timeout=30)
    assert proc.returncode == 0, proc.stderr
    assert {n: v for n, v in _env(env_file).items() if n != "BPM_AUDIT_KEY"} == keep
    assert "WARNING" not in proc.stderr


def test_ensure_secrets_names_old_placeholders_without_replacing_them(tmp_path):
    """Replacing MEMPG_PASSWORD or N8N_ENCRYPTION_KEY would lock an existing install
    out of its own data, so an old placeholder is reported, not overwritten."""
    env_file = tmp_path / "stack.env"
    env_file.write_text("".join(f"{n}={v}\n" for n, v in OLD_PLACEHOLDERS.items()))
    proc = subprocess.run(["bash", ENSURE, str(env_file)], capture_output=True, text=True, timeout=30)
    assert proc.returncode == 0, proc.stderr
    assert {n: v for n, v in _env(env_file).items() if n != "BPM_AUDIT_KEY"} == OLD_PLACEHOLDERS
    for n in NAMES:
        assert re.search(rf"WARNING: {n} .*placeholder", proc.stderr), n


def test_install_sh_runs_ensure_secrets_before_compose_up():
    text = open(os.path.join(REPO, "install.sh")).read()
    assert text.index("bash init/ensure-secrets.sh .env") < text.index("compose up -d")


def test_the_audit_key_is_generated_and_shared_and_the_stack_starts_without_it(tmp_path):
    """An install from before this setting has none in its settings file: compose must not refuse to start."""
    assert _compose().count("BPM_AUDIT_KEY: ${BPM_AUDIT_KEY:-}") == 2, "the server and the dashboard get the same key"
    assert "BPM_AUDIT_KEY:?" not in _compose()
    env_file = tmp_path / "stack.env"
    env_file.write_text("OTHER=1\n")
    subprocess.run(["bash", ENSURE, str(env_file)], check=True, capture_output=True, timeout=30)
    assert re.fullmatch("[0-9a-f]{64}", _env(env_file)["BPM_AUDIT_KEY"])
