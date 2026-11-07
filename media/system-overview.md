# Bulletproof-Memory: Comprehensive Briefing Document

> **Generated before 1.1.1 and kept as a historical record.** This briefing, the deck
> (`system-overview-deck.pdf`) and the video (`system-overview.mp4`) have not been regenerated.
> The statements below about the workflow count, the cold tier, `pin_memory` and the Postgres
> image were corrected in 1.1.2; the deck and video still carry the old ones. For setup and
> behaviour, the [README](../README.md) and [docs/](../docs/) are the current references.

## Executive Summary

Bulletproof-memory is a complete, self-hostable memory system designed to provide persistent, semantic, and tiered recall for AI agents. It addresses the fundamental limitation of Large Language Model (LLM) agents: statelessness between sessions. By implementing a tiered storage architecture that mirrors human memory—moving from active "hot" tiers to archival "cold" tiers—the system ensures that an agent's prior decisions, preferences, and facts are preserved without overwhelming the active context.

The system is delivered as a turnkey stack orchestrated via Docker Compose, comprising an MCP (Model Context Protocol) server, a web dashboard, and 33 automated maintenance workflows. Built with a "private-by-default" philosophy, it utilizes local embeddings via Ollama to ensure that memory content never leaves the local infrastructure.

## System Overview and Architecture

The bulletproof-memory stack consists of six core services (and one optional service) orchestrated to handle different aspects of memory storage and retrieval.

### Core Service Architecture

| Service | Image | Role | Default Host Port |
| :--- | :--- | :--- | :--- |
| **qdrant** | qdrant/qdrant | Vector store for hot, warm, long-term, and short-term tiers. | 6334 → 6333 |
| **postgres** | pgvector/pgvector:pg16 | Cold tier (FTS + trigram), episodes, transcripts, audit, and n8n backing store. | 5432 |
| **ollama** | ollama/ollama | Local embeddings (nomic-embed-text, 768-dim). | 11434 |
| **n8n** | n8nio/n8n | Automation engine for 33 maintenance workflows (31 scheduled). | 5679 → 5678 |
| **mcp-server** | packages/mcp-server | MCP tools (stdio) and governance HTTP. | 5681 |
| **dashboard** | packages/dashboard | FastAPI web UI for browsing and visualization. | 8092 |
| **memgraph** | memgraph/memgraph | (Optional) Memory-link graph for related memories. | 7687 |

### Persistent State
All persistent data is stored in named Docker volumes: `qdrant_data`, `postgres_data`, `ollama_data`, `n8n_data`, and `memgraph_data`. These volumes represent the entirety of the system's memory and require regular backups.

## The Tiered Memory Model

The system employs a sophisticated mental model where memory is both **tiered** and **semantic**.

### Storage Tiers
1.  **Vector Tiers (Qdrant):** Includes Hot, Warm, Short-term, and Long-term pools. These handle semantic recall over the active memory set. Keeping the active pool small ensures high precision and low competitor density during queries.
2.  **Cold Tier (Postgres):** Full-Text Search (FTS) and trigram tables. Nothing in this release writes them: `memory_prune` moves memories, and the scheduled active pruning copies them, to the Qdrant `memories_cold` collection instead (kept 90 days), which recall does not search.
3.  **Relational Tiers (Postgres):** Stores rich, structured records such as multi-step episodes, session transcripts, and an audit trail.
4.  **Graph Tier (Memgraph):** An optional tier that builds a "RELATED" graph between memories for complex traversal queries.

### The Recall and Promotion Flow
A query searches the vector tiers and the Postgres cold tier in parallel; a cold hit would be re-embedded and **promoted** back to a warm vector tier. Because nothing writes the Postgres cold tier, recall in practice returns vector-tier hits only. Memories that `memory_prune` moved to the Qdrant `memories_cold` collection are not searched, so a pruned memory is not recallable; the scheduled active pruning only copies memories there, so its originals stay recallable.

## Model Context Protocol (MCP) and Tools

The MCP server acts as the primary interface for AI agents. While the server exposes **74 total tools**, approximately 90% of daily interaction occurs through two primary functions:

*   **`memory_store`**: Writes a memory by capturing content, a free-form type label (e.g., fact, decision), and optional project scoping.
*   **`memory_recall`**: Performs a semantic search across the vector tiers (and the Postgres cold tier, which nothing writes in this release).

