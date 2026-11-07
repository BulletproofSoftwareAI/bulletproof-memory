#!/usr/bin/env bash
# Give the dashboard a session-signing secret.
#
#   bash init/ensure-session-secret.sh [path/to/.env]   (default: ./.env)
#
# The dashboard signs its login cookie with SESSION_SECRET. docker-compose.yml
# refuses to start the stack while it is empty, so install.sh calls this to write
# a random 64-hex-character value when the line is missing or empty. Empty
# includes a value made only of whitespace and quotes (`SESSION_SECRET=   `,
# `SESSION_SECRET=""`, a quoted run of spaces). A value that is already set is
# left alone (the dashboard refuses to start if it is shorter than 32
# characters). The value is never printed.
set -euo pipefail

ENV_FILE="${1:-.env}"
[ -f "$ENV_FILE" ] || { echo "ensure-session-secret: $ENV_FILE not found" >&2; exit 1; }

if grep -qE "^SESSION_SECRET=.*[^[:space:]\"']" "$ENV_FILE"; then
  echo "   SESSION_SECRET already set in $ENV_FILE (left unchanged)"
  exit 0
fi

secret="$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')"
[ "${#secret}" -eq 64 ] || { echo "ensure-session-secret: could not read /dev/urandom" >&2; exit 1; }

if grep -qE '^SESSION_SECRET=' "$ENV_FILE"; then
  tmp="$(mktemp "${ENV_FILE}.XXXXXX")"
  S="$secret" awk '/^SESSION_SECRET=/ { print "SESSION_SECRET=" ENVIRON["S"]; next } { print }' "$ENV_FILE" > "$tmp"
  cat "$tmp" > "$ENV_FILE"
  rm -f "$tmp"
else
  printf 'SESSION_SECRET=%s\n' "$secret" >> "$ENV_FILE"
fi
echo "   Generated a random SESSION_SECRET in $ENV_FILE"
