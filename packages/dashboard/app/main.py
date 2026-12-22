"""Memory Dashboard — Visual interface for the Claude memory system."""

import asyncio
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import time
import unicodedata
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

import asyncpg
import httpx
import yaml
from fastapi import FastAPI, Query, Request, Form
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from itsdangerous import URLSafeTimedSerializer

import discovery
import credential_hosts
import secret_files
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
    """Make a request to the Qdrant REST API using persistent client."""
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
    return res.get("points", []), res.get("next_page_offset")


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
    return result.get("result", [])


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
            return pg_pool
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
        return pg_pool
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
            return mempg_pool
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
        return mempg_pool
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
templates.env.globals["read_only"] = READ_ONLY
# The pages' two third-party scripts (Chart.js, d3) are served from here, copied from
# their npm releases (static/vendor/README.md), never from another origin: on a front
# door's origin a script from a CDN would run with that origin's signed-in session.
app.mount("/static", StaticFiles(directory=str(_APP_DIR / "static")), name="static")

# Public paths that don't require auth
_PUBLIC_PATHS = {"/health", "/login", "/logout"}


def _at_base(path: str) -> str:
    """A URL path of this app as the browser must ask for it: under the prefix."""
    return BASE_PATH + path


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
    user = get_request_user(request)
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
    it is the outermost layer and the barrier's own 500 carries them too."""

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

        async def framed_send(message):
            if message["type"] == "http.response.start":
                names = {k for k, _ in self.HEADERS}
                headers = [(k, v) for k, v in message.get("headers", []) if k.lower() not in names]
                message = {**message, "headers": headers + list(self.HEADERS)}
            await send(message)

        await self.inner(scope, receive, framed_send)


app.add_middleware(FrameHeaders)


# ---------------------------------------------------------------------------
# Auth: Login / Logout
# ---------------------------------------------------------------------------
@app.get("/login", response_class=HTMLResponse)
async def login_page(request: Request, error: str = Query(None)):
    if get_request_user(request):
        return RedirectResponse(_at_base("/"), status_code=307)
    if TRUSTED_HEADER is not None:
        return HTMLResponse(
            "<!doctype html><title>Sign in at the front door</title><p>"
            + _HEADER_MODE_LOGIN_REFUSED + "</p>",
            status_code=403,
        )
    return templates.TemplateResponse(request, "login.html", {"request": request, "error": error})


@app.post("/login")
async def login_submit(username: str = Form(...), password: str = Form(...)):
    if username == DASH_USER and verify_password(password):
        token = create_session_token(username)
        response = RedirectResponse(_at_base("/"), status_code=303)
        response.set_cookie(
            "session", token,
            httponly=True,
            samesite="strict",
            max_age=SESSION_MAX_AGE,
            path=BASE_PATH or "/",
        )
        log.info("Login successful for %s", _lg(username))
        return response
    log.warning("Login failed for %s", _lg(username))
    return RedirectResponse(_at_base("/login?error=invalid"), status_code=303)


@app.get("/logout")
async def logout():
    # Ends the dashboard's own cookie session only. With the trusted header on there is
    # none (no cookie is accepted): the next request carries the header again and is
    # signed in again. The front door owns that session, and signing out there is what
    # ends it. Harmless either way.
    response = RedirectResponse(_at_base("/login"), status_code=303)
    response.delete_cookie("session", path=BASE_PATH or "/")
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
    mempg_ok = (await ensure_mempg_pool()) is not None
    canary_ok = False
    if mempg_ok and mempg_pool is not None:
        try:
            async with mempg_pool.acquire() as conn:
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


