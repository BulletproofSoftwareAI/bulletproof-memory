// Explicit erasure: remove every copy of a memory, pinned or not.
//
// A pin blocks automatic deletes only. An explicit erasure (memory_forget delete,
// data_sovereignty cascading_delete) overrides it and must leave no copy behind
// in the memory collections (ERASURE_COLLECTIONS):
// - the same id in every memory collection (a memory is routinely copied under
//   its id into the hot/warm/cold tiers, and recall reads the tiers);
// - every point that names the memory as the source of a copy made under a new
//   id: `original_id` (tier_transfer, memory_prune, memory_promote, predictive
//   preload, federation sync), `original_ids` (the whole copy lineage, so a copy
//   of a copy is found after the copy in between was moved away) or the older
//   `source_memory_id` (predictive preload before 1.1.9); and that copy's own id
//   in every collection, transitively;
// - summaries built from it: a memory_summarize summary (`summarized_from`), a
//   memory_organize cluster summary (`member_ids`) or merge (`source_ids`) is
//   rewritten without the erased memory's section and re-embedded, or deleted
//   when nothing is left. A derived point that cannot be split (a compacted or
//   LLM-written summary, an extracted fact or principle: `source_ids`,
//   `source_episode_ids`, `source_fact_ids`, `source_principle_ids`) is deleted.
//   A summary that names a rewritten or deleted summary is handled the same way.
//
// Ids have one canonical form (normalizePointId: a UUID in any spelling Qdrant
// accepts becomes lower-case hyphenated, an integer loses leading zeros). Every
// point write stores its id fields in that form (canonicalizeIdFields, applied
// by index.ts storePoint), and erasure never relies on Qdrant to match an id:
// it reads every point that has a link field set and compares the ids in
// canonical form, so a payload written before 1.1.10 in another spelling is
// still found.
//
// A collection that does not exist (Qdrant 404) holds no copy. Any other error
// is reported, never swallowed. Every erased id is re-read afterwards, and the
// collections are re-scanned once more for copies that landed mid-erasure, so a
// caller can tell a complete erasure from a partial one.
//
// A full erasure treats the Postgres cold tier (memory.memories_cold) as one more
// collection (withColdRows). When it does not answer, that is an error like any
// other: the erasure is not complete, and until it is repeated recall leaves out
// a row that the note of this erasure names (index.ts, deletion-note.ts).
//
// Not covered: the opt-in Postgres mirrors (STAGE_13_DUAL_WRITE:
// memory.episodes and memory.session_transcripts; STAGE_8_DUAL_WRITE: the audit
// log mirror), Memgraph nodes/edges, memory_links entries, the audit log (its
// earlier entries lose their text through stripAuditText below, which both
// erasure callers run after eraseMemory), and collections outside
// ERASURE_COLLECTIONS. A text built from memories at the same time looks at the
// note of this erasure itself (stored-text.ts storeDerived).

import { NUMBER, PROGRAM_FIELDS, compactionHeader, isProgramValue } from "./program-text.js";
import { EARLIER_WORDINGS, OPEN_DELETES, OpenDelete, type OpenDeleteDeps } from "./open-delete.js";
import { NOTE_ACTION, NOTE_COLLECTION, everyPoint, isBeingDeleted, noteEntry, partIsGoing, noteId, unfinishedDelete, unfinishedDeletes } from "./deletion-note.js";
import { dropWorkflowResults } from "./workflow-results.js";
import { asSystem, canSee, currentViewer, isOwnerField, ownerOf, withoutOwner } from "./visibility.js";
import { coldPoint, coldPointsWith, coldRowsLinked, coldTierConfigured, deleteColdPoint, rewriteColdPoint } from "./postgres-cold.js";
import { createHash } from "node:crypto";
import { fingerprint, valueFingerprint } from "./audit-text.js";
import { MAX_TRIES, asRead, removeAsRead, sameEntry, type StoreDeps } from "./stored-text.js";

/** label -> Qdrant collection: every collection memory_forget searches and deletes from. */
export const ERASURE_COLLECTIONS: Readonly<Record<string, string>> = Object.freeze({
  long_term: "claude_memories",
  short_term: "short_term_memory",
  working: "working_memory",
  hot: "memories_hot",
  warm: "memories_warm",
  cold: "memories_cold",
  learnings: "learnings",
  procedures: "procedures",
  trajectories: "trajectories",
  episodes: "episodes",
  // Consolidation writes heuristics here, each naming its principles in source_principle_ids.
  heuristics: "heuristics",
  // AMG P2 item 5: writes the screen quarantined, held for operator review.
  quarantine: "memory_quarantine",
});

export interface ErasureCollection { label: string; name: string }

export const ALL_ERASURE_COLLECTIONS: readonly ErasureCollection[] =
  Object.entries(ERASURE_COLLECTIONS).map(([label, name]) => ({ label, name }));

/** A label or a collection name from ERASURE_COLLECTIONS, as an ErasureCollection; null for anything else. */
export function erasureCollection(labelOrName: string): ErasureCollection | null {
  return ALL_ERASURE_COLLECTIONS.find((c) => c.label === labelOrName || c.name === labelOrName) ?? null;
}

type PointId = string | number;

/** What a delete covers and what it does not: part of its answer. The dashboard says the same (main.py _DELETE_COVERS), and docs/MCP-TOOLS.md has the details. */
export const DELETE_COVERS = "A delete covers the memory collections: every copy of the memory, its section in summaries and merges, what was extracted from it, what causal_debug and self_assess kept of it, and the text in earlier audit entries. Notes of other memories, and the log entry of an edit of another memory, lose what clearly quotes it; what may be a quote (20 characters in a row or more), or may also be the words of a memory you still have, stays and is named. If memory_organize of a version before this one merged a memory that was itself a merged one, the new merged memory does not name it: delete the ids it was made from (source_ids of the new merged memory). In a merged memory, the part of a memory that still exists itself stays and is named (parts_left), and a part that was made from several memories and cannot be told apart goes whole: the other memories whose text went with it, and that you have no memory of, are named (other_text_removed). Automatic workflows from before 3.1.0 write to the store directly and are not covered: import the new workflow files together with the update. In team mode, what the scheduled workflows made from the memory goes too (session recordings, trails, patterns, skills), and the next run makes it again from what is left. Not covered: session transcripts, in one-person use the results of the scheduled workflows (session recordings, discovered skills, predictive patterns), trajectories and episodes that tell the same in their own words, the world model, sandbox runs, tasks sent to other agents and their results (a2a_tasks), other copies in Postgres, Memgraph, and backups.";
/** Said when a delete could not begin. The dashboard says the same, and the next one too (main.py). */
export const NOTHING_REMOVED = "nothing was removed yet, repeat the delete: what it needs to finish could not be put on record. Until then the memory stays, but it is not moved, copied or put into a summary";
export const SEARCH_UNFINISHED = "The delete is incomplete: the memory is removed, but the search for quotes in other records is not finished. The text needed for it is kept internally until then. Repeat the delete to finish it; that also works when the memory is gone.";
/** Said instead while the rows of the cold tier could not be read or removed: then the memory may still be there. */
export const COLD_UNFINISHED = "The delete is incomplete: Postgres did not finish, so a row of the memory in the cold tier may be left. What the other collections held is removed. Repeat the delete to finish it; that also works when the memory is gone there.";
/** Said instead when a memory collection could not be read or changed. The dashboard says the same (main.py). */
export const COPY_MAY_BE_LEFT = "The delete is incomplete: a memory collection could not be read or changed (see errors), so a copy of the memory, or a summary with its text, may be left there. Repeat the delete to finish it; that also works when the memory is gone elsewhere.";
/** Said once, by the delete that closes an earlier one whose text nobody can know any more. */
export const TEXT_GONE = "The memory is gone, but quotes of it in other records could not be looked for: an earlier delete stopped before it had read the text, one with `collection` removed the last copy, or another delete of it finished at the same time, and the text is nowhere now. Search the memories for words from it and delete what you find. This delete is closed, and this is said only once";
/** The cold tier failed; an error names it by label or by name. */
export const coldFailed = (errors: ReadonlyArray<{ collection?: string }>): boolean => errors.some((e) => e.collection === COLD_TABLE.label || e.collection === COLD_TABLE.name);
/** A memory collection other than the cold tier failed in the removal itself, so that a copy may still be there. */
export const copyMayBeLeft = (results: ReadonlyArray<Pick<ErasureResult, "errors">>): boolean =>
  results.some((r) => r.errors.some((e) => ALL_ERASURE_COLLECTIONS.some((c) => c.name === e.collection_name && c.name !== COLD_TABLE.name)));
/** What the answer to a delete says while something is left to do. */
export const unfinishedText = (errors: ReadonlyArray<{ error: string; collection?: string }>, mayBeLeft: boolean): string => (mayBeLeft ? COPY_MAY_BE_LEFT : coldFailed(errors) ? COLD_UNFINISHED : errors.every((e) => e.error === TEXT_GONE) ? `${TEXT_GONE}.` : SEARCH_UNFINISHED);
const NOT_COMPARED = "the ids it had before could not be compared with those of other memories, so it was not deleted; repeat the delete";
export const INSEPARABLE = "this text was merged from several memories and does not show which part is from the deleted one, and one of these memories exists only there, so nothing was removed from it. Store the part you want to keep as a new memory, delete this merged one, then repeat the delete";
/** The same while it is not known whether the others still exist: then nobody is told to delete the text (main.py _INSEPARABLE_NOT_READ). */
export const INSEPARABLE_NOT_READ = "this text was merged from several memories and does not show which part is from the deleted one, and it could not be read whether the other memories still exist, so nothing was removed from it. Repeat the delete";
/** Said when only the record of a delete is missing: what was found is removed. */
export const NOTE_MISSING = "the record of this delete could not be written: what was found is removed, but a move at the same time may have left a copy; repeat the delete";

export interface ErasureDeps {
  getPoint: (collection: string, id: PointId) => Promise<unknown>;
  /** With `only`, a point is deleted only while it matches that condition. */
  deletePoints: (collection: string, ids: PointId[], only?: Record<string, unknown>) => Promise<void>;
  /** `offset` is inclusive (Qdrant scroll); `withPayload` may name the payload fields to return. */
  scrollPoints: (collection: string, filter?: Record<string, unknown>, limit?: number, offset?: PointId, withPayload?: boolean | string[]) => Promise<unknown[]>;
  /** Needed to rewrite a summary; without them a summary is reported as an error, not rewritten. */
  generateEmbedding?: (text: string) => Promise<number[] | null>;
  storePoint?: (collection: string, id: PointId, vector: number[], payload: Record<string, unknown>) => Promise<void>;
  /** Makes the collection of open-delete.ts when it is not there. */
  createCollection?: OpenDeleteDeps["createCollection"];
  /** Changes the note of a delete only while it is as it was read (index.ts replaceAuditEntry). */
  replaceAuditEntry?: (id: string, embedding: number[] | null, read: Record<string, unknown>, entry: Record<string, unknown>) => Promise<boolean>;
  /** Lets a long delete say that it is still at work (open-delete.ts renew). */
  changePayload?: OpenDeleteDeps["changePayload"];
  /** Stores the note of this delete (index.ts storeAuditEntry); without it, storePoint does. */
  storeAuditEntry?: (id: string, embedding: number[] | null, entry: Record<string, unknown>) => Promise<void>;
  /** Gives a point this vector while it matches `only`: before the rewrite of a summary, so that a repeat finds the summary when this failed. */
  changeVector?: (collection: string, id: string, vector: number[], only: Record<string, unknown>) => Promise<void>;
  /** The rewrite of a summary, only while it is as it was read (index.ts rewriteStored): false when it was changed. The server always gives it. */
  rewriteStored?: (collection: string, id: string, read: Record<string, unknown>, next: Record<string, unknown>, vector?: number[]) => Promise<boolean | "held">;
}

export interface ErasedPoint {
  /** The collection label (ERASURE_COLLECTIONS key, or the collection name when it has none). */
  collection: string;
  collection_name: string;
  id: string;
  /** "id": the erased memory's own id; "original_id": a copy made under another id. */
  via: "id" | "original_id";
  payload: Record<string, unknown>;
}

export interface DerivedPoint {
  collection: string;
  collection_name: string;
  id: string;
  /** The erased (or rewritten) id whose section was removed or replaced. */
  source_id: string;
  action: "rewritten" | "deleted";
  reason: string;
  /** The point's content before the rewrite or delete (never returned to callers). */
  old_content: string;
}

export interface ErasureResult {
  root_id: string;
  /** True when the id, or a copy of it, was found anywhere it could be read. */
  found: boolean;
  erased: ErasedPoint[];
  /** Summaries and other derived points rewritten or deleted because they held the memory's text. */
  derived: DerivedPoint[];
  errors: Array<{ collection: string; collection_name: string; id: string; error: string }>;
  /** Nothing was removed: what the erasure needs to finish could not be put on record. */
  not_started?: true;
  /** What is still to be looked for in other records (finishErasure), the finds of an earlier run included. */
  open: OpenDelete;
  /** Call it when the search in the other records is done: it removes the internal record and completes the note. "again": another run left more to look for. */
  finish: () => Promise<"done" | "again" | "open">;
  /** Whether the text of the memory itself was there to look for, now or on record. */
  textKnown: () => boolean;
  /** Every id this erasure covered, the ones the memory had before included. */
  ids: string[];
  /** Points still readable after the erasure. */
  still_present: Array<{ collection: string; collection_name: string; id: string }>;
  /** Merged texts that hold the memory's text, where nobody can tell which part it is: the memory is gone and the text has no sections. */
  inseparable: Array<{ collection: string; id: string; /** It could not be read whether the other memories still exist. */ not_read?: true }>;
  /** Text of other memories (`of`) that went from the merged text `id`: it was in one part with the deleted memory's, and the caller sees no memory with their ids. */
  also_removed: Array<{ collection: string; id: string; of: string[] }>;
  /** Memories whose text went like that, while it could not be read whether they are still there. */
  not_known: string[];
  /** A repeat left another memory alone that was stored under the asked id since. */
  newer_left?: boolean;
  /** Merged texts that keep the part of `part_of`, which came from the deleted memory, because that one is still a memory of its own. */
  parts_left: Array<{ collection: string; id: string; part_of: string }>;
}

const SCROLL_PAGE = 256;
const MAX_PASSES = 3;
const MAX_SCAN_PAGES = 100_000;
let maxScanPages = MAX_SCAN_PAGES;
const MAX_DERIVED_STEPS = 10_000;

/** Payload fields that name the memory a copy was made from. */
export const COPY_LINK_FIELDS = ["original_id", "original_ids", "source_memory_id"] as const;
/**
 * On a copy whose source lives on (a preload, a federation sync): the ids it got from that source. Every other
 * original_id is one the memory had itself before it was moved. A copy from before this field says by its other
 * fields that it is one; then none of its ids counts as its own.
 */
export const COPIED_IDS = "copied_ids";
const COPY_MARKS = ["source_memory_id", "preloaded_by_pattern", "sync_source"] as const;
/** Payload fields that name the memories a derived point (a summary, an extracted fact) was built from. */
export const DERIVED_LINK_FIELDS = [
  "summarized_from", "member_ids", "source_ids", "source_episode_ids", "source_fact_ids", "source_principle_ids",
] as const;
/**
 * On a derived point: [{ id, original_ids }], for each source that had other ids before (a memory that was moved) or was
 * itself built from others. It finds the source's section when an earlier id is erased, and never deletes a point.
 */
export const SOURCE_LINEAGE = "source_lineage";

const UUID_HYPHENATED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_SIMPLE = /^[0-9a-f]{32}$/i;

/** The 32 hex digits of a UUID spelled any way Qdrant accepts as a point id, or null. */
function uuidHex(s: string): string | null {
  // Qdrant 1.20 accepts (checked live): hyphenated or 32 hex digits in any case,
  // a hyphenated UUID in braces, and urn:uuid: (in lower case) before a
  // hyphenated UUID. It refuses partial hyphenation, braces around 32 digits,
  // an upper-case URN prefix and surrounding whitespace.
  let inner = s;
  if (s.length === 38 && s.startsWith("{") && s.endsWith("}")) inner = s.slice(1, -1);
  else if (s.startsWith("urn:uuid:")) inner = s.slice(9);
  else if (UUID_SIMPLE.test(s)) return s;
  return UUID_HYPHENATED.test(inner) ? inner.replace(/-/g, "") : null;
}

/**
 * The canonical form of a point id, the one shared function every id is
 * written and matched with: a UUID (in any spelling Qdrant accepts: any case,
 * no hyphens, braces, urn:uuid:) in lower-case hyphenated form, an integer
 * without leading zeros. Anything else is returned unchanged (Qdrant refuses
 * it as a point id).
 */
export function normalizePointId(id: unknown): string {
  const s = String(id);
  const hex = uuidHex(s);
  if (hex !== null) {
    const h = hex.toLowerCase();
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  if (/^\d+$/.test(s)) return s.replace(/^0+(?=\d)/, "");
  return s;
}

/**
 * An id value as it is stored in a payload field: a string id in canonical
 * form (normalizePointId); an integer stays an integer; anything that is not
 * an id is left as it is.
 */
export function canonicalIdValue(v: unknown): unknown {
  return typeof v === "string" ? normalizePointId(v) : v;
}

/** Payload fields that hold point ids in a given collection (beyond the link fields, which do everywhere). */
const COLLECTION_ID_FIELDS: Readonly<Record<string, readonly string[]>> = {
  memory_links: ["source_id", "target_id"],
  sovereignty_zones: ["memory_id"],
};

/**
 * `payload` with every id it stores in canonical form: the copy and derived
 * link fields in any collection, the two ends of a memory_links entry and a
 * sovereignty_zones record's memory_id. Applied on every point write
 * (index.ts storePoint), so an erasure finds the id whatever spelling a caller
 * used. Other fields, and an unchanged payload, are returned as they are.
 */
export function canonicalizeIdFields(collection: string, payload: Record<string, unknown>): Record<string, unknown> {
  let out = payload;
  for (const f of [...COPY_LINK_FIELDS, COPIED_IDS, ...DERIVED_LINK_FIELDS, ...(COLLECTION_ID_FIELDS[collection] ?? [])]) {
    if (!(f in payload)) continue;
    const v = payload[f];
    const next = Array.isArray(v) ? v.map(canonicalIdValue) : canonicalIdValue(v);
    if (Array.isArray(v) ? (next as unknown[]).some((x, i) => x !== v[i]) : next !== v) {
      out = out === payload ? { ...payload } : out;
      out[f] = next;
    }
  }
  return out;
}

/** The value to send to Qdrant for a normalised id: an integer id as a number when it fits. */
export function qdrantPointId(key: string): PointId {
  if (/^\d+$/.test(key)) {
    const n = Number(key);
    if (Number.isSafeInteger(n)) return n;
  }
  return key;
}
/** Whether the store can have a point under this (normalized) id. It answers a read by anything else with an error. */
export const isPointId = (key: string): boolean => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(key) || (/^\d+$/.test(key) && Number.isSafeInteger(Number(key)));

const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);

/** The canonical ids a payload's `fields` hold. */
export function namedIds(payload: Record<string, unknown> | undefined, fields: readonly string[]): string[] {
  if (!payload) return [];
  return fields.flatMap((f) => asArray(payload[f]))
    .filter((v): v is string | number => typeof v === "string" || typeof v === "number")
    .map(normalizePointId);
}

function namesId(payload: Record<string, unknown> | undefined, fields: readonly string[], key: string): boolean {
  return namedIds(payload, fields).includes(key);
}

/**
 * A filter selecting every point that has any of `fields` set. A Qdrant payload
 * match is an exact comparison, so a field written in another spelling (before
 * 1.1.10, ids were stored as the caller spelled them) cannot be matched by
 * value: erasure reads every point with a link field and compares the ids in
 * canonical form itself.
 */
export function anyFieldSet(fields: readonly string[]): Record<string, unknown> {
  return { should: fields.map((key) => ({ must_not: [{ is_empty: { key } }] })) };
}

// ── memory_links: what a link means ─────────────────────────────────────────
// The edge meanings every link reader uses (cascading_delete, memory_provenance
// trace, memory_trace, memory_impact):
//   derived_from, caused_by: source = the derived memory, target = its origin
//   informed:                source informed target
//   any other type:          read as written, source -> target
// A link "flows" from its origin to what came from it.

/** The edge types that make one memory derived from another (followed by cascading_delete). */
export const DERIVATION_EDGE_TYPES: ReadonlySet<string> = new Set(["derived_from", "caused_by", "informed"]);

