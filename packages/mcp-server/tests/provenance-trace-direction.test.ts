// Round 10 (1.1.12): memory_provenance trace walks the same edge meanings as
// cascading_delete. A memory's downstream impacts are what was derived from it
// or what it informed:
//   derived_from (source was derived from target): target -> source
//   informed     (source informed target):         source -> target
// plus, on the first hop only, the memories it superseded or contradicted
// (supersedes / contradicts: source -> target).
//
// Hermetic: the stateful Qdrant fetch stub (tests/helpers/qdrant-erasure-stub.ts).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createQdrantStub, OLLAMA_URL, QDRANT_URL, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const P = "aaaaaaaa-2222-4ccc-8ddd-00000000a001"; // the parent (origin)
const C = "aaaaaaaa-2222-4ccc-8ddd-00000000c001"; // derived from P
const G = "aaaaaaaa-2222-4ccc-8ddd-00000000c002"; // informed by C
const L = "aaaaaaaa-2222-4ccc-8ddd-00000000d001"; // superseded by P
const L2 = "aaaaaaaa-2222-4ccc-8ddd-00000000d002"; // superseded by L
const saved: Record<string, string | undefined> = {};
let q: QdrantStub;
const cid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

beforeEach(() => {
  for (const k of ["QDRANT_URL", "OLLAMA_URL"]) saved[k] = process.env[k];
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
  q = createQdrantStub();
  q.install();
  for (const id of [P, C, G, L, L2]) q.col("claude_memories").set(id, { content: `memory ${id}` });
});
afterEach(() => {
  q.restore();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function trace(id: string) {
  const { ProvenanceManager } = await import("../src/memory-enhancements.js");
  const r = await new ProvenanceManager(q.deps()).forwardTrace(id);
  return r.downstream.map((d) => [d.memory_id, d.edge_type, d.depth]);
}

describe("R10-2: memory_provenance trace follows the documented edge meanings", () => {
  it("derived_from: the trace of the origin lists the memory derived from it", async () => {
    q.col("memory_links").set(cid(1), { source_id: C, target_id: P, edge_type: "derived_from" });
    expect(await trace(P)).toEqual([[C, "derived_from", 1]]);
  });

  it("derived_from: the trace of the derived memory does not list its origin", async () => {
    q.col("memory_links").set(cid(1), { source_id: C, target_id: P, edge_type: "derived_from" });
    expect(await trace(C)).toEqual([]);
  });

  it("caused_by (1.1.13): the trace of the cause lists the memory caused by it, and not back", async () => {
    q.col("memory_links").set(cid(1), { source_id: C, target_id: P, edge_type: "caused_by" });
    expect(await trace(P)).toEqual([[C, "caused_by", 1]]);
    expect(await trace(C)).toEqual([]);
  });

  it("informed: source -> target, and not back", async () => {
    q.col("memory_links").set(cid(1), { source_id: P, target_id: C, edge_type: "informed" });
    expect(await trace(P)).toEqual([[C, "informed", 1]]);
    expect(await trace(C)).toEqual([]);
  });

  it("a link written with relationship only (memory_organize before 1.1.11) is read the same way", async () => {
    q.col("memory_links").set(cid(1), { source_id: C, target_id: P, relationship: "derived_from" });
    expect(await trace(P)).toEqual([[C, "derived_from", 1]]);
    expect(await trace(C)).toEqual([]);
  });

  it("the walk goes on down: a memory derived from the origin, then one it informed", async () => {
    q.col("memory_links").set(cid(1), { source_id: C, target_id: P, edge_type: "derived_from" });
    q.col("memory_links").set(cid(2), { source_id: C, target_id: G, edge_type: "informed" });
    expect(await trace(P)).toEqual([[C, "derived_from", 1], [G, "informed", 2]]);
    expect(await trace(G)).toEqual([]);
  });

  it("supersedes and contradicts: the memories it overrode, on the first hop only", async () => {
    q.col("memory_links").set(cid(1), { source_id: P, target_id: L, edge_type: "supersedes" });
    q.col("memory_links").set(cid(2), { source_id: L, target_id: L2, edge_type: "supersedes" });
    q.col("memory_links").set(cid(3), { source_id: P, target_id: C, edge_type: "contradicts" });
    expect((await trace(P)).sort()).toEqual([[C, "contradicts", 1], [L, "supersedes", 1]].sort());
    expect(await trace(L2)).toEqual([]);
  });

  it("other link types are not walked", async () => {
    for (const [n, edge] of ["related", "supports", "extends", "prerequisite", "resolved_by"].entries()) {
      q.col("memory_links").set(cid(10 + n), { source_id: P, target_id: C, edge_type: edge });
      q.col("memory_links").set(cid(20 + n), { source_id: C, target_id: P, edge_type: edge });
    }
    expect(await trace(P)).toEqual([]);
  });
});
