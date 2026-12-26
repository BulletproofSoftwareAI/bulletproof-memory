/**
 * The graph_* MCP tools, on the Qdrant `memory_links` collection.
 *
 * memory_links is the one link store of the server: recall's graph-first routing
 * (traverseLinks), memory_trace, memory_organize link/unlink/traverse, cascading delete
 * and the dashboard graph (/api/graph-data) all read it. These tools read and write the
 * same points, so they work in every install, inside the compose container too, with no
 * Docker access and no second store. (Before this change they ran Cypher through
 * `docker exec … mgconsole` against Memgraph; see CHANGELOG.md.)
 *
 *   graph_store       one memory_links point per edge, id uuid5Id(source, relationship,
 *                     target) (the importer's id, src/memgraph-link-import.ts); a link that
 *                     already exists under any id is skipped; both ends must be memories
 *   graph_neighbors   the links at one memory, one scroll per end
 *   graph_traverse    breadth-first walk from a memory, typed edges
 *   graph_path        unweighted shortest path, undirected, bidirectional BFS
 *   graph_query       retired: there is no Cypher over memory_links
 *   graph_time_travel retired: unlink deletes the point, so past states cannot be rebuilt
 *
 * Read hygiene (AMG C3, as recall): every node returned comes from the hydrator
 * (hydrateAcrossTiers). A quarantined memory is never returned and is never a waypoint of
 * a walk or a path, so no returned edge touches it; every string in a returned payload
 * (content and the rest, at any depth, keys too) is masked with maskCredentials, and each node carries recall's
 * `use` marker; an id that does not hydrate is returned as {id, missing: true} and is a
 * dead end: never a waypoint, never a path end. graph_store treats a quarantined endpoint
 * as unknown. Project scope (optional `project`, `include_all_projects`): with `project`
 * given, scopedGraphDeps sets `inScope` to recall's rule (passesGraphProjectScope in
 * src/index.ts: that project or "global"; a memory with no project is dropped), applied at
 * hydration like quarantine, and graph_store refuses an endpoint outside it as unknown.
 * Without `project` (or with include_all_projects: true) no project scope applies.
 * A quarantined or out-of-scope memory is dropped silently, never emitted as
 * {id, missing: true} (that shape is only for a link end that is no memory at all), and no
 * returned edge touches it. A start (or path end) that is hidden, or is no memory, answers
 * the same empty result, so the answer never tells whether such an id exists.
 *
 * Failure policy: a read returns an empty result and logs one console.warn with a fixed
 * phrase, never backend text. graph_store throws GraphStoreError, whose message is a
 * fixed phrase.
 *
 * Every store access goes through GraphDeps, so the hermetic tests run on fakes and
 * src/index.ts wires the real Qdrant helpers.
 */
import { isUnfinished } from "./stored-text.js";
import { canonicalMemoryId, linkEmbeddingText, mapRelationship, uuid5Id } from "./memgraph-link-import.js";
import { isQuarantined as quarantinedPayload, maskCredentials, recallUse } from "./memory-guard.js";
import { isRetired } from "./rollback.js";

/** Hidden from every graph read, as from recall: quarantined, or retired by a rollback (AMG P2 item 15). */
function guardIsQuarantined(payload: unknown): boolean {
  return quarantinedPayload(payload) || isRetired(payload) || isUnfinished(payload);
}

// ─────────────────────────────────────────────────────────────────────────────
// Dependencies
// ─────────────────────────────────────────────────────────────────────────────

/** A memory_links point as the tools read it. */
export interface GraphLink {
  id: string;
  payload: Record<string, unknown>;
}

/** A memory as the hydrator returns it. */
export interface HydratedMemory {
  id: string;
  payload: Record<string, unknown>;
  tier: string;
}

/** Which links a scroll returns: every link whose source_id is in sourceIds AND whose target_id is in targetIds (an absent list does not constrain). */
export interface LinkFilter {
  sourceIds?: string[];
  targetIds?: string[];
}