@app.get("/api/stats")
async def api_stats():
    now = time.time()
    if _stats_cache["data"] is not None and now - _stats_cache["ts"] < _stats_cache.get("ttl", _STATS_TTL):
        return _stats_cache["data"]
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
    top_accessed = []
    thirty_days_ago = datetime.now(timezone.utc).timestamp() - 30 * 86400
    for pt in all_points:
        payload = pt.get("payload", {})
        if payload.get("is_meta_memory"):
            meta_count += 1
        cs = payload.get("conflict_status")
        if cs and cs not in ("none", "resolved", "clear", ""):
            conflict_count += 1
        ac = payload.get("access_count", 0)
        if ac > 0:
            top_accessed.append({
                "content": (payload.get("content", "") or "")[:150],
                "type": payload.get("type", "fact"),
                "project": payload.get("project", "global"),
                "access_count": ac,
                "is_meta": bool(payload.get("is_meta_memory")),
            })
        if ac == 0:
            created_ts = 0
            try:
                created_ts = datetime.fromisoformat(
                    payload.get("created_at", "2099-01-01").replace("Z", "+00:00")
                ).timestamp()
            except Exception:
                pass
            if created_ts < thirty_days_ago:
                stale_count += 1

    top_accessed.sort(key=lambda x: x["access_count"], reverse=True)
    top_accessed = top_accessed[:15]

    # Pipeline: unprocessed/processed transcript counts.
    # session_transcripts lives in memory Postgres (memory.session_transcripts),
    # not Qdrant. "Processed" = extraction_tier has been assigned.
    unprocessed = None
    processed = None
    try:
        mempg = await ensure_mempg_pool()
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
        unread.append("the transcript pipeline")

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
        "top_accessed": top_accessed,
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
    _stats_cache["data"] = result
    _stats_cache["ts"] = time.time()
    _stats_cache["ttl"] = _STATS_TTL if not unread else _STATS_UNREAD_TTL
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
            c["name"] for c in cols_res.get("result", {}).get("collections", [])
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
    cache_key = (links_collection, long_term, round(min_strength, 3))
    if (
        _project_graph_cache["data"] is not None
        and _project_graph_cache["key"] == cache_key
        and time.time() - _project_graph_cache["ts"] < _PROJECT_CACHE_TTL
    ):
        return _project_graph_cache["data"]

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
    _project_graph_cache["data"] = result
    _project_graph_cache["key"] = cache_key
    _project_graph_cache["ts"] = time.time()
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
@app.put("/api/memories/{memory_id}")
async def api_edit_memory(memory_id: str, request: Request):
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
        old_payload = current.get("result", {}).get("payload", {})
    except Exception:
        return JSONResponse({"error": "Memory not found"}, status_code=404)

    # Build update payload from allowed fields
    allowed = {"content", "type", "project", "tags", "sensitivity", "temporal_class", "status"}
    update = {k: v for k, v in body.items() if k in allowed}
    if not update:
        return JSONResponse({"error": "No valid fields to update"}, status_code=400)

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

    update["updated_at"] = datetime.now(timezone.utc).isoformat()

    # Apply update to Qdrant
    await qdrant_request(
        "POST",
        f"/collections/{long_term}/points/payload",
        {"payload": update, "points": [memory_id]},
    )

    # If content changed, regenerate embedding
    if "content" in update and update["content"] != old_payload.get("content"):
        new_vector = await embed_text(update["content"])
        if new_vector:
            await qdrant_request(
                "PUT",
                f"/collections/{long_term}/points/vectors",
                {"points": [{"id": memory_id, "vector": new_vector}]},
            )

    # Audit trail
    await _log_audit("edit", memory_id, long_term, old_payload, update)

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
        if _qdrant_error(resp):
            continue  # a collection that does not exist holds no copy
        for pt in resp.get("result") or []:
            copies.append((coll, pt.get("payload") or {}))
    return copies


async def _set_on_copies(root: str, copies: list[tuple[str, dict]], fields: dict) -> None:
    for coll, _ in copies:
        await qdrant_request("POST", f"/collections/{coll}/points/payload?wait=true", {"payload": fields, "points": [root]})


@app.post("/api/memories/{memory_id}/confirm")
async def api_confirm_memory(memory_id: str, request: Request):
    if READ_ONLY:  # POST is not in _READ_ONLY_REFUSED_METHODS (login and search use it)
        return JSONResponse({"error": "Forbidden: this dashboard is read-only here"}, status_code=403)
    root = _normalize_id(memory_id)
    if not _POINT_ID_RE.fullmatch(root):
        return JSONResponse({"error": "Memory not found"}, status_code=404)
    copies = await _memory_copies(root)
    if not copies:
        return JSONResponse({"error": "Memory not found"}, status_code=404)
    payload = copies[0][1]
    if payload.get("quarantine_status") == "quarantined":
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
    await _set_on_copies(root, copies, fields)
    await _log_audit("confirm", root, copies[0][0], payload, fields)
    return {"status": "ok", "provenance_status": grant, "copies": len(copies)}


