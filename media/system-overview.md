# bulletproof-memory 3.6.0: system overview

This page describes bulletproof-memory 3.6.0, released 2026-12-30. The [README](../README.md) and
[`docs/`](../docs/) are the reference; where they differ from this page, they are right.

## What it solves

LLM agents are stateless between sessions. Decisions, preferences and facts are gone when the
conversation ends. bulletproof-memory stores them, finds them again by meaning, and runs maintenance
on a schedule. You host it yourself.

## The parts

| Part | Host port | What it does |
|---|---|---|
| MCP server | 5681 (governance HTTP) | 81 MCP tools over stdio. The HTTP bridge exposes 12 of them by default, plus operator routes. |
| Dashboard | 8092 | Web interface over the same stores, with a light and a dark theme. |
| Qdrant | 6333 | Vector store for the hot, warm, short-term and long-term tiers, and for links between memories. |
| Postgres (pgvector) | 5432 | Cold tier (full-text search), episodes, transcripts, audit tables and n8n's own data. |
| Ollama | 11434 | Local embeddings (`nomic-embed-text`, 768 dimensions) and a local model for classification and workflows. |
| n8n | 5679 | 33 workflows: 31 on a schedule and 2 called by webhook only. |

The published ports listen on `127.0.0.1` by default. A small journal job also runs by default. Memgraph is
optional and only needed to move an existing graph into the system. Two of the 81 tools, `graph_query` and
`graph_time_travel`, are retired and answer an error.

## The five tiers

- **Hot, warm, short-term and long-term** are in Qdrant and are searched by meaning.
- **Cold** is in Postgres and is searched by text. Nothing in this release adds memories to it.

Everyday use is two tools: `memory_store` and `memory_recall`. `memory_store` writes a memory to the
long-term tier. `memory_recall` searches the vector tiers and the cold tier in parallel. A cold hit is
copied back to the warm tier.

## What the scheduled workflows do

- **Consolidation** (daily) copies long-term memories that are older than 24 hours and were used at
  least twice to the warm tier, and those older than 7 days that were never used to `memories_cold`. The originals stay.
- **Tier transfer** (daily) copies week-old warm memories to long-term. The warm copy stays.
- **Exact dedup** (daily) removes exact duplicates. Memories with an expiry date are left alone.
- **Expiry sweep** (daily) deletes what is past its expiry date in `claude_memories`, `short_term_memory` and
  `working_memory`. A memory of the level `sensitive` gets a date 90 days ahead, one of the level `restricted` one hour.
  When you name no level, the server sets it from the text.
- **Compaction** (every 6 hours) puts the oldest half (at most 50) of the short memories of one type, in a project
  with more than 50 of them, into one summary and deletes the originals. It takes only memories of at most 200 characters without an
  expiry date, and the summary has their whole text, with secrets masked.
- **Active pruning** (weekly) copies stale memories to a separate Qdrant collection, `memories_cold`.
  It deletes nothing, so the originals stay recallable.

These jobs do not delete pinned memories. You can switch each of them off in n8n; importing the workflows again switches them on,
except those that team mode keeps off.

The tool `memory_prune` is different: it moves memories to `memories_cold`. Recall does not search that
collection, and a daily job deletes a pruned memory after 90 days unless it is pinned.

## Guards

- **Pinning.** `pin_memory` keeps automatic jobs from deleting a memory. `memory_forget` still can.
- **Quarantine.** A write screen checks new memories. Text it holds goes to `memory_quarantine`, which
  recall does not search. Credentials that the screen recognises are masked.
- **Access per principal.** Each principal holds grants, such as `read`, `write` and `forget`. By
  default the assistant's session holds every grant. Set `BPM_ACCESS_DEFAULT=agent` in `.env` and run
  `docker compose up -d` to give it `read` and `write` only. This is the recommended setting, and the
  default from 4.0.0 on.

## Several people

This is off until you set it up. There are two ways:

- **One store for all** ([Team memory](../docs/TEAM-MEMORY.md)). A memory is private to the person who stored it,
  unless it is shared with its project. Its owner can take it back; what teammates read, or copied, stays with them.
  Private means hidden from teammates, not encrypted: whoever runs the memory server, and anyone with the store's keys
  or a backup, can read it.
