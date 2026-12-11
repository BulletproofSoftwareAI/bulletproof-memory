# Graph tools on memory_links (Memgraph off by default)

**Date:** 2026-12-11 · **Branch:** `fix/graph-tools-on-memory-links` from `main` @ `e29f6b0`, rebased onto `main` @ `f1098f3` (2.0.0)
**Status:** built on this branch (G1–G4), not yet merged. The behaviour as built, including what the reviews added (`truncated` on `graph_path`, payload-wide masking, the `use` marker, quarantined endpoints refused by `graph_store`, and the optional `project` / `include_all_projects` scope decided on 2026-12-11), is documented in `packages/mcp-server/docs/MCP-TOOLS.md` and `CHANGELOG.md`; this spec is kept as approved.
**Why:** On the Mac mini boot test, Memgraph holds 0 nodes. The cause is in the design, not a fault: no runtime path fills Memgraph. `memory_store` never writes to it. The `graph_*` tools reach it through `docker exec … mgconsole`, which fails inside the compose `mcp-server` container because it has no Docker CLI and the container is named `<project>-memgraph-1`. Stage 12 is a one-shot copy. Everything else already uses the Qdrant `memory_links` collection: recall graph-first routing (`traverseLinks`), `memory_trace`, `memory_organize` link/unlink/traverse, cascading delete and the dashboard (`/api/graph-data`). PR #91 (Dec 10) added the importer for moving off Memgraph. This change finishes that move: the six `graph_*` tools run on `memory_links`, and Memgraph becomes opt-in.

## Goal

The graph tools work in every install, including inside the compose container, with no Docker access and no second store. A fresh `docker compose up -d` does not start Memgraph, so there is no empty graph to explain.

## Changes

### G1 · Rewrite `src/graph-tools.ts` on memory_links
Same exported names and tool schemas, so callers keep working. The runtime no longer imports `lib/mgconsole-parser.ts`. That file stays, because the stage-12 scripts use it.

