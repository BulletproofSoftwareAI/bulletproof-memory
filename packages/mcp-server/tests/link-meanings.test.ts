// Round 11 (1.1.13): one meaning for every memory_links entry, in every reader.
// - cascading_delete skips only the links memory_store infers from a similarity
//   score (marked inferred_from: "similarity" from 1.1.13; before that, the
//   auto_generated link that carries `evidence`). The derived_from links
//   consolidation writes are followed again, so a consolidated memory's copies
//   and zone records go with its source. supersedes / contradicts are not
//   derivation and stay unfollowed.
// - heuristics is a memory collection: erasure reaches the heuristics
//   consolidation writes there.
// - memory_trace and memory_impact read each link in the direction it flows:
//   derived_from and caused_by from target to source, informed (and any other
//   type) from source to target.
//
// Hermetic: the stateful Qdrant fetch stub (tests/helpers/qdrant-erasure-stub.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, createQdrantStub, MEMORY_COLLECTIONS, OLLAMA_URL, QDRANT_URL, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const ENV_KEYS = [
  "QDRANT_URL", "OLLAMA_URL",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD",
  "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT",
  "STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE",
] as const;

const P = "aaaaaaaa-2222-4ccc-8ddd-00000000a001"; // origin
const C = "aaaaaaaa-2222-4ccc-8ddd-00000000c001"; // derived from P
const NEW = "aaaaaaaa-2222-4ccc-8ddd-00000000b001";
const OLD = "aaaaaaaa-2222-4ccc-8ddd-00000000b002";
const savedEnv: Record<string, string | undefined> = {};
let q: QdrantStub;

const cid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const present = (id: string) => MEMORY_COLLECTIONS.some((c) => q.col(c).has(id));
const links = () => [...q.col("memory_links").values()];

beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
  q = createQdrantStub();
  q.install();
});
afterEach(() => {
  q.restore();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

async function cascade(id: string) {
  const { DataSovereignty } = await import("../src/advanced-memory.js");
  return new DataSovereignty(q.deps()).cascadingDelete(id, "eu");
}

/** Run the real consolidation writer over one episode with canned model answers. */
async function consolidate(episodeId: string) {
  const { AbstractionEngine } = await import("../src/memory-enhancements.js");
  const deps = {
    ...q.deps(),
    ollamaGenerate: async (prompt: string) => {
      if (prompt.includes("derive general principles")) {
        return JSON.stringify([{ principle: "Principle one about builds", source_indices: [0, 1] }, { principle: "Principle two about caches", source_indices: [0, 1] }]);
      }
      if (prompt.includes("derive actionable heuristics")) {
        return JSON.stringify([{ heuristic: "Heuristic: clear the cache first", source_indices: [0, 1] }]);
      }
      return JSON.stringify(["Fact one about the build", "Fact two about the cache"]);
    },
  };
  return new AbstractionEngine(deps).consolidate([{ id: episodeId, content: "episode text about the build" }]);
}

describe("R11-1: only similarity links are skipped", () => {
  it("memory_store marks the causal links it infers from similarity", async () => {
    q.col("claude_memories").set(OLD, { content: "an older note about the build" });
    q.searchHits.claude_memories = [OLD];
    const s = await callTool("memory_store", { content: "a plain note about the build", type: "fact" });
    expect(s.json?.success, s.text).toBe(true);
    await vi.waitFor(() => expect(links().length).toBe(1), { timeout: 5000 });
    expect(links()[0]).toMatchObject({ source_id: s.json.id, target_id: OLD, edge_type: "informed", auto_generated: true, inferred_from: "similarity" });
  });

  it("a link with the similarity marker is not followed, even without auto_generated or evidence", async () => {
    q.col("claude_memories").set(NEW, { content: "new" });
    q.col("claude_memories").set(OLD, { content: "old" });
    q.col("memory_links").set(cid(1), { source_id: NEW, target_id: OLD, edge_type: "informed", inferred_from: "similarity" });
    const res = await cascade(NEW);
    expect(res.flagged_descendants).toEqual([]);
    expect(present(OLD)).toBe(true);
  });

  it("a similarity link stored before 1.1.13 (auto_generated, evidence, no marker) is not followed", async () => {
    q.col("claude_memories").set(NEW, { content: "new" });
    q.col("claude_memories").set(OLD, { content: "old" });
    q.col("memory_links").set(cid(1), {
      source_id: NEW, target_id: OLD, edge_type: "informed", relationship: "informed",
      confidence: 0.91, strength: 0.91, timestamp: "2026-10-01T00:00:00.000Z", evidence: "0123456789abcdef", auto_generated: true,
    });
    const res = await cascade(NEW);
    expect(res.flagged_descendants).toEqual([]);
    expect(present(OLD)).toBe(true);
  });

  it("a derived_from link bulletproof-memory-memgraph-import copied from Memgraph is not followed", async () => {
    const { buildPayload } = await import("../src/memgraph-link-import.js");
    q.col("claude_memories").set(P, { content: "origin" });
    q.col("claude_memories").set(C, { content: "derived, per a Memgraph edge" });
    // exactly what the importer writes for (C)-[:DERIVED_FROM]->(P), stage-12 never copied the markers
    q.col("memory_links").set(cid(5), buildPayload({ type: "DERIVED_FROM", props: { strength: 1 } }, C, P, "2026-12-10T00:00:00.000Z"));
    const res = await cascade(P);
    expect(res.flagged_descendants).toEqual([]);
    expect(present(C)).toBe(true);
    // control: the same link written natively (no import markers) is followed
    q.col("claude_memories").set(P, { content: "origin" });
    q.col("memory_links").set(cid(5), { source_id: C, target_id: P, edge_type: "derived_from", relationship: "derived_from", strength: 1 });
    expect((await cascade(P)).flagged_descendants).toEqual([C]);
    expect(present(C)).toBe(false);
  });

  it("cascading_delete reports each imported derivation link it did not follow; a native link is followed and not reported", async () => {
    const { buildPayload } = await import("../src/memgraph-link-import.js");
    const D = "aaaaaaaa-2222-4ccc-8ddd-00000000d001"; // natively derived from P
    const X = "aaaaaaaa-2222-4ccc-8ddd-00000000d002";
    q.col("claude_memories").set(P, { content: "origin" });
    q.col("claude_memories").set(C, { content: "derived, per a Memgraph edge" });
    q.col("claude_memories").set(D, { content: "derived, per a native link" });
    q.col("claude_memories").set(X, { content: "unrelated" });
    // imported (C)-[:DERIVED_FROM]->(P): out of the root, not followed, reported
    q.col("memory_links").set(cid(5), buildPayload({ type: "DERIVED_FROM", props: {} }, C, P, "2026-12-10T00:00:00.000Z"));
    // imported (D)-[:INFORMED]->(X) carrying only inferred_from: out of a descendant, not followed, reported
    q.col("memory_links").set(cid(6), { source_id: D, target_id: X, edge_type: "informed", inferred_from: "memgraph-import" });
    // native (D)-[:derived_from]->(P): followed, not reported
    q.col("memory_links").set(cid(7), { source_id: D, target_id: P, edge_type: "derived_from", relationship: "derived_from" });
    // imported links the cascade would never reach, or not of a derivation type: not reported
    q.col("memory_links").set(cid(8), buildPayload({ type: "DERIVED_FROM", props: {} }, X, C, "2026-12-10T00:00:00.000Z"));
    q.col("memory_links").set(cid(9), buildPayload({ type: "RELATED", props: {} }, P, X, "2026-12-10T00:00:00.000Z"));
    // the tool response is this result spread into JSON (index.ts data_sovereignty)
    const r = JSON.parse(JSON.stringify(await cascade(P)));
    expect(r.still_present).toEqual([]);
    expect(r.errors).toEqual([]);
    expect(r.flagged_descendants).toEqual([D]);
    expect(r.imported_links_not_followed).toEqual([
      { link_id: cid(5), source_id: C, target_id: P, relationship: "derived_from" },
      { link_id: cid(6), source_id: D, target_id: X, relationship: "informed" },
    ]);
    expect(r.imported_links_not_followed_count).toBe(2);
    expect(present(D)).toBe(false);
    expect(present(C)).toBe(true);
    expect(present(X)).toBe(true);
  });

  it("imported_links_not_followed is capped at 100 with the full count, and empty when no imported link is involved", async () => {
    const { buildPayload } = await import("../src/memgraph-link-import.js");
    q.col("claude_memories").set(P, { content: "origin" });
    for (let i = 1; i <= 101; i++) {
      q.col("memory_links").set(cid(100 + i), buildPayload({ type: "CAUSED_BY", props: {} }, cid(1000 + i), P, "2026-12-10T00:00:00.000Z"));
    }
    const res = await cascade(P);
    expect(res.imported_links_not_followed).toHaveLength(100);
    expect(res.imported_links_not_followed_count).toBe(101);
    // control: a cascade with only native links reports none
    q.col("claude_memories").set(NEW, { content: "new" });
    q.col("memory_links").clear();
    q.col("memory_links").set(cid(1), { source_id: OLD, target_id: NEW, edge_type: "derived_from" });
    const plain = await cascade(NEW);
    expect(plain.imported_links_not_followed).toEqual([]);
    expect(plain.imported_links_not_followed_count).toBe(0);
  });

  it("a consolidation derived_from link is followed: the fact's copies and zone records go with the episode", async () => {
    const EP = "aaaaaaaa-2222-4ccc-8ddd-00000000e001";
    const FACT = "aaaaaaaa-2222-4ccc-8ddd-00000000f001";
    const COPY = "aaaaaaaa-2222-4ccc-8ddd-00000000f0c1";
    q.col("claude_memories").set(EP, { content: "episode text" });
    q.col("claude_memories").set(FACT, { content: "a fact from the episode", type: "fact", source_episode_ids: [EP] });
    q.col("memories_warm").set(COPY, { content: "a fact from the episode", original_id: FACT, original_ids: [FACT] });
    q.col("memory_links").set(cid(3), {
      source_id: FACT, target_id: EP, edge_type: "derived_from", relationship: "derived_from",
      confidence: 0.9, strength: 0.9, created_at: "2026-10-01T00:00:00.000Z", auto_generated: true,
    });
    q.col("sovereignty_zones").set(cid(4), { memory_id: FACT, jurisdiction: "eu" });
    const res = await cascade(EP);
    expect(res.flagged_descendants).toEqual([FACT]);
    expect([EP, FACT, COPY].filter(present)).toEqual([]);
    expect(q.col("sovereignty_zones").size).toBe(0);
    expect(res.gdpr_compliant).toBe(true);
  });

  it("the real consolidation writer: erasing the episode erases its facts, principles and heuristics", async () => {
    const EP = "aaaaaaaa-2222-4ccc-8ddd-00000000e002";
    q.col("claude_memories").set(EP, { content: "episode text about the build" });
    const out = await consolidate(EP);
    expect([out.facts.length, out.principles.length, out.heuristics.length]).toEqual([2, 2, 1]);
    const made = [...out.facts, ...out.principles, ...out.heuristics].map((m) => m.id);
    expect(made.every(present)).toBe(true);
    expect(q.col("heuristics").has(out.heuristics[0].id)).toBe(true);
    expect(links().every((l) => l.auto_generated === true && l.evidence === undefined)).toBe(true);
    const res = await cascade(EP);
    expect([...res.flagged_descendants].sort()).toEqual([...made].sort());
    expect(made.filter(present)).toEqual([]);
  });

  it("contradiction resolution (supersedes, contradicts) is not followed either way", async () => {
    const { ContradictionDetector } = await import("../src/memory-enhancements.js");
    q.col("claude_memories").set(NEW, { content: "the winner" });
    q.col("claude_memories").set(OLD, { content: "the loser" });
    await new ContradictionDetector(q.deps()).resolve(NEW, OLD);
    expect(links().map((l) => l.edge_type).sort()).toEqual(["contradicts", "supersedes"]);
    expect((await cascade(NEW)).flagged_descendants).toEqual([]);
    expect(present(OLD)).toBe(true);
    q.col("claude_memories").set(NEW, { content: "the winner" });
    expect((await cascade(OLD)).flagged_descendants).toEqual([]);
    expect(present(NEW)).toBe(true);
  });
});

describe("R11-2: erasure reaches the heuristics collection", () => {
  it("memory_forget of a principle deletes the heuristic built from it", async () => {
    const PR = "aaaaaaaa-2222-4ccc-8ddd-00000000a0a1";
    const H = "aaaaaaaa-2222-4ccc-8ddd-00000000a0a2";
    const KEEP_H = "aaaaaaaa-2222-4ccc-8ddd-00000000a0a3";
    q.col("claude_memories").set(PR, { content: "EXAMPLE principle", type: "principle" });
    q.col("heuristics").set(H, { content: "EXAMPLE heuristic", type: "heuristic", source_principle_ids: [PR] });
    q.col("heuristics").set(KEEP_H, { content: "unrelated", type: "heuristic", source_principle_ids: [P] });
    const r = await callTool("memory_forget", { mode: "delete", memory_ids: [PR], confirm: true });
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("heuristics").has(H)).toBe(false);
    expect(q.col("heuristics").has(KEEP_H)).toBe(true);
  });

  it("memory_forget search mode searches heuristics too, so a heuristic it can delete can be found", async () => {
    q.col("heuristics").set(P, { content: "EXAMPLE heuristic" });
    q.searchHits.heuristics = [P];
    const r = await callTool("memory_forget", { mode: "search", query: "EXAMPLE heuristic" });
    expect(r.isError, r.text).toBeFalsy();
    expect(r.text).toContain(P);
  });

  it("memory_forget erases a point held in heuristics under the id, and accepts the collection label", async () => {
    q.col("heuristics").set(P, { content: "EXAMPLE heuristic" });
    const r = await callTool("memory_forget", { mode: "delete", memory_ids: [P], confirm: true, collection: "heuristics" });
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("heuristics").has(P)).toBe(false);
  });
});

