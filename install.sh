#!/usr/bin/env bash
# bulletproof-memory — one-command install.
# Brings up the full memory system: Qdrant + Postgres + Ollama + n8n + MCP server
# + dashboard, initializes collections, and imports the scheduled workflows.
set -euo pipefail

cd -P -- "$(CDPATH='' cd -P -- "$(dirname -- "$0")" && pwd -P)"

DOCKER="${DOCKER:-docker}"
ROOT="$PWD"
# shellcheck source=init/stack-lib.sh
. init/stack-lib.sh

say() { printf "\n\033[1m==> %s\033[0m\n" "$1"; }
die() { printf "\n\033[31mERROR: %s\033[0m\n" "$1" >&2; exit 1; }

# 1. Preflight
say "Checking Docker"
command -v "$DOCKER" >/dev/null 2>&1 || die "Docker not found. Install Docker Desktop / Engine first."
$DOCKER info >/dev/null 2>&1 || die "Docker daemon not reachable. Start Docker and retry."
$DOCKER compose version >/dev/null 2>&1 || die "'docker compose' plugin not available."

# 2. .env
if [ ! -f .env ]; then
  say "Creating .env from .env.example"
  cp .env.example .env
  chmod 600 .env
fi
# No secret has a default (compose refuses an empty one). Write a random value for
# each that is missing or empty; values that are already set are left alone.
bash init/ensure-secrets.sh .env
bash init/ensure-session-secret.sh .env
# Scoped Qdrant tokens for n8n and the journal service (compose falls back to the admin key).
bash init/ensure-qdrant-tokens.sh .env
# For shared memories only (docs/PRIVATE-MEMORY.md)? Decided once, as compose does: the shell before .env, which is sourced below.
INSTALL_FOR_SHARED_ONLY=no
if shared_only; then INSTALL_FOR_SHARED_ONLY=yes; fi

# 3. Bring up the backends first, so the Postgres roles exist before any service uses them
say "Starting Qdrant + Postgres"
$DOCKER compose up -d qdrant postgres

# 4. Wait for core backends to be healthy
say "Waiting for Qdrant + Postgres to be healthy"
for i in $(seq 1 60); do
  q=$($DOCKER compose ps qdrant --format '{{.Health}}' 2>/dev/null || echo "")
  p=$($DOCKER compose ps postgres --format '{{.Health}}' 2>/dev/null || echo "")
  echo "   [$i] qdrant=$q postgres=$p"
  [ "$q" = "healthy" ] && [ "$p" = "healthy" ] && break
  sleep 5
done

# 4b. Separate Postgres roles: the app, n8n and the journal service stop sharing the
# superuser, and none of them can change the schema (BPM_PG_ROLES=0 skips; compose then
# keeps every service on MEMPG_USER).
if [ "${BPM_PG_ROLES:-1}" != "0" ]; then
  say "Creating the Postgres roles (init/init-pg-roles.sh)"
  bash init/init-pg-roles.sh --compose .env
fi

# 4c. A server for shared memories only (docs/PRIVATE-MEMORY.md): an image from before BPM_SHARED_ONLY ignores the
# setting and would take private memories. The running server has to say itself that it has it.
if [ "$INSTALL_FOR_SHARED_ONLY" = yes ]; then
  say "Starting the memory server alone, to see that it takes shared memories only"
  $DOCKER compose up -d mcp-server
  ANSWER=""
  for i in $(seq 1 60); do
    # shellcheck disable=SC2016 # the variables are the container's
    ANSWER="$($DOCKER compose exec -T mcp-server node -e 'fetch(`http://127.0.0.1:${process.env.GOVERNANCE_HTTP_PORT || 5681}/governance/health`, { headers: { "x-api-key": process.env.GOVERNANCE_API_KEY || "" } }).then((r) => r.json()).then((h) => { console.log(h.shared_only === true ? "shared-only" : h.ok === true ? "takes-private" : ""); }).catch(() => {})' </dev/null 2>/dev/null || true)"
    echo "   [$i] ${ANSWER:-no answer yet}"
    [ -z "$ANSWER" ] || break
    sleep 5
  done
  if [ "$ANSWER" != "shared-only" ]; then
    $DOCKER compose stop mcp-server n8n dashboard || true
    [ "$ANSWER" != "takes-private" ] || die "BPM_SHARED_ONLY is set, but the memory server in this release's image does not know it and would take private memories. It was stopped. Use a release whose image has it (docs/PRIVATE-MEMORY.md)."
    die "BPM_SHARED_ONLY is set, but the memory server did not say that it takes shared memories only. It was stopped. Its log has the reason: docker compose logs mcp-server"
  fi
