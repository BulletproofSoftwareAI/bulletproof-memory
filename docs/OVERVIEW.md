# Comprehensive Overview — bulletproof-memory

A complete, self-hostable **memory system for AI agents**: durable, semantic, tiered
recall that runs entirely on your own infrastructure. This document is the conceptual and
architectural reference — what the system is, why it's built this way, and how the pieces
fit together.

- **New here?** → [Install Guide](INSTALL.md) then [How To Use](HOW-TO-USE.md)
- **Running it in production?** → [Administrator Guide](ADMINISTRATOR.md)
- **Security posture?** → [Scan Report](scan/scan-report.md) · [SBOM](SBOM.md)

---

## The problem it solves

LLM agents are stateless between sessions. Everything an agent "knew" — decisions,
preferences, prior context, hard-won facts — evaporates when the conversation ends.
Bolting a plain vector database on top helps, but naively storing every embedding grows
unbounded, floods recall with near-duplicates, and has no notion of what matters now
versus what mattered months ago.

`bulletproof-memory` treats agent memory the way a memory *system* should: **tiered**
storage that mirrors hot/warm/cold access patterns, **semantic** recall by meaning,
**scheduled maintenance** that copies memories between tiers and removes duplicates, compacted
originals and expired memories, and
**governance/provenance** so you can trust what's stored. It's delivered as an
[MCP](https://modelcontextprotocol.io) server so any MCP-capable agent can use it, plus a
dashboard and the maintenance automation that keeps it healthy.

---

## What's in the repository

| Path | What it is |
|------|------------|
| [`packages/mcp-server/`](../packages/mcp-server/) | The MCP server (TypeScript): `memory_store` / `memory_recall` among 81 tools over Qdrant + Postgres |
| [`packages/dashboard/`](../packages/dashboard/) | FastAPI web dashboard to browse, search, and visualize memory |
| [`workflows/`](../workflows/) | 33 n8n workflows, 31 of them scheduled (consolidation, decay, tier-transfer, DRM canary, dedup, …) |
| [`init/`](../init/) | Qdrant/Postgres initialization scripts (collections, indexes, governance schema, transcripts) |
| [`integrations/claude-code/`](../integrations/claude-code/) | Optional Claude Code hooks (prompt-time recall and project-memory loading; an opt-in session pipeline for capture at session end and warm start) |
| `docker-compose.yml`, `install.sh` | The turnkey stack — one clone, one command |

---

## The tiered memory model

Memory is organized into tiers backed by different stores, each suited to a different
access pattern:

| Tier | Store | Purpose |
|------|-------|---------|
| **Hot / Warm / Short-term / Long-term** | Qdrant (vectors) | Semantic recall over the active pool. Kept small so every query has low competitor density. |
| **Cold** | Postgres (FTS + trigram) | Full-text search tier. Nothing in this release adds memories to it: `memory_prune` moves memories, and the scheduled active pruning copies them, to the Qdrant `memories_cold` collection instead (kept 90 days, not searched by recall). |
| **Episodes / Transcripts / Audit** | Postgres (relational) | Rich structured records: multi-step episodes, session transcripts (searchable), and the audit trail. |
| **Links** | Qdrant (`memory_links`) | Typed links between memories (`graph_store`, `memory_organize`), read by graph-first recall, `memory_trace`, the `graph_*` tools and the dashboard graph. |

**Recall flow:** a query searches the vector tiers and the Postgres cold tier in parallel;
a cold hit is re-embedded and **promoted** back to a warm tier so it's fast next time.
Memories that `memory_prune` moved to the Qdrant `memories_cold` collection are not searched, so
a pruned memory is not recallable (pin it with `pin_memory`, which flags every copy of the memory,
to keep it out of `memory_prune`).
The scheduled active pruning only copies memories there, pinned ones included, so its
originals stay recallable.

---

## The backends

| Backend | Role | Why |
|---------|------|-----|
| **Qdrant** | Vector store for the semantic tiers | Fast approximate-NN search with payload filtering and API-key auth (one key for the instance). |
| **PostgreSQL** | Cold tier + relational data + n8n store | `tsvector` + `pg_trgm` hybrid search; rich schema for episodes/transcripts; battle-tested durability. |
| **Ollama** | Local embeddings (`nomic-embed-text`, 768-dim) | Embeddings never leave your machine — no external API calls for the core store/recall path. |
| **n8n** | Runs the scheduled maintenance workflows | Cross-platform scheduling inside a container (no host cron/launchd); visual, pausable, auditable. |
| **Memgraph** *(opt-in, compose profile `graph`)* | Source of the link importer | Not started by default. Run it only to copy an existing Memgraph graph into `memory_links` (`bulletproof-memory-memgraph-import`) or for the stage-12 scripts. |

---

## The MCP server

The server exposes **81 tools**, but everyday use is two of them:

- **`memory_store`** — write a memory (content + type + optional tags/project).
- **`memory_recall`** — semantic search across the vector tiers and the Postgres cold
  tier, with promotion of cold hits.

The rest build on those: `pin_memory` (no automatic path deletes a pinned memory; the explicit erasures
`memory_forget` and `data_sovereignty` `cascading_delete` delete every copy in the memory collections
and rewrite the summaries built from it; in the audit log an earlier audit entry keeps its record (ids,
collection, time, fingerprints) but loses the erased memory's text: an entry that names the memory's id (in
any id field at any depth, or quoted in free text) loses the text of the object that names it, and any
string in it equal to one of the memory's tags; and in every entry, named or not, a string at any depth
(in lists too) is hashed when it holds any 12 consecutive characters of the memory's text (every string
in the memory except what the program wrote itself (`packages/mcp-server/docs/MCP-TOOLS.md` lists it, and the one kind of value that stays in an entry and is named instead: a UUID under an id key) and the listed metadata keys: ids (`id`, `*_id`, `*_ids`, the copy and derived link
fields, `deleted` and `flagged_descendants`), times (`timestamp`, `time`, `*_at`, `*_date`), `*_sha256`, `collection`, `*_collection`,
`project`, `type`, `memory_type`, `tier`, `sensitivity`, `provenance_status`, `temporal_class`, `sector`,
`status`, `conflict_status`, `gov_approval_status`, `polarity*`; and its text before a dashboard edit;
compared after Unicode NFKC, lower case (full case folding in the dashboard) and whitespace collapsing, with and without quote marks),
equals the contradiction detector's first-5-words entity, or holds a content under 12 characters as
whole words. The same rule hashes
another memory's `conflict_reason` about it and matching queries in `audit.recall_trace` (the Postgres
recall-trace sink); other notes of other memories, and the entry
of a dashboard edit of another memory that does not name this one, change only for a clear quote. An error in any step, including a log or sink it cannot read whole, makes the
erasure incomplete. Not covered: a paraphrase or a model's summary in other words; text under 12
characters (except a short content as whole words); a hyphen-less id inside free text;
`pheromone_trails.task_context`; `recall_trace_result.ignore_reason`; the words another memory uses itself; the opt-in Postgres audit mirror; anything outside these stores; also
not the other opt-in Postgres mirrors, Memgraph or `memory_links`),
`memory_forget`,
`episode`, `graph_*` (link graph), `procedure` / `trajectory` (reusable how-tos),
`memory_provenance`, and a large surface of consolidation, governance, and analysis
tools. Core tools: [`packages/mcp-server/docs/MCP-TOOLS.md`](../packages/mcp-server/docs/MCP-TOOLS.md).