/** A memory_links entry's type: edge_type, or relationship on links memory_organize wrote before 1.1.11. */
export function linkType(payload: Record<string, unknown> | undefined): string {
  const t = payload?.edge_type || payload?.relationship || payload?.relation;
  return typeof t === "string" ? t : "";
}

/**
 * The link's ends in canonical form, from origin to what came from it: for
 * derived_from and caused_by from target to source, for any other type from
 * source to target. null when an end is missing.
 */
export function linkFlow(payload: Record<string, unknown> | undefined): { from: string; to: string; type: string } | null {
  const s = payload?.source_id;
  const t = payload?.target_id;
  if ((typeof s !== "string" && typeof s !== "number") || (typeof t !== "string" && typeof t !== "number")) return null;
  const type = linkType(payload);
  const [from, to] = type === "derived_from" || type === "caused_by" ? [t, s] : [s, t];
  return { from: normalizePointId(from), to: normalizePointId(to), type };
}

/** The marker memory_store's causal-link writer puts on the links it infers from a similarity score (1.1.13). */
export const SIMILARITY_LINK_MARKER = { inferred_from: "similarity" } as const;

/**
 * A link memory_store inferred from a similarity score (index.ts
 * createCausalEdgesAsync), which is not derivation. From 1.1.13 such links
 * carry `inferred_from: "similarity"`. Links stored earlier are recognised by
 * the field only that writer sets: `evidence` (a sha256 prefix of the similar
 * memory's content) on an `auto_generated: true` link. The consolidation and
 * contradiction-resolution writers set auto_generated too, but never evidence.
 */
export function isSimilarityLink(payload: Record<string, unknown> | undefined): boolean {
  if (!payload) return false;
  if (payload.inferred_from === SIMILARITY_LINK_MARKER.inferred_from) return true;
  return payload.auto_generated === true && payload.evidence !== undefined && payload.evidence !== null;
}

/** The marker bulletproof-memory-memgraph-import puts on every link it copies from a Memgraph edge. */
export const IMPORTED_LINK_MARKER = { inferred_from: "memgraph-import" } as const;

/**
 * A link bulletproof-memory-memgraph-import copied from a Memgraph edge: marked
 * `inferred_from: "memgraph-import"`, or carrying the `imported_from: "memgraph"`
 * the importer always sets (it keeps an edge's own inferred_from). Memgraph
 * never held the markers (inferred_from, auto_generated, evidence) that tell a
 * similarity link from a derivation, so such a link is not an authoritative
 * derivation.
 */
export function isImportedLink(payload: Record<string, unknown> | undefined): boolean {
  if (!payload) return false;
  return payload.inferred_from === IMPORTED_LINK_MARKER.inferred_from || payload.imported_from === "memgraph";
}

/**
 * A link cascading_delete never follows, whatever its type: a similarity link
 * (isSimilarityLink) or a link copied from Memgraph (isImportedLink).
 */
export function isNonDerivationLink(payload: Record<string, unknown> | undefined): boolean {
  return isSimilarityLink(payload) || isImportedLink(payload);
}

/**
 * The lineage fields for a copy of the point with `payload` and id `sourceId`,
 * made under a new id: original_id is the point copied, original_ids every id
 * before it, so erasing any of them finds the copy.
 */
export function copyLineage(payload: Record<string, unknown> | undefined, sourceId: unknown): { original_id: string; original_ids: string[] } {
  const src = normalizePointId(sourceId);
  const prior = [...asArray(payload?.original_ids), ...asArray(payload?.original_id), ...asArray(payload?.source_memory_id)]
    .filter((v): v is string | number => typeof v === "string" || typeof v === "number")
    .map(normalizePointId);
  return { original_id: src, original_ids: [...new Set([...prior, src])] };
}

/** copyLineage for a copy whose source lives on. */
export function copyOfLiving(payload: Record<string, unknown> | undefined, sourceId: unknown): Record<string, unknown> {
  const lineage = copyLineage(payload, sourceId);
  return { ...lineage, [COPIED_IDS]: lineage.original_ids };
}

/** The ids this memory had itself before it was moved. */
export function ownEarlierIds(payload: Record<string, unknown> | undefined): string[] {
  const copied = payload?.[COPIED_IDS];
  if (!Array.isArray(copied) && COPY_MARKS.some((k) => payload?.[k])) return [];
  const others = new Set(namedIds(payload, [COPIED_IDS]));
  return namedIds(payload, ["original_id", "original_ids"]).filter((id) => !others.has(id));
}

// ── Summary formats ──────────────────────────────────────────────────────────
// The builders below are what memory_summarize and memory_organize write, and
// what erasure parses to remove one section, so the two cannot drift apart.

interface SectionFormat {
  /** The payload flag that marks the format, and the field listing one id per section. */
  flag: string;
  field: string;
  header: (n: number | string) => string;
  separator: string;
  marker: (i: number) => string;
}

export const SUMMARY_FORMAT: SectionFormat = {
  flag: "is_summary", field: "summarized_from",
  header: (n) => `[SUMMARIZED from ${n} memories]\n\n`, separator: "\n\n---\n\n", marker: (i) => `[${i}] `,
};
export const CLUSTER_SUMMARY_FORMAT: SectionFormat = {
  flag: "is_cluster_summary", field: "member_ids",
  header: (n) => `[CLUSTER SUMMARY - ${n} memories]\n\n`, separator: "\n\n", marker: (i) => `${i}. `,
};
export const MERGED_FORMAT: SectionFormat = {
  flag: "is_merged", field: "source_ids",
  header: () => "", separator: "\n\n---\n\n", marker: () => "",
};
const SECTION_FORMATS = [SUMMARY_FORMAT, CLUSTER_SUMMARY_FORMAT, MERGED_FORMAT];

/** The content a sectioned summary is stored with. */
export function buildSectioned(format: SectionFormat, sections: string[]): string {
  return format.header(sections.length) + sections.map((s, i) => (i ? format.separator : "") + format.marker(i + 1) + s).join("");
}

/** On a sectioned text: the digest of each section, in the order of its ids. It says where a section ends when the text itself could be read in two ways. */
export const SECTION_DIGESTS = "section_sha256";
/** SECTION_DIGESTS for a new text; {} when its sections and ids are not one to one. */
export const sectionDigests = (ids: readonly unknown[], sections: readonly string[]): Record<string, unknown> =>
  (ids.length === sections.length ? { [SECTION_DIGESTS]: sections.map(textDigest) } : {});

/**
 * `content` read as one section per digest, or null when it does not read so (it was edited since). Of the texts that
 * begin at one place only one has the digest, so nothing is tried twice: each separator is looked at once.
 */
export function markedSections(format: SectionFormat, content: string, digests: readonly unknown[]): string[] | null {
  const n = digests.length, first = format.header(n) + format.marker(1);
  if (n < 1 || !content.startsWith(first)) return null;
  const sections: string[] = [];
  let start = first.length;
  for (let i = 1; i <= n; i++) {
    const next = i < n ? format.separator + format.marker(i + 1) : null; // the last section runs to the end
    const hash = createHash("sha256");
    let read = start, end = -1;
    for (let at = next === null ? content.length : content.indexOf(next, start); at >= 0; at = next === null ? -1 : content.indexOf(next, at + 1)) {
      hash.update(content.slice(read, at));
      read = at;
      if (`sha256:${hash.copy().digest("hex")}` === digests[i - 1]) { end = at; break; }
    }
    if (end < 0) return null;
    sections.push(content.slice(start, end));
    start = end + (next?.length ?? 0);
  }
  return sections;
}

const MAX_SPLITS = 1000;

/**
 * Every way `content` reads as exactly `n` sections of `format` (a memory's own
 * text can contain a separator or a marker, so there can be more than one), or
 * null when there are too many to consider. For texts whose digests are missing or do not fit (markedSections).
 */
export function sectionSplits(format: SectionFormat, content: string, n: number): string[][] | null {
  if (n < 1) return [];
  const header = format.header(n);
  if (!content.startsWith(header)) return [];
  const body = content.slice(header.length);
  if (!body.startsWith(format.marker(1))) return [];
  const lead = (i: number) => (i > 1 ? format.separator : "") + format.marker(i); // section i is 1-based
  // The last place where each section can begin: from any earlier one the rest can be read too, so no way is a dead end.
  const last: number[] = [];
  for (let i = n, end = body.length; i > 1; i--) {
    const at = end - lead(i).length;
    end = last[i] = at < 0 ? -1 : body.lastIndexOf(lead(i), at);
    if (end < 0) return [];
  }
  // Without recursion: a memory can have more sources than there is room for calls. The texts are cut only when the number is known.
  const found: number[][] = [], at = [0, 0]; // at[i]: where section i begins
  const from = [0, lead(1).length]; // from[i]: where to look next for the begin of section i + 1
  for (let i = 1; i > 0;) {
    if (i === n) {
      found.push(at.slice(1, n + 1));
      if (found.length > MAX_SPLITS) return null;
      i--;
      continue;
    }
    const next = body.indexOf(lead(i + 1), from[i]);
    if (next < 0 || next > last[i + 1]) { i--; continue; }
    from[i] = next + 1;
    i++;
    at[i] = next;
    from[i] = next + lead(i).length;
  }
  return found.map((begins) => begins.map((begin, k) => body.slice(begin + lead(k + 1).length, begins[k + 1])));
}

export const lineageOf = (payload: Record<string, unknown> | undefined): Array<{ id: string; original_ids: string[]; made_from_several?: true }> =>
  asArray(payload?.[SOURCE_LINEAGE]).flatMap((r) => {
    const { id, original_ids, made_from_several: made } = (r ?? {}) as { id?: unknown; original_ids?: unknown; made_from_several?: unknown };
    return typeof id === "string" || typeof id === "number" ? [{ id: normalizePointId(id), original_ids: namedIds({ original_ids }, ["original_ids"]), ...(made ? { made_from_several: true as const } : {}) }] : [];
  });

/** What marks a text made from other memories. A copy keeps the marks of its source; that it names its source is none. */
const MADE_MARKS = [...DERIVED_LINK_FIELDS, SOURCE_LINEAGE, "section_sha256", "is_summary", "is_cluster_summary", "is_merged", "merged_from", "is_compacted", "abstraction_tier", "made_from_several"];
/** Whether the text of this memory was made from other memories (a summary, a merge, a fact, a principle): then its words can be theirs. */
export const madeFromSeveral = (payload: Record<string, unknown> | undefined): boolean => MADE_MARKS.some((k) => payload?.[k] !== undefined && payload[k] !== null && payload[k] !== false);

/** The source_lineage of a point built from `sources`; {} when none of them has another id to name or was itself made from others. */
export function sourceLineage(sources: ReadonlyArray<{ id: unknown; payload?: Record<string, unknown> }>): Record<string, unknown> {
  const records = sources.flatMap(({ id, payload }) => {
    const own = normalizePointId(id);
    const all = new Set([...namedIds(payload, [...COPY_LINK_FIELDS, ...DERIVED_LINK_FIELDS]), ...lineageOf(payload).flatMap((r) => [r.id, ...r.original_ids])]);
    all.delete(own);
    const made = madeFromSeveral(payload);
    return all.size > 0 || made ? [{ id: own, original_ids: [...all], ...(made ? { made_from_several: true } : {}) }] : [];
  });
  return records.length > 0 ? { [SOURCE_LINEAGE]: records } : {};
}

/**
 * The sources of a merge, one per section of its text. A source that is itself a merge brings its own sources
 * when its digests say where each section ends, or its text reads only one way: it is joined with the same
 * separator. Without digests that fit nobody can say whose words a section is.
 */
export function mergedSources(candidates: ReadonlyArray<{ id: unknown; payload?: Record<string, unknown> }>): Array<{ id: unknown; payload?: Record<string, unknown> }> {
  return candidates.flatMap((c) => {
    const ids = asArray(c.payload?.[MERGED_FORMAT.field]);
    const content = c.payload?.content;
    if (c.payload?.[MERGED_FORMAT.flag] !== true || typeof content !== "string" || ids.length === 0) return [c];
    const digests = asArray(c.payload[SECTION_DIGESTS]), marked = digests.length === ids.length ? markedSections(MERGED_FORMAT, content, digests) : null;
    const splits = marked ? [marked] : sectionSplits(MERGED_FORMAT, content, ids.length);
    if (splits?.length !== 1) return [c];
    const sections = splits[0], known = lineageOf(c.payload), sure = marked !== null;
    const earlier = [normalizePointId(c.id), ...namedIds(c.payload, COPY_LINK_FIELDS)]; // the ids of the merge that goes: who deletes it finds its sections by them
    return ids.map((id, i) => { const was = known.find((r) => r.id === normalizePointId(id)); return { id, payload: { content: sections[i], original_ids: [...new Set([...was?.original_ids ?? [], ...earlier])], ...(!sure || was?.made_from_several ? { made_from_several: true } : {}) } }; });
  });
}

type DerivedPlan =
  /** `removed`: the sections taken out, with the id each belongs to. */
  | { kind: "rewrite"; payload: Record<string, unknown>; content: string; removed: Array<{ id: string; content: string; sure: boolean }> }
  | { kind: "delete"; reason: string; removed?: Array<{ id: string; content: string; sure: boolean }>; /** Its sections could not be told apart. */ inseparable?: true }
  | { kind: "unchanged" };

/**
 * What to do with a derived point that names `target`: drop the target's
 * section (replacement null) or replace it with `replacement`. The point is
 * rewritten only when its text reads one way as one section per listed source
 * (when the erased text is known, the target's section must be that text);
 * otherwise it cannot be safely split and is deleted. The sections of `alsoGone`, sources that are being deleted
 * by somebody else, are dropped in the same step.
 */
export function planDerived(
  payload: Record<string, unknown>,
  target: string,
  oldContents: ReadonlySet<string>,
  replacement: string | null,
  alsoGone: ReadonlySet<string> = new Set(),
): DerivedPlan {
  const format = SECTION_FORMATS.find((f) => payload[f.flag] === true && namesId(payload, [f.field], target));
  if (!format) return { kind: "delete", reason: "derived content that cannot be split (not a sectioned summary)" };
  const ids = asArray(payload[format.field]);
  const positions = ids.map((v, i) => ((typeof v === "string" || typeof v === "number") && normalizePointId(v) === target ? i : -1)).filter((i) => i >= 0);
  const idAt = (i: number) => normalizePointId(ids[i] as string | number);
  const dropped = ids.flatMap((v, i) => ((replacement === null && positions.includes(i)) || (!positions.includes(i) && (typeof v === "string" || typeof v === "number") && alsoGone.has(normalizePointId(v))) ? [i] : []));
  const content = typeof payload.content === "string" ? payload.content : "";
  const digests = asArray(payload[SECTION_DIGESTS]);
  const marked = digests.length === ids.length ? markedSections(format, content, digests) : null;
  const splits = marked ? [marked] : sectionSplits(format, content, ids.length);
  if (marked) oldContents = new Set(); // else it was edited since
  // The digest shows whose text a section is; without one only its place does. The words of a source that was itself made from others are not its own.
  const made = new Set(lineageOf(payload).filter((x) => x.made_from_several).map((x) => x.id)), sure = (i: number) => marked !== null && !made.has(idAt(i));
  if (dropped.length === ids.length) return { kind: "delete", reason: "nothing left once the erased memory's section is removed", removed: splits?.length === 1 ? dropped.map((i) => ({ id: idAt(i), content: splits![0][i], sure: sure(i) })) : [] };
  if (!splits || splits.length === 0) return { kind: "delete", reason: "summary text cannot be split into one section per source", inseparable: true };
  const fitting = oldContents.size > 0 ? splits.filter((sec) => positions.every((i) => oldContents.has(sec[i]))) : splits;
  // Already updated (the same rewrite reached this point through another copy).
  if (fitting.length === 0 && replacement !== null && splits.some((sec) => positions.every((i) => sec[i] === replacement))) {
    return { kind: "unchanged" };
  }
  const rebuild = (sections: string[]) => {
    const keepIds: unknown[] = [];
    const keep: string[] = [];
    ids.forEach((v, i) => {
      if (dropped.includes(i)) return;
      keepIds.push(v);
      keep.push(positions.includes(i) ? replacement! : sections[i]);
    });
    return { keepIds, keep, text: buildSectioned(format, keep), removed: dropped.map((i) => ({ id: idAt(i), content: sections[i], sure: sure(i) })) };
  };
  // No part reads like the memory: it was edited since. Where the text splits one way only, its place still says which part it is.
  const outcomes = (fitting.length > 0 ? fitting : splits).map(rebuild);
  if (new Set(outcomes.map((o) => o.text)).size !== 1) {
    return { kind: "delete", reason: "summary text splits more than one way, so it cannot be split safely", inseparable: true };
  }
  const { keepIds, keep, text } = outcomes[0];
  return {
    kind: "rewrite",
    content: text,
    removed: outcomes.flatMap((o) => o.removed),
    payload: {
      ...payload, content: text, [format.field]: keepIds, erasure_rewritten_at: new Date().toISOString(),
      ...(payload[SECTION_DIGESTS] ? { [SECTION_DIGESTS]: keep.map(textDigest) } : {}),
      ...(dropped.length > 0 && payload[SOURCE_LINEAGE] ? { [SOURCE_LINEAGE]: lineageOf(payload).filter((r) => !dropped.some((i) => idAt(i) === r.id)) } : {}),
    },
  };
}

export function isMissingCollection(err: unknown): boolean {
  return err instanceof Error && /^Qdrant error: 404 /.test(err.message);
}
const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);

type Pt = { id?: unknown; payload?: Record<string, unknown> };

/** The memory's row in the Postgres cold tier, as far as the caller sees it. */
const coldRow = async (id: string): Promise<{ payload: Record<string, unknown> } | null> => (coldTierConfigured() ? coldPoint(id) : null);

/** The cold tier's table, as a collection of an erasure. */
const COLD_TABLE: ErasureCollection = { label: "postgres_cold", name: "memory.memories_cold" };
/** `deps` that also read and change the rows of COLD_TABLE. After one error it is not asked again: each try may take as long as a timeout. */
function withColdRows(deps: ErasureDeps): ErasureDeps {
  let error: unknown;
  const ask = async <T>(run: () => Promise<T>): Promise<T> => {
    if (error) throw error;
    try { return await run(); } catch (err) { error = err ?? new Error("Postgres did not answer"); throw error; }
  };
  return {
    ...deps,
    getPoint: (c, id) => (c === COLD_TABLE.name ? ask(() => coldPoint(String(id))) : deps.getPoint(c, id)),
    scrollPoints: (c, filter, limit, offset, fields) => (c === COLD_TABLE.name
      ? ask(() => coldPointsWith(fields as string[], limit ?? SCROLL_PAGE, offset === undefined ? undefined : String(offset))) : deps.scrollPoints(c, filter, limit, offset, fields)),
    deletePoints: async (c, ids, only) => {
      if (c !== COLD_TABLE.name) return deps.deletePoints(c, ids, only);
      const text = ((only as { must?: Array<{ key?: string; match?: { value?: unknown } }> } | undefined)?.must ?? []).find((m) => m.key === "content")?.match?.value;
      for (const id of ids) await ask(() => deleteColdPoint(String(id), text));
    },
    rewriteStored: async (c, id, read, next, vector) => {
      if (c === COLD_TABLE.name) return ask(() => rewriteColdPoint(id, read.content, next));
      if (deps.rewriteStored) return deps.rewriteStored(c, id, read, next, vector);
      await deps.storePoint!(c, qdrantPointId(id), vector!, next);
      return true;
    },
  };
}

/**
 * Whether the caller sees anything of this memory: the memory, a record that names it, or their own delete of it.
 * True when that cannot be read: then the delete meets the same error and reports it.
 */
export async function knownToCaller(deps: Pick<ErasureDeps, "getPoint" | "scrollPoints">, id: string): Promise<boolean> {
  const missingIsNull = (err: unknown): null => { if (isMissingCollection(err)) return null; throw err; };
  const names = { should: [...COPY_LINK_FIELDS, ...DERIVED_LINK_FIELDS, `${SOURCE_LINEAGE}[].original_ids`].map((key) => ({ key, match: { value: id } })) };
  try {
    if (await deps.getPoint(NOTE_COLLECTION, noteId(id)).catch(missingIsNull)) return true;
    for (const { name } of ALL_ERASURE_COLLECTIONS) {
      if (await deps.getPoint(name, qdrantPointId(id)).catch(missingIsNull)) return true;
      if ((await deps.scrollPoints(name, names, 1).catch(missingIsNull))?.length) return true;
    }
    if (!coldTierConfigured()) return false;
    const fields = [...COPY_LINK_FIELDS, ...DERIVED_LINK_FIELDS];
    return (await coldRowsLinked([id], [...fields, SOURCE_LINEAGE])).some((r) => canSee(currentViewer(), r.payload)
      && (r.id === id || namesId(r.payload, fields, id) || lineageOf(r.payload).some((x) => x.original_ids.map(normalizePointId).includes(id))));
  } catch {
    return true;
  }
}

