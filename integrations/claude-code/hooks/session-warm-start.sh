#!/bin/bash
# SessionStart hook (opt-in): say where the last session in this project left off.
#
# Prints the snapshot session-end.sh saved for this project (what it was doing, what was
# pending, open questions; or, without the `claude` CLI, the last request), inside the
# same per-call nonce fence render-recall.py uses, marked as untrusted data. Prints
# nothing when there is no snapshot, it is older than BPM_WARM_START_MAX_AGE_DAYS (default
# 7), or it came from the session being resumed. Reads only a local file: no network.

# Registered as `bash -p <script>`: privileged mode makes this bash ignore BASH_ENV, ENV,
# CDPATH and exported functions. It protects only this bash.
[ -n "${BPM_SESSION_PIPELINE_CHILD:-}" ] && exit 0   # a `claude -p` this pipeline started
HOOK_DIR="$(CDPATH='' cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")" 2>/dev/null && pwd -P)"
python3 -I "$HOOK_DIR/session-pipeline.py" warm-start 2>/dev/null
exit 0
