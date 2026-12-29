#!/bin/bash
# Restore a backup that init/backup.sh made into the databases of this stack. It replaces what is there now.
#
#   bash init/restore.sh <backup folder>
#
# 1. Looks at the whole backup first; nothing is touched when a file is missing, is not in its manifest or differs from it,
#    or when the backup holds more than this stack may (BPM_SHARED_ONLY).
# 2. Stops everything of this stack but the databases, so that nothing writes in between.
# 3. Restores each Qdrant collection, then Postgres in one transaction. The first error ends it.
# 4. Only when all of it worked: starts again what it stopped.
# After an error those programs stay stopped, as the two databases may not belong together. Correct the cause and run it again.
#
# Run it on the machine that runs the stack: a local Docker socket that forwards to another machine is not recognised.
# Nothing may change the backup folder while this runs: its files are checked first and read again later.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=init/stack-lib.sh
. "$ROOT/init/stack-lib.sh"

case "$#${1:-}" in
    1[!-]*) ;;
    *) echo "Usage: bash init/restore.sh <backup folder>" >&2; exit 2 ;;
esac

untouched() { echo "ERROR: $1. Nothing was changed." >&2; exit 1; }
STOPPED=""
half() {
    trap - EXIT
    echo "ERROR: $1. The restore is not complete, and what the databases hold now may not belong together." >&2
    echo "Do not start the stack. Correct the cause and run the same command again. Stopped: ${STOPPED:-nothing was running}" >&2
    exit 1
}

# ── The backup ──
case "${1%/}" in *.partial) untouched "$1 is not a complete backup" ;; esac
FROM="$(cd "$1" 2>/dev/null && pwd)" || untouched "there is no folder $1"
SNAPSHOTS=()
for f in "$FROM"/qdrant/*; do
    [ -e "$f" ] || untouched "$FROM/qdrant has no snapshots"
    [[ "$(basename "$f")" =~ ^[A-Za-z0-9_-]+-[0-9]{4}-[0-9]{2}-[0-9]{2}\.snapshot$ ]] || untouched "$f is not a snapshot of init/backup.sh"
    [ -s "$f" ] || untouched "$f is empty"
    SNAPSHOTS+=("$(basename "$f")")
done
[ -s "$FROM/postgres.sql.gz" ] || untouched "$FROM/postgres.sql.gz is missing or empty"
gunzip -t "$FROM/postgres.sql.gz" 2>/dev/null || untouched "$FROM/postgres.sql.gz is damaged"
# pg_dump writes this line last.
gunzip -c "$FROM/postgres.sql.gz" | tail -n 20 | grep '^-- PostgreSQL database dump complete' >/dev/null || untouched "$FROM/postgres.sql.gz is cut off"
WHY="" BACKUP_MODE=""
check_manifest "$FROM" || untouched "$WHY"

# ── The databases ──
stack_qdrant || untouched "$WHY"
stack_mode || untouched "$WHY"
[ "$MODE" = normal ] || [ "$BACKUP_MODE" = shared-only ] || untouched "this stack keeps shared memories only, and the backup is not from one that does"
KEY="$(setting QDRANT_API_KEY)"
# The key goes to curl on its standard input, not on its command line, where every user of this machine could read it.
qdrant() { printf 'api-key: %s\n' "$KEY" | curl -sS --fail -H @- "$@"; }
# shellcheck disable=SC2016 # the variables are the container's
psql_stack() { compose exec -T postgres sh -c 'psql -q -v ON_ERROR_STOP=1 --single-transaction -U "$POSTGRES_USER" "$POSTGRES_DB"' >/dev/null; }
qdrant "$QDRANT_URL/collections" >/dev/null || untouched "Qdrant does not answer, or refuses QDRANT_API_KEY"
echo 'SELECT 1;' | psql_stack || untouched "Postgres does not answer"

# ── Nothing may write from here on ──
running() { compose ps --services --status running --status restarting --status paused </dev/null | grep -vxE 'qdrant|postgres' || [ "${PIPESTATUS[0]}" -eq 0 ]; }
STOPPED="$(running | tr '\n' ' ')" || untouched "cannot see what is running"
trap 'half "it was interrupted"' EXIT
if [ -n "$STOPPED" ]; then
    echo "Stopping: $STOPPED"
    # shellcheck disable=SC2086 # names of services
    compose stop $STOPPED </dev/null || half "could not stop them all"
fi
LEFT="$(running)" || half "cannot see what is running"
[ -z "$LEFT" ] || half "still running: $LEFT"

cd "$FROM/qdrant"
for f in "${SNAPSHOTS[@]}"; do
    ANSWER="$(qdrant -X POST "$QDRANT_URL/collections/${f%-????-??-??.snapshot}/snapshots/upload?priority=snapshot" -F "snapshot=@$f")" || half "Qdrant did not take $f"
    [[ "$ANSWER" =~ \"result\":[[:space:]]*true ]] || half "Qdrant did not restore $f"
    echo "Restored ${f%-????-??-??.snapshot}"
done
gunzip -c "$FROM/postgres.sql.gz" | psql_stack || half "Postgres was not restored; its transaction was undone"
trap - EXIT
echo "Restore complete: ${#SNAPSHOTS[@]} collections and Postgres, from $FROM"

if [ -n "$STOPPED" ]; then
    # shellcheck disable=SC2086 # names of services
    compose start $STOPPED </dev/null || { echo "ERROR: the restore is complete, but not everything started again. Look at: docker compose ps" >&2; exit 1; }
    echo "Started again: $STOPPED"
else
    echo "Nothing else was running. Start the rest with: docker compose up -d"
fi
