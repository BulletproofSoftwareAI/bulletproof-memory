#!/usr/bin/env bash
# Q5: run the AMG quarantine-collection smoke against a throwaway Qdrant (docker, loopback
# only, no volume, removed when it stops) and the local Ollama (nomic-embed-text).
# Usage (from packages/mcp-server, after npm run build):
#   bash scripts/amg-quarantine-smoke.sh
# QDRANT_IMAGE overrides the image (default qdrant/qdrant:v1.20.1).
set -u
cd "$(dirname "$0")/.."
IMAGE="${QDRANT_IMAGE:-qdrant/qdrant:v1.20.1}"
PORT=$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')
# Attached `docker run --rm` under `timeout`: when the script ends (or after 10
# minutes at most) the client's signal is proxied to the container, which stops
# and is removed. No docker stop/rm is needed.
timeout 600 docker run --rm --name "amg-quarantine-smoke-$PORT" -p "127.0.0.1:$PORT:6333" "$IMAGE" >/dev/null 2>&1 &
RUNNER=$!
trap 'kill -TERM "$RUNNER" 2>/dev/null; wait "$RUNNER" 2>/dev/null' EXIT
for _ in $(seq 1 60); do curl -s -m 1 "http://127.0.0.1:$PORT/readyz" >/dev/null && break; sleep 0.5; done
export QDRANT_URL="http://127.0.0.1:$PORT"
node dist/store-init.js qdrant >/dev/null || { echo "store init failed"; exit 1; }
node scripts/amg-quarantine-smoke.mjs
