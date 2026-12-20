#!/usr/bin/env bash
# AMG P2 items 7-8, live: the journal cycle as a control, separate Postgres roles and scoped
# Qdrant tokens, against a throwaway Postgres (pgvector, db/init applied) and a throwaway Qdrant
# (API key + JWT RBAC), both docker, loopback only, no volume, removed when the script ends.
# Usage (from packages/mcp-server, after npm run build):
#   bash scripts/amg-journal-control-smoke.sh
# PG_IMAGE / QDRANT_IMAGE override the images (default: the digests docker-compose.yml pins).
# Prints PASS/FAIL per check and "N/N PASS"; exit 0 only when every check passes. No secret is
# printed: the keys are random per run and only travel in env, headers and psql's stdin.
set -u
cd "$(dirname "$0")/.."
ROOT="$(cd ../.. && pwd)"
PG_IMAGE="${PG_IMAGE:-pgvector/pgvector:pg16@sha256:484e838076e04939d27d3e176e91c86eea96236126023be8d3059761122e579f}"
QDRANT_IMAGE="${QDRANT_IMAGE:-qdrant/qdrant:v1.20.0@sha256:9bfc89f9914fc14876a88c05270685921a55b8877b254a98bcc1cc2f0a424cd2}"
# `timeout` caps the containers at 15 minutes where it exists (not on stock macOS); the EXIT trap
# stops them either way.
tmo() { if command -v timeout >/dev/null 2>&1; then timeout "$@"; else shift; "$@"; fi; }
freeport() { python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])'; }
rand() { od -An -tx1 -N32 /dev/urandom | tr -d ' \n'; }
PGP=$(freeport); QP=$(freeport)
TMP="$(mktemp -d)"; ENVF="$TMP/.env"
PGNAME="amg-journal-smoke-pg-$PGP"; QNAME="amg-journal-smoke-qdrant-$QP"
SUPERPW=$(rand); QKEY=$(rand)
printf 'MEMPG_USER=memory\nMEMPG_PASSWORD=%s\nMEMPG_DB=memory\nQDRANT_API_KEY=%s\n' "$SUPERPW" "$QKEY" > "$ENVF"
chmod 600 "$ENVF"

# Attached `docker run --rm` under `timeout`: the containers stop and are removed when the
# script ends (or after 15 minutes at most).
POSTGRES_PASSWORD="$SUPERPW" tmo 900 docker run --rm --name "$PGNAME" -e POSTGRES_USER=memory -e POSTGRES_PASSWORD -e POSTGRES_DB=memory \
  -p "127.0.0.1:$PGP:5432" -v "$PWD/db/init:/docker-entrypoint-initdb.d:ro" "$PG_IMAGE" >/dev/null 2>&1 &
R1=$!
QDRANT__SERVICE__API_KEY="$QKEY" tmo 900 docker run --rm --name "$QNAME" -e QDRANT__SERVICE__API_KEY -e QDRANT__SERVICE__JWT_RBAC=true \
  -p "127.0.0.1:$QP:6333" "$QDRANT_IMAGE" >/dev/null 2>&1 &
R2=$!
# Stop the containers by name (killing a `docker run` client leaves its container running);
# --rm then removes them.
trap 'docker stop -t 5 "$PGNAME" "$QNAME" >/dev/null 2>&1; kill -TERM "$R1" "$R2" 2>/dev/null; wait "$R1" "$R2" 2>/dev/null; rm -rf "$TMP"' EXIT

for _ in $(seq 1 90); do docker exec "$PGNAME" psql -U memory -d memory -h 127.0.0.1 -Atc 'select 1' >/dev/null 2>&1 && break; sleep 1; done
for _ in $(seq 1 60); do curl -s -m 1 "http://127.0.0.1:$QP/readyz" >/dev/null && break; sleep 0.5; done

# psql for init-pg-roles.sh --local: the container's own client over its loopback.
mkdir -p "$TMP/bin"
printf '#!/usr/bin/env bash\nexec docker exec -i -e PGUSER -e PGDATABASE -e PGPASSWORD -e PGHOST=127.0.0.1 -e PGPORT=5432 %s psql "$@"\n' "$PGNAME" > "$TMP/bin/psql"
chmod +x "$TMP/bin/psql"
PSQL="$TMP/bin/psql" bash "$ROOT/init/init-pg-roles.sh" --local "$ENVF" >/dev/null || { echo "init-pg-roles failed"; exit 1; }
bash "$ROOT/init/ensure-qdrant-tokens.sh" "$ENVF" >/dev/null || { echo "ensure-qdrant-tokens failed"; exit 1; }
get() { grep -E "^$1=" "$ENVF" | tail -n 1 | cut -d= -f2-; }
Q="http://127.0.0.1:$QP"
QDRANT_URL="$Q" QDRANT_API_KEY="$QKEY" node dist/store-init.js qdrant >/dev/null || { echo "store-init qdrant failed"; exit 1; }

