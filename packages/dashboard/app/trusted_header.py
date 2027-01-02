"""Trusted-header sign-in: the dashboard accepts a sign-in made at a front door.

A front door (a reverse proxy such as Caddy, in the bulletproofsoftware stack) signs the
user in once and passes the signed-in name to the dashboard in a request header. This
module holds the rules for that header; main.py's auth middleware applies them.

* OFF by default. On only when ``DASHBOARD_TRUSTED_HEADER_FILE`` names a file that is a
  regular file with one link (no symbolic link in any component of its path: the path is
  opened one component at a time with O_NOFOLLOW), owned by uid 0, with no setuid,
  setgid, sticky, group or other write, or group or other execute bit, in directories
  that are each owned by uid 0 and not writable by group or others (or sticky), holding
  exactly one header name matching ``^[A-Za-z0-9-]{1,64}$`` (optionally followed by one
  line ending). DASHBOARD_USER must be set explicitly, and none of uvicorn's proxy-header
  variables may be set (PROXY_HEADERS_ENV). A variable naming a file that fails any of these refuses to start; it never
  falls back to "on". Unset or empty: off. The file is read once, when main.py is
  imported.
* The header is honoured only on a connection whose socket peer is 127.0.0.1 or ::1
  (``request.client.host``; X-Forwarded-For is never read here). The image runs uvicorn
  with ``--no-proxy-headers`` so that uvicorn does not replace the peer with a value from
  X-Forwarded-For either.
* It maps only to DASHBOARD_USER, compared in constant time over SHA-256 digests. Any
  other value, an empty value, or more than one copy of the header counts as no header.
* No cookie is issued from it: it is checked on every request, and with the mode on it
  is the only way in: main.py accepts no dashboard cookie and refuses the password form.
"""
from __future__ import annotations

import hashlib
import hmac
import os
import re
import stat
from typing import Mapping

import secret_files

SETTING = "DASHBOARD_TRUSTED_HEADER_FILE"
# The header name itself is configuration, read only from the file: a value in the
# environment is refused so that nobody believes the mode is on (or off) because of it.
REFUSED_ENV = "DASHBOARD_TRUSTED_HEADER"
# Optional: a secret the front door sends in SECRET_HEADER beside the user header, so that
# reaching the dashboard from loopback is not enough to sign in (secret_files.py reads it).
SECRET_SETTING = "DASHBOARD_TRUSTED_HEADER_SECRET_FILE"
SECRET_HEADER = "X-Dashboard-Proxy-Secret"
# Characters every proxy passes on unchanged in a header value, and too many to guess.
SECRET_VALUE = re.compile(r"\A[\x21-\x7e]{32,512}\Z")
HEADER_NAME = re.compile(r"\A[A-Za-z0-9-]{1,64}\Z")
# Headers a client, a browser or an ordinary proxy sets on its own, or that this
# dashboard reads for something else. Naming one of them would make the identity depend
# on a value the front door does not own; refused at start.
RESERVED_NAMES = frozenset({
    "authorization", "proxy-authorization", "cookie", "host", "origin", "referer",
    "user-agent", "content-type", "content-length", "transfer-encoding", "connection",
    "upgrade", "te", "trailer", "expect", "forwarded", "x-forwarded-for",
    "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port", "x-real-ip",
    SECRET_HEADER.lower(),
})
MAX_FILE_BYTES = 256
# The owner the file must have. A module constant, not a setting: nothing outside this
# process can change it (the tests set it to their own uid to reach the later checks).
REQUIRED_OWNER_UID = 0
# Refused on the file: setuid, setgid and sticky, group or other execute, group or other
# write. Read by anyone is allowed (the dashboard does not run as root, and a header name
# is not a secret; SECURITY.md).
FORBIDDEN_MODE_BITS = 0o7000 | 0o011 | 0o022
# Refused on a directory of the path, unless it is sticky: group or other write.
DIR_FORBIDDEN_BITS = 0o022
# uvicorn's list of peers whose X-Forwarded-For it believes, under both names it reads, and
# its switch for proxy headers. Set, the operator is running uvicorn with proxy headers in
# mind, and a widened list would let a forged X-Forwarded-For become the peer: refused with
# the mode on. The switch may say "off", in the words uvicorn's command line reads as off.
PROXY_HEADERS_ENV = ("FORWARDED_ALLOW_IPS", "UVICORN_FORWARDED_ALLOW_IPS", "UVICORN_PROXY_HEADERS")
PROXY_HEADERS_OFF = frozenset({"0", "false", "f", "no", "n", "off"})
LOOPBACK_PEERS = frozenset({"127.0.0.1", "::1"})


