// Round 8 (1.1.10): an id is stored in one canonical form, and erasure matches
// every spelling of it, whatever wrote the payload.
// - F1: every spelling Qdrant accepts for a point id (any case, no hyphens,
//   braces, urn:uuid:) is written as the lower-case hyphenated UUID (an integer
//   id stays an integer), and erasure compares ids in canonical form on the
//   client, so a payload written before 1.1.10 in another spelling is still
//   matched: summaries, copies, memory_links and sovereignty_zones.
// - F2: the erasure checks the round-7 mutants showed untested: the re-read of a
//   rewritten or deleted summary, a summary past the first page of derived
//   points, the consolidation and federation lineage, and the summary audit entry.
// - G1: a summary written while one of its sources was being erased does not
//   keep that source's text.
// - G2: earlier audit entries about an erased memory lose their text (the
//   record, its id and time stay).
//
// Hermetic: the stateful Qdrant fetch stub (tests/helpers/qdrant-erasure-stub.ts).
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, createQdrantStub, MEMORY_COLLECTIONS, OLLAMA_URL, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const ENV_KEYS = [
  "QDRANT_URL", "OLLAMA_URL",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD",
  "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT",
  "STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE",
] as const;

const X = "aaaaaaaa-2222-4ccc-8ddd-eeeeeeeeeeee"; // hex letters, so case matters
const MIXED = "Aaaaaaaa-2222-4CCC-8DDD-eEEEEEEEEEEE";
const Y = "aaaaaaaa-2222-4ccc-8ddd-0000000000f1";
const D = "aaaaaaaa-2222-4ccc-8ddd-00000000dddd";
const KEEP = "aaaaaaaa-2222-4ccc-8ddd-999999999999";
const ERASED = "EXAMPLE personal data to erase";
const savedEnv: Record<string, string | undefined> = {};
let q: QdrantStub;

const cid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const AUDIT_KEY = "k".repeat(32);
/** What a delete puts in the log in place of a text. */
const sha = (s: string) => `hmac-sha256:${createHmac("sha256", AUDIT_KEY).update(s).digest("hex")}`;
beforeEach(() => { vi.stubEnv("BPM_AUDIT_KEY", AUDIT_KEY); });
afterEach(() => { vi.unstubAllEnvs(); });
const SPELLINGS: Array<[string, string]> = [
  ["mixed case", MIXED],
  ["upper case without hyphens", X.replace(/-/g, "").toUpperCase()],
  ["braces", `{${X.toUpperCase()}}`],
  ["urn:uuid:", `urn:uuid:${X}`],
];

const holding = () => MEMORY_COLLECTIONS.flatMap((c) =>
  [...q.col(c)].filter(([, p]) => JSON.stringify(p).includes(ERASED)).map(([id]) => `${c}:${id}`));

beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
  q = createQdrantStub();
  q.col("claude_memories").set(KEEP, { content: "keep me", pinned: true });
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

