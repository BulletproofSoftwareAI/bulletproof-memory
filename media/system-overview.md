# Bulletproof Memory 1.1.27 Briefing Document

This document describes bulletproof-memory 1.1.27 in Bulletproof suite v1.0.0, released 2026-11-28, public at github.com/BulletproofSoftwareAI/bulletproof-memory, open for anyone to install.

---

## Executive Summary

**bulletproof-memory** is a self-hostable, persistent, tiered memory system designed for AI agents. It provides semantic memory recall, structured data logging, web-based memory exploration, and automated background maintenance within a single repository (`github.com/BulletproofSoftwareAI/bulletproof-memory`). 

As shipped in **Bulletproof suite v1.0.0** at version **1.1.27**, the system integrates Model Context Protocol (MCP) tooling, vector and relational database storage, local large language model (LLM) embeddings, and automated workflow execution. The turnkey system operates without reliance on third-party cloud APIs, enforcing complete local data privacy and operational autonomy.

### Key Capabilities and System Highlights
* **Tiered Semantic Architecture:** Combines vector storage (Qdrant) across hot, warm, short-term, and long-term tiers with relational full-text search (PostgreSQL with `pgvector`), graph edge tracking (Memgraph), and local AI processing (Ollama).
* **MCP Interface:** Exposes 74 Model Context Protocol tools over standard input/output (`stdio`) for AI client integration (such as Claude Desktop and Claude Code) alongside a dedicated governance HTTP bridge on port `5681`.
* **Zero Cloud Dependencies:** Uses local models (`nomic-embed-text` for 768-dimensional embeddings and `llama3.2:3b` for classification and reasoning) via Ollama.
* **Automated Lifecycle Maintenance:** Includes 33 pre-built n8n workflows (31 scheduled and 2 webhook-driven) for contradiction detection, exact deduplication, time-to-live (TTL) sweeping, hippocampal consolidation, active pruning, and integrity checks.
* **Hardened Security & Privacy Governance:** Features file-backed credentials (`*_FILE`), placeholder value enforcement, zero default secrets, loopback-bound ports (`127.0.0.1`), trusted header sign-in, backend error sanitization, and automated data masking that blocks credentials from being returned as data.
* **Web Management Dashboard:** A FastAPI-based interface on port `8092` providing visualization, graph browsing, health monitoring, and administrative controls matching the BulletproofSoftware.ai light design system.

---

## Detailed Analysis of Key Themes

```
+-----------------------------------------------------------------------------------+
|                            BULLETPROOF-MEMORY ARCHITECTURE                        |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|  +------------------------+      +------------------------+                       |
|  |   MCP Client / Agent   |      |     Web Dashboard      |                       |
|  |  (Claude Desktop/Code) |      |      (FastAPI :8092)   |                       |
|  +-----------+------------+      +-----------+------------+                       |
|              | stdio                         | HTTP                               |
|              v                               v                                    |
|  +--------------------------------------------------------+                       |
|  |         MCP Server & Governance Bridge (:5681)         |                       |
|  |           (npm @bulletproofsoftware/memory-mcp)        |                       |
|  +----+------------------+-------------------+------------+                       |
|       |                  |                   |                                    |
|       v                  v                   v                                    |
|  +----------+      +------------+      +------------+      +-------------------+  |
|  |  Qdrant  |      | PostgreSQL |      |   Ollama   |      |  n8n Scheduler    |  |
|  | (:6333)  |      |  (:5432)   |      |  (:11434)  |      |  (:5679/:5678)    |  |
|  | Vector   |      | Cold Tier  |      | Embeddings |      | 33 Maintenance    |  |
|  | Tiers    |      | & Audit    |      | & Classifier|     | Workflows         |  |
|  +----------+      +------------+      +------------+      +-------------------+  |
|                                                                                   |
+-----------------------------------------------------------------------------------+
```

### 1. System Architecture & Memory Tiering Model

AI agents are inherently stateless between execution runs. `bulletproof-memory` resolves this limitation by providing tiered semantic storage designed to balance low query latency, low competitor density in vector search, and long-term data retention.

