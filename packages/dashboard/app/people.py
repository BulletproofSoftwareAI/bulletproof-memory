"""Signing in to the dashboard as a person (docs/TEAM-MEMORY.md).

A person signs in with their own key of the memory server. The server says whose key it is, and it
alone decides what this person sees and may change: the dashboard asks it with the person's key and
never reads the store for them with its own.

The browser gets a random session id in a cookie. Here, in memory only, stand the SHA-256 of that id
and the key; both are gone when the session ends or the dashboard restarts. Every request asks the
server again who the key belongs to, so a key that is taken away ends the session with it.
"""
import asyncio
import contextvars
import hashlib
import re
import secrets
import time
from dataclasses import dataclass, field
from urllib.parse import urlsplit

from backend_errors import echoes_credential, hold_credential, release_credential

COOKIE = "bpm_person"
IDLE, LONGEST = 12 * 3600, 7 * 24 * 3600  # seconds
MAX_PER_PERSON = 20  # the oldest one ends
FAILED_TAKES = 1.0  # seconds
AT_ONCE = 8  # keys the memory server is asked about together
MAX_SLOWED = 50  # failed sign-ins that wait out FAILED_TAKES; one more is answered at once
MAX_ASKING = 1000  # sign-ins waiting for their turn: only against filling the memory
PAGE_HEADER = "x-bpm-page"
OPERATOR_PAGE = "operator"  # what a page shown to the password account sends


@dataclass
class Session:
    digest: str
    key: str = field(repr=False)
    person: str
    grants: tuple
    projects: tuple
    created: float
    used: float
    # In every page of this session, and sent back by its requests: a page of another session is told apart by it.
    page: str = field(default_factory=lambda: secrets.token_urlsafe(24))
    caches: dict = field(default_factory=dict)


_sessions: dict[str, Session] = {}
# Whom the request being answered is for; None: the password account, the read token, or nobody.
_viewer: contextvars.ContextVar[Session | None] = contextvars.ContextVar("person", default=None)


def viewer() -> Session | None:
    return _viewer.get()


def answer_for(session: Session | None) -> None:
    _viewer.set(session)


def forget_answers() -> None:
    """After a change: what anybody was shown before is not shown again. An answer that is being made is kept nowhere."""
    for session in _sessions.values():
        session.caches = {}


def _now() -> float:
    return time.time()


def _digest(sid: str) -> str:
    return hashlib.sha256(sid.encode("utf-8", "replace")).hexdigest()


# ── Sessions ────────────────────────────────────────────────────────────────

def end(session: Session) -> None:
    _sessions.pop(session.digest, None)
    if not any(s.key == session.key for s in _sessions.values()):
        release_credential(session.key)


def end_all(person: str) -> int:
    """End every session of this person, in every browser."""
    mine = [s for s in _sessions.values() if s.person == person]
    for s in mine:
        end(s)
    return len(mine)


def _over(s: Session, now: float) -> bool:
    return now - s.used > IDLE or now - s.created > LONGEST


def start(key: str, who: dict) -> str:
    """A new session; its id, which only the cookie holds."""
    now = _now()
    for s in [s for s in _sessions.values() if _over(s, now)]:
        end(s)
    mine = sorted((s for s in _sessions.values() if s.person == who["person"]), key=lambda s: s.used)
    for s in mine[:max(0, len(mine) - MAX_PER_PERSON + 1)]:
        end(s)
    sid = secrets.token_urlsafe(32)
    hold_credential(key)  # no answer of a store may carry it
    _sessions[_digest(sid)] = Session(_digest(sid), key, who["person"], tuple(who["grants"]), tuple(who["projects"]), now, now)
    return sid


def find(request) -> Session | None:
    """The session of this browser, when it is not over."""
    sid = request.cookies.get(COOKIE)
    s = _sessions.get(_digest(sid)) if sid else None
    if s is not None and _over(s, _now()):
        end(s)
        return None
    return s


# ── Whose key it is ─────────────────────────────────────────────────────────

class NoAnswer(Exception):
    """The memory server did not say whose key it is."""


def _texts(v) -> bool:
    return isinstance(v, list) and all(isinstance(x, str) for x in v)


def _person_of(resp) -> dict | None:
    """The answer of GET /person, when it is one."""
    try:
        who = resp.json()
    except ValueError:
        return None
    ok = (isinstance(who, dict) and isinstance(who.get("person"), str) and 0 < len(who["person"]) <= 200 and who.get("assurance") == "verified"
          and isinstance(who.get("sign_in"), bool) and _texts(who.get("grants")) and _texts(who.get("projects")))
    return who if ok else None


async def still(session: Session, ask) -> bool:
    """Whether the key still signs this person in. `ask(method, path, key, body)` sends one request to the server."""
    try:
        resp = await ask("GET", "/person", session.key, None)
    except Exception as err:  # noqa: BLE001 - no answer, whatever the reason
        raise NoAnswer() from err
    who = _person_of(resp) if resp.status_code == 200 else None
    if who is None and resp.status_code not in (401, 403):
        raise NoAnswer()
    if who is None or not who["sign_in"] or who["person"] != session.person:
        end(session)
        return False
    if (session.grants, session.projects) != (tuple(who["grants"]), tuple(who["projects"])):
        session.grants, session.projects, session.caches = tuple(who["grants"]), tuple(who["projects"]), {}
    session.used = _now()
    return session.digest in _sessions  # signed out while the server was asked


