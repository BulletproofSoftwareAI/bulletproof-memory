# Self-Test / Smoke Harness

`scripts/self-test.ts` — a runnable diagnostic that probes every live dependency of
the memory stack and reports **PASS / SKIP / FAIL** per check, grouped by category.

- **PASS** — the check succeeded.
- **SKIP** — an optional/not-configured service (e.g. no `N8N_API_KEY`, `OLLAMA_DISABLE=1`).
  A SKIP is **never** a failure.
- **FAIL** — a configured thing is broken.

**Exit code:** `0` iff there are no FAILs (SKIPs are fine); `1` if any FAIL; `2` on a
harness-level fatal.

The governance category (`G1–G5`) tests the governance HTTP bridge, which requires
`GOVERNANCE_API_KEY`. Neither the server nor the self-test falls back to `QDRANT_API_KEY`;
if the `governance` checks FAIL, check that `GOVERNANCE_API_KEY` is set to the server's value.

## How to run

```bash
# All categories (reads config from the environment):
npm run self-test
# or:
npx tsx scripts/self-test.ts

# One category only (npm needs the `--` to pass the flag through):
npm run self-test -- --category qdrant
npx tsx scripts/self-test.ts --category qdrant

# Machine-readable output (still prints the human dashboard too):
npx tsx scripts/self-test.ts --json
```

The harness reads **all** config from environment variables and does not load a `.env`
file. Export the variables first, for example `set -a; . ./.env; set +a` from a directory
holding your `.env`.

`tests/feature-self-test.test.ts` tests the pre-sweep against a real Qdrant: it writes a point into
`claude_memories` and deletes every leftover self-test point there. It runs only with `SELF_TEST_LIVE=1`;
without that it sends no request.

## Categories & checks (26)

| Category | Checks |
|----------|--------|
| `qdrant` | Q1 reachable, Q2 correct-key accepted, Q3 wrong-key rejected |
| `postgres` | P1 connects, P2 schemas (`audit`,`memory`,`operational`), P3 tables (`audit.memory_health`, `memory.memories_cold`, `operational.audit_log`) |
| `memgraph` | M1 bolt reachable, M2 cypher returns result |
| `ollama` | O1 reachable, O2 configured model present, O3 polarity model pinned, O4 polarity fallback share (24 h), O5 polarity model keep-alive |
| `mcp` | MC0 pre-sweep, MC1 embed, MC2 store, MC3 recall-top-hit, MC4 forget |
| `governance` | G1 health+key, G2 wrong-key 401, G3 tools/call recall, G4 wrong-key 401, G5 unknown-tool 400 |
| `n8n` | N1 reachable, N2 DRM canary exists+active, N3 n8n `GENERIC_TIMEZONE` matches the expected zone |

### MC category — production data path (self-healing)

The `mcp` category exercises the real **store → recall → forget** data path against the
**production** `claude_memories` Qdrant collection, tagged with a unique `_selftest:true`
marker + `project:"self-test"` so it never collides with real memories.

- **MC0 pre-sweep:** before MC1–MC4, every run clears any orphaned `_selftest:true`
  points left behind by a prior **hard-killed** run (SIGKILL/OOM between MC2 store and
  cleanup). This self-heals leftover test data at the start of every run, complementing
  the post-run `finally`-cleanup.
- A `finally` block also deletes the freshly-stored point even if MC3/MC4 assertions fail.

The harness prints only the presence of secrets, never their values.

## Environment variables

| Var | Default | Required | Notes |
|-----|---------|----------|-------|
| `QDRANT_URL` | `http://localhost:6333` | No | Qdrant endpoint |
| `QDRANT_API_KEY` | `""` | Yes (if Qdrant has auth) | API key for Qdrant |
| `OLLAMA_URL` / `OLLAMA_HOST` | `http://localhost:11434` | No | Embedding service |
| `OLLAMA_MODEL` | `nomic-embed-text` | No | Embedding model |
| `CLAUDE_MEMORY_PG_HOST/PORT/USER/DB/PASSWORD` | 127.0.0.1 / 5432 / — / — / — | Yes (all) | PostgreSQL credentials |
| `MEMGRAPH_URL` (or `MEMGRAPH_BOLT`) | unset: M1/M2 skipped (`bolt://localhost:7687` with `MEMGRAPH_DISABLE=0`) | No | Opt-in Memgraph endpoint (self-test only; the server's graph tools use the Qdrant `memory_links` collection) |
| `MEMGRAPH_USER` / `MEMGRAPH_PASSWORD` | `""` | No | Graph auth (optional) |
| `GOVERNANCE_HTTP_PORT` | `5681` | No | HTTP bridge port |
| `GOVERNANCE_API_KEY` | `""` | Yes, for the `governance` checks | API key for the governance HTTP bridge. No fallback to `QDRANT_API_KEY`. |
| `N8N_BASE_URL` / `WEBHOOK_URL` | `http://localhost:5679` | No | n8n endpoint |
| `N8N_API_KEY` | — (SKIP if absent) | No | n8n API key (test skipped if missing) |
| `N8N_DB_HOST/PORT/USER/DB/PASSWORD` | — | No | n8n database (fallback for N2 check) |
| `SELFTEST_EXPECTED_TZ` | `$TZ`, else `UTC` | No | n8n N3 check: expected `GENERIC_TIMEZONE` |
| `SELFTEST_N8N_CONTAINER` | `docker compose ps -q n8n` | No | n8n container for N3 (SKIP if none is found) |

### Skip toggles

`OLLAMA_DISABLE=1`, `MEMGRAPH_DISABLE=1`, `N8N_DISABLE=1`, `SELFTEST_GOV_OPTIONAL=1`,
`SELFTEST_SKIP_DOCKER=1`.

Memgraph is opt-in in the compose stack (profile `graph`) and is not started by
`docker compose up -d`, and the `graph_*` tools no longer use it. So M1 and M2 are skipped
unless you ask for them: set `MEMGRAPH_DISABLE=0` (Bolt at `bolt://localhost:7687`) or
`MEMGRAPH_URL` / `MEMGRAPH_BOLT`. `MEMGRAPH_DISABLE=1` always skips them.

## Related: recall-trace retention

The recall-trace tables (`audit.recall_trace`, `audit.recall_trace_result`) persist a
keyed fingerprint of each recall query. Rows of earlier versions hold the **query text** until
`npm run audit:clean` is run with `--apply`. Access to the Postgres `audit` schema must not be broader than the
sensitivity of the underlying memories. A retention prune is provided, but **nothing
schedules it**: the traces grow until you run it (by hand, from cron, or from an n8n
workflow you add):

```sql
SELECT audit.prune_recall_traces(90);  -- drop traces older than 90 days (CASCADE removes results)
```

`memory_forget` does not cascade-delete a memory's ID from old `recall_trace_result` rows
(analytics, not a live index); the prune clears them once it runs. Documented in
`db/init/005_audit_recall_traces.sql`.
