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
| `created_after` / `created_before` | `created_at` in `[after, before)`, compared as instants. Both must be ISO 8601 date-times with a zone (`2026-12-19T10:00:00Z`, `…+05:30`), at most millisecond precision, on a real calendar date; anything else answers 400. A memory with no parseable `created_at` never matches a time bound. |

- `dry_run: true` returns the ids and a credential-masked preview of each, and changes nothing.
- More matches than `max` (default 1000, ceiling 10000) answers **409** `TooMany`, with nothing retired.
- A time-bounded predicate is checked against `created_at` after the exact-match fields select the candidates. A selection that cannot be read to its end (more than 50,000 candidates in one store) answers **409** `ScanIncomplete`, with nothing retired, rather than retiring part of the window.
- A memory that is already retired or superseded is not matched, so undoing this rollback never revives it.
- `request_id` (optional) makes a retire safe to retry. A playbook that times out or gets a 500 should retry with the same `request_id`.
  - A repeat continues the rollback the first call started, with `replayed: true`. It retires, under the same `rollback_id`, every copy that is still live of the rollback's ids, plus what the predicate still matches, leaving out any match whose `created_at` is at or after the first attempt's `retired_at`. Memories dated after the first attempt are never reached. A memory with no `created_at` that the predicate matches is retired, whenever it was written, because its age cannot be told. A replay reads its whole selection, like a time-bounded retire, and answers 409 `ScanIncomplete` if the selection is too large to read. `resumed` lists those ids. After a part-way failure that finishes the job. After a success nothing is left, and the answer is the same rollback.
  - The `request_id` is bound to the predicate (a sha256 of it, in canonical form). The same `request_id` with a different predicate answers **409** `RequestConflict`, with nothing retired.

**200:**

```json
{
  "success": true,
  "rollback_id": "<uuid>",
  "dry_run": false,
  "matched": 3,
  "retired": ["<id>"],
  "copies": {"claude_memories": 2, "memories_hot": 1},
  "still_superseded": ["<id>"],
  "audit_recorded": true
}
```

