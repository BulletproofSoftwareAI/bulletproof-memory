# Operations — the scheduled memory workflows

The stack ships **33 n8n workflows**. 31 are time-scheduled (most encode the schedule
in the filename; five do not and are listed with their triggers below); two are
webhook-only helpers. All run inside the n8n
container, so scheduling is cross-platform — there is no host cron or launchd.

After install, they appear in the n8n UI (http://localhost:5679) and are activated by
`workflows/import-workflows.sh`, except `memory-semantic-diff` in
[team mode](TEAM-MEMORY.md#the-n8n-workflows-in-a-team), where the others work on one group of records at a time. You can pause/edit any
of them there. Times below are in the n8n container's timezone, `GENERIC_TIMEZONE` = the stack's `TZ` (default UTC).

## Daily

| Workflow | ~Time | Purpose |
|----------|-------|---------|
| `memory-contradiction-check` | 01:00 | Flag contradictory memories |
| `memory-daily-conflict-resolver` | 01:30 | Resolve flagged conflicts |
| `memory-exact-dedup` | 02:00 | Remove exact-duplicate memories (those with an expiry date are left alone) |
| `memory-predictive-pattern-extraction` | 02:00 | Mine predictive patterns |
| `memory-ttl-sweep` | 03:00 UTC | Deletes what is past its `expires_at` from `claude_memories`, `short_term_memory` and `working_memory`. It leaves `learnings`, `procedures`, `trajectories` and `episodes` alone: an `expires_at` there deletes nothing. Memories that are pinned, held, retired, not settled or being deleted stay, and so does one that was edited, pinned or given another date since it was read. Copies in `memories_warm`, `memories_hot`, `memories_cold` and the Postgres cold tier are not looked at. A run that cannot read a collection or delete from it ends as failed. Until 3.4.1 it ended without deleting anything |
| `memory-hippocampal-consolidation` | 03:00 | Reads long-term memories (`claude_memories`) and copies each, under the same id, to `memories_warm` (accessed 2+ times, older than 24 h) or `memories_cold` (never accessed, older than 7 days; a copy it makes has no `retention_expires`, so cold-tier expiry never deletes it, and one that pruning made before keeps its expiry), then sets `tier`/`tiered_at` on the original. The server copies; a copy in warm keeps `pinned`, a pinned memory is not copied to cold. Deletes nothing |
| `memory-tier-transfer` | 03:30 | Copy week-old warm memories to long-term under the same id (the server copies; the warm copy stays, and a long-term copy with the same text stays as it is); cold-tier expiry deletes `memories_cold` copies past their 90-day `retention_expires`, except an id pinned in any tier collection (an active-pruning copy's original stays in its tier) |
| `memory-stigmergy-decay` | 04:00 | Decay stigmergic pheromone trails |
| `memory-stigmergy-auto-reinforce` | 04:30 | Reinforce active trails |
| `memory-world-model-sync` | 05:00 | Sync the world-model collection |
| `memory-causal-pattern-extraction` | 05:30 | Extract causal graph edges |
| `memory-session-recording-sync` | 06:00 | Sync session recordings |
| `memory-memory-verify-sweep` | 06:30 | Verify memory integrity |

## Every 6 hours

| Workflow | Trigger | Purpose |
|----------|---------|---------|
| `memory-compaction-workflow` | every 6 h (schedule trigger, `hoursInterval: 6`) | Reads `claude_memories` and looks only at memories of at most 200 characters that have no `expires_at` and are not themselves the summary of a compaction. Of one type with at least 6 of these, in one project with more than 50 of them, it takes the oldest half (at most 50), has the server store one summary with the whole text of each (secrets masked, as in every memory), and **deletes the originals**. Longer memories, and those with an expiry date, stay as they are. The server refuses a summary that leaves out text of a memory it replaces, or replaces one with an expiry date. One summary per run; when the server holds or refuses one, the run goes on with the next, tries at most five and ends as failed. A search by meaning sees the first 6,000 characters of a summary, as before; the stored text is whole. Memories that are pinned, held, hidden or not settled are skipped. Deactivate it in the n8n UI if you do not want this. |

## Weekly

| Workflow | ~Time | Purpose |
|----------|-------|---------|
| `memory-hot-rehydration` | Sun 02:00 | The server copies the 20 most used of the first 500 warm memories and the 10 most used of the first 500 cold ones to `memories_hot` |
| `memory-memory-organize-clusters` | Sun 02:30 | Re-cluster memories |
| `memory-active-pruning` | Sun 05:00 | Copy stale/low-value memories (superseded, confidence < 0.2, or > 180 days with 0 recalls; not pinned ones) to `memories_cold`; the server copies, with a 90-day `retention_expires`. A copy with the same text that is there already stays as it is, with or without an expiry. Deletes nothing: the original stays in its tier and stays recallable |
| `memory-benchmark-auto-record` | Sun 06:00 | Record memory-quality benchmarks. Limit: it reads the whole audit log and keeps the rows of the last seven days in memory |
| `memory-drm-canary` | Mon 03:00 | DRM canary integrity check |
| `memory-permission-review` | Mon 06:00 | Review memory permissions |
| `memory-identity-auto-register` | Mon 07:00 | Register agent identities |
| `memory-nhi-lifecycle-tracker` | Mon 07:30 | Track non-human-identity lifecycle |
| `memory-red-team-scan` | Wed 02:00 | Adversarial red-team scan |
| `memory-self-assessment-report` | Tue 06:00 | Self-assessment report |
| `memory-semantic-diff` | Thu 03:00 | Semantic diff of memory changes |
| `memory-formal-verify` | Sat 04:00 | Formal verification sweep |
| `memory-compliance-dashboard` | Fri 07:00 | Refresh compliance dashboard |
| `memory-hierarchical-abstraction-llm` | Sun 04:00 | Reads the first 200 learnings. In each project with 3 or more of them from the past 7 days, has the server store one principle in `procedures` that begins with their texts |
| `memory-skill-discovery` | Sun 06:00 | Discover reusable skills from trajectories |
| `memory-benchmark-regression` | Mon 07:00 | Benchmark regression check |

## Monthly

| Workflow | ~Time | Purpose |
|----------|-------|---------|
| `memory-compliance-report` | 1st of the month, 09:00 | Generate a compliance report from the whole audit log of the past 30 days. If the log cannot be read to its end, the report says `partial` and has no score |

## Webhook-only helpers (not scheduled)

| Workflow | Purpose |
|----------|---------|
| `claude-memory-gateway` | HTTP gateway that fronts memory operations (a store always creates a new memory; a request that names an id is refused) |
| `agent-output-visual-formatter` | Format agent output for display |

## Credentials the workflows expect

One: the DRM canary's `Insert memory_health Row` node is an n8n Postgres node and needs a
Postgres credential (host `postgres`, port `5432`, and the `MEMPG_DB` / `MEMPG_APP_USER` /
`MEMPG_APP_PASSWORD` values from `.env`, or `MEMPG_USER` / `MEMPG_PASSWORD` on a stack installed
with `BPM_PG_ROLES=0`); see [INSTALL](INSTALL.md#post-install-steps).
Everything else is read from the n8n container environment (set in `docker-compose.yml`
from `.env`):
- `QDRANT_API_KEY` — sent as the `api-key` header on every Qdrant call.
- `GOVERNANCE_API_KEY` — sent as `x-api-key` on every call to the MCP server's governance
  bridge (`mcp-server:5681/tools/call`): contradiction check, verify sweep, organize
  clusters, red-team, self-assessment, semantic diff, formal verify, compliance dashboard
  and the DRM canary. It must equal the mcp-server's value.
- `OLLAMA_URL` / `EMBED_MODEL` — the Ollama endpoint and embedding model (defaults
  `http://ollama:11434`, `nomic-embed-text`), the same values the MCP server uses.
- `MEMORY_LLM_MODEL` — the local Ollama model the conflict resolver calls (`/api/chat`).
- `WEBHOOK_API_KEY` — validated by the Claude Memory Gateway webhook. In team mode by the
  seven workflows with a web address instead; the gateway and the formatter then take the caller's own bridge key.
- `BPM_WORKFLOW_KEY` — team mode only: the key for the memory server's group calls. n8n then also keeps
  no runs (`EXECUTIONS_DATA_…`); see [Team memory](TEAM-MEMORY.md#no-run-history).

No cloud LLM API key is used anywhere. If a workflow errors on run, check that the
Qdrant collection it targets exists (created by `init/run-init.sh`) and that the
model named by `MEMORY_LLM_MODEL` is pulled in Ollama.
