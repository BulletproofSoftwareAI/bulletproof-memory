# Contracts

## `mcp-tools-v<N>.json`: the memory MCP surface

Agents, hooks and plugins call memory tools by name. Claude Code names an MCP tool
`mcp__<server>__<tool>`, so a consumer that grants `mcp__bulletproof-memory__memory_recall`
depends on two things this repository controls: the server name and the tool name. This
manifest publishes both, so a consumer can test its references instead of trusting them.

| Field | Meaning |
|---|---|
| `contract` | Always `bulletproof-memory/mcp-tools`. |
| `version` | `<major>.<minor>.0`. The major is also in the file name. |
| `server` | The MCP `serverInfo.name` the server advertises (`src/server-info.ts`). |
| `tools[].name` | Every tool `tools/list` returns, sorted by name. |
| `tools[].input_schema_sha256` | SHA-256 of that tool's `inputSchema`, canonicalised as `input_schema_hash` describes. |

The file is generated, never edited by hand.
`packages/mcp-server/scripts/mcp-tools-manifest.ts` imports the server, connects an MCP client
over an in-memory transport and reads `tools/list`, so the manifest is the real registry. No
backend is needed. Every environment variable is cleared first, so the manifest describes
the surface of a default install. A setting can still change what a deployment advertises:
`BPM_MAX_MEMORY_CHARS`, for example, sets `memory_store.content`'s maximum length.

**Optional tools are not in the manifest.** `team_search`, `team_share` and `team_forget` exist only on a server
with `BPM_TEAM_SERVER_URL` and `BPM_TEAM_SERVER_KEY` set (docs/PRIVATE-MEMORY.md). A default install has none of them, so
a consumer must not count on them; adding or changing one does not change the version. `tests/team-client.test.ts` pins
their names and that they are missing without the settings.

```sh
cd packages/mcp-server
npm run contract:check                         # exit 1 if the registry and the manifest differ
npm run contract:write                         # regenerate after changing a tool
npm run contract:write -- --bump minor|major   # when the rule below needs a choice
```

CI runs `npm run contract:check -- --base-ref HEAD^1` in the `mcp-server` job. That fails when:

- the manifest differs from the registry;
- the file is not in the generated form;
- the version change against the base commit is smaller than the rule below requires;
- an older manifest file was edited or deleted;
- one change adds more than one major file.

CI can see that an input schema changed, but not whether old calls still validate. It
therefore accepts a minor bump for any schema change. Choosing major for a breaking change
is the author's call, and the reviewer checks it.

`tests/mcp-tools-manifest.test.ts` runs the same comparison in `npm run test:ci`.

### Versioning rule

| Change | Bump | Where |
|---|---|---|
| A tool is **removed** | major | a new file `mcp-tools-v<N+1>.json` at `<N+1>.0.0` |
| A tool is **renamed** (a removal plus an addition) | major | new file |
| The **server name** changes | major | new file |
| An input schema change can reject a call that used to be accepted: an argument removed or renamed, a new required argument, a narrower type or enum | major | new file |
| A tool is **added** | minor | same file, `<N>.<m+1>.0` |
| Any other input schema change: a new optional argument, a wider type, a changed description | minor | same file |
| Nothing in `server` or `tools` changes | none | the version must not change |

`contract:write` applies the rule. An addition bumps the minor version by itself. A
removal, a rename or a server rename is refused until you pass `--bump major`. A changed
schema hash is refused until you pass `--bump minor` or `--bump major`, because only the
author can tell whether old calls still validate.

The minor version must rise by at least one. Two additions on one branch, each followed by a
plain `contract:write`, end at `<N>.<m+2>.0`, and that is accepted. A major bump must be
exactly `<N+1>.0.0`. On a branch with more than one change, plan the bump from the base
branch:

```sh
npm run contract:write -- --base-ref origin/main [--bump minor|major]
```

That writes exactly one bump above the base. It fails, naming the file to delete, if an
earlier run on the branch left another new manifest file behind.

A major bump leaves the previous file in place, unchanged. Consumers that pinned
`mcp-tools-v1.json` keep a valid pin. They see the break when they re-vendor the newest
file and their own reference test fails. The check always compares the registry with the
highest-numbered file.

### For consumers

1. Vendor the file and pin its SHA-256.
2. Extract every `mcp__<server>__<tool>` reference in your repository.
3. Assert that each one names a tool in the vendored manifest.

A server alias such as the legacy `claude-memory` registration name counts as the same
server.

To pick up a new version, copy the file from a `bulletproof-memory` commit and update the
pin in the same commit. Then let the reference test show what changed.
