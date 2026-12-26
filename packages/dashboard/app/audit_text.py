"""What the audit log keeps of a text: a fingerprint, never the words (packages/mcp-server/src/audit-text.ts).

Ids, times, counts, digests and the program's own labels stay as they are. Every other string becomes
``hmac-sha256:<64 hex digits>``, made with BPM_AUDIT_KEY (or BPM_AUDIT_KEY_FILE), the key of the MCP server. Without a
configured key the process makes its own at the start: then the fingerprints match only inside that run.
"""
import hashlib
import hmac
import json
import re
import secrets

import secret_files

# On an entry that was written, or cleaned, without memory text (erasure.ts CONTENT_FREE).
CONTENT_FREE = "content_free"
# A text that is a digest already: of an erasure, or a fingerprint. It holds no words (erasure.ts IS_DIGEST).
_IS_DIGEST_RE = re.compile(r"(?:hmac-)?sha256:[0-9a-f]{64}")
# A kept value looks like a label, id, time or digest, never like prose (audit-text.ts VOCABULARY_VALUE).
_LABEL_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:+\-]{0,127}")
# The labels the dashboard writes itself, and the metadata fields of a memory that an edit can change.
_LABEL_KEYS = frozenset((
    "outcome", "collection", "project", "type", "memory_type", "status", "sensitivity", "tier", "provenance_status",
    "requested_provenance_status", "memory_id", "content_sha256",
))
_own_key = secrets.token_bytes(32)


def _key() -> bytes:
    return (secret_files.value("BPM_AUDIT_KEY") or "").strip().encode() or _own_key


def all_digests(v) -> bool:
    """A digest, or a list of nothing but digests."""
    if isinstance(v, str):
        return _IS_DIGEST_RE.fullmatch(v) is not None
    return isinstance(v, list) and all(all_digests(e) for e in v)


def fingerprint(text: str) -> str:
    if all_digests(text):
        return text
    return "hmac-sha256:" + hmac.new(_key(), text.encode("utf-8", "surrogatepass"), hashlib.sha256).hexdigest()


_HEX_RE = re.compile(r"[0-9a-f]{64}")


def _keyed(digest: str) -> str:
    """The key put over a plain digest of a text (audit-text.ts fingerprintOfDigest)."""
    return "hmac-sha256:" + hmac.new(_key(), f"sha256:{digest}".encode(), hashlib.sha256).hexdigest()


def content_free(v, key: str | None = None, depth: int = 0):
    """v with every text as its fingerprint; under a label key a value in the form of a label, an id or a time stays."""
    if depth > 16:
        return None
    if isinstance(v, str):
        if key is not None and key.endswith("content_sha256") and _HEX_RE.fullmatch(v):
            return _keyed(v)
        label = key is not None and (key in _LABEL_KEYS or key.endswith(("_at", "_date")))
        return v if v == "" or (label and _LABEL_RE.fullmatch(v)) else fingerprint(v)
    if isinstance(v, list):
        return [content_free(e, key, depth + 1) for e in v]
    if isinstance(v, dict):
        # In a change the name of the changed field says what from and to are.
        return {k: content_free(x, key if k in ("from", "to") else k, depth + 1) for k, x in v.items()}
    return v


def audit_details(details: dict) -> dict:
    """The details of an audit entry as the log keeps them."""
    return json.loads(json.dumps(content_free(details), default=str))
