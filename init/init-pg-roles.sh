#!/usr/bin/env bash
# Give the stack separate Postgres roles (OWASP Agent Memory Guard P2 item 8).
#
#   bash init/init-pg-roles.sh [--compose|--local] [path/to/.env]   (default: --compose ./.env)
#
# Until this runs, every service connects as the superuser the postgres service was created
# with (MEMPG_USER), which can drop the journal's append-only triggers or any table. After it:
#
#   MEMPG_APP_USER      (default memory_app)      mcp-server and dashboard: rows only, no DDL
#   MEMPG_N8N_USER      (default memory_n8n)      n8n: its own tables in public, nothing else
#   MEMPG_JOURNAL_USER  (default memory_journal)  the journal service: owns the journal
#
# The privileges are in init/pg-roles.sql. This script:
#   1. writes each MEMPG_*_USER / MEMPG_*_PASSWORD pair that is missing or empty in the .env
#      file (a random 64-hex-character password; a value already set is left alone);
#   2. applies init/pg-roles.sql as MEMPG_USER, passing the names and passwords on psql's
#      stdin, never in argv;
#   3. prints each role's attributes (no secret).
# Then `docker compose up -d` restarts the services under their own roles: docker-compose.yml
# falls back to MEMPG_USER / MEMPG_PASSWORD for any pair that is not set.
#
# --compose (default) runs psql in the postgres service (`docker compose exec -T postgres`).
# --local runs the psql on this machine (PSQL overrides the command) against PGHOST / PGPORT
# (default 127.0.0.1:5432) as MEMPG_USER with MEMPG_PASSWORD, database MEMPG_DB, read from the
# .env file.
#
# Idempotent: re-run it after an upgrade that adds tables (apply-schema.sh) and after changing
# a password in .env. Exit 0 done; 1 bad input or psql failed. Prints no secret.
set -euo pipefail

MODE=compose
ENV_FILE=.env
for a in "$@"; do
  case "$a" in
    --compose) MODE=compose ;;
    --local) MODE=local ;;
    -h|--help) sed -n '2,31p' "$0"; exit 0 ;;
    -*) echo "init-pg-roles: unknown option $a" >&2; exit 1 ;;
    *) ENV_FILE="$a" ;;
  esac
done
[ -f "$ENV_FILE" ] || { echo "init-pg-roles: $ENV_FILE not found" >&2; exit 1; }
DIR="$(cd "$(dirname "$0")" && pwd)"
SQL="$DIR/pg-roles.sql"

# The last NAME=value line, outer quotes removed; the file is read, never executed.
env_get() {
  local line
  line="$(grep -E "^$1=" "$ENV_FILE" | tail -n 1 || true)"
  line="${line#*=}"
  line="${line%\"}"; line="${line#\"}"; line="${line%\'}"; line="${line#\'}"
  printf '%s' "$line"
}

env_set() {
  local name="$1" value="$2" tmp
  if grep -qE "^${name}=" "$ENV_FILE"; then
    tmp="$(mktemp "${ENV_FILE}.XXXXXX")"
    N="$name" S="$value" awk 'index($0, ENVIRON["N"] "=") == 1 { print ENVIRON["N"] "=" ENVIRON["S"]; next } { print }' "$ENV_FILE" > "$tmp"
    cat "$tmp" > "$ENV_FILE"
    rm -f "$tmp"
  else
    printf '%s=%s\n' "$name" "$value" >> "$ENV_FILE"
  fi
}

ensure() { # ensure NAME DEFAULT|random
  local name="$1" def="$2" cur
  cur="$(env_get "$name")"
  if [ -n "$(printf '%s' "$cur" | tr -d "[:space:]\"'")" ]; then return 0; fi
  if [ "$def" = random ]; then
    def="$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')"
    [ "${#def}" -eq 64 ] || { echo "init-pg-roles: could not read /dev/urandom" >&2; exit 1; }
    echo "   Generated a random $name in $ENV_FILE"
  else
    echo "   Set $name=$def in $ENV_FILE"
  fi
  env_set "$name" "$def"
}

ensure MEMPG_APP_USER memory_app
ensure MEMPG_APP_PASSWORD random
ensure MEMPG_N8N_USER memory_n8n
ensure MEMPG_N8N_PASSWORD random
ensure MEMPG_JOURNAL_USER memory_journal
ensure MEMPG_JOURNAL_PASSWORD random

SUPER="$(env_get MEMPG_USER)"; SUPER="${SUPER:-memory}"
DB="$(env_get MEMPG_DB)"; DB="${DB:-memory}"
APP_USER="$(env_get MEMPG_APP_USER)"; N8N_USER="$(env_get MEMPG_N8N_USER)"; JOURNAL_USER="$(env_get MEMPG_JOURNAL_USER)"

for v in "$APP_USER" "$N8N_USER" "$JOURNAL_USER"; do
  [[ "$v" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || { echo "init-pg-roles: role name '$v' must match ^[a-z_][a-z0-9_]{0,62}\$" >&2; exit 1; }
  [ "$v" != "$SUPER" ] || { echo "init-pg-roles: role $v is MEMPG_USER, the superuser; pick another name" >&2; exit 1; }
done
if [ "$APP_USER" = "$N8N_USER" ] || [ "$APP_USER" = "$JOURNAL_USER" ] || [ "$N8N_USER" = "$JOURNAL_USER" ]; then
  echo "init-pg-roles: MEMPG_APP_USER, MEMPG_N8N_USER and MEMPG_JOURNAL_USER must differ" >&2; exit 1
fi
for n in MEMPG_APP_PASSWORD MEMPG_N8N_PASSWORD MEMPG_JOURNAL_PASSWORD; do
  # Passwords travel as psql literals; this set needs no escaping and covers the generated values.
  [[ "$(env_get "$n")" =~ ^[A-Za-z0-9._~+/=-]{16,}$ ]] \
    || { echo "init-pg-roles: $n must be 16+ characters of A-Z a-z 0-9 . _ ~ + / = -" >&2; exit 1; }
done

feed() {
  printf '\\set app_user %s\n\\set n8n_user %s\n\\set journal_user %s\n' "$APP_USER" "$N8N_USER" "$JOURNAL_USER"
  printf "\\\\set app_password '%s'\n" "$(env_get MEMPG_APP_PASSWORD)"
  printf "\\\\set n8n_password '%s'\n" "$(env_get MEMPG_N8N_PASSWORD)"
  printf "\\\\set journal_password '%s'\n" "$(env_get MEMPG_JOURNAL_PASSWORD)"
  cat "$SQL"
}

echo "==> Postgres roles in database $DB (as $SUPER, $MODE)"
if [ "$MODE" = compose ]; then
  DOCKER="${DOCKER:-docker}"
  cd "$DIR/.."
  feed | $DOCKER compose exec -T postgres psql -X -q -v ON_ERROR_STOP=1 -U "$SUPER" -d "$DB"
else
  command -v "${PSQL:-psql}" >/dev/null 2>&1 || { echo "init-pg-roles: psql not found; use --compose or install the Postgres client" >&2; exit 1; }
  feed | PGHOST="${PGHOST:-127.0.0.1}" PGPORT="${PGPORT:-5432}" PGUSER="$SUPER" PGDATABASE="$DB" \
    PGPASSWORD="$(env_get MEMPG_PASSWORD)" "${PSQL:-psql}" -X -q -v ON_ERROR_STOP=1
fi
echo "==> roles ready: app=$APP_USER n8n=$N8N_USER journal=$JOURNAL_USER; apply with: docker compose up -d"
