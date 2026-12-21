#!/usr/bin/env node
// bulletproof-memory-memgraph-import: copy every Memgraph relationship that is not yet in
// the Qdrant `memory_links` collection into it, so an install moving off Memgraph loses no
// graph edge. The reverse of scripts/migrations/stage-12 (memory_links -> Memgraph).
//
//   bulletproof-memory-memgraph-import (--dry-run | apply | verify) [--mapping FILE]
//       [--report FILE] [--id-property NAME] [--node-label LABEL]
//       [--links-collection NAME] [--memory-collections A,B,...] [--no-memory-check]
//       [--batch N]
//
// An edge (a)-[r:TYPE]->(b) becomes the memory_links point
//   id       r.qdrant_id when it is a UUID (the id stage-12 copied from memory_links), else
//            uuid5(MEMGRAPH_LINK_NAMESPACE, "<source_id>|<relationship>|<target_id>")
//   vector   the embedding (OLLAMA_URL, EMBED_MODEL) of "<source_id> <relationship> <target_id>",
//            the text the server embeds for every link it writes (memory_organize link,
//            supersession, consolidation, causal links)
//   payload  r's own properties (qdrant_id aside), then source_id, target_id, relationship
//            and edge_type (TYPE in lower case: RELATED -> related), strength (r.strength,
//            else 1.0), created_at (r.created_at, else the import time), inferred_from
//            (r.inferred_from, else "memgraph-import"), imported_from "memgraph",
//            memgraph_relationship_type (TYPE as stored) and imported_at
// where source_id / target_id are the endpoints' memory ids: the node property
// --id-property (default node_id, the property stage-12 writes and the graph_* tools wrote
// while they ran on Memgraph), in
// the form the server stores link ends (normalizePointId: a UUID in lower-case hyphenated
// form; other ids as they are, an integer without leading zeros).
//
// Erasure: Memgraph never held the markers (inferred_from, auto_generated, evidence) that
// tell a similarity link from a derivation, so cascading_delete never follows an imported
// link (erasure.ts isImportedLink keys on imported_from / inferred_from).
//
// An edge already in memory_links (same source_id, target_id and relationship or
// edge_type, ids compared in canonical form) is never written again, so a re-run writes
// nothing. An edge with an endpoint that has no memory id is "dangling": it cannot become
// a link and is listed in the report and the mapping file, as are nodes without a memory
// id and memory ids that match no point in the memory collections.
//
// Exit status: 0 done (dry-run finished; apply wrote everything and the edge-set check
// passed; verify found every edge); 1 the edge-set check found Memgraph edges missing
// from memory_links (each named on stdout); 2 usage or configuration error (nothing was
// written to a store; the mapping and report files are opened before anything is
// written); 3 Memgraph, Qdrant, the embedder or the mapping file failed (safe to retry: a
// re-run skips what was written; the mapping file holds a line for every point written,
// unless the mapping file itself failed: then the report says mapping_complete false and
// the points it misses carry imported_from "memgraph").
//
// Settings: MEMGRAPH_URI (default bolt://localhost:7687; bolt://, bolt+s:// or bolt+ssc://
// only: a neo4j:// routing URI would send the credentials to hosts from the server's
// routing table, which MEMGRAPH_PASSWORD_ALLOWED_HOSTS never checked), MEMGRAPH_USER[_FILE],
// MEMGRAPH_PASSWORD[_FILE], MEMGRAPH_PASSWORD_ALLOWED_HOSTS; QDRANT_URL (default
// http://localhost:6333), QDRANT_API_KEY[_FILE], QDRANT_API_KEY_ALLOWED_HOSTS; OLLAMA_URL
// (default http://localhost:11434), EMBED_MODEL (alias OLLAMA_EMBEDDING_MODEL, default
// nomic-embed-text); BPM_REQUIRED_VARS. A credential never appears in argv or in output,
// and a backend's own error text is never printed (only a status or an error code).

import { createHash } from "node:crypto";
import { closeSync, constants as fsc, openSync, realpathSync, writeSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import neo4j, { type Driver } from "neo4j-driver";
import { CREDENTIAL_HOST_RULES, LOOPBACK_HOSTS, allowedHosts, credentialDestinationRefusal, normaliseHost } from "./credential-hosts.js";
import { ERASURE_COLLECTIONS, IMPORTED_LINK_MARKER, normalizePointId } from "./erasure.js";
import { MEMORY_COLLECTIONS } from "./memory-journal.js";
import { checkOllamaPin } from "./model-pin.js";
import { SERVER_FILE_SETTINGS, SecretConfigError, resolveServerSettings, type FileSetting } from "./secret-env.js";

const NAME = "bulletproof-memory-memgraph-import";

// ---------------------------------------------------------------------------
// Ids, relationship names, payloads: pure
// ---------------------------------------------------------------------------

/**
 * Namespace of the uuid5 point ids. Fixed forever: it is
 * uuid5(NAMESPACE_URL, "https://github.com/BulletproofSoftwareAI/bulletproof-memory/memgraph-link-import"),
 * and changing it would re-derive new ids for edges an earlier run already wrote.
 */
export const MEMGRAPH_LINK_NAMESPACE = "aa6712de-6bd3-5d6d-8c73-0d9d4f251586";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v.trim());
}