export interface GraphDeps {
  /** Up to `limit` memory_links points matching `filter`. */
  scrollLinks(filter: LinkFilter, limit: number): Promise<GraphLink[]>;
  /** The id to store a link under, from the one that its ends and relationship give. Absent: that one. */
  linkId?: (id: string) => string;
  /** Write one memory_links point. */
  upsertLink(id: string, vector: number[], payload: Record<string, unknown>): Promise<void>;
  /** The embedding of `text`, or null when the embedder failed. */
  embed(text: string): Promise<number[] | null>;
  /** The memories among `ids`, keyed by id (ids that are no memory are absent). */
  hydrate(ids: string[]): Promise<Map<string, HydratedMemory>>;
  /** Project scope applied at hydration: a node whose payload fails it is not returned. Absent: no scope. */
  inScope?: (payload: Record<string, unknown>) => boolean;
  /** The hide predicate. Defaults to quarantined-or-retired (memory-guard isQuarantined, rollback isRetired); a test seam only. */
  isQuarantined?: (payload: unknown) => boolean;
  /** Where the read-failure warning goes. Defaults to console.warn. */
  warn?: (message: string) => void;
}

/** The optional project scope of a graph_* call, named as memory_recall's arguments. */
export interface GraphScopeArgs {
  project?: string;
  include_all_projects?: boolean;
}

/**
 * The deps for one call. With `project` given (and include_all_projects not true), a memory
 * is visible only when `passes(payload, project)` holds. src/index.ts passes recall's own
 * passesGraphProjectScope (that project or "global"; a memory with no project is dropped),
 * so the rule is not re-implemented here. Without `project` the deps come back unchanged:
 * no project scope, the behaviour before the argument existed. A `project` that is present
 * but not a non-empty string (the MCP schema refuses it; another caller might not) fails
 * closed: nothing is in scope.
 */
export function scopedGraphDeps(
  deps: GraphDeps,
  args: GraphScopeArgs,
  passes: (payload: Record<string, unknown>, project: string) => boolean,
): GraphDeps {
  const project = args.project;
  // Checked first, so include_all_projects cannot turn a malformed project into no scope
  // (the MCP schema refuses that combination too).
  if (project !== undefined && (typeof project !== "string" || project === "")) return { ...deps, inScope: () => false };
  if (args.include_all_projects === true || project === undefined) return deps;
  const outer = deps.inScope;
  return { ...deps, inScope: (payload) => (outer === undefined || outer(payload)) && passes(payload, project) };
}

// ─────────────────────────────────────────────────────────────────────────────
// Limits
// ─────────────────────────────────────────────────────────────────────────────

/** Links read per scroll (one scroll per end), as fetchCandidateLinks. */
export const GRAPH_LINK_SCROLL_LIMIT = 1000;
/** graph_neighbors returns at most this many neighbours. */
export const GRAPH_NEIGHBORS_CAP = 100;
/** graph_traverse visits at most this many nodes. */
export const GRAPH_TRAVERSE_NODE_CAP = 500;
/** graph_path explores at most this many nodes from both ends together. */
export const GRAPH_PATH_NODE_CAP = 5000;
/** The serialized (UTF-8 JSON) size limit of one edge's property map, after masking. */
export const GRAPH_EDGE_PROPERTIES_MAX_BYTES = 2048;
/** Nesting depth masked in an edge property map; deeper values are dropped. */
const MASK_MAX_DEPTH = 8;

/** The tools that replace the retired ones. */
export const GRAPH_REPLACEMENT_TOOLS = ["graph_neighbors", "graph_traverse", "graph_path", "memory_trace"] as const;

export const GRAPH_QUERY_RETIRED_MESSAGE =
  "graph_query is retired: memory links live in the Qdrant memory_links collection, which has no Cypher. " +
  "Use graph_neighbors, graph_traverse, graph_path or memory_trace. graph_query will be removed in the next major release.";

export const GRAPH_TIME_TRAVEL_RETIRED_MESSAGE =
  "graph_time_travel is retired: memory_links keeps no history (unlink deletes the link), so past states of the graph cannot be rebuilt. " +
  "Use graph_neighbors, graph_traverse, graph_path or memory_trace. graph_time_travel will be removed in the next major release.";

