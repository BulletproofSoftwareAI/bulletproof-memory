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
// Not covered: rows in the Postgres cold tier (memory.memories_cold, filled only
// by the manual stage-11 migration; recall can copy such a row back into
// memories_warm afterwards), the opt-in Postgres mirrors (STAGE_13_DUAL_WRITE:
// memory.episodes and memory.session_transcripts; STAGE_8_DUAL_WRITE: the audit
// log mirror), Memgraph nodes/edges, memory_links entries, the audit log (its
// earlier entries lose their text through stripAuditText below, which both
// erasure callers run after eraseMemory), a derived point written
// after this erasure read the derived points (memory_summarize re-checks its
// sources itself), and collections outside ERASURE_COLLECTIONS.

import { createHash } from "node:crypto";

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

export interface ErasureDeps {
  getPoint: (collection: string, id: PointId) => Promise<unknown>;
  deletePoints: (collection: string, ids: PointId[]) => Promise<void>;
  /** `offset` is inclusive (Qdrant scroll); `withPayload` may name the payload fields to return. */
  scrollPoints: (collection: string, filter?: Record<string, unknown>, limit?: number, offset?: PointId, withPayload?: boolean | string[]) => Promise<unknown[]>;
  /** Needed to rewrite a summary; without them a summary is reported as an error, not rewritten. */
  generateEmbedding?: (text: string) => Promise<number[] | null>;
  storePoint?: (collection: string, id: PointId, vector: number[], payload: Record<string, unknown>) => Promise<void>;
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
  /** Points still readable after the erasure. */
  still_present: Array<{ collection: string; collection_name: string; id: string }>;
}

const SCROLL_PAGE = 256;
const MAX_PASSES = 3;
const MAX_SCAN_PAGES = 100_000;
let maxScanPages = MAX_SCAN_PAGES;
const MAX_DERIVED_STEPS = 10_000;

