"""Memory Dashboard — Visual interface for the Claude memory system."""

import contextvars
import asyncio
import hashlib
import inspect
import hmac
import json
import logging
import math
import os
import re
import secrets
import time
import unicodedata
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote

import asyncpg
import httpx
import yaml
from fastapi import FastAPI, Query, Request, HTTPException
from fastapi.exceptions import RequestValidationError
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from itsdangerous import URLSafeTimedSerializer
from markupsafe import Markup
from starlette.datastructures import FormData
from starlette.requests import ClientDisconnect
from starlette.routing import Match

import audit_text
import backend_errors
import discovery
import credential_hosts
import people
import secret_files
import team
import trusted_header
from backend_errors import (
    body_text_echoes_credential, echoes_credential, hold_credential, qdrant_answer_ok, qdrant_credential_answer,
    qdrant_error_answer, qdrant_malformed_answer, refuse_credential_rows, safe_backend_error,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(name)s] %(levelname)s: %(message)s",
)
logging.getLogger("httpx").setLevel(logging.WARNING)
log = logging.getLogger("memory-dashboard")


def _lg(value: object, limit: int = 200) -> str:
    """Render an untrusted value safe for a single log line.

    Login form fields and memory ids reach the log. Written verbatim, a CR/LF
    in one of them forges additional entries -- a failed login for
    "bob\\nINFO: Login successful for admin" would otherwise appear in the log
    as a successful admin login (CodeQL py/log-injection).
    """
    text = str(value)
    text = text.replace("\r", "\\r").replace("\n", "\\n")
    text = "".join(ch if ch.isprintable() else "\\x%02x" % ord(ch) for ch in text)
    return text[:limit] + ("…" if len(text) > limit else "")

config = {}
qdrant_url = ""
qdrant_api_key = ""
ollama_url = ""
# The MCP server's governance bridge (ASI06 P1: the edit route's write screen).
governance_url = ""
governance_api_key = ""
pg_pool: asyncpg.Pool | None = None
http_client: httpx.AsyncClient | None = None

# Decisions-log Postgres connection params (set during lifespan startup)
_pg_params: dict = {}

# memory Postgres pool (COLD tier, episodes, session_transcripts, operational)
mempg_pool: asyncpg.Pool | None = None
_mempg_params: dict = {}

# Credentials may come from <NAME>_FILE (secret_files.py). Read them before any setting
# below; a bad *_FILE setting refuses to start, naming the variable and never the value.
try:
    secret_files.load()
except secret_files.SecretConfigError as _exc:
    raise SystemExit(f"memory-dashboard: refusing to start: {_exc}") from None

# Auth config
DASH_USER = secret_files.value("DASHBOARD_USER", "admin")
DASH_PASS_HASH = secret_files.value("DASHBOARD_PASS_HASH", "")

# Trusted-header sign-in (trusted_header.py): off unless DASHBOARD_TRUSTED_HEADER_FILE
# names a root-owned file holding one header name. Read once, here; a file that fails a
# check refuses to start and never turns the mode on.
try:
    TRUSTED_HEADER = trusted_header.resolve(os.environ, DASH_USER)
except secret_files.SecretConfigError as _exc:
    log.error("refusing to start: %s", _exc)
    raise SystemExit(f"memory-dashboard: refusing to start: {_exc}") from None
if TRUSTED_HEADER is not None:
    # The line names the setting, not the header: the name is not a secret (SECURITY.md),
    # but it is half of what signs a loopback peer in, nothing reading the log needs it,
    # and logs travel further than the file it is read from (CodeQL
    # py/clear-text-logging-sensitive-data).
    log.info(
        "Trusted-header sign-in is on: the header named in %s, from a loopback peer, signs in "
        "as the dashboard user",
        trusted_header.SETTING,
    )

# Serving under a path prefix (a front door that shows these pages at, say, /memory/).
# The front door strips the prefix before it relays a request, so every route, the auth
# rules and the read-token routes keep matching the paths below unchanged; the prefix is
# used only to write URLs: links, fetches, redirects and the cookie's Path. Not uvicorn's
# --root-path: with it request.url.path would carry the prefix and the exact path checks
# below would stop matching. Unset or empty: no prefix, the pages are as before.
BASE_PATH_SETTING = "DASHBOARD_BASE_PATH"
_BASE_PATH_RE = re.compile(r"\A(/[a-z0-9-]{1,32})?\Z")
BASE_PATH = os.environ.get(BASE_PATH_SETTING, "")
if not _BASE_PATH_RE.match(BASE_PATH):
    raise SystemExit(
        f"memory-dashboard: refusing to start: {BASE_PATH_SETTING} must be empty or one path "
        "segment of 1 to 32 lower-case letters, digits or '-' after a '/' (for example /memory)"
    )

# Read-only mode: the pages show the store and change nothing in it. PUT, PATCH and
# DELETE are refused with 403 before any route runs (the only writes are PUT and DELETE
# /api/memories/{id}; POST reaches only /login and /api/search, which change no store),
# and the Memories page shows no Edit or Delete control. "true" or "false"; unset or
# empty is false; anything else refuses to start.
READ_ONLY_SETTING = "DASHBOARD_READ_ONLY"
_read_only_value = os.environ.get(READ_ONLY_SETTING, "")
if _read_only_value not in ("", "true", "false"):
    raise SystemExit(f"memory-dashboard: refusing to start: {READ_ONLY_SETTING} must be true or false")
READ_ONLY = _read_only_value == "true"
_READ_ONLY_REFUSED_METHODS = frozenset({"PUT", "PATCH", "DELETE"})
if READ_ONLY:
    log.info("Read-only mode is on: PUT, PATCH and DELETE are refused")

# The https address the dashboard is reached at. A person's key is typed there or on this machine only (people.py).
try:
    PUBLIC_ORIGIN = people.public_origin(os.environ)
except ValueError as _exc:
    raise SystemExit(f"memory-dashboard: refusing to start: {_exc}") from None

_SESSION_SECRET_MIN_LEN = 32


def _resolve_session_secret() -> str:
    """Return the session-cookie signing key; never an empty or short one.

    ``os.environ.get("SESSION_SECRET", default)`` returns ``""`` when the variable
    is set but empty (compose ``${SESSION_SECRET:-}``, the shipped ``.env.example``),
    which signed every cookie with an empty key: anyone could mint a valid
    ``admin`` session. Unset or empty now means a random per-process key
    (sessions end on restart); a set value shorter than 32 characters refuses
    to start rather than sign with a guessable key. Whitespace does not count:
    a whitespace-only value is treated as empty, and the length is measured
    without surrounding whitespace.
    """
    value = secret_files.value("SESSION_SECRET") or ""
    if not value.strip():
        log.warning(
            "SESSION_SECRET is not set; using a random per-process secret "
            "(sessions will not survive a restart)"
        )
        return secrets.token_hex(32)
    if len(value.strip()) < _SESSION_SECRET_MIN_LEN:
        raise SystemExit(
            f"SESSION_SECRET is shorter than {_SESSION_SECRET_MIN_LEN} characters; "
            "refusing to start. Generate one with: "
            'python3 -c "import secrets; print(secrets.token_hex(32))"'
        )
    return value


SESSION_SECRET = _resolve_session_secret()
# A random per-process key is in no setting, so the answer boundary is told of it here
# (backend_errors.py: no store's answer may carry a credential this process holds).
hold_credential(SESSION_SECRET)
_signer = URLSafeTimedSerializer(SESSION_SECRET)
SESSION_MAX_AGE = 86400 * 7  # 7 days


# Read-only token: a second credential class for a caller that only shows numbers
# (the bulletproofsoftware stack's home page). ``Authorization: Bearer <token>``, the
# token read from DASHBOARD_READ_TOKEN_FILE (never the environment, secret_files.py).
# Accepted on exactly these GET routes and refused with 403 everywhere else, even next
# to a valid session. /api/stats carries conflict_count; there is no conflicts route.
# Unset, nothing changes. Compared in constant time over SHA-256 digests; never logged.
_READ_TOKEN_ROUTES = frozenset({"/api/stats", "/api/recent", "/api/decisions"})
_READ_TOKEN_MIN_LEN = 32


def _resolve_read_token_digest() -> bytes | None:
    token = secret_files.from_file("DASHBOARD_READ_TOKEN")
    if token is None:
        return None
    if len(token.strip()) < _READ_TOKEN_MIN_LEN:
        raise SystemExit(
            f"memory-dashboard: refusing to start: DASHBOARD_READ_TOKEN_FILE holds a token shorter "
            f"than {_READ_TOKEN_MIN_LEN} characters"
        )
    return hashlib.sha256(token.encode()).digest()


_READ_TOKEN_DIGEST = _resolve_read_token_digest()
READ_TOKEN_CONFIGURED = _READ_TOKEN_DIGEST is not None


def _switch(name: str, default: bool) -> bool:
    """An on/off setting: true/1/on/yes or false/0/off/no (any case); empty is the default.
    Anything else refuses to start rather than guess (same rule as the server's REKOR_ENABLED)."""
    raw = (os.environ.get(name) or "").strip().lower()
    if not raw:
        return default
    if raw in ("true", "1", "on", "yes"):
        return True
    if raw in ("false", "0", "off", "no"):
        return False
    raise SystemExit(f"memory-dashboard: refusing to start: {name} must be true or false")


# /health's Memgraph probe. Off where no graph tier runs (it dialled
# host.docker.internal:7687 by default whether or not anything listened there).
MEMGRAPH_PROBE_ENABLED = _switch("MEMGRAPH_PROBE_ENABLED", True)


def _presents_read_token(request: Request) -> bool:
    """True only for ``Authorization: Bearer <the read token>``. Anything else (no header,
    another scheme such as a proxy's Basic auth, a wrong token) is not this class and is
    left to the session check."""
    if _READ_TOKEN_DIGEST is None:
        return False
    header = request.headers.get("authorization")
    if not header:
        return False
    scheme, _, credential = header.partition(" ")
    if scheme.lower() != "bearer" or not credential:
        return False
    return hmac.compare_digest(hashlib.sha256(credential.encode()).digest(), _READ_TOKEN_DIGEST)


# Work factor for new-format hashes. OWASP's 2023 PBKDF2-HMAC-SHA256 floor is
# 600k iterations; this is a login path hit by one operator, so the cost is
# irrelevant to us and meaningful to an attacker with the hash.
_PBKDF2_ITERATIONS = 600_000
_PBKDF2_PREFIX = "pbkdf2_sha256$"


def hash_password(password: str, *, iterations: int = _PBKDF2_ITERATIONS) -> str:
    """Produce a DASHBOARD_PASS_HASH value: pbkdf2_sha256$<iters>$<salt>$<hash>."""
    salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt), iterations)
    return f"{_PBKDF2_PREFIX}{iterations}${salt}${dk.hex()}"


def verify_password(password: str) -> bool:
    """Check a login password against DASHBOARD_PASS_HASH.

    Only ``pbkdf2_sha256$<iterations>$<salt>$<hash>`` is accepted: salted and
    slow, so a leaked hash cannot be reversed with a rainbow table or
    brute-forced at GPU speed. Generate one with ``hash_password`` — see
    docs/INSTALL.md.

    The bare 64-char SHA-256 digest this once accepted is no longer honoured.
    It was unsalted and fast, which is exactly what an attacker holding the
    env file wants, and keeping it meant a deployment could sit on the weak
    format indefinitely. A deployment still carrying one must regenerate the
    value; logins fail closed with a clear log line until it does.

    Comparison is ``hmac.compare_digest``; a plain ``==`` leaked the position
    of the first differing byte through timing.
    """
    if not DASH_PASS_HASH:
        return False

    if not DASH_PASS_HASH.startswith(_PBKDF2_PREFIX):
        log.warning(
            "DASHBOARD_PASS_HASH is not in pbkdf2_sha256 format; refusing all "
            "logins. Regenerate it with the helper in docs/INSTALL.md."
        )
        return False

    try:
        _, iterations, salt, expected = DASH_PASS_HASH.split("$", 3)
        dk = hashlib.pbkdf2_hmac(
            "sha256", password.encode(), bytes.fromhex(salt), int(iterations)
        )
    except (ValueError, TypeError):
        log.warning("DASHBOARD_PASS_HASH is malformed; refusing all logins")
        return False
    return hmac.compare_digest(dk.hex(), expected)


def create_session_token(username: str) -> str:
    return _signer.dumps(username)


def get_session_user(request: Request) -> str | None:
    token = request.cookies.get("session")
    if not token:
        return None
    try:
        user = _signer.loads(token, max_age=SESSION_MAX_AGE)
    except Exception:
        return None
    # Only the configured operator account can hold a session.
    if not isinstance(user, str) or not hmac.compare_digest(user.encode(), DASH_USER.encode()):
        return None
    return user


def get_trusted_header_user(request: Request) -> str | None:
    """DASH_USER when the trusted header signs this request in (trusted_header.py), else
    None. Checked on every request; nothing is stored and no cookie is issued."""
    if TRUSTED_HEADER is None:
        return None
    peer = request.client.host if request.client else None
    return trusted_header.signed_in_user(TRUSTED_HEADER, peer, request.headers.getlist(TRUSTED_HEADER), DASH_USER)


def get_request_user(request: Request) -> str | None:
    """The signed-in user. With the trusted header on, the header is the only way in: a
    dashboard cookie (one made before, or by anyone holding SESSION_SECRET) is not
    accepted, so the front door's session is the only one. Otherwise the cookie."""
    if TRUSTED_HEADER is not None:
        return get_trusted_header_user(request)
    return get_session_user(request)


_HEADER_MODE_LOGIN_REFUSED = (
    "Password sign-in is off: this dashboard is signed in through its front door "
    "(trusted header). Sign in there."
)


# Resolve files next to this module, so the app also starts outside the container
# (where it is not installed at /app). The image copies config.yaml into /app;
# a source checkout keeps it one level up, in packages/dashboard/.
_APP_DIR = Path(__file__).resolve().parent


def _default_config_path() -> str:
    for candidate in (_APP_DIR / "config.yaml", _APP_DIR.parent / "config.yaml"):
        if candidate.is_file():
            return str(candidate)
    return str(_APP_DIR / "config.yaml")


def load_config() -> dict:
    config_path = os.environ.get("CONFIG_PATH") or _default_config_path()
    with open(config_path) as f:
        return yaml.safe_load(f)


# What qdrant_request sends after qdrant_url: one or more "/"-led segments of
# unreserved or percent-encoded characters, and at most the one query callers use.
_QDRANT_QUERIES = frozenset({"wait=true"})
_QDRANT_TARGET_RE = re.compile(r"(?:/[A-Za-z0-9._~%-]*)+(?:\?wait=true)?")


async def qdrant_request(
    method: str, path: str, body: dict | None = None, timeout: float = 10
) -> dict:
    """Every Qdrant request of the app: a person's goes to the memory server, any other is under the team memory rule (team.py)."""
    if people.viewer() is not None:
        return await _person_read(method, path, body, timeout)
    return await team.guarded(method, path, body, lambda m, p, b: _qdrant_send(m, p, b, timeout))


async def _ask_server(method: str, path: str, key: str, body: dict | None, timeout: float = 10):
    """One request to the memory server with a person's key. `path` is one of the fixed ones of the callers."""
    return await http_client.request(method, f"{governance_url}{path}", headers={"x-api-key": key}, json=body, timeout=timeout,
                                     follow_redirects=False)  # a request carrying the key never follows one


async def _person_read(method: str, path: str, body: dict | None, timeout: float) -> dict:
    """A read of the store for the person who is signed in: the memory server makes it, and leaves out what they may not see."""
    read = people.as_read(method, path, body)
    if read is None:
        raise team.Refused("this store request is not a read")
    resp = await _ask_server("POST", "/person/read", people.viewer().key, read, timeout)
    if resp.status_code == 404:
        return qdrant_error_answer(404, {"status": {"error": backend_errors.QDRANT_MISSING_POINT if read["read"] == "point" else backend_errors.QDRANT_MISSING_COLLECTION}})
    return _qdrant_answer(resp, method, path)


async def _person_answer(path: str, body: dict, timeout: float = 30) -> JSONResponse:
    """The memory server's own answer to the person who is signed in."""
    try:
        resp = await _ask_server("POST", path, people.viewer().key, body, timeout)
        answer = resp.json()
    except Exception as e:  # noqa: BLE001 - no answer, whatever the reason
        log.warning("The memory server did not answer: %s", safe_backend_error(e, "memory server", "request"))
        return JSONResponse({"error": "The memory server did not answer."}, status_code=502)
    if not isinstance(answer, dict) or echoes_credential(answer):
        return JSONResponse({"error": "The memory server's answer cannot be shown."}, status_code=502)
    return JSONResponse(answer, status_code=resp.status_code)


_CHANGE_TAKES = 120  # seconds: a delete searches every collection


async def _person_change(memory_id: str, action: str, request: Request | None) -> JSONResponse:
    """A change by the person who is signed in. The memory server decides whether they may, and makes it."""
    if READ_ONLY:
        return JSONResponse({"error": "Forbidden: this dashboard is read-only here"}, status_code=403)
    root = _normalize_id(memory_id)
    if not _POINT_ID_RE.fullmatch(root):
        return JSONResponse({"error": "Memory not found"}, status_code=404)
    try:
        body = await request.json()
    except ValueError:
        body = None
    body = body if isinstance(body, dict) else {}
    sent = {"action": action, "id": root}
    if body.get("content_sha256") is not None and action != "take_back":  # the page sends it with every change; the server takes none here
        sent["content_sha256"] = body["content_sha256"]
    if action == "edit":
        sent["fields"] = {k: v for k, v in body.items() if k in _EDITABLE}
    answer = await _person_answer("/memory/change", sent, _CHANGE_TAKES)
    # Everybody's, and also when it failed: a part of it may be done.
    people.forget_answers()
    for kept in (_stats_cache, _project_graph_cache, routes_extended._col_cache):
        kept["data"] = None
    if answer.status_code == 502 and b"The memory server" in answer.body:
        return JSONResponse({"error": "It is not known whether the change was made. Load the memory again."}, status_code=502)
    return answer


async def _qdrant_send(method: str, path: str, body: dict | None, timeout: float) -> dict:
    """Make a request to the Qdrant REST API using persistent client. Only qdrant_request calls it."""
    # The target is built by concatenating qdrant_url and path, so path decides
    # what the final URL means. The dangerous shape is a path beginning "@":
    # "http://qdrant:6333" + "@evil.example/x" parses with qdrant:6333 demoted
    # to userinfo and evil.example as the host, which would send the request --
    # carrying the api-key header -- to that host. Verified with urlsplit; note
    # that a leading "//" does NOT move the host here, because qdrant_url
    # already supplies an authority. Rejected anyway, along with traversal and
    # control characters, since none of them belong in a rooted API path.
    # Callers always pass one, e.g. f"/collections/{collection}/points/search",
    # so the invariant is asserted rather than assumed of every future caller
    # (CodeQL py/partial-ssrf).
    if not isinstance(path, str) or not path.startswith("/"):
        raise ValueError(f"qdrant path must be rooted: {path!r}")
    if path.startswith("//") or path.startswith("/\\"):
        raise ValueError(f"qdrant path must not carry an authority: {path!r}")
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in path):
        raise ValueError("qdrant path must not contain control characters")
    if any(seg == ".." for seg in path.split("/")):
        raise ValueError(f"qdrant path must not traverse: {path!r}")
    # Segments hold names and ids a request can supply (a collection, a memory id).
    # Each is percent-encoded on its own, so a "#", "@", "\" or "%" inside one stays
    # part of that segment and cannot start a fragment or an authority, or decode
    # into a traversal at Qdrant ("%2e%2e" is sent as "%252e%252e"); a "?" splits off
    # a query, and the only query a caller sends is "wait=true". The allow-list
    # below then holds by construction (CodeQL py/partial-ssrf).
    route, sep, query = path.partition("?")
    if sep and query not in _QDRANT_QUERIES:
        raise ValueError(f"qdrant query not allowed: {path!r}")
    target = "/".join(quote(seg, safe="") for seg in route.split("/")) + sep + query
    if not _QDRANT_TARGET_RE.fullmatch(target):
        raise ValueError(f"qdrant path not allowed: {path!r}")
    url = f"{qdrant_url}{target}"

    client = http_client
    if client is None:
        # Fallback if called before lifespan (shouldn't happen)
        async with httpx.AsyncClient(timeout=timeout) as c:
            resp = await c.request(
                method,
                url,
                headers={"api-key": qdrant_api_key, "Content-Type": "application/json"},
                json=body,
                follow_redirects=False,  # a request carrying the key never follows one
            )
            return _qdrant_answer(resp, method, path)
    resp = await client.request(
        method,
        url,
        headers={"api-key": qdrant_api_key, "Content-Type": "application/json"},
        json=body,
        timeout=timeout,
        follow_redirects=False,  # a request carrying the key never follows one
    )
    return _qdrant_answer(resp, method, path)


def _qdrant_answer(resp, method: str = "GET", path: str = "/") -> dict:
    """A 2xx answer's JSON; for anything else only the status (and the two fixed "not
    found" texts callers branch on): Qdrant's own error text can hold the key it received
    (backend_errors.py)."""
    if 200 <= resp.status_code < 300:
        # The one boundary for a successful body (backend_errors.py): not JSON, or not
        # the shape this operation answers, is an error answer; nothing of it is kept.
        try:
            body = resp.json()
        except ValueError:
            return qdrant_malformed_answer(resp.status_code)
        if not qdrant_answer_ok(method, path, body):
            return qdrant_malformed_answer(resp.status_code)
        # A payload is stored data of the right type, and a store that was sent the key
        # can put it (or any credential this process holds) there: refused whole.
        if echoes_credential(body, (qdrant_api_key,)) or body_text_echoes_credential(
            getattr(resp, "text", None), (qdrant_api_key,)
        ):
            return qdrant_credential_answer(resp.status_code)
        return body
    try:
        body = resp.json()
    except ValueError:
        body = None
    return qdrant_error_answer(resp.status_code, body)


async def get_collection_count(collection: str, filter_: dict | None = None) -> int | None:
    """Point count for a collection with an optional filter; None when Qdrant did not
    answer it with a count (an error, a refusal, a malformed answer): unknown, never 0."""
    body = {"exact": True}
    if filter_:
        body["filter"] = filter_
    result = await qdrant_request("POST", f"/collections/{collection}/points/count", body)
    return discovery.answered_count(result)


async def _count_or_none(collection: str, filter_: dict | None = None) -> int | None:
    try:
        return await get_collection_count(collection, filter_=filter_)
    except Exception:
        return None


async def scroll_points(
    collection: str,
    limit: int = 100,
    offset: str | None = None,
    filter_: dict | None = None,
    with_vector: bool = False,
    order_by: dict | None = None,
) -> tuple[list, str | None]:
    """Scroll through collection points."""
    body = {"limit": limit, "with_payload": True, "with_vector": with_vector}
    if offset is not None:
        body["offset"] = offset
    if filter_:
        body["filter"] = filter_
    if order_by:
        body["order_by"] = order_by
    result = await qdrant_request("POST", f"/collections/{collection}/points/scroll", body)
    res = result.get("result", {})
    # A copy that its mover has not settled yet is not a memory: its source is still there (stored-text.ts UNFINISHED).
    return [p for p in res.get("points", []) if not (p.get("payload") or {}).get(_UNFINISHED)], res.get("next_page_offset")


async def search_points(
    collection: str,
    vector: list,
    limit: int = 20,
    score_threshold: float = 0.5,
    filter_: dict | None = None,
) -> list:
    """Search collection by vector similarity."""
    body = {
        "vector": vector,
        "limit": limit,
        "score_threshold": score_threshold,
        "with_payload": True,
    }
    if filter_:
        body["filter"] = filter_
    result = await qdrant_request("POST", f"/collections/{collection}/points/search", body)
    return [p for p in result.get("result", []) if not (p.get("payload") or {}).get(_UNFINISHED)]


async def embed_text(text: str) -> list | None:
    """Embed text via Ollama using persistent client."""
    model = config.get("embed_model", "nomic-embed-text")
    try:
        client = http_client
        if client is None:
            return None
        resp = await client.post(
            f"{ollama_url}/api/embed",
            json={"model": model, "input": text},
            timeout=15,
        )
        if resp.status_code == 200:
            data = resp.json()
            embeddings = data.get("embeddings", []) if isinstance(data, dict) else []
            # An embedding is a non-empty list of numbers; anything else is no embedding.
            if (isinstance(embeddings, list) and embeddings and isinstance(embeddings[0], list) and embeddings[0]
                    and all(isinstance(n, (int, float)) and not isinstance(n, bool) for n in embeddings[0])):
                return embeddings[0]
    except Exception as e:
        log.warning("Embed failed: %s", safe_backend_error(e, "Ollama", "embeddings"))
    return None


class GuardedConnection(asyncpg.Connection):
    """The connection class of both pools: the ONE place a PostgreSQL result leaves the
    driver. Rows are stored data, and a server that was sent the password can answer
    with it (or any credential this process holds) in a cell: such a result is refused
    whole with CredentialInAnswer, which every caller reports like any other backend
    failure (backend_errors.py). The app reads rows through these methods only: no
    cursor, prepared statement or COPY (tests/test_backend_answer_leak.py checks)."""

    async def fetch(self, *args, **kwargs):
        return refuse_credential_rows(await super().fetch(*args, **kwargs))

    async def fetchrow(self, *args, **kwargs):
        return refuse_credential_rows(await super().fetchrow(*args, **kwargs))

    async def fetchval(self, *args, **kwargs):
        return refuse_credential_rows(await super().fetchval(*args, **kwargs))

    async def fetchmany(self, *args, **kwargs):
        return refuse_credential_rows(await super().fetchmany(*args, **kwargs))

    async def execute(self, *args, **kwargs):
        # The command tag is the server's text too.
        return refuse_credential_rows(await super().execute(*args, **kwargs))


async def ensure_pg_pool() -> asyncpg.Pool | None:
    """Return the pg_pool, reconnecting if it's dead or None."""
    global pg_pool
    if pg_pool is not None:
        try:
            async with pg_pool.acquire() as conn:
                await conn.fetchval("SELECT 1")
            return team.guard_pool(pg_pool)
        except Exception:
            log.warning("Decisions DB pool health check failed, reconnecting")
            try:
                await pg_pool.close()
            except Exception:
                pass
            pg_pool = None

    if not _pg_params:
        return None

    try:
        pg_pool = await asyncpg.create_pool(**_pg_params)
        log.info("Decisions DB pool reconnected")
        return team.guard_pool(pg_pool)
    except Exception as e:
        log.warning("Decisions DB reconnect failed: %s", safe_backend_error(e, "postgres", "connect"))
        pg_pool = None
        return None


async def ensure_mempg_pool() -> asyncpg.Pool | None:
    """Return the memory Postgres pool, reconnecting if dead or None."""
    global mempg_pool
    if mempg_pool is not None:
        try:
            async with mempg_pool.acquire() as conn:
                await conn.fetchval("SELECT 1")
            return team.guard_pool(mempg_pool)
        except Exception:
            log.warning("memory Postgres pool health check failed, reconnecting")
            try:
                await mempg_pool.close()
            except Exception:
                pass
            mempg_pool = None

    if not _mempg_params:
        return None

    try:
        mempg_pool = await asyncpg.create_pool(**_mempg_params)
        log.info("memory Postgres pool reconnected")
        return team.guard_pool(mempg_pool)
    except Exception as e:
        log.warning("memory Postgres reconnect failed: %s", safe_backend_error(e, "postgres", "connect"))
        mempg_pool = None
        return None


@asynccontextmanager
async def lifespan(app: FastAPI):
    global config, qdrant_url, qdrant_api_key, ollama_url, pg_pool, http_client, mempg_pool
    global governance_url, governance_api_key
    config = load_config()
    qdrant_url = os.environ.get("QDRANT_URL", config.get("qdrant_url", "http://qdrant:6333"))
    # config.yaml can move the Qdrant URL: check the one really used (credential_hosts.py).
    refusal = credential_hosts.destination_refusal(os.environ, {"QDRANT_API_KEY": qdrant_url})
    if refusal is not None:
        raise secret_files.SecretConfigError(refusal)
    qdrant_api_key = secret_files.value("QDRANT_API_KEY", "")
    ollama_url = os.environ.get("OLLAMA_URL", config.get("ollama_url", "http://host.docker.internal:11434"))
    # Bound to its host by credential_hosts.py (checked in secret_files.load()).
    governance_url = (os.environ.get("GOVERNANCE_URL", "").strip()
                      or credential_hosts.CREDENTIAL_HOST_RULES["GOVERNANCE_API_KEY"].fallback).rstrip("/")
    governance_api_key = secret_files.value("GOVERNANCE_API_KEY", "")
    log.info("Dashboard starting — Qdrant: %s, Ollama: %s", qdrant_url.split("@")[-1], ollama_url)
    http_client = httpx.AsyncClient(timeout=30)

    # Store connection params for reconnect and create initial pool
    _pg_params.update(
        host=os.environ.get("DECISIONS_PG_HOST", "localhost"),
        port=int(os.environ.get("DECISIONS_PG_PORT", "5432")),
        user=secret_files.value("DECISIONS_PG_USER", "postgres"),
        password=secret_files.value("DECISIONS_PG_PASSWORD", ""),
        database=secret_files.value("DECISIONS_PG_DB", "postgres"),
        min_size=1,
        max_size=3,
        # A Postgres that accepts and never answers fails each statement after 30 s, so
        # the three pool slots come free again instead of every page waiting with no limit.
        command_timeout=30,
        connection_class=GuardedConnection,
    )
    try:
        pg_pool = await asyncpg.create_pool(**_pg_params)
        log.info("Decisions DB pool created")
    except Exception as e:
        log.warning("Decisions DB connection failed: %s", safe_backend_error(e, "postgres", "connect"))
        pg_pool = None

    # memory Postgres (memory system relational backend)
    _mempg_params.update(
        host=os.environ.get("MEMPG_HOST", "postgres"),
        port=int(os.environ.get("MEMPG_PORT", "5432")),
        user=secret_files.value("MEMPG_USER", "memory"),
        password=secret_files.value("MEMPG_PASSWORD", ""),
        database=secret_files.value("MEMPG_DB", "memory"),
        min_size=1,
        max_size=3,
        # A Postgres that accepts and never answers fails each statement after 30 s, so
        # the three pool slots come free again instead of every page waiting with no limit.
        command_timeout=30,
        connection_class=GuardedConnection,
    )
    try:
        mempg_pool = await asyncpg.create_pool(**_mempg_params)
        log.info("memory Postgres pool created")
    except Exception as e:
        log.warning("memory Postgres connection failed: %s", safe_backend_error(e, "postgres", "connect"))
        mempg_pool = None

    yield

    if http_client:
        await http_client.aclose()
    if pg_pool:
        await pg_pool.close()
    if mempg_pool:
        await mempg_pool.close()
    log.info("Dashboard shutting down")


