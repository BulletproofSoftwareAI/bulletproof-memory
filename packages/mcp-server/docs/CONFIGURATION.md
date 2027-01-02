# Configuration — bulletproof-memory MCP server

Every setting is an environment variable with a neutral default. Three things are read
from fixed home-directory paths: the `ollama` polarity mode checks the pinned model's files
under `~/.ollama/models`, the Claude Code hooks and `init/backup-qdrant.sh`
read the checkout's `.env` (the one `install.sh` writes) when `BPM_ENV_FILE` is unset, falling back
to `$HOME/.bulletproof-memory/.env`, and the polarity scripts default to the paths listed under
[Polarity backfill CLI](#polarity-backfill-cli-and-scripts). The server does not load a
`.env` file; export the variables (for example `set -a; . ./.env; set +a`). The compose stack
(`docker-compose.yml` at the repository root) sets the service-to-service values for you;
this page is for running the server on its own (npm / source) or overriding the stack.

No cloud API key is used. Embeddings, the store-time classifier and polarity labelling all
call a local [Ollama](https://ollama.com).

## Backends

| Variable | Default | Notes |
|----------|---------|-------|
| `QDRANT_URL` | `http://localhost:6333` | Qdrant REST endpoint. Required for anything to work. |
| `QDRANT_API_KEY` | *(empty)* | Sent as the `api-key` header when set. |
| `OLLAMA_URL` | `http://localhost:11434` | Ollama endpoint (embeddings, classifier, polarity). |
| `CLAUDE_MEMORY_PG_HOST` | `127.0.0.1` | Postgres host (cold tier, episodes, transcripts, audit). |
| `CLAUDE_MEMORY_PG_PORT` | `5432` | Postgres port. |
| `CLAUDE_MEMORY_PG_USER` / `_DB` / `_PASSWORD` | *(none)* | All three are needed for the Postgres tiers; when absent those tiers report `unconfigured` and recall degrades to the vector tiers. |
| `MEMGRAPH_CONTAINER` | `memgraph` | Used only by the stage-12 migration scripts (`scripts/migrations/stage-12`, `memory_links` → Memgraph), which reach Memgraph through `docker exec … mgconsole`. The server does not read it: the `graph_*` tools run on the Qdrant `memory_links` collection and need no Memgraph and no Docker access. The server does not use `MEMGRAPH_URL` either. The [Memgraph link importer](#memgraph-link-importer-moving-off-memgraph) uses `MEMGRAPH_URI` (Bolt). |

The Postgres schema lives in [`../db/init/`](../db/init/). The compose stack applies it on
first start; against your own server run `bash db/apply-schema.sh` (idempotent; needs the
`pgvector` extension available), or `bulletproof-memory-init postgres` where there is no
bash or psql (it also creates the Qdrant collections: `bulletproof-memory-init qdrant`).
See [Initialising the stores without bash](../../../docs/ADMINISTRATOR.md#initialising-the-stores-without-bash).

**Credentials from files.** `QDRANT_API_KEY`, `GOVERNANCE_API_KEY`,
`CLAUDE_MEMORY_PG_PASSWORD`, `A2A_GATEWAY_API_KEY`, `CLAUDE_MEMORY_PG_USER` and
`CLAUDE_MEMORY_PG_DB` can each be read from the file named by `<NAME>_FILE` (trailing
newline removed; setting both is an error). No component of that path may be a symbolic
link: on macOS give `/private/tmp/...`, not `/tmp/...`. `BPM_REQUIRED_VARS` lists names that must be
set and not a placeholder. Rules: [Credentials from files](../../../docs/ADMINISTRATOR.md#credentials-from-files-_file).

## Memgraph link importer (moving off Memgraph)

`bulletproof-memory-memgraph-import` (`dist/memgraph-link-import.js` in the server package and
the image) copies every Memgraph relationship that is not yet in the Qdrant `memory_links`
collection into it, so an install that stops running Memgraph loses no graph edge. It is
the reverse of `scripts/migrations/stage-12` (`memory_links` → Memgraph). It ships compiled
in `dist/` so it runs from the published package or image with Node alone: `scripts/` is
not in the package and `tsx` is a development dependency.

```bash
bulletproof-memory-memgraph-import --dry-run                            # read-only: counts, what would be written
bulletproof-memory-memgraph-import apply --mapping links-import.jsonl   # write the missing links, then check
bulletproof-memory-memgraph-import verify                               # the edge-set check alone
```

In the server image the file is `/app/dist/memgraph-link-import.js` (run it with `node`,
and give `--mapping` a path on a mounted volume so the file outlives the container). Create
`memory_links` first if it does not exist: `bulletproof-memory-init qdrant`.

**What an edge becomes.** `(a)-[r:TYPE]->(b)`, where `a` and `b` carry a memory id in the
node property `--id-property` (default `node_id`, which stage-12 writes and the `graph_*`
tools wrote while they ran on Memgraph), becomes one `memory_links` point:

| Part | Value |
|------|-------|
| point id | `r.qdrant_id` when it is a UUID (the id stage-12 copied from `memory_links`); otherwise `uuid5(aa6712de-6bd3-5d6d-8c73-0d9d4f251586, "<source_id>\|<relationship>\|<target_id>")`. The namespace is itself `uuid5(NAMESPACE_URL, "https://github.com/BulletproofSoftwareAI/bulletproof-memory/memgraph-link-import")` and never changes, so a re-run derives the same ids. A point id already held by a *different* link is never overwritten: the uuid5 is tried next, and if that is taken too the edge is reported as a conflict and not written. |
| vector | the embedding (`OLLAMA_URL`, `EMBED_MODEL`) of `"<source_id> <relationship> <target_id>"`, the text the server embeds for every link it writes. Its size must match the collection (768 for `nomic-embed-text`). |
| `relationship`, `edge_type` | `TYPE` in lower case: `RELATED` → `related`, `DERIVED_FROM` → `derived_from`. |
| `source_id`, `target_id` | the endpoints' memory ids in the form the server stores link ends (`normalizePointId`): a UUID in any spelling Qdrant accepts becomes lower-case hyphenated, an integer id loses leading zeros, any other id is kept as it is on the node. The server matches link ends exactly against this form. |
| `strength` | `r.strength` when it is a number, else `1.0`. |
| `created_at` | `r.created_at` when set, else the import time. |
| `inferred_from` | `r.inferred_from` when the edge has one, else `"memgraph-import"`. |
| `imported_from`, `memgraph_relationship_type`, `imported_at` | `"memgraph"`, `TYPE` as stored, the import time. |
| everything else | `r`'s other properties (`source_preview`, `target_preview`, `auto_generated`, `evidence`, …), copied as they are; `qdrant_id` is not copied (it is the point id). |

**Erasure never follows an imported link.** stage-12 never copied `inferred_from`,
`auto_generated` or `evidence` to Memgraph, the markers `cascading_delete` uses to tell a
link `memory_store` inferred from similarity from a real derivation. So an imported
`derived_from`, `caused_by` or `informed` link could be either, and `cascading_delete` does
not follow any link marked `imported_from: "memgraph"` or `inferred_from: "memgraph-import"`
(`isImportedLink` in `src/erasure.ts`; either marker is enough): erasing a memory never
erases more because of an imported edge. It may erase less, so the skip is reported: each
imported `derived_from`, `caused_by` or `informed` link out of the erased memory or one of its
descendants is listed in the `cascading_delete` response as `imported_links_not_followed`
(`{link_id, source_id, target_id, relationship}`, at most 100; `imported_links_not_followed_count`
is the full number), and the memory at its derived end is not erased through it. A link you
know to be a derivation counts again once both markers are removed from its payload.

**Never duplicated.** An edge whose `(source_id, relationship, target_id)` is already in
`memory_links` (under `relationship` or `edge_type`, compared in lower case, ids in
canonical form) is skipped, whatever its point id. A re-run writes nothing, and two
Memgraph edges that are the same link become one point.

**Nothing silently dropped.** An edge with an endpoint that has no memory id (no
`--id-property`, or not a non-empty string) is *dangling*: it cannot be a link, so it is not
written; it is printed, recorded in the mapping file (`"action": "dangling"` and the reason)
and listed in the report. The report also lists every node without a memory id (its
Memgraph id, labels and property names, never values) and every memory id that matches no
point in the memory collections (those edges are still converted).

**Mapping file** (`--mapping FILE`, required for `apply`, optional otherwise): one JSON line
per Memgraph edge, `{memgraph_edge_id, memgraph_type, source_id, relationship, target_id,
point_id, id_source, action, reason?}`, where `id_source` is `qdrant_id`, `uuid5` or
`existing` and `action` is `written` (`would_write` in a dry run), `present` (already in
`memory_links`; `point_id` is the existing point), `duplicate`, `dangling` or `conflict`.
In `apply` the line of each written point is appended as soon as its batch is in Qdrant, and
the other edges' lines follow at the end, so a run that fails part-way (exit 3) still lists
every point it wrote, unless the mapping file itself is what failed (a full disk, say): the
run then stops, the mapping may be incomplete (a written batch can be in Qdrant without its
lines), and the report says `"mapping_complete": false`. Every point the importer wrote
carries `imported_from: "memgraph"` (and `imported_at`), so the points the mapping misses can
be found in the links collection by that marker; a re-run skips them.
**Report file** (`--report FILE`, default `<mapping>.report.json`; must not be the mapping
file, compared as absolute paths, so `./m` and `m` are the same file): the counts and the
lists above, the edges the check found missing, and `mapping_complete` (with `--mapping`:
`true` when every mapping line was written). After a failure it holds
`{"failed": true, "exit_status", "error", "written", "mapping_complete"}` instead (on top of
the counts and lists when the failure came after the import itself), where `written` is the
number of points actually upserted to Qdrant before the failure, whether or not their mapping
lines were written. Both files are
opened before anything is written to a store, so a path that cannot be opened is exit 2
with nothing written. A new file is created with mode 0600; an existing file is truncated
and keeps its mode and owner. A symbolic link as the last path component is refused
(`O_NOFOLLOW`); symbolic links in the parent directories are followed.

**The edge-set check** (`verify`, and the end of every `apply`): every convertible Memgraph
`(source_id, relationship, target_id)` must be in `memory_links`. Each missing edge is
printed as `missing <source_id> -[<relationship>]-> <target_id> (memgraph edge <id>)`.
Dangling edges are reported but do not fail the check.

**Exit status:** 0 done (dry run finished; `apply` wrote everything and the check passed;
`verify` found every edge); 1 the check found edges missing from `memory_links`; 2 usage or
configuration error (a bad flag, a refused destination, a `*_FILE` error, a mapping or report
file that cannot be opened, `memory_links` missing or of another vector size): nothing was
written; 3 Memgraph, Qdrant, the embedder or the mapping file failed: safe to retry, a re-run
skips what was written, and the mapping file has a line for every point already written
(when the mapping file failed, see `mapping_complete` above).

**Options:** `--node-label LABEL` reads only nodes with that label and edges between them;
the edges it leaves out (an endpoint without the label) are counted, printed as a warning
on stderr and recorded as `edges_excluded_by_label` in the report.
`--links-collection NAME` (default `memory_links`; refused: `claude_memories`,
`short_term_memory`, `working_memory`, `memories_hot`, `memories_warm`, `memories_cold`,
`episodes`, `learnings`, `benchmarks`, `procedures`, `trajectories`, `obsidian_docs`,
`audit_log`, `heuristics` and `memory_quarantine` (the server's core collections apart from `memory_links`, and
every collection erasure reaches), and any collection named in `--memory-collections`; the
other collections the server creates, such as `sovereignty_zones` and the other
advanced-feature collections, are not on the list); `--memory-collections A,B,…` (default the
five memory collections) for the memory-id check, `--no-memory-check` to skip it; `--batch N`
points per write (default 64).

| Variable | Default | Notes |
|----------|---------|-------|
| `MEMGRAPH_URI` | `bolt://localhost:7687` | `bolt://`, `bolt+s://` or `bolt+ssc://` (a direct connection), with no user name or password in it. `neo4j://`, `neo4j+s://` and `neo4j+ssc://` are refused: with a routing scheme the driver connects to the hosts in the server's routing table, which the allowed-hosts check on `MEMGRAPH_URI` never saw. |
| `MEMGRAPH_USER[_FILE]`, `MEMGRAPH_PASSWORD[_FILE]` | *(empty)* | Bolt basic auth. A password from `MEMGRAPH_PASSWORD_FILE` is sent only to loopback or `memgraph` unless `MEMGRAPH_PASSWORD_ALLOWED_HOSTS` lists the host (the server's rule for `QDRANT_API_KEY`, below). |
| `QDRANT_URL`, `QDRANT_API_KEY[_FILE]`, `QDRANT_API_KEY_ALLOWED_HOSTS` | as for the server | |
| `OLLAMA_URL`, `EMBED_MODEL` (`OLLAMA_EMBEDDING_MODEL`) | as for the server | `apply` only. |

No credential is taken in argv or printed, and a backend's own error text is never shown:
only an HTTP status, a Bolt error code (`Neo.ClientError.Security.Unauthorized`,
`ServiceUnavailable`) or an errno.

## Models (Ollama tags)

| Variable | Default | Notes |
|----------|---------|-------|
| `EMBED_MODEL` (alias `OLLAMA_EMBEDDING_MODEL`) | `nomic-embed-text` | Must produce vectors of the collection dimension (768). Changing it means re-initialising collections; existing vectors are not re-embedded. |
| `CLAUDE_MEMORY_CLASSIFIER_MODEL` | `gemma4:26b-32k` | Store-time sensitivity classifier. `gemma4:26b-32k` is not an Ollama library tag: it is `gemma4:26b` with a 32k context window, built locally with a Modelfile. Any Ollama generate model works; if the model is missing, classification degrades to the `default` tier. The compose stack sets it to `MEMORY_LLM_MODEL` (`llama3.2:3b`). |
| `CLAUDE_MEMORY_POLARITY_MODE` | `ollama` | `ollama` labels with the pinned polarity model (`gemma4:26b-32k`, digest-checked at startup) and falls back to the regex; `regex` uses the regex only (no model); `off` never labels (read replicas). The compose stack defaults to `regex`. The model call is made only to a loopback Ollama (`127.0.0.1`/`localhost`), and the digest check reads `~/.ollama/models` on the server's own filesystem, so in the compose stack (`OLLAMA_URL=http://ollama:11434`) `ollama` mode always falls back to the regex. |
| `CLAUDE_MEMORY_POLARITY_TIMEOUT_MS` | `600` | Hot-path budget for one polarity call (clamped 50–1500). |
| `CLAUDE_MEMORY_POLARITY_KEEP_ALIVE` | *(unset)* | Ollama `keep_alive` for polarity calls, e.g. `24h`. |

## Postgres dual-write mirrors

Off unless set to the exact string `true`. When on, writes to Qdrant are mirrored
(non-fatally) into the Postgres tables created by `db/init/`. The audit log is the exception:
with Postgres configured it is always mirrored content-free, whether `STAGE_8_DUAL_WRITE` is on
or off, because `operational.audit_log` is append-only (`BPM_AUDIT_MIRROR`, below).

| Variable | Mirrors |
|----------|---------|
| `STAGE_8_DUAL_WRITE` | operational rows (audit log, benchmarks, NHI, compliance, delegation tokens, …) |
| `STAGE_11_DUAL_WRITE` | cold-tier memories (`memory.memories_cold`). **No effect in this release:** the mirror function exists but nothing calls it, so the Postgres cold tier stays empty. |
| `STAGE_13_DUAL_WRITE` | episodes and session transcripts (`memory.episodes`, `memory.session_transcripts`) |

## Governance HTTP bridge (used by the n8n workflows)

| Variable | Default | Notes |
|----------|---------|-------|
| `GOVERNANCE_HTTP_PORT` | `5681` | `0` does not disable the bridge (Node binds a random port). To turn the bridge off, leave `GOVERNANCE_API_KEY` empty. |
| `GOVERNANCE_BIND_ADDR` | `127.0.0.1` | Loopback by default. The compose stack sets `0.0.0.0` inside the container network and publishes the port on host loopback only. |
| `GOVERNANCE_API_KEY` | *(empty)* | Required `x-api-key` for every request; empty means the bridge does not start. Deliberately not shared with `QDRANT_API_KEY` (no fallback). |
| `BPM_A2A_OVER_HTTP` | *(unset)* | Exactly `true` lets the bridge call `a2a_protocol`, for sending a task to another agent through the A2A gateway. Any other value leaves it off. See below. |

**`BPM_A2A_OVER_HTTP=true`** allows two operations on `POST /tools/call`, nothing else of the tool:

- `delegate` sends `payload` to an agent that the gateway's own registry lists (`agent_id` as `<plugin>:<agent>`), then waits for the result, up to about 6 minutes. Give the caller a longer timeout. After that the answer is `accepted`, with a `task_id`.
- `poll` asks for the result of such a `task_id`.

The address is always `A2A_GATEWAY_URL`; a request cannot name one, and an unknown field is refused.
`A2A_GATEWAY_API_KEY` has to be set, or every `delegate` is refused (`A2A_GATEWAY_NOT_CONFIGURED`). `task_type` has to be
a name without spaces, because it goes into the audit log. The payload does not, but it is stored with the task in the
`a2a_tasks` collection. Both operations need the `admin` grant, which `GOVERNANCE_API_KEY` has. Looking up, creating or
changing agents and receiving tasks stay off the bridge.

What to know before you switch it on:

- **Results are shared.** Whoever has a task's id can poll it, not only the caller that sent it: over the bridge with the `admin` grant, in a terminal session with `write`.
- **A caller that leaves early never gets the `task_id`.** The task goes on and its result is stored, but the id is only in the answer of `delegate`.
- **`poll` waits too**, up to the same 6 minutes while the job runs. While a task is still on its way to the gateway it answers `A2A_TASK_BEING_SENT`: poll again. A record without a job id counts as lost (`A2A_TASK_NOT_DISPATCHED`) after 26 minutes.
- **The same agent and the same `task_type` twice within 60 seconds are refused** (`A2A_LOOP_SUSPECTED`) while the first task is unfinished, also from another caller and with another payload: it could be a loop.
- **There is no limit on how many `delegate` calls wait at the same time.**
- **Deleting a memory does not reach `a2a_tasks`.** A payload or a result that quotes it stays there.

In team mode the setting has no effect: the gateway would see this server and not the person, and a stored result has no
owner. The server's log says at the start whether the tool is on. The compose file of this repository runs no gateway and
passes on neither this setting nor the `A2A_GATEWAY_*` ones.

Health check: `curl -H "x-api-key: $GOVERNANCE_API_KEY" http://127.0.0.1:5681/governance/health`. `moves.ok` is false when memories cannot be copied or moved, and `moves.detail` says what to do. `team` says whether team mode is on.
On an empty Qdrant the first start creates several dozen collections before the bridge listens
(about 30–60 s).

## Guard policy, security events and model pins (OWASP AMG P2 items 11, 12, 14)

Spec: `docs/specs/2026-12-20-amg-policy-events-pinning-spec.md`.

| Variable | Default | Notes |
|----------|---------|-------|
| `BPM_GUARD_POLICY` | `default` | `default` (the guard's behaviour before policies), `strict`, or the path of a JSON policy file (example: `guard-policy.example.json` in the package). Re-read when the file changes. A file that cannot be read or does not validate blocks every screened write until it is fixed; the startup log and `bpm_guard_policy_valid` say so. |
| `BPM_SECURITY_EVENTS_STDERR` | `flagged` | One JSON line per security event on stderr: `flagged` (anything but an allow, pin failures, audit failures), `all`, or `off`. |
| `BPM_SECURITY_EVENTS_PG` | on | With `CLAUDE_MEMORY_PG_*` set, each event is a row in `audit.security_events` (append-only). `off` disables. |
| `BPM_AUDIT_MIRROR` | on | With `CLAUDE_MEMORY_PG_*` set, every audit row is mirrored to `operational.audit_log` content-free (free text as `hmac-sha256:`, typed reasons too), `STAGE_8_DUAL_WRITE` included: the table is append-only, so nothing could be taken out of it later. The entry in the Qdrant `audit_log` collection has the same fingerprints instead of memory text, and keeps some typed reasons readable (MCP-TOOLS.md, "Entries hold fingerprints, not text"). `off` disables. |
| `BPM_AUDIT_KEY` | *(empty)* | Key of those fingerprints and of the ones in `audit.recall_trace`; `BPM_AUDIT_KEY_FILE` works too. Give the dashboard the same value. Empty: each process makes a random key at its start, so equal texts have equal fingerprints only within one run. `npm run audit:clean -- --apply` needs it. |
| `BPM_SECURITY_ALERT_URL` / `BPM_SECURITY_ALERT_API_KEY` | *(unset)* | POST a JSON alert for a model-pin failure or an audit-write failure, at most one per kind per minute. http/https only, no user name or password in the URL, no redirects; the key goes as `x-api-key`. |
| `EMBED_MODEL_DIGEST` | *(unset)* | sha256 of `EMBED_MODEL` as Ollama `/api/tags` reports it. A mismatch, a missing model or an unreachable Ollama stops embedding (`memory_store` fails, recall degrades). |
| `CLASSIFIER_MODEL_DIGEST` | *(unset)* | The same for `CLAUDE_MEMORY_CLASSIFIER_MODEL`; on failure the classifier is not prompted and sensitivity falls back to `internal` with `needs_classification_review`. |
| `RERANK_MODEL_DIGEST` / `RERANK_MODEL` | *(unset)* / `cross-encoder` | Checked against the reranker's `GET /health` field `model_digest`; on failure reranking is skipped (`model_pin_<state>`). |
| `BPM_MODEL_PIN_RECHECK_MS` | `60000` | How long a pin verdict is cached. |

The server logs each model's observed digest at startup, ready to copy into the pin.
`GET /metrics` on the governance bridge (`x-api-key` or `Authorization: Bearer` with
`GOVERNANCE_API_KEY`) returns the security counters in Prometheus text format.

## Per-principal access (OWASP AMG P2 item 16, P1 items 9 and 10)

Spec: `docs/specs/2026-12-21-amg-access-control-spec.md`. How to set it up:
[Per-principal access](../../../docs/ADMINISTRATOR.md#per-principal-access).

| Variable | Default | Notes |
|----------|---------|-------|
| `BPM_ACCESS_POLICY` | *(unset)* | Path of a JSON access policy (example: `access-policy.example.json` in the package): principals, their grants and projects, and each one's own bridge key; for several people also `person` and `sign_in` ([Team memory](../../../docs/TEAM-MEMORY.md)). With the shipped Docker Compose set `BPM_ACCESS_POLICY_FILE` in `.env` instead; `init/team-person.sh` does it. Read once at startup, at most 64 KiB, refused when group or others can write it. A file that cannot be read or does not validate fails closed: every stdio tool call is refused and only `GOVERNANCE_API_KEY` authenticates on the bridge. |
| `BPM_PRINCIPAL` | *(policy `stdio_principal`, else `local`)* | Which principal in the policy the stdio process is. Set it in the launch configuration; a tool argument can never change it. A name the policy does not define is refused everything. |
| `BPM_ACCESS_DEFAULT` | `agent` (before 4.0.0: `admin`) | The stdio principal's grants when there is no policy file. `agent` allows only `read` and `write` (what it refuses: [Per-principal access](../../../docs/ADMINISTRATOR.md#per-principal-access)); `admin` is every grant. Any other value refuses everything. Unset or empty is `agent`, with one line in the log at start. From 4.2.0 on each refusal for a missing grant names the setting. Docker Compose passes it from `.env`. |
| `BPM_TEAM` | *(unset)* | `on`: team mode, memories are hidden from teammates unless shared with the project, and not encrypted per person ([Team memory](../../../docs/TEAM-MEMORY.md)). It is also on when `BPM_PERSON` is set or the access policy names a `person`; `off` does not turn it off then, it counts as a setting that cannot be used. |
| `BPM_PERSON` | *(unset)* | The person behind the stdio session and `GOVERNANCE_API_KEY`, `self-declared`: 1 to 128 letters, digits and `. _ : @ -`, starting with a letter or digit. An invalid id, or one that differs from the `person` of the policy entry, counts as no person: project memories only, no writes. |
| `BPM_UNOWNED_OWNER` | *(unset)* | In team mode, the person to whom the memories without an owner belong. Unset: nobody sees them. |
| *(each `key_env`)* | *(unset)* | A principal's own governance-bridge key, sent as `x-api-key`; `<NAME>_FILE` works too. At least 32 characters, not equal to `GOVERNANCE_API_KEY` or to another principal's key; a key that fails these checks is ignored and the startup log names the principal. |
| `BPM_AUTHZ` | `native` | `broker`: every consequential operation (forget, bulk, rollback, quarantine review, global write, all-project recall, admin tools) also needs an allow from a Bulletproof authz broker, for the operator too. Reads and single writes never ask it. |
| `AAB_URL` | *(unset)* | The broker: `https://host:port` (a path prefix is allowed), or `http://` only to loopback (the PEP token is a bearer credential). No user name or password, query or fragment. The token is sent only to `AAB_URL/v1/decide`, and redirects are not followed. Required with `BPM_AUTHZ=broker`. |
| `AAB_PEP_TOKEN` / `AAB_PEP_TOKEN_FILE` | *(unset)* | The broker token with the `pep` role. Required with `BPM_AUTHZ=broker`. |
| `AAB_NODE_ID` | *(unset)* | The broker node's `did:key` (its `/.well-known/aab-node.json`). A decision signed by any other key is refused. Required with `BPM_AUTHZ=broker`. |
| `BPM_AUTHZ_TIMEOUT_MS` | `1000` | Per-decision timeout, 50 to 30000. A timeout, 5xx, 401, 403 or 429 is a refusal. |
| `BPM_AUTHZ_CLASSIFICATION` | `internal` | The `resource.classification` sent to the broker; must be one of the broker policy's levels. |
| `BPM_SELF_REINFORCEMENT_SIMILARITY` | `0.92` | A `memory_store` whose embedding is at least this similar to a memory recalled earlier in the same session is flagged `self_reinforcement` and stored below instruction grade. `off` disables the check. |

`BPM_MEMORY_WRITE_RATE_PER_MIN` is now counted per principal, not per caller-supplied
`source`; a principal's `write_rate_per_min` overrides it for that principal.

## Optional services

| Variable | Default | Notes |
|----------|---------|-------|
| `RERANK_ENABLED` | `true` | Cross-encoder reranking of recall candidates through a `/rerank` service. Recall fails open (unreranked) when the service is unreachable; set `false` if you do not run one. |
| `RERANK_URL` | `http://127.0.0.1:11435` | Reranker endpoint. |
| `RERANK_TIMEOUT_MS`, `RERANK_CANDIDATES` (50), `RERANK_OVERFETCH` (3), `RERANK_WEIGHT` (1) | | Tuning. |
| `A2A_GATEWAY_URL` | `http://127.0.0.1:8100` | A2A gateway for the `a2a_protocol` delegate/poll tools. |
| `A2A_GATEWAY_API_KEY` | *(empty)* | Credential for that gateway. |
| `A2A_GATEWAY_KEY_CLASS` | `standard` | `standard` or `elevated`. |
| `AAB_AGENT_KEY_FILE` | *(unset)* | Ed25519 private key (PKCS#8 PEM, mode 0600) for calling an a2a-gateway that has bulletproof-authz-broker (AAB) turned on. Set, every gateway `POST` carries a signed `X-AAB-Principal` (a `did:key` and a short-lived EdDSA proof of possession); job polls stay unsigned. A missing key, a key readable by group or others, or no `AAB_AGENT_CLASS` makes every gateway call fail closed without dialing; the rest of the server keeps working. Unset: unchanged behaviour. |
| `AAB_AGENT_CLASS` | *(unset)* | The agent class the broker's policy binds this key to. Required with `AAB_AGENT_KEY_FILE`. |
| `AAB_AGENT_INSTANCE`, `AAB_AGENT_VERSION` (`sha256:<hex>`), `AAB_AUDIENCE` (`aab`), `AAB_PROOF_TTL_S` (120, max 300) | | Optional principal fields. |
| `PROOF_STATE_DIR` | *(unset)* | Absolute directory (a volume) for the proof engine's state: the database defaults to `<dir>/guardrail-proofs.db`, the keys to `<dir>/keys/ed25519-{private,public}.pem`, and the server generates the private key when it is absent and derives the public key from it. Set, a proof engine that cannot start stops the server (exit 1). See [Running in a hardened container](../../../docs/ADMINISTRATOR.md#proof-engine-state-and-rekor). |
| `PROOF_DB_PATH` | `<package>/data/guardrail-proofs.db` | Guardrail-proof store (SQLite); `<PROOF_STATE_DIR>/guardrail-proofs.db` when that is set. |
| `ED25519_PRIVATE_KEY_PATH` / `ED25519_PUBLIC_KEY_PATH` | `<package>/keys/…` | Signing keys, generated by `init/init-governance.sh`, or by the server when `PROOF_STATE_DIR` is set (otherwise it never generates them; without them `guardrail_proof` is off). They must lie inside the keys directory (`<package>/keys`, or `<PROOF_STATE_DIR>/keys`). In the compose stack they are not in the image: mount them and set these paths to enable the proof engine there. |
| `REKOR_ENABLED` | `true` | `false` (also `0`/`off`/`no`): never publish to a transparency log; proofs stay local. Any value other than the true/false forms refuses to start. |
| `REKOR_URL` | `https://rekor.sigstore.dev` | Transparency log for signed proofs. With keys present and `REKOR_ENABLED` on, the server publishes a Merkle root and the public key here every hour (no memory content). |
| `CLAUDE_PROJECT` | *(cwd name)* | Active project scope for store/recall. Without it and with `/` as the working directory: `global`, or `no-project` for a stdio session that may write but not into `global`. |
| `SESSIONS_JSONL_DIR` | `$HOME/.claude/projects` | Folder of Claude Code session files (`*.jsonl`) that `sessions_search` / `sessions_list` / `sessions_read` scan, read-only. When it is missing or unreadable the `jsonl` source reports `unavailable` with a reason naming the path it tried; the other sources still answer. In the compose stack the container has no such folder: add the opt-in overlay, `SESSIONS_HOST_DIR=$HOME/.claude/projects docker compose -f docker-compose.yml -f docker-compose.sessions.yml up -d mcp-server`, which mounts that folder read-only at `/sessions` and sets `SESSIONS_JSONL_DIR=/sessions` (compose refuses to start while `SESSIONS_HOST_DIR` is empty; the folder must exist and be readable by the image's `node` user, uid 1000; the image must be a release that has these tools). Without it the source reports `unavailable`. See [MCP-TOOLS.md](MCP-TOOLS.md#past-session-tools). |

## Recall test set

Used by `npm run eval:recall`, `eval:recall:probe`, `eval:recall:gate` and `eval:recall:compare`
(`tests/recall-eval/`, run on demand against live services, never in `npm test`). It also reads
the backend variables above. See [`tests/recall-eval/README.md`](../tests/recall-eval/README.md).

| Variable | Default | Notes |
|----------|---------|-------|
| `RECALL_EVAL_QUESTIONS` | `tests/recall-eval/questions.json` | Path of the questions file, absolute or relative to the working directory (`npm run` runs from `packages/mcp-server`). The default file is gitignored; copy the format from `tests/recall-eval/questions.example.json`. |
| `RECALL_EVAL_JUDGE_MODEL` | *(none)* | Ollama model tag for the judge that grades answers no phrase group matched, called at `OLLAMA_URL`. No default: unset or empty means phrase-only grading, and the run notes say `phrase-only grading (RECALL_EVAL_JUDGE_MODEL unset)`. |
| `RECALL_EVAL_BACKUP_DIR` | *(none)* | Folder that receives a copy of the questions file (`questions-<date>-<sha8>.json`) whenever its content changes. No default: unset means no backup is taken, and the run notes say so. |

## Polarity backfill CLI and scripts

Used by `npm run polarity:*`, `scripts/polarity/memory-polarity-sweep.sh` and the
migration scripts under `scripts/migrations/`.

| Variable | Default | Notes |
|----------|---------|-------|
| `BPM_ENV_FILE` | `${XDG_CONFIG_HOME:-~/.config}/bulletproof-memory/memory.env` | Env file (owned by you, mode 0600) holding `CLAUDE_MEMORY_PG_*`, `QDRANT_URL`, `QDRANT_API_KEY`, `OLLAMA_URL`. The sweep wrapper reads only those keys. The migration scripts fall back to the process environment when no file exists. |
| `BPM_NODE` | first `node` on `PATH` | Node binary for the sweep wrapper. |
| `BPM_POLARITY_CLI` | `<package>/dist/polarity-backfill-cli.js` | Built CLI for the sweep wrapper. |
| `BPM_POLARITY_REPORT_DIR` | `~/.config/bulletproof-memory/reports` | Dry-run reports go here when the folder exists, otherwise into the run directory. |
| `BPM_REDACTOR_PATH` | *(unset: no redactor)* | Optional secret redactor for report samples: the path of an executable (a script needs a `#!` line and the execute bit; a file that starts with neither `#!` nor a native binary header is refused before it is started and gives no sample, on macOS and Linux alike, so it is never run by `/bin/sh`) that reads text on stdin and writes the redacted text to stdout. It is run directly, with no arguments and an environment of only `PATH=/usr/bin:/bin`, `HOME` and the UTF-8 switches `PYTHONUTF8=1` / `PYTHONIOENCODING=utf-8`; a non-zero exit, a failure to start (a script without a `#!` line is refused) or a run longer than 10 s drops the sample; a run past 10 s is sent SIGTERM and, still running 2 s later, SIGKILL. Unset or absent means samples are withheld (fail closed). |
| `BPM_GATE_LOGS` | *(unset: guard off)* | Optional gate-health guard for the dry run, write and sweep: a JSON array of `{"gate", "path", "needle"}`, the logs of other consumers of the same Ollama. A run refuses to start when a named log is unreadable, and stops when the count of lines holding `needle` rises. Only counts are read. Example: `[{"gate":"other-job","path":"/var/log/other-job.log","needle":"ollama timeout"}]`. |

| `BULLETPROOF_MEMORY_REPLICAS` | *(unset: no replicas)* | Absolute path to the replica table (JSON, see below). Also read by the sweep wrapper from `BPM_ENV_FILE`. |

### Replica propagation (optional)

Replica propagation (`--propagate --target <name>`, and the hourly sweep's propagation step)
is an advanced, opt-in feature for operators who run read replicas reachable over SSH. With
`BULLETPROOF_MEMORY_REPLICAS` unset the replica table is empty: `--propagate` is refused
and the sweep propagates nothing.

To enable it, copy `replicas.example.json` (package root), edit it, and point the variable
at it:

```json
{
  "replica1": {
    "sshAlias": "replica1",
    "localPort": 16334,
    "remoteHost": "127.0.0.1",
    "remotePort": 6334,
    "keyFile": ".config/bulletproof-memory/replica1-qdrant.key",
    "keyVar": "REPLICA1_QDRANT_API_KEY"
  }
}
```

| Field | Rule |
|-------|------|
| name (the key) | `[a-z][a-z0-9]{0,15}`: no `-`, because it is part of run ids (`prop-<name>-<stamp>`) and state file names. At most 8 replicas. |
| `sshAlias` | Host alias from your `~/.ssh/config`; letters, digits, `.`, `_`, `-`, never a leading `-`. |
| `localPort` | Loopback port the tunnel binds (1024-65535, unique per replica). The replica URL is always `http://127.0.0.1:<localPort>`. |
| `remoteHost` / `remotePort` | Where the replica's Qdrant listens, as seen from the replica host (usually `127.0.0.1` / `6334`). |
| `keyFile` | Path relative to `$HOME` of a file (yours, mode 0600) holding exactly one `<keyVar>=<key>` line. |
| `keyVar` | Upper-case variable name used in that file. |

The file must be a regular file owned by you and not group- or other-writable. Any invalid
field rejects the whole table; the CLI then refuses `--propagate`, `--sweep`,
`--approve-sweep` and `--verify` and prints the reason. The replica names are part of the
approved sweep config, so changing the replica set requires a fresh `--approve-sweep`.
Each replica also needs a filter-probe record (`<state>/filter-probe-<name>.json`); see the
CLI `--help`.
