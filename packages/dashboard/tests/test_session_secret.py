"""Session-cookie signing key: an empty or short SESSION_SECRET must never sign sessions.

docker-compose.yml once passed ``SESSION_SECRET: ${SESSION_SECRET:-}`` and .env.example
ships ``SESSION_SECRET=`` empty. ``os.environ.get("SESSION_SECRET", default)`` returns
``""`` for a variable that is set but empty, so the dashboard signed its cookies with an
empty key and anyone could mint ``URLSafeTimedSerializer("").dumps("admin")``.
"""
import importlib
import os
import subprocess
import sys

import pytest
from fastapi.testclient import TestClient
from itsdangerous import URLSafeTimedSerializer

APP_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "app"))

# Any authenticated read-only API route. The middleware answers before the handler
# runs, so no backend is needed to tell "rejected" (401) from "let through".
PROTECTED = "/api/collections"


def _load_main(monkeypatch, **env):
    for key in ("SESSION_SECRET", "DASHBOARD_USER"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("DASHBOARD_USER", "admin")
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    sys.modules.pop("main", None)
    sys.modules.pop("routes_extended", None)
    return importlib.import_module("main")


def _forge(secret: str, user: str = "admin") -> str:
    return URLSafeTimedSerializer(secret).dumps(user)


@pytest.mark.parametrize("env", [{"SESSION_SECRET": ""}, {}], ids=["empty", "unset"])
def test_forged_empty_key_cookie_is_rejected(monkeypatch, env):
    main = _load_main(monkeypatch, **env)
    assert main.SESSION_SECRET, "an empty signing key must never be used"
    assert len(main.SESSION_SECRET) >= 32
    client = TestClient(main.app)
    resp = client.get(PROTECTED, cookies={"session": _forge("")})
    assert resp.status_code == 401, resp.text
    resp = client.get("/", cookies={"session": _forge("")}, follow_redirects=False)
    assert resp.status_code == 307 and resp.headers["location"] == "/login"


WHITESPACE_ONLY = [" " * 32, "\t" * 40, " \n" * 20]


@pytest.mark.parametrize("blank", WHITESPACE_ONLY, ids=["spaces-32", "tabs-40", "space-newline-40"])
def test_whitespace_only_secret_is_treated_as_empty(monkeypatch, blank):
    """A quoted run of 32+ whitespace characters passed the length check and signed cookies."""
    main = _load_main(monkeypatch, SESSION_SECRET=blank)
    assert main.SESSION_SECRET.strip(), "a whitespace-only signing key must never be used"
    assert len(main.SESSION_SECRET) >= 32
    client = TestClient(main.app)
    resp = client.get(PROTECTED, cookies={"session": _forge(blank)})
    assert resp.status_code == 401, resp.text


def test_secret_padded_with_whitespace_to_32_refuses_to_start():
    env = {k: v for k, v in os.environ.items() if k != "SESSION_SECRET"}
    env["SESSION_SECRET"] = " " * 28 + "pad4"
    proc = subprocess.run(
        [sys.executable, "-c", "import main"],
        cwd=APP_DIR, env=env, capture_output=True, text=True, timeout=60,
    )
    assert proc.returncode != 0
    assert "SESSION_SECRET" in proc.stderr


def test_cookie_signed_with_real_secret_passes_middleware(monkeypatch):
    secret = "a" * 64
    main = _load_main(monkeypatch, SESSION_SECRET=secret)
    client = TestClient(main.app, raise_server_exceptions=False)
    resp = client.get(PROTECTED, cookies={"session": _forge(secret)})
    # Control: the same request with a correctly signed cookie is not refused by auth.
    assert resp.status_code != 401


def test_signed_cookie_for_another_user_is_rejected(monkeypatch):
    secret = "b" * 64
    main = _load_main(monkeypatch, SESSION_SECRET=secret, DASHBOARD_USER="admin")
    client = TestClient(main.app)
    resp = client.get(PROTECTED, cookies={"session": _forge(secret, "mallory")})
    assert resp.status_code == 401


@pytest.mark.parametrize("secret", ["tiny-key-value", "q7" * 15 + "q"])
def test_short_secret_refuses_to_start(secret):
    env = {k: v for k, v in os.environ.items() if k != "SESSION_SECRET"}
    env["SESSION_SECRET"] = secret
    proc = subprocess.run(
        [sys.executable, "-c", "import main"],
        cwd=APP_DIR, env=env, capture_output=True, text=True, timeout=60,
    )
    assert proc.returncode != 0
    assert "SESSION_SECRET" in proc.stderr
    assert secret not in proc.stderr, "the secret value must not be logged"


def test_32_char_secret_starts():
    env = {k: v for k, v in os.environ.items() if k != "SESSION_SECRET"}
    env["SESSION_SECRET"] = "y" * 32
    proc = subprocess.run(
        [sys.executable, "-c", "import main; print(len(main.SESSION_SECRET))"],
        cwd=APP_DIR, env=env, capture_output=True, text=True, timeout=60,
    )
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout.strip() == "32"


REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
ENSURE = os.path.join(REPO, "init", "ensure-session-secret.sh")


def _secret_line(path):
    lines = [ln for ln in open(path).read().splitlines() if ln.startswith("SESSION_SECRET=")]
    assert len(lines) == 1, lines
    return lines[0].split("=", 1)[1]


@pytest.mark.parametrize(
    "initial",
    [
        "OTHER=1\nSESSION_SECRET=\nLAST=2\n",
        "OTHER=1\n",
        "OTHER=1\nSESSION_SECRET=   \nLAST=2\n",
        'OTHER=1\nSESSION_SECRET=""\nLAST=2\n',
        'OTHER=1\nSESSION_SECRET="' + " " * 40 + '"\nLAST=2\n',
    ],
    ids=["empty-line", "missing-line", "whitespace-line", "empty-quotes", "quoted-whitespace"],
)
def test_ensure_session_secret_generates_when_empty_or_missing(tmp_path, initial):
    env_file = tmp_path / "stack.env"
    env_file.write_text(initial)
    proc = subprocess.run(["bash", ENSURE, str(env_file)], capture_output=True, text=True, timeout=30)
    assert proc.returncode == 0, proc.stderr
    value = _secret_line(env_file)
    assert len(value) == 64 and all(c in "0123456789abcdef" for c in value)
    assert value not in proc.stdout + proc.stderr, "the generated secret must not be printed"
    text = env_file.read_text()
    assert "OTHER=1" in text and ("LAST=2" in text) == ("LAST=2" in initial)


def test_ensure_session_secret_keeps_an_existing_value(tmp_path):
    env_file = tmp_path / "stack.env"
    keep = "k" * 48
    env_file.write_text(f"SESSION_SECRET={keep}\n")
    proc = subprocess.run(["bash", ENSURE, str(env_file)], capture_output=True, text=True, timeout=30)
    assert proc.returncode == 0
    assert _secret_line(env_file) == keep


def test_compose_requires_session_secret():
    compose = open(os.path.join(REPO, "docker-compose.yml")).read()
    lines = [ln.strip() for ln in compose.splitlines() if ln.strip().startswith("SESSION_SECRET:")]
    assert len(lines) == 1
    assert lines[0].startswith("SESSION_SECRET: ${SESSION_SECRET:?"), lines[0]
