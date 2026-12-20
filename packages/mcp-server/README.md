# @bulletproofsoftware/memory-mcp

**Persistent, tiered memory for AI agents — an MCP server with semantic recall over Qdrant + Postgres.**

The bulletproof-memory MCP server (npm package `@bulletproofsoftware/memory-mcp`, command
`bulletproof-memory`) is a [Model Context Protocol](https://modelcontextprotocol.io) (MCP)
server that gives an AI agent durable, searchable memory. Store facts, preferences,
decisions, and context; recall them later by meaning, not just keywords. Memory is
organized into tiers (hot / warm / cold / long-term) backed by a Qdrant vector store,
a PostgreSQL relational tier, with links between memories in the Qdrant `memory_links`
collection.

It pairs with the [dashboard package](../dashboard/)
for a web UI over the same collections.

---

## Getting started (the two tools you need first)

The server exposes 74 tools, but you only need two to start:

- **`memory_store`** — write a memory (content + type + optional tags/project, and
  optional verification metadata `last_verified_date` / `verification_test` / `unverified`).
  Unknown arguments are rejected; see [docs/MCP-TOOLS.md](docs/MCP-TOOLS.md).
- **`memory_recall`** — semantic search across all tiers.

Everything else (consolidation, graph links, provenance, governance, etc.) builds on
those. See [`docs/MCP-TOOLS.md`](docs/MCP-TOOLS.md) for the core tools; an MCP client lists all 74 at runtime.

---

## Quickstart (Docker Compose)

The fastest path brings up the whole stack — Qdrant, Postgres (pgvector), Ollama,
n8n, this server and the dashboard — with one command. Follow the
[root README quickstart](../../README.md#quickstart): clone the release tag, download the
compose file that release attaches (`bulletproof-memory-docker-compose.yml`, pinned to its own
images), check it against its `.sha256`, move it over `docker-compose.yml` at the repository
root, then run `./install.sh`. The repository's own `docker-compose.yml` may lag one release.

To run `docker compose up -d` yourself instead, first write the required secrets into `.env`
(`cp .env.example .env && bash init/ensure-secrets.sh .env && bash init/ensure-session-secret.sh .env`;
compose refuses to start while one is empty), then run `bash init/run-init.sh` once the stack
is healthy to create the Qdrant collections.

> **Bring your own Ollama.** The compose file includes an Ollama service and pulls the
> `nomic-embed-text` embedding model and a small chat model (`llama3.2:3b`) on first run
> (multi-GB). If you already run Ollama, comment out the `ollama` service and point
> `OLLAMA_URL` in `.env` at your instance, at an address the containers can reach (for
> example `http://host.docker.internal:11434`).

No cloud API key is required. Embeddings, classification and every LLM-backed workflow run
on the local Ollama.

## Install from source (primary)

```bash
git clone https://github.com/BulletproofSoftwareAI/bulletproof-memory.git
cd bulletproof-memory/packages/mcp-server
npm ci
npm run build
cp .env.example .env       # fill in QDRANT_URL, QDRANT_API_KEY, OLLAMA_URL, Postgres creds
set -a; . ./.env; set +a   # the server reads the environment only; it does not load .env
node dist/index.js
```

## Install from npm (after the release is published)

The npm package `@bulletproofsoftware/memory-mcp` is published by the release workflow when
a GitHub release is published; that step has not succeeded for any release so far, so it is
not on npm yet. Until it is, `npm install` and `npx` for it return
`404 Not Found`; use the source install above.

```bash
npm install -g @bulletproofsoftware/memory-mcp     # provides the `bulletproof-memory` command
# or run without installing: npx -y @bulletproofsoftware/memory-mcp
```

You supply your own Qdrant, Ollama, and Postgres — see `.env.example` and
[`docs/CONFIGURATION.md`](docs/CONFIGURATION.md) for every variable. A running Qdrant on
`localhost:6333` and Ollama on `localhost:11434` (with `nomic-embed-text` pulled) are the
minimum for basic store/recall.

**Postgres schema.** The cold tier, episodes, transcripts (with their lifecycle columns
and state guard), session concepts, audit, recall-trace and session-telemetry tables
are created by the SQL in [`db/init/`](db/init/) (Postgres 16 with the `pgvector`
extension). The compose stack applies it automatically on first start; against your own
Postgres run `bash db/apply-schema.sh` (idempotent).

---

## Wiring it into an MCP client

**Claude Code with the repository's compose stack running:** nothing to build. From the
repository root, after `./install.sh`:

```bash
claude mcp add --scope user bulletproof-memory -- "$PWD/integrations/claude-code/mcp-stdio.sh"
claude mcp list
```

This runs the published `mcp-server` image's server inside the running container, over stdio
(see the [root README](../../README.md#claude-code-connect-to-the-running-stack-nothing-to-build)).

**Any MCP client, from a source checkout:** add the server to your MCP client config (Claude
Desktop, Claude Code, etc.) and point `node` at the built server:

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

Once the npm package is published, `"command": "npx"` with
`"args": ["-y", "@bulletproofsoftware/memory-mcp"]` works instead.
Restart the client and the memory tools appear.

---

## Architecture

| Backend  | Role |
|----------|------|
| **Qdrant** | Vector store for hot / warm / long-term / short-term tiers. Semantic recall. |
| **PostgreSQL** | Cold tier (full-text + trigram search), episodes, session transcripts, audit. |
| **Ollama** | Local embeddings (`nomic-embed-text`, 768-dim) and the local classifier / polarity models. |
| **Memgraph** *(opt-in)* | Only to import an older Memgraph link graph into `memory_links` (`bulletproof-memory-memgraph-import`) and for the stage-12 scripts. |

Recall searches the vector tiers and the Postgres cold tier in parallel, and promotes cold
hits back to a warm tier on access. `memory_prune` moves pruned memories to the Qdrant
`memories_cold` collection, which recall does not search; the scheduled active pruning only
copies them there, so its originals stay recallable. See the repository's
[Install](../../docs/INSTALL.md) and [Administrator](../../docs/ADMINISTRATOR.md) guides
for deployment, and [`docs/self-test.md`](docs/self-test.md) for the built-in diagnostic
(`npm run self-test`).

---

## Development

```bash
npm ci
npm run build      # tsc -> dist/
npm run test:ci    # hermetic suite: no Qdrant/Postgres/Ollama needed (what CI runs)
npm test           # everything, including tests/memory-migration (needs a live stack)
npm run self-test  # end-to-end diagnostic against a live stack
```

`tests/memory-migration/**` are integration suites for the Postgres tiers; they need a
running Postgres/Qdrant/Memgraph and are excluded from `test:ci`.

`bench/amsb/` grades the server with OWASP Agent Memory Guard's benchmark (AMSB) through
`memory_store` and `memory_recall`, and CI's `amsb-grade` job fails when the grade drops below
`bench/amsb/gate.json`. It needs a throwaway Qdrant; see
[docs/specs/2026-12-20-amg-amsb-gate-spec.md](docs/specs/2026-12-20-amg-amsb-gate-spec.md).

---

## License

Apache-2.0 © 2026 bulletproofsoftware-ai. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