def _platform_check() -> None:
    # Same fail-closed rule as secret_files._read_secret_file: without these the path
    # cannot be opened without following a link.
    for name in ("O_NOFOLLOW", "O_NONBLOCK", "O_DIRECTORY"):
        if not isinstance(getattr(os, name, None), int):
            raise secret_files.SecretConfigError(
                f"{SETTING}: this platform has no {name}, so the file cannot be opened safely"
            )
    if os.open not in os.supports_dir_fd or os.stat not in os.supports_dir_fd:
        raise secret_files.SecretConfigError(
            f"{SETTING}: this platform cannot open a file relative to a directory, so the file "
            "cannot be opened safely"
        )


def _check_directory(fd: int, shown: str) -> None:
    """A directory of the path: owned by root (or the tests' REQUIRED_OWNER_UID), and not
    writable by group or others unless it is sticky (/tmp). Anyone who can write to a
    directory of the path can put another file, or a hard link to another root-owned
    file, in place of the one named."""
    st = os.fstat(fd)
    if st.st_uid not in (0, REQUIRED_OWNER_UID):
        raise secret_files.SecretConfigError(
            f"{SETTING}: the directory {shown} must be owned by uid 0 (root); it is owned by uid {st.st_uid}"
        )
    if st.st_mode & DIR_FORBIDDEN_BITS and not st.st_mode & stat.S_ISVTX:
        raise secret_files.SecretConfigError(
            f"{SETTING}: the directory {shown} is writable by group or others and not sticky"
        )


def _open_checked(path: str) -> int:
    """Open ``path`` read-only, one component at a time from "/" (openat with O_NOFOLLOW,
    as secret_files._open_no_follow does), checking each directory on its own descriptor
    before anything in it is opened."""
    parts = secret_files._components(SETTING, path)
    if not parts:
        raise secret_files.SecretConfigError(f"{SETTING}: not a regular file")
    cloexec = getattr(os, "O_CLOEXEC", 0)
    dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | cloexec
    file_flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | cloexec
    fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY | cloexec)
    try:
        _check_directory(fd, "/")
        for i, name in enumerate(parts):
            last = i == len(parts) - 1
            shown = "/" + "/".join(parts[: i + 1])
            try:
                nfd = os.open(name, file_flags if last else dir_flags, dir_fd=fd)
            except OSError as exc:
                code = secret_files._errname(exc)
                if (last and code in ("ELOOP", "EMLINK")) or (
                    code in ("ELOOP", "EMLINK", "ENOTDIR") and secret_files._is_link(name, fd)
                ):
                    raise secret_files._symlink_error(SETTING, shown) from None
                raise secret_files.SecretConfigError(f"{SETTING}: the file cannot be opened ({code})") from None
            os.close(fd)
            fd = nfd
            if not last:
                _check_directory(fd, shown)
        return fd
    except BaseException:
        os.close(fd)
        raise


def read_header_name(path: str) -> str:
    """The header name in ``path``, or SecretConfigError naming the setting and the
    rule that failed. The error never holds the file's content, except a reserved
    name (a well-known header name, not a secret)."""
    _platform_check()
    fd = _open_checked(path)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise secret_files.SecretConfigError(f"{SETTING}: not a regular file")
        if st.st_nlink != 1:
            raise secret_files.SecretConfigError(
                f"{SETTING}: the file has {st.st_nlink} hard links; it must have exactly one"
            )
        if st.st_uid != REQUIRED_OWNER_UID:
            raise secret_files.SecretConfigError(
                f"{SETTING}: the file must be owned by uid {REQUIRED_OWNER_UID} (root); it is owned by uid {st.st_uid}"
            )
        perm = st.st_mode & 0o7777
        if perm & FORBIDDEN_MODE_BITS:
            raise secret_files.SecretConfigError(
                f"{SETTING}: the file's mode {perm:04o} has a setuid, setgid, sticky, execute (group or "
                "others) or write (group or others) bit; use 0644 or 0444"
            )
        if st.st_size > MAX_FILE_BYTES:
            raise secret_files.SecretConfigError(f"{SETTING}: the file is larger than {MAX_FILE_BYTES} bytes")
        data = os.read(fd, MAX_FILE_BYTES + 1)
    except secret_files.SecretConfigError:
        raise
    except OSError as exc:
        raise secret_files.SecretConfigError(f"{SETTING}: the file cannot be read ({secret_files._errname(exc)})") from None
    finally:
        os.close(fd)
    # A file that grew past the limit after fstat is read in part and fails the name rule.
    if not data:
        raise secret_files.SecretConfigError(f"{SETTING}: the file is empty")
    # One name, optionally ended by one line ending; nothing else (no blank line, no
    # second name, no surrounding space).
    if data.endswith(b"\r\n"):
        data = data[:-2]
    elif data.endswith(b"\n"):
        data = data[:-1]
    try:
        name = data.decode("ascii")
    except UnicodeDecodeError:
        name = None
    if name is None or not HEADER_NAME.match(name):
        raise secret_files.SecretConfigError(
            f"{SETTING}: the file must hold exactly one header name of 1 to 64 letters, digits or '-'"
        )
    if name.lower() in RESERVED_NAMES:
        raise secret_files.SecretConfigError(
            f"{SETTING}: {name} is a header clients or proxies set themselves; choose a dedicated name"
        )
    return name


