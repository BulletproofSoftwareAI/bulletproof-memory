"""Credentials read from files (``<NAME>_FILE``) instead of the environment.

A process manager that keeps secrets out of the environment points ``<NAME>_FILE`` at a
file holding the value. The rules are the MCP server's
(packages/mcp-server/src/secret-env.ts):

* ``<NAME>_FILE`` set and non-empty: the value is the file's content with trailing CR/LF
  removed. An empty ``<NAME>_FILE`` is the same as unset.
* ``<NAME>`` non-empty AND ``<NAME>_FILE`` non-empty: an error. An empty ``<NAME>`` next
  to ``<NAME>_FILE`` is not (compose's ``${X:-}`` passes X as "").
* A path with a symbolic link in ANY component (the file or a directory above it) or a
  ".." component: an error naming the variable and the component that is a link. The
  path is made absolute against the working directory but not resolved, so a platform
  link counts too (macOS: /tmp, /var and /etc link to /private/...); give the real path.
  Every directory in the path must be one the process can open.
* A file that is missing, unreadable, not a regular file, larger than 64 KiB, or whose
  mode gives others any permission or group/others write: an error. Group read is
  allowed.
* Every error names the variable and never the value. The file's path appears only in
  the symbolic-link refusal, which names the offending component.
* A value read from a file is kept here only; it is NOT written into ``os.environ``.

Without any ``*_FILE`` variable nothing changes: :func:`value` returns
``os.environ.get(name, default)`` exactly as the call sites did before.
"""
from __future__ import annotations

import os
import re
import stat
from dataclasses import dataclass
from typing import Mapping

import credential_hosts

MAX_SECRET_FILE_BYTES = 64 * 1024
# Refused mode bits: every permission for others, and group write. Group read is allowed
# (a secret shared through a group: 0440 in a 0750 directory). Same as secret-env.ts.
SECRET_FILE_FORBIDDEN_BITS = 0o007 | 0o022


@dataclass(frozen=True)
class FileSetting:
    name: str
    # True for a credential (password, hash, key, token); False for a connection part.
    secret: bool
    # True when only <NAME>_FILE may supply it: a value in <NAME> itself is refused.
    file_only: bool = False


DASHBOARD_FILE_SETTINGS: tuple[FileSetting, ...] = (
    # The read-only panel token (main.py, _READ_TOKEN_ROUTES). File only: new, so no
    # deployment passes it in the environment, and none ever should.
    FileSetting("DASHBOARD_READ_TOKEN", True, file_only=True),
    # What the front door must send beside the trusted header (trusted_header.py). File only, for the same reason.
    FileSetting("DASHBOARD_TRUSTED_HEADER_SECRET", True, file_only=True),
    FileSetting("DASHBOARD_PASS_HASH", True),
    FileSetting("SESSION_SECRET", True),
    FileSetting("QDRANT_API_KEY", True),
    FileSetting("MEMPG_PASSWORD", True),
    FileSetting("DECISIONS_PG_PASSWORD", True),
    # The MCP server's governance bridge key: the memory edit route's write screen.
    FileSetting("GOVERNANCE_API_KEY", True),
    # Makes the audit log's fingerprints (audit_text.py); the same key as the MCP server's.
    FileSetting("BPM_AUDIT_KEY", True),
    FileSetting("DASHBOARD_USER", False),
    FileSetting("MEMPG_USER", False),
    FileSetting("MEMPG_DB", False),
    FileSetting("DECISIONS_PG_USER", False),
    FileSetting("DECISIONS_PG_DB", False),
)


class SecretConfigError(Exception):
    """A configuration error. The message names variables only, never a value."""


def _components(variable: str, path: str) -> list[str]:
    # Absolute against the working directory (os.getcwd() is already physical), NOT
    # resolved: "" and "." dropped, ".." refused (its meaning depends on the links before
    # it). Same as src/no-follow-path.ts.
    if not path.startswith("/"):
        path = os.getcwd() + "/" + path
    parts = [c for c in path.split("/") if c not in ("", ".")]
    if ".." in parts:
        raise SecretConfigError(f"{variable}: the path has a '..' component; give it without one")
    return parts


def _is_link(name: str, dir_fd: int) -> bool:
    try:
        return stat.S_ISLNK(os.stat(name, dir_fd=dir_fd, follow_symlinks=False).st_mode)
    except OSError:
        return False


def _symlink_error(variable: str, component: str) -> SecretConfigError:
    # The component's path is configuration, never content; it says what to fix.
    return SecretConfigError(
        f"{variable}: {component} is a symbolic link; no part of a secret file's path may be one (give the real path)"
    )