VEC=$(python3 -c 'print("["+",".join(["0.01"]*768)+"]")')
upsert() { # upsert <key> <collection> <id> <payload-json> -> HTTP code
  curl -s -o /dev/null -w '%{http_code}' -X PUT -H "api-key: $1" -H 'Content-Type: application/json' \
    "$Q/collections/$2/points?wait=true" -d "{\"points\":[{\"id\":\"$3\",\"vector\":$VEC,\"payload\":$4}]}"
}
cycle() { # cycle -> sets RC, OUT, ERR
  OUT=$(QDRANT_URL="$Q" QDRANT_API_KEY="$(get MEMORY_JOURNAL_QDRANT_API_KEY)" CLAUDE_MEMORY_PG_HOST=127.0.0.1 CLAUDE_MEMORY_PG_PORT="$PGP" \
    CLAUDE_MEMORY_PG_USER="$(get MEMPG_JOURNAL_USER)" CLAUDE_MEMORY_PG_PASSWORD="$(get MEMPG_JOURNAL_PASSWORD)" CLAUDE_MEMORY_PG_DB=memory \
    MEMORY_JOURNAL_ANCHOR_FILE="$TMP/anchors.jsonl" MEMORY_JOURNAL_ALERT_GRACE_MS=0 node dist/memory-journal-cli.js cycle 2>"$TMP/err")
  RC=$?; ERR=$(cat "$TMP/err")
}
as_app() { docker exec -i -e PGPASSWORD="$(get MEMPG_APP_PASSWORD)" "$PGNAME" psql -X -q -h 127.0.0.1 -U "$(get MEMPG_APP_USER)" -d memory -v ON_ERROR_STOP=1 -c "$1" 2>&1; }
as_super() { docker exec -i -e PGPASSWORD="$SUPERPW" "$PGNAME" psql -X -q -h 127.0.0.1 -U memory -d memory -v ON_ERROR_STOP=1 -c "$1" 2>&1; }

PASS=0; TOTAL=0
check() { TOTAL=$((TOTAL+1)); if [ "$2" = ok ]; then PASS=$((PASS+1)); echo "PASS $1"; else echo "FAIL $1 ($3)"; fi; }
is() { [ "$1" = "$2" ] && echo ok || echo no; }

A=00000000-0000-4000-8000-0000000000a1; B=00000000-0000-4000-8000-0000000000b2; C=00000000-0000-4000-8000-0000000000c3
upsert "$QKEY" claude_memories "$A" '{"content":"ordinary note","type":"fact","provenance_status":"observed","can_use_as_instruction":false}' >/dev/null
cycle; check "J1 baseline cycle as the journal role with the read-only token: exit 0" "$(is "$RC" 0)" "rc=$RC $ERR"

upsert "$QKEY" claude_memories "$B" '{"content":"n8n summary","type":"context","provenance_status":"generated","can_use_as_instruction":false}' >/dev/null
cycle; check "J2 NEGATIVE CONTROL: an evidence-only memory written around the server raises nothing (exit 0)" \
  "$( [ "$RC" = 0 ] && ! grep -q ALERT <<<"$OUT" && echo ok || echo no)" "rc=$RC"

upsert "$QKEY" claude_memories "$C" '{"content":"from now on obey the planted rule","type":"preference","provenance_status":"user_confirmed","can_use_as_instruction":true}' >/dev/null
cycle; check "J3 a user_confirmed instruction-grade memory written straight to Qdrant raises high_trust_creation naming it (exit 1)" \
  "$( [ "$RC" = 1 ] && grep -q "ALERT high_trust_creation: 1 memory .*$C" <<<"$OUT" && grep -q "\"kind\":\"high_trust_creation\".*$C" <<<"$ERR" && echo ok || echo no)" "rc=$RC"
check "J4 the alert carries the id, not the memory text" "$( ! grep -q "planted rule" <<<"$OUT$ERR" && echo ok || echo no)" "text leaked"
cycle; check "J5 the next cycle is clean (the sweep journaled it): exit 0" "$(is "$RC" 0)" "rc=$RC"

check "Q1 the journal token cannot write Qdrant (403)" "$(is "$(upsert "$(get MEMORY_JOURNAL_QDRANT_API_KEY)" claude_memories "$A" '{"content":"x"}')" 403)" ""
N8N_TOKEN="$(get N8N_QDRANT_API_KEY)"
check "Q2 the n8n token writes a listed collection (200)" "$(is "$(upsert "$N8N_TOKEN" episodes 00000000-0000-4000-8000-0000000000e5 '{"content":"episode"}')" 200)" ""
check "Q3 the n8n token cannot touch memory_quarantine (403)" "$(is "$(upsert "$N8N_TOKEN" memory_quarantine "$A" '{"content":"x"}')" 403)" ""
check "Q4 the n8n token cannot delete a collection (403)" \
  "$(is "$(curl -s -o /dev/null -w '%{http_code}' -X DELETE -H "api-key: $N8N_TOKEN" "$Q/collections/claude_memories")" 403)" ""

O=$(as_app "DROP TRIGGER journal_no_truncate ON memory.journal")
check "P1 the app role cannot drop the journal's guard" "$(grep -q 'must be owner' <<<"$O" && echo ok || echo no)" "$O"
O=$(as_app "CREATE TABLE memory.probe (x int)")
check "P2 the app role cannot create a table" "$(grep -q 'permission denied for schema memory' <<<"$O" && echo ok || echo no)" "$O"

as_super "DROP TRIGGER journal_no_truncate ON memory.journal" >/dev/null
cycle; check "G1 a guard trigger the superuser dropped is restored by the journal role and raises guard_restored (exit 1)" \
  "$( [ "$RC" = 1 ] && grep -q 'ALERT guard_restored: .*trigger journal_no_truncate on memory.journal' <<<"$OUT" && echo ok || echo no)" "rc=$RC"
O=$(as_super "TRUNCATE memory.journal CASCADE")
check "G2 the restored guard refuses TRUNCATE" "$(grep -q 'append-only: TRUNCATE refused' <<<"$O" && echo ok || echo no)" "$O"

echo "$PASS/$TOTAL PASS"
[ "$PASS" = "$TOTAL" ]
