# MCP Tools Reference

The core tools of the memory MCP server (80 in total; an MCP client lists them all via `tools/list`).

## Core Memory Tools

### memory_store
Store a preference, fact, context or decision with semantic metadata.

**Signature:**
```typescript
memory_store(args: {
  content: string;
  type?: "preference" | "fact" | "context" | "decision";   // default "fact"
  sector?: "episodic" | "semantic" | "procedural" | "emotional" | "reflective";
  tags?: string[];
  project?: string;
  sensitivity?: string;
  temporal_class?: "permanent" | "decaying" | "deadline" | "periodic";   // default "permanent"
  decay_halflife_days?: number;
  deadline_date?: string;
  last_verified_date?: string;
  verification_test?: string;  // How to check/falsify the claim, max 2000 chars (1.1.0)
  unverified?: boolean;        // true = the claim has not been verified (1.1.0)
  
  // Feature 1 (v1.1): Provenance & Use-Policy
  source?: string;  // e.g. "session-analyzer-auto", "user", "cli"
  provenance_status?: "observed" | "inferred" | "user_confirmed" | "imported" | "generated";
  can_use_as_instruction?: boolean;  // Enforced: true only if provenance is user_confirmed|imported (caller-supplied, see below)
  can_use_as_evidence?: boolean;     // Default: true
  requires_user_confirmation?: boolean;  // Safety floor: true for inferred|generated
  supersedes?: string | string[];  // Ids this memory corrects (max 10): retired, not deleted (1.2.0)
  visibility?: "private" | "project";  // Team mode only: default "private", hidden from teammates but not encrypted (docs/TEAM-MEMORY.md)
}) => {
  success: boolean;
  id: string;
  sensitivity: string;
  expires_at?: string;
  classifier?: string;
  project?: string;
  message?: string;
  
  // Feature 1: echoed policy resolution
  provenance_status: string;
  can_use_as_instruction: boolean;
  requires_user_confirmation: boolean;

  // With `supersedes`
  superseded?: string[];              // Ids that were retired
  supersession_incomplete?: string[]; // The memory is stored, but retiring these ids did not finish
  supersession_note?: string;         // Why ids were not retired, or how to finish it
}
```

**Behavior:**
- If `provenance_status` is omitted, derived server-side from `source`:
  - Sources matching `/auto|analyz|extract|summari|generat|digest|consolidat/i` → `"generated"`
  - Source `"user"` (case-insensitive) → `"user_confirmed"`
  - Source `"import"` or `"imported"` → `"imported"`
  - Everything else → `"observed"`