fi

say "Starting the rest of the stack (docker compose up -d)"
$DOCKER compose up -d

# 5. Initialize collections / schema / indexes
say "Initializing Qdrant collections and indexes"
# shellcheck disable=SC1091
set -a; [ -f .env ] && . ./.env; set +a
bash init/run-init.sh

# 6. Import + activate the scheduled workflows
say "Importing memory workflows into n8n"
# Give n8n a moment to finish first-boot migrations.
sleep 15
bash workflows/import-workflows.sh || die "The workflows were not imported and switched as they should be (see above). The rest of the stack runs. When the cause is fixed, run this script again."

# 6b. Restart n8n so the imported webhook workflows register their endpoints,
# then seed the DRM-canary fixture memories the weekly canary probes against.
say "Registering webhooks and seeding DRM-canary fixtures"
$DOCKER compose restart n8n >/dev/null 2>&1 || true
sleep 20
bash init/seed-canary-fixtures.sh || \
  echo "   (canary fixture seeding failed — re-run init/seed-canary-fixtures.sh once the stack is fully up)"

# 6c. Claude Code recall hooks, on by default when Claude Code is on this machine
# (BPM_CLAUDE_HOOKS=0 skips). Merges two entries into its user settings.json, with a
# backup; integrations/claude-code/install-hooks.sh --uninstall removes them.
# Never with BPM_SHARED_ONLY: they send the beginning of each prompt to the server of this checkout.
CLAUDE_HOOKS_NOTE=""
if [ "$INSTALL_FOR_SHARED_ONLY" != no ]; then
  CLAUDE_HOOKS_NOTE="not registered: they would send the beginning of each of your prompts to this server, which is for shared memories only. They belong to the memory on a person's own computer (docs/PRIVATE-MEMORY.md)"
elif [ "${BPM_CLAUDE_HOOKS:-1}" = "0" ]; then
  CLAUDE_HOOKS_NOTE="skipped (BPM_CLAUDE_HOOKS=0); add them with: bash integrations/claude-code/install-hooks.sh"
elif command -v claude >/dev/null 2>&1 || [ -d "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" ]; then
  say "Registering the Claude Code recall hooks"
  if bash integrations/claude-code/install-hooks.sh; then
    CLAUDE_HOOKS_NOTE="registered in ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json (remove: bash integrations/claude-code/install-hooks.sh --uninstall)"
  else
    CLAUDE_HOOKS_NOTE="NOT registered (see the message above); retry: bash integrations/claude-code/install-hooks.sh"
  fi
else
  CLAUDE_HOOKS_NOTE="Claude Code not found; after installing it run: bash integrations/claude-code/install-hooks.sh"
fi

# 7. Done
say "Install complete"
DASH_PORT="${DASHBOARD_PORT:-8092}"
N8N_PORT="${N8N_PORT:-5679}"
cat <<EOF

  Dashboard:  http://localhost:${DASH_PORT}
  n8n:        http://localhost:${N8N_PORT}
  Qdrant:     http://localhost:${QDRANT_PORT:-6333}

  All ports are published on 127.0.0.1 only (BIND_ADDR in .env).

  Next steps:
    1. Set your dashboard user name and password hash in .env (DASHBOARD_USER and
       DASHBOARD_PASS_HASH) and re-run: docker compose up -d
    2. Connect Claude Code to the MCP server (nothing to build):
         claude mcp add --scope user bulletproof-memory -- "$PWD/integrations/claude-code/mcp-stdio.sh"
       Other MCP clients: see the README, "Using it with an MCP client".

  The assistant's session may do: $(access_note).
  Change BPM_ACCESS_DEFAULT in .env and re-run: docker compose up -d

  Several people on this store: bash init/team-person.sh add NAME --projects PROJECT
  (docs/TEAM-MEMORY.md). Not needed when you use it alone.

  Claude Code recall hooks: ${CLAUDE_HOOKS_NOTE}

  No cloud API key is needed: embeddings and the LLM-backed workflows run on
  the local Ollama (EMBED_MODEL and MEMORY_LLM_MODEL in .env). The workflows
  read their keys from the n8n container environment. One n8n credential is
  needed: a Postgres credential for the DRM canary's "Insert memory_health Row"
  node (host postgres, port 5432, MEMPG_DB / MEMPG_APP_USER / MEMPG_APP_PASSWORD
  from .env); see docs/INSTALL.md, post-install step 1.

EOF
