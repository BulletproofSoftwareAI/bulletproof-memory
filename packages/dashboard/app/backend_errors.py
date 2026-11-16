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