/** graph_store's failure: the message is a fixed phrase, safe to return to a caller. */
export class GraphStoreError extends Error {
  constructor(message: string) {
    super(message);
    // "Error", not "GraphStoreError": safeToolError passes a plain Error's message through
    // to the caller and replaces anything else with a generic phrase.
    this.name = "Error";
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared helpers
// ─────────────────────────────────────────────────────────────────────────────

type Direction = "outgoing" | "incoming" | "both";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A caller's id in the form link ends are stored in, or null when it cannot be a memory id. */
function memoryId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const id = canonicalMemoryId(raw.trim());
  // Memory ids are UUIDs (memory_store mints them). Anything else would make the
  // hydrator's batch retrieve answer 400, so it is no memory.
  return UUID_RE.test(id) ? id : null;
}

/** A stored link end as a string id, or null. */
function linkEnd(v: unknown): string | null {
  if (typeof v === "string" && v.trim() !== "") return canonicalMemoryId(v.trim());
  if (typeof v === "number" && Number.isInteger(v) && v >= 0) return String(v);
  return null;
}

/** A link's type: edge_type, then the legacy relationship field, in lower case. */
function linkRelationship(p: Record<string, unknown>): string {
  for (const k of ["edge_type", "relationship"]) {
    const v = p[k];
    if (typeof v === "string" && v.trim() !== "") return mapRelationship(v);
  }
  return "";
}

/** True when the link passes `filter` (matched on edge_type, then relationship). */
function matchesFilter(p: Record<string, unknown>, filter: string | undefined): boolean {
  if (filter === undefined || filter.trim() === "") return true;
  const want = mapRelationship(filter);
  for (const k of ["edge_type", "relationship"]) {
    const v = p[k];
    if (typeof v === "string" && mapRelationship(v) === want) return true;
  }
  return false;
}

function linkStrength(p: Record<string, unknown>): number {
  const v = p.strength;
  // Number(null), Number("") and Number(false) are 0: only a number or a numeric string counts.
  const s = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(s) ? s : 1.0;
}

/** The longest relationship graph_store accepts, in characters. */
export const GRAPH_RELATIONSHIP_MAX_CHARS = 128;
/** A raw property map this many times the cap is refused before it is masked. */
const RAW_PROPERTIES_FACTOR = 4;

/** One link read from `from`'s side: the neighbour it leads to and the way it was walked. */
interface Hop {
  linkId: string;
  from: string;
  to: string;
  direction: "outgoing" | "incoming";
  source_id: string;
  target_id: string;
  relationship: string;
  strength: number;
}

/** The links at the `ids`, read one scroll per end, as hops leaving those ids. */
async function hopsFrom(
  deps: GraphDeps,
  ids: string[],
  direction: Direction,
  relationshipFilter: string | undefined,
): Promise<{ hops: Hop[]; truncated: boolean }> {
  if (ids.length === 0) return { hops: [], truncated: false };
  const set = new Set(ids);
  const [outgoing, incoming] = await Promise.all([
    direction === "incoming" ? Promise.resolve([] as GraphLink[]) : deps.scrollLinks({ sourceIds: ids }, GRAPH_LINK_SCROLL_LIMIT),
    direction === "outgoing" ? Promise.resolve([] as GraphLink[]) : deps.scrollLinks({ targetIds: ids }, GRAPH_LINK_SCROLL_LIMIT),
  ]);
  const truncated = outgoing.length >= GRAPH_LINK_SCROLL_LIMIT || incoming.length >= GRAPH_LINK_SCROLL_LIMIT;
  const hops: Hop[] = [];
  const seen = new Set<string>();
  const add = (l: GraphLink, way: "outgoing" | "incoming") => {
    const p = l.payload ?? {};
    const s = linkEnd(p.source_id);
    const t = linkEnd(p.target_id);
    if (s === null || t === null || !matchesFilter(p, relationshipFilter)) return;
    // A self-link comes back from both scrolls; read it once, as outgoing.
    if (way === "incoming" && s === t && direction !== "incoming") return;
    const from = way === "outgoing" ? s : t;
    const to = way === "outgoing" ? t : s;
    if (!set.has(from)) return;
    const key = `${String(l.id)}\u0000${from}\u0000${way}`;
    if (seen.has(key)) return;
    seen.add(key);
    hops.push({
      linkId: String(l.id), from, to, direction: way,
      source_id: s, target_id: t, relationship: linkRelationship(p), strength: linkStrength(p),
    });
  };
  for (const l of outgoing) add(l, "outgoing");
  for (const l of incoming) add(l, "incoming");
  return { hops, truncated };
}

/** A node as the tools return it. */
export type GraphNode =
  | { id: string; tier: string; use: "instruction" | "evidence"; payload: Record<string, unknown> }
  | { id: string; missing: true };

/**
 * The read-hygiene gate. Returns the node to show, or null when the memory must not
 * appear (quarantined, or outside the project scope).
 */
function screenNode(deps: GraphDeps, id: string, h: HydratedMemory | undefined): GraphNode | null {
  if (!h) return { id, missing: true };
  const payload = h.payload ?? {};
  const quarantined = deps.isQuarantined ?? guardIsQuarantined;
  if (quarantined(payload)) return null;
  if (deps.inScope && !deps.inScope(payload)) return null;
  // Credentials are masked in every string field and every string in a list (tags), as
  // rag_search masks its documents; content is one of them.
  // At any depth (nested objects, lists of objects), keys too, with a "__proto__" key kept
  // as an own key; a value nested deeper than MASK_MAX_DEPTH is left out.
  const masked = maskJson(payload, 0) as Record<string, unknown>;
  // As recall: "instruction" only for an instruction-grade, unflagged memory; else "evidence".
  return { id, tier: h.tier, use: recallUse(payload), payload: masked };
}

/** Hydrate `ids` and screen each: visible nodes by id; hidden ids in the second set. */
async function hydrateScreened(deps: GraphDeps, ids: string[]): Promise<{ nodes: Map<string, GraphNode>; hidden: Set<string> }> {
  const unique = [...new Set(ids)];
  // Only UUIDs go to the hydrator: any other link end (a legacy Memgraph id, an integer)
  // would make its batch retrieve fail for the whole call. Those ends come back missing.
  const askable = unique.filter((id) => UUID_RE.test(id));
  const hydrated = askable.length > 0 ? await deps.hydrate(askable) : new Map<string, HydratedMemory>();
  const nodes = new Map<string, GraphNode>();
  const hidden = new Set<string>();
  for (const id of unique) {
    const node = screenNode(deps, id, hydrated.get(id));
    if (node) nodes.set(id, node);
    else hidden.add(id);
  }
  return { nodes, hidden };
}

function isMissing(node: GraphNode): boolean {
  return "missing" in node;
}

function readFailed(deps: GraphDeps, tool: string): void {
  // Fixed phrase: a backend's own error text can carry a key or a URL.
  (deps.warn ?? ((m: string) => console.warn(m)))(`[graph-tools][${tool}] memory_links read failed; returning an empty result`);
}

// ─────────────────────────────────────────────────────────────────────────────
// graph_store
// ─────────────────────────────────────────────────────────────────────────────

export interface GraphStoreArgs {
  node_type: string;
  node_id: string;
  properties?: Record<string, unknown>;
  edges?: Array<{ target_id: string; relationship: string; properties?: Record<string, unknown> }>;
}

export interface GraphStoreEdgeResult {
  link_id: string;
  source_id: string;
  relationship: string;
  target_id: string;
}

export interface GraphStoreResult {
  node_id: string;
  edges_created: number;
  edges_existing: number;
  created: GraphStoreEdgeResult[];
  existing: Array<GraphStoreEdgeResult>;
  rejected: Array<{ target_id: string; relationship: string; reason: string }>;
  /** Arguments accepted and not stored: memory_links has no home for them. */
  ignored: string[];
}

/** Mask every string (credentials) in a JSON value, keys included, depth-bounded: a node's payload, an edge's property map. */
function maskJson(value: unknown, depth: number): unknown {
  if (typeof value === "string") return maskCredentials(value).text;
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= MASK_MAX_DEPTH) return undefined;
  if (Array.isArray(value)) return value.map((v) => maskJson(v, depth + 1)).filter((v) => v !== undefined);
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const m = maskJson(v, depth + 1);
      // defineProperty: a "__proto__" key stays an own key instead of setting the prototype.
      if (m !== undefined) Object.defineProperty(out, maskCredentials(k).text, { value: m, enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return undefined; // functions, symbols, bigint: not JSON
}

export async function graphStore(args: GraphStoreArgs, deps: GraphDeps, now: () => string = () => new Date().toISOString()): Promise<GraphStoreResult> {
  const ignored: string[] = ["node_type"];
  if (args.properties !== undefined && Object.keys(args.properties).length > 0) ignored.push("properties");

  const result: GraphStoreResult = {
    node_id: args.node_id,
    edges_created: 0,
    edges_existing: 0,
    created: [],
    existing: [],
    rejected: [],
    ignored,
  };
  const source = memoryId(args.node_id);
  if (source !== null) result.node_id = source;
  const edges = args.edges ?? [];
  if (edges.length === 0) return result;

  const targets = edges.map((e) => memoryId(e.target_id));
  const candidates = [source, ...targets].filter((x): x is string => x !== null);

  let hydrated: Map<string, HydratedMemory>;
  try {
    hydrated = candidates.length > 0 ? await deps.hydrate([...new Set(candidates)]) : new Map();
  } catch {
    throw new GraphStoreError("graph_store: the memory collections could not be read");
  }
  // A memory the read tools would hide (quarantined, out of scope) is no endpoint either,
  // and it is refused with the same reason as an unknown id, so the answer tells nothing
  // about it.
  const quarantined = deps.isQuarantined ?? guardIsQuarantined;
  const known = new Map<string, HydratedMemory>();
  for (const [id, h] of hydrated) {
    const payload = h.payload ?? {};
    if (quarantined(payload) || (deps.inScope && !deps.inScope(payload))) continue;
    known.set(id, h);
  }
  const sourceKnown = source !== null && known.has(source);

  // Links that already exist from this source to these targets, under any id scheme
  // (memory_organize's keyToUUID("link_<src>_<tgt>"), the importer's, this tool's).
  const existingKeys = new Map<string, string>();
  const validTargets = [...new Set(targets.filter((t): t is string => t !== null && known.has(t)))];
  if (sourceKnown && validTargets.length > 0) {
    let links: GraphLink[];
    try {
      links = await deps.scrollLinks({ sourceIds: [source], targetIds: validTargets }, GRAPH_LINK_SCROLL_LIMIT);
    } catch {
      throw new GraphStoreError("graph_store: memory_links could not be read");
    }
    // A full page may hide an existing link, and writing past it could duplicate one:
    // fail closed, before anything is written.
    if (links.length >= GRAPH_LINK_SCROLL_LIMIT) {
      throw new GraphStoreError(`graph_store: these endpoints already have ${GRAPH_LINK_SCROLL_LIMIT} or more links to check; send fewer edges per call`);
    }
    for (const l of links) {
      const p = l.payload ?? {};
      const s = linkEnd(p.source_id);
      const t = linkEnd(p.target_id);
      if (s === null || t === null) continue;
      for (const k of ["edge_type", "relationship"]) {
        const r = p[k];
        if (typeof r !== "string" || r.trim() === "") continue;
        const key = `${s}\u0000${mapRelationship(r)}\u0000${t}`;
        if (!existingKeys.has(key)) existingKeys.set(key, String(l.id));
      }
    }
  }

  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i]!;
    const target = targets[i]!;
    const rawRel = typeof edge.relationship === "string" ? edge.relationship : "";
    const relationship = mapRelationship(rawRel);
    // The echo is the caller's own text, masked and cut to the relationship cap anyway.
    // Masked whole, then cut: cutting first could split a credential so the mask misses it.
    const echo = (v: unknown) => maskCredentials(String(v ?? "")).text.slice(0, GRAPH_RELATIONSHIP_MAX_CHARS);
    const reject = (reason: string) =>
      result.rejected.push({ target_id: target ?? echo(edge.target_id), relationship: echo(relationship || rawRel), reason });

    if (!sourceKnown) { reject("node_id is not an existing memory id"); continue; }
    if (target === null || !known.has(target)) { reject("target_id is not an existing memory id"); continue; }
    if (relationship === "") { reject("relationship is empty"); continue; }
    if (relationship.length > GRAPH_RELATIONSHIP_MAX_CHARS) { reject(`relationship is longer than ${GRAPH_RELATIONSHIP_MAX_CHARS} characters`); continue; }
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(relationship)) { reject("relationship holds a control character"); continue; }