describe("R8-F1: one canonical id, at write time and at erase time", () => {
  it("normalizePointId gives every spelling Qdrant accepts the lower-case hyphenated form", async () => {
    const { normalizePointId, canonicalIdValue } = await import("../src/erasure.js");
    for (const [, s] of SPELLINGS) expect(normalizePointId(s), s).toBe(X);
    expect(normalizePointId(X)).toBe(X);
    expect(normalizePointId("042")).toBe("42");
    // Spellings Qdrant refuses are not taken for the UUID.
    for (const s of [`URN:UUID:${X}`, `{${X.replace(/-/g, "")}}`, "aaaaaaaa-22224ccc-8ddd-eeeeeeeeeeee", ` ${X}`]) {
      expect(normalizePointId(s), s).not.toBe(X);
    }
    expect(canonicalIdValue(42)).toBe(42);
    expect(canonicalIdValue(MIXED)).toBe(X);
  });

  it("canonicalizeIdFields rewrites the link fields, memory_links ends and sovereignty_zones memory_id", async () => {
    const { canonicalizeIdFields } = await import("../src/erasure.js");
    expect(canonicalizeIdFields("claude_memories", { summarized_from: [MIXED, Y], original_id: `{${X}}`, original_ids: [MIXED], content: MIXED }))
      .toEqual({ summarized_from: [X, Y], original_id: X, original_ids: [X], content: MIXED });
    expect(canonicalizeIdFields("memories_warm", { source_ids: [MIXED, 7], source_episode_ids: [MIXED], member_ids: [MIXED], source_memory_id: MIXED }))
      .toEqual({ source_ids: [X, 7], source_episode_ids: [X], member_ids: [X], source_memory_id: X });
    expect(canonicalizeIdFields("memory_links", { source_id: MIXED, target_id: `urn:uuid:${Y}` })).toEqual({ source_id: X, target_id: Y });
    expect(canonicalizeIdFields("sovereignty_zones", { memory_id: MIXED })).toEqual({ memory_id: X });
    // memory_id is only an id field in sovereignty_zones.
    expect(canonicalizeIdFields("claude_memories", { memory_id: MIXED })).toEqual({ memory_id: MIXED });
  });

  for (const [label, spell] of SPELLINGS) {
    it(`memory_summarize stores summarized_from canonically when given the id with ${label}`, async () => {
      q.col("claude_memories").set(X, { content: ERASED });
      q.col("claude_memories").set(Y, { content: "keep y" });
      const s = await callTool("memory_summarize", { memory_ids: [spell, Y], tier: "long_term" });
      expect(s.json?.success, s.text).toBe(true);
      expect(q.col("claude_memories").get(s.json.summary_id)?.summarized_from).toEqual([X, Y]);
    });
  }

  it("RV7-M1: memory_summarize with a mixed-case id, then memory_forget: the summary loses the section", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("claude_memories").set(Y, { content: "keep y" });
    const s = await callTool("memory_summarize", { memory_ids: [MIXED, Y], tier: "long_term" });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holding()).toEqual([]);
    expect(q.col("claude_memories").get(s.json.summary_id)?.content).toBe("[SUMMARIZED from 1 memories]\n\n[1] keep y");
    expect(r.json.summaries_rewritten?.[X]).toEqual([{ collection: "long_term", id: s.json.summary_id }]);
  });

  it("memory_summarize stores only the ids whose text it holds", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    const s = await callTool("memory_summarize", { memory_ids: [X, cid(404)], tier: "long_term" });
    expect(q.col("claude_memories").get(s.json.summary_id)?.summarized_from).toEqual([X]);
  });

  it("memory_organize link stores source_id and target_id canonically", async () => {
    const r = await callTool("memory_organize", { operation: "link", source_id: MIXED, target_id: `{${Y}}`, relationship: "related" });
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("memory_links").get(r.json.link_id)).toMatchObject({ source_id: X, target_id: Y });
  });

  it("a summary written before 1.1.10 with a mixed-case id is rewritten", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("memories_warm").set(cid(50), {
      content: `[SUMMARIZED from 2 memories]\n\n[1] ${ERASED}\n\n---\n\n[2] keep y`, is_summary: true, summarized_from: [MIXED, Y],
    });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holding()).toEqual([]);
    expect(q.col("memories_warm").get(cid(50))?.summarized_from).toEqual([Y]);
  });

  it("a cluster summary, a compacted summary and an extracted fact naming the id in mixed case are handled", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("claude_memories").set(cid(51), { content: `[CLUSTER SUMMARY - 2 memories]\n\n1. ${ERASED}\n\n2. keep y`, is_cluster_summary: true, member_ids: [MIXED, Y] });
    q.col("claude_memories").set(cid(52), { content: `compacted ${ERASED}`, is_compacted: true, source_ids: [MIXED.replace(/-/g, "")] });
    q.col("memories_warm").set(cid(53), { content: `extracted ${ERASED}`, source_episode_ids: [MIXED] });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holding()).toEqual([]);
    expect(q.col("claude_memories").get(cid(51))?.member_ids).toEqual([Y]);
  });

  it("a copy whose original_id was stored in mixed case before 1.1.10 is erased", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("memories_hot").set(cid(3), { content: ERASED, original_id: MIXED });
    q.col("working_memory").set(cid(4), { content: ERASED, source_memory_id: `{${X}}` });
    q.col("memories_cold").set(cid(5), { content: ERASED, original_id: cid(99), original_ids: [`urn:uuid:${MIXED}`] });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holding()).toEqual([]);
  });

  for (const [label, spell] of SPELLINGS) {
    it(`RV7-S: memory_forget resolves the id given with ${label}`, async () => {
      q.col("claude_memories").set(X, { content: ERASED });
      q.col("memories_warm").set(cid(1), { content: ERASED, original_id: X });
      const r = await forget([spell]);
      expect(r.json?.success, r.text).toBe(true);
      expect(r.json.deleted).toEqual([X]);
      expect(r.json.failed).toEqual([]);
      expect(holding()).toEqual([]);
    });
  }

  for (const [label, spell] of [["upper case", X.toUpperCase()], ["no hyphens", X.replace(/-/g, "")], ...SPELLINGS] as Array<[string, string]>) {
    it(`RV7-C: cascading_delete with the id in ${label} finds the derived descendants`, async () => {
      q.col("claude_memories").set(X, { content: ERASED });
      q.col("claude_memories").set(D, { content: `derived ${ERASED}` });
      q.col("memory_links").set(cid(70), { source_id: D, target_id: X, edge_type: "derived_from" });
      const { DataSovereignty } = await import("../src/advanced-memory.js");
      const res = await new DataSovereignty(q.deps()).cascadingDelete(spell, "eu");
      expect(res.flagged_descendants).toEqual([D]);
      expect(res.gdpr_compliant).toBe(true);
      expect(holding()).toEqual([]);
    });
  }

  it("cascading_delete follows a memory_links entry and removes a zone record written in another spelling before 1.1.10", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("claude_memories").set(D, { content: `derived ${ERASED}` });
    q.col("memory_links").set(cid(71), { source_id: D.toUpperCase(), target_id: MIXED, edge_type: "derived_from" });
    q.col("sovereignty_zones").set(cid(72), { memory_id: MIXED, jurisdiction: "eu" });
    q.col("sovereignty_zones").set(cid(73), { memory_id: D.replace(/-/g, ""), jurisdiction: "eu" });
    q.col("sovereignty_zones").set(cid(74), { memory_id: KEEP, jurisdiction: "eu" });
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const res = await new DataSovereignty(q.deps()).cascadingDelete(X, "eu");
    expect(res.flagged_descendants).toEqual([D]);
    expect(holding()).toEqual([]);
    expect([...q.col("sovereignty_zones").keys()]).toEqual([cid(74)]);
  });
});

