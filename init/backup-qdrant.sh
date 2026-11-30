#!/bin/bash
# Backup Qdrant collections via snapshot API.

QDRANT_URL="${QDRANT_URL:-http://localhost:6333}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/.bulletproof-memory/backups/qdrant}"
DATE=$(date +%Y-%m-%d)

# API key: from env, or from an env file: $BPM_ENV_FILE if set, else the .env that
# install.sh writes at the root of this checkout, else ~/.bulletproof-memory/.env.
if [ -n "${BPM_ENV_FILE:-}" ]; then
    ENV_FILE="$BPM_ENV_FILE"
else
    ENV_FILE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd)/.env"
    [ -f "$ENV_FILE" ] || ENV_FILE="$HOME/.bulletproof-memory/.env"
fi
QDRANT_API_KEY="${QDRANT_API_KEY:-}"
if [ -z "$QDRANT_API_KEY" ] && [ -f "$ENV_FILE" ]; then
    QDRANT_API_KEY=$(grep '^QDRANT_API_KEY=' "$ENV_FILE" | cut -d'=' -f2)
fi

mkdir -p "$BACKUP_DIR"

# Snapshot every collection the server has. A fixed list once covered only
# claude_memories plus a collection that does not exist (claude_short_term), so the
# hot/warm/cold tiers, short_term_memory, episodes, procedures and the rest were
# never backed up.
COLLECTIONS=$(curl -sf "$QDRANT_URL/collections" -H "api-key: $QDRANT_API_KEY" 2>/dev/null \
    | python3 -c "import sys,json; print('\n'.join(c['name'] for c in json.load(sys.stdin)['result']['collections']))" 2>/dev/null)
if [ -z "$COLLECTIONS" ]; then
    echo "[$(date)] ERROR: could not list collections at $QDRANT_URL" >&2
    exit 1
fi

FAILED=0
for collection in $COLLECTIONS; do
    echo "[$(date)] Creating snapshot for $collection..."
    SNAPSHOT=""
    if RESULT=$(curl -sf -X POST "$QDRANT_URL/collections/$collection/snapshots" -H "api-key: $QDRANT_API_KEY" 2>/dev/null); then
        SNAPSHOT=$(echo "$RESULT" | python3 -c "import sys,json; print(json.load(sys.stdin)['result']['name'])" 2>/dev/null)
    fi
    if [ -n "$SNAPSHOT" ] && curl -sf "$QDRANT_URL/collections/$collection/snapshots/$SNAPSHOT" -H "api-key: $QDRANT_API_KEY" -o "$BACKUP_DIR/${collection}-${DATE}.snapshot" 2>/dev/null; then
        echo "[$(date)] Backed up $collection -> ${collection}-${DATE}.snapshot"
    else
        echo "[$(date)] ERROR: Failed to snapshot $collection" >&2
        FAILED=$((FAILED + 1))
    fi
done

# Prune backups older than 7 days
find "$BACKUP_DIR" -name "*.snapshot" -mtime +7 -delete 2>/dev/null
if [ "$FAILED" -gt 0 ]; then
    echo "[$(date)] Backup finished with $FAILED failed collection(s)" >&2
    exit 1
fi
echo "[$(date)] Backup complete"
