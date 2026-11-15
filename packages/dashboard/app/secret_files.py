"""Credentials read from files (``<NAME>_FILE``) instead of the environment.

A process manager that keeps secrets out of the environment points ``<NAME>_FILE`` at a
file holding the value. The rules are the MCP server's
(packages/mcp-server/src/secret-env.ts):

* ``<NAME>_FILE`` set and non-empty: the value is the file's content with trailing CR/LF
  removed. An empty ``<NAME>_FILE`` is the same as unset.
* ``<NAME>`` non-empty AND ``<NAME>_FILE`` non-empty: an error. An empty ``<NAME>`` next
  to ``<NAME>_FILE`` is not (compose's ``${X:-}`` passes X as "").
* A file that is missing, unreadable, not a regular file or larger than 64 KiB: an error.
* Every error names the variable and never the value (nor the file's path).
* A value read from a file is kept here only; it is NOT written into ``os.environ``.

Without any ``*_FILE`` variable nothing changes: :func:`value` returns
``os.environ.get(name, default)`` exactly as the call sites did before.
"""
from __future__ import annotations

import os
import stat
from dataclasses import dataclass
from typing import Mapping

MAX_SECRET_FILE_BYTES = 64 * 1024


@dataclass(frozen=True)
class FileSetting:
    name: str
    # True for a credential (password, hash, key, token); False for a connection part.
    secret: bool


DASHBOARD_FILE_SETTINGS: tuple[FileSetting, ...] = (
    FileSetting("DASHBOARD_PASS_HASH", True),
    FileSetting("SESSION_SECRET", True),
    FileSetting("QDRANT_API_KEY", True),
    FileSetting("MEMPG_PASSWORD", True),
    FileSetting("DECISIONS_PG_PASSWORD", True),
    FileSetting("DASHBOARD_USER", False),
    FileSetting("MEMPG_USER", False),
    FileSetting("MEMPG_DB", False),
    FileSetting("DECISIONS_PG_USER", False),
    FileSetting("DECISIONS_PG_DB", False),
)


class SecretConfigError(Exception):
    """A configuration error. The message names variables only, never a value."""


def _read_secret_file(variable: str, path: str) -> str:
    try:
        # O_NONBLOCK: opening a FIFO must not hang startup waiting for a writer.
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0))
    except OSError as exc:
        raise SecretConfigError(f"{variable}: the file cannot be opened ({_errname(exc)})") from None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise SecretConfigError(f"{variable}: not a regular file")
        if st.st_size > MAX_SECRET_FILE_BYTES:
            raise SecretConfigError(f"{variable}: the file is larger than {MAX_SECRET_FILE_BYTES} bytes")
        chunks = []
        total = 0
        while True:
            chunk = os.read(fd, MAX_SECRET_FILE_BYTES + 1 - total)
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
            if total > MAX_SECRET_FILE_BYTES:
                raise SecretConfigError(f"{variable}: the file is larger than {MAX_SECRET_FILE_BYTES} bytes")
        try:
            text = b"".join(chunks).decode("utf-8")
        except UnicodeDecodeError:
            raise SecretConfigError(f"{variable}: the file is not UTF-8 text") from None
        return text.rstrip("\r\n")
    except SecretConfigError:
        raise
    except OSError as exc:
        raise SecretConfigError(f"{variable}: the file cannot be read ({_errname(exc)})") from None
    finally:
        os.close(fd)


def _errname(exc: OSError) -> str:
    import errno

    return errno.errorcode.get(exc.errno or 0, "error")


def resolve(env: Mapping[str, str], settings: tuple[FileSetting, ...]) -> dict[str, str]:
    """Resolve every ``<NAME>_FILE`` in ``env``; return only the names read from a file."""
    out: dict[str, str] = {}
    for setting in settings:
        file_var = setting.name + "_FILE"
        path = env.get(file_var, "")
        if not path:
            continue
        if env.get(setting.name, ""):
            raise SecretConfigError(f"{setting.name} and {file_var} are both set; set only one")
        out[setting.name] = _read_secret_file(file_var, path)
    return out


_loaded: dict[str, str] | None = None


def load(env: Mapping[str, str] | None = None) -> dict[str, str]:
    """Read the dashboard's ``*_FILE`` settings now (main.py calls this once, when it is
    imported) and keep them for :func:`value`. Raises SecretConfigError."""
    global _loaded
    _loaded = None
    _loaded = resolve(os.environ if env is None else env, DASHBOARD_FILE_SETTINGS)
    return _loaded


def value(name: str, default: str | None = None) -> str | None:
    """The file's content when ``<name>_FILE`` supplied it, else ``os.environ.get(name, default)``."""
    from_file = (_loaded if _loaded is not None else load()).get(name)
    if from_file is not None:
        return from_file
    return os.environ.get(name, default)
