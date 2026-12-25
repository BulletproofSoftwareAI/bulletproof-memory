#!/usr/bin/env bash
# Import all memory workflows into the running n8n container.
# Workflows are bind-mounted at /workflows and carry stable ids.
set -euo pipefail

DOCKER="${DOCKER:-docker}"

# The container is this compose project's n8n service, or the one N8N_CONTAINER names.
# There is no fallback to a container called "n8n": on a host that runs another n8n,
# that is somebody else's instance, and the workflows would be imported and activated there.
N8N_CONTAINER="${N8N_CONTAINER:-}"
if [ -z "$N8N_CONTAINER" ]; then
  N8N_CONTAINER="$($DOCKER compose ps -q n8n 2>/dev/null || true)"
fi

if [ -z "$N8N_CONTAINER" ]; then
  echo "ERROR: n8n container not found. Is the stack up (docker compose up -d), and is this run from the directory that holds docker-compose.yml? Otherwise set N8N_CONTAINER to the container's name or id." >&2
  exit 1
fi

# n8n (2.x) assigns imported workflows to a project. Discover the personal
# project id from the n8n database so import doesn't hit a FK constraint.
# Only this compose project's postgres is asked, never a container called "postgres".
PROJECT_ID="${N8N_PROJECT_ID:-}"
if [ -z "$PROJECT_ID" ]; then
  PG_CONTAINER="$($DOCKER compose ps -q postgres 2>/dev/null || true)"
  if [ -n "$PG_CONTAINER" ]; then
    PROJECT_ID="$($DOCKER exec "$PG_CONTAINER" psql -U "${MEMPG_USER:-memory}" -d "${MEMPG_DB:-memory}" -tAc \
      "SELECT id FROM project WHERE type='personal' ORDER BY \"createdAt\" LIMIT 1;" 2>/dev/null | tr -d '[:space:]' || true)"
  fi
fi

PROJ_ARG=()
if [ -n "$PROJECT_ID" ]; then
  echo "==> Importing into n8n personal project: $PROJECT_ID"
  PROJ_ARG=(--projectId="$PROJECT_ID")
else
  echo "==> No project id discovered; importing without one (n8n may assign a default)."
fi

echo "==> Preparing workflows for import (published versions)"
# prepare-import.mjs writes to a new private temp directory. It prints that directory on
# its first line and the name of each file it wrote on the lines after.
PREPARED="$($DOCKER exec "$N8N_CONTAINER" node /workflows/prepare-import.mjs /workflows)"
IMPORT_DIR=""
WRITTEN=()
while IFS= read -r line; do
  if [ -z "$IMPORT_DIR" ]; then
    IMPORT_DIR="$line"
  elif [ -n "$line" ]; then
    WRITTEN+=("$IMPORT_DIR/$line")
  fi
done <<< "$PREPARED"

echo "==> Importing workflows (container: $N8N_CONTAINER)"
IMPORT_STATUS=0
IMPORT_OUT="$($DOCKER exec "$N8N_CONTAINER" n8n import:workflow --separate --input="$IMPORT_DIR" "${PROJ_ARG[@]}" 2>&1)" \
  || IMPORT_STATUS=$?
printf '%s\n' "$IMPORT_OUT" | grep -vE 'Error tracking' || true
if [ "$IMPORT_STATUS" -ne 0 ]; then
  echo "WARNING: the import failed (exit $IMPORT_STATUS); the prepared files are kept for inspection in $IMPORT_DIR (container $N8N_CONTAINER)" >&2
fi

# Team memory (docs/TEAM-MEMORY.md): workflows with the team check refuse to run in team mode,
# so they stay inactive. install.sh has the settings from .env, compose gives them to n8n.
IN_TEAM='m=$(printf %s "${BPM_TEAM:-}" | tr -d "[:space:]" | tr "[:upper:]" "[:lower:]")
  p=$(printf %s "${BPM_PERSON:-}" | tr -d "[:space:]")
  case "$m" in ""|off) [ -z "$p" ] || echo team ;; *) echo team ;; esac'
TEAM="$(sh -c "$IN_TEAM"; $DOCKER exec "$N8N_CONTAINER" sh -c "$IN_TEAM")"
INACTIVE=()
if [ -n "$TEAM" ]; then
  for f in "$(dirname -- "$0")"/*.json; do
    grep -qF 'await refuseInTeamMode();' "$f" || continue
    INACTIVE+=("$(sed -n 's/^  "id": "\([^"]*\)".*/\1/p' "$f")")
  done
  echo "==> Team mode: ${#INACTIVE[@]} workflows that read everybody's memories stay inactive (docs/TEAM-MEMORY.md)"
fi

echo "==> Activating imported workflows"
$DOCKER exec "$N8N_CONTAINER" sh -c '
  for id in $(n8n list:workflow 2>/dev/null | grep -vE "Error tracking" | cut -d"|" -f1); do
    case " $1 " in *" $id "*) active=false ;; *) active=true ;; esac
    n8n update:workflow --id="$id" --active="$active" >/dev/null 2>&1 || true
  done
' sh "${INACTIVE[*]-}" || echo "   (activation had non-fatal errors — activate in the n8n UI if needed)"

COUNT=$($DOCKER exec "$N8N_CONTAINER" sh -c 'n8n list:workflow 2>/dev/null | grep -vcE "Error tracking"' | tr -d ' ')
echo "==> Done. Workflows present in n8n: $COUNT"

# After a successful import, remove the files prepare-import.mjs wrote, each by its own
# name, then the directory with rmdir, which fails unless it is empty: nothing this script
# did not write is ever removed. After a failed import everything is left in place.
if [ "$IMPORT_STATUS" -eq 0 ]; then
  case "$IMPORT_DIR" in
    /*)
      if [ "${#WRITTEN[@]}" -gt 0 ]; then
        $DOCKER exec "$N8N_CONTAINER" rm -- "${WRITTEN[@]}"
      fi
      if ! $DOCKER exec "$N8N_CONTAINER" rmdir -- "$IMPORT_DIR"; then
        echo "ERROR: $IMPORT_DIR (container $N8N_CONTAINER) holds files this script did not write; it was left in place" >&2
        exit 1
      fi
      echo "==> Removed the prepared files and $IMPORT_DIR"
      ;;
    *) echo "WARNING: prepare-import.mjs reported no output directory; nothing was removed" >&2 ;;
  esac
fi
