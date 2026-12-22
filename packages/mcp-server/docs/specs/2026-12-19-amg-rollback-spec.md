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
- `not_after` (optional, an ISO 8601 instant like the time bounds) is a deadline. A retire that starts when this bridge's clock is past it answers **409** `Expired` with `now` (the bridge's clock), and nothing is retired. The check is made when the retire's turn comes, not when it arrives, and applies to a repeat too. The clock used never goes back while the process runs.
- `skip_restored` (optional, default false) leaves out every memory an undo has restored, whichever rollback it was: any copy in any tier carrying `restored_at`. The answer names them in `skipped_restored`. An automated caller sets it so that it never hides again what a person restored, even when the restore was made by someone else or while its retire was on the way. Without it a restored memory can be retired again, as before.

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

### Lookup by request_id

`{"operation": "lookup", "request_id": "<the retire's request_id>"}` says what is retired **now** under a `request_id`. It writes nothing and needs the `read` grant. It is for a caller whose retire got no answer: it learns what happened without sending the retire again.

```json
{
  "success": true,
  "request_id": "...",
  "now": "2026-12-21T20:30:00.000Z",
  "rollbacks": [
    { "rollback_id": "<uuid>", "retired_at": "...", "retired_by": "...", "retired_reason": "...",
      "retired": ["<id>"], "count": 1, "copies": { "claude_memories": 1 } }
  ]
}
```

- `rollbacks` holds every rollback a retire with that `request_id` made that still holds a memory, from every tier, the Postgres cold tier included. There is normally one; a `request_id` used again after an undo can have more.
- An empty list is a 200, not a 404. It says nothing is hidden under that `request_id`: the retire never ran, matched nothing, or was undone. It does not say which; a caller that sends a new retire then sets `skip_restored`, which makes the difference not matter.
- Lookup takes its turn with retires and undos, so it never sees half a retire.
- **When an empty list is final.** Send the retire with `not_after`. Once a lookup's `now` is past that instant and its list is empty, no copy of that retire still on its way can take effect: it answers `Expired`. Before that instant, ask again. This holds for one bridge process per store; the queue and the clock are the process's own.
- More than 10,000 copies in one tier answers **409** `ScanIncomplete`.

### Errors

| Status | Meaning |
|---|---|
| 400 | Invalid body (also `PredicateEmpty`, `PredicateInvalid`) |
| 401 | Missing or wrong key |
| 404 | Not found |
| 409 | `TooMany`, `ScanIncomplete`, `RequestConflict` or `Expired`; nothing was retired |
| 500 | `Partial` (see above), or a store failure; the message is sanitised |

Retire, undo and lookup run one at a time in the serving process, so two overlapping retires never split one memory's copies between two rollbacks.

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

## Tier jobs

Three scheduled n8n workflows copy a memory to another tier under the same id, with a PUT that replaces the whole payload: tier transfer (warm to `claude_memories`), hippocampal consolidation (to warm or cold) and active pruning (to cold). Each builds the payload from a snapshot read before an embedding call. Both versions of each workflow, the published nodes and the draft node, now read the retirement fields from the source copy and the target copy just before the write. The snapshot's retirement keys are replaced by the current ones (never mixed with a newer rollback's), or dropped when a copy was found without one (undone since). When neither copy is found, the snapshot is kept as it is.

The server's own cold-to-warm copy on recall (`copyColdToWarm`) has the same shape: it reads the Postgres row, embeds it and PUTs the warm copy. It re-reads the row and the warm copy after the embed and carries the retirement the same way (`carryRetirement` in `rollback.ts`). A copy made from a retired memory therefore stays hidden, and that rollback's undo restores it.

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
| R4 | Full suite green | `npm run test:ci` |
| R5 | Live: the same retire/undo/recall round trip against a throwaway Qdrant | `scripts/amg-rollback-smoke.sh` |

## Known limits

- `tier_transfer` and `memory_promote` copy a payload under a new id. A retired memory copied that way stays hidden, because the copy carries the retirement fields, but undo then restores the new id rather than the old one.
- Some id-addressed inspection tools still show a retired memory's text: `memory_supersede history` previews, `memory_provenance` and `memory_journal`. Recall, the graph tools and the gateway do not.
- Retired memories are filtered after the vector search, so they can take result slots before recall drops them.
- `list` reads the Qdrant tiers. A rollback whose memories now live only in the Postgres cold tier shows up in `get`, not in `list`.
- Serialisation is per process. Run one governance bridge per store.
- A tier job's write can still land after a retire's last re-check if the whole retire runs between the job's read of the retirement fields and its PUT, a window of one HTTP round trip. Hot rehydration (warm or cold into hot) and recall's auto-promote into hot read their source just before writing and are in the same position. The mirror case holds for undo: such a write can put a retirement back after an undo's last re-check, which leaves the memory hidden (safe) until the undo is repeated. A retry with the same `request_id` retires the copy.
- `request_id` replay looks the id up on the Qdrant copies. A rollback whose memories now live only in the Postgres cold tier, or one that was undone, is not found, and a retry then starts a new rollback.
- `actor` is asserted by the key holder. The bridge key is an admin credential; per-agent principals are P2 item 16.
- The cold-tier SQL is exercised with a fake in the unit tests and has not run against a live Postgres in this change.