- `retired` is read back from the store after the write. It lists what the store now holds under this `rollback_id`.
- `copies` counts the retired copies in each store.
- `still_superseded` lists the memories the retired ones had superseded. A planted memory often supersedes a correct one; that one stays hidden until it is restored with `memory_supersede undo`.
- `audit_recorded` is false when an audit record could not be written. The retirement itself is on the payloads either way.
- After its writes, a retire re-checks every Qdrant tier for a copy of the ids that is still live and re-applies the write, up to three times. A whole-payload write from a snapshot read before the retire (a tier job's write-back, say) could otherwise drop the fields. `incomplete` lists any id still live after that; retry with the same `request_id`.
- With no matches, `rollback_id` is null.
- Ids are answered in one spelling: lower-case UUIDs, decimal integers without leading zeros.

**A retire that fails part-way** (a store error after some copies were written) answers **500** `Partial` with `rollback_id`, `retired_so_far` and `copies`. An audit record, `rollback_retire_started`, was written with the rollback id before the first write, and `rollback_retire_failed` after. Retry with the same `request_id` to finish it, or undo that `rollback_id` to restore what was retired. A store error while reading the result back, after the writes, also answers `Partial` with the `rollback_id`.

### undo

```json
{"operation": "undo", "rollback_id": "<uuid>", "actor": "operator:alice"}
```

**200:** `{"success": true, "rollback_id": "<uuid>", "restored": ["<id>"], "audit_recorded": true}`. `restored` is the same id set that `retire` returned.

**404** means no memory is retired by that id: it is unknown, or it was already undone.

### get and list

- `{"operation": "get", "rollback_id": "<uuid>"}` returns `retired_at`, `retired_by`, `retired_reason`, the ids still retired, and `copies`. An unknown id answers 404.
- `{"operation": "list", "limit": 50}` returns the rollbacks that still hold retired memories, newest first. It reads up to 10,000 retired copies per tier; `truncated: true` says it stopped there.

### Errors

| Status | Meaning |
|---|---|
| 400 | Invalid body (also `PredicateEmpty`, `PredicateInvalid`) |
| 401 | Missing or wrong key |
| 404 | Not found |
| 409 | `TooMany`, `ScanIncomplete` or `RequestConflict`; nothing was retired |
| 500 | `Partial` (see above), or a store failure; the message is sanitised |

Retire and undo run one at a time in the serving process, so two overlapping retires never split one memory's copies between two rollbacks.

## What a retirement writes

On every copy of each id (each Qdrant memory tier holding it, plus the Postgres cold row when Postgres is configured):

- `status: "retired"`
- `retired_by_rollback`
- `retired_at`
- `retired_by`
- `retired_reason`
- `retired_request_id` and `retired_request_sha256`, when the retire named a `request_id`

Nothing is deleted.

Undo selects exactly the copies carrying that `retired_by_rollback`. It removes the keys above, and removes `status` only while it is still `"retired"`, so a status another writer set since is kept. It stamps `restored_at`, `restored_by` and `restored_from_rollback`, then re-checks that no Qdrant copy still carries the rollback id and repeats the undo if one does, up to three times. `incomplete` lists any id still hidden after that; undo again to finish.

The record is on the payload, so no second store can drift from it. The audit log gets these events, each with the actor and the ids:

- `rollback_retire_started`, before the first write;
- `rollback_retire`, which also carries the reason and the predicate;
- `rollback_retire_failed`;
- `rollback_undo`.

The memory journal is told which ids changed.

## Supersession

A retired memory is neither a target nor a successor of supersession, and `memory_supersede undo` refuses it. That covers `memory_supersede link`, `memory_store` with `supersedes`, and `memory_supersede undo`. Without this, superseding a retired memory would overwrite its status, and a supersession undo would put it back in recall. Its rollback's undo restores it.

## Copies that move

A memory is moved or copied between tiers by reading it, embedding it (seconds) and writing a whole payload somewhere else; a move then deletes the source. A retire or an undo can land at any point of that. Every mover follows the same steps (`src/rollback-move.ts`; the n8n nodes carry the same logic, because a workflow cannot import it):

1. **Carry.** Just before the write, read the source and the target again. The new payload takes their rollback state, not the snapshot's: the retirement keys, and the mark an undo leaves (`restored_at`, `restored_by`, `restored_from_rollback`, and `restored_content_sha256`, a key reserved for the hash of the restored text).
2. **Repair.** After the write, read both again and bring the target up to the source, until the two agree. Every repair write is conditional, so it changes nothing when a newer retire or undo got there first.
3. **Delete the source only while its state is still the one the target was given.** The condition is part of the delete. If the state changed, go back to step 2. After five changes in a row the source is kept.

For one rollback a copy goes from live to retired to restored and never back. So when one copy is retired by a rollback that another copy was restored from, the first is behind and is restored too.

| Mover | Where |
|---|---|
| Consolidation, hot to warm and warm to long-term; `tier_transfer` | `src/frontier-capabilities.ts` |
| Recall promotion to hot, and cold (Postgres) to warm; `memory_promote` | `src/index.ts` |
| Pruning to cold | `src/memory-enhancements.ts` |
| Federation sync copies, preloads into working memory | `src/advanced-memory.ts` |
| Tier transfer, hippocampal consolidation, active pruning, hot rehydration (published and draft versions) | `workflows/*.json` |

An n8n that already runs these workflows keeps its old copies until they are imported again.

## Read paths

A memory is hidden while it carries `retired_by_rollback` or `status: "retired"`. Keying on the rollback id means a later write of `status` cannot bring it back; a contradiction resolution, for example, writes `superseded`. These read paths drop it:

- `memory_recall`, even with `include_superseded: true`;
- the `graph_*` tools, which treat it like a quarantined memory: never returned, never a waypoint, refused as a `graph_store` endpoint;
- the n8n gateway's recall search.

The Claude Code hooks recall through `memory_recall`, so they drop it too.

## Definition of done (checks that run)

| # | Check | Command |
|---|---|---|
| R1 | Retire then undo returns the same id set across tiers; recall excludes a retired memory and returns it after undo. Also: negative controls; 400/401/404/409; audit records; not an MCP tool; supersession refuses retired memories; a status overwrite keeps it hidden; `ScanIncomplete`; `Partial` with undo; `request_id` replay finishing a part-way retire; `RequestConflict`; re-checks against a stale write during retire and undo; serialised overlap; masked previews; canonical ids; strict dates | `npx vitest run tests/rollback.test.ts` |
| R2 | Graph tools hide a retired memory (negative control: the same memory without the fields is visible) | `npx vitest run tests/graph-links.test.ts` |
| R3 | The gateway's recall search excludes retired memories, including one whose status was overwritten | `npx vitest run tests/pin-moves-and-overwrites.test.ts` |
| R3b | The tier jobs' write-backs carry a retirement made, or undone, after their snapshot (published and draft versions) | `npx vitest run tests/pin-tier-transfer.test.ts` |
| R3c | Recall's cold-to-warm copy carries a retirement made during its embed | `npx vitest run tests/polarity-tier-moves.test.ts` |
| R3d | For every mover above, a retire or an undo landing before any one of its store requests is kept: no retired memory is live in any copy, no restored one is hidden, and the mark with its hash stays | `npx vitest run tests/rollback-movers.test.ts` |
| R4 | Full suite green | `npm run test:ci` |
| R5 | Live: the same retire/undo/recall round trip against a throwaway Qdrant | `scripts/amg-rollback-smoke.sh` |

## Known limits

- `tier_transfer` and `memory_promote` copy a payload under a new id. A retired memory copied that way stays hidden, because the copy carries the retirement fields, but undo then restores the new id rather than the old one.
- Some id-addressed inspection tools still show a retired memory's text: `memory_supersede history` previews, `memory_provenance` and `memory_journal`. Recall, the graph tools and the gateway do not.
- Retired memories are filtered after the vector search, so they can take result slots before recall drops them.
- `list` reads the Qdrant tiers. A rollback whose memories now live only in the Postgres cold tier shows up in `get`, not in `list`.
- Serialisation is per process. Run one governance bridge per store.
- A rollback by `ids` that arrives after a move under a new id (`tier_transfer`, `memory_promote`, pruning) names an id that no longer exists and retires nothing. The copy records its source in `original_id`.
- Copies in `working_memory` (preloads, which expire after an hour) carry the state of their source when they are made; a later retire or undo does not reach that collection.
- An erasure or a dashboard edit that rewrites a derived summary in place (`src/erasure.ts`, `packages/dashboard/app/main.py`) replaces the payload of the only copy, so there is no source to compare with. A retire in that window is caught by the retire's own re-check when it is still running, not otherwise.
- When the Postgres row cannot be read after a cold-to-warm copy (its read has a 250 ms limit), that copy is not repaired.
- `request_id` replay looks the id up on the Qdrant copies. A rollback whose memories now live only in the Postgres cold tier, or one that was undone, is not found, and a retry then starts a new rollback.
- `actor` is asserted by the key holder. The bridge key is an admin credential; per-agent principals are P2 item 16.
- The cold-tier SQL is exercised with a fake in the unit tests and has not run against a live Postgres in this change.