### Specialized Maintenance Tools
| Tool Category | Purpose |
| :--- | :--- |
| **Persistence** | `pin_memory` sets `pinned=true` on every copy of the id (hot, warm, cold, long-term and short-term collections); copies made later carry the flag, and `pinned: false` clears it on every copy. No automatic path deletes a pinned memory: the TTL sweep, exact dedup, the 6-hourly compaction, cold-tier expiry in `memory-tier-transfer` (which skips an id pinned in any tier), `memory_prune`, `memory_organize` prune and merge, `memory_recall` expiry and the `hippocampal_consolidation` cycle skip it, and `hippocampal_consolidation` `tier_transfer` refuses to move it. The scheduled active pruning and hippocampal consolidation only copy, and the copy keeps the pin; when `memory-tier-transfer` writes a warm copy back over the long-term one it keeps the long-term pin, and a `claude-memory-gateway` store that names an existing id keeps that point's pin. Erasure overrides a pin: `memory_forget` and `data_sovereignty` `cascading_delete` delete every copy in the memory collections, the id in every memory collection plus every copy made under another id that names it as its source, and rewrite the summaries built from it without its section (or delete them); neither touches Postgres cold-tier rows, Memgraph or `memory_links`, and in the audit log an earlier audit entry keeps its record (ids, collection, time, sha256s) but loses the erased memory's text: an entry that names the memory's id (in any id field at any depth, or quoted in free text) loses the text of the object that names it, and any string in it equal to one of the memory's tags; and in every entry, named or not, a string at any depth (in lists too) is hashed when it holds any 12 consecutive characters of the memory's text (every string in the memory except the listed metadata keys: ids (`id`, `*_id`, `*_ids`, the copy and derived link fields, `deleted` and `flagged_descendants`), times (`timestamp`, `time`, `*_at`, `*_date`), `*_sha256`, `collection`, `*_collection`, `project`, `type`, `memory_type`, `tier`, `sensitivity`, `provenance_status`, `temporal_class`, `sector`, `status`, `conflict_status`, `gov_approval_status`, `polarity*`; and its text before a dashboard edit; compared after Unicode NFKC, lower case (full case folding in the dashboard) and whitespace collapsing, with and without quote marks), equals the contradiction detector's first-5-words entity, or holds a content under 12 characters as whole words. The same rule hashes another memory's `conflict_reason` about it and matching queries in `audit.recall_trace` (the Postgres recall-trace sink). An error in any step, including a log or sink it cannot read whole, makes the erasure incomplete. Not covered: a paraphrase or a model's summary in other words; text under 12 characters (except a short content as whole words); a hyphen-less id inside free text; `pheromone_trails.task_context`; `recall_trace_result.ignore_reason`; text only the deleted memory held, after a failed step (a re-run still strips entries that name or quote the id, but the memory's own text went with the delete); the opt-in Postgres audit mirror; anything outside these stores. `memory_promote` moves a pinned short-term memory to a new id with the pin. `pin_memory` does not update the Postgres cold tier, which only the manual stage-11 migration fills. Pins set before 1.1.6 may sit on one copy only: run `pin_memory` again for each. A pinned expired memory can be hidden from a recall, not deleted, when an unpinned expired memory with the same content ranks above it. |
| **Deletion** | `memory_forget` uses a two-step confirmation process to remove stale data; it erases every copy in the memory collections, pinned memories too, and the memory's section of any summary. In the audit log an earlier audit entry keeps its record (ids, collection, time, sha256s) but loses the erased memory's text: an entry that names the memory's id (in any id field at any depth, or quoted in free text) loses the text of the object that names it, and any string in it equal to one of the memory's tags; and in every entry, named or not, a string at any depth (in lists too) is hashed when it holds any 12 consecutive characters of the memory's text (every string in the memory except the listed metadata keys: ids (`id`, `*_id`, `*_ids`, the copy and derived link fields, `deleted` and `flagged_descendants`), times (`timestamp`, `time`, `*_at`, `*_date`), `*_sha256`, `collection`, `*_collection`, `project`, `type`, `memory_type`, `tier`, `sensitivity`, `provenance_status`, `temporal_class`, `sector`, `status`, `conflict_status`, `gov_approval_status`, `polarity*`; and its text before a dashboard edit; compared after Unicode NFKC, lower case (full case folding in the dashboard) and whitespace collapsing, with and without quote marks), equals the contradiction detector's first-5-words entity, or holds a content under 12 characters as whole words. The same rule hashes another memory's `conflict_reason` about it and matching queries in `audit.recall_trace` (the Postgres recall-trace sink). An error in any step, including a log or sink it cannot read whole, makes the erasure incomplete. Not covered: a paraphrase or a model's summary in other words; text under 12 characters (except a short content as whole words); a hyphen-less id inside free text; `pheromone_trails.task_context`; `recall_trace_result.ignore_reason`; text only the deleted memory held, after a failed step (a re-run still strips entries that name or quote the id, but the memory's own text went with the delete); the opt-in Postgres audit mirror; anything outside these stores. Postgres cold-tier rows and the other opt-in Postgres mirrors, Memgraph and `memory_links` are not erased; erasure audit entries keep a sha256 of the content, not the text. |
| **Relational** | `episode` stores multi-step records; `procedure` / `trajectory` stores reusable how-tos. |
| **Governance** | `memory_provenance` checks the origin and confirmation status of a memory. |

## Scheduled Maintenance Workflows

The system's health is maintained by 33 n8n workflows, 31 of which run on internal schedules, eliminating the need for host-level cron jobs.

### Notable Workflow Schedules
*   **Daily:** Contradiction checks, exact-deduplication, TTL (Time-To-Live) sweeps, hippocampal consolidation (copies long-term memories to the warm or cold tier collections and relabels the original; deletes nothing), and transcript extraction.
*   **Weekly:** Hot-tier rehydration, re-clustering, active pruning, red-team scans, and "DRM canary" integrity checks.
*   **Safety/Safety-Relevant:** Includes `memory-red-team-scan` (adversarial testing) and `memory-formal-verify`.

## Installation and Deployment

Bulletproof-memory offers two primary installation paths:

1.  **Turnkey Stack (Recommended):** A single `install.sh` command that performs preflight checks, bootstraps the `.env` file, builds the Docker containers, initializes Qdrant collections, and imports the 33 n8n workflows.
2.  **MCP Server Only:** Allows users to run the MCP server against existing Qdrant, Ollama, or Postgres infrastructure.

### Prerequisites
*   **Docker Engine + Compose v2**: Essential for orchestration.
*   **Disk Space**: 5–8 GB (primarily for the `nomic-embed-text` model).
*   **RAM**: 4 GB minimum; 8 GB recommended if Memgraph is enabled.
*   **Node.js 20+**: Required only for the standalone MCP server path.

## Security Posture

The system is designed with rigorous security hardening and supply-chain transparency.

### Core Security Features
*   **Non-Root Execution:** Application containers run as `node` or `appuser`.
*   **Governance HTTP (`:5681`)**: Fronts privileged memory operations and is guarded by a `GOVERNANCE_API_KEY`.
*   **Secret Management**: All critical credentials (QDRANT_API_KEY, N8N_ENCRYPTION_KEY, etc.) are environment-driven and must be changed from their defaults for production use.
*   **Supply Chain**: A Software Bill of Materials (SBOM) is provided, documenting 137 runtime components for the MCP server and 8 exact-pinned dependencies for the dashboard. All dependencies use permissive licenses (MIT, Apache-2.0, BSD).

## Important Quotes

> "LLM agents are stateless between sessions. Everything an agent 'knew' — decisions, preferences, prior context, hard-won facts — evaporates when the conversation ends." — *OVERVIEW.md*

> "Test a restore periodically — an untested backup is a hope, not a plan." — *ADMINISTRATOR.md regarding Postgres and Qdrant backups.*

> "Recall searches the vector tiers and the Postgres cold tier in parallel, and **promotes** any cold hit back to a warm tier so it's fast next time." — *HOW-TO-USE.md* (the same page adds that memories pruned to the Qdrant `memories_cold` collection are not searched)

## Actionable Insights for Administrators

*   **Secret Rotation:** Do not ship with default credentials. The single most important security step is rotating all default secrets found in the `.env` file, specifically the `QDRANT_API_KEY` and `GOVERNANCE_API_KEY`.
*   **Volume Backups:** Regular backups must target the named Docker volumes. Use the provided Qdrant helper (`qdrant-backup.sh`) and standard `pg_dump` for Postgres.
*   **Workflow Monitoring:** Access the n8n UI at `http://localhost:5679` to ensure the 33 maintenance workflows are active. The "DRM canary" should be checked weekly (Monday 03:00) to confirm system integrity.
*   **Embedding Model Constraints:** If the `EMBED_MODEL` is changed from the default `nomic-embed-text`, collections must be re-initialized because existing vectors are not automatically re-embedded and dimensions must match.
*   **Port Management:** For single-host deployments, bind compose ports to `127.0.0.1` and use SSH tunnels or a TLS-enabled reverse proxy to prevent unauthorized external access.