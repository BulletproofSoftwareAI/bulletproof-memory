/**
 * The graph_* tools on memory_links against a live Qdrant, through the registered MCP
 * server (src/index.ts over an in-memory MCP transport): graph_store -> graph_neighbors
 * -> graph_traverse -> graph_path, an idempotent re-store (the memory_links point count
 * does not change), the read-hygiene drop of a quarantined memory, and a memory_trace
 * read of a link graph_store wrote. The memories sit in all four hydration tiers, and one
 * holds a credential that every tool must return masked. The cases run in file order (the
 * first one writes the links the others read).
 *
 * Runs only when BPM_GRAPH_IT_QDRANT_URL is set: CI's graph-integration job points it at
 * its throwaway Qdrant (qdrant/qdrant v1.20.0, pinned by the digest docker-compose.yml
 * pins, no API key), and the job fails if this file is skipped. Locally, point it at a
 * THROWAWAY container only. The server's collection names are fixed (memory_links,
 * claude_memories, …), so the test refuses to run when any of them already holds a point,
 * and deletes the collections it created afterwards. Embeddings come from an in-process
 * server that speaks Ollama's /api/embeddings with deterministic 768-dimension vectors.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";

const QDRANT_URL = (process.env.BPM_GRAPH_IT_QDRANT_URL ?? "").replace(/\/+$/, "");
const LIVE = Boolean(QDRANT_URL);
const DIM = 768;

// The server's own collections (src/index.ts COLLECTIONS): the four hydration tiers,
// memory_links and audit_log (memory_trace writes an audit row).
const COLLECTIONS = ["memory_links", "memories_hot", "memories_warm", "claude_memories", "short_term_memory", "audit_log"];

const A = randomUUID();
const B = randomUUID();
const C = randomUUID();
const D = randomUUID();
const Q = randomUUID(); // quarantined
const S = randomUUID(); // holds a credential in its content and in a tag
const UNKNOWN = randomUUID(); // no memory behind it
// A string memory-guard masks (CREDENTIAL_CATEGORIES): AWS's documented example access key id.
const CREDENTIAL = "AKIAIOSFODNN7EXAMPLE";

async function q(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${QDRANT_URL}${path}`, {
    method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`qdrant ${method} ${path}: HTTP ${res.status}`);
  return text ? JSON.parse(text) : null;
}
const count = async (c: string): Promise<number> => (await q("POST", `/collections/${c}/points/count`, { exact: true })).result.count;

function fakeVector(text: string): number[] {
  const out: number[] = [];
  for (let i = 0; out.length < DIM; i++) {
    for (const b of createHash("sha256").update(`${i}:${text}`).digest()) out.push(b / 255 - 0.5);
  }
  return out.slice(0, DIM);
}

let embedServer: Server | null = null;
const created: string[] = [];
const ENV_KEYS = ["QDRANT_URL", "QDRANT_API_KEY", "OLLAMA_URL", "EMBED_MODEL", "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD", "MEMORY_JOURNAL"] as const;
const saved: Record<string, string | undefined> = {};
let envSaved = false;
let client: any = null;

async function call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; json: any; text: string }> {
  const r = await client.callTool({ name, arguments: args });
  const text = (r.content as Array<{ text: string }>).map((c) => c.text).join("");
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { isError: r.isError === true, json, text };
}

describe.skipIf(!LIVE)("graph_* tools on memory_links, live Qdrant, through the MCP server", () => {
  beforeAll(async () => {
    // Refuse anything that is not a throwaway Qdrant.
    for (const c of COLLECTIONS) {
      const info = await fetch(`${QDRANT_URL}/collections/${c}`);
      if (info.status === 404) continue;
      if (!info.ok) throw new Error(`qdrant GET /collections/${c}: HTTP ${info.status}`);
      if ((await count(c)) > 0) throw new Error(`refusing to run: ${c} already holds points; point BPM_GRAPH_IT_QDRANT_URL at a throwaway Qdrant`);
    }
    for (const c of COLLECTIONS) {
      const info = await fetch(`${QDRANT_URL}/collections/${c}`);
      if (info.status === 404) {
        await q("PUT", `/collections/${c}`, { vectors: { size: DIM, distance: "Cosine" } });
        created.push(c);
      }
    }
    // Link-end indexes, as store-init creates them (match: any filters on source_id/target_id).
    for (const field of ["source_id", "target_id"]) {
      await q("PUT", `/collections/memory_links/index?wait=true`, { field_name: field, field_schema: "keyword" });
    }
    // Two links through Q written straight to memory_links, as if Q was quarantined after it
    // was linked (graph_store itself refuses Q). A -> Q -> D is a 2-hop route to D, shorter
    // than A -> B -> C -> D, so a read path that let Q through would change every answer.
    await q("PUT", `/collections/memory_links/points?wait=true`, {
      points: [[A, Q, "aq"], [Q, D, "qd"]].map(([s, t]) => ({
        id: randomUUID(), vector: fakeVector(`${s} related ${t}`),
        payload: { source_id: s, target_id: t, edge_type: "related", relationship: "related", strength: 1, created_at: new Date().toISOString() },
      })),
    });
    // One memory per hydration tier at least: A (memory_trace's root, read from the
    // long-term tier) and Q in claude_memories, B hot, C warm, D and S short-term.
    const tierOf: Record<string, string> = { [A]: "claude_memories", [B]: "memories_hot", [C]: "memories_warm", [D]: "short_term_memory", [Q]: "claude_memories", [S]: "short_term_memory" };
    const payloads: Record<string, Record<string, unknown>> = {
      ...Object.fromEntries([A, B, C, D].map((id, i) => [id, { content: `graph-links memory ${"ABCD"[i]}`, type: "fact", project: "graph-it", created_at: new Date().toISOString() }])),
      [Q]: { content: "graph-links poisoned memory", type: "fact", project: "graph-it", quarantine_status: "quarantined" },
      [S]: { content: `graph-links token ${CREDENTIAL}`, tags: ["it", CREDENTIAL], type: "fact", project: "graph-it" },
    };
    for (const [id, payload] of Object.entries(payloads)) {
      await q("PUT", `/collections/${tierOf[id]}/points?wait=true`, { points: [{ id, vector: fakeVector(id), payload }] });
    }

    embedServer = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        if (req.method !== "POST" || req.url !== "/api/embeddings") { res.writeHead(404).end(); return; }
        let prompt: string;
        try {
          prompt = String((JSON.parse(body) as { prompt?: unknown }).prompt ?? "");
        } catch {
          res.writeHead(400).end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ embedding: fakeVector(prompt) }));
      });
    });
    await new Promise<void>((r) => embedServer!.listen(0, "127.0.0.1", () => r()));
    const addr = embedServer.address();
    const ollamaUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    envSaved = true;
    process.env.QDRANT_URL = QDRANT_URL;
    process.env.OLLAMA_URL = ollamaUrl;
    process.env.EMBED_MODEL = "nomic-embed-text";
    process.env.MEMORY_JOURNAL = "off";

    vi.resetModules();
    const idx = await import("../../../src/index.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const [c, s] = InMemoryTransport.createLinkedPair();
    await idx._connectServerForTests(s);
    client = new Client({ name: "graph-links-it", version: "0.0.0" });
    await client.connect(c);
  }, 60_000);

  afterAll(async () => {
    try {
      await client?.close();
    } finally {
      // Only restore what beforeAll saved: if it stopped earlier, the environment is untouched.
      if (envSaved) for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      if (embedServer) await new Promise<void>((r) => embedServer!.close(() => r()));
      for (const c of created) await q("DELETE", `/collections/${c}`).catch(() => {});
    }
  }, 60_000);

  it("graph_store writes one memory_links point per edge and rejects an unknown or quarantined endpoint", async () => {
    const r = await call("graph_store", {
      node_type: "Memory", node_id: A, properties: { label: "ignored" },
      edges: [
        { target_id: B, relationship: "RELATED", properties: { strength: 0.8, note: "a to b" } },
        { target_id: UNKNOWN, relationship: "related" },
        { target_id: Q, relationship: "related" },
      ],
    });
    expect(r.isError).toBe(false);
    expect(r.json.edges_created).toBe(1);
    expect(r.json.rejected).toEqual([
      { target_id: UNKNOWN, relationship: "related", reason: "target_id is not an existing memory id" },
      { target_id: Q, relationship: "related", reason: "target_id is not an existing memory id" },
    ]);
    expect(r.json.ignored).toEqual(["node_type", "properties"]);
    expect((await call("graph_store", { node_type: "Memory", node_id: B, edges: [{ target_id: C, relationship: "derived_from" }] })).json.edges_created).toBe(1);
    expect((await call("graph_store", { node_type: "Memory", node_id: C, edges: [{ target_id: D, relationship: "informed" }] })).json.edges_created).toBe(1);
    expect((await call("graph_store", { node_type: "Memory", node_id: D, edges: [{ target_id: S, relationship: "related" }] })).json.edges_created).toBe(1);
    expect(await count("memory_links")).toBe(6); // the four written here and the two through Q

    const { uuid5Id } = await import("../../../src/memgraph-link-import.js");
    const got = await q("POST", "/collections/memory_links/points", { ids: [uuid5Id(A, "related", B)], with_payload: true });
    expect(got.result[0].payload).toMatchObject({
      source_id: A, target_id: B, edge_type: "related", relationship: "related", strength: 0.8,
      created_by: "graph_store", properties: { note: "a to b" },
    });
  });

  it("graph_neighbors returns the stored link and drops the quarantined memory", async () => {
    const r = await call("graph_neighbors", { node_id: A, direction: "outgoing" });
    expect(r.json.map((n: any) => [n.node.id, n.relationship, n.direction, n.strength])).toEqual([[B, "related", "outgoing", 0.8]]);
    expect(r.json[0].node.payload.content).toBe("graph-links memory B");
    expect(r.text).not.toContain(Q);
    expect(r.text).not.toContain("poisoned");
  });

  it("graph_traverse walks A -> B -> C -> D with typed edges", async () => {
    const r = await call("graph_traverse", { start_id: A, max_depth: 3 });
    expect(r.json.nodes.map((n: any) => [n.id, n.depth])).toEqual([[A, 0], [B, 1], [C, 2], [D, 3]]);
    expect(r.json.edges).toEqual([
      { source_id: A, target_id: B, relationship: "related", strength: 0.8 },
      { source_id: B, target_id: C, relationship: "derived_from", strength: 1 },
      { source_id: C, target_id: D, relationship: "informed", strength: 1 },
    ]);
    expect(r.text).not.toContain(Q);
  });

  it("graph_path finds D from A, and A from D (links followed in either direction)", async () => {
    const r = await call("graph_path", { from_id: A, to_id: D });
    expect(r.json).toMatchObject({ found: true, length: 3, relationships: ["related", "derived_from", "informed"] });
    expect(r.json.nodes.map((n: any) => n.id)).toEqual([A, B, C, D]);
    const back = await call("graph_path", { from_id: D, to_id: A, max_depth: 3 });
    expect(back.json.nodes.map((n: any) => n.id)).toEqual([D, C, B, A]);
    expect((await call("graph_path", { from_id: A, to_id: D, max_depth: 2 })).json.found).toBe(false);
  });

  it("re-storing the same edges is idempotent: the point count does not change", async () => {
    const before = await count("memory_links");
    const r = await call("graph_store", { node_type: "Memory", node_id: B, edges: [{ target_id: C, relationship: "DERIVED_FROM" }, { target_id: C, relationship: "derived_from" }] });
    const again = await call("graph_store", { node_type: "Memory", node_id: A, edges: [{ target_id: B, relationship: "related" }] });
    expect(r.json.edges_created + again.json.edges_created).toBe(0);
    expect(r.json.edges_existing + again.json.edges_existing).toBe(3);
    expect(await count("memory_links")).toBe(before);
  });

  it("a memory quarantined after it was linked is never returned and never a step", async () => {
    const outs = [
      await call("graph_neighbors", { node_id: A }),
      await call("graph_neighbors", { node_id: D, direction: "incoming" }),
      await call("graph_traverse", { start_id: A, direction: "both", max_depth: 4 }),
      await call("graph_path", { from_id: A, to_id: D }),
      await call("graph_path", { from_id: A, to_id: Q }),
    ];
    for (const o of outs) {
      expect(o.isError).toBe(false);
      expect(o.text).not.toContain(Q);
      expect(o.text).not.toContain("poisoned");
    }
    expect(outs[3]!.json).toMatchObject({ found: true, length: 3 }); // the route through Q would be 2
    expect(outs[4]!.json.found).toBe(false);
  });

  it("a credential in a memory comes back masked from every read tool, across tiers", async () => {
    const outs = [
      await call("graph_neighbors", { node_id: D }),
      await call("graph_traverse", { start_id: A, max_depth: 4 }),
      await call("graph_path", { from_id: A, to_id: S }),
    ];
    for (const o of outs) {
      expect(o.isError).toBe(false);
      expect(o.text).toContain(S);
      expect(o.text).not.toContain(CREDENTIAL);
    }
    expect(outs[1]!.json.nodes.map((n: any) => [n.id, n.tier])).toEqual([
      [A, "long_term"], [B, "hot"], [C, "warm"], [D, "short_term"], [S, "short_term"],
    ]);
    expect(outs[2]!.json).toMatchObject({ found: true, length: 4, truncated: false });
  });

  it("memory_trace reads a link graph_store wrote", async () => {
    const r = await call("memory_trace", { memory_id: A, direction: "downstream", depth: 1 });
    expect(r.isError).toBe(false);
    const hop = r.json.chain.find((n: any) => n.id === B);
    expect(hop).toMatchObject({ id: B, depth: 1, edge_type: "related", direction: "downstream" });
  });

  it("the retired tools answer isError and write nothing", async () => {
    const before = await count("memory_links");
    expect((await call("graph_query", { query: "MATCH (n) RETURN n" })).isError).toBe(true);
    expect((await call("graph_time_travel", { as_of: "2026-01-01T00:00:00Z" })).isError).toBe(true);
    expect(await count("memory_links")).toBe(before);
  });
});
