"""A dashboard without DASHBOARD_USER keeps the name admin, and its log asks for a chosen one.

An install that relies on the old default must not be locked out by an update; a later major
version will require the setting, and the warning says so.
"""
import os
import re

import pytest
import yaml

import test_frame_and_prefix as tfp
import test_trusted_header as tth

ROOT = os.path.join(os.path.dirname(__file__), "..", "..", "..")


def _warnings(caplog):
    return [r.getMessage() for r in caplog.records if r.levelname == "WARNING" and "DASHBOARD_USER" in r.getMessage()]


def _compose_env(name):
    """What docker-compose.yml passes to the dashboard for the user name in .env (None: not there)."""
    with open(os.path.join(ROOT, "docker-compose.yml")) as f:
        env = yaml.safe_load(f)["services"]["dashboard"]["environment"]
    assert env["DASHBOARD_USER"] == "${DASHBOARD_USER:-admin}"
    assert env["DASHBOARD_USER_CHOSEN"] == "${DASHBOARD_USER:+yes}"
    return {"DASHBOARD_USER": name or "admin", "DASHBOARD_USER_CHOSEN": "yes" if name else ""}


def _signs_in(main, monkeypatch, name):
    monkeypatch.setattr(main, "verify_password", lambda password: password == "right")
    client = tfp._client(main)
    assert 'name="password"' in client.get("/login").text
    wrong = client.post("/login", data={"username": name, "password": "wrong"})
    assert wrong.headers["location"] == "/login?error=invalid"
    return client.post("/login", data={"username": name, "password": "right"}).headers["location"] == "/"


@pytest.mark.parametrize("how", ["unset", "empty", "compose"])
def test_without_a_user_name_admin_signs_in_and_one_warning_asks_for_a_name(monkeypatch, caplog, how):
    monkeypatch.setattr(tfp, "USER", None)
    env = {"unset": {}, "empty": {"DASHBOARD_USER": ""}}.get(how)
    if env is None:
        env = _compose_env(None)
    with caplog.at_level("WARNING"):
        main, _ = tfp._load(monkeypatch, **env)
    [said] = _warnings(caplog)
    assert "DASHBOARD_USER is not set" in said and "a later major version will require it" in said
    assert _signs_in(main, monkeypatch, "admin")


@pytest.mark.parametrize("name", ["operator", "admin"])
@pytest.mark.parametrize("compose", [False, True])
def test_with_a_user_name_there_is_no_warning(monkeypatch, caplog, name, compose):
    with caplog.at_level("WARNING"):
        main, _ = tfp._load(monkeypatch, **(_compose_env(name) if compose else {"DASHBOARD_USER": name}))
    assert _warnings(caplog) == []
    assert _signs_in(main, monkeypatch, name)


def test_the_header_sign_in_without_a_name_is_as_before(monkeypatch, tmp_path, caplog):
    """Under the compose file it works as admin (and warns); without it the start is refused."""
    with caplog.at_level("WARNING"):
        main = tth._load_main(monkeypatch, tmp_path, **_compose_env(None))
    assert main.TRUSTED_HEADER == tth.HEADER and main.DASH_USER == "admin"
    assert len(_warnings(caplog)) == 1
    assert "DASHBOARD_USER is not" in tth._refused(monkeypatch, tth._header_file(tmp_path), DASHBOARD_USER="")


def test_the_example_files_fill_in_no_user_name():
    for name in (".env.example", os.path.join("packages", "dashboard", ".env.example")):
        with open(os.path.join(ROOT, name)) as f:
            assert not re.search(r"(?m)^DASHBOARD_USER=.", f.read()), name