/** RFC 4122 version-5 UUID (SHA-1) of `name` in `namespace`. */
export function uuid5(name: string, namespace: string): string {
  if (!isUuid(namespace)) throw new Error("uuid5: namespace is not a UUID");
  const ns = Buffer.from(namespace.replace(/-/g, ""), "hex");
  const h = createHash("sha1").update(ns).update(Buffer.from(name, "utf8")).digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** A Memgraph relationship type as a memory_links relationship: lower case (RELATED -> related). */
export function mapRelationship(type: string): string {
  return type.trim().toLowerCase();
}

/**
 * A memory id as the server stores it at a link end (erasure.ts canonicalIdValue): a UUID
 * in any spelling Qdrant accepts becomes lower-case hyphenated, an integer loses leading
 * zeros, any other id is left as it is. linkNeighbours matches link ends exactly against
 * this form.
 */
export function canonicalMemoryId(id: string): string {
  return normalizePointId(id);
}

/** The identity of a link: source, relationship, target, ids in canonical form. */
export function edgeKey(sourceId: string, relationship: string, targetId: string): string {
  return `${normalizePointId(sourceId)}\u0000${relationship}\u0000${normalizePointId(targetId)}`;
}

export type IdSource = "qdrant_id" | "uuid5";

/** The uuid5 point id of a link: uuid5(MEMGRAPH_LINK_NAMESPACE, "<source_id>|<relationship>|<target_id>"). */
export function uuid5Id(sourceId: string, relationship: string, targetId: string): string {
  return uuid5(`${sourceId}|${relationship}|${targetId}`, MEMGRAPH_LINK_NAMESPACE);
}

/** The point id for an edge: its qdrant_id property when that is a UUID, else the uuid5 of the identity. */
export function derivePointId(qdrantId: unknown, sourceId: string, relationship: string, targetId: string): { id: string; idSource: IdSource } {
  if (isUuid(qdrantId)) return { id: normalizePointId(qdrantId.trim()), idSource: "qdrant_id" };
  return { id: uuid5Id(sourceId, relationship, targetId), idSource: "uuid5" };
}

/** The text a link is embedded from: the server's own (`${source} ${relationship} ${target}`). */
export function linkEmbeddingText(sourceId: string, relationship: string, targetId: string): string {
  return `${sourceId} ${relationship} ${targetId}`;
}

/**
 * Payload fields the importer sets; an edge property of the same name is replaced.
 * inferred_from is not among them: the edge's own value is kept when it has one.
 */
const OWN_FIELDS = new Set([
  "source_id", "target_id", "relationship", "edge_type", "strength", "created_at",
  "imported_from", "memgraph_relationship_type", "imported_at",
]);

/** Builds the memory_links payload for an edge. `props` are plain JS values (see plainValue). */
export function buildPayload(
  edge: { type: string; props: Record<string, unknown> },
  sourceId: string,
  targetId: string,
  importedAt: string,
): Record<string, unknown> {
  const relationship = mapRelationship(edge.type);
  const carried: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(edge.props)) {
    if (k === "qdrant_id" || OWN_FIELDS.has(k) || v === undefined || v === null) continue;
    carried[k] = v;
  }
  const strength = edge.props.strength;
  const createdAt = edge.props.created_at;
  return {
    ...carried,
    // Not an authoritative derivation: cascading_delete never follows it (erasure.ts isImportedLink).
    inferred_from: carried.inferred_from ?? IMPORTED_LINK_MARKER.inferred_from,
    source_id: sourceId,
    target_id: targetId,
    relationship,
    edge_type: relationship,
    strength: typeof strength === "number" && Number.isFinite(strength) ? strength : 1.0,
    created_at: typeof createdAt === "string" && createdAt !== "" ? createdAt : importedAt,
    imported_from: "memgraph",
    memgraph_relationship_type: edge.type,
    imported_at: importedAt,
  };
}

// ---------------------------------------------------------------------------
// The two stores and the embedder, as the planner sees them
// ---------------------------------------------------------------------------

export interface GraphEdge {
  /** Memgraph's id(r), decimal. */
  edgeId: string;
  /** type(r) as stored. */
  type: string;
  /** properties(r), converted to plain JS values. */
  props: Record<string, unknown>;
  /** id(a), id(b), decimal. */
  sourceNode: string;
  targetNode: string;
  /** The endpoints' --id-property values: a non-empty string, or null with the reason. */
  sourceMemoryId: string | null;
  targetMemoryId: string | null;
  sourceIdProblem?: string;
  targetIdProblem?: string;
}

export interface GraphNodeInfo {
  /** Memgraph's id(n), decimal. */
  nodeId: string;
  labels: string[];
  /** Property names only: values can hold memory content. */
  propertyKeys: string[];
  reason: string;
}

export interface GraphSource {
  edges(): AsyncIterable<GraphEdge>;
  /** Every node (within the label filter) without a usable memory id. */
  nodesWithoutMemoryId(): AsyncIterable<GraphNodeInfo>;
  /** With a label filter: how many edges it leaves out (an endpoint without the label). */
  edgesOutsideLabel?(): Promise<number>;
}

export interface ExistingLink {
  pointId: string;
  sourceId: unknown;
  targetId: unknown;
  relationship: unknown;
  edgeType: unknown;
}

export interface LinkPoint {
  id: string;
  vector: number[];
  payload: Record<string, unknown>;
}

export interface LinkStore {
  /** The links collection: whether it exists, and its vector size (null: named or unknown vectors). */
  collectionInfo(): Promise<{ exists: boolean; vectorSize: number | null }>;
  scrollLinks(): AsyncIterable<ExistingLink>;
  upsert(points: LinkPoint[]): Promise<void>;
  /** Of `ids`, the ones (canonical form) that are a point in any memory collection. */
  existingMemoryIds(ids: string[]): Promise<Set<string>>;
}

export type Embedder = (text: string) => Promise<number[]>;

// ---------------------------------------------------------------------------
// Errors and exit codes
// ---------------------------------------------------------------------------

export const EXIT_OK = 0;
export const EXIT_MISSING = 1;
export const EXIT_CONFIG = 2;
export const EXIT_BACKEND = 3;

/** Usage or configuration (exit 2). */
export class ImportConfigError extends Error {
  constructor(message: string) { super(message); this.name = "ImportConfigError"; }
}

/** A store or the embedder failed (exit 3). The message never holds a backend's own text. */
export class ImportBackendError extends Error {
  constructor(message: string) { super(message); this.name = "ImportBackendError"; }
}

// ---------------------------------------------------------------------------
// Planning, applying, verifying
// ---------------------------------------------------------------------------

export type Action = "present" | "would_write" | "written" | "duplicate" | "dangling" | "conflict";
export type Mode = "dry-run" | "apply" | "verify";

/** One mapping-file line: a Memgraph edge and the memory_links point it is (or would be). */
export interface MappingEntry {
  memgraph_edge_id: string;
  memgraph_type: string;
  source_id: string | null;
  relationship: string;
  target_id: string | null;
  point_id: string | null;
  id_source: IdSource | "existing" | null;
  action: Action;
  reason?: string;
}

export interface DanglingEdge {
  memgraph_edge_id: string;
  memgraph_type: string;
  source_node: string;
  target_node: string;
  source_id: string | null;
  target_id: string | null;
  reason: string;
}

export interface ImportReport {
  tool: string;
  mode: Mode;
  started_at: string;
  finished_at: string;
  links_collection: string;
  id_property: string;
  node_label: string | null;
  memory_check: boolean;
  counts: {
    memgraph_edges: number;
    convertible_edges: number;
    distinct_links: number;
    present: number;
    to_write: number;
    written: number;
    duplicates: number;
    dangling: number;
    conflicts: number;
    nodes_without_memory_id: number;
    memory_ids_without_memory: number;
    /** Edges --node-label left out (an endpoint without the label): not read, imported or checked. */
    edges_excluded_by_label: number;
    missing: number;
  };
  dangling_edges: DanglingEdge[];
  nodes_without_memory_id: GraphNodeInfo[];
  memory_ids_without_memory: Array<{ memory_id: string; edges: number }>;
  conflicts: Array<{ memgraph_edge_id: string; source_id: string; relationship: string; target_id: string; tried: string[] }>;
  missing: Array<{ memgraph_edge_id: string; source_id: string; relationship: string; target_id: string; point_id: string | null }>;
  /** With --mapping: true when every line was written to the mapping file (set by runCli). */
  mapping_complete?: boolean;
}

export interface ImportOptions {
  mode: Mode;
  linksCollection: string;
  idProperty: string;
  nodeLabel: string | null;
  memoryCheck: boolean;
  batch: number;
  now?: () => string;
  /**
   * Called after each batch is written to Qdrant, with that batch's mapping entries
   * (action "written"), so a run that fails later still records what it wrote.
   */
  onWritten?: (entries: MappingEntry[]) => void;
}

