#!/usr/bin/env bash
# Print the ~/.claude/settings.json hook snippet with absolute paths resolved.
set -euo pipefail
HOOK_DIR="$(cd "$(dirname "$0")/hooks" && pwd)"
REPO_ENV="$(cd "$(dirname "$0")/../.." && pwd)/.env"
cat <<JSON
Add this to the "hooks" section of ~/.claude/settings.json:

  "UserPromptSubmit": [
    { "hooks": [{ "type": "command",
      "command": "bash $HOOK_DIR/prompt-memory-recall.sh" }] }
  ],
  "SessionStart": [
    { "hooks": [{ "type": "command",
      "command": "bash $HOOK_DIR/load-project-memory.sh" }] }
  ]

The hooks read GOVERNANCE_API_KEY from $REPO_ENV (the .env install.sh
writes). To use another file, set BPM_ENV_FILE to its path.
JSON
