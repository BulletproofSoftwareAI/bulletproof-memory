// A stateful, in-memory Qdrant REST subset for the erasure tests, answering the
// way the real server does where erasure depends on it:
// - point ids are normalised (a UUID in any case, without hyphens, in braces or
//   as urn:uuid: names the same point as its lower-case hyphenated form, as Qdrant
//   1.20 does; an integer id is a number), but payload matches are exact
//   comparisons of the stored value;
// - a filter condition may itself be a filter (must / should / must_not),
//   `is_empty` holds for a missing, null or empty-array field, a dotted key
//   reads a nested field, and `range` compares gt/gte/lt/lte;
// - `match.value` on an array field matches when any element equals the value,
//   and `match.any` matches when the field (or any element) is one of the values;
// - scroll returns points in id order, honours `limit`, `offset` is inclusive, and
//   next_page_offset names the first point of the next page (null on the last);
// - payload set, replace (PUT) and delete select points by id list or by filter,
//   evaluated when the write is applied.
// The fetch stub also answers Ollama embedding requests.
import { vi } from "vitest";

import { ONLY_IF_ABSENT } from "../../src/stored-text.js";
export type Json = Record<string, any>;

export const QDRANT_URL = "http://127.0.0.1:59969"; // never dialed: the stub intercepts
export const OLLAMA_URL = "http://127.0.0.1:59967";

export const MEMORY_COLLECTIONS = [
  "claude_memories", "short_term_memory", "working_memory", "memories_hot", "memories_warm",
  "memories_cold", "learnings", "procedures", "trajectories", "episodes", "heuristics",
];

// The UUID spellings Qdrant 1.20 accepts as a point id (checked live): hyphenated
// or 32 hex digits in any case, a hyphenated UUID in braces, or urn:uuid: (that
// prefix in lower case) before a hyphenated UUID.
const UUID_HYPHENATED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidHex = (s: string): string | null => {
  const inner = /^\{.*\}$/.test(s) ? s.slice(1, -1) : s.startsWith("urn:uuid:") ? s.slice(9) : null;
  if (inner !== null) return UUID_HYPHENATED.test(inner) ? inner.replace(/-/g, "") : null;
  return UUID_HYPHENATED.test(s) || /^[0-9a-f]{32}$/i.test(s) ? s.replace(/-/g, "") : null;
};

