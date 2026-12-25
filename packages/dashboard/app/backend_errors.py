"""The ONE place an error from a store is turned into text (the dashboard's half).

A remote that received a credential can send it back in its own text: a Qdrant error
body, a PostgreSQL ErrorResponse after it asked for the password in cleartext (asyncpg
puts the server's message in the exception). So text that reaches a log line or an HTTP
response is built from a fixed vocabulary only: the operation and transport (string
literals at the call site), an HTTP status, a SQLSTATE, an errno code, ``timeout``, or
the exception's class name (code-defined, never server-supplied). Same rule as
packages/mcp-server/src/backend-error.ts.

A successful answer is the store's text as well. Its typed fields are checked against the
operation's shape, and an answer that carries a credential this process holds as DATA (a
payload string, a row's cell) is refused whole: ``credential in answer``.
"""
from __future__ import annotations

import base64
import decimal
import errno as _errno
import json
import re
from urllib.parse import quote

import secret_files

_SQLSTATE = re.compile(r"^[0-9A-Z]{5}$")
_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")

# Qdrant's own "not found" answers that callers branch on, matched by prefix and then
# replaced by these fixed texts: the rest of the server's text is never kept.
QDRANT_MISSING_COLLECTION = "Not found: Collection"
QDRANT_MISSING_POINT = "Not found: Point"

# The failure class of a well-formed answer that carries a held credential.
CREDENTIAL_IN_ANSWER = "credential in answer"


class CredentialInAnswer(Exception):
    """Rows that carry a held credential (refuse_credential_rows). Its text is the fixed
    class; nothing of the rows is kept."""

    def __init__(self) -> None:
        super().__init__(CREDENTIAL_IN_ANSWER)


def failure_class(exc: object) -> str:
    """HTTP n | SQLSTATE x | an errno name | timeout | credential in answer | the
    exception's class name | error."""
    if isinstance(exc, CredentialInAnswer):
        return CREDENTIAL_IN_ANSWER
    status = getattr(getattr(exc, "response", None), "status_code", None)
    if isinstance(status, int) and 100 <= status <= 599:
        return f"HTTP {status}"
    sqlstate = getattr(exc, "sqlstate", None)
    if isinstance(sqlstate, str) and _SQLSTATE.match(sqlstate):
        return f"SQLSTATE {sqlstate}"
    if isinstance(exc, TimeoutError) or type(exc).__name__ in ("TimeoutException", "ReadTimeout", "ConnectTimeout", "PoolTimeout", "WriteTimeout"):
        return "timeout"
    if isinstance(exc, OSError) and isinstance(exc.errno, int) and exc.errno in _errno.errorcode:
        return _errno.errorcode[exc.errno]
    cause = getattr(exc, "__cause__", None) or getattr(exc, "__context__", None)
    if isinstance(cause, OSError) and isinstance(cause.errno, int) and cause.errno in _errno.errorcode:
        return _errno.errorcode[cause.errno]
    name = type(exc).__name__
    if isinstance(exc, BaseException) and _NAME.match(name) and name not in ("Exception", "BaseException"):
        return name
    return "error"


def safe_backend_error(exc: object, transport: str | None = None, operation: str | None = None) -> str:
    """One fixed-vocabulary line for a remote failure; never the exception's message."""
    cls = failure_class(exc)
    if transport is None:
        return cls
    return f"{transport}{' ' + operation if operation else ''} failed ({cls})"


# --------------------------------------------------------------------------- a credential as data
# A shape check cannot stop this: a memory's content and a row's text cell are strings of
# the right type, and a store that was sent a credential can put it there. So one more
# rule sits at every place a successful answer leaves a store (main.py: _qdrant_answer,
# and the connection class of both PostgreSQL pools): an answer that contains a credential
# this process holds is refused WHOLE. Nothing of it is returned, logged or quoted.
#
# "Holds" is every credential of secret_files.py (from the environment or a file, read
# live) plus any value registered with hold_credential (the random session key). Every
# held credential is looked for in every answer, whichever store it was sent to: Qdrant
# must not hand back the PostgreSQL password either.
#
# A credential is looked for raw (any letter case), URL-encoded (percent form, and `+` for
# a space), as hexadecimal, as the text of a JSON string, and as base64 or base64url at any
# byte alignment inside a longer value. Values are compared after parsing, so `\u` escapes
# in a body make no difference. NOT covered, by design: a credential shorter than 8
# characters (it would match ordinary text), one split across fields, and any other
# transformation (reversed, compressed, encrypted, encoded twice). Same rule and the same
# needles as packages/mcp-server/src/backend-error.ts (echoesCredential).