| Tool | New behaviour |
|---|---|
| `graph_store` | Writes one `memory_links` point per edge. Point id: `uuid5Id(source, relationship, target)` from `memgraph-link-import.ts`, so it agrees with the importer. Relationship goes through `mapRelationship` (lower case). Vector: `linkEmbeddingText`. Before each write it checks for an existing link with the same source, relationship and target (any id scheme, including `memory_organize`'s `keyToUUID("link_<src>_<tgt>")`) and skips it, so re-runs are idempotent. `node_id` and each `target_id` must be existing memory ids (`hydrateAcrossTiers`). An edge with an unknown endpoint is rejected, listed in the response, and the other edges still write. `node_type` and node `properties` have no home in `memory_links`: they are accepted and not stored, and the response lists them under `ignored`. Payload: `source_id`, `target_id`, `edge_type`, `relationship`, `strength` (from `properties.strength`, default 1.0), `created_at`, `created_by: "graph_store"`. Other edge properties are kept under `properties`, with credentials masked by `maskCredentials` and the property map capped at 2 KB serialized. |
| `graph_neighbors` | `node_id` through `canonicalMemoryId`, then one scroll per end (the `fetchCandidateLinks` pattern), with direction and `relationship_filter` (matched on `edge_type`, then `relationship`). Results capped at 100. Hydrated through `hydrateAcrossTiers`. |
| `graph_traverse` | BFS over links from `start_id`, honouring direction, `max_depth` (1–10, default 3), `relationship_filter`, a 500-node cap, and cycles. Returns `{nodes, edges}` with typed edges `{source_id, target_id, relationship, strength}`, not mgconsole raw strings. |
| `graph_path` | Unweighted shortest path through bidirectional BFS, undirected like today's `-[*BFS..n]-`, with `max_depth` 1–10 (default 6). Same return shape, `{found, length, nodes, relationships}`. |
| `graph_query` | **Retired.** There is no Cypher over `memory_links`. It stays registered until the next major release and returns `isError` with a fixed message naming `graph_neighbors`, `graph_traverse`, `graph_path` and `memory_trace`. It is removed in the next major release (a major bump of the tools contract, see G4). |
| `graph_time_travel` | **Retired**, same handling. Links have a `created_at`, but unlink deletes the point, so past states can't be rebuilt and a partial answer would mislead. |

**Read hygiene (AMG C3 parity).** Every node a graph tool returns comes from `hydrateAcrossTiers`. Quarantined memories (`isQuarantined`) are dropped, and `payload.content` is masked with `maskCredentials`. An id that doesn't hydrate is returned as `{id, missing: true}` and is never invented. Project scope follows recall's rule: it is applied at hydration, when the caller's project is known.

**Failure policy.** Unchanged in spirit. Reads return empty results plus one `console.warn` with a fixed phrase, never backend text. `graph_store` returns `isError` with a sanitized message.

### G2 · Compose: Memgraph opt-in
- `memgraph` service gets `profiles: ["graph"]`, and its comment says to start it with `docker compose --profile graph up -d`, only for the importer or stage 12.
- dashboard env: `MEMGRAPH_PROBE_ENABLED: ${MEMGRAPH_PROBE_ENABLED:-false}`, so `/health` reports `"memgraph": "disabled"` by default.
- `memgraph_data` volume kept, so no install loses data on upgrade.

### G3 · Docs and changelog
- `CHANGELOG.md` Unreleased, under **Changed (breaking)**: graph tools on `memory_links`, the two retired tools, Memgraph opt-in, and that `node_type` and node properties are no longer stored.
- `docs/ADMINISTRATOR.md`: the service table marks memgraph as profile `graph`. Upgrade steps for installs with Memgraph data: (1) `docker compose --profile graph up -d memgraph`, (2) `bulletproof-memory-memgraph-import --dry-run`, then `apply --mapping …`, then `verify`, (3) stop memgraph, and remove its volume only after `verify` exits 0.
- `packages/mcp-server/docs/MCP-TOOLS.md` regenerated from the schemas. Drop the "needs Docker access" notes. `CONFIGURATION.md`: `MEMGRAPH_CONTAINER` applies only to the stage-12 scripts. Fix the graph section of `docs/HOW-TO-USE.md`.
- `graph-tools.ts` header comment rewritten. The mgconsole history moves to the changelog.

### G4 · MCP tools contract (`contracts/mcp-tools-v1.json`, added in PR #93)
- No tool is removed in this change, so there's no major bump. The two retired tools stay registered with their input schemas unchanged, and their hashes must not move.
- Any `inputSchema` change to the other four tools moves a hash, for example a property description saying `node_type` and `properties` are not stored. Regenerate with `npm run contract:write -- --base-ref origin/main --bump minor`. If no schema changes, the version must not change.
- Removing `graph_query` and `graph_time_travel` later is a major bump: a new `mcp-tools-v2.json` at `2.0.0`, per `contracts/README.md`. That's a separate change.

## Tests

Quote the output of each in the PR.

1. **Hermetic, new** `tests/graph-links.test.ts`, with a fake link store, fake hydrator and fake embedder through test seams, like `traverseLinks`' `opts`:
   - `graph_store`: the id equals the importer's uuid5 reference value; re-run skips (also against a `memory_organize`-style `keyToUUID` link); an unknown endpoint is rejected while the others write; `node_type` and properties appear in `ignored`; credentials are masked in edge properties; the cap is enforced; relationship is lower-cased.
   - `graph_neighbors`: each direction; the relationship filter on `edge_type` and on the legacy `relationship` field; the 100 cap.
   - `graph_traverse`: depth bounds 1 and 10 (11 refused by the schema); cycle; 500-node cap; direction; typed edges.
   - `graph_path`: found (length and order), not found, beyond `max_depth`, self path, an edge in either direction.
   - **Read hygiene:** a quarantined memory never appears in any tool's output, and a credential in content comes back masked. **Negative control:** the same fixture with the filter disabled does return the quarantined memory, which proves the test can fail.
   - Retired tools return `isError` with the fixed message and touch no store.
2. **Live round trip, new** `tests/memory-migration/graph-links/graph-links.integration.test.ts`. It runs in the `graph-integration` job against its throwaway Qdrant (already started there, pinned by compose digest), with the fake embedder: store → neighbors → traverse → path, an idempotent re-store (point count unchanged), and a `memory_trace` read of a `graph_store` link. The job fails if this file is skipped.
3. **Compose:** a test asserts that `docker compose config --services` leaves out `memgraph` without the profile and includes it with `--profile graph`. It goes in the existing compose test location, or in a small shell check in CI if there is none.
4. **Removed:** `tests/memory-migration/stage-final/graph-tools.runtime.test.ts`, which needed a live Memgraph through docker exec and the old migrated data. **Kept:** `graph-tools.parser.test.ts` and `tests/fuzz/mgconsole-escaping.fuzz.test.ts`, because the parser still serves stage 12.
5. `npm run test:ci` passes in full, including `tests/mcp-tools-manifest.test.ts`. `npm run contract:check -- --base-ref origin/main` passes, and so does the `graph-integration` job. Quote the output of all three.
6. Independent Gemini review of the diff, with its findings resolved or answered in the PR.

## Acceptance on the Mac mini boot test (after merge and image rebuild; each step needs a separate OK)

- Read-only check first: the Memgraph node count and the `memory_links` count. If Memgraph holds anything, run the importer `--dry-run`, then `apply`, before going further.
- Pull and up. `docker compose ps` shows no memgraph, and the dashboard `/health` shows `"memgraph": "disabled"`.
- `graph_store` an edge between two existing memories. `graph_neighbors` returns it, and the dashboard graph page shows it.

## Out of scope
- Erasure of `memory_links` (a gap that predates this; the CHANGELOG lists it under "Not covered"). This change adds no new copy. Track it separately.
- The MacBook's own memory server (a separate repo) and the hourly mirror job.
- Removing Memgraph entirely, including the stage-12 scripts and the importer. That waits until no install needs the importer.

## Decisions taken by default (say if you want otherwise)
- The two retired tools stay registered with an error until the next major release, rather than being dropped at once.
- Unknown endpoints are rejected, rather than stored as dangling links, because recall would hydrate nothing from them.
- `graph_store` links carry the same erasure behaviour as `memory_organize` links, so a `derived_from` edge it writes is followed by cascading delete. That matches the existing link tool. The marker `created_by: "graph_store"` lets a later change treat them differently.
