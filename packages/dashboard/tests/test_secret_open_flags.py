"""Re-review finding 3: without os.O_NOFOLLOW (or os.O_NONBLOCK, or os.O_DIRECTORY, which
final-review finding 1 opens every directory of the path with) the reader fails closed.

Every *_FILE is refused with a SecretConfigError naming the variable and the missing
constant, not an AttributeError traceback, and O_NONBLOCK is no longer silently dropped.
"""
import os
import sys

import pytest

APP_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "app"))
if APP_DIR not in sys.path:
    sys.path.insert(0, APP_DIR)
import secret_files  # noqa: E402


@pytest.mark.parametrize("constant", ["O_NOFOLLOW", "O_NONBLOCK", "O_DIRECTORY"])
def test_missing_open_flag_refuses_every_file(monkeypatch, tmp_path, constant):
    p = tmp_path / "s"
    p.write_text("3f9a1c0e8b7d6a5f4e3d2c1b0a998877\n")
    p.chmod(0o600)
    monkeypatch.delattr(os, constant)
    with pytest.raises(secret_files.SecretConfigError, match=rf"MEMPG_PASSWORD_FILE.*{constant}"):
        secret_files.resolve({"MEMPG_PASSWORD_FILE": str(p)}, secret_files.DASHBOARD_FILE_SETTINGS)


def test_without_file_settings_nothing_is_read(monkeypatch):
    monkeypatch.delattr(os, "O_NOFOLLOW")
    assert secret_files.resolve({"MEMPG_PASSWORD": "x"}, secret_files.DASHBOARD_FILE_SETTINGS) == {}