| Layer / Store | Technology | Functional Role | Search & Promotion Behavior |
| --- | --- | --- | --- |
| **Hot / Warm Tier** | Qdrant | High-frequency active memory vector store | Fast approximate nearest neighbor (ANN) search. Holds active context with low competitor density. |
| **Short-Term / Long-Term Tier** | Qdrant | Generalized semantic store | Main collection (`claude_memories`) and scratchpad working memory. |
| **Cold Tier** | PostgreSQL (`pgvector`, `pg_trgm`) | Full-text and trigram fallback search | Queried in parallel with vector tiers during `memory_recall`. Hits are re-embedded and promoted back to the warm vector tier. |
| **Pruned Storage** | Qdrant (`memories_cold`) | Archived memory point store | Holds pruned memories for 90 days. Excluded from `memory_recall` queries. Active pruning copies points here without removing originals. |
| **Structured Relational Storage** | PostgreSQL | Episodes, session transcripts, audit logs, recall traces | Stores multi-step episode executions, raw session transcripts, system health logs, and recall trace logs. |
| **Graph Tier** *(Optional)* | Memgraph | Entity and relationship memory graph | Traverses `RELATED` edge networks using `docker exec mgconsole`. |
| **Embedding Engine** | Ollama | Local vector generation | Generates 768-dimensional vectors via `nomic-embed-text`. |

### 2. Core Execution Mechanisms: Store, Recall, and Governance

The primary operational interaction occurs through two fundamental tools out of the 74 available MCP tools:

1. **`memory_store`**:
   * Accepts memory `content`, `type` (`fact`, `preference`, `context`, or `decision`; defaults to `fact`), optional `tags`, and `project` scoping.
   * Generates a 768-dimensional vector via Ollama and stores the entry in Qdrant while recording metadata, verification flags (`verification_test`, `unverified`), and provenance status (`can_use_as_instruction`, `can_use_as_evidence`, `requires_user_confirmation`).
2. **`memory_recall`**:
   * Performs parallel searches across active Qdrant vector tiers and the PostgreSQL cold tier using semantic similarity.
   * Filters results by project scope, deduplicates matching content, drops unpinned expired memories, and automatically promotes cold-tier hits back into warm Qdrant storage.

### 3. Memory Preservation, Pins, and Sovereignty

`bulletproof-memory` establishes explicit controls over memory retention and deletion:

* **Memory Pinning (`pin_memory`)**:
  * Setting `pinned: true` places a flag across every copy of a memory ID across all five Qdrant tier collections (`memories_hot`, `memories_warm`, `memories_cold`, `claude_memories`, and `short_term_memory`).
  * Automatic system operations (TTL sweeps, exact deduplication, 6-hourly cluster compaction, active pruning, cold-tier expiry, and hippocampal consolidation) skip pinned memories.
  * `hippocampal_consolidation` tier transfers explicitly refuse to move pinned memories.
* **Data Erasure & Sovereignty (`memory_forget` and `cascading_delete`)**:
  * Manual erasure overrides pins, deleting every point instance across all memory collections and all derived copies created under new IDs that cite the original as their source.
  * Derived summary points are rewritten to exclude the erased memory's section or deleted entirely if they cannot be cleanly split.
  * **12-Character Window Audit Stripping Rule**: When a memory is erased, its text content is stripped from historical audit logs (`audit_log`), conflict reasons, and recall trace logs (`audit.recall_trace`). Every string in the erased point (excluding metadata keys such as IDs, timestamps, projects, types, and sensitivity labels, and the values the program writes itself) is extracted. Strings in audit records that match any 12-character normalized window (NFKC normalized, case-folded, whitespace-collapsed) are hashed to `sha256` digests, eliminating residual string trace leakage while maintaining immutable audit entry structure. Two kinds of value stay and are named in the answer (`may_quote`) instead: a UUID under an id key of an audit record, when the erased text holds the same characters; and, in notes of other memories and in the log entry of a dashboard edit of another memory, a possible quote of 20 characters or more that is not a clear quote (a clear quote is removed there).

### 4. Container Hardening, Credentials, and Error Sanitization

The architecture incorporates comprehensive security constraints designed for hardened deployments:

* **Non-Root Execution & Loopback Binding**: Application containers execute under non-root users (`node` / `appuser`). All published container ports default to binding `127.0.0.1` (`BIND_ADDR`), shielding internal services (such as unauthenticated Ollama and Memgraph interfaces) from external networks.
* **File-Backed Credentials (`*_FILE`)**:
  * Secrets can be injected via system files (e.g., `QDRANT_API_KEY_FILE`, `MEMPG_PASSWORD_FILE`, `GOVERNANCE_API_KEY_FILE`).
  * Strict security validation enforces that secret files and their parent directory paths contain zero symbolic links (using `O_NOFOLLOW | O_DIRECTORY`), are owned appropriately, and possess strict octal file permissions (refusing group/other write bits or world-read access).
