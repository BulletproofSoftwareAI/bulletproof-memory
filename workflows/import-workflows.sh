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

# Team memory (docs/TEAM-MEMORY.md): a workflow that refuses to run in team mode stays inactive.
# The setting is the shell's, else the one in .env, as for compose. n8n has it only once its
# container was made with it; until then every workflow in it would run as for one person.
from_env_file() {
  [ -f .env ] || return 0
  sed -n -E "s/^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=[[:space:]]*//p" .env | tail -n 1 |
    sed -E -e "s/^\"([^\"]*)\".*/\1/" -e "s/^'([^']*)'.*/\1/" -e 's/(^|[[:space:]])#.*$//'
}
IN_TEAM='m=$(printf %s "${BPM_TEAM:-}" | tr -d "[:space:]" | tr "[:upper:]" "[:lower:]")
  p=$(printf %s "${BPM_PERSON:-}" | tr -d "[:space:]")
  case "$m" in ""|off) [ -z "$p" ] || echo team ;; *) echo team ;; esac'
WANTED="$(BPM_TEAM="${BPM_TEAM-$(from_env_file BPM_TEAM)}" BPM_PERSON="${BPM_PERSON-$(from_env_file BPM_PERSON)}" sh -c "$IN_TEAM")"
TEAM="$($DOCKER exec "$N8N_CONTAINER" sh -c "$IN_TEAM")"
if [ -n "$WANTED" ] && [ -z "$TEAM" ]; then
  echo "ERROR: team mode is set here (BPM_TEAM or BPM_PERSON), but the running n8n container does not have it yet. Nothing was changed. Run these, in this order:" >&2
  echo "  bash init/ensure-secrets.sh" >&2
  echo "  docker compose up -d" >&2
  echo "  bash workflows/import-workflows.sh" >&2
  echo "  docker compose restart n8n" >&2
  exit 1
fi
# A server for shared memories only (docs/PRIVATE-MEMORY.md): every shipped workflow stays
# inactive. Some take a text from a caller, which n8n would keep for a while; the others write to
# the stores themselves, past the server that refuses what is private. Any value but "off"
# counts as on, as in the server.
ONLY_SHARED='s=$(printf %s "${BPM_SHARED_ONLY:-}" | tr -d "[:space:]" | tr "[:upper:]" "[:lower:]")
  case "$s" in ""|off) ;; *) echo shared ;; esac'
SHARED_WANTED="$(BPM_SHARED_ONLY="${BPM_SHARED_ONLY-$(from_env_file BPM_SHARED_ONLY)}" sh -c "$ONLY_SHARED")"
SHARED="$($DOCKER exec "$N8N_CONTAINER" sh -c "$ONLY_SHARED")"
if [ -n "$SHARED_WANTED" ] && [ -z "$SHARED" ]; then
  echo "ERROR: BPM_SHARED_ONLY is set here, but the running n8n container does not have it yet. Nothing was changed. Run these, in this order:" >&2
  echo "  docker compose up -d" >&2
  echo "  bash workflows/import-workflows.sh" >&2
  echo "  docker compose restart n8n" >&2
  exit 1
fi
# In team mode the workflows need their own key, and a kept run would hold everybody's memory
# text. Only the names of what is missing leave the container.
if [ -n "$TEAM" ]; then
  MISSING="$($DOCKER exec "$N8N_CONTAINER" sh -c '
    k="${BPM_WORKFLOW_KEY:-}"
    { [ "${#k}" -ge 32 ] && [ "$k" != "${WEBHOOK_API_KEY:-}" ]; } || echo "BPM_WORKFLOW_KEY (32 or more characters, a key of its own)"
    [ "${EXECUTIONS_DATA_SAVE_ON_SUCCESS:-}" = none ] || echo "EXECUTIONS_DATA_SAVE_ON_SUCCESS=none"
    [ "${EXECUTIONS_DATA_SAVE_ON_ERROR:-}" = none ] || echo "EXECUTIONS_DATA_SAVE_ON_ERROR=none"
    [ "${EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS:-}" = false ] || echo "EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS=false"
    [ "${EXECUTIONS_DATA_PRUNE_HARD_DELETE_INTERVAL:-}" = 1 ] || echo "EXECUTIONS_DATA_PRUNE_HARD_DELETE_INTERVAL=1"
  ')"
  if [ -n "$MISSING" ]; then
    echo "ERROR: team mode is on, but the running n8n container lacks these settings. Nothing was changed." >&2
    printf '%s\n' "$MISSING" | sed 's/^/  /' >&2
    echo "The first command writes those that are empty in .env; change others there yourself. Then run the rest, in this order:" >&2
    echo "  bash init/ensure-secrets.sh" >&2
    echo "  docker compose up -d" >&2
    echo "  bash workflows/import-workflows.sh" >&2
    echo "  docker compose restart n8n" >&2
    exit 1
  fi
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
  echo "ERROR: the import failed (exit $IMPORT_STATUS), so no workflow is activated; the prepared files are kept for inspection in $IMPORT_DIR (container $N8N_CONTAINER)" >&2
