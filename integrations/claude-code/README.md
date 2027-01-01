# Claude Code integration (optional)

The memory system runs fully without Claude Code. If you *do* use
[Claude Code](https://claude.com/claude-code), these hooks add automatic
memory recall and project-memory loading at session start. They are on by default:
`install.sh` registers them when Claude Code is installed (see [Install](#install)).
An opt-in [session pipeline](#session-pipeline-opt-in) adds capture at session end and a
warm start in the next session; nothing registers it for you.

## MCP server (no build)

[`mcp-stdio.sh`](mcp-stdio.sh) connects Claude Code to the memory server in the running stack:

```bash
claude mcp add --scope user bulletproof-memory -- "/path/to/bulletproof-memory/integrations/claude-code/mcp-stdio.sh"
```

It starts a stdio copy of the server inside the `mcp-server` container and scopes memories to
the directory Claude Code runs in (set `CLAUDE_PROJECT` to override). See the
[root README](../../README.md#claude-code-connect-to-the-running-stack-nothing-to-build).

What the session may do is the container's `BPM_ACCESS_DEFAULT`, from the stack's `.env`: `agent`
(the default since 4.0.0) is `read` and `write`; `admin` is every grant, which `memory_forget` and the
bulk edits need. See [Per-principal access](../../docs/ADMINISTRATOR.md#per-principal-access).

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
It reads those from Qdrant, and only when `QDRANT_API_KEY` is set and the server says that
[team mode](../../docs/TEAM-MEMORY.md) is off; they are shown inside the same fence. Run `tests/test-hooks.sh` to check a hook change.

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

## Session pipeline (opt-in)

Two more hooks carry a session's outcome into memory and into the next session:

- **`hooks/session-end.sh`** (`SessionEnd`) — hands the hook input to a detached worker
  (`hooks/session-pipeline.py`, its own process session) and returns at once, so session end
  never waits for it. The worker reads the transcript Claude Code names in `transcript_path` and
  builds a digest: the user's messages, the assistant's text and the *names* of the tools it
  called (never tool input or output, never subagent turns). The digest is masked with a Python
  copy of the server's masker (`packages/mcp-server/src/past-sessions/mask.ts`: keys, tokens,
  passwords, connection strings, e-mail addresses, phone and card numbers become `[CATEGORY]`;
  the tests hold it to the same corpus). Sessions with fewer than `BPM_SESSION_MIN_REPLIES`
  assistant replies (default 3) are skipped. Then it:
  - **summarises**: one `claude -p` call returns a short summary plus where the session left
    off (what it was doing, what is pending, open questions);
  - **stores** the summary with `memory_store` through the governance bridge (`POST /tools/call`,
    the same `GOVERNANCE_API_KEY` and `BPM_GOVERNANCE_URL` as the recall hooks): `type: "context"`,
    the session's project, tags `["session-summary", <project>]`, `provenance_status:
    "generated"` (evidence, never instruction-grade). The server's write screen applies;
  - **snapshots** where the session left off to a local file (mode 600) for the next session;
  - **remembers**, only with `BPM_SESSION_REMEMBER=1`: a second, headless `claude -p` gets the
    digest and reconciles it with memory (recall before every store, one topic per memory,
    `supersedes` for what the session proved wrong, `source: "session-remember-auto"`).
- **`hooks/session-warm-start.sh`** (`SessionStart`) — prints the project's latest snapshot
  inside the same nonce fence `render-recall.py` uses, marked as untrusted data. It prints
  nothing when there is no snapshot, when it is older than `BPM_WARM_START_MAX_AGE_DAYS`
  (default 7), or when it came from the session being resumed. It reads one local file and
  makes no network call.

**`claude -p` only, and optional.** Every model call runs the `claude` CLI, so it uses the
Claude Code login you already have; the pipeline never calls a model API itself and needs no API
key. The prompt goes on stdin, not the command line. The child gets `--tools ""` (no built-in
tools), `--strict-mcp-config`, `--no-session-persistence` and `--disable-slash-commands`, and
`BPM_SESSION_PIPELINE_CHILD=1` in its environment: both session hooks exit at once when that is
set, so the child's own `SessionEnd` cannot start another pass. Without `claude` on `PATH` (or
with `BPM_SESSION_LLM=0`), nothing is summarised or stored and no remember pass runs; the snapshot
then holds the session's last request (masked), and the log says `claude=unavailable`.

**The remember pass holds two tools.** Its child sees exactly one MCP server: the memory
server's entry from `BPM_SESSION_MCP_CONFIG` (a JSON file with `mcpServers`, for example a copy of
the entry `claude mcp add` wrote), or, unset, `mcp-stdio.sh` in this checkout, written to a
per-run file (mode 600, deleted when the child exits). `--allowedTools` does not hide an MCP
server's other tools, so the worker first asks the server for its tool list (`tools/list` over
stdio) and denies every tool except `memory_recall` and `memory_store` by name. When the list
cannot be read, or lacks either tool, nothing is dispatched (fail closed). The child runs with
`CLAUDE_PROJECT` set to the session's project, so its recall and stores are scoped there.

In [team mode](../../docs/TEAM-MEMORY.md) the pass runs only when the person is named: `BPM_PERSON` in the
environment of the hook, or in the `env` of the server's entry. Otherwise the memory server it
starts could store under the shared container's person. Without one, the worker asks that
server itself whether team mode is off (with a `memory_share` call for an id that does not exist; a server
without that tool is older than team mode). When it is on, or the server does not say, the log has
`remember=person-unknown` and nothing is dispatched. The bridge is not needed for this. `BPM_PERSON` in the env file does not count.

To register them, add these entries to the `hooks` object of your Claude Code `settings.json`
next to the ones above (`install-hooks.sh` does not add or remove them):

```json
{
  "hooks": {
    "SessionEnd": [
      { "hooks": [{ "type": "command",
        "command": "bash -p /path/to/bulletproof-memory/integrations/claude-code/hooks/session-end.sh", "timeout": 10 }] }
    ],
    "SessionStart": [
      { "hooks": [{ "type": "command",
        "command": "bash -p /path/to/bulletproof-memory/integrations/claude-code/hooks/session-warm-start.sh", "timeout": 10 }] }
    ]
  }
}
```

Settings (environment variables; the key and bridge address come from the same env file as the
recall hooks):

| Variable | Default | Effect |
|---|---|---|
| `BPM_SESSION_SUMMARY` | `1` | Store a session summary (needs `claude`) |
| `BPM_SESSION_SNAPSHOT` | `1` | Write the snapshot, and print it at the next start |
| `BPM_SESSION_REMEMBER` | `0` | Run the remember pass (needs `claude` and the MCP server) |
| `BPM_SESSION_LLM` | `1` | `0`: never run `claude` |
| `BPM_SESSION_CLAUDE_BIN` | `claude` | The CLI to run (a name on `PATH` or a path) |
| `BPM_SESSION_MODEL` | unset | Passed as `--model`; unset uses the CLI's default |
| `BPM_SESSION_LLM_TIMEOUT` | `180` | Seconds before the summary call is killed |
| `BPM_SESSION_REMEMBER_TIMEOUT` | `900` | Seconds before the remember pass is killed |
| `BPM_SESSION_MCP_CONFIG` | unset | MCP config holding the memory server; unset: `mcp-stdio.sh` |
| `BPM_SESSION_MCP_SERVER` | `bulletproof-memory` | That server's name (tools become `mcp__<name>__…`) |
| `BPM_SESSION_MCP_TIMEOUT` | `20` | Seconds to wait for the server's tool list |
| `BPM_SESSION_MIN_REPLIES` | `3` | Shorter sessions are skipped |
| `BPM_SESSION_MAX_DIGEST_CHARS` | `60000` | Digest cap; both ends are kept |
| `BPM_SESSION_MAX_TRANSCRIPT_BYTES` | `16777216` | Past this, only the end of the transcript is read |
| `BPM_WARM_START_MAX_AGE_DAYS` | `7` | Older snapshots are not shown |
| `BPM_SESSION_RETENTION_DAYS` | `30` | One-pass markers older than this are removed |
| `BPM_SESSION_STATE_DIR` | `$XDG_STATE_HOME/bulletproof-memory/session-pipeline` (else `~/.local/state/…`) | Snapshots, markers, log |

The state directory (mode 700) holds `snapshots/<project>-<hash>.json` (the latest per project),
`done/` (one empty marker per session id, so a session is processed once) and
`session-pipeline.log`: one line per step with outcomes and counts (`summary=ok`,
`remember=tools-unknown`), never session text or keys, except the remember child's last line,
masked and cut at 300 characters. `packages/mcp-server/tests/claude-code-session-pipeline.test.ts`
covers both hooks in CI with a fake `claude`, bridge and MCP server.

Known limits:
- The snapshot is a local file, not a memory: it stays on the machine that ran the session.
- Masking is pattern-based. A secret in a shape the masker does not know reaches the summary
  call and the snapshot; the server's write screen masks credentials again before storing.
- The child `claude -p` still loads your user settings, so your other hooks run in it (the
  recall hooks add context to its prompt). Only the two session hooks know to skip it.
- The default remember config runs `mcp-stdio.sh`, which needs the compose stack running.
- Verbatim transcripts are not copied anywhere: the past-session tools read Claude Code's own
  session files (`docker-compose.sessions.yml`).
