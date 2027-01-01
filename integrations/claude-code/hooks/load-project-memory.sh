#!/bin/bash
# SessionStart hook: load memories scoped to the current project.
#
# Memories come from the server's memory_recall through the governance HTTP
# bridge (POST /tools/call), never straight from Qdrant, so the server's
# controls apply: superseded and quarantined memories are dropped, credentials
# are masked, and every memory is labelled use "instruction" | "evidence".
# render-recall.py wraps the result in a per-call nonce fence marked as
# untrusted data (OWASP Agent Memory Guard / ASI06 P0, control C4).
# If the bridge is not reachable, one line says so and nothing is injected.

# Registered as `bash -p <script>`: privileged mode makes this bash ignore BASH_ENV, ENV,
# CDPATH and exported functions. It protects only this bash: the shell Claude Code uses to
# run the command line has already read its own environment by then.
HOOK_DIR="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" 2>/dev/null && pwd -P)"
RENDER="$HOOK_DIR/render-recall.py"
# curl runs with -q (no ~/.curlrc) and --noproxy '*' (the endpoints are local by design, and a
# proxy from http_proxy/ALL_PROXY would otherwise receive the key and the prompt).
# Every HTTP answer is cut at 1 MiB (--max-filesize, and head -c for chunked answers), so
# a runaway server cannot make the hook hold an unbounded response in memory.
MAX_BYTES=1048576

# Plain cat: Linux cannot open /dev/stdin when the caller passes the input through a socket, as node does.
SESSION_DATA=$(cat 2>/dev/null)
CWD=$(echo "$SESSION_DATA" | jq -r '.cwd // empty' 2>/dev/null)
[ -n "$CWD" ] || exit 0

# Env file: $BPM_ENV_FILE if set, else the .env install.sh writes at the root of
# this checkout, else ~/.bulletproof-memory/.env.
if [ -n "${BPM_ENV_FILE:-}" ]; then
  ENV_FILE="$BPM_ENV_FILE"
else
  ENV_FILE="$(CDPATH='' cd -P -- "$HOOK_DIR/../../.." 2>/dev/null && pwd -P)/.env"
  [ -f "$ENV_FILE" ] || ENV_FILE="$HOME/.bulletproof-memory/.env"
fi
env_value() { [ -f "$ENV_FILE" ] && grep -m1 "^$1=" "$ENV_FILE" | cut -d'=' -f2-; }

GOVERNANCE_API_KEY="${GOVERNANCE_API_KEY:-$(env_value GOVERNANCE_API_KEY)}"
GOV_PORT="${GOVERNANCE_HTTP_PORT:-$(env_value GOVERNANCE_HTTP_PORT)}"
BPM_GOVERNANCE_URL="${BPM_GOVERNANCE_URL:-http://127.0.0.1:${GOV_PORT:-5681}}"
if [ -z "$GOVERNANCE_API_KEY" ]; then
  echo "(Memory recall unavailable: GOVERNANCE_API_KEY is not set in $ENV_FILE. No memories were loaded.)"
  exit 0
fi

PROJECT_NAME="${CLAUDE_PROJECT:-$(basename "$CWD")}"
[ "$PROJECT_NAME" != "/" ] || PROJECT_NAME=no-project # as the server names a session in the root directory
REQUEST=$(jq -cn --arg p "$PROJECT_NAME" \
  '{tool:"memory_recall", args:{query:("project " + $p + " context preferences workflow decisions corrections"), project:$p, limit:10, include_short_term:true}}' 2>/dev/null)
[ -n "$REQUEST" ] || exit 0

# The key goes in a header file and the body on stdin, never on the command line (any
# local user's ps would show it).
RESPONSE=$(printf '%s' "$REQUEST" | curl -q -s --noproxy '*' --connect-timeout 2 -m 6 --max-filesize "$MAX_BYTES" -X POST "$BPM_GOVERNANCE_URL/tools/call" \
  -H "Content-Type: application/json" \
  -H @<(printf 'x-api-key: %s\n' "$GOVERNANCE_API_KEY") \
  --data-binary @- 2>/dev/null | head -c "$MAX_BYTES")

printf '%s' "$RESPONSE" | python3 -I "$RENDER" "Project memories auto-loaded for $PROJECT_NAME" 2>/dev/null
exit 0