def resolve(env: Mapping[str, str], dash_user: str | None) -> str | None:
    """The configured header name, or None when the mode is off. Raises
    SecretConfigError when the setting is present but unusable."""
    if env.get(REFUSED_ENV, ""):
        raise secret_files.SecretConfigError(
            f"{REFUSED_ENV} is read only from {SETTING}; remove {REFUSED_ENV} from the environment"
        )
    path = env.get(SETTING, "")
    if not path:
        return None
    for name in PROXY_HEADERS_ENV:
        said = env.get(name)
        if said is None or (name == "UVICORN_PROXY_HEADERS" and said.strip().lower() in PROXY_HEADERS_OFF):
            continue
        raise secret_files.SecretConfigError(
            f"{SETTING} is set and so is {name}: with the trusted header, uvicorn must not "
            f"take the peer from X-Forwarded-For; unset {name} and run uvicorn with --no-proxy-headers"
        )
    if not (env.get("DASHBOARD_USER", "") or env.get("DASHBOARD_USER_FILE", "")):
        raise secret_files.SecretConfigError(
            f"{SETTING} is set but DASHBOARD_USER is not: set DASHBOARD_USER (or DASHBOARD_USER_FILE) "
            "explicitly, to the front door's operator account"
        )
    # An empty DASHBOARD_USER counts as unset above; an empty DASHBOARD_USER_FILE is
    # refused by secret_files. dash_user is therefore never empty here.
    name = read_header_name(path)
    if not dash_user:  # pragma: no cover - unreachable, kept so an empty name never signs in
        raise secret_files.SecretConfigError(f"{SETTING} is set but DASHBOARD_USER is empty")
    return name


def check_secret(header_name: str | None, secret: str | None) -> str | None:
    """``secret`` when it can be used, None when none is configured. Raises
    SecretConfigError naming the setting, never the value."""
    if secret is None:
        return None
    if header_name is None:
        raise secret_files.SecretConfigError(
            f"{SECRET_SETTING} is set but {SETTING} is not: the secret only goes with the trusted header; "
            "set both or neither"
        )
    if not SECRET_VALUE.match(secret):
        raise secret_files.SecretConfigError(
            f"{SECRET_SETTING}: the file must hold 32 to 512 printable ASCII characters without a space"
        )
    return secret


def _digest(raw: bytes) -> bytes:
    return hashlib.sha256(raw).digest()


def _one_value_equals(values: list[str], expected: str) -> bool:
    """Exactly one copy of a header, with this value; compared in constant time. The
    values are as Starlette decodes them (latin-1, so encoding gives back the bytes)."""
    if len(values) != 1 or not values[0]:
        return False
    try:
        raw = values[0].encode("latin-1")
    except UnicodeEncodeError:
        return False
    return hmac.compare_digest(_digest(raw), _digest(expected.encode("utf-8")))


def signed_in_user(header_name: str | None, peer_host: str | None, values: list[str], dash_user: str,
                   secret: str | None = None, secret_values: list[str] | None = None) -> str | None:
    """``dash_user`` when the header signs this request in, else None.

    ``values`` are every copy of the header on the request, ``secret_values`` every copy
    of SECRET_HEADER. That one counts only when a ``secret`` is configured.
    """
    if header_name is None or not dash_user:
        return None
    if peer_host not in LOOPBACK_PEERS:
        return None
    if secret is not None and not _one_value_equals(secret_values or [], secret):
        return None
    return dash_user if _one_value_equals(values, dash_user) else None
