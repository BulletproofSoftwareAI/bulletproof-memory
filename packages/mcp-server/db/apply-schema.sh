#!/usr/bin/env bash
# Apply the bulletproof-memory Postgres schema (db/init/[0-9][0-9][0-9]_*.sql, in order).
#
# A FRESH compose install does not need this: docker-compose.yml mounts db/init/ into
# /docker-entrypoint-initdb.d, so Postgres runs the files when it initialises an empty
# data volume. Run this script instead when:
#   * upgrading an install whose Postgres volume predates the shipped schema, or
#   * pointing the MCP server at a Postgres you run yourself.
# Every file is idempotent (IF NOT EXISTS / OR REPLACE), so re-running is safe.
#
# Usage:
#   bash packages/mcp-server/db/apply-schema.sh --compose   # via `docker compose exec postgres`
#   bash packages/mcp-server/db/apply-schema.sh             # via local psql and CLAUDE_MEMORY_PG_*
#
# The target server needs the pgvector extension available (000_init.sql creates it).
set -euo pipefail

# Keep this script OUT of db/init/: the Postgres entrypoint executes every *.sh it
# finds in /docker-entrypoint-initdb.d.
DIR="$(cd "$(dirname "$0")" && pwd)"
shopt -s nullglob
FILES=("$DIR"/init/[0-9][0-9][0-9]_*.sql)
[ "${#FILES[@]}" -gt 0 ] || { echo "no schema files in $DIR/init" >&2; exit 1; }

if [ "${1:-}" = "--compose" ]; then
  DOCKER="${DOCKER:-docker}"
  REPO_ROOT="$(cd "$DIR/../../.." && pwd)"
  cd "$REPO_ROOT"
  for f in "${FILES[@]}"; do
    echo "==> $(basename "$f")"
    $DOCKER compose exec -T postgres \
      psql -v ON_ERROR_STOP=1 -1 -q -U "${MEMPG_USER:-memory}" -d "${MEMPG_DB:-memory}" < "$f"
  done
else
  command -v psql >/dev/null 2>&1 || { echo "psql not found; use --compose or install the Postgres client" >&2; exit 1; }
  export PGHOST="${CLAUDE_MEMORY_PG_HOST:-127.0.0.1}"
  export PGPORT="${CLAUDE_MEMORY_PG_PORT:-5432}"
  export PGUSER="${CLAUDE_MEMORY_PG_USER:?set CLAUDE_MEMORY_PG_USER}"
  export PGDATABASE="${CLAUDE_MEMORY_PG_DB:?set CLAUDE_MEMORY_PG_DB}"
  if [ -n "${CLAUDE_MEMORY_PG_PASSWORD:-}" ]; then export PGPASSWORD="$CLAUDE_MEMORY_PG_PASSWORD"; fi
  for f in "${FILES[@]}"; do
    echo "==> $(basename "$f")"
    psql -v ON_ERROR_STOP=1 -1 -q -f "$f"
  done
fi
echo "==> schema applied (${#FILES[@]} files)"
