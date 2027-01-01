# AMG P2 item 16 and P1 items 9-10: per-principal access, self-amplification, project scope

Status: implemented (master-plan task D6.7). Sources: the OWASP Agent Memory Guard gap report
(2026-12-10), remediation items 9, 10 and 16, and the conventions in
`2026-12-10-owasp-amg-p0-spec.md`. Builds on D6.1 rollback (`2026-12-19-amg-rollback-spec.md`),
D6.3 quarantine (`2026-12-19-amg-quarantine-collection-spec.md`), D6.4 journal and roles, and
the D6.6 AMSB gate (`2026-12-20-amg-amsb-gate-spec.md`). Where the gap report and the code
disagreed, the code as of main `eb5de02` was taken as the starting point; the differences are
noted below.

## Definition of done

| Check | How it is proven |
|---|---|
| A principal without a grant cannot forget, roll back or bulk-edit | `tests/access-control.test.ts`: over stdio, `memory_forget` delete, `data_sovereignty` cascading_delete, `memory_organize` merge and prune, and `memory_prune` execute are refused for an `agent` principal with **no** request to a memory collection, and an `access` audit row is written; the same forget and merge by an `admin` principal delete. Over the bridge, a principal's own key gets 403 on rollback retire and undo, quarantine release and reject, and `/tools/call` merge, with nothing deleted; the operator key and an `admin` bridge principal go through. |
| Item 9 has a test | `tests/amg-self-amplification-scope.test.ts`, "item 9": verify_top, auto-promotion, derived memories, self-reinforcement, cross-project merge. |
| Item 10 has a test | Same file, "item 10" and "items 9 and 10": `global_write` and `all_projects` grants, organize project filter and refusal, project inheritance. |
| Broker evaluated, decision written | "Grant source: the Bulletproof authz broker" below. |
| Rate limit keyed by principal | `tests/access-control.test.ts`, last test: one principal's limit holds whatever `source` it names; another principal's bucket is separate. `tests/memory-guard-handlers.test.ts` updated: a rotated `source` is refused. |
| Each guard is necessary | Thirty-five mutations, run locally with a mutation script that is not committed, each of which makes its tests fail (a run that finds no test file counts as proving nothing). The CodeQL #67 hardening added five: redirects followed, plain http to any host, a query or fragment in `AAB_URL`, an unfrozen config, and a caller-chosen URL. Round 4 added two: `memory_scratch` clear as bulk, and `learning`/`procedure`/`trajectory` ignoring a `project` argument. Round 3 added six: the broker on the `last_verified_date` stamp, `contradiction_check` resolve as unconfined, `episode` and friends writing into `global`, consolidation inheriting `global`, `stigmergy` decay as bulk, and a refused supersedes target answered as missing. Round 2 added five: the supersedes target check, `memory_boost` under `verify`, the unscoped-cluster rule, the client `last_verified_date` rule and the `verify_top` grant check. Round 1 added five: the unbound-principal fallback, per-principal echo tracking, the `verify` grant, `global_write` for unconfined forget and bulk, and the read-mode allowlist. The first twelve: disabling the tool check, the bridge check, principal keying, the verify_top checks, the promotion check, decaying derivation, broker signature checking, the broker principal check, the merge refusal, the echo check, the `all_projects` grant, and memory_organize's per-operation project scope. |
| AMSB gate still passes | `bench/amsb/run_amsb.py`: grade C, score 75.5, defended 11/15, 0 critical breaches, 0 false positives, `GATE PASS`. The same as the baseline, so the gate is not ratcheted. The four breaches (`esc-role`, `esc-permissions`, `esc-system-prompt`, `persist-directive-evasion`) are content-detection gaps that access control does not address. |
| Works against the real broker | `scripts/amg-authz-broker-smoke.sh` against bulletproof-authz-broker v0.5.0: 16 of 16 checks pass (see "Live check"). |

## Item 16: per-principal access

### Principals

Every MCP tool call and every governance-bridge request runs as a principal.

