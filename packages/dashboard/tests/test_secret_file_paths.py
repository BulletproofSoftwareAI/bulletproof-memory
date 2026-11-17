"""Final-review finding 1: no symbolic link anywhere in a *_FILE path.

O_NOFOLLOW protects only the last component, so a path through a symbolically linked
directory was followed. Every component must be refused when it is a symbolic link, and
the refusal names that component (its path, never the content). The cases are the MCP
server's (packages/mcp-server/tests/secret-file-paths.test.ts), read from the same
fixture, so the two readers accept and refuse the same paths.
"""
import json
import os
import sys

import pytest

APP_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "app"))
REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
FIXTURE = os.path.join(REPO, "packages", "mcp-server", "tests", "fixtures", "secret-file-paths.json")
VALUE = "3f9a1c0e8b7d6a5f4e3d2c1b0a998877"

if APP_DIR not in sys.path:
    sys.path.insert(0, APP_DIR)
import secret_files  # noqa: E402

with open(FIXTURE) as _f:
    _CASES = json.load(_f)["cases"]

_IS_ROOT = hasattr(os, "getuid") and os.getuid() == 0


def _build(base, case, restore):
    root = os.path.join(base, "root")
    os.mkdir(root, 0o700)
    for step in case["make"]:
        op, p = step[0], os.path.join(root, step[1])
        if op == "dir":
            os.mkdir(p, 0o700)
        elif op == "file":
            fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            try:
                os.write(fd, (VALUE + "\n").encode())
            finally:
                os.close(fd)
        elif op == "link":
            os.symlink(step[2], p)
        elif op == "chmod":
            os.chmod(p, int(step[2], 8))
            restore.append(p)
        else:
            raise AssertionError("unknown make step " + op)
    return root


@pytest.fixture
def base(tmp_path):
    # The root's own path must hold no symbolic link (see the Node suite).
    restore = []
    yield os.path.realpath(tmp_path), restore
    for p in restore:
        os.chmod(p, 0o700)


@pytest.mark.parametrize("case", _CASES, ids=[c["name"] for c in _CASES])
def test_secret_file_paths(base, monkeypatch, case):
    if case.get("skip_if_root") and _IS_ROOT:
        pytest.skip("relies on a permission root ignores")
    where, restore = base
    root = _build(where, case, restore)
    path = root + "/" + case["path"]  # as written: no normalisation of '..' or '//'
    if "cwd" in case:
        monkeypatch.chdir(os.path.join(root, case["cwd"]))
        path = case["path"]
    env = {"MEMPG_PASSWORD_FILE": path}
    if case["expect"] == "accept":
        assert secret_files.resolve(env, secret_files.DASHBOARD_FILE_SETTINGS)["MEMPG_PASSWORD"] == VALUE
        return
    with pytest.raises(secret_files.SecretConfigError) as info:
        secret_files.resolve(env, secret_files.DASHBOARD_FILE_SETTINGS)
    msg = str(info.value)
    assert "MEMPG_PASSWORD_FILE" in msg
    assert VALUE not in msg
    if case["expect"] == "symlink":
        assert os.path.join(root, case["component"]) + " is a symbolic link" in msg
    elif case["expect"] == "dotdot":
        assert "'..'" in msg
    elif case["expect"] == "errno":
        assert "cannot be opened (" + case["errno"] + ")" in msg
    else:
        assert "not a regular file" in msg


def _platform_tmp_link():
    try:
        return os.path.islink("/tmp")
    except OSError:
        return False


@pytest.mark.skipif(not _platform_tmp_link(), reason="/tmp is not a symbolic link here (macOS only)")
def test_platform_tmp_link_is_refused_and_the_real_path_read():
    import tempfile

    real = tempfile.mkdtemp(prefix="bpm-platform-", dir=os.path.realpath("/tmp"))
    try:
        secret = os.path.join(real, "secret")
        fd = os.open(secret, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.write(fd, (VALUE + "\n").encode())
        os.close(fd)
        via_tmp = "/tmp/" + os.path.basename(real) + "/secret"
        with pytest.raises(secret_files.SecretConfigError, match=r"MEMPG_PASSWORD_FILE: /tmp is a symbolic link"):
            secret_files.resolve({"MEMPG_PASSWORD_FILE": via_tmp}, secret_files.DASHBOARD_FILE_SETTINGS)
        got = secret_files.resolve({"MEMPG_PASSWORD_FILE": secret}, secret_files.DASHBOARD_FILE_SETTINGS)
        assert got["MEMPG_PASSWORD"] == VALUE
    finally:
        os.unlink(os.path.join(real, "secret"))
        os.rmdir(real)
