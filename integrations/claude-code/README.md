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
./install-hooks.sh --print              # only print the entries as JSON, change nothing
```

It adds one `UserPromptSubmit` entry for `hooks/prompt-memory-recall.sh` and one `SessionStart`
entry for `hooks/load-project-memory.sh`, by absolute path into this checkout (the hooks find
`render-recall.py` and the checkout's `.env` from there, so they are not copied). `bash -p`
(privileged mode) makes the bash that runs the script ignore `BASH_ENV`, `ENV`, `CDPATH` and
exported functions. It protects only that inner bash, not the shell Claude Code runs the command
line in (see Known limits):

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command",
        "command": "bash -p /path/to/bulletproof-memory/integrations/claude-code/hooks/prompt-memory-recall.sh", "timeout": 15 }] }
    ],
    "SessionStart": [
      { "hooks": [{ "type": "command",
        "command": "bash -p /path/to/bulletproof-memory/integrations/claude-code/hooks/load-project-memory.sh", "timeout": 10 }] }
    ]
  }
}
```

The merge ([`hook-settings.py`](hook-settings.py), python3 standard library):
- counts the hook as installed when a command hook in that event runs exactly `bash [-p]
  <script>` (quoted or not) for a path that resolves to this checkout's script, whatever other
  keys it has, in a group that applies to every occurrence of the event (no `matcher`, or `null`,
  `""` or `"*"`). An entry under a narrower matcher such as `"startup"` does not count, since the hook
  would then miss resume, clear and compact. A run through a symlinked checkout path registers
  the physical path, so it is recognised whichever spelling ran it, and a second run changes
  nothing. A command that merely mentions the script (a pipeline, a commented-out entry), or an
  entry without `"type": "command"`, does not count. An entry exactly as the earlier installer
  wrote it (`bash <script>` with our timeout) is upgraded in place to `bash -p`; when a `bash -p`
  entry for the script is already there, the earlier entry is removed instead, so the script is
  never registered twice. "Exactly" compares JSON values with their types, so a hand-written
  `"timeout": 15.0` or `1.5e1` is not ours and is never upgraded or removed;
- `--uninstall` removes only an entry exactly as an installer writes it (`type`, `command` with
  the resolved path, our `timeout`, and no other key), and only from a group without a narrower
  matcher. Your own entry for the script, with another timeout, extra keys such as `async`, or a
  matcher, stays. A group is dropped only when that removal empties it; event arrays and the
  `hooks` object are left in place even when empty;
- leaves every other key and hook as it was (other hooks in the same events stay first);
- holds an exclusive lock (`flock` on the settings file's directory) around read, merge and
  replace, so two installs at once do not lose each other's entries. It waits at most
  `BPM_HOOK_SETTINGS_LOCK_TIMEOUT` seconds for the lock (default 10, also used when the value is
  not a finite positive number), then exits 1;
- copies an existing file to a new `settings.json.bak-<UTC timestamp>` (same mode; created
  exclusively, never through an existing name or symlink) before changing it, then writes a temp
  file and renames it over the original, keeping its mode;
- creates the file if it is missing (mode 600);
- refuses, with exit status 2 and the file untouched, a file that is not valid JSON, has a
  duplicate key, `NaN`/`Infinity` or a number too large for a float, a string that cannot be
  written back as UTF-8 (a lone surrogate), a `hooks` or event value of the wrong shape (`null`
  included), nesting more than 64 levels deep, more than 4 MiB of content (as it is, or once
  re-written as 2-space JSON, which indents every nested value), no owner write permission (a
  deliberately read-only file), or more than one hard link;
- writes through a symlinked `settings.json` on purpose (the usual dotfiles layout): the link is
  kept and its target is updated, with the backup beside the target. A dangling symlink is refused.

`--print` writes only JSON to stdout (built with `json.dumps`, so any path is quoted correctly):
the same entries install would add.

The hooks fail open: with the server unreachable or hung, or `curl`, `jq` or `python3` missing,
they exit 0 with nothing on stderr and never block a prompt or a session start (at most one line
says recall is unavailable). Their HTTP calls are capped so the worst case stays inside the
registered timeouts: about 8 s for the prompt hook (`timeout` 15) and 6 s for the session hook
(`timeout` 10). Every HTTP answer is cut at 1 MiB. Every `python3` they start runs isolated
(`-I`), so a `json.py` or other module in the project directory is never imported. Nothing from
the prompt, no key and no recalled memory text goes on a command line, where any local user's
`ps` could read it: the prompt reaches `jq` and `curl` on stdin, request bodies are sent with
`--data-binary @-`, keys go in a header file (`-H @<(...)`), and the recalled one-liners reach
`render-recall.py` through its environment. `curl` runs with `-q` (no `~/.curlrc`) and
`--noproxy '*'`: the endpoints are local by design, and a proxy from `http_proxy`, `HTTPS_PROXY`
or `ALL_PROXY` would otherwise receive the key and the prompt. The prompt
hook reads Claude Code's `prompt` input field (and the older `message.content`).
`packages/mcp-server/tests/claude-code-install-hooks.test.ts` covers the installer and this
behaviour in CI.

Known limits:
- The settings file is re-serialised by Python's `json`, so number spellings change (`1e2`
  becomes `100.0`, `1.00000000000000001` becomes `1.0`); values of other keys are otherwise
  unchanged.
- Only an absolute `bash <path>` spelling is recognised as the existing hook. A hand-written
  `bash ~/...` entry, or one without `bash`, is not, so install adds a second entry next to it.
- A memory server that accepts connections but never answers adds up to about 4 s to every
  prompt (about 6 s with `QDRANT_API_KEY` set) and about 6 s to every session start, inside the
  registered timeouts. A refused connection costs well under a second.
- `--uninstall` cannot tell an entry you pasted by hand that is byte-identical to the
  installer's from one the installer wrote; it removes it.
- The atomic replace writes a new file, so ACLs and extended attributes on `settings.json` are
  not carried over (its mode is).
- `bash -p` covers only the bash that runs the hook script. Claude Code runs the registered
  command line in its own shell first, and that shell still reads `BASH_ENV` and exported
  functions from the environment, so a project's environment can still affect it.
- Claude Code writes `settings.json` without taking the installer's lock, so a settings change
  it makes during the install's read-merge-replace window can be lost. Install (or uninstall)
  while no Claude Code session is running.
- The hooks never use a proxy (`--noproxy '*'`). A memory server configured at a remote URL
  that is reachable only through a proxy is not supported.
- The hooks take `BPM_GOVERNANCE_URL`, `OLLAMA_URL`, `QDRANT_URL`, `BPM_ENV_FILE` and the keys
  from their environment, so a project whose settings set those variables can point them (and
  the key) elsewhere. A project trusted to set environment variables can register its own hooks
  anyway.
