# Claude Code integration (optional)

The memory system runs fully without Claude Code. If you *do* use
[Claude Code](https://claude.com/claude-code), these hooks add automatic
memory recall and project-memory loading at session start. They are on by default:
`install.sh` registers them when Claude Code is installed (see [Install](#install)).

## MCP server (no build)

[`mcp-stdio.sh`](mcp-stdio.sh) connects Claude Code to the memory server in the running stack:

```bash
claude mcp add --scope user bulletproof-memory -- "/path/to/bulletproof-memory/integrations/claude-code/mcp-stdio.sh"
```

It starts a stdio copy of the server inside the `mcp-server` container and scopes memories to
the directory Claude Code runs in (set `CLAUDE_PROJECT` to override). See the
[root README](../../README.md#claude-code-connect-to-the-running-stack-nothing-to-build).

## Hooks

- **`hooks/prompt-memory-recall.sh`** — on each user prompt, recalls the memories relevant
  to it and injects them as context.
- **`hooks/load-project-memory.sh`** — at session start, loads memories scoped to
  the current project.

Both call the server's `memory_recall` through the governance HTTP bridge
(`POST /tools/call` on `BPM_GOVERNANCE_URL`, default `http://127.0.0.1:5681`). They never read
`claude_memories` from Qdrant directly, so the server's controls apply:
- superseded and quarantined memories are dropped;
- credentials are masked;
- each memory is labelled `use: "instruction"` (operator-confirmed) or `"evidence"`.

`hooks/render-recall.py` wraps the result in a per-call nonce fence marked as untrusted data,
listing the two kinds separately.

If the bridge does not answer, or the key is missing, the hooks inject no memories and say so in
one line. The prompt hook also adds one-line pointers to a related past episode and trajectory.
It reads those from Qdrant, and only when `QDRANT_API_KEY` is set; they are shown inside the same
fence. Run `tests/test-hooks.sh` to check a hook change.

Both read `GOVERNANCE_API_KEY` (and optionally `GOVERNANCE_HTTP_PORT` and `QDRANT_API_KEY`) from an
env file. By default that is the `.env` that `install.sh` writes at the root of this checkout, so
there is nothing to set. To use another file, point them at it:

```bash
export BPM_ENV_FILE=/path/to/your.env   # unset: <checkout>/.env, else ~/.bulletproof-memory/.env
```

## Install

`./install.sh` at the checkout root registers both hooks for you when Claude Code is on the
machine (a `claude` command on `PATH`, or an existing `~/.claude` / `$CLAUDE_CONFIG_DIR`).
Set `BPM_CLAUDE_HOOKS=0` to skip that step. To register them yourself, or again after moving
the checkout:

```bash
./install-hooks.sh                      # ~/.claude/settings.json, or $CLAUDE_CONFIG_DIR/settings.json
./install-hooks.sh --settings <file>    # another settings file
./install-hooks.sh --uninstall          # remove the two entries
./install-hooks.sh --print              # only print the snippet, change nothing
```

It adds one `UserPromptSubmit` entry for `hooks/prompt-memory-recall.sh` and one `SessionStart`
entry for `hooks/load-project-memory.sh`, by absolute path into this checkout (the hooks find
`render-recall.py` and the checkout's `.env` from there, so they are not copied):

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command",
        "command": "bash /path/to/bulletproof-memory/integrations/claude-code/hooks/prompt-memory-recall.sh" }] }
    ],
    "SessionStart": [
      { "hooks": [{ "type": "command",
        "command": "bash /path/to/bulletproof-memory/integrations/claude-code/hooks/load-project-memory.sh" }] }
    ]
  }
}
```

The merge ([`hook-settings.py`](hook-settings.py), python3 standard library):
- is idempotent: an entry whose command names the script's absolute path counts as installed,
  so a second run changes nothing;
- leaves every other key and hook as it was (other hooks in the same events stay first);
- copies an existing file to `settings.json.bak-<UTC timestamp>` (same mode) before changing it,
  then writes a temp file and renames it over the original, keeping its mode;
- creates the file if it is missing (mode 600);
- refuses a file that is not valid JSON (or has a duplicate key, or a `hooks` value of the wrong
  shape) with exit status 2 and leaves it untouched.

The hooks fail open: with the server unreachable, or `curl`, `jq` or `python3` missing, they
exit 0 with nothing on stderr and never block a prompt or a session start (at most one line says
recall is unavailable). `packages/mcp-server/tests/claude-code-install-hooks.test.ts` covers the
installer and this behaviour in CI.
