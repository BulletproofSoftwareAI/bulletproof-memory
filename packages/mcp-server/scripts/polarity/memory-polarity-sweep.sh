#!/bin/bash
# memory-polarity-sweep.sh: scheduler wrapper for the hourly memory-polarity sweep.
#
# Run it from whatever scheduler you use (cron, a systemd timer, a launchd agent); one
# run per hour is the designed cadence. Nothing in this repository installs or schedules
# it for you.
#
# Configuration (all optional):
#   BPM_NODE          node binary                     default: first `node` on PATH
#   BPM_POLARITY_CLI  built polarity CLI              default: <package>/dist/polarity-backfill-cli.js
#   BPM_ENV_FILE      env file holding the Postgres/Qdrant settings below. It must be owned
#                     by the current user and mode 0600; only an allowlist of key names is
#                     read (no eval, no source).
#                     default: ${XDG_CONFIG_HOME:-$HOME/.config}/bulletproof-memory/memory.env
#   Allowlisted keys: CLAUDE_MEMORY_PG_HOST CLAUDE_MEMORY_PG_PORT CLAUDE_MEMORY_PG_USER
#                     CLAUDE_MEMORY_PG_DB CLAUDE_MEMORY_PG_PASSWORD QDRANT_URL QDRANT_API_KEY
#                     OLLAMA_URL BULLETPROOF_MEMORY_REPLICAS (path to the replica config;
#                     unset = no propagation, see replicas.example.json)
# Values already present in the environment win over the file.
#
# This file holds no secret literal. The only Ollama-related value it exports is the
# polarity keep_alive below, so polarity calls keep the model resident between sweeps.

set -euo pipefail
umask 077

PKG_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
NODE="${BPM_NODE:-$(command -v node || true)}"
CLI="${BPM_POLARITY_CLI:-$PKG_DIR/dist/polarity-backfill-cli.js}"
ENV_FILE="${BPM_ENV_FILE:-${XDG_CONFIG_HOME:-$HOME/.config}/bulletproof-memory/memory.env}"

log() { printf '%s memory-polarity-sweep: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

[ -n "$NODE" ] && [ -x "$NODE" ] || { log "no node binary on this host; nothing to do"; exit 0; }
[ -f "$CLI" ] || { log "no polarity CLI at $CLI (run npm run build); nothing to do"; exit 0; }

file_mode() { stat -f '%Lp' "$1" 2>/dev/null || stat -c '%a' "$1" 2>/dev/null || echo '?'; }

if [ -f "$ENV_FILE" ]; then
  if [ ! -O "$ENV_FILE" ] || [ "$(file_mode "$ENV_FILE")" != "600" ]; then
    log "env file is not owned by us with mode 600; refusing"
    exit 78
  fi
  while IFS='=' read -r name value || [ -n "$name" ]; do
    case "$name" in
      CLAUDE_MEMORY_PG_HOST|CLAUDE_MEMORY_PG_PORT|CLAUDE_MEMORY_PG_USER|CLAUDE_MEMORY_PG_DB|\
      CLAUDE_MEMORY_PG_PASSWORD|QDRANT_URL|QDRANT_API_KEY|OLLAMA_URL|BULLETPROOF_MEMORY_REPLICAS)
        if [ -z "${!name:-}" ]; then
          value="${value%\"}"; value="${value#\"}"; value="${value%\'}"; value="${value#\'}"
          export "$name=$value"
        fi
        ;;
    esac
  done < "$ENV_FILE"
fi
: "${CLAUDE_MEMORY_PG_HOST:=127.0.0.1}"
: "${CLAUDE_MEMORY_PG_PORT:=5432}"
export CLAUDE_MEMORY_PG_HOST CLAUDE_MEMORY_PG_PORT

# Every process that calls the polarity model sends the same keep_alive.
export CLAUDE_MEMORY_POLARITY_KEEP_ALIVE="${CLAUDE_MEMORY_POLARITY_KEEP_ALIVE:-24h}"

# One sweep per run. Propagation to replicas (if configured) happens inside the sweep
# through its injected propagate seam, so this wrapper runs no separate propagate step.
log "start"
"$NODE" "$CLI" --sweep
