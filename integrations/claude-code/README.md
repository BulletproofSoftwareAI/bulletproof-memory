# Claude Code integration (optional)

The memory system runs fully without Claude Code. If you *do* use
[Claude Code](https://claude.com/claude-code), these hooks add automatic
memory recall and project-memory loading at session start.

## Hooks

- **`hooks/prompt-memory-recall.sh`** — on each user prompt, embeds the prompt
  (via Ollama), searches Qdrant (`claude_memories`, `episodes` and `trajectories`), and injects the
  top matches as context.
- **`hooks/load-project-memory.sh`** — at session start, loads memories scoped to
  the current project.

Both read your Qdrant API key (`QDRANT_API_KEY=...`) from an env file. By default that is
the `.env` that `install.sh` writes at the root of this checkout, so there is nothing to set.
To use another file, point them at it:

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
