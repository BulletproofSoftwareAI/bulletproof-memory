# bulletproof-memory 3.1.1: system overview

This page describes bulletproof-memory 3.1.1, released 2026-12-24. The [README](../README.md) and
[`docs/`](../docs/) are the reference; where they differ from this page, they are right.

## What it solves

LLM agents are stateless between sessions. Decisions, preferences and facts are gone when the
conversation ends. bulletproof-memory stores them, finds them again by meaning, and runs maintenance
on a schedule. You host it yourself.

## The parts

| Part | Host port | What it does |
|---|---|---|
| MCP server | 5681 (governance HTTP) | 80 MCP tools over stdio. The HTTP bridge exposes 10 of them, plus operator routes. |
| Dashboard | 8092 | Web interface over the same stores. |
| Qdrant | 6333 | Vector store for the hot, warm, short-term and long-term tiers, and for links between memories. |
| Postgres (pgvector) | 5432 | Cold tier (full-text search), episodes, transcripts and the audit trail. |
| Ollama | 11434 | Local embeddings (`nomic-embed-text`, 768 dimensions) and a local model for classification. |
| n8n | 5679 | 33 workflows: 31 scheduled maintenance jobs and 2 webhook helpers. |

A small journal job also runs by default. Memgraph is optional and only needed to move an existing
graph into the system.

## The five tiers

- **Hot, warm, short-term and long-term** are in Qdrant and are searched by meaning.
- **Cold** is in Postgres and is searched by text. Nothing in this release adds memories to it.

Everyday use is two tools: `memory_store` and `memory_recall`. `memory_store` writes a memory to the
long-term tier. `memory_recall` searches the vector tiers and the cold tier in parallel. A cold hit is
copied back to the warm tier.

## What the scheduled workflows do

- **Consolidation** (daily) copies long-term memories that are older than 24 hours and were used at
  least twice to the warm tier.
- **Tier transfer** (daily) copies week-old warm memories to long-term. The warm copy stays.
- **Compaction** (every 6 hours) replaces older memories of one type in a large project with one
  summary and deletes the originals. Each memory is cut to 200 characters in the summary. Pinned
  memories are skipped. (From 3.4.2 nothing is cut: only memories of at most 200
  characters and without an expiry date are taken.)
- **Active pruning** (weekly) copies stale memories to a separate Qdrant collection, `memories_cold`.
  It deletes nothing, so the originals stay recallable.

The tool `memory_prune` is different: it moves memories to `memories_cold`. Recall does not search that
collection, and a daily job deletes a pruned memory after 90 days unless it is pinned.

## Guards

- **Pinning.** `pin_memory` keeps automatic jobs from deleting a memory. `memory_forget` still can.
- **Quarantine.** A write screen checks new memories. Text it holds goes to `memory_quarantine`, which
  recall never searches.
- **Access per principal.** Each principal holds grants, such as `read`, `write` and `forget`. By
  default the assistant's session holds every grant. Set `BPM_ACCESS_DEFAULT=agent` in `.env` and run
  `docker compose up -d` to give it `read` and `write` only. This is the recommended setting.
- **Deletion.** `memory_forget` first searches, then deletes when you confirm. A delete that
  names no `collection` erases every copy in the Qdrant memory collections and the memory's row in the
  Postgres cold tier; the answer says so if Postgres did not answer. It does not cover Memgraph, links or
  text that says the same in other words. Short or unclear quotes in the notes of other memories can stay;
  the answer names those of 20 characters or more. While a delete is running, the server starts no move and no
  copy of a memory.

## Start it

```bash
git clone --branch v3.1.1 https://github.com/BulletproofSoftwareAI/bulletproof-memory.git
cd bulletproof-memory
base=https://github.com/BulletproofSoftwareAI/bulletproof-memory/releases/download/v3.1.1
curl -fsSLO "$base/bulletproof-memory-docker-compose.yml"
curl -fsSLO "$base/bulletproof-memory-docker-compose.yml.sha256"
# If this check fails, stop: install.sh would run the previous release. macOS: shasum -a 256 -c …
sha256sum -c bulletproof-memory-docker-compose.yml.sha256 &&
  mv bulletproof-memory-docker-compose.yml docker-compose.yml
./install.sh
```

Then open the dashboard at `http://localhost:8092`. To connect Claude Code, run this from the same
folder while the stack is running:

```bash
claude mcp add --scope user bulletproof-memory -- "$PWD/integrations/claude-code/mcp-stdio.sh"
claude mcp list
```

## Known limits of 3.1.1

- Do not merge and delete the same memories at the same time. The deleted text can stay in the merged
  memory although the delete says it is done. Delete the same ids again after the merge.
  If the deleted memory was itself a merge, delete the ids in `source_ids` of the new merged memory
  instead.
- Import the workflow files of this version with the update. Those from before 3.1.0 write to the store directly and can
  bring deleted text back.
