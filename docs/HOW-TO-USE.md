# How To Use — bulletproof-memory

Once the stack is running (see the [Install Guide](INSTALL.md)), this guide shows you how
to actually *use* the memory system day to day: connecting a client, storing and recalling
memories, browsing the dashboard, and the handful of tools you'll reach for most.

---

## The mental model

Memory is **tiered** and **semantic**:

- You **store** a memory (a fact, a decision, a preference, some context). It's embedded
  into a vector and placed in a tier.
- You **recall** by *meaning*, not exact keywords — "what did we decide about auth?" finds
  the relevant memory even if it never used the word "auth".
- Tiers move automatically: hot (recent/active) → warm → long-term, with a Postgres
  **cold** tier for full-text fallback. Scheduled workflows handle consolidation, decay,
  and promotion so you don't manage tiers by hand.

The MCP server exposes **81 tools**, but 90% of use is two of them: `memory_store` and
`memory_recall`.

---

## Connecting an MCP client

**Claude Code, with the turnkey stack running (nothing to build).** From the checkout, after
`./install.sh`:

```bash
claude mcp add --scope user bulletproof-memory -- "$PWD/integrations/claude-code/mcp-stdio.sh"
claude mcp list
```

Claude Code starts a copy of the server inside the running `mcp-server` container over stdio,
with the container's settings, scoped to the project directory Claude Code runs in;
`claude mcp list` shows `bulletproof-memory: … - ✓ Connected`.
See the [README](../README.md#claude-code-connect-to-the-running-stack-nothing-to-build).

**Any other [MCP](https://modelcontextprotocol.io) client, or a server built from source.**
Point the client at the built server (`cd packages/mcp-server && npm ci && npm run build`) and
your running backends:

```json
{
  "mcpServers": {
    "bulletproof-memory": {
      "command": "node",
      "args": ["/absolute/path/to/bulletproof-memory/packages/mcp-server/dist/index.js"],
      "env": {
        "QDRANT_URL": "http://localhost:6333",
        "QDRANT_API_KEY": "<QDRANT_API_KEY from .env>",
        "OLLAMA_URL": "http://localhost:11434",
        "BPM_ACCESS_DEFAULT": "agent"
      }
    }
  }
}
```

`agent` lets the assistant read and write; `admin` gives it every grant, erasure and bulk edits
included ([Per-principal access](ADMINISTRATOR.md#per-principal-access)).

The key under `mcpServers` is the registration name, and Claude Code names each tool after it
(`mcp__<name>__memory_recall`). The Bulletproof suite accepts two names: `bulletproof-memory`, as
above, and `claude-memory`, which older installs use. The conductor-kernel and conductor-dev agents
list each memory tool under both prefixes, and the governance plugin's memory guards match both, so
either registration works (in the releases after conductor-kernel 0.2.10, conductor-dev 1.2.10 and
governance 0.3.15; those releases and earlier recognise `claude-memory` only). Under any other name
those agents cannot call the tools and those guards do not see them.

Restart the client; the memory tools appear. (If you ran the turnkey stack, the server is
also running in Docker — this config runs a second, client-attached stdio instance
sharing the same Qdrant/Ollama. That's expected and fine.)

### Claude Code hooks (optional)

Automatic prompt-time recall and project-memory loading in Claude Code are on by default:
`./install.sh` registers the bundled hooks in your Claude Code
user settings (`~/.claude/settings.json`, or `$CLAUDE_CONFIG_DIR/settings.json`) when Claude
Code is installed, after backing the file up. Set `BPM_CLAUDE_HOOKS=0` to skip it. To register
them yourself (for example after installing Claude Code later), or to remove them:

```bash
bash integrations/claude-code/install-hooks.sh               # add (idempotent)
bash integrations/claude-code/install-hooks.sh --uninstall   # remove
bash integrations/claude-code/install-hooks.sh --print       # only print the snippet
```

See [`integrations/claude-code/README.md`](../integrations/claude-code/README.md) for what
each hook does.

An opt-in session pipeline is not registered by `install.sh`: at session end it stores a
short summary of the session through the governance bridge and saves where the session left
off, and at the next session start it shows that. It uses the `claude` CLI (your Claude Code
login) when it is installed and degrades without it. See
[Session pipeline](../integrations/claude-code/README.md#session-pipeline-opt-in) for the
settings snippet and options.

---

## The two tools you need first

### Store a memory

```
memory_store(
  content: "The team decided to standardize on Apache-2.0 for all public repos.",
  type: "decision",
  tags: ["licensing", "oss"],
  project: "bulletproof"
)
```

`type` is one of `preference`, `fact`, `context` or `decision` (default `fact`); any other
value is rejected. `project` scopes the memory so recall can filter to one project.

### Recall a memory

```
memory_recall(
  query: "what license did we pick for open source?",
  limit: 5,
  project: "bulletproof"     // optional filter
)
```

Recall searches the vector tiers and the Postgres cold tier in parallel, and **promotes**
any cold hit back to a warm tier so it's fast next time. Results come back ranked with
scores. Memories that `memory_prune` moved to the Qdrant `memories_cold` collection are not
searched, so they are not recallable. The scheduled active pruning only copies memories
there, so its originals stay recallable.

---

## Everyday tasks

| I want to… | Tool | Notes |
|------------|------|-------|
| Save something to remember | `memory_store` | The everyday write. |
| Find something by meaning | `memory_recall` | The everyday read. |
| Keep a memory from being deleted | `pin_memory` | Sets `pinned=true` on every copy of the id (hot, warm, cold, long-term and short-term collections); copies made later carry the flag, and `pinned: false` clears it on every copy. No automatic path deletes a pinned memory: the TTL sweep, exact dedup, the 6-hourly compaction, cold-tier expiry in `memory-tier-transfer` (which skips an id pinned in any tier), `memory_prune`, `memory_organize` prune and merge, `memory_recall` expiry and the `hippocampal_consolidation` cycle skip it, and `hippocampal_consolidation` `tier_transfer` refuses to move it. The scheduled active pruning and hippocampal consolidation only copy, and the copy keeps the pin; when `memory-tier-transfer` writes a warm copy back over the long-term one it keeps the long-term pin, and a `claude-memory-gateway` store that names an existing id keeps that point's pin. Erasure overrides a pin: `memory_forget` and `data_sovereignty` `cascading_delete` delete every copy in the memory collections, the id in every memory collection plus every copy made under another id that names it as its source, and rewrite the summaries built from it without its section (or delete them); both include the rows of the Postgres cold tier; neither touches Memgraph or `memory_links`, and in the audit log an earlier audit entry keeps its record (ids, collection, time, fingerprints) but loses the erased memory's text: an entry that names the memory's id (in any id field at any depth, or quoted in free text) loses the text of the object that names it, and any string in it equal to one of the memory's tags; and in every entry, named or not, a string at any depth (in lists too) is hashed when it holds any 12 consecutive characters of the memory's text (every string in the memory except what the program wrote itself (`packages/mcp-server/docs/MCP-TOOLS.md` lists it, and the one kind of value that stays in an entry and is named instead: a UUID under an id key) and the listed metadata keys: ids (`id`, `*_id`, `*_ids`, the copy and derived link fields, `deleted` and `flagged_descendants`), times (`timestamp`, `time`, `*_at`, `*_date`), `*_sha256`, `collection`, `*_collection`, `project`, `type`, `memory_type`, `tier`, `sensitivity`, `provenance_status`, `temporal_class`, `sector`, `status`, `conflict_status`, `gov_approval_status`, `polarity*`; and its text before a dashboard edit; compared after Unicode NFKC, lower case (full case folding in the dashboard) and whitespace collapsing, with and without quote marks), equals the contradiction detector's first-5-words entity, or holds a content under 12 characters as whole words. The same rule hashes another memory's `conflict_reason` about it and matching queries in `audit.recall_trace` (the Postgres recall-trace sink). Other notes of other memories, and the entry of a dashboard edit of another memory that does not name this one, change only for a clear quote; one that may be a quote, or that quotes what only a text made from several memories (a summary, a merge) said, stays and is named in `may_quote`. Of an edit in the dashboard the audit log keeps a fingerprint of the old wording, not the words. An error in any step, including a log or sink it cannot read whole, makes the erasure incomplete. Not covered: a paraphrase or a model's summary in other words; text under 12 characters (except a short content as whole words); a hyphen-less id inside free text; `pheromone_trails.task_context`; `recall_trace_result.ignore_reason`; text only the deleted memory held, after a failed step (a re-run still strips entries that name or quote the id, but the memory's own text went with the delete); the opt-in Postgres audit mirror; anything outside these stores (MCP-TOOLS.md `memory_forget` lists exactly what is and is not erased). `memory_promote` moves a pinned short-term memory to a new id with the pin. `pin_memory` does not update the Postgres cold tier, which only the manual stage-11 migration fills. Pins set before 1.1.6 may sit on one copy only: run `pin_memory` again for each. A pinned memory past `expires_at` is still returned by `memory_recall`, except when an unpinned expired memory with the same content ranks above it: recall keeps only the higher-ranked copy, so the pinned one is hidden from that recall, not deleted. |
| Delete a wrong/stale memory | `memory_forget` | Two-step: search, then delete with `confirm:true`. Erases every copy in the memory collections, pinned or not: the id in every memory collection, every copy that names it as its source, and its section of any summary (the summary is rewritten, or deleted when it cannot be split). In the audit log an earlier audit entry keeps its record (ids, collection, time, fingerprints) but loses the erased memory's text: an entry that names the memory's id (in any id field at any depth, or quoted in free text) loses the text of the object that names it, and any string in it equal to one of the memory's tags; and in every entry, named or not, a string at any depth (in lists too) is hashed when it holds any 12 consecutive characters of the memory's text (every string in the memory except what the program wrote itself (`packages/mcp-server/docs/MCP-TOOLS.md` lists it, and the one kind of value that stays in an entry and is named instead: a UUID under an id key) and the listed metadata keys: ids (`id`, `*_id`, `*_ids`, the copy and derived link fields, `deleted` and `flagged_descendants`), times (`timestamp`, `time`, `*_at`, `*_date`), `*_sha256`, `collection`, `*_collection`, `project`, `type`, `memory_type`, `tier`, `sensitivity`, `provenance_status`, `temporal_class`, `sector`, `status`, `conflict_status`, `gov_approval_status`, `polarity*`; and its text before a dashboard edit; compared after Unicode NFKC, lower case (full case folding in the dashboard) and whitespace collapsing, with and without quote marks), equals the contradiction detector's first-5-words entity, or holds a content under 12 characters as whole words. The same rule hashes another memory's `conflict_reason` about it and matching queries in `audit.recall_trace` (the Postgres recall-trace sink). Other notes of other memories, and the entry of a dashboard edit of another memory that does not name this one, change only for a clear quote; one that may be a quote, or that quotes what only a text made from several memories (a summary, a merge) said, stays and is named in `may_quote`. Of an edit in the dashboard the audit log keeps a fingerprint of the old wording, not the words. An error in any step, including a log or sink it cannot read whole, makes the erasure incomplete. Not covered: a paraphrase or a model's summary in other words; text under 12 characters (except a short content as whole words); a hyphen-less id inside free text; `pheromone_trails.task_context`; `recall_trace_result.ignore_reason`; text only the deleted memory held, after a failed step (a re-run still strips entries that name or quote the id, but the memory's own text went with the delete); the opt-in Postgres audit mirror; anything outside these stores. Also not erased: the other opt-in Postgres mirrors, Memgraph, `memory_links`. Erasure audit entries keep a keyed fingerprint of the content, not the text. Any id spelling Qdrant accepts works. `data_sovereignty` `cascading_delete` erases the same way and also the memories derived from the id through `memory_links`, in one direction only: `derived_from` and `caused_by` from target (origin) to source (derived), `informed` from source to target. Erasing a derived memory keeps its parent. A link `memory_store` inferred from a similarity score is never followed, nor is a link `bulletproof-memory-memgraph-import` copied from Memgraph (marked `imported_from: "memgraph"` or `inferred_from: "memgraph-import"`): the response lists each such derivation link it did not follow as `imported_links_not_followed` (at most 100, with `imported_links_not_followed_count`); the `derived_from` links consolidation writes are followed, and so are the `derived_from` links `memory_organize` writes and the `derived_from`, `caused_by` and `informed` links `graph_store` writes. |
| Store a rich, multi-step episode | `episode` | Relational episode records (not just flat memories). |
| Link two related memories | `graph_store` / `graph_neighbors` / `graph_traverse` / `graph_path` | Write and read links in the Qdrant `memory_links` collection, the graph recall, `memory_trace` and the dashboard use. Both ends must be existing memory ids. Works in every install, inside the compose `mcp-server` container too. (`graph_query` and `graph_time_travel` are retired and answer an error.) |
| Record a reusable procedure | `procedure` / `trajectory` | For repeatable how-tos mined from successful runs. |
| Check where a memory came from | `memory_provenance` | Provenance + confirmation status. `trace` lists what is downstream of a memory with the edge meanings `cascading_delete` uses: what was derived from it or caused by it (`derived_from`, `caused_by`, target to source) and what it informed (`informed`, source to target), plus on the first hop what it superseded or contradicted. |

The core tools are documented with parameters in the MCP server's
[`docs/MCP-TOOLS.md`](../packages/mcp-server/docs/MCP-TOOLS.md).

---

## Using the dashboard

Open **http://localhost:8092** (log in with `DASHBOARD_USER` / your password). The
dashboard is a read-and-explore UI over the same backends the MCP server writes to:

- **Browse & search** memories across tiers.
- **Visualize** tier distribution and memory-link graphs.
- **Inspect** episodes, session transcripts, and audit events.
- **Monitor** backend health (Qdrant, Postgres, Ollama, Memgraph, n8n `/healthz`) and the
  DRM canary's result table. Per-workflow status is in the n8n UI, not the dashboard.

Nothing you do in an MCP client is hidden from the dashboard — they share Qdrant and
Postgres.

---

## What runs on a schedule

You don't have to trigger maintenance manually. After install, 31 of the 33 n8n workflows run on
schedules (most encoded in the workflow's filename; the other two are webhook-only helpers) inside the n8n container — no host cron,
so it's identical on macOS, Linux, and Windows. Examples:

- **Daily:** contradiction check, exact-dedup, TTL sweep, hippocampal consolidation,
  tier transfer, integrity verify.
- **Weekly:** hot-tier rehydration, re-clustering, active pruning, DRM canary, red-team
  scan, formal-verify sweep.

The full schedule and the purpose of every workflow is documented in
[`docs/operations.md`](operations.md). You can pause or edit any of them in the n8n UI.

---

## A quick end-to-end check

```bash
# 1. In your MCP client, store then recall:
#    memory_store(content:"Ports default to 6333/5432/11434", type:"fact")
#    memory_recall(query:"which ports does the memory stack use")
#
# 2. Confirm it landed in Qdrant:
curl -s -H "api-key: $(grep '^QDRANT_API_KEY=' .env | cut -d= -f2)" \
  http://localhost:6333/collections | python3 -m json.tool

# 3. See it in the dashboard:
open http://localhost:8092    # (macOS; use your browser otherwise)
```

If store→recall round-trips and the memory shows in the dashboard, you're fully wired.

---

Apache-2.0 © 2026 bulletproofsoftware-ai. See [LICENSE](../LICENSE) and [NOTICE](../NOTICE).