def _open_no_follow(variable: str, path: str) -> int:
    """Open ``path`` read-only with no symbolic link in any component.

    Walks one descriptor at a time from "/": each directory is opened relative to the
    previous one with O_RDONLY | O_DIRECTORY | O_NOFOLLOW (openat(2)), the file with
    O_NOFOLLOW | O_NONBLOCK, so nothing is resolved twice and no component can be swapped
    for a link between a check and the open. The MCP server (src/no-follow-path.ts, no
    openat in Node) refuses the same paths; tests/fixtures/secret-file-paths.json.
    """
    parts = _components(variable, path)
    if not parts:
        raise SecretConfigError(f"{variable}: not a regular file")
    dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)
    fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_CLOEXEC", 0))
    try:
        for i, name in enumerate(parts):
            last = i == len(parts) - 1
            flags = (os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0)) if last else dir_flags
            try:
                nfd = os.open(name, flags, dir_fd=fd)
            except OSError as exc:
                code = _errname(exc)
                # ELOOP (Linux, macOS), EMLINK (FreeBSD), ENOTDIR (O_DIRECTORY checked first).
                if (last and code in ("ELOOP", "EMLINK")) or (
                    code in ("ELOOP", "EMLINK", "ENOTDIR") and _is_link(name, fd)
                ):
                    raise _symlink_error(variable, "/" + "/".join(parts[: i + 1])) from None
                raise SecretConfigError(f"{variable}: the file cannot be opened ({code})") from None
            os.close(fd)
            fd = nfd
        return fd
    except BaseException:
        os.close(fd)
        raise


def _read_secret_file(variable: str, path: str) -> str:
    # Fail closed where the platform lacks a flag: without O_NOFOLLOW a symbolic link would
    # be followed, without O_NONBLOCK a FIFO could hang startup, without O_DIRECTORY (or
    # openat) the directories of the path cannot be walked without following links. Same
    # rule as secret-env.ts.
    for name in ("O_NOFOLLOW", "O_NONBLOCK", "O_DIRECTORY"):
        if not isinstance(getattr(os, name, None), int):
            raise SecretConfigError(
                f"{variable}: this platform has no {name}, so a secret file cannot be opened safely; "
                "*_FILE is not supported here"
            )
    if os.open not in os.supports_dir_fd or os.stat not in os.supports_dir_fd:
        raise SecretConfigError(
            f"{variable}: this platform cannot open a file relative to a directory, so a secret file "
            "cannot be opened safely; *_FILE is not supported here"
        )
    # Opened once; everything below is checked on this descriptor, not the path.
    fd = _open_no_follow(variable, path)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise SecretConfigError(f"{variable}: not a regular file")
        perm = st.st_mode & 0o777
        if perm & SECRET_FILE_FORBIDDEN_BITS:
            raise SecretConfigError(
                f"{variable}: the file's mode {perm:04o} lets others in, or group or others write; "
                "use 0600, 0640, 0440 or 0400"
            )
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


# ---------------------------------------------------------------------------
# Placeholder refusal (opt-in). Checked:
# * every value supplied through <NAME>_FILE (using a file is the opt-in): it must not be
#   empty or whitespace-only and, for a credential, not a placeholder;
# * every name listed in BPM_REQUIRED_VARS (comma- or whitespace-separated): it must be set
#   (environment or file), not empty and, for a credential, not a placeholder.
# Nothing else is checked. The rule is the MCP server's (src/secret-env.ts); both suites
# read packages/mcp-server/tests/fixtures/secret-placeholders.json.
# ---------------------------------------------------------------------------
REQUIRED_VARS_SETTING = "BPM_REQUIRED_VARS"

_PLACEHOLDER_EXACT = frozenset({
    "changeme", "change-me", "change_me", "changeit", "password", "passwd", "secret",
    "admin", "memory", "postgres", "example", "placeholder", "test", "default", "todo",
})
_PLACEHOLDER_PATTERNS = tuple(re.compile(p) for p in (
    r"change[-_ ]?me",   # changeme-governance-key, please-change-me (init/ensure-secrets.sh: changeme-*)
    r"^bpm-dev-",        # the Qdrant key older releases published (init/ensure-secrets.sh: bpm-dev-*)
    r"^your[-_ ]",       # your-api-key, your_password
    r"<[^<>]*>",         # a template slot: <salt>, <your key here>
    r"^[.x*]+$",         # ..., xxxx, ****
))
_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")


