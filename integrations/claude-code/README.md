# Claude Code integration (optional)

The memory system runs fully without Claude Code. If you *do* use
[Claude Code](https://claude.com/claude-code), these hooks add automatic
memory recall and project-memory loading at session start.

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

Wire them into `~/.claude/settings.json` as hooks. Example:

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

Run `./install-hooks.sh` to print the exact snippet with absolute paths filled in.
