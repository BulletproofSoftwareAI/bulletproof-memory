// Explicit erasure (memory_forget delete, data_sovereignty cascading_delete)
// must leave no copy of the memory's text behind, and must say so when it
// cannot. These tests cover what the 1.1.8 erasure missed:
// - an id spelled in upper case or without hyphens (Qdrant treats it as the
//   same point, but a payload match is exact);
// - copies written under a new id with source_memory_id (predictive preload)
//   or with no link at all (preload query hits, memory_promote, federation sync);
// - a copy of a copy whose intermediate was moved away;
// - summaries that hold the memory's text (memory_summarize, memory_organize
//   summarize and merge, compaction): rewritten without the memory's section,
//   or deleted when nothing is left or the text cannot be split;
// - erasure audit entries: id, collection, time and a sha256 of the content, no text;
// - memory_forget refuses a collection outside the memory set (audit_log);
// - the re-read, the page re-visit, copy-of-copy, 4xx reporting, success and
//   gdpr_compliant flags, per-copy audit, the final re-scan for copies that land
//   mid-erasure, and paginated memory_links / sovereignty_zones scrolls.
//
// Hermetic: a stateful Qdrant fetch stub (tests/helpers/qdrant-erasure-stub.ts).
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { callTool, createQdrantStub, MEMORY_COLLECTIONS, OLLAMA_URL, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const ENV_KEYS = [
  "QDRANT_URL", "OLLAMA_URL",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD",
  "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT",
  "STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE",
] as const;

const X = "aaaaaaaa-2222-4ccc-8ddd-eeeeeeeeeeee";
const Y = "aaaaaaaa-2222-4ccc-8ddd-0000000000f1";
const Z = "aaaaaaaa-2222-4ccc-8ddd-0000000000f2";
const KEEP = "aaaaaaaa-2222-4ccc-8ddd-999999999999";
const SECRET = "personal data to erase";
const OLD = new Date(Date.now() - 400 * 86_400_000).toISOString();
const savedEnv: Record<string, string | undefined> = {};
let q: QdrantStub;

const cid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Every point in a memory collection whose payload still holds the secret text. */
const holdingSecret = () => MEMORY_COLLECTIONS.flatMap((c) =>
  [...q.col(c)].filter(([, p]) => JSON.stringify(p).includes(SECRET)).map(([id]) => `${c}:${id}`));

beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
  q = createQdrantStub();
  q.col("claude_memories").set(KEEP, { content: "keep me", created_at: OLD, pinned: true });
  q.install();
});
afterEach(() => {
  q.restore();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const forget = (ids: string[], extra: Json = {}) =>
  callTool("memory_forget", { mode: "delete", memory_ids: ids, confirm: true, ...extra });

describe("F1a: the id's spelling does not decide what is erased", () => {
  for (const [label, spell] of [
    ["upper case", (s: string) => s.toUpperCase()],
    ["no hyphens", (s: string) => s.replace(/-/g, "")],
  ] as const) {
    it(`memory_forget with the id in ${label} erases the original_id copies`, async () => {
      q.col("claude_memories").set(X, { content: SECRET });
      q.col("memories_warm").set(cid(1), { content: SECRET, original_id: X });
      const r = await forget([spell(X)]);
      expect(r.json?.success, r.text).toBe(true);
      expect(holdingSecret()).toEqual([]);
      expect(r.json.deleted).toEqual([X]);
    });

    it(`cascading_delete with the id in ${label} erases the original_id copies`, async () => {
      q.col("claude_memories").set(X, { content: SECRET });
      q.col("memories_cold").set(cid(2), { content: SECRET, original_id: X });
      const { DataSovereignty } = await import("../src/advanced-memory.js");
      const res = await new DataSovereignty(q.deps()).cascadingDelete(spell(X), "eu");
      expect(holdingSecret()).toEqual([]);
      expect(res.gdpr_compliant).toBe(true);
    });
  }

  it("a copy whose original_id was stored in upper case is erased by the lower-case id", async () => {
    q.col("claude_memories").set(X, { content: SECRET });
    q.col("memories_hot").set(cid(3), { content: SECRET, original_id: X.toUpperCase() });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holdingSecret()).toEqual([]);
  });

  it("an integer point id is sent to Qdrant as a number", async () => {
    q.col("claude_memories").set("42", { content: SECRET });
    q.col("memories_warm").set(cid(4), { content: SECRET, original_id: 42 });
    const r = await forget(["42"]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holdingSecret()).toEqual([]);
  });
});

describe("F1b: every path that copies a memory under a new id links the copy, and erasure finds it", () => {
  it("predictive preload copies (pattern memories and query hits) are erased", async () => {
    q.col("claude_memories").set(X, { content: SECRET });
    q.col("predictive_patterns").set(cid(900), {
      id: cid(900), strength: 0.9, likely_needed_memories: [X], memory_queries: ["q"],
    });
    q.searchHits.predictive_patterns = [cid(900)];
    q.searchHits.claude_memories = [X];
    const { PredictivePreloader } = await import("../src/advanced-memory.js");
    const pre = await new PredictivePreloader(q.deps()).preloadForSession("ctx");
    expect(pre.working_memory_ids.length).toBeGreaterThanOrEqual(1);
    const copies = [...q.col("working_memory").values()];
    expect(copies.every((p) => p.original_id === X), JSON.stringify(copies)).toBe(true);
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holdingSecret()).toEqual([]);
  });

  it("a legacy preload copy that carries only source_memory_id is erased", async () => {
    q.col("claude_memories").set(X, { content: SECRET });
    q.col("working_memory").set(cid(5), { content: SECRET, source_memory_id: X });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holdingSecret()).toEqual([]);
  });

  it("memory_promote links the promoted copy to the source id", async () => {
    q.col("short_term_memory").set(X, { content: SECRET, type: "fact" });
    const p = await callTool("memory_promote", { memory_id: X, from_tier: "short_term", to_tier: "long_term", type: "fact" });
    expect(p.json?.success, p.text).toBe(true);
    expect(q.col("claude_memories").get(p.json.new_id)?.original_id).toBe(X);
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holdingSecret()).toEqual([]);
  });

  it("federation sync links the copy it writes under a new id", async () => {
    q.col("claude_memories").set(X, { content: SECRET, federation_scope: "public", jurisdiction: "global" });
    q.col("federation_registry").set(cid(800), {
      type: "federation_instance", federation_id: cid(800), jurisdiction: "us", instance_name: "local",
    });
    q.col("federation_registry").set(cid(801), {
      type: "federation_instance", federation_id: cid(801), jurisdiction: "us", instance_name: "peer",
    });
    const { FederationManager } = await import("../src/advanced-memory.js");
    const res = await new FederationManager(q.deps()).syncCollections(cid(801), "public");
    expect(res.memories_sent).toBe(1);
    const copy = [...q.col("claude_memories")].find(([id]) => id !== X && id !== KEEP);
    expect(copy?.[1].original_id).toBe(X);
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holdingSecret()).toEqual([]);
  });

  it("a copy of a copy is erased after the intermediate copy was moved away", async () => {
    const { HippocampalConsolidation } = await import("../src/frontier-capabilities.js");
    const deps = q.deps();
    q.col("claude_memories").set(X, { content: SECRET, created_at: OLD });
    await new HippocampalConsolidation(deps).tierTransfer(X, "long_term", "warm", "test");
    const [w1] = [...q.col("memories_warm")].find(([, p]) => p.original_id === X)!;
    await new HippocampalConsolidation(deps).tierTransfer(w1, "warm", "hot", "test");
    expect(q.col("memories_warm").has(w1)).toBe(false);
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holdingSecret()).toEqual([]);
  });
});

