#!/bin/bash
# One backup of both databases of this stack: every Qdrant collection (backup-qdrant.sh) and
# the Postgres database. init/restore.sh restores it.
#
#   bash init/backup.sh [folder]     default: ~/.bulletproof-memory/backups
#
# Every run makes a new folder there, readable by you only:
#   <date>-<time>/qdrant/<collection>-<date>.snapshot
#   <date>-<time>/postgres.sql.gz
# The folder has ".partial" at the end of its name until both are complete. When something fails
# it keeps that name and the exit status is not 0. Older backups are never deleted here.
#
# With BPM_SHARED_ONLY (docs/PRIVATE-MEMORY.md) it also has to be sure that the databases hold shared memories only,
# before and after they are copied: the check that the server makes at its start, and the kept runs of n8n.
set -uo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)" || exit 1
# shellcheck source=init/stack-lib.sh
. "$ROOT/init/stack-lib.sh" || exit 1

TO="${1:-${HOME:?}/.bulletproof-memory/backups}"
case "$#$TO" in
    0*|1[!-]*) ;;
    *) echo "Usage: bash init/backup.sh [folder]" >&2; exit 2 ;;
esac
DONE="$TO/$(date +%Y-%m-%d-%H%M%S)"
PART="$DONE.partial"
fail() { echo "ERROR: $1. This is not a backup: $PART" >&2; exit 1; }

if ! mkdir -p "$TO" || ! mkdir "$PART"; then
    echo "ERROR: cannot create $PART" >&2
    exit 1
fi

WHY=""
stack_qdrant || fail "$WHY"

# The running server may have the setting although it is no longer in .env, and the other way round.
# shellcheck disable=SC2016 # the variable is the container's
SERVER="$(compose exec -T mcp-server sh -c 'printf %s "${BPM_SHARED_ONLY:-}"' </dev/null 2>/dev/null | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
only_shared_memories() {
    if ! shared_only; then case "$SERVER" in ""|off) return 0 ;; esac; fi
    compose exec -T mcp-server node dist/shared-only-check.js </dev/null || return 1
    # n8n's own tables, which the server has no right to read.
    # shellcheck disable=SC2016 # the variables are the container's
    local runs
    runs="$(compose exec -T postgres sh -c 'psql -v ON_ERROR_STOP=1 -At -U "$POSTGRES_USER" "$POSTGRES_DB"' <<'SQL'
SELECT coalesce(sum((xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %s', c.oid::regclass), false, true, '')))[1]::text::bigint), 0)
FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND c.relname IN ('execution_data', 'binary_data', 'chat_hub_messages');
SQL
    )" || return 1
    [ "$runs" = 0 ] || { echo "n8n keeps the data of $runs runs, which may hold a private text" >&2; return 1; }
}
NOT_ONLY="it is not sure that the databases hold shared memories only (see above)"
only_shared_memories || fail "$NOT_ONLY"
BACKUP_DIR="$PART/qdrant" bash "$ROOT/init/backup-qdrant.sh" || fail "Qdrant was not backed up"
for f in "$PART"/qdrant/*.snapshot; do
    [ -s "$f" ] || fail "an empty snapshot: $f"
done

# --clean: a restore replaces the tables that a new stack has already created.
# shellcheck disable=SC2016 # the variables are the container's
compose exec -T postgres sh -c 'pg_dump --clean --if-exists -U "$POSTGRES_USER" "$POSTGRES_DB"' </dev/null \
    | gzip > "$PART/postgres.sql.gz" || fail "Postgres was not backed up"
# pg_dump writes this line last.
gunzip -c "$PART/postgres.sql.gz" | tail -n 20 | grep -q '^-- PostgreSQL database dump complete' || fail "the Postgres dump is cut off"

only_shared_memories || fail "$NOT_ONLY"

mv "$PART" "$DONE" || fail "cannot rename it to $DONE"
echo "Backup complete: $DONE"
echo "It holds the text of every memory. Keep it encrypted, on another machine, and restore one now and then to test it."
