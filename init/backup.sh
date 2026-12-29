#!/bin/bash
# One backup of both databases of this stack: every Qdrant collection (backup-qdrant.sh) and
# the Postgres database. How to restore it: docs/ADMINISTRATOR.md, "Backups".
#
#   bash init/backup.sh [folder]     default: ~/.bulletproof-memory/backups
#
# Every run makes a new folder there, readable by you only:
#   <date>-<time>/qdrant/<collection>-<date>.snapshot
#   <date>-<time>/postgres.sql.gz
# The folder has ".partial" at the end of its name until both are complete. When something fails
# it keeps that name and the exit status is not 0. Older backups are never deleted here.
set -uo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)" || exit 1
compose() { "${DOCKER:-docker}" compose -f "$ROOT/docker-compose.yml" "$@"; }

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

# The Qdrant of this stack, whatever port it is published on, and never another one that happens to run here.
if [ -z "${QDRANT_URL:-}" ]; then
    PUBLISHED="$(compose port qdrant 6333 </dev/null)" && [ -n "$PUBLISHED" ] || fail "the stack's Qdrant is not running"
    QDRANT_URL="http://$PUBLISHED"
fi
export QDRANT_URL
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

mv "$PART" "$DONE" || fail "cannot rename it to $DONE"
echo "Backup complete: $DONE"
echo "It holds the text of every memory. Keep it encrypted, on another machine, and restore one now and then to test it."