describe("F1c: summaries built from an erased memory lose its section, or go when nothing is left", () => {
  it("memory_summarize: the summary is rewritten without the erased memory's section", async () => {
    q.col("claude_memories").set(X, { content: SECRET });
    q.col("claude_memories").set(Y, { content: "keep this one" });
    const s = await callTool("memory_summarize", { memory_ids: [X, Y], tier: "long_term" });
    expect(s.json?.success, s.text).toBe(true);
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holdingSecret()).toEqual([]);
    const summary = q.col("claude_memories").get(s.json.summary_id)!;
    expect(summary.content).toBe("[SUMMARIZED from 1 memories]\n\n[1] keep this one");
    expect(summary.summarized_from).toEqual([Y]);
    expect(q.col("claude_memories").get(Y)?.content).toBe("keep this one");
    expect(r.json.summaries_rewritten?.[X]).toEqual([{ collection: "long_term", id: s.json.summary_id }]);
  });

  it("memory_summarize: a summary of only the erased memory is deleted", async () => {
    q.col("claude_memories").set(X, { content: SECRET });
    const s = await callTool("memory_summarize", { memory_ids: [X], tier: "long_term" });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("claude_memories").has(s.json.summary_id)).toBe(false);
    expect(r.json.summaries_deleted?.[X]?.[0]).toMatchObject({ id: s.json.summary_id, reason: expect.stringMatching(/nothing left/) });
  });

  it("a summary of a summary is rewritten through the chain", async () => {
    q.col("claude_memories").set(X, { content: SECRET });
    q.col("claude_memories").set(Y, { content: "keep y" });
    q.col("claude_memories").set(Z, { content: "keep z" });
    const s1 = await callTool("memory_summarize", { memory_ids: [X, Y], tier: "long_term" });
    const s2 = await callTool("memory_summarize", { memory_ids: [s1.json.summary_id, Z], tier: "long_term" });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holdingSecret()).toEqual([]);
    expect(q.col("claude_memories").get(s2.json.summary_id)?.content)
      .toBe("[SUMMARIZED from 2 memories]\n\n[1] [SUMMARIZED from 1 memories]\n\n[1] keep y\n\n---\n\n[2] keep z");
  });

  it("a summary held in two tiers under one id, and a summary of it, are rewritten (not deleted)", async () => {
    q.col("claude_memories").set(X, { content: SECRET });
    q.col("claude_memories").set(Y, { content: "keep y" });
    q.col("claude_memories").set(Z, { content: "keep z" });
    const s1 = await callTool("memory_summarize", { memory_ids: [X, Y], tier: "long_term" });
    q.col("memories_hot").set(s1.json.summary_id, structuredClone(q.col("claude_memories").get(s1.json.summary_id)!));
    const s2 = await callTool("memory_summarize", { memory_ids: [s1.json.summary_id, Z], tier: "long_term" });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holdingSecret()).toEqual([]);
    expect(q.col("memories_hot").get(s1.json.summary_id)?.summarized_from).toEqual([Y]);
    expect(q.col("claude_memories").get(s2.json.summary_id)?.content)
      .toBe("[SUMMARIZED from 2 memories]\n\n[1] [SUMMARIZED from 1 memories]\n\n[1] keep y\n\n---\n\n[2] keep z");
  });

  it("memory_organize summarize: the cluster summary is rewritten without the erased member", async () => {
    q.col("claude_memories").set(X, { content: SECRET });
    q.col("claude_memories").set(Y, { content: "member y" });
    q.col("claude_memories").set(Z, { content: "member z" });
    q.searchHits.claude_memories = [X, Y, Z];
    const s = await callTool("memory_organize", { operation: "cluster", query: "c", action: "summarize", min_cluster_size: 3 });
    expect(s.json?.success, s.text).toBe(true);
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holdingSecret()).toEqual([]);
    const summary = q.col("claude_memories").get(s.json.summary_id)!;
    expect(summary.content).toBe("[CLUSTER SUMMARY - 2 memories]\n\n1. member y\n\n2. member z");
    expect(summary.member_ids).toEqual([Y, Z]);
  });

  it("memory_organize merge: the merged memory is rewritten without the erased source", async () => {
    q.col("claude_memories").set(X, { content: SECRET });
    q.col("claude_memories").set(Y, { content: "merged y" });
    q.searchHits.claude_memories = [X, Y, KEEP];
    q.col("claude_memories").get(KEEP)!.pinned = true;
    const m = await callTool("memory_organize", { operation: "cluster", query: "c", action: "merge", min_cluster_size: 3 });
    expect(m.json?.memories_merged, m.text).toBe(2);
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holdingSecret()).toEqual([]);
    expect(q.col("claude_memories").get(m.json.merged_id)?.content).toBe("merged y");
    expect(q.col("claude_memories").get(m.json.merged_id)?.source_ids).toEqual([Y]);
  });

  it("a compacted (LLM) summary that names the memory cannot be split and is deleted, and the answer says so", async () => {
    q.col("claude_memories").set(cid(10), { content: `compacted: ${SECRET} and more`, is_compacted: true, source_ids: [X, Y], source_count: 2 });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holdingSecret()).toEqual([]);
    expect(r.json.summaries_deleted?.[X]?.[0]).toMatchObject({ id: cid(10), reason: expect.stringMatching(/cannot be split/) });
  });

  it("a summary made before the memory was edited loses its part by its place, and keeps the other one", async () => {
    q.col("claude_memories").set(X, { content: "original text" });
    q.col("claude_memories").set(Y, { content: "keep y" });
    const s = await callTool("memory_summarize", { memory_ids: [X, Y], tier: "long_term" });
    q.col("claude_memories").set(X, { content: SECRET }); // edited after the summary was made
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    const left = JSON.stringify(q.col("claude_memories").get(s.json.summary_id));
    expect(left).toContain("keep y");
    expect(left).not.toContain("original text");
    expect(left).not.toContain(SECRET);
  });

  it("a rewrite that cannot be re-embedded is an error, not a success", async () => {
    q.col("claude_memories").set(X, { content: SECRET });
    q.col("claude_memories").set(Y, { content: "keep y" });
    const s = await callTool("memory_summarize", { memory_ids: [X, Y], tier: "long_term" });
    q.embedDown = true;
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(false);
    expect(r.json.errors.map((e: Json) => e.id)).toContain(s.json.summary_id);
  });

  it("cascading_delete rewrites summaries too", async () => {
    q.col("claude_memories").set(X, { content: SECRET });
    q.col("claude_memories").set(Y, { content: "keep y" });
    const s = await callTool("memory_summarize", { memory_ids: [X, Y], tier: "long_term" });
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const res = await new DataSovereignty(q.deps()).cascadingDelete(X, "eu");
    expect(res.gdpr_compliant).toBe(true);
    expect(holdingSecret()).toEqual([]);
    expect(q.col("claude_memories").get(s.json.summary_id)?.summarized_from).toEqual([Y]);
  });
});

