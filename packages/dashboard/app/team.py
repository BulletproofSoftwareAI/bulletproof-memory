"""Team memory on the dashboard: the one place for the rule (docs/TEAM-MEMORY.md).

Somebody who signed in with a key of their own (people.py) is a person: the memory server
answers for them, and this rule is not asked. Everybody else (the operator's password, a front
door's header, the read token) may enter without the dashboard knowing who it is. For them the
rule is `canSee` of packages/mcp-server/src/visibility.ts for a caller without a person: they
see project memories only and change nothing. Three gates, all closed for what they do not know:

  ROUTES        every route of the app; one that is not listed is refused
  guarded()     every Qdrant request (main.qdrant_request)
  guard_pool()  every Postgres connection; rows are read for a person by the memory server only

Team mode is on by setting, or, for one request of a browser, because the store holds a record
with an owner (`look`, `look_at_rows`). A store that cannot be read is treated the same: nothing is changed.

Outside team mode a request gets no filter; where it asks for part of a payload it also asks
for the fields of the rule, which are taken out of the answer again. Only a private memory
that has an owner is left out. This hides memories from teammates, not from whoever runs the server.
"""
import asyncio
import contextvars
import os
import re
import time

import people
from backend_errors import QDRANT_MISSING_POINT, qdrant_error_answer


def team_mode(env) -> bool:
    """As loadTeamSettings of the server: a person or a value that cannot be used turns it on.
    BPM_PERSON never says who is looking: nobody proved it to this page."""
    mode = (env.get("BPM_TEAM") or "").strip().lower()
    return mode not in ("", "off") or bool((env.get("BPM_PERSON") or "").strip())


TEAM = team_mode(os.environ)
OWNERS, UNREADABLE = "owners", "unreadable"
# What `look` found for the request being answered.
_found: contextvars.ContextVar[str | None] = contextvars.ContextVar("team_found", default=None)
LIST = "the list of collections"
_unread: contextvars.ContextVar[str] = contextvars.ContextVar("team_unread", default=LIST)  # what did not answer
RETRY_AFTER, SHORT = 0.2, 2.0  # seconds; what took longer to fail is not asked again


# Whether a record with an owner was seen since the start: then a person can sign in, also without the setting.
seen = False


def signs_in() -> bool:
    """Whether a person can sign in with a key of their own."""
    return TEAM or seen


def on() -> bool:
    """Whether this request is answered under the rule."""
    return TEAM or _found.get() is not None or people.viewer() is not None


def known() -> bool:
    """Whether several people use the store, as opposed to a store that could not be read."""
    return TEAM or _found.get() == OWNERS or people.viewer() is not None


def audience() -> str | None:
    """Whom an answer of this request may be kept for; None: for nobody, the store could not say who uses it."""
    return "team" if known() else None if on() else "one person"


def cache(name: str, shared: dict) -> dict:
    """Where an answer of this request is kept: a person's with their session, any other in `shared`."""
    viewer = people.viewer()
    return shared if viewer is None else viewer.caches.setdefault(name, {"data": None, "key": None, "ts": 0.0})


async def look(send) -> None:
    """Ask the store, for this request, whether a record has an owner. Nothing is kept: the next request asks again."""
    global seen
    if TEAM or people.viewer() is not None:
        return
    try:
        _found.set(OWNERS if await has_owners(send) else None)
        seen = seen or _found.get() == OWNERS
    except Exception as err:  # noqa: BLE001 - whatever went wrong, nobody has said that one person uses the store
        _found.set(UNREADABLE)
        _unread.set(err.what if isinstance(err, Unread) else LIST)


# Where Postgres names the owner of a row (packages/mcp-server/db/init/011_session_owner.sql).
ROW_OWNERS = (("memory.session_transcripts", "payload->>'owner'"), ("memory.session_concepts", "owner"),
              ("memory.episodes", "payload->>'owner'"), ("memory.memories_cold", "payload->>'owner'"))
