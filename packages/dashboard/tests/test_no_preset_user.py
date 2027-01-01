"""The dashboard has no preset user name.

An install that relied on the old default must not be locked out without a word: nobody can
sign in with the password, and the log and the sign-in page name the setting and the old name.
"""
import os
import re

import pytest
import yaml

import test_frame_and_prefix as tfp

ROOT = os.path.join(os.path.dirname(__file__), "..", "..", "..")


@pytest.mark.parametrize("user", [None, ""])
def test_without_a_user_name_nobody_signs_in_and_the_page_says_why(monkeypatch, caplog, user):
    monkeypatch.setattr(tfp, "USER", user)
    with caplog.at_level("WARNING"):
        main, _ = tfp._load(monkeypatch)
    assert "DASHBOARD_USER is not set" in caplog.text and "DASHBOARD_USER=admin" in caplog.text
    monkeypatch.setattr(main, "verify_password", lambda password: True)
    client = tfp._client(main)
    page = client.get("/login")
    assert page.status_code == 200 and "DASHBOARD_USER is not set" in page.text and 'name="password"' not in page.text
    assert client.post("/login", data={"username": "admin", "password": "right"}).headers["location"] == "/login?error=invalid"
    for name in ("admin", ""):
        assert client.get("/api/stats", cookies=tfp._cookie(name)).status_code == 401


def test_with_a_user_name_the_sign_in_page_has_the_form(monkeypatch):
    main, _ = tfp._load(monkeypatch)
    page = tfp._client(main).get("/login").text
    assert 'name="password"' in page and "DASHBOARD_USER" not in page


def test_the_compose_file_and_the_examples_set_no_user_name():
    with open(os.path.join(ROOT, "docker-compose.yml")) as f:
        env = yaml.safe_load(f)["services"]["dashboard"]["environment"]
    assert "DASHBOARD_USER" in env and env["DASHBOARD_USER"] is None
    for name in (".env.example", os.path.join("packages", "dashboard", ".env.example")):
        with open(os.path.join(ROOT, name)) as f:
            assert not re.search(r"(?m)^DASHBOARD_USER=.", f.read()), name