It speaks MCP over **stdio** (for direct client attachment) and also exposes a
**governance HTTP** endpoint (`:5681`, guarded by `GOVERNANCE_API_KEY`) for privileged
`/tools/call` access.

---

## The dashboard

A FastAPI web UI (`:8092`) over the same Qdrant + Postgres the server writes to. It lets
you browse and search memories, visualize tier distribution and the memory-link graph,
inspect episodes/transcripts/audit events, and monitor backend health (per-workflow
status lives in the n8n UI).
Nothing done through an MCP client is hidden from the dashboard — they share the stores.

---

## Scheduled maintenance (what keeps it healthy)

31 of the 33 n8n workflows run on schedules (most encoded in their filenames), **inside the n8n
container** — so scheduling is identical on macOS, Linux, and Windows with no host cron.
Categories:

- **Daily:** contradiction check + conflict resolution, exact-dedup, TTL sweep,
  hippocampal consolidation (copies long-term memories to the warm/cold tier collections),
  tier transfer, integrity verify.
- **Weekly:** hot-tier rehydration, re-clustering, active pruning, benchmark recording,
  DRM canary, permission review, identity/NHI lifecycle, red-team scan, self-assessment,
  semantic diff, formal-verify, compliance dashboard, LLM abstraction, skill discovery,
  benchmark regression.