@app.post("/api/memories/{memory_id}/release")
async def api_release_memory(memory_id: str, request: Request):
    if READ_ONLY:  # POST is not in _READ_ONLY_REFUSED_METHODS (login and search use it)
        return JSONResponse({"error": "Forbidden: this dashboard is read-only here"}, status_code=403)
    root = _normalize_id(memory_id)
    if not _POINT_ID_RE.fullmatch(root):
        return JSONResponse({"error": "Memory not found"}, status_code=404)
    copies = await _memory_copies(root)
    if not copies:
        return JSONResponse({"error": "Memory not found"}, status_code=404)
    payload = copies[0][1]
    if payload.get("quarantine_status") != "quarantined":
        return JSONResponse({"error": "This memory is not quarantined."}, status_code=409)
    fields = {
        # Release makes the memory recallable as evidence. It grants no trust:
        # can_use_as_instruction stays false until a separate Confirm.
        "quarantine_status": "released",
        "released_by": get_request_user(request),
        "released_at": datetime.now(timezone.utc).isoformat(),
        "released_content_sha256": _content_sha256(payload),
    }
    await _set_on_copies(root, copies, fields)
    await _log_audit("release", root, copies[0][0], payload, fields)
    return {"status": "ok", "copies": len(copies)}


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


def _canonical_id_value(v):
    """An id as a payload field stores it: a string id in canonical form; an integer stays an integer."""
    return _normalize_id(v) if isinstance(v, str) else v


def _canonicalize_id_fields(payload: dict) -> dict:
    """payload with the link fields' ids in canonical form (erasure.ts canonicalizeIdFields)."""
    out = dict(payload)
    for f in (*COPY_LINK_FIELDS, *DERIVED_LINK_FIELDS):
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


async def _scan_all(coll: str, flt: dict, with_payload):
    """(points, error): every point in coll matching flt, page by page (the offset
    is inclusive, as Qdrant's). A missing collection has none; another error is returned."""
    out, offset = [], None
    for _ in range(_MAX_SCAN_PAGES):
        body = {"limit": _SCROLL_PAGE, "with_payload": with_payload, "with_vector": False}
        if flt is not None:
            body["filter"] = flt
        if offset is not None:
            body["offset"] = offset
        resp = await qdrant_request("POST", f"/collections/{coll}/points/scroll", body)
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


def _section_splits(fmt, content: str, n: int):
    """Every way content reads as exactly n sections of fmt; None when there are too many."""
    _, _, header, sep, marker = fmt
    if n < 1 or not content.startswith(header(n)):
        return []
    body = content[len(header(n)):]
    if not body.startswith(marker(1)):
        return []

    def lead(i):
        return (sep if i > 1 else "") + marker(i)

    splits: list[list[str]] = []

    def walk(i, start, acc):
        if len(splits) > _MAX_SPLITS:
            return
        frm = start + len(lead(i))
        if i == n:
            secs = acc + [body[frm:]]
            if _build_sectioned(fmt, secs) == content:
                splits.append(secs)
            return
        nxt = body.find(lead(i + 1), frm)
        while nxt >= 0:
            walk(i + 1, nxt, acc + [body[frm:nxt]])
            nxt = body.find(lead(i + 1), nxt + 1)

    walk(1, 0, [])
    return None if len(splits) > _MAX_SPLITS else splits


def _plan_derived(payload: dict, target: str, old: set, replacement: str | None) -> dict:
    """Rewrite a derived point without (or with a replaced) target section, or delete it (erasure.ts planDerived)."""
    fmt = next((f for f in _SECTION_FORMATS if payload.get(f[0]) is True and _names_id(payload, [f[1]], target)), None)
    if fmt is None:
        return {"kind": "delete", "reason": "derived content that cannot be split (not a sectioned summary)"}
    ids = payload.get(fmt[1]) or []
    pos = [i for i, v in enumerate(ids) if isinstance(v, (str, int)) and _normalize_id(v) == target]
    if replacement is None and len(pos) == len(ids):
        return {"kind": "delete", "reason": "nothing left once the erased memory's section is removed"}
    content = payload.get("content") if isinstance(payload.get("content"), str) else ""
    splits = _section_splits(fmt, content, len(ids))
    if not splits:
        return {"kind": "delete", "reason": "summary text cannot be split into one section per source"}
    fitting = [s for s in splits if all(s[i] in old for i in pos)] if old else splits
    if not fitting and replacement is not None and any(all(s[i] == replacement for i in pos) for s in splits):
        return {"kind": "unchanged"}  # already updated through another copy of the same summary
    if not fitting:
        return {"kind": "delete", "reason": "summary section does not match the erased text, so it cannot be split safely"}
    outcomes = []
    for secs in fitting:
        keep_ids, keep = [], []
        for i, v in enumerate(ids):
            if i not in pos:
                keep_ids.append(v)
                keep.append(secs[i])
            elif replacement is not None:
                keep_ids.append(v)
                keep.append(replacement)
        outcomes.append((keep_ids, _build_sectioned(fmt, keep)))
    if len({t for _, t in outcomes}) != 1:
        return {"kind": "delete", "reason": "summary text splits more than one way, so it cannot be split safely"}
    keep_ids, text = outcomes[0]
    new_payload = {**payload, "content": text, fmt[1]: keep_ids,
                   "erasure_rewritten_at": datetime.now(timezone.utc).isoformat()}
    return {"kind": "rewrite", "content": text, "payload": new_payload}


