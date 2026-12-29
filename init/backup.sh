#!/bin/bash
# One backup of both databases of this stack: every Qdrant collection (backup-qdrant.sh) and
# the Postgres database. init/restore.sh restores it.
#
#   bash init/backup.sh [folder]     default: ~/.bulletproof-memory/backups
#
# Every run makes a new folder there, readable by you only:
#   <date>-<time>/qdrant/<collection>-<date>.snapshot
#   <date>-<time>/postgres.sql.gz
#   <date>-<time>/manifest          what kind of server it is from, and the SHA-256 of each file
# The folder has ".partial" at the end of its name until both are complete. When something fails
# it keeps that name and the exit status is not 0. Older backups are never deleted here.
#
# With BPM_SHARED_ONLY (docs/PRIVATE-MEMORY.md) it also has to be sure that the databases hold shared memories only,
# before and after they are copied: the check that the server makes at its start. The schema "public" of Postgres, where n8n
# keeps workflows, their runs and credentials, and large objects are not looked at, and are left out of such a backup.
# The check asks the database that the memory server uses: a compose override that points the memory server at another
# Postgres server, and CLAUDE_MEMORY_PG_DB_FILE, are not supported for such a backup.
#
# Run it on the machine that runs the stack: a local Docker socket that forwards to another machine is not recognised.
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

stack_mode || fail "$WHY"
LEAVE_OUT=""
if [ "$MODE" != normal ]; then
    LEAVE_OUT="--exclude-schema=public --no-large-objects"
    # What is checked is the database of the memory server, what is copied is the one of the Postgres container.
    CHECKED="$(container_setting mcp-server CLAUDE_MEMORY_PG_DB)" && COPIED="$(container_setting postgres POSTGRES_DB)" || fail "cannot see which database the memory server and Postgres use"
    case "$CHECKED" in none|setting=) fail "the memory server has no container, or no CLAUDE_MEMORY_PG_DB in it (CLAUDE_MEMORY_PG_DB_FILE is not supported here)" ;; esac
    [ "$CHECKED" = "$COPIED" ] || fail "the memory server uses another Postgres database than the one that would be copied (CLAUDE_MEMORY_PG_DB and POSTGRES_DB differ)"
fi
only_shared_memories() { [ "$MODE" = normal ] || compose exec -T mcp-server node dist/shared-only-check.js </dev/null; }
NOT_ONLY="it is not sure that the databases hold shared memories only (see above)"
only_shared_memories || fail "$NOT_ONLY"
BACKUP_DIR="$PART/qdrant" bash "$ROOT/init/backup-qdrant.sh" || fail "Qdrant was not backed up"
for f in "$PART"/qdrant/*.snapshot; do
    [ -s "$f" ] || fail "an empty snapshot: $f"
done

# --clean: a restore replaces the tables that a new stack has already created.
# shellcheck disable=SC2016,SC2086 # the variables are the container's; LEAVE_OUT is a list of options
compose exec -T postgres sh -c 'pg_dump --clean --if-exists "$@" -U "$POSTGRES_USER" "$POSTGRES_DB"' sh $LEAVE_OUT </dev/null \
    | gzip > "$PART/postgres.sql.gz" || fail "Postgres was not backed up"
# pg_dump writes this line last. No "grep -q": it stops reading early, and the end of "tail" would then count as an error.
gunzip -c "$PART/postgres.sql.gz" | tail -n 20 | grep '^-- PostgreSQL database dump complete' >/dev/null || fail "the Postgres dump is cut off"

only_shared_memories || fail "$NOT_ONLY"

write_manifest "$PART" "$MODE" || fail "the manifest could not be written"
mv "$PART" "$DONE" || fail "cannot rename it to $DONE"
echo "Backup complete: $DONE"
[ "$MODE" = normal ] || echo "What n8n keeps is not in it (shared memories only): after a restore on a new stack, import the workflows and enter the n8n credentials again."
echo "It holds the text of every memory. Keep it encrypted, on another machine, and restore one now and then to test it."