- **Every 6 hours:** compaction (puts the oldest half of the short memories of each type, in a project with more than
  50 of them, into one summary that has their whole text, and deletes the originals; memories of more than
  200 characters, those with an expiry date, earlier summaries and pinned memories are skipped).
- **Monthly:** compliance report.
- **Webhook-only helpers:** gateway, agent-output visual formatter.

These are what turn a raw vector database into a *managed* memory system. Full schedule:
[`operations.md`](operations.md).

---

## Design principles

- **Self-hostable, private by default.** Every component runs on your infrastructure;
  embeddings are local via Ollama. No memory content leaves your machine on the core path.
  (With Ed25519 keys present the proof engine publishes a Merkle root and the public key
  to `REKOR_URL`, default `https://rekor.sigstore.dev`, hourly, unless `REKOR_ENABLED=false`;
  see the Administrator Guide.)
- **Background maintenance.** Exact dedup, the 6-hourly compaction and the TTL sweep delete duplicate,
  compacted and expired memories (never pinned ones; exact dedup and compaction leave those with an
  expiry date alone; the TTL sweep leaves learnings, procedures,
  trajectories and episodes alone). Hippocampal consolidation and active pruning
  only copy memories between tiers, so they do not shrink the active pool. Stigmergy decay weakens
  pheromone trails and deletes those that fall below strength 0.1 (trails, not memories).
- **Cross-platform scheduling.** Maintenance runs in n8n, not host cron — the same install
  behaves identically everywhere.
- **Governed and auditable.** Provenance, permission review, an audit trail, and a DRM
  integrity canary (it records results once its n8n Postgres credential is set); the
  dashboard makes state visible.
- **Turnkey.** One clone + `./install.sh` brings up the entire stack, initializes it, and
  imports the workflows.

---

## Security & supply chain

- Both application containers run **non-root**; the dashboard ships a `HEALTHCHECK`.
- Secrets are env-driven with clearly-flagged must-change defaults (see the
  [Administrator Guide](ADMINISTRATOR.md#security-hardening)).
- The dependency posture is documented in the [SBOM](SBOM.md) (generated from the real
  manifests), and the current scan posture — with each finding dispositioned — is in the
  [Scan Report](scan/scan-report.md), backed by a signed Code Hardener report and an
  Ed25519 in-toto attestation.

---

## Where to go next

| I want to… | Read |
|------------|------|
| Install it | [INSTALL.md](INSTALL.md) |
| Use it day to day | [HOW-TO-USE.md](HOW-TO-USE.md) |
| Operate it in production | [ADMINISTRATOR.md](ADMINISTRATOR.md) |
| See the dependency inventory | [SBOM.md](SBOM.md) |
| See the security posture | [scan/scan-report.md](scan/scan-report.md) |
| Understand the scheduled jobs | [operations.md](operations.md) |
| See the core MCP tools | [../packages/mcp-server/docs/MCP-TOOLS.md](../packages/mcp-server/docs/MCP-TOOLS.md) |

---

Apache-2.0 © 2026 bulletproofsoftware-ai. See [LICENSE](../LICENSE) and [NOTICE](../NOTICE).