def _qdrant_error(resp: dict) -> str | None:
    """None for a successful Qdrant answer; "missing" for a collection that does not exist; else the error."""
    if isinstance(resp, dict) and "result" in resp:
        return None
    err = (resp or {}).get("status", {}) if isinstance(resp, dict) else {}
    msg = err.get("error", "") if isinstance(err, dict) else ""
    if isinstance(msg, str) and msg.startswith("Not found: Collection"):
        return "missing"
    # Never the server's own text (backend_errors.py): a fixed phrase only.
    return "Qdrant answered an error"


async def _erase_everywhere(memory_id: str, collections: list[str]) -> dict:
    """Delete memory_id from every collection, plus every point that names it as
    the source of a copy (and that copy's own id, transitively); re-scan once
    more for copies made mid-erasure; rewrite or delete the summaries built from
    the erased ids. Ids are compared in canonical form on this side (a Qdrant
    payload match is exact), so links written in another spelling are found.
    Returns the erased points, the summaries handled, Qdrant errors (a missing
    collection is not one) and anything still readable."""
    root = _normalize_id(memory_id)
    erased, derived, errors, reported = [], [], [], set()

    def fail(coll, pid, msg):
        if (coll, pid) not in reported:
            reported.add((coll, pid))
            errors.append({"collection": coll, "id": pid, "error": msg})

    async def read(coll, pid):
        got = await qdrant_request("POST", f"/collections/{coll}/points", {"ids": [_qid(pid)], "with_payload": True, "with_vector": False})
        err = _qdrant_error(got)
        if err:
            if err != "missing":
                fail(coll, pid, err)
            return None
        return (got.get("result") or [None])[0]

    async def index_links(fields):
        """collection -> canonical id named in fields -> the canonical ids of the points naming it."""
        index = {}
        for coll in collections:
            pts, err = await _scan_all(coll, _any_field_set(fields), list(fields))
            if err:
                fail(coll, root, err)
            by_id = {}
            for p in pts or []:
                pid = _normalize_id(p["id"])
                for k in _named_ids(p.get("payload"), fields):
                    by_id.setdefault(k, set()).add(pid)
            index[coll] = by_id
        return index

    seen, queue, contents = {root}, [root], {}

    async def drain(copies):
        while queue:
            pid = queue.pop(0)
            for coll in collections:
                got = await qdrant_request("POST", f"/collections/{coll}/points", {"ids": [_qid(pid)], "with_payload": True, "with_vector": False})
                err = _qdrant_error(got)
                if err:
                    if err != "missing":
                        fail(coll, pid, err)
                    continue
                for point in got.get("result") or []:
                    deleted = await qdrant_request("POST", f"/collections/{coll}/points/delete?wait=true", {"points": [_qid(pid)]})
                    derr = _qdrant_error(deleted)
                    if derr:
                        fail(coll, pid, derr)
                    else:
                        payload = point.get("payload") or {}
                        erased.append({"collection": coll, "id": pid, "payload": payload})
                        if isinstance(payload.get("content"), str):
                            contents.setdefault(pid, set()).add(payload["content"])
                # Copies made under another id that name this one as their source.
                for cid in sorted(copies.get(coll, {}).get(pid, ())):
                    if cid not in seen:
                        seen.add(cid)
                        queue.append(cid)

    async def rescan():
        copies = await index_links(COPY_LINK_FIELDS)
        late = []
        for coll in collections:
            for source, ids in copies.get(coll, {}).items():
                if source not in seen:
                    continue
                for cid in sorted(ids):
                    if cid not in seen and cid not in [lid for _, lid in late]:
                        late.append((coll, cid))
        return late, copies

    await drain(await index_links(COPY_LINK_FIELDS))
    unreached = []  # copies still found after the last pass were never erased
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

    # Summaries and other derived points built from an erased id: every point
    # with a derived link field is read once, and each one that names an erased
    # (or rewritten) id is re-read before it is changed.
    derived_index = await index_links(DERIVED_LINK_FIELDS)
    work = [(pid, contents.get(pid, set()), None) for pid in sorted(seen)
            if any(pid in derived_index.get(coll, {}) for coll in collections)]
    handled, rewritten, deleted_derived = set(), [], []
    step = 0
    while step < len(work) and step < 10_000:
        target, old, replacement = work[step]
        for coll in collections:
            for pid in sorted(derived_index.get(coll, {}).get(target, ())):
                if (coll, pid, step) in handled:
                    continue
                handled.add((coll, pid, step))
                p = await read(coll, pid)
                if not p or not _names_id(p.get("payload"), DERIVED_LINK_FIELDS, target):
                    continue
                payload = p.get("payload") or {}
                before = payload.get("content") if isinstance(payload.get("content"), str) else ""
                plan = _plan_derived(payload, target, old, replacement)
                if plan["kind"] == "unchanged":
                    continue
                if plan["kind"] == "rewrite":
                    vector = await embed_text(plan["content"])
                    if not vector:
                        fail(coll, pid, "summary holds the erased text and could not be re-embedded for the rewrite; retry the erasure")
                        continue
                    put = await qdrant_request("PUT", f"/collections/{coll}/points?wait=true",
                                               {"points": [{"id": _qid(pid), "vector": vector, "payload": _canonicalize_id_fields(plan["payload"])}]})
                    perr = _qdrant_error(put)
                    if perr:
                        fail(coll, pid, perr)
                        continue
                    derived.append({"collection": coll, "id": pid, "action": "rewritten", "old_content": before})
                    rewritten.append((coll, pid, target, replacement is None))
                    work.append((pid, {before}, plan["content"]))
                else:
                    dresp = await qdrant_request("POST", f"/collections/{coll}/points/delete?wait=true", {"points": [_qid(pid)]})
                    derr = _qdrant_error(dresp)
                    if derr:
                        fail(coll, pid, derr)
                        continue
                    derived.append({"collection": coll, "id": pid, "action": "deleted", "reason": plan["reason"], "old_content": before})
                    deleted_derived.append((coll, pid))
                    work.append((pid, {before}, None))
        step += 1

    # Re-read: a delete Qdrant accepted but that did not stick is not an erasure.
    still_present = []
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
    return {"root": root, "erased": erased, "derived": derived, "errors": errors, "still_present": still_present}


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