/** Qdrant's own id normalisation, as a map key. */
export function canon(id: unknown): string {
  const s = String(id);
  const hex = uuidHex(s);
  if (hex) {
    const h = hex.toLowerCase();
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  if (/^\d+$/.test(s)) return String(Number(s));
  return s;
}
const isValidId = (id: unknown) => typeof id === "number" ? Number.isSafeInteger(id) && id >= 0 : uuidHex(String(id)) !== null;
const outId = (key: string): string | number => /^\d+$/.test(key) ? Number(key) : key;

class QdrantStubError extends Error {
  constructor(readonly status: number, body: string) { super(body); }
}

export interface QdrantStub {
  store: Record<string, Map<string, Json>>;
  col: (c: string) => Map<string, Json>;
  /** Collections that answer 404 (do not exist), 500, or 400. */
  missing: Set<string>;
  failing: Set<string>;
  badRequest: Set<string>;
  /** Collections whose deletes are accepted (200) but do not stick. */
  sticky: Set<string>;
  /** Collections whose point writes (PUT) are accepted (200) but do not stick. */
  stickyWrites: Set<string>;
  /** Search hits per collection: ids returned by /points/search with score 0.9, in this order (`limit` and `offset` apply). */
  searchHits: Record<string, string[]>;
  /** What GET / answers as the version of the store. */
  version: string;
  /** Called after every accepted delete. */
  onDelete: ((collection: string, ids: string[]) => void) | null;
  /** Vector size of every collection, and of an embedding; `sizeOf` names the collections that differ. A write of another length answers 400, as in Qdrant. */
  size: number;
  sizeOf: Record<string, number>;
  /** Score of every search hit (default 0.9). */
  searchScore: number;
  /** When true, Ollama answers 500 (generateEmbedding returns null). */
  embedDown: boolean;
  /** Called before every Ollama answer (a test can change the store mid-request). */
  onEmbed: (() => void) | null;
  /** Every request, as "METHOD path". */
  calls: string[];
  /** Every Qdrant request, as "METHOD path?query" (the query string kept). */
  urls: string[];
  /** The body of every Ollama request (an embedding's prompt among them). */
  ollamaBodies: Json[];
  /** Collections whose point writes (PUT) answer 500; reads and deletes still work. */
  failingWrites: Set<string>;
  /** Collections whose point reads by id answer 500; writes and deletes still work. */
  failingReads: Set<string>;
  /** Called after every accepted point write (PUT). */
  onWrite: ((collection: string, ids: string[]) => void) | null;
  /** Called when a whole-payload replacement arrives, before its filter is evaluated. */
  onOverwrite: ((collection: string) => void) | null;
  /** The points whose vector was replaced, as "collection/id" (an update_filter that no longer matches replaces none). */
  vectorWrites: string[];
  /** Called when a point write, payload write, vector write or delete arrives, before it is evaluated: a test can change the store in between. */
  onChange: ((collection: string, op: string, body: any) => void) | null;
  /** Called for every read of points (by id, scroll); when it returns true, that read answers 500. */
  failRead: ((collection: string) => boolean) | null;
  /** Called for every write (points, payload, vectors, delete); when it returns true, that write answers 500 and is not applied. */
  failWrite: ((collection: string, op: string, body: any) => boolean) | null;
  /** When it returns true for a scroll (collection, body), that scroll answers 500. */
  failScroll: ((collection: string, body: any) => boolean) | null;
  /** Deps for the directly instantiated engines, raising errors as qdrantRequest does. */
  deps: () => any;
  install: () => void;
  restore: () => void;
}

export function createQdrantStub(): QdrantStub {
  const store: Record<string, Map<string, Json>> = {};
  const col = (c: string): Map<string, Json> => (store[c] ??= new Map());
  const s: QdrantStub = {
    store, col,
    // The internal collections of the delete are made by the first one that needs them (open-delete.ts, earlier-wordings.ts).
    missing: new Set(["open_deletes", "earlier_wordings"]), failing: new Set(), badRequest: new Set(), sticky: new Set(), stickyWrites: new Set(),
    size: 768, sizeOf: { open_deletes: 4, earlier_wordings: 4 }, searchHits: {}, searchScore: 0.9, version: "1.20.0", onDelete: null, embedDown: false, onEmbed: null, calls: [],
    urls: [], ollamaBodies: [], failingWrites: new Set(), failingReads: new Set(), onWrite: null, onOverwrite: null, onChange: null, failRead: null, failWrite: null, failScroll: null, vectorWrites: [],
    deps: () => deps(),
    install, restore,
  };

  const fieldHolds = (v: unknown, pred: (x: unknown) => boolean) =>
    Array.isArray(v) ? v.some(pred) : pred(v);

  /** A payload value by key; a dotted key reads a nested object, and `list[]` every element of a list, as Qdrant does. */
  const at = (p: unknown, key: string): unknown => {
    const [k, ...rest] = key.split(".");
    const v = p && typeof p === "object" ? (p as Json)[k.replace("[]", "")] : undefined;
    if (rest.length === 0) return v;
    return k.endsWith("[]") ? (Array.isArray(v) ? v.flatMap((x) => at(x, rest.join("."))) : undefined) : at(v, rest.join("."));
  };

  function matches(id: string, p: Json, filter: Json | undefined): boolean {
    if (!filter) return true;
    const holds = (cond: Json): boolean => {
      if ("must" in cond || "should" in cond || "must_not" in cond) return matches(id, p, cond);
      if ("has_id" in cond) return cond.has_id.map(canon).includes(id);
      if (cond.nested) { const v = at(p, cond.nested.key); return Array.isArray(v) && v.some((x) => matches(id, x as Json, cond.nested.filter)); } // one element meets all of it
      if (typeof cond.key === "string" && cond.range) {
        const v = at(p, cond.key);
        if (v === undefined || v === null) return false;
        const r = cond.range;
        return (r.gte === undefined || v >= r.gte) && (r.gt === undefined || v > r.gt)
          && (r.lte === undefined || v <= r.lte) && (r.lt === undefined || v < r.lt);
      }
      if (typeof cond.key === "string" && cond.values_count) { // measured on 1.12.6, 1.16.3 and 1.20.0
        const v = at(p, cond.key);
        const n = Array.isArray(v) ? v.length : v === undefined || v === null ? 0 : 1;
        return n >= (cond.values_count.gte ?? 0) && n <= (cond.values_count.lte ?? Infinity);
      }
      if ("is_empty" in cond) { const v = at(p, cond.is_empty.key); return v === undefined || v === null || (Array.isArray(v) && v.length === 0); }
      if (typeof cond.key === "string" && cond.match && "value" in cond.match) return fieldHolds(at(p, cond.key), (x) => x === cond.match.value);
      if (typeof cond.key === "string" && cond.match && Array.isArray(cond.match.any)) {
        const types = new Set(cond.match.any.map((x: unknown) => typeof x));
        if (types.size > 1) throw new QdrantStubError(400, `{"status":{"error":"match.any mixes types"}}`);
        return fieldHolds(at(p, cond.key), (x) => cond.match.any.includes(x));
      }
      throw new Error(`unsupported condition ${JSON.stringify(cond)}`);
    };
    return (filter.must ?? []).every(holds)
      && (!(filter.should ?? []).length || filter.should.some(holds))
      && !(filter.must_not ?? []).some(holds);
  }

  const sizeOf = (c: string) => s.sizeOf[c] ?? s.size;
  const all = (c: string): Array<[string, Json]> => [...col(c)];
  const get = (c: string, id: string) => col(c).get(id);
  const has = (c: string, id: string) => get(c, id) !== undefined;
  const set = (c: string, id: string, p: Json) => { col(c).set(id, p); };
  const remove = (c: string, id: string) => col(c).delete(id);

  function qdrant(method: string, url: string, body: any): Json {
    const path = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
    s.calls.push(`${method} ${path}`);
    s.urls.push(`${method} ${url.replace(/^https?:\/\/[^/]+/, "")}`);
    const m = path.match(/^\/collections\/([^/]+)\/points(?:\/(scroll|delete|payload|search|vectors|payload\/delete))?$/);
    const info = path.match(/^\/collections\/([^/]+)$/);
    if (info && method === "PUT") { s.missing.delete(info[1]); if (body?.vectors?.size) s.sizeOf[info[1]] = body.vectors.size; return { result: true }; }
    if (info && method === "GET") {
      if (s.missing.has(info[1])) throw new QdrantStubError(404, `{"status":{"error":"Not found: Collection \`${info[1]}\` doesn't exist!"}}`);
      if (s.failing.has(info[1]) || s.failRead?.(info[1])) throw new QdrantStubError(500, `{"status":{"error":"Service internal error"}}`);
      return { result: { points_count: all(info[1]).length, config: { params: { vectors: { size: sizeOf(info[1]), distance: "Cosine" } } } } };
    }
    if (path === "/") return { title: "qdrant", version: s.version };
    if (!m) return { result: [] };
    const c = decodeURIComponent(m[1]);
    const op = m[2] ?? "";
    if (s.missing.has(c)) throw new QdrantStubError(404, `{"status":{"error":"Not found: Collection \`${c}\` doesn't exist!"}}`);
    if (s.failing.has(c)) throw new QdrantStubError(500, `{"status":{"error":"Service internal error"}}`);
    if (s.badRequest.has(c)) throw new QdrantStubError(400, `{"status":{"error":"Bad request: format error in payload"}}`);
    const ids = (list: unknown[]): string[] => {
      for (const id of list) if (!isValidId(id)) throw new QdrantStubError(400, `{"status":{"error":"Unable to parse point id ${String(id)}"}}`);
      return list.map(canon);
    };
    if ((op === "scroll" || (op === "" && method === "POST")) && s.failRead?.(c)) throw new QdrantStubError(500, `{"status":{"error":"Service internal error"}}`);
    if ((["delete", "payload", "vectors", "payload/delete"].includes(op) || (op === "" && method === "PUT")) && s.failWrite?.(c, op || "put", body)) throw new QdrantStubError(500, `{"status":{"error":"Service internal error"}}`);
    if (method === "PUT" && (op === "" || op === "vectors")) for (const p of body.points) {
      if (Array.isArray(p.vector) && p.vector.length !== sizeOf(c)) throw new QdrantStubError(400, `{"status":{"error":"Wrong input: Vector dimension error: expected dim: ${sizeOf(c)}, got ${p.vector.length}"}}`);
    }
    if (["delete", "payload", "vectors"].includes(op) || (op === "" && method === "PUT")) s.onChange?.(c, op || "put", body);
    if (op === "search") {
      const from = body?.offset ?? 0;
      return { result: (s.searchHits[c] ?? []).filter((id) => has(c, id)).slice(from, from + (body?.limit ?? 10)).map((id) => ({ id: outId(id), score: s.searchScore, payload: structuredClone(get(c, id)) })) };
    }
    if (op === "scroll") {
      if (s.failScroll?.(c, body)) throw new QdrantStubError(500, `{"status":{"error":"Service internal error"}}`);
      let pts = all(c).filter(([id, p]) => matches(id, p, body?.filter)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      if (body?.offset !== undefined && body?.offset !== null) {
        const off = canon(body.offset);
        pts = pts.filter(([id]) => id >= off);
      }
      const limit = body?.limit ?? 10;
      const next = pts[limit] ? outId(pts[limit][0]) : null;
      return { result: { points: pts.slice(0, limit).map(([id, payload]) => ({ id: outId(id), payload: structuredClone(payload) })), next_page_offset: next } };
    }
    if (op === "delete") {
      const del: string[] = Array.isArray(body.points) ? ids(body.points)
        : all(c).filter(([id, p]) => matches(id, p, body.filter)).map(([id]) => id);
      if (!s.sticky.has(c)) for (const id of del) remove(c, id);
      s.onDelete?.(c, del);
      return { result: { status: "completed" } };
    }
    // Points are selected by id list or, as Qdrant also allows, by filter.
    const selected = (): string[] => Array.isArray(body.points) ? ids(body.points)
      : all(c).filter(([id, p]) => matches(id, p, body.filter)).map(([id]) => id);
    // Vectors are not kept here. A point that does not exist is an error, as in Qdrant.
    if (op === "vectors") {
      for (const p of body.points) {
        if (!has(c, ids([p.id])[0])) throw new QdrantStubError(404, `{"status":{"error":"Not found: No point with id ${String(p.id)} found"}}`);
        if (matches(ids([p.id])[0], get(c, ids([p.id])[0])!, body.update_filter)) s.vectorWrites.push(`${c}/${ids([p.id])[0]}`);
      }
      return { result: { status: "completed" } };
    }
    // PUT replaces the whole payload of the points selected when the write is APPLIED (after
    // onOverwrite): one whose filter no longer matches changes nothing, creates nothing and
    // still answers 200, as measured on qdrant v1.20.0.
    if (op === "payload" && method === "PUT") {
      if (s.failingWrites.has(c)) throw new QdrantStubError(500, `{"status":{"error":"Service internal error"}}`);
      s.onOverwrite?.(c);
      if (!s.stickyWrites.has(c)) for (const id of selected()) if (has(c, id)) set(c, id, structuredClone(body.payload));
      return { result: { status: "completed" } };
    }
    if (op === "payload") {
      if (s.failingWrites.has(c)) throw new QdrantStubError(500, `{"status":{"error":"Service internal error"}}`);
      // A field set to null is removed, as measured on 1.12.6, 1.16.3 and 1.20.0.
      if (!s.stickyWrites.has(c)) for (const id of selected()) {
        const p = get(c, id);
        if (p) set(c, id, Object.fromEntries(Object.entries({ ...p, ...body.payload }).filter(([k, v]) => v !== null || !(k in (body.payload ?? {})))));
      }
      return { result: { status: "completed" } };
    }
    if (op === "payload/delete") {
      for (const id of selected()) {
        const p = get(c, id);
        if (p) set(c, id, Object.fromEntries(Object.entries(p).filter(([k]) => !body.keys.includes(k))));
      }
      return { result: { status: "completed" } };
    }
    if (method === "PUT") {
      if (s.failingWrites.has(c)) throw new QdrantStubError(500, `{"status":{"error":"Service internal error"}}`);
      const put = body.points.map((p: Json) => [ids([p.id])[0], structuredClone(p.payload ?? {})] as const);
      if (!s.stickyWrites.has(c)) for (const [id, payload] of put) if (!body.update_filter || !get(c, id) || matches(id, get(c, id)!, body.update_filter)) set(c, id, payload); // Qdrant 1.16: a missing point is made whatever the filter says
      s.onWrite?.(c, put.map(([id]: readonly [string, Json]) => id));
      return { result: { status: "completed" } };
    }
    if (Array.isArray(body?.ids)) {
      if (s.failingReads.has(c)) throw new QdrantStubError(500, `{"status":{"error":"Service internal error"}}`);
      return {
        result: ids(body.ids).filter((id) => has(c, id)).map((id) => ({
          id: outId(id), payload: structuredClone(get(c, id)), ...(body.with_vector ? { vector: new Array(sizeOf(c)).fill(0.01) } : {}),
        })),
      };
    }
    return { result: {} };
  }

  const realFetch = globalThis.fetch;
  function install(): void {
    const json = (b: unknown, status = 200) =>
      new Response(typeof b === "string" ? b : JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input);
      let body: any = null;
      try { body = init?.body ? JSON.parse(String(init.body)) : null; } catch { body = null; }
      if (url.startsWith(`${OLLAMA_URL}/`)) {
        s.ollamaBodies.push(body ?? {});
        s.onEmbed?.();
        return s.embedDown ? json({ error: "down" }, 500) : json(/\/api\/embed$/.test(url) ? { embeddings: [new Array(s.size).fill(0.01)] } : { embedding: new Array(s.size).fill(0.01) });
      }
      try {
        return json(qdrant(init?.method ?? "GET", url, body));
      } catch (e) {
        if (e instanceof QdrantStubError) return json(e.message, e.status);
        throw e;
      }
    }) as typeof fetch;
  }
  function restore(): void { globalThis.fetch = realFetch; }

  let uuidSeq = 0;
  function deps(): any {
    const call = (method: string, path: string, body: unknown) => {
      try {
        return qdrant(method, `${QDRANT_URL}${path}`, body);
      } catch (e) {
        if (e instanceof QdrantStubError) throw new Error(`Qdrant error: ${e.status} - ${e.message}`);
        throw e;
      }
    };
    return {
      generateEmbedding: async () => (s.embedDown ? null : new Array(s.size).fill(0.01)),
      storePoint: async (c: string, id: string, vector: number[], payload: Json) => { call("PUT", `/collections/${c}/points`, { points: [{ id, vector, payload }] }); },
      scrollPoints: async (c: string, filter?: Json, limit = 100, offset?: string | number) =>
        call("POST", `/collections/${c}/points/scroll`, { filter, limit, ...(offset !== undefined ? { offset } : {}) }).result.points,
      searchPoints: async (c: string, _vector?: number[], limit?: number) => call("POST", `/collections/${c}/points/search`, { limit }).result,
      deletePoints: async (c: string, ids: string[], only?: Json) => {
        call("POST", `/collections/${c}/points/delete`, only ? { filter: { must: [{ has_id: ids }, only] } } : { points: ids });
      },
      updatePayload: async (c: string, ids: string[], payload: Json) => { call("POST", `/collections/${c}/points/payload`, { points: ids, payload }); },
      createPoint: async (c: string, id: string, vector: number[], payload: Json) => { call("PUT", `/collections/${c}/points`, { points: [{ id, vector, payload }], update_filter: ONLY_IF_ABSENT }); return true; },
      createCollection: async (c: string, size: number, distance: string) => { call("PUT", `/collections/${c}`, { vectors: { size, distance } }); },
      changePayload: async (c: string, id: string, payload: Json, only: Json) => { call("POST", `/collections/${c}/points/payload`, { payload, filter: { must: [{ has_id: [id] }, only] } }); },
      changeVector: async (c: string, id: string, vector: number[], only: Json) => { call("PUT", `/collections/${c}/points/vectors`, { points: [{ id, vector }], update_filter: only }); },
      rewriteStored: async (c: string, id: string, read: Json, next: Json) => (await import("../../src/stored-text.js")).changeStored(deps(), c, id, read, next),
      logAudit: async () => "an entry", // null: it could not be written
      qdrantRequest: async (method: string, path: string, body?: Json) => call(method, path, body),
      generateUUID: () => `00000000-0000-4000-8000-${String(++uuidSeq).padStart(12, "0")}`,
      getPoint: async (c: string, id: string, withVector = false) =>
        call("POST", `/collections/${c}/points`, { ids: [id], with_vector: withVector }).result[0] ?? null,
      ollamaGenerate: async () => null,
      computeTemporalScore: () => 1,
      gatewayRequest: async () => ({ status: 0 }),
    };
  }

  return s;
}

/** Call a registered MCP tool over an in-memory transport (fresh module graph each call). */
export async function callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean; json?: any }> {
  vi.resetModules();
  const idx = await import("../../src/index.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await idx._connectServerForTests(serverT);
  const client = new Client({ name: "erasure-test", version: "0.0.0" });
  await client.connect(clientT);
  try {
    const res: any = await client.callTool({ name, arguments: args });
    const text = res.content?.[0]?.text ?? "";
    let parsed: any;
    try { parsed = JSON.parse(text); } catch { parsed = undefined; }
    return { text, isError: res.isError, json: parsed };
  } finally {
    await client.close();
  }
}