    const key = `${source}\u0000${relationship}\u0000${target}`;
    const present = existingKeys.get(key);
    if (present !== undefined) {
      result.existing.push({ link_id: present, source_id: source!, relationship, target_id: target });
      continue;
    }

    const props = { ...(edge.properties ?? {}) };
    const strengthRaw = props.strength;
    delete props.strength;
    const strength = typeof strengthRaw === "number" && Number.isFinite(strengthRaw) ? strengthRaw : 1.0;
    const tooBig = `edge properties exceed ${GRAPH_EDGE_PROPERTIES_MAX_BYTES} bytes serialized`;
    // A map far over the cap is refused before masking walks it.
    let rawBytes: number;
    try {
      rawBytes = Buffer.byteLength(JSON.stringify(props) ?? "", "utf8");
    } catch {
      rawBytes = Infinity;
    }
    if (rawBytes > GRAPH_EDGE_PROPERTIES_MAX_BYTES * RAW_PROPERTIES_FACTOR) { reject(tooBig); continue; }
    const masked = maskJson(props, 0) as Record<string, unknown>;
    const hasProps = Object.keys(masked).length > 0;
    if (hasProps && Buffer.byteLength(JSON.stringify(masked), "utf8") > GRAPH_EDGE_PROPERTIES_MAX_BYTES) {
      reject(tooBig);
      continue;
    }