fi

id_of() { sed -n 's/^  "id": "\([^"]*\)".*/\1/p' "$1"; }
# Only these are switched on or off below, never another workflow in this n8n.
IMPORTED=()
for f in "$(dirname -- "$0")"/*.json; do IMPORTED+=("$(id_of "$f")"); done
# After a failed import n8n may still have workflows from before team mode, whose dedup
# removes a teammate's copy: in team mode all shipped ones are then switched off.
INACTIVE=()
if [ -n "$TEAM" ]; then
  for f in "$(dirname -- "$0")"/*.json; do
    [ "$IMPORT_STATUS" -ne 0 ] || grep -qF 'await refuseInTeamMode();' "$f" || continue
    INACTIVE+=("$(id_of "$f")")
  done
  if [ "$IMPORT_STATUS" -eq 0 ]; then
    echo "==> Team mode: the shipped workflows keep no runs. Off, as it would compare the texts of several people: ${#INACTIVE[@]} workflow (docs/TEAM-MEMORY.md)"
    INACTIVE+=("$(id_of "$(dirname -- "$0")/memory-drm-canary-weekly-mon-3am.json")")
    if [ -z "$SHARED" ]; then
      echo "==> Team mode: the recall canary stays inactive until its fixtures are shared: MEMORY_PERSON_KEY=<a person's key> bash init/seed-canary-fixtures.sh"
    fi
  else
    echo "==> Team mode: all ${#INACTIVE[@]} shipped workflows are switched off until an import succeeds. Restart n8n to stop those that are loaded: docker compose restart n8n"
  fi
fi

if [ -n "$SHARED" ]; then
  INACTIVE=("${IMPORTED[@]}")
  echo "==> Shared memories only: all ${#INACTIVE[@]} shipped workflows are off, and the recall canary with them (docs/PRIVATE-MEMORY.md). Restart n8n to stop those that are loaded: docker compose restart n8n"
fi

[ "$IMPORT_STATUS" -ne 0 ] || [ -n "$SHARED" ] || echo "==> Activating imported workflows (also those you had switched off by hand)"
STATE_STATUS=0
STATE="$($DOCKER exec "$N8N_CONTAINER" sh -c '
  # n8n also writes lines of its log here; a workflow is a line "id|name".
  ids() { out="$(n8n list:workflow "$@" 2>/dev/null)" && printf "%s\n" "$out" | sed -n "s/^\([A-Za-z0-9_-][A-Za-z0-9_-]*\)|.*/\1/p"; }
  all="$(ids)" || exit 1
  for id in $3; do
    case " $(echo $all) " in *" $id "*) ;; *) [ "$2" != 0 ] || echo "missing $id"; continue ;; esac
    case " $1 " in *" $id "*) active=false ;; *) [ "$2" = 0 ] || continue; active=true ;; esac
    n8n update:workflow --id="$id" --active="$active" >/dev/null 2>&1 || echo "$active $id"
  done
  # What n8n says now, not what the commands above said.
  on="$(ids --active=true)" || exit 1
  for id in $1; do
    case " $(echo $on) " in *" $id "*) echo "false $id" ;; esac
  done
  echo "count $(echo $all | wc -w)"
' sh "${INACTIVE[*]-}" "$IMPORT_STATUS" "${IMPORTED[*]}")" || STATE_STATUS=1
COUNT=""
while read -r what id; do
  case "$what" in
    true) echo "WARNING: workflow $id could not be activated; activate it in the n8n UI" >&2 ;;
    false) echo "ERROR: workflow $id could not be switched off; switch it off in the n8n UI" >&2; STATE_STATUS=1 ;;
    missing) echo "ERROR: workflow $id is not in n8n after the import" >&2; STATE_STATUS=1 ;;
    count) COUNT="$id" ;;
  esac
done <<< "$STATE"
if [ -z "$COUNT" ]; then
  echo "ERROR: n8n did not say which workflows it has or which are active, so it is not known what is switched on. Look at the n8n UI, or run this again." >&2
  STATE_STATUS=1
fi

[ "$IMPORT_STATUS" -ne 0 ] || [ "$STATE_STATUS" -ne 0 ] || echo "==> Done. Workflows present in n8n: $COUNT"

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

[ "$IMPORT_STATUS" -eq 0 ] && [ "$STATE_STATUS" -eq 0 ]
