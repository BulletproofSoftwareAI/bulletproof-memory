# bulletproof-memory

**Persistent, tiered memory for AI agents — the full system in one repo.**

A complete, self-hostable memory system for AI agents: an MCP server with semantic
recall, a web dashboard, and the scheduled maintenance workflows that keep it healthy.
One clone, one command, and it runs.

![bulletproof-memory — overview](docs/media/infographic.png)

> 📊 A [system-overview slide deck](media/system-overview-deck.pdf) and
> [explainer video](media/system-overview.mp4) are in [`media/`](media/) (both describe
> release 3.1.0; what later releases changed is in the [changelog](CHANGELOG.md)); full
> documentation (install, admin, how-to, SBOM, signed scan report) is in [`docs/`](docs/).

## What's in here

| Path | What it is |
|------|------------|
| [`packages/mcp-server/`](packages/mcp-server/) | The MCP server (package `@bulletproofsoftware/memory-mcp`, not on npm) — `memory_store` / `memory_recall` among 81 tools over Qdrant + Postgres |
| [`packages/mcp-server/db/`](packages/mcp-server/db/) | Postgres schema (audit / memory / operational), applied on first start |
| [`packages/dashboard/`](packages/dashboard/) | FastAPI web dashboard to browse, search, and visualize memory |
| [`workflows/`](workflows/) | 33 n8n workflows, 31 of them scheduled (consolidation, decay, tier-transfer, DRM canary, dedup, …) |
| [`init/`](init/) | Qdrant/Postgres initialization scripts |
| [`integrations/claude-code/`](integrations/claude-code/) | Claude Code hooks (prompt-time recall and project-memory loading), registered by `install.sh` when Claude Code is installed; an opt-in session pipeline (summary and snapshot at session end, warm start) you register yourself |
| `docker-compose.yml`, `install.sh` | The turnkey stack |
| `docker-compose.sessions.yml` | Opt-in overlay: mounts Claude Code's session folder read-only for `sessions_search` / `sessions_list` / `sessions_read` |

## Quickstart

```bash
git clone --branch v3.4.2 https://github.com/BulletproofSoftwareAI/bulletproof-memory.git
cd bulletproof-memory
# The compose file the release attaches, pinned to that release's signed images:
base=https://github.com/BulletproofSoftwareAI/bulletproof-memory/releases/download/v3.4.2
curl -fsSLO "$base/bulletproof-memory-docker-compose.yml"
curl -fsSLO "$base/bulletproof-memory-docker-compose.yml.sha256"
# Moves the file in only if its checksum matches (macOS: shasum -a 256 -c …):
sha256sum -c bulletproof-memory-docker-compose.yml.sha256 &&
  mv bulletproof-memory-docker-compose.yml docker-compose.yml
./install.sh
```

