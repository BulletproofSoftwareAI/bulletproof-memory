# OWASP Agent Memory Guard (ASI06) P1: write paths outside the MCP server

**Date:** 2026-12-10 · **Branch:** `security/owasp-amg-p1` from `security/owasp-amg-p0` @ `8fd48e8`
**Source:** the gap report *bulletproof-memory vs. OWASP Agent Memory Guard*, §3 P1 (the writers P0 left unscreened), and the P0 PR's "Not covered" list.

## Goal

P0 put one write screen (`applyWriteGuard`) on every write the MCP server makes. Memory was still written by four things that are not the server: the n8n gateway webhook, the dashboard edit route, the compaction workflow and the hierarchical-abstraction workflow. P1 sends each of them through the server's screen, so there is still one rule set. It also closes two laundering paths that inventory found, where a quarantined memory's text was copied into a new memory that is not quarantined.

## Inventory (what writes memory text outside the server)

| Writer | Before | After |
|---|---|---|
| `claude-memory-gateway` store (webhook, outside input) | PUT `claude_memories` with the webhook body | `memory_store` over the bridge (D2) |
| `claude-memory-gateway` recall | Qdrant search, quarantined memories included | Search excludes `quarantine_status: quarantined` (D3) |
| Dashboard `PUT /api/memories/{id}` | Stored and embedded the new content as typed | Re-screened through the bridge; fails closed (D4) |
| `memory-compaction-workflow` | Summarised quarantined memories too, then **deleted the originals** | Quarantined memories skipped; summary screened (D5) |
| `memory-hierarchical-abstraction-llm` (concatenation, not an LLM) | Quarantined learnings fed principles; no provenance | Quarantined learnings skipped; principle screened, `generated` (D6) |
| Tier transfer, rehydration, pruning, hippocampal copies | Copy an existing payload between tiers | Unchanged: the content is not new, and `quarantine_status` and `guard` are copied with it |
| Conflict resolver | Writes `conflict_*` fields only | Unchanged (no memory text) |

## Deliverables

### D1 · Bridge: `POST /guard/screen` and `memory_store`