* **Placeholder Refusal**: The startup validator (`BPM_REQUIRED_VARS`) inspects environment and file credentials against a known blacklisted placeholder registry (`changeme`, `password`, `bpm-dev-*`, `<template>` slots). Detection halts process initialization immediately.
* **Backend Error Hygiene & Credential Masking**:
  * Database and service errors return sanitized generic codes (HTTP status, SQLSTATE, or system errno) without relaying driver-level text bodies or stack traces.
  * Answers from Qdrant, PostgreSQL, Ollama, Rekor, and A2A Gateways undergo boundary validation (`echoesCredential` / `echoes_credential`). If a valid response payload echoes any active credential held by the process (across URL-encoded, hexadecimal, base64, base64url, or JSON string formats), the entire response is rejected with a `credential in answer` error.

---

## What Is New in Version 1.1.27

Version 1.1.27 (released 2026-11-24) within Bulletproof suite v1.0.0 represents the definitive production release. It refines health reporting, UI rendering, backend resilience, and security parameters accumulated across recent version iterations.

### Core Changes in Version 1.1.27
1. **Optional Service Health Reporting (`/health`)**:
   * `n8n` is treated as an optional service alongside Memgraph.
   * If `N8N_HEALTH_URL` is not set, `/health` reports `"n8n": "disabled"` rather than incorrectly reporting `"unreachable"`. Standalone stack installs setting the variable continue to display active n8n status.
2. **Dashboard & System Display Optimization**:
   * Services marked as `"disabled"` (`n8n`, `Memgraph`) no longer display empty or error cards on the System page.
   * Health status lines on the Dashboard and Analytics pages hide n8n entirely when unconfigured. Configured services that are down continue to report red status alerts.
3. **Analytics Collection Reporting**:
   * Collections absent from a vector store are grouped in a single summary line reading `"Not used by this install: ..."` rather than displaying individual empty UI tiles reading `"not in this store"`.
   * Unreadable Qdrant collection counts retain their status tiles to signal communication issues.
4. **Dashboard Visual Shell**:
   * The visual sidebar background and border lines paint across the full layout container height, ensuring long scrollable pages or full-page captures do not cut off the sidebar mid-page.

### Key Enhancements Inherited from Recent Releases (1.1.18 – 1.1.26)
* **Light Design System (1.1.26)**: Aligned dashboard interface with the BulletproofSoftware.ai palette (paper `#f8fafc`, surface `#ffffff`, ink `#0f1b2d`, lines `#dbe3ee`, blue `#3b82f6`, IBM Plex Sans type stack, and light Chart.js tick/grid styling).
* **Null Number Integrity (1.1.25)**: `/api/stats` and `/api/memories` preserve `null` values for unread or failed backend reads rather than falsely converting missing figures to `0`.
* **Path Prefixing & Framing Security (1.1.24)**: Introduced `DASHBOARD_BASE_PATH` for reverse proxy framing, `DASHBOARD_READ_ONLY` mode, strict frame-ancestors headers (`Content-Security-Policy: frame-ancestors 'self'`), and self-hosted static scripts (`Chart.js 4.4.7`, `d3 7.9.0`).
* **Code Hardener Security Patches (1.1.23)**: Upgraded transitive MCP SDK dependencies (`hono` 4.13.16, `@hono/node-server` 2.1.6) closing 7 CVEs, added literal string replacement in procedure command templates, and set strict timeout bounds on Qdrant (30s/120s), Ollama (60s/120s), and PostgreSQL pool commands (30s).
* **Trusted Header Front-Door Authentication (1.1.22)**: Added `DASHBOARD_TRUSTED_HEADER_FILE` allowing trusted reverse proxies (e.g., Caddy on loopback) to pass authenticated usernames directly to the dashboard, bypassing local form logins.
* **Database & Initialization Upgrades (1.1.20)**: Added `bulletproof-memory-init` native Node CLI binary for store setup, file-backed secrets (`*_FILE`), strict placeholder refusal, and read-only bearer tokens (`DASHBOARD_READ_TOKEN_FILE`).

---

## Important Quotes with Context

### Quote 1: Scope and Delivery
> *"Persistent, tiered memory for AI agents — the full system in one repo."*
> — **README.md**