# redirect_slashes off: Starlette's own redirect (/memories/ to /memories) is an absolute
# URL built from the request, without the prefix a front door strips, so it would leave
# the prefix. A path with a trailing slash is 404 instead.
app = FastAPI(docs_url=None, redoc_url=None, lifespan=lifespan, redirect_slashes=False)
templates = Jinja2Templates(directory=str(_APP_DIR / "templates"))
# Every template writes its URLs as {{ base }}/..., and its scripts as BASE + '/...'.
templates.env.globals["base"] = BASE_PATH
templates.env.globals["read_only"] = lambda: READ_ONLY or (team.known() and people.viewer() is None)
templates.env.globals["team_mode"] = team.known
templates.env.globals["person"] = people.viewer
templates.env.globals["page_value"] = lambda: people.viewer().page if people.viewer() else people.OPERATOR_PAGE
# The nonce attribute of every script element: in team mode the browser runs no other script (FrameHeaders).
templates.env.globals["nonce"] = lambda: Markup(f' nonce="{_policy.get()["nonce"]}"') if _policy.get()["strict"] else ""
# The pages' two third-party scripts (Chart.js, d3) are served from here, copied from
# their npm releases (static/vendor/README.md), never from another origin: on a front
# door's origin a script from a CDN would run with that origin's signed-in session.
app.mount("/static", StaticFiles(directory=str(_APP_DIR / "static")), name="static")

# Public paths that don't require auth
_PUBLIC_PATHS = {"/health", "/login", "/login/key", "/logout"}
# How strict the answer of this request is; FrameHeaders makes it, the middleware may turn "strict" on.
_policy: contextvars.ContextVar[dict] = contextvars.ContextVar("policy", default={"nonce": "", "strict": False})


def _at_base(path: str) -> str:
    """A URL path of this app as the browser must ask for it: under the prefix."""
    return BASE_PATH + path


# The routes that show or count rows of the memory Postgres, with those under /api/pg2/.
_ROW_ROUTES = {"/api/stats", "/api/sessions"}


async def _mempg_as_it_is():
    """The connections as they are: a page that needs none does not wait for a new one."""
    return mempg_pool


@app.middleware("http")
async def team_middleware(request: Request, call_next):
    """In team mode, also when only the store shows it, just the routes with an entry in team.ROUTES run.
    Defined before auth_middleware, so it runs after it. The public paths read no memory and do not ask the store."""
    path = request.url.path
    if not (path in _PUBLIC_PATHS or path.startswith("/static/")):
        await team.look(lambda m, p, b: _qdrant_send(m, p, b, 10))
        rows = path in _ROW_ROUTES or path.startswith("/api/pg2/")
        await team.look_at_rows(ensure_mempg_pool if rows else _mempg_as_it_is, rows)
    if team.known():
        _policy.get()["strict"] = True
    if not team.signs_in() or team.on():
        for route in app.router.routes:
            if route.matches(request.scope)[0] is Match.FULL:
                if not team.on():
                    if getattr(route, "path", "") in team.ONLY_IN_TEAM_MODE:
                        return JSONResponse({"error": "Not Found"}, status_code=404)
                    break
                reason = team.refusal(request.method, getattr(route, "path", ""))
                if reason and not team.known():
                    return JSONResponse({"error": team.not_read()}, status_code=503)
                if reason:
                    return JSONResponse({"error": reason}, status_code=403)
                break
    return await call_next(request)


@app.middleware("http")
async def auth_middleware(request: Request, call_next):
    path = request.url.path
    # Read-only mode refuses every write method first, whoever asks.
    if READ_ONLY and request.method in _READ_ONLY_REFUSED_METHODS:
        return JSONResponse({"error": "Forbidden: this dashboard is read-only here"}, status_code=403)
    # A presented read token is classified first, before the public-path bypass: it is
    # accepted on exactly the three GET routes and refused everywhere else, public
    # routes included.
    if _presents_read_token(request):
        if request.method == "GET" and path in _READ_TOKEN_ROUTES:
            return await call_next(request)
        return JSONResponse(
            {"error": "Forbidden: the read-only token is accepted only on GET /api/stats, /api/recent and /api/decisions"},
            status_code=403,
        )
    # Trusted-header mode: the password form issues no cookie (none would be accepted).
    if TRUSTED_HEADER is not None and path == "/login" and request.method not in ("GET", "HEAD"):
        return JSONResponse({"error": _HEADER_MODE_LOGIN_REFUSED}, status_code=403)
    if path in _PUBLIC_PATHS or path.startswith("/static/"):
        return await call_next(request)
    # With the header on, a person needs both: their session, and to come through the front door.
    session = people.find(request)
    if session is not None and TRUSTED_HEADER is not None and not get_trusted_header_user(request):
        session = None
    try:
        if session is not None and not await people.still(session, _ask_server):
            session = None
    except people.NoAnswer:
        said = "The memory server does not answer, so nothing can be shown now. You are still signed in. Try again in a moment."
        if path.startswith("/api/"):
            return JSONResponse({"error": said}, status_code=503)
        return HTMLResponse(f"<!doctype html><title>No answer</title><p>{said}</p>", status_code=503)
    people.answer_for(session)
    # In team mode the header alone says that somebody came through the front door, not who.
    user = session.person if session else None if TRUSTED_HEADER is not None and team.TEAM else get_request_user(request)
    if user and team.signs_in():
        writes = session is not None and request.method not in ("GET", "HEAD", "OPTIONS")
        if writes and people.own_origin(request, PUBLIC_ORIGIN) is None:
            return JSONResponse({"error": "Forbidden: this request does not come from a page of this dashboard."}, status_code=403)
        page = request.headers.get(people.PAGE_HEADER)
        if (page is not None or writes) and page != (session.page if session else people.OPERATOR_PAGE):
            return JSONResponse({"error": "Another person signed in here. Reload.", "other_person": True}, status_code=409)
    if not user:
        if path.startswith("/api/"):
            return JSONResponse({"error": "Unauthorized"}, status_code=401)
        return RedirectResponse(_at_base("/login"), status_code=307)
    return await call_next(request)


class BackendErrorBarrier:
    """The outermost layer but one (FrameHeaders wraps it): an exception that escapes a route never reaches
    the server, which would log it with its text (an asyncpg error carries the
    PostgreSQL server's message, detail and hint; any exception raised while handling a
    store's answer can quote it). It is logged by class only (backend_errors.py) and
    answered 500 with a fixed body."""

    def __init__(self, inner):
        self.inner = inner

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.inner(scope, receive, send)
            return
        started = False

        async def tracking_send(message):
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
            await send(message)

        try:
            await self.inner(scope, receive, tracking_send)
        except Exception as exc:  # noqa: BLE001 - every escaping exception, by design
            route = getattr(scope.get("route"), "path", None) or "an unrouted path"
            log.warning("Unhandled error in %s %s: %s", scope.get("method", "?"), _lg(route), safe_backend_error(exc))
            if not started:
                await JSONResponse({"error": "Internal error"}, status_code=500)(scope, receive, send)


# Added after every other middleware, so it wraps them (auth included) and every route.
app.add_middleware(BackendErrorBarrier)


class FrameHeaders:
    """Every answer may be shown in a frame only by a page of its own origin:
    ``Content-Security-Policy: frame-ancestors 'self'``, and ``X-Frame-Options:
    SAMEORIGIN`` for a browser that does not read frame-ancestors. A front door that
    shows these pages inside its own frame serves both from one origin. Added last, so
    it is the outermost layer and the barrier's own 500 carries them too.

    In team mode a page can show what a teammate wrote, next to the session of the one who reads
    it. So there the browser runs only scripts of this app (its own files, and the elements that
    carry the nonce of this one answer), sends requests only here, and keeps no copy."""

    HEADERS = (
        (b"content-security-policy", b"frame-ancestors 'self'"),
        (b"x-frame-options", b"SAMEORIGIN"),
    )

    def __init__(self, inner):
        self.inner = inner

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.inner(scope, receive, send)
            return

        policy = {"nonce": secrets.token_urlsafe(18), "strict": team.signs_in()}
        _policy.set(policy)
        fixed = scope.get("path", "").startswith("/static/")

        async def framed_send(message):
            if message["type"] == "http.response.start":
                own = list(self.HEADERS)
                if policy["strict"]:
                    own[0] = (own[0][0], (
                        f"default-src 'self'; script-src 'self' 'nonce-{policy['nonce']}'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
                        "connect-src 'self'; form-action 'self'; frame-ancestors 'self'; object-src 'none'; base-uri 'none'").encode())
                    if not fixed:
                        own.append((b"cache-control", b"no-store"))
                names = {k for k, _ in own}
                headers = [(k, v) for k, v in message.get("headers", []) if k.lower() not in names]
                message = {**message, "headers": headers + own}
            await send(message)

        await self.inner(scope, receive, framed_send)


app.add_middleware(FrameHeaders)


# ---------------------------------------------------------------------------
# Auth: Login / Logout
# ---------------------------------------------------------------------------
@app.get("/login", response_class=HTMLResponse)
async def login_page(request: Request, error: str = Query(None)):
    if team.signs_in() and (TRUSTED_HEADER is None or get_trusted_header_user(request)):
        if people.find(request):
            return RedirectResponse(_at_base("/"), status_code=307)
        return templates.TemplateResponse(request, "login.html", {
            "request": request, "error": people.ERRORS.get(error, people.ERRORS["invalid"]) if error else None, "with_key": True,
            "may_sign_in": people.may_sign_in_at(request, PUBLIC_ORIGIN), "with_password": TRUSTED_HEADER is None})
    if get_request_user(request):
        return RedirectResponse(_at_base("/"), status_code=307)
    if TRUSTED_HEADER is not None:
        return HTMLResponse(
            "<!doctype html><title>Sign in at the front door</title><p>"
            + _HEADER_MODE_LOGIN_REFUSED + "</p>",
            status_code=403,
        )
    return templates.TemplateResponse(request, "login.html", {
        "request": request, "error": people.ERRORS["busy" if error == "busy" else "invalid"] if error else None, "with_key": False, "with_password": True})


@app.post("/login/key")
async def login_with_key(request: Request):
    """Signing in as a person, with their own key of the memory server (people.py)."""
    if not team.signs_in():
        return JSONResponse({"error": "Not Found"}, status_code=404)
    if TRUSTED_HEADER is not None and not get_trusted_header_user(request):
        return JSONResponse({"error": _HEADER_MODE_LOGIN_REFUSED}, status_code=403)
    origin = people.own_origin(request, PUBLIC_ORIGIN)
    if origin is None:
        return JSONResponse({"error": "Forbidden: a key can be sent only from this dashboard's own sign-in page, over https or on this machine."}, status_code=403)
    form = await _short_form(request)
    key = form.get("key") if form is not None else None  # too long: answered like a key that is not valid
    sid, code = await people.sign_in(key if isinstance(key, str) else "", governance_api_key, _ask_server)
    if sid is None:
        log.warning("Sign-in with a key failed (%s)", code)
        return RedirectResponse(_at_base(f"/login?error={code}"), status_code=303)
    before = people.find(request)
    if before is not None:
        people.end(before)
    response = RedirectResponse(_at_base("/"), status_code=303)
    response.delete_cookie("session", path=BASE_PATH or "/")  # a browser is one person's, or the operator's, never both
    response.set_cookie(people.COOKIE, sid, httponly=True, samesite="strict", secure=origin.startswith("https:"), max_age=people.LONGEST, path=BASE_PATH or "/")
    log.info("A person signed in with a key")
    return response


@app.post("/logout/everywhere")
async def logout_everywhere():
    people.end_all(people.viewer().person)
    response = JSONResponse({"status": "ok"})
    response.delete_cookie(people.COOKIE, path=BASE_PATH or "/")
    return response


MAX_WAITING = 20  # passwords that wait to be checked; one more is answered "busy" at once
LONGEST_PASSWORD = 1024  # characters
LONGEST_FORM = 16 * 1024  # bytes: the longest password with every byte written as %XX, and the name
_password_turn = asyncio.Lock()
_waiting = 0


async def _short_form(request: Request) -> FormData | None:
    """The fields of a sign-in form, or None when it is too long: the rest of it is then not read."""
    body = bytearray()
    try:
        async for chunk in request.stream():
            if len(body) + len(chunk) > LONGEST_FORM:
                return None
            body += chunk
    except ClientDisconnect:
        raise HTTPException(status_code=400) from None

    async def read_already():
        return {"type": "http.request", "body": bytes(body), "more_body": False}
    return await Request(request.scope, read_already).form()


async def _login_fields(request: Request) -> tuple[str, str] | None:
    """Name and password of the form, or None when it is too long."""
    form = await _short_form(request)
    if form is None:
        return None
    username, password = form.get("username"), form.get("password")
    missing = [n for n, v in (("username", username), ("password", password)) if not isinstance(v, str) or not v]
    if missing:
        raise RequestValidationError([{"type": "missing", "loc": ("body", n), "msg": "Field required", "input": None} for n in missing])
    return (username, password) if len(password) <= LONGEST_PASSWORD else None


async def _password_is_right(password: str) -> bool | None:
    """None: too many wait already. The check is slow on purpose, so it runs beside the other requests, and one at a time."""
    global _waiting
    if _waiting >= MAX_WAITING:
        return None
    _waiting += 1
    try:
        await _password_turn.acquire()
    finally:
        _waiting -= 1
    try:
        return await asyncio.to_thread(verify_password, password)
    finally:
        _password_turn.release()


@app.post("/login")
async def login_submit(request: Request):
    if people.from_elsewhere(request, PUBLIC_ORIGIN, strict=team.signs_in()):
        return JSONResponse({"error": "Forbidden: this request does not come from this dashboard's own sign-in page."}, status_code=403)
    fields = await _login_fields(request)
    if fields is None:
        log.warning("Login refused: the form or the password is too long")
        return RedirectResponse(_at_base("/login?error=invalid"), status_code=303)
    username, password = fields
    right = await _password_is_right(password) if username == DASH_USER else False
    if right is None:
        log.warning("Login refused: too many passwords wait to be checked")
        return RedirectResponse(_at_base("/login?error=busy"), status_code=303)
    if right:
        token = create_session_token(username)
        response = RedirectResponse(_at_base("/"), status_code=303)
        response.set_cookie(
            "session", token,
            httponly=True,
            samesite="strict",
            max_age=SESSION_MAX_AGE,
            path=BASE_PATH or "/",
        )
        before = people.find(request)
        if before is not None:
            people.end(before)
        if people.COOKIE in request.cookies:
            response.delete_cookie(people.COOKIE, path=BASE_PATH or "/")
        log.info("Login successful for %s", _lg(username))
        return response
    log.warning("Login failed for %s", _lg(username))
    return RedirectResponse(_at_base("/login?error=invalid"), status_code=303)


@app.get("/logout")
async def logout(request: Request):
    # Ends the dashboard's own cookie session only. With the trusted header on there is
    # none (no cookie is accepted): the next request carries the header again and is
    # signed in again. The front door owns that session, and signing out there is what
    # ends it. Harmless either way.
    response = RedirectResponse(_at_base("/login"), status_code=303)
    response.delete_cookie("session", path=BASE_PATH or "/")
    session = people.find(request)
    if session is not None:
        people.end(session)
    if people.COOKIE in request.cookies:
        response.delete_cookie(people.COOKIE, path=BASE_PATH or "/")
    return response


# ---------------------------------------------------------------------------
# Health
# ---------------------------------------------------------------------------
@app.get("/health")
async def health():
    qdrant_ok = False
    try:
        result = await qdrant_request("GET", "/collections")
        qdrant_ok = "error" not in result and result.get("status") == "ok"
    except Exception:
        pass

    ollama_ok = False
    try:
        async with httpx.AsyncClient(timeout=3) as client:
            resp = await client.get(f"{ollama_url}/api/tags")
            ollama_ok = resp.status_code == 200
    except Exception:
        pass

    pool = await ensure_pg_pool()
    decisions_ok = pool is not None

    # Optional n8n health probe. Disabled unless N8N_HEALTH_URL is set.
    n8n_ok = False
    n8n_health_url = os.environ.get("N8N_HEALTH_URL", "")
    if n8n_health_url:
        try:
            async with httpx.AsyncClient(timeout=3) as client:
                resp = await client.get(n8n_health_url)
                n8n_ok = resp.status_code == 200
        except Exception:
            pass

    # memory Postgres + DRM canary
    mempg = await ensure_mempg_pool()
    mempg_ok = mempg is not None
    canary_ok = False
    if mempg is not None:
        try:
            async with mempg.acquire() as conn:
                await conn.fetchval("SELECT count(*) FROM audit.memory_health")
            canary_ok = True
        except Exception:
            canary_ok = False

    # Memgraph (bolt) reachability — TCP connect only. MEMGRAPH_PROBE_ENABLED=false (no
    # graph tier) skips it: nothing is dialled and the field reads "disabled".
    memgraph_ok = False
    if MEMGRAPH_PROBE_ENABLED:
        memgraph_host = os.environ.get("MEMGRAPH_HOST", "host.docker.internal")
        memgraph_port = int(os.environ.get("MEMGRAPH_PORT", "7687"))
        try:
            reader, writer = await asyncio.wait_for(
                asyncio.open_connection(memgraph_host, memgraph_port), timeout=2
            )
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass
            memgraph_ok = True
        except Exception:
            memgraph_ok = False

    all_ok = qdrant_ok and decisions_ok and mempg_ok
    return {
        "status": "ok" if all_ok else "degraded",
        "qdrant": "ok" if qdrant_ok else "unreachable",
        "ollama": "ok" if ollama_ok else "unreachable",
        "decisions_db": "ok" if decisions_ok else "unreachable",
        "claude_memory_pg": "ok" if mempg_ok else "unreachable",
        "drm_canary": "ok" if canary_ok else "unreachable",
        "memgraph": ("ok" if memgraph_ok else "unreachable") if MEMGRAPH_PROBE_ENABLED else "disabled",
        # Optional, like Memgraph: "disabled" when N8N_HEALTH_URL is unset (not part of this
        # install), so an install without n8n is never reported as unreachable.
        "n8n": ("ok" if n8n_ok else "unreachable") if n8n_health_url else "disabled",
    }


# ---------------------------------------------------------------------------
# Pages
# ---------------------------------------------------------------------------
@app.get("/", response_class=HTMLResponse)
async def home_page(request: Request):
    return templates.TemplateResponse(request, "dashboard.html", {"request": request})


@app.get("/memories", response_class=HTMLResponse)
async def memories_page(request: Request):
    return templates.TemplateResponse(request, "memories.html", {"request": request})


@app.get("/search", response_class=HTMLResponse)
async def search_page(request: Request):
    return templates.TemplateResponse(request, "search.html", {"request": request})


@app.get("/graph", response_class=HTMLResponse)
async def graph_page(request: Request):
    return templates.TemplateResponse(request, "graph.html", {"request": request})


@app.get("/decisions", response_class=HTMLResponse)
async def decisions_page(request: Request):
    return templates.TemplateResponse(request, "decisions.html", {"request": request})


@app.get("/analytics", response_class=HTMLResponse)
async def analytics_page(request: Request):
    return templates.TemplateResponse(request, "analytics.html", {"request": request})


@app.get("/tiers", response_class=HTMLResponse)
async def tiers_page(request: Request):
    return templates.TemplateResponse(
        request,
        "summary.html",
        {"request": request, "active": "tiers", "page_title": "Tiers",
         "api_endpoint": "/api/tiers"},
    )


@app.get("/knowledge", response_class=HTMLResponse)
async def knowledge_page(request: Request):
    return templates.TemplateResponse(
        request,
        "summary.html",
        {"request": request, "active": "knowledge", "page_title": "Knowledge",
         "api_endpoint": "/api/knowledge"},
    )


@app.get("/governance", response_class=HTMLResponse)
async def governance_page(request: Request):
    return templates.TemplateResponse(
        request,
        "summary.html",
        {"request": request, "active": "governance", "page_title": "Governance",
         "api_endpoint": "/api/governance"},
    )


@app.get("/sessions", response_class=HTMLResponse)
async def sessions_page(request: Request):
    return templates.TemplateResponse(request, "sessions.html", {"request": request})


@app.get("/explorer", response_class=HTMLResponse)
async def explorer_page(request: Request):
    return templates.TemplateResponse(request, "explorer.html", {"request": request})


@app.get("/system", response_class=HTMLResponse)
async def system_page(request: Request):
    return templates.TemplateResponse(request, "system.html", {"request": request})


# ---------------------------------------------------------------------------
# API: Stats
# ---------------------------------------------------------------------------
# Stats scrolls all of claude_memories (~22k points), so cache the result
# briefly — Analytics + Dashboard both poll this on load.
_stats_cache: dict = {"data": None, "ts": 0.0}
_STATS_TTL = 60  # seconds
_STATS_UNREAD_TTL = 10  # seconds: an answer that could not read something is asked again soon


_TOP_LABEL = "the most accessed memories"


def _top_accessed(points: list) -> list[tuple[str, dict]]:
    """The 15 most used of these memories: id, and what the page shows of it."""
    top = []
    for pt in points:
        payload = pt.get("payload") or {}
        ac = payload.get("access_count", 0)
        if ac > 0:
            top.append((pt.get("id"), {
                "content": (payload.get("content", "") or "")[:150],
                "type": payload.get("type", "fact"),
                "project": payload.get("project", "global"),
                "access_count": ac,
                "is_meta": bool(payload.get("is_meta_memory")),
            }))
    top.sort(key=lambda x: x[1]["access_count"], reverse=True)
    return top[:15]


async def _with_texts_of_now(kept: dict) -> dict:
    """Kept numbers of a team, with the texts read again: their owner may have taken one back, edited or deleted it since,
    also with a tool, of which the dashboard hears nothing. Without an answer no text is shown."""
    data, ids = kept["data"], kept["top"]
    if not ids:
        return data
    try:
        got = (await qdrant_request("POST", f"/collections/{kept['collection']}/points", {"ids": ids, "with_payload": True})).get("result")
        if not isinstance(got, list):
            raise StoreReadError("no list of memories")
    except Exception as e:  # noqa: BLE001 - no answer, whatever the reason
        log.warning("The most accessed memories could not be read: %s", safe_backend_error(e, "Qdrant", "points"))
        return {**data, "unread": [*data["unread"], _TOP_LABEL]}
    return {**data, "top_accessed": [shown for _, shown in _top_accessed(got)]}


@app.get("/api/stats")
async def api_stats():
    now, audience = time.time(), team.audience()
    kept = team.cache("stats", _stats_cache)
    if kept["data"] is not None and audience and kept.get("audience") == audience and now - kept["ts"] < kept.get("ttl", _STATS_TTL):
        return kept["data"] if audience != "team" else await _with_texts_of_now(dict(kept))
    collections = config.get("collections", {})
    # A number that could not be read is null here, never 0, and its label is listed in
    # "unread", which the pages show. A collection Qdrant listed without it is absent
    # from "counts" ("not in this store"); when Qdrant gave no listing at all,
    # "collections_answered" is false and nothing is known about any of them.
    unread: list[str] = []
    counts: dict = {}
    try:
        listing = await qdrant_request("GET", "/collections")
    except Exception:
        listing = None
    collections_answered = discovery.is_collection_listing(listing)
    live: dict = {}
    if collections_answered:
        try:
            for col in await discovery.list_collections(qdrant_request, config.get("categories", {}), listing=listing):
                live[col["name"]] = col["count"] if col["count"] >= 0 else None
        except Exception:
            collections_answered = False
    if not collections_answered:
        unread.append("the collection list")
    for key, name in collections.items():
        if not collections_answered:
            counts[key] = None
        elif name in live:
            counts[key] = live[name]
    # Every live collection keyed by its own name too, for the cards beyond the shim above.
    for name, n in live.items():
        counts.setdefault(name, n)
    if collections_answered and any(n is None for n in live.values()):
        unread.append("the counts of " + ", ".join(sorted(k for k, n in live.items() if n is None)))

    # Type breakdown
    long_term = collections.get("long_term", "claude_memories")
    # Qdrant listed its collections without this one: it holds nothing, so its breakdowns
    # are a true 0 and its scroll is empty, not unread.
    long_term_missing = collections_answered and long_term not in live
    type_counts = {}
    for mem_type in config.get("memory_types", []):
        type_counts[mem_type] = 0 if long_term_missing else await _count_or_none(
            long_term, filter_={"must": [{"key": "type", "match": {"value": mem_type}}]})
    if any(n is None for n in type_counts.values()):
        unread.append("the type breakdown")

    # Top projects. Every page of the scroll must be a real answer: a failed page would
    # otherwise end the scroll early and every number below would be too low.
    project_counts = {}
    all_points: list = []
    scroll_answered = True
    offset = None
    while not long_term_missing:
        body = {"limit": 100, "with_payload": True, "with_vector": False}
        if offset is not None:
            body["offset"] = offset
        try:
            res = await qdrant_request("POST", f"/collections/{long_term}/points/scroll", body)
        except Exception:
            res = None
        result = res.get("result") if isinstance(res, dict) else None
        if not isinstance(result, dict) or not isinstance(result.get("points"), list):
            scroll_answered = False
            break
        all_points.extend(result["points"])
        offset = result.get("next_page_offset")
        if offset is None:
            break
    if not scroll_answered:
        all_points = []
        unread.append("the memories (projects, timeline, meta-memories, stale, conflicts, most accessed)")

    for pt in all_points:
        project = pt.get("payload", {}).get("project", "unknown")
        project_counts[project] = project_counts.get(project, 0) + 1

    top_projects = sorted(project_counts.items(), key=lambda x: x[1], reverse=True)[:15]

    # Sensitivity breakdown
    sensitivity_counts = {}
    for level in ["public", "internal", "sensitive", "restricted"]:
        sensitivity_counts[level] = 0 if long_term_missing else await _count_or_none(
            long_term, filter_={"must": [{"key": "sensitivity", "match": {"value": level}}]})
    if any(n is None for n in sensitivity_counts.values()):
        unread.append("the sensitivity breakdown")

    # Timeline (group by date from created_at)
    timeline = {}
    for pt in all_points:
        payload = pt.get("payload", {})
        created = payload.get("created_at", "")
        if created:
            try:
                day = created[:10]
                timeline[day] = timeline.get(day, 0) + 1
            except Exception:
                pass

    timeline_sorted = sorted(timeline.items())[-30:]  # Last 30 days with data

    # PRTM metrics: meta-memories, top accessed, stale, pipeline
    meta_count = 0
    stale_count = 0
    conflict_count = 0
    thirty_days_ago = datetime.now(timezone.utc).timestamp() - 30 * 86400
    for pt in all_points:
        payload = pt.get("payload", {})
        if payload.get("is_meta_memory"):
            meta_count += 1
        cs = payload.get("conflict_status")
        if cs and cs not in ("none", "resolved", "clear", ""):
            conflict_count += 1
        if payload.get("access_count", 0) == 0:
            created_ts = 0
            try:
                created_ts = datetime.fromisoformat(
                    payload.get("created_at", "2099-01-01").replace("Z", "+00:00")
                ).timestamp()
            except Exception:
                pass
            if created_ts < thirty_days_ago:
                stale_count += 1

    top_accessed = _top_accessed(all_points)

    # Pipeline: unprocessed/processed transcript counts.
    # session_transcripts lives in memory Postgres (memory.session_transcripts),
    # not Qdrant. "Processed" = extraction_tier has been assigned.
    unprocessed = None
    processed = None
    try:
        mempg = None if team.rows_hidden() else await ensure_mempg_pool()
        if mempg:
            async with mempg.acquire() as conn:
                unprocessed = await conn.fetchval(
                    "SELECT count(*) FROM memory.session_transcripts WHERE extraction_tier IS NULL"
                )
                processed = await conn.fetchval(
                    "SELECT count(*) FROM memory.session_transcripts WHERE extraction_tier IS NOT NULL"
                )
    except Exception:
        unprocessed = processed = None
    if unprocessed is None or processed is None:
        unprocessed = processed = None
        unread.append("the transcript pipeline" + (" (not shown in team mode)" if team.known() else ""))

    # Tier counts (live, across the hot/warm/cold pipeline)
    tier_counts = {}
    for key, col in [
        ("hot", "memories_hot"), ("warm", "memories_warm"), ("cold", "memories_cold"),
        ("long_term", long_term), ("short_term", "short_term_memory"),
        ("working", "working_memory"),
    ]:
        # A tier collection Qdrant listed without it holds nothing: 0 is true there.
        if collections_answered and col not in live:
            tier_counts[key] = 0
        else:
            tier_counts[key] = await _count_or_none(col)
    if any(n is None for n in tier_counts.values()):
        unread.append("the tier counts")
    hot_count = tier_counts.get("hot")

    # RAG corpora (large document stores)
    corpora = {}
    for col in ["obsidian_docs", "file_search"]:
        if collections_answered and col not in live:
            corpora[col] = 0
        else:
            corpora[col] = await _count_or_none(col)
    if any(n is None for n in corpora.values()):
        unread.append("the document corpora")

    result = {
        "counts": counts,
        "type_breakdown": type_counts,
        "top_projects": top_projects,
        "sensitivity": sensitivity_counts,
        "timeline": timeline_sorted,
        "meta_count": meta_count if scroll_answered else None,
        "stale_count": stale_count if scroll_answered else None,
        "conflict_count": conflict_count if scroll_answered else None,
        "hot_count": hot_count,
        "tier_counts": tier_counts,
        "corpora": corpora,
        "top_accessed": [shown for _, shown in top_accessed],
        "pipeline": {
            "unprocessed": unprocessed,
            "processed": processed,
        },
        "collections_answered": collections_answered,
        "unread": unread,
    }
    # An answer with every number read is kept for a minute; one that could not read
    # something for 10 s only, so it is asked again soon but a degraded store is not
    # scrolled in full on every load.
    # Of a team's memories no text is kept, only which ones they were (_with_texts_of_now).
    if audience:
        kept.update(data=result if audience != "team" else {**result, "top_accessed": []}, audience=audience, top=[i for i, _ in top_accessed],
                    collection=long_term, ts=time.time(), ttl=_STATS_TTL if not unread else _STATS_UNREAD_TTL)
    return result