- `POST /guard/screen` `{collection, payload}` answers `{payload, guard, max_chars}` from `applyWriteGuard` (the masked payload, the verdict, and `memory_store`'s content cap). It writes nothing. A collection that is not a memory collection comes back unscreened, with `guard: null`. A body that is not `{collection: string, payload: object}` gets 400.
- It sits behind the bridge's existing `x-api-key` check (401 before routing).
- `memory_store` joins `HTTP_TOOL_ALLOWLIST`, so a bridge caller gets the provenance cap, the write screen, the content cap and the rate limit.

### D2 · Gateway store goes through `memory_store`

Route Action[store] → **Prepare Store Request** → **Store via MCP Server** (`POST http://mcp-server:5681/tools/call`, `x-api-key: $env.GOVERNANCE_API_KEY`) → **Read Store Result** → **Store Success Response**.

- **Prepare Store Request** still refuses a caller-supplied `id`. It also refuses content that is not a non-empty string.
- It passes only these fields:
  - `content`;
  - `type`, when it is one of the four (otherwise the server default, `fact`);
  - string `tags`;
  - `project`;
  - `source: "n8n-gateway"`.

  Provenance, instruction use and sensitivity in the webhook body are dropped.
- The gateway no longer computes an embedding or writes Qdrant. The server does both.
- **Read Store Result** stops the run when `memory_store` refuses the write (rate limit, embedding failure), as a Qdrant error did.
- The response keeps `success`, `message` and `id`, and adds `quarantined`, `provenance_status` and `can_use_as_instruction`.

### D3 · Gateway recall never returns a quarantined memory

`Search Qdrant` sends `filter.must_not: quarantine_status = quarantined`, the same exclusion `memory_recall` applies. Credentials in what it returns were masked when the server stored them. Memories stored before P0 were never screened, so they are not masked: a backfill is P2.

### D4 · Dashboard edit re-screens content

`PUT /api/memories/{id}` with changed `content`:

- The content must be non-empty text (else 400).
- It is sent, with the tags, to `{GOVERNANCE_URL}/guard/screen` with `GOVERNANCE_API_KEY`.
  - No key, an unreachable bridge, a non-200 answer, a redirect (never followed), a wrong-shaped answer, or an answer that echoes a held credential each get **503**, and nothing is written.
  - Content longer than the server's `max_chars` gets 400.
- What is stored and embedded is the screened text and tags. `guard` is stored. A quarantine verdict sets `quarantine_status: quarantined`. A quarantine on the old text is lifted when the new text screens clean (the edit is audited).
- Trust does not carry over to new text:
  - `provenance_status` becomes `observed`;
  - `can_use_as_instruction` becomes false;
  - `requires_user_confirmation` becomes true;
  - a previous `user_confirmed`/`imported` is kept as `requested_provenance_status`, so **Confirm as guidance** restores it.
- The response adds `note`, `guard_outcome` and `quarantined`. The page alerts on a quarantine.
- Edits that leave the content unchanged do not call the screen and keep the trust fields.
- Wiring:
  - `GOVERNANCE_API_KEY` is a dashboard secret setting (`_FILE` supported, held for echo checks);
  - it is bound by `credential_hosts.py` to loopback plus `mcp-server`, and the shared fixture has the same rule;
  - compose passes `GOVERNANCE_URL: http://mcp-server:5681` and the key (default URL `http://mcp-server:5681`).

### D5 · Compaction

- **Identify Clusters** skips `quarantine_status: quarantined`. Such a memory is never summarised or archived (deleted); it waits for the operator.
- A new **Screen Summary** node (`POST mcp-server:5681/guard/screen`) runs between Create Summary and Embed Summary.
  - Embed Summary embeds the screened text.
  - Prepare Summary Storage stores it, and stops the run when there is no screened text.
  - Store Summary adds `guard`, `quarantine_status` and `can_use_as_instruction: false` when the screen set them.
  - The polarity and provenance fields are unchanged.

### D6 · Hierarchical abstraction

- Quarantined learnings are skipped.
- The principle is screened (`helpers.httpRequest` to `/guard/screen`, collection `procedures`) before it is embedded or stored. With no screen answer, the run stops.
- The stored principle is `provenance_status: generated` and `can_use_as_instruction: false`, plus `guard` and `quarantine_status` from the screen.

## Definition of done (checks that run)

| Check | Command | Result |
|---|---|---|
| Bridge route and allowlist | `npx vitest run tests/governance-guard-screen.test.ts` | 15 pass; with the route and allowlist entry removed, 13 fail |
| Gateway via `memory_store` (real handler) | `npx vitest run tests/pin-moves-and-overwrites.test.ts` | Pass; against the old gateway, 14 fail |
| Compaction and abstraction | `npx vitest run tests/workflow-write-screen.test.ts` | 18 pass; against the old workflows, 18 fail |
| Dashboard edit | `pytest tests/test_edit_rescreen.py` | 23 pass; with the screen block disabled, 21 fail (the 2 that pass leave the content unchanged) |
| Full mcp-server suite | `npm run build && npm run test:ci` | 115 files, 2706 passed, 11 skipped |
| Full dashboard suite | `pytest tests` | 814 passed; the 3 `test_trusted_header.py` failures also fail on `main` |
| Hooks | `integrations/claude-code/tests/test-hooks.sh` | ALL PASS |
| Live smoke | `scripts/amg-lifecycle-smoke.sh` (Qdrant v1.20.1, Ollama `nomic-embed-text`) | 16/16, including the gateway's exact call over a live bridge (quarantined, not instruction-grade) and `/guard/screen` masking |

## Not covered (P2)

- Memories stored before P0 were never screened. The tier, rehydration and pruning copies carry them as they are. A one-off backfill through `/guard/screen` is P2.
- The `memory_store` rate limit is keyed on the caller's `source`. A bridge caller holding the governance key can rotate it.
- The conflict resolver tags whichever `memory_id` its LLM output names, without an allowlist (it writes `conflict_*` fields only).
- The dashboard edit updates `claude_memories` only. Copies in other tiers keep the old text. That was already true before this change.
- Released images: compose pins the dashboard and mcp-server images by digest. The gateway change needs the release that ships D1, because the workflow and the images are released together.