describe("erasure audit entries keep id, collection, time and a sha256 of the content, no text", () => {
  it("memory_forget audits every erased point without its text", async () => {
    q.col("claude_memories").set(X, { content: SECRET });
    q.col("memories_warm").set(cid(1), { content: SECRET, original_id: X });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    const audits = [...q.col("audit_log").values()].filter((a) => a.action === "forget");
    expect(audits.map((a) => a.details.memory_id).sort()).toEqual([cid(1), X].sort());
    for (const a of audits) {
      expect(JSON.stringify(a)).not.toContain(SECRET);
      expect(JSON.stringify(a)).not.toContain("personal");
      expect(a.details.content_sha256).toBe(sha(SECRET));
      expect(a.details).not.toHaveProperty("content_preview");
      expect(typeof a.timestamp).toBe("string");
      expect(a.details.collection).toMatch(/long_term|warm/);
    }
  });
});

describe("F2: memory_forget erases only from the memory collections", () => {
  for (const coll of ["audit_log", "memory_links", "not_a_collection"]) {
    it(`collection "${coll}" is refused and nothing is deleted`, async () => {
      q.col(coll).set(X, { action: "store", details: {} });
      const r = await forget([X], { collection: coll });
      expect(r.isError || r.json?.success === false, r.text).toBe(true);
      expect(r.text).toMatch(/not a memory collection/);
      expect(q.col(coll).has(X)).toBe(true);
    });
  }

  it("cascading_delete with collection \"audit_log\" is refused and the entry stays", async () => {
    q.col("audit_log").set(X, { action: "store", details: {} });
    q.col("claude_memories").set(X, { content: "x" });
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    await expect(new DataSovereignty(q.deps()).cascadingDelete(X, "eu", "audit_log")).rejects.toThrow(/not a memory collection/);
    expect(q.col("audit_log").has(X)).toBe(true);
    expect(q.col("claude_memories").has(X)).toBe(true);
  });

  it("a memory collection label is accepted and limits the erasure", async () => {
    q.col("claude_memories").set(X, { content: SECRET });
    q.col("memories_warm").set(X, { content: SECRET });
    const r = await forget([X], { collection: "warm" });
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("memories_warm").has(X)).toBe(false);
    expect(q.col("claude_memories").has(X)).toBe(true);
  });
});

