# Install Guide — bulletproof-memory

This guide takes you from a clean machine to a running memory system: the MCP server,
the web dashboard, and the 33 maintenance workflows (31 of them scheduled), all backed by Qdrant,
Postgres (with pgvector), Ollama, and n8n.

There are two paths:

1. **[Turnkey stack](#1-turnkey-stack-recommended)** — one clone, one command. Brings up
   everything. Recommended for almost everyone.
2. **[MCP server only](#2-mcp-server-only)** — run just the MCP server against your own
   Qdrant / Ollama / Postgres.

---

## Prerequisites

| Requirement | Notes |
|-------------|-------|
| **Docker Engine + Compose v2** | `docker compose version` must work. Docker Desktop (macOS/Windows) or Docker Engine (Linux). |
| **Disk** | ~8–10 GB free. The Ollama service pulls `nomic-embed-text` and `llama3.2:3b` (multi-GB) on first run. |
| **RAM** | 4 GB is enough for a local install; 8 GB comfortable with the opt-in Memgraph profile running. |
| **Ports** | Defaults: `6333` (Qdrant), `5432` (Postgres), `11434` (Ollama), `5679` (n8n), `5681` (governance HTTP), `8092` (dashboard), `7687` (Memgraph, opt-in profile `graph`). All overridable in `.env`. |
| **Node.js 22+** | Only for the *MCP-server-only* path (§2). Not needed for the turnkey stack. |

> **Bring your own Ollama.** The `ollama` service in the compose file pulls
> `EMBED_MODEL` and `MEMORY_LLM_MODEL` on first boot. If you already run Ollama, comment out that service
> in `docker-compose.yml` and set `OLLAMA_URL` in `.env` to your existing instance, at an
> address the containers can reach (for example `http://host.docker.internal:11434`). The MCP
> server, the dashboard and the n8n workflows all read it; the workflows also embed with
> `EMBED_MODEL`.

---

## 1. Turnkey stack (recommended)

Follow the [README quickstart](../README.md#quickstart): clone the release tag, download the
compose file that release attaches (`bulletproof-memory-docker-compose.yml`, pinned to its own
images), check it against its `.sha256`, move it over `docker-compose.yml`, then run
`./install.sh`. The repository's own `docker-compose.yml` may lag one release. To upgrade
later, see [Upgrades](ADMINISTRATOR.md#upgrades).

`install.sh` performs, in order:

1. **Preflight** — verifies Docker is installed, the daemon is reachable, and the
   `compose` plugin is present. Fails fast with a clear message if not.
2. **`.env` bootstrap** — copies `.env.example` → `.env` (mode 600) if you don't have one
   yet. It then runs `init/ensure-secrets.sh` and `init/ensure-session-secret.sh`, which
   write a random 64-hex value for each secret whose line is missing or empty
   (`QDRANT_API_KEY`, `MEMPG_PASSWORD`, `N8N_ENCRYPTION_KEY`, `WEBHOOK_API_KEY`,
   `GOVERNANCE_API_KEY`, `SESSION_SECRET`). Compose refuses to start without them. Values
   that are already set are left alone (see [Configuration](#configuration)).
3. **`docker compose up -d`** — pulls and starts Qdrant, Postgres, Ollama, n8n,
   the MCP server, and the dashboard (the last two are this repo's release images, pinned by
   digest in `docker-compose.yml`). On a fresh data volume Postgres runs
   `packages/mcp-server/db/init/*.sql`, creating the `audit`, `memory`, `operational` and
   `telemetry` schemas (cold tier, episodes, transcripts and their lifecycle, session
   concepts, audit, recall traces, session telemetry).
4. **Health wait** — polls until Qdrant and Postgres report healthy (up to ~5 minutes).
5. **Initialization** — runs `init/run-init.sh` to create the Qdrant collections and
   indexes (including the `session_transcripts` collection) and the Ed25519 keypair for
   `guardrail_proof` in `packages/mcp-server/keys`. The Postgres schema comes from step 3.
6. **Workflow import** — waits for n8n's first-boot migration, then runs
   `workflows/import-workflows.sh` to load the 33 workflows (31 scheduled, 2 webhook-only).
7. **Webhooks and canary fixtures** — restarts n8n so the imported webhook workflows
   register their endpoints, then runs `init/seed-canary-fixtures.sh` to seed the memories
   the weekly DRM canary probes. If seeding fails, re-run that script once the stack is up.
8. **Claude Code recall hooks** — when Claude Code is on the machine (`claude` on `PATH`, or
   an existing `~/.claude` / `$CLAUDE_CONFIG_DIR`), runs
   `integrations/claude-code/install-hooks.sh`, which adds the prompt-recall and
   project-memory hooks to Claude Code's user `settings.json` (backup first, nothing else in
   the file changed, a second run adds nothing). `BPM_CLAUDE_HOOKS=0` skips this step, and
   so does [`BPM_SHARED_ONLY`](PRIVATE-MEMORY.md#setting-up-the-team-server);
   `install-hooks.sh --uninstall` removes the entries. See
   [`integrations/claude-code/README.md`](../integrations/claude-code/README.md#install).

When it finishes you'll see the service URLs printed:

```
  Dashboard:  http://localhost:8092
  n8n:        http://localhost:5679
  Qdrant:     http://localhost:6333
```

### Verify the install

```bash
# All containers up?
docker compose ps

# Qdrant answering (needs your QDRANT_API_KEY from .env)
curl -s -H "api-key: $(grep '^QDRANT_API_KEY=' .env | cut -d= -f2)" \
  http://localhost:6333/collections | python3 -m json.tool

# Dashboard reachable
curl -s -o /dev/null -w "dashboard -> HTTP %{http_code}\n" http://localhost:8092/
```

Then open **http://localhost:8092** in a browser.

### Post-install steps

The installer prints these; they're required for full functionality:

1. **One n8n credential; no cloud API key.** The workflows read `QDRANT_API_KEY`,
   `GOVERNANCE_API_KEY`, `OLLAMA_URL` and `EMBED_MODEL` from the n8n container environment,
   and every LLM step runs on the local Ollama (`MEMORY_LLM_MODEL`, default `llama3.2:3b`;
   `EMBED_MODEL`, default `nomic-embed-text`). The one exception is the DRM canary
   (`memory-drm-canary-weekly-mon-3am`): its `Insert memory_health Row` node is an n8n
   Postgres node and needs a Postgres credential. In the n8n UI create one with host
   `postgres`, port `5432`, and the `MEMPG_DB` / `MEMPG_APP_USER` / `MEMPG_APP_PASSWORD` values (`MEMPG_USER` / `MEMPG_PASSWORD` on a stack installed with `BPM_PG_ROLES=0`) from
   `.env`, and select it on that node. Until you do, the canary's recall runs but no
   `audit.memory_health` row is written.
2. **Set a dashboard user name and password.** Set `DASHBOARD_USER` in `.env` to a name you choose. Generate a hash and put it in `.env`, then re-apply:
   ```bash
   python3 -c "import hashlib,secrets;p='YOUR_PASSWORD';s=secrets.token_hex(16);print('pbkdf2_sha256\$600000\$'+s+'\$'+hashlib.pbkdf2_hmac('sha256',p.encode(),bytes.fromhex(s),600000).hex())"
   # paste into DASHBOARD_PASS_HASH in .env, then:
   docker compose up -d
   ```
3. **Wire your MCP client** to the server — see
   [How To Use](HOW-TO-USE.md#connecting-an-mcp-client).

---

## 2. MCP server only

Run just the MCP server against infrastructure you already have (or intend to host
separately). You supply Qdrant, Ollama, and optionally Postgres.

```bash
git clone https://github.com/BulletproofSoftwareAI/bulletproof-memory.git
cd bulletproof-memory/packages/mcp-server
npm install
npm run build            # tsc -> dist/
cp .env.example .env     # set QDRANT_URL, QDRANT_API_KEY, OLLAMA_URL, Postgres creds
set -a; . ./.env; set +a # the server reads the environment only; it does not load .env
node dist/index.js
```

Minimum for basic `memory_store` / `memory_recall`: a reachable Qdrant (default
`http://localhost:6333`) and Ollama (`http://localhost:11434`) with `nomic-embed-text`
pulled. Postgres adds the cold tier, episodes, transcripts, and audit. Memory links live in Qdrant
(`memory_links`); Memgraph is opt-in and only needed to import an older Memgraph graph.

Run the built-in diagnostic against your stack:

```bash
npm run self-test
```

---

## Configuration

All configuration is environment-driven via `.env` (copied from
[`.env.example`](../.env.example)). No secret has a default: `docker compose` refuses to
start while one is empty, and `install.sh` generates each one that is missing.

| Variable | Default | Notes |
|----------|---------|-------|
| `BIND_ADDR` | `127.0.0.1` | Address every published port binds, except the governance HTTP port, which always binds `127.0.0.1`. Leave it on loopback unless the host is firewalled or fronted by a TLS reverse proxy. |
| `QDRANT_API_KEY` | *(empty; generated)* | Required. Read by init, server, dashboard and n8n. |
| `MEMPG_PASSWORD` | *(empty; generated)* | Required. Postgres password; stored in the data volume on first start, so keep it with the volume. |
| `N8N_ENCRYPTION_KEY` | *(empty; generated)* | Required. Encrypts stored n8n credentials; keep it with the n8n data. |
| `WEBHOOK_API_KEY` | *(empty; generated)* | Required. The Claude Memory Gateway webhook rejects requests without it. |
| `GOVERNANCE_API_KEY` | *(empty; generated)* | Required. Guards the MCP governance HTTP endpoint (`:5681`). |
| `BPM_AUDIT_KEY` | *(empty; generated)* | Recommended. Key of the fingerprints that stand for texts in the audit log. Same value for the server and the dashboard. Empty: fingerprints match only inside one run of a process. |
| `DASHBOARD_PASS_HASH` | *(empty)* | **Yes** — salted pbkdf2 hash of your dashboard password (see post-install step 2). |
| `SESSION_SECRET` | *(empty in `.env.example`)* | Signs dashboard session cookies. `install.sh` writes a random 64-hex value when it is empty; `docker compose` refuses to start while it is empty, and the dashboard refuses a value shorter than 32 characters. |
| `DASHBOARD_USER` | `admin` | **Choose one** — the user name you sign in to the dashboard with. Without it the name is `admin` and the dashboard logs a warning; a later major version will require the setting. |
| `EMBED_MODEL` | `nomic-embed-text` | Change only if you use a different Ollama embedding model (768-dim, or re-init collections). |
| `MEMORY_LLM_MODEL` | `llama3.2:3b` | Local model for the LLM-backed workflows and the store-time classifier. |
| `CLAUDE_MEMORY_POLARITY_MODE` | `regex` | `ollama` enables model-based polarity labelling. In the compose stack it falls back to regex: the polarity classifier only calls a loopback Ollama (`polarity.ts`) and checks the pinned model's files under `~/.ollama/models` on the server's own filesystem. |
| `STAGE_8/13_DUAL_WRITE` | `false` | Set `true` to mirror writes into the Postgres tiers. (`STAGE_11_DUAL_WRITE`, the cold-tier mirror, has no effect in this release: nothing calls it.) |
| Port variables | see table above | Change on collision with existing services. |

Every MCP-server variable is listed in
[`packages/mcp-server/docs/CONFIGURATION.md`](../packages/mcp-server/docs/CONFIGURATION.md).
Full administration (backups, upgrades, scaling, security hardening) is covered in the
[Administrator Guide](ADMINISTRATOR.md).

---

## Troubleshooting install

| Symptom | Cause / fix |
|---------|-------------|
| `Docker daemon not reachable` | Start Docker Desktop / `systemctl start docker`, then re-run `./install.sh`. |
| Qdrant/Postgres never report healthy | Check `docker compose logs qdrant postgres`. Usually a port collision — change the port in `.env`. |
| Workflow import "had issues" | n8n was still migrating. Re-run `bash workflows/import-workflows.sh`, or import from the n8n UI. |
| Ollama pull is slow / stalls | The models are multi-GB. Watch `docker compose logs ollama`; or bring your own Ollama and comment out the service. |
| Dashboard shows 401 / can't log in | `DASHBOARD_PASS_HASH` unset, or another user name than `DASHBOARD_USER` (`admin` when it is not set). Set both (see post-install step 2) and `docker compose up -d`. |
| `required variable SESSION_SECRET is missing a value` | Run `bash init/ensure-session-secret.sh` (writes a random value into `.env`), then retry. |
| `required variable ... is missing a value` for `QDRANT_API_KEY`, `MEMPG_PASSWORD`, `N8N_ENCRYPTION_KEY`, `WEBHOOK_API_KEY` or `GOVERNANCE_API_KEY` | Run `bash init/ensure-secrets.sh`. On an install from before these became required, first put the value the stack was created with into `.env` (older releases used `memory` for `MEMPG_PASSWORD` and `changeme-encryption-key` for `N8N_ENCRYPTION_KEY`), or Postgres and n8n will reject the new one. |
| A service is no longer reachable from another machine | Published ports now bind `127.0.0.1`. Set `BIND_ADDR` in `.env` (see Configuration) and `docker compose up -d`. |

More runbooks are in the [Administrator Guide](ADMINISTRATOR.md#runbooks).

---

Apache-2.0 © 2026 bulletproofsoftware-ai. See [LICENSE](../LICENSE) and [NOTICE](../NOTICE).