def _strip_text(v):
    """v with every text-bearing string replaced by its sha256 (the key becomes
    <key>_sha256); a change's from/to are hashed whatever their type, except a change to a metadata field (project, type, status, sensitivity), whose values stay; ids, numbers,
    booleans and metadata are kept (erasure.ts stripText)."""
    if isinstance(v, list):
        return [_strip_text(e) for e in v]
    if not isinstance(v, dict):
        return v
    out = {}
    for k, x in v.items():
        if k in ("from", "to"):
            out[f"{k}_sha256"] = _sha(x)
        elif _is_audit_id_key(k) or _is_audit_meta_key(k) or x is None or isinstance(x, (bool, int, float)):
            out[k] = x
        elif isinstance(x, str):
            out[f"{k}_sha256"] = _sha(x)
        elif isinstance(x, list) and not all(isinstance(e, dict) for e in x):
            out[f"{k}_sha256"] = _sha(x)
        else:
            out[k] = _strip_text(x)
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
# polarity*.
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
                self._add_windows(content)
                n = _norm_text(content)
                if n and len(n) < AUDIT_CONTENT_WINDOW and n not in self.shorts:
                    self.shorts.append(n)
                entity = " ".join(content.split()[:AUDIT_ENTITY_WORDS])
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


def _strip_naming(v, ids: set, m: "_ContentMatcher", tags: set):
    """v with the text stripped from every object, at any depth, that names an
    erased id (and from everything under it), and every other string about an
    erased memory (it quotes the id, holds the text, or is one of its tags in an
    entry naming it) hashed; other text is kept (erasure.ts stripNaming)."""
    if isinstance(v, str):
        return f"sha256:{_sha(v)}" if _text_about(v, ids, m, tags) else v
    if isinstance(v, list):
        return [_strip_naming(e, ids, m, tags) for e in v]
    if not isinstance(v, dict):
        return v
    if _names_any_id(v, ids):
        return _strip_text(v)
    out = {}
    for k, x in v.items():
        if isinstance(x, str) and not _is_audit_id_key(k):
            # Metadata is never memory text: only a quoted id hashes it.
            about = _quotes_any_id(x, ids) if _is_audit_meta_key(k) else _text_about(x, ids, m, tags)
            if about:
                out[f"{k}_sha256"] = _sha(x)
            else:
                out[k] = x
        else:
            out[k] = _strip_naming(x, ids, m, tags)
    return out