describe("R8-F2: the erasure checks themselves", () => {
  it("O4: a summary rewrite Qdrant accepted but that did not stick is reported", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("memories_warm").set(cid(60), {
      content: `[SUMMARIZED from 2 memories]\n\n[1] ${ERASED}\n\n---\n\n[2] keep y`, is_summary: true, summarized_from: [X, Y],
    });
    q.stickyWrites.add("memories_warm");
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(false);
    expect(r.json.still_present?.[X]).toContain(`warm:${cid(60)}`);
  });

  it("O5: a summary delete Qdrant accepted but that did not stick is reported", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("memories_warm").set(cid(61), { content: `[SUMMARIZED from 1 memories]\n\n[1] ${ERASED}`, is_summary: true, summarized_from: [X] });
    q.sticky.add("memories_warm");
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(false);
    expect(r.json.still_present?.[X]).toEqual([`warm:${cid(61)}`]);
  });

  it("O6/O7: a summary past the first page of derived points is found", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    // 300 derived points of other memories sort before the summary that names X.
    for (let i = 1; i <= 300; i++) {
      q.col("claude_memories").set(cid(1000 + i), { content: `[SUMMARIZED from 1 memories]\n\n[1] other ${i}`, is_summary: true, summarized_from: [cid(5000 + i)] });
    }
    q.col("claude_memories").set("ffffffff-0000-4000-8000-000000000001", {
      content: `[SUMMARIZED from 2 memories]\n\n[1] ${ERASED}\n\n---\n\n[2] keep y`, is_summary: true, summarized_from: [X, Y],
    });
    const r = await forget([X]);
    expect(r.json?.success, r.text.slice(0, 300)).toBe(true);
    expect(holding()).toEqual([]);
  });

  it("O10: an item extracted by consolidation names its episodes, and erasing an episode deletes it", async () => {
    const E = "aaaaaaaa-2222-4ccc-8ddd-0000000000e1";
    q.col("episodes").set(E, { content: ERASED, created_at: new Date().toISOString() });
    const deps = { ...q.deps(), ollamaGenerate: async () => JSON.stringify({ facts: [`fact from ${ERASED}`], patterns: [], decisions: [] }) };
    const { HippocampalConsolidation } = await import("../src/frontier-capabilities.js");
    await new HippocampalConsolidation(deps).runConsolidationCycle();
    const extracted = [...q.col("memories_warm").values()].filter((p) => p.source === "consolidation_extraction");
    expect(extracted).toHaveLength(1);
    expect(extracted[0].source_episode_ids).toEqual([E]);
    const r = await forget([E]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holding()).toEqual([]);
  });

  it("O13: a federation sync leaves another point as it is, and erasing the source leaves it too", async () => {
    const OTHER = "aaaaaaaa-2222-4ccc-8ddd-0000000000b1";
    const now = new Date().toISOString();
    q.col("claude_memories").set(X, { content: ERASED, federation_scope: "public", jurisdiction: "global", created_at: now });
    q.col("claude_memories").set(OTHER, { content: "older text", created_at: "2020-01-01T00:00:00.000Z" });
    q.searchHits.claude_memories = [OTHER];
    q.searchScore = 0.99; // over the 0.95 "same memory" threshold
    q.col("federation_registry").set(cid(800), { type: "federation_instance", federation_id: cid(800), jurisdiction: "us", instance_name: "local" });
    q.col("federation_registry").set(cid(801), { type: "federation_instance", federation_id: cid(801), jurisdiction: "us", instance_name: "peer" });
    const { FederationManager } = await import("../src/advanced-memory.js");
    const res = await new FederationManager(q.deps()).syncCollections(cid(801), "public");
    const other = { content: "older text", created_at: "2020-01-01T00:00:00.000Z" };
    expect([res.conflicts_resolved, q.col("claude_memories").get(OTHER)]).toEqual([0, other]);
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holding()).toEqual([]);
    expect(q.col("claude_memories").get(OTHER)).toEqual(other);
  });

  it("O11: a summary's erasure audit entry holds a digest, never a preview", async () => {
    const before = `[SUMMARIZED from 2 memories]\n\n[1] ${ERASED}\n\n---\n\n[2] keep y`;
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("claude_memories").set(cid(62), { content: before, is_summary: true, summarized_from: [X, Y] });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    const entry = [...q.col("audit_log").values()].find((a) => a.action === "forget" && a.details.memory_id === cid(62));
    expect(entry?.details).toMatchObject({ summary: "rewritten", content_sha256: expect.stringMatching(/^hmac-sha256:[0-9a-f]{64}$/), original_id: X });
    expect(entry?.details).not.toHaveProperty("content_preview");
    expect(JSON.stringify(entry)).not.toContain("EXAMPLE");
  });
});