export interface ImportResult {
  exitCode: number;
  report: ImportReport;
  mapping: MappingEntry[];
}

interface LinkIndex {
  /** edge key -> point id */
  keys: Map<string, string>;
  /** point id -> edge key ("" when the point is not a readable link) */
  ids: Map<string, string>;
}

function asIdString(v: unknown): string | null {
  if (typeof v === "string" && v !== "") return v;
  if (typeof v === "number" && Number.isInteger(v) && v >= 0) return String(v);
  return null;
}

/** Every memory_links point, indexed by identity and by id. A link counts under both its relationship and its edge_type. */
export async function readLinkIndex(store: LinkStore): Promise<LinkIndex> {
  const keys = new Map<string, string>();
  const ids = new Map<string, string>();
  for await (const l of store.scrollLinks()) {
    const pid = normalizePointId(l.pointId);
    const s = asIdString(l.sourceId);
    const t = asIdString(l.targetId);
    let first = "";
    if (s !== null && t !== null) {
      for (const r of [l.relationship, l.edgeType]) {
        if (typeof r !== "string" || r === "") continue;
        const k = edgeKey(s, r.toLowerCase(), t);
        if (!keys.has(k)) keys.set(k, pid);
        if (first === "") first = k;
      }
    }
    ids.set(pid, first);
  }
  return { keys, ids };
}

/**
 * Reads Memgraph and memory_links and decides, per edge, what it is. Writes nothing.
 * Returns the mapping (one entry per Memgraph edge), the points to write, and the report.
 */
export async function plan(graph: GraphSource, store: LinkStore, opts: ImportOptions, importedAt: string) {
  const index = await readLinkIndex(store);
  const mapping: MappingEntry[] = [];
  const dangling: DanglingEdge[] = [];
  const conflicts: ImportReport["conflicts"] = [];
  const toWrite: Array<{ entry: MappingEntry; edge: GraphEdge }> = [];
  const planned = new Map<string, string>(); // edge key -> point id, this run
  const plannedIds = new Map<string, string>(); // point id -> edge key, this run
  const memoryRefs = new Map<string, { id: string; edges: number }>();
  let edges = 0;
  let convertible = 0;
  let present = 0;
  let duplicates = 0;

  for await (const e of graph.edges()) {
    edges += 1;
    const relationship = mapRelationship(e.type);
    const sId = e.sourceMemoryId === null ? null : canonicalMemoryId(e.sourceMemoryId);
    const tId = e.targetMemoryId === null ? null : canonicalMemoryId(e.targetMemoryId);
    if (sId === null || tId === null) {
      const reasons: string[] = [];
      if (sId === null) reasons.push(`source ${e.sourceIdProblem ?? `has no ${opts.idProperty}`}`);
      if (tId === null) reasons.push(`target ${e.targetIdProblem ?? `has no ${opts.idProperty}`}`);
      const reason = reasons.join("; ");
      dangling.push({
        memgraph_edge_id: e.edgeId, memgraph_type: e.type, source_node: e.sourceNode, target_node: e.targetNode,
        source_id: sId, target_id: tId, reason,
      });
      mapping.push({
        memgraph_edge_id: e.edgeId, memgraph_type: e.type, source_id: sId, relationship,
        target_id: tId, point_id: null, id_source: null, action: "dangling", reason,
      });
      continue;
    }
    convertible += 1;
    const s = sId;
    const t = tId;
    for (const m of [s, t]) {
      const n = normalizePointId(m);
      const ref = memoryRefs.get(n);
      if (ref) ref.edges += 1; else memoryRefs.set(n, { id: m, edges: 1 });
    }
    const key = edgeKey(s, relationship, t);
    const base = { memgraph_edge_id: e.edgeId, memgraph_type: e.type, source_id: s, relationship, target_id: t };

    const existing = index.keys.get(key);
    if (existing !== undefined) {
      present += 1;
      mapping.push({ ...base, point_id: existing, id_source: "existing", action: "present" });
      continue;
    }
    const already = planned.get(key);
    if (already !== undefined) {
      duplicates += 1;
      mapping.push({ ...base, point_id: already, id_source: null, action: "duplicate", reason: "same link as an earlier Memgraph edge" });
      continue;
    }
    // qdrant_id first, then the uuid5; an id held by a different link is never overwritten.
    const first = derivePointId(e.props.qdrant_id, s, relationship, t);
    const candidates: Array<{ id: string; idSource: IdSource }> = [first];
    if (first.idSource === "qdrant_id") candidates.push({ id: uuid5Id(s, relationship, t), idSource: "uuid5" });
    const free = candidates.find((c) => {
      const holder = index.ids.get(c.id) ?? plannedIds.get(c.id);
      return holder === undefined || holder === key;
    });
    if (!free) {
      conflicts.push({ ...base, source_id: s, target_id: t, tried: candidates.map((c) => c.id) });
      mapping.push({
        ...base, point_id: null, id_source: null, action: "conflict",
        reason: "every candidate point id is held by a different link",
      });
      continue;
    }
    planned.set(key, free.id);
    plannedIds.set(free.id, key);
    const entry: MappingEntry = { ...base, point_id: free.id, id_source: free.idSource, action: "would_write" };
    if (free !== first) entry.reason = "qdrant_id is held by a different link; uuid5 id used";
    mapping.push(entry);
    toWrite.push({ entry, edge: e });
  }

  const nodesWithout: GraphNodeInfo[] = [];
  for await (const n of graph.nodesWithoutMemoryId()) nodesWithout.push(n);
  const excludedByLabel = opts.nodeLabel !== null && graph.edgesOutsideLabel ? await graph.edgesOutsideLabel() : 0;

  let withoutMemory: ImportReport["memory_ids_without_memory"] = [];
  if (opts.memoryCheck && memoryRefs.size > 0) {
    const found = await store.existingMemoryIds([...memoryRefs.values()].map((r) => r.id));
    withoutMemory = [...memoryRefs.entries()]
      .filter(([n]) => !found.has(n))
      .map(([, r]) => ({ memory_id: r.id, edges: r.edges }));
  }

  const report: ImportReport = {
    tool: NAME,
    mode: opts.mode,
    started_at: importedAt,
    finished_at: importedAt,
    links_collection: opts.linksCollection,
    id_property: opts.idProperty,
    node_label: opts.nodeLabel,
    memory_check: opts.memoryCheck,
    counts: {
      memgraph_edges: edges,
      convertible_edges: convertible,
      distinct_links: present + toWrite.length + conflicts.length,
      present,
      to_write: toWrite.length,
      written: 0,
      duplicates,
      dangling: dangling.length,
      conflicts: conflicts.length,
      nodes_without_memory_id: nodesWithout.length,
      memory_ids_without_memory: withoutMemory.length,
      edges_excluded_by_label: excludedByLabel,
      missing: 0,
    },
    dangling_edges: dangling,
    nodes_without_memory_id: nodesWithout,
    memory_ids_without_memory: withoutMemory,
    conflicts,
    missing: [],
  };
  return { mapping, toWrite, report };
}

