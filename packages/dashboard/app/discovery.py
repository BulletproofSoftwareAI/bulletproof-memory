"""Runtime discovery of live Qdrant collections and Postgres tables.

This module replaces the previously-hardcoded `collections:` list in config.yaml.
The dashboard now lists whatever Qdrant and memory Postgres actually hold,
so new collections/tables appear automatically and the UI never silently drifts.
"""
import re

_IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def _titleize(name: str) -> str:
    return name.replace("_", " ").title()


def categorize(name: str, cat_map: dict) -> tuple[str, str]:
    """Map a collection/table name to (group, human_label).

    cat_map = {"groups": {group: [names]}, "prefixes": {prefix: group},
               "labels": {name: label}}. Unknown names fall into "other"
    so newly-created collections still render somewhere.
    """
    cat_map = cat_map or {}
    label = (cat_map.get("labels") or {}).get(name) or _titleize(name)
    for group, names in (cat_map.get("groups") or {}).items():
        if name in names:
            return group, label
    for prefix, group in (cat_map.get("prefixes") or {}).items():
        if name.startswith(prefix):
            return group, label
    return "other", label


def validate_pg_identifier(name: str) -> bool:
    """True only for a safe, unquoted SQL identifier (schema/table name)."""
    return bool(name) and len(name) <= 63 and bool(_IDENT_RE.match(name))


def answered_count(res) -> int | None:
    """The count in Qdrant's answer to POST /points/count, or None when the answer holds
    no integer count (an error, a refusal, a malformed answer): unknown, never 0."""
    result = res.get("result") if isinstance(res, dict) else None
    count = result.get("count") if isinstance(result, dict) else None
    if not isinstance(count, int) or isinstance(count, bool):
        return None
    return count


def is_collection_listing(res) -> bool:
    """True when ``res`` is Qdrant's answer listing its collections (``result.collections``
    a list), even an empty one. False for an error, a refusal or a malformed answer: then
    nothing is known about which collections exist."""
    if not isinstance(res, dict):
        return False
    result = res.get("result")
    return isinstance(result, dict) and isinstance(result.get("collections"), list)


# Collections only the server's and this page's own code may read: no list shows them and no request may name them.
# The MCP server has the same list (open-delete.ts INTERNAL_COLLECTIONS).
INTERNAL_COLLECTIONS = ("memory_quarantine", "open_deletes", "earlier_wordings")


async def list_collections(qreq, cat_map: dict, listing: dict | None = None) -> list[dict]:
    """List live Qdrant collections with counts, vector size, and category.

    qreq: async callable(method, path, body=None) -> dict  (main.qdrant_request)
    listing: the answer of GET /collections when the caller already asked for it.
    Returns dicts sorted by (group, -count). A collection whose count could not be read
    has count -1.
    """
    res = listing if listing is not None else await qreq("GET", "/collections")
    cols = (res.get("result", {}) or {}).get("collections", []) or []
    out = []
    for c in cols:
        name = c.get("name")
        if not name or name in INTERNAL_COLLECTIONS:
            continue
        try:
            cr = await qreq("POST", f"/collections/{name}/points/count", {"exact": True})
            count = answered_count(cr)
            if count is None:
                count = -1  # an error, refused or malformed answer: not known, not empty
        except Exception:
            count = -1
        vsize = None
        try:
            info = await qreq("GET", f"/collections/{name}")
            vparams = (
                info.get("result", {}).get("config", {})
                .get("params", {}).get("vectors", {})
            )
            if isinstance(vparams, dict):
                # single-vector: {"size": N, ...}; named-vectors: {name: {"size": N}}
                vsize = vparams.get("size")
                if vsize is None:
                    for v in vparams.values():
                        if isinstance(v, dict) and "size" in v:
                            vsize = v["size"]
                            break
        except Exception:
            vsize = None
        group, label = categorize(name, cat_map)
        out.append({
            "name": name, "count": count, "vector_size": vsize,
            "group": group, "label": label,
        })
    out.sort(key=lambda x: (x["group"], -(x["count"] if x["count"] >= 0 else 0)))
    return out


async def list_pg_tables(pool) -> list[dict]:
    """List tables (with row estimates) in a Postgres pool, or [] if no pool."""
    if pool is None:
        return []
    q = """
        SELECT n.nspname AS schema, c.relname AS tbl, c.reltuples::bigint AS rows
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind = 'r'
          AND n.nspname NOT IN ('pg_catalog','information_schema','pg_toast')
        ORDER BY n.nspname, c.relname
    """
    async with pool.acquire() as conn:
        rows = await conn.fetch(q)
    return [
        {"schema": r["schema"], "table": r["tbl"], "rows": int(r["rows"])}
        for r in rows
    ]


async def pg_table_exists(pool, schema: str, table: str) -> bool:
    """Verify a schema.table pair exists (defense-in-depth before browsing)."""
    if pool is None:
        return False
    async with pool.acquire() as conn:
        val = await conn.fetchval(
            "SELECT 1 FROM information_schema.tables "
            "WHERE table_schema = $1 AND table_name = $2",
            schema, table,
        )
    return val is not None