/**
 * Whether a delete by the caller may leave its note on `id`: a note stops every move of the memory and lets the upkeep
 * take what is held of it. Not when somebody has it whose memory the caller does not see: under this id, or moved from
 * it while the caller sees nothing under the id itself. Always outside team mode.
 */
async function mayNote(deps: Pick<ErasureDeps, "getPoint" | "scrollPoints">, id: string): Promise<boolean> {
  const viewer = currentViewer();
  if (!viewer.team || viewer.system) return true;
  return asSystem(async () => {
    const row = await coldRow(id);
    if (row && !canSee(viewer, row.payload)) return false;
    let seen = row !== null, moved = false;
    for (const { name } of ALL_ERASURE_COLLECTIONS) {
      const there = await deps.getPoint(name, qdrantPointId(id)).catch((err: unknown) => { if (isMissingCollection(err)) return null; throw err; }) as Pt | null;
      if (there && !canSee(viewer, there.payload ?? {})) return false;
      seen ||= there !== null;
      const named = await everyPoint(deps, name, { should: COPY_LINK_FIELDS.map((key) => ({ key, match: { value: id } })) });
      moved ||= named.some((p) => !canSee(viewer, p.payload ?? {}));
    }
    return seen || !moved;
  });
}

/**
 * Erase memory `rootId` and every copy of it from `collections` (default: all of
 * ERASURE_COLLECTIONS), and rewrite or delete the summaries built from it. Unless
 * `limited`, its rows in the Postgres cold tier too.
 * Never throws for an error of a store: errors are returned.
 */
export async function eraseMemory(
  rawRootId: string,
  deps: ErasureDeps,
  collections: readonly ErasureCollection[] = ALL_ERASURE_COLLECTIONS,
  /** The caller asked for these collections only: the memory lives on in the others. */
  limited = false,
): Promise<ErasureResult> {
  const rootId = normalizePointId(rawRootId);
  // Where a memory can be, whatever the delete is limited to: `exists` asks there.
  const anywhere = coldTierConfigured() ? withColdRows(deps) : deps;
  const everywhere = [...new Map([...collections, ...ALL_ERASURE_COLLECTIONS, ...(coldTierConfigured() ? [COLD_TABLE] : [])].map((c) => [c.name, c])).values()];
  // First, so that no row is left to copy from when the points are gone.
  if (!limited && coldTierConfigured()) { deps = anywhere; collections = [COLD_TABLE, ...collections]; }
  const erased: ErasedPoint[] = [];
  const derived: DerivedPoint[] = [];
  const errors: ErasureResult["errors"] = [];
  const failed = new Set<string>(); // "collection\0id" already reported
  const fail = (c: ErasureCollection, id: string, err: unknown) => {
    const k = `${c.name}\u0000${id}`;
    if (failed.has(k)) return;
    failed.add(k);
    errors.push({ collection: c.label, collection_name: c.name, id, error: message(err) });
  };
  /**
   * Every point in `c` with any of `fields` set, read page by page to the end
   * (Qdrant cannot compare ids case-insensitively, so they are compared here in
   * canonical form). A missing collection holds none; any other error is
   * reported and the collection is treated as unread (null).
   */
  const scanLinked = async (c: ErasureCollection, fields: readonly string[], also: readonly string[] = []): Promise<Pt[] | null> => {
    const out: Pt[] = [];
    let offset: PointId | undefined;
    for (let page = 0; page < MAX_SCAN_PAGES; page++) {
      let pts: Pt[];
      try {
        pts = await deps.scrollPoints(c.name, anyFieldSet(fields), SCROLL_PAGE, offset, [...fields, ...also]) as Pt[];
      } catch (err) {
        if (isMissingCollection(err)) return out;
        fail(c, rootId, err);
        return null;
      }
      // The offset is inclusive: the previous page's last point comes back first.
      for (const p of pts) if (p?.id !== undefined && (offset === undefined || normalizePointId(p.id) !== normalizePointId(offset))) out.push(p);
      const last = pts[pts.length - 1]?.id as PointId | undefined;
      if (pts.length < SCROLL_PAGE || last === undefined || (offset !== undefined && normalizePointId(last) === normalizePointId(offset))) return out;
      offset = last;
    }
    fail(c, rootId, new Error(`more than ${MAX_SCAN_PAGES} pages of linked points; not every one was read`));
    return null;
  };

  /** collection name -> canonical id named in `fields` -> the canonical ids of the points naming it. */
  type LinkIndex = Map<string, Map<string, Set<string>>>;
  /** A point's canonical id -> the ids that memory had itself before it was moved (every copy index adds to it). */
  const own = new Map<string, Set<string>>();
  /** Per point that names an earlier id: the earliest and the latest date it was made; no limit where one cannot be read. */
  const made = new Map<string, [number, number]>();
  /** An id a memory of this delete had before it was moved -> when that memory was made. In a repeat, every id of the delete, the asked one too -> when it began. */
  const until = new Map<string, number>();
  const earlierIds = (id: string): Iterable<string> => {
    const ids = isLater(id, made.get(id)?.[0] ?? -Infinity) ? [] : own.get(id) ?? []; // those of another memory that has this id now are its own
    for (const k of ids) if (k !== rootId) until.set(k, Math.max(until.get(k) ?? -Infinity, made.get(id)?.[1] ?? Infinity));
    return ids;
  };
  /**
   * A copy keeps the date of its memory. What was made later under an earlier id (a scratch key that was used again), or
   * was copied from that, is another memory. Without a readable date on both sides it counts as a copy, and goes.
   */
  const isLater = (k: string, madeAt: number): boolean => madeAt > (until.get(k) ?? Infinity);
  /** The copies that name `id` in this index, without those of another memory that had the id later. */
  const copiesIn = (byId: Map<string, Set<string>> | undefined, id: string): string[] => [...(byId?.get(id) ?? [])].filter((cid) => !isLater(id, made.get(cid)?.[0] ?? -Infinity));
  /** An id that another memory has, or was moved from -> when that one was made. No new note is left on it, which would stop that one too. */
  const reused = new Map<string, number>();
  const isReused = async (k: string): Promise<boolean> => {
    if (reused.has(k) || !until.has(k)) return reused.has(k);
    const found = (at: number) => { if (isLater(k, at)) reused.set(k, Math.min(reused.get(k) ?? Infinity, at)); };
    for (const c of collections) {
      const p = await anyPoint(c.name, qdrantPointId(k)).catch((err: unknown) => { if (!isMissingCollection(err)) linksUnread = true; return null; }) as Pt | null;
      if (p) found(Date.parse(String(p.payload?.created_at)));
    }
    for (const [cid, ids] of own) if (ids.has(k)) found(made.get(cid)?.[0] ?? -Infinity);
    return reused.has(k);
  };
  /** Keeps when this copy was made, and the ids its memory had before it was moved. */
  const learn = (pid: string, payload: Record<string, unknown> | undefined): void => {
    const at = Date.parse(String(payload?.created_at)), was = made.get(pid) ?? [Infinity, -Infinity];
    made.set(pid, Number.isNaN(at) ? [-Infinity, Infinity] : [Math.min(was[0], at), Math.max(was[1], at)]);
    for (const k of ownEarlierIds(payload)) (own.get(pid) ?? own.set(pid, new Set()).get(pid)!).add(k);
  };
  /** A collection could not be read: another memory in it may have an earlier id of this one by now. */
  let linksUnread = false;
  const indexCopies = async (): Promise<LinkIndex> => {
    const index: LinkIndex = new Map();
    linksUnread = false;
    for (const c of collections) {
      const byId = new Map<string, Set<string>>();
      const linked = await scanLinked(c, COPY_LINK_FIELDS, [COPIED_IDS, ...COPY_MARKS, "created_at"]);
      if (!linked) linksUnread = true;
      for (const p of linked ?? []) {
        const pid = normalizePointId(p.id);
        learn(pid, p.payload);
        for (const k of namedIds(p.payload, COPY_LINK_FIELDS)) (byId.get(k) ?? byId.set(k, new Set()).get(k)!).add(pid);
      }
      index.set(c.name, byId);
    }
    return index;
  };

  const handedOver = new Set<string>();
  /** Before a point is taken out or loses sections: what it has of other memories that are being deleted goes to them. */
  const handOver = async (c: ErasureCollection, pid: string, payload: Record<string, unknown>, target = rootId, only?: ReadonlySet<string>) => {
    // A limited delete leaves it to a full one of the same memory that is at work, too: that one may have read an older text.
    const mine = limited ? new Set<string>() : new Set([rootId, target, ...seen, ...doomed, ...noted]), k = `${c.name}\u0000${pid}\u0000${JSON.stringify(payload.content ?? null)}`;
    if (handedOver.has(k)) return;
    await leaveTexts(deps as LeaveDeps, pid, payload, mine, only);
    handedOver.add(k);
  };
  const startedAt = new Date().toISOString(), noted = new Set<string>();
  const open = new OpenDelete(deps, rootId, startedAt, limited ? collections.map((c) => c.name).join(",") : undefined);
  deps = stillAtWork(deps, () => [open]);
  const anyPoint = deps.getPoint;
  deps = { ...deps, getPoint: async (c, id) => {
    const p = await anyPoint(c, id) as Pt | null;
    return p && isLater(normalizePointId(id), Date.parse(String(p.payload?.created_at))) ? null : p;
  } };
  const textsOf = (id: string, payload: Record<string, unknown> | undefined): ErasedText[] => {
    const t = payloadText(id, payload ?? {});
    return id === rootId ? [t] : [t, { id: rootId, tags: t.tags }];
  };
  const finish: ErasureResult["finish"] = async () => {
    if (errors.length > 0 || still_present.length > 0) return "open";
    try {
      if (!(await open.close())) return "again";
    } catch (err) {
      errors.push({ collection: OPEN_DELETES, collection_name: OPEN_DELETES, id: rootId, error: message(err) });
      return "open";
    }
    for (const id of [...noted]) await note(id, new Date().toISOString());
    if (lost && !ownTextKnown()) errors.push({ collection: OPEN_DELETES, collection_name: OPEN_DELETES, id: rootId, error: TEXT_GONE });
    // Another delete may have left a text just before it could see that this one is done (leaveTexts looks after it wrote).
    try {
      if (!(await open.close())) return "again";
    } catch (err) {
      errors.push({ collection: OPEN_DELETES, collection_name: OPEN_DELETES, id: rootId, error: message(err) });
    }
    return errors.some((e) => e.error !== TEXT_GONE) ? "open" : "done";
  };
  const still_present: ErasureResult["still_present"] = [], inseparable: ErasureResult["inseparable"] = [];
  const also_removed: ErasureResult["also_removed"] = [], parts_left: ErasureResult["parts_left"] = [], not_known: string[] = [];
  const result = (ids: Iterable<string>, more: Partial<ErasureResult> = {}): ErasureResult =>
    ({ ids: [...new Set([...ids, ...open.ids])], root_id: rootId, found: erased.length > 0 || seen.size > 1 || derived.length > 0 || open.resumed, erased, derived, errors, still_present, inseparable, also_removed, parts_left, not_known, newer_left: reused.has(rootId), open, finish, textKnown: ownTextKnown, ...more });
  /** Whether the text of `id` was read from the memory itself, now or by an earlier run. */
  const textKnown = (id: string) => open.texts.some((t) => t.id === id && !t.earlier && (typeof t.content === "string" || (t.texts?.length ?? 0) > 0));
  const ownTextKnown = (): boolean => [rootId, ...doomed, ...noted, ...seen].some(textKnown);
  const whatIsLeft = async (ids: Iterable<string>) => {
    for (const id of ids) for (const c of collections) {
      try {
        if (await deps.getPoint(c.name, qdrantPointId(id))) still_present.push({ collection: c.label, collection_name: c.name, id });
      } catch (err) {
        if (!isMissingCollection(err)) fail(c, id, err);
      }
    }
  };
  const notStarted = async (ids: Iterable<string>, err: unknown) => {
    errors.push({ collection: OPEN_DELETES, collection_name: OPEN_DELETES, id: rootId, error: `${NOTHING_REMOVED} (${message(err)})` });
    await whatIsLeft(ids);
    return result(ids, { found: true, not_started: true });
  };

  // 1. The id and its copies, transitively.
  const seen = new Set<string>([rootId]), doomed = new Set<string>(), roots = [rootId];
  const contents = new Map<string, Set<string>>(); // id -> erased content, for summary sections
  const queue: string[] = [rootId];
  const drain = async (copies: LinkIndex) => {
    while (queue.length > 0) {
      const id = queue.shift()!;
      for (const c of collections) {
        const read = () => deps.getPoint(c.name, qdrantPointId(id)) as Promise<Pt | null>;
        let point: Pt | null;
        try {
          point = await read();
        } catch (err) {
          if (!isMissingCollection(err)) fail(c, id, err);
          continue;
        }
        try {
          // It goes only as it was read: the text of an edit in between is searched for too.
          for (let tries = 0; point; tries++) {
            if (tries >= MAX_TRIES) throw new Error("it kept changing while it was deleted; repeat the delete");
            const payload: Record<string, unknown> = point.payload ?? {};
            const onRecord = reused.has(id) ? [] : [id];
            // An id it had before that the scan did not show: only this point says it, so it is on record before the point goes.
            if (ownEarlierIds(payload).some((k) => !own.get(id)?.has(k))) {
              learn(id, payload);
              for (const k of earlierIds(id)) if (!(await isReused(k))) onRecord.push(k);
            }
            if (linksUnread && ownEarlierIds(payload).length > 0) throw new Error(NOT_COMPARED);
            await open.keep(onRecord, textsOf(id, payload)); // before it is gone
            await handOver(c, id, payload);
            const text = payload.content;
            if (typeof text === "string") (contents.get(id) ?? contents.set(id, new Set()).get(id)!).add(text);
            await deps.deletePoints(c.name, [qdrantPointId(id)], asRead(payload));
            point = await read();
            if (point && JSON.stringify(asRead(point.payload ?? {})) !== JSON.stringify(asRead(payload))) continue;
            erased.push({ collection: c.label, collection_name: c.name, id, via: id === rootId ? "id" : "original_id", payload }); // one that is still there is reported below
            break;
          }
        } catch (err) {
          fail(c, id, err);
        }
        // What is left under an id this memory had before it was moved: a copy in the hot tier, a preload.
        for (const cid of earlierIds(id)) {
          if (!noted.has(cid) && !(await isReused(cid))) { await note(cid); await note(rootId); }
          if (!seen.has(cid)) { seen.add(cid); queue.push(cid); }
        }
        // Copies made under another id that name this one as their source.
        for (const cid of copiesIn(copies.get(c.name), id)) {
          if (!seen.has(cid)) { seen.add(cid); queue.push(cid); }
        }
      }
    }
  };

  // 2. A final re-scan: a copy made while the erasure ran (a tier transfer, a
  // recall promotion) may have landed in a collection already scanned.
  const rescan = async (): Promise<{ late: Array<{ c: ErasureCollection; id: string }>; copies: LinkIndex }> => {
    const copies = await indexCopies();
    const late: Array<{ c: ErasureCollection; id: string }> = [];
    for (const c of collections) {
      for (const source of copies.get(c.name)?.keys() ?? []) {
        if (!seen.has(source)) continue;
        for (const cid of copiesIn(copies.get(c.name), source)) if (!seen.has(cid) && !late.some((f) => f.id === cid)) late.push({ c, id: cid });
      }
    }
    return { late, copies };
  };

  // 3. Summaries and other derived points built from an erased id: every point
  // with a derived link field is read once, and each one that names an erased
  // (or rewritten) id is re-read before it is changed.
  let derivedIndex: LinkIndex = new Map();
  /** An earlier id of a source -> the ids under which derived points name that source. */
  const sourceNames = new Map<string, Set<string>>();
  /** The same, one entry per derived point and source. */
  let parts: Array<{ c: ErasureCollection; pid: string } & ReturnType<typeof lineageOf>[number]> = [];
  const indexDerived = async () => {
    derivedIndex = new Map();
    sourceNames.clear();
    parts = [];
    for (const c of collections) {
      const byId = new Map<string, Set<string>>();
      for (const p of (await scanLinked(c, [...DERIVED_LINK_FIELDS, SOURCE_LINEAGE], ["created_at"])) ?? []) {
        // What was made after another memory got the id was made from that one.
        const ofOther = (k: string) => Date.parse(String(p.payload?.created_at)) >= (reused.get(k) ?? Infinity);
        for (const k of namedIds(p.payload, DERIVED_LINK_FIELDS)) if (!ofOther(k)) (byId.get(k) ?? byId.set(k, new Set()).get(k)!).add(normalizePointId(p.id));
        for (const r of lineageOf(p.payload)) {
          const original_ids = r.original_ids.filter((k) => !ofOther(k));
          parts.push({ c, pid: normalizePointId(p.id), ...r, original_ids });
          for (const k of original_ids) (sourceNames.get(k) ?? sourceNames.set(k, new Set()).get(k)!).add(r.id);
        }
      }
      derivedIndex.set(c.name, byId);
    }
  };
  /** Whether the caller sees a memory with this id in any collection, one the delete is not for included. Null when one could not be read (reported). */
  const exists = async (id: string): Promise<boolean | null> => {
    let known = true;
    for (const c of everywhere) {
      try {
        if (await anywhere.getPoint(c.name, qdrantPointId(id))) return true;
      } catch (err) {
        if (!isMissingCollection(err)) { fail(c, id, err); known = false; }
      }
    }
    return known ? false : null;
  };
  // Copies still found after the last pass were never erased: reported in still_present.
  let unreached: Array<{ c: ErasureCollection; id: string }> = [];
  const rewritten: Array<{ c: ErasureCollection; id: string; target: string; dropped: boolean }> = [];
  const deletedDerived: Array<{ c: ErasureCollection; id: string }> = [];
  let steps = 0;
  /**
   * Take `target` out of every derived point that names it, or give its section the text `replacement`.
   * The points built from such a point come first, and it is changed only when they are done: until then
   * it names `target`, so an erasure that is repeated finds what is left. False when something is left.
   */
  const reviseAll = async (target: string, old: ReadonlySet<string>, replacement: string | null, above: ReadonlySet<string>): Promise<boolean> => {
    let done = true;
    for (const c of collections) {
      for (const pid of derivedIndex.get(c.name)?.get(target) ?? []) {
        if (above.has(pid)) continue; // two points that name each other
        const planned = new Set<string>();
        let state: "done" | "changed" | "failed" = "changed";
        // Another delete or an edit may change the point meanwhile: then it is read and planned again.
        for (let tries = 0; state === "changed" && tries < MAX_TRIES; tries++) state = await revise(c, pid, target, old, replacement, above, planned);
        if (state === "changed") {
          unreached.push({ c, id: pid });
          fail(c, pid, new Error("the summary kept changing while the erased text was removed from it and may still hold it; retry the erasure"));
        }
        if (state !== "done") done = false;
      }
    }
    return done;
  };
  /** One attempt at one derived point. "changed": somebody changed it since it was read. */
  const revise = async (
    c: ErasureCollection, pid: string, target: string, old: ReadonlySet<string>, replacement: string | null, above: ReadonlySet<string>, planned: Set<string>,
  ): Promise<"done" | "changed" | "failed"> => {
    if (++steps > MAX_DERIVED_STEPS) {
      fail(c, pid, new Error("too many summaries are built from each other; retry the erasure"));
      return "failed";
    }
    try {
      const p = await deps.getPoint(c.name, qdrantPointId(pid)) as Pt | null;
      if (!p || !namesId(p.payload, DERIVED_LINK_FIELDS, target)) return "done";
      const payload = p.payload ?? {};
      const before = typeof payload.content === "string" ? payload.content : "";
      // Another delete may be at work on this point for another source. Taking out both in one step, neither waits for the other.
      const alsoGone = new Set<string>();
      for (const id of namedIds(payload, DERIVED_LINK_FIELDS)) if (id !== target && await partIsGoing(deps, id, payload.created_at)) alsoGone.add(id);
      const plan = planDerived(payload, target, old, replacement, alsoGone);
      if (plan.kind === "unchanged") return "done";
      const unknown = replacement === null && !textKnown(target);
      const lastOf = plan.kind === "delete" && plan.inseparable ? unknown || await isLastOf(payload, target) : false;
      if (lastOf !== false) {
        const known = inseparable.find((x) => x.id === pid && x.collection === c.label);
        if (!known) inseparable.push({ collection: c.label, id: pid, ...(lastOf === null ? { not_read: true as const } : {}) });
        else if (lastOf) delete known.not_read;
        fail(c, pid, new Error(lastOf ? INSEPARABLE : INSEPARABLE_NOT_READ));
        return "failed";
      }
      // A section is on record before it is taken out, for the search in other records: it may be an older wording, or the
      // only one left. Of a text that shows no parts nobody can say what in it is the erased one's: it is
      // on record whole, `along`, so that what quotes it is named.
      const last = (plan.removed ?? []).filter((x) => x.content && !old.has(x.content)).map(sectionText);
      if (plan.kind === "delete" && !plan.removed?.length) { const { id, content, texts } = payloadText(pid, payload); last.push({ id, content, texts, along: true }); }
      await open.keep([], last, [pid]); // its id too: records about it may quote the erased text
      if (plan.kind === "delete" || alsoGone.size > 0) await handOver(c, pid, payload, target, plan.kind === "delete" ? undefined : alsoGone);
      const next = plan.kind === "rewrite" ? plan.content : null;
      // An attempt before this one may have given the points above another text.
      if (!(await reviseAll(pid, new Set([before, ...planned]), next, new Set([...above, pid])))) return "failed";
      if (next !== null) planned.add(next);
      if (plan.kind === "rewrite") {
        const vector = deps.generateEmbedding && (deps.rewriteStored || deps.storePoint) ? await deps.generateEmbedding(plan.content).catch(() => null) : null;
        if (!vector) throw new Error("summary holds the erased text and could not be re-embedded for the rewrite; retry the erasure");
        if (deps.rewriteStored) {
          if (c.name !== COLD_TABLE.name) await deps.changeVector?.(c.name, pid, vector, asRead(payload));
          if (await deps.rewriteStored(c.name, pid, payload, canonicalizeIdFields(c.name, plan.payload), vector) === false) return "changed";
        } else await deps.storePoint!(c.name, qdrantPointId(pid), vector, plan.payload);
        derived.push({ collection: c.label, collection_name: c.name, id: pid, source_id: target, action: "rewritten", reason: replacement === null ? "erased memory's section removed" : "a rewritten summary's section updated", old_content: before });
        rewritten.push({ c, id: pid, target, dropped: replacement === null });
      } else {
        await deps.deletePoints(c.name, [qdrantPointId(pid)], asRead(payload));
        const now = await deps.getPoint(c.name, qdrantPointId(pid)) as Pt | null;
        if (now && JSON.stringify(asRead(now.payload ?? {})) !== JSON.stringify(asRead(payload))) return "changed";
        derived.push({ collection: c.label, collection_name: c.name, id: pid, source_id: target, action: "deleted", reason: plan.reason, old_content: before });
        deletedDerived.push({ c, id: pid }); // one that is still there is reported below
      }
      return "done";
    } catch (err) {
      if (isMissingCollection(err)) return "done";
      fail(c, pid, err);
      return "failed";
    }
  };

  /** Whether this text is all that is left of another memory it was made from: then it does not go because of `target`. Null when none is known to be gone and one could not be read. */
  const isLastOf = async (payload: Record<string, unknown>, target: string): Promise<boolean | null> => {
    let last: false | null = false;
    for (const id of namedIds(payload, DERIVED_LINK_FIELDS)) {
      if (id === target || seen.has(id) || doomed.has(id) || await partIsGoing(deps, id, payload.created_at)) continue;
      const there = await exists(id);
      if (there === false) return true;
      if (there === null) last = null;
    }
    return last;
  };

  // A summary may name the memory by an id it had before it was moved. Only the memory says which one that was, so
  // these summaries come first: when one of them fails, nothing is deleted and a repeated erasure finds it again.
  // An id that a point still has, or that another copy names, belongs to a memory that lives on: it is left alone.
  // First of all the note: from here on no move brings back what is deleted below (deletion-note.ts). A delete from
  // some collections only writes none: the memory lives on in the others, and may still be moved.
  // In team mode it is asked once per id, before anything is removed, whether the caller may leave one (mayNote).
  const allowed = new Map<string, boolean>();
  const note = async (id: string, finishedAt?: string) => {
    if (limited) return;
    try {
      if (!allowed.has(id)) allowed.set(id, await mayNote(deps, id));
      if (!allowed.get(id)) return;
      for (let tries = 0; ; tries++) {
        // As the system: a note says ids and times, and has to be found and finished whoever wrote it. A new one is the caller's.
        const there = (await asSystem(() => deps.getPoint(NOTE_COLLECTION, noteId(id))).catch((err: unknown) => { if (isMissingCollection(err)) return null; throw err; }) as Pt | null)?.payload;
        if (reused.has(id) && !there) return;
        // Another delete of it finished since this one began: it had the text. "Read" and "finished" never go back to no.
        if (Date.parse(String(there?.finished_at)) >= Date.parse(startedAt)) textRead = true;
        // A repeat keeps the date of the first try: a memory made under the id since then is another one, and may be moved.
        const from = there?.started_at && !(Date.parse(String(there.finished_at)) < Date.parse(startedAt)) ? String(there.started_at) : startedAt;
        const entry = noteEntry(id, [...new Set([...noted, id, rootId])].filter((x) => allowed.get(x) !== false), from, finishedAt, textRead); // the asked id too: what is left under another one is found
        if (there && deps.replaceAuditEntry) { if (await asSystem(() => deps.replaceAuditEntry!(noteId(id), null, there, entry))) break; }
        else {
          if (deps.storeAuditEntry) await deps.storeAuditEntry(noteId(id), null, entry);
          else if (deps.storePoint) await deps.storePoint(NOTE_COLLECTION, noteId(id), await deps.generateEmbedding?.(NOTE_ACTION) ?? Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0)), entry);
          break;
        }
        if (tries >= MAX_TRIES) throw new Error("it kept changing");
      }
      noted.add(id);
    } catch (err) {
      errors.push({ collection: NOTE_COLLECTION, collection_name: NOTE_COLLECTION, id, error: `${NOTE_MISSING} (${message(err)})` });
    }
  };
  let textRead = false, lost = false;
  // Somebody else's memory is answered like one that does not exist, before anything about it is written.
  if (currentViewer().team && !(await knownToCaller(deps, rootId))) return result([rootId]);
  try { await open.load(); } catch (err) { return notStarted([rootId], err); }
  const firstCopies = await indexCopies();
  try {
    // A delete that stopped halfway: its other ids belong to this one.
    const earlier = limited ? null : await unfinishedDelete(deps, rootId);
    if (earlier) { open.resumed = true; textRead = earlier.textRead; lost = !textRead; }
    // Nothing is there and nothing was begun: there is no text that a repeat would miss.
    else if (!limited && !open.resumed && ![...firstCopies.values()].some((byId) => byId.has(rootId))) { await whatIsLeft([rootId]); textRead = still_present.length === 0 && errors.length === 0; lost = still_present.length > 0; still_present.length = 0; }
    // It was there a moment ago. When its text cannot be read below, another delete took it.
    else if (!limited && !open.resumed) lost = true;
    const since = Math.min(...[earlier?.startedAt, Date.parse(open.startedAt)].filter((t): t is number => t !== undefined));
    // What was made under one of them after that delete began is another memory.
    if (open.resumed) for (const id of new Set([rootId, ...(earlier?.ids ?? []), ...open.ids])) {
      until.set(id, since);
      if (id !== rootId) roots.push(id);
    }
  } catch (err) {
    if (!isMissingCollection(err)) fail({ name: NOTE_COLLECTION, label: NOTE_COLLECTION } as ErasureCollection, rootId, err);
  }
  for (const id of roots) doomed.add(id);
  const before = new Set<string>();
  for (const id of doomed) {
    for (const byId of firstCopies.values()) for (const cid of copiesIn(byId, id)) doomed.add(cid);
    for (const k of earlierIds(id)) { doomed.add(k); before.add(k); }
  }
  for (const k of [...before, ...roots]) await isReused(k);
  // Nothing goes on record that may be another memory's id: a repeat would delete that one.
  if (linksUnread && before.size > 0) return notStarted(doomed, new Error(NOT_COMPARED));
  // The other ids first and the asked one last: its note then names them all.
  const covered = [...new Set([...before, ...roots.filter((id) => id !== rootId)])];
  for (const id of covered) await note(id);
  await note(rootId);
  // Then what the search in the other records needs, before anything is removed.
  try {
    const texts: ErasedText[] = [], read: Pt[] = [];
    for (const id of doomed) for (const c of collections) {
      const p = await deps.getPoint(c.name, qdrantPointId(id)).catch(() => null) as Pt | null; // one that cannot be read is not removed either: drain says so
      if (p) { texts.push(...textsOf(id, p.payload)); read.push({ id, payload: p.payload }); }
    }
    const preEdit = await preEditTexts(doomed, deps, ownWords(read, open.texts));
    if (preEdit.error) { errors.push({ collection: NOTE_COLLECTION, collection_name: NOTE_COLLECTION, id: "*", error: preEdit.error }); throw new Error(preEdit.error); }
    await open.keep([...doomed].filter((id) => !reused.has(id)), [...texts, ...preEdit.texts]);
    // From here on a repeat knows that its text was on record. One whose text is nowhere yet may still find it in a summary.
    if (texts.length > 0 || ownTextKnown()) lost = false;
    if (!lost && !limited) { textRead = true; await note(rootId); }
  } catch (err) {
    return notStarted(doomed, err);
  }
  for (const t of open.texts) if (!t.earlier && typeof t.content === "string" && doomed.has(t.id)) (contents.get(t.id) ?? contents.set(t.id, new Set()).get(t.id)!).add(t.content);
  for (const byId of firstCopies.values()) {
    for (const [k, ids] of byId) if (!doomed.has(k) && [...ids].some((x) => doomed.has(x))) before.add(k);
  }
  for (const k of before) if (!doomed.has(k) && [...firstCopies.values()].some((byId) => [...(byId.get(k) ?? [])].some((x) => !doomed.has(x)))) before.delete(k);
  if (before.size > 0) {
    await indexDerived();
    let done = true;
    for (const k of before) {
      if (![...derivedIndex.values()].some((byId) => byId.has(k))) continue;
      const there = doomed.has(k) ? false : await exists(k);
      if (there === null || (there === false && !(await reviseAll(k, new Set(), null, new Set())))) done = false;
    }
    if (!done) {
      await whatIsLeft(doomed);
      return result([...covered, ...doomed], { found: true });
    }
  }

  for (const id of roots) if (!seen.has(id)) { seen.add(id); queue.push(id); }
  await drain(firstCopies);
  for (let pass = 0; pass <= MAX_PASSES; pass++) {
    const { late, copies } = await rescan();
    if (late.length === 0) break;
    if (pass === MAX_PASSES) { unreached = late; break; }
    for (const { id } of late) { seen.add(id); queue.push(id); }
    await drain(copies);
  }

  await indexDerived();
  for (const key of seen) await reviseAll(key, contents.get(key) ?? new Set<string>(), null, new Set());
  // The text of a deleted merged memory is that of its originals: they are no others. A summary has words of its own, and
  // its sources can have theirs in the part next to it. So can those of a summary that was merged (made_from_several).
  const itsSources = new Set(erased.filter((e) => e.payload?.[MERGED_FORMAT.flag] === true).flatMap((e) => [...namedIds(e.payload, [MERGED_FORMAT.field]), ...lineageOf(e.payload).flatMap((r) => (r.made_from_several ? [] : r.original_ids))]));
  for (const key of new Set([...seen].flatMap((k) => [...(sourceNames.get(k) ?? [])]))) {
    if (seen.has(key)) continue;
    const there = await exists(key), from = parts.filter((p) => p.id === key && p.original_ids.some((k) => seen.has(k)));
    if (there === false) {
      // A part that was itself made from several memories goes whole: what it had of the others is said. On record first, for a repeat.
      const whole = from.flatMap((p) => { const of = p.made_from_several ? p.original_ids.filter((k) => !seen.has(k) && !doomed.has(k) && !itsSources.has(k)) : []; return of.length > 0 ? [{ collection: p.c.name, id: p.pid, part: key, of }] : []; });
      try {
        if (whole.length > 0) await open.keep([], [], [], whole);
      } catch (err) {
        errors.push({ collection: OPEN_DELETES, collection_name: OPEN_DELETES, id: rootId, error: message(err) });
        continue; // the part stays until that is certain
      }
      await reviseAll(key, new Set(), null, new Set());
    } else if (there && !rewritten.some((r) => r.id === key)) {
      for (const p of from) if (namesId((await deps.getPoint(p.c.name, qdrantPointId(p.pid)).catch(() => null) as Pt | null)?.payload, DERIVED_LINK_FIELDS, key)) parts_left.push({ collection: p.c.label, id: p.pid, part_of: key });
    }
  }

  for (const { collection, id, part, of } of open.wholeParts) {
    const c = collections.find((x) => x.name === collection);
    if (!c) continue;
    let now: Record<string, unknown> | undefined;
    try {
      now = (await deps.getPoint(c.name, qdrantPointId(id)) as Pt | null)?.payload;
    } catch (err) {
      if (!isMissingCollection(err)) { fail(c, id, err); continue; }
    }
    if (namesId(now, DERIVED_LINK_FIELDS, part)) continue; // it is still there
    const left = new Set([...namedIds(now, DERIVED_LINK_FIELDS), ...lineageOf(now).flatMap((r) => r.original_ids)]), lostOf: string[] = [];
    for (const k of of) {
      if (seen.has(k) || doomed.has(k) || left.has(k)) continue;
      const there = await exists(k);
      if (there === false) lostOf.push(k);
      else if (there === null) not_known.push(k); // the delete stays open, and the repeat asks again
    }
    if (lostOf.length > 0) also_removed.push({ collection: c.label, id, of: lostOf });
  }

  // 4. Re-read: a delete Qdrant accepted but that did not stick is not an erasure.
  const present = (c: ErasureCollection, id: string) => still_present.push({ collection: c.label, collection_name: c.name, id });
  for (const id of seen) {
    for (const c of collections) {
      try {
        if (await deps.getPoint(c.name, qdrantPointId(id))) present(c, id);
      } catch (err) {
        if (!isMissingCollection(err)) fail(c, id, err);
      }
    }
  }
  for (const { c, id } of unreached) present(c, id);
  for (const { c, id } of deletedDerived) {
    try {
      if (await deps.getPoint(c.name, qdrantPointId(id))) present(c, id);
    } catch (err) {
      if (!isMissingCollection(err)) fail(c, id, err);
    }
  }
  for (const { c, id, target, dropped } of rewritten) {
    if (!dropped) continue;
    try {
      // A rewrite that dropped the section must no longer name the erased id.
      const p = await deps.getPoint(c.name, qdrantPointId(id)) as Pt | null;
      if (p && namesId(p.payload, DERIVED_LINK_FIELDS, target)) present(c, id);
    } catch (err) {
      if (!isMissingCollection(err)) fail(c, id, err);
    }
  }

  return result([...covered, ...seen]);
}