describe("R11-3: memory_trace and memory_impact read each link in the direction it flows", () => {
  for (const edge of ["derived_from", "caused_by"]) {
    it(`memory_impact of the origin lists the memory ${edge === "derived_from" ? "derived from" : "caused by"} it, and not the other way`, async () => {
      q.col("claude_memories").set(P, { content: "origin" });
      q.col("claude_memories").set(C, { content: "derived" });
      q.col("memory_links").set(cid(1), { source_id: C, target_id: P, edge_type: edge, confidence: 0.9 });
      const up = await callTool("memory_impact", { memory_id: P });
      expect(up.json?.affected_memories?.map((a: any) => [a.memory_id, a.edge_type]), up.text).toEqual([[C, edge]]);
      const down = await callTool("memory_impact", { memory_id: C });
      expect(down.json?.affected_memories, down.text).toEqual([]);
    });
  }

  it("memory_impact follows informed and other link types from source to target, and filters by type", async () => {
    q.col("claude_memories").set(P, { content: "origin" });
    q.col("claude_memories").set(C, { content: "informed" });
    q.col("claude_memories").set(NEW, { content: "supported" });
    q.col("memory_links").set(cid(1), { source_id: P, target_id: C, edge_type: "informed", confidence: 0.8 });
    q.col("memory_links").set(cid(2), { source_id: P, target_id: NEW, relationship: "supports", strength: 0.5 });
    const all = await callTool("memory_impact", { memory_id: P });
    expect(all.json?.affected_memories?.map((a: any) => [a.memory_id, a.edge_type]), all.text).toEqual([[C, "informed"], [NEW, "supports"]]);
    const only = await callTool("memory_impact", { memory_id: P, edge_types: ["informed"] });
    expect(only.json?.affected_memories?.map((a: any) => a.memory_id), only.text).toEqual([C]);
    expect((await callTool("memory_impact", { memory_id: C })).json?.affected_memories).toEqual([]);
  });

  it("memory_trace: downstream of the origin is the derived memory; upstream of the derived memory is the origin", async () => {
    const G = "aaaaaaaa-2222-4ccc-8ddd-00000000c002";
    q.col("claude_memories").set(P, { content: "origin" });
    q.col("claude_memories").set(C, { content: "derived" });
    q.col("claude_memories").set(G, { content: "informed by C" });
    q.col("memory_links").set(cid(1), { source_id: C, target_id: P, edge_type: "derived_from" });
    q.col("memory_links").set(cid(2), { source_id: C, target_id: G, edge_type: "informed" });
    const down = await callTool("memory_trace", { memory_id: P, direction: "downstream" });
    expect(down.json?.chain?.map((n: any) => [n.id, n.direction, n.edge_type]), down.text).toEqual([[P, "root", null], [C, "downstream", "derived_from"], [G, "downstream", "informed"]]);
    const up = await callTool("memory_trace", { memory_id: G, direction: "upstream" });
    expect(up.json?.chain?.map((n: any) => [n.id, n.direction, n.edge_type]), up.text).toEqual([[G, "root", null], [C, "upstream", "informed"], [P, "upstream", "derived_from"]]);
    const none = await callTool("memory_trace", { memory_id: P, direction: "upstream" });
    expect(none.json?.chain?.map((n: any) => n.id), none.text).toEqual([P]);
  });

  it("memory_trace: caused_by points downstream from the cause", async () => {
    q.col("claude_memories").set(P, { content: "cause" });
    q.col("claude_memories").set(C, { content: "effect" });
    q.col("memory_links").set(cid(1), { source_id: C, target_id: P, edge_type: "caused_by" });
    const both = await callTool("memory_trace", { memory_id: P, direction: "both" });
    expect(both.json?.chain?.map((n: any) => [n.id, n.direction]), both.text).toEqual([[P, "root"], [C, "downstream"]]);
  });
});