def _stripped_audit_embedding_text(payload: dict) -> str:
    """What a stripped audit entry is embedded from: its action, project and sensitivity only."""
    return " ".join(v for v in (payload.get("action"), payload.get("project"), payload.get("sensitivity")) if isinstance(v, str))


def _strings_in(v, out=None) -> list:
    out = [] if out is None else out
    if isinstance(v, str):
        out.append(v)
    elif isinstance(v, list):
        for e in v:
            _strings_in(e, out)
    elif isinstance(v, dict):
        for k, x in v.items():
            if not _is_erased_text_meta_key(k):  # a metadata key holds no text of the memory
                _strings_in(x, out)
    return out


def _payload_text(pid: str, payload: dict) -> dict:
    """The text one payload holds (erasure.ts payloadText): its main text, every
    other string in it except under a metadata key, and the tags."""
    main_key = next((f for f in _MAIN_TEXT_FIELDS if isinstance(payload.get(f), str)), None)
    content = payload[main_key] if main_key else None
    texts = _strings_in({k: v for k, v in payload.items() if k != main_key})
    tags = [t for t in payload.get("tags") if isinstance(t, str)] if isinstance(payload.get("tags"), list) else None
    return {"id": pid, "content": content, "texts": texts, "tags": tags}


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


async def _pre_edit_texts(ids: set) -> tuple[list, str | None]:
    """erasure.ts preEditTexts: an edit entry (dashboard_edit) naming an erased id
    keeps changes.<field>.from, the text before the edit; each is returned as an
    erased text. (texts, scan error)."""
    ids = {_normalize_id(i) for i in ids}
    audit_collection = config.get("collections", {}).get("audit_log", "audit_log")
    pts, err = await _scan_all(audit_collection, None, True)
    if err:
        return [], err
    texts = []

    def visit(v):
        if isinstance(v, list):
            for e in v:
                visit(e)
            return
        if not isinstance(v, dict):
            return
        ch = v.get("changes")
        if isinstance(ch, dict) and _names_any_id(v, ids):
            before = {k: c.get("from") for k, c in ch.items() if isinstance(c, dict) and "from" in c}
            for i in _named_ids_in({k: x for k, x in v.items() if _is_audit_id_key(k)}, ids):
                texts.append(_payload_text(i, before))
        for x in v.values():
            visit(x)

    for p in pts or []:
        payload = p.get("payload") or {}
        if payload.get("action") in _ERASURE_AUDIT_ACTIONS:
            continue
        visit(payload)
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
    pool = await ensure_mempg_pool()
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
                                           r["trace_id"], f"sha256:{_sha(q)}")
                        stripped += 1
                if len(rows) < 500:
                    break
                after = rows[-1]["trace_id"]
    except Exception as e:  # noqa: BLE001 - reported, the delete is then incomplete
        if getattr(e, "sqlstate", None) == "42P01":
            return True, stripped, None
        return True, stripped, f"audit.recall_trace: {safe_backend_error(e, 'postgres', 'strip')}"
    return True, stripped, None


async def _strip_audit_text(ids: set, texts=()) -> tuple[int, list]:
    """Strip text, keep records (erasure.ts stripAuditText): every audit entry is
    read and its payload walked at any depth, by id and by text. By id: an
    object naming an erased id (in any spelling, in any id key: memory_id,
    original_id, cold_id, existing_memory_id, an id list ...) loses every
    text-bearing string under it (<key>_sha256), and free text that quotes an
    erased id is hashed. By text (texts, read before the delete, pre-edit texts
    included), named or not, at any depth and in lists: a string holding any
    12-character window of an erased text, equal to the first-5-words entity, or
    holding a content under 12 characters as whole words (_ContentMatcher). By
    tag: in an entry naming an erased id, a string equal to one of its tags.
    Ids, numbers, booleans and metadata stay; the entry is re-embedded from the
    stripped entry only, or gets the neutral vector when there is no embedding.
    An erasure's own entries are left as they are. An entry whose write fails, a
    page either pass cannot read, and an entry still holding the text on the read-back are reported. Returns (entries
    stripped, errors)."""
    ids = {_normalize_id(i) for i in ids}
    m = _ContentMatcher(texts)
    audit_collection = config.get("collections", {}).get("audit_log", "audit_log")

    def rewrite(payload: dict):
        if payload.get("action") in _ERASURE_AUDIT_ACTIONS:
            return None
        body = {k: v for k, v in payload.items() if k != "text_erased_at"}
        nxt = _strip_naming(body, ids, m, m.tags_of(_named_ids_in(body, ids)))
        return None if nxt == body else nxt

    pts, err = await _scan_all(audit_collection, None, True)
    if err:
        return 0, [{"collection": audit_collection, "id": "*", "error": err}]
    stripped, errors = 0, []
    for p in pts or []:
        nxt = rewrite(p.get("payload") or {})
        if nxt is None:
            continue
        pid = _normalize_id(p["id"])
        vector = await embed_text(_stripped_audit_embedding_text(nxt))
        perr = await _put_audit_entry(audit_collection, _qid(pid), vector, {**nxt, "text_erased_at": datetime.now(timezone.utc).isoformat()}, "?wait=true")
        if perr:
            errors.append({"collection": audit_collection, "id": pid, "error": perr})
            continue
        stripped += 1

    # Read back: an entry still holding the text is an error, not a success.
    failed = {e["id"] for e in errors}
    pts, err = await _scan_all(audit_collection, None, True)
    if err:
        errors.append({"collection": audit_collection, "id": "*", "error": err})
        return stripped, errors
    for p in pts or []:
        pid = _normalize_id(p["id"])
        if pid not in failed and rewrite(p.get("payload") or {}) is not None:
            errors.append({"collection": audit_collection, "id": pid, "error": "audit entry still holds the erased text after the rewrite"})
    return stripped, errors


