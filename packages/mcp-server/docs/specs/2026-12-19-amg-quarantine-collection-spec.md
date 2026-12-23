# AMG P2 item 5: quarantine collection and `memory_quarantine` review

Status: implemented (ledger D6.3). Builds on the write guard from AMG P0/P1, which quarantined in place by setting `quarantine_status: "quarantined"`.

## Problem

Before this change, a write the guard quarantined was stored in its target collection with `quarantine_status: "quarantined"`, and every read path had to filter it out. One missed filter, whether in a new tool, a workflow, an export or a third-party reader of the collection, would serve the poisoned text. Releasing a memory was possible only from the dashboard. That release relabelled the memory in place without re-running the screen, and recorded nothing about the screen's result.

## Design

### The write path

`storePoint` screens every write to a guarded collection, as before. When the outcome is `quarantine` (enforce mode), the point is diverted:

- It is written to `memory_quarantine` (`QUARANTINE_COLLECTION`), with `quarantined_from` (the collection it was bound for) and `quarantined_at`. If the collection does not exist yet (an older deployment), it is created on the first diverted write.
- If the target collection already held a copy under that id, the copy is removed. Re-storing an id with content the screen quarantines therefore leaves no stale version serving.
- `memory_store` answers `stored_in: "memory_quarantine"` and `quarantined: true`. It skips supersession and causal edges for the write: a quarantined write must not retire the memories it names. It says so in `supersession_note`.
- In monitor mode the finding is recorded and the write is not diverted. That is the operator's opt-out, unchanged.

No read path searches `memory_quarantine`. `memory_recall`, the graph tools and the n8n gateway read only the memory collections, so a quarantined write is absent by construction rather than by filter. Tools that take a collection name (`data_sovereignty`, `memory_verify`, `contradiction_check`, `memory_prune` and the rest) are refused before they run when any argument whose name contains `collection` is not a plain collection name (`^[A-Za-z0-9_-]{1,255}$`: no `/`, `%`, `?` or `#`) or names `memory_quarantine` in any case. Independently, every Qdrant request the server makes refuses a collection path segment that is not a plain name, any `#`, and any path syntax the URL parser would rewrite (a backslash, a percent escape, a `.` or `..` segment, a control character or space, and any path whose parsed form differs from the path written); `process_lookup`, `agent_identity get` and `nhi_lifecycle get_record` also check their ids are point ids, so no argument can steer a request to another collection or endpoint. The check sits in the one wrapper every tool registration passes through, so a new tool gets it too.

A diverted write keeps no supersession lineage (`supersedes`, `previously`, `supersession_pending`), and the `store` audit row for it carries no text preview. The in-place `isQuarantined` filters stay, for memories quarantined before this change.

### Review: `memory_quarantine`

| Operation | MCP tool | Governance bridge `POST /memory/quarantine` |
|---|---|---|
| `list` (`limit` ≤ 500) | ids, `stored_in`, `quarantined_from`, rules, provenance, `created_at`, `content_sha256`, and `source_sha256` / `project_sha256` in place of the caller-written `source` and `project`; **no text the caller wrote** | the same with `source` and `project` as written, plus a credential-masked `preview` |
| `release` (`id`, `actor`, `content_sha256`, `note?`) | refused: "is an operator action" | runs |
| `reject` (`id`, `actor`, `reason`) | refused | runs |

The MCP caller has no principal, and the model is the party a poisoned write targets. So a tool call can see that something was quarantined, but can neither read it back nor release it. The bridge requires `x-api-key: GOVERNANCE_API_KEY`, checked in constant time before routing.

**Release**:

The request names the text the operator looked at: `content_sha256` as `list` returned it. When it is missing, or the memory has another text by now, the answer is 409 and nothing changes.

1. Re-runs the write screen with today's rules: `deps.screen` is the same `applyWriteGuard`. The screened content is what gets stored, so a credential an older screen missed is masked now.
2. Records the following on the memory:
   - `quarantine_status: "released"`;
   - `released_by` (the actor), `released_at` and `released_via` (`governance-bridge`);
   - `released_content_sha256` (of the screened content; this is the key the P1 operator-decision check uses);
   - `release_screen {version, outcome, rules, redacted, screened_at}`;
   - an optional `release_note`;
   - `can_use_as_instruction: false`.
3. Re-embeds if the screen changed the content, and stores the memory to its `quarantined_from` collection. The release uses the release fields so the screen does not divert it again; the re-screen result is still recorded. If the store would land it back in quarantine, the release is refused and the memory stays.
4. Checks the memory is still in quarantine. If a reject or an erasure removed it while the release was storing, the stored copy is taken back and the release answers 409. Otherwise it removes it from `memory_quarantine` and audits `quarantine_release` with the actor and the rules. When one of these steps cannot be read back, the release is audited all the same, and the answer says what is not known.

