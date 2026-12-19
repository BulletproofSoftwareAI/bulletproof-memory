/**
 * The graph_* tools on memory_links (src/graph-tools.ts), hermetic: a fake link store, a
 * fake hydrator and a fake embedder through GraphDeps, so no Qdrant or Ollama is dialled.
 * The live round trip is tests/memory-migration/graph-links/graph-links.integration.test.ts.
 */
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  GRAPH_EDGE_PROPERTIES_MAX_BYTES, GRAPH_LINK_SCROLL_LIMIT, GRAPH_NEIGHBORS_CAP, GRAPH_QUERY_RETIRED_MESSAGE,
  GRAPH_RELATIONSHIP_MAX_CHARS, GRAPH_TIME_TRAVEL_RETIRED_MESSAGE, GRAPH_TRAVERSE_NODE_CAP, graphNeighbors, graphPath, graphQuery, graphStore, graphTimeTravel, graphTraverse,
  scopedGraphDeps, type GraphDeps, type GraphLink, type GraphScopeArgs, type HydratedMemory, type LinkFilter,
} from "../src/graph-tools.js";
import { passesGraphProjectScope } from "../src/index.js";
import { uuid5Id } from "../src/memgraph-link-import.js";

// ─── Fixture ────────────────────────────────────────────────────────────────

/** A memory id: a UUID made from a small number, so tests read well. */
const mid = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

/** memory_organize's link id: keyToUUID(`link_<src>_<tgt>`) (src/index.ts), re-derived here. */
function organizeLinkId(src: string, tgt: string): string {
  const h = createHash("md5").update(`link_${src}_${tgt}`).digest("hex");
  return [h.slice(0, 8), h.slice(8, 12), "4" + h.slice(13, 16), ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16) + h.slice(17, 20), h.slice(20, 32)].join("-");
}

interface Fake {
  deps: GraphDeps;
  links: Map<string, { vector: number[]; payload: Record<string, unknown> }>;
  memories: Map<string, HydratedMemory>;
  calls: { scroll: number; upsert: number; embed: number; hydrate: number };
  embedded: string[];
  warnings: string[];
}

function fake(opts: { memories?: Record<string, Record<string, unknown>>; links?: Array<[string, Record<string, unknown>]>; deps?: Partial<GraphDeps> } = {}): Fake {
  const links = new Map<string, { vector: number[]; payload: Record<string, unknown> }>();
  for (const [id, payload] of opts.links ?? []) links.set(id, { vector: [0], payload });
  const memories = new Map<string, HydratedMemory>();
  for (const [id, payload] of Object.entries(opts.memories ?? {})) memories.set(id, { id, payload, tier: "long_term" });
  const calls = { scroll: 0, upsert: 0, embed: 0, hydrate: 0 };
  const embedded: string[] = [];
  const warnings: string[] = [];
  const deps: GraphDeps = {
    async scrollLinks(filter: LinkFilter, limit: number): Promise<GraphLink[]> {
      calls.scroll++;
      const out: GraphLink[] = [];
      for (const [id, l] of links) {
        if (filter.sourceIds && !filter.sourceIds.includes(String(l.payload.source_id))) continue;
        if (filter.targetIds && !filter.targetIds.includes(String(l.payload.target_id))) continue;
        out.push({ id, payload: l.payload });
        if (out.length >= limit) break;
      }
      return out;
    },
    async upsertLink(id, vector, payload) { calls.upsert++; links.set(id, { vector, payload }); },
    async embed(text) { calls.embed++; embedded.push(text); return [1, 2, 3]; },
    async hydrate(ids) {
      calls.hydrate++;
      const m = new Map<string, HydratedMemory>();
      for (const id of ids) { const h = memories.get(id); if (h) m.set(id, h); }
      return m;
    },
    warn: (msg) => warnings.push(msg),
    ...opts.deps,
  };
  return { deps, links, memories, calls, embedded, warnings };
}

const mem = (content = "a memory", extra: Record<string, unknown> = {}) => ({ content, ...extra });
const link = (s: string, t: string, rel: string, extra: Record<string, unknown> = {}) => ({ source_id: s, target_id: t, edge_type: rel, relationship: rel, strength: 1, ...extra });
const QUARANTINED = { quarantine_status: "quarantined" };
// A string memory-guard masks (CREDENTIAL_CATEGORIES): an AWS access key id.
const SECRET = "AKIAIOSFODNN7EXAMPLE";

// ─── graph_store ────────────────────────────────────────────────────────────