/**
 * No delete takes away the last text of a memory whose own delete is not finished: before a point goes or loses
 * sections, the part of each such memory in it is put on the record of that memory's delete, and read back. That
 * delete then looks for it when it goes on or is repeated. `mine` are the memories the caller deletes itself; `only`: those whose part goes, when not all of the text does.
 */
type LeaveDeps = Pick<OpenDeleteDeps, "getPoint" | "deletePoints"> & { storePoint?: (collection: string, id: any, vector: number[], payload: Record<string, unknown>) => Promise<unknown>; createCollection?: OpenDeleteDeps["createCollection"] };
export async function leaveTexts(deps: LeaveDeps, pid: string, payload: Record<string, unknown>, mine: ReadonlySet<string> = new Set(), only?: ReadonlySet<string>): Promise<void> {
  const content = typeof payload.content === "string" ? payload.content : "";
  if (!content) return;
  for (const id of new Set([pid, ...namedIds(payload, [...DERIVED_LINK_FIELDS, ...COPY_LINK_FIELDS])])) {
    if (mine.has(id) || (only && !only.has(id))) continue;
    const theirs = await unfinishedDelete(deps, id);
    if (!theirs) continue;
    const plan = namesId(payload, DERIVED_LINK_FIELDS, id) ? planDerived(payload, id, new Set(), null) : null;
    const part = plan && plan.kind !== "unchanged" ? (plan.removed?.filter((x) => x.id === id) ?? []).map(sectionText) : [];
    if (part.length > 0 || !plan) await leaveFor(deps, id, theirs, plan ? part : [{ id, content, ...(madeFromSeveral(payload) ? {} : { own: true as const }) }], [pid]);
  }
}
/** Without a digest a section counts as text that may be the memory's (`texts`): a note that quotes it stays and is named. */
const sectionText = ({ id, content, sure }: { id: string; content: string; sure: boolean }): ErasedText => (sure ? { id, content, own: true } : { id, texts: [content] });
async function leaveFor(deps: LeaveDeps, id: string, theirs: { ids: string[]; startedAt: number }, texts: readonly ErasedText[], related: Iterable<string>): Promise<void> {
  const record = new OpenDelete(deps as OpenDeleteDeps, id, new Date(theirs.startedAt).toISOString());
  await record.leave(theirs.ids, texts, related);
  if (!(await unfinishedDelete(deps, id))) await record.takeBack(); // done meanwhile: it had its text
}
/** The same for a wording from before an edit, which only the audit log has: the search below may take it out there. */
async function leaveEarlierWordings(deps: FinishDeps, collections: readonly ErasureCollection[], mine: ReadonlySet<string>): Promise<void> {
  const others = new Map<string, { ids: string[]; startedAt: number }>();
  for (const { id } of await unfinishedDeletes(deps)) {
    const x = normalizePointId(id), theirs = mine.has(x) ? null : await unfinishedDelete(deps, x);
    if (theirs && !theirs.textRead) others.set(x, theirs);
  }
  if (others.size === 0) return;
  const read = (await Promise.all([...others.keys()].map(async (id) => (await copiesOf(deps, collections, id)).map((payload) => ({ id, payload }))))).flat();
  const { texts, error } = await preEditTexts(new Set(others.keys()), deps, ownWords(read));
  if (error) throw new Error(error);
  for (const [id, theirs] of others) {
    const own = texts.filter((t) => t.id === id);
    if (own.length > 0) await leaveFor(deps, id, theirs, own, []);
  }
}

/** sha256 of a point's content, for an erasure audit entry that must not keep the text. */
export function contentDigest(payload: Record<string, unknown> | undefined): string | null {
  const text = payload?.content;
  return typeof text === "string" ? createHash("sha256").update(text).digest("hex") : null;
}

const sha256 = (v: unknown) => createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v ?? null)).digest("hex");

/**
 * A key that holds point ids in an audit entry, at any depth: `id`, any
 * `*_id` / `*_ids` key (memory_id, original_id, cold_id, existing_memory_id,
 * source_id, memory_ids, deleted_ids …), the copy / derived link fields, `deleted` and `flagged_descendants`.
 */
function isAuditIdKey(key: string): boolean {
  return key === "id" || /_ids?$/.test(key)
    || (COPY_LINK_FIELDS as readonly string[]).includes(key) || (DERIVED_LINK_FIELDS as readonly string[]).includes(key)
    || key === "flagged_descendants" || key === "deleted";
}

/**
 * Keys whose value is a record's metadata, never text about a memory: kept as
 * they are when the entry is stripped. Everything else that is a string (a
 * preview, the content, a change's from/to, free text such as verify notes, a
 * prune explanation, a resolver's reason or an LLM's explanation) is replaced
 * by `<key>_sha256`.
 */
const AUDIT_META_KEYS = new Set([
  "action", "timestamp", "time", "project", "sensitivity", "collection", "collection_name", "tier", "type", "status",
  "jurisdiction", "edge_type", "relationship", "mode", "operation", "tool", "tool_name", "sector", "polarity",
  "provenance_status", "label", "retention_policy", "retention_expires", "policy_decision", "outcome",
]);
/** The audit actions an erasure writes itself (memory_forget, cascading_delete, the dashboard Delete). */
const ERASURE_AUDIT_ACTIONS = new Set(["forget", "cascading_delete", "dashboard_delete"]);
const isAuditMetaKey = (key: string) =>
  AUDIT_META_KEYS.has(key) || key.endsWith("_sha256") || key.endsWith("_at") || key.endsWith("_collection");

