#!/usr/bin/env bash
# Register the Bulletproof memory recall hooks in Claude Code's user settings.
#
#   install-hooks.sh                    add both hooks to $CLAUDE_CONFIG_DIR/settings.json
#                                       (default ~/.claude/settings.json)
#   install-hooks.sh --settings <file>  use another settings file
#   install-hooks.sh --uninstall        remove the two entries again
#   install-hooks.sh --print            only print the entries as JSON, change nothing
#
# UserPromptSubmit runs hooks/prompt-memory-recall.sh and SessionStart runs
# hooks/load-project-memory.sh, from this checkout by absolute path: the hooks find
# render-recall.py beside them and the checkout's .env two levels up, so they are not
# copied anywhere. The merge (hook-settings.py, python3 standard library) is idempotent,
# leaves every other key and hook as it was, backs the file up before changing it,
# writes atomically, and refuses a file that is not valid JSON without touching it.
set -euo pipefail
# pwd -P: the physical path, so a run through a symlinked checkout registers (and later
# recognises) the same script path as a run through the real one. CDPATH='': an exported
# CDPATH would make cd resolve a relative path elsewhere and print it into $(...).
HERE="$(CDPATH='' cd -P -- "$(dirname -- "$0")" && pwd -P)"
HOOK_DIR="$HERE/hooks"
REPO_ENV="$(CDPATH='' cd -P -- "$HERE/../.." && pwd -P)/.env"
SETTINGS="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"
ACTION=install

usage() { sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --settings)
      [ $# -ge 2 ] && [ -n "$2" ] || { echo "install-hooks.sh: --settings needs a path" >&2; exit 64; }
      SETTINGS="$2"; shift 2 ;;
    --settings=*) SETTINGS="${1#--settings=}"; shift ;;
    --print) ACTION=print; shift ;;
    --uninstall) ACTION=uninstall; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "install-hooks.sh: unknown option $1" >&2; usage >&2; exit 64 ;;
  esac
done

command -v python3 >/dev/null 2>&1 || {
  echo "install-hooks.sh: python3 is needed (the hooks need it too)." >&2
  exit 1
}

if [ "$ACTION" = print ]; then
  # stdout is only JSON, built by json.dumps so any path is quoted correctly; the
  # explanation goes to stderr.
  echo "Merge these entries into the \"hooks\" object of $SETTINGS:" >&2
  python3 -I "$HERE/hook-settings.py" snippet "$HOOK_DIR"
  echo "The hooks read GOVERNANCE_API_KEY from $REPO_ENV (the .env install.sh writes); set BPM_ENV_FILE to use another file." >&2
  exit 0
fi

echo "Claude Code settings: $SETTINGS"
python3 -I "$HERE/hook-settings.py" "$ACTION" "$SETTINGS" "$HOOK_DIR"
if [ "$ACTION" = install ]; then
  echo "The hooks read GOVERNANCE_API_KEY from $REPO_ENV (set BPM_ENV_FILE to use another file)."
  echo "They take effect in Claude Code sessions started from now on."
fi