A release never grants trust. The memory comes back as evidence (`can_use_as_instruction: false`), and only the existing operator Confirm makes it instruction-grade.

**Reject** removes every copy of the id: the quarantined one, and any live copy in a memory collection (one that skipped the screen, such as a direct workflow write, or an older tier copy). It removes the live and legacy copies first, then the quarantined copy, then any live copy again (a release that stored in between). A reject that fails part-way therefore leaves the quarantined copy for a retry, and a release that stores after the reject finds the quarantined copy gone and takes its copy back. It audits `quarantine_reject` with the actor, the reason, the rules, the collections it removed from and the content's sha256; the text is never recorded.

**Legacy in-place quarantines** (`quarantine_status: "quarantined"` in a memory collection) are listed alongside. A release sets the same release fields on every copy, re-screened; a reject removes every copy.

### Erasure and the dashboard

- `ERASURE_COLLECTIONS` includes `memory_quarantine` in the server (`src/erasure.ts`) and in the dashboard (`app/main.py`), so `memory_forget` and the dashboard's delete reach it.
- The dashboard's Confirm and Release act in place on memory collections. They skip `memory_quarantine` and answer 404 for a memory held there, because releasing it in place would only relabel it inside the quarantine. It is reviewed on the bridge.
- `memgraph-link-import --links-collection` refuses `memory_quarantine`, like every other collection that erasure reaches.

## Definition of done (checks that run)

| # | Check | Command |
|---|---|---|
| Q1 | A quarantined write lands in `memory_quarantine`, never in recall; control write lands in `claude_memories`; monitor mode does not divert; supersedes not applied; a re-stored id loses its live copy; collection created on first use | `npx vitest run tests/quarantine-collection.test.ts` |
| Q2 | Release re-screens and records who: the released fields, `release_screen`, the memory moved as evidence; a newer screen masks on release; legacy in-place release; reject audit without text; 404 and 401 change nothing | same |
| Q3 | Over MCP: list without content; release/reject refused | same |
| Q4 | Erasure reaches the collection (server); dashboard erasure list and in-place routes | `npx vitest run tests/quarantine-collection.test.ts`; `pytest packages/dashboard/tests/test_confirm_release.py` |
| Q5 | Live: plant over MCP stdio, recall from a fresh process, release on the bridge, against a throwaway Qdrant | `scripts/amg-quarantine-smoke.sh` |
| Q6 | Full suite and tool contract (80 tools, minor bump) | `npm run test:ci`; `npm run contract:check -- --base-ref origin/main` |

## Known limits

- The `memory_quarantine` collection uses the same vector size as the memory collections and is searched by nothing. Its points keep their embedding, so a release that does not change the content needs no re-embed.
- Release is one memory at a time. A bulk review UI is not part of this item.
- `actor` is asserted by the key holder. The bridge key is the shared `GOVERNANCE_API_KEY`, which the Claude Code hooks, n8n workflows and the dashboard also hold, so "operator" means "holds that key". A separate operator key, or per-agent principals (P2 item 16), would narrow it.
- A reject removes copies under the same id only. Copies made under another id that name it as their source, summaries built from it, the Postgres cold row, Memgraph and earlier audit rows are left; `memory_forget` (erasure) reaches all of those. A reject that fails after removing the quarantined copy, during the final live-copy pass, cannot be retried by id (404); use erasure.
- A rollback (AMG P2 item 15) reads the memory collections, not `memory_quarantine`. A held write that a rollback's predicate matches is not retired, and a later release stores it live. Check open rollbacks before releasing.
- Erasure is not a review: `memory_forget` and `data_sovereignty cascading_delete` over MCP can erase a quarantined memory (erasure must reach every copy). They write their own erasure audit records.
- The dashboard's edit path still quarantines in place, and its Release still relabels an in-place quarantine without re-screening. Routing both through `POST /memory/quarantine` is follow-up work.
- `list` returns at most 500 rows with no paging.
- Release under `BPM_MEMORY_GUARD=off` is recorded as `release_screen.outcome: not_screened`. A legacy in-place release masks `content` only and keeps the existing vector.
- Writes the n8n workflows make with their own PUTs do not go through `storePoint`, so they are not screened or diverted. That was already true of the in-place quarantine. The gateway's `memory_store` webhook goes through the server and is diverted.
