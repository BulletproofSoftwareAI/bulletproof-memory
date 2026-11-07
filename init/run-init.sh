#!/usr/bin/env bash
# Run all Qdrant/Postgres initialization against the live stack.
# Idempotent — safe to re-run. Targets the compose Qdrant by default.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# Point the init scripts at the host-published Qdrant port (compose maps 6333->QDRANT_PORT, default 6333).
export QDRANT_URL="${QDRANT_URL:-http://localhost:${QDRANT_PORT:-6333}}"
export QDRANT_API_KEY="${QDRANT_API_KEY:-}"

echo "==> Initializing Qdrant collections at $QDRANT_URL"
bash init-qdrant.sh || echo "   (init-qdrant.sh: non-fatal)"
bash init-collections-v3.sh
bash init-session-transcripts.sh
bash init-evo-indexes.sh

# The MCP server does not generate these itself; without them guardrail_proof stays off.
echo "==> Governance infra (Ed25519 keys for guardrail_proof, in packages/mcp-server/keys)"
bash init-governance.sh || echo "   (init-governance.sh failed — guardrail_proof stays disabled until it succeeds)"

echo "==> Initialization complete."
