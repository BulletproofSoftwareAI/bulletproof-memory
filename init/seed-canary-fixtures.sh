#!/usr/bin/env bash
# Seed the DRM-canary fixture memories through the Claude Memory Gateway.
#
# The weekly DRM canary (workflows/memory-drm-canary-weekly-mon-3am.json)
# probes recall accuracy against these ten fixture facts about the shipped
# stack itself, so a fresh install can satisfy every case. Idempotent in
# effect: re-running stores duplicate fixtures, which the exact-dedup
# workflow removes on its next run.
#
# Requires the stack to be up with workflows imported and active
# (docker compose up -d && workflows/import-workflows.sh).
#
# Env:
#   MEMORY_GATEWAY_URL  gateway endpoint (default http://localhost:${N8N_PORT:-5679}/webhook/memory)
#   WEBHOOK_API_KEY     gateway API key (required; same value the n8n stack uses)
#   MEMORY_PERSON_KEY   team mode instead of WEBHOOK_API_KEY: a person's own key, whose entry in the
#                       access policy has "write" and "global_write". The fixtures are that person's,
#                       shared in "global", and the canary is switched on. Repeat after each import.
#   BPM_TEAM, BPM_PERSON, BPM_SHARED_ONLY  the shell's, else those in .env of the directory it is run in
set -euo pipefail

GATEWAY_URL="${MEMORY_GATEWAY_URL:-http://localhost:${N8N_PORT:-5679}/webhook/memory}"

# The shell's value, else the one in .env, as for compose: a # between quotes begins no comment.
from_env_file() {
  [ -f .env ] || return 0
  sed -n -E "s/^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=[[:space:]]*//p" .env | tail -n 1 |
    sed -E -e "s/^\"([^\"]*)\".*/\1/" -e t -e "s/^'([^']*)'.*/\1/" -e t -e 's/(^|[[:space:]])#.*$//'
}
for name in BPM_TEAM BPM_PERSON BPM_SHARED_ONLY; do
  [ -z "${!name+set}" ] || continue
  case "$(from_env_file "$name")" in *'$'*|*\\)
    echo "$name in .env holds a \$ or a \\\", which this script does not resolve. Set $name in the shell and run this script again. Nothing was seeded." >&2
    exit 1 ;;
  esac
done
TEAM=""
case "$(printf %s "${BPM_TEAM-$(from_env_file BPM_TEAM)}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')" in ""|off) ;; *) TEAM=1 ;; esac
[ -z "$(printf %s "${BPM_PERSON-$(from_env_file BPM_PERSON)}" | tr -d '[:space:]')" ] || TEAM=1
case "$(printf %s "${BPM_SHARED_ONLY-$(from_env_file BPM_SHARED_ONLY)}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')" in
  ""|off) ;;
  *) echo "==> This server keeps shared memories only (BPM_SHARED_ONLY): the canary fixtures were not seeded, as the memory gateway is off, and the recall canary stays off (docs/PRIVATE-MEMORY.md)."
     exit 0 ;;
esac
if [ -n "$TEAM" ] && [ -z "${MEMORY_PERSON_KEY:-}" ]; then
  echo "==> Team mode: the canary fixtures were not seeded, and the recall canary stays off. They need a person's own key: set MEMORY_PERSON_KEY and run this script again (docs/TEAM-MEMORY.md)."
  exit 0
fi
if [ -n "$TEAM" ]; then
  KEY="$MEMORY_PERSON_KEY"
else
  KEY="${WEBHOOK_API_KEY:?WEBHOOK_API_KEY must be set (the gateway rejects unauthenticated requests)}"
fi

FIXTURES=(
  "The memory system embeds all content with the nomic-embed-text model."
  "Memory embeddings are 768-dimensional vectors."
  "Memories move between tier levels: hot, warm, and cold."
  "Memgraph exposes the bolt protocol on port 7687 for graph queries."
  "The primary Qdrant collection storing memories is claude_memories."
  "Hippocampal consolidation runs nightly to consolidate episodic memories."
  "Session transcripts are full-text searchable via a stored generated tsvector column."
  "The weekly DRM canary probes recall accuracy with fixed query/answer pairs."
  "Ollama is the service that generates the embeddings for memory storage and recall."
  "Canary run results are recorded in the audit.memory_health table."
)

echo "==> Seeding ${#FIXTURES[@]} canary fixture memories via $GATEWAY_URL"
i=0
for content in "${FIXTURES[@]}"; do
  i=$((i+1))
  BODY=$(python3 - "$content" "$TEAM" <<'PY'
import json, sys
print(json.dumps({"action": "store", "content": sys.argv[1],
                  "type": "fact", "tags": ["canary-fixture"],
                  **({"project": "global", "visibility": "project"} if sys.argv[2] else {})}))
PY
)
  if curl -sf -X POST "$GATEWAY_URL" \
      -H "Content-Type: application/json" \
      -H @<(printf 'x-api-key: %s\n' "$KEY") \
      -d "$BODY" >/dev/null; then
    echo "   [$i/${#FIXTURES[@]}] seeded"
  else
    echo "   [$i/${#FIXTURES[@]}] FAILED — is the stack up with workflows imported?" >&2
    exit 1
  fi
done
echo "==> Canary fixtures seeded."

if [ -n "$TEAM" ]; then
  # import-workflows.sh leaves the canary off in team mode: without shared fixtures every case would miss.
  DOCKER="${DOCKER:-docker}"
  ID="$(sed -n 's/^  "id": "\([^"]*\)".*/\1/p' "$(dirname -- "$0")/../workflows/memory-drm-canary-weekly-mon-3am.json")"
  N8N_CONTAINER="${N8N_CONTAINER:-$($DOCKER compose ps -q n8n 2>/dev/null || true)}"
  if [ -z "$N8N_CONTAINER" ] || ! $DOCKER exec "$N8N_CONTAINER" n8n update:workflow --id="$ID" --active=true >/dev/null 2>&1; then
    echo "ERROR: the recall canary (workflow $ID) could not be switched on; switch it on in the n8n UI" >&2
    exit 1
  fi
  echo "==> The recall canary is switched on. It runs after: docker compose restart n8n"
fi