Use the release's compose file, not the repository copy. The `docker-compose.yml` in the
repository may lag one release: a release's image digests exist only once it is built, so the
copy in each tag pins the previous release's `mcp-server` and `dashboard` images, and the
copy on `main` moves to a new release only after that release is out. From 3.0.2 on, each release attaches `bulletproof-memory-docker-compose.yml`, the tag's
compose file pinned to that release's images, with its SHA-256 in
`bulletproof-memory-docker-compose.yml.sha256`. The release workflow attaches it only after
verifying both images' signatures and checking that the MCP server it starts reports the
release's version. `install.sh` and `integrations/claude-code/mcp-stdio.sh` read
`docker-compose.yml` in the checkout, so the downloaded file goes there. To install another
release, replace `v3.4.2` in both places. This leaves a tag checkout with a changed tracked
file, so `git pull` does not upgrade it: follow [Upgrades](docs/ADMINISTRATOR.md#upgrades).

`install.sh` brings up **Qdrant + Postgres + Ollama + n8n + the MCP server + the
dashboard**, creates the Postgres schema, initializes collections, and imports the 33 workflows. Then open the
dashboard at **http://localhost:8092**.

> **Bring your own Ollama.** The `ollama` service pulls `nomic-embed-text` and
> `llama3.2:3b` on first run (multi-GB). Already have Ollama? Comment out that service and
> set `OLLAMA_URL` in `.env` to an address the containers can reach (for example
> `http://host.docker.internal:11434`); the MCP server, dashboard and workflows all read it.
> No cloud API key is needed anywhere in the stack.
>
> The `qdrant`, `postgres`, `ollama`, `n8n` and `memgraph` images are pinned in `docker-compose.yml`
> to a version and its registry digest; change both there to move to a newer release. The MCP
> server and the dashboard run this repo's release images from `ghcr.io/bulletproofsoftwareai`,
> pinned the same way.

**Ports.** Every published port binds `127.0.0.1` by default and can be moved in `.env`
(the governance HTTP port always stays on `127.0.0.1`; the others follow `BIND_ADDR`):
`DASHBOARD_PORT` (8092), `GOVERNANCE_HTTP_PORT` (5681, the MCP server's governance HTTP),
`QDRANT_PORT` (6333), `MEMPG_PORT` (5432), `OLLAMA_PORT` (11434), `N8N_PORT` (5679) and
`MEMGRAPH_PORT` (7687). The MCP server's `A2A_GATEWAY_URL` defaults to
`http://127.0.0.1:8100`, the port [bulletproof-a2a-gateway](https://github.com/BulletproofSoftwareAI/bulletproof-a2a-gateway)
listens on. The [shared port table](https://github.com/BulletproofSoftwareAI/bulletproof-marketplace/blob/main/PORTS.md)
lists which suite repository owns which port.

## Architecture

| Backend | Role |
|---------|------|
| **Qdrant** | Vector store — hot / warm / long-term / short-term tiers |
| **Postgres** (pgvector) | Cold tier (full-text + trigram), episodes, transcripts, audit, recall traces |
| **Ollama** | Local embeddings (`nomic-embed-text`, 768-dim) and local LLM for classification and workflows |
| **n8n** | Runs the scheduled maintenance workflows |
| **Memgraph** *(opt-in, compose profile `graph`)* | Only to move an existing Memgraph graph into `memory_links`; memory links live in Qdrant |

Recall searches the vector tiers and the Postgres cold tier in parallel, and promotes
cold hits back to a warm tier on access. Nothing in this release adds memories to the Postgres cold
tier, though: `memory_prune` moves memories into the Qdrant `memories_cold` collection (kept 90
days), which recall does not search, so a pruned memory is not recallable. The scheduled
active pruning only copies memories there and deletes nothing, so its originals stay recallable. The n8n
workflows handle consolidation, decay, tier transitions, and integrity checks on a schedule.

## The two packages

Each package has its own README with standalone setup:

- **[MCP server](packages/mcp-server/README.md)** — wire it into any MCP client
  (Claude Desktop, Claude Code). Getting started focuses on `memory_store` /
  `memory_recall`; see its `docs/MCP-TOOLS.md` for the core tools (the server lists all 81 at runtime via `tools/list`).
- **[Dashboard](packages/dashboard/README.md)** — the web UI over the same backends.

## Using it with an MCP client

### Claude Code: connect to the running stack (nothing to build)

The stack above runs the MCP server image. Claude Code starts its own copy of the server
inside that container, over stdio, so nothing is built or installed on your machine. From the
checkout, after `./install.sh`:

```bash
claude mcp add --scope user bulletproof-memory -- "$PWD/integrations/claude-code/mcp-stdio.sh"
claude mcp list
```

`$PWD` is expanded when you run the command, so Claude Code stores the absolute path of the
script. [`mcp-stdio.sh`](integrations/claude-code/mcp-stdio.sh) runs
`docker compose -f <checkout>/docker-compose.yml exec -T mcp-server node dist/index.js`, which reads
this checkout's `.env`, and passes the directory Claude Code was started in as `CLAUDE_PROJECT`, so
memories are scoped to your project (not to the container's `/app`). `claude mcp list` should show
`bulletproof-memory: <checkout>/integrations/claude-code/mcp-stdio.sh - ✓ Connected`.
`--scope user` writes the server to your user configuration (`~/.claude.json`), so it is there
in every project; leave the flag out to add it to the current project only. The copy Claude Code
starts uses the container's settings (Qdrant, Postgres, Ollama inside the stack) and exits when
the session ends; the stack's own server keeps the governance HTTP port. The stack must be
running (`docker compose up -d`) for the server to connect.

**Limit what the assistant may do (recommended).** By default the assistant's session holds
every grant, as before per-principal access existed. Set `BPM_ACCESS_DEFAULT=agent` in `.env`
and run `docker compose up -d` to give it `read` and `write` only: erasure, bulk edits,
rollback, writes into the shared `global` project, all-project recall and verification stamps
are then refused with `AccessDenied`, and you do those from a separate admin session or, except
erasure, through the governance bridge. For per-agent keys and grants, use an access policy file
(`BPM_ACCESS_POLICY`); the shipped `docker-compose.yml` does not pass it, so with Compose you
add it, and a read-only mount of the file, to the `mcp-server` service yourself. See
[Per-principal access](docs/ADMINISTRATOR.md#per-principal-access) for both. If Claude Code
is started in `/`, the launcher scopes memories to `global`, where an `agent` session cannot
write; start it in a project directory or set `CLAUDE_PROJECT`. The default stays
`admin` in this release line; changing it is tracked in
[#124](https://github.com/BulletproofSoftwareAI/bulletproof-memory/issues/124).

**Several people on one store (optional).** With a person set for each caller (`BPM_PERSON`, or
`person` in the access policy), a memory is private to the person who stored it, and
`memory_store` with `visibility: "project"` shares it with the people of its project. Its owner can
switch it later with `memory_share`. Private means
hidden from teammates, not encrypted: whoever runs the memory server, and anyone with the store's
keys or a backup, can read it. Without these settings nothing changes. [Team memory](docs/TEAM-MEMORY.md) says how to set it up, what
happens to the memories you already have, and what it does not guarantee. To keep private memories off
the team's server, run one on each person's computer: [Private memory](docs/PRIVATE-MEMORY.md).

`./install.sh` also registers the recall hooks (prompt-time recall and project-memory loading) in
Claude Code's user `settings.json` when Claude Code is installed; `BPM_CLAUDE_HOOKS=0` skips that.
See [`integrations/claude-code/README.md`](integrations/claude-code/README.md#install).

### Other MCP clients, or a server built from source

To run the server outside Docker (Claude Desktop, or any client that cannot run `docker`),
build it from this checkout and point `node` at it:

```bash
cd packages/mcp-server && npm ci && npm run build
```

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

The key under `mcpServers` is the registration name, and Claude Code names each tool after it
(`mcp__<name>__memory_recall`). The Bulletproof suite accepts two names: `bulletproof-memory`, as
above, and `claude-memory`, which older installs use. The conductor-kernel and conductor-dev agents
list each memory tool under both prefixes, and the governance plugin's memory guards match both, so
either registration works (in the releases after conductor-kernel 0.2.10, conductor-dev 1.2.10 and
governance 0.3.15; those releases and earlier recognise `claude-memory` only). Under any other name
those agents cannot call the tools and those guards do not see them.

The server is published on GitHub only: as signed images and as source. It is not on npm, so do
not install a package of this name from there.

## Operations

See [`docs/operations.md`](docs/operations.md) for what each scheduled workflow does
and when it runs.

## Place in the Bulletproof suite

[bulletproofsoftware](https://github.com/BulletproofSoftwareAI/bulletproofsoftware) installs
the whole Bulletproof toolset as one Docker Compose stack, and this repo's server and
dashboard are among its services. That suite's release one,
[v1.0.0](https://github.com/BulletproofSoftwareAI/bulletproofsoftware/releases/tag/v1.0.0), was
published on 2026-11-28 (tag `v1.0.0`, commit `b3fc93e`). The suite does not use this repo's
`docker-compose.yml` or `install.sh`. What that release records:

- `components.lock` pins this repo at tag `v1.1.27`, commit
  `b091451ae03d304f98a3367f85de322362f6ac5f` (this repo's `main` on 2026-11-24; `main` has since
  moved to `v3.4.2`), for its `workspace`,
  `node-services` and `python-services` images.
- Its `compose.yaml` runs three services from this repo, each in its own container: `memory` (the governance
  HTTP server from `packages/mcp-server`, built by the suite's `build/components/memory.sh`),
  `memory-setup` (a one-shot that runs `bulletproof-memory-init` for Postgres, then Qdrant)
  and `memory-dashboard`. memory and memory-dashboard reach Ollama only through the stack's
  `ollama-relay`. Nothing
  under its `images/workspace/` installs the MCP server yet.
- The stack's front door shows the dashboard's own pages inside the home app's frame, under
  `/memory/` (the suite's `docs/dashboard.md`, "Full views inside the frame"), read-only:
  `DASHBOARD_BASE_PATH=/memory` and `DASHBOARD_READ_ONLY=true`, and only `GET`, `HEAD` and a
  `POST` to `/memory/api/search` pass. The dashboard's trusted-header sign-in (v1.1.22,
  [`CHANGELOG.md`](CHANGELOG.md)) is on there: the header the front door adds for a session
  signed in to the stack's home page is its only sign-in. The home app also reads the
  dashboard's numbers with its read-only token for its overview. The front door routes none
  of the `memory` server's paths.
- The suite has no scheduler in release one, so none of the 33 n8n workflows in
  [`workflows/`](workflows/) runs there.

Later suite releases: since [v1.0.2](https://github.com/BulletproofSoftwareAI/bulletproofsoftware/releases/tag/v1.0.2)
the stack also runs `memory-mcp`, this repo's MCP server for the Claude Code in the stack's terminal, in its
own container. Suite v1.0.6 pins this repo at `v1.1.31`, v1.0.7 at `v3.1.0` (commit `cff806c`)
and [v1.0.8](https://github.com/BulletproofSoftwareAI/bulletproofsoftware/releases/tag/v1.0.8)
at `v3.4.2` (commit `8580245`). There is still no scheduler in the suite.

## License

Apache-2.0 © 2026 bulletproofsoftware-ai. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
