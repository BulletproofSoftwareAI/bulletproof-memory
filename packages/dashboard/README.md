# bulletproof-memory — dashboard

**A web dashboard for [bulletproof-memory](https://github.com/BulletproofSoftwareAI/bulletproof-memory) — browse, search, and visualize an AI agent's memory.**

A FastAPI + server-rendered dashboard over the same Qdrant and Postgres backends
the [bulletproof-memory](https://github.com/BulletproofSoftwareAI/bulletproof-memory)
MCP server writes to. It auto-discovers your Qdrant collections at runtime, so new
collections appear automatically without config changes.

## Pages

| Page | What it shows |
|------|---------------|
| **Dashboard** | Health of every backend + memory counts at a glance |
| **Memories** | Browse & filter stored memories across tiers. **Delete** erases a memory, pinned or not, from the eleven memory collections (`claude_memories`, `short_term_memory`, `working_memory`, `memories_hot`, `memories_warm`, `memories_cold`, `learnings`, `procedures`, `trajectories`, `episodes`, `heuristics`), together with every copy made under another id that names it as its source. Summaries built from it are rewritten without its section, or deleted when nothing is left. In the audit log an earlier audit entry keeps its record (ids, collection, time, fingerprints) but loses the erased memory's text: an entry that names the memory's id (in any id field at any depth, or quoted in free text) loses the text of the object that names it, and any string in it equal to one of the memory's tags; and in every entry, named or not, a string at any depth (in lists too) is hashed when it holds any 12 consecutive characters of the memory's text (every string in the memory except what the program wrote itself (`packages/mcp-server/docs/MCP-TOOLS.md` lists it, and the one kind of value that stays in an entry and is named instead: a UUID under an id key) and the listed metadata keys: ids (`id`, `*_id`, `*_ids`, the copy and derived link fields, `deleted` and `flagged_descendants`), times (`timestamp`, `time`, `*_at`, `*_date`), `*_sha256`, `collection`, `*_collection`, `project`, `type`, `memory_type`, `tier`, `sensitivity`, `provenance_status`, `temporal_class`, `sector`, `status`, `conflict_status`, `gov_approval_status`, `polarity*`; and its text before a dashboard edit; compared after Unicode NFKC, lower case (full case folding in the dashboard) and whitespace collapsing, with and without quote marks), equals the contradiction detector's first-5-words entity, or holds a content under 12 characters as whole words. The exception is the log entry of a dashboard edit of another memory that does not name this one: like the notes of other memories, it changes only for a clear quote; what may be a quote (20 characters in a row or more), or quotes what only a text made from several memories said, stays and is named in `may_quote`. The same rule hashes another memory's `conflict_reason` about it and matching queries in `audit.recall_trace` (the Postgres recall-trace sink). An error in any step, including a log or sink it cannot read whole, makes the erasure incomplete. Not covered: a paraphrase or a model's summary in other words; text under 12 characters (except a short content as whole words); a hyphen-less id inside free text; `pheromone_trails.task_context`; `recall_trace_result.ignore_reason`; text only the deleted memory held, after a failed step (a re-run still strips entries that name or quote the id, but the memory's own text went with the delete); the opt-in Postgres audit mirror; anything outside these stores. The response gives `audit_entries_stripped` (and `conflict_reasons_stripped`, `recall_traces_stripped` when there were any or the memory Postgres is configured). When an audit entry of the delete could not be confirmed as written, `audit_entries_missing` counts it and `note` says so; the delete stands, and the status can still be `ok`. The response is `incomplete` (HTTP 500, with `errors` and `still_present`) when a copy is still readable or any step reported an error, in Qdrant or in the memory Postgres. It does not follow memory links to derived memories (the MCP server's `data_sovereignty` `cascading_delete` does). In Postgres it removes the memory's rows from the cold tier (`memory.memories_cold`) and rewrites `audit.recall_trace` queries; it does not touch the other Postgres tables (the opt-in mirrors), Memgraph or sovereignty-zone records. |
| **Search** | Semantic search over collections (via Ollama embeddings) |
| **Explorer** | Drill into any discovered Qdrant collection |
| **Tiers** | Hot / warm / cold / long-term tier views |
| **Knowledge** | Episodes, learnings, procedures, trajectories |
| **Graph** | Memory-link graph, read from the Qdrant `memory_links` collection (`/api/graph-data`; links below a minimum `strength`, 0.8 by default, are left out), as a project view (cross-project link counts) or a memory view. It does not read Memgraph; the System page only checks that Memgraph answers |
| **Governance** | Constitutional assessments, red-team, compliance |
| **Sessions** | Session recordings & transcripts |
| **Decisions** | The decisions in long-term memory: every memory in the Qdrant `claude_memories` collection stored with type `decision` (`memory_store`) or tagged `decision`, newest first (`/api/decisions`; the newest 1000 are listed), with project and status filters. A row opens the full text. It reads Qdrant only; no Postgres table is involved |
| **Analytics** | Aggregate stats and trends |
| **System** | Live backend health (Qdrant, Postgres, Ollama, Memgraph, n8n `/healthz`; per-workflow status is in the n8n UI) |

---

## Quickstart (Docker Compose — the whole stack)

The dashboard runs as part of the full stack. Follow the
[root README quickstart](../../README.md#quickstart): clone the release tag, download the
compose file that release attaches (`bulletproof-memory-docker-compose.yml`, pinned to its own
images), check it against its `.sha256` and move it over `docker-compose.yml` at the repo root.
The repository's own `docker-compose.yml` may lag one release. The quickstart ends with
`./install.sh`, which creates `.env` (with random secrets and a `SESSION_SECRET`) and brings up
Qdrant + Postgres + Ollama + n8n + the MCP server + this dashboard. Then, from the
**repo root**, set your login and recreate the stack:

```bash
# In .env, set DASHBOARD_USER and DASHBOARD_PASS_HASH (double each "$", see .env.example), then:
docker compose up -d
```

Do not copy `.env.example` over `.env` after `install.sh` has run: that replaces the generated
secrets the running stack already uses.

Open **http://localhost:8092** and log in. See the
[root README](../../README.md) for the full stack.

> **Bring your own Ollama.** The `ollama` service pulls `nomic-embed-text` on first
> run (a multi-GB download). If you already run Ollama, comment out the `ollama`
> service and set `OLLAMA_URL` in `.env` to your instance, at an address the containers
> can reach (for example `http://host.docker.internal:11434`).

### Set the login password

Auth uses a salted PBKDF2-HMAC-SHA256 hash (`pbkdf2_sha256$600000$<salt>$<digest>`), not a
plaintext password. Only that format is accepted; a bare SHA-256 digest refuses every login.

```bash
python3 -c "import hashlib,secrets;p='YOUR_PASSWORD';s=secrets.token_hex(16);print('pbkdf2_sha256\$600000\$'+s+'\$'+hashlib.pbkdf2_hmac('sha256',p.encode(),bytes.fromhex(s),600000).hex())"
# put the result in .env as DASHBOARD_PASS_HASH (double each "$" there; see .env.example)
```

Session cookies are signed with `SESSION_SECRET`. Unset or empty means a random
per-process secret (sessions end on restart); a value shorter than 32 characters makes the
dashboard refuse to start. In the compose stack it is required (`install.sh` writes one).

---

## Manual install (dashboard only)

```bash
cd app
pip install -r requirements.txt
cp ../.env.example ../.env     # fill in backend URLs + DASHBOARD_USER + DASHBOARD_PASS_HASH + SESSION_SECRET
set -a; . ../.env; set +a      # the app reads the environment only; it does not load .env
uvicorn main:app --host 127.0.0.1 --port 8092
```

The app finds `templates/` next to `main.py` and `config.yaml` next to it or one level up
(`CONFIG_PATH` overrides), so it runs from a source checkout as well as in the image.

You supply your own Qdrant, Ollama, and Postgres — see `.env.example` for every
variable the app reads.

---

## Configuration

- **Backends & auth** are configured via environment variables — see `.env.example`.
  Every credential can instead be read from a file named by `<NAME>_FILE`;
  `DASHBOARD_READ_TOKEN_FILE` adds a read-only token for `GET /api/stats`, `/api/recent`
  and `/api/decisions`; `MEMGRAPH_PROBE_ENABLED=false` turns off the Memgraph health probe.
  See [Running in a hardened container](../../docs/ADMINISTRATOR.md#running-in-a-hardened-container).
- **Under a path prefix, inside a front door's frame** (off by default; 1.1.24).
  `DASHBOARD_BASE_PATH` (for example `/memory`: empty, or one segment of 1 to 32
  lower-case letters, digits or `-`) is the prefix a front door strips before it relays a
  request. The routes still answer the unprefixed paths; every link, fetch, redirect and
  the cookie's `Path` carry the prefix. Every answer carries
  `frame-ancestors 'self'` in its `Content-Security-Policy` and `X-Frame-Options: SAMEORIGIN`,
  so only a page of the same origin can frame it. The same policy lets the browser run only
  the dashboard's own scripts. Chart.js and d3 are served from `/static/vendor/`
  (`app/static/vendor/README.md`), never from a CDN.
  `DASHBOARD_READ_ONLY=true` refuses `PUT`, `PATCH` and `DELETE` with 403 before any
  route runs, and the Memories page shows no Edit or Delete. Any other value than
  `true`, `false` or empty refuses to start, as does a bad prefix.
- **Team mode** (off by default). Set `BPM_TEAM=on` here as on every server of a store that
  several people use ([Team memory](../../docs/TEAM-MEMORY.md)); the shipped `docker-compose.yml`
  passes it from `.env`. Each person signs in with a key of their own, sees their own memories,
  the shared ones and their own past sessions, and changes what the memory server lets them
  change. Whoever signs in with the password is no person: they see and count project memories
  only and are refused every edit, delete, confirm and release. Private memories and memories
  without an owner are left out for them; `BPM_UNOWNED_OWNER` changes nothing there. The
  database tables are shown to nobody, because their rows may not say whose they are. The
  password's view has no past sessions. A shared link still names the ids of the memories it links, also of one
  that is not shown. `BPM_PERSON` or an unknown value of `BPM_TEAM` also turns team mode on,
  and never makes the viewer that person. The rule is in `app/team.py`; a route without an
  entry there is refused. Private means hidden from teammates: memories are not encrypted
  per person, and whoever runs the server, or holds the store's keys or a backup, can read
  them. Without the setting the dashboard asks the store at every request whether a record has
  an owner. If one has, the same rule applies; if the store cannot be read, nothing is changed.
- **Sign-in at a front door** (off by default). `DASHBOARD_TRUSTED_HEADER_FILE` names a
  file, owned by root in root-owned directories, not writable by group or others,
  holding one header name (`^[A-Za-z0-9-]{1,64}$`); `DASHBOARD_USER` must then be set
  explicitly. The dashboard treats a request from a loopback peer (`127.0.0.1`, or `::1`
  on IPv6; the TCP peer, never `X-Forwarded-For`) whose header equals `DASHBOARD_USER` as
  signed in, with no second login. Any other value, or any other peer, is ignored. The
  header is then the only way in: no dashboard cookie is accepted and the password form
  answers 403. Nothing is stored: the header is checked on every request, so `/logout`
  cannot end that session (sign out at the front door; the dashboard's logout is
  harmless). A file that breaks a rule refuses to start, and so does `FORWARDED_ALLOW_IPS`,
  `UVICORN_FORWARDED_ALLOW_IPS` or `UVICORN_PROXY_HEADERS` in the environment
  (`UVICORN_PROXY_HEADERS=false` is accepted).
  Optional, from 4.2.0 on: `DASHBOARD_TRUSTED_HEADER_SECRET_FILE` names a file with a secret that the front door
  must send as `X-Dashboard-Proxy-Secret` beside the header. Without it, what follows is all
  there is.
  **The trust boundary:** every process that can open a loopback connection to the
  dashboard is trusted as the operator, including any relay or sidecar in its network
  namespace and every client such a relay accepts. So the relay must accept only the front
  door, and the front door **must strip any client-sent copy of the header and set it
  itself**, only for the account that is the dashboard's operator. A published port is
  not loopback under rootful Docker, but `network_mode: host`, `container:` or `service:`,
  rootless Podman with pasta mapping host loopback, rootlesskit and `kubectl port-forward`
  can all deliver host connections as 127.0.0.1: do not publish the port in this mode
  unless you have checked. The image runs uvicorn with `--no-proxy-headers`; pass it too
  when you run uvicorn yourself. Details in
  [the administrator guide](../../docs/ADMINISTRATOR.md#dashboard-read-only-panel-token-and-memgraph-probe).
- **Collection grouping/labels** are advisory and live in `config.yaml`. Collections
  are *discovered* from live Qdrant at runtime; unknown ones still render (grouped as
  "other"). The config never needs to be kept in sync with your collections.

---

## Development

```bash
cd app && pip install -r requirements.txt
python3 -m pytest ../tests -q      # discovery, session-secret, page-render (source checkout) and delete/erasure tests
python3 -m py_compile main.py discovery.py routes_extended.py
```

---

## License

Apache-2.0 © 2026 bulletproofsoftware-ai. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