/** Payload fields that name the memory a copy was made from. */
export const COPY_LINK_FIELDS = ["original_id", "original_ids", "source_memory_id"] as const;
/** Payload fields that name the memories a derived point (a summary, an extracted fact) was built from. */
export const DERIVED_LINK_FIELDS = [
  "summarized_from", "member_ids", "source_ids", "source_episode_ids", "source_fact_ids", "source_principle_ids",
] as const;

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
  for (const f of [...COPY_LINK_FIELDS, ...DERIVED_LINK_FIELDS, ...(COLLECTION_ID_FIELDS[collection] ?? [])]) {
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

// ── Summary formats ──────────────────────────────────────────────────────────
// The builders below are what memory_summarize and memory_organize write, and
// what erasure parses to remove one section, so the two cannot drift apart.

interface SectionFormat {
  /** The payload flag that marks the format, and the field listing one id per section. */
  flag: string;
  field: string;
  header: (n: number) => string;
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

const MAX_SPLITS = 1000;

function indicesOf(hay: string, needle: string, from: number): number[] {
  const out: number[] = [];
  for (let at = hay.indexOf(needle, from); at >= 0; at = hay.indexOf(needle, at + 1)) out.push(at);
  return out;
}

/**
 * Every way `content` reads as exactly `n` sections of `format` (a memory's own
 * text can contain a separator or a marker, so there can be more than one), or
 * null when there are too many to consider.
 */
export function sectionSplits(format: SectionFormat, content: string, n: number): string[][] | null {
  if (n < 1) return [];
  const header = format.header(n);
  if (!content.startsWith(header)) return [];
  const body = content.slice(header.length);
  if (!body.startsWith(format.marker(1))) return [];
  const lead = (i: number) => (i > 1 ? format.separator : "") + format.marker(i); // section i is 1-based
  const splits: string[][] = [];
  let overflow = false;
  const walk = (i: number, start: number, acc: string[]) => {
    if (overflow) return;
    const from = start + lead(i).length;
    if (i === n) {
      const sections = [...acc, body.slice(from)];
      if (buildSectioned(format, sections) === content) splits.push(sections);
      if (splits.length > MAX_SPLITS) overflow = true;
      return;
    }
    for (const next of indicesOf(body, lead(i + 1), from)) {
      walk(i + 1, next, [...acc, body.slice(from, next)]);
      if (overflow) return;
    }
  };
  walk(1, 0, []);
  return overflow ? null : splits;
}

type DerivedPlan =
  | { kind: "rewrite"; payload: Record<string, unknown>; content: string }
  | { kind: "delete"; reason: string }
  | { kind: "unchanged" };

/**
 * What to do with a derived point that names `target`: drop the target's
 * section (replacement null) or replace it with `replacement`. The point is
 * rewritten only when its text reads one way as one section per listed source
 * (when the erased text is known, the target's section must be that text);
 * otherwise it cannot be safely split and is deleted.
 */
export function planDerived(
  payload: Record<string, unknown>,
  target: string,
  oldContents: ReadonlySet<string>,
  replacement: string | null,
): DerivedPlan {
  const format = SECTION_FORMATS.find((f) => payload[f.flag] === true && namesId(payload, [f.field], target));
  if (!format) return { kind: "delete", reason: "derived content that cannot be split (not a sectioned summary)" };
  const ids = asArray(payload[format.field]);
  const positions = ids.map((v, i) => ((typeof v === "string" || typeof v === "number") && normalizePointId(v) === target ? i : -1)).filter((i) => i >= 0);
  if (replacement === null && positions.length === ids.length) {
    return { kind: "delete", reason: "nothing left once the erased memory's section is removed" };
  }
  const content = typeof payload.content === "string" ? payload.content : "";
  const splits = sectionSplits(format, content, ids.length);
  if (!splits || splits.length === 0) return { kind: "delete", reason: "summary text cannot be split into one section per source" };
  const fitting = oldContents.size > 0 ? splits.filter((sec) => positions.every((i) => oldContents.has(sec[i]))) : splits;
  // Already updated (the same rewrite reached this point through another copy).
  if (fitting.length === 0 && replacement !== null && splits.some((sec) => positions.every((i) => sec[i] === replacement))) {
    return { kind: "unchanged" };
  }
  if (fitting.length === 0) {
    return { kind: "delete", reason: "summary section does not match the erased text, so it cannot be split safely" };
  }
  const rebuild = (sections: string[]) => {
    const keepIds: unknown[] = [];
    const keep: string[] = [];
    ids.forEach((v, i) => {
      if (!positions.includes(i)) { keepIds.push(v); keep.push(sections[i]); }
      else if (replacement !== null) { keepIds.push(v); keep.push(replacement); }
    });
    return { keepIds, text: buildSectioned(format, keep) };
  };
  const outcomes = fitting.map(rebuild);
  if (new Set(outcomes.map((o) => o.text)).size !== 1) {
    return { kind: "delete", reason: "summary text splits more than one way, so it cannot be split safely" };
  }
  const { keepIds, text } = outcomes[0];
  return {
    kind: "rewrite",
    content: text,
    payload: { ...payload, content: text, [format.field]: keepIds, erasure_rewritten_at: new Date().toISOString() },
  };
}

function isMissingCollection(err: unknown): boolean {
  return err instanceof Error && /^Qdrant error: 404 /.test(err.message);
}
const message = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);

type Pt = { id?: unknown; payload?: Record<string, unknown> };

/**
 * Erase memory `rootId` and every copy of it from `collections` (default: all of
 * ERASURE_COLLECTIONS), and rewrite or delete the summaries built from it.
 * Never throws for a Qdrant error: errors are returned.
 */
export async function eraseMemory(
  rawRootId: string,
  deps: ErasureDeps,
  collections: readonly ErasureCollection[] = ALL_ERASURE_COLLECTIONS,
): Promise<ErasureResult> {
  const rootId = normalizePointId(rawRootId);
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
  const scanLinked = async (c: ErasureCollection, fields: readonly string[]): Promise<Pt[] | null> => {
    const out: Pt[] = [];
    let offset: PointId | undefined;
    for (let page = 0; page < MAX_SCAN_PAGES; page++) {
      let pts: Pt[];
      try {
        pts = await deps.scrollPoints(c.name, anyFieldSet(fields), SCROLL_PAGE, offset, [...fields]) as Pt[];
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
  const indexLinks = async (fields: readonly string[]): Promise<LinkIndex> => {
    const index: LinkIndex = new Map();
    for (const c of collections) {
      const byId = new Map<string, Set<string>>();
      for (const p of (await scanLinked(c, fields)) ?? []) {
        const pid = normalizePointId(p.id);
        for (const k of namedIds(p.payload, fields)) (byId.get(k) ?? byId.set(k, new Set()).get(k)!).add(pid);
      }
      index.set(c.name, byId);
    }
    return index;
  };

  // 1. The id and its copies, transitively.
  const seen = new Set<string>([rootId]);
  const contents = new Map<string, Set<string>>(); // id -> erased content, for summary sections
  const queue: string[] = [rootId];
  const drain = async (copies: LinkIndex) => {
    while (queue.length > 0) {
      const id = queue.shift()!;
      for (const c of collections) {
        let point: Pt | null;
        try {
          point = await deps.getPoint(c.name, qdrantPointId(id)) as Pt | null;
        } catch (err) {
          if (!isMissingCollection(err)) fail(c, id, err);
          continue;
        }
        if (point) {
          try {
            await deps.deletePoints(c.name, [qdrantPointId(id)]);
            erased.push({ collection: c.label, collection_name: c.name, id, via: id === rootId ? "id" : "original_id", payload: point.payload ?? {} });
            const text = point.payload?.content;
            if (typeof text === "string") (contents.get(id) ?? contents.set(id, new Set()).get(id)!).add(text);
          } catch (err) {
            fail(c, id, err);
          }
        }
        // Copies made under another id that name this one as their source.
        for (const cid of copies.get(c.name)?.get(id) ?? []) {
          if (!seen.has(cid)) { seen.add(cid); queue.push(cid); }
        }
      }
    }
  };

  // 2. A final re-scan: a copy made while the erasure ran (a tier transfer, a
  // recall promotion) may have landed in a collection already scanned.
  const rescan = async (): Promise<{ late: Array<{ c: ErasureCollection; id: string }>; copies: LinkIndex }> => {
    const copies = await indexLinks(COPY_LINK_FIELDS);
    const late: Array<{ c: ErasureCollection; id: string }> = [];
    for (const c of collections) {
      for (const [source, ids] of copies.get(c.name) ?? []) {
        if (!seen.has(source)) continue;
        for (const cid of ids) if (!seen.has(cid) && !late.some((f) => f.id === cid)) late.push({ c, id: cid });
      }
    }
    return { late, copies };
  };

  await drain(await indexLinks(COPY_LINK_FIELDS));
  // Copies still found after the last pass were never erased: reported in still_present.
  let unreached: Array<{ c: ErasureCollection; id: string }> = [];
  for (let pass = 0; pass <= MAX_PASSES; pass++) {
    const { late, copies } = await rescan();
    if (late.length === 0) break;
    if (pass === MAX_PASSES) { unreached = late; break; }
    for (const { id } of late) { seen.add(id); queue.push(id); }
    await drain(copies);
  }

  // 3. Summaries and other derived points built from an erased id: every point
  // with a derived link field is read once, and each one that names an erased
  // (or rewritten) id is re-read before it is changed.
  const derivedIndex = await indexLinks(DERIVED_LINK_FIELDS);
  const keys = [...seen];
  const work: Array<{ target: string; old: Set<string>; replacement: string | null }> =
    keys.filter((id) => collections.some((c) => derivedIndex.get(c.name)?.has(id)))
      .map((id) => ({ target: id, old: contents.get(id) ?? new Set<string>(), replacement: null }));
  const handled = new Set<string>(); // "collection\0point\0work step"
  const rewritten: Array<{ c: ErasureCollection; id: string; target: string; dropped: boolean }> = [];
  const deletedDerived: Array<{ c: ErasureCollection; id: string }> = [];
  for (let step = 0; step < work.length && step < MAX_DERIVED_STEPS; step++) {
    const { target, old, replacement } = work[step];
    for (const c of collections) {
      for (const pid of derivedIndex.get(c.name)?.get(target) ?? []) {
        const hk = `${c.name}\u0000${pid}\u0000${step}`;
        if (handled.has(hk)) continue;
        handled.add(hk);
        let p: Pt | null;
        try {
          p = await deps.getPoint(c.name, qdrantPointId(pid)) as Pt | null;
        } catch (err) {
          if (!isMissingCollection(err)) fail(c, pid, err);
          continue;
        }
        if (!p || !namesId(p.payload, DERIVED_LINK_FIELDS, target)) continue;
        const payload = p.payload ?? {};
        const before = typeof payload.content === "string" ? payload.content : "";
        const plan = planDerived(payload, target, old, replacement);
        if (plan.kind === "unchanged") continue;
        if (plan.kind === "rewrite") {
          const vector = deps.generateEmbedding && deps.storePoint ? await deps.generateEmbedding(plan.content).catch(() => null) : null;
          if (!vector || !deps.storePoint) {
            fail(c, pid, new Error("summary holds the erased text and could not be re-embedded for the rewrite; retry the erasure"));
            continue;
          }
          try {
            await deps.storePoint(c.name, qdrantPointId(pid), vector, plan.payload);
          } catch (err) {
            fail(c, pid, err);
            continue;
          }
          derived.push({ collection: c.label, collection_name: c.name, id: pid, source_id: target, action: "rewritten", reason: replacement === null ? "erased memory's section removed" : "a rewritten summary's section updated", old_content: before });
          rewritten.push({ c, id: pid, target, dropped: replacement === null });
          work.push({ target: pid, old: new Set([before]), replacement: plan.content });
        } else {
          try {
            await deps.deletePoints(c.name, [qdrantPointId(pid)]);
          } catch (err) {
            fail(c, pid, err);
            continue;
          }
          derived.push({ collection: c.label, collection_name: c.name, id: pid, source_id: target, action: "deleted", reason: plan.reason, old_content: before });
          deletedDerived.push({ c, id: pid });
          work.push({ target: pid, old: new Set([before]), replacement: null });
        }
      }
    }
  }

  // 4. Re-read: a delete Qdrant accepted but that did not stick is not an erasure.
  const still_present: ErasureResult["still_present"] = [];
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

  return { root_id: rootId, found: erased.length > 0 || seen.size > 1 || derived.length > 0, erased, derived, errors, still_present };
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

/** `v` with every text-bearing string replaced by its sha256 (keys become `<key>_sha256`); ids and metadata kept. */
function stripText(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripText);
  if (!v || typeof v !== "object") return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    // A recorded change's values are hashed whatever their type, except a change to a metadata field (project, type, status, sensitivity), whose values stay (a dashboard edit's changes.<field>.from/to).
    if (k === "from" || k === "to") out[`${k}_sha256`] = sha256(x);
    else if (isAuditIdKey(k) || isAuditMetaKey(k) || x === null || typeof x === "number" || typeof x === "boolean") out[k] = x;
    else if (typeof x === "string") out[`${k}_sha256`] = sha256(x);
    else if (Array.isArray(x) && !x.every((e) => e && typeof e === "object" && !Array.isArray(e))) out[`${k}_sha256`] = sha256(x);
    else out[k] = stripText(x);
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
  /** Its other text fields (a procedure's steps and notes, a trajectory's outcome …): window rule only. */
  texts?: string[];
  tags?: string[];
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
        this.addWindows(t.content);
        const n = normText(t.content);
        if (n && n.length < AUDIT_CONTENT_WINDOW && !this.shorts.includes(n)) this.shorts.push(n);
        const entity = t.content.split(/\s+/).slice(0, AUDIT_ENTITY_WORDS).join(" ");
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
function namedIdsIn(v: unknown, ids: ReadonlySet<string>, out = new Set<string>()): Set<string> {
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
  m: ContentMatcher;
  /** Rule (c): the tags of the erased ids this entry names, normalized. */
  tags: ReadonlySet<string>;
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
  if (typeof v === "string") return textAbout(v, ctx) ? `sha256:${sha256(v)}` : v;
  if (Array.isArray(v)) return v.map((e) => stripNaming(e, ctx));
  if (!v || typeof v !== "object") return v;
  const obj = v as Record<string, unknown>;
  if (namesAnyId(obj, ctx.ids)) return stripText(obj);
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(obj)) {
    if (typeof x === "string" && !isAuditIdKey(k)) {
      // Metadata (action, project, type …) is never memory text: only a quoted id hashes it.
      const about = isAuditMetaKey(k) ? quotesAnyId(x, ctx.ids) : textAbout(x, ctx);
      if (about) out[`${k}_sha256`] = sha256(x);
      else out[k] = x;
    } else out[k] = stripNaming(x, ctx);
  }
  return out;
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

function stringsIn(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const e of v) stringsIn(e, out);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v as Record<string, unknown>)) { if (!isErasedTextMetaKey(k)) stringsIn(x, out); }
  return out;
}

/** The text one payload holds, as an ErasedText for `id`: its main text, every other string, its tags. */
export function payloadText(id: string, payload: Record<string, unknown>): ErasedText {
  const mainKey = MAIN_TEXT_FIELDS.find((f) => typeof payload[f] === "string");
  const content = mainKey ? (payload[mainKey] as string) : undefined;
  const texts = stringsIn(Object.fromEntries(Object.entries(payload).filter(([k]) => k !== mainKey)));
  const tags = Array.isArray(payload.tags) ? payload.tags.filter((t): t is string => typeof t === "string") : undefined;
  return { id, content, texts, tags };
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

/**
 * The erased memories' earlier texts that only the audit log still holds: an
 * edit entry (the dashboard's `dashboard_edit`) that names an erased id keeps
 * `changes.<field>.from`, the text before the edit. Every audit entry is read;
 * each pre-edit text field (and pre-edit tags) is returned with the erased
 * texts, so the audit strip, the conflict-reason strip and the recall-trace
 * strip match it too. A scan error is returned, never swallowed.
 */
export async function preEditTexts(
  ids: ReadonlySet<string>,
  deps: Pick<AuditStripDeps, "scrollPoints">,
  collection = "audit_log",
): Promise<{ texts: ErasedText[]; error: string | null }> {
  const texts: ErasedText[] = [];
  if (ids.size === 0) return { texts, error: null };
  const visitObj = (v: unknown): void => {
    if (Array.isArray(v)) { for (const e of v) visitObj(e); return; }
    if (!v || typeof v !== "object") return;
    const obj = v as Record<string, unknown>;
    const changes = obj.changes;
    if (changes && typeof changes === "object" && !Array.isArray(changes) && namesAnyId(obj, ids)) {
      const named = [...namedIdsIn(Object.fromEntries(Object.entries(obj).filter(([k]) => isAuditIdKey(k))), ids)];
      const before: Record<string, unknown> = {};
      for (const [k, ch] of Object.entries(changes as Record<string, unknown>)) {
        if (ch && typeof ch === "object" && "from" in (ch as Record<string, unknown>)) before[k] = (ch as Record<string, unknown>).from;
      }
      for (const id of named) texts.push(payloadText(id, before));
    }
    for (const x of Object.values(obj)) visitObj(x);
  };
  const error = await scanAudit(collection, deps, async (p) => {
    const payload = p.payload ?? {};
    if (typeof payload.action === "string" && ERASURE_AUDIT_ACTIONS.has(payload.action)) return;
    visitObj(payload);
  });
  return { texts, error };
}

/** `sha256:<digest>` of a string: what a hashed free-text value becomes. */
export const textDigest = (s: string) => `sha256:${sha256(s)}`;

/** One predicate for every store an erasure strips: the string quotes an erased id or holds an erased text. */
export function erasedTextMatcher(ids: ReadonlySet<string>, texts: readonly ErasedText[]): (s: string) => boolean {
  const m = new ContentMatcher(texts);
  return (s) => quotesAnyId(s, ids) || m.holdsContent(s);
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
 *   words (ContentMatcher; NFKC, lower case, whitespace collapsed);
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
): Promise<{ stripped: number; errors: Array<{ id: string; error: string }> }> {
  const errors: Array<{ id: string; error: string }> = [];
  let stripped = 0;
  if (ids.size === 0 && texts.length === 0) return { stripped, errors };
  const m = new ContentMatcher(texts);
  const rewrite = (payload: Record<string, unknown>): Record<string, unknown> | null => {
    // An erasure's own record holds ids, a sha256 and fixed reasons, never text.
    if (typeof payload.action === "string" && ERASURE_AUDIT_ACTIONS.has(payload.action)) return null;
    const { text_erased_at: _was, ...body } = payload;
    const next = stripNaming(body, { ids, m, tags: m.tagsOf(namedIdsIn(body, ids)) }) as Record<string, unknown>;
    return JSON.stringify(next) === JSON.stringify(body) ? null : next; // nothing about an erased memory, or already stripped
  };

  const scan = await scanAudit(collection, deps, async (p) => {
    const next = rewrite(p.payload ?? {});
    if (!next) return;
    const pid = normalizePointId(p.id);
    try {
      // Written with a new vector (the neutral one when there is no embedding) or not at all: the old one embedded the text.
      const text = strippedAuditEmbeddingText(next);
      const vector = await deps.generateEmbedding(text).catch(() => null);
      const entry = { ...next, text_erased_at: new Date().toISOString() };
      if (deps.storeAuditEntry) await deps.storeAuditEntry(pid, vector, entry);
      else if (vector) await deps.storePoint(collection, pid, vector, entry);
      else {
        errors.push({ id: pid, error: "audit entry holds the erased text and could not be re-embedded without it; retry the erasure" });
        return;
      }
      stripped++;
    } catch (err) {
      errors.push({ id: pid, error: message(err) });
    }
  });
  if (scan) { errors.push({ id: "*", error: scan }); return { stripped, errors }; }

  // Read back: an entry still holding the text is an error, not a success.
  const failed = new Set(errors.map((e) => e.id));
  const check = await scanAudit(collection, deps, async (p) => {
    const pid = normalizePointId(p.id);
    if (!failed.has(pid) && rewrite(p.payload ?? {})) errors.push({ id: pid, error: "audit entry still holds the erased text after the rewrite" });
  });
  if (check) errors.push({ id: "*", error: check });
  return { stripped, errors };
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

/**
 * The daily conflict resolver writes its reason into the OTHER memory's payload
 * (`conflict_reason`, next to `conflict_related_id`: the erased memory). In each
 * memory collection, a surviving memory whose `conflict_related_id` is an
 * erased id (as stored: the resolver writes the id Qdrant returned) has its
 * `conflict_reason` replaced by `sha256:<digest>` when the reason quotes an
 * erased id or holds an erased text (erasedTextMatcher: the audit content
 * rules, a verbatim quote from the middle included). The memory itself is
 * kept; a scan or write error is returned.
 */
export async function stripConflictReasons(
  ids: ReadonlySet<string>,
  texts: readonly ErasedText[],
  deps: Pick<AuditStripDeps, "scrollPoints"> & { updatePayload: (collection: string, ids: PointId[], payload: Record<string, unknown>) => Promise<void> },
  collections: readonly ErasureCollection[],
): Promise<{ stripped: number; errors: Array<{ collection: string; id: string; error: string }> }> {
  const errors: Array<{ collection: string; id: string; error: string }> = [];
  let stripped = 0;
  if (ids.size === 0) return { stripped, errors };
  const about = erasedTextMatcher(ids, texts);
  const strs = [...ids];
  const nums = strs.filter((i) => /^\d+$/.test(i)).map(Number).filter(Number.isSafeInteger);
  const filter = { should: [
    { key: "conflict_related_id", match: { any: strs } },
    ...(nums.length ? [{ key: "conflict_related_id", match: { any: nums } }] : []),
  ] };
  for (const c of collections) {
    const scan = await scanAudit(c.name, deps, async (p) => {
      const reason = p.payload?.conflict_reason;
      if (typeof reason !== "string" || !about(reason)) return;
      const pid = normalizePointId(p.id);
      try {
        await deps.updatePayload(c.name, [qdrantPointId(pid)], { conflict_reason: textDigest(reason) });
        stripped++;
      } catch (err) {
        errors.push({ collection: c.name, id: pid, error: message(err) });
      }
    }, filter);
    if (scan) errors.push({ collection: c.name, id: "*", error: scan });
  }
  return { stripped, errors };
}
