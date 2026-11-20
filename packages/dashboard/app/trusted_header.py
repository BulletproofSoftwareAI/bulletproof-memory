"""Trusted-header sign-in: the dashboard accepts a sign-in made at a front door.

A front door (a reverse proxy such as Caddy, in the bulletproofsoftware stack) signs the
user in once and passes the signed-in name to the dashboard in a request header. This
module holds the rules for that header; main.py's auth middleware applies them.

* OFF by default. On only when ``DASHBOARD_TRUSTED_HEADER_FILE`` names a file that is a
  regular file (no symbolic link in any component of its path: secret_files.py opens it
  one component at a time with O_NOFOLLOW), owned by uid 0, not writable by group or
  others, and holding exactly one header name matching ``^[A-Za-z0-9-]{1,64}$``
  (optionally followed by one line ending). A variable naming a file that fails any of
  these refuses to start; it never falls back to "on". Unset or empty: off. The file is
  read once, when main.py is imported.
* The header is honoured only on a connection whose socket peer is 127.0.0.1 or ::1
  (``request.client.host``; X-Forwarded-For is never read here). The image runs uvicorn
  with ``--no-proxy-headers`` so that uvicorn does not replace the peer with a value from
  X-Forwarded-For either.
* It maps only to DASHBOARD_USER, compared in constant time over SHA-256 digests. Any
  other value, an empty value, or more than one copy of the header counts as no header.
* No cookie is issued from it: it is checked on every request (main.py).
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
HEADER_NAME = re.compile(r"\A[A-Za-z0-9-]{1,64}\Z")
# Headers a client, a browser or an ordinary proxy sets on its own, or that this
# dashboard reads for something else. Naming one of them would make the identity depend
# on a value the front door does not own; refused at start.
RESERVED_NAMES = frozenset({
    "authorization", "proxy-authorization", "cookie", "host", "origin", "referer",
    "user-agent", "content-type", "content-length", "transfer-encoding", "connection",
    "upgrade", "te", "trailer", "expect", "forwarded", "x-forwarded-for",
    "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port", "x-real-ip",
})
MAX_FILE_BYTES = 256
# The owner the file must have. A module constant, not a setting: nothing outside this
# process can change it (the tests set it to their own uid to reach the later checks).
REQUIRED_OWNER_UID = 0
# Group or others write: refused. Read by anyone is allowed (the dashboard does not run
# as root, and a header name is not a secret).
FORBIDDEN_MODE_BITS = 0o022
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


def read_header_name(path: str) -> str:
    """The header name in ``path``, or SecretConfigError naming the setting and the
    rule that failed (never the file's content)."""
    _platform_check()
    fd = secret_files._open_no_follow(SETTING, path)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise secret_files.SecretConfigError(f"{SETTING}: not a regular file")
        if st.st_uid != REQUIRED_OWNER_UID:
            raise secret_files.SecretConfigError(
                f"{SETTING}: the file must be owned by uid {REQUIRED_OWNER_UID} (root); it is owned by uid {st.st_uid}"
            )
        perm = st.st_mode & 0o7777
        if perm & FORBIDDEN_MODE_BITS:
            raise secret_files.SecretConfigError(
                f"{SETTING}: the file's mode {perm & 0o777:04o} lets group or others write; use 0644 or 0444"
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
    name = read_header_name(path)
    if not dash_user:
        raise secret_files.SecretConfigError(f"{SETTING} is set but DASHBOARD_USER is empty")
    return name


def _digest(raw: bytes) -> bytes:
    return hashlib.sha256(raw).digest()


def signed_in_user(header_name: str | None, peer_host: str | None, values: list[str], dash_user: str) -> str | None:
    """``dash_user`` when the header signs this request in, else None.

    ``values`` are every copy of the header on the request, as Starlette decodes them
    (latin-1, so ``encode("latin-1")`` gives back the bytes on the wire).
    """
    if header_name is None or not dash_user:
        return None
    if peer_host not in LOOPBACK_PEERS:
        return None
    if len(values) != 1 or not values[0]:
        return None
    try:
        raw = values[0].encode("latin-1")
    except UnicodeEncodeError:
        return None
    if hmac.compare_digest(_digest(raw), _digest(dash_user.encode("utf-8"))):
        return dash_user
    return None