/** True when `obj` names one of `ids` directly, in one of its id keys. */
function namesAnyId(obj: Record<string, unknown>, ids: ReadonlySet<string>): boolean {
  for (const [k, v] of Object.entries(obj)) {
    if (!isAuditIdKey(k)) continue;
    for (const x of asArray(v)) {
      if ((typeof x === "string" || typeof x === "number") && ids.has(normalizePointId(x))) return true;
    }
  }
  return false;
}

/** `v` with every text-bearing string replaced by its keyed fingerprint (audit-text.ts; keys become `<key>_sha256`); ids and metadata kept. */
function stripText(v: unknown, ctx?: StripCtx): unknown {
  if (Array.isArray(v)) return v.map((e) => stripText(e, ctx));
  if (!v || typeof v !== "object") return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    // A recorded change's values are hashed whatever their type, except a change to a metadata field (project, type, status, sensitivity), whose values stay (a dashboard edit's changes.<field>.from/to).
    if (allDigests(x)) out[k] = x;
    else if (k === "from" || k === "to") out[`${k}_sha256`] = valueFingerprint(x);
    else if (ctx && isAuditIdKey(k)) out[k] = keepIds(x, ctx, k); // in an entry that a delete goes through: an id stays, words there are text
    else if (isAuditIdKey(k) || isAuditMetaKey(k) || x === null || typeof x === "number" || typeof x === "boolean") out[k] = x;
    else if (typeof x === "string") out[`${k}_sha256`] = valueFingerprint(x);
    else if (Array.isArray(x) && !x.every((e) => e && typeof e === "object" && !Array.isArray(e))) out[`${k}_sha256`] = valueFingerprint(x);
    else out[k] = stripText(x, ctx);
  }
  return out;
}

/**
 * Content matching: an audit string is also about an erased memory when it
 * holds the memory's text, whether or not its entry names the id (the
 * contradiction check's `content_preview` of a joined batch, the detector's
 * entity, an organize cluster summary, a resolver's reason quoting a passage).
 * Both sides are normalized (normText): Unicode NFKC, lower-cased, every run
 * of whitespace collapsed to one space, trimmed.
 *
 * - Window rule: every 12-character window of every erased text (and of the
 *   same text with its quote characters removed, as the detector stores a
 *   model's entity) goes into a set; an audit string that contains ANY of
 *   those windows is about the memory. This covers a string holding the
 *   first 24 characters, a preview, a truncation, a joined batch and a
 *   passage quoted from the middle. One pass over the string, one set lookup
 *   per position: linear in the string's length.
 * - Entity rule: a string equal to the detector's first-5-words entity of an
 *   erased content (quote characters removed or not).
 * - Short rule: a content shorter than 12 characters matches where it stands
 *   as whole words ("ok" does not hash "token").
 */
/** The window length: an audit string holding any 12 consecutive normalized characters of an erased text is hashed. */
export const AUDIT_CONTENT_WINDOW = 12;
/** The contradiction detector's entity fallback: the content's first 5 words (memory-enhancements.ts extractEntity). */
export const AUDIT_ENTITY_WORDS = 5;

/** The text of one erased point, read before it was deleted. */
export interface ErasedText {
  id: string;
  /** Its main text (content, an episode's task, a procedure's name, a trajectory's task description). */
  content?: string;
  /** How many characters at the start of `content` are the first line that the program wrote on a summary (headOf): not compared. */
  head?: number;
  /** Its other text fields (a procedure's steps and notes, a trajectory's outcome …): window rule only. */
  texts?: string[];
  tags?: string[];
  /** A wording from before an edit, which only the audit log has: it is searched for, but it is not what the memory says. */
  earlier?: true;
  /** The memory said it itself. Without this it counts as made from several memories, so it may be somebody else's words. */
  own?: true;
  /** The text of a point that was deleted because it was made from the erased memory: a note that quotes it is named, never changed. */
  along?: true;
}

/** NFKC, lower case, whitespace collapsed (the dashboard twin uses NFKC and Python's casefold). */
export const normText = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
/** The quote characters the detector removes from a model's entity (memory-enhancements.ts extractEntity), and their typographic forms. */
const QUOTE_CHARS = /['"‘’“”]/g;
const WORDCH = /[\p{L}\p{N}]/u;

/** Matches audit strings against the erased texts and, per id, their tags. */
export class ContentMatcher {
  private readonly windows = new Set<string>();
  private readonly shorts: string[] = [];
  private readonly entities = new Set<string>();
  private readonly tagsById = new Map<string, Set<string>>();

  constructor(texts: readonly ErasedText[] = []) {
    for (const t of texts) {
      if (typeof t.content === "string") {
        const said = saidBy(t), n = normText(said);
        this.addWindows(said);
        if (n && n.length < AUDIT_CONTENT_WINDOW && !this.shorts.includes(n)) this.shorts.push(n);
        const entity = said.trim().split(/\s+/).slice(0, AUDIT_ENTITY_WORDS).join(" ");
        for (const e of [normText(entity), normText(entity.replace(QUOTE_CHARS, ""))]) if (e) this.entities.add(e);
      }
      for (const x of Array.isArray(t.texts) ? t.texts : []) if (typeof x === "string") this.addWindows(x);
      const tags = (Array.isArray(t.tags) ? t.tags : []).filter((x): x is string => typeof x === "string").map(normText).filter(Boolean);
      if (tags.length) {
        const key = normalizePointId(t.id);
        const set = this.tagsById.get(key) ?? new Set<string>();
        for (const x of tags) set.add(x);
        this.tagsById.set(key, set);
      }
    }
  }

  private addWindows(text: string): void {
    for (const n of [normText(text), normText(text.replace(QUOTE_CHARS, ""))]) {
      for (let i = 0; i + AUDIT_CONTENT_WINDOW <= n.length; i++) this.windows.add(n.slice(i, i + AUDIT_CONTENT_WINDOW));
    }
  }

  /** True when the matcher has no erased text at all (nothing to compare). */
  get empty(): boolean {
    return this.windows.size === 0 && this.shorts.length === 0 && this.entities.size === 0;
  }

  /** The window, entity and short rules. */
  holdsContent(s: string): boolean {
    if (this.empty) return false;
    const n = normText(s);
    if (!n) return false;
    if (this.entities.has(n)) return true;
    if (this.windows.size > 0) {
      for (let i = 0; i + AUDIT_CONTENT_WINDOW <= n.length; i++) if (this.windows.has(n.slice(i, i + AUDIT_CONTENT_WINDOW))) return true;
    }
    for (const p of this.shorts) if (includesAsWords(n, p)) return true;
    return false;
  }

  /** The tags of the erased ids in `named`, normalized. */
  tagsOf(named: ReadonlySet<string>): Set<string> {
    const out = new Set<string>();
    for (const id of named) for (const t of this.tagsById.get(id) ?? []) out.add(t);
    return out;
  }
}

function includesAsWords(hay: string, needle: string): boolean {
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) {
    const before = i === 0 ? "" : hay[i - 1];
    const after = hay[i + needle.length] ?? "";
    if (!(before && WORDCH.test(before)) && !(after && WORDCH.test(after))) return true;
  }
  return false;
}

/** The erased ids an audit value names anywhere: in an id key, or quoted in free text. */
export function namedIdsIn(v: unknown, ids: ReadonlySet<string>, out = new Set<string>()): Set<string> {
  if (typeof v === "string") {
    const t = v.toLowerCase();
    for (const id of ids) if (id.length === 36 && t.includes(id)) out.add(id);
  } else if (Array.isArray(v)) {
    for (const e of v) namedIdsIn(e, ids, out);
  } else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (isAuditIdKey(k)) {
        for (const e of asArray(x)) if ((typeof e === "string" || typeof e === "number") && ids.has(normalizePointId(e))) out.add(normalizePointId(e));
      }
      namedIdsIn(x, ids, out);
    }
  }
  return out;
}

interface StripCtx {
  ids: ReadonlySet<string>;
  m: Pick<ContentMatcher, "holdsContent">;
  /** Rule (c): the tags of the erased ids this entry names, normalized. */
  tags: ReadonlySet<string>;
  /** The entry was written without memory text: what is still readable is a reason that a person typed, and it goes only when it quotes the memory. */
  free?: boolean;
  /** Told of every value that stays because it is an id under an id key: the key and the value. */
  kept?: (key: string, id: string) => void;
}

/** True when a free-text string is about an erased memory: it quotes its id, holds its text, or is one of its tags. */
function textAbout(s: string, ctx: StripCtx): boolean {
  return quotesAnyId(s, ctx.ids) || ctx.m.holdsContent(s) || (ctx.tags.size > 0 && ctx.tags.has(normText(s)));
}

/**
 * `v` with the text stripped from every object, at any depth, that names one
 * of the erased ids (and from everything under it), and every other string
 * about an erased memory hashed (textAbout); other text, a sibling entry about
 * another memory in a list among them, is kept as it is.
 */
function stripNaming(v: unknown, ctx: StripCtx): unknown {
  // A free-text string that quotes an erased id (a conflict resolver's
  // "tag_conflict: <reason> [<id>]") or holds an erased text is hashed.
  if (typeof v === "string") return textAbout(v, ctx) ? fingerprint(v) : v;
  if (Array.isArray(v)) return v.map((e) => stripNaming(e, ctx));
  if (!v || typeof v !== "object") return v;
  const obj = v as Record<string, unknown>;
  if (!ctx.free && namesAnyId(obj, ctx.ids)) return stripText(obj, ctx);
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(obj)) {
    if (typeof x === "string" && !isAuditIdKey(k)) {
      // Metadata (action, project, type …) is never memory text: only a quoted id hashes it.
      const about = isAuditMetaKey(k) ? quotesAnyId(x, ctx.ids) : textAbout(x, ctx);
      if (about) out[`${k}_sha256`] = fingerprint(x);
      else out[k] = x;
    } else out[k] = isAuditIdKey(k) ? keepIds(x, ctx, k) : stripNaming(x, ctx);
  }
  return out;
}
/**
 * Under an id key a value in the form of an id is an id and stays, whatever text it has letters in common with: hashing it
 * would take the id of another memory out of that memory's own entries. The caller is told of it (`kept`), and names
 * the entry when an erased text holds the same characters. Anything else under such a key is looked at as text.
 */
function keepIds(v: unknown, ctx: StripCtx, key: string): unknown {
  if (Array.isArray(v)) return v.map((e) => keepIds(e, ctx, key));
  if (typeof v !== "string" || !UUID_HYPHENATED.test(v)) return stripNaming(v, ctx);
  ctx.kept?.(key, v);
  return v;
}

/** True when free text contains one of the erased UUIDs (any case; integer ids are not matched inside text). */
function quotesAnyId(text: string, ids: ReadonlySet<string>): boolean {
  const t = text.toLowerCase();
  for (const id of ids) if (id.length === 36 && t.includes(id)) return true;
  return false;
}

/** What the answer to a delete says when an audit entry of it is not known to be stored. */
export const AUDIT_ENTRY_MISSING = "Not every audit entry of this delete could be confirmed as written";

export interface AuditStripDeps {
  scrollPoints: ErasureDeps["scrollPoints"];
  generateEmbedding: (text: string) => Promise<number[] | null>;
  storePoint: (collection: string, id: string, vector: number[], payload: Record<string, unknown>) => Promise<void>;
  /** Stores the entry without an embedding too (index.ts storeAuditEntry); without this, such an entry is an error. */
  storeAuditEntry?: (id: string, embedding: number[] | null, entry: Record<string, unknown>) => Promise<void>;
  /** Replaces an entry only while it is as it was `read` (index.ts replaceAuditEntry); false when somebody changed it since. */
  replaceAuditEntry?: (id: string, embedding: number[] | null, read: Record<string, unknown>, entry: Record<string, unknown>) => Promise<boolean>;
  getPoint?: ErasureDeps["getPoint"];
}

/**
 * The text an audit entry is embedded from once stripped: its action, project
 * and sensitivity, and nothing from its details.
 */
export function strippedAuditEmbeddingText(payload: Record<string, unknown>): string {
  return [payload.action, payload.project, payload.sensitivity].filter((v) => typeof v === "string").join(" ");
}

/**
 * The erased texts are EVERY string value anywhere in an erased copy's payload
 * (any depth, lists included) except under a metadata key. The metadata keys,
 * skipped at any depth:
 * - ids: `id`, `*_id`, `*_ids`, the copy / derived link fields, `deleted` and `flagged_descendants` (isAuditIdKey);
 * - times: `timestamp`, `time`, `*_at`, `*_date`;
 * - digests: `*_sha256`;
 * - where the point sits: `collection`, `*_collection`, `project`;
 * - vocabulary keys (their values are not checked against a fixed list): `type`, `memory_type`,
 *   `tier`, `sensitivity`, `provenance_status`, `temporal_class`, `sector`,
 *   `status`, `conflict_status`, `gov_approval_status` and `polarity*`
 *   (`polarity`, `polarity_source`).
 * What this program writes itself is not the memory's text either, and is the same in many memories: program-text.ts
 * says which fields and values those are, and headOf which first line of a summary. Nothing is left out for its form alone.
 * Numbers and booleans hold no text. A string under 12 characters adds no window,
 * so a short value (a `domain` such as `devops`) matches nothing. Only the main
 * text (MAIN_TEXT_FIELDS: `content`, or without one an episode's `task`, a
 * procedure's `name`, a trajectory's `task_description`) also gets the entity
 * rule and, under 12 characters, the whole-word rule.
 */
export const ERASED_TEXT_META_KEYS = new Set([
  "timestamp", "time", "collection", "project", "type", "memory_type", "tier", "sensitivity",
  "provenance_status", "temporal_class", "sector", "status", "conflict_status", "gov_approval_status",
]);
/** The main text field, first present wins: content; an episode's task; a procedure's name; a trajectory's task_description. */
export const MAIN_TEXT_FIELDS = ["content", "task", "name", "task_description"] as const;
export const isErasedTextMetaKey = (k: string) =>
  ERASED_TEXT_META_KEYS.has(k) || k.startsWith("polarity") || k.endsWith("_at") || k.endsWith("_date")
  || k.endsWith("_sha256") || k.endsWith("_collection") || isAuditIdKey(k);

/** The text that is compared: without the first line of a summary. */
const saidBy = (t: ErasedText): string => (t.content ?? "").slice(t.head ?? 0);
/**
 * The length of the first line that the program wrote on a summary: only on a memory that has the program's mark for
 * it, and only in the form the format writes (a number; for a compaction the memory's own type and project, which
 * payloadText then compares on their own). The line is the same in every summary. One that only looks like it is text. Without a payload: the
 * wording from before an edit of a memory that was made from several, which the log has without its marks.
 */
function headOf(payload: Record<string, unknown> | null, content: string): number {
  const n = content.slice(0, 40).match(NUMBER)?.[0];
  if (n === undefined) return 0;
  const lines = [...SECTION_FORMATS.filter((f) => !payload || payload[f.flag] === true).map((f) => f.header(n)), ...(payload?.is_compacted === true ? [compactionHeader(n, payload.type, payload.project)] : [])];
  return lines.find((h) => h !== "" && content.startsWith(h))?.length ?? 0;
}

function stringsIn(v: unknown, out: string[] = [], path = ""): string[] {
  if (typeof v === "string") { if (!isProgramValue(path, v)) out.push(v); }
  else if (Array.isArray(v)) for (const e of v) stringsIn(e, out, path);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v as Record<string, unknown>)) { const at = path ? `${path}.${k}` : k; if (!isErasedTextMetaKey(k) && !PROGRAM_FIELDS.has(at) && !isOwnerField(at)) stringsIn(x, out, at); }
  return out;
}

/** The text one payload holds, as an ErasedText for `id`: its main text, every other string, its tags. */
export function payloadText(id: string, payload: Record<string, unknown>): ErasedText {
  const mainKey = MAIN_TEXT_FIELDS.find((f) => typeof payload[f] === "string");
  const content = mainKey ? (payload[mainKey] as string) : undefined;
  const texts = stringsIn(Object.fromEntries(Object.entries(payload).filter(([k]) => k !== mainKey)));
  const tags = Array.isArray(payload.tags) ? payload.tags.filter((t): t is string => typeof t === "string") : undefined;
  const head = content === undefined ? 0 : headOf(payload, content);
  // The first line of a compaction has the type and the project in it, and somebody chose those words.
  if (head > 0 && payload.is_compacted === true) for (const k of ["type", "project"]) if (typeof payload[k] === "string") texts.push(payload[k] as string);
  return { id, content, ...(head > 0 ? { head } : {}), texts, tags, ...(madeFromSeveral(payload) ? {} : { own: true as const }) };
}

/**
 * The text of each erased point, read before the delete (payloadText), under
 * the point's own id and its tags also under the id the caller erased (a copy
 * made under another id).
 */
export function erasedTexts(results: readonly ErasureResult[]): ErasedText[] {
  const out: ErasedText[] = [];
  for (const r of results) {
    for (const p of r.erased) {
      const t = payloadText(p.id, p.payload ?? {});
      out.push(t);
      if (p.id !== r.root_id) out.push({ id: r.root_id, tags: t.tags });
    }
  }
  return out;
}

/** The ids whose memory was read and says its own words, in every copy: those of the points, and the ids these had before. */
function ownWords(read: ReadonlyArray<{ id?: unknown; payload?: Record<string, unknown> }>, texts: readonly ErasedText[] = []): ReadonlySet<string> {
  const own = new Set<string>(), made = new Set<string>();
  for (const { id, payload } of read) if (payload) for (const x of [normalizePointId(id), ...namedIds(payload, COPY_LINK_FIELDS)]) (madeFromSeveral(payload) ? made : own).add(x);
  for (const t of texts) if (!t.earlier && typeof t.content === "string") (t.own ? own : made).add(normalizePointId(t.id));
  return new Set([...own].filter((x) => !made.has(x)));
}
/** An earlier wording is known only from the log, without the marks of its memory: it has the program's first line when it begins with the one that a copy of that memory was read with. */
function withHeads(texts: readonly ErasedText[]): ErasedText[] {
  const lines = new Map<string, string>();
  for (const t of texts) if (t.head && t.content) lines.set(normalizePointId(t.id), t.content.slice(0, t.head));
  return texts.map((t) => { const line = t.earlier && !t.head ? lines.get(normalizePointId(t.id)) : undefined; return line && t.content?.startsWith(line) ? { ...t, head: line.length } : t; });
}
/** What one audit entry has of the text of `ids` from before an edit. */
function earlierWordings(payload: Record<string, unknown>, ids: ReadonlySet<string>, own: ReadonlySet<string>): ErasedText[] {
  const texts: ErasedText[] = [];
  const visitObj = (v: unknown): void => {
    if (Array.isArray(v)) { for (const e of v) visitObj(e); return; }
    if (!v || typeof v !== "object") return;
    const obj = v as Record<string, unknown>;
    const changes = obj.changes;
    if (changes && typeof changes === "object" && !Array.isArray(changes) && namesAnyId(obj, ids)) {
      const named = [...namedIdsIn(Object.fromEntries(Object.entries(obj).filter(([k]) => isAuditIdKey(k))), ids)];
      const before: Record<string, unknown> = {};
      for (const [k, ch] of Object.entries(changes as Record<string, unknown>)) {
        if (ch && typeof ch === "object" && "from" in (ch as Record<string, unknown>) && !allDigests((ch as Record<string, unknown>).from)) before[k] = (ch as Record<string, unknown>).from;
      }
      for (const id of named) {
        const { own: _unread, ...text } = payloadText(id, before), head = own.has(id) || text.content === undefined ? 0 : headOf(null, text.content);
        texts.push({ ...text, earlier: true, ...(own.has(id) ? { own: true } : {}), ...(head > 0 ? { head } : {}) });
      }
    }
    for (const x of Object.values(obj)) visitObj(x);
  };
  visitObj(payload);
  return texts;
}

/**
 * In team mode an edit's entry belongs to the owner of the memory, because it holds the earlier wording. Whoever may
 * delete the memory deletes that wording too: visit the entries of edits of these memories that the caller does not see,
 * and leave alone those of an id under which somebody has a memory that the caller does not see (mayNote).
 * A wording that is kept beside the log has an owner outside team mode too.
 */
