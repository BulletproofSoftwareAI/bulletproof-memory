"""The ONE place an error from a store is turned into text (the dashboard's half).

A remote that received a credential can send it back in its own text: a Qdrant error
body, a PostgreSQL ErrorResponse after it asked for the password in cleartext (asyncpg
puts the server's message in the exception). So text that reaches a log line or an HTTP
response is built from a fixed vocabulary only: the operation and transport (string
literals at the call site), an HTTP status, a SQLSTATE, an errno code, ``timeout``, or
the exception's class name (code-defined, never server-supplied). Same rule as
packages/mcp-server/src/backend-error.ts.
"""
from __future__ import annotations

import errno as _errno
import re

_SQLSTATE = re.compile(r"^[0-9A-Z]{5}$")
_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")

# Qdrant's own "not found" answers that callers branch on, matched by prefix and then
# replaced by these fixed texts: the rest of the server's text is never kept.
QDRANT_MISSING_COLLECTION = "Not found: Collection"
QDRANT_MISSING_POINT = "Not found: Point"


def failure_class(exc: object) -> str:
    """HTTP n | SQLSTATE x | an errno name | timeout | the exception's class name | error."""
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
