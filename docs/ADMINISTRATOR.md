# Administrator Guide — bulletproof-memory

Operating the memory system in production: architecture, configuration, backups,
upgrades, security hardening, monitoring, and runbooks. If you just want to install and
use it, start with the [Install Guide](INSTALL.md) and [How To Use](HOW-TO-USE.md).

---

## Architecture at a glance

The stack is seven services, plus Memgraph when you start the `graph` profile, orchestrated by
`docker-compose.yml`:

| Service | Image | Role | Host port (default) |
|---------|-------|------|---------------------|
| **qdrant** | `qdrant/qdrant` | Vector store — hot / warm / long-term / short-term tiers | 6333 → 6333 |
| **postgres** | `pgvector/pgvector:pg16` | Cold tier (FTS + trigram), episodes, transcripts, audit; also n8n's backing store. Schema: `packages/mcp-server/db/init` | 5432 |
| **ollama** | `ollama/ollama` | Local embeddings (`nomic-embed-text`, 768-dim) and local LLM (`MEMORY_LLM_MODEL`) | 11434 |
| **n8n** | `n8nio/n8n` | Runs the 33 maintenance workflows (31 scheduled) | 5679 → 5678 |
| **mcp-server** | `ghcr.io/bulletproofsoftwareai/bulletproof-memory-mcp-server` (built from `packages/mcp-server`) | MCP tools (stdio) + governance HTTP | 5681 |
| **memory-journal** | the mcp-server image | Scheduled journal cycle (hourly by default): verifies the journal chain against its last anchor and records changes made outside the server | — |
| **dashboard** | `ghcr.io/bulletproofsoftwareai/bulletproof-memory-dashboard` (built from `packages/dashboard`) | FastAPI web UI | 8092 |
| **memgraph** *(opt-in, profile `graph`)* | `memgraph/memgraph` | Only for moving an existing Memgraph graph into `memory_links` (the importer) or the stage-12 scripts. Not started by `docker compose up -d`; start it with `docker compose --profile graph up -d memgraph`. Memory links live in the Qdrant `memory_links` collection. | 7687 |