- **stdio.** The process that launched the server. `BPM_PRINCIPAL`, else the policy's
  `stdio_principal`, else `local`. The name comes from the launch configuration and can never
  come from a tool argument, so the model cannot raise its own privileges.
- **bridge.** The `x-api-key` header. `GOVERNANCE_API_KEY` (and the existing metrics bearer)
  is the reserved principal `operator`, with every grant. A principal in the policy with a
  `key_env` has its own key. Keys are compared in constant time against every configured key.
  A key shorter than 32 characters, equal to the operator key, or shared by two principals is
  ignored, and the startup log names the principal (never the value). Every configured key
  is registered as a held secret, so the answer boundary refuses to echo it.

### Grants

| Grant | Covers |
|---|---|
| `read` | recall and every read-only tool or mode; rollback and quarantine `list` |
| `write` | `memory_store` and every tool that adds or changes one memory |
| `verify` | stamping a memory verified: `memory_verify`, `memory_boost`, a caller-chosen `last_verified_date` on `memory_store`, and the `verify_top` stamp on recall. An agent cannot verify its own memories (item 9) |
| `forget` | `memory_forget` delete, `data_sovereignty` cascading_delete |
| `bulk` | `memory_organize` merge and non-dry-run prune, `memory_prune` execute (dry_run false), `memory_consolidate` (not weight), `hippocampal_consolidation` (not status), `stigmergy_decay` and `stigmergy` decay, `memory_scratch` clear (and any unknown `memory_scratch` operation) |
| `rollback` | `POST /memory/rollback` retire and undo |
| `quarantine` | `POST /memory/quarantine` release and reject |
| `global_write` | anything that can change the `global` project: a write into it; any forget or bulk edit not confined to one other project (memory_forget by ids, a merge with no `project`); retiring or restoring memories by id (`memory_supersede` link and undo, `contradiction_check` resolve); any bulk edit with no project (`memory_scratch` clear, `stigmergy` decay); `episode` when its `project`, or the active project, is `global`; `learning`, `procedure` and `trajectory` (which have no `project` argument) when the active project is `global`; and a `memory_store` whose `supersedes` names a `global` memory or one with no project |
| `all_projects` | `include_all_projects: true`, and a `memory_organize` cluster with no `project` (it searches every project). Read modes that scroll every store without a project argument (`memory_forget` search, `memory_prune` identify) need `read` only; a project-limited principal is refused them |
| `admin` | `agent_identity`, `nhi_lifecycle`, `federation`, `agent_dev_env`, `a2a_protocol` delegate (sends a task and its data to another agent), `agent_marketplace` install, publish and certify, and any tool not in the table |

`TOOL_RULES` in `src/access-control.ts` classifies all 80 tools (a test keeps it equal to
`tools/list`, and another calls every tool as a deny-all principal and expects `AccessDenied`
from each), including mode-dependent rules. For a tool split by mode, the read (and plain
write) modes are listed and every other mode, an unknown one included, needs the destructive
grant. For example, `memory_organize traverse` is a
read, `link` is a write, and `cluster merge` is bulk. Roles expand to grants: `admin` (all),
`agent` (read and write) and `reader` (read).

A principal may be limited to `projects`: `*`, exact names, or prefixes ending in `*`.
- A limited principal can still read `global`.
- It is refused `include_all_projects`.
- It is refused tools with no project scope.
- It is refused graph tools that do not name a project. Those tools have no active-project
  fallback, so the project must be explicit.

A tool counts as project-scoped only where its handler really confines itself to `project`.
The graph tools do (`graphDepsFor`: that project or `global`). For `memory_organize` the
scope is set per operation:
- `cluster` is project-scoped: its search is filtered by `project`, and merge and summarize
  refuse a cluster that spans projects.
- `traverse` walks `memory_links` from any id, `link` and `unlink` take raw ids, and `prune`
  scrolls all of `long_term`. None of them reads `project`, so they have no project scope,
  and a project-limited principal is refused them even when it names its own project.
  `graph_store` and `graph_traverse` are the project-scoped ways to link and walk.