    const natural = uuid5Id(source!, relationship, target), linkId = deps.linkId?.(natural) ?? natural;
    let vector: number[] | null;
    try {
      vector = await deps.embed(linkEmbeddingText(source!, relationship, target));
    } catch {
      vector = null;
    }
    if (!vector) throw new GraphStoreError("graph_store: the embedder failed; links written before this edge are kept, and a re-run skips them");

    const payload: Record<string, unknown> = {
      source_id: source,
      target_id: target,
      edge_type: relationship,
      relationship,
      strength,
      created_at: now(),
      created_by: "graph_store",
    };
    if (hasProps) payload.properties = masked;
    try {
      await deps.upsertLink(linkId, vector, payload);
    } catch {
      throw new GraphStoreError("graph_store: memory_links write failed; links written before this edge are kept, and a re-run skips them");
    }
    existingKeys.set(key, linkId); // a repeat of this edge in the same call is skipped
    result.created.push({ link_id: linkId, source_id: source!, relationship, target_id: target });
  }

  result.edges_created = result.created.length;
  result.edges_existing = result.existing.length;
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// graph_neighbors
// ─────────────────────────────────────────────────────────────────────────────

export interface GraphNeighbor {
  node: GraphNode;
  relationship: string;
  direction: "outgoing" | "incoming";
  strength: number;
  link_id: string;
}