Persistent state lives in named Docker volumes: `qdrant_data`, `postgres_data`,
`ollama_data`, `n8n_data`, `memgraph_data`, `memory_journal_state`. **These volumes are your data** — back them
up (see [Backups](#backups)).

Both application containers run as **non-root** (`node` / `appuser`) and the dashboard
ships a `HEALTHCHECK`. Qdrant and Postgres have compose-level healthchecks that gate
`install.sh` and the `depends_on` ordering.

---

## Configuration reference

All configuration is environment-driven via `.env` (from
[`.env.example`](../.env.example)).

### Secrets

| Variable | Purpose | How to generate |
|----------|---------|-----------------|
| `QDRANT_API_KEY` | Auth for Qdrant; shared by init, server, dashboard | `openssl rand -hex 32` |
| `MEMPG_PASSWORD` | Postgres password | strong random |
| `N8N_ENCRYPTION_KEY` | Encrypts n8n's stored credentials | `openssl rand -hex 24` |
| `GOVERNANCE_API_KEY` | Guards the MCP governance HTTP endpoint (`:5681`) | `openssl rand -hex 32` |
| `WEBHOOK_API_KEY` | Guards the Claude Memory Gateway webhook (`x-api-key`) | `openssl rand -hex 32` |
| `BPM_AUDIT_KEY` | Makes the audit log's fingerprints of texts; the server and the dashboard need the same value. The stack starts without it too: then each process makes its own at its start | `openssl rand -hex 32` |
| `BPM_WORKFLOW_KEY` | Team mode only: opens the workflows' calls on the memory server for every person's records. Only `mcp-server` and `n8n` get it ([Team memory](TEAM-MEMORY.md#the-workflows-key)) | `bash init/ensure-secrets.sh` |
| `DASHBOARD_PASS_HASH` | Dashboard login (salted PBKDF2-HMAC-SHA256, 600k iterations) | see [INSTALL](INSTALL.md) for the generator. Only `pbkdf2_sha256$...` is accepted; a bare SHA-256 digest refuses every login |
| `SESSION_SECRET` | Dashboard session signing. Required: compose refuses an empty value and the dashboard refuses one shorter than 32 characters | `bash init/ensure-session-secret.sh` (install.sh runs it), or `python3 -c "import secrets;print(secrets.token_hex(32))"` |

> **There are no default secrets.** Compose refuses to start while any of these is
> empty, and `install.sh` generates the missing ones (`bash init/ensure-secrets.sh`). An
> install created by an older release may still hold the published placeholders (a
> `bpm-dev-...` Qdrant key, `memory`, `changeme-*`); `init/ensure-secrets.sh` names each
> one it finds. Rotate them: they are public.

### Ports

Every port is overridable (`QDRANT_PORT`, `MEMPG_PORT`, `OLLAMA_PORT`, `N8N_PORT`,
`GOVERNANCE_HTTP_PORT`, `DASHBOARD_PORT`, `MEMGRAPH_PORT`). Change these on collision with
existing services.

### Embeddings

`EMBED_MODEL` defaults to `nomic-embed-text` (768-dim). The MCP server and the n8n
workflows both read it. If you change it, you must re-initialize collections (dimensions
must match) — existing vectors are not automatically re-embedded.

---

## The scheduled workflows

31 of the 33 n8n workflows run maintenance on schedules (most encoded in their filenames;
the other two are webhook-only helpers) — **inside the n8n container**, so there is no host cron/launchd and scheduling is identical across
macOS, Linux, and Windows. Full catalog and timing: [`operations.md`](operations.md).

Administration:

- **View / pause / edit:** the n8n UI at `http://localhost:5679`.
- **Credentials:** one. The workflows read `QDRANT_API_KEY`, `GOVERNANCE_API_KEY`,
  `OLLAMA_URL`, `EMBED_MODEL` and `MEMORY_LLM_MODEL` from the n8n container environment;
  LLM steps call the local Ollama. The DRM canary's `Insert memory_health Row` node is an
  n8n Postgres node and needs a Postgres credential (see [INSTALL](INSTALL.md#post-install-steps)).
- **Re-import:** `bash workflows/import-workflows.sh` (idempotent). It imports the
  published version (`activeVersion`) of each export via `workflows/prepare-import.mjs`.
  This import has not been verified against every n8n 2.x release; check the n8n UI after
  an n8n upgrade.

Notable safety-relevant workflows: `memory-drm-canary` (integrity canary),
`memory-contradiction-check` + `memory-daily-conflict-resolver` (consistency),
`memory-red-team-scan` (adversarial), `memory-formal-verify`, and `memory-ttl-sweep`
(expiry).

**Where the workflows reach the memory server.** One setting, `MEMORY_SERVER_URL` in `.env` (default `http://mcp-server:5681`, the container of this stack). Write it without a slash at the end: some workflows put the path right after it, and the server does not know an address with two slashes. Set it when the server runs elsewhere, then run `docker compose up -d n8n`. Test it from inside n8n with a call that changes nothing:

```bash
docker compose exec n8n node -e 'fetch(process.env.MEMORY_SERVER_URL + "/governance/health", { headers: { "x-api-key": process.env.GOVERNANCE_API_KEY } }).then(async (r) => console.log(r.status, await r.text()), (e) => console.log("not reachable:", e.cause?.code ?? e.message))'
```

`200` and a line of JSON: it works. `401` or `403`: the keys of n8n and the server differ. `not reachable`: check the address, and that the server listens on an address n8n can reach (`mcp-server` in a compose network, not `127.0.0.1`).

**In [team mode](TEAM-MEMORY.md#the-n8n-workflows-in-a-team)** the workflows use `BPM_WORKFLOW_KEY` and the server reads and writes for all of them; the messages then name the setting to correct. What follows is one-person use.

**Six workflows have the memory server write for them:** tier transfer, active pruning, hippocampal consolidation, hot rehydration, compaction and hierarchical abstraction. The workflow chooses the memories, the server copies them or stores the summary. n8n needs `MEMORY_SERVER_URL` and `GOVERNANCE_API_KEY` for that; with an access policy, the principal of that key needs `read`, `write`, `all_projects` and `global_write`, and `forget` for compaction, which removes the originals.

When one of them shows as failed in n8n, its message says why:

| Message | What to do |
|---|---|
| `could not be reached`, `answered 401` or `403` | The address or the key: run the test above. |
| `answered 500` | The store or the embedding model did not answer; the server's log has the reason. |
| `answered 503` | Qdrant is older than 1.16 or its version cannot be read; see `moves` in the answer of the test above. |
| `... memories failed, and nothing is lost` | A delete was running, or the store or the embedding model did not answer (the server's log has the reason). The original is where it was; its copy may be there already. The next run tries them again. |
| `Not compacted: ... refused`, `Not stored: ... refused` | A memory it was made from changed meanwhile, or is held or being deleted. The next run reads them again. If it stays, look for a delete that is not finished: `memory_forget` with `mode: "search"` lists it. |
| `put its summary ... into quarantine`, `its summary is in quarantine already` | The originals are still there. One of the memories in the summary trips the write screen; the message names the ids of all of them. Look at these memories, and pin, change or delete the one that trips it: then the next summary is made without it. (The list of held memories shows only the first 300 characters of the summary.) Releasing or rejecting the summary does not end it. A run stores one summary and tries at most five: a held or refused one does not keep the next one waiting, but five of them do, and so does one that gets no usable answer (`answered 500`, for example); what comes after them waits for as long as that lasts. A summary that is in quarantine already is not put there again and is not one of the five, as long as it is among the first 500 entries of the list and the screen masked nothing in it; otherwise each run adds an entry for it, up to five in a run. |
| `the summary does not hold the whole text of every memory` | The server refused it and the originals are still there. The workflow in n8n is not the shipped one: import the workflows again. A compaction workflow from before 3.4.2 is refused too, but its message says that a memory was changed, pinned or removed. |
| `It is not known whether the summary was stored ...` | The server gave no answer, or one that does not say (`answered 500`). Look for a memory that begins with `[COMPACTED:` and is as old as the run: if it is there, its originals may be gone. |

The other workflows that change memories (exact dedup, conflict resolver, TTL sweep, and the expiry in tier transfer) write to Qdrant themselves.

**What the TTL sweep deletes.** Records past their `expires_at` in `claude_memories`, `short_term_memory` and `working_memory`: memories of the level `sensitive` (90 days) or `restricted` (1 hour), those promoted to short-term (24 hours), scratch entries (60 minutes unless `ttl_minutes` says otherwise) and preloaded copies (1 hour). The level can come from you or, when `memory_store` is called without one, from the automatic classification of the text. A memory without a date never expires, and a pinned one is never deleted. To keep a memory, pin it (`pin_memory`) before its date; a scratch entry cannot be pinned. Lowering the sensitivity in the dashboard gives the memory the date of a new one of that level (none for `internal` and `public`); raising it sets no date. Both change `claude_memories` only: warm and hot copies keep the old level and date. When an automatic step (consolidation cycle, move between the tiers, recall, release of a held memory) writes a copy over a memory that is there, the later of the two dates stays, and no date counts as later than any; the level can change with the copy, the date does not follow it. Exact dedup leaves memories with a date alone, so it never keeps one that expires in place of one that does not. The sweep writes no audit entry.

**What it does not delete.** Learnings, procedures, trajectories and episodes: their tools go on returning them after the date, and they cannot be pinned. An `expires_at` on one of them deletes nothing, also when its text was classified `restricted`. Copies in the warm, hot and cold tiers are not looked at either; tier transfer can bring an expired warm copy back to `claude_memories` until the next sweep. When a collection cannot be read, the run ends there as failed, and those after it wait for the next day.

**The daily conflict resolver** asks the local model about at most 100 memories at a time. Memories of one project and type stay together as far as that allows; two memories in different batches are not compared. The audit entry of a run says how many were read, in how many batches, and how many answers of the model could not be read. The model's own explanation is not kept.

---

## Backups

Your data is in two databases: Qdrant (the memories) and Postgres (cold tier, episodes, transcripts, audit, n8n). One
command backs up both while the stack runs:

```bash
bash init/backup.sh                  # or: bash init/backup.sh /path/to/folder
```

You see `Backup complete:` and the new folder, by default in `~/.bulletproof-memory/backups`:

```text
2026-01-31-030000/qdrant/<collection>-2026-01-31.snapshot     one file per collection
2026-01-31-030000/postgres.sql.gz
2026-01-31-030000/manifest                                    kind of server, and the SHA-256 of each file
```

If anything fails, the exit status is not 0 and the folder keeps `.partial` at the end of its name: that is not a
backup. Both databases are always those of this stack: when `QDRANT_URL` is set to another Qdrant, the command ends. Run it on
the machine of the stack: a Docker on another machine (`DOCKER_HOST` or a Docker context with `tcp://` or `ssh://`) is refused, by the
restore too. A local Docker socket that forwards to another machine is not recognised. On a server with `BPM_SHARED_ONLY` it also checks that they hold shared memories only, and leaves out what n8n keeps
([Private memory](PRIVATE-MEMORY.md#backups)). The setting counts when `.env` or the memory server's container has it, running or not; when that container cannot be read, there is no backup.
The two databases are read one after the other, so a memory stored in between can be in one and not in the other.
The command deletes no older backups. `.env` is not in it: keep that file in a safe place as well. Without its
`N8N_ENCRYPTION_KEY`, for example, n8n cannot read its stored credentials.

### Restore

Into a new installation of the same version, or over the one you have. **A restore replaces what is there now.** Nothing may
change the backup folder while it runs: the files are checked first and read again later. The
databases must be running:

```bash
bash init/restore.sh ~/.bulletproof-memory/backups/2026-01-31-030000
```

It looks at the whole backup first, and changes nothing when the manifest is missing, a file in it is missing or differs, or there is a
snapshot that is not in it. A stack with `BPM_SHARED_ONLY` takes only a backup that was made with that setting. Then it stops everything of this
stack but the databases, restores each Qdrant collection, then Postgres in one transaction, and starts again what it
stopped. You see `Restore complete:`.

The first error ends it, and the exit status is not 0. The programs that write then stay stopped, because the two databases may
not belong together. Do not start them: correct the cause and run the same command again. When it succeeds after that, start the rest
with `docker compose up -d`.

Stop programs of your own that write to these databases before. A collection that is not in the backup stays as it is.

Over an installation that went on after the backup, the `memory-journal` service then reports `tampered` with
`journal truncated`: its anchor file, in the volume `memory_journal_state`, knows later entries than the restored journal.
That is what a restore of an older state looks like to it, and it stays unhealthy until somebody moves that file away.

### What a backup holds

A backup of Qdrant holds all memory text, also in two internal collections that no page or tool shows:
`open_deletes` (what an unfinished delete still needs) and `earlier_wordings` (what memories said before an
edit, as long as the memory exists). Restore them together with the others: without `earlier_wordings` a
delete cannot find quotes of an earlier wording, and says so.

**After restoring Qdrant:** a backup made before a delete brings the memory back, with its earlier wordings. If the record of
the delete (`delete_started` in `audit_log`) is still there, a memory older than that delete, or one
without `created_at`, still counts as being deleted: recall finds it, but it is not moved, copied or
put into a summary. To remove it, delete it again. To keep it, store its text as a new memory and
delete the old one.

`bash init/backup-qdrant.sh` is the Qdrant part of the command alone.

Store backups off-box. Test a restore periodically — an untested backup is a hope, not a
plan.

---

## Upgrades

Run from the checkout. Set `v` to the release you move to (3.0.2 or later):

```bash
v=vX.Y.Z                       # the release to upgrade to
git checkout -- docker-compose.yml   # put back the repository copy the last install replaced
git fetch --tags origin
git checkout "$v"              # that release's source (a detached tag checkout, as installed)
base=https://github.com/BulletproofSoftwareAI/bulletproof-memory/releases/download/$v
curl -fsSLO "$base/bulletproof-memory-docker-compose.yml"
curl -fsSLO "$base/bulletproof-memory-docker-compose.yml.sha256"
# Moves the file in only if its checksum matches (macOS: shasum -a 256 -c …).
# If this prints FAILED, stop here: the lines below would run the previous release's images.
sha256sum -c bulletproof-memory-docker-compose.yml.sha256 &&
  mv bulletproof-memory-docker-compose.yml docker-compose.yml
docker compose pull            # fetch the images the release's compose file pins
docker compose up -d           # recreate changed services
# idempotent; Qdrant collections and indexes only. The init scripts read the keys from .env,
# as install.sh does; the subshell keeps those values out of your shell.
( set -a; . ./.env; set +a; bash init/run-init.sh )
bash packages/mcp-server/db/apply-schema.sh --compose   # idempotent; Postgres schema
```

This works from the state the README quickstart leaves (a tag checkout whose tracked
`docker-compose.yml` was replaced by the release's file) and from an older clone of `main`.
`git pull` does not: on a tag checkout it stops with "You are not currently on a branch", and
`git checkout <tag>` without the first line aborts because `docker-compose.yml` has local
changes. The first line discards every local edit to `docker-compose.yml`, so make your own
changes again after the `mv` (for example a commented-out `ollama` service). `.env`, the
volumes and `packages/mcp-server/keys` are untracked and are not touched.

**To 4.1.0: two checks for a dashboard behind a proxy.** With `DASHBOARD_TRUSTED_HEADER_FILE` set,
the dashboard does not start while its environment has `UVICORN_FORWARDED_ALLOW_IPS`, or
`UVICORN_PROXY_HEADERS` with a value that does not switch it off; remove the variable first. And the
strict `Content-Security-Policy` now applies in every mode, so scripts that a proxy adds to the pages
stop running, and styles, images and fonts it adds from another address are blocked.

**To 4.0.0 from an earlier version: decide what the assistant's session may do.** `.env` keeps the
`BPM_ACCESS_DEFAULT` it has. Without that line (or with an empty one) and without an access policy
file, the session now holds `read` and `write` only, where it held every grant before. The server
logs one line about it at start, and a refusal names the setting. To keep every grant, put
`BPM_ACCESS_DEFAULT=admin` in `.env` before `docker compose up -d`. What is refused without it, and
where a session started in `/` stores: [Per-principal access](#per-principal-access).

- `qdrant`, `postgres`, `ollama`, `n8n` and `memgraph` are pinned in `docker-compose.yml` to
  a version and its registry digest, so `docker compose pull` does not move them. To update one,
  change its tag and digest there. An n8n data volume written by a newer n8n than the
  pinned one may not start on the older version.
- `mcp-server` and `dashboard` are this repo's release images
  (`ghcr.io/bulletproofsoftwareai/bulletproof-memory-mcp-server` and `-memory-dashboard`),
  pinned the same way. A release's digests exist only once it is built, so the
  `docker-compose.yml` in each tag pins the previous release's two images, and the copy on `main` follows only after a release;
  the repository copy alone does not move you to the new release's images. From 3.0.2 on, each
  release attaches `bulletproof-memory-docker-compose.yml` (and its `.sha256`) pinned to its
  own images; the procedure above installs it.

- **Upgrading with Memgraph data.** From the release with the graph tools on `memory_links`, Memgraph is opt-in (compose profile
  `graph`): `docker compose up -d` no longer starts it, and the `graph_*` tools read and write
  the Qdrant `memory_links` collection instead. The `memgraph_data` volume is kept, so nothing
  is lost on upgrade, but edges that exist only in Memgraph are invisible until you copy them:
  1. Start Memgraph on its own: `docker compose --profile graph up -d memgraph`.
  2. Copy its edges into `memory_links`: `bulletproof-memory-memgraph-import --dry-run`, then
     `apply --mapping <file>`, then `verify` (exit 0 only when every convertible edge is in
     `memory_links`). Usage, the id and payload rules, the mapping and report files and the
     exit codes:
     [Memgraph link importer](../packages/mcp-server/docs/CONFIGURATION.md#memgraph-link-importer-moving-off-memgraph).
  3. Stop and remove the Memgraph container: `docker compose --profile graph rm -sf memgraph`
     (a stopped container still holds its volume). Remove the volume
     (`docker volume rm <project>_memgraph_data`) only after `verify` exited 0. The graph is
     not part of the backups above.
- The `init/*` scripts are idempotent — safe to re-run.
- Run `bash workflows/import-workflows.sh` and then `docker compose restart n8n` if a release adds/changes workflows. The import
  also switches on workflows that you had turned off by hand (in team mode, those that must stay off there stay off).
- **Going back to 3.1.x or older shows private memories.** 3.1.x starts on the same volumes and works, but it does
  not know owners: whoever has the dashboard password, `GOVERNANCE_API_KEY` or a session of that server then sees everybody's
  private memories, and people's own keys do not separate them. What is stored then has no owner. After upgrading again, the
  private memories are private again, and those without an owner belong to `BPM_UNOWNED_OWNER`. With several
  people on the store, do not go back; if you must, take the dashboard and the bridge out of reach first.
- **Back up first** (above) before any major version bump of Qdrant or Postgres.
- **Qdrant 1.16 or later is required** (the shipped compose file has 1.20.0). The server makes and changes copies under a condition that older versions do not check. With an older version, or while the version cannot be read, it does not copy or move a memory under its own id and refuses a quarantine release; the memory stays where it is. A version that could not be read is asked again on the next try. The log line starts with `[store]`, and `moves` in `GET /governance/health` says what to do. The key the server and the dashboard use must be allowed to create collections: `open_deletes`, `earlier_wordings`, `memory_quarantine` and `audit_log` are made when they are first needed. Without that right a delete answers `not_started` and an edit in the dashboard is not saved, unless `open_deletes` and `earlier_wordings` were made beforehand (vector size 4, distance `Dot`).
- **While a delete is at work, no move and no copy of a memory is started.** One that has started already goes on, and compares its copy with the memory once more after writing it. A tool answers "a delete is running", a scheduled job takes the memory at its next run, a recall answers as usual but does not promote, and preload and federation leave the memory out. Summaries, merges and releases look only at the memories they use. A delete that takes long says once a minute that it is still at work; one that has not done so for ten minutes was broken off and holds up nothing (a repeat starts the ten minutes again). Repeat it to finish it. One limit: a new note that is added to a memory in the few milliseconds between the last look at it and its removal from the old place can be lost. And do not merge memories with `memory_organize` while they are being deleted: see "Known limits" of 3.1.0 in the changelog.
- **Deleting a summary or a merged memory does not delete the memories it was made from.** Their texts can still be in other summaries and notes. The answer names them (`sources_not_deleted`, or `other_text_removed` when their text went from a merged memory together with the deleted text); delete them by id to remove those texts too. A merge removes its originals, so they may be gone already, but an id it lists can still be deleted: its part goes from the merged memory and from what quotes it. If you want to delete both, delete the originals first: after the merged memory is gone nothing says any more what an original said.
- **Held texts are compared with the record of finished deletes** at the start of the server, once an hour and before each `memory_forget` delete. One that belongs to a deleted memory is removed; a held summary loses only that part. A held text whose parts cannot be told apart is named in the log (`[store]`, "reject it") and stays until it is rejected. A delete in the dashboard and `cascading_delete` do not start this look; it follows within the hour. In the same step the notes in several copies of one memory are compared: where a delete has replaced a note by its digest in one copy, it is replaced in the others too.
- **A delete can name a merged memory it could not split** (`merged_to_check`). That happens with merges made before 3.1.0 whose text can be divided in more than one way, when it is the last place that has the text of the deleted memory or of another one. Nothing is removed from it. Store the part you want to keep as a new memory, delete the merged memory, and repeat the delete. Do not edit the merged memory instead. An entry with `not_read` is different: the store could not say whether the other memories still exist. Nothing is removed there either, but then only repeat the delete; do not delete the merged memory by hand.
- **A delete can say that a text is no longer available.** It was started before, stopped before it had read the text, and by now neither the memory nor its text is there. Quotes in other records cannot be looked for then. Search for words from it and delete what you find. The answer says this once, and the delete is closed; it is not in the list of unfinished ones any more.
- **A delete can name notes of other memories that may quote the deleted one** (`may_quote`: memory and field, for a place in the audit log also `entry_id`; not the text). The list can also hold audit entries: the entry of an edit of another memory, and an entry in which a UUID from the deleted text stands under an id key. A note belongs to its own memory, so it changes only for a clear quote; everything else stays. A quote of a text that was made from several memories (a summary, a merge, also in the wording it had before an edit) stays as well: the words can be those of a memory you still have. Look at the notes that are named, and delete or change the memory they belong to if the words should go. A quote of fewer than 20 characters in a row can stay without being named. `may_quote_count` is the full count; the list shows the first 50.
- **A delete can name another delete that is not finished and still keeps text of the memory** (`kept_for_unfinished`). Repeat that one.
- **A delete can say that it did not look for an earlier wording** (`earlier_wording_not_checked`). The memory was edited in the dashboard, and what it said before was not kept (an edit by an earlier version of which the log has no text any more, or one that an earlier delete has used already), or `earlier_wordings` could not be read. In the last case the delete is not finished: repeat it. Else, if another memory may quote that wording, search for it and delete or change that memory.

### Removing a memory that contains a credential

An answer that contains one of the server's own credentials is refused whole (`credential in answer`), so
`memory_forget` and the dashboard cannot delete such a memory: they read it first. From 4.2.0 on this command can. It
never shows what a memory says. Find the ids, look where one is stored, then delete it:

```bash
docker compose exec mcp-server node dist/forget-by-id-cli.js --find
docker compose exec mcp-server node dist/forget-by-id-cli.js <id>
docker compose exec mcp-server node dist/forget-by-id-cli.js <id> --confirm
```

- Without `--confirm` nothing is changed. With it the delete cannot be undone.
- `--find` knows only the credentials that this process holds. A memory with any other secret is deleted
  the same way, by its id. It reads the memory collections and the cold tier, not the mirrored episodes in
  Postgres (`memory.episodes`): a row that is left only there is not listed.
- It deletes what `memory_forget` deletes without `collection`: every copy in the memory collections and
  the cold tier, its part of summaries, and also its row among the mirrored episodes. Any memory can be
  deleted by its id, whoever it belongs to: the command is for whoever runs the server.
- Exit code 0 is done. 1 means not found, not finished, or deleted with something left to check: the output
  says what, and which command to run. 2 is a wrong call.
- If Postgres did not answer, the output names every id whose mirrored row may be left, those of copies
  too. Run the command for each of them, but look first without `--confirm`: the id may belong to another
  memory by now. A mirrored row stays when a newer memory has its id, or when that is not known.
- **Replace the credential as well.** The command does not reach session transcripts and session files, the
  other opt-in Postgres mirrors, Memgraph, backups and snapshots, or what was already sent elsewhere.

### Cleaning old audit entries

New audit entries and recall records hold fingerprints instead of memory text. Entries that earlier
versions wrote stay as they are until you clean them. An upgrade never does that by itself. First count:

```bash
docker compose exec mcp-server node dist/audit-clean-cli.js
```

It prints how many entries were read, how many hold text (by action) and how many recall records do, how
many hold a plain `sha256` of a text (a delete of an earlier version left those), and ends with
`Nothing was changed.` To clean them, with `BPM_AUDIT_KEY` set (`init/ensure-secrets.sh` makes one):

```bash
docker compose exec mcp-server node dist/audit-clean-cli.js --apply --backup /tmp/audit-backup.jsonl
docker compose exec -T mcp-server cat /tmp/audit-backup.jsonl > audit-backup.jsonl
docker compose exec mcp-server rm /tmp/audit-backup.jsonl
```

- The backup is written and read again before the first change. It must be a new file.
- **The backup holds the old text.** Keep it where only you can read it, and delete it when you no longer
  need it: a later `memory_forget` does not reach it. It has the entries but not their vectors, and there
  is no command that puts it back.
- **Plain digests get the key put over them:** `sha256` becomes `hmac-sha256` of that digest, in the audit entries and in
  the recall records. Nobody can check a guessed text against them without the key any more. Two old entries about the same
  text still match each other, but not a new entry about it. Digests of the program's own data (a version, a configuration) stay.
- Entries that an unfinished delete still needs, and entries that changed meanwhile, are left and counted.
  Run the command again later for those.
- **The tables `operational.audit_log`, `audit.security_events` and `memory.journal` in Postgres are not cleaned.** They are
  append-only and refuse every change, so their older rows stay as they are, plain digests included.
  In `operational.audit_log` texts in older rows are plain `sha256:` digests, and rows that versions before 3.1.0 wrote with
  `STAGE_8_DUAL_WRITE=true` can hold the full text. New rows have keyed fingerprints, also for typed reasons.
- **The proof database is not cleaned either** (SQLite under `PROOF_STATE_DIR`). For a governed action it has `args_hash`, a plain
  SHA-256 of the details of the audit entry. In proofs from before 3.3.0 these details had readable text, so a guess of all of
  them can be checked; in newer ones they have fingerprints. The proofs are signed, so changing a hash would break them.
- **Links are not cleaned.** What older automatic links in `memory_links` hold is in MCP-TOOLS ("What a delete does not erase").
- In team mode the command cleans everybody's entries. The backup then has the old text of everybody, private memories included.
- Actions, times, ids, names and the typed reasons of the actions listed in
  [MCP-TOOLS](../packages/mcp-server/docs/MCP-TOOLS.md) ("Entries hold fingerprints, not text") stay. Undoing a rollback does not need the old text.
- What a memory said before an edit moves from its audit entry to the internal collection `earlier_wordings`, so
  a later delete still finds quotes of it. It goes with the memory.

### Going back to 3.2.0

3.2.0 starts on the same data and needs no change to it, but it does not know the `hmac-sha256:` fingerprints. Go back
with the server and the dashboard together. For 3.1.2 the same holds, and the warning about private memories above.

- It writes new audit entries and recall records with their text again. After the next update, count and clean once more.
- It takes a fingerprint for an ordinary text. A delete may replace one by a `sha256:` digest and count that entry as
  changed (`audit_entries_stripped`, `recall_traces_stripped`). No memory is affected.
- It does not know the collection `earlier_wordings`. After an edit that was made with the newer version, a delete does
  not find quotes of the earlier wording and does not say so, nothing removes the kept wordings, and the dashboard lists
  the collection like any other. In team mode a kept wording is then still shown only to the owner of the memory. If you stay
  on the older version, delete that collection.
- In team mode, 3.2.0 cannot compare the fingerprint in the entry of a delete. A private copy that a teammate's delete did
  not reach can then be shared again, when the memory was not shared at the time of that delete.
- Cleaned entries stay cleaned. The workflows of 3.3.0 work with 3.2.0 too.

---

## Running in a hardened container

For a deployment that runs the server and the dashboard with a read-only root, as a
non-root user, with secrets as files and no internet. Everything here is opt-in: with none
of these variables set, both behave as the compose stack above does. No variable below
except the `*_FILE` ones contains `PASS`, `SECRET`, `TOKEN`, `KEY`, `AUTH` or `CREDENTIAL`,
so a deployment that allows such names only as `*_FILE` paths can set them directly.

### Credentials from files (`*_FILE`)

Each credential below can be read from a file named by `<NAME>_FILE` instead of `<NAME>`:

| Process | Names |
|---------|-------|
| MCP / governance server, `bulletproof-memory-init` | `QDRANT_API_KEY`, `GOVERNANCE_API_KEY`, `CLAUDE_MEMORY_PG_PASSWORD`, `A2A_GATEWAY_API_KEY`, `BPM_AUDIT_KEY`, and the connection parts `CLAUDE_MEMORY_PG_USER`, `CLAUDE_MEMORY_PG_DB` |
| Dashboard | `DASHBOARD_PASS_HASH`, `SESSION_SECRET`, `QDRANT_API_KEY`, `MEMPG_PASSWORD`, `DECISIONS_PG_PASSWORD`, `BPM_AUDIT_KEY`, `DASHBOARD_READ_TOKEN` (file only, see below), and the connection parts `DASHBOARD_USER`, `MEMPG_USER`, `MEMPG_DB`, `DECISIONS_PG_USER`, `DECISIONS_PG_DB` |

- The value is the file's content with trailing CR/LF removed.
- An empty `<NAME>_FILE` counts as unset.
- `<NAME>` and `<NAME>_FILE` both non-empty is an error. An empty `<NAME>` next to
  `<NAME>_FILE` is not.
- A file that is missing, unreadable, not a regular file or larger than 64 KiB is an error.
- **No symbolic link anywhere in the path.** This covers the file itself and every
  directory above it, from `/` down:
  - A relative path is taken from the working directory. The path is not resolved: `.`
    and empty components are ignored, and a `..` component is refused.
  - Each directory is opened in turn with `O_DIRECTORY | O_NOFOLLOW`, so the process
    must be able to open (read) every directory on the path. The file is opened with
    `O_NOFOLLOW | O_NONBLOCK` (a FIFO cannot hang the start). Every check below runs on
    that open descriptor.
  - A refusal names the variable and the component that is a link, e.g.
    `QDRANT_API_KEY_FILE: /tmp is a symbolic link; no part of a secret file's path may be
    one (give the real path)`. It never names the content.
  - A platform without `O_NOFOLLOW`, `O_NONBLOCK` or `O_DIRECTORY` refuses every
    `<NAME>_FILE`.
  - The dashboard walks the path one descriptor at a time (`openat`). The server cannot
    (Node has no `openat`). It opens each directory, then the file, then checks that the
    path still leads to the opened file through the same directories. A process that can
    write in one of those directories, and swaps it for a link twice within that window,
    is not caught. Such a process could already put a file of its own at the path.
- **Platform links.** On macOS, `/tmp`, `/var` and `/etc` are symbolic links into
  `/private`, so `/tmp/qdrant-key` is refused. Give the real path: `/private/tmp/qdrant-key`
  (`realpath` or `pwd -P` prints it). Docker and Compose secrets
  (`/run/secrets/<name>`) are regular files in a real directory and work as they are.
- **Kubernetes Secret volumes.** These publish each key as a link (`<mount>/<key>` →
  `..data/<key>`, and `..data` → a timestamped directory), so `<mount>/<key>` is refused.
  Supported ways:
  - mount the key as a single file with `subPath` (`mountPath:
    /run/secrets/qdrant-api-key`, `subPath: qdrant-api-key`). It is then a regular file.
    Kubernetes does not update a `subPath` mount when the Secret changes, so restart the
    pod to rotate;
  - or copy the key from the volume into an `emptyDir` with an init container, `0400`.

  Pointing at the timestamped directory behind `..data` works only until the next update
  renames it.
- **Mode rule:** refused when `mode & 0o007` is non-zero (any permission for others) or
  `mode & 0o022` is non-zero (group or others may write). Group read is allowed, so a
  secret shared through a group (0440 in a 0750 directory) works. Accepted: 0400, 0440,
  0600, 0640. Refused, for example: 0644, 0604, 0660, 0444, 0666.
- Files are read once, at start.
- A value read from a file is not copied into the environment, so child processes never
  see it.

**Where a credential may be sent.** Every credential the server or the dashboard sends
to another host is bound to a list of allowed hosts. The list is checked at start,
before any `*_FILE` is read:

| Credential | Destination (unset) | Allowed hosts when `<NAME>_ALLOWED_HOSTS` is unset |
|------------|---------------------|-----------------------------------------------------|
| `QDRANT_API_KEY` | `QDRANT_URL` (server `http://localhost:6333`; dashboard `config.yaml`, `http://qdrant:6333`) | from `QDRANT_API_KEY_FILE`: `localhost`, `127.0.0.1`, `::1`, `qdrant` |
| `A2A_GATEWAY_API_KEY` | `A2A_GATEWAY_URL` (`http://127.0.0.1:8100`) | from the file: `localhost`, `127.0.0.1`, `::1` (the stack runs no gateway service) |
| `CLAUDE_MEMORY_PG_PASSWORD` | `CLAUDE_MEMORY_PG_HOST` (`127.0.0.1`) | from the file: `localhost`, `127.0.0.1`, `::1`, `postgres` |
| `MEMPG_PASSWORD`, `DECISIONS_PG_PASSWORD` (dashboard) | `MEMPG_HOST` (`postgres`), `DECISIONS_PG_HOST` (`localhost`) | from the file: `localhost`, `127.0.0.1`, `::1`, `postgres` |
| `GOVERNANCE_API_KEY` (dashboard; the server receives it) | `GOVERNANCE_URL` (`http://mcp-server:5681`): the memory edit route's write screen | from the file: `localhost`, `127.0.0.1`, `::1`, `mcp-server` |

| Credential from | `<NAME>_ALLOWED_HOSTS` | Sent to |
|-----------------|------------------------|---------|
| `<NAME>_FILE` | unset or blank | the defaults above only |
| `<NAME>_FILE` | set | the hosts listed only (separators alone list none: refused) |
| `<NAME>` (plain variable) | unset or blank | anywhere, as before (not checked) |
| `<NAME>` (plain variable) | set | the hosts listed only |

- Hosts are comma- or whitespace-separated names or IP literals, compared
  case-insensitively (`[::1]` equals `::1`). A Unix-socket directory for a Postgres host
  is compared as written, so list it to use one with a password file.
- A URL destination must be `http://` or `https://` with no user name or password.
- A refusal stops the start with one line naming the variables, never a value or the
  destination. Nothing is read or sent.
- A request carrying a credential never follows a redirect.
- `GOVERNANCE_API_KEY`, `DASHBOARD_PASS_HASH`, `SESSION_SECRET` and
  `DASHBOARD_READ_TOKEN` are received, never sent, so they are not bound.
- `bulletproof-memory-init` keeps its own rule (`BPM_INIT_ALLOWED_HOSTS`, below).
- The table and its cases are shared by both processes:
  `packages/mcp-server/tests/fixtures/credential-hosts.json`.

**No backend text in errors or logs.** A store or gateway that received a credential
can send it back in its error text (a Qdrant error body, a PostgreSQL error after a
cleartext-password request). So the text of an error, a tool result, a dashboard
response and every log line is built from a fixed vocabulary: the operation, the
transport, an HTTP status, a SQLSTATE, an errno code, `timeout` or `error`
(`src/backend-error.ts`, `app/backend_errors.py`). The server keeps the prefix
`Qdrant error: <status> `. An error answer's body is discarded unread. Driver messages are
dropped where the driver hands them over (every pg pool and client).

A successful answer is text from the remote too: a body that is not JSON (a parse error
quotes it), or JSON whose id, score, count or status is not one. Every 2xx body is read,
parsed and shape-checked behind one boundary (`readJsonAnswer`; for Qdrant
`readQdrantAnswer` and `qdrantAnswerOk`; in the dashboard `_qdrant_answer` and
`qdrant_answer_ok`). A failure is the class `malformed answer`, e.g. `Qdrant error: 200
malformed answer (POST /collections/:x/points/search)`. A point's payload, a completed
A2A job's output and collection names are stored data: they are returned as data, with
one exception.

**A credential carried as data.** A string of the right type passes every shape check: an
agent card's `name`, a memory's `content`, a job's output, a row's text cell. A remote that
was sent a credential can put it there. So an answer that contains a credential the
process holds is refused whole, with the class `credential in answer`
(`echoesCredential` in `src/backend-error.ts`, `echoes_credential` in
`app/backend_errors.py`):

- Where: `readJsonAnswer` (every Qdrant, Ollama and Rekor answer of the server), the A2A
  gateway transport (the answer is dropped like a body that is not JSON, and stderr gets
  `[a2a-gateway] answer dropped (credential in answer)`), every result of a guarded
  PostgreSQL pool, and in the dashboard `_qdrant_answer` and the connection class of both
  PostgreSQL pools (`GuardedConnection`: fetch, fetchrow, fetchval, fetchmany, execute).
- Which credentials: every one the process holds, whichever backend it was sent to. The
  server: `QDRANT_API_KEY`, `GOVERNANCE_API_KEY`, `CLAUDE_MEMORY_PG_PASSWORD`,
  `A2A_GATEWAY_API_KEY` (from the variable or its `_FILE`), a key a gateway transport was
  built with and a pool's password. The dashboard: `QDRANT_API_KEY`, `MEMPG_PASSWORD`,
  `DECISIONS_PG_PASSWORD`, `SESSION_SECRET` (set or generated) and `DASHBOARD_READ_TOKEN`.
- Which forms: the value itself in any letter case, URL-encoded (`%XX`, and `+` for a
  space), hexadecimal, the text of a JSON string, and base64 or base64url at any byte
  alignment inside a longer value. A number is compared as its digits (an all-digit key
  can come back as a score or a count), and the body is compared as text as well, before
  parsing. Strings are compared after parsing, so `\u` escapes in
  the body make no difference. Object keys are read too.
- What the caller sees: `Qdrant error: 200 credential in answer (POST
  /collections/:x/points/search)`, `postgres query failed (credential in answer)`, or for
  the gateway the same result as an unusable answer (discovery lists `gateway` under
  `sources_unavailable`).
- Not covered: a credential shorter than 8 characters (it would match ordinary text), one
  split across two fields, any other transformation (reversed, compressed, encrypted,
  encoded twice), and the operator commands `bulletproof-memory-init` and the polarity
  backfill and propagate commands, which were not changed.
- What it costs: a stored memory whose text contains one of the server's own credentials
  makes every read that returns it fail until that memory is deleted, from 4.2.0 on with the command in
  [Removing a memory that contains a credential](#removing-a-memory-that-contains-a-credential)
  (the dashboard reads a memory before it deletes it, and is refused too). A key that is
  an ordinary word of 8 or more characters does the same for every memory that contains
  the word. Use generated keys.

**Where backend text could appear** (paths under `packages/mcp-server/src/` and
`packages/dashboard/app/`; "cred": the remote receives a credential):

| Site | Backend | Could carry text | Now |
|---|---|---|---|
| `index.ts` qdrantRequest (every server Qdrant call: its own and those of the modules given it as a dependency) | Qdrant, cred | 2xx parse error; ids, counts, statuses | `readQdrantAnswer` (changed: the finding) |
| `index.ts` getCachedCollectionCount | Qdrant, cred | `res.json()`; a count that is text | `readQdrantAnswer`; a non-2xx body cancelled (changed) |
| `stigmergy-tools.ts` qdrantFetch | Qdrant, cred | 2xx parse error; hit id, score | `readQdrantAnswer` (changed) |
| `advanced-memory.ts` createGatewayRequest | A2A gateway, cred | 2xx non-JSON body kept as `bodyText` | dropped, `bodyText` always null (changed) |
| `advanced-memory.ts:3648, 3726, 4084, 3122, 3133` | A2A gateway, cred | `detail`; a bad `job_id` (quoted and recorded); job status; job error text | fixed phrases, lengths only, status `other` (changed) |
| `guardrail-proofs.ts` publishToRekor | Rekor, no cred | parse error and entry uuid logged and stored | `readJsonAnswer` + hex uuid, integer logIndex (changed) |
| `index.ts` generateEmbedding, `stigmergy-tools.ts` embed | Ollama, no cred | parse error (stigmergy threw it); an embedding that is text | `readJsonAnswer` + list of finite numbers (changed) |
| `index.ts` ollamaGenerate | Ollama, no cred | parse error | `readJsonAnswer`, failures are `null` (changed; was silent already) |
| `index.ts` rerankDocuments, probeRerankHealth | rerank service, no cred | parse error, shape | already a class only (`safeBackendError`), shape checked; unchanged |
| `constitutional-monitor.ts:514`, `dx-tooling.ts:2039`, `polarity.ts:309, 672` | Ollama, no cred | parse error | caught silently or to a fixed outcome; unchanged |
| `postgres-cold.ts`, `postgres-mirror.ts`, `recall-trace.ts`: getPool | PostgreSQL, cred | driver message, a row the driver cannot parse, a query-time ErrorResponse | `guardPgPool` (every rejection a BackendError with the SQLSTATE); unchanged, now tested |
| `store-init.ts:185, 617` | Qdrant and PostgreSQL, cred | bodies, driver messages | status, SQLSTATE or errno only; unchanged |
| `memgraph-link-import.ts` (`httpLinkStore`, `ollamaEmbedder`, `boltGraphSource`) | Qdrant, Memgraph (Bolt), cred; Ollama, no cred | bodies, driver messages | HTTP status, Bolt error code or errno only (added with the tool) |
| `polarity-backfill-cli.ts:370`, `polarity-tunnel.ts:346` | Qdrant, cred | parse error | `null` on failure, shapes checked by the callers; unchanged |
| `lib/mgconsole-parser.ts:68, 150` | Memgraph, no cred (docker exec) | stdout of a failed query | fixed phrase (150 changed) |
| `main.py` _qdrant_answer | Qdrant, cred | 2xx JSONDecodeError into routes; ids, counts, offsets | `qdrant_answer_ok`, else a fixed error answer (changed) |
| `main.py` embed_text | Ollama, no cred | an embedding that is text | list of numbers only (changed) |
| `main.py` BackendErrorBarrier | any | an exception escaping a route (asyncpg message, detail, hint) logged by the server | class and route template only, 500 fixed body (added) |
| `routes_extended.py` api_sessions | PostgreSQL, cred | `log.exception` traceback | class only (changed) |
| `discovery.py` list_collections, list_pg_tables | Qdrant, PostgreSQL | shapes | through `_qdrant_answer` and the barrier |
| `init/init-qdrant.sh`, `init-collections-v3.sh`, `init-session-transcripts.sh`, `init-evo-indexes.sh` | Qdrant, cred | bodies printed (`jq .`, raw, `head -c 200`) | `HTTP <code>`; numbers or names only (changed) |
| `integrations/claude-code/hooks/*.sh`, `init/backup-qdrant.sh` | Qdrant, cred | parse errors | `2>/dev/null`; output is stored data; unchanged |

Tests: `tests/backend-answer-leak.test.ts`, `tests/init-scripts-backend-text.test.ts`,
`tests/test_backend_answer_leak.py` (one case per backend kind, a non-JSON 2xx body and a
well-formed body of the wrong shape, both carrying the credential).

**Placeholder refusal.** Two checks run before anything reads a setting:

- A value from a `*_FILE` is refused when it is empty or whitespace-only. A credential is
  also refused when it is a placeholder. Connection parts are checked for emptiness only.
- `BPM_REQUIRED_VARS` lists names (comma- or whitespace-separated) that must be set
  (environment or file), non-empty and, for credentials, not a placeholder. A name the
  process does not read is refused, so a typo cannot drop a check.

A placeholder is, trimmed and in any case:
- one of `changeme`, `change-me`, `change_me`, `changeit`, `password`, `passwd`,
  `secret`, `admin`, `memory`, `postgres`, `example`, `placeholder`, `test`, `default`,
  `todo`;
- anything containing `change-me`/`changeme`/`change_me`/`change me`;
- anything starting `bpm-dev-`, `your-` or `your_`;
- anything containing a `<…>` template slot;
- a value made only of dots, `x` or `*`.

**Errors.** Every refusal is one line naming the variable (and, for the mode rule, the
octal mode), never the value or the path.
The process exits with status 1, or 2 for `bulletproof-memory-init`.

### Initialising the stores without bash

`bulletproof-memory-init` (`dist/store-init.js` in the server package) replaces
`init/run-init.sh` where bash, curl, jq and openssl are absent. It needs only Node, has no
dependency the server does not already have, and never puts a credential in argv (the
Qdrant key travels in the `api-key` header, the Postgres password in the Postgres
protocol, and neither is printed).

```bash
bulletproof-memory-init [all|postgres|qdrant] [--check]
```

- **`qdrant`** creates what `init/run-init.sh` creates: the 13 collections
  (`claude_memories`, `short_term_memory`, `working_memory`, `memories_hot`,
  `memories_warm`, `memories_cold`, `episodes`, `learnings`, `benchmarks`, `procedures`,
  `trajectories`, `memory_links`, `session_transcripts`; 768-dim, Cosine) and their
  payload indexes. Existing ones are left alone. A collection or index of another shape
  is an error and is never recreated.
- **`postgres`** applies `db/init/NNN_*.sql` in order, one transaction per file, under an
  advisory lock, as `CLAUDE_MEMORY_PG_USER`. Every file is idempotent.
- **`--check`** changes nothing (it issues catalog `SELECT`s only) and exits 0 only when
  everything a run would create exists as the right kind of object. For Postgres these
  are the extensions, schemas, tables, views, added columns, triggers, indexes and
  functions the SQL files declare. It checks that each exists as the right kind, not its
  definition: a CHECK constraint, a function's body and an index's predicate are not
  compared, so an install that ran an older version of a stage can pass `--check`. Apply
  (which re-creates them) to bring such an install level:
  - a table must be a table (`pg_class.relkind` `r` or `p`); a view, sequence or index
    of that name is reported missing;
  - an index must be an index (`i` or `I`) on the table its `CREATE INDEX` names;
  - a function must be a function (`prokind` `f`) with the declared input argument
    types (`to_regprocedure`) and names (`pg_get_function_identity_arguments`). It is
    reported with its signature, e.g. `missing function
    audit.prune_recall_traces(retain_days integer)`;
  - a view must be a view (`v`);
  - a column added by `ALTER TABLE … ADD COLUMN IF NOT EXISTS` must be a live column of
    that table, e.g. `missing column memory.session_transcripts.remediation_rounds`;
  - a trigger must exist on the table its `CREATE TRIGGER` names, not be disabled, and
    execute the function the file names.

  An object of the right name but the wrong kind is not replaced by an apply either:
  `IF NOT EXISTS` skips the name, so the run ends `incomplete after apply` (exit 3) until
  you remove the stand-in. For Qdrant, each collection's vector size and distance and
  each payload index's type are compared.
- **Allowed hosts, checked before any credential is read:**
  - `BPM_INIT_ALLOWED_HOSTS` lists the only hosts a credential is sent to:
    comma- or whitespace-separated host names or IP literals, compared
    case-insensitively and exactly (`[::1]` equals `::1`). A Unix-socket directory for
    `CLAUDE_MEMORY_PG_HOST` is compared as written.
  - Unset or empty, it is `localhost`, `127.0.0.1` and `::1`. A stack sets its service
    names, e.g. `BPM_INIT_ALLOWED_HOSTS=postgres,qdrant`.
  - The host of every endpoint the run uses must be listed, whatever the scheme.
    `QDRANT_URL` must also be `http://` or `https://`, with no user name or password in
    it. Plain http is therefore allowed only to a listed host. Use https, or a host on a
    private network, wherever the path leaves the machine.
  - A refusal is exit 2: nothing is sent and no `*_FILE` is opened.
- **Never as a superuser:** the first Postgres query reads the connected role's
  `rolsuper`. A superuser, or a role that cannot be checked, is refused (exit 2) in apply
  and in `--check`.
- **Output:** a backend's own text is never printed, because a hostile server can put the
  credential there. You get the HTTP status, the SQLSTATE or the errno code, and the
  names of objects the initialiser itself knows (a size, distance or index type is
  printed only when it is a documented value).
- **Exit status:** 0 done or present; 1 something missing (`--check`); 2 usage or
  configuration, including a host not allowed or a superuser role; 3 a store failed or
  is unreachable (safe to retry).
- **Reads:** `BPM_INIT_ALLOWED_HOSTS`, `QDRANT_URL`, `QDRANT_API_KEY[_FILE]`,
  `CLAUDE_MEMORY_PG_HOST` (default `127.0.0.1`), `CLAUDE_MEMORY_PG_PORT` (5432),
  `CLAUDE_MEMORY_PG_USER[_FILE]`, `CLAUDE_MEMORY_PG_DB[_FILE]`,
  `CLAUDE_MEMORY_PG_PASSWORD[_FILE]` and `BPM_REQUIRED_VARS`.

**Superuser prerequisite.** Do this once, as a Postgres superuser, before the first
`postgres` run. The `memory` role itself needs no superuser or `CREATEDB`.

```sql
CREATE ROLE memory LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '…';
CREATE DATABASE memory OWNER memory;
\connect memory
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS vector;     -- pgvector must be installed in the server
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS btree_gin;
```

These are the extensions `db/init/000_init.sql` names. The initialiser then runs `000`
as `memory`: the extensions already exist, so it only creates the `audit`, `memory` and
`operational` schemas, owned by `memory`. With an extension missing it stops before any
DDL and says so.

To keep the password out of the server log, set it with psql's `\password memory` or
from a file, not inline.

**Lifecycle and telemetry schema (migration stages 14 to 20).** `db/init/008_memory_lifecycle.sql`
and `009_telemetry_schema.sql` carry what the one-off scripts in
`packages/mcp-server/scripts/migrations/stage-14` … `stage-20` create. They are generated
from those scripts' SQL (`npm run db:compose-init`; a test fails if they drift), so a fresh
install and an upgraded one end with the same schema. On an install that ran all of the
stages by hand, they change no row. On one that ran only some, or none, the stages it
missed run their own one-off backfills, as the scripts would have: for example stage 14
sets a missing `expires_at` to `recorded_at` + 14 days, which can make old transcripts
eligible for purge at once. Each run drops and re-adds the stages' CHECK constraints (each
re-checks the whole table) and rebuilds the state-guard trigger, so it needs the role that
owns `memory.session_transcripts` and holds an exclusive lock on it for as long as those
checks take: brief on a small table, longer on a large one. `bulletproof-memory-init` and
`db/apply-schema.sh` apply each file in a single transaction.

They differ from running the stage scripts by hand in three ways:

- The guards the scripts ran before their SQL run as SQL. A guard that finds data the
  stage must not overwrite stops the file. Nothing in that file is changed (each file is
  one transaction), and the initialiser prints
  only the SQLSTATE:

  | SQLSTATE | Stage | Meaning; what to do |
  |----------|-------|---------------------|
  | `BP141` | 14 | A `memory.session_transcripts` row has a NULL `session_id`. Give it one or delete it. |
  | `BP151` | 15 | A row has `archived_at` without `archive_ref`, or the reverse. Reconcile it by hand. |
  | `BP152` | 15 | `memory.session_concepts` exists without a column the stage declares. Reconcile it by hand. |
  | `BP171` | 17 | A verified concept's `verification` is NULL, JSON null, `{}` or not an object. Re-verify it or clear `verified_at`. |
  | `BP181` | 18 | A promoted concept is not `approved`. Decide which is right and correct it by hand. |
  | `BP191` | 19 | `remediation_rounds` exists but is not `integer NOT NULL DEFAULT 0`. Reconcile it by hand. |
  | `BP201` | 20 | The `telemetry` schema holds a relation or column the stage does not declare, or a declared column with another type or nullability. Reconcile it by hand. |

  psql (`apply-schema.sh`) prints the full message.
- Stage 14's one-off backfill of `processed` from the payload snapshot runs only on the
  apply that adds the column. A later run would re-mark rows the lifecycle job had
  unmarked, and `processed` is what the purge gate reads.
- Stage 14's drop of `memory.episodes.full_transcript` is not applied. Nothing reads the
  column, and an initialiser does not drop data. An install that dropped it by hand keeps
  it dropped.

The stage-17 rider's stronger provenance CHECK (`migrate-verification-not-empty.ts`) is
applied too. The stage-18 state guard is declared as `db/init` has it, without the
script's comparison against its rollback dump.

### Launching the server without secrets in the environment

A process manager starts the server in one of two ways, with every credential supplied
as `<NAME>_FILE`.

- **exec:** `node <package>/dist/index.js`, or the `bulletproof-memory` bin (the symlink
  npm installs). Use stdin `/dev/null` for a daemon that serves only the governance HTTP
  bridge. A pipe or socket on stdin means an attached MCP client, and the server exits
  when it closes.
- **import:**

  ```js
  process.env.GOVERNANCE_API_KEY_FILE = "/secrets/…";   // every setting BEFORE the import
  const { start } = await import("@bulletproofsoftware/memory-mcp");
  await start();
  ```

  `start()` runs the same `main()` as the exec form. Settings are read when the module is
  first imported, so changing `process.env` after the import has no effect. A bare import
  starts nothing.

Either way, a configuration error exits with status 1 after one line on stderr. The
governance bridge starts only when `GOVERNANCE_API_KEY` (or its `_FILE`) is set.

### Proof engine state and Rekor

| Variable | Default | Meaning |
|----------|---------|---------|
| `PROOF_STATE_DIR` | *(unset)* | An absolute directory, e.g. a mounted volume. The database defaults to `<dir>/guardrail-proofs.db` and the keys to `<dir>/keys/ed25519-{private,public}.pem`; key paths must lie inside `<dir>/keys`. When the private key is absent the server generates it (Node's crypto, PKCS#8 PEM as `init/init-governance.sh` writes; 0600, `keys/` 0700) and publishes it with `link(2)` from an unpredictable temporary, which never replaces an existing key: concurrent first starts all end up using the one key published first, with no lock and no waiting. The public key (SPKI PEM, 0644) is always derived from the private key: written when absent, and when present it must match or the server refuses to start. A crash leaves at most a temporary (removed by a later start once older than 10 minutes) or a private key without its public half (the next start writes it). No component at or below `<dir>/keys` may be a symbolic link: `keys/`, any subdirectory and the key files are created, opened, linked and renamed without following one. `<dir>` itself is taken as written, so a volume mounted through a link still works. Each directory is opened and checked (`O_DIRECTORY | O_NOFOLLOW`, device and inode) before anything in it is read or published, and checked again after. A link is refused with `KEY_SYMLINK`, a directory that changes during the open with `KEY_PATH_CHANGED`. The private key is refused when group or others may read or write it (`mode & 0o077`). The key directory is fsynced after each publish. A public key with no private key is renamed aside (`<name>.orphaned-<ms>-<hex>`, kept) and a new pair generated while the proof database holds no proofs; once it holds proofs, it is refused and nothing is generated or moved. Key paths in subdirectories of `keys/` get their parents created 0700. Nothing is overwritten. **Set, a proof engine that cannot start stops the server** (exit 1, one line `refusing to start: the proof engine could not initialise its state in PROOF_STATE_DIR: <phrase> (<CODE>)`, e.g. `permission denied (EACCES)` or `ed25519-private.pem is readable or writable by group or others; it must be 0600 or stricter (KEY_MODE)`; no path, never key material). Unset: the package's `data/` and `keys/`, read as before (a lexical containment check, no symbolic-link walk), no generation, and a missing key is non-fatal as before. |
| `REKOR_ENABLED` | `true` | `false` (also `0`, `off`, `no`, any case) means no Merkle root is ever sent to a transparency log. Proofs, batches and `verify` stay local; `rekor_published` reads `false`. Any value other than the true/false forms refuses to start. |
| `REKOR_URL` | `https://rekor.sigstore.dev` | The log, when publication is on. |
| `PROOF_DB_PATH`, `ED25519_PRIVATE_KEY_PATH`, `ED25519_PUBLIC_KEY_PATH` | as above | Override one path each. |

### Dashboard: read-only panel token and Memgraph probe

| Variable | Default | Meaning |
|----------|---------|---------|
| `DASHBOARD_READ_TOKEN_FILE` | *(unset)* | A file holding a second, read-only credential of at least 32 characters, presented as `Authorization: Bearer <token>`. Details below the table. |
| `DASHBOARD_TRUSTED_HEADER_FILE` | *(unset: off)* | A file holding the name of a request header that a front door sets to the signed-in user. With it, a request from a loopback peer whose header equals `DASHBOARD_USER` is signed in without the dashboard's own login, and the header is the only way in. Every process that can reach the dashboard from loopback is then trusted as the operator, unless the next setting (from 4.2.0 on) asks for a secret. Details below the table. |
| `DASHBOARD_TRUSTED_HEADER_SECRET_FILE` | *(unset: no secret is asked for)* | From 4.2.0 on; an older dashboard ignores it and logs nothing about it. A file holding a secret of 32 to 512 printable characters without a space. With it, the front door must also send that secret as `X-Dashboard-Proxy-Secret`; the user header alone signs nobody in. Only together with `DASHBOARD_TRUSTED_HEADER_FILE`. Details below the table. |
| `DASHBOARD_BASE_PATH` | *(empty)* | The path prefix a front door shows the dashboard under, for example `/memory`: empty, or `/` and 1 to 32 lower-case letters, digits or `-`; anything else refuses to start. The front door strips it before relaying (the routes answer the unprefixed paths); the pages write every link, fetch and redirect, and the cookie's `Path`, under it. Not uvicorn's `--root-path`. |
| `DASHBOARD_READ_ONLY` | `false` | `true`: `PUT`, `PATCH` and `DELETE` are refused with 403 before any route runs (the only writes are `PUT` and `DELETE /api/memories/{id}`), and the Memories page shows no Edit or Delete. `true`, `false` or empty; anything else refuses to start. |
| `MEMGRAPH_PROBE_ENABLED` | `true` (`docker-compose.yml` sets `false`) | `false` (same forms as `REKOR_ENABLED`): `/health` does not dial `MEMGRAPH_HOST:MEMGRAPH_PORT` and reports `"memgraph": "disabled"`. Memgraph is opt-in in the compose stack (profile `graph`), so compose turns the probe off; set `MEMGRAPH_PROBE_ENABLED=true` in `.env` when you run that profile. Memgraph is not part of the overall status either way. |

Framing: every answer carries `frame-ancestors 'self'` in its `Content-Security-Policy` and
`X-Frame-Options: SAMEORIGIN` (1.1.24), so only a page of the dashboard's own origin can
show it in a frame: a front door that serves its own pages and the dashboard's from one
origin.

Scripts: the same `Content-Security-Policy` lets the browser run only the dashboard's own
script files and the script elements that carry the value made for that one answer, and lets
the pages send requests only to the dashboard. The pages load no script from another origin:
Chart.js and d3 are served from `/static/vendor/`
(`packages/dashboard/app/static/vendor/README.md`). A proxy in front that adds scripts of its
own to the pages, or sets another `Content-Security-Policy`, breaks that.

How the read token behaves:

- **Where it works:** only `GET /api/stats`, `GET /api/recent` and `GET /api/decisions`.
  `/api/stats` reports `conflict_count`; there is no separate conflicts route.
- **Where it doesn't:** on any other route or method, HEAD and the public routes
  (`/health`, `/login`, `/logout`, `/static`) included, the token gets 403, even next to
  a valid session.
- **Other `Authorization` values** (another scheme, a wrong token) are not this class.
  They fall through to the session check, so a proxy's Basic auth keeps working.
- **Handling:** compared in constant time, never logged, never read from the query string.
- **File only:** `DASHBOARD_READ_TOKEN` in the environment refuses to start.

The token reads memory content: `/api/stats` and `/api/recent` return the first 150 and
200 characters of memories, and `/api/decisions` returns each decision's full text. Give
it only to a caller you would let read those.

How the trusted header behaves (sign-in at a front door, such as the bulletproofsoftware
stack's Caddy):

- **Off by default.** Unset or empty, the dashboard has only its cookie login, and a
  request carrying any header is handled exactly as before.
- **In team mode** (`BPM_TEAM=on`) the header opens only the sign-in page, and names nobody. Each
  person then signs in with their own key (docs/TEAM-MEMORY.md, "The dashboard").
- **The trust boundary.** With the mode on, **every process that can open a loopback
  connection to the dashboard is trusted as the operator**, with no password. That
  includes any relay or sidecar in the dashboard's network namespace, **and every client
  such a relay accepts**: a relay forwards each connection it accepts to 127.0.0.1, so
  each arrives with a loopback peer. Whatever reaches the dashboard's port from loopback
  must therefore be the front door that strips and sets the header, or something else
  you trust fully with the operator account.
- **A secret beside the header (optional, from 4.2.0 on).** With `DASHBOARD_TRUSTED_HEADER_SECRET_FILE` set, the
  header counts only when the same request carries `X-Dashboard-Proxy-Secret` with exactly the
  content of that file, once. Reaching the dashboard from loopback is then no longer enough.
  - Without it nothing changes: the trust boundary above is all there is, and the start-up line
    says that no secret is asked for.
  - Make one with `openssl rand -hex 32`. The file follows the rules for secret files (mode 0600,
    or 0640 or 0440 when the dashboard reads it through its group; no link in its path) and is read at start.
    `DASHBOARD_TRUSTED_HEADER_SECRET` in the environment refuses to start, and so does
    a secret that is too short or set without `DASHBOARD_TRUSTED_HEADER_FILE`.
  - To switch it on, first let the front door send the secret, then set the file and restart the
    dashboard. Until the front door sends it, nobody can sign in there.
  - The front door must remove a client's own copy of this header too, and must not log it or pass
    it to any other app. It does not protect against whoever can read the file, the front door's
    configuration or the traffic between the two, nor against a front door that sends
    both headers for the wrong account.
- **The file.** `DASHBOARD_TRUSTED_HEADER_FILE` must name a regular file with one link (a
  second hard link is refused), with no symbolic link in any part of its path, owned by
  uid 0 (root), with no setuid, setgid, sticky, group or other execute, or group or
  other write bit (0644 or 0444; anyone may read it, as a header name is not a secret),
  holding exactly one header name that matches `^[A-Za-z0-9-]{1,64}$`, optionally
  followed by one line ending. **Every directory from `/` down to the file** must be
  owned by root and not writable by group or others, or owned by root with the sticky
  bit (as `/tmp` is). Names a client or an ordinary proxy sets on its own
  (`Authorization`, `Cookie`, `Host`, `X-Forwarded-For`, `X-Real-IP`, `Forwarded` and the
  like) are refused. The file is read once, at start.
- **Start refused.** A file or directory that fails any rule refuses to start, with one
  log line naming the variable and the rule; it never falls back to "on". No secret is
  ever in that line: the header name is not one, and it may appear in the refusal of a
  reserved name and in the start-up line that says the mode is on; the content of a file
  that breaks the name rule is not shown. The start is also refused when
  `DASHBOARD_TRUSTED_HEADER` is set in the environment, whether the mode is on or off. With
  the mode on it is refused too when **`DASHBOARD_USER` (or `DASHBOARD_USER_FILE`) is not
  set** (the repo's `docker-compose.yml` fills in `admin`, so under it the start is not refused
  for that: set your own name), or when **`FORWARDED_ALLOW_IPS`, `UVICORN_FORWARDED_ALLOW_IPS` or
  `UVICORN_PROXY_HEADERS` is set in the environment** (`UVICORN_PROXY_HEADERS=false` is
  accepted).
- **Loopback only.** The header counts only on a connection whose TCP peer is `127.0.0.1`,
  or `::1` when the dashboard listens on IPv6 (not `::ffff:127.0.0.1`, not the rest of
  127.0.0.0/8). The peer is the socket's, never `X-Forwarded-For`: the image runs uvicorn
  with `--no-proxy-headers`. **If you run uvicorn yourself, pass `--no-proxy-headers`
  too**; otherwise uvicorn takes the client address from `X-Forwarded-For` sent by a peer
  in its trusted list (by default 127.0.0.1 and ::1, every peer with `*`), and the
  variables named above refuse to start for that reason.
- **Where a published port is not loopback, and where it is.** With rootful Docker
  (bridge network, including Docker Desktop), a connection to the published port reaches
  the container from the bridge gateway, not from loopback, so the header from it is
  ignored. **That does not hold everywhere.** These setups can deliver connections from
  the host, or from other containers, as 127.0.0.1 or ::1, and then every one of those
  clients is trusted as the operator:
  - `network_mode: host` (the dashboard shares the host's loopback);
  - `network_mode: container:<name>` or `service:<name>` (it shares another container's
    loopback, and everything that container accepts);
  - rootless Podman with pasta, where pasta maps host-loopback traffic to the
    namespace's loopback (this depends on the pasta version and its options), and
    rootless runtimes whose port forwarder connects to 127.0.0.1 inside the namespace;
  - `kubectl port-forward` and similar tools, which connect to localhost inside the pod.

  This list was not checked against each runtime here; it says where to look, and the
  check below says what your setup does.

  To check, send a request to the dashboard from where a client would and read the peer
  address uvicorn logs for it (`docker compose logs dashboard`): it must not be
  `127.0.0.1` or `::1` for anything but the front door.
- **One user.** The value is compared in constant time with `DASHBOARD_USER`. When it
  matches, the request is signed in as that user on every route the cookie login opens.
  Any other value, an empty one, or two copies of the header count as no header. No user
  is ever created and no other name is accepted. Choose a dedicated `DASHBOARD_USER`,
  not a common one such as `admin`.
- **The header is the only way in.** Nothing is issued from it: it is checked on every
  request, so the dashboard's access ends as soon as the front door stops sending it. A
  dashboard cookie is not accepted in this mode (not even one made with the password
  form before the mode was turned on), `GET /login` answers 403 with a page that says to
  sign in at the front door, and `POST /login` answers 403 without issuing a cookie.
  The front door's session is the only one.
- **Logout.** `/logout` deletes the dashboard's own cookie, which in this mode signs no
  one in. The next request carries the header again and is signed in again: the front
  door owns the session. Sign out at the front door. The dashboard's logout is harmless.

What the front door and the relay in front MUST do:

- **Strip every client-sent copy** of the header on every route to the dashboard, before
  anything else, and then **set it itself**, only for the signed-in account that is the
  dashboard's operator, to `DASHBOARD_USER`. Never set it from another account's name: if
  the front door has several accounts, or lets people sign up, the header must still be
  set only for the operator (otherwise whoever holds that name at the front door is the
  dashboard's operator). A proxy that appends instead of replacing leaves two copies; the
  dashboard then ignores both, but a proxy that forwards only the client's copy hands out
  the operator account.
- **The relay accepts only the front door.** A relay or sidecar that forwards to the
  dashboard's loopback must accept connections only from the front door that strips and
  sets the header (and from nothing you do not trust fully with the operator account):
  for example a Unix socket on a volume only the front door mounts, or a network that
  holds only the front door and the dashboard. Every peer the relay accepts is trusted
  as the operator.
- **Nothing else reaches the dashboard from loopback.** No other process in its network
  namespace, and none on the host when the network is shared (see the list above), may
  be able to reach the port. **Do not publish the dashboard's port when the mode is on**
  unless you have checked, as above, that the published port's peer is not loopback.
- Keep the front door's own session cookie `SameSite=Lax` or `Strict`, as the dashboard's
  own cookie is (`Strict`): the header carries that session to the dashboard.

---

## Separate credentials and the journal control

OWASP Agent Memory Guard P2 items 7 and 8. `install.sh` sets all of this up. The
`memory-journal` service needs the mcp-server image of the release that ships it, so use that
release's own compose asset (docs/INSTALL.md): the repository's `docker-compose.yml` can lag
one release, and on an older image the service logs `this mcp-server image predates the
journal control` and stays unhealthy instead of running. On an existing install with that
compose file in place, run from the repository root:

```bash
bash init/ensure-qdrant-tokens.sh .env    # n8n and journal Qdrant tokens
bash init/init-pg-roles.sh --compose .env # Postgres roles (the postgres service must be up)
docker compose up -d                      # services restart under their own credentials
```

Each credential falls back to the shared one (`MEMPG_USER` / `MEMPG_PASSWORD`,
`QDRANT_API_KEY`) while it is not set, so an install that skips these steps keeps working as
before. `BPM_PG_ROLES=0` makes `install.sh` skip the roles.

**Postgres roles** (`init/pg-roles.sql`, applied as `MEMPG_USER`, idempotent):

| Role (`.env`) | Used by | Can | Cannot |
|---|---|---|---|
| `MEMPG_APP_USER` (`memory_app`) | mcp-server, dashboard | read and write rows in `audit`, `memory`, `operational`, `telemetry`; INSERT into the journal | any DDL: CREATE, ALTER, DROP, TRUNCATE, TRIGGER, TEMP; UPDATE or DELETE on the journal; write the anchor table |
| `MEMPG_N8N_USER` (`memory_n8n`) | n8n's own store | its tables in `public` (n8n runs its own migrations there) | reach or change the memory schemas |
| `MEMPG_JOURNAL_USER` (`memory_journal`) | memory-journal | own `memory.journal` and `memory.journal_anchor` (so it can restore a dropped trigger); read `memory.memories_cold` | create anything; read other tables |

The script also revokes `CONNECT` on the database from `PUBLIC` and hands n8n the tables it
created while it ran as the superuser. Re-run it after `apply-schema.sh` adds tables or a
schema, so they get their grants. The n8n Postgres credential the DRM canary uses should be
the app role. Apply schema upgrades as `MEMPG_USER`, not as one of these roles.

**Qdrant tokens** (`init/ensure-qdrant-tokens.sh`): with `QDRANT__SERVICE__JWT_RBAC` on,
Qdrant accepts HS256 tokens signed with `QDRANT_API_KEY`. `N8N_QDRANT_API_KEY` reads and
writes only the collections in `init/n8n-qdrant-collections.txt` (the ones the workflows use;
a test keeps the two in step), with no collection management and no `memory_quarantine`.
`MEMORY_JOURNAL_QDRANT_API_KEY` is read-only. The tokens do not expire; rotating
`QDRANT_API_KEY` invalidates them, and a re-run of the script mints new ones. Limits: a
collection-scoped token can still snapshot the collections it holds, and n8n can still write
`claude_memories` directly (the dedup, conflict resolver and TTL workflows do); the journal cycle is
what catches a trusted memory planted that way.

**The journal cycle** (`memory-journal` service): runs `memory-journal-cli cycle` every
`MEMORY_JOURNAL_INTERVAL_SECONDS` (default 3600). Each run checks the append-only guard and
restores a missing part, verifies the chain against the last anchor, journals what changed
outside the server and anchors the head; the anchor file is in the `memory_journal_state`
volume. Alerts (`high_trust_creation`, `changed_outside`, `guard_restored`,
`guard_unrestorable`, `tampered`; packages/mcp-server/docs/MCP-TOOLS.md, `memory_journal`) go
to `docker compose logs memory-journal` as JSON lines and to `MEMORY_JOURNAL_ALERT_URL` when
set, and leave the container unhealthy until a cycle exits 0. `MEMORY_JOURNAL_INTERVAL_SECONDS`
must be a whole number of seconds (values under 60 count as 60); anything else is logged and the service idles, unhealthy.
`MEMORY_JOURNAL_ALERT_GRACE_MS` (default 5000) is how long a new trusted memory has to show up
in the journal from the server itself before it counts as out-of-band. The webhook does not
follow redirects; use an `https:` URL unless it stays on the compose network.

Limits: the journal role owns the journal, and the anchor file sits in that service's volume,
so the chain proves tampering by the app, n8n or anyone without that role, not by the journal
service itself (keep a copy of the anchor file elsewhere for that). With `MEMORY_JOURNAL=off`
on the server, every trusted memory it stores reaches the journal only through the cycle and
raises `high_trust_creation`.

## Per-principal access

OWASP Agent Memory Guard P2 item 16 (spec
`packages/mcp-server/docs/specs/2026-12-21-amg-access-control-spec.md`; every setting in
[CONFIGURATION.md](../packages/mcp-server/docs/CONFIGURATION.md#per-principal-access-owasp-amg-p2-item-16-p1-items-9-and-10)).
Without a policy file the stdio session holds `read` and `write` (since 4.0.0; every grant with
`BPM_ACCESS_DEFAULT=admin`), and on the bridge `GOVERNANCE_API_KEY` is the principal `operator` with
every grant. Some behaviour is the same with and without a policy (see the CHANGELOG): the `memory_store`
rate limit is per principal, `verify_top` stamps only after its checks, recall promotion
skips agent-generated memories, derived memories decay, and a write that repeats what the
same principal recalled is flagged `self_reinforcement`.

Every tool call and bridge request runs as a **principal**:

- **stdio**: the process that launched the server. `BPM_PRINCIPAL` (or the policy's
  `stdio_principal`) names it in the launch configuration; a tool argument cannot.
- **bridge**: whoever holds the key in `x-api-key`. `GOVERNANCE_API_KEY` is `operator`;
  each principal with a `key_env` has its own key, so n8n, a gateway or another agent no
  longer needs the operator key.

A principal holds **grants**, one per operation, and may be limited to **projects**:

| Grant | Lets the principal |
|---|---|
| `read` | recall and every read-only tool (`sessions_search`, `sessions_list` and the search of `memory_forget` within one project from 4.2.0 on, below); rollback and quarantine `list` |
| `write` | `memory_store` and every tool that adds or changes one memory |
| `verify` | stamp a memory verified: `memory_verify`, `memory_boost`, a chosen `last_verified_date` on `memory_store`, the `verify_top` stamp |
| `forget` | `memory_forget` delete, `data_sovereignty` cascading_delete |
| `bulk` | `memory_organize` merge and non-dry-run prune, `memory_prune` execute, `memory_consolidate`, `hippocampal_consolidation` cycles, `stigmergy_decay` and `stigmergy` decay, `memory_scratch` clear |
| `rollback` | `POST /memory/rollback` retire and undo |
| `quarantine` | `POST /memory/quarantine` release and reject; in team mode only with a key that has `"sign_in": true`, or the operator's |
| `global_write` | change the `global` project, which every project recalls: write into it; forget or bulk-edit without being confined to one other project (memory_forget by ids, a merge without `project`); retire or restore by id (`memory_supersede`, `contradiction_check` resolve, or `supersedes` naming a `global` memory); any bulk edit with no project (`memory_scratch` clear, `stigmergy` decay); `episode` when its project, or the active project, is `global`; `learning`, `procedure` and `trajectory` when the active project is `global` |
| `all_projects` | `include_all_projects: true`; a `memory_organize` cluster without `project`; from 4.2.0 on also `sessions_search` and `sessions_list` with a `project` that is the start of a folder (`/` is every project); a `memory_forget` search across projects |
| `admin` | identity and federation tools, `a2a_protocol` delegate, `agent_marketplace` install/publish/certify, and any tool the table does not know |

Roles expand to grants: `admin` (all), `agent` (`read`, `write`), `reader` (`read`); `*`
is all. `projects` takes `*`, exact names and prefixes ending in `*`; a limited principal
can still read `global`, and is refused tools that have no project scope. That includes
`memory_organize` traverse, link, unlink and prune, which act across projects; its
`cluster` and the `graph_*` tools are confined to the `project` they are given. A refusal is
`AccessDenied: ...` (a 403 on the bridge), from 4.2.0 on names the setting that decides when a grant is missing
(`BPM_ACCESS_DEFAULT`, or the policy file in `BPM_ACCESS_POLICY`), is written to the audit log as `access`, and
counts in `bpm_access_decisions_total` on `/metrics`. A project-limited bridge principal is
refused `/metrics`, `/guard/screen` and `/governance/report`, which have no project.

When nobody names a project (no `CLAUDE_PROJECT`, and the working directory is `/`), the active
project is `global`, and writing there needs `global_write`. So that a session without that grant can
still store, a stdio principal with `write`, without `global_write` and with projects `*` then works
in the project `no-project`: `memory_store`, `episode`, `learning`, `procedure` and `trajectory` write
there, and recall searches it and `global`. It gets no further grant. With `BPM_ACCESS_DEFAULT=admin`
such a session writes into `global`, as before. The recall hooks and the session pipeline cannot see
the grants: in `/` the pipeline always files a session's summary in `no-project`, and the hooks search
that and `global`. With `admin`, set `CLAUDE_PROJECT=global` to keep everything in `global`. After a change from `agent` to `admin`, what it stored
until then stays in `no-project`; a recall finds it with `project: "no-project"`. `CLAUDE_PROJECT=global` is taken at its word: a write
without `global_write` is refused, not moved. The bridge is not affected.

The `verify` stamps
(`memory_verify`, `memory_boost`, `last_verified_date`, `verify_top`) have no project scope,
so a project-limited principal never stamps, even with `verify`: the stamp is dropped or
recall answers `unverified`.

**Set it up.** Copy `access-policy.example.json` from the package, edit it, and make it
readable only by the server user (`chmod 600`; the server refuses a file group or others
can write):

```bash
export BPM_ACCESS_POLICY=/etc/bulletproof-memory/access-policy.json
export BPM_PRINCIPAL=coding-agent                     # the stdio session's principal
export BPM_N8N_BRIDGE_KEY="$(openssl rand -hex 32)"    # a key_env named in the policy
```

Give n8n its key in place of the operator key in its governance credential, then restart
the server. The startup log prints `Access policy <name> (sha256 <digest>): stdio principal
"<name>", <n> bridge principal(s)` and one `Access policy:` line for each key it ignored.

**Without a policy file: `BPM_ACCESS_DEFAULT`.** `agent`, the default since 4.0.0, leaves the
model-driven stdio session `read` and `write`. `admin` gives it every grant, the default before 4.0.0.
Any other value refuses everything. When the setting is missing or empty the session is an `agent`,
the server logs one line that says so; write `agent` or `admin` and it is gone. From 4.2.0 on an
`AccessDenied` names the setting in each case; before, only while it was missing or empty. An `agent` session is refused:

- deleting: `memory_forget` (all but `search`) and `data_sovereignty` `cascading_delete`;
- bulk edits: `memory_prune` `execute` and `memory_organize` `prune` with `dry_run: false`,
  `memory_organize` `cluster` with `merge`, `memory_consolidate` (all but `weight`),
  `hippocampal_consolidation` (all but `status`), `memory_scratch` `clear`, `stigmergy` `decay` and
  `stigmergy_decay`;
- retiring or restoring a memory by its id, also in the session's own project: `memory_supersede`
  `link` and `undo`, `contradiction_check` `resolve`;
- decisions on held memories: `memory_quarantine` `release` and `reject`;
- verification: `memory_verify` and `memory_boost`. `memory_store` with `last_verified_date` and
  `memory_recall` with `verify_top` work, but set no stamp;
- storing into the project `global`; a `memory_store` that `supersedes` a memory there is refused
  as if that memory did not exist. `pin_memory` and `memory_promote` need only `write`, also for a
  memory in `global`;
- all projects at once: `include_all_projects: true`, `memory_organize` `cluster` without a `project`, and
  from 4.2.0 on `sessions_search` and `sessions_list` with the `project` `/`. From then on a `project` there is exactly one working
  directory: folders below it have to be named themselves. From 4.2.0 on `memory_forget` `search`
  finds only memories of the session's project and `global`, and records without a project not at all;
- identity and other agents: `agent_identity`, `nhi_lifecycle`, `federation`, `agent_dev_env`,
  `a2a_protocol` `delegate`, and `agent_marketplace` (all but `search` and `list_installed`).

This limits what one call reaches; it does not keep projects secret from each other. Such a session may
name any project, and `sessions_read` opens any session whose id it knows.

Do those operations from a separate session with `BPM_ACCESS_DEFAULT=admin`,
or, for the tools that the bridge offers (not erasure), through the bridge with its operator key. Under Docker Compose, set it in `.env` and run
`docker compose up -d`: the stdio copy that `integrations/claude-code/mcp-stdio.sh` starts
inherits the container's setting. That setting is container-wide (the launcher does not
forward it), so an admin stdio session overrides it per command:
`docker compose exec -T -e BPM_ACCESS_DEFAULT=admin -e CLAUDE_PROJECT=<project> mcp-server node dist/index.js`
(register that as a second MCP server, or use the bridge). Pass `CLAUDE_PROJECT` as the
launcher does, or the session is scoped to the container's working directory (`app`). The
shipped `docker-compose.yml` takes a policy file from `BPM_ACCESS_POLICY_FILE` in `.env` (mode 644: the
container's user has to read it, and it holds no key) and the principals' `key_env` variables from the file
named by `BPM_PEOPLE_KEYS_FILE` (mode 600). `init/team-person.sh` writes both. With a policy file,
`BPM_ACCESS_DEFAULT` no longer applies: `BPM_PRINCIPAL` (or the policy's `stdio_principal`)
decides the stdio grants, and the file must not be group- or world-writable.

**Several people on one store.** Give each principal a `person` (an id such as
`"person": "alex"`) and its own `key_env`: memories are then hidden from teammates unless they
are shared with the project. They are not encrypted per person: whoever runs the server, and anyone
with the store's keys or a backup, can read them ([Private memory](PRIVATE-MEMORY.md) keeps them on each
person's computer instead). Set `BPM_TEAM=on` as well. The dashboard and n8n
do not read the policy, so they need that setting. The shipped `docker-compose.yml` passes
`BPM_TEAM` and `BPM_PERSON` from `.env` to the server, the dashboard and n8n, and
`BPM_UNOWNED_OWNER` to the server. Before you turn it on for a store that is in use, read
[Team memory](TEAM-MEMORY.md): the memories already there have no owner, the dashboard shows
project memories only, and the workflows need a key of their own.

**Optional: the Bulletproof authz broker as a second check.** With `BPM_AUTHZ=broker`,
`AAB_URL`, `AAB_PEP_TOKEN` and `AAB_NODE_ID`, every consequential operation also needs a
signed allow from the broker (bulletproof-authz-broker 0.5.0 or later), on top of the
native grant. The broker sees capability `memory.<grant>` (verbs: verify `update`, forget
`delete`, bulk `update`, rollback `retire`, quarantine `review`, global_write `create`, all_projects
`read`, admin `invoke`) on surface `a2a`, and reach `memory:<project>.project` for one
project or `memory:server` for the rest, so a grant like

```yaml
memory-curator:
  mode: enforce
  identities: [did:key:z6Mk...]          # the key in AAB_AGENT_KEY_FILE
  grant:
    capabilities: {memory.forget: [delete], memory.bulk: [update], memory.rollback: [retire], memory.global_write: [create]}
    ceiling: internal
    reach: ["memory:*.project", "memory:server"]   # or memory:<project>.project for one
```

lets that agent erase and bulk-edit in any project and roll back. A forget or bulk edit
that is not confined to one project is also asked about `memory.global_write`, as the native
check is. The stdio session
presents its own identity (`AAB_AGENT_KEY_FILE`, `AAB_AGENT_CLASS`, as for the A2A gateway);
a bridge caller sends `X-AAB-Principal`. No principal, a broker that does not answer in
`BPM_AUTHZ_TIMEOUT_MS`, a bad signature or a decision for another request is a refusal.
`scripts/amg-authz-broker-smoke.sh` runs the round trip against a real broker.

---

## Security hardening

- **Rotate any published placeholder secret.** There are no default secrets, but an install
  created by an older release may still hold one (see [Secrets](#secrets);
  `init/ensure-secrets.sh` names each it finds). The single most important step.
- **Rotate `QDRANT_API_KEY` periodically.** All services read it from `.env`; update the
  value and `docker compose up -d` to roll it. Empty is *not* the same as unset — Qdrant
  enables auth whenever the key is non-empty.
- **Ports are loopback-only by default.** Every `ports:` mapping binds `BIND_ADDR`
  (`127.0.0.1`), except the governance HTTP port, which always binds `127.0.0.1`. Reach the stack from elsewhere via SSH tunnel or a reverse proxy with
  TLS; set `BIND_ADDR` to another address only on a firewalled host. Memgraph and Ollama
  have no authentication of their own.
- **Governance HTTP (`:5681`)** requires `GOVERNANCE_API_KEY` (or a principal's own key,
  see [Per-principal access](#per-principal-access)) for every route. Keep the operator key
  secret; it fronts privileged memory operations. Give n8n and other callers their own keys
  and grants instead of sharing it.
- **Containers run non-root** and the dashboard is behind a login (`DASHBOARD_PASS_HASH`).
  Put the dashboard behind a reverse proxy with TLS for any non-localhost access.
- **Outbound calls.** With Ed25519 keys present (`init/init-governance.sh`), the proof
  engine publishes a Merkle root and the public key to `REKOR_URL` (default
  `https://rekor.sigstore.dev`) every hour. Set `REKOR_ENABLED=false` to turn that off
  (proofs stay local; see [Running in a hardened container](#proof-engine-state-and-rekor)),
  or set `REKOR_URL` to an internal Rekor. No memory content is sent.
- **n8n credentials are encrypted** with `N8N_ENCRYPTION_KEY` — losing this key means
  re-entering every credential, so back it up securely.

See the [Scan Report](scan/scan-report.md) for the current security-scan posture and how
each finding was dispositioned.

---

## Monitoring & health

| Check | Command |
|-------|---------|
| All containers up + healthy | `docker compose ps` |
| Qdrant collections | `curl -s -H "api-key: $QDRANT_API_KEY" localhost:6333/collections` |
| Dashboard health | `curl -s localhost:8092/health` |
| n8n health | `curl -s localhost:5679/healthz` |
| Workflow status | n8n UI → each workflow's executions tab |
| DRM canary | `memory-drm-canary` workflow's last execution (weekly Mon 03:00 in the stack `TZ`, default UTC); needs its Postgres credential to record a row |

The dashboard surfaces backend health and tier distribution visually at `/`.

---

## Runbooks

| Symptom | Likely cause | Action |
|---------|--------------|--------|
| Recall returns nothing | Ollama not ready / model not pulled | `docker compose logs ollama`; confirm `nomic-embed-text` pulled. Bring-your-own-Ollama? check `OLLAMA_URL`. |
| `401` from Qdrant | `QDRANT_API_KEY` mismatch between services | Ensure the same value is in `.env`, then `docker compose up -d`. |
| Dashboard 500s on a page | Postgres tier not reachable | `docker compose logs postgres dashboard`; confirm `postgres` healthy. |
| Workflows not running | workflows inactive / keys not in the n8n environment | Open n8n UI and activate the workflows; check `docker compose exec n8n env` lists `QDRANT_API_KEY` and `GOVERNANCE_API_KEY` (the governance workflows get `401` without the latter). |
| Container unhealthy after upgrade | Image/schema mismatch | `bash init/run-init.sh` and `bash packages/mcp-server/db/apply-schema.sh --compose`; check `docker compose logs <service>`. |
| An action has no audit entry | The entry could not be written, or Qdrant did not confirm it | `memory_forget`, `data_sovereignty` `cascading_delete` and the dashboard's delete say so (`audit_entries_missing`); the delete stands. The dashboard refuses an edit whose entry cannot be written: it answers 503, nothing is saved, and the edit can be repeated. For a confirm or a release the dashboard answers 502 and says so; the server's release still answers with success. The workflows' calls (docs/TEAM-MEMORY.md, "The workflows' key"): a write, a move and a derived text say `audit_entry_missing` and stand; a group list, a page of records and a tool's answer are withheld (502), and the tool has run by then. The server counts every failure in `bpm_audit_write_failures_total` on the governance bridge's `/metrics` (since the server started) and writes a security event to stderr; the dashboard writes a warning to its log. Check that Qdrant accepts writes to `audit_log`. |
| An audit entry `workflow_write` has the result `left_behind` | A workflow stored a record while one of its sources was deleted, taken back or not readable, and the store did not remove the record in three tries | The entry names collection and id (`left`), also in the server's log. The record may repeat words of a deleted or private memory: remove that point from the store. |
| Edit, confirm or release, or in a team share or delete, answers 409 "another text" or "content_sha256 is required" | The memory was changed after the page was loaded, or a script does not send the new required field | Load the memory again and look at it. A script sends the `content_sha256` that `GET /api/memories` (dashboard) or `list` (`POST /memory/quarantine`) returned with the text. |
| Confirm or release names copies with another text | Two tiers hold different texts under one id | A decision covers the copies with the text that was read. Look at the named copies: a repeated release covers the next text. A copy of a confirmed memory keeps its own trust until a promotion replaces it. |
| Disk filling up | Vector/transcript growth; recall traces | `memory-active-pruning` frees nothing: it adds `memories_cold` copies and deletes no original. What frees space: `memory_forget` (deletes the named memory), `memory_organize` `operation: "prune"` with `dry_run: false` (deletes matching long-term memories, pinned ones skipped), and an active `memory-ttl-sweep` (deletes unpinned memories and scratch entries past `expires_at`, but no learnings, procedures, trajectories or episodes; from 3.4.2). `memory_prune` moves a memory into `memories_cold`, so its space comes back only when cold-tier expiry deletes the copy after 90 days. Prune old backups. Recall traces (`audit.recall_trace*`) are never pruned automatically: run `SELECT audit.prune_recall_traces(90);` periodically. |

---

## Uninstall / reset

```bash
docker compose down            # stop containers, keep data volumes
docker compose down -v         # stop AND delete all data volumes (DESTRUCTIVE)
```

`down -v` erases every memory, transcript, and workflow — back up first if you might want
the data.

---

Apache-2.0 © 2026 bulletproofsoftware-ai. See [LICENSE](../LICENSE) and [NOTICE](../NOTICE).