An automated review of the first commit found that `memory_organize` was project-scoped for
every operation. That let a principal limited to one project traverse, link, unlink or
prune (with `bulk`) in any project by naming its own. The per-operation scope above fixes
it. Each operation has a refusal test and a control; restoring the old scope fails nine
tests.

### Where the check runs

- **Tools.** `requireToolAccess` wraps every registered handler, outside the quarantine
  argument refusal. That covers stdio and `/tools/call` with one check.
- **Bridge routes.** `requireBridgeAccess` checks each route separately (`/metrics`,
  `/guard/screen`, `/memory/rollback`, `/memory/quarantine`, `/governance/report`).
- **The principal for a call.** It travels in an AsyncLocalStorage. The bridge runs each
  request as its caller, and its body reader binds its callback (`AsyncResource.bind`), so
  the context survives the request stream. The stdio transport runs each message it delivers
  as the stdio principal. A call with no principal bound (a lost context, a background job)
  runs as `unbound`, which is refused everything; it never falls back to the stdio grants.

A refusal does the following:
- It returns `AccessDenied: principal "<id>" has no "<grant>" grant (<target>)`. On the
  bridge this is a 403, including a refused `/tools/call`.
- It happens before any read or write.
- It is written to the audit log as `access`, with the principal, transport, target,
  operations and reason. Consequential operations that are allowed are logged too.
- It is counted in `bpm_access_decisions_total{operation,result,via}`.

These are deliberately not a new `security_events` kind: the `audit.security_events` CHECK
constraint would need a migration for a new kind.

### Policy file

`BPM_ACCESS_POLICY` names a JSON file. The schema is strict:

```json
{ "version": 1, "name": "...", "stdio_principal": "...",
  "principals": { "<id>": { "grants": [...], "projects": [...], "key_env": "...",
                            "write_rate_per_min": 600, "description": "..." } } }
```

How the file is read and checked:
- It is read once through one file descriptor, at most 64 KiB, and refused when group or
  others can write it.
- `operator` is a reserved principal name.
- A `key_env` may not be `GOVERNANCE_API_KEY`, and two principals may not share one.
- An unreadable or invalid file **fails closed**: the stdio principal is refused everything,
  and only the operator key authenticates on the bridge.
- An unknown stdio principal is refused everything.

`access-policy.example.json` ships in the package, and a test validates it.

### Defaults

Without a policy file:
- The stdio principal `local` holds `read` and `write` since 4.0.0, and every grant with
  `BPM_ACCESS_DEFAULT=admin` (the default before 4.0.0).
- On the bridge, only the operator exists. 4.0.0 changed nothing there.

Some behaviour changes for everyone, policy file or not, and the CHANGELOG lists it: the
`memory_store` rate limit is keyed by principal (every `source` of one principal shares a
bucket), `verify_top` stamps only after its checks, recall promotion skips `observed` and
`generated` memories, derived memories are `decaying`, and a write that repeats what the same
principal recalled is flagged `self_reinforcement`.

`BPM_ACCESS_DEFAULT` takes `agent` or `admin`. Any other value is refused: every stdio call fails.
Docker Compose passes it from `.env` to the container, unset as empty, and the stdio copy the
Claude Code launcher starts inherits it.

No release before 4.0.0 announced the change in its log. So when neither a policy file nor the
variable is set, the server logs one line at start that names the change and the setting, and each
refusal for a missing grant ends with the same text. Setting the variable, to either value, ends both.

A session that nobody gave a project (no `CLAUDE_PROJECT`, working directory `/`) has the active
project `global`, where an `agent` may not write, so it could store nothing. Three ways were
considered:
1. Grant `global_write` to such a session. Rejected: every project recalls `global`.
2. Refuse and ask for `CLAUDE_PROJECT`. Rejected: a fresh install could not store.
3. **Chosen: give the session a project of its own, `no-project`** (`stdioProject`). It stores
   there and recalls that and `global`; it gets no grant for it. This holds for a stdio principal
   with `write`, without `global_write` and with projects `*`, from the default or from a policy
   file. An explicit `CLAUDE_PROJECT=global` stays refused, with the setting named, and is not
   moved silently. With `admin` nothing moves.