# Credentials shorter than this are not looked for: they would match ordinary text.
MIN_ECHO_CREDENTIAL_LENGTH = 8
# Nesting deeper than this is refused unread: no answer the stores give is that deep.
MAX_ANSWER_DEPTH = 64

QDRANT_WITHHELD = "Qdrant answer withheld (credential in answer)"

_registered: set[str] = set()
# credential -> (forms compared against the lower-cased text, forms compared as they are)
_needle_cache: dict[str, tuple[tuple[str, ...], tuple[str, ...]]] = {}


def hold_credential(value: object) -> None:
    """Add a credential that is not one of secret_files.py's settings to the held set.
    Idempotent; ignores anything that is not a string of at least
    MIN_ECHO_CREDENTIAL_LENGTH characters."""
    if isinstance(value, str) and len(value) >= MIN_ECHO_CREDENTIAL_LENGTH:
        _registered.add(value)


def release_credential(value: object) -> None:
    """Take back what hold_credential added: a credential this process does not hold any more."""
    _registered.discard(value)
    _needle_cache.pop(value, None)


def _needles_of(credential: str) -> tuple[tuple[str, ...], tuple[str, ...]]:
    cached = _needle_cache.get(credential)
    if cached is not None:
        return cached
    # surrogatepass: a value the environment held as undecodable bytes must not raise here.
    raw = credential.encode("utf-8", "surrogatepass")
    percent = quote(raw, safe="!~*'()")  # what encodeURIComponent leaves unescaped
    strict = quote(raw, safe="")
    folded = {form.lower() for form in (
        credential,
        percent,
        strict,
        percent.replace("%20", "+"),
        strict.replace("%20", "+"),
        raw.hex(),
        json.dumps(credential, ensure_ascii=False)[1:-1],
        json.dumps(credential)[1:-1],  # this side's default: non-ASCII as \uXXXX
    )}
    exact: set[str] = set()
    for offset in range(3):
        # The characters of the base64 text that depend on the credential's bytes alone,
        # when it starts `offset` bytes into a 3-byte group of a longer value.
        encoded = base64.b64encode(b"\0" * offset + raw).decode("ascii")
        core = encoded[-(-(offset * 8) // 6):((offset + len(raw)) * 8) // 6]
        if len(core) < MIN_ECHO_CREDENTIAL_LENGTH:
            continue
        exact.add(core)
        exact.add(core.replace("+", "-").replace("/", "_"))
    needles = (tuple(folded), tuple(exact))
    _needle_cache[credential] = needles
    return needles


def _held_needles(sent) -> list:
    held = set(_registered)
    held.update(secret_files.held_secret_values())
    held.update(v for v in sent if isinstance(v, str))
    return [_needles_of(c) for c in held if len(c) >= MIN_ECHO_CREDENTIAL_LENGTH]


def _text_echoes(text: str, needles: list) -> bool:
    if len(text) < MIN_ECHO_CREDENTIAL_LENGTH:
        return False
    low = text.lower()
    return any(any(f in low for f in folded) or any(e in text for e in exact) for folded, exact in needles)


def _json_cell_echoes(text: str, needles: list, depth: int) -> bool:
    # asyncpg hands a json column over as its text, unparsed. Without a backslash every
    # string in it stands in the text as it is (already compared); with one, a `\u` escape
    # can spell the credential, so the parsed value is compared too.
    if "\\" not in text or text.lstrip()[:1] not in ("{", "[", '"'):
        return False
    try:
        parsed = json.loads(text)
    except ValueError:
        return False  # not JSON: plain text, compared above
    except RecursionError:
        return True  # nested past what the parser reads: refused unread, like any depth over the limit
    return _value_echoes(parsed, needles, depth + 1, False)


def _value_echoes(value, needles: list, depth: int, cells: bool) -> bool:
    if isinstance(value, str):
        return _text_echoes(value, needles) or (cells and _json_cell_echoes(value, needles, depth))
    if value is None or isinstance(value, bool):
        return False
    if isinstance(value, (int, float, decimal.Decimal)):
        # A credential that is all digits can come back as a number (a score, a count): a
        # number is compared as the digits it is written with.
        return _text_echoes(str(value), needles)
    if depth > MAX_ANSWER_DEPTH:
        return True
    if isinstance(value, (bytes, bytearray, memoryview)):
        raw = bytes(value)
        return (_value_echoes(raw.decode("utf-8", "replace"), needles, depth, cells)
                or _text_echoes(raw.decode("latin-1"), needles))
    items = getattr(value, "items", None)
    if callable(items):  # a dict, or an asyncpg Record (not a dict): keys are read too
        return any(_value_echoes(k, needles, depth + 1, False) or _value_echoes(v, needles, depth + 1, cells)
                   for k, v in items())
    if isinstance(value, (list, tuple, set, frozenset)):
        return any(_value_echoes(v, needles, depth + 1, cells) for v in value)
    return False  # a date, a number type, a UUID: not text a credential is carried in


def echoes_credential(value, sent=()) -> bool:
    """True when `value` (a parsed answer: any nesting of dicts, lists, strings and bytes)
    contains a credential this process holds, or one of `sent` (the credentials that went
    out with this request), raw or in one of the covered encodings. Dict keys are read too."""
    needles = _held_needles(sent)
    return bool(needles) and _value_echoes(value, needles, 0, False)


def body_text_echoes_credential(text: object, sent=()) -> bool:
    """The same question of a body's own text, before parsing. Asked as well as
    echoes_credential, not instead of it: the text holds what parsing changes (a number of
    more digits than a float keeps), the parsed value holds what the text hides (`\\u`
    escapes)."""
    if not isinstance(text, str):
        return False
    needles = _held_needles(sent)
    return bool(needles) and _text_echoes(text, needles)


def refuse_credential_rows(result):
    """`result` (what an asyncpg fetch, fetchrow, fetchval or execute returned) as it is,
    or CredentialInAnswer when it carries a held credential. Rows are stored data, and a
    server that was sent the password can answer with it in a cell."""
    needles = _held_needles(())
    if needles and _value_echoes(result, needles, 0, True):
        raise CredentialInAnswer()
    return result


# --------------------------------------------------------------------------- 2xx answers
# A SUCCESSFUL body is text from the store too: a body that is not JSON, or JSON whose
# typed fields (a point id, a score, a count, the collection list, the next-page offset)
# are not what the operation answers, is refused whole. Nothing of it is kept. A point's
# payload is stored data and is returned as data; only its container type is checked.
# Same shapes as packages/mcp-server/src/backend-error.ts (qdrantAnswerOk).

QDRANT_MALFORMED = "Qdrant answered a malformed body"

_UUID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
_COLLECTION_STATUSES = {"green", "yellow", "grey", "red"}
_UPDATE_STATUSES = {"acknowledged", "completed", "wait_timeout"}
_ENVELOPE_STATUSES = {"ok", "accepted", "acknowledged"}


def _is_count(v) -> bool:
    return isinstance(v, int) and not isinstance(v, bool) and v >= 0


def _is_opt_count(v) -> bool:
    return v is None or _is_count(v)


def _is_number(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _is_numbers(v) -> bool:
    return isinstance(v, list) and all(_is_number(n) for n in v)


def is_qdrant_point_id(v) -> bool:
    """A Qdrant point id: a UUID or an unsigned integer."""
    return (isinstance(v, str) and bool(_UUID.match(v))) or _is_count(v)


def _is_vector(v) -> bool:
    if v is None or _is_numbers(v):
        return True
    return isinstance(v, dict) and all(
        _is_numbers(x) or (isinstance(x, list) and all(_is_numbers(y) for y in x))
        or (isinstance(x, dict) and _is_numbers(x.get("indices")) and _is_numbers(x.get("values")))
        for x in v.values()
    )


def _is_point(p, scored: bool) -> bool:
    if not isinstance(p, dict):
        return False
    if "id" in p and not is_qdrant_point_id(p["id"]):
        return False
    if not (p.get("payload") is None or isinstance(p.get("payload"), dict)):
        return False
    if not _is_vector(p.get("vector")):
        return False
    score = p.get("score")
    if scored and not (_is_number(score) and score == score and abs(score) != float("inf")):
        return False
    if not scored and not (score is None or _is_number(score)):
        return False
    return p.get("version") is None or _is_count(p.get("version"))


def _is_operation(r) -> bool:
    return (isinstance(r, dict) and _is_opt_count(r.get("operation_id"))
            and (r.get("status") is None or r.get("status") in _UPDATE_STATUSES))


def _result_ok(method: str, segs: list, r) -> bool:
    if not segs or segs[0] != "collections":
        return True  # not an endpoint the dashboard calls: envelope only
    m = method.upper()
    if len(segs) == 1:
        cols = r.get("collections") if isinstance(r, dict) else None
        return isinstance(cols, list) and all(isinstance(c, dict) and isinstance(c.get("name"), str) for c in cols)
    if len(segs) == 2:
        if m != "GET":
            return isinstance(r, bool)
        return (isinstance(r, dict)
                and all(_is_opt_count(r.get(k)) for k in ("points_count", "vectors_count", "indexed_vectors_count", "segments_count"))
                and (r.get("status") is None or r.get("status") in _COLLECTION_STATUSES)
                and (r.get("config") is None or isinstance(r.get("config"), dict))
                and (r.get("payload_schema") is None or isinstance(r.get("payload_schema"), dict)))
    if segs[2] == "index":
        return _is_operation(r)
    if segs[2] != "points":
        return True
    if len(segs) == 3:
        if m == "POST":  # retrieve by ids
            return isinstance(r, list) and all(_is_point(p, False) for p in r)
        return _is_operation(r)  # upsert
    op = segs[3]
    if len(segs) == 4:
        if op in ("search", "recommend", "discover"):
            return isinstance(r, list) and all(_is_point(p, True) for p in r)
        if op == "scroll":
            return (isinstance(r, dict) and isinstance(r.get("points"), list)
                    and all(_is_point(p, False) for p in r["points"])
                    and (r.get("next_page_offset") is None or is_qdrant_point_id(r.get("next_page_offset"))))
        if op == "query":
            return isinstance(r, dict) and isinstance(r.get("points"), list) and all(_is_point(p, False) for p in r["points"])
        if op == "count":
            return isinstance(r, dict) and _is_count(r.get("count"))
        if op in ("delete", "payload", "vectors"):
            return _is_operation(r)
        # GET /collections/{c}/points/{id}: the point, or null when absent.
        return (r is None or _is_point(r, False)) if m == "GET" else _is_operation(r)
    if op in ("payload", "vectors"):
        return _is_operation(r)
    return isinstance(r, list)


def qdrant_answer_ok(method: str, path: str, body) -> bool:
    """True when `body` is a well-formed 2xx answer of Qdrant to `method path`."""
    if not isinstance(body, dict):
        return False
    if not (body.get("status") is None or body.get("status") in _ENVELOPE_STATUSES):
        return False
    if not (body.get("time") is None or _is_number(body.get("time"))):
        return False
    if "result" not in body:
        return True  # callers default an absent result
    segs = [s for s in path.split("?", 1)[0].split("#", 1)[0].split("/") if s]
    try:
        return _result_ok(method, segs, body["result"]) is True
    except Exception:  # noqa: BLE001 - a checker that fails refuses the answer
        return False


def qdrant_malformed_answer(status: int) -> dict:
    """The dict qdrant_request returns for a 2xx answer it cannot use: no "result", so
    every caller sees an error; nothing of the body."""
    return {"status": {"error": QDRANT_MALFORMED}, "http_status": status}


def qdrant_credential_answer(status: int) -> dict:
    """The dict qdrant_request returns for a well-formed 2xx answer that carries a held
    credential: no "result", so every caller sees an error; nothing of the body."""
    return {"status": {"error": QDRANT_WITHHELD}, "http_status": status}


def qdrant_error_answer(status: int, body: object) -> dict:
    """The dict qdrant_request returns for a non-2xx answer: the status and, for the two
    "not found" answers callers branch on, a fixed text. Nothing else of the body."""
    text = ""
    if isinstance(body, dict):
        err = body.get("status")
        text = err.get("error", "") if isinstance(err, dict) else ""
    if isinstance(text, str) and text.startswith(QDRANT_MISSING_COLLECTION):
        message = QDRANT_MISSING_COLLECTION
    elif isinstance(text, str) and text.startswith(QDRANT_MISSING_POINT):
        message = QDRANT_MISSING_POINT
    else:
        message = f"Qdrant answered HTTP {status}"
    return {"status": {"error": message}, "http_status": status}