describe("R8-G1: a summary written while a source is erased does not keep its text", () => {
  it("the source erased while the summary was embedded is left out of the stored summary", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("claude_memories").set(Y, { content: "keep y" });
    let raced = false;
    // The first embedding call is the summary's: the erasure lands while it runs.
    q.onEmbed = () => {
      if (raced) return;
      raced = true;
      for (const c of MEMORY_COLLECTIONS) q.col(c).delete(X);
    };
    const s = await callTool("memory_summarize", { memory_ids: [X, Y], tier: "long_term" });
    expect(raced).toBe(true);
    expect(s.json?.success, s.text).toBe(true);
    expect(holding()).toEqual([]);
    expect(q.col("claude_memories").get(s.json.summary_id)).toMatchObject({ content: "[SUMMARIZED from 1 memories]\n\n[1] keep y", summarized_from: [Y] });
    expect(s.json.source_count).toBe(1);
  });

  it("a summary whose every source was erased meanwhile is not kept", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.onEmbed = () => { q.col("claude_memories").delete(X); };
    const s = await callTool("memory_summarize", { memory_ids: [X], tier: "long_term" });
    expect(s.isError, s.text).toBe(true);
    expect(holding()).toEqual([]);
  });
});

describe("R8-G2: earlier audit entries about an erased memory lose their text", () => {
  it("store and dashboard edit entries keep the record without the preview or the changed text", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("claude_memories").set(cid(63), { content: `[SUMMARIZED from 2 memories]\n\n[1] ${ERASED}\n\n---\n\n[2] keep y`, is_summary: true, summarized_from: [X, Y] });
    q.col("audit_log").set(cid(900), { action: "store", timestamp: "2026-01-01T00:00:00.000Z", details: { memory_id: X, content_preview: ERASED.slice(0, 80), type: "fact" } });
    q.col("audit_log").set(cid(901), {
      action: "dashboard_edit", timestamp: "2026-01-02T00:00:00.000Z",
      details: { memory_id: MIXED, collection: "claude_memories", content_preview: ERASED, changes: { content: { from: ERASED, to: `${ERASED}!` }, importance: { from: 1, to: 2 } } },
    });
    q.col("audit_log").set(cid(902), { action: "store", timestamp: "2026-01-03T00:00:00.000Z", details: { memory_id: cid(63), content_preview: "[SUMMARIZED from 2 memories] EXAMPLE personal" } });
    q.col("audit_log").set(cid(903), { action: "store", details: { memory_id: KEEP, content_preview: "keep me" } });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(r.json.audit_entries_stripped).toBe(3);
    const log = q.col("audit_log");
    for (const id of [cid(900), cid(901), cid(902)]) {
      expect(JSON.stringify(log.get(id)), id).not.toContain("EXAMPLE");
      expect(log.get(id)?.details).not.toHaveProperty("content_preview");
      expect(log.get(id)?.text_erased_at).toEqual(expect.any(String));
    }
    expect(log.get(cid(900))).toMatchObject({ action: "store", timestamp: "2026-01-01T00:00:00.000Z", details: { memory_id: X, type: "fact", content_preview_sha256: sha(ERASED.slice(0, 80)) } });
    expect(log.get(cid(901))?.details.changes).toEqual({
      content: { from_sha256: sha(ERASED), to_sha256: sha(`${ERASED}!`) },
      importance: { from_sha256: sha("1"), to_sha256: sha("2") },
    });
    expect(log.get(cid(903))?.details.content_preview).toBe("keep me");
  });
});