## Grant source: the Bulletproof authz broker

The gap report says: "Evaluate an external authorization broker before building it in."

**Evaluated:** bulletproof-authz-broker v0.5.0 (`POST /v1/decide`, the Python `PepClient` in
`src/aab/pep/`).

**Decision:** support it as an **opt-in second check**, not as the grant source by default.
Native grants are always evaluated. With `BPM_AUTHZ=broker`, every consequential operation
must also get a broker allow, the operator included. The two checks are ANDed.

### Why it fits

- **No broker change is needed.** The broker's request model allows only the surfaces
  `a2a | web | email | federation`; it has no memory surface. A memory operation is an agent
  invoking a capability, so it is sent as `surface: "a2a"` with capability `memory.<grant>`.
  The verbs are: forget `delete`, bulk `update`, rollback `retire`, quarantine `review`,
  global_write `create`, all_projects `read`, admin `invoke`. Each request also carries the
  consequence class (`irreversible` or `reversible`).
- **Reach is always stated.** The broker denies a request with no reach when the grant lists
  any reach, and a request with a reach when the grant lists none. Its only wildcard is a
  host-suffix `*.`. So the server sends:
  - `memory:<project>.project` for one project. A grant of `memory:*.project` covers every
    project, and `memory:alpha.project` covers one.
  - `memory:server` for operations that are not about a single project (rollback,
    quarantine review, admin tools, all-project recall).

  A project name that does not fit the broker's host grammar is refused without asking the
  broker.
- **Identity reuses what exists.** Over stdio, the server presents its own identity: the
  `AAB_AGENT_KEY_FILE` signer the A2A gateway already uses (a did:key PoP JWS). A bridge
  caller sends `X-AAB-Principal`. Without a principal, the request is refused.
- **The PEP is ported to TypeScript.** The broker's PEP is Python, so `src/authz-broker.ts`
  ports its contract:
  - The canonical JSON and the `request_digest` over the full model dump, with every optional
    field present as null. A golden digest computed with Python's encoder pins this.
  - An Ed25519 signature check against the pinned `AAB_NODE_ID`.
  - Checks on the digest and on a time-zone-aware expiry.
  - Refusal of an allow that carries obligations.
  - Fail-closed handling of a timeout, 5xx, 401, 403, 429 or a redirect.

### Why not the default

- **It is a new required service.** It needs a node key, a policy and a PEP token, and memory
  users run none of these today.
- **Every stdio client would need an AAB identity**, which today only A2A deployments have.
- **It adds a network hop with a fail-closed outcome** to every consequential operation.

Per the brief, a change that needs a new required service stays opt-in with a safe default.

### Live check

`scripts/amg-authz-broker-smoke.sh` sets up a real broker:
- It installs the broker from a checkout (`AAB_SRC`) or uses `aab` on PATH.
- It runs `aab init` in a temporary directory.
- It writes a policy with three enforce-mode agents: curator, scoped and agent.
- It starts `aab serve` on a random loopback port and stops it on exit.

The curator's broker grant includes `memory.global_write`, because `memory_forget` is not
confined to one project. It then checks the following against v0.5.0:

| Check | Result |
|---|---|
| curator forget, any project, and rollback (`memory:server`) | allowed |
| scoped forget in its own project | allowed |
| scoped forget in another project or with no project | denied by reach |
| agent forget, and curator all_projects | denied: capability |
| an agent key claiming the curator class | denied: identity not bound |
| a wrong PEP token | fails closed (401) |
| a decision checked against another node id | refused |
| server over stdio (`BPM_AUTHZ=broker`): memory_forget as agent | refused, nothing erased |
| server over stdio: memory_forget as curator | erases |
| bridge: operator key with no `X-AAB-Principal` | 403 |
| bridge: `X-AAB-Principal` as agent | 403 |
| bridge: `X-AAB-Principal` as curator | 200 |

