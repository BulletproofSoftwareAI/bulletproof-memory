# Administrator Guide — bulletproof-memory

Operating the memory system in production: architecture, configuration, backups,
upgrades, security hardening, monitoring, and runbooks. If you just want to install and
use it, start with the [Install Guide](INSTALL.md) and [How To Use](HOW-TO-USE.md).

---

## Architecture at a glance

The stack is seven services (Memgraph optional) orchestrated by `docker-compose.yml`:

| Service | Image | Role | Host port (default) |
|---------|-------|------|---------------------|
| **qdrant** | `qdrant/qdrant` | Vector store — hot / warm / long-term / short-term tiers | 6333 → 6333 |
| **postgres** | `pgvector/pgvector:pg16` | Cold tier (FTS + trigram), episodes, transcripts, audit; also n8n's backing store. Schema: `packages/mcp-server/db/init` | 5432 |
| **ollama** | `ollama/ollama` | Local embeddings (`nomic-embed-text`, 768-dim) and local LLM (`MEMORY_LLM_MODEL`) | 11434 |
| **n8n** | `n8nio/n8n` | Runs the 33 scheduled maintenance workflows | 5679 → 5678 |
| **mcp-server** | built from `packages/mcp-server` | MCP tools (stdio) + governance HTTP | 5681 |
| **dashboard** | built from `packages/dashboard` | FastAPI web UI | 8092 |
| **memgraph** *(optional)* | `memgraph/memgraph` | Memory-link graph | 7687 |

Persistent state lives in named Docker volumes: `qdrant_data`, `postgres_data`,
`ollama_data`, `n8n_data`, `memgraph_data`. **These volumes are your data** — back them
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

33 n8n workflows run maintenance on schedules encoded in their filenames — **inside the
n8n container**, so there is no host cron/launchd and scheduling is identical across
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

---

## Backups

Your data is in the Docker volumes. Two things to back up regularly:

### Qdrant (vectors)

A helper is included:

```bash
bash init/backup-qdrant.sh          # snapshots every collection; exits non-zero if one fails
```

Or snapshot the volume directly:

```bash
docker run --rm -v bulletproof-memory_qdrant_data:/data -v "$PWD/backups:/backup" \
  alpine tar czf /backup/qdrant-$(date +%F).tar.gz -C /data .
```

### Postgres (cold tier, episodes, transcripts, audit, n8n)

```bash
docker compose exec -T postgres pg_dump -U "${MEMPG_USER:-memory}" "${MEMPG_DB:-memory}" \
  | gzip > backups/postgres-$(date +%F).sql.gz
```

Restore:

```bash
gunzip -c backups/postgres-YYYY-MM-DD.sql.gz \
  | docker compose exec -T postgres psql -U "${MEMPG_USER:-memory}" "${MEMPG_DB:-memory}"
```

Store backups off-box. Test a restore periodically — an untested backup is a hope, not a
plan.

---

## Upgrades

```bash
git pull
docker compose pull            # pull newer base images (qdrant/postgres/ollama/n8n)
docker compose up -d --build   # rebuild app images + recreate changed services
bash init/run-init.sh          # idempotent; Qdrant collections and indexes only
bash packages/mcp-server/db/apply-schema.sh --compose   # idempotent; Postgres schema
```

- `qdrant`, `ollama`, `n8n` and `memgraph` are pinned in `docker-compose.yml` to a version
  and its registry digest, so `docker compose pull` does not move them. To update one,
  change its tag and digest there. An n8n data volume written by a newer n8n than the
  pinned one may not start on the older version.

- The `init/*` scripts are idempotent — safe to re-run.
- Re-run `workflows/import-workflows.sh` if a release adds/changes workflows.
- **Back up first** (above) before any major version bump of Qdrant or Postgres.

---

## Security hardening

- **Rotate all default secrets** (see the must-change table). The single most important
  step.
- **Rotate `QDRANT_API_KEY` periodically.** All services read it from `.env`; update the
  value and `docker compose up -d` to roll it. Empty is *not* the same as unset — Qdrant
  enables auth whenever the key is non-empty.
- **Ports are loopback-only by default.** Every `ports:` mapping binds `BIND_ADDR`
  (`127.0.0.1`). Reach the stack from elsewhere via SSH tunnel or a reverse proxy with
  TLS; set `BIND_ADDR` to another address only on a firewalled host. Memgraph and Ollama
  have no authentication of their own.
- **Governance HTTP (`:5681`)** requires `GOVERNANCE_API_KEY` for `/tools/call`. Keep this
  key secret; it fronts privileged memory operations.
- **Containers run non-root** and the dashboard is behind a login (`DASHBOARD_PASS_HASH`).
  Put the dashboard behind a reverse proxy with TLS for any non-localhost access.
- **Outbound calls.** With Ed25519 keys present (`init/init-governance.sh`), the proof
  engine publishes a Merkle root and the public key to `REKOR_URL` (default
  `https://rekor.sigstore.dev`) every hour. Set `REKOR_URL` to an internal Rekor, or leave
  the keys absent, to keep that off. No memory content is sent.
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
| Disk filling up | Vector/transcript growth; recall traces | `memory-active-pruning` frees nothing: it adds `memories_cold` copies and deletes no original. What frees space: `memory_forget` (deletes the named memory), `memory_organize` `operation: "prune"` with `dry_run: false` (deletes matching long-term memories, pinned ones skipped), and an active `memory-ttl-sweep` (deletes unpinned memories past `expires_at`). `memory_prune` moves a memory into `memories_cold`, so its space comes back only when cold-tier expiry deletes the copy after 90 days. Prune old backups. Recall traces (`audit.recall_trace*`) are never pruned automatically: run `SELECT audit.prune_recall_traces(90);` periodically. |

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
