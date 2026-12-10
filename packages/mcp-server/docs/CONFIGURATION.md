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
| `MEMGRAPH_CONTAINER` | `memgraph` | Container name the `graph_*` tools reach through `docker exec … mgconsole`. This needs the Docker CLI and socket, so the graph tools work only when the server runs on a host with Docker access; inside the compose `mcp-server` container (no Docker CLI, and the compose container is named `<project>-memgraph-1`) they fail. The server does not use `MEMGRAPH_URL`. |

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
(non-fatally) into the Postgres tables created by `db/init/`.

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

Health check: `curl -H "x-api-key: $GOVERNANCE_API_KEY" http://127.0.0.1:5681/governance/health`.
On an empty Qdrant the first start creates several dozen collections before the bridge listens
(about 30–60 s).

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
| `CLAUDE_PROJECT` | *(cwd name)* | Active project scope for store/recall. |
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