async function editsOfOthers(collection: string, deps: Pick<ErasureDeps, "getPoint" | "scrollPoints">, ids: ReadonlySet<string>, visit: (p: Pt & { id: PointId }) => Promise<void>): Promise<string | null> {
  const viewer = currentViewer();
  if ((!viewer.team && collection !== EARLIER_WORDINGS) || viewer.system || ids.size === 0) return null;
  const may = new Map<string, boolean>();
  try {
    for (const id of ids) may.set(id, await mayNote(deps, id));
  } catch (err) {
    return message(err);
  }
  const mine = [...ids].filter((id) => may.get(id));
  if (mine.length === 0) return null;
  return asSystem(() => scanAudit(collection, deps, async (p) => { if (!canSee(viewer, p.payload ?? {})) await visit(p); },
    { must: [{ key: "action", match: { value: EDIT_ACTION } }, { key: "details.memory_id", match: { any: mine } }] }));
}

/**
 * The erased memories' earlier texts that only the audit log still holds: an
 * edit entry (the dashboard's `dashboard_edit`) that names an erased id keeps
 * `changes.<field>.from`, the text before the edit. Every audit entry is read;
 * each pre-edit text field (and pre-edit tags) is returned with the erased
 * texts, so the audit strip, the conflict-reason strip and the recall-trace
 * strip match it too. A scan error is returned, never swallowed.
 * A newer entry has a fingerprint there, and the text is kept beside the log
 * (earlier-wordings.ts), under the id of the entry: `wordings` are the records
 * that were read. `unread`: memories with an edit whose text could not be read.
 */
export async function preEditTexts(
  ids: ReadonlySet<string>,
  deps: Pick<ErasureDeps, "getPoint" | "scrollPoints">,
  own: ReadonlySet<string> = new Set(),
  collection = "audit_log",
): Promise<{ texts: ErasedText[]; unread: string[]; wordings: Array<{ id: PointId; memory: string }>; error: string | null }> {
  const texts: ErasedText[] = [], unread = new Set<string>(), edits = new Map<string, string[]>(), wordings: Array<{ id: PointId; memory: string }> = [];
  if (ids.size === 0) return { texts, unread: [], wordings, error: null };
  const inLog = async (p: Pt): Promise<void> => {
    const payload = p.payload ?? {};
    if (typeof payload.action === "string" && ERASURE_AUDIT_ACTIONS.has(payload.action)) return;
    texts.push(...earlierWordings(payload, ids, own));
    const details = payload.details as Record<string, any> | undefined, from = details?.changes?.content?.from;
    if (typeof from === "string" && IS_DIGEST.test(from)) edits.set(normalizePointId(p.id), namedIds(details, ["memory_id"]).filter((id) => ids.has(id)));
  };
  const kept = async (p: Pt & { id: PointId }): Promise<void> => {
    const found = earlierWordings(p.payload ?? {}, ids, own);
    texts.push(...found);
    for (const memory of namedIds(p.payload?.details as Record<string, unknown> | undefined, ["memory_id"])) if (ids.has(memory)) wordings.push({ id: p.id, memory });
    if (found.some((t) => t.content)) edits.delete(normalizePointId(p.id));
  };
  const error = await scanAudit(collection, deps, inLog) ?? await editsOfOthers(collection, deps, ids, inLog);
  // Read after the log: the text is stored before its entry. An error here leaves the edits of that memory unread, and the strip below reports it.
  await scanAudit(EARLIER_WORDINGS, deps, kept) ?? await editsOfOthers(EARLIER_WORDINGS, deps, ids, kept);
  for (const named of edits.values()) for (const id of named) unread.add(id);
  return { texts, unread: [...unread].sort(), wordings, error };
}
/** The audit strip for the kept wordings of memories that stay: another vector size, and no entry of the log. `gone`: those the delete removes itself. */
const wordingDeps = (deps: FinishDeps, gone: ReadonlySet<string>): AuditStripDeps => ({
  ...deps, storeAuditEntry: undefined, generateEmbedding: async () => null,
  // Also when it looks at the wordings of others: then the given filter says at which ones (editsOfOthers).
  scrollPoints: (c, filter, limit, offset, fields) => deps.scrollPoints(c, c !== EARLIER_WORDINGS ? filter
    : { ...filter, must_not: [...asArray(filter?.must_not), { key: "details.memory_id", match: { any: [...gone] } }] }, limit, offset, fields),
  replaceAuditEntry: async (id, _vector, read, entry) => {
    const was = read.text_erased_at === undefined ? { is_empty: { key: "text_erased_at" } } : { key: "text_erased_at", match: { value: read.text_erased_at } };
    await deps.changePayload?.(EARLIER_WORDINGS, qdrantPointId(id), { details: entry.details, text_erased_at: entry.text_erased_at }, { must: [was] });
    const now = (await deps.getPoint(EARLIER_WORDINGS, qdrantPointId(id)) as { payload?: Record<string, unknown> } | null)?.payload;
    return !!now && sameEntry(now, entry);
  },
});

/**
 * `sha256:<digest>` of a string, without a key: for a section of a summary and for a note of another memory. Both are
 * compared later (settleNotes), also after a restart without a configured key. The audit log gets a fingerprint().
 */
export const textDigest = (s: string) => `sha256:${sha256(s)}`;
/** A text that is a digest already: of an erasure, or a fingerprint of the audit log (audit-text.ts). It holds no words. */
export const IS_DIGEST = /^(?:hmac-)?sha256:[0-9a-f]{64}$/;
const allDigests = (v: unknown): boolean => (typeof v === "string" ? IS_DIGEST.test(v) : Array.isArray(v) && v.every(allDigests));
/** On an entry that was written, or cleaned, without memory text (audit-text.ts). */
export const CONTENT_FREE = "content_free";

/** In a note kept with another memory, this many characters in whole words are a quote; a whole text counts from QUOTE_NAMED on. */
const QUOTE_CLEAR = 40;
/** From this many on, a note that stays is named in the answer: it may quote the memory, or say the same by chance. */
const QUOTE_NAMED = 20;
const wordsOf = (s: string): string[] => normText(s).match(/[\p{L}\p{N}]+/gu) ?? [];
/** The shortest run of whole words with at least `min` characters from each word on. */
function runsOf(text: string, min: number): Set<string> {
  const words = wordsOf(text), out = new Set<string>();
  for (let i = 0; i < words.length; i++) {
    let run = words[i], j = i + 1;
    while (len(run) < min && j < words.length) run += ` ${words[j++]}`;
    if (len(run) < min) break;
    out.add(run);
  }
  return out;
}
/** A length in characters as the dashboard counts them: one for a sign that JavaScript stores in two units. */
const len = (s: string): number => [...s].length;
/**
 * Every QUOTE_NAMED characters in a row of a text, normalized as for the log (normText). A piece that was cut out
 * anywhere, in the middle of a word, a key, a path or a sentence without spaces, holds at least one of them.
 */
export function piecesOf(text: string): string[] {
  const n = normText(text);
  // Without a sign that JavaScript stores in two units, a character is a unit: the common case, and much faster.
  if (!/[\ud800-\udfff]/.test(n)) return Array.from({ length: Math.max(0, n.length - QUOTE_NAMED + 1) }, (_x, i) => n.slice(i, i + QUOTE_NAMED));
  const c = [...n];
  return Array.from({ length: Math.max(0, c.length - QUOTE_NAMED + 1) }, (_x, i) => c.slice(i, i + QUOTE_NAMED).join(""));
}
/** How long a place was found to match: the answer lists the longest first inside its group (finishErasure). */
const matchLength = new WeakMap<object, number>();
const byLength = (places: readonly MaybeQuote[]): MaybeQuote[] => [...places].sort((a, b) => (matchLength.get(b) ?? 0) - (matchLength.get(a) ?? 0));
type NoteMatch = ((note: string, about: unknown, others: () => Promise<string[]>) => Promise<"quote" | "maybe" | "other" | null>) & { /** Of the last note looked at: the characters in a row that it shares. */ longest: number };
/**
 * Whether a note that belongs to another memory quotes an erased one. Losing somebody else's note is worse than a quote
 * that is named, so removing is stricter than the rule for the audit log (ContentMatcher). "quote": it names the id, or it
 * holds a run of QUOTE_CLEAR characters in whole words, or the whole of a shorter text, from what the memory said itself
 * (`own`). Everything else that may be a quote stays and is named. "maybe": it shares QUOTE_NAMED characters in a row
 * (piecesOf), or in whole words, with a main text, of a text made from several memories too, or it holds a quote that the
 * memories the note belongs to or is about (`others`) say in the same words. "other": it shares them only with another
 * field of an erased memory (a reason, a label, a note kept with it: a workflow or a batch gives many memories the same).
 */
export function noteMatcher(ids: ReadonlySet<string>, texts: readonly ErasedText[]): NoteMatch {
  const log = new ContentMatcher(texts.filter((t) => !t.along)), contents = (of: readonly ErasedText[]) => of.flatMap((t) => (typeof t.content === "string" ? [saidBy(t)] : [])), own = contents(texts.filter((t) => t.own));
  const marks = (t: string) => [...runsOf(t, QUOTE_NAMED), ...piecesOf(t)];
  const clear = new Set(own.flatMap((t) => [...runsOf(t, QUOTE_CLEAR)])), said = new Set(contents(texts).flatMap(marks)), named = new Set(texts.flatMap((t) => t.texts ?? []).flatMap(marks));
  const whole = [...new Set(own.map((t) => wordsOf(t).join(" ")))].filter((t) => len(t) >= QUOTE_NAMED && len(t) < QUOTE_CLEAR);
  /** The longest row of pieces of the note, one after the other, that are in `set`, in characters; 0 when none is. */
  const longest = (pieces: readonly string[], set: ReadonlySet<string>): number => { let best = 0, row = 0; for (const x of pieces) { row = set.has(x) ? row + 1 : 0; if (row > best) best = row; } return best > 0 ? best + QUOTE_NAMED - 1 : 0; };
  const matches: NoteMatch = Object.assign(async (note: string, about: unknown, others: () => Promise<string[]>) => {
    // A clear quote that stays and is named (a delete from one collection) stands before every partial match.
    matches.longest = Infinity;
    // What has the form of a digest may be what an earlier delete left in place of a note: it is never replaced again, only named.
    const digest = IS_DIGEST.test(note);
    // A reason about an erased memory (`about`: conflict_related_id) goes by the rule for the log, as it always did.
    if (!digest && (quotesAnyId(note, ids) || (asArray(about).some((x) => (typeof x === "string" || typeof x === "number") && ids.has(normalizePointId(x))) && log.holdsContent(note)))) return "quote" as const;
    const flat = wordsOf(note).join(" "), found = [...[...runsOf(note, QUOTE_CLEAR)].filter((x) => clear.has(x)), ...whole.filter((x) => includesAsWords(flat, x))];
    if (found.length > 0 && !digest) {
      const theirs = (await others()).map((t) => wordsOf(t).join(" "));
      if (found.some((x) => !theirs.some((t) => includesAsWords(t, x)))) return "quote" as const;
    }
    const pieces = piecesOf(note), runs = [...runsOf(note, QUOTE_NAMED)], ofText = longest(pieces, said);
    const inText = found.length > 0 || ofText > 0 || runs.some((x) => said.has(x)), ofOther = inText ? 0 : longest(pieces, named);
    if (!inText && ofOther === 0 && !runs.some((x) => named.has(x))) { matches.longest = 0; return null; }
    matches.longest = Math.max(QUOTE_NAMED, ofText, ofOther);
    return inText ? "maybe" as const : "other" as const;
  }, { longest: 0 });
  return matches;
}

/** One predicate for every store an erasure strips: the string quotes an erased id or holds an erased text. */
export function erasedTextMatcher(ids: ReadonlySet<string>, texts: readonly ErasedText[]): (s: string) => boolean {
  const m = new ContentMatcher(texts);
  return (s) => quotesAnyId(s, ids) || m.holdsContent(s);
}

const EDIT_ACTION = "dashboard_edit";
/** Every string that may be text, with the path to it: where stripNaming would look at it. */
function textFields(v: unknown, path = ""): Array<[string, string]> {
  if (typeof v === "string") return [[path, v]];
  if (!v || typeof v !== "object") return [];
  return Object.entries(v).flatMap(([k, x]) => (typeof x === "string" && (isAuditMetaKey(k) || (isAuditIdKey(k) && UUID_HYPHENATED.test(x))) ? [] : textFields(x, Array.isArray(v) ? path : path ? `${path}.${k}` : k)));
}
/**
 * Strip the text from earlier audit entries about the erased memories ("strip
 * text, keep records"). Every audit entry is read, and its payload walked at
 * any depth, by id and by content:
 * - by id: an object that names an erased id in an id key (memory_id,
 *   original_id, cold_id, existing_memory_id, source ids, an id list …, in any
 *   spelling, a JSON number included) loses every text-bearing string under
 *   it, which becomes `<key>_sha256` (`content_preview`, a change's `from`,
 *   `existing_content_preview`, `content`, `text`, a string list such as
 *   `tags`, and free text such as verify notes or a resolver's reason); a
 *   free-text string that quotes an erased UUID (any case) is hashed;
 * - by content (`texts`, read before the delete, pre-edit texts included), in
 *   every entry whether or not it names the id: a string, at any depth and in
 *   a list too, that holds any 12-character window of an erased text
 *   (AUDIT_CONTENT_WINDOW), equals the detector's first-5-words entity
 *   (AUDIT_ENTITY_WORDS), or holds a content under 12 characters as whole
 *   words (ContentMatcher; NFKC, lower case, whitespace collapsed). In the entry
 *   of an edit of another memory, which may be the only place with that memory's
 *   earlier wording, a string goes by the rule for notes instead (noteMatcher):
 *   a clear quote goes, a possible one stays and is returned in `maybe`;
 * - by tag: in an entry that names an erased id, a string equal to one of
 *   that memory's tags.
 * A hashed string under a key becomes `<key>_sha256`, one in a list
 * `sha256:<digest>`. Ids, numbers, booleans and metadata (action, time,
 * collection, project …) stay. The entry's vector is replaced by an embedding
 * of action, project and sensitivity only (strippedAuditEmbeddingText), or by
 * the neutral vector when there is none (storeAuditEntry);
 * `text_erased_at` marks a stripped entry, and an entry stripped before is
 * walked again for a later erasure. An erasure's own entries are skipped.
 *
 * The log is then read a second time: an entry that would still change is
 * reported as an error, and so is a page either pass cannot read (or the scan
 * cap, MAX_SCAN_PAGES): the erasure is not a success while audit text may be
 * left or the log was not read whole.
 *
 * Not covered (documented in MCP-TOOLS): text that neither names nor quotes an
 * erased id nor matches its text as above (a paraphrase, a model's summary in
 * other words, under 12 characters unless a short content as whole words, a
 * hyphen-less id inside free text), and the opt-in Postgres audit mirror
 * (STAGE_8_DUAL_WRITE).
 */
export async function stripAuditText(
  ids: ReadonlySet<string>,
  deps: AuditStripDeps,
  collection = "audit_log",
  texts: readonly ErasedText[] = [],
  /** What the memories with these ids say now. */
  sayNow: (ids: readonly string[]) => Promise<string[]> = async () => [],
  /** Given: the places that match only another field of an erased memory, and the entries named only for an id, go here and not into `maybe`. */
  later?: { other: MaybeQuote[]; ids: MaybeQuote[] },
): Promise<{ stripped: number; maybe: MaybeQuote[]; errors: Array<{ id: string; error: string }> }> {
  const errors: Array<{ id: string; error: string }> = [], maybe = new Map<string, MaybeQuote[]>(), same = new Map<string, MaybeQuote[]>(), asId = new Map<string, MaybeQuote[]>();
  let stripped = 0;
  if (ids.size === 0 && texts.length === 0) return { stripped, maybe: [], errors };
  const all = new ContentMatcher(texts), quotes = noteMatcher(ids, texts);
  const rewrite = async (payload: Record<string, unknown>, pid: string): Promise<Record<string, unknown> | null> => {
    // An erasure's own record holds ids, a sha256 and fixed reasons, never text.
    if (typeof payload.action === "string" && ERASURE_AUDIT_ACTIONS.has(payload.action)) return null;
    const { text_erased_at: _was, ...whole } = payload, body = withoutOwner(whole); // whose entry it is, is no text
    let m: Pick<ContentMatcher, "holdsContent" | "tagsOf"> = all;
    const stay: MaybeQuote[] = [], alike: MaybeQuote[] = [], ided: MaybeQuote[] = [];
    if (payload.action === EDIT_ACTION && namedIdsIn(body, ids).size === 0) {
      const gone = new Set<string>(), [edited] = namedIds(body.details as Record<string, unknown> | undefined, ["memory_id"]);
      for (const [field, s] of textFields(body)) {
        const how = await quotes(s, undefined, () => sayNow(edited === undefined ? [] : [edited]));
        if (how === "quote") gone.add(s);
        else if (how) { const place = { ...(edited === undefined ? {} : { memory_id: edited }), collection, entry_id: pid, field: field.replace(/^details\./, "") }; matchLength.set(place, quotes.longest); (how === "other" ? alike : stay).push(place); }
      }
      m = { holdsContent: (s) => gone.has(s), tagsOf: () => new Set() };
    }
    // An id under an id key stays an id. When an erased text holds the same characters, somebody may have used a word of the text as an id: the entry is named.
    const kept = (field: string, id: string) => { if (all.holdsContent(id)) { const [about] = namedIds(body.details as Record<string, unknown> | undefined, ["memory_id"]); ided.push({ ...(about === undefined ? {} : { memory_id: about }), collection, entry_id: pid, field }); } };
    const next = stripNaming(body, { ids, m, tags: m.tagsOf(namedIdsIn(body, ids)), free: body[CONTENT_FREE] === true, kept }) as Record<string, unknown>;
    maybe.set(pid, stay); same.set(pid, alike); asId.set(pid, ided);
    return JSON.stringify(next) === JSON.stringify(body) ? null : { ...next, ...ownerOf(payload) }; // nothing about an erased memory, or already stripped
  };

  const everyEntry = async (visit: (p: Pt & { id: PointId }) => Promise<void>): Promise<string | null> =>
    await scanAudit(collection, deps, visit) ?? await editsOfOthers(collection, deps as ErasureDeps, ids, visit);
  const scan = await everyEntry(async (p) => {
    const pid = normalizePointId(p.id);
    try {
      const done = await replaceEntry(deps, collection, pid, p.payload ?? {}, (read) => rewrite(read, pid));
      if (done === "no vector") errors.push({ id: pid, error: "audit entry holds the erased text and could not be re-embedded without it; retry the erasure" });
      else if (done) stripped++;
    } catch (err) {
      errors.push({ id: pid, error: message(err) });
    }
  });
  // Three groups (finishErasure): what matches a main text; what matches only another field of an erased memory; and the
  // entries that are named for an id alone, of which one session can have written hundreds.
  const named = () => {
    const first = [...maybe.values()].flat(), other = [...same.values()].flat(), forId = [...asId.values()].flat();
    if (!later) return [...first, ...other, ...forId];
    later.other.push(...other); later.ids.push(...forId);
    return first;
  };
  if (scan) { errors.push({ id: "*", error: scan }); return { stripped, maybe: named(), errors }; }

  // Read back: an entry still holding the text is an error, not a success.
  const failed = new Set(errors.map((e) => e.id));
  const check = await everyEntry(async (p) => {
    const pid = normalizePointId(p.id);
    if (failed.has(pid)) return;
    try { if (await rewrite(p.payload ?? {}, pid)) errors.push({ id: pid, error: STILL_HOLDS }); } catch (err) { errors.push({ id: pid, error: message(err) }); }
  });
  if (check) errors.push({ id: "*", error: check });
  return { stripped, maybe: named(), errors };
}

const STILL_HOLDS = "audit entry still holds the erased text after the rewrite";
/**
 * Write what `rewrite` makes of an audit entry, with a new vector (the neutral one when there is no embedding): the old
 * one embedded the text. Only while the entry is as it was read: two deletes may take their texts out of the same one,
 * and neither puts back what the other took. False when there is nothing to change.
 */