describe("R8: the rest of the write-time and audit paths", () => {
  it("a rewritten summary stores the ids it keeps in canonical form", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("claude_memories").set(cid(64), {
      content: `[SUMMARIZED from 2 memories]\n\n[1] ${ERASED}\n\n---\n\n[2] keep y`, is_summary: true, summarized_from: [X, Y.toUpperCase()],
    });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("claude_memories").get(cid(64))?.summarized_from).toEqual([Y]);
  });

  it("cascading_delete strips the text from earlier audit entries too", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("audit_log").set(cid(910), { action: "store", details: { memory_id: MIXED, content_preview: ERASED } });
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const res = await new DataSovereignty(q.deps()).cascadingDelete(X, "eu");
    expect(res.gdpr_compliant).toBe(true);
    expect(res.audit_entries_stripped).toBe(1);
    expect(JSON.stringify(q.col("audit_log").get(cid(910)))).not.toContain("EXAMPLE");
  });

  it("an audit entry that cannot be written without the text is reported, and the forget is not a success", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("audit_log").set(cid(911), { action: "store", details: { memory_id: X, content_preview: ERASED } });
    q.failingWrites.add("audit_log");
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(false);
    expect(r.json.errors.map((e: Json) => e.id)).toContain(cid(911));
    // From the refused write itself, not only from the read-back.
    expect(r.json.errors.find((e: Json) => e.id === cid(911)).error).toMatch(/^Qdrant error: 500/);
    expect(r.json.audit_entries_stripped).toBe(0);
  });
});

describe("R8: an id Qdrant cannot parse is never reported as erased or not found", () => {
  for (const bad of [` ${X} `, `URN:UUID:${X}`, "aaaaaaaa-22224ccc-8ddd-eeeeeeeeeeee"]) {
    it(`memory_forget([${JSON.stringify(bad)}]) is not a success and names the id as invalid`, async () => {
      q.col("claude_memories").set(X, { content: ERASED });
      const r = await forget([bad]);
      expect(r.json?.success, r.text).toBe(false);
      expect(r.json.invalid).toEqual([bad]);
      expect(r.json.failed).toEqual([]);
    });
  }

  it("cascading_delete refuses an id Qdrant cannot parse", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    await expect(new DataSovereignty(q.deps()).cascadingDelete(` ${X} `, "eu")).rejects.toThrow(/not a valid point id/);
  });
});