- **Private memories on your own computer** ([Private memory](../docs/PRIVATE-MEMORY.md)). A separate team server, with
  `BPM_SHARED_ONLY=on` and a new, empty store, takes shared memories only. Three more tools reach it from your computer:
  `team_search`, `team_share` and `team_forget`. `team_share` shows you the exact text and asks first. The words of a
  `team_search` go to the team server.

## Deleting a memory

`memory_forget` first searches, then deletes the ids you name when you confirm. It needs the grant `forget`. It also deletes pinned memories.

**Without `collection`** a delete covers:

- the copies in the memory collections in Qdrant, also those under another id that name the memory as their source,
  and texts held in quarantine;
- the memory's row in the Postgres cold tier. If Postgres is set up and does not answer, the delete is no success;
- its part in summaries and merges. A summary that cannot be divided is deleted, or stays and is named in the answer;
- its text in earlier audit entries. The entry stays, with a fingerprint in place of the text;
- clear quotes in the notes of other memories. A note that may be a quote stays, and the answer names it.

**With `collection`** only that one collection is searched. Copies in other collections, held texts and, with one
exception, the notes of other memories stay as they are. To remove a memory everywhere, leave `collection` out from the start: once the last
copy is gone, a later delete cannot find what quotes it.

**Not covered in either case:** backups, links between memories, Memgraph, session transcripts, the optional copies in
Postgres, and text that says the same in other words. A quote of fewer than 20 characters can stay without being named.
Without team mode, the trails, session recordings, patterns and proposed skills that the workflows made from the
memory stay too.
Deleting a summary does not delete the memories it was made from.

When the answer is not a success, it says what is open; in most cases you repeat the same call. While a delete is running, the server starts no
move and no copy of a memory.

## Backup

```bash
bash init/backup.sh
```

It backs up Qdrant and Postgres and says whether the backup is complete. `.env` is not in it, so keep that file in a safe
place too. `bash init/restore.sh <folder>` restores both and replaces what is there now. A backup made before a delete
brings the memory back.

## Start it

```bash
git clone --branch v3.6.0 https://github.com/BulletproofSoftwareAI/bulletproof-memory.git
cd bulletproof-memory
# The compose file the release attaches, pinned to that release's signed images:
base=https://github.com/BulletproofSoftwareAI/bulletproof-memory/releases/download/v3.6.0
curl -fsSLO "$base/bulletproof-memory-docker-compose.yml"
curl -fsSLO "$base/bulletproof-memory-docker-compose.yml.sha256"
# Moves the file in only if its checksum matches (macOS: shasum -a 256 -c …):
sha256sum -c bulletproof-memory-docker-compose.yml.sha256 &&
  mv bulletproof-memory-docker-compose.yml docker-compose.yml
./install.sh
```

If the checksum does not match, stop: `install.sh` would then run the images of the previous release.

Then open the dashboard at `http://localhost:8092`. To connect Claude Code, run this from the same
folder while the stack is running:

```bash
claude mcp add --scope user bulletproof-memory -- "$PWD/integrations/claude-code/mcp-stdio.sh"
claude mcp list
```

## What is new in 3.6.0

- The dashboard has a dark theme. It follows the system's setting, or the suite's switch when the suite shows the dashboard.
- Small faults in answers, pages and workflows are corrected; the [changelog](../CHANGELOG.md) lists them.

**After an update, import the workflow files again.** From a version before 3.4.2, read "Before you update" of 3.4.2 in
the changelog first: the expiry sweep then deletes for the first time, also what has piled up.

## Known limits of 3.6.0

- The expiry sweep does not look at copies in the warm, hot and cold tiers, nor at learnings, procedures, trajectories and
  episodes. A recall deletes an expired memory that it meets, unless it is pinned.
- The integrity canary writes its results only after you add a Postgres credential in n8n.
- A backup reads the two databases one after the other. A memory stored in between can be in one and not in the other.
- In team mode, whoever runs n8n can read private memories.
- A server with `BPM_SHARED_ONLY` runs none of the shipped workflows, so their upkeep is missing there. An existing team store cannot be changed to it.
- An assistant with a shell can send text without `team_share`, and an `Elicitation` hook that you install can answer its question for you.
- Workflow files from before 3.1.0 write to the store directly, and a delete does not cover that.
