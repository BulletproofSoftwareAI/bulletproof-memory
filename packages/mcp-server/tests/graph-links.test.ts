/**
 * The graph_* tools on memory_links (src/graph-tools.ts), hermetic: a fake link store, a
 * fake hydrator and a fake embedder through GraphDeps, so no Qdrant or Ollama is dialled.
 * The live round trip is tests/memory-migration/graph-links/graph-links.integration.test.ts.
 */
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  GRAPH_EDGE_PROPERTIES_MAX_BYTES, GRAPH_NEIGHBORS_CAP, GRAPH_QUERY_RETIRED_MESSAGE, GRAPH_TIME_TRAVEL_RETIRED_MESSAGE,
  GRAPH_TRAVERSE_NODE_CAP, graphNeighbors, graphPath, graphQuery, graphStore, graphTimeTravel, graphTraverse,
  type GraphDeps, type GraphLink, type HydratedMemory, type LinkFilter,
} from "../src/graph-tools.js";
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

  it("honours max_depth 1 and 10, default 3; the schema refuses 0 and 11", async () => {
    const f = chain(15);
    const depthOf = async (d?: number) => (await graphTraverse({ start_id: mid(1), max_depth: d }, f.deps)).nodes.length - 1;
    expect(await depthOf(1)).toBe(1);
    expect(await depthOf(undefined)).toBe(3);
    expect(await depthOf(10)).toBe(10);
    // The registered schema (src/index.ts graph_traverse) is z.number().int().min(1).max(10).
    const maxDepth = z.number().int().min(1).max(10).optional();
    expect(maxDepth.safeParse(11).success).toBe(false);
    expect(maxDepth.safeParse(0).success).toBe(false);
    expect(maxDepth.safeParse(10).success).toBe(true);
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
    expect(await graphPath({ from_id: A, to_id: B }, f.deps)).toEqual({ found: false, length: 0, nodes: [], relationships: [] });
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
      } finally {
        await client.close();
      }
    } finally {
      globalThis.fetch = realFetch;
      for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }
  }, 60_000);
});
