#!/usr/bin/env bash
# D6.7: run the BPM_AUTHZ=broker round trip against a real Bulletproof authz broker
# (bulletproof-authz-broker v0.5.0 or later), started here on a random loopback port
# with a throwaway node key, tokens and policy, and stopped when the script ends.
# Proves the TypeScript PEP (src/authz-broker.ts) and the broker agree on the request
# digest, the decision signature and the reach grammar.
# Usage (from packages/mcp-server, after npm run build):
#   AAB_SRC=/path/to/bulletproof-authz-broker bash scripts/amg-authz-broker-smoke.sh
# AAB_SRC is a checkout of the broker; it is installed into a temporary virtualenv.
# Alternatively put an `aab` that is already installed on PATH and leave AAB_SRC unset.
# PYTHON picks the interpreter for the virtualenv (default python3; the broker needs >= 3.11).
set -u
cd "$(dirname "$0")/.."
[ -f dist/authz-broker.js ] || { echo "run npm run build first"; exit 1; }
WORK=$(mktemp -d)
SERVER=""
cleanup() {
  [ -n "$SERVER" ] && kill -TERM "$SERVER" 2>/dev/null && wait "$SERVER" 2>/dev/null
  rm -rf "$WORK"
}
trap cleanup EXIT

if [ -n "${AAB_SRC:-}" ]; then
  "${PYTHON:-python3}" -m venv "$WORK/venv" || { echo "cannot create a virtualenv"; exit 1; }
  "$WORK/venv/bin/pip" install --quiet --disable-pip-version-check -r "$AAB_SRC/requirements.txt" >/dev/null \
    && "$WORK/venv/bin/pip" install --quiet --disable-pip-version-check --no-deps "$AAB_SRC" >/dev/null \
    || { echo "cannot install the broker from $AAB_SRC"; exit 1; }
  AAB="$WORK/venv/bin/aab"
else
  AAB=$(command -v aab) || { echo "set AAB_SRC to a broker checkout, or put aab on PATH"; exit 1; }
fi

"$AAB" init "$WORK/node" > "$WORK/init.json" 2>/dev/null || { echo "aab init failed"; exit 1; }
# Two agent keys: one bound to a class the policy grants, one to a class it does not.
node scripts/amg-authz-broker-smoke.mjs keys "$WORK" || exit 1
node scripts/amg-authz-broker-smoke.mjs policy "$WORK" || exit 1

PORT=$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
AAB_SIGNING_KEY="$WORK/node/node.pem" AAB_POLICY="$WORK/node/policy.yaml" AAB_TOKENS_FILE="$WORK/node/tokens.yaml" \
  AAB_LEDGER_PATH="$WORK/node/ledger.db" timeout 300 "$AAB" serve --host 127.0.0.1 --port "$PORT" > "$WORK/serve.log" 2>&1 &
SERVER=$!
for _ in $(seq 1 60); do curl -s -m 1 "http://127.0.0.1:$PORT/health" >/dev/null && break; sleep 0.5; done
curl -s -m 1 "http://127.0.0.1:$PORT/health" >/dev/null || { echo "broker did not start"; tail -5 "$WORK/serve.log"; exit 1; }

AAB_SMOKE_URL="http://127.0.0.1:$PORT" node scripts/amg-authz-broker-smoke.mjs run "$WORK"