# The most scroll requests one view of the Memories page in time order may make: 1000 ids each,
# so two million memories. A store beyond that, or a scroll that never ends, is an empty page.
MEMORIES_SCAN_MAX_PAGES = 2000


async def _points_by_created_at(
    collection: str, filter_: dict | None, newest_first: bool, start: int, count: int,
) -> list:
    """Points ``start .. start + count`` of the matches, ordered by ``created_at``.

    Qdrant cannot order them (the index on created_at is a keyword index), so the id and
    created_at of every match are read, 1000 at a time, and sorted here; only the points
    of the wanted page are then fetched whole. Points with no created_at sort as the
    oldest; equal times are ordered by id, so paging is stable. A Qdrant error answer is
    an empty page and a log line of fixed words (backend_errors.py). So is a scroll that
    does not end: one that names an offset it named before, or that is longer than
    MEMORIES_SCAN_MAX_PAGES requests."""
    keys: list[tuple[str, str, object]] = []
    offset = None
    asked: set[str] = set()
    while True:
        if len(asked) >= MEMORIES_SCAN_MAX_PAGES or repr(offset) in asked:
            log.warning("Memories: Qdrant's scroll did not end")
            return []
        asked.add(repr(offset))
        body: dict = {"limit": 1000, "with_payload": ["created_at"], "with_vector": False}
        if offset is not None:
            body["offset"] = offset
        if filter_:
            body["filter"] = filter_
        resp = await qdrant_request("POST", f"/collections/{collection}/points/scroll", body)
        err = _qdrant_error(resp)
        if err:
            if err != "missing":  # a stack whose collections are not initialised yet holds no memories
                log.warning("Memories: Qdrant answered an error to the scroll")
            return []
        result = resp["result"] if isinstance(resp["result"], dict) else {}
        for pt in result.get("points") or []:
            created = (pt.get("payload") or {}).get("created_at")
            keys.append((created if isinstance(created, str) else "", str(pt.get("id")), pt.get("id")))
        offset = result.get("next_page_offset")
        if offset is None:
            break

    keys.sort(key=lambda k: (k[0], k[1]), reverse=newest_first)
    wanted = [k[2] for k in keys[start : start + count]]
    if not wanted:
        return []
    resp = await qdrant_request(
        "POST", f"/collections/{collection}/points",
        {"ids": wanted, "with_payload": True, "with_vector": False},
    )
    if _qdrant_error(resp):
        log.warning("Memories: Qdrant answered an error to the retrieve")
        return []
    found = {str(pt.get("id")): pt for pt in (resp["result"] if isinstance(resp["result"], list) else [])}
    return [found[str(i)] for i in wanted if str(i) in found]


