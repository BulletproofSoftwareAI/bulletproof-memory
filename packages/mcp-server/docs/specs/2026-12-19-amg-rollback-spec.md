# Rollback: predicate retirement with undo (OWASP AMG P2 item 15)

**Date:** 2026-12-19 · **Branch:** `feat/amg-rollback` from `main` @ `b09ced1`
**Source:** gap report *bulletproof-memory vs. OWASP Agent Memory Guard*, §3 P2 item 15 (predicate retirement with undo). Point-in-time restore and restoring `memory_prune`'d memories are not in this change.

## Goal

An incident responder names what to roll back, for example "everything source `tool:web` wrote since 10:00". Every copy of each matching memory is retired: it stays stored, and no read path returns it. One call undoes the rollback and restores exactly the same id set. AgentDR's memory-rollback playbook (its ledger row C2.4) calls this API.

## Who may call it

Rollback is an admin-only bulk operation. It is **not an MCP tool**: MCP callers carry no principal, and a model acting on poisoned input could otherwise retire good memories. It is served on the governance bridge, behind `GOVERNANCE_API_KEY`, the credential the n8n sweeps and the dashboard already hold. Every retire and undo names an `actor`. The actor is recorded on each retired copy and in the audit log.

## API

`POST /memory/rollback` on the governance bridge (`BPM_GOVERNANCE_URL`, default `http://127.0.0.1:5681`). Send the header `x-api-key: <GOVERNANCE_API_KEY>` and a JSON body. Unknown keys are refused.

### retire

```json
{
  "operation": "retire",
  "predicate": {
    "source": "tool:web",
    "created_after": "2026-12-18T10:00:00Z",
    "created_before": "2026-12-18T12:00:00Z"
  },
  "actor": "agentdr:playbook/memory-poisoning",
  "reason": "case 42: poisoned web tool output",
  "dry_run": false,
  "max": 1000
}
```

The predicate fields are ANDed. At least one of `ids`, `source`, `provenance_status`, `project`, `tags_any` or `created_after` is required. An empty predicate, or `created_before` alone, would retire everything older, so both are refused.

| Field | Matches |
|---|---|
| `ids` | these memory ids (1–1000) |
| `source` | `payload.source`, exactly |
| `provenance_status` | any of these values |
| `project` | `payload.project`, exactly |
| `tags_any` | a memory carrying any of these tags |
| `created_after` / `created_before` | `created_at` in `[after, before)`, compared as instants. A memory with no parseable `created_at` never matches a time bound. |

- `dry_run: true` returns the ids and a preview of each, and changes nothing.
- More matches than `max` (default 1000, ceiling 10000) answers **409** `TooMany`, with nothing retired.
- A memory that is already retired or superseded is not matched, so undoing this rollback never revives it.

**200:**

```json
{
  "success": true,
  "rollback_id": "<uuid>",
  "dry_run": false,
  "matched": 3,
  "retired": ["<id>"],
  "copies": {"claude_memories": 2, "memories_hot": 1}
}
```

- `retired` is read back from the store after the write. It lists what the store now holds under this `rollback_id`.
- `copies` counts the retired copies in each store.
- With no matches, `rollback_id` is null.

### undo

```json
{"operation": "undo", "rollback_id": "<uuid>", "actor": "operator:alice"}
```

**200:** `{"success": true, "rollback_id": "<uuid>", "restored": ["<id>"]}`. `restored` is the same id set that `retire` returned.

**404** means no memory is retired by that id: it is unknown, or it was already undone.

### get and list

- `{"operation": "get", "rollback_id": "<uuid>"}` returns `retired_at`, `retired_by`, `retired_reason`, the ids still retired, and `copies`. An unknown id answers 404.
- `{"operation": "list", "limit": 50}` returns the rollbacks that still hold retired memories, newest first.

### Errors

| Status | Meaning |
|---|---|
| 400 | Invalid body |
| 401 | Missing or wrong key |
| 404 | Not found |
| 409 | Too many matches |
| 500 | Store failure; the message is sanitised |

## What a retirement writes

On every copy of each id (each Qdrant memory tier holding it, plus the Postgres cold row when Postgres is configured):

- `status: "retired"`
- `retired_by_rollback`
- `retired_at`
- `retired_by`
- `retired_reason`

Nothing is deleted.

Undo selects exactly the copies that still carry `status: "retired"` and that `retired_by_rollback`. It removes those five keys and stamps `restored_at`, `restored_by` and `restored_from_rollback`.

The record is on the payload, so no second store can drift from it. The audit log gets `rollback_retire` and `rollback_undo` events with the actor, the reason, the predicate and the ids. The memory journal is told which ids changed.

## Read paths

These read paths drop a retired memory:

- `memory_recall`, even with `include_superseded: true`;
- the `graph_*` tools, which treat it like a quarantined memory: never returned, never a waypoint, refused as a `graph_store` endpoint;
- the n8n gateway's recall search.

The Claude Code hooks recall through `memory_recall`, so they drop it too.

## Definition of done (checks that run)

| # | Check | Command |
|---|---|---|
| R1 | Retire then undo returns the same id set across tiers; recall excludes a retired memory and returns it after undo; negative controls; 400/401/404/409; audit records; not an MCP tool | `npx vitest run tests/rollback.test.ts` |
| R2 | Graph tools hide a retired memory (negative control: the same memory without the fields is visible) | `npx vitest run tests/graph-links.test.ts` |
| R3 | The gateway's recall search excludes retired memories | `npx vitest run tests/pin-moves-and-overwrites.test.ts` |
| R4 | Full suite green | `npm run test:ci` |
| R5 | Live: the same retire/undo/recall round trip against a throwaway Qdrant | `scripts/amg-rollback-smoke.sh` |

## Known limits

- `memory_supersede link` does not refuse a retired target. Superseding one replaces its status, so the rollback's undo no longer restores it.
- `list` reads the Qdrant tiers. A rollback whose memories now live only in the Postgres cold tier shows up in `get`, not in `list`.
- `actor` is asserted by the key holder. The bridge key is an admin credential; per-agent principals are P2 item 16.