* **Context:** Defines the core identity of the project. Unlike standalone vector wrappers or isolated memory scripts, `bulletproof-memory` delivers the complete agent memory lifecycle—including vector storage, relational full-text search, local embedding models, graph extensions, administrative web interfaces, and automated background maintenance workflows—within a single unified codebase.

### Quote 2: Privacy and Local Processing
> *"No cloud LLM API anywhere."*
> — **README.md / CHANGELOG.md (1.1.0)**

* **Context:** Emphasizes absolute privacy and operational self-reliance. Core store and recall paths, embedding operations (`nomic-embed-text`), LLM classification tasks, and conflict resolution workflows execute completely locally via Ollama (`llama3.2:3b`). No external API keys (e.g., OpenAI or Anthropic) are required or invoked during system execution.

### Quote 3: Default Security Posture
> *"There are no default secrets."*
> — **docs/ADMINISTRATOR.md**

* **Context:** Highlights the strict security baseline enforced by Docker Compose and `install.sh`. The stack refuses to launch if any core secret (`QDRANT_API_KEY`, `MEMPG_PASSWORD`, `N8N_ENCRYPTION_KEY`, `WEBHOOK_API_KEY`, `GOVERNANCE_API_KEY`, `SESSION_SECRET`) is missing or set to a blank value. The automated installer runs `init/ensure-secrets.sh` to generate cryptographically random 64-character hexadecimal values for any unconfigured secret.

### Quote 4: Data Boundary Integrity and Credential Protection
> *"A SUCCESSFUL, well-formed answer that carries, as data, a credential the process holds... is refused whole: Qdrant error: <status> credential in answer..."*
> — **CHANGELOG.md (1.1.20) / docs/ADMINISTRATOR.md**

* **Context:** Explains the active credential sanitization boundary implemented across Qdrant, PostgreSQL, Ollama, Rekor, and A2A Gateway integration points. If an agent memory, transcript cell, or external tool output contains a string matching an active process credential (in raw, URL-encoded, hex, base64, or JSON string formats), the system blocks the entire payload from being returned to prevent credential leakage.

### Quote 5: System Health Resilience
> *"/health: n8n is optional, like Memgraph. Without N8N_HEALTH_URL it reads "disabled" (it read "unreachable", and nothing was dialled either way)."*
> — **CHANGELOG.md (1.1.27)**

* **Context:** Documents the status reporting enhancement introduced in version 1.1.27. It ensures that modular or standalone installs operating without optional maintenance components report clean operational health without throwing false negative alerts.

---

## Installation, Usage, and Operational Reference

### Installation Procedures

The system offers two deployment paths:

#### Path 1: Turnkey Docker Stack (Recommended)
Follow the [README quickstart](../README.md#quickstart): clone the release tag, download the compose file that release attaches (`bulletproof-memory-docker-compose.yml`, pinned to its own images), check it against its `.sha256`, move it over `docker-compose.yml`, then run `./install.sh`. The repository's own `docker-compose.yml` may lag one release.

`install.sh` executes six automated steps:
1. **Preflight Validation:** Verifies Docker Engine and Docker Compose v2 availability.
2. **Environment & Secrets Setup:** Copies `.env.example` to `.env` (mode `0600`) and executes `init/ensure-secrets.sh` and `init/ensure-session-secret.sh` to generate random 64-hex cryptographic keys.
3. **Container Launch:** Executes `docker compose up -d`, which pulls the pinned images (the project's own MCP Server and Dashboard images are signed) and starts Qdrant, PostgreSQL (applying `db/init/*.sql`), Ollama, n8n, MCP Server, and Dashboard (Memgraph is opt-in, compose profile `graph`).
4. **Health Checking:** Polls container health until database endpoints report ready.
5. **Store Initialization:** Executes `init/run-init.sh` to initialize 13 Qdrant vector collections and payload indexes, and generates Ed25519 signing keys.
6. **Workflow Import:** Executes `workflows/import-workflows.sh` to load 33 maintenance workflows into n8n.

#### Path 2: Standalone MCP Server Deployment
```bash
cd packages/mcp-server
npm install
npm run build
cp .env.example .env
# Edit .env with QDRANT_URL, QDRANT_API_KEY, OLLAMA_URL
set -a; . ./.env; set +a
node dist/index.js
```

To wire the server into an MCP client (such as Claude Desktop or Claude Code), add the stdio node execution block to the client's `mcpServers` configuration:

```json
{
  "mcpServers": {
    "bulletproof-memory": {
      "command": "node",
      "args": ["/absolute/path/to/bulletproof-memory/packages/mcp-server/dist/index.js"],
      "env": {
        "QDRANT_URL": "http://localhost:6333",
        "QDRANT_API_KEY": "<QDRANT_API_KEY from .env>",
        "OLLAMA_URL": "http://localhost:11434"
      }
    }
  }
}
```

---

### Configuration Reference

All settings are controlled through `.env` parameters:

| Variable | Default Value | Purpose & Operational Impact |
| --- | --- | --- |
| `BIND_ADDR` | `127.0.0.1` | Network interface binding for all published container ports. |
| `QDRANT_API_KEY` | *(Generated)* | Master authentication key for Qdrant vector database operations. |
| `MEMPG_PASSWORD` | *(Generated)* | Master password for PostgreSQL database instance. |
| `N8N_ENCRYPTION_KEY` | *(Generated)* | Secret key used by n8n to encrypt stored workflow credentials. |
| `GOVERNANCE_API_KEY` | *(Generated)* | Authenticates calls to the MCP governance HTTP endpoint (`:5681/tools/call`). |
| `WEBHOOK_API_KEY` | *(Generated)* | Validates incoming Claude Memory Gateway webhook calls. |
| `DASHBOARD_PASS_HASH` | *(User Set)* | Salted `pbkdf2_sha256` password hash governing dashboard login access. |
| `SESSION_SECRET` | *(Generated)* | Cryptographic key for signing dashboard session cookies (min 32 chars). |
| `DASHBOARD_USER` | `admin` | Username for dashboard web authentication. |
| `EMBED_MODEL` | `nomic-embed-text` | Ollama model utilized for generating 768-dimensional embeddings. |
| `MEMORY_LLM_MODEL` | `llama3.2:3b` | Local Ollama LLM model executing classification and conflict resolution. |
| `CLAUDE_MEMORY_POLARITY_MODE`| `regex` | Method for memory constraint/preference labeling (`regex` or `ollama`). |
| `STAGE_8_DUAL_WRITE` | `false` | Mirrors audit log entries directly into PostgreSQL storage. |
| `STAGE_13_DUAL_WRITE` | `false` | Mirrors episode and transcript data into PostgreSQL storage. |

---

### Scheduled Maintenance Workflows Catalog

Maintenance operations execute inside the n8n container across 33 dedicated workflows:

```
+-----------------------------------------------------------------------------------+
|                        N8N SCHEDULED MAINTENANCE CATALOG                          |
+-----------------------------------------------------------------------------------+
|                                                                                   |
|  [DAILY WORKFLOWS]                                                                |
|  * 01:00 - memory-contradiction-check        * 04:00 - memory-stigmergy-decay     |
|  * 01:30 - memory-daily-conflict-resolver    * 04:30 - memory-stigmergy-reinforce |
|  * 02:00 - memory-exact-dedup                * 05:00 - memory-world-model-sync    |
|  * 02:00 - memory-predictive-pattern-extract * 05:30 - memory-causal-pattern      |
|  * 03:00 - memory-ttl-sweep (UTC)            * 06:00 - memory-session-recording   |
|  * 03:00 - memory-hippocampal-consolidation  * 06:30 - memory-memory-verify       |
|  * 03:30 - memory-tier-transfer                                                   |
|                                                                                   |
|  [EVERY 6 HOURS]                             [MONTHLY]                            |
|  * memory-compaction-workflow                * 1st @ 09:00 - compliance-report    |
|                                                                                   |
|  [WEEKLY WORKFLOWS]                                                               |
|  * Sun 02:00 - hot-rehydration               * Mon 03:00 - drm-canary            |
|  * Sun 02:30 - organize-clusters             * Mon 06:00 - permission-review     |
|  * Sun 04:00 - hierarchical-abstraction-llm  * Mon 07:00 - identity-auto-register|
|  * Sun 05:00 - active-pruning                * Mon 07:30 - nhi-lifecycle-tracker |
|  * Sun 06:00 - benchmark-auto-record         * Mon 07:00 - benchmark-regression  |
|  * Sun 06:00 - skill-discovery               * Tue 06:00 - self-assessment-report|
|  * Wed 02:00 - red-team-scan                 * Thu 03:00 - semantic-diff         |
|  * Fri 07:00 - compliance-dashboard          * Sat 04:00 - formal-verify         |
|                                                                                   |
|  [WEBHOOK HELPERS]                                                                |
|  * claude-memory-gateway                     * agent-output-visual-formatter     |
|                                                                                   |
+-----------------------------------------------------------------------------------+
```

#### Workflow Breakdown Details
1. **Daily Maintenance (13 Workflows)**:
   * `memory-contradiction-check` (01:00) & `memory-daily-conflict-resolver` (01:30): Flags and resolves contradictory facts using local LLM reasoning.
   * `memory-exact-dedup` (02:00): Identifies and purges duplicate vector entries.
   * `memory-ttl-sweep` (03:00 UTC): Deletes unpinned memories past their `expires_at` timestamp.
   * `memory-hippocampal-consolidation` (03:00): Scans long-term memories, copying active entries to `memories_warm` or inactive entries to `memories_cold`. Deletes nothing.
   * `memory-tier-transfer` (03:30): Transfers week-old warm memories to long-term storage while enforcing cold-tier 90-day retention pruning.
2. **Every 6 Hours (1 Workflow)**:
   * `memory-compaction-workflow`: Evaluates projects containing over 50 memories. Summarizes the oldest 50% of entries (truncating member text to 200 characters) into a single summary memory and deletes original unpinned members.
3. **Weekly Maintenance (16 Workflows)**:
   * `memory-active-pruning` (Sun 05:00): Identifies stale, low-confidence (<0.2), or un-recalled memories (>180 days old) and copies them to `memories_cold` with a 90-day expiry tag. Original entries remain intact in their active tier.
   * `memory-drm-canary` (Mon 03:00): Verifies data store integrity and writes status reports to the `audit.memory_health` PostgreSQL table.
   * `memory-red-team-scan` (Wed 02:00) & `memory-formal-verify` (Sat 04:00): Executes security checks and formal verification routines.
4. **Monthly Maintenance (1 Workflow)**:
   * `memory-compliance-report` (1st of month, 09:00): Compiles operational and memory retention compliance summaries.
5. **Webhook Helpers (2 Workflows)**:
   * `claude-memory-gateway`: Fronts external store requests (creates new memories; refuses caller-supplied IDs).
   * `agent-output-visual-formatter`: Formats output HTML for UI display.

---

## Actionable Insights & Deployment Checklist

To ensure operational stability and security when deploying `bulletproof-memory 1.1.27`, operators should follow these recommendations:

### 1. Initial Deployment & Security Hardening
* **Secret Generation:** Run `bash init/ensure-secrets.sh` and `bash init/ensure-session-secret.sh` prior to starting containers to ensure no published placeholders remain in `.env`.
* **Dashboard Authentication:** Set a strong dashboard password hash using the `pbkdf2_sha256` generator string before exposing port `8092`.
* **Network Isolation:** Keep `BIND_ADDR=127.0.0.1` in `.env`. If remote access is required, expose services exclusively behind an authenticating TLS reverse proxy or SSH tunnel.
* **DRM Canary Activation:** Configure the PostgreSQL credential inside n8n for the `memory-drm-canary` workflow (`Insert memory_health Row` node) so weekly health checks write to `audit.memory_health`.

### 2. File-Backed Secret Configuration (`*_FILE`)
* When running in hardened container environments, utilize `<NAME>_FILE` environment variables.
* Ensure secret files reside on native paths (resolving symbolic links such as macOS `/tmp` to `/private/tmp`).
* Set octal permissions on secret files to `0400`, `0440`, `0600`, or `0640`. Any file with group/other write permissions or world-read permissions will be rejected at startup.

### 3. Storage and Backup Management
* **Qdrant Backups:** Execute `bash init/backup-qdrant.sh` regularly to snapshot all 13 vector collections.
* **PostgreSQL Backups:** Dump relational state periodically via:
  ```bash
  docker compose exec -T postgres pg_dump -U memory memory | gzip > backups/postgres-$(date +%F).sql.gz
  ```
* **Recall Trace Pruning:** PostgreSQL recall trace logs are not purged automatically by background workflows. Run the SQL cleanup function periodically:
  ```sql
  SELECT audit.prune_recall_traces(90);
  ```

### 4. Memory Retention & Compaction Planning
* Use `pin_memory` to protect critical system instructions, core facts, or user preferences from automated background deletion.
* If original unpinned source memories must be preserved indefinitely without summarization, pause or deactivate `memory-compaction-workflow` in the n8n administration UI (`http://localhost:5679`).
* Note that `memory-active-pruning` copies low-value entries to `memories_cold` without deleting active originals. To permanently recover disk space from deleted points, run `memory_organize` with `operation: "prune"` and `dry_run: false`.