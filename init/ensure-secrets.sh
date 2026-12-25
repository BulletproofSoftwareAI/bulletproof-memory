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
# SESSION_SECRET has its own script (init/ensure-session-secret.sh).
set -euo pipefail

ENV_FILE="${1:-.env}"
[ -f "$ENV_FILE" ] || { echo "ensure-secrets: $ENV_FILE not found" >&2; exit 1; }

NAMES="QDRANT_API_KEY MEMPG_PASSWORD N8N_ENCRYPTION_KEY WEBHOOK_API_KEY GOVERNANCE_API_KEY BPM_AUDIT_KEY"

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

  if grep -qE "^${name}=" "$ENV_FILE"; then
    tmp="$(mktemp "${ENV_FILE}.XXXXXX")"
    N="$name" S="$secret" awk 'index($0, ENVIRON["N"] "=") == 1 { print ENVIRON["N"] "=" ENVIRON["S"]; next } { print }' "$ENV_FILE" > "$tmp"
    cat "$tmp" > "$ENV_FILE"
    rm -f "$tmp"
  else
    printf '%s=%s\n' "$name" "$secret" >> "$ENV_FILE"
  fi
  echo "   Generated a random $name in $ENV_FILE"
done
