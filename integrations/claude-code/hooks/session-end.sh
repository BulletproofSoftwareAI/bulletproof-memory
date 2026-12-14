#!/bin/bash
# SessionEnd hook (opt-in): capture the finished session for memory and the next warm start.
#
# Returns at once. session-pipeline.py `end` starts a detached worker (its own session,
# so it outlives Claude Code and this hook's timeout) and the worker then:
#   - writes where the session left off, for session-warm-start.sh;
#   - stores a short session summary with memory_store through the governance bridge
#     (POST /tools/call, GOVERNANCE_API_KEY), never straight into Qdrant;
#   - with BPM_SESSION_REMEMBER=1, runs a headless reconciliation pass.
# Summaries and the remember pass use the `claude` CLI (`claude -p`, the user's own Claude
# Code login); without it they are skipped. Everything sent anywhere is masked first.
# Fails open: any error ends the run quietly, and nothing here can delay session end.

# Registered as `bash -p <script>`: privileged mode makes this bash ignore BASH_ENV, ENV,
# CDPATH and exported functions. It protects only this bash.
[ -n "${BPM_SESSION_PIPELINE_CHILD:-}" ] && exit 0   # a `claude -p` this pipeline started
HOOK_DIR="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" 2>/dev/null && pwd -P)"
python3 -I "$HOOK_DIR/session-pipeline.py" end >/dev/null 2>&1
exit 0