ROWS_AGAIN, ROWS_WAIT = 60.0, 2.0  # seconds: for the pages that show no rows
_rows = {"owned": False, "asked": None}
_rows_unread: contextvars.ContextVar[bool] = contextvars.ContextVar("team_rows_unread", default=False)


def rows_hidden() -> bool:
    """Whether this request gets no rows of Postgres: under the rule, or because it is not known whether they have owners."""
    return on() or _rows_unread.get()


async def rows_have_owners(pool) -> bool:
    async with pool.acquire() as conn:
        for table, owner in ROW_OWNERS:
            try:
                if await conn.fetchval(f"SELECT EXISTS (SELECT 1 FROM {table} WHERE {owner} IS NOT NULL)") is True:  # nosec B608 - constants
                    return True
            except Exception as err:  # noqa: BLE001
                if getattr(err, "sqlstate", None) not in ("42P01", "42703"):  # no such table or column: it names no owner
                    raise
    return False


async def look_at_rows(pool, shows_rows: bool) -> None:
    """After `look`: the same question to Postgres, whose rows can be the first with an owner. `await pool()` gives the
    connections or None. A request that shows rows always asks, and shows none without an answer. The others go by an
    owner that was seen, and ask at most once in ROWS_AGAIN seconds: a table without an owner is read to its end for it."""
    global seen
    if on():
        return
    if not shows_rows and not _rows["owned"]:
        if _rows["asked"] is not None and time.monotonic() - _rows["asked"] < ROWS_AGAIN:
            return
        _rows["asked"] = time.monotonic()
    if shows_rows or not _rows["owned"]:
        try:
            connections = await pool()
            if connections is None:
                raise Unread("Postgres")
            _rows["owned"] = await asyncio.wait_for(rows_have_owners(connections), None if shows_rows else ROWS_WAIT)
        except Exception:  # noqa: BLE001 - whatever went wrong, nobody has said that the rows have no owner
            _rows_unread.set(True)
    if _rows["owned"]:
        _found.set(OWNERS)
        seen = True


class Unread(Exception):
    """This part of the store did not answer the question about owners."""

    def __init__(self, what: str):
        super().__init__(what)
        self.what = what


async def has_owners(send) -> bool:
    async def ask(what: str, method: str, path: str, body, read):
        """The answer, after one more try when the first fails at once: a collection that is being made, or a short error."""
        started = time.monotonic()
        for last in (False, True):
            try:
                return read(await send(method, path, body))
            except Exception as err:  # noqa: BLE001
                if last or time.monotonic() - started > SHORT:
                    raise Unread(what) from err
                await asyncio.sleep(RETRY_AFTER)

    async def one(name: str) -> bool:
        def read(answer) -> bool:
            if answer.get("http_status") == 404:  # deleted since the list was made: it holds nothing
                return False
            return len(answer["result"]["points"]) > 0
        return await ask(f"collection {name}", "POST", f"/collections/{name}/points/scroll", {
            "limit": 1, "with_payload": ["owner"], "with_vector": False, "filter": {"must_not": [{"is_empty": {"key": "owner"}}]}}, read)

    names = await ask(LIST, "GET", "/collections", None, lambda answer: [c["name"] for c in answer["result"]["collections"]])
    answers = await asyncio.gather(*(one(n) for n in names), return_exceptions=True)
    if any(a is True for a in answers):
        return True
    for a in answers:
        if isinstance(a, BaseException):
            raise a
    return False


class Refused(Exception):
    """A request that the rule does not allow in team mode."""


_NO_PERSON = ("Forbidden: in team mode the dashboard changes no memory, because it does not know which person is signed in. "
              "Sign in with your own key.")
_NO_OWNER = "These rows do not say whose they are, so nobody can see them here in team mode. The operator can read them in the database."
NO_TRANSCRIPTS = "Past sessions are not shown in team mode, because their rows do not say whose they are."