export async function graphNeighbors(
  args: { node_id: string; direction?: Direction; relationship_filter?: string },
  deps: GraphDeps,
): Promise<GraphNeighbor[]> {
  const id = memoryId(args.node_id);
  if (id === null) return [];
  try {
    const { nodes: self } = await hydrateScreened(deps, [id]);
    // The start must be a memory the caller may see. A hidden one (quarantined, out of
    // scope) and an id that is no memory answer the same empty result, so neither tells
    // the caller that the id exists.
    const selfNode = self.get(id);
    if (!selfNode || isMissing(selfNode)) return [];
    const { hops } = await hopsFrom(deps, [id], args.direction ?? "both", args.relationship_filter);
    const { nodes } = await hydrateScreened(deps, hops.map((h) => h.to));
    const out: GraphNeighbor[] = [];
    for (const h of hops) {
      const node = nodes.get(h.to);
      if (!node) continue;
      out.push({ node, relationship: h.relationship, direction: h.direction, strength: h.strength, link_id: h.linkId });
      if (out.length >= GRAPH_NEIGHBORS_CAP) break;
    }
    return out;
  } catch {
    readFailed(deps, "graph_neighbors");
    return [];
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// graph_traverse
// ─────────────────────────────────────────────────────────────────────────────

export interface GraphEdge {
  source_id: string;
  target_id: string;
  relationship: string;
  strength: number;
}

export interface GraphTraverseResult {
  nodes: Array<GraphNode & { depth: number }>;
  edges: GraphEdge[];
  /** True when the node cap or a scroll limit cut the walk short. */
  truncated: boolean;
}

function clampDepth(v: number | undefined, dflt: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : dflt;
  return Math.max(1, Math.min(10, n));
}

export async function graphTraverse(
  args: { start_id: string; direction?: Direction; max_depth?: number; relationship_filter?: string },
  deps: GraphDeps,
): Promise<GraphTraverseResult> {
  const empty: GraphTraverseResult = { nodes: [], edges: [], truncated: false };
  const start = memoryId(args.start_id);
  if (start === null) return empty;
  const maxDepth = clampDepth(args.max_depth, 3);
  const direction = args.direction ?? "outgoing";
  try {
    const { nodes: first } = await hydrateScreened(deps, [start]);
    const startNode = first.get(start);
    // As graph_neighbors: a hidden start and an id that is no memory answer alike.
    if (!startNode || isMissing(startNode)) return empty;

    const visited = new Map<string, GraphNode & { depth: number }>([[start, { ...startNode, depth: 0 }]]);
    const hidden = new Set<string>();
    const edges = new Map<string, GraphEdge>();
    let truncated = false;
    let frontier = [start];

    for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
      const r = await hopsFrom(deps, frontier, direction, args.relationship_filter);
      truncated ||= r.truncated;
      const fresh = [...new Set(r.hops.map((h) => h.to).filter((t) => !visited.has(t) && !hidden.has(t)))];
      // Screen first, then apply the cap: a hidden node takes no room and does not set
      // `truncated` (which would tell the caller it exists).
      const { nodes, hidden: h } = await hydrateScreened(deps, fresh);
      for (const x of h) hidden.add(x);
      const next: string[] = [];
      for (const id of fresh) {
        const node = nodes.get(id);
        if (!node) continue;
        if (visited.size >= GRAPH_TRAVERSE_NODE_CAP) { truncated = true; break; }
        visited.set(id, { ...node, depth });
        // A missing memory is returned but is a dead end: a deleted memory's leftover
        // links do not carry the walk on.
        if (!isMissing(node)) next.push(id);
      }
      for (const hop of r.hops) {
        if (!visited.has(hop.from) || !visited.has(hop.to)) continue;
        if (!edges.has(hop.linkId)) {
          edges.set(hop.linkId, { source_id: hop.source_id, target_id: hop.target_id, relationship: hop.relationship, strength: hop.strength });
        }
      }
      frontier = next;
    }
    return { nodes: [...visited.values()], edges: [...edges.values()], truncated };
  } catch {
    readFailed(deps, "graph_traverse");
    return empty;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// graph_path
// ─────────────────────────────────────────────────────────────────────────────

export interface GraphPathResult {
  found: boolean;
  length: number;
  nodes: GraphNode[];
  relationships: string[];
  /** True when a scroll limit or the node cap cut the search short: found: false is then no proof that no path exists. */
  truncated: boolean;
}

export async function graphPath(
  args: { from_id: string; to_id: string; max_depth?: number },
  deps: GraphDeps,
): Promise<GraphPathResult> {
  const none: GraphPathResult = { found: false, length: 0, nodes: [], relationships: [], truncated: false };
  const from = memoryId(args.from_id);
  const to = memoryId(args.to_id);
  if (from === null || to === null) return none;
  const maxDepth = clampDepth(args.max_depth, 6);
  try {
    const { nodes: ends } = await hydrateScreened(deps, [from, to]);
    const fromNode = ends.get(from);
    const toNode = ends.get(to);
    // Both ends must be memories the caller may see: a missing id is no path end.
    if (!fromNode || !toNode || isMissing(fromNode) || isMissing(toNode)) return none;
    if (from === to) return { found: true, length: 0, nodes: [fromNode], relationships: [], truncated: false };

    // Bidirectional BFS, undirected. parent[x] = the node one hop nearer that side's root,
    // with the relationship of the link between them.
    type Side = { parent: Map<string, { prev: string | null; rel: string; dist: number }>; frontier: string[]; depth: number };
    const a: Side = { parent: new Map([[from, { prev: null, rel: "", dist: 0 }]]), frontier: [from], depth: 0 };
    const b: Side = { parent: new Map([[to, { prev: null, rel: "", dist: 0 }]]), frontier: [to], depth: 0 };
    const shown = new Map<string, GraphNode>([[from, fromNode], [to, toNode]]);
    const hidden = new Set<string>();

    let truncated = false;
    let meet: { node: string; total: number } | null = null;
    while (a.frontier.length > 0 && b.frontier.length > 0 && a.depth + b.depth < maxDepth) {
      const side = a.frontier.length <= b.frontier.length ? a : b;
      const other = side === a ? b : a;
      const r = await hopsFrom(deps, side.frontier, "both", undefined);
      truncated ||= r.truncated;
      const hops = r.hops;
      const fresh = [...new Set(hops.map((h) => h.to).filter((t) => !side.parent.has(t) && !hidden.has(t) && !shown.has(t)))];
      // Screen first, then apply the cap: a hidden node takes no room.
      const { nodes, hidden: h } = await hydrateScreened(deps, fresh);
      for (const x of h) hidden.add(x);
      for (const id of fresh) {
        const node = nodes.get(id);
        if (!node) continue;
        // A missing memory can never be a step, so it takes no room under the cap.
        if (isMissing(node)) { hidden.add(id); continue; }
        if (shown.size >= GRAPH_PATH_NODE_CAP) { truncated = true; break; }
        shown.set(id, node);
      }

      const next: string[] = [];
      for (const hop of hops) {
        const node = shown.get(hop.to);
        // A missing memory is never a waypoint (the two ends hydrated, so they pass).
        if (side.parent.has(hop.to) || !node || isMissing(node)) continue;
        side.parent.set(hop.to, { prev: hop.from, rel: hop.relationship, dist: side.depth + 1 });
        next.push(hop.to);
        const o = other.parent.get(hop.to);
        if (o) {
          const total = side.depth + 1 + o.dist;
          if (!meet || total < meet.total) meet = { node: hop.to, total };
        }
      }
      side.frontier = next;
      side.depth += 1;
      // The whole level was expanded, so the smallest meeting total is the shortest path.
      // It is within maxDepth: the loop runs only while a.depth + b.depth < maxDepth, and
      // the other side's distance is at most its depth.
      if (meet) break;
    }
    if (!meet) return { ...none, truncated };

    // from … meet (a's parents, reversed), then meet … to (b's parents).
    const left: string[] = [];
    const leftRels: string[] = [];
    for (let x: string | null = meet.node; x !== null; ) {
      left.unshift(x);
      const p: { prev: string | null; rel: string } = a.parent.get(x)!;
      if (p.prev !== null) leftRels.unshift(p.rel);
      x = p.prev;
    }
    const right: string[] = [];
    const rightRels: string[] = [];
    for (let x: string | null = meet.node; x !== null; ) {
      const p: { prev: string | null; rel: string } = b.parent.get(x)!;
      if (p.prev !== null) { right.push(p.prev); rightRels.push(p.rel); }
      x = p.prev;
    }
    const ids = [...left, ...right];
    return {
      found: true,
      length: ids.length - 1,
      nodes: ids.map((id) => shown.get(id)!),
      relationships: [...leftRels, ...rightRels],
      truncated,
    };
  } catch {
    readFailed(deps, "graph_path");
    return none;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Retired tools: registered until the next major release, answer an error, touch no store
// ─────────────────────────────────────────────────────────────────────────────

export interface RetiredToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
}

export async function graphQuery(_args: { query: string; parameters?: Record<string, unknown> }): Promise<RetiredToolResult> {
  return { content: [{ type: "text", text: GRAPH_QUERY_RETIRED_MESSAGE }], isError: true };
}

export async function graphTimeTravel(_args: { node_id?: string; query?: string; as_of: string }): Promise<RetiredToolResult> {
  return { content: [{ type: "text", text: GRAPH_TIME_TRAVEL_RETIRED_MESSAGE }], isError: true };
}

/** Kept so older imports still compile: there is no long-lived connection to close. */
export async function closeDriver(): Promise<void> {
  return;
}