async def _strip_conflict_reasons(ids: set, texts, collections) -> tuple[int, list]:
    """erasure.ts stripConflictReasons: a surviving memory whose conflict_related_id
    is an erased id has its conflict_reason replaced by sha256:<digest> when the
    reason quotes an erased id or holds an erased text (the audit matcher). The
    memory is kept; a scan or write error is returned."""
    ids = {_normalize_id(i) for i in ids}
    if not ids:
        return 0, []
    m = _ContentMatcher(texts)
    strs = sorted(ids)
    nums = [int(i) for i in strs if i.isdigit()]
    flt = {"should": [{"key": "conflict_related_id", "match": {"any": strs}}]
           + ([{"key": "conflict_related_id", "match": {"any": nums}}] if nums else [])}
    stripped, errors = 0, []
    for coll in collections:
        pts, err = await _scan_all(coll, flt, True)
        if err:
            errors.append({"collection": coll, "id": "*", "error": err})
            continue
        for p in pts or []:
            reason = (p.get("payload") or {}).get("conflict_reason")
            if not isinstance(reason, str) or not (_quotes_any_id(reason, ids) or m.holds_content(reason)):
                continue
            pid = _normalize_id(p["id"])
            resp = await qdrant_request("POST", f"/collections/{coll}/points/payload?wait=true",
                                        {"payload": {"conflict_reason": f"sha256:{_sha(reason)}"}, "points": [_qid(pid)]})
            perr = _qdrant_error(resp)
            if perr:
                errors.append({"collection": coll, "id": pid, "error": perr})
                continue
            stripped += 1
    return stripped, errors