def not_read() -> str:
    """The refusal while the store did not say who uses it. It names what did not answer."""
    return f"Refused: {_unread.get()} in the store could not be read, so it is not known whether several people use it. Nothing was changed. Try again."


# None: allowed; what it reads goes through guarded() and guard_pool(). A text: refused, and why.
ROUTES: dict[tuple[str, str], str | None] = {
    **{("GET", p): None for p in (
        "/health", "/openapi.json", "/login", "/logout", "/", "/memories", "/search", "/graph", "/decisions", "/analytics", "/tiers", "/knowledge",
        "/governance", "/sessions", "/explorer", "/system", "/api/stats", "/api/memories", "/api/recent", "/api/graph-data",
        "/api/projects", "/api/tags", "/api/decisions", "/api/audit", "/api/unfinished-deletes", "/api/collections",
        "/api/collection/{name}", "/api/tiers", "/api/knowledge", "/api/governance", "/api/sessions")},
    ("*", "/static"): None,
    ("POST", "/login"): None,
    ("POST", "/login/key"): None,
    ("POST", "/api/search"): None,
    ("PUT", "/api/memories/{memory_id}"): _NO_PERSON,
    ("DELETE", "/api/memories/{memory_id}"): _NO_PERSON,
    ("POST", "/api/memories/{memory_id}/confirm"): _NO_PERSON,
    ("POST", "/api/memories/{memory_id}/release"): _NO_PERSON,
    ("POST", "/api/memories/{memory_id}/share"): _NO_PERSON,
    ("POST", "/api/memories/{memory_id}/take-back"): _NO_PERSON,
    ("POST", "/api/rights"): _NO_PERSON,
    ("GET", "/api/my-sessions"): _NO_PERSON,
    ("POST", "/api/my-sessions"): _NO_PERSON,
    ("GET", "/api/my-sessions/{session_id}"): _NO_PERSON,
    ("POST", "/logout/everywhere"): _NO_PERSON,
    ("GET", "/api/pg2/tables"): _NO_OWNER,
    ("GET", "/api/pg2/table/{schema}/{table}"): _NO_OWNER,
}


# These are there for a person only; where one person uses the store they do not exist.
ONLY_IN_TEAM_MODE = frozenset({"/login/key", "/logout/everywhere", "/api/rights", "/api/my-sessions", "/api/my-sessions/{session_id}",
                               "/api/memories/{memory_id}/share", "/api/memories/{memory_id}/take-back"})


def refusal(method: str, route: str) -> str | None:
    """Why this route is refused in team mode, or None."""
    for key in ((method, route), ("*", route)):
        if key in ROUTES:
            why = ROUTES[key]
            return None if why is _NO_PERSON and people.viewer() is not None else why
    return "Forbidden: this page has no team memory rule."


def can_see(payload) -> bool:
    if not isinstance(payload, dict):
        return not on()
    if payload.get("owner") is None:
        return not on()
    project = payload.get("project")
    return payload.get("visibility") == "project" and isinstance(project, str) and project != ""


def sharing(payload) -> dict:
    """{"sharing": whose this memory is and who sees it}, in team mode."""
    if not known():
        return {}
    p, viewer = payload if isinstance(payload, dict) else {}, people.viewer()
    owner, project = p.get("owner"), p.get("project")
    if owner is None:  # the memory server shows it to the one the operator named only (BPM_UNOWNED_OWNER)
        return {"sharing": {"text": "Yours (from before team mode)", "mine": viewer is not None, "shared": False}}
    mine = viewer is not None and owner == viewer.person
    if p.get("visibility") != "project" or not isinstance(project, str) or not project:
        return {"sharing": {"text": "Private: only you", "mine": mine, "shared": False}}
    return {"sharing": {"text": f"Shared by {'you' if mine else owner} with {'everybody' if project == 'global' else project}", "mine": mine, "shared": True}}