# What the sign-in page says for the code in its address. Text from the address is never shown.
ERRORS = {
    "invalid": "Invalid username or password",
    "key": "This key is not valid.",
    "tools": "This key is for tools. Ask the operator for your sign-in key.",
    "operator": "This is the operator key, not a person's.",
    "nobody": "This key belongs to no person. Ask the operator for your sign-in key.",
    "old": "The memory server is too old for sign-in per person. Update it.",
    "server": "The memory server does not answer, so nobody can sign in now. Try again in a moment.",
    "busy": "Too many sign-ins at the moment. Try again in a moment.",
}
_KEY = re.compile(r"[\x21-\x7e]{1,512}")
_asking = _slowed = 0
_gate: asyncio.Semaphore | None = None


async def sign_in(key: str, operator_key: str, ask) -> tuple[str | None, str]:
    """(session id, "") or (None, code of ERRORS). A failed one takes FAILED_TAKES seconds, but holds nobody up meanwhile:
    a key is looked at in its turn, however many wrong ones are sent."""
    global _asking, _slowed, _gate
    if _asking >= MAX_ASKING:
        return None, "busy"
    if _gate is None:
        _gate = asyncio.Semaphore(AT_ONCE)
    started = time.monotonic()
    _asking += 1
    try:
        async with _gate:
            sid, code = await _look(key.strip(), operator_key, ask)
    finally:
        _asking -= 1
    if sid is None and _slowed < MAX_SLOWED:
        _slowed += 1
        try:
            await asyncio.sleep(max(0.0, FAILED_TAKES - (time.monotonic() - started)))
        finally:
            _slowed -= 1
    return sid, code


async def _look(key: str, operator_key: str, ask) -> tuple[str | None, str]:
    if not _KEY.fullmatch(key):
        return None, "key"
    try:
        resp = await ask("GET", "/person", key, None)
    except Exception:  # noqa: BLE001 - no answer, whatever the reason
        return None, "server"
    if resp.status_code == 200:
        who = _person_of(resp)
        if who is None or echoes_credential(who, (key,)):
            return None, "server"
        return (start(key, who), "") if who["sign_in"] else (None, "tools")
    if resp.status_code == 403:
        return None, "operator" if operator_key and secrets.compare_digest(key.encode(), operator_key.encode()) else "nobody"
    return None, {401: "key", 404: "old", 405: "old"}.get(resp.status_code, "server")


# ── The address ─────────────────────────────────────────────────────────────

LOOPBACK = frozenset({"localhost", "127.0.0.1", "::1"})
SETTING = "DASHBOARD_PUBLIC_URL"


def public_origin(env) -> str | None:
    """The https origin the dashboard is reached at, or None when it is not set. Raises ValueError."""
    raw = (env.get(SETTING) or "").strip()
    if not raw:
        return None
    u = urlsplit(raw)
    if (u.scheme != "https" or not re.fullmatch(r"[a-z0-9.-]+|\[[0-9a-f:]+\]", (u.netloc.rpartition(":")[0] if u.port else u.netloc).lower())
            or u.path not in ("", "/") or u.query or u.fragment):
        raise ValueError(f"{SETTING} must be an address like https://memory.example.org, without a path")
    return f"https://{u.netloc.lower().removesuffix(':443')}"


def _loopback_origin(request) -> str | None:
    """The origin of this machine, also at the end of an SSH tunnel, when the request came to it."""
    host = request.headers.get("host", "").lower()
    try:
        return f"http://{host}" if urlsplit(f"//{host}").hostname in LOOPBACK else None
    except ValueError:
        return None


def may_sign_in_at(request, public: str | None) -> bool:
    """Whether the page may have a key form at all. Behind a front door only the browser knows whether the connection is
    encrypted: the page's script asks it and turns the form on (login.html)."""
    return public is not None or _loopback_origin(request) is not None


def own_origin(request, public: str | None) -> str | None:
    """The origin of the page that sent this request, when it is one of ours."""
    sent = request.headers.getlist("origin")
    return sent[0] if len(sent) == 1 and sent[0] in {public, _loopback_origin(request)} - {None} else None


def from_elsewhere(request, public: str | None, strict: bool) -> bool:
    """Whether another origin's page sent this form. Newer browsers say so themselves over https and on this machine;
    `strict` also compares the Origin, which a proxy that changes the Host header would get wrong."""
    said = request.headers.get("sec-fetch-site")
    if said is not None:
        return said not in ("same-origin", "none")
    sent, host = request.headers.get("origin"), request.headers.get("host", "").lower()
    return strict and sent is not None and sent not in (public, f"http://{host}", f"https://{host}")


# ── Reading the store as this person ────────────────────────────────────────

_PATH = re.compile(r"/collections(?:/([^/?]+)(?:/points(?:/([^/?]+))?)?)?")


def as_read(method: str, path: str, body: dict | None) -> dict | None:
    """The request of POST /person/read for this request to the store, or None: it is not a read."""
    m = _PATH.fullmatch(path)
    if not m:
        return None
    collection, last = m.groups()
    points = "/points" in path[len(f"/collections/{collection}"):] if collection else False
    if method == "GET":
        if collection is None:
            return {"read": "collections"}
        if last:
            return {"read": "point", "collection": collection, "id": last}
        return None if points else {"read": "collection", "collection": collection}
    if method != "POST" or not points or last not in (None, "scroll", "search", "count"):
        return None
    return {**{k: v for k, v in (body or {}).items() if k != "with_vector" and v is not None}, "read": last or "points", "collection": collection}