describe("F3: the erasure checks themselves", () => {
  it("a delete Qdrant accepted but that did not stick is reported, and forget is not a success", async () => {
    q.col("claude_memories").set(X, { content: SECRET });
    q.sticky.add("claude_memories");
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(false);
    expect(r.json.still_present[X]).toContain("long_term");
  });

  it("cascading_delete is not gdpr_compliant when a copy is still readable", async () => {
    q.col("claude_memories").set(X, { content: SECRET });
    q.col("memories_hot").set(X, { content: SECRET });
    q.sticky.add("memories_hot");
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const res = await new DataSovereignty(q.deps()).cascadingDelete(X, "eu");
    expect(res.gdpr_compliant).toBe(false);
    expect(res.still_present.map((p: Json) => p.collection)).toContain("memories_hot");
  });

  it("more copies than the scroll pages and re-scan passes can see at once are all erased", { timeout: 120_000 }, async () => {
    // 1100 > 256 (one page) + 3 x 256 (the final re-scan passes): only the page re-visit reaches them all.
    q.col("claude_memories").set(X, { content: SECRET });
    for (let i = 1; i <= 1100; i++) q.col("memories_warm").set(cid(i), { content: SECRET, original_id: X });
    const r = await forget([X]);
    expect(r.json?.success, r.text.slice(0, 300)).toBe(true);
    expect(holdingSecret()).toEqual([]);
    expect(r.json.copies_deleted[X]).toHaveLength(1100);
  });

  it("a copy of a copy is erased (transitively), deeper than the final re-scan passes", async () => {
    q.col("claude_memories").set(X, { content: SECRET });
    q.col("memories_warm").set(cid(1), { content: SECRET, original_id: X });
    q.col("memories_cold").set(cid(2), { content: SECRET, original_id: cid(1) });
    q.col("episodes").set(cid(3), { content: SECRET, original_id: cid(2) });
    for (let d = 4; d <= 8; d++) q.col("memories_hot").set(cid(d), { content: SECRET, original_id: cid(d - 1) });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holdingSecret()).toEqual([]);
  });

  it("a 400 from a collection is reported, not treated as a missing collection", async () => {
    q.col("claude_memories").set(X, { content: SECRET });
    q.badRequest.add("procedures");
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(false);
    expect(r.json.errors.map((e: Json) => e.collection)).toContain("procedures");
  });

  it("every erased copy gets its own audit entry", async () => {
    q.col("claude_memories").set(X, { content: SECRET });
    q.col("memories_warm").set(cid(1), { content: SECRET, original_id: X });
    q.col("memories_cold").set(cid(2), { content: SECRET, original_id: X });
    await forget([X]);
    const audited = [...q.col("audit_log").values()].filter((a) => a.action === "forget").map((a) => a.details.memory_id);
    expect(audited.sort()).toEqual([X, cid(1), cid(2)].sort());
  });

  it("G-R1: a copy that lands in an already-scanned collection mid-erasure is caught by the final re-scan", async () => {
    q.col("claude_memories").set(X, { content: SECRET });
    q.col("episodes").set(X, { content: SECRET });
    let raced = false;
    q.onDelete = (c) => {
      if (c === "episodes" && !raced) { raced = true; q.col("claude_memories").set(cid(77), { content: SECRET, original_id: X }); }
    };
    const r = await forget([X]);
    expect(raced).toBe(true);
    expect(r.json?.success, r.text).toBe(true);
    expect(holdingSecret()).toEqual([]);
  });

  it("G-R1: copies that keep arriving past the last re-scan pass are reported, and forget is not a success", async () => {
    q.col("claude_memories").set(X, { content: SECRET });
    let n = 0;
    q.onDelete = (c) => {
      if (c === "claude_memories" && n < 20) q.col("claude_memories").set(cid(600 + ++n), { content: SECRET, original_id: X });
    };
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(false);
    expect(Object.keys(r.json.still_present ?? {})).toEqual([X]);
  });

  it("G-R5: cascading_delete pages through memory_links and sovereignty_zones", async () => {
    const D = "aaaaaaaa-2222-4ccc-8ddd-00000000dddd";
    q.col("claude_memories").set(X, { content: SECRET });
    q.col("claude_memories").set(D, { content: `derived ${SECRET}` });
    for (let i = 1; i <= 150; i++) q.col("memory_links").set(cid(1000 + i), { source_id: X, target_id: cid(5000 + i), edge_type: "related" });
    q.col("memory_links").set(cid(1999), { source_id: D, target_id: X, edge_type: "derived_from" }); // D was derived from X
    for (let i = 1; i <= 150; i++) q.col("sovereignty_zones").set(cid(3000 + i), { memory_id: X, jurisdiction: "eu" });
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const res = await new DataSovereignty(q.deps()).cascadingDelete(X, "eu");
    expect(res.flagged_descendants).toEqual([D]);
    expect(holdingSecret()).toEqual([]);
    expect(q.col("sovereignty_zones").size).toBe(0);
  });
});