/** The edge-set check: every convertible Memgraph edge's (source, relationship, target) is in memory_links. */
export async function findMissing(mapping: MappingEntry[], store: LinkStore): Promise<ImportReport["missing"]> {
  const index = await readLinkIndex(store);
  const missing: ImportReport["missing"] = [];
  for (const m of mapping) {
    if (m.action === "dangling" || m.source_id === null || m.target_id === null) continue;
    if (index.keys.has(edgeKey(m.source_id, m.relationship, m.target_id))) continue;
    missing.push({ memgraph_edge_id: m.memgraph_edge_id, source_id: m.source_id, relationship: m.relationship, target_id: m.target_id, point_id: m.point_id });
  }
  return missing;
}

/** Runs one mode against the given stores. Throws ImportConfigError / ImportBackendError. */
export async function runImport(graph: GraphSource, store: LinkStore, embed: Embedder | null, opts: ImportOptions): Promise<ImportResult> {
  const now = opts.now ?? (() => new Date().toISOString());
  const startedAt = now();
  const info = await store.collectionInfo();
  if (!info.exists && opts.mode === "apply") {
    throw new ImportConfigError(`the Qdrant collection ${opts.linksCollection} does not exist; create it first (bulletproof-memory-init qdrant)`);
  }
  if (info.exists && opts.mode === "apply" && info.vectorSize === null) {
    throw new ImportConfigError(`the Qdrant collection ${opts.linksCollection} has named or unknown vectors; expected one unnamed vector`);
  }
  const { mapping, toWrite, report } = await plan(graph, store, opts, startedAt);

  if (opts.mode === "apply" && toWrite.length > 0) {
    if (embed === null) throw new ImportConfigError("apply needs an embedder");
    const batch: Array<{ point: LinkPoint; entry: MappingEntry }> = [];
    const flush = async () => {
      if (batch.length === 0) return;
      await store.upsert(batch.map((b) => b.point));
      for (const b of batch) b.entry.action = "written";
      report.counts.written += batch.length;
      opts.onWritten?.(batch.map((b) => b.entry));
      batch.length = 0;
    };
    for (const w of toWrite) {
      const s = w.entry.source_id!;
      const t = w.entry.target_id!;
      const vector = await embed(linkEmbeddingText(s, w.entry.relationship, t));
      if (vector.length !== info.vectorSize) {
        const msg = `the embedding has ${vector.length} dimensions but ${opts.linksCollection} holds ${info.vectorSize}-dimension vectors; check EMBED_MODEL`;
        // Exit 2 promises nothing was written; once a batch is in, it is a backend failure.
        if (report.counts.written > 0) throw new ImportBackendError(`${msg} (${report.counts.written} points were written before it)`);
        throw new ImportConfigError(msg);
      }
      batch.push({ point: { id: w.entry.point_id!, vector, payload: buildPayload(w.edge, s, t, startedAt) }, entry: w.entry });
      if (batch.length >= opts.batch) await flush();
    }
    await flush();
  }

  let exitCode = EXIT_OK;
  if (opts.mode === "apply" || opts.mode === "verify") {
    report.missing = await findMissing(mapping, store);
    report.counts.missing = report.missing.length;
    if (report.missing.length > 0) exitCode = EXIT_MISSING;
  }
  report.finished_at = now();
  return { exitCode, report, mapping };
}

// ---------------------------------------------------------------------------
// Memgraph over Bolt
// ---------------------------------------------------------------------------

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** A Bolt value as a plain JS value for a Qdrant payload; undefined when it has no JSON form. */
export function plainValue(v: unknown): unknown {
  if (v === null || v === undefined) return undefined;
  if (typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (neo4j.isInt(v)) return v.inSafeRange() ? v.toNumber() : v.toString();
  if (
    neo4j.isDate(v) || neo4j.isDateTime(v) || neo4j.isLocalDateTime(v) || neo4j.isLocalTime(v) ||
    neo4j.isTime(v) || neo4j.isDuration(v) || neo4j.isPoint(v)
  ) return String(v);
  if (Array.isArray(v)) return v.map(plainValue).filter((x) => x !== undefined);
  if (typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      const p = plainValue(x);
      if (p !== undefined) out[k] = p;
    }
    return out;
  }
  return undefined;
}

function memoryIdOf(v: unknown, prop: string): { id: string | null; problem?: string } {
  if (v === null || v === undefined) return { id: null, problem: `has no ${prop}` };
  if (typeof v === "string" && v.trim() !== "") return { id: v };
  return { id: null, problem: `${prop} is not a non-empty string` };
}

function boltId(v: unknown): string {
  return neo4j.isInt(v) ? v.toString() : String(v);
}

/** The driver's error code (e.g. Neo.ClientError.Security.Unauthorized, ServiceUnavailable), never its message. */
export function boltFailure(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9_.]{1,100}$/.test(code) ? code : "error";
}