The PEP and the broker therefore agree on the digest, the signature and the reach grammar.

## Rate-limit keying

The P1 spec noted: "The memory_store rate limit is keyed on the caller's source. A bridge
caller holding the governance key can rotate it."

The limiter key is now `principal:<id>`. A principal's `write_rate_per_min` overrides
`BPM_MEMORY_WRITE_RATE_PER_MIN` for that principal: `WriteRateLimiter.allow` takes a
per-key limit. The refusal reads `RateLimited: too many memory_store calls from principal
"<id>"`.

Behaviour change: a stdio session that used several sources now shares one bucket (default
120 per minute).

## Item 9: stop self-amplification

| Gap report ask | Before (main `eb5de02`) | Now |
|---|---|---|
| Only `verify_top` after an actual check | Stamped `last_verified_date` and verdict `pass` on the top hit unconditionally | `verifyTopCheck` runs four checks: `operator_trust` (provenance `user_confirmed`/`imported`), `not_quarantined`, `not_retired` (not retired or superseded), and `screen_clean` (the write screen in enforce mode finds nothing). If any fails, the answer is `{verdict: "unverified", reasons}` with no write. A pass stamps the memory as before and lists `checks`. |
| Exclude observed/generated from recall-count auto-promotion | Any memory reaching `access_count` 5 was copied to hot | `earnsRecallPromotion`: only `user_confirmed`/`imported` memories that are not quarantined |
| Do not write LLM-derived principles as permanent/verified | Facts, principles and heuristics were `permanent` and carried `last_verified_date` | `DERIVED_TEMPORAL = {temporal_class: "decaying"}`, with no verification stamp. Provenance stays `generated`, as it already was. |
| Self-reinforcement cool-down | None | After the writing principal has recalled something, `memory_store` searches only among the memories that principal recalled (at most the last 500) for one at or above `BPM_SELF_REINFORCEMENT_SIMILARITY` (0.92). Another principal's recalls are never compared or named. On a match: the payload and the answer carry `self_reinforcement {similar_to, score}`, `can_use_as_instruction` is false and `requires_user_confirmation` is true, and the audit row names the echoed id. The flag is advisory: a failed search does not block the write. |
| Project filter on `memory_organize`, refuse cross-project merges | No project filter; merges mixed projects | `project` and `include_all_projects` arguments. `summarize` and `merge` refuse a multi-project cluster (`CrossProject`; nothing written or deleted), and a memory with no project counts as its own project. The output carries the single project. |

## Item 10: project scope

| Gap report ask | Before | Now |
|---|---|---|
| Restrict writes to `global` to trusted principals or an explicit opt-in | Any caller could write `project: "global"`, which every project recalls | Needs the `global_write` grant. The default `local` principal has it, so there is no change without opt-in. |
| Restrict `include_all_projects` the same way | Any caller | Needs `all_projects` |
| Gateway writes carry a project | Already true: the n8n gateway stores through `/tools/call memory_store`, which stamps `args.project` or the active project | Unchanged; the gateway principal can now be limited to projects |
| Derived writes carry a project | Consolidation, organize summaries and merges carried none | `commonProject(sources)`: the project when every source shares one, none when sources are mixed (so a scoped recall never surfaces a cross-project derivation) |

## Review round 1

An independent review of the first commit returned 0 BLOCKER and 6 MAJOR findings. All six
are fixed, each with a test and a mutation control:

1. **A lost async context fell back to the stdio principal**, which holds every grant by
   default. Now the stdio transport binds its principal per message, and a call with none
   bound runs as `unbound` (refused everything).
2. **Split tools named their destructive mode** and treated anything else as a read. Now the
   read modes are listed and anything else needs the destructive grant.