@app.delete("/api/memories/{memory_id}")
async def api_delete_memory(memory_id: str):
    long_term = config.get("collections", {}).get("long_term", "claude_memories")
    root = _normalize_id(memory_id)  # any spelling Qdrant accepts (braces, urn:uuid:, any case)
    if not _POINT_ID_RE.fullmatch(root):
        return JSONResponse({"error": "Memory not found"}, status_code=404)
    collections = ERASURE_COLLECTIONS if long_term in ERASURE_COLLECTIONS else [long_term, *ERASURE_COLLECTIONS]

    res = await _erase_everywhere(root, collections)

    # Audit trail: one entry per erased point and per summary rewritten or
    # deleted; each holds the id, collection, time and a sha256 of the content,
    # never the text.
    written = [await _log_audit("delete", p["id"], p["collection"], p["payload"], None) for p in res["erased"]]
    written += [await _log_audit("delete", d["id"], d["collection"], {"content": d["old_content"]}, None) for d in res["derived"]]
    # The erased texts: every copy's text fields, read before the delete, and the
    # pre-edit texts the audit log's edit entries still hold. Any error from any
    # step below makes the delete incomplete.
    ids = {root, *(p["id"] for p in res["erased"]), *(d["id"] for d in res["derived"])}
    pre_edit, pre_err = await _pre_edit_texts(ids)
    if pre_err:
        res["errors"].append({"collection": config.get("collections", {}).get("audit_log", "audit_log"), "id": "*", "error": pre_err})
    texts = _erased_texts(root, res["erased"]) + pre_edit
    # Strip text, keep records: earlier audit entries that name an erased point,
    # or hold its text or (naming it) its tags, lose that text.
    stripped, audit_errors = await _strip_audit_text(ids, texts)
    res["errors"].extend(audit_errors)
    # The conflict resolver's reason in a surviving memory's payload, about the erased one.
    reasons, reason_errors = await _strip_conflict_reasons(
        ids, texts,
        # A collection the erasure already failed on is reported once, not scanned again.
        [c for c in collections if c not in {e["collection"] for e in res["errors"]}],
    )
    res["errors"].extend(reason_errors)
    # The recall-trace sink (audit.recall_trace in the memory Postgres) keeps every recall's query.
    traced, traces, trace_err = await _strip_recall_traces(ids, texts)
    if trace_err:
        res["errors"].append({"collection": "audit.recall_trace", "id": "*", "error": trace_err})

    body = {
        "deleted": root,
        "deleted_from": [p["collection"] for p in res["erased"] if p["id"] == root],
        "copies_deleted": [{"collection": p["collection"], "id": p["id"]} for p in res["erased"] if p["id"] != root],
        "audit_entries_stripped": stripped,
        **({} if all(written) else {"audit_entries_missing": written.count(False), "note": "Not every audit entry of this delete could be confirmed as written."}),
        **({"conflict_reasons_stripped": reasons} if reasons else {}),
        **({"recall_traces_stripped": traces} if traced else {}),
    }
    rewritten = [{"collection": d["collection"], "id": d["id"]} for d in res["derived"] if d["action"] == "rewritten"]
    removed = [{"collection": d["collection"], "id": d["id"], "reason": d["reason"]} for d in res["derived"] if d["action"] == "deleted"]
    if rewritten:
        body["summaries_rewritten"] = rewritten
    if removed:
        body["summaries_deleted"] = removed
    if res["errors"] or res["still_present"]:
        return JSONResponse(
            {"status": "incomplete", **body,
             "error": f"erasure incomplete: {len(res['still_present'])} copies still readable, {len(res['errors'])} step errors (Qdrant or the memory Postgres)",
             "errors": res["errors"], "still_present": res["still_present"]},
            status_code=500,
        )
    if not res["erased"] and not res["derived"]:
        return JSONResponse({"error": "Memory not found"}, status_code=404)
    return {"status": "ok", **body}


# ---------------------------------------------------------------------------
# API: Audit Log
# ---------------------------------------------------------------------------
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
) -> bool:
    """Write an audit entry to the audit_log collection; False when it could not be written."""
    audit_collection = config.get("collections", {}).get("audit_log", "audit_log")
    now = datetime.now(timezone.utc).isoformat()

    details = {
        "memory_id": _normalize_id(memory_id),  # canonical, so an erasure finds the entry
        "collection": collection,
    }
    if action == "delete":
        # An erasure audit entry keeps the id, collection, time and a sha256 of
        # the content, never the text.
        content = old_payload.get("content")
        details["content_sha256"] = hashlib.sha256(content.encode()).hexdigest() if isinstance(content, str) else None
    else:
        details["content_preview"] = (old_payload.get("content", "") or "")[:200]

    if action == "edit" and new_payload:
        details["changes"] = {}
        for key, new_val in new_payload.items():
            if key == "updated_at":
                continue
            old_val = old_payload.get(key)
            if old_val != new_val:
                details["changes"][key] = {"from": old_val, "to": new_val}


    # Embed the audit text for searchability
    audit_text = f"dashboard_{action} {memory_id} {details.get('content_preview', '')[:100]}"
    vector = await embed_text(audit_text)

    payload = {"action": f"dashboard_{action}", "timestamp": now, "session_id": "dashboard", "details": details}
    err = await _put_audit_entry(audit_collection, str(uuid.uuid4()), vector, payload)
    if err:
        log.warning("Audit entry for %s/%s: %s", _lg(action), _lg(memory_id), err)
    return not err


async def _put_audit_entry(collection: str, point_id, vector: list | None, payload: dict, wait: str = "") -> str | None:
    """Store an audit entry; the error, None when it is stored. Without an embedding, or with one of
    another size than the collection has, it gets the neutral vector."""
    async def put(v):
        return _qdrant_error(await qdrant_request("PUT", f"/collections/{collection}/points{wait}",
                                                  {"points": [{"id": point_id, "vector": v, "payload": payload}]}))
    try:
        err = await put(vector) if vector else "no embedding"
        if err:
            neutral = await _neutral_vector(collection)
            if len(neutral) != len(vector or []):
                err = await put(neutral)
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
    "ensure_mempg_pool": ensure_mempg_pool,
    "get_config": lambda: config,
})
app.include_router(routes_extended.router)