export function boltGraphSource(driver: Driver, opts: { idProperty: string; nodeLabel: string | null; pageSize?: number }): GraphSource {
  if (!IDENT_RE.test(opts.idProperty)) throw new ImportConfigError("--id-property must be a plain property name");
  if (opts.nodeLabel !== null && !IDENT_RE.test(opts.nodeLabel)) throw new ImportConfigError("--node-label must be a plain label name");
  // Both are checked identifiers, so they can be written into the query.
  const L = opts.nodeLabel === null ? "" : `:\`${opts.nodeLabel}\``;
  const P = `\`${opts.idProperty}\``;
  const pageSize = opts.pageSize ?? 1000;

  async function run(query: string, params: Record<string, unknown>): Promise<Array<{ get(k: string): unknown }>> {
    const session = driver.session({ defaultAccessMode: neo4j.session.READ });
    try {
      const r = await session.run(query, params);
      return r.records;
    } catch (err) {
      throw new ImportBackendError(`Memgraph query failed (${boltFailure(err)})`);
    } finally {
      await session.close().catch(() => {});
    }
  }
  const page = (query: string, after: string) => run(query, { after: neo4j.int(after), limit: neo4j.int(pageSize) });

  return {
    async edgesOutsideLabel() {
      if (opts.nodeLabel === null) return 0;
      const L1 = `\`${opts.nodeLabel}\``;
      const rows = await run(`MATCH (a)-[r]->(b) WHERE NOT (a:${L1} AND b:${L1}) RETURN count(r) AS n`, {});
      const n = rows[0]?.get("n");
      return neo4j.isInt(n) ? n.toNumber() : typeof n === "number" ? n : 0;
    },
    async *edges() {
      let after = "-1";
      for (;;) {
        const rows = await page(
          `MATCH (a${L})-[r]->(b${L}) WHERE id(r) > $after ` +
          `RETURN id(r) AS rid, type(r) AS type, properties(r) AS props, id(a) AS aid, id(b) AS bid, a.${P} AS amid, b.${P} AS bmid ` +
          `ORDER BY rid LIMIT $limit`,
          after,
        );
        for (const row of rows) {
          const props = (plainValue(row.get("props")) ?? {}) as Record<string, unknown>;
          const a = memoryIdOf(row.get("amid"), opts.idProperty);
          const b = memoryIdOf(row.get("bmid"), opts.idProperty);
          const edge: GraphEdge = {
            edgeId: boltId(row.get("rid")),
            type: String(row.get("type")),
            props,
            sourceNode: boltId(row.get("aid")),
            targetNode: boltId(row.get("bid")),
            sourceMemoryId: a.id,
            targetMemoryId: b.id,
          };
          if (a.problem) edge.sourceIdProblem = a.problem;
          if (b.problem) edge.targetIdProblem = b.problem;
          yield edge;
        }
        if (rows.length < pageSize) return;
        after = boltId(rows[rows.length - 1]!.get("rid"));
      }
    },
    async *nodesWithoutMemoryId() {
      let after = "-1";
      for (;;) {
        const rows = await page(
          `MATCH (n${L}) WHERE id(n) > $after RETURN id(n) AS nid, labels(n) AS labels, keys(n) AS keys, n.${P} AS mid ` +
          `ORDER BY nid LIMIT $limit`,
          after,
        );
        for (const row of rows) {
          const m = memoryIdOf(row.get("mid"), opts.idProperty);
          if (m.id !== null) continue;
          yield {
            nodeId: boltId(row.get("nid")),
            labels: ((row.get("labels") as unknown[]) ?? []).map(String),
            propertyKeys: ((row.get("keys") as unknown[]) ?? []).map(String),
            reason: m.problem!,
          };
        }
        if (rows.length < pageSize) return;
        after = boltId(rows[rows.length - 1]!.get("nid"));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Qdrant over HTTP
// ---------------------------------------------------------------------------

const QDRANT_POINT_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+)$/i;

const UINT64_MAX = 18446744073709551615n;

/**
 * JSON text with every integer outside Number's safe range (beyond 2^53) turned into a
 * string of its digits, so JSON.parse keeps a large integer point id (or a scroll offset)
 * exact instead of rounding it. Strings, fractions and exponents are left alone.
 */
export function quoteUnsafeIntegers(text: string): string {
  const NUM = /-?\d+(\.\d+)?([eE][+-]?\d+)?/y;
  let out = "";
  let last = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"') {
      i += 1;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      i += 1;
      continue;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      NUM.lastIndex = i;
      const m = NUM.exec(text);
      if (m === null) { i += 1; continue; }
      const tok = m[0];
      if (m[1] === undefined && m[2] === undefined && !tok.startsWith("-") && !Number.isSafeInteger(Number(tok))) {
        out += `${text.slice(last, i)}"${tok}"`;
        last = i + tok.length;
      }
      i += tok.length;
      continue;
    }
    i += 1;
  }
  return out + text.slice(last);
}

/** A point id as a JSON token: an unsigned integer as its exact digits, a UUID as a string. */
function idToken(id: string): string {
  return /^\d+$/.test(id) ? id : JSON.stringify(id);
}

function failureCode(err: unknown): string {
  const cause = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  if (typeof cause === "string" && /^E[A-Z0-9_]{1,30}$/.test(cause)) return cause;
  return (err as Error | null)?.name === "TimeoutError" ? "timeout" : "error";
}

export function httpLinkStore(cfg: {
  url: string;
  apiKey: string;
  linksCollection: string;
  memoryCollections: readonly string[];
  timeoutMs?: number;
}): LinkStore {
  const base = cfg.url.replace(/\/+$/, "");
  const timeoutMs = cfg.timeoutMs ?? 60_000;
  const links = encodeURIComponent(cfg.linksCollection);

  // `body` is JSON text: the callers build it so an integer id above 2^53 is sent exactly.
  async function call(method: "GET" | "POST" | "PUT", path: string, what: string, body?: string): Promise<{ status: number; body: any }> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (cfg.apiKey) headers["api-key"] = cfg.apiKey;
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method, headers, body, signal: AbortSignal.timeout(timeoutMs), redirect: "error",
      });
    } catch (err) {
      throw new ImportBackendError(`Qdrant is unreachable (${failureCode(err)}) during ${what}`);
    }
    let text = "";
    try { text = await res.text(); } catch { text = ""; }
    let parsed: any = null;
    // Large integer ids arrive as strings of their digits (quoteUnsafeIntegers), never rounded.
    try { parsed = text ? JSON.parse(quoteUnsafeIntegers(text)) : null; } catch { parsed = null; }
    return { status: res.status, body: parsed };
  }
  // A backend's own text is never shown: a hostile server can echo the key there.
  const refused = (what: string, status: number) => new ImportBackendError(`Qdrant answered HTTP ${status} to ${what}`);

  return {
    async collectionInfo() {
      const r = await call("GET", `/collections/${links}`, `GET collection ${cfg.linksCollection}`);
      if (r.status === 404) return { exists: false, vectorSize: null };
      if (r.status !== 200) throw refused(`GET collection ${cfg.linksCollection}`, r.status);
      const size = r.body?.result?.config?.params?.vectors?.size;
      return { exists: true, vectorSize: Number.isInteger(size) ? size : null };
    },
    async *scrollLinks() {
      let offset: unknown = null;
      for (;;) {
        const fields = JSON.stringify({ limit: 1000, with_vector: false, with_payload: ["source_id", "target_id", "relationship", "edge_type"] });
        const body = offset === null ? fields : `${fields.slice(0, -1)},"offset":${idToken(String(offset))}}`;
        const r = await call("POST", `/collections/${links}/points/scroll`, `scroll ${cfg.linksCollection}`, body);
        if (r.status === 404) return; // no collection: no links
        if (r.status !== 200) throw refused(`scroll ${cfg.linksCollection}`, r.status);
        for (const p of r.body?.result?.points ?? []) {
          const pl = p?.payload ?? {};
          yield { pointId: String(p.id), sourceId: pl.source_id, targetId: pl.target_id, relationship: pl.relationship, edgeType: pl.edge_type };
        }
        offset = r.body?.result?.next_page_offset ?? null;
        if (offset === null) return;
      }
    },
    async upsert(points) {
      const r = await call("PUT", `/collections/${links}/points?wait=true`, `write ${points.length} points to ${cfg.linksCollection}`, JSON.stringify({ points }));
      if (r.status !== 200) throw refused(`write points to ${cfg.linksCollection}`, r.status);
    },
    async existingMemoryIds(ids) {
      // Only a UUID or an unsigned 64-bit integer can be a point id; anything else is never
      // found. Integers stay digit strings and are sent as exact JSON numbers (idToken).
      const wanted = [...new Set(ids.map(normalizePointId).filter((i) => QDRANT_POINT_ID.test(i) && (!/^\d+$/.test(i) || BigInt(i) <= UINT64_MAX)))];
      const found = new Set<string>();
      for (const c of cfg.memoryCollections) {
        const pending = wanted.filter((i) => !found.has(i));
        for (let i = 0; i < pending.length; i += 256) {
          const chunk = pending.slice(i, i + 256);
          const body = `{"ids":[${chunk.map(idToken).join(",")}],"with_payload":false,"with_vector":false}`;
          const r = await call("POST", `/collections/${encodeURIComponent(c)}/points`, `read ${c}`, body);
          if (r.status === 404) break; // collection absent
          if (r.status !== 200) throw refused(`read ${c}`, r.status);
          for (const p of r.body?.result ?? []) found.add(normalizePointId(p?.id));
        }
      }
      return found;
    },
  };
}