async function replaceEntry(deps: Omit<AuditStripDeps, "scrollPoints">, collection: string, pid: string, read: Record<string, unknown>, rewrite: (payload: Record<string, unknown>) => Record<string, unknown> | null | Promise<Record<string, unknown> | null>): Promise<boolean | "no vector"> {
  for (let tries = 0; tries < MAX_TRIES; tries++) {
    const next = await rewrite(read);
    if (!next) return false;
    const vector = await deps.generateEmbedding(strippedAuditEmbeddingText(next)).catch(() => null);
    let at = Date.now();
    if (new Date(at).toISOString() === read.text_erased_at) at++; // never the same value twice: it says that nobody has written since
    const entry = { ...next, text_erased_at: new Date(at).toISOString() };
    if (deps.replaceAuditEntry && deps.getPoint) {
      if (await deps.replaceAuditEntry(pid, vector, read, entry)) return true;
      const now = (await deps.getPoint(collection, qdrantPointId(pid)) as { payload?: Record<string, unknown> } | null)?.payload;
      if (!now) return false;
      if (sameEntry(now, read)) throw new Error(STILL_HOLDS); // the write did not stick
      read = now;
      continue;
    }
    if (deps.storeAuditEntry) await deps.storeAuditEntry(pid, vector, entry);
    else if (vector) await deps.storePoint(collection, pid, vector, entry);
    else return "no vector";
    return true;
  }
  throw new Error("this audit entry kept changing while the erased text was taken out; repeat the delete");
}

/** On an audit entry whose writer has not looked for delete notes yet: the ids of the memories whose text it had. */
export const UNSETTLED = "unsettled_ids";
/** The memories an entry has text of: the ones it names, and the ones its writer had `read`. [] when it has no text, as the entries of a delete itself. */
export function textOf(action: string, details: unknown, read: ReadonlyArray<{ id: unknown }> = []): string[] {
  if (ERASURE_AUDIT_ACTIONS.has(action) || JSON.stringify(stripText(details)) === JSON.stringify(details)) return [];
  const ids = new Set(read.map((r) => normalizePointId(r.id)));
  const named = (v: unknown): void => {
    if (typeof v === "string") for (const x of v.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi) ?? []) ids.add(x.toLowerCase());
    else if (Array.isArray(v)) v.forEach(named);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) {
      if (isAuditIdKey(k)) for (const e of asArray(x)) if (typeof e === "string" || typeof e === "number") ids.add(normalizePointId(e));
      named(x);
    }
  };
  named(details);
  return [...ids];
}

export interface SettleDeps extends AuditStripDeps {
  getPoint: ErasureDeps["getPoint"];
  deletePoints: ErasureDeps["deletePoints"];
  createCollection?: ErasureDeps["createCollection"];
  changePayload: NonNullable<RecordDeps["changePayload"]>;
}
/**
 * Whoever writes text of a memory after a pause looks for the delete note AFTER writing: a delete that began before has
 * its note there, and one that begins later finds the entry. When one of the memories in UNSETTLED is being deleted, or
 * was, the entry loses its text as a delete takes it; else only the field goes. A memory stored again under an id that
 * was deleted before is a new one. Throws when that cannot be read: the field stays, and settleEntries looks again.
 */
export async function settleEntry(deps: SettleDeps, id: string, entry: Record<string, unknown>, read: ReadonlyArray<{ id: unknown; payload?: Record<string, unknown> }> = []): Promise<void> {
  const details = entry.details as Record<string, unknown> | undefined;
  for (const x of asArray(entry[UNSETTLED]).map(normalizePointId)) {
    if (!(await isBeingDeleted(deps, x, undefined))) continue;
    const from = typeof details?.collection === "string" ? erasureCollection(details.collection) : null;
    const now = read.find((r) => normalizePointId(r.id) === x)?.payload
      ?? (from ? (await deps.getPoint(from.name, qdrantPointId(x)) as { payload?: Record<string, unknown> } | null)?.payload : undefined);
    if (now && !(await isBeingDeleted(deps, x, now))) continue;
    // The edit may be saved before that delete reads the memory: then this entry, or the wording kept with it, is the only place with the earlier text.
    const kept = (await asSystem(() => deps.getPoint(EARLIER_WORDINGS, qdrantPointId(id))).catch((err: unknown) => { if (isMissingCollection(err)) return null; throw err; }) as { payload?: Record<string, unknown> } | null)?.payload;
    const theirs = await unfinishedDelete(deps, x), had = theirs && !theirs.textRead ? [entry, kept ?? {}].flatMap((p) => earlierWordings(p, new Set([x]), ownWords([{ id: x, payload: now }]))) : [];
    if (theirs && had.length > 0) await leaveFor(deps, x, theirs, had, []);
    if (kept) await asSystem(() => deps.deletePoints(EARLIER_WORDINGS, [qdrantPointId(id)]));
    await replaceEntry(deps, NOTE_COLLECTION, id, entry, ({ [UNSETTLED]: open, ...body }) => (open === undefined ? null : { ...body, details: stripText(body.details) }));
    return;
  }
  await deps.changePayload(NOTE_COLLECTION, qdrantPointId(id), { [UNSETTLED]: null }, { must_not: [{ is_empty: { key: UNSETTLED } }] });
}
/** The entries whose writer ended before it had looked. At the start and once an hour. */
export async function settleEntries(deps: SettleDeps): Promise<void> {
  for (const { id, payload } of await everyPoint(deps, NOTE_COLLECTION, { must_not: [{ is_empty: { key: UNSETTLED } }] })) await settleEntry(deps, normalizePointId(id), payload ?? {});
}

/** Every point of `collection` (that `filter` matches), page by page; returns an error message when a page cannot be read. */
async function scanAudit(
  collection: string,
  deps: Pick<AuditStripDeps, "scrollPoints">,
  visit: (p: Pt & { id: PointId }) => Promise<void>,
  filter?: Record<string, unknown>,
): Promise<string | null> {
  let offset: PointId | undefined;
  for (let page = 0; page < maxScanPages; page++) {
    let pts: Pt[];
    try {
      pts = await deps.scrollPoints(collection, filter, SCROLL_PAGE, offset) as Pt[];
    } catch (err) {
      return isMissingCollection(err) ? null : message(err);
    }
    for (const p of pts) {
      if (p?.id === undefined || (offset !== undefined && normalizePointId(p.id) === normalizePointId(offset))) continue;
      await visit(p as Pt & { id: PointId });
    }
    const last = pts[pts.length - 1]?.id as PointId | undefined;
    if (pts.length < SCROLL_PAGE || last === undefined || (offset !== undefined && normalizePointId(last) === normalizePointId(offset))) return null;
    offset = last;
  }
  // The cap was reached with pages left: not every point was read.
  return `more than ${maxScanPages} pages of ${collection}; not every point was read`;
}

/** Test-only: lower the scan cap so reaching it can be tested. */
export function _setMaxScanPagesForTests(n: number = MAX_SCAN_PAGES): void { maxScanPages = n; }

/** The memories a newer one replaced, with a preview of each when an earlier version stored one (supersession.ts). */
export type Replaced = { id: unknown; preview?: unknown; superseded_at?: unknown };
export const replacedBy = (payload: Record<string, unknown> | undefined): Replaced[] =>
  asArray(payload?.previously).every((e) => typeof e === "object" && e !== null) ? asArray(payload?.previously) as Replaced[] : [];
export const withoutPreview = <T extends Replaced>({ preview: _p, ...entry }: T): Omit<T, "preview"> => entry;

type RecordDeps = Pick<AuditStripDeps, "scrollPoints"> & Pick<StoreDeps, "getPoint" | "changePayload">;
type StripError = { collection: string; id: string; error: string };
/** The condition that a record is as it was read: its texts, and in each of `lists` the number of entries and the named values of every entry. */
function listsAsRead(read: Record<string, unknown>, lists: Record<string, readonly string[]>): Record<string, unknown> {
  return { must: [asRead(read), ...Object.entries(lists).flatMap(([k, keys]): unknown[] => {
    const all = asArray(read[k]), list = all.filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null);
    if (all.length === 0) return [{ is_empty: { key: k } }];
    return [{ key: k, values_count: { gte: all.length, lte: all.length } }, ...all.filter((e) => typeof e === "string").map((e) => ({ key: k, match: { value: e } })), ...list.map((e) => keys.filter((x) => typeof e[x] === "string" || Number.isSafeInteger(e[x])).map((x) => ({ key: x, match: { value: e[x] } })))
      .filter((must) => must.length > 0).map((must) => ({ nested: { key: k, filter: { must } } }))];
  })] };
}

/**
 * Note a verification of a memory that was read, and keep the last 5. Written only while the notes are as they were
 * read, because a delete may have taken a quote out of one meanwhile. Returns the notes; throws when the memory itself
 * was changed or removed since: then it is not the one that was verified.
 */
export async function addVerification(deps: Pick<RecordDeps, "getPoint" | "changePayload">, collection: string, id: PointId, read: Record<string, unknown>, date: string, notes: string | null): Promise<Array<Record<string, unknown>>> {
  const same = JSON.stringify(asRead(read));
  for (let tries = 0, now: Record<string, unknown> | undefined = read; tries < MAX_TRIES; tries++) {
    const list = [...notesOf(now.verification_history), { date, notes }].slice(-5);
    await deps.changePayload!(collection, qdrantPointId(normalizePointId(id)), { last_verified_date: date, verification_history: list }, listsAsRead(now, { verification_history: ["date", "notes"] }));
    now = (await deps.getPoint(collection, qdrantPointId(normalizePointId(id))) as Pt | null)?.payload;
    if (!now || JSON.stringify(asRead(now)) !== same) throw new Error("the memory was changed or removed meanwhile; it was not verified");
    if (entriesOf(now.verification_history).some((e) => e.date === date)) return entriesOf(now.verification_history);
  }
  throw new Error("the notes of this memory kept changing; verify it again");
}

/**
 * Take text out of the lists of the records in `collection`. `plan` says what a record's fields become, null when there
 * is nothing to do. A record changes only while it is as it was read: its texts, and in each of `lists` the number of
 * entries and the named values of every entry, because another delete may have taken one out meanwhile.
 */
async function stripRecords(deps: RecordDeps, collection: string, filter: Record<string, unknown> | undefined, lists: Record<string, readonly string[]>, plan: (payload: Record<string, unknown>, id: string) => Record<string, unknown> | null | Promise<Record<string, unknown> | null>): Promise<{ stripped: number; errors: StripError[] }> {
  const errors: StripError[] = [];
  let stripped = 0;
  const scan = await scanAudit(collection, deps, async (p) => {
    const pid = normalizePointId(p.id);
    try {
      let payload = p.payload as Record<string, unknown> | undefined, changed = false;
      for (let tries = 0, next = payload && await plan(payload, pid); payload && next; next = payload && await plan(payload, pid), tries++) {
        if (tries >= MAX_TRIES) throw new Error("the record kept changing; repeat the delete");
        const read = payload;
        const same = listsAsRead(read, Object.fromEntries(Object.entries(lists).filter(([k]) => Array.isArray(read[k])))).must as unknown[];
        const texts = Object.keys(next).filter((k) => typeof read[k] === "string").map((k) => ({ key: k, match: { value: read[k] } }));
        await deps.changePayload!(collection, qdrantPointId(pid), next, { must: [...same, ...texts] });
        changed = true;
        payload = (await deps.getPoint(collection, qdrantPointId(pid)) as Pt | null)?.payload;
      }
      if (changed) stripped++;
    } catch (err) {
      errors.push({ collection, id: pid, error: message(err) });
    }
  }, filter);
  if (scan) errors.push({ collection, id: "*", error: scan });
  return { stripped, errors };
}
/** The notes of a memory's verifications. One that is only a text, as another writer may have stored it, counts as a note without a date. */
const notesOf = (v: unknown): Array<Record<string, unknown>> =>
  asArray(v).flatMap((e) => (typeof e === "string" ? [{ notes: e }] : typeof e === "object" && e !== null && !Array.isArray(e) ? [e as Record<string, unknown>] : []));
/** A list of records; [] for anything else. */
const entriesOf = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) && v.every((e) => typeof e === "object" && e !== null) ? v : []);

/**
 * A memory that replaced an erased one keeps its id and the date, not the preview an earlier version stored with them.
 * Only the entries of `ids` change.
 */
export async function stripPreviews(ids: ReadonlySet<string>, deps: RecordDeps, collections: readonly ErasureCollection[]): Promise<{ stripped: number; errors: StripError[] }> {
  const about = (e: Replaced) => e.preview !== undefined && ids.has(normalizePointId(e.id));
  const out = { stripped: 0, errors: [] as StripError[] };
  for (const c of collections) {
    const r = await stripRecords(deps, c.name, { must_not: [{ is_empty: { key: "previously" } }] }, { previously: ["id", "preview"] }, (p) => {
      const list = replacedBy(p);
      return list.some(about) ? { previously: list.map((e) => (about(e) ? withoutPreview(e) : e)) } : null;
    });
    out.stripped += r.stripped;
    out.errors.push(...r.errors);
  }
  return out;
}

/** Fields in which a memory keeps somebody's words about it: what it conflicts with, why it was boosted, released, retired or moved, what it was searched with. The dashboard has the same (main.py _NOTE_FIELDS). */
export const NOTE_FIELDS = ["conflict_reason", "noguchi_boost_reason", "source_query", "release_note", "retired_reason", "transfer_reason", "prune_explanation"] as const;
/** A note that stays and may quote the erased memory: where it is, not what it says. */
export type MaybeQuote = { memory_id?: string; collection: string; /** In the audit log: the entry. */ entry_id?: string; field: string };
const mainText = (p: Record<string, unknown> | undefined): string => payloadText("", p ?? {}).content ?? "";
/** Every copy of the memory with this id. One that cannot be read is an error, not a memory that says nothing; an id the store cannot have is not there. */
const copiesOf = async (deps: Pick<RecordDeps, "getPoint">, collections: readonly ErasureCollection[], id: string): Promise<Record<string, unknown>[]> => (isPointId(id) ? (await Promise.all(collections.map(async (c) =>
  (await deps.getPoint(c.name, qdrantPointId(id)).catch((err: unknown) => { if (isMissingCollection(err)) return null; throw err; }) as Pt | null)?.payload))).filter((p) => p !== undefined) : []);
/** What the memories with some ids say now. */
const whatTheySay = (deps: RecordDeps, collections: readonly ErasureCollection[]) => async (ids: readonly string[]): Promise<string[]> => (await Promise.all(ids.map((id) => copiesOf(deps, collections, id)))).flat().map(mainText);
/**
 * The notes kept with a memory: those of its verifications (`verification_history`), which until 3.1.0 also held the
 * start of a search, and NOTE_FIELDS. In every memory, one that quotes an erased memory (noteMatcher) becomes
 * `sha256:<digest>`; the rest stays, and one that may quote it is named. `reasons` counts the conflict_reason fields.
 * `limited`: only a conflict_reason about an erased memory changes. When that delete took the `last` copy, every other
 * note that quotes it is named: no later delete has the text to find it by.
 */
export async function stripNotes(ids: ReadonlySet<string>, texts: readonly ErasedText[], deps: RecordDeps, collections: readonly ErasureCollection[], limited = false, last = false, sayNow: (ids: readonly string[]) => Promise<string[]> = whatTheySay(deps, collections)): Promise<{ stripped: number; reasons: number; maybe: MaybeQuote[]; other: MaybeQuote[]; errors: StripError[] }> {
  const out = { stripped: 0, reasons: 0, maybe: [] as MaybeQuote[], other: [] as MaybeQuote[], errors: [] as StripError[] };
  if (ids.size === 0) return out;
  const matches = noteMatcher(ids, texts);
  for (const c of collections) {
    const r = await changeNotes(deps, c.name, async (id, note, field, p) => {
      const about = field === "conflict_reason" ? p.conflict_related_id : undefined;
      const elsewhere = limited && !(about && ids.has(normalizePointId(about as string)));
      if (elsewhere && !last) return false;
      const others = async () => [mainText(p), ...await sayNow(asArray(p.conflict_related_id).map(normalizePointId))];
      const how = await matches(note, about, elsewhere ? async () => [] : others);
      if (how === "maybe" || how === "other" || (how === "quote" && elsewhere)) { const place = { memory_id: id, collection: c.label, field }; matchLength.set(place, matches.longest); (how === "other" ? out.other : out.maybe).push(place); }
      return how === "quote" && !elsewhere;
    }, (fields) => {
      const reason = "conflict_reason" in fields;
      if (reason) out.reasons++;
      if (!reason || Object.keys(fields).length > 1) out.stripped++;
    });
    out.errors.push(...r.errors);
  }
  return out;
}
const WITH_NOTES = { should: ["verification_history", ...NOTE_FIELDS].map((key) => ({ must_not: [{ is_empty: { key } }] })) };
/** Every note in `collection` that is `gone` becomes its digest. */
async function changeNotes(deps: RecordDeps, collection: string, gone: (id: string, note: string, key: string, payload: Record<string, unknown>) => boolean | Promise<boolean>, changed: (fields: Record<string, unknown>) => void = () => {}): Promise<{ stripped: number; errors: StripError[] }> {
  const said = new Map<string, Record<string, unknown>>();
  const r = await stripRecords(deps, collection, WITH_NOTES, { verification_history: ["date", "notes"] }, async (p, id) => {
    const next: Record<string, unknown> = {}, list = [...notesOf(p.verification_history)];
    for (const [i, e] of list.entries()) if (typeof e.notes === "string" && await gone(id, e.notes, "verification_history", p)) {
      list[i] = { ...e, notes: textDigest(e.notes) };
      next.verification_history = list;
    }
    for (const k of NOTE_FIELDS) { const v = p[k]; if (typeof v === "string" && await gone(id, v, k, p)) next[k] = textDigest(v); }
    if (Object.keys(next).length === 0) return null;
    said.set(id, { ...said.get(id), ...next });
    return next;
  });
  for (const fields of said.values()) changed(fields);
  return r;
}

/**
 * The copies of one memory in several tiers say the same about a deleted memory. A move that broke off after it wrote
 * over a copy that was there may have put back a note that a delete had replaced by its digest in the meantime. The
 * other copy has that digest: so the note that it is the digest of goes here too. No other difference between copies
 * is touched. Runs at the start, once an hour and before a delete. Returns how many entries it changed.
 */
export async function settleNotes(deps: RecordDeps, collections: readonly string[]): Promise<number> {
  const digests = new Map<string, Set<string>>();
  let changed = 0;
  for (const c of collections) for (const { id, payload } of await everyPoint(deps, c, WITH_NOTES)) {
    const notes = [...notesOf(payload?.verification_history).map((e) => e.notes), ...NOTE_FIELDS.map((k) => payload?.[k])];
    for (const n of notes) if (typeof n === "string" && IS_DIGEST.test(n)) {
      const k = normalizePointId(id);
      (digests.get(k) ?? digests.set(k, new Set()).get(k)!).add(n);
    }
  }
  if (digests.size === 0) return 0;
  for (const c of collections) {
    const r = await changeNotes(deps, c, (id, note) => digests.get(id)?.has(textDigest(note)) ?? false);
    changed += r.stripped;
    if (r.errors.length > 0) throw new Error(r.errors[0].error);
  }
  return changed;
}

/** What a tool's record says in place of a text that went with its memory. The dashboard writes the same (main.py _REMOVED_TEXT). */
export const REMOVED_TEXT = "(removed with a deleted memory)";
/** A text shorter than this may be the same by chance: it is named, not removed. */
const MIN_SAME_TEXT = 20;
/** The start of a text, as self_assess stored it until 3.1.0. */
const patternsOf = (t: string) => [t.slice(0, 100).toLowerCase(), t.slice(0, 100).toLowerCase().trim()];

/**
 * The records of causal_debug and self_assess keep ids. An earlier version stored the texts: they go with their memory.
 *  - causal_analysis: found by id. The assessment was written from those texts, so it goes too, in new records as well.
 *  - self_assessments: no id was stored, so only a text that is exactly the start of an erased one, or exactly one of
 *    its fields. A short one is left and its record named in `to_check`.
 */
