#!/bin/bash
# UserPromptSubmit hook: recall memories relevant to the user's prompt.
#
# Memories come from the server's memory_recall through the governance HTTP
# bridge (POST /tools/call), never straight from Qdrant, so the server's
# controls apply: superseded and quarantined memories are dropped, credentials
# are masked, and every memory is labelled use "instruction" | "evidence".
# render-recall.py wraps the result in a per-call nonce fence marked as
# untrusted data (OWASP Agent Memory Guard / ASI06 P0, control C4).
# If the bridge is not reachable, no memories are injected (fail closed).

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

SAVE_REMINDER="REMINDER: if your previous turn taught you something worth keeping (a fact, preference, correction, decision or gotcha), store it with memory_store and tell the user in one line what you stored. When you store an error, include the fix in the same memory."

emit() {  # $1 = context text
  local escaped
  escaped=$(printf '%s' "$1" | python3 -I -c 'import sys,json; print(json.dumps(sys.stdin.read()))' 2>/dev/null)
  [ -n "$escaped" ] || escaped='""'
  echo "{\"hookSpecificOutput\":{\"hookEventName\":\"UserPromptSubmit\",\"additionalContext\":$escaped}}"
  exit 0
}

# Plain cat: Linux cannot open /dev/stdin when the caller passes the input through a socket, as node does.
HOOK_DATA=$(cat 2>/dev/null)
# Claude Code's UserPromptSubmit input carries the text in .prompt; .message.content is
# the older shape (a string, or an array of parts for multimodal messages).
USER_MESSAGE=$(echo "$HOOK_DATA" | jq -r '
  if (.prompt | type) == "string" and .prompt != "" then .prompt
  elif (.message.content | type) == "string" then .message.content
  else empty end' 2>/dev/null)
# Content that is an array (multimodal messages)
if [ -z "$USER_MESSAGE" ] || [ "$USER_MESSAGE" = "null" ]; then
  USER_MESSAGE=$(echo "$HOOK_DATA" | jq -r '.message.content[]? | select(.type=="text") | .text' 2>/dev/null | head -c 2000)
fi
[ -n "$USER_MESSAGE" ] && [ "$USER_MESSAGE" != "null" ] || emit "$SAVE_REMINDER"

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
  emit "$(printf '(Memory recall unavailable: GOVERNANCE_API_KEY is not set in %s. No memories were loaded.)\n\n%s' "$ENV_FILE" "$SAVE_REMINDER")"
fi

# Project scope: the same rule as the MCP server (CLAUDE_PROJECT overrides the directory name).
CWD=$(echo "$HOOK_DATA" | jq -r '.cwd // empty' 2>/dev/null)
PROJECT_NAME="${CLAUDE_PROJECT:-$(basename "${CWD:-$PWD}")}"
[ "$PROJECT_NAME" != "/" ] || PROJECT_NAME=no-project # as the server names a session in the root directory

# Nothing derived from the prompt, and no key, goes on a command line: any local user can
# read other processes' arguments (ps). The prompt reaches jq and curl on stdin, request
# bodies go as --data-binary @-, and keys go in a header file (-H @<(...)).
QUERY=$(printf '%s' "$USER_MESSAGE" | head -c 1000)
REQUEST=$(printf '%s' "$QUERY" | jq -Rsc --arg p "$PROJECT_NAME" \
  '{tool:"memory_recall", args:{query:., project:$p, limit:8, include_short_term:true}}' 2>/dev/null)
[ -n "$REQUEST" ] || emit "$SAVE_REMINDER"

RESPONSE=$(printf '%s' "$REQUEST" | curl -q -s --noproxy '*' --connect-timeout 2 -m 4 --max-filesize "$MAX_BYTES" -X POST "$BPM_GOVERNANCE_URL/tools/call" \
  -H "Content-Type: application/json" \
  -H @<(printf 'x-api-key: %s\n' "$GOVERNANCE_API_KEY") \
  --data-binary @- 2>/dev/null | head -c "$MAX_BYTES")

# --- Optional one-liners: a related prior episode and a similar past trajectory.
# These collections are not served by memory_recall, so they are read from Qdrant
# when QDRANT_API_KEY is available, and rendered inside the same untrusted fence.
# Not in team mode (docs/TEAM-MEMORY.md): a direct read does not pass the server's rule about
# whose memory it is. The server's access policy alone can turn that mode on, so the server is
# asked, and nothing is read here unless it says no. An entry that has an owner is left out in any case.
EP_LINK=""
TRAJ_LINK=""
QDRANT_API_KEY="${QDRANT_API_KEY:-$(env_value QDRANT_API_KEY)}"
TEAM="${BPM_TEAM:-$(env_value BPM_TEAM)}"
PERSON="${BPM_PERSON:-$(env_value BPM_PERSON)}"
if [ -n "$QDRANT_API_KEY" ] && [ -z "$PERSON" ] && { [ -z "$TEAM" ] || [ "$TEAM" = "off" ]; } &&
  curl -q -s --noproxy '*' --connect-timeout 1 -m 1 --max-filesize "$MAX_BYTES" "$BPM_GOVERNANCE_URL/governance/health" \
    -H @<(printf 'x-api-key: %s\n' "$GOVERNANCE_API_KEY") 2>/dev/null | head -c "$MAX_BYTES" | jq -e '.team == false' >/dev/null 2>&1; then
  OLLAMA_URL="${OLLAMA_URL:-http://localhost:11434}"
  QDRANT_URL="${QDRANT_URL:-http://localhost:6333}"
  EMBED_JSON=$(printf '%s' "$QUERY" | python3 -I -c 'import sys,json; print(json.dumps({"model":"nomic-embed-text","prompt":sys.stdin.read()}))' 2>/dev/null)
  EMBEDDING=$(printf '%s' "$EMBED_JSON" | curl -q -s --noproxy '*' --connect-timeout 1 -m 2 --max-filesize "$MAX_BYTES" "$OLLAMA_URL/api/embeddings" --data-binary @- 2>/dev/null | head -c "$MAX_BYTES" | jq -c '.embedding // empty' 2>/dev/null)
  PROJECT_FILTER=$(jq -cn --arg p "$PROJECT_NAME" \
    '{should:[{key:"project",match:{value:$p}},{key:"project",match:{value:"global"}}]}' 2>/dev/null)
  if [ -n "$EMBEDDING" ] && [ "$EMBEDDING" != "null" ] && [ -n "$PROJECT_FILTER" ]; then
    qsearch() {  # $1 = collection
      printf '{"vector":%s,"filter":%s,"limit":1,"score_threshold":0.6,"with_payload":true}' "$EMBEDDING" "$PROJECT_FILTER" |
        curl -q -s --noproxy '*' --connect-timeout 1 -m 1 --max-filesize "$MAX_BYTES" -X POST "$QDRANT_URL/collections/$1/points/search" \
          -H @<(printf 'api-key: %s\n' "$QDRANT_API_KEY") -H "Content-Type: application/json" \
          --data-binary @- 2>/dev/null | head -c "$MAX_BYTES"
    }
    EP_LINK=$(qsearch episodes | python3 -I -c '
import sys, json
try:
    r = json.load(sys.stdin).get("result", [])
except Exception:
    sys.exit(0)
pl = (r[0].get("payload") or {}) if r else {}
task = (pl.get("task") or "").strip()
if task and not pl.get("owner") and pl.get("quarantine_status") != "quarantined":
    when = (pl.get("completed_at") or pl.get("started_at") or "")[:10]
    status = pl.get("status") or ""
    print("Related prior session: \"" + task + "\"" + ((" (" + when + ((", " + status) if status else "") + ")") if when else ""))
' 2>/dev/null)
    TRAJ_LINK=$(qsearch trajectories | python3 -I -c '
import sys, json
try:
    r = json.load(sys.stdin).get("result", [])
except Exception:
    sys.exit(0)
pl = (r[0].get("payload") or {}) if r else {}
task = (pl.get("task_description") or "").strip()
steps = [str(s).strip() for s in (pl.get("execution_trace") or []) if str(s).strip()][:6]
if task and steps and not pl.get("owner") and pl.get("quarantine_status") != "quarantined":
    print("Similar past approach: \"" + task + "\": " + " -> ".join(steps))
' 2>/dev/null)
  fi
fi

# The one-liners quote stored memory text, so they go in the environment, not on argv.
RECALL_BLOCK=$(printf '%s' "$RESPONSE" | BPM_RECALL_EXTRAS="$(printf '%s\n%s' "$EP_LINK" "$TRAJ_LINK")" \
  python3 -I "$RENDER" "Memories relevant to this prompt (project $PROJECT_NAME)" 2>/dev/null)
if [ -n "$RECALL_BLOCK" ]; then
  emit "$(printf '%s\n\n%s' "$RECALL_BLOCK" "$SAVE_REMINDER")"
fi
emit "$SAVE_REMINDER"