/** Ollama /api/embeddings, as the server calls it. */
export function ollamaEmbedder(url: string, model: string, timeoutMs = 60_000): Embedder {
  const base = url.replace(/\/+$/, "");
  return async (text) => {
    // AMG P2 item 14: a pinned embedding model that does not verify gets no text.
    const pin = await checkOllamaPin(base, model);
    if (!pin.ok) throw new ImportBackendError(`the embedding model ${model} does not match EMBED_MODEL_DIGEST (${pin.state})`);
    let res: Response;
    try {
      res = await fetch(`${base}/api/embeddings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, prompt: text }),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
      });
    } catch (err) {
      throw new ImportBackendError(`the embedder (OLLAMA_URL) is unreachable (${failureCode(err)})`);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new ImportBackendError(`the embedder answered HTTP ${res.status}`);
    }
    let e: unknown;
    try { e = ((await res.json()) as { embedding?: unknown })?.embedding; } catch { e = undefined; }
    if (!Array.isArray(e) || e.length === 0 || !e.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new ImportBackendError("the embedder's answer is not an embedding");
    }
    return e as number[];
  };
}

// ---------------------------------------------------------------------------
// Where credentials may go
// ---------------------------------------------------------------------------

// Direct connections only. A neo4j:// (routing) URI makes the driver connect to the hosts in
// the server's routing table, which the allowed-hosts check on MEMGRAPH_URI never saw.
const BOLT_SCHEMES = new Set(["bolt:", "bolt+s:", "bolt+ssc:"]);
const MEMGRAPH_DEFAULT_HOSTS: readonly string[] = Object.freeze([...LOOPBACK_HOSTS, "memgraph"]);
const QDRANT_RULE = CREDENTIAL_HOST_RULES["QDRANT_API_KEY"]!;

/** The host of a direct Bolt URI, or null when it is not one (wrong or routing scheme, user info, no host). */
export function boltHost(uri: string): string | null {
  let u: URL;
  try { u = new URL(uri); } catch { return null; }
  if (!BOLT_SCHEMES.has(u.protocol)) return null;
  if (u.username !== "" || u.password !== "") return null;
  return u.hostname === "" ? null : normaliseHost(u.hostname);
}

/**
 * The server's rule (src/credential-hosts.ts) for the Qdrant key, and the same rule for the
 * Memgraph password: with MEMGRAPH_PASSWORD_ALLOWED_HOSTS set, the password goes only to
 * those hosts; unset, a password from MEMGRAPH_PASSWORD_FILE goes only to loopback or
 * `memgraph`. Returns the refusal, naming variables only, or null. Reads no file.
 */
export function importDestinationRefusal(env: Record<string, string | undefined>): string | null {
  const q = credentialDestinationRefusal(env, { QDRANT_API_KEY: QDRANT_RULE });
  if (q !== null) return q;
  const uri = env.MEMGRAPH_URI || "bolt://localhost:7687";
  const host = boltHost(uri);
  if (host === null) {
    return "MEMGRAPH_URI must be a bolt://, bolt+s:// or bolt+ssc:// URI with a host and no user name or password " +
      "(neo4j:// routing URIs are refused: the driver would follow the server's routing table to hosts never checked)";
  }
  const fromFile = (env.MEMGRAPH_PASSWORD_FILE ?? "") !== "";
  const fromEnv = (env.MEMGRAPH_PASSWORD ?? "") !== "";
  if (!fromFile && !fromEnv) return null;
  const rule = { destination: "MEMGRAPH_URI", kind: "url" as const, defaults: MEMGRAPH_DEFAULT_HOSTS };
  const hosts = allowedHosts(rule, fromFile ? "file" : "env", env.MEMGRAPH_PASSWORD_ALLOWED_HOSTS);
  if (hosts === null || hosts.includes(host)) return null;
  const label = fromFile ? "MEMGRAPH_PASSWORD_FILE" : "MEMGRAPH_PASSWORD";
  return `${label} is bound for a host not allowed: the host of MEMGRAPH_URI is not in MEMGRAPH_PASSWORD_ALLOWED_HOSTS; nothing was read or sent`;
}

export const IMPORT_FILE_SETTINGS: readonly FileSetting[] = Object.freeze([
  ...SERVER_FILE_SETTINGS,
  { name: "MEMGRAPH_USER", secret: false },
  { name: "MEMGRAPH_PASSWORD", secret: true },
]);

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

type Env = Record<string, string | undefined>;
export interface Io { out(line: string): void; err(line: string): void }
const stdio: Io = { out: (s) => process.stdout.write(`${s}\n`), err: (s) => process.stderr.write(`${s}\n`) };

export const USAGE =
  `usage: ${NAME} (--dry-run | apply | verify) [--mapping FILE] [--report FILE] [--id-property NAME] ` +
  `[--node-label LABEL] [--links-collection NAME] [--memory-collections A,B,...] [--no-memory-check] [--batch N]`;

export interface CliArgs {
  mode: Mode;
  mapping: string | null;
  report: string | null;
  idProperty: string;
  nodeLabel: string | null;
  linksCollection: string;
  memoryCollections: string[];
  memoryCheck: boolean;
  batch: number;
}

const COLLECTION_RE = /^[A-Za-z0-9_.-]{1,255}$/;

/**
 * The server's core collections apart from memory_links (index.ts COLLECTIONS); with the
 * memory collections and every collection erasure reaches they make RESERVED_COLLECTIONS,
 * which --links-collection may not name, so a typo cannot write link points into memories.
 * The advanced-feature collections (advanced-memory.ts ADVANCED_COLLECTIONS) are not on it.
 * tests/memgraph-link-import.test.ts checks this list against index.ts, and the list
 * docs/CONFIGURATION.md gives against RESERVED_COLLECTIONS.
 */
export const SERVER_DATA_COLLECTIONS: readonly string[] = Object.freeze([
  "claude_memories", "short_term_memory", "working_memory", "memories_hot", "memories_warm", "memories_cold",
  "episodes", "learnings", "benchmarks", "procedures", "trajectories", "obsidian_docs", "audit_log",
]);
const RESERVED_COLLECTIONS: ReadonlySet<string> = new Set([
  ...SERVER_DATA_COLLECTIONS, ...MEMORY_COLLECTIONS, ...Object.values(ERASURE_COLLECTIONS),
]);

/** Parses argv. Throws ImportConfigError, never echoing an argument (one may be a credential typed by mistake). */
export function parseArgs(argv: string[]): CliArgs | "help" {
  const out: CliArgs = {
    mode: "dry-run", mapping: null, report: null, idProperty: "node_id", nodeLabel: null,
    linksCollection: "memory_links", memoryCollections: [...MEMORY_COLLECTIONS], memoryCheck: true, batch: 64,
  };
  let modeSeen = false;
  const setMode = (m: Mode) => {
    if (modeSeen) throw new ImportConfigError(`give exactly one of --dry-run, apply, verify. ${USAGE}`);
    out.mode = m; modeSeen = true;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = (flag: string): string => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) throw new ImportConfigError(`${flag} needs a value. ${USAGE}`);
      i += 1;
      return v;
    };
    switch (a) {
      case "-h": case "--help": return "help";
      case "--dry-run": case "dry-run": setMode("dry-run"); break;
      case "apply": setMode("apply"); break;
      case "verify": setMode("verify"); break;
      case "--mapping": out.mapping = value(a); break;
      case "--report": out.report = value(a); break;
      case "--id-property": {
        const v = value(a);
        if (!IDENT_RE.test(v)) throw new ImportConfigError("--id-property must be a plain property name");
        out.idProperty = v; break;
      }
      case "--node-label": {
        const v = value(a);
        if (!IDENT_RE.test(v)) throw new ImportConfigError("--node-label must be a plain label name");
        out.nodeLabel = v; break;
      }
      case "--links-collection": {
        const v = value(a);
        if (!COLLECTION_RE.test(v)) throw new ImportConfigError("--links-collection is not a collection name");
        out.linksCollection = v; break;
      }
      case "--memory-collections": {
        const list = value(a).split(",").map((s) => s.trim()).filter((s) => s !== "");
        if (list.length === 0 || !list.every((c) => COLLECTION_RE.test(c))) throw new ImportConfigError("--memory-collections is not a list of collection names");
        out.memoryCollections = list; break;
      }
      case "--no-memory-check": out.memoryCheck = false; break;
      case "--batch": {
        const n = Number.parseInt(value(a), 10);
        if (!Number.isInteger(n) || n < 1 || n > 1000) throw new ImportConfigError("--batch must be 1 to 1000");
        out.batch = n; break;
      }
      default:
        throw new ImportConfigError(`unknown argument #${i + 1}. ${USAGE}`);
    }
  }
  if (!modeSeen) throw new ImportConfigError(`give one of --dry-run, apply, verify. ${USAGE}`);
  if (out.mode === "apply" && out.mapping === null) throw new ImportConfigError("apply needs --mapping FILE (one JSON line per Memgraph edge)");
  if (out.report !== null && out.mapping !== null && resolvePath(out.report) === resolvePath(out.mapping)) throw new ImportConfigError("--report and --mapping must be different files");
  if (RESERVED_COLLECTIONS.has(out.linksCollection) || out.memoryCollections.includes(out.linksCollection)) {
    throw new ImportConfigError("--links-collection names a memory or server data collection; links are written only to a links collection");
  }
  return out;
}

/**
 * A file the run produces, opened (and truncated) before anything is written to a store.
 * A new file is created with mode 0600; an existing file is truncated and keeps its mode
 * and owner. O_NOFOLLOW refuses a symbolic link as the last path component (ELOOP); a
 * symbolic link in a parent directory is followed.
 */
export interface OutputSink {
  write(text: string): void;
  close(): void;
}

class OutputFile implements OutputSink {
  private fd: number | null;
  constructor(path: string) {
    this.fd = openSync(path, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_TRUNC | fsc.O_NOFOLLOW, 0o600);
  }
  write(text: string): void {
    if (this.fd === null || text === "") return;
    const buf = Buffer.from(text, "utf8");
    for (let off = 0; off < buf.length;) off += writeSync(this.fd, buf, off);
  }
  close(): void {
    if (this.fd === null) return;
    try { closeSync(this.fd); } catch { /* already reported by a failed write, if any */ }
    this.fd = null;
  }
}

const fsCode = (err: unknown) => {
  const c = (err as { code?: unknown } | null)?.code;
  return typeof c === "string" && /^E[A-Z0-9_]{1,30}$/.test(c) ? c : "error";
};

function setting(env: Env, fromFile: Map<string, string>, name: string): string | undefined {
  return fromFile.has(name) ? fromFile.get(name) : env[name];
}

export interface Connection {
  graph: GraphSource;
  store: LinkStore;
  embed: Embedder | null;
  close: () => Promise<void>;
}

export interface CliDeps {
  /** Builds the stores and the embedder; tests pass fakes. */
  connect?: (args: CliArgs, cfg: { env: Env; fromFile: Map<string, string> }) => Connection;
  now?: () => string;
  /** Opens the mapping and report files (default: OutputFile); tests pass one that fails. */
  openOutput?: (path: string) => OutputSink;
}

function defaultConnect(args: CliArgs, { env, fromFile }: { env: Env; fromFile: Map<string, string> }): Connection {
  const driver = neo4j.driver(
    env.MEMGRAPH_URI || "bolt://localhost:7687",
    neo4j.auth.basic(setting(env, fromFile, "MEMGRAPH_USER") || "", setting(env, fromFile, "MEMGRAPH_PASSWORD") || ""),
    { logging: { level: "error", logger: () => {} } },
  );
  return {
    graph: boltGraphSource(driver, { idProperty: args.idProperty, nodeLabel: args.nodeLabel }),
    store: httpLinkStore({
      url: env.QDRANT_URL || "http://localhost:6333",
      apiKey: setting(env, fromFile, "QDRANT_API_KEY") || "",
      linksCollection: args.linksCollection,
      memoryCollections: args.memoryCollections,
    }),
    embed: args.mode === "apply"
      ? ollamaEmbedder(env.OLLAMA_URL || "http://localhost:11434", env.EMBED_MODEL || env.OLLAMA_EMBEDDING_MODEL || "nomic-embed-text")
      : null,
    close: () => driver.close(),
  };
}

const SHOW = 20;
const arrow = (m: { source_id: string | null; relationship: string; target_id: string | null }) =>
  `${m.source_id ?? "(no id)"} -[${m.relationship}]-> ${m.target_id ?? "(no id)"}`;

/** Runs the importer and returns the exit status; never throws, never prints a credential. */
export async function runCli(argv: string[], env: Env = process.env, io: Io = stdio, deps: CliDeps = {}): Promise<number> {
  let args: CliArgs;
  try {
    const parsed = parseArgs(argv);
    if (parsed === "help") { io.out(USAGE); return EXIT_OK; }
    args = parsed;
  } catch (err) {
    if (err instanceof ImportConfigError) { io.err(`${NAME}: ${err.message}`); return EXIT_CONFIG; }
    throw err;
  }

  // Where each credential would go, before any credential file is read.
  const refusal = importDestinationRefusal(env);
  if (refusal !== null) { io.err(`${NAME}: ${refusal}`); return EXIT_CONFIG; }
  let fromFile: Map<string, string>;
  try {
    fromFile = resolveServerSettings(env, IMPORT_FILE_SETTINGS);
  } catch (err) {
    if (err instanceof SecretConfigError) { io.err(`${NAME}: ${err.message}`); return EXIT_CONFIG; }
    throw err;
  }

  // The mapping and report files are opened (and truncated) before anything is written to a
  // store: a bad path is exit 2 with nothing written, and apply can record each batch as it lands.
  const reportPath = args.report ?? (args.mapping !== null ? `${args.mapping}.report.json` : null);
  const openOutput = deps.openOutput ?? ((path: string): OutputSink => new OutputFile(path));
  let mappingFile: OutputSink | null = null;
  let reportFile: OutputSink | null = null;
  try {
    if (args.mapping !== null) mappingFile = openOutput(args.mapping);
    if (reportPath !== null) reportFile = openOutput(reportPath);
  } catch (err) {
    mappingFile?.close();
    io.err(`${NAME}: cannot open the mapping or report file (${fsCode(err)}); nothing was written`);
    return EXIT_CONFIG;
  }
  const closeFiles = () => { mappingFile?.close(); reportFile?.close(); };
  const emitted = new Set<MappingEntry>();
  // Points upserted to Qdrant, counted before their mapping lines are written so a failed
  // mapping write cannot hide them; mappingComplete turns false on the first failed write.
  let upserted = 0;
  let mappingComplete = true;
  const writeMapping = (entries: MappingEntry[]) => {
    if (mappingFile === null) return;
    try {
      mappingFile.write(entries.map((m) => `${JSON.stringify(m)}\n`).join(""));
    } catch (err) {
      mappingComplete = false;
      throw new ImportBackendError(`cannot write the mapping file (${fsCode(err)})`);
    }
    for (const m of entries) emitted.add(m);
  };
  const onWritten = (entries: MappingEntry[]) => {
    upserted += entries.length;
    writeMapping(entries);
  };
  const startedAt = (deps.now ?? (() => new Date().toISOString()))();
  /** The failure report: `base` (the run's report, when it got that far) plus the failure fields. */
  const fail = (code: number, message: string, base?: ImportReport): number => {
    io.err(`${NAME}: ${message}`);
    if (upserted > 0) {
      const recorded = [...emitted].filter((m) => m.action === "written").length;
      io.err(mappingComplete
        ? `${NAME}: ${upserted} point(s) were written before the failure; each has a line in the mapping file`
        : `${NAME}: ${upserted} point(s) were written before the failure; the mapping file may be incomplete ` +
          `(${recorded} of them recorded); every imported point in ${args.linksCollection} carries imported_from "memgraph"`);
    }
    try {
      reportFile?.write(JSON.stringify({
        ...(base ?? {}),
        tool: NAME, mode: args.mode, started_at: startedAt, failed: true, exit_status: code, error: message,
        written: upserted, ...(mappingFile !== null ? { mapping_complete: mappingComplete } : {}),
        links_collection: args.linksCollection,
      }, null, 2) + "\n");
    } catch { /* the failure is already reported */ }
    closeFiles();
    return code;
  };

  let conn: Connection;
  try {
    conn = (deps.connect ?? defaultConnect)(args, { env, fromFile });
  } catch (err) {
    if (err instanceof ImportConfigError) return fail(EXIT_CONFIG, err.message);
    return fail(EXIT_CONFIG, `cannot set up the Memgraph driver (${boltFailure(err)})`);
  }

  let result: ImportResult;
  try {
    result = await runImport(conn.graph, conn.store, conn.embed, {
      mode: args.mode, linksCollection: args.linksCollection, idProperty: args.idProperty,
      nodeLabel: args.nodeLabel, memoryCheck: args.memoryCheck, batch: args.batch, now: deps.now,
      onWritten,
    });
  } catch (err) {
    if (err instanceof ImportConfigError) return fail(EXIT_CONFIG, err.message);
    if (err instanceof ImportBackendError) return fail(EXIT_BACKEND, err.message);
    return fail(EXIT_BACKEND, `Memgraph failed (${boltFailure(err)})`);
  } finally {
    await conn.close().catch(() => {});
  }

  const { report, mapping } = result;
  try {
    // Lines for written points are already in the file (in write order); the rest follow.
    writeMapping(mapping.filter((m) => !emitted.has(m)));
  } catch (err) {
    return fail(EXIT_BACKEND, err instanceof ImportBackendError ? err.message : `cannot write the mapping file (${fsCode(err)})`, report);
  }
  if (mappingFile !== null) report.mapping_complete = mappingComplete;
  try {
    reportFile?.write(JSON.stringify(report, null, 2) + "\n");
  } catch (err) {
    closeFiles();
    io.err(`${NAME}: cannot write the report file (${fsCode(err)})`);
    return EXIT_BACKEND;
  }
  closeFiles();

  const c = report.counts;
  io.out(
    `${NAME}: mode=${args.mode} memgraph_edges=${c.memgraph_edges} convertible=${c.convertible_edges} ` +
    `present=${c.present} to_write=${c.to_write} written=${c.written} duplicates=${c.duplicates} ` +
    `dangling=${c.dangling} conflicts=${c.conflicts} nodes_without_memory_id=${c.nodes_without_memory_id} ` +
    `memory_ids_without_memory=${args.memoryCheck ? c.memory_ids_without_memory : "unchecked"}`,
  );
  if (c.edges_excluded_by_label > 0) {
    io.err(
      `${NAME}: warning: --node-label ${args.nodeLabel} left out ${c.edges_excluded_by_label} Memgraph edge(s) with an endpoint ` +
      `without that label; they were not read, imported or checked`,
    );
  }
  if (args.mode === "dry-run") {
    const would = mapping.filter((m) => m.action === "would_write");
    for (const m of would.slice(0, SHOW)) io.out(`would write ${m.point_id} ${arrow(m)} (${m.id_source})`);
    if (would.length > SHOW) io.out(`… and ${would.length - SHOW} more (see --mapping)`);
  }
  for (const d of report.dangling_edges.slice(0, SHOW)) io.out(`dangling memgraph edge ${d.memgraph_edge_id} [${d.memgraph_type}]: ${d.reason}`);
  if (report.dangling_edges.length > SHOW) io.out(`… and ${report.dangling_edges.length - SHOW} more dangling edges (see the report)`);
  for (const k of report.conflicts) io.out(`conflict ${arrow(k)}: point ids ${k.tried.join(", ")} hold other links; not written`);
  if (args.mode !== "dry-run") {
    for (const m of report.missing) io.out(`missing ${arrow(m)} (memgraph edge ${m.memgraph_edge_id})`);
    const checked = c.convertible_edges;
    io.out(
      report.missing.length === 0
        ? `${NAME}: edge-set check passed: ${checked} of ${checked} convertible Memgraph edges are in ${args.linksCollection}` +
          (c.dangling > 0 ? ` (${c.dangling} dangling edge(s) cannot be links; listed in the report)` : "")
        : `${NAME}: edge-set check FAILED: ${report.missing.length} of ${checked} convertible Memgraph edges are missing from ${args.linksCollection}`,
    );
  }
  return result.exitCode;
}

// argv[1] resolved through symlinks: npm installs the bin as a link to this file.
const isDirectRun = (() => {
  try {
    return process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();
if (isDirectRun) {
  runCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`${NAME}: unexpected error: ${(err as Error)?.name ?? "error"}\n`);
      process.exit(EXIT_BACKEND);
    },
  );
}