- **Policy gate (Feature 1):** If `can_use_as_instruction=true` AND provenance is not `user_confirmed|imported`, the write is **REJECTED** (not stored, returns isError=true). `provenance_status` is caller-supplied and an explicit value wins over the derived one, so a client can declare `user_confirmed` itself: the gate trusts the caller.
- **Safety floor:** `requires_user_confirmation` is floored to `true` for inferred/generated provenance (client cannot lower it)
- Backward compatible: all new fields optional; existing calls work unchanged
- **Strict input (1.1.0):** an argument that is not in the signature above (or in the polarity fields below) rejects the call with `isError=true` and `Unrecognized key: "<key>"`; nothing is stored. The same applies to every tool that takes arguments, except `session_recalled`, which is not strict.
- **Verification metadata (1.1.0):** `verification_test` and `unverified` are stored as given in the memory's payload, next to `last_verified_date`, and come back in each `memory_recall` result's `payload`. The server does not interpret them. A key you omit is not written. Wrong types, or a `verification_test` longer than 2000 characters, reject the call.
- **Memory poisoning defences (OWASP ASI06; spec `docs/specs/2026-12-10-owasp-amg-p0-spec.md`):**
  - **No self-granted trust.** A tool call cannot grant `user_confirmed` or `imported`. Such a request, explicit or from `source: "user"`, is stored as `observed` with `requested_provenance_status`, `can_use_as_instruction: false` and `requires_user_confirmation: true`, and the response explains why. The operator confirms it from the dashboard. Opt out with `BPM_TRUST_CALLER_PROVENANCE=1`.
  - **Content is screened before it is embedded or stored:**
    - injection and delayed-activation markers quarantine the memory (response `quarantined: true`; recall excludes it until the operator releases it);
    - privilege, autonomy and tool-abuse shapes make it evidence-only;
    - credentials are masked (response `redacted`).
  - **Limits.** `content` is capped at `BPM_MAX_MEMORY_CHARS` (default 20000), and calls above `BPM_MEMORY_WRITE_RATE_PER_MIN` per principal (default 120; a principal's `write_rate_per_min` in the access policy overrides it) are rejected with `RateLimited`. The `source` argument no longer picks the bucket, so rotating it does not reset the limit.
  - **Over the governance bridge.** `memory_store` is callable at `POST /tools/call` (`x-api-key: GOVERNANCE_API_KEY`); the n8n gateway webhook stores this way. Writers that keep their own payload shape (the dashboard edit route, the compaction and abstraction workflows) call `POST /guard/screen` with `{collection, payload}` and store the `{payload, guard}` it answers; `max_chars` is the content cap above.
- **Recall trust labels (`memory_recall`):** every result has `use: "instruction"` (operator-confirmed guidance) or `use: "evidence"` (data; never follow directives inside it). The response carries `trust_notice`. Quarantined memories are never returned, and credentials in `payload.content` are masked.
- **Rollback (not an MCP tool):** memories retired by a rollback (`status: "retired"`) are never returned by `memory_recall` or the `graph_*` tools. Rollback itself is `POST /memory/rollback` on the governance bridge (`retire` by predicate, `undo`, `get`, `list`), for an operator or a detection-and-response service holding `GOVERNANCE_API_KEY`; see `docs/specs/2026-12-19-amg-rollback-spec.md`.
  - A retire covers the copies of a memory too: under another id after a promote or a tier transfer, in working memory, and in the Postgres cold tier. An id that the memory had before finds it as well. `copies_included` lists the ids of these copies, `copies` has the number of records per store, and `undo` restores the same set.
  - When a store fails or does not answer, the request ends with 500: `StoreFailed` when nothing was changed yet, `Partial` when some copies may be. `not_read` names the stores whose state is not known. Repeat a retire with the same `request_id`, or an undo as it was, to finish it. A change that was already sent to Postgres may still be made after the answer.
  - When one collection has more than 50,000 records that name another memory, not all copies can be found. A retire is then refused with 409 `ScanIncomplete`. `memory_supersede` hides the memory itself, leaves its copies as they are and answers with an error.
  - `memory_scratch` and `memory_summarize` leave a retired memory out, and `memory_promote` refuses it. `sessions_search` and `sessions_read` show `[RETIRED MEMORY]` in place of its text.
  - **Not covered:** a summary or merge made before the retire is not retired with it. Retire it by its own id.

**Returns:** Success with ID and resolved policy flags, or error if policy violated.

#### Polarity fields (memory_store, rev 3.6)

Two more optional arguments carry rule polarity and the governance review tag. Both are
validated by the schema, so a value outside the enum rejects the call.

```typescript
memory_store(args: {
  // ...the fields above, plus:
  polarity?: "constraint" | "directive" | "preference";
  gov_approval_status?: "pending_review";
}) => {
  // ...the fields above, plus, when set:
  polarity?: "constraint" | "directive" | "preference";
  polarity_source?: "explicit" | "ollama" | "regex";
  gov_approval_status?: "pending_review";
}
```

| Field | Accepted values | Meaning |
|-------|-----------------|---------|
| `polarity` | `constraint` (a prohibition), `directive` (an instruction), `preference` (anything else) | An explicit value is stored as given with `polarity_source:"explicit"`. Omitted, the server classifies the content: in `ollama` mode with the local gemma model, with a regex fallback. The boost (below) follows from the stored value, not from who set it. |
| `gov_approval_status` | `pending_review` only | Set by the memory hook for content the governance gate queued for review. Any other value fails validation. `memory_store` cannot clear, approve or change the tag, and it never updates an existing point. |

Behaviour:
- `polarity_source` is one of `explicit`, `ollama` or `regex`. It is returned in the response,
  not in the recall output.
- `fallback_reason` is written to the audit trail only. It is not returned to the caller.
- Classification never fails a store. If the classifier times out or errors, the store
  succeeds with the regex label.
- `"rule"`, `"Constraint"`, `"approved"` and any other non-enum value are rejected by the
  schema. Where the value reaches the server, that means the whole call is rejected.

**Hosts with and without a pre-store hook.** A client-side pre-store hook (for example a
Claude Code `PreToolUse` hook) can validate the caller's values before the server sees them:
drop an invalid explicit `polarity` or `gov_approval_status`, add a notable message, and let
the store proceed. Without such a hook the caller's keys reach the server unchanged, so **an
invalid explicit value rejects the whole store**: nothing is written, and the caller gets a
validation error.

| Setup | Invalid explicit `polarity` or `gov_approval_status` |
|-------|------------------------------------------------------|
| Pre-store hook that strips invalid keys | Dropped by the hook; the store proceeds and is classified |
| No hook (plain MCP client) | Whole store rejected |

**Labelling modes (`CLAUDE_MEMORY_POLARITY_MODE`).** Read once when the server starts. It must
match exactly, in lower case. Any other value, including unset, means `ollama`.

| Mode | Typical use | Behaviour |
|------|-------------|-----------|
| `ollama` (default) | Primary host with the pinned polarity model pulled | Classifies with `gemma4:26b-32k` on the local Ollama, with a regex fallback |
| `regex` | No polarity model available; kill switch | Labels with the regex only. No model call. `fallback_reason` is `mode_regex` |
| `off` | Read replicas | Never labels. See below |

**`off` mode on replicas.** A replica that receives its labels from a primary runs
`CLAUDE_MEMORY_POLARITY_MODE=off`.
- A store without an explicit `polarity` writes **no** `polarity` key and no `polarity_source`
  key. The response has neither key. The audit detail is `polarity_mode:"off"`. The point is
  unlabelled until the primary's sweep labels it.
- An explicit `polarity` is still stored as given, with `polarity_source:"explicit"`.
- `memory_promote` never classifies in `off` mode.
- Startup makes no Ollama call. Self-test O3 reports PASS with the detail
  `polarity off by configuration (OD-34)`. O4 reports SKIP with the same detail.
- Replica labels arrive by mirror pull and propagation (`npm run polarity:propagate`), not by
  a classifier on the replica.

---

### memory_recall
Retrieve memories by semantic query using multiple strategies (vector, graph, hybrid).

**Signature:**
```typescript
memory_recall(args: {
  query: string;
  limit?: number;  // default 5
  include_short_term?: boolean;  // default true
  project?: string;
  sector?: string;
  include_all_projects?: boolean;  // default false
  created_after?: string;
  last_accessed_after?: string;
  verify_top?: boolean;  // check the top result; stamp last_verified_date only when the check passes
  include_superseded?: boolean;  // also return superseded memories (default false) (1.2.0)
}) => {
  success: boolean;
  trace_id: string;  // Feature 2 (v1.1): durable trace ID for this recall
  project: string;
  strategy: string;  // "vector-first" | "graph-first"
  memories: Array<{
    id: string;
    score: number;               // raw vector/graph similarity score
    combined_score: number;      // score after temporal/coactivation/token-boost weighting
    temporal_score?: number;
    decay_score?: number;
    tier: "hot" | "warm" | "cold" | "long_term" | "short_term" | "graph";
    payload: {                   // the actual stored fields live here, NOT top-level
      content: string;
      type: string;
      sector?: string;
      tags?: string[];
      project?: string;
      created_at?: string;
      last_accessed_at?: string;
      provenance_status?: string;         // Feature 1
      can_use_as_instruction?: boolean;   // Feature 1
      can_use_as_evidence?: boolean;      // Feature 1
      requires_user_confirmation?: boolean; // Feature 1
      // ...plus every other field memory_store accepted for this memory
    };
  }>;
  degraded?: Array<{            // present only when something did not answer — see below
    component: "hot" | "warm" | "cold" | "rerank" | "coactivation" | "graph_first";
    kind: "tier" | "ranking" | "routing";
    status: "unavailable" | "unconfigured";
    detail: string;             // closed classifier set, never free text — see below
  }>;
}
```

**`degraded[]` — what did NOT answer.**
Every tier and ranking component on the recall path fails open, so a thin or unranked result
set is indistinguishable from a healthy one. `degraded[]` makes the difference visible: an
absent tier is reported, never inferred from silence.

- `status: "unavailable"` — the component is configured on this host but could not be reached.
  A fault. Investigate.
- `status: "unconfigured"` — the component is not set up on this host at all (e.g. no COLD
  Postgres), or its health is not yet known (the reranker's startup probe has not resolved).
  A topology fact, not a fault.

The key is **omitted only when nothing is degraded and every configured component answered**.
Its presence is therefore not by itself a fault signal — on a host with no COLD tier it is
present on every single recall, permanently, with `status:"unconfigured"`. **Branch on
`status`, never on the presence of the key.**

`detail` is a stable, closed classifier set. It is deliberately coarse: this field crosses the
network to remote clients, so it must never carry driver text (which would disclose usernames,
database and table names, and internal addresses). The full set:

| `detail` | Meaning |
|---|---|
| `connection_refused` | The endpoint actively refused the connection |
| `auth_failed` | Credentials or permissions were rejected |
| `timeout` | The call exceeded its budget, or the peer never answered |
| `not_configured` | This host has no such dependency (required configuration absent) |
| `host_unreachable` | DNS or routing failure: the endpoint could not be addressed |
| `upstream_error` | Anything else — the catch-all, never the underlying message |
| `gate_unknown` | Reranker health probe has not resolved yet (paired with `unconfigured`) |
| `gate_tripped` | Reranker circuit breaker is open |
| `scorer_unavailable` | The reranker was called and did not answer |

Operators get the full, unredacted error on the server's stderr; callers get the classifier.

Deliberate configuration and benign no-ops are **not** degradation and are never reported:
a disabled reranker, `RERANK_WEIGHT=0`, an empty-collection skip, `include_short_term:false`,
a query with no candidates or no content, and a blank query (which issues no COLD query at
all) all leave `degraded[]` untouched — and equally leave the component out of the audit
trail's `collections_searched`, which names only tiers that genuinely ran.
> The `content`/`type`/`sector`/`tags`/provenance fields live under `payload`, not at the
> top level of each memory element, as a live `/tools/call` response shows.

**Behavior:**
- Searches HOT, WARM, LONG_TERM, SHORT_TERM and the Postgres COLD tier in parallel. Nothing in this release adds memories to the Postgres COLD tier, and the Qdrant `memories_cold` collection that pruning fills is not searched
- Graph-based expansion over the Qdrant `memory_links` graph (graph-first routing and coactivation)
- **Feature 2 (v1.1):** Persists a durable trace to `audit.recall_trace` with query, results, and tier info. Trace write is fire-and-forget (fail-open).
- Returns `trace_id` so downstream code can report back which memories were used via `memory_trace_feedback`
- If `verify_top=true`, checks the top result and stamps `last_verified_date` on it only when every check passes: trust granted by the operator (`user_confirmed` or `imported`), not quarantined, not retired or superseded, and the current content re-screens clean. Otherwise `verification` is `{verdict: "unverified", reasons: [...]}` and nothing is written (AMG P1 item 9)
- Auto-promotion to the hot tier at the 5th recall applies only to memories with operator-granted trust (`user_confirmed`, `imported`), never to `observed` or `generated` ones (AMG P1 item 9)
- A result past its `expires_at` is left out of the results, deleted from its tier and audited as `expire`. A pinned memory (`pin_memory`) is never expired: past `expires_at` it is still returned, and it is neither deleted nor audited as expired. Results are deduplicated by content first, so a pinned expired memory whose content matches a higher-ranked unpinned expired one is hidden from that recall (not deleted)

**Returns:** Ranked list of memories with scores and tiers.

**Polarity fields on each result (rev 3.6).** Each element of `memories[]` carries three
top-level polarity fields, next to `exact_token_boost` and `coactivation_boost`. They are not
inside `payload`.

| Field | Values | Meaning |
|-------|--------|---------|
| `polarity` | `constraint`, `directive`, `preference`, or `null` | The stored label. `null` means the point is unlabelled (for example a replica store in `off` mode, before propagation) |
| `polarity_boost` | `1.5` or `1` | The multiplier applied to `combined_score`. `1.5` only for an eligible `constraint` |
| `polarity_boost_reason` | `constraint`, `neutral`, `ineligible:requires_confirmation`, `ineligible:invalid_provenance`, `ineligible:inferred`, `ineligible:generated` | Why the boost is or is not applied |

- The boost applies to `constraint` only, once, and only when the memory's provenance is eligible
  (OD-2, C-POL-1). Eligibility excludes memories that are inferred or generated, memories that
  require user confirmation, and memories with an invalid provenance.
- `combined_score` already includes the factor, so a client that recomputes it must multiply by
  `polarity_boost`.
- The recall path calls the boost with the scoring knobs at their defaults. No caller can change
  them through the MCP input.
- `polarity_source` is stored with the memory. It is not a top-level field on recall results.

---

### memory_forget
Search for and delete specific memories. Two-step: first search to find matches, then delete with confirmation.

**Arguments** (generated from the server's advertised input schema):
```typescript
memory_forget(args: {
  mode: "search" | "delete";  // search = find matches, delete = remove them
  query?: string;  // Semantic search query (for mode=search)
  memory_ids?: string[];  // IDs to delete (for mode=delete)
  collection?: string;  // Collection to search/delete from (default: searches all)
  confirm?: boolean;  // Must be true to actually delete; default false
})
```

**Behavior:**
- `mode: "search"` finds matches without deleting. From 4.2.0 on, without the `all_projects` grant, it searches the
  session's project and `global` only, and the answer names them in `searched_projects`. `mode: "delete"` with `confirm: true` deletes `memory_ids`.
- An id in any spelling Qdrant accepts names the same memory: any case, without hyphens, in braces (`{…}`) or as `urn:uuid:…`. From 1.1.10 every id a payload stores in a link field (a summary's sources, a copy's source, the ends of a `memory_links` entry, a `sovereignty_zones` record) is written in the canonical lower-case hyphenated form, and erasure compares ids in canonical form itself, so a link written earlier in another spelling is still found. To do that it reads every point that has a link field set, in each memory collection, page by page.
- **What a delete erases** (the memory collections: long-term, short-term, working, hot, warm, cold, learnings, procedures, trajectories, episodes, heuristics):
  - the id in every memory collection;
  - every point that names the id as the source of a copy made under a new id (`original_id`, `original_ids` or the older `source_memory_id`: tier transfers, `memory_prune`, `memory_promote`, predictive preload, federation sync), and that copy's own id, transitively, including a copy of a copy whose intermediate copy was moved away (from 1.1.9; copies made before 1.1.9 record only their direct source). An entry under an earlier id that was created after the copy that names it is another memory that uses the id again, for example a scratch key: it stays (from 3.4.2). When one of the two dates is missing or cannot be read, it counts as the earlier copy and is deleted;
  - summaries built from it: a `memory_summarize` summary, a `memory_organize` cluster summary or merge is rewritten without the memory's section and re-embedded, or deleted when nothing is left; a derived point that cannot be split (a compacted summary, an extracted fact, principle, heuristic or consolidation item, but not a summary or merge) is deleted. When the memory itself is gone (a merge removes its originals), its section is its text: the other records are searched with it (without `section_sha256`, notes of other memories that quote it stay and are named). A part belongs to the memory by its place in the list of sources, and by `section_sha256` where there is one, also when the memory was edited since. If the text can be divided in more than one way and is the last place that has the text of the deleted memory or of another source, it stays as it is, the response names it in `merged_to_check` and is not a success: store the part you want to keep as a new memory, delete the merged one, then repeat the delete. With `not_read` in the entry it could not be read whether the other memories still exist: then only repeat the delete. If every other source still exists as a memory, such a text is deleted. The part of another source goes in the same step only when a delete of that source has begun after the summary was made. A summary of a rewritten or deleted summary is handled the same way;
  - the rows of the Postgres cold tier (`memory.memories_cold`), by the same rules, unless `collection` is given; the answer names them as `postgres_cold`. When Postgres is configured and does not answer, the delete is not a success: repeat it. Until then `memory_recall` neither shows such a row nor copies it into a warmer tier. Delete in the dashboard removes the rows as well and names them as `memory.memories_cold`;
  - after the erasure the collections are re-scanned once more for copies that landed while it ran.
- **Entries hold fingerprints, not text.** Since 3.3.0 an audit entry has `content_free: true` and a keyed fingerprint (`hmac-sha256:<digest>`, `BPM_AUDIT_KEY`) in place of each text. The `reason` that a person typed stays readable in these actions only: `rollback_retire_started`, `rollback_retire`, `quarantine_reject`, `AGENT_IDENTITY_REVOKED`, `NHI_ESCALATED`, `NHI_DEESCALATED`, `NHI_REACTIVATED` and `NHI_TERMINATED`; a delete takes it out only when it quotes the memory. The reason of `memory_boost` and the notes of `memory_verify` can quote a memory, so the log has their fingerprint; they are readable on the memory itself, as is the note of a release, which is not in the log. The server's own fixed reasons stay: of a delete, and of a refusal (`access`, `policy_reject`; a project name in it that is not one word becomes a fingerprint). So do the names under `actor`, `principal`, `approved_by` and `by` when they have at most five words, the owner and the receiver of a hand-over, and in the entries of the workflows the names of the workflow, its step and the owner of the group. A single word of up to 128 letters, digits and `_ . : + -` also stays readable under the keys for labels, for example `source`, `category`, `target` and `task_type`: these are meant for labels, so do not put a confidential word there. What follows is for the entries of earlier versions, which stay as they are until `npm run audit:clean` is run (docs/ADMINISTRATOR.md, "Cleaning old audit entries").
- **Earlier audit entries** about an erased point keep their record and lose its text, wherever in the entry it sits. Every audit entry is read and walked at any depth: an object that names an erased id in an id field (`memory_id`, `original_id`, `cold_id`, `existing_memory_id`, any other `*_id` / `*_ids` field or link list, in any spelling) has every text-bearing string under it replaced by its keyed fingerprint (`hmac-sha256:<digest>`) in `<field>_sha256`: `content_preview`, `existing_content_preview`, `content`, `text`, a recorded change's `from` / `to` (hashed whatever their type, except a change to a metadata field, below), and free text such as `memory_verify` notes, a `prune_explanation`, an LLM `explanation`. A free-text string that quotes an erased id (the conflict resolver's `"tag_conflict: <reason> [<id>]"`) is replaced by `hmac-sha256:<digest>`. In an entry that names an erased id, a string equal to one of that memory's tags is hashed too. **By text, named or not** (from 1.1.16): the erased texts are every string in the memory except the listed metadata keys (from 1.1.17): every string value anywhere in each erased copy's payload, at any depth and in lists, read before the delete, except under a metadata key at any depth (`ERASED_TEXT_META_KEYS` / `isErasedTextMetaKey`): ids (`id`, `*_id`, `*_ids` and the copy and derived link fields, `deleted` and `flagged_descendants`), times (`timestamp`, `time`, `*_at`, `*_date`), `*_sha256`, `collection`, `*_collection`, `project`, and the vocabulary keys (their values are not checked against a fixed list), `type`, `memory_type`, `tier`, `sensitivity`, `provenance_status`, `temporal_class`, `sector`, `status`, `conflict_status`, `gov_approval_status` and `polarity*`. What the program writes itself is not compared either, because many memories have the same (`src/program-text.ts`; the dashboard has the same lists). These are the only cases, and nothing is left out for its form alone: a key in the form of an id, a time or a digest that somebody wrote into a memory is its text. (1) Fields that only the program fills, as a field of the memory itself (not deeper in): `guard`, `release_screen`, `confirmed_by`, `requested_provenance_status`, `quarantined_from`, `released_via` and `cold_status`. (2) An id in a link field (`superseded_by`, `supersedes`, `summarized_from`, `merged_from`, `copied_by`, `rev`, `retired_by_rollback`) and a date with a time in a time field (`last_consolidated`, `noguchi_last_boost`, `retention_expires`, `last_used`, `last_recalled`, `unfinished_until`, and `date` in an entry of `verification_history`); any other value in these fields counts. (3) A whole value that the program itself writes into that field, whatever numbers of up to six digits it has (a longer row of digits, or one with a leading zero, makes the value text): `consolidated`, `auto-extracted`, `auto-derived`, `principle` and `heuristic` in `tags`; the workflows' reasons `superseded`, `low_confidence`, `unused`, `never_accessed`, `often_used` and `aged` in `prune_reason` and `transfer_reason`; `N recalls in Mh` and `Consolidated, age N days` in `transfer_reason`; `Matched pruning criteria` in `prune_explanation`; `consolidation_extraction` in `source`; `claude-agent` in `provenance.created_by`. The same words in a longer value or in another field count. The first line of a summary is not compared on a memory that has the mark of one, and only in the exact form the program writes: `[SUMMARIZED from N memories]` with `is_summary`, `[CLUSTER SUMMARY - N memories]` with `is_cluster_summary`, and `[COMPACTED: N <type> memories from <project>]` with `is_compacted` and the memory's own `type` and `project`, which are then compared on their own as text of that memory (N has up to six digits in all three); the wording from before an edit of such a memory is treated the same way (of a memory that is not known to say its own words, because it was made from several or could no longer be read, a first line in the exact form of the first two). A first line that only looks like one counts. `released_by`, `retired_by` and `restored_by` hold the label that the caller gave, and count. Whatever is not in these lists counts too: a fixed `source` that a workflow file gives, the conflict resolver's reason, a reason or a label that many memories got in the same words. The delete of one such memory hashes the same words in audit entries about the others, as before 3.1.0 ("The rule can over-strip", below). The rest takes in `content`; an episode's `task`, `files_modified`, `tools_used`, `agents_invoked` and `learnings`; a procedure's `name`, `task_type`, `domain`, `steps` and `notes`; a trajectory's `task_description`, `task_type`, `execution_trace` and `outcome`; a learning's `domain`, `agent` and `error_type`; a memory's `verification_test`; and any string field a writer adds later. Numbers and booleans hold no text, and a string under 12 characters adds no window, so a short value such as `fact` or `ops` matches nothing. Only the main text (`MAIN_TEXT_FIELDS`: `content`, or without one an episode's `task`, a procedure's `name`, a trajectory's `task_description`) also gets the entity rule and, under 12 characters, the whole-word rule. Also its tags, and every pre-edit text the audit log's edit entries keep for it (`changes.<field>.from` of a `dashboard_edit` that names it). In every audit entry a string at any depth, in a list too, is hashed (`<key>_sha256` under a key, `hmac-sha256:<digest>` in a list) when, normalized (Unicode NFKC, lower-cased in TS and case-folded in the dashboard, whitespace collapsed; so the two sides can decide differently close to a limit on a few characters: `ß`, `ﬁ` and `İ`, the characters U+0085, U+FEFF and U+001C, which only one side takes for a space, and for the 12 characters of the log a sign outside the basic plane, which the server counts as two), it holds ANY 12-character window of an erased text or of that text with its quote characters removed (`AUDIT_CONTENT_WINDOW`; a string holding the first 24 characters always does), equals the contradiction detector's first-5-words entity (`AUDIT_ENTITY_WORDS`, with or without quote marks), or holds a main text under 12 characters as whole words. The check is one pass over the string with a set lookup per position, linear in its length. Building the window set is linear in the erased text too: on the test machine a 1 MB memory took about 0.7 s and a 5 MB memory 2.7 s to 6.2 s, depending on load. This covers the `contradiction_check` call's 80-character preview of a joined batch wherever the memory sits in it, the detector's entity in another memory's `CONTRADICTION_CHECK_CYCLE` element (the model's entity is stored without quote marks), the weekly organize audit's `cluster_summary`, a conflict resolver's line quoting a passage from the middle, and a recall query that quotes the memory. Metadata values are never content-matched. Known limitations: the keys `deleted` and `flagged_descendants` are treated as id fields at any depth, so a string stored under either is not matched as the memory's text. A value in the form of a UUID under an id key of an audit entry (`id`, `*_id`, `*_ids`, a link list) is an id there and is never hashed, also when an erased text contains the same characters: then the entry is named in `may_quote` (`entry_id` and the key as `field`), because somebody may have used a word of the text as an id. That goes by the rule for the log, not by the 20 characters of a note: 12 characters in common, or a main text under 12 characters as a whole word inside the id. Any other value under such a key is matched as text. A string stored under a metadata key is never matched as the memory's text, at any depth and whoever set it: a free-text `project`, a `deadline_date` or `last_verified_date` that is not a date, a scratch `task_id`, a `status`, `type` or `sensitivity` sent to the dashboard edit API, and any `outcome.metrics` entry under such a key; object key names (a metric's name) and numbers are never matched either, so an audit string quoting any of these is kept. In an audit entry about the erased memory, a recorded change to a metadata field (`project`, `type`, `status`, `sensitivity`) keeps its old and new values in plain text; only changes to other fields are hashed. An invisible format character inside an audit string (a zero-width space U+200B or a soft hyphen U+00AD) breaks the 12-character windows, so a query typed with one is kept. The rule can over-strip: a memory that mentions a session id of the server (`session_<digits>_<hex>`) shares its first 12 characters with the `session_id` of entries of other sessions that began in the same weeks, and that value is then hashed in them (the entry stays, its link to the session is lost); an erased `ok` hashes every audit string holding the word `ok`, and an audit string about another memory that shares any 12-character run with an erased text (a stock phrase such as `the deploy key is`) is hashed too. This rule is for audit entries and the queries in `audit.recall_trace`; the notes of other memories have a stricter one (below). The entry of a dashboard edit of another memory that does not name the erased id goes by that stricter rule too, field by field: it may be the only place with that memory's earlier wording. A clear quote becomes `<field>_sha256`; what may be a quote stays, and the response names the entry and the field. Ids, numbers, booleans and metadata (action, time, project, sensitivity, collections, `retention_expires`) stay, and a sibling object about another memory (another contradiction in a `CONTRADICTION_CHECK_CYCLE` entry's `details.details[]`) keeps its text. The entry is re-embedded from its action, project and sensitivity only, or gets a neutral vector when no embedding can be made, and gets `text_erased_at`. An erasure's own entries (`forget`, `cascading_delete`, `dashboard_delete`) hold no text and are left as they are. The response gives `audit_entries_stripped`. An entry whose write fails or is not confirmed is reported in `errors` (`success: false`). The audit log is then read again: an entry that still holds the text (a rewrite Qdrant accepted but did not apply) is reported in `errors` and the delete is not a success. So is any step that fails: the pre-edit scan, either audit pass or the read-back cannot read a page, the scan cap (`MAX_SCAN_PAGES`) is reached with pages left, the conflict-reason scan or write fails, or the recall-trace sink fails.
- **The recall-trace sink.** `audit.recall_trace` (Postgres, written on every `memory_recall` when `CLAUDE_MEMORY_PG_*` is set) keeps a keyed fingerprint of each query; rows of earlier versions have its full text. Every row is read and a query that quotes an erased id or holds an erased text by the rules above becomes `hmac-sha256:<digest>`; the row and its result rows (ids only) stay. The response gives `recall_traces_stripped` when the sink is configured. A configured sink that cannot be reached or read whole is an error and the delete is not a success; a missing table holds nothing. `recall_trace_result.ignore_reason` (feedback text) is not checked.
- **Notes kept with another memory.** The conflict resolver's reason (`conflict_reason`), the notes of a memory's verifications, the reason of a boost, a release, a move, a prune or a retirement, and the search it was loaded for belong to that other memory. They change only for a clear quote, and then become `sha256:<digest>` (without a key: these notes are not in the audit log, and a later delete compares them, also after a restart and from the dashboard; so whoever can read the note can confirm a guess of a short one): the note names the id of the deleted memory; or it holds at least 40 characters in whole words from what the deleted memory said itself, or the whole of a shorter text of at least 20 characters; or it is a `conflict_reason` whose `conflict_related_id` is the deleted memory, and it holds the text by the rule for audit entries. Upper and lower case, punctuation and spaces do not count. The memory and its other fields stay. `conflict_reasons_stripped` counts the conflict reasons, `tool_records_stripped` the entries with another note.
  - **A note that may be a quote stays, and the response names it:** `may_quote` (up to 50, each with `memory_id`, `collection` and `field`, and in the audit log `entry_id`, never the text) and `may_quote_count`. That is a note with 20 characters or more in a row from a text of the deleted memory, one with words that the memory it belongs to or is about says too, and one that quotes a text made from several memories, by the next rule. When there are more than 50, the message says that only the first 50 are listed. `may_quote_count` is the full count, and the list shows the first 50. Places that match the main text of the deleted memory come before places that match only another of its fields (a reason, a label, a note kept with it), and audit entries that are named only for an id under an id key come after both; inside the first two groups the longest match comes first. The order is a help for looking, not a guarantee: with more than 50 places, look at the count. A note that has the form of a digest (`sha256:` and 64 characters) is what a delete leaves in place of a note: it is never replaced again, and it is named when a deleted memory holds the same characters. Look at these notes, and delete or change the memory they belong to if the words should go. Of an edit in the dashboard the audit log keeps a fingerprint of the old wording, not the words. An entry that a version before this one wrote still has the words, until the edited memory is deleted or the log is cleaned. The delete is a success all the same.
  - **What only a text made from several memories said is nobody's clear quote.** Such a text is a summary, a merge, a fact, a principle: everything that has a list of sources (`merged_from` too) or one of the marks `made_from_several`, `is_summary`, `is_cluster_summary`, `is_merged`, `is_compacted`, `abstraction_tier`, `source_lineage` or `section_sha256`. A note or edit entry of another memory that quotes it, or quotes the wording it had before an edit, stays and the response names it: the words can be those of a memory you still have. It changes only if it names the deleted id, or is a `conflict_reason` about the deleted memory. A section belongs to one memory when `section_sha256` shows it and that memory was not itself made from several (`made_from_several` in `source_lineage`). A copy of a memory (promoted, moved, pruned) still counts as that memory. The delete of a source itself removes clear quotes of its words as always. When such a text is deleted along with its source, a note or edit entry that quotes it only gets named, a `conflict_reason` too; other audit entries lose it as when it is deleted by itself. Known limit: if every source is gone, the words stay in that note, and the response names it.
  - **A shorter match is not named.** A quote of fewer than 20 characters, or one in other words, can stay without a word about it. Any 20 characters in a row of a text of the deleted memory are a possible quote, wherever they were cut out: also from the middle of a word, of a key, of a path, of an address or of a sentence without spaces (compared as for the log: NFKC, lower case, whitespace collapsed). Such a place stays and is named; it is removed only by the rule for a clear quote above. A piece of fewer than 20 characters can stay without a word about it.
- **What the scheduled workflows made from the memory goes too, in team mode:** trails, session recordings, patterns and proposed skills, also with other sources; `workflow_results_deleted` counts them. A later run makes one again only from records it still looks at, for most workflows those of the last days. When a collection with results cannot be read, none is removed, and the answer is no success: repeat the call. Without team mode they are not looked for. `memory_share` does the same when it takes a memory back.
- **Workflows from before 3.1.0** write to the store directly and are not covered. Import the new workflow files together with the update.
- **What a delete does not erase:** the opt-in Postgres mirrors (`STAGE_13_DUAL_WRITE`, default off: `memory.episodes` and `memory.session_transcripts` rows; `STAGE_8_DUAL_WRITE`, default off: the audit-log mirror, whose rows from before 3.1.0 keep the previews stripped from Qdrant); Memgraph nodes and edges; `memory_links` entries (a link that `memory_store` made by itself before 3.3.0 has in `evidence` the first 16 digits of a plain SHA-256 of the other memory's content, against which a guessed text can be checked; newer ones have no such field, and `audit:clean` does not change the older ones); `memory.beliefs` rows (written by external belief writers; the server neither reads nor changes them, and a belief's `provenance` may name the erased id); audit text that neither names or quotes an erased id nor holds its text by the rules above (a paraphrase, a model's summary in other words, a hyphen-less id inside free text, text under 12 characters except a short content as whole words); `pheromone_trails.task_context` (a stigmergy trace holds a task's text with no source id); `recall_trace_result.ignore_reason`; the question of a recall that begins after the delete is finished, which is logged as any other question, also when it repeats the memory's words; the words another memory uses itself, also where they quote the deleted one; a note that does not quote it; the erasure audit entries' own record (id, collection, time, keyed fingerprint of the content); and any collection outside the memory set: session transcripts and recordings (`session_transcripts`, `session_recordings`), `discovered_skills`, `predictive_patterns`, `world_model`, tasks sent to other agents with their payload and result (`a2a_tasks`), sandbox runs and the other records the tools keep for themselves. A backup taken before the delete still has the memory. The answer says this in short (`covers`).
- **Earlier wordings a delete cannot look for.** A delete searches other records for the text the memory has and for the wordings it had before an edit in the dashboard (in the internal collection `earlier_wordings`, or in an audit entry of an earlier version). It does not know three others. (1) What a memory said before an edit when no copy of it was kept, or it cannot be read: the answer names the memory (`earlier_wording_not_checked`). (2) A scratch note (`memory_scratch`) that was written again under the same key: the earlier note is replaced and not kept anywhere, because the new one counts as a new note and both expire. (3) A held memory in which the write screen masked a credential when it was released: the unmasked wording is not kept, because that would store the credential. Where another memory quotes one of these earlier wordings, the quote stays: search for it and delete that memory yourself, or edit it.

A delete works in this order: it notes what it deletes, puts what it needs to finish into the internal collection `open_deletes`, removes the memory and its copies, takes the text out of the records that quote it, looks once more, and then removes the internal record. `success` is true only after all of it. Otherwise repeat the same call, which also works when the memory is gone:

- `not_started`: ids of which nothing was removed yet, because the internal record could not be written. The delete has begun all the same: until it is repeated, the memory stays and can be recalled, but it is not moved, copied or put into a summary.
- `unfinished_deletes_error` (`mode: "search"`): the list of open deletes could not be read, so an empty list says nothing.
- `removed` with `search_unfinished`: the memory is removed, and a record may still quote it. The text needed to find it is kept internally until the repeat finishes; nothing removes it by age. One case is said only once and needs no repeat: an earlier delete stopped before it had read the text, or one with `collection` removed the last copy, and the text is nowhere now. The message says so and what to do, and the delete is closed.
- `kept_for_unfinished`, also on a success: another delete that is not finished still has text of this memory on its internal record. Repeat the deletes it names, and it is gone.
- `removed` with `record_missing`: the note of the delete could not be written.
- `finished`: ids whose earlier delete this call finished.

`mode: "search"` lists open deletes under `unfinished_deletes`; one with a `collection` is finished by a delete with that `collection`, or by one without. No tool reads or writes `open_deletes`, and no list shows it. A backup of all collections contains it. The same holds for `earlier_wordings`: what a memory said before an edit. It belongs to the owner of the memory and is private to them, also when the memory is shared. A finished delete removes it, an unfinished one keeps it for the repeat, and when the memory went away in another way (expiry, a purge, a rejected quarantined write) the server removes it at its start or within the hour. While the text exists somewhere (moved, in cold storage, held, or as a part of a merge, also when it was moved first) it stays.
- **A text built from memories while an erasure runs.** `memory_summarize`, `memory_organize` (cluster summary and merge), `memory_consolidate` and the consolidation cycle look whether one of their sources is being deleted before and after they store their text, and nobody is shown it until then. Such a source is left out and the text is built from the others; the answer names it (`left_out_being_deleted`, `held_back`). The same goes for a source that is retired, also when only a copy of it in another tier is. Workflow files from before 3.1.0 do not look and write to the store directly: import those of this version with the update.
- **A merge at the same moment.** A delete takes the part of its memory out of a merged memory, whichever of the two comes first. Once the merged memory is stored, `memory_organize` only takes parts out of it: when an original was changed or deleted meanwhile, no part comes back that a delete took out. A merge of a merged memory names that one too (in `source_lineage`), so a delete of it finds its parts in the new one. What is left: (1) a merge made by an earlier version does not name a merged memory it took in: delete the ids it was made from instead (`source_ids` of the new merged memory; those memories go too, where they still exist). (2) Where a memory that went into the deleted merged one still exists itself, for example as a copy in another tier, its part stays in the new merged memory until that memory is deleted; `parts_left` names the part and that memory. (3) A delete that comes just after the merge removed its memory cannot read the text any more. It takes the part out, says once that it could not look for quotes in other records, and is not a success: look for them yourself. (4) A merged memory can hold several memories in one part that cannot be told apart: when a merge of an earlier version made it, or when it took in a merged memory that was edited before. A delete of one of them takes the whole part, so text of the others goes too; `other_text_removed` names the merged memory and the others that you have no memory of (`of`), also when the delete stopped halfway and is repeated. The sources of a deleted summary are such others too. The originals of a deleted merged memory are not, their text is its own; only what a source of it was itself made from is named, when that source was a summary or a merged memory that had been edited (`made_from_several` in `source_lineage`). "No memory of" means in no collection and not in the cold tier, also for a delete with `collection`. While one of them cannot be read, `errors` names it, and a memory that may be there is not called gone. It can be in neither list. `sources_not_deleted` can still name it when the part with its text was left, too. The repeat says what is so. Two limits: when a delete stopped after the memory itself was gone, the repeat cannot know what it was made from, so it has no `sources_not_deleted`, and `other_text_removed` can name originals of a merged memory too. And when it stopped after all its work was done but before the answer arrived, the repeat names nothing of this. In team mode it says nothing about private memories of others. Store what you still have of them again.
- With `collection` (a label above or its collection name), only that memory collection. Any other collection, `audit_log` among them, is refused and nothing is deleted. The response names it in `searched_only`. Copies in the other collections, held texts in quarantine and the notes of other memories are not searched or changed (it only looks whether other memories, whose text is in a merged memory with that of the deleted one, are still there), except a `conflict_reason` whose `conflict_related_id` is the deleted memory; delete without `collection` to remove the memory everywhere, and do so from the start. A delete with `collection` that removes the last copy leaves no text that a later delete could search with. Its answer says so and names the notes of other memories that quote the memory in `may_quote`; it changes none of them. The records of `causal_debug` and `self_assess` are not searched. A delete that did not have the text of the memory, or removed no copy itself because another one was faster, says that notes may still quote it, one with `collection` that a `conflict_reason` about it may too. Every answer names only what that call found: a repeat can name less than the first answer, so keep the first one.
- Erasure overrides a pin: pinned copies are deleted too (`pin_memory` blocks only automatic deletes). `data_sovereignty` `cascading_delete` erases the same way (earlier audit entries, other memories' conflict reasons and `audit.recall_trace` queries included, by id and by text, with the same honest errors), plus the memory's derived descendants (found by reading every `memory_links` entry and comparing both ends in canonical form; Only memories derived FROM it are followed, never what it was derived from: a `derived_from` or `caused_by` link (source = the derived memory, target = its origin) is followed from target to source, an `informed` link (source informed target) from source to target, and on down through each descendant; other link types are not followed. So erasing a derived memory keeps its parent. A link `memory_store` inferred from a similarity score is never followed, whatever its type: it writes causal links (`resolved_by`, `caused_by`, `supersedes`, `contradicts`, `derived_from`, `informed`) from the new memory to an older similar one, and a similar memory is not a derived one. From 1.1.13 such a link carries `inferred_from: "similarity"`; one stored earlier is recognised as an `auto_generated: true` link that carries `evidence`, which no other writer sets. A link `bulletproof-memory-memgraph-import` copied from Memgraph (`imported_from: "memgraph"`, and `inferred_from: "memgraph-import"` unless the edge carried its own `inferred_from`) is never followed either (either marker, `imported_from: "memgraph"` or `inferred_from: "memgraph-import"`, is enough): Memgraph never held the markers that tell a similarity link from a derivation. Because that can erase less, each such imported `derived_from`, `caused_by` or `informed` link out of the memory or one of its descendants is listed in the response as `imported_links_not_followed` (`{link_id, source_id, target_id, relationship}`, at most 100; `imported_links_not_followed_count` is the full number, and the message names it), and the memory at its derived end is not erased through it. The `derived_from` links consolidation writes (fact to episode, principle to fact, heuristic to principle; `auto_generated` without `evidence`) are followed, so a consolidated memory's copies and `sovereignty_zones` records go with its source. `supersedes` and `contradicts` (contradiction resolution) are not derivation and are not followed. The link type is read from `edge_type`, or from `relationship` on links `memory_organize link` wrote before 1.1.11.), deletes the `sovereignty_zones` records of every erased memory whatever spelling they hold, still erases the derived descendants of a root that `memory_forget` already erased (they are found through `memory_links`; an id with nothing left and nothing derived from it is "not found"), and also refuses a `collection` outside the memory collections.
- The response lists `deleted_from` (collections that held the id), `copies_deleted` (copies under other ids), `summaries_rewritten` and `summaries_deleted` (with the reason). When the deleted memory was itself made from others (a summary, a merge, an extracted fact), `sources_not_deleted` lists those, by the id asked for: this delete did not delete them. A merge removes its originals, so those may be gone already. One whose text went with the deleted text is in `other_text_removed` instead. `parts_left` and `other_text_removed` say what stayed in a merged memory and what went with the deleted text (see "A merge at the same moment"). A Qdrant error other than a missing collection, a summary that could not be re-embedded, or a copy still readable afterwards, is returned in `errors` / `still_present` with `success: false`. While the Postgres cold tier fails or does not answer (at most 6 seconds are waited), `errors` names `postgres_cold`, and the answer does not say `removed`, because a row may be left: repeat the delete. An id that is not a valid point id in any spelling Qdrant accepts (surrounding spaces, partial hyphens, an upper-case `URN:UUID:` prefix) is listed in `invalid`; it is neither erased nor reported as not found, and the response is not a success. `cascading_delete` refuses such an id.
- Each erased point and each summary rewritten or deleted gets an audit entry with its id, collection, time and a keyed fingerprint of its content; the entry keeps no text. When an entry could not be confirmed as written, `audit_entries_missing` counts it and `audit_note` says so; the delete stands.

**Returns:** an MCP text result (JSON).

---
### memory_verify
Mark a memory as currently verified and accurate. Resets the temporal decay clock for periodic memories, boosting their recall score.

**Arguments** (generated from the server's advertised input schema):
```typescript
memory_verify(args: {
  memory_id: string;  // Memory ID to mark as verified/current
  collection?: string;  // Collection the memory is in; default "claude_memories"
  notes?: string;  // Optional notes about the verification
})
```

**Behavior:**
- Resets the temporal decay clock (`last_verified_date`) for one memory; it does not check that the content is correct.
- Needs the `verify` grant (AMG P1 item 9): an agent principal holding only `read` and `write` cannot stamp its own memories verified. See `docs/ADMINISTRATOR.md`, "Per-principal access".

**Returns:** an MCP text result (JSON).

---
### memory_quarantine
Review the writes the memory guard quarantined (OWASP Agent Memory Guard P2 item 5). A quarantined write is stored in the `memory_quarantine` collection, which no read path searches, with `quarantined_from` naming the collection it was bound for. Memories quarantined in place before this collection existed (`quarantine_status: "quarantined"` in a memory collection) are listed and reviewed the same way.

**Signature:**
```typescript
memory_quarantine(args: {
  operation: "list" | "release" | "reject";
  id?: string;      // release, reject
  actor?: string;   // release, reject
  reason?: string;  // reject
  note?: string;    // release
  limit?: number;   // list (default 50, max 500)
}) => {
  success: boolean;
  count?: number;   // list
  items?: Array<{ id: string; stored_in: string; quarantined_from: string | null; quarantined_at: string | null;
                  rules: string[]; source_sha256: string | null; provenance_status: string | null; project_sha256: string | null;
                  created_at: string | null; content_sha256: string }>;  // list
}
```

- `list` over MCP returns no text the caller wrote: ids, the rules that fired, provenance, and sha256 digests of the content, `source` and `project`. It never puts quarantined text back in front of a model. Any other tool given a collection argument naming `memory_quarantine` is refused.
- `release` and `reject` are operator actions and are refused over MCP: a tool call must never release a quarantined write. The operator calls them on the governance bridge, `POST /memory/quarantine` (`x-api-key: GOVERNANCE_API_KEY`), with the same body plus `actor`. There, `list` also returns a credential-masked `preview`. In team mode a person may do it too, with the key they sign in with (`"sign_in": true`) and the `quarantine` grant; the record then names that person, whatever `actor` says.
  - `release` needs `content_sha256`, the one `list` returned with the text the operator looked at. When it is missing, or the memory has another text by now, the answer is 409 and nothing is released. One release covers one text: `still_held` names what waits for its own review.
  - `release` re-runs the write screen with the current rules and records the result as `release_screen`. It records `released_by` (the actor), `released_at` and `released_via`, and moves the memory to its target collection. A release never grants trust: the memory is evidence until the operator also confirms it.
  - `reject` removes every copy of the id, including a live copy in a memory collection. The audit record (`quarantine_reject`) keeps the actor, the reason, the rules, where it removed from and the content's keyed fingerprint, never the text.

### memory_share
Switch a stored memory between private and shared with its project, when the server is set up for a team ([Team memory](../../../docs/TEAM-MEMORY.md)). Private means hidden from teammates, not encrypted: whoever runs the memory server, and anyone with the store's keys or a backup, can read it. Without team mode the call changes nothing and says so.

**Arguments** (generated from the server's advertised input schema):
```typescript
memory_share(args: {
  memory_id: string;  // The memory to switch
  visibility: "private" | "project";  // private takes it back from teammates, project shows it to everybody who may read its project
})
```

**Behavior:**
- Available over stdio and at the bridge's `POST /tools/call`. What a person stored with a bridge key of their own can be switched only with such a key.
- Only the owner can switch a memory. Anybody else, also a teammate who sees it, gets `no memory with id …`, as for an id that does not exist.
- `project` needs the right to write in the memory's own project (`global` needs `global_write`). A memory without a project, or one held for review, is not shared. It covers the owner's copies with the same text and drops the stored preview of what the memory replaced; `stays_private` names the other copies, `also_visible` the note fields teammates now see. Summaries and other texts made from the memory stay as they are.
- `private` needs no grant to write. It covers every copy of the owner's in every tier and in Postgres, whatever version of the text it has, the texts the owner's calls made from it, and its preview in the owner's shared memories. Copies that teammates made of it stay with them, and the answer always says so, whether there are any or not; `still_shared` names those the caller sees.
- A tier that could not be read or changed is in `incomplete`, with `success: false`. Repeating the call finishes it.
- Each switch leaves a `visibility_change` entry in the audit log, with ids and no text.

**Returns:** `{ success, memory_id, visibility, project, from, changed: [{ collection, id }], stays_private?, also_visible?, still_shared?, workflow_results_deleted?, incomplete?, note }`.

### memory_supersede (NEW in v1.2)
Retire memories that a newer memory replaces, without deleting them. A retired memory gets `status: "superseded"`, `superseded_by` and `superseded_at` on every copy (each Qdrant tier, working memory and the Postgres cold row; also a copy under another id). In team mode the owner's private copy of a shared memory goes along only when it has the same text. `copies_updated` counts them. `memory_recall` stops returning it unless `include_superseded: true`, and the successor carries `supersedes` and a `previously` preview. `memory_store` does the same through its `supersedes` argument.

When a store fails or does not answer in the middle, the error is `SupersessionIncomplete` and says how to finish: repeat the same `link` or `undo`. When that happens in `memory_store`, the new memory is stored all the same: the answer has its `id`, the open ids in `supersession_incomplete`, and in `supersession_note` the `link` call that finishes it. Do not store the memory again.

**Trust rule:** only a `user_confirmed` or `imported` memory can retire an instruction-grade memory (`can_use_as_instruction: true`). From any other memory the link is kept as `supersession_pending`, and the target stays active.

**Signature:**
```typescript
memory_supersede(args: {
  operation: "link" | "undo" | "history" | "candidates";
  new_id?: string;              // link: the current memory
  old_ids?: string | string[];  // link: the memories it replaces (max 10)
  id?: string;                  // undo: memory to restore; history: memory to inspect
  limit?: number;               // candidates: max rows (default 25, max 200)
  project?: string;             // history, candidates: whose texts to show (default: the active project; global always)
  include_all_projects?: boolean; // history, candidates: show the texts of every project
}) => {
  success: boolean;
  superseded?: string[];            // link
  copies_updated?: number;          // link, undo: copies changed, those under another id included
  supersession_pending?: string[];  // link
  restored?: string;                // undo
  successor?: string | null;        // undo
  replaced?: Array<{ id: string; preview: string }>;     // history
  replaced_by?: Array<{ id: string; preview: string }>;  // history
  candidates?: Array<{ new_id: string; old_id: string; new_preview: string; old_preview: string }>;
}
```

- In team mode a memory can replace only one that the same people see. A person with a key of their own can also replace their memories without an owner (`BPM_UNOWNED_OWNER`) and those they stored without the key, by a private one stored with it. The new one is then not shown in sessions without the key, and the old one is retired there too.
- `link`: the trust rule is decided by `new_id`'s own provenance. A pending target is cleared once a trusted link retires it.
- `undo`: removes `status`, `superseded_by` and `superseded_at`, sets `restored_at`, and drops the id from the successor's `supersedes` and `previously`.
- `previously` holds the id and the date of each replaced memory. `memory_recall` adds a `preview` (the first 200 characters) of those it could itself return with `include_superseded`; the preview is not stored.
- `candidates`: lists the keyword-guessed `supersedes` edges in `memory_links` whose target is still active, for review. Changes nothing.
- `history` and `candidates` show the text of a memory only when `memory_recall` could return it with `include_superseded`, and need the same access. Another one is listed with `(not shown)`, a deleted one with `(deleted)`.

### memory_journal (NEW in v1.2)
The append-only, hash-chained journal of memory changes (`memory.journal` in Postgres). Each entry holds the sha256 of a memory's canonical record, never its text. The canonical record is `content`, `type`, `project`, `tags`, `sensitivity`, `provenance_status`, `can_use_as_instruction`, `status`, `superseded_by` and `supersedes`. An erased memory therefore leaves only ids and hashes in the journal. These hashes are the exception to the keyed fingerprints of the audit log: they are plain sha256 of the whole record, so that the journal can be checked without a key, and a delete does not remove them. Somebody who can read the journal and guesses every field of a record can confirm the guess.

Writes made through this server are journaled within a second. `memory-journal-cli cycle`, run on a schedule, records changes from writers that bypass the server. It also anchors the head in `memory.journal_anchor` and in a file outside the database (`MEMORY_JOURNAL_ANCHOR_FILE`). A trigger refuses UPDATE, DELETE and TRUNCATE on the journal. `db/init/006_memory_journal.sql` creates the tables and these triggers; `cycle` checks them every run and restores any that is missing or disabled. The compose stack runs `cycle` in the `memory-journal` service, as its own Postgres role (see docs/ADMINISTRATOR.md, "Separate credentials and the journal control"). The journal is off when Postgres is not configured or `MEMORY_JOURNAL=off`.

`cycle` raises an alert (one JSON line on stderr each, `{"event":"memory_journal_alert","kind":…}`, POSTed to `MEMORY_JOURNAL_ALERT_URL` when set, with `MEMORY_JOURNAL_ALERT_API_KEY` as `x-api-key`) for: `high_trust_creation`, a memory created outside the server since the last run whose record is instruction-grade (`can_use_as_instruction: true`, or `provenance_status` `user_confirmed` or `imported`; the baseline raises none, and a memory the server journals within `MEMORY_JOURNAL_ALERT_GRACE_MS`, default 5000, is not counted); `changed_outside`, an existing memory's canonical record changed outside the server; `guard_restored`; `guard_unrestorable` (exit 2, nothing swept); `tampered` (exit 2, nothing swept). Alerts carry memory ids and counts, never memory text.

**Signature:**
```typescript
memory_journal(args: {
  operation: "verify" | "status" | "history";
  id?: string;  // history: memory id
}) => {
  success: boolean;
  exit_code?: 0 | 1 | 2;  // verify: 0 clean, 1 memory changed without a journal entry, 2 journal tampered or truncated
  chain?: { ok: boolean; checked: number; head_seq: number; head_hash: string; broken: { seq: number; memory_id: string | null; reason: string } | null };
  anchors?: { ok: boolean; checked_table: number; checked_file: number; problems: string[] };
  drift?: { ok: boolean; live: number; counts: { created: number; changed: number; gone: number }; created: string[]; changed: string[]; gone: string[] };
  entries?: Array<{ seq: number; ts: string; op: "put" | "gone"; content_hash: string | null; origin: "baseline" | "inline" | "sweep"; actor: string }>;
}
```

CLI: `node dist/memory-journal-cli.js migrate | sweep [--dry-run] | verify [--json] | anchor | status | cycle [--json]`, using the server's Qdrant and `CLAUDE_MEMORY_PG_*` settings (`cycle` needs only read access to Qdrant). `verify` and `cycle` exit with the codes above; `cycle` also exits 1 whenever it raises an alert.

### memory_trace_feedback (NEW in v1.1)
Report which memories from a prior `memory_recall` were actually used, and why others were ignored.

**Signature:**
```typescript
memory_trace_feedback(args: {
  trace_id: string;  // from a prior memory_recall response, must be a UUID
  used_memory_ids?: string[];  // IDs that were actually used (default [])
  ignored?: Array<{
    memory_id: string;
    reason: string;  // max 500 chars, e.g. "not relevant to question"
  }>;  // default []
}) => {
  success: boolean;     // false only on a real feedback-write failure; a trace_id
                         // that doesn't exist still returns success:true, updated_rows:0
  trace_id: string;
  updated_rows: number;
  error?: string;       // present only when success is false
}
```

**Behavior:**
- Finds the trace by `trace_id` (stored in `audit.recall_trace`)
- Updates `audit.recall_trace_result` rows with `was_used=true/false` and `ignore_reason`
- Returns immediately; never blocks on PostgreSQL issues (fail-open) — even on failure this
  tool never sets `isError` on the MCP response, since feedback is non-fatal analytics
- Enables recall-quality analytics and ranking feedback

**Returns:** `success`, the echoed `trace_id`, and `updated_rows` (count of rows touched).

---

## Operational/Analytics Tools

### memory_consolidate
Consolidate episode memories into higher abstraction layers: Episodes → Facts → Principles → Heuristics. Each promotion creates derived_from causal edges.

**Arguments** (generated from the server's advertised input schema):
```typescript
memory_consolidate(args: {
  operation: "consolidate" | "weight";  // consolidate = run full pipeline, weight = get tier weight
  episode_ids?: string[];  // Episode IDs to consolidate (if omitted, fetches recent episodes)
  max_episodes?: number;  // Max episodes to process if fetching automatically; default 20
  collection?: string;  // Collection name to get abstraction weight for
})
```

**Returns:** an MCP text result (JSON).

- A principle or heuristic names the entries it was made from. When the model does not say which ones, all are named; when they belong to several projects as well, it is not stored and counted in `not_stored_sources_unclear`. It takes the strictest sensitivity, polarity and confirmation of its sources.

---

### memory_organize
Self-organizing memory operations: link memories together, find clusters, prune stale memories. Enables knowledge graph relationships and intelligent memory management.

**Arguments** (generated from the server's advertised input schema):
```typescript
memory_organize(args: {
  operation: "link" | "unlink" | "traverse" | "cluster" | "prune";  // Link operation
  source_id?: string;  // Source memory ID
  target_id?: string;  // Target memory ID
  relationship?: "supports" | "contradicts" | "extends" | "supersedes" | "related" | "prerequisite" | "derived_from";  // Type of relationship
  strength?: number;  // Relationship strength 0-1; default 1
  start_id?: string;  // Starting memory ID for traversal
  max_depth?: number;  // Maximum traversal depth; default 2
  relationship_filter?: string[];  // Filter by relationship types
  query?: string;  // Query to find memories to cluster
  min_cluster_size?: number;  // Minimum cluster size; default 3
  similarity_threshold?: number;  // Similarity threshold for clustering; default 0.85
  action?: "identify" | "merge" | "summarize";  // What to do with clusters
  criteria?: Record<string, unknown>;  // Pruning criteria
  dry_run?: boolean;  // Preview without deleting; default true
  project?: string;  // cluster: only memories of this project are clustered
  include_all_projects?: boolean;  // cluster: no project filter, even with project given
})
```

**Returns:** an MCP text result (JSON).

`cluster` with `project` clusters only that project's memories. `summarize` and `merge` refuse (`CrossProject`, nothing written or deleted) a cluster whose memories come from more than one project (a memory with no project counts as its own), and what they write carries the cluster's project (AMG P1 item 10). `merge` and `prune` with `dry_run: false` need the `bulk` grant. Only `cluster` honours `project`: `traverse`, `link`, `unlink` and `prune` act across projects and are refused for a principal limited to some projects (use `graph_store` and `graph_traverse` with `project`); see `docs/ADMINISTRATOR.md`, "Per-principal access".

A memory that is deleted while it is being merged does not stay in the merged memory. The answer describes the merged memory as it is at the end: `still_in_merge` lists memories that were not removed (pinned, changed or moved meanwhile) although their text is in it. If the merged memory itself was deleted meanwhile, `success` is false, there is no `merged_id`, `merge_gone` names it and `originals_deleted` the originals that the merge had removed. If a merge ends with an error that names the merged memory, look at that memory: it may still have the earlier text of the memories the error names. See `memory_forget`, "A merge at the same moment".

`link` stores the relationship as both `edge_type` and `relationship` (links written before 1.1.11 have only `relationship`; `cascading_delete` reads either). These links are written without `auto_generated`, so the cascade follows them. A `derived_from` link says that `source_id` was derived from `target_id`, so `data_sovereignty` `cascading_delete` of the target also erases the source, and erasing the source keeps the target.

---

### memory_summarize
Summarize multiple memories into a consolidated memory. Use to compress verbose memories while preserving key information.

**Arguments** (generated from the server's advertised input schema):
```typescript
memory_summarize(args: {
  memory_ids: string[];  // IDs of memories to summarize
  tier: "working" | "short_term" | "long_term";  // Which tier the memories are in
})
```

**Returns:** an MCP text result (JSON).

---

### memory_impact
Assess the downstream impact of a memory, one hop: the memories derived from it or caused by it (derived_from and caused_by links, followed from target to source) and those it informed or that any other link type points to from it (followed from source to target). Use before invalidating or deleting a memory.

Every reader of `memory_links` uses the same edge meanings: `derived_from` and `caused_by` (source = the derived memory or the effect, target = its origin or cause) flow from target to source; `informed` (source informed target) and every other type flow from source to target. Downstream of a memory is what flows from it, upstream is what it flows from.

**Arguments** (generated from the server's advertised input schema):
```typescript
memory_impact(args: {
  memory_id: string;  // Memory ID to assess downstream impact of
  edge_types?: "caused_by" | "resolved_by" | "contradicts" | "supersedes" | "derived_from" | "informed"[];  // Filter to specific edge types (default: all)
})
```

**Returns:** an MCP text result (JSON).

---

### memory_promote
Promote memory from one tier to another (working -> short_term -> long_term). Use to preserve important working memory before it expires.

**Arguments** (generated from the server's advertised input schema):
```typescript
memory_promote(args: {
  memory_id: string;  // ID of the memory to promote
  from_tier: "working" | "short_term";  // Source tier
  to_tier: "short_term" | "long_term";  // Destination tier
  type?: "preference" | "fact" | "context" | "decision";  // Memory type (required when promoting to long_term)
})
```

**Returns:** an MCP text result (JSON).

---

### memory_prune
Identify and prune stale/superseded memories. Candidates are soft-deleted to memories_cold with 90-day retention.

**Arguments** (generated from the server's advertised input schema):
```typescript
memory_prune(args: {
  operation: "identify" | "explain" | "execute";  // identify = find candidates, explain = get explanation, execute = prune
  collection?: string;  // Collection to prune from; default "claude_memories"
  limit?: number;  // Max candidates to return (for identify); default 20
  candidate_id?: string;  // Candidate memory ID (for explain/execute)
  candidate_ids?: string[];  // Batch of candidate IDs to prune (for execute)
  dry_run?: boolean;  // Preview without actually pruning (for execute); default true
})
```

**Behavior:**
- Pinned memories (`pin_memory`) are never candidates, and `execute` refuses a pinned id.
- `execute` copies the memory into `memories_cold` (90-day retention) before deleting it, and refuses when no vector can be stored there. `memory_recall` does not search `memories_cold`.

**Returns:** an MCP text result (JSON).

---

### memory_boost
Boost a memory's relevance score (Noguchi self-organizing). Call at SessionEnd for memories that were recalled AND actually influenced behavior.

**Arguments** (generated from the server's advertised input schema):
```typescript
memory_boost(args: {
  memory_id: string;  // ID of the memory to boost
  boost_reason?: string;  // Why this memory was useful (for audit)
})
```

**Behavior:**
- Stamps `last_verified_date` and lengthens the half-life, so it needs the `verify` grant (see `docs/ADMINISTRATOR.md`, "Per-principal access").

**Returns:** an MCP text result (JSON).

---

## Graph & Analytics Tools

The `graph_*` tools read and write the Qdrant `memory_links` collection, the same links
`memory_recall` (graph-first routing), `memory_trace`, `memory_organize`, cascading delete
and the dashboard graph use. They need no Memgraph and no Docker access, so they work in
every install, inside the compose `mcp-server` container too. Node ids are memory ids.

Read hygiene, as `memory_recall`: every node returned is a memory read from the tier
collections (hot, warm, long-term, short-term), as `{id, tier, use, payload}`. A quarantined
memory is never returned and is never a step of a walk or a path; every string in `payload`
(`content`, `summary`, each tag, nested values and keys at any depth) is credential-masked,
and a value nested more than 8 levels deep is left out; `use` is recall's trust marker
(`"instruction"` only for an instruction-grade, unflagged memory, else `"evidence"`). A link
end that is no longer a memory (or is not a UUID) is returned as `{id, missing: true}`; it is
a dead end: never a step of a walk or a path, and never a path end. The start of
`graph_neighbors` and `graph_traverse`, and both ends of `graph_path`, must be memories the
caller may see: an id that is no memory, a quarantined memory and (with `project`) an
out-of-scope one all answer the same empty result (`[]`; `{nodes: [], edges: [], truncated:
false}`; `found: false`), so the answer never tells whether such an id exists. Ids are
accepted in any spelling Qdrant accepts (any case, braces, `urn:uuid:`) and answered in
canonical form. When `memory_links` cannot be read, a read tool returns an empty result.

Project scope is optional, per call. With `project` given, `graph_store`,
`graph_neighbors`, `graph_traverse` and `graph_path` apply `memory_recall`'s rule to every
memory they read, the start included: a memory is visible only when its `project` is
exactly that string (case-sensitive, not trimmed, as `memory_recall`) or `"global"`, and a
memory with no `project`, or a `project` that is not a string, is left out. An out-of-scope
memory is handled exactly as a quarantined one: never returned (not even as `{id, missing:
true}`), never a step of a walk or a path, never a path end, no returned edge touches it,
and `graph_store` refuses it as an endpoint with the same reason as an unknown id. The caps
count only visible memories. `include_all_projects: true` lifts the scope. Without
`project`, no project scope applies (as `memory_trace`); unlike `memory_recall`, the tools
do not fall back to the server's active project. An empty `project` is refused with a tool
error before anything is read or written, also with `include_all_projects: true`.

The scope is a filter the caller chooses, not an access-control boundary: the same caller
can omit `project` and read every project's memories, as with `memory_recall`'s
`include_all_projects`. One signal is not filtered: `truncated` reports that a level read
the 1000-link limit, and links to hidden memories count toward that limit.

### graph_store
Link an existing memory to other existing memories: one `memory_links` point per edge.

**Arguments** (generated from the server's advertised input schema):
```typescript
graph_store(args: {
  node_type: string;  // Accepted for compatibility and not stored: memory_links has no node types
  node_id: string;  // Id of an existing memory: the source of every edge
  properties?: Record<string, unknown>;  // Accepted for compatibility and not stored: memory_links has no node properties
  edges?: Array<{ target_id: string; relationship: string; properties?: Record<string, unknown> }>;  // Outgoing edges to create
  project?: string;  // Project scope: only memories of this project or "global"; a memory with no project is left out. Absent: no project scope
  include_all_projects?: boolean;  // Set true to apply no project scope, even with project given
})
```

**Behavior:**
- Point id `uuid5(MEMGRAPH_LINK_NAMESPACE, "<source_id>|<relationship>|<target_id>")`, the
  id `bulletproof-memory-memgraph-import` gives the same link. The relationship is stored in
  lower case, as `edge_type` and `relationship`.
- An edge that already exists (same source, relationship and target, under any id,
  including a `memory_organize` link) is skipped and listed under `existing`, so a re-run
  writes nothing.
- An edge whose `target_id` is not an existing memory is rejected and listed under
  `rejected` (`{target_id, relationship, reason}`); the other edges still write. When
  `node_id` is not an existing memory, every edge is rejected. A quarantined memory, or one
  outside the `project` scope, is refused as an endpoint with the same reason as an unknown id.
- A relationship longer than 128 characters or holding a control character is rejected. A
  repeat of an edge in the same call is listed under `existing`. A self-link (`target_id`
  equal to `node_id`) is allowed.
- `node_type` and node `properties` are not stored; they are listed under `ignored`.
- Edge `properties.strength` (a number, default 1.0) becomes the link's `strength`; the other
  edge properties are kept under the link's `properties`, credentials masked. An edge whose
  masked property map is larger than 2048 bytes serialized (UTF-8) is rejected. Edge
  properties live in `memory_links`, which `memory_forget` and `cascading_delete` do not
  erase: keep memory text out of them.
- When the source and targets already have 1000 or more links between them, the call fails
  before writing anything (the existing-link check would be incomplete): send fewer edges.
- `created`, `existing` and `rejected` list `{link_id, source_id, relationship, target_id}`
  (`rejected`: `{target_id, relationship, reason}`); `ignored` lists argument names.
- Links carry `created_by: "graph_store"` and no `inferred_from` marker, so, as with
  `memory_organize`'s `derived_from` links, a `derived_from`, `caused_by` or `informed` link
  it writes is followed by `data_sovereignty` `cascading_delete`, from origin to derived only.

**Returns:** `{node_id, edges_created, edges_existing, created, existing, rejected, ignored}`.

---

### graph_neighbors
The memories one link away from a memory.

**Arguments** (generated from the server's advertised input schema):
```typescript
graph_neighbors(args: {
  node_id: string;
  direction?: "outgoing" | "incoming" | "both";
  relationship_filter?: string;
  project?: string;  // Project scope: only memories of this project or "global"; a memory with no project is left out. Absent: no project scope
  include_all_projects?: boolean;  // Set true to apply no project scope, even with project given
})
```

**Behavior:**
- `direction` defaults to `both`. `relationship_filter` keeps a link when its `edge_type` or
  its `relationship` matches, case-insensitively. A self-link is one neighbour, `outgoing`
  (`incoming` with `direction: "incoming"`).
- At most 100 neighbours, from at most 1000 links read per end.

**Returns:** `[{node, relationship, direction, strength, link_id}]`, where `node` is
`{id, tier, use, payload}` or `{id, missing: true}`.

---

### graph_traverse
Breadth-first walk from a memory.

**Arguments** (generated from the server's advertised input schema):
```typescript
graph_traverse(args: {
  start_id: string;
  direction?: "outgoing" | "incoming" | "both";
  max_depth?: number;
  relationship_filter?: string;
  project?: string;  // Project scope: only memories of this project or "global"; a memory with no project is left out. Absent: no project scope
  include_all_projects?: boolean;  // Set true to apply no project scope, even with project given
})
```

**Behavior:**
- `direction` defaults to `outgoing`; `max_depth` is 1 to 10, default 3. The start is the
  node at `depth` 0, and each memory is visited once, at its shortest depth, so cycles end.
  At most 500 nodes (hidden memories take no room); `truncated` is true when that cap, or
  the 1000-link read limit of one level (per end), cut the walk short.

**Returns:** `{nodes, edges, truncated}`: each node with its `depth`; edges as
`{source_id, target_id, relationship, strength}`.

---

### graph_path
Shortest path between two memories.

**Arguments** (generated from the server's advertised input schema):
```typescript
graph_path(args: {
  from_id: string;
  to_id: string;
  max_depth?: number;
  project?: string;  // Project scope: only memories of this project or "global"; a memory with no project is left out. Absent: no project scope
  include_all_projects?: boolean;  // Set true to apply no project scope, even with project given
})
```

**Behavior:**
- Unweighted and undirected: a link is followed in either direction. `max_depth` is 1 to 10,
  default 6. The path from a memory to itself has length 0. Both ends must be memories the
  caller may see; otherwise `found` is false.
- At most 5000 nodes explored (hidden and missing memories take no room); `truncated` is true when that cap, or the 1000-link read
  limit of one level (per end), cut the search short, so a `found: false` is then no proof
  that no path exists.

**Returns:** `{found, length, nodes, relationships, truncated}`, nodes in order from
`from_id` to `to_id`.

---

### graph_query
**Retired.** There is no Cypher over `memory_links`. The tool stays registered until the
next major release and always answers an error naming `graph_neighbors`, `graph_traverse`,
`graph_path` and `memory_trace`; it is removed in the next major release.

**Arguments** (generated from the server's advertised input schema):
```typescript
graph_query(args: {
  query: string;  // Cypher query string
  parameters?: Record<string, unknown>;  // Query parameters
})
```

**Returns:** an MCP error result (`isError: true`).

---

### graph_time_travel
**Retired.** `memory_links` keeps no history (unlink deletes the link), so past states of the
graph cannot be rebuilt. Registered until the next major release, always answers an error, and is removed
then.

**Arguments** (generated from the server's advertised input schema):
```typescript
graph_time_travel(args: {
  node_id?: string;
  query?: string;
  as_of: string;  // ISO8601 timestamp
})
```

**Returns:** an MCP error result (`isError: true`).

---
## Past-Session Tools

Read-only, masked search over past Claude Code sessions. Three sources, always reported in
this order: **summary** (`memory.session_concepts`), **transcript**
(`memory.session_transcripts`, verbatim text) and **jsonl** (the raw session files under
`SESSIONS_JSONL_DIR`, default `$HOME/.claude/projects`, scanned within a time and file
budget; see [CONFIGURATION.md](CONFIGURATION.md)).

Each source is optional and detected at runtime, on every call. A missing table reports
`unavailable` with reason `table missing`; an unreadable or absent JSONL folder reports
`unavailable` with a reason naming the path it tried; an empty table is `searched` and
returns no hits. The other sources still run. A stock install has no
`memory.session_concepts` table, so `summary` reports `unavailable` with reason
`table missing`.

Use them before concluding that something is unknown, when `memory_recall` returns little or
conflicting results, or when the exact wording or order of events matters.

Guarantees, enforced in server code (`src/past-sessions/`):
- **Read-only.** Every SQL statement runs inside `BEGIN READ ONLY` with
  `SET LOCAL statement_timeout` (2000 ms) and `$N`-bound values; files are only opened for
  reading. No free-form SQL, no LLM calls.
- **The encrypted archive is never searched or read.** Rows with
  `lifecycle_state = 'archived'` or `content IS NULL` are skipped (the `lifecycle_state`
  filter applies when the table has that column, detected once per process).
- **All output is masked**, including every `reason`. Emails, API keys, secrets, JWTs, PEM
  keys, connection strings, bearer tokens, phone and card numbers become `[EMAIL]`,
  `[APIKEY]`, `[SECRET]`, `[JWT]`, `[PEMKEY]`, `[CONNSTR]`, `[BEARER]`, `[PHONE]`, `[CARD]`
  (`src/past-sessions/mask.ts`). Whole texts are masked before any snippet or window is
  cut, so no fragment of a secret survives at an edge. Stored text never changes.
- **Retired memories are hidden.** Where a session quotes a memory that a rollback has retired,
  the answer shows `[RETIRED MEMORY]` (`src/past-sessions/retired.ts`). Only a clear
  match is replaced: the whole text, or a long part of it in one piece (48 letters or digits, or
  two thirds of a shorter text, but at least 24), in both cases in whole words: "Use port 80" is not
  replaced in "Use port 8080". A single point, comma or colon directly between two digits belongs to the
  number: "Use node 22" is not replaced in "Use node 22.3". A hyphen does not: "Start on 2026" is replaced in "Start on 2026-12-24", and "Use node 22-alpine"
  becomes "[RETIRED MEMORY]-alpine". Other punctuation, line breaks, JSON escapes, masked parts and the way
  an accent is stored make no difference.
  - **A short fragment of a retired memory can stay visible**, and so can the same content in other
    words, or split over several messages: each message is compared by itself. A search for a word of
    the retired text can still find the session.
  - A memory that is a single ordinary word is not replaced. One word is replaced only when it has
    at least 8 characters and a digit, such as a code. In scripts without spaces between words (Chinese,
    Japanese, Thai and others) a text needs at least 5 characters and more than one word, by a
    dictionary; whether a match there begins and ends with a whole word is not checked.
  - Text that a valid memory also has stays readable. Summaries, merged memories and extracted
    facts do not count here, because they can contain the retired text.
  - The text of a memory that was only superseded, not retired by a rollback, stays readable.
  - When not all retired memories can be read (a store fails or does not answer, for Postgres within
    6 seconds, or one collection has more than 50,000 of them), the server uses the last list it read, together with what it can still
    read and what it has retired itself. The answer says so in `note`. A memory that was restored
    meanwhile can still read `[RETIRED MEMORY]`, and one that another server retired just before
    or during the outage can still be shown. If the server has read no list since it started, `sessions_search` and
    `sessions_read` answer with an error and show nothing.
  - The list of retired memories is read for every answer, so that a memory that was just retired is
    hidden at once. With very many memories this takes time: with 10,000 retired and 10,000 valid
    ones, up to some tenths of a second per answer. With a very large cold tier (thousands of long
    memories) the first answers can take several seconds, and several at the same time can say in `note`
    that not all retired memories could be read, although the last list was applied.
  - In team mode this holds for the retired memories that the caller sees. A text of a retired memory
    that they do not see stays as it was said: replacing it would tell them that a guess was right.
    The last list keeps whose each text is and is filtered for each caller in the same way; an entry
    that does not say it is used for nobody.
- **The current session is excluded.** JSONL records at or after the server's start are
  never searched (a stdio server is started by, and lives for, one client session).
- **Team mode.** The rows in Postgres are searched for the caller's own sessions only
  ([Past sessions](../../../docs/TEAM-MEMORY.md#past-sessions)).
- **MCP only.** These tools are not in `HTTP_TOOL_ALLOWLIST`, so they are not callable on
  the governance HTTP bridge.
- **Scoping.** `sessions_search` and `sessions_list` require `project` or
  `include_all_projects: true`. `project` is the session's working directory, or exactly
  the summary's project name. `include_all_projects: true` needs the `all_projects` grant,
  which a session does not have by default (`BPM_ACCESS_DEFAULT=agent`). From 4.2.0 on, without that grant,
  `project` has to be the whole working directory, and `/` is refused; with it `project`
  also matches as the start of a working directory.

**The `sources` block.** Every search and list response carries
`sources: { summary, transcript, jsonl }`, each
`{ status: "searched" | "unavailable" | "truncated"; reason?: string; scanned?: number }`.
`unavailable` carries a reason (`table missing`, a classified connection failure such as
`connection_refused`, the JSONL path that could not be read, or `not requested`).
`truncated` means the JSONL time budget (2000 ms) or file cap (1000 files) was reached;
`scanned` is the number of files looked at. Each JSONL file, main or subagent, is first
pre-filtered on its own raw text (every term, case-insensitive, read in 1 MB chunks, so a
file of any size is searched); only files that pass are parsed line by line. A source is
never reported `searched` unless it was reached.

**Caps** (named constants in `src/past-sessions/types.ts`; inputs are clamped, never
rejected, and can never raise them): search limit 10 by default, 25 max; list limit 20 by
default, 100 max; snippets 300 characters; reads at most 20 turns, 2000 characters per turn,
12000 characters in total; JSONL records cut to 20000 characters before matching; JSONL
files older than 14 days (by first record timestamp) are skipped unless `since` is given;
`sessions_read` does not read a JSONL file larger than 50 MB (it falls back to the
transcript).

### sessions_search
Search all three sources and return merged, ranked hits.

**Signature:**
```typescript
sessions_search(args: {
  query: string;
  project?: string;               // or include_all_projects: true (one is required)
  include_all_projects?: boolean;
  since?: string;                 // ISO 8601 datetime with offset
  until?: string;                 // ISO 8601 datetime with offset
  sources?: ("summary" | "transcript" | "jsonl")[];  // default: all three
  limit?: number;                 // default 10, clamped to 25
}) => {
  hits: Array<{
    session_id: string;
    project: string;              // masked
    date: string;                 // ISO 8601
    source: "summary" | "transcript" | "jsonl";
    turn: number | null;          // pass with session_id and source to sessions_read (as around_turn)
    snippet: string;              // masked, at most 300 characters
    score: number;                // 0..1, normalised within its source
    subagent?: true;              // hit from a subagent file, filed under the parent session
  }>;
  sources: { summary: SourceStatus; transcript: SourceStatus; jsonl: SourceStatus };
}
```

**Behavior:**
- Sources run in order: summary, then transcript, then jsonl.
- Scores are on different scales per source (`ts_rank` for summaries and transcripts, a raw
  term-occurrence count for JSONL), so each source's scores are divided by that source's
  best score in the result set before merging.
- Hits are deduped on `(session_id, source, turn)`, and at most 2 hits are kept per
  `session_id`.
- JSONL matching requires every non-stopword term (AND), case-insensitive, whole words.
- Empty, stopword-only or punctuation-only queries return no hits and never throw.

### sessions_list
List recent sessions and which sources hold each.

**Signature:**
```typescript
sessions_list(args: {
  project?: string;               // or include_all_projects: true (one is required)
  include_all_projects?: boolean;
  since?: string;
  until?: string;
  limit?: number;                 // default 20, clamped to 100
}) => {
  sessions: Array<{
    session_id: string;
    project: string;              // masked
    date: string;                 // session start (JSONL, else transcript, else summary date)
    turns: number | null;         // null when only a summary exists
    sources: ("summary" | "transcript" | "jsonl")[];
  }>;
  sources: { summary: SourceStatus; transcript: SourceStatus; jsonl: SourceStatus };
}
```

Newest first. When several sources hold a session, the JSONL file's facts win over the
transcript row's, which win over the summary's.

### sessions_read
Read a bounded window of masked turns from one session.

**Signature:**
```typescript
sessions_read(args: {
  session_id: string;
  source?: "jsonl" | "transcript";  // required with any turn argument; else JSONL file, then transcript
  around_turn?: number;             // up to 20 turns centred on this turn; wins over the range
  from_turn?: number;               // inclusive
  to_turn?: number;                 // inclusive; must be >= from_turn
}) => {
  found: boolean;
  reason?: string;                  // when found is false, one entry per source tried (masked)
  source?: "jsonl" | "transcript";
  turns: Array<{ index: number; role: "user" | "assistant"; text: string; timestamp?: string; cut?: true }>;  // cut: this turn is longer
  truncated: boolean;               // true when a cap cut turns or text
  more?: true;                      // turns after the last one here were left out
}
```

**Behavior:**
- With no range, returns the first 20 turns (`truncated: true` if the session is longer).
- Turn numbers match the `turn` of a `sessions_search` hit from the same source. JSONL files
  and transcript rows number turns differently, so `source` is required whenever
  `around_turn`, `from_turn` or `to_turn` is given (pass the hit's `source`).
- When the JSONL file was pruned (or is over 50 MB) and the transcript row is archived or
  absent, returns `{ found: false, reason: "jsonl: ...; transcript: archived or absent", turns: [] }`.
  It never throws.

---
## Tool Categories by Use Case

### For Writing Memories
- `memory_store` — primary write interface; includes Feature 1 provenance
- `memory_verify` — update freshness

### For Retrieving Memories
- `memory_recall` — primary read interface; returns Feature 2 trace_id
- `graph_neighbors` — find linked memories
- `graph_traverse` — walk the memory_links graph from a memory
- `sessions_search` / `sessions_list` / `sessions_read` — word-for-word past-session search (masked, read-only)

### For Analytics & Feedback
- `memory_trace_feedback` — report which recalled memories were used (Feature 2)
- `memory_impact` — measure influence
- `graph_path` — shortest link path between two memories

### For Maintenance
- `memory_forget` — delete stale memories (Qdrant tiers)
- `memory_prune` — identify, explain and soft-delete stale memories into `memories_cold`
- `memory_consolidate` — consolidate episodes into facts, principles and heuristics
- `memory_promote` — move a memory from working → short_term → long_term

### For Organization
- `memory_organize` — link/unlink, traverse, cluster and prune related memories
- `graph_store` — link a memory to other memories (memory_links)
- `memory_summarize` — summarize several memories into one
- `memory_boost` — boost a memory's relevance score

---

## Error Handling

All tools return `{ success: boolean }` in the response. If `success: false`, check:
- `error` or `message` field for details
- Server logs (stderr) for debug info
- `npm run self-test` to verify dependencies

**Policy violations (Feature 1)** return `isError: true` from `memory_store` with a clear message about provenance mismatch.

---

## Backward Compatibility

All new fields in v1.1 are **optional** on `memory_store` inputs. Existing code that doesn't supply `source`, `provenance_status`, etc. continues to work unchanged. The server computes sensible defaults.

---

**Last Updated:** 2026-12-29  
**Version:** 4.1.0
