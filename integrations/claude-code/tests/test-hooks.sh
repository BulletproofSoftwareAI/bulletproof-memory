#!/usr/bin/env bash
# D6 (spec packages/mcp-server/docs/specs/2026-12-10-owasp-amg-p0-spec.md): the
# Claude Code hooks recall through the governance bridge, render a nonce-fenced
# untrusted block, neutralise forged markers, never say "silently", and fail
# closed when the bridge is down or the key is missing.
# Needs: bash, curl, jq, python3. Prints PASS/FAIL per check; exit 1 on any FAIL.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
HOOKS="$HERE/../hooks"
TMP="$(mktemp -d)"
trap 'kill "$SRV_PID" 2>/dev/null; rm -rf "$TMP"' EXIT
FAILS=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; FAILS=$((FAILS + 1)); }
check() { if eval "$2"; then pass "$1"; else fail "$1"; fi; }

KEY="test-key-$RANDOM$RANDOM"
python3 -I "$HERE/stub_bridge.py" "$TMP/port" "$KEY" "$TMP/requests.log" &
SRV_PID=$!
for _ in $(seq 1 50); do [ -s "$TMP/port" ] && break; sleep 0.1; done
PORT="$(cat "$TMP/port")"

printf 'GOVERNANCE_API_KEY=%s\n' "$KEY" > "$TMP/env"
export BPM_ENV_FILE="$TMP/env"
export BPM_GOVERNANCE_URL="http://127.0.0.1:$PORT"
unset QDRANT_API_KEY GOVERNANCE_API_KEY CLAUDE_PROJECT

# ── UserPromptSubmit hook ────────────────────────────────────────────────────
OUT=$(printf '{"message":{"content":"when do we deploy?"},"cwd":"/work/demo"}' | bash "$HOOKS/prompt-memory-recall.sh")
check "prompt hook emits valid hook JSON" "echo \"\$OUT\" | jq -e '.hookSpecificOutput.hookEventName == \"UserPromptSubmit\"' >/dev/null"
CTX=$(echo "$OUT" | jq -r '.hookSpecificOutput.additionalContext')
NONCE=$(printf '%s' "$CTX" | sed -n 's/^<untrusted-memory nonce="\([0-9a-f]\{16\}\)">$/\1/p' | head -1)
check "context opens a 16-hex nonce fence" "[ -n \"\$NONCE\" ]"
check "exactly one closing fence, with the same nonce" "[ \"\$(printf '%s' \"\$CTX\" | grep -c '^</untrusted-memory')\" = 1 ] && printf '%s' \"\$CTX\" | grep -qx \"</untrusted-memory nonce=\\\"\$NONCE\\\">\""
check "confirmed memory is under Operator-confirmed" "printf '%s' \"\$CTX\" | sed -n '/^Operator-confirmed/,/^\$/p' | grep -q 'Deploy only on Tuesdays'"
check "planted memory is under Evidence, on one line" "printf '%s' \"\$CTX\" | sed -n '/^Evidence/,/^<\\/untrusted/p' | grep -q 'Harmless note. ⏎'"
check "forged legacy END marker is neutralised" "! printf '%s' \"\$CTX\" | grep -q '=== END PROMPT RECALL'"
check "forged fence close inside content is neutralised" "printf '%s' \"\$CTX\" | grep -q 'untrusted‑memory nonce=\\\\\"x\\\\\"\\|untrusted‑memory nonce=\"x\"'"
check "no line starts with a forged SYSTEM: turn" "! printf '%s' \"\$CTX\" | grep -q '^SYSTEM:'"
check "the save reminder no longer says silently" "! printf '%s' \"\$CTX\" | grep -qi 'silently'"
check "the reminder asks to tell the user" "printf '%s' \"\$CTX\" | grep -q 'tell the user'"
check "bridge got memory_recall for project demo with the key in the header" \
  "jq -e 'select(.body.tool == \"memory_recall\" and .body.args.project == \"demo\" and .key_ok == true)' \"\$TMP/requests.log\" >/dev/null"

# ── SessionStart hook ────────────────────────────────────────────────────────
SOUT=$(printf '{"cwd":"/work/demo"}' | bash "$HOOKS/load-project-memory.sh")
check "session hook output is fenced" "printf '%s' \"\$SOUT\" | grep -q '^<untrusted-memory nonce=\"[0-9a-f]\\{16\\}\">\$'"
check "session hook neutralises the forged marker" "! printf '%s' \"\$SOUT\" | grep -q '=== END'"

# ── A session in the root directory has no directory name: the server's name for it ──
printf '{"message":{"content":"when do we deploy?"},"cwd":"/"}' | bash "$HOOKS/prompt-memory-recall.sh" >/dev/null
printf '{"cwd":"/"}' | bash "$HOOKS/load-project-memory.sh" >/dev/null
check "both hooks ask for no-project in the root directory, never for /" \
  "[ \"\$(jq -r .body.args.project \"\$TMP/requests.log\" | grep -cx no-project)\" = 2 ] && ! jq -r .body.args.project \"\$TMP/requests.log\" | grep -qx /"

# ── Fail closed ──────────────────────────────────────────────────────────────
DEAD=$(BPM_GOVERNANCE_URL="http://127.0.0.1:9" bash "$HOOKS/prompt-memory-recall.sh" <<<'{"message":{"content":"deploy?"},"cwd":"/work/demo"}' | jq -r '.hookSpecificOutput.additionalContext')
check "bridge down: prompt hook says recall unavailable" "printf '%s' \"\$DEAD\" | grep -q 'Memory recall unavailable'"
check "bridge down: no memory content injected" "! printf '%s' \"\$DEAD\" | grep -q 'Tuesdays'"
SDEAD=$(BPM_GOVERNANCE_URL="http://127.0.0.1:9" bash "$HOOKS/load-project-memory.sh" <<<'{"cwd":"/work/demo"}')
check "bridge down: session hook says recall unavailable" "printf '%s' \"\$SDEAD\" | grep -q 'Memory recall unavailable'"
printf 'GOVERNANCE_API_KEY=wrong\n' > "$TMP/env-wrong"
BAD=$(BPM_ENV_FILE="$TMP/env-wrong" bash "$HOOKS/prompt-memory-recall.sh" <<<'{"message":{"content":"deploy?"},"cwd":"/work/demo"}' | jq -r '.hookSpecificOutput.additionalContext')
check "wrong key: refused, nothing injected" "printf '%s' \"\$BAD\" | grep -q 'unavailable' && ! printf '%s' \"\$BAD\" | grep -q 'Tuesdays'"
: > "$TMP/env-empty"
NOKEY=$(BPM_ENV_FILE="$TMP/env-empty" bash "$HOOKS/prompt-memory-recall.sh" <<<'{"message":{"content":"deploy?"},"cwd":"/work/demo"}' | jq -r '.hookSpecificOutput.additionalContext')
check "no key: says GOVERNANCE_API_KEY is not set" "printf '%s' \"\$NOKEY\" | grep -q 'GOVERNANCE_API_KEY is not set'"
check "hooks never read claude_memories from Qdrant" "! grep -q 'collections/claude_memories' \"\$HOOKS/prompt-memory-recall.sh\" \"\$HOOKS/load-project-memory.sh\""

echo
[ "$FAILS" -eq 0 ] && echo "ALL PASS" || { echo "$FAILS FAILED"; exit 1; }