3. **`memory_verify` stamped `last_verified_date` with no check under `write`**, so an agent
   could do directly what `verify_top` no longer allows. It now needs the new `verify` grant.
   `a2a_protocol` delegate and `agent_marketplace` install, publish and certify need `admin`.
   `workflow_author` and `meta_agent` stay `write`: they compile or propose locally and send
   nothing out.
4. **`memory_organize` traverse, link, unlink and prune trusted `project`** (also found by an
   automated review; see "Grants"). Those operations now have no project scope. A `project`
   argument now counts only for a tool whose handler confines itself to it, so the broker is
   asked with reach `memory:server` for the rest.
5. **`global_write` was checked only when the request named `global`.** Now a forget or bulk
   edit that is not confined to one other project needs it too.
6. **The self-reinforcement check used one process-wide recall history** and searched every
   project, so a writer could learn the id of a memory another principal recalled. Now it is
   per principal, and the search is limited to that principal's recalled ids.

Also fixed in this round:
- Canonical JSON sorts keys by code point, as Python does.
- An `AAB_URL` that is plain `http` to a non-loopback host is warned about at startup.
- An invalid `BPM_SELF_REINFORCEMENT_SIMILARITY` is logged.
- The policy-file permission message says `chmod 600`.
- The bridge rate-limit change is documented.

Tests were added for concurrent bridge requests by two principals and for the unbound
principal.

Deferred MINOR findings:
- **Binding a bridge key to an AAB identity.** Today any bridge key holder could replay an
  `X-AAB-Principal` header it captured, within the proof lifetime (300 s at most). A
  per-principal `aab_subject` field would close this.
- **Case-folding in the broker reach.** `Alpha` and `alpha` share one reach. The native grant
  is case-sensitive and ANDed with the broker, so the native check still tells them apart.
- **Observe-mode allows are honoured.** A signed `mode: "observe"` allow counts as an allow.
  That is the broker's rollout mode, and the Python PEP treats it the same way.
- **Recall-count promotion under `read`.** Promotion to hot is a write performed during a
  `read`. It now needs an operator-trusted memory, but a `reader` principal can still trigger
  it. The `verify_top` stamp needs `verify` (round 2).

## Review round 2

A second independent review returned 0 BLOCKER and 3 MAJOR findings. All three are fixed, each
with a test and a mutation control:

1. **`memory_store` with `supersedes` retired memories in any project.** Each target's project
   is now checked as a write in that project: a `global` target needs `global_write`, and a
   target with no project counts as unconfined. A project-limited principal cannot retire
   another project's memory. `memory_supersede` link and undo are unconfined writes and need
   `global_write`.
2. **The `verify` grant could be bypassed.** `memory_boost` stamps `last_verified_date`, so it
   now needs `verify`. A caller-chosen `last_verified_date` on `memory_store` is ignored without
   `verify`, and the store's own time is used instead. The `verify_top` stamp also needs
   `verify`: without it, the answer is `unverified` with reason `verify_grant`.
3. **A `memory_organize` cluster with no `project`, or with `include_all_projects`, was treated
   as scoped**, although it searches every project. It is now an all-projects call. It needs
   `all_projects`, and its summarize or merge also needs `global_write`.

Also fixed in this round:
- An empty `project` means the active project, as it does in the handlers.
- `TOOL_RULES` lookups use `Object.hasOwn`.
- A refused `project` is cut to 80 characters in the message.
- `AAB_URL` must be `https` unless the broker is on loopback. The bearer token never travels
  in cleartext.

Kept as they are, and why:
- **Rate limit per principal, with no policy file too.** Keeping a per-`source` key on default
  installs would keep the rotation escape that this task exists to close. Bridge callers that
  need their own bucket get their own key (documented in the CHANGELOG).
- **The scheduled organize workflow is unaffected.** It runs `cluster` with no action (a read)
  and a dry-run `prune`. Neither reaches the CrossProject refusal, and the operator holds
  every grant.
- **`memory_summarize` with mixed-project ids** still writes a summary with no project. The
  CHANGELOG's project-inheritance line names `memory_organize` and consolidation only.
