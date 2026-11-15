"""Review finding 3: secret files are opened with O_NOFOLLOW and their mode checked.

Refused: any permission for others (mode & 0o007) and any group/others write
(mode & 0o022). Group read is allowed. Same rule and fixture as the MCP server
(packages/mcp-server/tests/secret-file-modes.test.ts).
"""
import json
import os
import sys

import pytest

APP_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "app"))
REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
FIXTURE = os.path.join(REPO, "packages", "mcp-server", "tests", "fixtures", "secret-file-modes.json")
VALUE = "3f9a1c0e8b7d6a5f4e3d2c1b0a998877"

if APP_DIR not in sys.path:
    sys.path.insert(0, APP_DIR)
import secret_files  # noqa: E402

with open(FIXTURE) as _f:
    _MODES = json.load(_f)


def _file_with_mode(tmp_path, mode):
    p = tmp_path / f"secret-{mode}"
    p.write_text(VALUE + "\n")
    os.chmod(p, int(mode, 8))
    return str(p)


@pytest.mark.parametrize("mode", _MODES["accepted"])
def test_accepted_modes(tmp_path, mode):
    got = secret_files.resolve({"MEMPG_PASSWORD_FILE": _file_with_mode(tmp_path, mode)}, secret_files.DASHBOARD_FILE_SETTINGS)
    assert got["MEMPG_PASSWORD"] == VALUE


@pytest.mark.parametrize("mode", _MODES["rejected"])
def test_rejected_modes(tmp_path, mode):
    with pytest.raises(secret_files.SecretConfigError) as info:
        secret_files.resolve({"MEMPG_PASSWORD_FILE": _file_with_mode(tmp_path, mode)}, secret_files.DASHBOARD_FILE_SETTINGS)
    msg = str(info.value)
    assert "MEMPG_PASSWORD_FILE" in msg
    assert mode in msg
    assert VALUE not in msg


def test_symlink_is_refused(tmp_path):
    target = _file_with_mode(tmp_path, "0600")
    link = tmp_path / "link"
    link.symlink_to(target)
    with pytest.raises(secret_files.SecretConfigError, match=r"SESSION_SECRET_FILE.*symbolic link"):
        secret_files.resolve({"SESSION_SECRET_FILE": str(link)}, secret_files.DASHBOARD_FILE_SETTINGS)


def test_symlink_target_itself_is_read(tmp_path):
    target = _file_with_mode(tmp_path, "0440")
    got = secret_files.resolve({"SESSION_SECRET_FILE": target}, secret_files.DASHBOARD_FILE_SETTINGS)
    assert got["SESSION_SECRET"] == VALUE