# ---------------------------------------------------------------------------
# API: Memories (paginated)
# ---------------------------------------------------------------------------
@app.get("/api/memories")
async def api_memories(
    page: int = Query(1, ge=1),
    mem_type: str = Query(None),
    project: str = Query(None),
    tag: str = Query(None),
    temporal_class: str = Query(None),
    sensitivity: str = Query(None),
    sort: str = Query("created_at", pattern="^(created_at|type|project|temporal_class|sensitivity|access_count)$"),
    order: str = Query("desc", pattern="^(asc|desc)$"),
):
    collections = config.get("collections", {})
    long_term = collections.get("long_term", "claude_memories")
    page_size = config.get("page_size", 25)

    must_filters = []
    if mem_type:
        must_filters.append({"key": "type", "match": {"value": mem_type}})
    if project:
        must_filters.append({"key": "project", "match": {"value": project}})
    if tag:
        must_filters.append({"key": "tags", "match": {"value": tag}})
    if temporal_class:
        must_filters.append({"key": "temporal_class", "match": {"value": temporal_class}})
    if sensitivity:
        must_filters.append({"key": "sensitivity", "match": {"value": sensitivity}})

    filter_ = {"must": must_filters} if must_filters else None

    # None when Qdrant did not answer the count (discovery.answered_count): the page says
    # so, and pages on while a page is full, instead of reading 0.
    count_body = {"exact": True, **({"filter": filter_} if filter_ else {})}
    count_answer = await qdrant_request("POST", f"/collections/{long_term}/points/count", count_body)
    total = discovery.answered_count(count_answer)
    # Qdrant's "Not found: Collection" is an answer: it is not in the store, so it holds
    # 0. Any other 404 (a proxy, a wrong path) is not, and stays unknown.
    if total is None and _qdrant_error(count_answer) == "missing":
        total = 0

    start = (page - 1) * page_size
    if sort == "created_at":
        # No order_by: created_at carries a keyword index (init-collections-v3.sh), which
        # Qdrant refuses to order by. That refusal left this table empty on every install
        # until another column was clicked.
        page_points = await _points_by_created_at(long_term, filter_, order == "desc", start, page_size)
    else:
        # Scroll to the right page offset
        all_points = []
        offset = None
        needed = page * page_size
        while len(all_points) < needed:
            batch_size = min(100, needed - len(all_points))
            points, next_offset = await scroll_points(
                long_term, limit=batch_size, offset=offset, filter_=filter_,
            )
            all_points.extend(points)
            offset = next_offset
            if offset is None:
                break

        # For non-timestamp sorts, do in-memory sort on the fetched page
        reverse = order == "desc"
        if sort == "access_count":
            all_points.sort(
                key=lambda pt: pt.get("payload", {}).get("access_count", 0) or 0,
                reverse=reverse,
            )
        else:
            all_points.sort(
                key=lambda pt: (pt.get("payload", {}).get(sort, "") or "").lower(),
                reverse=reverse,
            )
        page_points = all_points[start : start + page_size]

    memories = []
    for pt in page_points:
        payload = pt.get("payload", {})
        memories.append({
            "id": pt.get("id"),
            "content": payload.get("content", payload.get("text", ""))[:200],
            "full_content": payload.get("content", payload.get("text", "")),
            # Edit, confirm and release send it back: they are about the text on screen.
            "content_sha256": _shown_sha256(payload),
            "type": payload.get("type", "unknown"),
            "project": payload.get("project", ""),
            "tags": payload.get("tags", []),
            "sensitivity": payload.get("sensitivity", ""),
            "created_at": payload.get("created_at", ""),
            "temporal_class": payload.get("temporal_class", "permanent"),
            "decay_halflife_days": payload.get("decay_halflife_days"),
            "deadline_date": payload.get("deadline_date"),
            "last_verified_date": payload.get("last_verified_date"),
            "provenance_hash": payload.get("provenance_hash"),
            "confidence_basis": payload.get("confidence_basis"),
            "status": payload.get("status", "active"),
            "jurisdiction": payload.get("jurisdiction"),
            "access_count": payload.get("access_count", 0),
            "is_meta_memory": bool(payload.get("is_meta_memory")),
            "last_accessed_at": payload.get("last_accessed_at"),
            "tier": payload.get("tier"),
            "recall_count": payload.get("recall_count", 0),
            "conflict_status": payload.get("conflict_status"),
            "conflict_reason": payload.get("conflict_reason"),
            # ASI06 P0: trust state for the Confirm / Release actions.
            "provenance_status": payload.get("provenance_status"),
            "requested_provenance_status": payload.get("requested_provenance_status"),
            "can_use_as_instruction": payload.get("can_use_as_instruction") is True,
            "quarantine_status": payload.get("quarantine_status"),
            "guard_outcome": (payload.get("guard") or {}).get("outcome") if isinstance(payload.get("guard"), dict) else None,
            "guard_rules": (payload.get("guard") or {}).get("rules") if isinstance(payload.get("guard"), dict) else None,
            "verification_count": len(payload.get("verification_history") or []),
            **team.sharing(payload),
        })

    total_pages = None if total is None else max(1, (total + page_size - 1) // page_size)
    if total is None and not memories:
        # No count and an empty page: if Qdrant does not answer its collection list either,
        # it did not answer, and the page says so rather than show an empty table.
        try:
            listing = await qdrant_request("GET", "/collections")
        except Exception:
            listing = None
        if not discovery.is_collection_listing(listing):
            return JSONResponse({"error": "Qdrant did not answer"}, status_code=503)

    return {
        "memories": memories,
        "page": page,
        "page_size": page_size,
        "total": total,
        "total_pages": total_pages,
        "has_more": len(memories) == page_size,
        "sort": sort,
        "order": order,
    }


# ---------------------------------------------------------------------------
# API: Recent (last N memories)
# ---------------------------------------------------------------------------
@app.get("/api/recent")
async def api_recent(limit: int = Query(10, ge=1, le=50)):
    collections = config.get("collections", {})
    long_term = collections.get("long_term", "claude_memories")

    # Scroll all and sort by created_at descending
    all_points = []
    offset = None
    while True:
        points, offset = await scroll_points(long_term, limit=100, offset=offset)
        all_points.extend(points)
        if offset is None:
            break

    # Sort by created_at descending
    def sort_key(pt):
        return pt.get("payload", {}).get("created_at", "")

    all_points.sort(key=sort_key, reverse=True)
    recent = all_points[:limit]

    return {
        "memories": [
            {
                "id": pt.get("id"),
                "content": pt.get("payload", {}).get(
                    "content", pt.get("payload", {}).get("text", "")
                )[:200],
                "type": pt.get("payload", {}).get("type", "unknown"),
                "project": pt.get("payload", {}).get("project", ""),
                "created_at": pt.get("payload", {}).get("created_at", ""),
                **team.sharing(pt.get("payload")),
            }
            for pt in recent
        ]
    }


# ---------------------------------------------------------------------------
# API: Search
# ---------------------------------------------------------------------------
@app.post("/api/search")
async def api_search(request: Request):
    body = await request.json()
    query = body.get("query", "").strip()
    if not query:
        return JSONResponse({"error": "Query required"}, status_code=400)

    limit = body.get("limit", config.get("search_limit", 20))
    threshold = body.get("threshold", config.get("search_threshold", 0.5))
    default_col = config.get("collections", {}).get("long_term", "claude_memories")
    req_collection = body.get("collection", default_col)
    # Validate against the LIVE collection list (auto-updating; any real
    # collection is searchable, including obsidian_docs / file_search).
    try:
        cols_res = await qdrant_request("GET", "/collections")
        allowed_collections = {
            c["name"] for c in cols_res.get("result", {}).get("collections", []) if c["name"] not in discovery.INTERNAL_COLLECTIONS
        }
    except Exception:
        allowed_collections = set()
    if not allowed_collections:
        allowed_collections = set(config.get("collections", {}).values()) or {default_col}
    # The name sent on is the allowed one itself, never the request's copy of it.
    collection = next((name for name in allowed_collections if name == req_collection), default_col)

    vector = await embed_text(query)
    if not vector:
        return JSONResponse({"error": "Embedding failed"}, status_code=503)

    results = await search_points(collection, vector, limit=limit, score_threshold=threshold)

    return {
        "query": query,
        "collection": collection,
        "count": len(results),
        "results": [
            {
                "id": r.get("id"),
                "score": round(r.get("score", 0), 4),
                "content": r.get("payload", {}).get(
                    "content", r.get("payload", {}).get("text", "")
                ),
                "type": r.get("payload", {}).get("type", "unknown"),
                "project": r.get("payload", {}).get("project", ""),
                "tags": r.get("payload", {}).get("tags", []),
                "created_at": r.get("payload", {}).get("created_at", ""),
                **team.sharing(r.get("payload")),
            }
            for r in results
        ],
    }


# ---------------------------------------------------------------------------
# API: Graph data
# ---------------------------------------------------------------------------
# Simple in-process cache for project view (data changes slowly)
_project_graph_cache: dict = {"data": None, "key": None, "ts": 0.0}
_PROJECT_CACHE_TTL = 300  # 5 minutes


async def _build_memory_view(
    links_collection: str, long_term: str, min_strength: float, limit: int
) -> dict:
    strength_filter = {"must": [{"key": "strength", "range": {"gte": min_strength}}]}
    all_links: list = []
    offset = None
    max_scroll = max(limit * 3, 5000)
    while len(all_links) < max_scroll:
        points, offset = await scroll_points(
            links_collection, limit=200, offset=offset, filter_=strength_filter
        )
        all_links.extend(points)
        if offset is None:
            break

    if not all_links:
        return {"nodes": [], "edges": [], "count": 0, "view": "memory"}

    edges = []
    for link in all_links:
        payload = link.get("payload", {})
        src = payload.get("source_id", "")
        tgt = payload.get("target_id", "")
        if src and tgt:
            edges.append({
                "source": src,
                "target": tgt,
                "relationship": payload.get("relationship", "related"),
                "strength": payload.get("strength", 0.5),
            })
    edges.sort(key=lambda e: e["strength"], reverse=True)
    edges = edges[:limit]

    memory_ids = set()
    for e in edges:
        memory_ids.add(e["source"])
        memory_ids.add(e["target"])

    nodes: list = []
    id_list = list(memory_ids)
    for i in range(0, len(id_list), 200):
        chunk = id_list[i : i + 200]
        result = await qdrant_request(
            "POST",
            f"/collections/{long_term}/points",
            {"ids": chunk, "with_payload": True, "with_vector": False},
        )
        for pt in result.get("result", []) or []:
            payload = pt.get("payload", {}) or {}
            content = payload.get("content") or payload.get("text") or ""
            nodes.append({
                "id": str(pt.get("id", "")),
                "type": payload.get("type", "unknown"),
                "project": payload.get("project", ""),
                "content": content[:100],
            })

    returned = {n["id"] for n in nodes}
    if team.on():  # a link to a memory that is not shown would tell that it exists
        edges = [e for e in edges if e["source"] in returned and e["target"] in returned]
        memory_ids = {end for e in edges for end in (e["source"], e["target"])}
        nodes = [n for n in nodes if n["id"] in memory_ids]
    for mid in memory_ids:
        if mid not in returned:
            nodes.append({"id": mid, "type": "unknown", "project": "", "content": ""})

    # Collapse exact-duplicate memories (same project + content) into one canonical
    # node so duplication in the store doesn't render as a wall of identical nodes.
    # Edges are remapped to the canonical id, with self-loops and duplicate pairs
    # removed (keeping the strongest link). dup_count exposes how many copies merged.
    canonical: dict[tuple, str] = {}
    remap: dict[str, str] = {}
    dup_count: dict[str, int] = {}
    collapsed_nodes: list = []
    for n in nodes:
        nid = n["id"]
        if n["content"]:
            key = (n["project"], n["content"])
            cid = canonical.get(key)
            if cid is None:
                canonical[key] = nid
                remap[nid] = nid
                dup_count[nid] = 1
                collapsed_nodes.append(n)
            else:
                remap[nid] = cid
                dup_count[cid] += 1
        else:
            remap[nid] = nid
            dup_count[nid] = 1
            collapsed_nodes.append(n)
    for n in collapsed_nodes:
        n["dup_count"] = dup_count.get(n["id"], 1)

    seen_edges: dict[tuple, dict] = {}
    for e in edges:
        s = remap.get(e["source"], e["source"])
        t = remap.get(e["target"], e["target"])
        if s == t:
            continue
        pair = (s, t) if s < t else (t, s)
        cur = seen_edges.get(pair)
        if cur is None or e["strength"] > cur["strength"]:
            seen_edges[pair] = {
                "source": s,
                "target": t,
                "relationship": e.get("relationship", "related"),
                "strength": e["strength"],
            }
    collapsed_edges = list(seen_edges.values())

    return {
        "nodes": collapsed_nodes,
        "edges": collapsed_edges,
        "count": len(collapsed_edges),
        "view": "memory",
    }


async def _build_project_view(
    links_collection: str, long_term: str, min_strength: float
) -> dict:
    """Aggregate links by (source_project, target_project) for a project-level graph.

    Returns project nodes (sized by memory count) and cross-project edges
    (weighted by link count). Same-project links are counted as internal_links
    on each node, not rendered as edges.
    """
    audience = team.audience()
    cache_key = (audience, links_collection, long_term, round(min_strength, 3))
    kept = team.cache("projects", _project_graph_cache)
    if (
        audience
        and kept["data"] is not None
        and kept["key"] == cache_key
        and time.time() - kept["ts"] < _PROJECT_CACHE_TTL
    ):
        return kept["data"]

    # 1) Build memory_id -> project map by scrolling all memories
    id_project: dict[str, str] = {}
    project_counts: dict[str, int] = {}
    offset = None
    while True:
        points, offset = await scroll_points(long_term, limit=1000, offset=offset)
        for pt in points:
            payload = pt.get("payload", {}) or {}
            proj = payload.get("project") or "(none)"
            mid = str(pt.get("id", ""))
            if mid:
                id_project[mid] = proj
                project_counts[proj] = project_counts.get(proj, 0) + 1
        if offset is None:
            break

    # 2) Scroll links with strength filter, aggregate by project pair
    strength_filter = {"must": [{"key": "strength", "range": {"gte": min_strength}}]}
    pair_counts: dict[tuple[str, str], dict] = {}
    internal_links: dict[str, int] = {}
    offset = None
    while True:
        points, offset = await scroll_points(
            links_collection, limit=1000, offset=offset, filter_=strength_filter
        )
        for link in points:
            payload = link.get("payload", {}) or {}
            src = payload.get("source_id", "")
            tgt = payload.get("target_id", "")
            if not (src and tgt):
                continue
            sp = id_project.get(src)
            tp = id_project.get(tgt)
            if not sp or not tp:
                continue
            if sp == tp:
                internal_links[sp] = internal_links.get(sp, 0) + 1
                continue
            # Order pair canonically so each edge counted once
            a, b = (sp, tp) if sp < tp else (tp, sp)
            key = (a, b)
            entry = pair_counts.get(key)
            strength = payload.get("strength", 0.0) or 0.0
            if entry is None:
                pair_counts[key] = {"count": 1, "max_strength": strength}
            else:
                entry["count"] += 1
                if strength > entry["max_strength"]:
                    entry["max_strength"] = strength
        if offset is None:
            break

    nodes = [
        {
            "id": proj,
            "project": proj,
            "type": "project",
            "memory_count": count,
            "internal_links": internal_links.get(proj, 0),
            "content": f"{count} memories · {internal_links.get(proj, 0)} internal links",
        }
        for proj, count in project_counts.items()
    ]
    edges = [
        {
            "source": a,
            "target": b,
            "relationship": "related",
            "strength": data["max_strength"],
            "count": data["count"],
        }
        for (a, b), data in pair_counts.items()
    ]

    result = {"nodes": nodes, "edges": edges, "count": len(edges), "view": "project"}
    if audience:
        kept.update(data=result, key=cache_key, ts=time.time())
    return result


@app.get("/api/graph-data")
async def api_graph_data(
    view: str = Query("project", pattern="^(project|memory)$"),
    min_strength: float = Query(0.8, ge=0.0, le=1.0),
    limit: int = Query(2500, ge=1, le=10000),
):
    collections = config.get("collections", {})
    links_collection = collections.get("links", "memory_links")
    long_term = collections.get("long_term", "claude_memories")

    if view == "project":
        return await _build_project_view(links_collection, long_term, min_strength)
    return await _build_memory_view(links_collection, long_term, min_strength, limit)


# ---------------------------------------------------------------------------
# API: Projects list (for filters)
# ---------------------------------------------------------------------------
@app.get("/api/projects")
async def api_projects():
    collections = config.get("collections", {})
    long_term = collections.get("long_term", "claude_memories")

    projects = set()
    offset = None
    while True:
        points, offset = await scroll_points(long_term, limit=100, offset=offset)
        for pt in points:
            p = pt.get("payload", {}).get("project", "")
            if p:
                projects.add(p)
        if offset is None:
            break

    return {"projects": sorted(projects)}


# ---------------------------------------------------------------------------
# API: Tags list (for filters)
# ---------------------------------------------------------------------------
@app.get("/api/tags")
async def api_tags():
    collections = config.get("collections", {})
    long_term = collections.get("long_term", "claude_memories")

    tags = set()
    offset = None
    while True:
        points, offset = await scroll_points(long_term, limit=100, offset=offset)
        for pt in points:
            for t in pt.get("payload", {}).get("tags", []):
                if isinstance(t, str):
                    tags.add(t)
        if offset is None:
            break

    return {"tags": sorted(tags)}


# ---------------------------------------------------------------------------
# API: Decisions (memories stored as decisions)
# ---------------------------------------------------------------------------
# A decision is a memory: memory_store(type: "decision") writes it to the
# long-term collection, and a memory of another type can be tagged "decision".
# This endpoint once selected from a Postgres table `memory_decisions` that no
# schema in this repository creates and nothing writes, so it answered 500.
DECISIONS_LIMIT = 1000


def _decision_view(pt: dict) -> dict:
    payload = pt.get("payload") or {}
    content = payload.get("content", payload.get("text"))
    content = content if isinstance(content, str) else ""
    tags = payload.get("tags")
    created = payload.get("created_at")
    return {
        "id": pt.get("id"),
        "project": payload.get("project") if isinstance(payload.get("project"), str) else "",
        # The first non-empty line; the page shortens it for the table.
        "title": next((line.strip() for line in content.splitlines() if line.strip()), ""),
        "decision": content,
        "type": payload.get("type") if isinstance(payload.get("type"), str) else "unknown",
        # memory_store writes no status; only a dashboard edit sets one.
        "status": payload.get("status") if isinstance(payload.get("status"), str) and payload.get("status") else "active",
        "tags": [t for t in tags if isinstance(t, str)] if isinstance(tags, list) else [],
        "decided_at": created if isinstance(created, str) and created else None,
        **team.sharing(payload),
    }


@app.get("/api/decisions")
async def api_decisions(
    project: str = Query(None),
    status: str = Query(None),
):
    collections = config.get("collections", {})
    long_term = collections.get("long_term", "claude_memories")

    must: list = [{"should": [
        {"key": "type", "match": {"value": "decision"}},
        {"key": "tags", "match": {"value": "decision"}},
    ]}]
    if project:
        must.append({"key": "project", "match": {"value": project}})

    # No order_by: created_at carries a keyword index (init-collections-v3.sh),
    # which Qdrant refuses to order by. Every match is read, then sorted here.
    points: list = []
    offset = None
    while True:
        body = {"limit": 250, "with_payload": True, "with_vector": False, "filter": {"must": must}}
        if offset is not None:
            body["offset"] = offset
        try:
            resp = await qdrant_request("POST", f"/collections/{long_term}/points/scroll", body)
        except Exception as e:
            log.warning("Decisions: Qdrant request failed: %s", safe_backend_error(e, "Qdrant", "scroll"))
            return JSONResponse({"error": "Qdrant is not reachable"}, status_code=503)
        err = _qdrant_error(resp)
        if err == "missing":  # a stack whose collections are not initialised yet holds no decisions
            break
        if err:
            log.warning("Decisions: Qdrant answered an error: %s", _lg(err))
            return JSONResponse({"error": f"Qdrant error: {err}"}, status_code=502)
        result = resp["result"] if isinstance(resp["result"], dict) else {}
        points.extend(result.get("points") or [])
        offset = result.get("next_page_offset")
        if offset is None:
            break

    decisions = [_decision_view(pt) for pt in points]
    if status:
        decisions = [d for d in decisions if d["status"] == status]
    decisions.sort(key=lambda d: d["decided_at"] or "", reverse=True)
    return {"decisions": decisions[:DECISIONS_LIMIT], "total": len(decisions)}


# ---------------------------------------------------------------------------
# API: Edit Memory
# ---------------------------------------------------------------------------
_EDITABLE = frozenset({"content", "type", "project", "tags", "sensitivity", "temporal_class", "status"})
# Lowest first, and the days after which the MCP server lets a new memory of that level expire (computeExpiresAt in index.ts).
_LEVEL_DAYS = {"public": None, "internal": None, "sensitive": 90, "restricted": 1 / 24}


@app.put("/api/memories/{memory_id}")
async def api_edit_memory(memory_id: str, request: Request):
    if people.viewer() is not None:
        return await _person_change(memory_id, "edit", request)
    body = await request.json()
    collections = config.get("collections", {})
    long_term = collections.get("long_term", "claude_memories")
    # The id goes into the Qdrant URL: only a point id (as the delete route accepts it)
    # gets that far, in its canonical form.
    root = _normalize_id(memory_id)
    if not _POINT_ID_RE.fullmatch(root):
        return JSONResponse({"error": "Memory not found"}, status_code=404)

    # Fetch current state for audit trail
    try:
        current = await qdrant_request("GET", f"/collections/{long_term}/points/{root}")
        old_payload = (current.get("result") or {}).get("payload")
    except Exception:
        return JSONResponse({"error": "Memory not found"}, status_code=404)
    if old_payload is None:
        status = current.get("status") if isinstance(current, dict) else None
        said = status.get("error") if isinstance(status, dict) else None
        if _qdrant_error(current) and not str(said).startswith("Not found"):  # the fixed texts of backend_errors.py
            return JSONResponse({"error": "The memory could not be read; try again. Nothing was changed."}, status_code=502)
        return JSONResponse({"error": "Memory not found"}, status_code=404)

    # Build update payload from allowed fields
    update = {k: v for k, v in body.items() if k in _EDITABLE}
    if not update:
        return JSONResponse({"error": "No valid fields to update"}, status_code=400)
    stale = _seen_text_error(body.get("content_sha256"), [old_payload])
    if stale:
        return stale

    # ASI06 P1: new content goes through the MCP server's write screen before it is
    # stored or embedded (credentials masked; injection quarantined; privilege shapes
    # evidence only). An edit makes it a different memory, so trust granted to the old
    # text does not carry over: it is evidence again until the operator confirms it.
    note = None
    if "content" in update and update["content"] != old_payload.get("content"):
        new_content = update["content"]
        if not isinstance(new_content, str) or not new_content.strip():
            return JSONResponse({"error": "content must be non-empty text"}, status_code=400)
        screen_in = {"content": new_content}
        tags = update.get("tags", old_payload.get("tags"))
        if isinstance(tags, list):
            screen_in["tags"] = tags
        try:
            screened = await _guard_screen(long_term, screen_in)
        except GuardScreenBlocked:
            log.warning("A content edit was refused: the guard policy blocks the new content")
            return JSONResponse({"error": "The MCP server's guard policy blocks this content "
                                          "(BPM_GUARD_POLICY). Nothing was changed."}, status_code=422)
        except GuardScreenUnavailable as e:
            log.warning("Edit of %s refused: write screen unavailable (%s)", root, e)
            return JSONResponse({"error": "Content edits are screened by the MCP server's write guard, "
                                          "which is not reachable from the dashboard (GOVERNANCE_URL, "
                                          "GOVERNANCE_API_KEY). Nothing was changed."}, status_code=503)
        if len(new_content) > screened["max_chars"]:
            return JSONResponse({"error": f"content is longer than {screened['max_chars']} characters"},
                                status_code=400)
        out = screened["payload"]
        if isinstance(out.get("content"), str):
            update["content"] = out["content"]
        if "tags" in update and isinstance(out.get("tags"), list):
            update["tags"] = out["tags"]
        guard = screened["guard"]
        if guard is not None:
            update["guard"] = guard
        if out.get("quarantine_status") == "quarantined":
            update["quarantine_status"] = "quarantined"
            note = "The write screen quarantined the new text. Recall does not return it until you release it."
        elif old_payload.get("quarantine_status") == "quarantined":
            update["quarantine_status"] = None  # the quarantine was on the old text
        old_trust = old_payload.get("provenance_status")
        update["provenance_status"] = "observed"
        update["can_use_as_instruction"] = False
        update["requires_user_confirmation"] = True
        if old_trust in _TRUST_GRANTS:
            update["requested_provenance_status"] = old_trust
        if note is None:
            note = "Edited text is evidence only until you confirm it as guidance."

    # The date came from the earlier level. One that is lowered would still be deleted on it. A raised one gets no new date.
    levels = list(_LEVEL_DAYS)
    was, now = old_payload.get("sensitivity"), update.get("sensitivity")
    if old_payload.get("expires_at") and was in levels and now in levels and levels.index(now) < levels.index(was):
        days = _LEVEL_DAYS[now]
        update["expires_at"] = days and (datetime.now(timezone.utc) + timedelta(days=days)).isoformat(timespec="milliseconds").replace("+00:00", "Z")

    update["updated_at"] = datetime.now(timezone.utc).isoformat()

    # Apply the update while the memory is as it was read.
    retext = "content" in update and update["content"] != old_payload.get("content")
    vector = await embed_text(update["content"]) if retext else None
    root = _normalize_id(memory_id)
    # The log has the earlier wording before the memory loses it: a delete looks there for what other records may quote.
    entry_id = str(uuid.uuid4())
    if not await _log_audit("edit", memory_id, long_term, old_payload, update, {"outcome": "unknown"}, entry_id):
        await _close_edit_entry(entry_id, stored=False)  # it may be there all the same: a write without an answer
        return JSONResponse({"error": "Nothing was saved: the edit's audit entry could not be written, and an edit is only saved with one. Try again in a moment."}, status_code=503)
    saved = await _apply_edit(long_term, root, old_payload, update, vector)
    said, code = {
        "failed": ("The edit was not stored; try again.", 502),
        "gone": ("The memory was removed or merged while you edited it. If it was merged, look for your edit in the merged memory.", 404),
        "changed": ("The memory was changed while you edited it, so your edit is probably not saved: load it again, look, and repeat the edit if it is missing.", 409),
        "unknown": ("It could not be read back whether the edit was stored. Load the memory again.", 503),
    }.get(saved, (None, 200))

    # Else the edit may be stored, and its entry says so. One that is gone may have been merged after that: only the entry has the earlier wording then.
    if saved == "failed" or not said:
        await _close_edit_entry(entry_id, stored=not said)
    if said:
        return JSONResponse({"error": said}, status_code=code)
    if retext and saved != "ranked":
        note = " ".join(x for x in (note, "The text was saved, but search still ranks it by the old text.") if x)

    result = {"status": "ok", "updated_fields": list(update.keys())}
    if note is not None:
        result["note"] = note
        result["guard_outcome"] = (update.get("guard") or {}).get("outcome")
        result["quarantined"] = update.get("quarantine_status") == "quarantined"
    return result


class GuardScreenUnavailable(Exception):
    """The MCP server's write screen could not answer; the message names no value."""


class GuardScreenBlocked(Exception):
    """The MCP server's guard policy blocks this content (the bridge answered 422)."""


async def _guard_screen(collection: str, payload: dict) -> dict:
    """POST {collection, payload} to the governance bridge's /guard/screen.

    Returns {"payload": dict, "guard": dict | None, "max_chars": int}. Raises
    GuardScreenBlocked when the bridge answers 422 (the guard policy blocks the content), and
    GuardScreenUnavailable when the key is unset, the bridge does not answer 200 with that
    shape, or the answer echoes a credential this process holds; the caller fails closed.
    """
    if not governance_api_key:
        raise GuardScreenUnavailable("GOVERNANCE_API_KEY is not set")
    client = http_client
    if client is None:
        raise GuardScreenUnavailable("no HTTP client")
    try:
        resp = await client.post(
            f"{governance_url}/guard/screen",
            headers={"x-api-key": governance_api_key, "Content-Type": "application/json"},
            json={"collection": collection, "payload": payload},
            timeout=10,
            follow_redirects=False,  # a request carrying the key never follows one
        )
    except Exception as e:
        raise GuardScreenUnavailable(safe_backend_error(e, "governance bridge", "guard/screen")) from None
    if resp.status_code == 422:
        # AMG P2 item 11: the guard policy blocks this content; nothing may be stored.
        raise GuardScreenBlocked("the guard policy blocks this content")
    if resp.status_code != 200:
        raise GuardScreenUnavailable(f"governance bridge answered {resp.status_code}")
    try:
        body = resp.json()
    except ValueError:
        raise GuardScreenUnavailable("governance bridge answer is not JSON") from None
    if (not isinstance(body, dict) or not isinstance(body.get("payload"), dict)
            or not (body.get("guard") is None or isinstance(body.get("guard"), dict))
            or not isinstance(body.get("max_chars"), int) or isinstance(body.get("max_chars"), bool)
            or body["max_chars"] <= 0):
        raise GuardScreenUnavailable("governance bridge answer has the wrong shape")
    if echoes_credential(body, (governance_api_key,)):
        raise GuardScreenUnavailable("governance bridge answer echoes a credential")
    return body


# ---------------------------------------------------------------------------
# API: Confirm / Release (OWASP Agent Memory Guard / ASI06 P0, controls C1 and C2)
# ---------------------------------------------------------------------------
# A tool call cannot grant trust: memory_store stores a request for
# user_confirmed/imported as observed and keeps it as requested_provenance_status.
# Only the signed-in operator grants it, here. The same goes for releasing a memory
# the write screen quarantined. Both apply to every copy of the id in the memory
# collections, record who and when, are audited, and stick across tier moves only
# while the content is unchanged (keyed on the content's sha256, the same digest
# the MCP server's write screen computes).
_TRUST_GRANTS = {"user_confirmed", "imported"}


def _content_sha256(payload: dict) -> str:
    content = payload.get("content")
    text = content if isinstance(content, str) else json.dumps(content)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _shown_sha256(payload: dict) -> str:
    """The digest of the text the memory list shows: `content`, or `text` on a point without one."""
    return _content_sha256(payload if "content" in payload or not isinstance(payload.get("text"), str) else {"content": payload["text"]})


def _seen_text_error(seen, payloads: list) -> JSONResponse | None:
    """The answer to an edit or a decision that does not name the text the operator had on screen, or names one that no copy has any more."""
    if not isinstance(seen, str) or not seen:
        return JSONResponse({"error": "content_sha256 is required: send the one the memory list gave with the text on screen. Nothing was changed."}, status_code=409)
    if not any(_shown_sha256(p) == seen.strip().lower() for p in payloads):
        return JSONResponse({"error": "This memory has another text than the one on your screen. Load it again, look, then decide. Nothing was changed."}, status_code=409)
    return None


async def _seen_text(request: Request):
    """content_sha256 of a request body; None when it has none."""
    try:
        body = await request.json()
    except ValueError:
        return None
    seen = body.get("content_sha256") if isinstance(body, dict) else None
    return seen.strip().lower() if isinstance(seen, str) else None


# On a point without a content field: a random value that every change of its text sets.
_REV_FIELD = "rev"
_HIDING_MARKS = ("retired_by_rollback", "quarantine_status")
# Set together with a counter, which is no change of the text.
_COUNTED_AT = ("last_used", "last_recalled", "last_accessed_at")


def _as_read(root: str, payload: dict) -> dict:
    """The filter for a point that is as it was read: the same entry and the same text
    (packages/mcp-server/src/stored-text.ts asRead). Qdrant checks it as it applies the write."""
    def same(key):
        return {"key": key, "match": {"value": payload[key]}} if isinstance(payload.get(key), str) else {"is_empty": {"key": key}}
    fields = ["content"]
    if not isinstance(payload.get("content"), str):  # an episode, a procedure, a trajectory: every plain text field, and _REV_FIELD for the lists
        fields += [*([] if isinstance(payload.get(_REV_FIELD), str) else [_REV_FIELD]),
                   *(k for k in sorted(payload) if isinstance(payload[k], str) and k not in (*_COUNTED_AT, *_HIDING_MARKS))]
    if isinstance(payload.get("key"), str):
        fields.append("created_at")  # a scratch key's entries share one id
    return {"must": [{"has_id": [root]}, *(same(k) for k in [*fields, *_HIDING_MARKS])]}


class StoreReadError(Exception):
    """A stored point could not be read."""


async def _stored(coll: str, root: str) -> dict | None:
    """The payload of a point as it is now, None when there is none."""
    got = await _store_request("POST", f"/collections/{coll}/points", {"ids": [root], "with_payload": True, "with_vector": False})
    if _qdrant_error(got):
        raise StoreReadError(f"{coll} could not be read")
    found = got.get("result") or []
    return (found[0].get("payload") or {}) if found else None


async def _apply_edit(coll: str, root: str, read: dict, update: dict, vector: list | None) -> str:
    """Store an edit while the memory is as it was read: "ranked" (with its new vector), "stored",
    "changed", "gone", "failed", or "unknown" when it could not be read back."""
    points = f"/collections/{coll}/points"
    try:
        # An error answer does not say that nothing was written: the point itself says it.
        refused = _qdrant_error(await qdrant_request("POST", f"{points}/payload?wait=true", {"payload": update, "filter": _as_read(root, read)}))
        now = await _stored(coll, root)
    except Exception as e:
        log.warning("Edit of %s: %s", _lg(root), safe_backend_error(e, "Qdrant", "read back"))
        return "unknown"
    if now is None:
        return "gone"
    if now.get("updated_at") != update["updated_at"]:
        return "failed" if refused and _as_read(root, now) == _as_read(root, read) else "changed"
    try:
        if vector and not _qdrant_error(await qdrant_request("PUT", f"{points}/vectors?wait=true", {"points": [{"id": root, "vector": vector}], "update_filter": _as_read(root, now)})):
            return "ranked"
    except Exception as e:
        log.warning("Edit of %s: %s", _lg(root), safe_backend_error(e, "Qdrant", "vector write"))
    return "stored"


class CopiesNotRead(StoreReadError):
    """Not every copy of a memory could be read, so nothing is decided about it."""


@app.exception_handler(CopiesNotRead)
async def _copies_not_read(request: Request, exc: CopiesNotRead):
    log.warning("The copies of a memory were not read: %s", exc)
    return JSONResponse({"error": "Not every copy of this memory could be read. Nothing was changed. Try again."}, status_code=502)


async def _memory_copies(root: str) -> list[tuple[str, dict]]:
    """Every (collection, payload) holding point `root` across the memory collections.

    The quarantine collection is left out: a memory held there is reviewed (released or
    rejected) on the MCP server's governance bridge, POST /memory/quarantine, which moves
    it back to its collection re-screened; Confirm and Release here act in place."""
    copies = []
    for coll in ERASURE_COLLECTIONS:
        if coll == QUARANTINE_COLLECTION:
            continue
        resp = await qdrant_request("POST", f"/collections/{coll}/points", {"ids": [root], "with_payload": True})
        err = _qdrant_error(resp)
        if err == "missing":
            continue  # a collection that does not exist holds no copy
        if err:
            raise CopiesNotRead(f"{coll} could not be read")
        for pt in resp.get("result") or []:
            copies.append((coll, pt.get("payload") or {}))
    return copies


async def _set_on_copies(action: str, root: str, copies: list, todo: list, fields: dict, answer: dict) -> JSONResponse | dict:
    """Set the operator's decision on the copies in `todo`, each only while it is as it was read: it
    vouches for the text of the first one, so a copy with another text stays as it is and is named.
    Audited as soon as one copy has it, or may have it. Returns the answer to give."""
    text = _shown_sha256(todo[0][1])
    other = [c for c, p in copies if _shown_sha256(p) != text]
    todo = [(c, p) for c, p in todo if _shown_sha256(p) == text]
    done, outcome = 0, "complete"
    for coll, read in todo:
        try:
            wrote = await qdrant_request("POST", f"/collections/{coll}/points/payload?wait=true", {"payload": fields, "filter": _as_read(root, read)})
            now = await _stored(coll, root)  # also after an error answer: it does not say that nothing was written
        except Exception as e:
            log.warning("%s of %s: %s", _lg(action), _lg(root), safe_backend_error(e, "Qdrant", "read back"))
            outcome = "unknown"
            break
        if now is None or any(now.get(k) != v for k, v in fields.items()):
            outcome = "refused" if now is not None and _qdrant_error(wrote) and _as_read(root, now) == _as_read(root, read) else "partial"
            break
        done += 1
    refused = outcome == "refused"
    if refused:
        outcome = "partial"
    count = {"outcome": outcome, "copies": done, "copies_total": len(todo)}
    written = (outcome == "partial" and not done) or await _log_audit(action, root, *todo[0], fields, count)
    said = {"partial": f"This memory was changed meanwhile; {done} of {len(todo)} copies have the decision. Read it again, then decide.",
            "unknown": "It could not be read back whether the decision was stored. Look at the memory again."}.get(outcome, "")
    if refused:
        said = f"The store refused the decision; {done} of {len(todo)} copies have it. Try again."
    said += "" if written else " The decision may be stored, but its audit entry could not be written."
    if said:
        return JSONResponse({"error": said.strip(), **count}, status_code=409 if outcome == "partial" and written and not refused else 502)
    return {"status": "ok", **answer, "copies": done,
            **({"note": f"The copies in {', '.join(other)} have another text. This decision does not cover them."} if other else {})}


@app.post("/api/memories/{memory_id}/confirm")
async def api_confirm_memory(memory_id: str, request: Request):
    if people.viewer() is not None:
        return await _person_change(memory_id, "confirm", request)
    if READ_ONLY:  # POST is not in _READ_ONLY_REFUSED_METHODS (login and search use it)
        return JSONResponse({"error": "Forbidden: this dashboard is read-only here"}, status_code=403)
    root = _normalize_id(memory_id)
    if not _POINT_ID_RE.fullmatch(root):
        return JSONResponse({"error": "Memory not found"}, status_code=404)
    copies = await _memory_copies(root)
    if not copies:
        return JSONResponse({"error": "Memory not found"}, status_code=404)
    seen = await _seen_text(request)
    stale = _seen_text_error(seen, [p for _, p in copies])
    if stale:
        return stale
    todo = [(c, p) for c, p in copies if _shown_sha256(p) == seen]
    payload = todo[0][1]
    if any(p.get("quarantine_status") == "quarantined" for _, p in todo):
        return JSONResponse({"error": "This memory is quarantined. Review it and Release it before confirming."}, status_code=409)
    requested = payload.get("requested_provenance_status")
    grant = requested if requested in _TRUST_GRANTS else "user_confirmed"
    now = datetime.now(timezone.utc).isoformat()
    fields = {
        "provenance_status": grant,
        "can_use_as_instruction": True,
        "requires_user_confirmation": False,
        "confirmed_by": get_request_user(request),
        "confirmed_at": now,
        "confirmed_content_sha256": _content_sha256(payload),
    }
    return await _set_on_copies("confirm", root, copies, todo, fields, {"provenance_status": grant})


@app.post("/api/memories/{memory_id}/release")
async def api_release_memory(memory_id: str, request: Request):
    if people.viewer() is not None:
        return await _person_change(memory_id, "release", request)
    if READ_ONLY:  # POST is not in _READ_ONLY_REFUSED_METHODS (login and search use it)
        return JSONResponse({"error": "Forbidden: this dashboard is read-only here"}, status_code=403)
    root = _normalize_id(memory_id)
    if not _POINT_ID_RE.fullmatch(root):
        return JSONResponse({"error": "Memory not found"}, status_code=404)
    copies = await _memory_copies(root)
    if not copies:
        return JSONResponse({"error": "Memory not found"}, status_code=404)
    todo = [c for c in copies if c[1].get("quarantine_status") == "quarantined"]  # a repeat finds the ones that are left
    if not todo:
        return JSONResponse({"error": "This memory is not quarantined."}, status_code=409)
    seen = await _seen_text(request)
    stale = _seen_text_error(seen, [p for _, p in todo])
    if stale:
        return stale
    todo = [(c, p) for c, p in todo if _shown_sha256(p) == seen]
    fields = {
        # Release makes the memory recallable as evidence. It grants no trust:
        # can_use_as_instruction stays false until a separate Confirm.
        "quarantine_status": "released",
        "released_by": get_request_user(request),
        "released_at": datetime.now(timezone.utc).isoformat(),
        "released_content_sha256": _content_sha256(todo[0][1]),
    }
    return await _set_on_copies("release", root, copies, todo, fields, {})


# ---------------------------------------------------------------------------
# API: What only a person can do (team.ONLY_IN_TEAM_MODE; team.refusal lets nobody else in)
# ---------------------------------------------------------------------------
@app.post("/api/memories/{memory_id}/share")
async def api_share_memory(memory_id: str, request: Request):
    return await _person_change(memory_id, "share", request)


@app.post("/api/memories/{memory_id}/take-back")
async def api_take_back_memory(memory_id: str, request: Request):
    return await _person_change(memory_id, "take_back", request)


@app.post("/api/rights")
async def api_rights(request: Request):
    """What the person may do with these memories. The server is asked again when they do it."""
    try:
        body = await request.json()
    except ValueError:
        body = None
    ids = body.get("ids") if isinstance(body, dict) else None
    if not isinstance(ids, list) or not 0 < len(ids) <= 200:
        return JSONResponse({"error": "ids: 1 to 200 ids of memories"}, status_code=400)
    asked = [root for root in map(_normalize_id, ids) if _POINT_ID_RE.fullmatch(root)]
    if not asked:
        return {"memories": []}
    return await _person_answer("/person/rights", {"collection": config.get("collections", {}).get("long_term", "claude_memories"), "ids": asked})


@app.get("/api/my-sessions")
async def api_my_sessions(limit: int = Query(50, ge=1, le=100)):
    """The person's own past sessions."""
    return await _person_answer("/person/read", {"read": "sessions", "limit": limit})


@app.post("/api/my-sessions")
async def api_search_my_sessions(request: Request, limit: int = Query(50, ge=1, le=100)):
    """The turns of the person's own past sessions that hold these words. They come in the body: the access log keeps every address."""
    try:
        body = await request.json()
    except ValueError:
        body = None
    query = body.get("query") if isinstance(body, dict) else None
    if not isinstance(query, str) or not 0 < len(query.strip()) <= 1000:
        return JSONResponse({"error": "query: 1 to 1000 characters"}, status_code=400)
    return await _person_answer("/person/read", {"read": "sessions", "limit": limit, "query": query.strip()})


@app.get("/api/my-sessions/{session_id}")
async def api_my_session(session_id: str, from_turn: int = Query(0, ge=0)):
    if len(session_id) > 200:
        return JSONResponse({"error": "Session not found"}, status_code=404)
    answer = await _person_answer("/person/read", {"read": "session", "id": session_id, **({"from_turn": from_turn} if from_turn else {})})
    body = json.loads(answer.body) if answer.status_code == 200 else {"found": True}
    if body.get("found") is not True:
        if not re.search(r"transcript: (archived or absent|no turns)", str(body.get("reason") or "")):  # past-sessions/transcripts.ts: any other reason is a failure
            return JSONResponse({"error": "This past session could not be read."}, status_code=502)
        return JSONResponse({"error": "Session not found"}, status_code=404)
    return answer


# ---------------------------------------------------------------------------
# API: Delete Memory
# ---------------------------------------------------------------------------
# Erasure overrides pins: an explicit delete removes every copy of a memory,
# pinned or not, and the summaries built from it lose its section. This mirrors
# packages/mcp-server/src/erasure.ts (the collections, the link fields and the
# summary formats); keep the two in step.
QUARANTINE_COLLECTION = "memory_quarantine"
ERASURE_COLLECTIONS = [
    "claude_memories", "short_term_memory", "working_memory", "memories_hot", "memories_warm",
    "memories_cold", "learnings", "procedures", "trajectories", "episodes", "heuristics",
    # Writes the memory guard quarantined (AMG P2 item 5): erased with the rest.
    QUARANTINE_COLLECTION,
]
# A point id in canonical form (what _normalize_id returns for a valid id).
_POINT_ID_RE = re.compile(r"[0-9]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
_UUID_HYPHENATED_RE = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
_UUID_SIMPLE_RE = re.compile(r"[0-9a-fA-F]{32}")
_DIGITS_RE = re.compile(r"[0-9]+")
# Payload fields naming the memory a copy was made from, and the memories a
# derived point (a summary, an extracted fact) was built from.
COPY_LINK_FIELDS = ("original_id", "original_ids", "source_memory_id")
COPIED_IDS, _COPY_MARKS = "copied_ids", ("source_memory_id", "preloaded_by_pattern", "sync_source")  # erasure.ts COPIED_IDS
SOURCE_LINEAGE = "source_lineage"  # erasure.ts SOURCE_LINEAGE
DERIVED_LINK_FIELDS = (
    "summarized_from", "member_ids", "source_ids", "source_episode_ids", "source_fact_ids", "source_principle_ids",
)
# Audit stripping (erasure.ts stripAuditText): keys that hold point ids at any
# depth, keys whose value is metadata, and the actions an erasure writes itself.
_AUDIT_EXTRA_ID_KEYS = ("flagged_descendants", "deleted")
_AUDIT_META_KEYS = frozenset((
    "action", "timestamp", "time", "project", "sensitivity", "collection", "collection_name", "tier", "type", "status",
    "jurisdiction", "edge_type", "relationship", "mode", "operation", "tool", "tool_name", "sector", "polarity",
    "provenance_status", "label", "retention_policy", "retention_expires", "policy_decision", "outcome",
))
_ERASURE_AUDIT_ACTIONS = frozenset(("forget", "cascading_delete", "dashboard_delete"))
# (flag, id field, header(n), separator, marker(i)): what memory_summarize and
# memory_organize write (erasure.ts SUMMARY_FORMAT, CLUSTER_SUMMARY_FORMAT, MERGED_FORMAT).
_SECTION_FORMATS = (
    ("is_summary", "summarized_from", lambda n: f"[SUMMARIZED from {n} memories]\n\n", "\n\n---\n\n", lambda i: f"[{i}] "),
    ("is_cluster_summary", "member_ids", lambda n: f"[CLUSTER SUMMARY - {n} memories]\n\n", "\n\n", lambda i: f"{i}. "),
    ("is_merged", "source_ids", lambda n: "", "\n\n---\n\n", lambda i: ""),
)
_SCROLL_PAGE = 256
_MAX_SPLITS = 1000
_MAX_TRIES = 10  # how often a summary that keeps changing is read again
_MAX_SCAN_PAGES = 100_000


def _uuid_hex(s: str) -> str | None:
    """The 32 hex digits of a UUID spelled any way Qdrant 1.20 accepts as a point id
    (hyphenated or 32 digits in any case, a hyphenated UUID in braces, urn:uuid:
    in lower case before a hyphenated UUID), else None."""
    inner = s
    if len(s) == 38 and s.startswith("{") and s.endswith("}"):
        inner = s[1:-1]
    elif s.startswith("urn:uuid:"):
        inner = s[9:]
    elif _UUID_SIMPLE_RE.fullmatch(s):
        return s
    return inner.replace("-", "") if _UUID_HYPHENATED_RE.fullmatch(inner) else None


def _normalize_id(pid) -> str:
    """The canonical form of a point id (erasure.ts normalizePointId), the one
    function every id is written and matched with: a UUID in any spelling Qdrant
    accepts in lower-case hyphenated form, an integer without leading zeros;
    anything else unchanged (Qdrant refuses it as a point id)."""
    s = str(pid)
    h = _uuid_hex(s)
    if h is not None:
        h = h.lower()
        return f"{h[:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:]}"
    if _DIGITS_RE.fullmatch(s):
        return s.lstrip("0") or "0"
    return s


def _qid(key: str):
    """The id to send to Qdrant: an integer id as a number."""
    return int(key) if _DIGITS_RE.fullmatch(key) else key


def _is_point_id(key: str) -> bool:
    """erasure.ts isPointId: whether the store can have a point under this (normalized) id. It answers a read by anything else with an error."""
    return bool(_POINT_ID_RE.fullmatch(key)) and (not _DIGITS_RE.fullmatch(key) or int(key) < 2**64)


def _canonical_id_value(v):
    """An id as a payload field stores it: a string id in canonical form; an integer stays an integer."""
    return _normalize_id(v) if isinstance(v, str) else v


def _canonicalize_id_fields(payload: dict) -> dict:
    """payload with the link fields' ids in canonical form (erasure.ts canonicalizeIdFields)."""
    out = dict(payload)
    for f in (*COPY_LINK_FIELDS, COPIED_IDS, *DERIVED_LINK_FIELDS):
        if f in out:
            v = out[f]
            out[f] = [_canonical_id_value(x) for x in v] if isinstance(v, list) else _canonical_id_value(v)
    return out


def _named_ids(payload: dict | None, fields) -> list[str]:
    """The canonical ids a payload's fields hold."""
    out = []
    for f in fields:
        v = (payload or {}).get(f)
        for x in (v if isinstance(v, list) else [v]):
            if isinstance(x, (str, int)) and not isinstance(x, bool):
                out.append(_normalize_id(x))
    return out


def _names_id(payload: dict | None, fields, key: str) -> bool:
    return key in _named_ids(payload, fields)


def _any_field_set(fields) -> dict:
    """Every point with any of fields set. A Qdrant payload match is exact, and ids
    written before 1.1.10 are stored as their writer spelled them, so erasure
    reads every point with a link field and compares ids in canonical form."""
    return {"should": [{"must_not": [{"is_empty": {"key": f}}]} for f in fields]}


def _sha(v) -> str:
    """sha256 of a string, or of the compact JSON of any other value (erasure.ts sha256)."""
    s = v if isinstance(v, str) else json.dumps(v, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(s.encode()).hexdigest()


def _print_of(v) -> str:
    """The keyed fingerprint of a string, or of the compact JSON of any other value (audit-text.ts valueFingerprint)."""
    return audit_text.fingerprint(v if isinstance(v, str) else json.dumps(v, separators=(",", ":"), ensure_ascii=False))


async def _still_at_work() -> None:
    if _AT_WORK.get() is not None:
        await _AT_WORK.get().renew()


# erasure.ts COLD_TABLE: the Postgres cold tier, which a delete treats as one more collection.
COLD_TABLE = "memory.memories_cold"
_COLD_ERROR: contextvars.ContextVar = contextvars.ContextVar("cold_error", default=None)  # in a delete: [the first error, whether it was a timeout], then it is not asked again


_COLD_ANSWER_S = 6  # as postgres-cold.ts: a Postgres that says nothing for so long counts as one that is down


async def _in_time(work):
    """The result of `work`, or TimeoutError after _COLD_ANSWER_S. Not asyncio.wait_for: that waits until the work has
    ended, and asyncpg, cancelled, still waits for the server."""
    task = asyncio.ensure_future(work)
    try:
        done, _ = await asyncio.wait({task}, timeout=_COLD_ANSWER_S)
    except asyncio.CancelledError:
        task.cancel()
        raise
    if done:
        return task.result()
    task.add_done_callback(lambda t: t.cancelled() or t.exception())  # nobody asks for its error any more
    task.cancel()
    raise TimeoutError


async def _store_request(method: str, path: str, body: dict | None = None) -> dict:
    """qdrant_request, and for COLD_TABLE the same from Postgres: only the requests a delete makes, answered in Qdrant's form."""
    prefix = f"/collections/{COLD_TABLE}/points"
    if not path.startswith(prefix):
        return await qdrant_request(method, path, body)
    held = _COLD_ERROR.get()
    if held:
        return {"cold_error": held[0]}

    async def ask():
        pool = await ensure_mempg_pool()
        if pool is None:
            raise StoreReadError(f"{COLD_TABLE}: memory Postgres unreachable")
        async with pool.acquire() as conn:
            return await _cold_rows(conn, path[len(prefix):].split("?")[0], body or {})
    try:
        return {"result": await _in_time(ask()), "status": "ok"}
    except Exception as e:  # noqa: BLE001 - reported, the delete is then incomplete
        if getattr(e, "sqlstate", None) == "42P01":  # no such table: it has no rows
            return {"status": {"error": f"Not found: Collection `{COLD_TABLE}` doesn't exist!"}}
        error = str(e) if isinstance(e, StoreReadError) else f"{COLD_TABLE}: {safe_backend_error(e, 'postgres', 'delete')}"
        if held is not None:
            held += [error, isinstance(e, TimeoutError)]
        return {"cold_error": error}


async def _cold_rows(conn, what: str, body: dict):
    """postgres-cold.ts coldPoint, coldPointsWith, deleteColdPoint, rewriteColdPoint."""
    def points(rows):
        out = []
        for r in rows:
            payload = json.loads(r["payload"]) if isinstance(r["payload"], str) else r["payload"]
            out.append({"id": r["id"], "payload": {**(payload or {}), **({} if r["content"] is None else {"content": r["content"]})}})
        return out
    if what == "":
        return points(await conn.fetch(f"SELECT qdrant_id AS id, content, payload FROM {COLD_TABLE} WHERE qdrant_id = ANY($1::text[])", [str(i) for i in body["ids"]]))
    if what == "/scroll":
        fields = [c["must_not"][0]["is_empty"]["key"] for c in body["filter"]["should"]]
        return {"points": points(await conn.fetch(
            f"SELECT qdrant_id AS id, content, payload FROM {COLD_TABLE} WHERE payload ?| $1::text[] AND qdrant_id >= $2 ORDER BY qdrant_id LIMIT $3",
            fields, str(body.get("offset") or ""), body["limit"]))}
    if what == "/vectors":  # the text search follows the content
        return {}
    # Only while the row has the text that was read (_as_read).
    must = body["filter"]["must"]
    pid = str(must[0]["has_id"][0])
    text = next((c["match"]["value"] for c in must if c.get("key") == "content" and "match" in c), None)
    same = "qdrant_id = $1 AND coalesce(content, payload->>'content') IS NOT DISTINCT FROM $2::text"
    if what == "/delete":
        await conn.execute(f"DELETE FROM {COLD_TABLE} WHERE {same}", pid, text)
        return {}
    if what != "/payload":
        raise ValueError(f"no such request for {COLD_TABLE}")
    fields = {k: v for k, v in body["payload"].items() if v is not None}
    await conn.execute(f"UPDATE {COLD_TABLE} SET content = coalesce($3::text, content), payload = (coalesce(payload, '{{}}'::jsonb) - $4::text[]) || $5::jsonb WHERE {same}",
                       pid, text, fields.get("content"), [k for k, v in body["payload"].items() if v is None], json.dumps(fields))
    return {}


async def _scan_all(coll: str, flt: dict, with_payload):
    """(points, error): every point in coll matching flt, page by page (the offset
    is inclusive, as Qdrant's). A missing collection has none; another error is returned."""
    out, offset = [], None
    for _ in range(_MAX_SCAN_PAGES):
        await _still_at_work()
        body = {"limit": _SCROLL_PAGE, "with_payload": with_payload, "with_vector": False}
        if flt is not None:
            body["filter"] = flt
        if offset is not None:
            body["offset"] = offset
        resp = await _store_request("POST", f"/collections/{coll}/points/scroll", body)
        err = _qdrant_error(resp)
        if err:
            return (out, None) if err == "missing" else (None, err)
        pts = (resp.get("result") or {}).get("points") or []
        for p in pts:
            if p.get("id") is None or (offset is not None and _normalize_id(p["id"]) == _normalize_id(offset)):
                continue
            out.append(p)
        last = pts[-1].get("id") if pts else None
        if len(pts) < _SCROLL_PAGE or last is None or (offset is not None and _normalize_id(last) == _normalize_id(offset)):
            return out, None
        offset = last
    return None, f"more than {_MAX_SCAN_PAGES} pages; not every point was read"


def _build_sectioned(fmt, sections: list[str]) -> str:
    _, _, header, sep, marker = fmt
    return header(len(sections)) + "".join((sep if i else "") + marker(i + 1) + s for i, s in enumerate(sections))


def _marked_sections(fmt, content: str, digests: list):
    """content read as one section per digest, None when it does not read so: it was edited since (erasure.ts
    markedSections). Of the texts that begin at one place only one has the digest: each separator is looked at once."""
    _, _, header, sep, marker = fmt
    n = len(digests)
    first = header(n) + marker(1)
    if n < 1 or not content.startswith(first):
        return None
    sections, start = [], len(first)
    for i in range(1, n + 1):
        nxt = sep + marker(i + 1) if i < n else None  # the last section runs to the end
        digest, read, end = hashlib.sha256(), start, -1
        at = len(content) if nxt is None else content.find(nxt, start)
        while at >= 0:
            digest.update(content[read:at].encode())
            read = at
            if f"sha256:{digest.hexdigest()}" == digests[i - 1]:
                end = at
                break
            at = -1 if nxt is None else content.find(nxt, at + 1)
        if end < 0:
            return None
        sections.append(content[start:end])
        start = end + len(nxt or "")
    return sections


def _section_splits(fmt, content: str, n: int):
    """Every way content reads as exactly n sections of fmt; None when there are too many. For texts whose digests are
    missing or do not fit (_marked_sections)."""
    _, _, header, sep, marker = fmt
    if n < 1 or not content.startswith(header(n)):
        return []
    body = content[len(header(n)):]
    if not body.startswith(marker(1)):
        return []

    def lead(i):
        return (sep if i > 1 else "") + marker(i)

    # The last place where each section can begin: from any earlier one the rest can be read too, so no way is a dead end.
    last, end = {}, len(body)
    for i in range(n, 1, -1):
        end = last[i] = body.rfind(lead(i), 0, end)
        if end < 0:
            return []

    def begins(i, start):
        """Where section i + 1 can begin when section i begins at start."""
        frm, nxt_lead = start + len(lead(i)), lead(i + 1)
        while i < n and (nxt := body.find(nxt_lead, frm, last[i + 1] + len(nxt_lead))) >= 0:
            yield nxt
            frm = nxt + 1

    # Without recursion: a memory can have more sources than Python allows calls. The texts are cut only when the number is known.
    at, found = {1: 0}, []
    open_ = [begins(1, 0)]
    while open_:
        i = len(open_)
        if i == n:
            found.append([at[k] for k in range(1, n + 1)])
            if len(found) > _MAX_SPLITS:
                return None
            open_.pop()
        elif (nxt := next(open_[-1], None)) is None:
            open_.pop()
        else:
            at[i + 1] = nxt
            open_.append(begins(i + 1, nxt))
    return [[body[s + len(lead(k + 1)):e] for k, (s, e) in enumerate(zip(cut, [*cut[1:], len(body)]))] for cut in found]


def _own_earlier_ids(payload: dict | None) -> list[str]:
    """The ids this memory had itself before it was moved (erasure.ts ownEarlierIds)."""
    p = payload or {}
    if not isinstance(p.get(COPIED_IDS), list) and any(p.get(k) for k in _COPY_MARKS):
        return []
    others = set(_named_ids(p, [COPIED_IDS]))
    return [i for i in _named_ids(p, ["original_id", "original_ids"]) if i not in others]


# erasure.ts MADE_MARKS: what marks a text made from other memories. A copy keeps the marks of its source; that it names its source is none.
_MADE_MARKS = (*DERIVED_LINK_FIELDS, SOURCE_LINEAGE, "section_sha256", "is_summary", "is_cluster_summary", "is_merged", "merged_from", "is_compacted", "abstraction_tier", "made_from_several")


def _made_from_several(payload: dict | None) -> bool:
    """erasure.ts madeFromSeveral: whether the text of this memory was made from other memories; then its words can be theirs."""
    return any((payload or {}).get(k) not in (None, False) for k in _MADE_MARKS)


def _lineage_of(payload: dict | None) -> list[tuple[str, list[str]]]:
    """source_lineage of a derived point: (id of a source, the ids it had before or was built from)."""
    records = (payload or {}).get(SOURCE_LINEAGE)
    return [(_normalize_id(r["id"]), _named_ids(r, ["original_ids"])) for r in (records if isinstance(records, list) else [])
            if isinstance(r, dict) and isinstance(r.get("id"), (str, int))]


def _made_sources(payload: dict | None) -> set:
    """The sources of a derived point that were themselves made from several memories (made_from_several in source_lineage)."""
    records = (payload or {}).get(SOURCE_LINEAGE)
    return {_normalize_id(x["id"]) for x in (records if isinstance(records, list) else []) if isinstance(x, dict) and x.get("made_from_several") and isinstance(x.get("id"), (str, int))}


_SECTION_DIGESTS = "section_sha256"  # erasure.ts SECTION_DIGESTS


def _plan_derived(payload: dict, target: str, old: set, replacement: str | None, also_gone: set = frozenset()) -> dict:
    """Rewrite a derived point without (or with a replaced) target section, or delete it (erasure.ts planDerived). The
    sections of also_gone, sources that somebody else is deleting, go in the same step. "removed": (id, text, sure) of each
    section taken out, sure when its digest shows whose text it is and that source was not itself made from others; "inseparable": the sections could not be told apart."""
    fmt = next((f for f in _SECTION_FORMATS if payload.get(f[0]) is True and _names_id(payload, [f[1]], target)), None)
    if fmt is None:
        return {"kind": "delete", "reason": "derived content that cannot be split (not a sectioned summary)"}
    ids = payload.get(fmt[1]) or []
    pos = [i for i, v in enumerate(ids) if isinstance(v, (str, int)) and _normalize_id(v) == target]
    dropped = [i for i, v in enumerate(ids) if (replacement is None if i in pos else isinstance(v, (str, int)) and _normalize_id(v) in also_gone)]
    content = payload.get("content") if isinstance(payload.get("content"), str) else ""
    digests = payload.get(_SECTION_DIGESTS)
    marked = _marked_sections(fmt, content, digests) if isinstance(digests, list) and len(digests) == len(ids) else None
    splits, old = ([marked], set()) if marked else (_section_splits(fmt, content, len(ids)), old)  # else it was edited since
    made = _made_sources(payload)
    sure = [bool(marked) and _normalize_id(v) not in made if isinstance(v, (str, int)) else False for v in ids]
    if len(dropped) == len(ids):
        return {"kind": "delete", "reason": "nothing left once the erased memory's section is removed", "removed": [(_normalize_id(v), splits[0][i], sure[i]) for i, v in enumerate(ids)] if len(splits or []) == 1 else []}
    if not splits:
        return {"kind": "delete", "reason": "summary text cannot be split into one section per source", "inseparable": True}
    fitting = [s for s in splits if all(s[i] in old for i in pos)] if old else splits
    if not fitting and replacement is not None and any(all(s[i] == replacement for i in pos) for s in splits):
        return {"kind": "unchanged"}  # already updated through another copy of the same summary
    # No part reads like the memory: it was edited since. Where the text splits one way only, its place still says which part it is.
    fitting = fitting or splits
    stay = [i for i in range(len(ids)) if i not in dropped]
    kept = [[replacement if i in pos else secs[i] for i in stay] for secs in fitting]
    if len({_build_sectioned(fmt, k) for k in kept}) != 1:
        return {"kind": "delete", "reason": "summary text splits more than one way, so it cannot be split safely", "inseparable": True}
    keep_ids, text = [ids[i] for i in stay], _build_sectioned(fmt, kept[0])
    new_payload = {**payload, "content": text, fmt[1]: keep_ids,
                   "erasure_rewritten_at": datetime.now(timezone.utc).isoformat()}
    if payload.get(_SECTION_DIGESTS):
        new_payload[_SECTION_DIGESTS] = [f"sha256:{_sha(x)}" for x in kept[0]]
    gone = {_normalize_id(ids[i]) for i in dropped}
    if gone and payload.get(SOURCE_LINEAGE):
        new_payload[SOURCE_LINEAGE] = [{"id": i, "original_ids": o, **({"made_from_several": True} if i in made else {})} for i, o in _lineage_of(payload) if i not in gone]
    return {"kind": "rewrite", "content": text, "payload": new_payload, "removed": [(_normalize_id(ids[i]), secs[i], sure[i]) for secs in fitting for i in dropped]}


def _qdrant_error(resp: dict) -> str | None:
    """None for a successful Qdrant answer; "missing" for a collection that does not exist; else the error."""
    if isinstance(resp, dict) and "result" in resp:
        return None
    if isinstance(resp, dict) and "cold_error" in resp:  # _store_request
        return resp["cold_error"]
    err = (resp or {}).get("status", {}) if isinstance(resp, dict) else {}
    msg = err.get("error", "") if isinstance(err, dict) else ""
    if isinstance(msg, str) and msg.startswith("Not found: Collection"):
        return "missing"
    # Never the server's own text (backend_errors.py): a fixed phrase only.
    return "Qdrant answered an error"


_NOTE_ACTION, _UNFINISHED = "delete_started", "unfinished_until"  # deletion-note.ts, stored-text.ts UNFINISHED


def _note_id(pid: str) -> str:
    """Where the note of a delete of `pid` is: the MCP server computes the same (deletion-note.ts noteId)."""
    x = hashlib.sha256(f"delete:{_normalize_id(pid)}".encode()).hexdigest()
    return f"{x[:8]}-{x[8:12]}-5{x[13:16]}-8{x[17:20]}-{x[20:32]}"


def _time_of(v) -> float | None:
    try:
        return datetime.fromisoformat(str(v).replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


# erasure.ts DELETE_COVERS
_DELETE_COVERS = "A delete covers the memory collections: every copy of the memory, its section in summaries and merges, what was extracted from it, what causal_debug and self_assess kept of it, and the text in earlier audit entries. Notes of other memories, and the log entry of an edit of another memory, lose what clearly quotes it; what may be a quote (20 characters in a row or more), or may also be the words of a memory you still have, stays and is named. If memory_organize of a version before this one merged a memory that was itself a merged one, the new merged memory does not name it: delete the ids it was made from (source_ids of the new merged memory). In a merged memory, the part of a memory that still exists itself stays and is named (parts_left), and a part that was made from several memories and cannot be told apart goes whole: the other memories whose text went with it, and that you have no memory of, are named (other_text_removed). Automatic workflows from before 3.1.0 write to the store directly and are not covered: import the new workflow files together with the update. In team mode, what the scheduled workflows made from the memory goes too (session recordings, trails, patterns, skills), and the next run makes it again from what is left. Not covered: session transcripts, in one-person use the results of the scheduled workflows (session recordings, discovered skills, predictive patterns), trajectories and episodes that tell the same in their own words, the world model, sandbox runs, tasks sent to other agents and their results (a2a_tasks), other copies in Postgres, Memgraph, and backups."
_NOTE_MISSING = "the record of this delete could not be written: what was found is removed, but a move at the same time may have left a copy; repeat the delete"


async def _unfinished_deletes() -> list[dict]:
    """Deletes that were started and did not finish, oldest first: repeating one finishes it. Raises when they cannot be read."""
    audit = config.get("collections", {}).get("audit_log", "audit_log")
    pts, err = await _scan_all(audit, {"must": [{"key": "action", "match": {"value": _NOTE_ACTION}}, {"is_empty": {"key": "finished_at"}}]}, True)
    if err:
        raise StoreReadError(err)
    found = [p.get("payload") or {} for p in pts or []]
    return sorted(({"id": (p.get("details") or {}).get("memory_id"), "started_at": p.get("started_at")} for p in found), key=lambda d: str(d["started_at"]))


OPEN_DELETES, _OPEN_DELETES_SIZE = "open_deletes", 4  # open-delete.ts
EARLIER_WORDINGS, _EARLIER_WORDINGS_SIZE = "earlier_wordings", 4  # earlier-wordings.ts
# erasure.ts NOTHING_REMOVED, SEARCH_UNFINISHED
_NEWER_LEFT = "Another memory was stored under the same id after that delete began. It stays; to remove it, delete the id again."
_MAY_STILL_QUOTE = "If it was deleted before with `collection`, or with a memory it was merged into, notes of other memories, and the log entries of their edits, may still quote it."
_NOTHING_REMOVED = "nothing was removed yet, repeat the delete: what it needs to finish could not be put on record. Until then the memory stays, but it is not moved, copied or put into a summary"
_COLD_UNFINISHED = "The delete is incomplete: Postgres did not finish, so a row of the memory in the cold tier may be left. What the other collections held is removed. Repeat the delete to finish it; that also works when the memory is gone there."
_SEARCH_UNFINISHED = "The delete is incomplete: the memory is removed, but the search for quotes in other records is not finished. The text needed for it is kept internally until then. Repeat the delete to finish it; that also works when the memory is gone."

_COPY_MAY_BE_LEFT = "The delete is incomplete: a memory collection could not be read or changed (see errors), so a copy of the memory, or a summary with its text, may be left there. Repeat the delete to finish it; that also works when the memory is gone elsewhere."  # erasure.ts COPY_MAY_BE_LEFT


# erasure.ts TEXT_GONE, INSEPARABLE
_TEXT_GONE = "The memory is gone, but quotes of it in other records could not be looked for: an earlier delete stopped before it had read the text, one with `collection` removed the last copy, or another delete of it finished at the same time, and the text is nowhere now. Search the memories for words from it and delete what you find. This delete is closed, and this is said only once"
_NOT_COMPARED = "the ids it had before could not be compared with those of other memories, so it was not deleted; repeat the delete"
_INSEPARABLE = "this text was merged from several memories and does not show which part is from the deleted one, and one of these memories exists only there, so nothing was removed from it. Store the part you want to keep as a new memory, delete this merged one, then repeat the delete"
# The same while it is not known whether the others still exist: then nobody is told to delete the text.
_INSEPARABLE_NOT_READ = "this text was merged from several memories and does not show which part is from the deleted one, and it could not be read whether the other memories still exist, so nothing was removed from it. Repeat the delete"
_AT_WORK: contextvars.ContextVar = contextvars.ContextVar("open_delete", default=None)  # the delete of this request
_RENEW_S = 60  # open-delete.ts RENEW_MS


class _OpenDelete:
    """open-delete.ts OpenDelete: what an unfinished delete needs to go on, the ids it covers and the texts it still has
    to look for in other records. Kept in a collection only the delete code reads, until the search is done. Every run
    writes its own record and takes in those earlier or parallel runs left for the same memory; a record is removed
    only while it has the mark it was read with. A failure raises StoreReadError."""

    def __init__(self, memory_id: str, started_at: str):
        self.memory_id, self.started_at = memory_id, started_at
        self.ids, self.related, self.texts, self.resumed = {memory_id}, set(), {}, False
        self.whole_parts: dict[tuple, dict] = {}  # open-delete.ts WholePart: parts that go whole though they held words of others. Ids only
        self._own, self._mark, self._taken, self._renewed = str(uuid.uuid4()), None, [], 0.0
        self._at_work = True

    def _size(self) -> int:
        return len(self.ids) + len(self.related) + len(self.texts) + len(self.whole_parts)

    def _add_whole(self, parts) -> None:
        """The first record of a part stays: it was made when the memory was still there to say what is its own."""
        for p in parts if isinstance(parts, list) else []:
            if isinstance(p, dict) and all(isinstance(p.get(k), str) for k in ("collection", "id", "part")) and isinstance(p.get("of"), list):
                self.whole_parts.setdefault((p["collection"], p["id"], p["part"]), {"collection": p["collection"], "id": p["id"], "part": p["part"], "of": [i for i in p["of"] if isinstance(i, str)]})

    def _add(self, texts) -> None:
        for t in texts:
            if t.get("content") or t.get("texts") or t.get("tags"):
                self.texts[json.dumps(t, sort_keys=True)] = t

    async def load(self) -> None:
        """Read what other runs left for this memory, those of a delete from one collection too: this one covers all."""
        pts, err = await _scan_all(OPEN_DELETES, {"should": [{"key": k, "match": {"value": self.memory_id}} for k in ("memory_id", "ids")]}, True)
        if err:
            raise StoreReadError(err)
        for p in pts or []:
            held, key = p.get("payload") or {}, (p["id"], (p.get("payload") or {}).get("mark"))
            if _normalize_id(p["id"]) == self._own or key in self._taken:
                continue
            self.ids |= {_normalize_id(i) for i in held.get("ids") or [] if isinstance(i, str)}
            self.related |= {_normalize_id(i) for i in held.get("related") or [] if isinstance(i, str)}
            self._add(t for t in held.get("texts") or [] if isinstance(t, dict))
            self._add_whole(held.get("whole_parts"))
            then, now = _time_of(held.get("started_at")), _time_of(self.started_at)
            if then is not None and now is not None and then < now:
                self.started_at = held["started_at"]
            self._taken.append(key)
            self.resumed = True

    async def keep(self, ids=(), texts=(), related=(), whole=None) -> None:
        """Have these on record before anything that holds them is removed. Raises when that is not certain."""
        before = self._size()
        self.ids |= set(ids)
        self.related |= set(related)
        self._add(texts)
        self._add_whole(whole)
        if not (self.texts or self.whole_parts) or (self._mark and not self._taken and self._size() == before):
            return
        mark = str(uuid.uuid4())
        point = {"id": self._own, "vector": [1.0] + [0.0] * (_OPEN_DELETES_SIZE - 1), "payload": {
            "memory_id": self.memory_id, "started_at": self.started_at, "renewed_at": datetime.now(timezone.utc).isoformat() if self._at_work else self.started_at, "mark": mark, "ids": sorted(self.ids),
            "related": sorted(self.related), "texts": list(self.texts.values()), **({"whole_parts": list(self.whole_parts.values())} if self.whole_parts else {})}}

        async def store():
            return _qdrant_error(await qdrant_request("PUT", f"/collections/{OPEN_DELETES}/points?wait=true", {"points": [point]}))
        # A parallel run may take this record in and remove it before it is read back: then it is written once more.
        for _ in range(5):
            err = await store()
            if err == "missing":  # another run may just have made it
                await qdrant_request("PUT", f"/collections/{OPEN_DELETES}", {"vectors": {"size": _OPEN_DELETES_SIZE, "distance": "Dot"}})
                err = await store()
            if err:
                raise StoreReadError(err)
            if ((await _stored(OPEN_DELETES, self._own)) or {}).get("mark") == mark:
                break
        else:
            raise StoreReadError("what the delete needs could not be read back")
        self._mark, self._renewed = mark, time.time()
        await self._drop_taken()  # they are in this record now

    async def leave(self, ids, texts, related) -> None:
        """open-delete.ts leave: another delete is about to take out the last text of this memory and leaves it here for
        the delete of this memory. It is not at work itself, so no move waits for it."""
        self._at_work = False
        await self.keep(ids, texts, related)

    async def take_back(self) -> None:
        if self._mark:
            await self._drop(self._own, self._mark)
            self._mark = None

    async def renew(self) -> None:
        """Say that this delete is still at work, once a minute: no move starts meanwhile (open-delete.ts renew)."""
        if not self._mark or time.time() - self._renewed < _RENEW_S:
            return
        self._renewed = time.time()
        try:  # a failure is no reason to stop: a move that starts then finds the note of this delete
            await qdrant_request("POST", f"/collections/{OPEN_DELETES}/points/payload?wait=true", {
                "payload": {"renewed_at": datetime.now(timezone.utc).isoformat()}, "filter": {"must": [{"key": "mark", "match": {"value": self._mark}}]}})
        except Exception:
            pass

    async def _drop(self, pid, mark) -> None:
        err = _qdrant_error(await qdrant_request("POST", f"/collections/{OPEN_DELETES}/points/delete?wait=true", {
            "filter": {"must": [{"has_id": [pid]}, {"key": "mark", "match": {"value": mark}}]}}))
        if err:
            raise StoreReadError(err)

    async def _drop_taken(self) -> None:
        for key in list(self._taken):
            await self._drop(*key)
            self._taken.remove(key)

    async def close(self) -> bool:
        """The search is done: remove the record. False when another run has more to look for: then search again for that."""
        before = self._size()
        await self.load()
        if self._size() != before:
            await self.keep()
            return False
        await self._drop_taken()  # nothing in them that was not looked for
        if self._mark:
            await self._drop(self._own, self._mark)
            if await _stored(OPEN_DELETES, self._own) is not None:
                raise StoreReadError("the internal record of this delete could not be removed")
            self._mark = None
        return True


async def _delete_note(pid: str) -> dict:
    """The note of a delete of pid, {} when there is none."""
    n = await _stored(config.get("collections", {}).get("audit_log", "audit_log"), _note_id(pid)) or {}
    return n if n.get("action") == _NOTE_ACTION else {}


async def _part_is_going(pid: str, made_at) -> bool:
    """deletion-note.ts partIsGoing: whether the part of pid in a text made at made_at goes with a delete of pid: that
    delete began after the text was made (an id can be used again) and got as far as having its own text on record."""
    n = await _delete_note(pid)
    made, began = _time_of(made_at), _time_of(n.get("started_at"))
    return bool(n.get("finished_at") or n.get("text_read")) and not (made is not None and began is not None and made > began)


async def _leave_texts(pid: str, payload: dict, mine: set, only: set | None = None) -> None:
    """erasure.ts leaveTexts: no delete takes away the last text of a memory whose own delete is not finished. The part of
    each such memory in this point is put on the record of that memory's delete, and read back, before the point goes
    (or, with only, before the parts of those go)."""
    content = payload.get("content")
    if not isinstance(content, str) or not content:
        return
    for i in dict.fromkeys([pid, *_named_ids(payload, [*DERIVED_LINK_FIELDS, *COPY_LINK_FIELDS])]):
        theirs = {} if i in mine or (only is not None and i not in only) else await _delete_note(i)
        if not theirs or theirs.get("finished_at"):
            continue
        part = [{"id": i, "content": content, **({} if _made_from_several(payload) else {"own": True})}]
        if _names_id(payload, DERIVED_LINK_FIELDS, i):
            part = [_section_text(*x) for x in _plan_derived(payload, i, set(), None).get("removed") or [] if x[0] == i]
        if part:
            await _leave_for(i, theirs, part, [pid])


def _section_text(pid: str, text: str, sure: bool) -> dict:
    """erasure.ts sectionText: without a digest a section may be the memory's text: a note that quotes it stays and is named."""
    return {"id": pid, "content": text, "own": True} if sure else {"id": pid, "texts": [text]}


async def _leave_for(pid: str, theirs: dict, texts: list, related: list) -> None:
    record = _OpenDelete(pid, theirs.get("started_at"))
    await record.leave(_named_ids(theirs.get("details"), ["memory_ids"]), texts, related)
    if (await _delete_note(pid)).get("finished_at"):
        await record.take_back()  # done meanwhile: it had its text


async def _leave_earlier_wordings(collections, mine: set) -> None:
    """erasure.ts leaveEarlierWordings: the same for a wording from before an edit, which only the audit log has."""
    others = {}
    for d in await _unfinished_deletes():
        pid = _normalize_id(str(d["id"]))
        theirs = {} if pid in mine else await _delete_note(pid)
        if theirs and not theirs.get("finished_at") and not theirs.get("text_read"):
            others[pid] = theirs
    if not others:
        return
    read = [(pid, p) for pid in others for p in await _copies_of(collections, pid)]
    texts, err = await _pre_edit_texts(set(others), _own_words(read))
    if err:
        raise StoreReadError(err)
    for pid, theirs in others.items():
        if own := [t for t in texts if t.get("id") == pid]:
            await _leave_for(pid, theirs, own, [])


async def _open_deletes() -> list[dict]:
    """Deletes whose search is not finished. No text. One from one collection says so: only the same delete finishes just that.
    Raises when they cannot be read."""
    pts, err = await _scan_all(OPEN_DELETES, None, ["memory_id", "ids", "started_at", "collection"])
    if err:
        raise StoreReadError(err)
    return [{k: v for k, v in (p.get("payload") or {}).items() if k in ("ids", "started_at", "collection")} | {"id": (p.get("payload") or {}).get("memory_id")} for p in pts or []]


async def _erase_everywhere(memory_id: str, collections: list[str]) -> dict:
    """Delete memory_id from every collection and the Postgres cold tier, plus every point that names it as
    the source of a copy (and that copy's own id, transitively); re-scan once
    more for copies made mid-erasure; rewrite or delete the summaries built from
    the erased ids. Ids are compared in canonical form on this side (a Qdrant
    payload match is exact), so links written in another spelling are found.
    Returns the erased points, the summaries handled, Qdrant errors (a missing
    collection is not one) and anything still readable."""
    root = _normalize_id(memory_id)
    if _mempg_params:  # first, so that no row is left to copy from when the points are gone
        collections = [COLD_TABLE, *collections]
        _COLD_ERROR.set([])
    erased, derived, errors, reported, still_present, noted = [], [], [], set(), [], set()
    started = datetime.now(timezone.utc).isoformat()
    open_, inseparable, also_removed, parts_left, not_known = _OpenDelete(root, started), [], [], [], []  # erasure.ts ErasureResult
    _AT_WORK.set(open_)  # what this request reads and writes from here on renews the record

    def texts_of(pid, payload):
        return _erased_texts(root, [{"id": pid, "payload": payload}])

    async def finish() -> str:
        """Call it when the search in the other records is done: it removes the internal record and completes the
        note. "again": another run left more to look for."""
        if errors or still_present:
            return "open"
        try:
            if not await open_.close():
                return "again"
        except Exception as e:
            fail(OPEN_DELETES, root, safe_backend_error(e, "Qdrant", OPEN_DELETES))
            return "open"
        finished = datetime.now(timezone.utc).isoformat()
        for pid in sorted(noted):
            await note(pid, finished)
        if lost and not any(text_known(pid) for pid in {root, *doomed, *noted, *seen}):
            fail(OPEN_DELETES, root, _TEXT_GONE)
        # Another delete may have left a text just before it could see that this one is done (_leave_for looks after it wrote).
        try:
            if not await open_.close():
                return "again"
        except Exception as e:
            fail(OPEN_DELETES, root, safe_backend_error(e, "Qdrant", OPEN_DELETES))
        return "open" if any(e["error"] != _TEXT_GONE for e in errors) else "done"

    def result(ids, **more) -> dict:
        return {"root": root, "ids": sorted({*ids, *open_.ids}), "erased": erased, "derived": derived, "errors": errors,
                "still_present": still_present, "inseparable": inseparable, "also_removed": also_removed, "parts_left": parts_left, "not_known": not_known, "open": open_, "finish": finish,
                "text_known": lambda: any(text_known(pid) for pid in {root, *doomed, *noted, *seen}), "newer_left": root in reused, **more}

    async def not_started(ids, e) -> dict:
        errors.append({"collection": OPEN_DELETES, "id": root, "error": f"{_NOTHING_REMOVED} ({safe_backend_error(e, 'Qdrant', OPEN_DELETES)})"})
        still_present.extend([{"collection": coll, "id": pid} for pid in sorted(ids) for coll in collections if await read(coll, pid)])
        return result(ids, not_started=True)

    def fail(coll, pid, msg):
        if (coll, pid) not in reported:
            reported.add((coll, pid))
            errors.append({"collection": coll, "id": pid, "error": msg})

    async def read(coll, pid):
        got = await _store_request("POST", f"/collections/{coll}/points", {"ids": [_qid(pid)], "with_payload": True, "with_vector": False})
        err = _qdrant_error(got)
        if err:
            if err != "missing":
                fail(coll, pid, err)
            return None
        return mine(pid, (got.get("result") or [None])[0])

    own = {}  # a point's canonical id -> the ids that memory had itself before it was moved
    made_at = {}  # per point that names an earlier id: the earliest and the latest date it was made; no limit where one cannot be read
    until = {}  # an id a memory of this delete had before it was moved -> when that memory was made; in a repeat, every id of the delete, the asked one too -> when it began
    reused = {}  # an id that another memory has, or was moved from -> when that one was made; a new note on it would stop that memory too

    links_unread = False  # a collection could not be read: another memory in it may have an earlier id of this one by now

    def earlier_ids(pid) -> set:
        ids = set() if is_later(pid, made_at.get(pid, (None,))[0]) else own.get(pid, set())  # those of another memory that has this id now are its own
        for k in ids - {root}:
            until[k] = max(until.get(k, -math.inf), made_at[pid][1])
        return ids

    def is_later(k, at) -> bool:
        """A copy keeps the date of its memory. What was made later under an earlier id (a scratch key that was used
        again), or was copied from that, is another memory. Without a readable date on both sides it counts as a copy,
        and goes (erasure.ts isLater)."""
        return at is not None and at > until.get(k, math.inf)

    def mine(pid, point):
        """The point, or None when it is another memory that has this earlier id now."""
        return None if point and is_later(pid, _time_of((point.get("payload") or {}).get("created_at"))) else point

    def copies_in(by_id, pid) -> set:
        """The copies that name `pid`, without those of another memory that had the id later."""
        return {c for c in by_id.get(pid, ()) if not is_later(pid, made_at[c][0])}

    async def is_reused(k) -> bool:
        nonlocal links_unread
        if k in reused or k not in until:
            return k in reused
        found = [made_at[c][0] for c, ids in own.items() if k in ids]
        for coll in collections:
            got = await _store_request("POST", f"/collections/{coll}/points", {"ids": [_qid(k)], "with_payload": True, "with_vector": False})
            err = _qdrant_error(got)
            links_unread = links_unread or (err or "missing") != "missing"
            point = None if err else (got.get("result") or [None])[0]
            if point:
                found.append(_time_of((point.get("payload") or {}).get("created_at")))
        later = [at for at in found if is_later(k, at)]
        if later:
            reused[k] = min(later)
        return k in reused

    async def index_copies():
        """collection -> canonical id named as a source -> the canonical ids of the copies naming it."""
        nonlocal links_unread
        index, links_unread = {}, False
        for coll in collections:
            pts, err = await _scan_all(coll, _any_field_set(COPY_LINK_FIELDS), [*COPY_LINK_FIELDS, COPIED_IDS, *_COPY_MARKS, "created_at"])
            if err:
                fail(coll, root, err)
                links_unread = True
            by_id = {}
            for p in pts or []:
                pid = _normalize_id(p["id"])
                own.setdefault(pid, set()).update(_own_earlier_ids(p.get("payload")))
                at, was = _time_of((p.get("payload") or {}).get("created_at")), made_at.get(pid, (math.inf, -math.inf))
                made_at[pid] = (-math.inf, math.inf) if at is None else (min(was[0], at), max(was[1], at))
                for k in _named_ids(p.get("payload"), COPY_LINK_FIELDS):
                    by_id.setdefault(k, set()).add(pid)
            index[coll] = by_id
        return index

    seen, queue, contents, doomed = {root}, [root], {}, set()
    text_read = lost = False

    async def drain(copies):
        while queue:
            pid = queue.pop(0)
            for coll in collections:
                got = await _store_request("POST", f"/collections/{coll}/points", {"ids": [_qid(pid)], "with_payload": True, "with_vector": False})
                err = _qdrant_error(got)
                if err:
                    if err != "missing":
                        fail(coll, pid, err)
                    continue
                point = mine(pid, (got.get("result") or [None])[0])
                # It goes only as it was read: the text of an edit in between is searched for too.
                for _ in range(_MAX_TRIES if point else 0):
                    payload = point.get("payload") or {}
                    if links_unread and _own_earlier_ids(payload):
                        fail(coll, pid, _NOT_COMPARED)
                        break
                    try:
                        await open_.keep([] if pid in reused else [pid], texts_of(pid, payload))  # before it is gone
                        await hand_over(coll, pid, payload)
                    except Exception as e:
                        fail(coll, pid, safe_backend_error(e, "Qdrant", OPEN_DELETES))
                        break
                    if isinstance(payload.get("content"), str):
                        contents.setdefault(pid, set()).add(payload["content"])
                    only = _as_read(_qid(pid), payload)
                    derr = _qdrant_error(await _store_request("POST", f"/collections/{coll}/points/delete?wait=true", {"filter": only}))
                    if derr:
                        fail(coll, pid, derr)
                        break
                    point = await read(coll, pid)
                    if point is None or _as_read(_qid(pid), point.get("payload") or {}) == only:
                        erased.append({"collection": coll, "id": pid, "payload": payload})  # one that is still there is reported below
                        break
                else:
                    if point:
                        fail(coll, pid, "it kept changing while it was deleted; repeat the delete")
                for cid in sorted(earlier_ids(pid) - noted):
                    if not await is_reused(cid):
                        await note(cid)
                        await note(root)
                # What is left under an id this memory had before, and copies under another id that name this one.
                for cid in sorted(earlier_ids(pid) | copies_in(copies.get(coll, {}), pid)):
                    if cid not in seen:
                        seen.add(cid)
                        queue.append(cid)

    async def rescan():
        copies = await index_copies()
        late = []
        for coll in collections:
            for source in copies.get(coll, {}):
                if source not in seen:
                    continue
                for cid in sorted(copies_in(copies[coll], source)):
                    if cid not in seen and cid not in [lid for _, lid in late]:
                        late.append((coll, cid))
        return late, copies

    # Summaries and other derived points built from an erased id: every point
    # with a derived link field is read once, and each one that names an erased
    # (or rewritten) id is re-read before it is changed.
    derived_index, source_names = {}, {}  # source_names: an earlier id of a source -> the ids derived points name it by
    parts = []  # the same, one entry per derived point and source: (collection, point, source, its earlier ids, made from several)

    async def index_derived():
        derived_index.clear()
        source_names.clear()
        parts.clear()
        for coll in collections:
            fields = [*DERIVED_LINK_FIELDS, SOURCE_LINEAGE]
            pts, err = await _scan_all(coll, _any_field_set(fields), [*fields, "created_at"])
            if err:
                fail(coll, root, err)
            by_id = derived_index[coll] = {}
            for p in pts or []:
                # What was made after another memory got the id was made from that one.
                at = _time_of((p.get("payload") or {}).get("created_at"))
                of_other = {k for k, since in reused.items() if at is not None and at >= since}
                for k in set(_named_ids(p.get("payload"), DERIVED_LINK_FIELDS)) - of_other:
                    by_id.setdefault(k, set()).add(_normalize_id(p["id"]))
                made = _made_sources(p.get("payload"))
                for sid, earlier in _lineage_of(p.get("payload")):
                    earlier = [k for k in earlier if k not in of_other]
                    parts.append((coll, _normalize_id(p["id"]), sid, earlier, sid in made))
                    for k in earlier:
                        source_names.setdefault(k, set()).add(sid)

    async def exists(pid) -> bool | None:
        """Whether a point has this id; None when a collection could not be read (reported)."""
        known = True
        for coll in collections:
            got = await _store_request("POST", f"/collections/{coll}/points", {"ids": [_qid(pid)], "with_payload": False, "with_vector": False})
            err = _qdrant_error(got)
            if err and err != "missing":
                fail(coll, pid, err)
                known = False
            elif not err and got.get("result"):
                return True
        return False if known else None

    def text_known(pid) -> bool:
        """Whether the text of pid was read from the memory itself, now or by an earlier run: an earlier wording is not what it says."""
        return any(t.get("id") == pid and not t.get("earlier") and (isinstance(t.get("content"), str) or t.get("texts")) for t in open_.texts.values())

    async def is_last_of(payload, target) -> bool | None:
        """Whether this text is all that is left of another memory it was made from: then it does not go because of target. None when none is known to be gone and one could not be read."""
        last = False
        for i in _named_ids(payload, DERIVED_LINK_FIELDS):
            if i == target or i in seen or i in doomed or await _part_is_going(i, payload.get("created_at")):
                continue
            there = await exists(i)
            if there is False:
                return True
            if there is None:
                last = None
        return last

    handed_over = set()

    async def hand_over(coll, pid, payload, target=root, only=None) -> None:
        """Before a point is taken out or loses sections: what it has of other memories that are being deleted goes to them."""
        key = (coll, pid, json.dumps(payload.get("content"), sort_keys=True))
        if key not in handed_over:
            await _leave_texts(pid, payload, {root, target, *seen, *doomed, *noted}, only)
            handed_over.add(key)

    unreached = []  # copies still found after the last pass were never erased
    rewritten, deleted_derived, steps = [], [], 0

    async def revise_all(target, old, replacement, above) -> bool:
        """Take target out of every derived point that names it, or give its section the text `replacement`.
        The points built from such a point come first, and it is changed only when they are done: until then it
        names target, so an erasure that is repeated finds what is left. False when something is left."""
        done = True
        for coll in collections:
            for pid in sorted(derived_index.get(coll, {}).get(target, ())):
                if pid in above:  # two points that name each other
                    continue
                planned, state = set(), "changed"
                for _ in range(_MAX_TRIES):  # another delete or an edit may change it meanwhile: then it is read and planned again
                    state = await revise(coll, pid, target, old, replacement, above, planned)
                    if state != "changed":
                        break
                else:
                    unreached.append((coll, pid))
                    fail(coll, pid, "the summary kept changing while the erased text was removed from it and may still hold it; retry the erasure")
                done = done and state == "done"
        return done

    async def revise(coll, pid, target, old, replacement, above, planned) -> str:
        """One attempt at one derived point: "done", "failed", or "changed" when somebody changed it since it was read."""
        nonlocal steps
        steps += 1
        if steps > 10_000:
            fail(coll, pid, "too many summaries are built from each other; retry the erasure")
            return "failed"
        try:
            got = await _store_request("POST", f"/collections/{coll}/points", {"ids": [_qid(pid)], "with_payload": True, "with_vector": False})
            err = _qdrant_error(got)
            if err:
                if err == "missing":
                    return "done"
                fail(coll, pid, err)
                return "failed"
            p = (got.get("result") or [None])[0]
            if not p or not _names_id(p.get("payload"), DERIVED_LINK_FIELDS, target):
                return "done"
            payload = p.get("payload") or {}
            before = payload.get("content") if isinstance(payload.get("content"), str) else ""
            # Another delete may be at work on this point for another source. Taking out both in one step, neither waits for the other.
            also = {i for i in _named_ids(payload, DERIVED_LINK_FIELDS) if i != target and await _part_is_going(i, payload.get("created_at"))}
            plan = _plan_derived(payload, target, old, replacement, also)
            if plan["kind"] == "unchanged":
                return "done"
            unknown = replacement is None and not text_known(target)
            last_of = (unknown or await is_last_of(payload, target)) if plan.get("inseparable") else False
            if last_of is not False:
                known = next((x for x in inseparable if x["id"] == pid and x["collection"] == coll), None)
                if known is None:
                    inseparable.append({"collection": coll, "id": pid, **({"not_read": True} if last_of is None else {})})
                elif last_of:
                    known.pop("not_read", None)
                fail(coll, pid, _INSEPARABLE if last_of else _INSEPARABLE_NOT_READ)
                return "failed"
            # A section is on record before it is taken out, for the search in other records: it may be an older wording, or the
            # only one left. Of a text that shows no parts nobody can say what in it is the erased one's: it is
            # on record whole, "along", so that what quotes it is named.
            last = [_section_text(*x) for x in plan.get("removed") or [] if x[1] and x[1] not in old]
            if plan["kind"] == "delete" and not plan.get("removed"):
                last.append({**{k: v for k, v in _payload_text(pid, payload).items() if k in ("id", "content", "texts")}, "along": True})
            if last:
                await open_.keep((), last, [pid])
            if plan["kind"] == "delete" or also:
                await hand_over(coll, pid, payload, target, None if plan["kind"] == "delete" else also)
            text = plan["content"] if plan["kind"] == "rewrite" else None
            # An attempt before this one may have given the points above another text.
            if not await revise_all(pid, {before, *planned}, text, above | {pid}):
                return "failed"
            points, only = f"/collections/{coll}/points", _as_read(_qid(pid), payload)
            if text is not None:
                planned.add(text)
                vector = await embed_text(text)
                if not vector:
                    fail(coll, pid, "summary holds the erased text and could not be re-embedded for the rewrite; retry the erasure")
                    return "failed"
                new = _canonicalize_id_fields(plan["payload"])
                fields = {k: new.get(k) for k in {**payload, **new} if new.get(k) != payload.get(k)}
                # The vector first: while the text still names the source, a repeat finds this summary again.
                err = _qdrant_error(await _store_request("PUT", f"{points}/vectors?wait=true", {"points": [{"id": _qid(pid), "vector": vector}], "update_filter": only}))
                err = err or _qdrant_error(await _store_request("POST", f"{points}/payload?wait=true", {"payload": fields, "filter": only}))
            else:
                err = _qdrant_error(await _store_request("POST", f"{points}/delete?wait=true", {"filter": only}))
            if err:
                fail(coll, pid, err)
                return "failed"
            now = await _stored(coll, _qid(pid))
            if text is None:
                if now is not None and _as_read(_qid(pid), now) != only:
                    return "changed"
                derived.append({"collection": coll, "id": pid, "action": "deleted", "reason": plan["reason"], "old_content": before})
                deleted_derived.append((coll, pid))  # one that is still there is reported below
                return "done"
            written = _as_read(_qid(pid), new)
            if now is None or _as_read(_qid(pid), now) != written:
                return "changed"
            derived.append({"collection": coll, "id": pid, "action": "rewritten", "old_content": before})
            rewritten.append((coll, pid, target, replacement is None))
        except Exception as e:
            fail(coll, pid, safe_backend_error(e, "Qdrant", "summary"))
            return "failed"
        try:  # once more: another delete may have written its vector between the two
            ranked = not _qdrant_error(await _store_request("PUT", f"{points}/vectors?wait=true", {"points": [{"id": _qid(pid), "vector": vector}], "update_filter": written}))
        except Exception:
            ranked = False
        if not ranked:
            log.warning("The vector of the summary %s could not be written a second time", _lg(pid))
        return "done"

    # A summary may name the memory by an id it had before it was moved. Only the memory says which one that was, so
    # these summaries come first: when one of them fails, nothing is deleted and a repeated erasure finds it again.
    # An id that a point still has, or that another copy names, belongs to a memory that lives on: it is left alone.
    try:
        await open_.load()
    except Exception as e:
        return await not_started({root}, e)
    first = await index_copies()
    # First of all the note: from here on no move brings back what is deleted below (deletion-note.ts).
    audit, roots = config.get("collections", {}).get("audit_log", "audit_log"), [root]

    async def note(pid, finished=None):
        nonlocal text_read
        try:
            for _ in range(_MAX_TRIES):
                got = await _store_request("POST", f"/collections/{audit}/points", {"ids": [_note_id(pid)], "with_payload": True, "with_vector": False})
                if (_qdrant_error(got) or "missing") != "missing":
                    raise StoreReadError(f"{audit} could not be read")
                there = ((got.get("result") or [None])[0] or {}).get("payload") or None
                if pid in reused and not there:
                    return
                # Another delete of it finished since this one began: it had the text. "Read" and "finished" never go back to no.
                if there and (_time_of(there.get("finished_at")) or 0) >= _time_of(started):
                    text_read = True
                # A repeat keeps the date of the first try: a memory made under the id since then is another one, and may be moved.
                over = _time_of((there or {}).get("finished_at"))
                begun = (there or {}).get("started_at") if over is None or over >= _time_of(started) else None
                entry = {"action": _NOTE_ACTION, "timestamp": begun or started, "started_at": begun or started, **({"text_read": True} if text_read else {}),
                         "details": {"memory_id": pid, "memory_ids": sorted({*noted, pid, root})}, **({"finished_at": finished} if finished else {})}
                if there is None:
                    err = await _put_audit_entry(audit, _note_id(pid), None, entry, "?wait=true")
                    break
                at = there.get("finished_at")
                err = _qdrant_error(await _store_request("POST", f"/collections/{audit}/points/payload?wait=true", {
                    "payload": {k: entry.get(k) for k in {**there, **entry}},
                    "filter": {"must": [_as_read(_note_id(pid), there), {"key": "finished_at", "match": {"value": at}} if at else {"is_empty": {"key": "finished_at"}}]}}))
                if err or {k: v for k, v in (await _stored(audit, _note_id(pid)) or {}).items() if v is not None} == entry:
                    break
            else:
                err = "it kept changing"
        except Exception as e:
            err = safe_backend_error(e, "Qdrant", audit)
        if err:
            errors.append({"collection": audit, "id": pid, "error": f"{_NOTE_MISSING} ({err})"})
        else:
            noted.add(pid)

    # A delete that stopped halfway: its other ids belong to this one. What was made under one of them after it began is another memory.
    got = await _store_request("POST", f"/collections/{audit}/points", {"ids": [_note_id(root)], "with_payload": True, "with_vector": False})
    err = _qdrant_error(got)
    if err and err != "missing":
        fail(audit, root, err)
    earlier = ((got.get("result") or [None])[0] or {}).get("payload") or {}
    halfway = earlier.get("action") == _NOTE_ACTION and not earlier.get("finished_at")
    if halfway:
        text_read = earlier.get("text_read") is True
        lost = not text_read
    elif not errors and not open_.resumed:
        # Nothing is there and nothing was begun: there is no text that a repeat would miss. If it is there and its text
        # cannot be read below, another delete took it.
        lost = any(root in by_id for by_id in first.values()) or any([await read(coll, root) for coll in collections])
        text_read = not lost and not errors
    if halfway or open_.resumed:
        open_.resumed = True
        since = min((t for t in (_time_of(earlier.get("started_at")) if halfway else None, _time_of(open_.started_at)) if t is not None), default=None)
        ids = {root, *(_named_ids(earlier.get("details"), ["memory_ids"]) if halfway else []), *open_.ids}
        roots += sorted(ids - {root})
        if since is not None:
            until.update(dict.fromkeys(ids, since))
    doomed |= set(roots)
    todo, moved = list(roots), set()
    while todo:
        pid = todo.pop()
        moved |= earlier_ids(pid)
        for new in (earlier_ids(pid) - doomed, *(copies_in(by_id, pid) for by_id in first.values())):
            new = new - doomed
            doomed.update(new)
            todo.extend(new)
    before = {k for by_id in first.values() for k, ids in by_id.items() if k not in doomed and ids & doomed}
    before = {k for k in before if all(by_id.get(k, set()) <= doomed for by_id in first.values())}
    before |= moved
    for pid in sorted(moved | set(roots)):
        await is_reused(pid)
    # Nothing goes on record that may be another memory's id: a repeat would delete that one.
    if links_unread and moved:
        return await not_started(doomed, StoreReadError(_NOT_COMPARED))
    for pid in sorted((moved | set(roots)) - {root}):
        await note(pid)
    await note(root)  # last, so that it names them all
    # Then what the search in the other records needs, before anything is removed. A copy that cannot be read here is not removed either: drain says so.
    try:
        texts, there_now = [], []
        for pid in sorted(doomed):
            for coll in collections:
                got = await _store_request("POST", f"/collections/{coll}/points", {"ids": [_qid(pid)], "with_payload": True, "with_vector": False})
                there = [p.get("payload") or {} for p in ([] if _qdrant_error(got) else got.get("result") or []) if mine(pid, p)]
                texts += [t for p in there for t in texts_of(pid, p)]
                there_now += [(pid, p) for p in there]
        pre_edit, err = await _pre_edit_texts(doomed, _own_words(there_now, open_.texts.values()))
        if err:
            errors.append({"collection": audit, "id": "*", "error": err})
            raise StoreReadError(err)
        await open_.keep(doomed - set(reused), texts + pre_edit)
        # From here on a repeat knows that its text was on record. One whose text is nowhere yet may still find it in a summary.
        if texts or any(text_known(pid) for pid in {root, *doomed, *noted}):
            lost = False
        if not lost:
            text_read = True
            await note(root)
    except Exception as e:
        return await not_started(doomed, e)
    for t in open_.texts.values():
        if not t.get("earlier") and isinstance(t.get("content"), str) and t.get("id") in doomed:
            contents.setdefault(t["id"], set()).add(t["content"])
    for pid in roots:
        if pid not in seen:
            seen.add(pid)
            queue.append(pid)
    if before:
        await index_derived()
        done = True
        for k in sorted(before):
            if not any(k in by_id for by_id in derived_index.values()):
                continue
            there = False if k in doomed else await exists(k)
            if there is None or (there is False and not await revise_all(k, set(), None, frozenset())):
                done = False
        if not done:
            still_present.extend([{"collection": coll, "id": pid} for pid in sorted(doomed) for coll in collections if await read(coll, pid)])
            return result(noted | doomed)

    await drain(first)
    for rescan_pass in range(4):
        late, copies = await rescan()
        if not late:
            break
        if rescan_pass == 3:
            unreached = late
            break
        for _, cid in late:
            seen.add(cid)
            queue.append(cid)
        await drain(copies)

    await index_derived()
    for pid in sorted(seen):
        await revise_all(pid, contents.get(pid, set()), None, frozenset())
    # The text of a deleted merged memory is that of its originals: they are no others. A summary has words of its own, and
    # its sources can have theirs in the part next to it. So can those of a summary that was merged (made_from_several).
    its_sources = {i for e in erased if (e["payload"] or {}).get("is_merged") is True
                   for i in (*_named_ids(e["payload"], ["source_ids"]), *(k for s, ks in _lineage_of(e["payload"]) if s not in _made_sources(e["payload"]) for k in ks))}
    for pid in sorted({n for k in seen for n in source_names.get(k, ())} - seen):
        there, from_ = await exists(pid), [p for p in parts if p[2] == pid and seen.intersection(p[3])]
        if there is False:
            # A part that was itself made from several memories goes whole: what it had of the others is said. On record first, for a repeat.
            whole = [{"collection": coll, "id": did, "part": pid, "of": of} for coll, did, _, earlier, made in from_
                     if made and (of := [k for k in earlier if k not in seen and k not in doomed and k not in its_sources])]
            try:
                if whole:
                    await open_.keep(whole=whole)
            except StoreReadError as e:
                errors.append({"collection": OPEN_DELETES, "id": root, "error": str(e)})
                continue  # the part stays until that is certain
            await revise_all(pid, set(), None, frozenset())
        elif there and not any(r[1] == pid for r in rewritten):
            for coll, did, _, _, _ in from_:
                if _names_id((await read(coll, did) or {}).get("payload"), DERIVED_LINK_FIELDS, pid):
                    parts_left.append({"collection": coll, "id": did, "part_of": pid})
    for p in open_.whole_parts.values():
        if p["collection"] not in collections:
            continue
        now = (await read(p["collection"], p["id"]) or {}).get("payload")
        if (p["collection"], p["id"]) in reported or _names_id(now, DERIVED_LINK_FIELDS, p["part"]):
            continue  # not known, or it is still there
        left = {*_named_ids(now, DERIVED_LINK_FIELDS), *(k for _, ks in _lineage_of(now) for k in ks)}
        there = {k: await exists(k) for k in p["of"] if k not in seen and k not in doomed and k not in left}
        not_known.extend(k for k, is_there in there.items() if is_there is None)  # the delete stays open, and the repeat asks again
        if of := [k for k, is_there in there.items() if is_there is False]:
            also_removed.append({"collection": p["collection"], "id": p["id"], "of": of})

    # Re-read: a delete Qdrant accepted but that did not stick is not an erasure.
    for pid in sorted(seen):
        for coll in collections:
            if await read(coll, pid):
                still_present.append({"collection": coll, "id": pid})
    for coll, pid in unreached:
        still_present.append({"collection": coll, "id": pid})
    for coll, pid in deleted_derived:
        if await read(coll, pid):
            still_present.append({"collection": coll, "id": pid})
    for coll, pid, target, dropped in rewritten:
        if dropped:
            p = await read(coll, pid)
            if p and _names_id(p.get("payload"), DERIVED_LINK_FIELDS, target):
                still_present.append({"collection": coll, "id": pid})
    return result(noted | seen)


def _is_audit_id_key(key: str) -> bool:
    """A key holding point ids in an audit entry, at any depth: id, any *_id / *_ids
    key, the copy / derived link fields, deleted and flagged_descendants (erasure.ts isAuditIdKey)."""
    return (key == "id" or key.endswith("_id") or key.endswith("_ids")
            or key in COPY_LINK_FIELDS or key in DERIVED_LINK_FIELDS or key in _AUDIT_EXTRA_ID_KEYS)


def _is_audit_meta_key(key: str) -> bool:
    return key in _AUDIT_META_KEYS or key.endswith("_sha256") or key.endswith("_at") or key.endswith("_collection")


def _names_any_id(obj: dict, ids: set) -> bool:
    for k, v in obj.items():
        if not _is_audit_id_key(k):
            continue
        for x in (v if isinstance(v, list) else [v]):
            if isinstance(x, (str, int)) and not isinstance(x, bool) and _normalize_id(x) in ids:
                return True
    return False


def _quotes_any_id(text: str, ids: set) -> bool:
    """Free text that contains an erased UUID (any case; integer ids are not matched inside text)."""
    t = text.lower()
    return any(len(i) == 36 and i in t for i in ids)


def _strip_text(v, ctx=None):
    """v with every text-bearing string replaced by its keyed fingerprint (the key becomes
    <key>_sha256); a change's from/to are hashed whatever their type, except a change to a metadata field (project, type, status, sensitivity), whose values stay; ids, numbers,
    booleans and metadata are kept (erasure.ts stripText)."""
    if isinstance(v, list):
        return [_strip_text(e, ctx) for e in v]
    if not isinstance(v, dict):
        return v
    out = {}
    for k, x in v.items():
        if audit_text.all_digests(x):
            out[k] = x
        elif k in ("from", "to"):
            out[f"{k}_sha256"] = _print_of(x)
        elif ctx and _is_audit_id_key(k):  # in an entry that a delete goes through (ctx: ids, matcher, tags, kept): an id stays, words there are text
            out[k] = _keep_ids(x, *ctx, k)
        elif _is_audit_id_key(k) or _is_audit_meta_key(k) or x is None or isinstance(x, (bool, int, float)):
            out[k] = x
        elif isinstance(x, str) or (isinstance(x, list) and not all(isinstance(e, dict) for e in x)):
            out[f"{k}_sha256"] = _print_of(x)
        else:
            out[k] = _strip_text(x, ctx)
    return out


# Content matching (erasure.ts ContentMatcher): an audit string is also about an
# erased memory when it holds the memory's text, named or not. Both sides are
# normalized: Unicode NFKC, case-folded, whitespace collapsed, trimmed.
# - window rule: a string holding any 12-character window of an erased text
#   (or of the text with its quote characters removed) is about it;
# - entity rule: a string equal to the detector's first-5-words entity;
# - short rule: a content under 12 characters matches as whole words.
AUDIT_CONTENT_WINDOW = 12   # the window length
AUDIT_ENTITY_WORDS = 5      # the contradiction detector's entity fallback: the first 5 words
_QUOTE_CHARS_RE = re.compile(r"['\"‘’“”]")
# The erased texts are every string value anywhere in an erased copy's payload except
# under a metadata key, at any depth (erasure.ts ERASED_TEXT_META_KEYS / isErasedTextMetaKey):
# ids (_is_audit_id_key), times (timestamp, time, *_at, *_date), *_sha256, collection,
# *_collection, project, and the vocabulary keys (values not validated) type, memory_type, tier, sensitivity,
# provenance_status, temporal_class, sector, status, conflict_status, gov_approval_status,
# polarity*. What this program writes itself is not the memory's text either (_is_program_value, _head_of). Nothing is left out for its form alone.
_ERASED_TEXT_META_KEYS = frozenset({
    "timestamp", "time", "collection", "project", "type", "memory_type", "tier", "sensitivity",
    "provenance_status", "temporal_class", "sector", "status", "conflict_status", "gov_approval_status",
})
# The main text field, first present wins (erasure.ts MAIN_TEXT_FIELDS): it also gets the
# entity rule and, under 12 characters, the whole-word rule.
_MAIN_TEXT_FIELDS = ("content", "task", "name", "task_description")


def _is_erased_text_meta_key(k: str) -> bool:
    return (k in _ERASED_TEXT_META_KEYS or k.startswith("polarity") or k.endswith("_at") or k.endswith("_date")
            or k.endswith("_sha256") or k.endswith("_collection") or _is_audit_id_key(k))


# program-text.ts: what this program writes into a memory itself, so that it is the same in many memories. Everything else
# counts as the memory's text. A value is left out only in a field that nobody but the program fills (_PROGRAM_FIELDS),
# as an id or a time in a field that is a link or a time and only if it has that form (_ID_FIELDS, _TIME_FIELDS), or as
# a whole value that the program itself writes into that field (_PROGRAM_TEXTS; numbers of up to six digits in it may differ). Fields are
# named by their path from the top of the memory. tests/test_program_text.py compares these lists with the server's.
_PROGRAM_FIELDS = frozenset({"guard", "release_screen", "confirmed_by", "requested_provenance_status", "quarantined_from", "released_via", "cold_status"})
_ID_FIELDS = frozenset({"superseded_by", "supersedes", "summarized_from", "merged_from", "copied_by", "rev", "retired_by_rollback"})
_TIME_FIELDS = frozenset({"last_consolidated", "noguchi_last_boost", "retention_expires", "last_used", "last_recalled", "unfinished_until", "verification_history.date"})
_MOVE_REASONS = ("superseded", "low_confidence", "unused", "never_accessed", "often_used", "aged")


# program-text.ts NUMBER: a number as the program writes one, up to six digits and no leading zero. A longer row of digits is text.
_NUMBER_RE = re.compile(r"(?<![0-9])(?:0|[1-9][0-9]{0,5})(?![0-9])")


def _without_numbers(s: str) -> str:
    return _NUMBER_RE.sub("0", s)


_PROGRAM_TEXTS = {path: frozenset(_without_numbers(t) for t in texts) for path, texts in {
    "prune_explanation": ("Matched pruning criteria",),
    "prune_reason": _MOVE_REASONS,
    "transfer_reason": (*_MOVE_REASONS, "0 recalls in 0h", "Consolidated, age 0 days"),
    "source": ("consolidation_extraction",),
    "provenance.created_by": ("claude-agent",),
    "tags": ("consolidated", "auto-extracted", "principle", "heuristic", "auto-derived"),
}.items()}
# A date with a time and nothing else.
_IS_TIME_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})?")


def _is_program_value(path: str, value: str) -> bool:
    """Whether the string at this path of a memory is the program's and not the memory's text (program-text.ts isProgramValue)."""
    return bool((path in _ID_FIELDS and _UUID_HYPHENATED_RE.fullmatch(value)) or (path in _TIME_FIELDS and _IS_TIME_RE.fullmatch(value))
                or _without_numbers(value) in _PROGRAM_TEXTS.get(path, ()))


def _head_of(payload: dict | None, content: str) -> int:
    """erasure.ts headOf: the length of the first line that the program wrote on a summary. Only on a memory that has the
    program's mark for it, and only in the form the format writes (a number; for a compaction the memory's own type and
    project, which _payload_text then compares on their own). One that only looks like it is text. Without a payload: the
    wording from before an edit of a memory that was made from several, which the log has without its marks. The length
    is counted as the server counts it (UTF-16 units): each side finishes the other's deletes."""
    n = _NUMBER_RE.search(content[:40])
    if not n:
        return 0
    lines = [fmt[2](n.group()) for fmt in _SECTION_FORMATS if payload is None or payload.get(fmt[0]) is True]
    if payload is not None and payload.get("is_compacted") is True:
        lines.append(f"[COMPACTED: {n.group()} {_js(payload.get('type'))} memories from {_js(payload.get('project') or 'no project')}]\n\n")
    return next((_u16(h) for h in lines if h and content.startswith(h)), 0)


def _js(v) -> str:
    """A value as a JavaScript template writes it into a text: the compaction workflow builds its first line that way."""
    return "undefined" if v is None else v if isinstance(v, str) else json.dumps(v)


def _u16(s: str) -> int:
    """The length of a text as JavaScript counts it."""
    return len(s.encode("utf-16-le")) // 2


def _first(content: str, head: int) -> str:
    """The first `head` UTF-16 units of a text."""
    return content.encode("utf-16-le")[:2 * head].decode("utf-16-le", "ignore")


def _said_by(t: dict) -> str:
    """The text that is compared: without the first line of a summary (erasure.ts saidBy)."""
    content = t.get("content") or ""
    return content[len(_first(content, t["head"])):] if t.get("head") else content


def _with_heads(texts) -> list:
    """erasure.ts withHeads: an earlier wording has the program's first line when it begins with the one that a copy of that memory was read with."""
    texts = list(texts)
    lines = {_normalize_id(t["id"]): _first(t["content"], t["head"]) for t in texts if t.get("head") and t.get("content")}
    return [{**t, "head": _u16(lines[_normalize_id(t["id"])])} if t.get("earlier") and not t.get("head") and isinstance(t.get("content"), str)
            and t["content"].startswith(lines.get(_normalize_id(t["id"])) or "\0") else t for t in texts]


def _norm_text(s: str) -> str:
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", s).casefold()).strip()


def _includes_as_words(hay: str, needle: str) -> bool:
    i = hay.find(needle)
    while i != -1:
        before = hay[i - 1] if i > 0 else ""
        after = hay[i + len(needle)] if i + len(needle) < len(hay) else ""
        if not before.isalnum() and not after.isalnum():
            return True
        i = hay.find(needle, i + 1)
    return False


class _ContentMatcher:
    """Matches audit strings against the erased texts and, per id, their tags."""

    def __init__(self, texts=()):
        self.windows, self.shorts, self.entities, self.tags_by_id = set(), [], set(), {}
        for t in texts:
            content = t.get("content")
            if isinstance(content, str):
                said = _said_by(t)
                self._add_windows(said)
                n = _norm_text(said)
                if n and len(n) < AUDIT_CONTENT_WINDOW and n not in self.shorts:
                    self.shorts.append(n)
                entity = " ".join(said.split()[:AUDIT_ENTITY_WORDS])
                for e in (_norm_text(entity), _norm_text(_QUOTE_CHARS_RE.sub("", entity))):
                    if e:
                        self.entities.add(e)
            for x in t.get("texts") or []:
                if isinstance(x, str):
                    self._add_windows(x)
            tags = [_norm_text(x) for x in (t.get("tags") if isinstance(t.get("tags"), list) else []) if isinstance(x, str)]
            tags = [x for x in tags if x]
            if tags:
                self.tags_by_id.setdefault(_normalize_id(t["id"]), set()).update(tags)

    def _add_windows(self, text: str):
        w = AUDIT_CONTENT_WINDOW
        for n in (_norm_text(text), _norm_text(_QUOTE_CHARS_RE.sub("", text))):
            self.windows.update(n[i:i + w] for i in range(len(n) - w + 1))

    def holds_content(self, s: str) -> bool:
        if not (self.windows or self.shorts or self.entities):
            return False
        n = _norm_text(s)
        if not n:
            return False
        if n in self.entities:
            return True
        w = AUDIT_CONTENT_WINDOW
        if self.windows and any(n[i:i + w] in self.windows for i in range(len(n) - w + 1)):
            return True
        return any(_includes_as_words(n, p) for p in self.shorts)

    def tags_of(self, named: set) -> set:
        out = set()
        for i in named:
            out |= self.tags_by_id.get(i, set())
        return out


def _named_ids_in(v, ids: set, out=None) -> set:
    """The erased ids an audit value names anywhere: in an id key, or quoted in free text."""
    out = set() if out is None else out
    if isinstance(v, str):
        t = v.lower()
        out.update(i for i in ids if len(i) == 36 and i in t)
    elif isinstance(v, list):
        for e in v:
            _named_ids_in(e, ids, out)
    elif isinstance(v, dict):
        for k, x in v.items():
            if _is_audit_id_key(k):
                for e in (x if isinstance(x, list) else [x]):
                    if isinstance(e, (str, int)) and not isinstance(e, bool) and _normalize_id(e) in ids:
                        out.add(_normalize_id(e))
            _named_ids_in(x, ids, out)
    return out


def _text_about(s: str, ids: set, m: "_ContentMatcher", tags: set) -> bool:
    return _quotes_any_id(s, ids) or m.holds_content(s) or (bool(tags) and _norm_text(s) in tags)


def _strip_naming(v, ids: set, m: "_ContentMatcher", tags: set, kept=None, free=False):
    """v with the text stripped from every object, at any depth, that names an
    erased id (and from everything under it), and every other string about an
    erased memory (it quotes the id, holds the text, or is one of its tags in an
    entry naming it) hashed; other text is kept (erasure.ts stripNaming). free: the entry was written without memory
    text, so what is readable in it goes only when it quotes the memory."""
    if isinstance(v, str):
        return _print_of(v) if _text_about(v, ids, m, tags) else v
    if isinstance(v, list):
        return [_strip_naming(e, ids, m, tags, kept, free) for e in v]
    if not isinstance(v, dict):
        return v
    if not free and _names_any_id(v, ids):
        return _strip_text(v, (ids, m, tags, kept))
    out = {}
    for k, x in v.items():
        if isinstance(x, str) and not _is_audit_id_key(k):
            # Metadata is never memory text: only a quoted id hashes it.
            about = _quotes_any_id(x, ids) if _is_audit_meta_key(k) else _text_about(x, ids, m, tags)
            if about:
                out[f"{k}_sha256"] = _print_of(x)
            else:
                out[k] = x
        else:
            out[k] = _keep_ids(x, ids, m, tags, kept, k) if _is_audit_id_key(k) else _strip_naming(x, ids, m, tags, kept, free)
    return out


def _keep_ids(v, ids: set, m, tags: set, kept, key: str):
    """erasure.ts keepIds: under an id key a value in the form of an id is an id and stays; the caller is told of it (kept)
    and names the entry when an erased text holds the same characters. Anything else there is looked at as text."""
    if isinstance(v, list):
        return [_keep_ids(e, ids, m, tags, kept, key) for e in v]
    if not (isinstance(v, str) and _UUID_HYPHENATED_RE.fullmatch(v)):
        return _strip_naming(v, ids, m, tags, kept)
    if kept:
        kept(key, v)
    return v


def _stripped_audit_embedding_text(payload: dict) -> str:
    """What a stripped audit entry is embedded from: its action, project and sensitivity only."""
    return " ".join(v for v in (payload.get("action"), payload.get("project"), payload.get("sensitivity")) if isinstance(v, str))


def _strings_in(v, out=None, path="") -> list:
    out = [] if out is None else out
    if isinstance(v, str):
        if not _is_program_value(path, v):
            out.append(v)
    elif isinstance(v, list):
        for e in v:
            _strings_in(e, out, path)
    elif isinstance(v, dict):
        for k, x in v.items():
            at = f"{path}.{k}" if path else k
            if not _is_erased_text_meta_key(k) and at not in _PROGRAM_FIELDS:  # a metadata key holds no text of the memory
                _strings_in(x, out, at)
    return out


def _payload_text(pid: str, payload: dict) -> dict:
    """The text one payload holds (erasure.ts payloadText): its main text, every
    other string in it except under a metadata key, and the tags."""
    main_key = next((f for f in _MAIN_TEXT_FIELDS if isinstance(payload.get(f), str)), None)
    content = payload[main_key] if main_key else None
    texts = _strings_in({k: v for k, v in payload.items() if k != main_key})
    tags = [t for t in payload.get("tags") if isinstance(t, str)] if isinstance(payload.get("tags"), list) else None
    head = _head_of(payload, content) if content is not None else 0
    if head and payload.get("is_compacted") is True:  # the first line of a compaction has the type and the project in it, and somebody chose those words
        texts += [payload[k] for k in ("type", "project") if isinstance(payload.get(k), str)]
    # own: the memory said it itself. Without this it counts as made from several memories, so it may be somebody else's words.
    return {"id": pid, "content": content, **({"head": head} if head else {}), "texts": texts, "tags": tags, **({} if _made_from_several(payload) else {"own": True})}


def _erased_texts(root: str, erased: list) -> list:
    """Each erased point's text, read before the delete (erasure.ts erasedTexts),
    under its own id, and its tags under the root's too."""
    out = []
    for p in erased:
        t = _payload_text(p["id"], p.get("payload") or {})
        out.append(t)
        if p["id"] != root:
            out.append({"id": root, "tags": t["tags"]})
    return out


def _own_words(read, texts=()) -> set:
    """erasure.ts ownWords: the ids whose memory was read ((id, payload) each) and says its own words, in every copy: those
    of the points, and the ids these had before."""
    own, made = set(), set()
    for pid, payload in read:
        (made if _made_from_several(payload) else own).update([_normalize_id(pid), *_named_ids(payload, COPY_LINK_FIELDS)])
    for t in texts:
        if not t.get("earlier") and isinstance(t.get("content"), str):
            (own if t.get("own") else made).add(_normalize_id(t["id"]))
    return own - made


async def _pre_edit_texts(ids: set, own: set = frozenset(), entry: dict | None = None, unread: set | None = None, kept: dict | None = None) -> tuple[list, str | None]:
    """erasure.ts preEditTexts: an edit entry (dashboard_edit) naming an erased id
    keeps changes.<field>.from, the text before the edit; each is returned as an
    erased text. (texts, scan error). With entry, of that one only. A newer entry has a fingerprint there, and the text
    is kept beside the log under the id of the entry: kept gets those records (id: memory). unread gets the ids with an
    edit whose text could not be read."""
    ids = {_normalize_id(i) for i in ids}
    audit_collection = config.get("collections", {}).get("audit_log", "audit_log")
    pts, err = ([{"payload": entry}], None) if entry is not None else await _scan_all(audit_collection, None, True)
    if err:
        return [], err
    texts, edits = [], {}

    def visit(v):
        if isinstance(v, list):
            for e in v:
                visit(e)
            return
        if not isinstance(v, dict):
            return
        ch = v.get("changes")
        if isinstance(ch, dict) and _names_any_id(v, ids):
            before = {k: c.get("from") for k, c in ch.items() if isinstance(c, dict) and "from" in c and not audit_text.all_digests(c["from"])}
            for i in _named_ids_in({k: x for k, x in v.items() if _is_audit_id_key(k)}, ids):
                text = {k: x for k, x in _payload_text(i, before).items() if k != "own"}
                head = 0 if i in own or text["content"] is None else _head_of(None, text["content"])
                texts.append({**text, "earlier": True, **({"own": True} if i in own else {}), **({"head": head} if head else {})})
        for x in v.values():
            visit(x)

    for p in pts or []:
        payload = p.get("payload") or {}
        if payload.get("action") in _ERASURE_AUDIT_ACTIONS:
            continue
        visit(payload)
        details = payload.get("details") if isinstance(payload.get("details"), dict) else {}
        content = details["changes"].get("content") if isinstance(details.get("changes"), dict) else None
        if isinstance(content, dict) and isinstance(content.get("from"), str) and audit_text.all_digests(content["from"]):
            edits[_normalize_id(p.get("id"))] = ids.intersection(_named_ids(details, ("memory_id",)))
    # Read after the log: the text is stored before its entry. An error leaves the edits unread, and the strip reports it.
    pts, err = ([], None) if entry is not None else await _scan_all(EARLIER_WORDINGS, None, True)
    for p in [] if err else pts or []:
        payload, had = p.get("payload") or {}, len(texts)
        visit(payload)
        for memory in ids.intersection(_named_ids(payload.get("details"), ("memory_id",))) if kept is not None else ():
            kept[p["id"]] = memory
        if any(t.get("content") for t in texts[had:]):
            edits.pop(_normalize_id(p["id"]), None)
    if unread is not None:
        unread.update(*edits.values())
    return texts, None


async def _strip_recall_traces(ids: set, texts) -> tuple[bool, int, str | None]:
    """recall-trace.ts stripRecallTraceQueries: every audit.recall_trace query in
    the memory Postgres that quotes an erased id or holds an erased text becomes
    sha256:<digest>. (configured, stripped, error): not configured when no memory
    Postgres is set; unreachable or failing is an error; no table holds nothing."""
    if not _mempg_params:
        return False, 0, None
    ids = {_normalize_id(i) for i in ids}
    m = _ContentMatcher(texts)
    # Not asked again when it did not answer for the cold rows of this delete. After any other error it is.
    pool = None if (_COLD_ERROR.get() or [False])[-1] else await ensure_mempg_pool()
    if pool is None:
        return True, 0, "audit.recall_trace: memory Postgres unreachable"
    stripped = 0
    try:
        async with pool.acquire() as conn:
            after = None
            while True:
                rows = await conn.fetch(
                    "SELECT trace_id::text AS trace_id, query FROM audit.recall_trace"
                    " WHERE ($1::uuid IS NULL OR trace_id > $1::uuid) ORDER BY trace_id LIMIT 500", after)
                for r in rows:
                    q = r["query"]
                    if isinstance(q, str) and (_quotes_any_id(q, ids) or m.holds_content(q)):
                        await conn.execute("UPDATE audit.recall_trace SET query = $2 WHERE trace_id = $1::uuid",
                                           r["trace_id"], _print_of(q))
                        stripped += 1
                if len(rows) < 500:
                    break
                after = rows[-1]["trace_id"]
    except Exception as e:  # noqa: BLE001 - reported, the delete is then incomplete
        if getattr(e, "sqlstate", None) == "42P01":
            return True, stripped, None
        return True, stripped, f"audit.recall_trace: {safe_backend_error(e, 'postgres', 'strip')}"
    return True, stripped, None


_STILL_HOLDS = "audit entry still holds the erased text after the rewrite"


def _erased_at_as_read(entry: dict) -> dict:
    """Every change that takes text out of an audit entry sets this time anew."""
    at = entry.get("text_erased_at")
    return {"key": "text_erased_at", "match": {"value": at}} if at else {"is_empty": {"key": "text_erased_at"}}


async def _replace_entry(collection: str, pid: str, read: dict, rewrite) -> tuple[bool, str | None]:
    """erasure.ts replaceEntry: write what rewrite makes of an audit entry, with a new vector, only while the entry is
    as it was read: two deletes may take their texts out of the same one, and neither puts back what the other took.
    (whether it was changed, the error)"""
    points = f"/collections/{collection}/points"
    try:
        for _ in range(_MAX_TRIES):
            nxt = rewrite(read)
            nxt = await nxt if inspect.isawaitable(nxt) else nxt
            if nxt is None:
                return False, None
            await _still_at_work()
            vector = None if collection == EARLIER_WORDINGS else await embed_text(_stripped_audit_embedding_text(nxt))
            entry = {**nxt, "text_erased_at": datetime.now(timezone.utc).isoformat()}
            fields = {k: entry.get(k) for k in {**read, **entry} if read.get(k) != entry.get(k)}
            err = _qdrant_error(await qdrant_request("POST", f"{points}/payload?wait=true", {
                "payload": fields, "filter": {"must": [_as_read(_qid(pid), read), _erased_at_as_read(read)]}}))
            if err:
                return False, err
            now = await _stored(collection, _qid(pid))
            if now is None:
                return False, None
            if now != entry:
                if now == read:
                    return False, _STILL_HOLDS  # the write did not stick
                read = now
                continue

            async def put(v):
                return _qdrant_error(await qdrant_request("PUT", f"{points}/vectors?wait=true", {
                    "points": [{"id": _qid(pid), "vector": v}], "update_filter": _as_read(_qid(pid), entry)}))
            err = await put(vector) if vector else "no embedding"
            if err:
                neutral = await _neutral_vector(collection)
                if len(neutral) != len(vector or []):
                    err = await put(neutral)
            return True, err
        return False, "this audit entry kept changing while the erased text was taken out; repeat the delete"
    except Exception as e:
        return False, safe_backend_error(e, "Qdrant", "audit write")


_UNSETTLED = "unsettled_ids"  # erasure.ts UNSETTLED


def _text_of(details: dict) -> list:
    """erasure.ts textOf: the ids an entry with text names, [] when it has no text."""
    if _strip_text(details) == details:
        return []
    ids = set()

    def named(v):
        if isinstance(v, str):
            ids.update(x.lower() for x in re.findall(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", v, re.I))
        elif isinstance(v, list):
            for e in v:
                named(e)
        elif isinstance(v, dict):
            for k, x in v.items():
                if _is_audit_id_key(k):
                    ids.update(_normalize_id(e) for e in (x if isinstance(x, list) else [x]) if isinstance(e, (str, int)) and not isinstance(e, bool))
                named(x)
    named(details)
    return sorted(ids)


async def _settle_entry(collection: str, pid: str, entry: dict, root: str, read: dict, words: dict) -> None:
    """erasure.ts settleEntry: whoever writes text of a memory after a pause looks for the delete note AFTER writing.
    The entry loses its text when one of its memories is being deleted, or was; else only the field goes. `read` is the
    memory `root` as the caller read it: one made again under an id that was deleted before is a new one. `words` are
    the details with the text that the entry does not have: a delete that has not read the memory yet gets the earlier
    wording from them."""
    for x in entry[_UNSETTLED]:
        theirs = await _delete_note(x)
        began = _time_of(theirs.get("started_at"))
        made = _time_of(read.get("created_at")) if x == root else None
        if began is None or (made is not None and made > began):
            continue
        # The edit may be saved before that delete reads the memory: then only this caller still has the earlier wording.
        had = [] if theirs.get("finished_at") or theirs.get("text_read") else (await _pre_edit_texts({x}, _own_words([(x, read)] if x == root else []), {**entry, "details": words}))[0]
        if had:
            await _leave_for(x, theirs, had, [])
        err = await _drop_wordings([pid])
        if err:
            raise StoreReadError(err)
        _, err = await _replace_entry(collection, pid, entry, lambda p: None if p.get(_UNSETTLED) is None else {
            **{k: v for k, v in p.items() if k != _UNSETTLED}, "details": _strip_text(p.get("details"))})
        if err:
            raise StoreReadError(err)
        return
    err = _qdrant_error(await qdrant_request("POST", f"/collections/{collection}/points/payload?wait=true", {
        "payload": {_UNSETTLED: None}, "filter": {"must": [{"has_id": [pid]}], "must_not": [{"is_empty": {"key": _UNSETTLED}}]}}))
    if err:
        raise StoreReadError(err)


_QUOTE_CLEAR, _QUOTE_NAMED = 40, 20  # erasure.ts


def _words_of(s) -> list:
    return re.findall(r"[^\W_]+", _norm_text(s)) if isinstance(s, str) else []


def _runs_of(text: str, least: int) -> set:
    """erasure.ts runsOf: the shortest run of whole words with at least that many characters from each word on."""
    words, out = _words_of(text), set()
    for i in range(len(words)):
        run, j = words[i], i + 1
        while len(run) < least and j < len(words):
            run, j = f"{run} {words[j]}", j + 1
        if len(run) < least:
            break
        out.add(run)
    return out


_IS_DIGEST_RE = re.compile("sha256:[0-9a-f]{64}")


_LENGTH = "_match_length"  # on a named place until the answer is put together: how long its match is


def _by_length(places: list) -> list:
    """erasure.ts byLength: the longest match first."""
    return sorted(places, key=lambda m: -m.get(_LENGTH, 0))


def _pieces_of(text) -> list:
    """erasure.ts piecesOf: every 20 characters in a row of a text, normalized as for the log. A piece that was cut out
    anywhere, in the middle of a word, a key, a path or a sentence without spaces, holds at least one of them."""
    n = _norm_text(text)
    return [n[i:i + _QUOTE_NAMED] for i in range(len(n) - _QUOTE_NAMED + 1)]


def _note_matcher(ids: set, texts):
    """erasure.ts noteMatcher: whether a note that belongs to another memory quotes an erased one. "quote": it names the
    id, or holds 40 characters in whole words, or the whole of a shorter text, from what the memory said itself (own).
    Everything else that may be a quote stays and is named. "maybe": it shares 20 characters in a row, or in whole words,
    with a main text, or holds a quote that the memories it belongs to or is about say in the same words. "other": it
    shares them only with another field of an erased memory. matches.longest: of the last note, the characters in a row
    that it shares; the answer lists the longest first inside its group."""
    texts = list(texts)
    log_rule, said = _ContentMatcher([t for t in texts if not t.get("along")]), {_said_by(t) for t in texts if isinstance(t.get("content"), str)}
    own = {_said_by(t) for t in texts if t.get("own") and isinstance(t.get("content"), str)}
    other = [x for t in texts for x in t.get("texts") or [] if isinstance(x, str)]

    def marks(t) -> set:
        return _runs_of(t, _QUOTE_NAMED) | set(_pieces_of(t))
    clear = {x for t in own for x in _runs_of(t, _QUOTE_CLEAR)}
    in_text, named = {x for t in said for x in marks(t)}, {x for t in other for x in marks(t)}
    whole = [t for t in (" ".join(_words_of(t)) for t in own) if _QUOTE_NAMED <= len(t) < _QUOTE_CLEAR]

    def longest(pieces, among) -> int:
        best = row = 0
        for x in pieces:
            row = row + 1 if x in among else 0
            best = max(best, row)
        return best + _QUOTE_NAMED - 1 if best else 0

    async def matches(note: str, about, others) -> str | None:
        matches.longest = 0
        # What has the form of a digest may be what an earlier delete left in place of a note: it is never replaced again, only named.
        digest = _IS_DIGEST_RE.fullmatch(note)
        # A reason about an erased memory (conflict_related_id) goes by the rule for the log, as it always did.
        if not digest and (_quotes_any_id(note, ids) or (any(_normalize_id(x) in ids for x in (about if isinstance(about, list) else [about]) if isinstance(x, (str, int))) and log_rule.holds_content(note))):
            return "quote"
        flat = " ".join(_words_of(note))
        found = [*(_runs_of(note, _QUOTE_CLEAR) & clear), *(x for x in whole if _includes_as_words(flat, x))]
        if found and not digest:
            theirs = [" ".join(_words_of(t)) for t in await others()]
            if any(not any(_includes_as_words(t, x) for t in theirs) for x in found):
                return "quote"
        pieces = _pieces_of(note)
        cut = _runs_of(note, _QUOTE_NAMED) | set(pieces)
        text = bool(found) or bool(cut & in_text)
        if not text and not cut & named:
            return None
        matches.longest = max(_QUOTE_NAMED, longest(pieces, in_text if text else named))
        return "maybe" if text else "other"
    matches.longest = 0
    return matches


async def _copies_of(collections, pid) -> list:
    """erasure.ts copiesOf: the payload of every copy of a memory. One that cannot be read is an error, not a memory that
    says nothing; an id the store cannot have is not there."""
    found = []
    for c in collections if _is_point_id(pid) else ():
        got = await _store_request("POST", f"/collections/{c}/points", {"ids": [_qid(pid)], "with_payload": True, "with_vector": False})
        if (_qdrant_error(got) or "missing") != "missing":
            raise StoreReadError(f"{c} could not be read")
        found += [p.get("payload") or {} for p in got.get("result") or []]
    return found


def _what_they_say(collections):
    """erasure.ts whatTheySay: what the memories with some ids say now."""
    async def say_now(ids) -> list:
        return [_main_text(p) for i in ids for p in await _copies_of(collections, _normalize_id(i))]
    return say_now


def _main_text(payload) -> str:
    return next((payload[k] for k in _MAIN_TEXT_FIELDS if isinstance((payload or {}).get(k), str)), "")


def _text_fields(v, path="") -> list:
    """erasure.ts textFields: every string that may be text, with the path to it: where _strip_naming would look at it."""
    if isinstance(v, str):
        return [(path, v)]
    if isinstance(v, list):
        return [x for e in v for x in _text_fields(e, path)]
    if not isinstance(v, dict):
        return []
    return [x for k, e in v.items() if not (isinstance(e, str) and (_is_audit_meta_key(k) or (_is_audit_id_key(k) and _UUID_HYPHENATED_RE.fullmatch(e)))) for x in _text_fields(e, f"{path}.{k}" if path else k)]


class _TheseStrings:
    """Stands in for _ContentMatcher where the strings that go are known."""

    def __init__(self, strings):
        self.strings = strings

    def holds_content(self, s) -> bool:
        return s in self.strings


async def _strip_audit_text(ids: set, texts=(), say_now=None, later: dict | None = None, gone: set | None = None) -> tuple[int, list, list]:
    """Strip text, keep records (erasure.ts stripAuditText): every audit entry is
    read and its payload walked at any depth, by id and by text. By id: an
    object naming an erased id (in any spelling, in any id key: memory_id,
    original_id, cold_id, existing_memory_id, an id list ...) loses every
    text-bearing string under it (<key>_sha256), and free text that quotes an
    erased id is hashed. By text (texts, read before the delete, pre-edit texts
    included), named or not, at any depth and in lists: a string holding any
    12-character window of an erased text, equal to the first-5-words entity, or
    holding a content under 12 characters as whole words (_ContentMatcher). In
    the entry of an edit of another memory, which may be the only place with that
    memory's earlier wording, a string goes by the rule for notes instead
    (_note_matcher): a clear quote goes, a possible one stays and is named. By
    tag: in an entry naming an erased id, a string equal to one of its tags.
    Ids, numbers, booleans and metadata stay; the entry is re-embedded from the
    stripped entry only, or gets the neutral vector when there is no embedding.
    An erasure's own entries are left as they are. An entry whose write fails, a
    page either pass cannot read, and an entry still holding the text on the read-back are reported. With `gone` it does
    this in the kept wordings of the memories that stay; the delete removes those of `gone` itself. Returns (entries
    stripped, the named ones, errors)."""
    ids = {_normalize_id(i) for i in ids}
    all_, quotes, maybe, same, as_id = _ContentMatcher(texts), _note_matcher(ids, texts), {}, {}, {}

    def named_() -> list:
        # Three groups: what matches a main text; what matches only another field of an erased memory; and the entries that
        # are named for an id alone, of which one session can have written hundreds. With `later` the last two go there.
        first, other, for_id = ([x for e in group.values() for x in e] for group in (maybe, same, as_id))
        if later is None:
            return [*first, *other, *for_id]
        later["other"] += other
        later["ids"] += for_id
        return first
    audit_collection = config.get("collections", {}).get("audit_log", "audit_log") if gone is None else EARLIER_WORDINGS
    flt = None if gone is None else {"must_not": [{"key": "details.memory_id", "match": {"any": sorted(gone)}}]}

    async def rewrite(payload: dict, pid: str):
        if payload.get("action") in _ERASURE_AUDIT_ACTIONS:
            return None
        body = {k: v for k, v in payload.items() if k != "text_erased_at"}
        named, stay, alike, ided = _named_ids_in(body, ids), [], [], []
        maybe[pid], same[pid], as_id[pid] = stay, alike, ided

        def kept(field: str, value: str):
            # An id under an id key stays an id. When an erased text holds the same characters, the entry is named.
            if all_.holds_content(value):
                about = _named_ids(body.get("details") if isinstance(body.get("details"), dict) else {}, ("memory_id",))[:1]
                ided.append({**({"memory_id": about[0]} if about else {}), "collection": audit_collection, "entry_id": pid, "field": field})
        if payload.get("action") == "dashboard_edit" and not named:
            gone, details = set(), body.get("details")
            edited = _named_ids(details if isinstance(details, dict) else {}, ("memory_id",))[:1]

            async def others() -> list:
                return await say_now(edited) if say_now else []
            for field, s in _text_fields(body):
                how = await quotes(s, None, others)
                if how == "quote":
                    gone.add(s)
                elif how:
                    (alike if how == "other" else stay).append({**({"memory_id": edited[0]} if edited else {}), "collection": audit_collection, "entry_id": pid, "field": field.removeprefix("details."), _LENGTH: quotes.longest})
            nxt = _strip_naming(body, ids, _TheseStrings(gone), set(), kept)
        else:
            nxt = _strip_naming(body, ids, all_, all_.tags_of(named), kept, body.get(audit_text.CONTENT_FREE) is True)
        return None if nxt == body else nxt

    pts, err = await _scan_all(audit_collection, flt, True)
    if err:
        return 0, [], [{"collection": audit_collection, "id": "*", "error": err}]
    stripped, errors = 0, []
    for p in pts or []:
        pid = _normalize_id(p["id"])
        done, perr = await _replace_entry(audit_collection, pid, p.get("payload") or {}, lambda read, pid=pid: rewrite(read, pid))
        if perr:
            errors.append({"collection": audit_collection, "id": pid, "error": perr})
        if not done:
            continue
        stripped += 1

    # Read back: an entry still holding the text is an error, not a success.
    failed = {e["id"] for e in errors}
    pts, err = await _scan_all(audit_collection, flt, True)
    if err:
        errors.append({"collection": audit_collection, "id": "*", "error": err})
        return stripped, named_(), errors
    for p in pts or []:
        pid = _normalize_id(p["id"])
        try:
            if pid not in failed and await rewrite(p.get("payload") or {}, pid) is not None:
                errors.append({"collection": audit_collection, "id": pid, "error": _STILL_HOLDS})
        except Exception as e:
            errors.append({"collection": audit_collection, "id": pid, "error": safe_backend_error(e, "Qdrant", audit_collection)})
    return stripped, named_(), errors


def _entries_of(v) -> list:
    """A list of records; [] for anything else."""
    return v if isinstance(v, list) and all(isinstance(e, dict) for e in v) else []


def _notes_of(v) -> list:
    """The notes of a memory's verifications; one that is only a text counts as a note without a date (erasure.ts notesOf)."""
    return [{"notes": e} if isinstance(e, str) else e for e in (v if isinstance(v, list) else [v]) if isinstance(e, (str, dict))]


async def _strip_records(coll: str, flt: dict | None, lists: dict, plan) -> tuple[int, list]:
    """erasure.ts stripRecords: take text out of the lists of the records in coll. plan(payload, id) says what a
    record's fields become, None when there is nothing to do. A record changes only while it is as it was read: its
    texts, and in each of `lists` the number of entries and the named values of every entry, because another delete
    may have taken one out meanwhile."""
    stripped, errors = 0, []
    pts, err = await _scan_all(coll, flt, True)
    if err:
        return 0, [{"collection": coll, "id": "*", "error": err}]
    for p in pts or []:
        pid, payload, changed = _normalize_id(p["id"]), p.get("payload") or {}, False
        for _ in range(_MAX_TRIES):
            try:
                nxt = plan(payload, pid)
                nxt = await nxt if inspect.isawaitable(nxt) else nxt
            except Exception as e:
                errors.append({"collection": coll, "id": pid, "error": safe_backend_error(e, "Qdrant", "note")})
                break
            if nxt is None:
                stripped += changed
                break
            must = [_as_read(_qid(pid), payload)]
            for k, keys in lists.items():
                if not isinstance(payload.get(k), list):
                    continue
                must.append({"key": k, "values_count": {"gte": len(payload[k]), "lte": len(payload[k])}})
                must += [{"key": k, "match": {"value": e}} for e in payload[k] if isinstance(e, str)]
                for e in (e for e in payload[k] if isinstance(e, dict)):
                    same = [{"key": x, "match": {"value": e[x]}} for x in keys if isinstance(e.get(x), (str, int)) and not isinstance(e[x], bool)]
                    if same:
                        must.append({"nested": {"key": k, "filter": {"must": same}}})
            must += [{"key": k, "match": {"value": payload[k]}} for k in nxt if isinstance(payload.get(k), str)]
            err = _qdrant_error(await qdrant_request("POST", f"/collections/{coll}/points/payload?wait=true", {"payload": nxt, "filter": {"must": must}}))
            if err:
                errors.append({"collection": coll, "id": pid, "error": err})
                break
            try:
                changed, payload = True, await _stored(coll, _qid(pid)) or {}
            except Exception as e:
                errors.append({"collection": coll, "id": pid, "error": safe_backend_error(e, "Qdrant", "read back")})
                break
        else:
            errors.append({"collection": coll, "id": pid, "error": "the record kept changing; repeat the delete"})
    return stripped, errors


async def _finish_erasure(res: dict, collections, quotes: dict) -> None:
    """erasure.ts finishErasure: take what the erased memory left out of the records that quote it, look once more for
    what was written meanwhile, and then remove the internal record (_OpenDelete). Any error makes the delete
    incomplete; then the internal record stays, and a repeat goes on with it."""
    root, open_, errors, used = res["root"], res["open"], [], set()
    audit = config.get("collections", {}).get("audit_log", "audit_log")
    # A collection the erasure already failed on is reported once, not scanned again.
    readable = [c for c in collections if c not in {e["collection"] for e in res["errors"]}]
    for look in range(6):
        ids = {root, *res["ids"], *(p["id"] for p in res["erased"]), *(d["id"] for d in res["derived"]), *open_.related}
        own = _own_words([(p["id"], p.get("payload") or {}) for p in res["erased"]], open_.texts.values())
        unread, wordings = set(), {}
        pre_edit, err = await _pre_edit_texts(ids, own, unread=unread, kept=wordings)
        quotes["earlier_unread"] = sorted({*quotes["earlier_unread"], *(unread - used)})
        if err:
            errors.append({"collection": audit, "id": "*", "error": err})
            break
        try:
            await open_.keep((), pre_edit, [d["id"] for d in res["derived"]])
        except Exception as e:
            errors.append({"collection": OPEN_DELETES, "id": "*", "error": safe_backend_error(e, "Qdrant", OPEN_DELETES)})
            break
        if look == 0:
            try:
                await _leave_earlier_wordings(collections, ids)
            except Exception as e:
                errors.append({"collection": audit, "id": "*", "error": safe_backend_error(e, "Qdrant", audit)})
                break
        # An earlier wording that was left on the record before the memory was read is its own when the memory is.
        texts = [{**t, "own": True} if t.get("earlier") and _normalize_id(t["id"]) in own else t for t in _with_heads((*_erased_texts(root, res["erased"]), *open_.texts.values(), *pre_edit))]
        # Strip text, keep records: earlier audit entries that name an erased point, or hold its text or (naming it) its tags.
        say_now = _what_they_say(collections)
        later = {"other": [], "ids": []}
        n, in_log, errs = await _strip_audit_text(ids, texts, say_now, later)
        quotes["audit"] += n
        errors += errs
        # What the deleted memory said before is removed at the end, when it was looked for; one that is still somewhere keeps its own.
        gone = set() if res["still_present"] or res["inseparable"] else {root, *res["ids"], *(p["id"] for p in res["erased"])}
        _, in_kept, errs = await _strip_audit_text(ids, texts, say_now, later, gone)
        errors += errs
        n, errs = await _strip_previews(ids, readable)
        quotes["previews"] += n
        errors += errs
        n, to_check, errs = await _strip_tool_records(ids, texts)
        quotes["records"] += n
        quotes["to_check"] = sorted({*quotes["to_check"], *to_check})
        errors += errs
        # Of the ids only those that are gone: a summary that was rewritten is still there, and so are the notes about it.
        rewritten = {*open_.related, *(d["id"] for d in res["derived"] if d["action"] == "rewritten")} - set(res["ids"])
        n, reasons, in_notes, same_notes, errs = await _strip_notes(ids - rewritten, texts, readable, say_now)
        # The answer lists 50. So: first what matches a main text, then what matches only another field, then the entries
        # named for an id alone; and inside the first two groups the longest match first.
        quotes["may_quote"] = [{k: v for k, v in m.items() if k != _LENGTH} for m in (*_by_length([*in_notes, *in_log, *in_kept]), *_by_length([*same_notes, *later["other"]]), *later["ids"])]
        quotes["records"] += n
        quotes["reasons"] += reasons
        errors += errs
        # The recall-trace sink (audit.recall_trace in the memory Postgres) keeps every recall's query.
        quotes["traced"], n, err = await _strip_recall_traces(ids, texts)
        quotes["traces"] += n
        if err:
            errors.append({"collection": "audit.recall_trace", "id": "*", "error": err})
        # Their text is on the record of the delete until that is closed, so a repeat can go on without them.
        done = {i: m for i, m in wordings.items() if m in gone} if look > 0 and not errors else {}
        if done:
            if err := await _drop_wordings(list(done)):
                errors.append({"collection": EARLIER_WORDINGS, "id": "*", "error": err})
            else:
                used.update(done.values())
        if errors or (look > 0 and await res["finish"]() != "again"):
            break
    else:
        errors.append({"collection": OPEN_DELETES, "id": "*", "error": "other deletes of the same memory kept adding to the search; repeat the delete"})
    # Other deletes that are not finished and still have text of this memory on record.
    said = [t for t in (" ".join(_words_of(t.get("content"))) for t in [*_erased_texts(root, res["erased"]), *open_.texts.values()] if not t.get("along")) if len(t) >= _QUOTE_NAMED]
    try:
        pts, err = await _scan_all(OPEN_DELETES, None, True) if said else ([], None)
        if err:
            raise StoreReadError(err)
        for p in (p.get("payload") or {} for p in pts or []):
            has = [" ".join(_words_of(x)) for t in p.get("texts") or [] for x in [t.get("content") or "", *(t.get("texts") or [])]]
            if p.get("memory_id") not in (root, *quotes["kept_for"]) and any(_includes_as_words(x, t) for x in has for t in said):
                quotes["kept_for"].append(p.get("memory_id"))
    except Exception as e:
        errors.append({"collection": OPEN_DELETES, "id": "*", "error": safe_backend_error(e, "Qdrant", OPEN_DELETES)})
    res["errors"].extend(errors)


async def _strip_previews(ids: set, collections) -> tuple[int, list]:
    """erasure.ts stripPreviews: a memory that replaced an erased one keeps its id and the date, not the preview
    an earlier version stored with them. Only the entries of `ids` change."""
    ids, stripped, errors = {_normalize_id(i) for i in ids}, 0, []

    def about(e) -> bool:
        return "preview" in e and _normalize_id(e.get("id")) in ids

    def plan(payload, _pid):
        held = _entries_of(payload.get("previously"))
        return {"previously": [{k: v for k, v in e.items() if k != "preview"} if about(e) else e for e in held]} if any(about(e) for e in held) else None
    for coll in collections:
        n, errs = await _strip_records(coll, {"must_not": [{"is_empty": {"key": "previously"}}]}, {"previously": ("id", "preview")}, plan)
        stripped += n
        errors.extend(errs)
    return stripped, errors


# Fields in which a memory keeps somebody's words about it (erasure.ts NOTE_FIELDS).
_NOTE_FIELDS = ("conflict_reason", "noguchi_boost_reason", "source_query", "release_note", "retired_reason", "transfer_reason", "prune_explanation")
_WITH_NOTES = {"should": [{"must_not": [{"is_empty": {"key": k}}]} for k in ("verification_history", *_NOTE_FIELDS)]}


async def _change_notes(coll: str, gone) -> tuple[int, int, list]:
    """erasure.ts changeNotes: every note in coll that is gone(id, note, field, payload) becomes sha256:<digest>. (entries
    changed in another field than conflict_reason, conflict_reason fields changed, errors)."""
    said = {}

    async def plan(payload, pid):
        async def goes(v, field) -> bool:
            return isinstance(v, str) and await gone(pid, v, field, payload)
        held = _notes_of(payload.get("verification_history"))
        nxt = {k: f"sha256:{_sha(payload[k])}" for k in _NOTE_FIELDS if await goes(payload.get(k), k)}
        new = [{**e, "notes": f"sha256:{_sha(e['notes'])}"} if await goes(e.get("notes"), "verification_history") else e for e in held]
        if new != held:
            nxt["verification_history"] = new
        said.setdefault(pid, set()).update(nxt)
        return nxt or None
    _, errors = await _strip_records(coll, _WITH_NOTES, {"verification_history": ("date", "notes")}, plan)
    return sum(bool(k - {"conflict_reason"}) for k in said.values()), sum("conflict_reason" in k for k in said.values()), errors


async def _strip_notes(ids: set, texts, collections, say_now) -> tuple[int, int, list, list, list]:
    """erasure.ts stripNotes: in every memory, a note (of a verification, or in _NOTE_FIELDS) that quotes an erased
    memory becomes sha256:<digest>; the rest stays, and one that may quote it is named. (entries, conflict reasons, the
    named ones, errors)."""
    ids, stripped, reasons, maybe, same, errors = {_normalize_id(i) for i in ids}, 0, 0, [], [], []
    matches = _note_matcher(ids, texts)
    for coll in collections if ids else ():
        async def gone(pid, note, field, payload, coll=coll) -> bool:
            about = payload.get("conflict_related_id")

            async def others() -> list:
                return [_main_text(payload), *await say_now(about if isinstance(about, list) else [about])]
            how = await matches(note, about if field == "conflict_reason" else None, others)
            if how in ("maybe", "other"):
                (same if how == "other" else maybe).append({"memory_id": pid, "collection": coll, "field": field, _LENGTH: matches.longest})
            return how == "quote"
        n, k, errs = await _change_notes(coll, gone)
        stripped, reasons = stripped + n, reasons + k
        errors.extend(errs)
    return stripped, reasons, maybe, same, errors


async def _settle_notes(collections) -> None:
    """erasure.ts settleNotes: a note whose digest stands in another copy of the same memory was replaced there by a
    delete; a move that broke off may have put it back here. It goes here too. No other difference is touched."""
    digests = {}
    for coll in collections:
        pts, err = await _scan_all(coll, _WITH_NOTES, True)
        if err:
            raise StoreReadError(err)
        for p in pts or []:
            payload = p.get("payload") or {}
            for n in [*(e.get("notes") for e in _notes_of(payload.get("verification_history"))), *(payload.get(k) for k in _NOTE_FIELDS)]:
                if isinstance(n, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", n):
                    digests.setdefault(_normalize_id(p["id"]), set()).add(n)
    for coll in collections if digests else ():
        async def gone(pid, note, _field, _payload) -> bool:
            return f"sha256:{_sha(note)}" in digests.get(pid, ())
        _, _, errs = await _change_notes(coll, gone)
        if errs:
            raise StoreReadError(errs[0]["error"])


_REMOVED_TEXT = "(removed with a deleted memory)"  # erasure.ts REMOVED_TEXT
_MIN_SAME_TEXT = 20  # a shorter text may be the same by chance: it is named, not removed


async def _strip_tool_records(ids: set, texts) -> tuple[int, list, list]:
    """erasure.ts stripToolRecords: the texts an earlier version stored in the records of causal_debug (found by id,
    with the assessment written from them) and of self_assess (no id was stored: only a text that is exactly the start
    of an erased one, or exactly one of its fields). Returns the count, the records to look at, and the errors."""
    ids, to_check = {_normalize_id(i) for i in ids}, []
    lists, written = ("memories_in_context", "memories_available_not_recalled"), ("divergence_assessment", "counterfactual_outcome")

    def about(e) -> bool:
        return any(_normalize_id(e.get(k)) in ids for k in ("id", "point"))

    def causal(payload, _pid):
        named = [k for k in lists if any(about(e) for e in _entries_of(payload.get(k)))]
        nxt = {k: [{x: v for x, v in e.items() if x != "content"} if about(e) else e for e in payload[k]]
               for k in named if any(about(e) and "content" in e for e in payload[k])}
        if named:
            nxt.update({k: _REMOVED_TEXT for k in written if isinstance(payload.get(k), str) and payload[k] != _REMOVED_TEXT})
        return nxt or None
    stripped, errors = await _strip_records("causal_analysis", None, {k: ("id", "point", "content") for k in lists}, causal)

    whole = {t for x in texts for t in [x.get("content"), *(x.get("texts") or [])] if isinstance(t, str) and t.strip()}
    starts = {s for t in whole for s in (t[:100].lower(), t[:100].lower().strip())}

    def assessed(payload, pid):
        out, found = [], False
        for e in _entries_of(payload.get("error_patterns")):
            same = [k for k, held in (("pattern", starts), ("mitigation", whole)) if isinstance(e.get(k), str) and e[k] in held]
            if any(len(e[k]) >= _MIN_SAME_TEXT for k in same):
                found, e = True, {k: v for k, v in e.items() if k not in same}
            elif same and pid not in to_check:
                to_check.append(pid)
            out.append(e)
        return {"error_patterns": out} if found else None
    if whole:
        n, errs = await _strip_records("self_assessments", {"must_not": [{"is_empty": {"key": "error_patterns"}}]}, {"error_patterns": ("pattern", "mitigation", "last_occurred")}, assessed)
        stripped += n
        errors.extend(errs)
    return stripped, to_check, errors


def _delete_notes(res: dict, maybe=(), kept=(), unread=()) -> tuple[dict, str]:
    """erasure.ts deleteNotes: what the answer says beyond its lists, as fields and in words."""
    merged = [{"memory_id": res["root"], **x} for x in res["inseparable"]]
    only, not_read = [x for x in merged if "not_read" not in x], [x for x in merged if "not_read" in x]
    lost = [{"memory_id": res["root"], **x} for x in res["also_removed"]]
    not_these = {res["root"], *res["ids"], *(i for x in lost for i in x["of"]), *res["not_known"]}  # of the last ones the text went, and they are not known to be there: not "not deleted"
    made = sorted({i for p in res["erased"] for i in _named_ids(p["payload"], DERIVED_LINK_FIELDS)} - not_these)
    of_merge = any((p["payload"] or {}).get("is_merged") is True and set(_named_ids(p["payload"], DERIVED_LINK_FIELDS)) - not_these for p in res["erased"])
    left = [{"memory_id": res["root"], **x} for x in res["parts_left"]]
    said = [f"Text of other memories went too: the merged memory {x['id']} had it in one part with the deleted text, and did not show whose words were whose. What it had there of {', '.join(x['of'])} is gone. You have no memory with that id. If you still have the text elsewhere, store it again." for x in lost]
    said += [f"The merged memory {x['id']} keeps the part of {x['part_of']}, because {x['part_of']} is still a memory of its own. Delete {x['part_of']} too if that text should go." for x in left]
    said += [f"Not finished: {', '.join(x['id'] for x in only)} was merged from several memories, the deleted one among them, and does not show which part is from it. One of these memories exists only there, so nothing was removed from it. Store the part you want to keep as a new memory, delete the merged memory, and then repeat this delete."] if only else []
    said += [f"Not finished: {', '.join(x['id'] for x in not_read)} was merged from several memories, the deleted one among them, and does not show which part is from it. It could not be read whether the other memories still exist, so nothing was removed from it. Repeat this delete."] if not_read else []
    said += [f"The memories it was made from were not deleted: {', '.join(made)}." + (" A merge removes its originals, so those of a merged memory may be gone already." if of_merge else "")] if made else []
    said += [f"Not completely deleted, perhaps: {len(maybe)} note(s) or log entries of other memories say something in the same words, or quote a text that was made from several memories (a summary, a merge), so the words can be those of a memory you still have. They were left (may_quote: memory and field, and the entry in the audit log{'; only the first 50 are listed' if len(maybe) > 50 else ''}). Look at them, and delete or change the memory they belong to if the words should go. Of an edit in the dashboard the audit log keeps a fingerprint of the old wording, not the words."] if maybe else []
    said += [f"Text of it is still kept internally for a delete that is not finished: {', '.join(kept)}. Repeat that delete, and it is gone."] if kept else []
    said += [f"Not looked for: what {', '.join(unread)} said before an edit in the dashboard. No copy of that wording is kept (the edit was made by an earlier version, or an earlier delete has used it already), or it could not be read. The audit log has only a fingerprint of it. If another memory may quote that wording, search for it and delete or change that memory."] if unread else []
    return {**({"other_text_removed": lost} if lost else {}), **({"parts_left": left} if left else {}), **({"merged_to_check": merged} if merged else {}), **({"sources_not_deleted": {res["root"]: made}} if made else {}),
            **({"may_quote": maybe[:50], "may_quote_count": len(maybe)} if maybe else {}), **({"kept_for_unfinished": kept} if kept else {}),
            **({"earlier_wording_not_checked": unread} if unread else {})}, " ".join(said)


@app.delete("/api/memories/{memory_id}")
async def api_delete_memory(memory_id: str, request: Request = None):
    if people.viewer() is not None:
        return await _person_change(memory_id, "forget", request)
    long_term = config.get("collections", {}).get("long_term", "claude_memories")
    root = _normalize_id(memory_id)  # any spelling Qdrant accepts (braces, urn:uuid:, any case)
    if not _POINT_ID_RE.fullmatch(root):
        return JSONResponse({"error": "Memory not found"}, status_code=404)
    collections = ERASURE_COLLECTIONS if long_term in ERASURE_COLLECTIONS else [long_term, *ERASURE_COLLECTIONS]

    try:
        await _settle_notes(collections)
    except Exception as e:  # as on the server: what cannot be compared now is compared the next time
        log.warning("The notes of copies of a memory could not be compared: %s", safe_backend_error(e, "Qdrant", "notes"))
    res = await _erase_everywhere(root, collections)

    # Audit trail: one entry per erased point and per summary rewritten or
    # deleted; each holds the id, collection, time and a sha256 of the content,
    # never the text.
    written = [await _log_audit("delete", p["id"], p["collection"], p["payload"], None) for p in res["erased"]]
    written += [await _log_audit("delete", d["id"], d["collection"], {"content": d["old_content"]}, None) for d in res["derived"]]
    may_be_left = any(e["collection"] in collections for e in res["errors"])  # before the search in other records adds its own errors
    quotes = {"audit": 0, "reasons": 0, "previews": 0, "records": 0, "traces": 0, "traced": False, "to_check": [], "may_quote": [], "kept_for": [], "earlier_unread": []}
    if not res.get("not_started"):  # nothing was removed: its quotes stay too
        await _finish_erasure(res, collections, quotes)

    more, said = _delete_notes(res, quotes["may_quote"], quotes["kept_for"], quotes["earlier_unread"])
    body = {
        **more,
        **({"sources_note": said} if said and "merged_to_check" not in more else {}),
        "deleted": root,
        "deleted_from": [p["collection"] for p in res["erased"] if p["id"] == root],
        "copies_deleted": [{"collection": p["collection"], "id": p["id"]} for p in res["erased"] if p["id"] != root],
        "audit_entries_stripped": quotes["audit"],
        "covers": _DELETE_COVERS,
        **({} if all(written) else {"audit_entries_missing": written.count(False), "note": "Not every audit entry of this delete could be confirmed as written."}),
        **({"conflict_reasons_stripped": quotes["reasons"]} if quotes["reasons"] else {}),
        **({"previews_stripped": quotes["previews"]} if quotes["previews"] else {}),
        **({"tool_records_stripped": quotes["records"]} if quotes["records"] else {}),
        **({"self_assessments_to_check": quotes["to_check"], "self_assessments_note": "These records of self_assess hold a short text this memory had too. It may be the same by chance, so it was left; look at them."} if quotes["to_check"] else {}),
        **({"recall_traces_stripped": quotes["traces"]} if quotes["traced"] else {}),
    }
    rewritten = [{"collection": d["collection"], "id": d["id"]} for d in res["derived"] if d["action"] == "rewritten"]
    removed = [{"collection": d["collection"], "id": d["id"], "reason": d["reason"]} for d in res["derived"] if d["action"] == "deleted"]
    if rewritten:
        body["summaries_rewritten"] = rewritten
    if removed:
        body["summaries_deleted"] = removed
    if res["errors"] and not res["still_present"] and all(e["error"].startswith(_NOTE_MISSING) for e in res["errors"]):
        return JSONResponse(
            {"status": "incomplete", **body, "removed": True, "record_missing": True, "errors": res["errors"], "still_present": [],
             "error": "The memory is removed, but the record of this delete could not be written, so a move at the same time may have left a copy. Repeat the delete to finish it; that also works when the memory is gone."},
            status_code=500,
        )
    if res.get("not_started"):
        return JSONResponse({"status": "incomplete", **body, "not_started": True, "errors": res["errors"], "still_present": res["still_present"], "error": f"Incomplete: {_NOTHING_REMOVED}."}, status_code=500)
    if "merged_to_check" in more:
        return JSONResponse({"status": "incomplete", **body, "errors": res["errors"], "still_present": res["still_present"], "error": f"Incomplete. {said}"}, status_code=500)
    if res["errors"] and not res["still_present"]:
        closed = all(e["error"] == _TEXT_GONE for e in res["errors"])  # a repeat finds nothing more
        cold = any(e["error"].startswith(f"{COLD_TABLE}: ") for e in res["errors"])  # a row may be left: not "removed"
        return JSONResponse({"status": "incomplete", **body, **({} if cold or may_be_left else {"removed": True}), "search_unfinished": True, **({"closed": True} if closed else {}), "errors": res["errors"], "still_present": [],
                             "error": f"{_TEXT_GONE}." if closed else _COPY_MAY_BE_LEFT if may_be_left else _COLD_UNFINISHED if cold else _SEARCH_UNFINISHED}, status_code=500)
    if res["errors"] or res["still_present"]:
        return JSONResponse(
            {"status": "incomplete", **body,
             "error": f"erasure incomplete: {len(res['still_present'])} copies still readable, {len(res['errors'])} step errors (Qdrant or the memory Postgres)",
             "errors": res["errors"], "still_present": res["still_present"]},
            status_code=500,
        )
    if not res["erased"] and not res["derived"]:
        done = {"finished": True, "note": f"{_NEWER_LEFT + ' The' if res['newer_left'] else 'Nothing is left under this id, and its' if res['text_known']() else 'Not found. The'} delete is on record. {_MAY_STILL_QUOTE}"}
        if res["open"].resumed:  # this call finished an earlier delete
            return {"status": "ok", **body, **done}
        return JSONResponse({"error": "Memory not found", **({k: v for k, v in body.items() if k in ("parts_left", "sources_note")} if "parts_left" in body else {}), **done}, status_code=404)
    if not res["text_known"]() or not res["erased"]:  # one that removed no copy itself: another delete took it, perhaps with a newer text
        body["note"] = " ".join(x for x in (body.get("note"), _MAY_STILL_QUOTE) if x)
    if res["newer_left"]:
        body["note"] = " ".join(x for x in (body.get("note"), _NEWER_LEFT) if x)
    return {"status": "ok", **body}


# ---------------------------------------------------------------------------
# API: Audit Log
# ---------------------------------------------------------------------------
@app.get("/api/unfinished-deletes")
async def api_unfinished_deletes():
    """Deletes that were started and did not finish: the memory may still be there. Deleting it again finishes it."""
    try:
        # By note, and by internal record: each may be there without the other.
        searching = await _open_deletes()
        noted = [d for d in await _unfinished_deletes() if not any(d["id"] in (o.get("ids") or []) for o in searching if not o.get("collection"))]
        found = [{k: v for k, v in d.items() if k != "ids"} for d in [*searching, *noted]]
        return {"deletes": sorted(found, key=lambda d: str(d.get("started_at")))}
    except Exception as e:
        return JSONResponse({"error": safe_backend_error(e, "Qdrant", "unfinished deletes")}, status_code=503)


@app.get("/api/audit")
async def api_audit(
    memory_id: str = Query(None),
    action: str = Query(None),
    limit: int = Query(50, ge=1, le=200),
):
    audit_collection = config.get("collections", {}).get("audit_log", "audit_log")

    must = []
    if memory_id:
        must.append({"key": "details.memory_id", "match": {"value": _normalize_id(memory_id)}})
    if action:
        must.append({"key": "action", "match": {"value": action}})

    filter_ = {"must": must} if must else None
    points, _ = await scroll_points(audit_collection, limit=limit, filter_=filter_)

    # Sort by timestamp descending
    points.sort(key=lambda p: p.get("payload", {}).get("timestamp", ""), reverse=True)

    return {
        "entries": [
            {
                "id": p.get("id"),
                "action": p.get("payload", {}).get("action"),
                "timestamp": p.get("payload", {}).get("timestamp"),
                "details": p.get("payload", {}).get("details", {}),
            }
            for p in points
        ],
        "count": len(points),
    }


# ---------------------------------------------------------------------------
# Internal: Audit logging
# ---------------------------------------------------------------------------
async def _log_audit(
    action: str,
    memory_id: str,
    collection: str,
    old_payload: dict,
    new_payload: dict | None,
    extra: dict | None = None,
    point_id: str | None = None,
) -> bool:
    """Write an audit entry to the audit_log collection; False when it could not be written."""
    audit_collection = config.get("collections", {}).get("audit_log", "audit_log")
    now = datetime.now(timezone.utc).isoformat()

    details = {
        "memory_id": _normalize_id(memory_id),  # canonical, so an erasure finds the entry
        "collection": collection,
    }
    if action == "delete":
        # An erasure audit entry keeps the id, collection, time and a fingerprint
        # of the content, never the text.
        content = old_payload.get("content")
        details["content_sha256"] = audit_text.fingerprint(content) if isinstance(content, str) else None
    details.update(extra or {})

    if action == "edit" and new_payload:
        details["changes"] = {}
        for key, new_val in new_payload.items():
            if key == "updated_at":
                continue
            old_val = old_payload.get(key)
            if old_val != new_val:
                details["changes"][key] = {"from": old_val, "to": new_val}

    # The log keeps no memory text: fingerprints stand for it, and the vector is made from the action alone.
    words, details = details, audit_text.audit_details(details)
    vector = await embed_text(f"dashboard_{action}")

    payload = {"action": f"dashboard_{action}", "timestamp": now, "session_id": "dashboard", "details": details, audit_text.CONTENT_FREE: True}
    point_id, about = point_id or str(uuid.uuid4()), _text_of(words)
    if err := await _keep_wording(point_id, payload, words, old_payload):
        log.warning("The earlier wording of %s could not be kept: %s", _lg(memory_id), err)
        return False
    if about:
        payload[_UNSETTLED] = about
    err = await _put_audit_entry(audit_collection, point_id, vector, payload, "" if action == "delete" else "?wait=true")
    if err:
        log.warning("Audit entry for %s/%s: %s", _lg(action), _lg(memory_id), err)
    elif about:
        try:
            await _settle_entry(audit_collection, point_id, payload, _normalize_id(memory_id), old_payload, words)
        except Exception as e:  # the field stays: the MCP server looks at the entry when it starts and every hour
            log.warning("An audit entry could not be compared with the deletes at work: %s", safe_backend_error(e, "Qdrant", "audit entry"))
    return not err


async def _keep_wording(point_id: str, entry: dict, words: dict, memory: dict) -> str | None:
    """earlier-wordings.ts wordingOf, keepWording: what the entry of an edit loses of the text from before it is kept for
    the delete of the memory, under the id of the entry and before that is written. The first one makes the collection.
    The error, None when nothing is missing."""
    free, changes = entry["details"].get("changes") or {}, words.get("changes") or {}
    kept = {k: {"from": c["from"]} for k, c in changes.items() if c["from"] is not None and c["from"] != free[k]["from"]}
    if not kept:
        return None
    # It belongs to the owner of the memory, and stays private to them when that is shared.
    owner = {k: memory[k] for k in ("owner", "owner_assurance", "project", "sensitivity") if memory.get(k) is not None}
    if "owner" in owner:
        owner["visibility"] = "private"
    wording = {"action": entry["action"], "timestamp": entry["timestamp"], "details": {"memory_id": words["memory_id"], "changes": kept}, **owner}

    async def put():
        return _qdrant_error(await qdrant_request("PUT", f"/collections/{EARLIER_WORDINGS}/points?wait=true", {
            "points": [{"id": point_id, "vector": [1.0] + [0.0] * (_EARLIER_WORDINGS_SIZE - 1), "payload": wording}]}))
    try:
        err = await put()
        if err == "missing":  # another program may just have made it
            await qdrant_request("PUT", f"/collections/{EARLIER_WORDINGS}", {"vectors": {"size": _EARLIER_WORDINGS_SIZE, "distance": "Dot"}})
            err = await put()
        return err
    except Exception as e:  # noqa: BLE001 - the edit is then not saved
        return safe_backend_error(e, "Qdrant", EARLIER_WORDINGS)


async def _drop_wordings(ids: list) -> str | None:
    try:
        err = _qdrant_error(await qdrant_request("POST", f"/collections/{EARLIER_WORDINGS}/points/delete?wait=true", {"points": ids}))
        return None if err == "missing" else err
    except Exception as e:  # noqa: BLE001 - reported by the caller
        return safe_backend_error(e, "Qdrant", EARLIER_WORDINGS)


async def _close_edit_entry(point_id: str, stored: bool) -> None:
    """The entry of an edit says "outcome unknown" until the edit is stored; that of an edit that was not is removed.
    What a delete has taken out of the entry meanwhile stays out: it is changed only as it was read."""
    collection = config.get("collections", {}).get("audit_log", "audit_log")
    try:
        if not stored:
            err = _qdrant_error(await qdrant_request("POST", f"/collections/{collection}/points/delete?wait=true", {"filter": {"must": [{"has_id": [point_id]}]}}))
            err = err or await _drop_wordings([point_id])
        else:
            entry = await _stored(collection, point_id)
            if entry is None:
                return
            details = {k: v for k, v in (entry.get("details") or {}).items() if k != "outcome"}
            err = _qdrant_error(await qdrant_request("POST", f"/collections/{collection}/points/payload?wait=true", {
                "payload": {"details": details}, "filter": {"must": [_as_read(point_id, entry), _erased_at_as_read(entry)]}}))
        if err:
            log.warning("The audit entry of an edit still says that its outcome is unknown: %s", err)
    except Exception as e:
        log.warning("The audit entry of an edit still says that its outcome is unknown: %s", safe_backend_error(e, "Qdrant", "audit entry"))


async def _put_audit_entry(collection: str, point_id, vector: list | None, payload: dict, wait: str = "") -> str | None:
    """Store an audit entry; the error, None when it is stored. Without an embedding, or with one of
    another size than the collection has, it gets the neutral vector. A collection that does not exist is made as the MCP
    server makes it (index.ts storeAuditEntry)."""
    async def put(v):
        return _qdrant_error(await qdrant_request("PUT", f"/collections/{collection}/points{wait}",
                                                  {"points": [{"id": point_id, "vector": v, "payload": payload}]}))

    async def attempt():
        err = await put(vector) if vector else "no embedding"
        if err and err != "missing":
            neutral = await _neutral_vector(collection)
            if len(neutral) != len(vector or []):
                err = await put(neutral)
        return err
    try:
        err = await attempt()
        if err == "missing":  # another writer may just have made it
            await qdrant_request("PUT", f"/collections/{collection}", {"vectors": {"size": 768, "distance": "Cosine"}})
            err = await attempt()
        return err
    except Exception as e:  # a timeout: the caller goes on with its next entry
        return safe_backend_error(e, "Qdrant", "audit write")


async def _neutral_vector(collection: str) -> list:
    """Stands for "no meaning", in the size the collection has, or the MCP server makes it with when that cannot be read."""
    try:
        size = (await qdrant_request("GET", f"/collections/{collection}"))["result"]["config"]["params"]["vectors"]["size"]
    except Exception:
        size = 768
    return [1.0] + [0.0] * (size - 1)


# ---------------------------------------------------------------------------
# Extended read-only routes (runtime discovery, generic browse, curated views)
# ---------------------------------------------------------------------------
import routes_extended  # noqa: E402

routes_extended.bind({
    "qdrant_request": qdrant_request,
    "scroll_points": scroll_points,
    "person_answer": _person_answer,
    "ensure_mempg_pool": ensure_mempg_pool,
    "get_config": lambda: config,
})
# Straight into the app, not with include_router: newer FastAPI versions keep an included router as one route
# without a path, and team_middleware refuses a route it cannot name.
app.router.routes.extend(routes_extended.router.routes)