# can_see as a Qdrant filter.
FILTER = {
    "must": [{"key": "visibility", "match": {"value": "project"}}],
    # is_empty does not hold for an empty text.
    "must_not": [{"is_empty": {"key": "project"}}, {"key": "project", "match": {"value": ""}}, {"is_empty": {"key": "owner"}}],
}
_FIELDS = ("owner", "visibility", "project")
_OPERATION = re.compile(r"/collections/[^/]+(?:/(.*))?")


def _with_fields(selector):
    """The payload selector with the fields the rule needs, and what takes them out again."""
    if selector is True:
        return True, lambda p: p
    if isinstance(selector, list):
        return [*selector, *(f for f in _FIELDS if f not in selector)], lambda p: {
            **{k: v for k, v in p.items() if k != "payload"},
            "payload": {k: v for k, v in (p.get("payload") or {}).items() if k in selector}}
    if selector is False or selector is None:
        return list(_FIELDS), lambda p: {k: v for k, v in p.items() if k != "payload"}
    raise Refused("this payload selector has no team memory rule")


async def guarded(method: str, path: str, body: dict | None, send) -> dict:
    """Send one Qdrant request under the rule. `send(method, path, body)` makes it."""
    m = _OPERATION.fullmatch(path.partition("?")[0])
    op = f"{method} {m[1] or ''}" if m else ""
    b = body or {}

    if op in ("POST points/scroll", "POST points/search", "POST points"):
        # Without with_payload a search returns none; a scroll and a read by id return it.
        wanted = b.get("with_payload", op != "POST points/search")
        selector, strip = _with_fields(wanted)
        request = b if selector is wanted else {**b, "with_payload": selector}
        if on() and op != "POST points":
            request = {**request, "filter": {"must": [b["filter"], FILTER]} if b.get("filter") else FILTER}
        answer = await send(method, path, request)
        result = answer.get("result")
        points = result.get("points") if op == "POST points/scroll" and isinstance(result, dict) else result
        if not isinstance(points, list):
            return answer
        shown = [strip(p) for p in points if can_see(p.get("payload") or {})]
        return {**answer, "result": {**result, "points": shown} if op == "POST points/scroll" else shown}
    if method == "GET" and m and re.fullmatch(r"points/[^/]+", m[1] or ""):
        answer = await send(method, path, body)
        found = answer.get("result")
        if isinstance(found, dict) and not can_see(found.get("payload") or {}):
            return qdrant_error_answer(404, {"status": {"error": QDRANT_MISSING_POINT}})
        return answer
    if not on() or (method == "GET" and path == "/collections"):
        return await send(method, path, body)
    if op == "POST points/count":
        return await send(method, path, {**b, "filter": {"must": [b["filter"], FILTER]} if b.get("filter") else FILTER})
    if op == "GET ":  # the store's own numbers cover everybody's records
        answer = await send(method, path, body)
        result = answer.get("result")
        return {**answer, "result": {k: result[k] for k in ("status", "config") if k in result}} if isinstance(result, dict) else answer
    raise Refused("this store request has no team memory rule")


# What a reachability check asks. No row and no number of anybody's records.
_POSTGRES_ALLOWED = frozenset({"SELECT 1", "SELECT count(*) FROM audit.memory_health"})


class _Connection:
    def __init__(self, conn):
        self._conn = conn

    async def fetchval(self, sql, *args):
        if sql not in _POSTGRES_ALLOWED:
            raise Refused("database rows have no owner")
        return await self._conn.fetchval(sql, *args)

    async def _refuse(self, *args, **kwargs):
        raise Refused("database rows have no owner")

    fetch = fetchrow = fetchmany = execute = _refuse


class _Acquire:
    def __init__(self, inner):
        self._inner = inner

    async def __aenter__(self):
        return _Connection(await self._inner.__aenter__())

    async def __aexit__(self, *exc):
        return await self._inner.__aexit__(*exc)


class _Pool:
    def __init__(self, pool):
        self._pool = pool

    def acquire(self):
        return _Acquire(self._pool.acquire())


def guard_pool(pool):
    return _Pool(pool) if on() and pool is not None else pool