def is_placeholder_secret(value: str) -> bool:
    """True when ``value`` is empty, whitespace-only or a known placeholder."""
    v = value.strip().lower()
    if not v or v in _PLACEHOLDER_EXACT:
        return True
    return any(p.search(v) for p in _PLACEHOLDER_PATTERNS)


def _parse_required(raw: str) -> list[str]:
    names = [n for n in re.split(r"[\s,]+", raw or "") if n]
    for n in names:
        if not _NAME.match(n):  # echoed in errors, so only a plain variable name is accepted
            raise SecretConfigError(f"{REQUIRED_VARS_SETTING} holds something that is not a variable name")
    return names


def _resolve_files(env: Mapping[str, str], settings: tuple[FileSetting, ...]) -> dict[str, str]:
    out: dict[str, str] = {}
    for setting in settings:
        file_var = setting.name + "_FILE"
        if setting.file_only and env.get(setting.name, ""):
            raise SecretConfigError(f"{setting.name} is read only from {file_var}; remove {setting.name} from the environment")
        path = env.get(file_var, "")
        if not path:
            continue
        if env.get(setting.name, ""):
            raise SecretConfigError(f"{setting.name} and {file_var} are both set; set only one")
        out[setting.name] = _read_secret_file(file_var, path)
    return out


def resolve(env: Mapping[str, str], settings: tuple[FileSetting, ...]) -> dict[str, str]:
    """Resolve every ``<NAME>_FILE`` in ``env`` and apply the opt-in checks.

    Returns only the names read from a file. Raises SecretConfigError naming the
    variable, never the value.
    """
    # Where each credential would go, before any secret file is read (credential_hosts.py).
    refusal = credential_hosts.destination_refusal(env)
    if refusal is not None:
        raise SecretConfigError(refusal)
    from_file = _resolve_files(env, settings)
    by_name = {s.name: s for s in settings}
    for name, v in from_file.items():
        if not v.strip():
            raise SecretConfigError(f"{name}_FILE: the file is empty")
        if by_name[name].secret and is_placeholder_secret(v):
            raise SecretConfigError(f"{name}_FILE: the file holds a placeholder, not a real value")
    for name in _parse_required(env.get(REQUIRED_VARS_SETTING, "")):
        setting = by_name.get(name)
        if setting is None:
            raise SecretConfigError(f"{REQUIRED_VARS_SETTING} names {name}, which this process does not read")
        v = from_file[name] if name in from_file else env.get(name)
        if v is None or not v.strip():
            raise SecretConfigError(f"{name} is required ({REQUIRED_VARS_SETTING}) but is not set")
        if setting.secret and is_placeholder_secret(v):
            raise SecretConfigError(f"{name} holds a placeholder, not a real value")
    return from_file


_loaded: dict[str, str] | None = None


def load(env: Mapping[str, str] | None = None) -> dict[str, str]:
    """Read the dashboard's ``*_FILE`` settings now (main.py calls this once, when it is
    imported) and keep them for :func:`value`. Raises SecretConfigError."""
    global _loaded
    _loaded = None
    _loaded = resolve(os.environ if env is None else env, DASHBOARD_FILE_SETTINGS)
    return _loaded


def from_file(name: str) -> str | None:
    """The value ``<name>_FILE`` supplied, or None. Never falls back to the environment."""
    return (_loaded if _loaded is not None else load()).get(name)


def value(name: str, default: str | None = None) -> str | None:
    """The file's content when ``<name>_FILE`` supplied it, else ``os.environ.get(name, default)``."""
    from_file = (_loaded if _loaded is not None else load()).get(name)
    if from_file is not None:
        return from_file
    return os.environ.get(name, default)


# DASHBOARD_PASS_HASH is a secret setting but not a credential: nothing accepts the hash
# in place of the password, so an answer is not searched for it.
_NOT_SENT_ANYWHERE = frozenset({"DASHBOARD_PASS_HASH"})


def held_secret_values() -> list[str]:
    """Every credential value this process holds right now: for each secret setting, the
    value read from its file (once the files were read) and the environment's value. It
    never reads a file and never raises, so the answer boundary (backend_errors.py) can
    ask on every answer. Same as secret-env.ts (heldSecretValues)."""
    out: list[str] = []
    loaded = _loaded or {}
    for setting in DASHBOARD_FILE_SETTINGS:
        if not setting.secret or setting.name in _NOT_SENT_ANYWHERE:
            continue
        for held in (loaded.get(setting.name), os.environ.get(setting.name)):
            if held:
                out.append(held)
    return out
