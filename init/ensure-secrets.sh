#!/usr/bin/env bash
# Give the stack its secrets.
#
#   bash init/ensure-secrets.sh [path/to/.env]   (default: ./.env)
#
# docker-compose.yml has no default for QDRANT_API_KEY, MEMPG_PASSWORD,
# N8N_ENCRYPTION_KEY, WEBHOOK_API_KEY or GOVERNANCE_API_KEY and refuses to start
# while one is empty, so install.sh calls this to write a random
# 64-hex-character value for each line that is missing or empty. Empty includes
# a value made only of whitespace and quotes. A value that is already set is
# left alone: replacing MEMPG_PASSWORD or N8N_ENCRYPTION_KEY on an existing
# install would lock the stack out of its own data. A value that is still one
# of the placeholders older releases shipped is reported by name so it can be
# rotated by hand. No value is ever printed.
#
# In team mode (BPM_TEAM or BPM_PERSON is set, docs/TEAM-MEMORY.md) the workflows' key
# BPM_WORKFLOW_KEY is written the same way, and n8n is told to keep no runs, because a run
# holds memory text. For one person neither is touched.
#
# SESSION_SECRET has its own script (init/ensure-session-secret.sh).
set -euo pipefail

ENV_FILE="${1:-.env}"
[ -f "$ENV_FILE" ] || { echo "ensure-secrets: $ENV_FILE not found" >&2; exit 1; }

NAMES="QDRANT_API_KEY MEMPG_PASSWORD N8N_ENCRYPTION_KEY WEBHOOK_API_KEY GOVERNANCE_API_KEY BPM_AUDIT_KEY"

# The shell's value, else the file's, as for compose.
from_env_file() {
  sed -n -E "s/^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -n 1 |
    sed -E -e "s/^\"([^\"]*)\".*/\1/" -e "s/^'([^']*)'.*/\1/" -e 's/(^|[[:space:]])#.*$//'
}
team="$(printf %s "${BPM_TEAM-$(from_env_file BPM_TEAM)}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
person="$(printf %s "${BPM_PERSON-$(from_env_file BPM_PERSON)}" | tr -d '[:space:]')"
[ "$team" != off ] || team=""
[ -z "$team$person" ] || NAMES="$NAMES BPM_WORKFLOW_KEY"

# Write NAME=value over an empty line of that name, else at the end.
put() {
  if grep -qE "^$1=" "$ENV_FILE"; then
    tmp="$(mktemp "${ENV_FILE}.XXXXXX")"
    N="$1" S="$2" awk 'index($0, ENVIRON["N"] "=") == 1 { print ENVIRON["N"] "=" ENVIRON["S"]; next } { print }' "$ENV_FILE" > "$tmp"
    cat "$tmp" > "$ENV_FILE"
    rm -f "$tmp"
  else
    printf '%s=%s\n' "$1" "$2" >> "$ENV_FILE"
  fi
}

for name in $NAMES; do
  if grep -qE "^${name}=.*[^[:space:]\"']" "$ENV_FILE"; then
    # Placeholders shipped before this script existed: public, so not secrets.
    if grep -qE "^${name}=[\"']?(changeme-[a-z-]+|memory|bpm-dev-[A-Za-z0-9_-]+)[\"']?[[:space:]]*$" "$ENV_FILE"; then
      echo "   WARNING: $name in $ENV_FILE is a published placeholder, not a secret - rotate it (docs/ADMINISTRATOR.md)" >&2
    else
      echo "   $name already set in $ENV_FILE (left unchanged)"
    fi
    continue
  fi

  secret="$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')"
  [ "${#secret}" -eq 64 ] || { echo "ensure-secrets: could not read /dev/urandom" >&2; exit 1; }

  put "$name" "$secret"
  echo "   Generated a random $name in $ENV_FILE"
done

if [ -n "$team$person" ]; then
  for pair in EXECUTIONS_DATA_SAVE_ON_SUCCESS=none EXECUTIONS_DATA_SAVE_ON_ERROR=none EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS=false EXECUTIONS_DATA_PRUNE_HARD_DELETE_INTERVAL=1; do
    [ -z "$(from_env_file "${pair%%=*}")" ] || continue
    put "${pair%%=*}" "${pair#*=}"
    echo "   Team mode: $pair in $ENV_FILE (n8n keeps no runs)"
  done
fi