export async function stripToolRecords(ids: ReadonlySet<string>, texts: readonly ErasedText[], deps: RecordDeps): Promise<{ stripped: number; to_check: string[]; errors: StripError[] }> {
  const LISTS = ["memories_in_context", "memories_available_not_recalled"], WRITTEN = ["divergence_assessment", "counterfactual_outcome"];
  const about = (e: Record<string, unknown>) => [e.id, e.point].some((x) => ids.has(normalizePointId(x)));
  const causal = await stripRecords(deps, "causal_analysis", undefined, Object.fromEntries(LISTS.map((k) => [k, ["id", "point", "content"]])), (p) => {
    const named = LISTS.filter((k) => entriesOf(p[k]).some(about));
    const next = {
      ...Object.fromEntries(named.filter((k) => entriesOf(p[k]).some((e) => about(e) && e.content !== undefined)).map((k) => [k, entriesOf(p[k]).map((e) => { if (!about(e)) return e; const { content: _c, ...rest } = e; return rest; })])),
      ...(named.length > 0 ? Object.fromEntries(WRITTEN.filter((k) => typeof p[k] === "string" && p[k] !== REMOVED_TEXT).map((k) => [k, REMOVED_TEXT])) : {}),
    };
    return Object.keys(next).length > 0 ? next : null;
  });
  const all = texts.flatMap((t) => [t.content, ...(t.texts ?? [])]).filter((t): t is string => typeof t === "string" && t.trim() !== "");
  const starts = new Set(all.flatMap(patternsOf)), whole = new Set(all), toCheck = new Set<string>();
  const assessed = all.length === 0 ? { stripped: 0, errors: [] } : await stripRecords(deps, "self_assessments", { must_not: [{ is_empty: { key: "error_patterns" } }] }, { error_patterns: ["pattern", "mitigation", "last_occurred"] }, (p, id) => {
    let found = false;
    const next = entriesOf(p.error_patterns).map((e) => {
      const { pattern, mitigation, ...rest } = e;
      const start = typeof pattern === "string" && starts.has(pattern), rule = typeof mitigation === "string" && whole.has(mitigation);
      const long = [start && (pattern as string).length >= MIN_SAME_TEXT, rule && (mitigation as string).length >= MIN_SAME_TEXT];
      if (!long[0] && !long[1]) { if (start || rule) toCheck.add(id); return e; }
      found = true;
      return { ...rest, ...(pattern !== undefined && !start ? { pattern } : {}), ...(mitigation !== undefined && !rule ? { mitigation } : {}) };
    });
    return found ? { error_patterns: next } : null;
  });
  return { stripped: causal.stripped + assessed.stripped, to_check: [...toCheck], errors: [...causal.errors, ...assessed.errors] };
}

export const NEWER_LEFT = "Another memory was stored under the same id after that delete began. It stays; to remove it, delete the id again.";
/**
 * A full delete that did not have the text of the memory, or removed no copy itself: then another one took it, perhaps
 * with a newer text. The dashboard says the same (main.py _MAY_STILL_QUOTE).
 */
export const MAY_STILL_QUOTE = "If it was deleted before with `collection`, or with a memory it was merged into, notes of other memories, and the log entries of their edits, may still quote it.";
const MAY_QUOTE_SHOWN = 50;
/** What the answer to a delete says beyond its lists: both server deletes, and the dashboard in the same words (main.py _delete_notes). */
export function deleteNotes(results: readonly ErasureResult[], { may_quote: maybe, kept_for: kept, earlier_unread: unread }: Pick<FinishResult, "may_quote" | "kept_for" | "earlier_unread"> = { may_quote: [], kept_for: [], earlier_unread: [] }): { fields: Record<string, unknown>; text: string } {
  const asked = new Set(results.map((r) => r.root_id));
  const merged = results.flatMap((r) => r.inseparable.map((x) => ({ memory_id: r.root_id, ...x })));
  const only = merged.filter((x) => !x.not_read), notRead = merged.filter((x) => x.not_read);
  const lost = results.flatMap((r) => r.also_removed.map((x) => ({ memory_id: r.root_id, ...x, of: x.of.filter((id) => !asked.has(id)) }))).filter((x) => x.of.length > 0);
  const sources: Record<string, string[]> = {}, gone = new Set([...lost.flatMap((x) => x.of), ...results.flatMap((r) => r.not_known)]); // of those the text went, and they are not known to be there: not "not deleted"
  let ofMerge = false;
  for (const r of results) {
    const named = (p: { payload?: Record<string, unknown> }): string[] => namedIds(p.payload, DERIVED_LINK_FIELDS).filter((id) => !asked.has(id) && !r.ids.includes(id) && !gone.has(id));
    const ids = new Set(r.erased.flatMap(named));
    if (ids.size > 0) sources[r.root_id] = [...ids];
    ofMerge ||= r.erased.some((p) => p.payload?.[MERGED_FORMAT.flag] === true && named(p).length > 0);
  }
  const made = Object.values(sources).flat();
  const left = results.flatMap((r) => r.parts_left.filter((x) => !asked.has(x.part_of)).map((x) => ({ memory_id: r.root_id, ...x })));
  return {
    fields: { ...(lost.length > 0 ? { other_text_removed: lost } : {}), ...(left.length > 0 ? { parts_left: left } : {}), ...(merged.length > 0 ? { merged_to_check: merged } : {}), ...(made.length > 0 ? { sources_not_deleted: sources } : {}), ...(maybe.length > 0 ? { may_quote: maybe.slice(0, MAY_QUOTE_SHOWN), may_quote_count: maybe.length } : {}), ...(kept.length > 0 ? { kept_for_unfinished: kept } : {}), ...(unread.length > 0 ? { earlier_wording_not_checked: unread } : {}) },
    text: [
      ...lost.map((x) => `Text of other memories went too: the merged memory ${x.id} had it in one part with the deleted text, and did not show whose words were whose. What it had there of ${x.of.join(", ")} is gone. You have no memory with that id. If you still have the text elsewhere, store it again.`),
      ...left.map((x) => `The merged memory ${x.id} keeps the part of ${x.part_of}, because ${x.part_of} is still a memory of its own. Delete ${x.part_of} too if that text should go.`),
      ...(only.length > 0 ? [`Not finished: ${only.map((x) => x.id).join(", ")} was merged from several memories, the deleted one among them, and does not show which part is from it. One of these memories exists only there, so nothing was removed from it. Store the part you want to keep as a new memory, delete the merged memory, and then repeat this delete.`] : []),
      ...(notRead.length > 0 ? [`Not finished: ${notRead.map((x) => x.id).join(", ")} was merged from several memories, the deleted one among them, and does not show which part is from it. It could not be read whether the other memories still exist, so nothing was removed from it. Repeat this delete.`] : []),
      ...(made.length > 0 ? [`The memories it was made from were not deleted: ${made.join(", ")}.${ofMerge ? " A merge removes its originals, so those of a merged memory may be gone already." : ""}`] : []),
      ...(maybe.length > 0 ? [`Not completely deleted, perhaps: ${maybe.length} note(s) or log entries of other memories say something in the same words, or quote a text that was made from several memories (a summary, a merge), so the words can be those of a memory you still have. They were left (may_quote: memory and field, and the entry in the audit log${maybe.length > MAY_QUOTE_SHOWN ? `; only the first ${MAY_QUOTE_SHOWN} are listed` : ""}). Look at them, and delete or change the memory they belong to if the words should go. Of an edit in the dashboard the audit log keeps a fingerprint of the old wording, not the words.`] : []),
      ...(kept.length > 0 ? [`Text of it is still kept internally for a delete that is not finished: ${kept.join(", ")}. Repeat that delete, and it is gone.`] : []),
      ...(unread.length > 0 ? [`Not looked for: what ${unread.join(", ")} said before an edit in the dashboard. No copy of that wording is kept (the edit was made by an earlier version, or an earlier delete has used it already), or it could not be read. The audit log has only a fingerprint of it. If another memory may quote that wording, search for it and delete or change that memory.`] : []),
    ].join(" "),
  };
}

/**
 * Held texts of memories that are deleted. A hold looks for the delete right before it writes; one that died just
 * then may have written after the delete had looked. So the server looks once more, at its start, once an hour and
 * before a delete: at every held text whose memory, or a source of it, has the note of a finished delete that began
 * after the text was made. It goes, and from a summary only the part of that source. Returns how many it changed.
 */
export async function dropHeldOfDeleted(deps: Pick<ErasureDeps, "getPoint" | "scrollPoints" | "deletePoints" | "rewriteStored" | "generateEmbedding">): Promise<number> {
  const Q = ERASURE_COLLECTIONS.quarantine;
  let changed = 0;
  for (const { id, payload } of await everyPoint(deps, Q)) {
    if (!payload) continue;
    const made = Date.parse(String(payload.created_at));
    const gone = async (ids: Iterable<string>) => {
      const out = new Set<string>();
      for (const x of ids) {
        const n = (await deps.getPoint(NOTE_COLLECTION, noteId(x)) as Pt | null)?.payload;
        if (n?.action === NOTE_ACTION && n.finished_at && !(made > Date.parse(String(n.started_at)))) out.add(x);
      }
      return out;
    };
    const own = await gone([normalizePointId(id), ...namedIds(payload, COPY_LINK_FIELDS)]);
    const [first, ...others] = own.size > 0 ? [] : await gone(namedIds(payload, DERIVED_LINK_FIELDS));
    if (own.size === 0 && !first) continue;
    const plan = first ? planDerived(payload, first, new Set(), null, new Set(others)) : null;
    if (plan?.kind === "delete" && plan.inseparable) {
      console.error(`[store] ${Q}/${normalizePointId(id)} is held and was made from a deleted memory (${first}), and its parts cannot be told apart: reject it`);
      continue;
    }
    if (plan?.kind === "rewrite") {
      const vector = await deps.generateEmbedding?.(plan.content).catch(() => null);
      if (vector && await deps.rewriteStored?.(Q, normalizePointId(id), payload, canonicalizeIdFields(Q, plan.payload), vector)) changed++;
    } else if (await removeAsRead(deps, Q, qdrantPointId(normalizePointId(id)), payload)) changed++;
  }
  return changed;
}

export interface FinishDeps extends RecordDeps {
  deletePoints: ErasureDeps["deletePoints"];
  createCollection?: ErasureDeps["createCollection"];
  updatePayload: (collection: string, ids: PointId[], payload: Record<string, unknown>) => Promise<void>;
  generateEmbedding: (text: string) => Promise<number[] | null>;
  storePoint: (collection: string, id: PointId, vector: number[], payload: Record<string, unknown>) => Promise<void>;
  storeAuditEntry?: ErasureDeps["storeAuditEntry"];
  replaceAuditEntry?: AuditStripDeps["replaceAuditEntry"];
  /** The recall-trace sink in Postgres (recall-trace.ts), when there is one. */
  stripRecallTrace?: (matches: (text: string) => boolean, digest: (text: string) => string) => Promise<{ configured: boolean; stripped: number; error?: string }>;
}
export interface FinishResult {
  /** Results of the scheduled workflows made from what was deleted (workflow-results.ts). */
  workflow_results_deleted: number;
  audit_entries_stripped: number; conflict_reasons_stripped: number; previews_stripped: number; tool_records_stripped: number;
  recall_traces: { configured: boolean; stripped: number };
  to_check: string[];
  may_quote: MaybeQuote[];
  /** Other deletes that are not finished and still have text of these memories on record (open-delete.ts). */
  kept_for: string[];
  /** Memories that were edited in the dashboard, and the log has only a fingerprint of what they said before. */
  earlier_unread: string[];
  /** What a limited delete took the last copy of: no later delete can look for its text. */
  last_copy: string[];
  errors: StripError[];
}
const MAX_ROUNDS = 6;
/** Those whose text these deletes had and of which no collection has a copy any more, under its own id or as a source of another. */
async function withoutCopy(results: readonly ErasureResult[], deps: RecordDeps, collections: readonly ErasureCollection[]): Promise<string[]> {
  const left = new Map(results.filter((r) => r.textKnown()).map((r) => [r.root_id, new Set([r.root_id, ...r.ids])]));
  for (const c of collections) {
    if (left.size === 0) break;
    for (const [root, ids] of left) for (const id of ids) {
      const p = await deps.getPoint(c.name, qdrantPointId(id)).catch((err: unknown) => { if (isMissingCollection(err)) return null; throw err; });
      if (p) { left.delete(root); break; }
    }
    for (const { payload } of await everyPoint(deps, c.name, anyFieldSet(COPY_LINK_FIELDS))) {
      const named = namedIds(payload, COPY_LINK_FIELDS);
      for (const [root, ids] of left) if ([...named].some((x) => ids.has(x))) left.delete(root);
    }
  }
  return [...left.keys()];
}
/** The same store functions; every page that is read renews the records of the deletes at work. */
function stillAtWork<T extends Pick<ErasureDeps, "scrollPoints">>(deps: T, open: () => readonly OpenDelete[]): T {
  const read = deps.scrollPoints;
  return { ...deps, scrollPoints: async (...a: Parameters<typeof read>) => { for (const o of open()) await o.renew(); return read(...a); } };
}

/**
 * The second half of an erasure: take what the erased memories left out of the records that quote them, look once more
 * for what was written meanwhile, and then remove the internal records (open-delete.ts). Both server deletes end here.
 * With an error, or while something is left, the internal records stay, and a repeat goes on with them.
 * `limited`: the memory lives on in other collections, so records that may show it are left as they are.
 */
export async function finishErasure(all: readonly ErasureResult[], deps: FinishDeps, collections: readonly ErasureCollection[], limited: boolean, alsoIds: Iterable<string> = []): Promise<FinishResult> {
  const out: FinishResult = { workflow_results_deleted: 0, audit_entries_stripped: 0, conflict_reasons_stripped: 0, previews_stripped: 0, tool_records_stripped: 0, recall_traces: { configured: false, stripped: 0 }, to_check: [], may_quote: [], earlier_unread: [], kept_for: [], last_copy: [], errors: [] };
  const results = all.filter((r) => !r.not_started); // nothing was removed: its quotes stay too
  if (results.length === 0) return out;
  deps = stillAtWork(deps, () => results.map((r) => r.open));
  // A collection the erasure already failed on is reported once, not scanned again.
  const readable = collections.filter((c) => !results.some((r) => r.errors.some((e) => e.collection_name === c.name)));
  // What it may have there of the other memories of this call was not looked for either: their deletes stay open.
  for (const c of collections) if (!readable.includes(c)) for (const r of results) {
    if (!r.errors.some((e) => e.collection_name === c.name)) r.errors.push({ collection: c.label, collection_name: c.name, id: r.root_id, error: "this collection could not be read, so it was not searched for the erased text; repeat the delete" });
  }
  const finished = new Set<ErasureResult>(), toCheck = new Set<string>(), used = new Set<string>();
  for (let round = 0, again = false; round < 2 || again; round++) {
    if (round >= MAX_ROUNDS) { out.errors.push({ collection: OPEN_DELETES, id: "*", error: "other deletes of the same memory kept adding to the search; repeat the delete" }); break; }
    const pointIds = new Set([...alsoIds, ...results.flatMap((r) => [r.root_id, ...(limited ? [] : r.ids), ...r.erased.map((p) => p.id), ...r.derived.map((p) => p.id), ...r.open.related])]);
    const own = ownWords(results.flatMap((r) => r.erased), results.flatMap((r) => r.open.texts)), preEdit = await preEditTexts(pointIds, deps, own);
    out.earlier_unread = [...new Set([...out.earlier_unread, ...preEdit.unread.filter((id) => !used.has(id))])].sort();
    if (preEdit.error) { out.errors.push({ collection: NOTE_COLLECTION, id: "*", error: preEdit.error }); break; }
    try {
      for (const r of results) if (!finished.has(r)) await r.open.keep([], preEdit.texts, r.derived.map((p) => p.id));
    } catch (err) { out.errors.push({ collection: OPEN_DELETES, id: "*", error: message(err) }); break; }
    try { if (round === 0) await leaveEarlierWordings(deps, collections, pointIds); } catch (err) { out.errors.push({ collection: NOTE_COLLECTION, id: "*", error: message(err) }); break; }
    // An earlier wording that was left on the record before the memory was read is its own when the memory is.
    const texts = withHeads([...erasedTexts(results), ...results.flatMap((r) => r.open.texts), ...preEdit.texts]).map((t) => (t.earlier && own.has(normalizePointId(t.id)) ? { ...t, own: true as const } : t));

    if (limited) try { out.last_copy = await withoutCopy(results, deps, collections); } catch (err) { out.errors.push({ collection: "*", id: "*", error: message(err) }); break; }

    // Strip text, keep records: earlier audit entries that name an erased point,
    // or hold its text or (naming it) its tags, keep their record without the text.
    const sayNow = whatTheySay(deps, collections);
    const later = { other: [] as MaybeQuote[], ids: [] as MaybeQuote[] };
    const audit = await stripAuditText(pointIds, deps, NOTE_COLLECTION, texts, sayNow, later);
    // What the deleted memories said before is removed at the end, when it was looked for; a memory that is still somewhere keeps its own.
    const gone = new Set(limited ? [] : results.filter((r) => r.still_present.length === 0 && r.inseparable.length === 0).flatMap((r) => [r.root_id, ...r.ids, ...r.erased.map((p) => p.id)]));
    const kept = await stripAuditText(pointIds, wordingDeps(deps, gone), EARLIER_WORDINGS, texts, sayNow, later);
    const none = { stripped: 0, to_check: [] as string[], errors: [] as StripError[] };
    const previews = limited ? none : await stripPreviews(pointIds, deps, readable);
    const records = limited ? none : await stripToolRecords(pointIds, texts, deps);
    // Of the ids only those that are gone: a summary that was rewritten is still there, and so are the notes about it.
    const rewritten = new Set(results.flatMap((r) => [...r.open.related, ...r.derived.filter((p) => p.action === "rewritten").map((p) => p.id)]));
    const notes = await stripNotes(new Set([...pointIds].filter((x) => !rewritten.has(x) || results.some((r) => r.ids.includes(x)))), texts, deps, readable, limited, out.last_copy.length > 0, sayNow);
    // The list in the answer is cut (MAY_QUOTE_SHOWN). So: first what matches a main text, then what matches only another
    // field, then the entries named for an id alone; and inside the first two groups the longest match first.
    out.may_quote = [...byLength([...notes.maybe, ...audit.maybe, ...kept.maybe]), ...byLength([...notes.other, ...later.other]), ...later.ids];
    // The recall-trace sink (audit.recall_trace in Postgres) keeps every recall's query.
    const traces = await deps.stripRecallTrace?.(erasedTextMatcher(pointIds, texts), fingerprint);
    out.audit_entries_stripped += audit.stripped;
    out.previews_stripped += previews.stripped;
    out.tool_records_stripped += records.stripped + notes.stripped;
    out.conflict_reasons_stripped += notes.reasons;
    if (traces) out.recall_traces = { configured: traces.configured, stripped: out.recall_traces.stripped + traces.stripped };
    for (const x of records.to_check) toCheck.add(x);
    out.errors.push(...audit.errors.map((e) => ({ collection: NOTE_COLLECTION, ...e })), ...kept.errors.map((e) => ({ collection: EARLIER_WORDINGS, ...e })), ...previews.errors, ...records.errors, ...notes.errors, ...(traces?.error ? [{ collection: "audit.recall_trace", id: "*", error: traces.error }] : []));
    // Before the delete counts as finished, so that repeating a delete that failed here goes on here.
    const made = await dropWorkflowResults(deps, pointIds);
    out.workflow_results_deleted += made.deleted;
    out.errors.push(...made.errors);
    if (out.errors.length > 0) break;
    again = false;
    if (round > 0) try {
      // Their text is on the record of the delete until that is closed, so a repeat can go on without them.
      const done = preEdit.wordings.filter((w) => gone.has(w.memory));
      if (done.length > 0) await asSystem(() => deps.deletePoints(EARLIER_WORDINGS, done.map((w) => w.id))); // they may belong to the memory's owner
      for (const w of done) used.add(w.memory);
    } catch (err) { out.errors.push({ collection: EARLIER_WORDINGS, id: "*", error: message(err) }); break; }
    if (round > 0) for (const r of results) if (!finished.has(r)) { const s = await r.finish(); if (s === "done") finished.add(r); if (s === "again") again = true; }
  }
  out.to_check = [...toCheck];
  const said = results.flatMap((r) => [...r.erased.map((p) => payloadText(p.id, p.payload)), ...r.open.texts]).flatMap((t) => (t.content && !t.along ? [wordsOf(t.content).join(" ")] : [])).filter((t) => t.length >= QUOTE_NAMED), mine = new Set(results.map((r) => r.root_id));
  try {
    for (const { payload: p } of said.length > 0 ? await everyPoint(deps, OPEN_DELETES) : []) {
      const id = String(p?.memory_id), has = (Array.isArray(p?.texts) ? p.texts as ErasedText[] : []).flatMap((t) => [t.content ?? "", ...(t.texts ?? [])]).map((x) => wordsOf(x).join(" "));
      if (!mine.has(id) && !out.kept_for.includes(id) && has.some((x) => said.some((t) => includesAsWords(x, t)))) out.kept_for.push(id);
    }
  } catch (err) { out.errors.push({ collection: OPEN_DELETES, id: "*", error: message(err) }); }
  return out;
}