describe("graph_store", () => {
  const A = "11111111-1111-4111-8111-111111111111";
  const B = "22222222-2222-4222-8222-222222222222";

  it("writes one point per edge under the importer's uuid5 id (reference value from python uuid.uuid5)", async () => {
    const f = fake({ memories: { [A]: mem(), [B]: mem() } });
    const r = await graphStore({ node_type: "Memory", node_id: A, edges: [{ target_id: B, relationship: "related" }] }, f.deps, () => "2026-12-11T00:00:00.000Z");
    // python3: uuid.uuid5(uuid.UUID(MEMGRAPH_LINK_NAMESPACE), "<A>|related|<B>")
    expect(r.created).toEqual([{ link_id: "7d64131b-64e2-57f3-9dde-fb628b08f57c", source_id: A, relationship: "related", target_id: B }]);
    expect(uuid5Id(A, "related", B)).toBe("7d64131b-64e2-57f3-9dde-fb628b08f57c");
    expect(r.edges_created).toBe(1);
    const point = f.links.get("7d64131b-64e2-57f3-9dde-fb628b08f57c")!;
    expect(point.payload).toEqual({
      source_id: A, target_id: B, edge_type: "related", relationship: "related", strength: 1,
      created_at: "2026-12-11T00:00:00.000Z", created_by: "graph_store",
    });
    expect(f.embedded).toEqual([`${A} related ${B}`]); // linkEmbeddingText
  });

  it("lower-cases the relationship, reads strength from properties, accepts any id spelling", async () => {
    const f = fake({ memories: { [A]: mem(), [B]: mem() } });
    const r = await graphStore({ node_type: "X", node_id: A.toUpperCase(), edges: [{ target_id: `{${B}}`, relationship: "  DERIVED_FROM ", properties: { strength: 0.4 } }] }, f.deps);
    expect(r.created[0]).toMatchObject({ source_id: A, relationship: "derived_from", target_id: B });
    const p = [...f.links.values()][0]!.payload;
    expect(p).toMatchObject({ edge_type: "derived_from", relationship: "derived_from", strength: 0.4 });
    expect(p.properties).toBeUndefined();
  });

  it("a re-run skips the link: the point count does not change", async () => {
    const f = fake({ memories: { [A]: mem(), [B]: mem() } });
    const args = { node_type: "M", node_id: A, edges: [{ target_id: B, relationship: "RELATED" }] };
    await graphStore(args, f.deps);
    const again = await graphStore(args, f.deps);
    expect(f.links.size).toBe(1);
    expect(again.edges_created).toBe(0);
    expect(again.existing).toEqual([{ link_id: uuid5Id(A, "related", B), source_id: A, relationship: "related", target_id: B }]);
    expect(f.calls.upsert).toBe(1);
  });

  it("skips a link memory_organize wrote under keyToUUID(link_<src>_<tgt>), matched on relationship or edge_type", async () => {
    const legacy = organizeLinkId(A, B);
    const f = fake({ memories: { [A]: mem(), [B]: mem() }, links: [[legacy, { source_id: A, target_id: B, relationship: "Informed", strength: 1 }]] });
    const r = await graphStore({ node_type: "M", node_id: A, edges: [{ target_id: B, relationship: "informed" }] }, f.deps);
    expect(r.edges_created).toBe(0);
    expect(r.existing[0]!.link_id).toBe(legacy);
    expect(f.links.size).toBe(1);
    expect(f.calls.upsert).toBe(0);
  });

  it("the same edge twice in one call writes once", async () => {
    const f = fake({ memories: { [A]: mem(), [B]: mem() } });
    const r = await graphStore({ node_type: "M", node_id: A, edges: [{ target_id: B, relationship: "related" }, { target_id: B, relationship: "Related" }] }, f.deps);
    expect(r.edges_created).toBe(1);
    expect(r.edges_existing).toBe(1);
    expect(f.links.size).toBe(1);
  });

  it("rejects an edge to an unknown memory and still writes the others", async () => {
    const C = mid(99); // not a memory
    const f = fake({ memories: { [A]: mem(), [B]: mem() } });
    const r = await graphStore({
      node_type: "M", node_id: A,
      edges: [{ target_id: C, relationship: "related" }, { target_id: "not-a-uuid", relationship: "related" }, { target_id: B, relationship: "related" }, { target_id: B, relationship: "   " }],
    }, f.deps);
    expect(r.edges_created).toBe(1);
    expect(r.created[0]!.target_id).toBe(B);
    expect(r.rejected).toEqual([
      { target_id: C, relationship: "related", reason: "target_id is not an existing memory id" },
      { target_id: "not-a-uuid", relationship: "related", reason: "target_id is not an existing memory id" },
      { target_id: B, relationship: "   ", reason: "relationship is empty" },
    ]);
  });

  it("rejects every edge when node_id is not a memory, and writes nothing", async () => {
    const f = fake({ memories: { [B]: mem() } });
    const r = await graphStore({ node_type: "M", node_id: mid(7), edges: [{ target_id: B, relationship: "related" }] }, f.deps);
    expect(r.edges_created).toBe(0);
    expect(r.rejected).toEqual([{ target_id: B, relationship: "related", reason: "node_id is not an existing memory id" }]);
    expect(f.calls.upsert).toBe(0);
    expect(f.calls.scroll).toBe(0);
  });

  it("lists node_type and node properties under ignored and stores neither", async () => {
    const f = fake({ memories: { [A]: mem(), [B]: mem() } });
    const r = await graphStore({ node_type: "Agent", node_id: A, properties: { name: "x", secret: SECRET }, edges: [{ target_id: B, relationship: "related" }] }, f.deps);
    expect(r.ignored).toEqual(["node_type", "properties"]);
    const p = [...f.links.values()][0]!.payload;
    expect(JSON.stringify(p)).not.toContain("Agent");
    expect(JSON.stringify(p)).not.toContain("name");
    expect(JSON.stringify(r)).not.toContain(SECRET);
    const noProps = await graphStore({ node_type: "Agent", node_id: A }, fake({ memories: { [A]: mem() } }).deps);
    expect(noProps.ignored).toEqual(["node_type"]);
  });

  it("keeps other edge properties under properties, credentials masked (values, nested values and keys)", async () => {
    const f = fake({ memories: { [A]: mem(), [B]: mem() } });
    await graphStore({
      node_type: "M", node_id: A,
      edges: [{ target_id: B, relationship: "related", properties: { strength: 0.9, note: `key ${SECRET}`, nested: { deep: [SECRET] }, [SECRET]: 1, ok: true } }],
    }, f.deps);
    const p = [...f.links.values()][0]!.payload;
    expect(p.strength).toBe(0.9);
    const props = p.properties as Record<string, unknown>;
    expect(JSON.stringify(props)).not.toContain(SECRET);
    expect(props.ok).toBe(true);
    expect(props.strength).toBeUndefined();
    expect(String(props.note)).toMatch(/^key \[/);
  });

  it(`rejects an edge whose property map exceeds ${GRAPH_EDGE_PROPERTIES_MAX_BYTES} bytes; others still write`, async () => {
    const C = mid(3);
    const f = fake({ memories: { [A]: mem(), [B]: mem(), [C]: mem() } });
    const big = "x".repeat(GRAPH_EDGE_PROPERTIES_MAX_BYTES);
    const fits = "y".repeat(GRAPH_EDGE_PROPERTIES_MAX_BYTES - JSON.stringify({ v: "" }).length);
    const r = await graphStore({
      node_type: "M", node_id: A,
      edges: [{ target_id: B, relationship: "related", properties: { v: big } }, { target_id: C, relationship: "related", properties: { v: fits } }],
    }, f.deps);
    expect(r.rejected).toEqual([{ target_id: B, relationship: "related", reason: `edge properties exceed ${GRAPH_EDGE_PROPERTIES_MAX_BYTES} bytes serialized` }]);
    expect(r.created.map((c) => c.target_id)).toEqual([C]);
    expect(Buffer.byteLength(JSON.stringify(f.links.get(uuid5Id(A, "related", C))!.payload.properties))).toBe(GRAPH_EDGE_PROPERTIES_MAX_BYTES);
  });

  it("fails with a fixed message, never backend text, when the store or the embedder fails", async () => {
    const boom = () => { throw new Error("qdrant said: api-key=SUPERSECRET at http://10.0.0.1"); };
    const f1 = fake({ memories: { [A]: mem(), [B]: mem() }, deps: { upsertLink: async () => boom() } });
    await expect(graphStore({ node_type: "M", node_id: A, edges: [{ target_id: B, relationship: "r" }] }, f1.deps))
      .rejects.toThrow(/^graph_store: memory_links write failed/);
    const f2 = fake({ memories: { [A]: mem(), [B]: mem() }, deps: { embed: async () => null } });
    await expect(graphStore({ node_type: "M", node_id: A, edges: [{ target_id: B, relationship: "r" }] }, f2.deps))
      .rejects.toThrow(/^graph_store: the embedder failed/);
    const f3 = fake({ memories: { [A]: mem() }, deps: { hydrate: async () => boom() } });
    const e = await graphStore({ node_type: "M", node_id: A, edges: [{ target_id: B, relationship: "r" }] }, f3.deps).catch((x) => x as Error);
    expect(e.message).toBe("graph_store: the memory collections could not be read");
    expect(e.message).not.toContain("SUPERSECRET");
  });

  it("a quarantined or out-of-scope endpoint is refused exactly like an unknown id", async () => {
    const [Q, P] = [mid(40), mid(41)];
    const f = fake({
      memories: { [A]: mem("a", { project: "p1" }), [B]: mem("b", { project: "p1" }), [Q]: mem("q", { ...QUARANTINED, project: "p1" }), [P]: mem("p", { project: "p2" }) },
      deps: { inScope: (p) => p.project === "p1" },
    });
    const r = await graphStore({ node_type: "M", node_id: A, edges: [{ target_id: Q, relationship: "r" }, { target_id: P, relationship: "r" }, { target_id: B, relationship: "r" }] }, f.deps);
    expect(r.rejected).toEqual([
      { target_id: Q, relationship: "r", reason: "target_id is not an existing memory id" },
      { target_id: P, relationship: "r", reason: "target_id is not an existing memory id" },
    ]);
    expect(r.created.map((c) => c.target_id)).toEqual([B]);
    const fromQ = await graphStore({ node_type: "M", node_id: Q, edges: [{ target_id: B, relationship: "r" }] }, f.deps);
    expect(fromQ.rejected).toEqual([{ target_id: B, relationship: "r", reason: "node_id is not an existing memory id" }]);
  });

  it(`refuses a relationship over ${GRAPH_RELATIONSHIP_MAX_CHARS} characters or with a control character, and masks what it echoes`, async () => {
    const f = fake({ memories: { [A]: mem(), [B]: mem() } });
    const r = await graphStore({
      node_type: "M", node_id: A,
      edges: [
        { target_id: B, relationship: "r".repeat(GRAPH_RELATIONSHIP_MAX_CHARS + 1) },
        { target_id: B, relationship: "bad\u0007rel" },
        { target_id: `id ${SECRET}`, relationship: `rel ${SECRET}` },
        // A credential straddling the 128-character echo cut is still masked.
        // 118 p's and a space: the credential starts at index 119, so a cut at 128 first would
        // leave "AKIAIOSFO", which the mask no longer recognises.
        { target_id: `${"p".repeat(GRAPH_RELATIONSHIP_MAX_CHARS - 10)} ${SECRET}`, relationship: "r" },
        { target_id: B, relationship: "r".repeat(GRAPH_RELATIONSHIP_MAX_CHARS) },
      ],
    }, f.deps);
    expect(r.rejected.map((x) => x.reason)).toEqual([
      `relationship is longer than ${GRAPH_RELATIONSHIP_MAX_CHARS} characters`,
      "relationship holds a control character",
      "target_id is not an existing memory id",
      "target_id is not an existing memory id",
    ]);
    expect(r.rejected[0]!.relationship).toHaveLength(GRAPH_RELATIONSHIP_MAX_CHARS);
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(JSON.stringify(r)).not.toContain(SECRET.slice(0, 8)); // no unmasked prefix at the cut
    expect(r.rejected[3]!.target_id.length).toBeLessThanOrEqual(GRAPH_RELATIONSHIP_MAX_CHARS);
    expect(r.rejected[3]!.target_id).toMatch(/^p+ \[/);
    expect(r.edges_created).toBe(1);
  });

  it("measures the property cap in UTF-8 bytes, not characters", async () => {
    const f = fake({ memories: { [A]: mem(), [B]: mem() } });
    // 1100 characters, 2200 bytes: under the cap by .length, over it in UTF-8.
    const r = await graphStore({ node_type: "M", node_id: A, edges: [{ target_id: B, relationship: "r", properties: { v: "é".repeat(1100) } }] }, f.deps);
    expect(r.rejected.map((x) => x.reason)).toEqual([`edge properties exceed ${GRAPH_EDGE_PROPERTIES_MAX_BYTES} bytes serialized`]);
  });

  it("refuses a property map far over the cap before masking walks it", async () => {
    const f = fake({ memories: { [A]: mem(), [B]: mem() } });
    const r = await graphStore({ node_type: "M", node_id: A, edges: [{ target_id: B, relationship: "r", properties: { v: "z".repeat(GRAPH_EDGE_PROPERTIES_MAX_BYTES * 5) } }] }, f.deps);
    expect(r.rejected.map((x) => x.reason)).toEqual([`edge properties exceed ${GRAPH_EDGE_PROPERTIES_MAX_BYTES} bytes serialized`]);
    expect(f.calls.embed).toBe(0);
  });

  it("keeps a __proto__ property key as an own key", async () => {
    const f = fake({ memories: { [A]: mem(), [B]: mem() } });
    const props = JSON.parse('{"__proto__": {"polluted": true}, "k": 1}') as Record<string, unknown>;
    await graphStore({ node_type: "M", node_id: A, edges: [{ target_id: B, relationship: "r", properties: props }] }, f.deps);
    const stored = [...f.links.values()][0]!.payload.properties as Record<string, unknown>;
    expect(Object.getPrototypeOf(stored)).toBe(Object.prototype);
    expect(Object.keys(stored).sort()).toEqual(["__proto__", "k"]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it(`fails closed, writing nothing, when the existing-link check reads a full page of ${GRAPH_LINK_SCROLL_LIMIT}`, async () => {
    const links: Array<[string, Record<string, unknown>]> = [];
    for (let i = 0; i < GRAPH_LINK_SCROLL_LIMIT; i++) links.push([`e${i}`, link(A, B, `r${i}`)]);
    const f = fake({ memories: { [A]: mem(), [B]: mem() }, links });
    await expect(graphStore({ node_type: "M", node_id: A, edges: [{ target_id: B, relationship: "new" }] }, f.deps))
      .rejects.toThrow(/^graph_store: these endpoints already have 1000 or more links to check/);
    expect(f.calls.upsert).toBe(0);
  });

  it("answers the canonical node_id even with no edges", async () => {
    const r = await graphStore({ node_type: "M", node_id: `{${A.toUpperCase()}}` }, fake().deps);
    expect(r.node_id).toBe(A);
  });
});

// ─── graph_neighbors ────────────────────────────────────────────────────────

describe("graph_neighbors", () => {
  const [A, B, C, D] = [mid(1), mid(2), mid(3), mid(4)];
  const graph = () => fake({
    memories: { [A]: mem("A"), [B]: mem("B"), [C]: mem("C"), [D]: mem("D") },
    links: [
      ["l1", link(A, B, "related")],
      ["l2", link(C, A, "derived_from")],
      // legacy: no edge_type, relationship only, upper case (a Memgraph-era name)
      ["l3", { source_id: A, target_id: D, relationship: "SUPERSEDES", strength: 0.5 }],
    ],
  });
  const ids = (r: Awaited<ReturnType<typeof graphNeighbors>>) => r.map((n) => `${n.direction}:${n.node.id}:${n.relationship}`).sort();

  it("outgoing, incoming and both", async () => {
    const f = graph();
    expect(ids(await graphNeighbors({ node_id: A, direction: "outgoing" }, f.deps))).toEqual([`outgoing:${B}:related`, `outgoing:${D}:supersedes`]);
    expect(ids(await graphNeighbors({ node_id: A, direction: "incoming" }, f.deps))).toEqual([`incoming:${C}:derived_from`]);
    expect(ids(await graphNeighbors({ node_id: A }, f.deps))).toHaveLength(3);
    const n = (await graphNeighbors({ node_id: A, direction: "outgoing", relationship_filter: "supersedes" }, f.deps))[0]!;
    expect(n).toMatchObject({ strength: 0.5, link_id: "l3", direction: "outgoing" });
    expect(n.node).toMatchObject({ id: D, tier: "long_term", payload: { content: "D" } });
  });

  it("relationship_filter matches edge_type, and the legacy relationship field, case-insensitively", async () => {
    const f = graph();
    expect(ids(await graphNeighbors({ node_id: A, relationship_filter: "DERIVED_FROM" }, f.deps))).toEqual([`incoming:${C}:derived_from`]);
    expect(ids(await graphNeighbors({ node_id: A, relationship_filter: "supersedes" }, f.deps))).toEqual([`outgoing:${D}:supersedes`]);
    expect(await graphNeighbors({ node_id: A, relationship_filter: "nope" }, f.deps)).toEqual([]);
  });

  it(`caps the result at ${GRAPH_NEIGHBORS_CAP}`, async () => {
    const memories: Record<string, Record<string, unknown>> = { [A]: mem() };
    const links: Array<[string, Record<string, unknown>]> = [];
    for (let i = 10; i < 10 + GRAPH_NEIGHBORS_CAP + 20; i++) { memories[mid(i)] = mem(); links.push([`l${i}`, link(A, mid(i), "related")]); }
    const r = await graphNeighbors({ node_id: A }, fake({ memories, links }).deps);
    expect(r).toHaveLength(GRAPH_NEIGHBORS_CAP);
  });

  it("returns an id that does not hydrate as {id, missing: true}, never invented", async () => {
    const X = mid(50);
    const f = fake({ memories: { [A]: mem() }, links: [["l", link(A, X, "related")]] });
    const r = await graphNeighbors({ node_id: A }, f.deps);
    expect(r.map((x) => x.node)).toEqual([{ id: X, missing: true }]);
  });

  it("a self-link is one neighbour, read as outgoing; with direction incoming it is read once as incoming", async () => {
    const f = fake({ memories: { [A]: mem() }, links: [["self", link(A, A, "related")]] });
    expect(ids(await graphNeighbors({ node_id: A }, f.deps))).toEqual([`outgoing:${A}:related`]);
    expect(ids(await graphNeighbors({ node_id: A, direction: "incoming" }, f.deps))).toEqual([`incoming:${A}:related`]);
  });

  it("reads accept any id spelling, on every tool", async () => {
    const f = graph();
    const spellings = [A.toUpperCase(), `{${A}}`, ` ${A} `];
    for (const s of spellings) {
      expect(ids(await graphNeighbors({ node_id: s, direction: "outgoing" }, f.deps))).toEqual([`outgoing:${B}:related`, `outgoing:${D}:supersedes`]);
      expect((await graphTraverse({ start_id: s, max_depth: 1 }, f.deps)).nodes[0]!.id).toBe(A);
      expect((await graphPath({ from_id: s, to_id: B.toUpperCase() }, f.deps)).nodes.map((n) => n.id)).toEqual([A, B]);
    }
  });

  it("a link end that is not a UUID is a missing node and never reaches the hydrator (Qdrant would answer 400)", async () => {
    const f = fake({
      memories: { [A]: mem() },
      links: [["legacy", { source_id: A, target_id: "memgraph-node-17", edge_type: "related" }], ["int", { source_id: A, target_id: 42, edge_type: "related" }], ["ok", link(A, B, "related")]],
      deps: {},
    });
    f.memories.set(B, { id: B, payload: mem("B"), tier: "hot" });
    const realHydrate = f.deps.hydrate;
    f.deps.hydrate = async (idsIn) => {
      for (const id of idsIn) if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error(`Bad Request: ${id}`);
      return realHydrate(idsIn);
    };
    const r = await graphNeighbors({ node_id: A, direction: "outgoing" }, f.deps);
    expect(r.map((n) => n.node).sort((x, y) => x.id.localeCompare(y.id))).toEqual([
      { id: B, tier: "hot", use: "evidence", payload: { content: "B" } },
      { id: "42", missing: true },
      { id: "memgraph-node-17", missing: true },
    ].sort((x, y) => x.id.localeCompare(y.id)));
    expect(f.warnings).toEqual([]);
  });

  it("a link with a null, empty or non-numeric strength reads as 1.0", async () => {
    const f = fake({
      memories: { [A]: mem(), [B]: mem(), [C]: mem(), [D]: mem() },
      links: [["n", link(A, B, "r", { strength: null })], ["e", link(A, C, "r", { strength: "" })], ["s", link(A, D, "r", { strength: "0.25" })]],
    });
    const byId = Object.fromEntries((await graphNeighbors({ node_id: A }, f.deps)).map((n) => [n.node.id, n.strength]));
    expect(byId).toEqual({ [B]: 1, [C]: 1, [D]: 0.25 });
  });

  it("a store failure is an empty result and one fixed warning", async () => {
    const f = fake({ memories: { [A]: mem() }, deps: { scrollLinks: async () => { throw new Error("Qdrant 500 api-key=SECRET"); } } });
    expect(await graphNeighbors({ node_id: A }, f.deps)).toEqual([]);
    expect(f.warnings).toEqual(["[graph-tools][graph_neighbors] memory_links read failed; returning an empty result"]);
  });
});

// ─── graph_traverse ─────────────────────────────────────────────────────────

describe("graph_traverse", () => {
  /** A chain mid(1) -> mid(2) -> … -> mid(n). */
  function chain(n: number, extra: Array<[string, Record<string, unknown>]> = []): Fake {
    const memories: Record<string, Record<string, unknown>> = {};
    const links: Array<[string, Record<string, unknown>]> = [];
    for (let i = 1; i <= n; i++) memories[mid(i)] = mem(`m${i}`);
    for (let i = 1; i < n; i++) links.push([`c${i}`, link(mid(i), mid(i + 1), "next", { strength: 0.5 })]);
    return fake({ memories, links: [...links, ...extra] });
  }

  it("honours max_depth 1 and 10, default 3 (the registered schema refuses 0 and 11: the MCP test below)", async () => {
    const f = chain(15);
    const depthOf = async (d?: number) => (await graphTraverse({ start_id: mid(1), max_depth: d }, f.deps)).nodes.length - 1;
    expect(await depthOf(1)).toBe(1);
    expect(await depthOf(undefined)).toBe(3);
    expect(await depthOf(10)).toBe(10);
  });

  it("returns typed edges and node depths", async () => {
    const r = await graphTraverse({ start_id: mid(1), max_depth: 2 }, chain(5).deps);
    expect(r.nodes.map((n) => [n.id, n.depth])).toEqual([[mid(1), 0], [mid(2), 1], [mid(3), 2]]);
    expect(r.edges).toEqual([
      { source_id: mid(1), target_id: mid(2), relationship: "next", strength: 0.5 },
      { source_id: mid(2), target_id: mid(3), relationship: "next", strength: 0.5 },
    ]);
    expect(r.truncated).toBe(false);
  });

  it("terminates on a cycle and visits each node once", async () => {
    const f = chain(3, [["back", link(mid(3), mid(1), "loop")]]);
    const r = await graphTraverse({ start_id: mid(1), max_depth: 10 }, f.deps);
    expect(r.nodes.map((n) => n.id)).toEqual([mid(1), mid(2), mid(3)]);
    expect(r.edges).toHaveLength(3);
  });

  it("follows direction: outgoing (default), incoming, both", async () => {
    const f = chain(5);
    expect((await graphTraverse({ start_id: mid(3) }, f.deps)).nodes.map((n) => n.id)).toEqual([mid(3), mid(4), mid(5)]);
    expect((await graphTraverse({ start_id: mid(3), direction: "incoming" }, f.deps)).nodes.map((n) => n.id)).toEqual([mid(3), mid(2), mid(1)]);
    expect((await graphTraverse({ start_id: mid(3), direction: "both", max_depth: 1 }, f.deps)).nodes.map((n) => n.id).sort()).toEqual([mid(2), mid(3), mid(4)]);
    // incoming edges are reported as stored, source -> target
    expect((await graphTraverse({ start_id: mid(3), direction: "incoming", max_depth: 1 }, f.deps)).edges)
      .toEqual([{ source_id: mid(2), target_id: mid(3), relationship: "next", strength: 0.5 }]);
  });

  it("honours relationship_filter", async () => {
    const f = chain(3, [["side", link(mid(1), mid(9), "other")]]);
    f.memories.set(mid(9), { id: mid(9), payload: mem(), tier: "hot" });
    expect((await graphTraverse({ start_id: mid(1), relationship_filter: "OTHER" }, f.deps)).nodes.map((n) => n.id)).toEqual([mid(1), mid(9)]);
  });

  it(`stops at ${GRAPH_TRAVERSE_NODE_CAP} nodes and says so`, async () => {
    const memories: Record<string, Record<string, unknown>> = { [mid(1)]: mem() };
    const links: Array<[string, Record<string, unknown>]> = [];
    for (let i = 2; i < 2 + 700; i++) { memories[mid(i)] = mem(); links.push([`s${i}`, link(mid(1), mid(i), "fan")]); }
    const r = await graphTraverse({ start_id: mid(1) }, fake({ memories, links }).deps);
    expect(r.nodes).toHaveLength(GRAPH_TRAVERSE_NODE_CAP);
    expect(r.truncated).toBe(true);
    expect(r.edges).toHaveLength(GRAPH_TRAVERSE_NODE_CAP - 1);
  });

  it("hidden nodes take no room under the cap and do not set truncated", async () => {
    const memories: Record<string, Record<string, unknown>> = { [mid(1)]: mem() };
    const links: Array<[string, Record<string, unknown>]> = [];
    // 50 quarantined neighbours first, then exactly cap - 1 visible ones.
    for (let i = 2; i < 52; i++) { memories[mid(i)] = mem("q", QUARANTINED); links.push([`q${i}`, link(mid(1), mid(i), "fan")]); }
    for (let i = 100; i < 100 + GRAPH_TRAVERSE_NODE_CAP - 1; i++) { memories[mid(i)] = mem(); links.push([`v${i}`, link(mid(1), mid(i), "fan")]); }
    const r = await graphTraverse({ start_id: mid(1) }, fake({ memories, links }).deps);
    expect(r.nodes).toHaveLength(GRAPH_TRAVERSE_NODE_CAP);
    expect(r.truncated).toBe(false);
  });

  it("gives each node its shortest depth (diamond) and treats a missing memory as a dead end", async () => {
    const X = mid(60); // linked, never stored
    const f = fake({
      memories: { [mid(1)]: mem(), [mid(2)]: mem(), [mid(3)]: mem(), [mid(4)]: mem(), [mid(5)]: mem() },
      links: [
        ["12", link(mid(1), mid(2), "r")], ["13", link(mid(1), mid(3), "r")], ["24", link(mid(2), mid(4), "r")], ["34", link(mid(3), mid(4), "r")],
        ["1x", link(mid(1), X, "r")], ["x5", link(X, mid(5), "r")],
      ],
    });
    const r = await graphTraverse({ start_id: mid(1), max_depth: 5 }, f.deps);
    expect(Object.fromEntries(r.nodes.map((n) => [n.id, n.depth]))).toEqual({ [mid(1)]: 0, [mid(2)]: 1, [mid(3)]: 1, [X]: 1, [mid(4)]: 2 });
    expect(r.nodes.find((n) => n.id === X)).toMatchObject({ id: X, missing: true });
  });
});

// ─── graph_path ─────────────────────────────────────────────────────────────

describe("graph_path", () => {
  const [A, B, C, D, E, F, G] = [1, 2, 3, 4, 5, 6, 7].map(mid);
  const g = () => fake({
    memories: Object.fromEntries([A, B, C, D, E, F, G].map((x, i) => [x, mem(`n${i}`)])),
    links: [
      ["ab", link(A, B, "related")],
      ["cb", link(C, B, "derived_from")], // walked against its direction
      ["cd", link(C, D, "informed")],
      ["ad-long-1", link(A, E, "x")],
      ["ad-long-2", link(E, F, "x")],
      ["ad-long-3", link(F, G, "x")],
      ["ad-long-4", link(G, D, "x")], // a longer route, length 4
    ],
  });

  it("finds the shortest path, in order, with its relationships (edges in either direction)", async () => {
    const r = await graphPath({ from_id: A, to_id: D }, g().deps);
    expect(r.found).toBe(true);
    expect(r.length).toBe(3);
    expect(r.nodes.map((n) => n.id)).toEqual([A, B, C, D]);
    expect(r.relationships).toEqual(["related", "derived_from", "informed"]);
    const back = await graphPath({ from_id: D, to_id: A }, g().deps);
    expect(back.nodes.map((n) => n.id)).toEqual([D, C, B, A]);
    expect(back.relationships).toEqual(["informed", "derived_from", "related"]);
  });

  it("an edge walked against its direction alone is a path", async () => {
    const r = await graphPath({ from_id: B, to_id: C }, g().deps);
    expect(r).toMatchObject({ found: true, length: 1, relationships: ["derived_from"] });
  });

  it("not found: no connection", async () => {
    const f = fake({ memories: { [A]: mem(), [B]: mem() } });
    expect(await graphPath({ from_id: A, to_id: B }, f.deps)).toEqual({ found: false, length: 0, nodes: [], relationships: [], truncated: false });
  });

  it("not found beyond max_depth; found at exactly max_depth", async () => {
    expect((await graphPath({ from_id: A, to_id: D, max_depth: 2 }, g().deps)).found).toBe(false);
    expect((await graphPath({ from_id: A, to_id: D, max_depth: 3 }, g().deps)).length).toBe(3);
  });

  it("a self path is length 0", async () => {
    const r = await graphPath({ from_id: A, to_id: A }, g().deps);
    expect(r.found).toBe(true);
    expect(r.length).toBe(0);
    expect(r.nodes.map((n) => n.id)).toEqual([A]);
    expect(r.relationships).toEqual([]);
  });

  it("a missing memory is no path end and no waypoint", async () => {
    const X = mid(70); // linked, never stored
    const f = fake({ memories: { [A]: mem(), [B]: mem() }, links: [["ax", link(A, X, "r")], ["xb", link(X, B, "r")]] });
    expect((await graphPath({ from_id: X, to_id: X }, f.deps)).found).toBe(false);
    expect((await graphPath({ from_id: A, to_id: X }, f.deps)).found).toBe(false);
    expect((await graphPath({ from_id: A, to_id: B }, f.deps)).found).toBe(false);
  });

  it(`says truncated when a frontier fills a ${GRAPH_LINK_SCROLL_LIMIT}-link scroll`, async () => {
    const memories: Record<string, Record<string, unknown>> = { [A]: mem(), [B]: mem() };
    const links: Array<[string, Record<string, unknown>]> = [];
    for (let i = 100; i < 100 + GRAPH_LINK_SCROLL_LIMIT; i++) { memories[mid(i)] = mem(); links.push([`h${i}`, link(A, mid(i), "r")]); }
    const r = await graphPath({ from_id: A, to_id: B, max_depth: 1 }, fake({ memories, links }).deps);
    expect(r).toMatchObject({ found: false, truncated: true });
    expect((await graphPath({ from_id: A, to_id: B }, g().deps)).truncated).toBe(false);
  });

  it("missing memories take no room under the 5000-node cap", async () => {
    // Hubs H0..H6 in a chain, each with 998 dangling links (7 x 998 missing ends, more than
    // the cap; 999 links a hub, under the 1000-link page) listed before its link to the next hub.
    const hubs = [0, 1, 2, 3, 4, 5, 6].map((i) => mid(20_000 + i));
    const memories: Record<string, Record<string, unknown>> = Object.fromEntries(hubs.map((h) => [h, mem()]));
    const links: Array<[string, Record<string, unknown>]> = [];
    let n = 100_000;
    for (let i = 0; i < hubs.length; i++) {
      for (let j = 0; j < 998; j++) links.push([`d${n}`, link(hubs[i]!, mid(n++), "dangling")]);
      if (i < hubs.length - 1) links.push([`h${i}`, link(hubs[i]!, hubs[i + 1]!, "next")]);
    }
    // Counting them, the sixth expansion passes 5000 before the two searches meet.
    const r = await graphPath({ from_id: hubs[0]!, to_id: hubs[6]! }, fake({ memories, links }).deps);
    expect(r).toMatchObject({ found: true, length: 6, truncated: false });
    expect(r.nodes.map((x) => x.id)).toEqual(hubs);
  }, 60_000);

  it("matches a plain BFS on 300 seeded random graphs (length, validity, every max_depth 1..10, quarantined and missing nodes)", async () => {
    // mulberry32: a small seeded PRNG, so a failure reproduces.
    let seed = 0x9e3779b9;
    const rnd = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    for (let round = 0; round < 300; round++) {
      const n = 4 + Math.floor(rnd() * 14);
      const nodes = Array.from({ length: n }, (_, i) => mid(1000 + i));
      const memories: Record<string, Record<string, unknown>> = {};
      const blocked = new Set<string>();
      for (const id of nodes) {
        const roll = rnd();
        if (roll < 0.1) { memories[id] = mem("q", QUARANTINED); blocked.add(id); }
        else if (roll < 0.15) blocked.add(id); // linked but never stored: missing
        else memories[id] = mem(id);
      }
      const links: Array<[string, Record<string, unknown>]> = [];
      const m = Math.floor(rnd() * n * 1.6);
      for (let i = 0; i < m; i++) {
        const s = nodes[Math.floor(rnd() * n)]!;
        const t = nodes[Math.floor(rnd() * n)]!;
        links.push([`r${round}-${i}`, link(s, t, `rel${i % 3}`)]);
      }
      const adj = new Map<string, Set<string>>();
      for (const [, l] of links) {
        const s = String(l.source_id), t = String(l.target_id);
        if (!adj.has(s)) adj.set(s, new Set());
        if (!adj.has(t)) adj.set(t, new Set());
        adj.get(s)!.add(t); adj.get(t)!.add(s);
      }
      const from = nodes[Math.floor(rnd() * n)]!;
      const to = nodes[Math.floor(rnd() * n)]!;
      // Reference: plain BFS over the visible nodes only.
      let dist = -1;
      if (!blocked.has(from) && !blocked.has(to)) {
        const d = new Map<string, number>([[from, 0]]);
        const queue = [from];
        while (queue.length > 0) {
          const x = queue.shift()!;
          for (const y of adj.get(x) ?? []) if (!d.has(y) && !blocked.has(y)) { d.set(y, d.get(x)! + 1); queue.push(y); }
        }
        dist = d.get(to) ?? -1;
      }
      const f = fake({ memories, links });
      for (let maxDepth = 1; maxDepth <= 10; maxDepth++) {
        const r = await graphPath({ from_id: from, to_id: to, max_depth: maxDepth }, f.deps);
        const ctx = `round ${round} max_depth ${maxDepth} from ${from} to ${to} dist ${dist}`;
        const want = dist >= 0 && dist <= maxDepth;
        expect(r.found, ctx).toBe(want);
        if (!want) continue;
        expect(r.length, ctx).toBe(dist);
        const path = r.nodes.map((x) => x.id);
        expect(path[0], ctx).toBe(from);
        expect(path[path.length - 1], ctx).toBe(to);
        expect(r.relationships, ctx).toHaveLength(dist);
        for (let i = 0; i < dist; i++) {
          const [x, y] = [path[i]!, path[i + 1]!];
          expect(blocked.has(x) || blocked.has(y), ctx).toBe(false);
          const ok = links.some(([, l]) => l.edge_type === r.relationships[i] &&
            ((l.source_id === x && l.target_id === y) || (l.source_id === y && l.target_id === x)));
          expect(ok, `${ctx}: hop ${i} ${x}-${y} ${r.relationships[i]}`).toBe(true);
        }
      }
    }
  }, 60_000);
});

// ─── Read hygiene ───────────────────────────────────────────────────────────

describe("read hygiene: quarantine and credential masking in every tool's output", () => {
  const [A, Q, C, S] = [mid(1), mid(2), mid(3), mid(4)];
  // A -> Q -> C, and A -> S. Q is quarantined, S holds a credential in its content.
  const fixture = (deps: Partial<GraphDeps> = {}) => fake({
    memories: { [A]: mem("start"), [Q]: mem("poisoned", QUARANTINED), [C]: mem("behind"), [S]: mem(`token ${SECRET}`) },
    links: [["aq", link(A, Q, "related")], ["qc", link(Q, C, "related")], ["as", link(A, S, "related")]],
    deps,
  });

  async function everyOutput(f: Fake): Promise<string> {
    const out = [
      await graphNeighbors({ node_id: A }, f.deps),
      await graphNeighbors({ node_id: Q }, f.deps),
      await graphTraverse({ start_id: A, direction: "both", max_depth: 5 }, f.deps),
      await graphTraverse({ start_id: Q, direction: "both" }, f.deps),
      await graphPath({ from_id: A, to_id: C }, f.deps),
      await graphPath({ from_id: A, to_id: Q }, f.deps),
      await graphPath({ from_id: Q, to_id: Q }, f.deps),
      await graphPath({ from_id: A, to_id: S }, f.deps),
      await graphPath({ from_id: S, to_id: S }, f.deps),
    ];
    return JSON.stringify(out);
  }

  it("a quarantined memory never appears in any output, and is never a waypoint", async () => {
    const f = fixture();
    const text = await everyOutput(f);
    expect(text).not.toContain(Q);
    expect(text).not.toContain("poisoned");
    expect(text).not.toContain("behind"); // only reachable through Q
    expect((await graphPath({ from_id: A, to_id: C }, f.deps)).found).toBe(false);
  });

  it("a credential in content comes back masked", async () => {
    const f = fixture();
    const text = await everyOutput(f);
    expect(text).toContain(S);
    expect(text).not.toContain(SECRET);
    const n = (await graphNeighbors({ node_id: A }, f.deps)).find((x) => x.node.id === S)!;
    expect(String((n.node as { payload: { content: string } }).payload.content)).toMatch(/^token \[/);
    // graph_path and graph_traverse return the same node, masked the same way.
    const path = await graphPath({ from_id: A, to_id: S }, f.deps);
    expect(path.nodes.map((x) => x.id)).toEqual([A, S]);
    expect(JSON.stringify(path)).not.toContain(SECRET);
    expect(JSON.stringify(await graphTraverse({ start_id: S, direction: "both" }, f.deps))).not.toContain(SECRET);
  });

  it("every string field of a returned payload is masked, lists included, and each node carries recall's use marker", async () => {
    const f = fake({
      memories: { [A]: mem("start"), [S]: mem("plain", {
        summary: `sum ${SECRET}`, tags: ["t", SECRET], n: 3,
        metadata: { note: `nested ${SECRET}`, list: [{ deep: SECRET }, [SECRET]] },
        ...(JSON.parse(`{"__proto__": {"leak": "${SECRET}"}}`) as Record<string, unknown>),
      }) },
      links: [["as", link(A, S, "related")]],
    });
    const [n] = await graphNeighbors({ node_id: A }, f.deps);
    expect(JSON.stringify(n)).not.toContain(SECRET);
    const node = n!.node as { use: string; payload: Record<string, unknown> };
    expect(node.payload.n).toBe(3);
    expect((node.payload.tags as string[])[0]).toBe("t");
    expect((node.payload.metadata as { note: string }).note).toMatch(/^nested \[/);
    expect(Object.getPrototypeOf(node.payload)).toBe(Object.prototype);
    expect(node.use).toBe("evidence"); // recallUse: no instruction-grade provenance
  });

  it("a clean route around a quarantined memory is still found and walked", async () => {
    const [X, Y] = [mid(8), mid(9)];
    const f = fake({
      memories: { [A]: mem("start"), [Q]: mem("poisoned", QUARANTINED), [C]: mem("behind"), [X]: mem("x"), [Y]: mem("y") },
      // The quarantined route is listed first, so a filter applied after the walk would lose C.
      links: [["aq", link(A, Q, "related")], ["qc", link(Q, C, "related")], ["ax", link(A, X, "r")], ["xy", link(X, Y, "r")], ["yc", link(Y, C, "r")]],
    });
    expect((await graphPath({ from_id: A, to_id: C }, f.deps)).nodes.map((n) => n.id)).toEqual([A, X, Y, C]);
    const t = await graphTraverse({ start_id: A, max_depth: 5 }, f.deps);
    expect(t.nodes.find((n) => n.id === C)?.depth).toBe(3);
    expect(JSON.stringify(t)).not.toContain(Q);
  });

  it("NEGATIVE CONTROL: the same fixture with the quarantine filter disabled does return the quarantined memory", async () => {
    // Proves the assertions above can fail: only the predicate differs.
    const f = fixture({ isQuarantined: () => false });
    const text = await everyOutput(f);
    expect(text).toContain(Q);
    expect(text).toContain("poisoned");
    expect(text).toContain("behind");
    expect((await graphPath({ from_id: A, to_id: C }, f.deps)).nodes.map((n) => n.id)).toEqual([A, Q, C]);
  });

  it("a memory retired by a rollback is hidden like a quarantined one, and an undone one is back (AMG P2 item 15)", async () => {
    const RETIRED = { status: "retired", retired_by_rollback: mid(99) };
    const f = fake({
      memories: { [A]: mem("start"), [Q]: mem("rolled back", RETIRED), [C]: mem("behind") },
      links: [["aq", link(A, Q, "related")], ["qc", link(Q, C, "related")]],
    });
    const text = JSON.stringify([
      await graphNeighbors({ node_id: A }, f.deps),
      await graphTraverse({ start_id: A, direction: "both", max_depth: 5 }, f.deps),
      await graphPath({ from_id: A, to_id: C }, f.deps),
    ]);
    expect(text).not.toContain(Q);
    expect(text).not.toContain("rolled back");
    const r = await graphStore({ node_type: "M", node_id: A, edges: [{ target_id: Q, relationship: "r" }] }, f.deps);
    expect(r.rejected).toEqual([{ target_id: Q, relationship: "r", reason: "target_id is not an existing memory id" }]);
    // control: the same memory without the retirement fields is visible
    const g = fake({ memories: { [A]: mem("start"), [Q]: mem("restored") }, links: [["aq", link(A, Q, "related")]] });
    expect((await graphNeighbors({ node_id: A }, g.deps)).map((n) => n.node.id)).toEqual([Q]);
  });

  it("a project scope from the wiring is applied at hydration", async () => {
    const f = fake({
      memories: { [A]: mem("a", { project: "p1" }), [C]: mem("c", { project: "p2" }), [S]: mem("s", { project: "global" }) },
      links: [["ac", link(A, C, "related")], ["as", link(A, S, "related")]],
      deps: { inScope: (p) => p.project === "p1" || p.project === "global" },
    });
    expect((await graphNeighbors({ node_id: A }, f.deps)).map((n) => n.node.id)).toEqual([S]);
  });
});

// ─── Retired tools ──────────────────────────────────────────────────────────

// ─── Project scope (optional project, include_all_projects) ─────────────────
//
// recall's rule (passesGraphProjectScope, src/index.ts): with a project given, a memory is
// visible only when its project is that project or "global"; a memory with no project is
// dropped. The tests below wire the real helper through scopedGraphDeps, as src/index.ts
// does, and the last one goes through the registered MCP server.

const A = mid(1);  // alpha: the start
const B = mid(2);  // alpha
const G = mid(3);  // global
const X = mid(4);  // beta: out of scope for alpha
const N = mid(5);  // no project
const Y = mid(6);  // alpha, reachable from A only through X
const G2 = mid(8); // global, linked from G
const U = mid(9);  // no memory at all

const SCOPE_MEMORIES: Record<string, Record<string, unknown>> = {
  [A]: mem("start", { project: "alpha" }),
  [B]: mem("same project", { project: "alpha" }),
  [G]: mem("global one", { project: "global" }),
  [X]: mem("other project", { project: "beta" }),
  [N]: mem("no project"),
  [Y]: mem("behind the other project", { project: "alpha" }),
  [G2]: mem("global two", { project: "global" }),
};
const SCOPE_LINKS: Array<[string, Record<string, unknown>]> = [
  [mid(101), link(A, B, "related_to")],
  [mid(102), link(A, G, "related_to")],
  [mid(103), link(A, X, "related_to")],
  [mid(104), link(A, N, "related_to")],
  [mid(105), link(X, Y, "related_to")],
  [mid(106), link(G, G2, "related_to")],
];

const scopeFake = () => fake({ memories: SCOPE_MEMORIES, links: SCOPE_LINKS });
const scoped = (f: Fake, args: GraphScopeArgs) => scopedGraphDeps(f.deps, args, passesGraphProjectScope);
const ids = (xs: Array<{ id: string }>) => xs.map((x) => x.id).sort();
const neighbourIds = (r: Awaited<ReturnType<typeof graphNeighbors>>) => r.map((n) => n.node.id).sort();
const UNKNOWN_TARGET = "target_id is not an existing memory id";
const UNKNOWN_SOURCE = "node_id is not an existing memory id";

describe("project scope", () => {
  it("the fixture has something to hide: with no project argument every memory is reachable (behaviour as before)", async () => {
    const f = scopeFake();
    expect(neighbourIds(await graphNeighbors({ node_id: A }, scoped(f, {})))).toEqual([B, G, X, N].sort());
    expect(ids((await graphTraverse({ start_id: A, max_depth: 3 }, scoped(f, {}))).nodes)).toEqual([A, B, G, G2, X, N, Y].sort());
    const p = await graphPath({ from_id: A, to_id: Y }, scoped(f, {}));
    expect(p.found).toBe(true);
    expect(p.length).toBe(2);
  });

  it("scopedGraphDeps leaves the deps untouched without a project and with include_all_projects", () => {
    const f = scopeFake();
    expect(scoped(f, {})).toBe(f.deps);
    expect(scoped(f, { project: "alpha", include_all_projects: true })).toBe(f.deps);
    expect(scoped(f, { include_all_projects: false })).toBe(f.deps);
    expect(scoped(f, { project: "alpha" }).inScope).toBeTypeOf("function");
  });

  it("graph_neighbors: in-scope and global neighbours are returned; another project's and unscoped memories are not", async () => {
    const f = scopeFake();
    const r = await graphNeighbors({ node_id: A }, scoped(f, { project: "alpha" }));
    expect(neighbourIds(r)).toEqual([B, G].sort());
    expect(JSON.stringify(r)).not.toContain(X);
    expect(JSON.stringify(r)).not.toContain(N);
  });

  it("graph_neighbors: a start outside the scope (another project, or no project) answers nothing", async () => {
    const f = scopeFake();
    expect(await graphNeighbors({ node_id: X }, scoped(f, { project: "alpha" }))).toEqual([]);
    expect(await graphNeighbors({ node_id: N }, scoped(f, { project: "alpha" }))).toEqual([]);
    // In its own project X is visible, but its neighbours A and Y are alpha, so hidden there.
    expect(await graphNeighbors({ node_id: X, direction: "both" }, scoped(f, { project: "beta" }))).toEqual([]);
    expect(neighbourIds(await graphNeighbors({ node_id: N }, scoped(f, {})))).toEqual([A]);
  });

  it("project: \"global\" sees only global memories", async () => {
    const f = scopeFake();
    expect(neighbourIds(await graphNeighbors({ node_id: G, direction: "both" }, scoped(f, { project: "global" })))).toEqual([G2]);
    expect(await graphNeighbors({ node_id: A }, scoped(f, { project: "global" }))).toEqual([]); // A is alpha
  });

  it("graph_traverse: out-of-scope memories are neither returned nor waypoints, and no edge touches them", async () => {
    const f = scopeFake();
    const r = await graphTraverse({ start_id: A, max_depth: 3 }, scoped(f, { project: "alpha" }));
    expect(ids(r.nodes)).toEqual([A, B, G, G2].sort()); // G2 (global) through G; Y only through X
    for (const e of r.edges) {
      for (const hidden of [X, N, Y]) {
        expect(e.source_id).not.toBe(hidden);
        expect(e.target_id).not.toBe(hidden);
      }
    }
    expect(r.truncated).toBe(false);
    expect(await graphTraverse({ start_id: X }, scoped(f, { project: "alpha" }))).toEqual({ nodes: [], edges: [], truncated: false });
  });

  it("graph_path: no path through, or to, a memory outside the scope", async () => {
    const f = scopeFake();
    const viaX = await graphPath({ from_id: A, to_id: Y }, scoped(f, { project: "alpha" }));
    expect(viaX).toEqual({ found: false, length: 0, nodes: [], relationships: [], truncated: false });
    expect((await graphPath({ from_id: A, to_id: X }, scoped(f, { project: "alpha" }))).found).toBe(false);
    expect((await graphPath({ from_id: A, to_id: N }, scoped(f, { project: "alpha" }))).found).toBe(false);
    const toGlobal = await graphPath({ from_id: A, to_id: G2 }, scoped(f, { project: "alpha" }));
    expect(toGlobal.found).toBe(true);
    expect(toGlobal.nodes.map((n) => n.id)).toEqual([A, G, G2]);
  });

  it("include_all_projects: true lifts the scope even with project given", async () => {
    const f = scopeFake();
    const all = { project: "alpha", include_all_projects: true };
    expect(neighbourIds(await graphNeighbors({ node_id: A }, scoped(f, all)))).toEqual([B, G, X, N].sort());
    expect(ids((await graphTraverse({ start_id: A, max_depth: 3 }, scoped(f, all))).nodes)).toEqual([A, B, G, G2, X, N, Y].sort());
    expect((await graphPath({ from_id: A, to_id: Y }, scoped(f, all))).found).toBe(true);
  });

  it("graph_store refuses an endpoint outside the scope with the unknown-id reason, and writes only the in-scope edges", async () => {
    const f = scopeFake();
    const before = f.links.size;
    const r = await graphStore({
      node_type: "memory", node_id: A,
      edges: [
        { target_id: B, relationship: "supports" },
        { target_id: G, relationship: "supports" },
        { target_id: X, relationship: "supports" },
        { target_id: N, relationship: "supports" },
        { target_id: U, relationship: "supports" },
      ],
    }, scoped(f, { project: "alpha" }));
    expect(r.created.map((e) => e.target_id)).toEqual([B, G]);
    expect(r.rejected).toEqual([
      { target_id: X, relationship: "supports", reason: UNKNOWN_TARGET },
      { target_id: N, relationship: "supports", reason: UNKNOWN_TARGET },
      { target_id: U, relationship: "supports", reason: UNKNOWN_TARGET },
    ]);
    expect(f.links.size).toBe(before + 2);
    for (const l of f.links.values()) {
      if (l.payload.created_by !== "graph_store") continue;
      expect([X, N]).not.toContain(l.payload.target_id);
    }
  });

  it("graph_store: a source outside the scope is refused like an unknown source; include_all_projects lets the edge write", async () => {
    const f = scopeFake();
    const out = await graphStore({ node_type: "memory", node_id: X, edges: [{ target_id: B, relationship: "supports" }] }, scoped(f, { project: "alpha" }));
    const unknown = await graphStore({ node_type: "memory", node_id: U, edges: [{ target_id: B, relationship: "supports" }] }, scoped(f, { project: "alpha" }));
    expect(out.rejected).toEqual([{ target_id: B, relationship: "supports", reason: UNKNOWN_SOURCE }]);
    expect(unknown.rejected).toEqual([{ target_id: B, relationship: "supports", reason: UNKNOWN_SOURCE }]);
    expect(f.calls.upsert).toBe(0);
    const lifted = await graphStore({ node_type: "memory", node_id: A, edges: [{ target_id: X, relationship: "supports" }] },
      scoped(f, { project: "alpha", include_all_projects: true }));
    expect(lifted.created.map((e) => e.target_id)).toEqual([X]);
  });

  it("a present but empty (or non-string) project fails closed: nothing is in scope", async () => {
    const f = scopeFake();
    const malformed = ["", 5 as unknown as string, null as unknown as string];
    for (const args of [...malformed.map((project) => ({ project })), ...malformed.map((project) => ({ project, include_all_projects: true }))]) {
      const d = scoped(f, args);
      expect(d).not.toBe(f.deps);
      expect(await graphNeighbors({ node_id: G, direction: "both" }, d)).toEqual([]);
      expect((await graphStore({ node_type: "memory", node_id: A, edges: [{ target_id: B, relationship: "supports" }] }, d)).rejected)
        .toEqual([{ target_id: B, relationship: "supports", reason: UNKNOWN_SOURCE }]);
    }
    expect(f.calls.upsert).toBe(0);
  });

  it("composes with a scope the deps already carry; include_all_projects lifts only the project scope", async () => {
    const f = fake({ memories: SCOPE_MEMORIES, links: SCOPE_LINKS, deps: { inScope: (p) => p.content !== "same project" } }); // hides B
    expect(neighbourIds(await graphNeighbors({ node_id: A }, scoped(f, { project: "alpha" })))).toEqual([G]);
    expect(neighbourIds(await graphNeighbors({ node_id: A }, scoped(f, { project: "alpha", include_all_projects: false })))).toEqual([G]);
    expect(neighbourIds(await graphNeighbors({ node_id: A }, scoped(f, { project: "alpha", include_all_projects: true })))).toEqual([G, X, N].sort());
  });

  it("a hidden start and an id that is no memory answer alike, in every tool", async () => {
    // U is no memory but has a dangling link to A, so a walk from it could have found A.
    const f = fake({ memories: SCOPE_MEMORIES, links: [...SCOPE_LINKS, [mid(107), link(U, A, "related_to")]] });
    const d = scoped(f, { project: "alpha" });
    const none = { found: false, length: 0, nodes: [], relationships: [], truncated: false };
    for (const id of [X, N, U]) {
      expect(await graphNeighbors({ node_id: id, direction: "both" }, d), `neighbors ${id}`).toEqual([]);
      expect(await graphTraverse({ start_id: id, direction: "both" }, d), `traverse ${id}`).toEqual({ nodes: [], edges: [], truncated: false });
      expect(await graphPath({ from_id: id, to_id: id }, d), `path ${id}->${id}`).toEqual(none);
      expect(await graphPath({ from_id: id, to_id: A }, d), `path ${id}->A`).toEqual(none);
      expect(await graphPath({ from_id: A, to_id: id }, d), `path A->${id}`).toEqual(none);
      const st = await graphStore({ node_type: "memory", node_id: id }, d);
      expect(st, `store ${id} without edges`).toEqual({ node_id: id, edges_created: 0, edges_existing: 0, created: [], existing: [], rejected: [], ignored: ["node_type"] });
    }
    // Unscoped, the id that is no memory still answers empty (it used to return its dangling links).
    expect(await graphNeighbors({ node_id: U, direction: "both" }, f.deps)).toEqual([]);
    expect(await graphTraverse({ start_id: U, direction: "both" }, f.deps)).toEqual({ nodes: [], edges: [], truncated: false });
  });

  it("graph_store: a link that already exists to or from an out-of-scope memory is rejected, never reported as existing", async () => {
    const f = scopeFake();
    const toX = await graphStore({ node_type: "memory", node_id: A, edges: [{ target_id: X, relationship: "related_to" }] }, scoped(f, { project: "alpha" }));
    expect(toX.existing).toEqual([]);
    expect(toX.rejected).toEqual([{ target_id: X, relationship: "related_to", reason: UNKNOWN_TARGET }]);
    const fromX = await graphStore({ node_type: "memory", node_id: X, edges: [{ target_id: Y, relationship: "related_to" }] }, scoped(f, { project: "alpha" }));
    expect(fromX.existing).toEqual([]);
    expect(fromX.rejected).toEqual([{ target_id: Y, relationship: "related_to", reason: UNKNOWN_SOURCE }]);
    // Control: unscoped, the same edge is reported as existing.
    const control = await graphStore({ node_type: "memory", node_id: A, edges: [{ target_id: X, relationship: "related_to" }] }, f.deps);
    expect(control.existing.map((e) => e.link_id)).toEqual([mid(103)]);
    expect(f.calls.upsert).toBe(0);
  });

  it("graph_traverse from an unscoped start, or backwards from Y, stays inside the scope", async () => {
    const f = scopeFake();
    expect(await graphTraverse({ start_id: N, direction: "both" }, scoped(f, { project: "alpha" }))).toEqual({ nodes: [], edges: [], truncated: false });
    for (const direction of ["incoming", "both"] as const) {
      const r = await graphTraverse({ start_id: Y, direction, max_depth: 5 }, scoped(f, { project: "alpha" }));
      expect(ids(r.nodes), direction).toEqual([Y]); // X (beta) is its only link; A is not reached through it
      expect(r.edges).toEqual([]);
    }
  });

  it("graph_path takes a longer in-scope route over a shorter one through another project", async () => {
    const C = mid(10);
    const f = fake({
      memories: { ...SCOPE_MEMORIES, [C]: mem("detour", { project: "alpha" }) },
      links: [...SCOPE_LINKS, [mid(110), link(B, C, "related_to")], [mid(111), link(C, Y, "related_to")]],
    });
    const scopedPath = await graphPath({ from_id: A, to_id: Y }, scoped(f, { project: "alpha" }));
    expect(scopedPath.found).toBe(true);
    expect(scopedPath.nodes.map((n) => n.id)).toEqual([A, B, C, Y]);
    const unscoped = await graphPath({ from_id: A, to_id: Y }, f.deps);
    expect(unscoped.nodes.map((n) => n.id)).toEqual([A, X, Y]);
  });

  it("a malformed stored project (empty, null, a number, a list) is out of scope", async () => {
    const bad = [mid(20), mid(21), mid(22), mid(23)];
    const f = fake({
      memories: {
        [A]: mem("start", { project: "alpha" }),
        [bad[0]!]: mem("empty", { project: "" }),
        [bad[1]!]: mem("null", { project: null }),
        [bad[2]!]: mem("number", { project: 5 }),
        [bad[3]!]: mem("list", { project: ["alpha"] }),
      },
      links: bad.map((t, i) => [mid(120 + i), link(A, t, "related_to")] as [string, Record<string, unknown>]),
    });
    expect(await graphNeighbors({ node_id: A }, scoped(f, { project: "alpha" }))).toEqual([]);
    expect(neighbourIds(await graphNeighbors({ node_id: A }, f.deps))).toEqual([...bad].sort());
  });

  it("the caps count only memories in scope: hidden ones take no room and do not set truncated", async () => {
    const beta = Array.from({ length: 600 }, (_, i) => mid(1000 + i));
    const alpha = [mid(2000), mid(2001), mid(2002)];
    const memories: Record<string, Record<string, unknown>> = { [A]: mem("start", { project: "alpha" }) };
    for (const id of beta) memories[id] = mem("other", { project: "beta" });
    for (const id of alpha) memories[id] = mem("same", { project: "alpha" });
    // The out-of-scope links come first, so a cap applied before screening would fill up with them.
    const links: Array<[string, Record<string, unknown>]> = [...beta, ...alpha].map((t, i) => [mid(10_000 + i), link(A, t, "related_to")]);
    const f = fake({ memories, links });
    const d = scoped(f, { project: "alpha" });
    expect(neighbourIds(await graphNeighbors({ node_id: A }, d))).toEqual([...alpha].sort());
    const t = await graphTraverse({ start_id: A, max_depth: 1 }, d);
    expect(ids(t.nodes)).toEqual([A, ...alpha].sort());
    expect(t.truncated).toBe(false);
    // Control: unscoped, the 603 neighbours overflow both caps.
    expect((await graphNeighbors({ node_id: A }, f.deps)).length).toBe(GRAPH_NEIGHBORS_CAP);
    expect((await graphTraverse({ start_id: A, max_depth: 1 }, f.deps)).truncated).toBe(true);
  });

  it("over MCP: the registered tools take project and include_all_projects and apply recall's rule", async () => {
    // The registered server (src/index.ts) against a stub Qdrant/Ollama on dead loopback
    // ports: the stub answers memory retrieves, memory_links scrolls and upserts from
    // SCOPE_MEMORIES / SCOPE_LINKS, so this exercises graphDepsFor and the schemas.
    const keys = ["QDRANT_URL", "OLLAMA_URL"] as const;
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    const realFetch = globalThis.fetch;
    const upserted: Array<Record<string, unknown>> = [];
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
    process.env.QDRANT_URL = "http://127.0.0.1:59979";
    process.env.OLLAMA_URL = "http://127.0.0.1:59977";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname === "/api/embeddings") return json({ embedding: [0.1, 0.2, 0.3] });
      if (url.pathname === "/collections/memory_links/points/scroll") {
        const must: Array<{ key: string; match: { any: string[] } }> = body.filter?.must ?? [];
        const points = SCOPE_LINKS.filter(([, p]) => must.every((m) => m.match.any.includes(String(p[m.key]))))
          .slice(0, body.limit ?? 10).map(([id, payload]) => ({ id, payload }));
        return json({ status: "ok", time: 0, result: { points, next_page_offset: null } });
      }
      if (url.pathname === "/collections/memory_links/points" && init?.method === "PUT") {
        for (const p of body.points ?? []) upserted.push(p.payload);
        return json({ status: "ok", time: 0, result: { operation_id: 1, status: "completed" } });
      }
      if (url.pathname === "/collections/claude_memories/points" && init?.method === "POST" && Array.isArray(body.ids)) {
        const result = (body.ids as string[]).filter((id) => SCOPE_MEMORIES[id]).map((id) => ({ id, payload: SCOPE_MEMORIES[id] }));
        return json({ status: "ok", time: 0, result });
      }
      return json({ status: "ok", time: 0, result: [] });
    }) as typeof fetch;
    try {
      vi.resetModules();
      const idx = await import("../src/index.js");
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
      const [c, s] = InMemoryTransport.createLinkedPair();
      await idx._connectServerForTests(s);
      const client = new Client({ name: "graph-links-scope", version: "0.0.0" });
      await client.connect(c);
      try {
        const call = async (name: string, args: Record<string, unknown>) => {
          const r = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
          expect(r.isError, `${name} ${JSON.stringify(args)}`).toBeFalsy();
          return JSON.parse(r.content[0]!.text);
        };
        const nb = (r: Array<{ node: { id: string } }>) => r.map((n) => n.node.id).sort();

        expect(nb(await call("graph_neighbors", { node_id: A }))).toEqual([B, G, X, N].sort());
        expect(nb(await call("graph_neighbors", { node_id: A, project: "alpha" }))).toEqual([B, G].sort());
        expect(nb(await call("graph_neighbors", { node_id: A, project: "alpha", include_all_projects: true }))).toEqual([B, G, X, N].sort());
        expect(ids((await call("graph_traverse", { start_id: A, project: "alpha" })).nodes)).toEqual([A, B, G, G2].sort());
        expect((await call("graph_path", { from_id: A, to_id: Y, project: "alpha" })).found).toBe(false);
        expect((await call("graph_path", { from_id: A, to_id: Y })).found).toBe(true);

        const st = await call("graph_store", { node_type: "memory", node_id: A, project: "alpha",
          edges: [{ target_id: X, relationship: "supports" }, { target_id: B, relationship: "supports" }] });
        expect(st.rejected).toEqual([{ target_id: X, relationship: "supports", reason: UNKNOWN_TARGET }]);
        expect(st.created.map((e: { target_id: string }) => e.target_id)).toEqual([B]);
        expect(upserted.map((p) => p.target_id)).toEqual([B]);
        expect(st.ignored).toEqual(["node_type"]); // the scope arguments are not reported as ignored

        // An empty project is refused by the schema, not read as "no scope".
        const empty = await client.callTool({ name: "graph_neighbors", arguments: { node_id: A, project: "" } });
        expect(empty.isError).toBe(true);
        const emptyAll = await client.callTool({ name: "graph_store", arguments: { node_type: "memory", node_id: A, project: "", include_all_projects: true, edges: [{ target_id: B, relationship: "other" }] } });
        expect(emptyAll.isError).toBe(true);
        expect(upserted.length).toBe(1); // nothing written by the refused call
      } finally {
        await client.close();
      }
    } finally {
      globalThis.fetch = realFetch;
      for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }
  }, 60_000);
});

describe("retired tools", () => {
  it("graph_query and graph_time_travel return the fixed message, naming the replacement tools", async () => {
    const q = await graphQuery({ query: "MATCH (n) RETURN n" });
    const t = await graphTimeTravel({ as_of: "2026-01-01T00:00:00Z", node_id: mid(1) });
    expect(q).toEqual({ isError: true, content: [{ type: "text", text: GRAPH_QUERY_RETIRED_MESSAGE }] });
    expect(t).toEqual({ isError: true, content: [{ type: "text", text: GRAPH_TIME_TRAVEL_RETIRED_MESSAGE }] });
    for (const msg of [GRAPH_QUERY_RETIRED_MESSAGE, GRAPH_TIME_TRAVEL_RETIRED_MESSAGE]) {
      for (const tool of ["graph_neighbors", "graph_traverse", "graph_path", "memory_trace"]) expect(msg).toContain(tool);
    }
  });

  it("over MCP, both answer isError with that message and make no backend request", async () => {
    // The registered server (src/index.ts) with Qdrant and Ollama on dead loopback ports
    // behind a counting fetch stub, as tests/mcp-tools-doc-parity.test.ts.
    const keys = ["QDRANT_URL", "OLLAMA_URL"] as const;
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    const realFetch = globalThis.fetch;
    let requests = 0;
    process.env.QDRANT_URL = "http://127.0.0.1:59979";
    process.env.OLLAMA_URL = "http://127.0.0.1:59977";
    globalThis.fetch = (async () => { requests++; return new Response(JSON.stringify({ result: [] }), { status: 200 }); }) as typeof fetch;
    try {
      vi.resetModules();
      const idx = await import("../src/index.js");
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
      const [c, s] = InMemoryTransport.createLinkedPair();
      await idx._connectServerForTests(s);
      const client = new Client({ name: "graph-links-retired", version: "0.0.0" });
      await client.connect(c);
      try {
        await new Promise((r) => setTimeout(r, 50)); // count only what the two calls cause
        const before = requests;
        const q = await client.callTool({ name: "graph_query", arguments: { query: "MATCH (n) RETURN n" } });
        const t = await client.callTool({ name: "graph_time_travel", arguments: { as_of: "2026-01-01T00:00:00Z" } });
        expect(q).toMatchObject({ isError: true, content: [{ type: "text", text: GRAPH_QUERY_RETIRED_MESSAGE }] });
        expect(t).toMatchObject({ isError: true, content: [{ type: "text", text: GRAPH_TIME_TRAVEL_RETIRED_MESSAGE }] });
        expect(requests - before).toBe(0);
        // The registered graph_traverse and graph_path schemas refuse max_depth 0 and 11 (and accept 10).
        const argsFor = (tool: string, d: number) =>
          tool === "graph_traverse" ? { start_id: mid(1), max_depth: d } : { from_id: mid(1), to_id: mid(2), max_depth: d };
        for (const tool of ["graph_traverse", "graph_path"]) {
          for (const d of [0, 11]) {
            const r = await client.callTool({ name: tool, arguments: argsFor(tool, d) });
            expect(r.isError, `${tool} max_depth ${d}`).toBe(true);
          }
          const ok = await client.callTool({ name: tool, arguments: argsFor(tool, 10) });
          expect(ok.isError, `${tool} max_depth 10`).toBeFalsy();
        }
      } finally {
        await client.close();
      }
    } finally {
      globalThis.fetch = realFetch;
      for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }
  }, 60_000);
});