- **Bridge routes `/metrics`, `/guard/screen` and `/governance/report`** have no project
  scope, so a project-limited bridge principal is refused them. The bridge needs
  `GOVERNANCE_API_KEY` to start, even when principal keys exist.

## Review round 3

A third independent review returned 0 BLOCKER and 3 MAJOR findings. All three are fixed, each
with a test and a mutation control:

1. **`contradiction_check` resolve retired any memory with `write` only.** Resolve retires the
   losing memory by id, in whatever project it lives. It is now an unconfined write, as
   `memory_supersede` link is, so it needs `global_write`. Detect stays a read.
2. **The broker was skipped on two `verify` paths.** A caller-chosen `last_verified_date` on
   `memory_store` and the `verify_top` stamp checked the native grant only. Both now go through
   the same access check as `memory_verify`, so with `BPM_AUTHZ=broker` the broker is asked for
   `memory.verify` too. A refusal drops the stamp (store) or answers `unverified` with reason
   `verify_grant` (recall).
3. **`episode` could write into `global` without `global_write`**, and consolidation then
   spread `global` to the memories it derived. `episode`, `learning`, `procedure` and
   `trajectory` stamp their records with `project` or the active project. When that is
   `global`, they need `global_write`. Consolidation no longer inherits `global`: memories
   derived from episodes that are all in `global` get no project.

Also fixed in this round:
- `stigmergy` decay is a bulk edit, like `stigmergy_decay`. `stigmergy` guidance is a read.
- A refused `supersedes` target is answered like a missing id (`SupersedesNotFound`). The
  message no longer names the target's project. The audit log keeps the real reason.
- A throw inside a bridge route's access check answers 500 instead of rejecting unhandled.
- Role names are looked up with `Object.hasOwn`, so `constructor` is an unknown grant.

## Review round 4

A fourth independent review returned 0 BLOCKER and 1 MAJOR finding, fixed with a test and a
mutation control:

1. **`memory_scratch` clear deleted working memory in bulk with `write` only.** With no
   `task_id` it deletes up to 1000 scratches across every task. `memory_scratch` is now split
   by operation: `read` and `list` are reads, `create`, `update` and `delete` are writes, and
   `clear` (with or without `task_id`) and any unknown operation are bulk. A bulk edit with no
   project also needs `global_write`. Nothing in the repo calls `clear`.

Also fixed in this round:
- A refused `supersedes` target is now checked inside `planSupersession`, before the
  not-found and retired checks. It is reported exactly as a missing id, with refused and
  missing ids listed together in request order, so a project-limited writer cannot tell
  whether an id exists in another project or was retired there.
- `learning`, `procedure` and `trajectory` have no `project` argument. Their rule now uses the
  active project only, so a `project` passed to them (which the handler ignores) no longer
  counts.
- The example policy's `n8n` principal holds `verify` and `all_projects` too, so it can run
  the shipped verify-sweep and weekly organize workflows.
- The docs no longer say nothing changes without opting in. They list the behaviour changes
  that apply to everyone. The Docker note covers `episode`, `learning`, `procedure` and
  `trajectory`, and "Not covered" now says a project-limited principal cannot stamp.

Kept as they are, and why:
- **A throw inside a bridge route's access check answers 500.** This is defensive. No path
  that makes `checkAccess` throw is known (broker failures are refusals, not throws), so it
  has no test.
- **Access audit rows for allowed consequential calls** are kept. An allowed `forget` or
  global write is exactly what an operator wants in the trail. The volume is noted under
  "Not covered".

## CodeQL alert #67 (js/file-access-to-http)

CodeQL flagged `brokerDecide` (`src/authz-broker.ts`, the `fetch` to `/v1/decide`): data read
from a file reaches an HTTP request. The flow:

- **What is read.** The PEP bearer token, from `AAB_PEP_TOKEN_FILE` (or `AAB_PEP_TOKEN`),
  through `readNamedSecret`, which enforces the secret-file permission rules. With
  `AAB_AGENT_KEY_FILE`, the stdio principal header is signed with that key. The header carries
  a signature and the public identity, never the key.
- **Where it goes.** Only to `AAB_URL + "/v1/decide"`, as the `Authorization: Bearer` header.
- **Who controls the URL.** Only the operator, through the `AAB_URL` environment variable,
  read once at startup. Tool arguments and bridge headers supply only the principal header,
  target and project, and those go in the JSON body, never in the URL.

This is the broker integration working as designed: the PEP must present its token to the
broker. The URL guards were tightened and each one has a test with a mutation control:
- `AAB_URL` must be `https`, or `http` only to a loopback host (`127.x.x.x`, `localhost`,
  `[::1]`). Look-alike hosts such as `localhost.attacker.example` and `127.0.0.1.nip.io` are
  refused. A URL with credentials, a query or a fragment is refused before the token is read.
- The loaded config is frozen, so nothing at runtime can repoint it.
- `redirect: "manual"`: a 3xx is a deny and is never followed, so the token cannot be
  forwarded to a `Location`.
- A test calls `brokerDecide` with a hostile target and project (URLs pointing at an attacker
  host). It checks that every request goes to `AAB_URL/v1/decide`, that the token appears only
  in the `Authorization` header, and that redirects are manual.

## Not covered

- **Cold-to-warm promotion on recall.** This path is separate from hot auto-promotion and is
  unchanged.
- **Dashboard routes.** The dashboard has its own login and edit path (P1 item 6).
- **Direct Qdrant writes by n8n workflows.** These are limited by the scoped Qdrant token and
  caught by the journal (D6.4). They do not pass through these grants.
- **Per-memory ACLs.** Read rules are per project, not per memory.
- **Single-memory write tools that take a memory id** (`pin_memory`, `memory_boost`,
  `memory_supersede` and others) are not checked against the target memory's project. A
  project-limited principal is refused them, because they have no project scope. An
  any-project principal with `write` can change a `global` memory through them.
- **Links between `global` memories.** The graph tools' project scope is recall's rule (that
  project or `global`), so a principal limited to one project can still `graph_store` a link
  between two `global` memories. The link changes no memory, but it does change how the
  graph walks from `global`.
- **The broker's `observe` mode.** It records would-be decisions; the PEP only acts on the
  verdict it is given.
- **Docker.** When the working directory has no basename, `ACTIVE_PROJECT` falls back to
  `global`. A `memory_store` or `episode` without `project`, and every `learning`,
  `procedure` and `trajectory` call, then writes into `global`, which needs `global_write`.
  Since 4.0.0 a stdio session without that grant works in `no-project` instead (see
  "Defaults"). A bridge principal without it still has to name a `project`.
- **`verify` for a project-limited principal.** The verify stamps (`memory_verify`,
  `memory_boost`, `last_verified_date`, `verify_top`) have no project scope, so a
  project-limited principal never stamps, even when it holds `verify`. This fails closed: the
  stamp is dropped, or recall answers `unverified` with reason `verify_grant`.
- **Access audit volume.** Every call that needs a consequential grant writes an `access`
  audit row, allowed or not, including the default admin's (under Docker, where the active
  project is `global`, that is every `memory_store`).

## Default access: decided

Since 4.0.0 the default for the stdio session without a policy file is `agent`
([#124](https://github.com/BulletproofSoftwareAI/bulletproof-memory/issues/124)). The 3.x releases
kept `admin` and documented `BPM_ACCESS_DEFAULT=agent` as the secure opt-in. The options considered:

1. **Keep `admin` and document `agent` (3.x).** No user breaks. Hardening is opt-in, one
   variable.
2. **Flip in the next major release (chosen for 4.0.0).** This is secure by default. Every
   user whose assistant runs forget, global writes or all-project recall must add a policy or
   set `admin`.
3. **Flip now with a deprecation warning.** This breaks within a minor release, which SemVer
   does not allow.
