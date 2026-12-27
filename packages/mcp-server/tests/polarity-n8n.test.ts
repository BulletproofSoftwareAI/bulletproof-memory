// memory-polarity T7: n8n workflow polarity tests (spec rev 3.6).
//
// 1. Compaction (spec 5.2 row 7; REQ-POL-009, C-POL-3, REQ-POL-018): the published workflow chooses the memories and
//    writes the text; the server derives the marks and stores it. The workflow runs from its trigger to its end over
//    memories with the payloads of tests/fixtures/polarity-boost.json and provenance-derivation.json, and the stored
//    summary is checked, also against the helpers of src/polarity.ts.
// 2. Copies between tiers (spec 5.1 n8n rows; REQ-POL-008; QA-15): tier transfer, hot rehydration, consolidation and
//    pruning have the server copy a memory that has polarity, polarity_source and gov_approval_status; the copy has all three.
//
// The server's real handler over a loopback socket; Qdrant and Ollama are fakes. No n8n.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import * as polarity from "../src/polarity.js";
import { createQdrantStub, OLLAMA_URL, QDRANT_URL, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";
import { COMPACTION, CONSOLIDATION, loadWorkflow, PRUNING, REHYDRATION, runWorkflow, serve, TRANSFER, type Bridge } from "./helpers/workflow-run.js";

type Json = Record<string, any>;
const fixture = <T>(file: string): T => JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), "utf-8")) as T;
const boost = fixture<{
  boost_cases: Array<{ name: string; payload: unknown }>;
  most_restrictive_cases: Array<{ inputs: unknown[]; expected: string | null }>;
  least_trusted_cases: Array<{ inputs: unknown[] }>;
  gov_cases: Array<{ inputs: unknown[]; expected: Json }>;
  confirmation_cases: Array<{ inputs: unknown[]; expected: Json }>;
}>("polarity-boost.json");
const derivation = fixture<{ cases: Array<{ source: string | null }> }>("provenance-derivation.json");
const LT = "claude_memories", WARM = "memories_warm", COLD = "memories_cold", HOT = "memories_hot", KEY = "test-key";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, A = id(901), OLD = new Date(Date.now() - 400 * 86_400_000).toISOString();
const POLARITY_VALUES = ["constraint", "directive", "preference"];
const has = (o: Json, k: string) => Object.prototype.hasOwnProperty.call(o, k);
let q: QdrantStub, bridge: Bridge;

beforeAll(async () => {
  vi.stubEnv("GOVERNANCE_API_KEY", KEY); vi.stubEnv("QDRANT_URL", QDRANT_URL); vi.stubEnv("OLLAMA_URL", OLLAMA_URL);
  vi.resetModules();
  bridge = await serve(await import("../src/index.js"), KEY);
});
afterAll(async () => { await bridge.close(); vi.unstubAllEnvs(); });
beforeEach(() => { q = createQdrantStub(); q.install(); });
afterEach(() => { q.restore(); });

/** What a payload that is no object counts as. */
const plain = (p: unknown): Json => (p !== null && typeof p === "object" ? (p as Json) : {});
/** The summary stored from memories with these payloads. A summary has at least 25 sources here: they are repeated, which changes none of the rules. */
async function summaryOf(payloads: unknown[]): Promise<Json> {
  q.restore(); q = createQdrantStub(); q.install();
  const list = payloads.length ? payloads.map(plain) : [{}];
  for (let i = 0; i < 60; i++) q.col(LT).set(id(i), { ...list[i % list.length], content: `fact ${i}`, type: "decision", project: "proj-t7", created_at: new Date(Date.UTC(2025, 0, 1 + i)).toISOString() });
  await runWorkflow(COMPACTION, bridge);
  const found = [...q.col(LT).values()].filter((p) => p.is_compacted === true);
  expect(found, JSON.stringify(payloads)).toHaveLength(1);
  return found[0];
}

describe("compaction: both node copies identical (finding 9)", () => {
  const wf = loadWorkflow(COMPACTION), nodeIn = (nodes: Json[], name: string) => nodes.find((n) => n.name === name)!;
  it.each([["Create Summary", "create-summary", [1250, 200]], ["Store on the Server", "store_on_server", [1250, 200]]])("%s: parameters, id, type and position", (name, nodeId) => {
    const a = nodeIn(wf.activeVersion.nodes, name), b = nodeIn(wf.nodes, name);
    expect(b).toEqual(a);
    expect(a.id).toBe(nodeId);
  });
  it("no node of the workflow stores or removes a memory itself: these three read", () => {
    for (const nodes of [wf.nodes, wf.activeVersion.nodes] as Json[][]) expect(nodes.filter((n) => /collections\//.test(JSON.stringify(n.parameters))).map((n) => n.name)).toEqual(["Get All Memories", "Check Compaction Threshold", "Team Mode Check"]);
  });
});

describe("compaction: the stored summary against the fixtures", () => {
  it("most_restrictive_cases; a polarity it has is marked as derived", async () => {
    for (const c of boost.most_restrictive_cases) {
      const p = await summaryOf(c.inputs.map((x) => ({ polarity: x })));
      expect([p.polarity, p.polarity_source], JSON.stringify(c.inputs)).toEqual(c.expected === null ? [undefined, undefined] : [c.expected, "derived"]);
    }
  });
  it("least_trusted_cases and provenance-derivation.json: a summary counts as generated whatever its sources are (finding 7)", async () => {
    for (const inputs of [...boost.least_trusted_cases.map((c) => c.inputs), ...derivation.cases.map((c) => [{ source: c.source }])]) {
      expect((await summaryOf(inputs)).provenance_status, JSON.stringify(inputs)).toBe("generated");
    }
  });
  it("gov_cases (REQ-POL-018 inheritance)", async () => {
    for (const c of boost.gov_cases) {
      const p = await summaryOf(c.inputs);
      expect(has(p, "gov_approval_status") ? { gov_approval_status: p.gov_approval_status } : {}, JSON.stringify(c.inputs)).toEqual(c.expected);
    }
  });
  it("confirmation_cases (review H2 inheritance)", async () => {
    for (const c of boost.confirmation_cases) {
      const p = await summaryOf(c.inputs);
      expect(has(p, "requires_user_confirmation") ? { requires_user_confirmation: p.requires_user_confirmation } : {}, JSON.stringify(c.inputs)).toEqual(c.expected);
    }
  });
  it("boost_cases: only an exact enum value is inherited, and a source's polarity_source is not", async () => {
    for (const c of boost.boost_cases) {
      const p = await summaryOf([c.payload]), source = plain(c.payload).polarity, inherited = typeof source === "string" && POLARITY_VALUES.includes(source);
      expect([p.polarity, p.polarity_source, p.provenance_status], c.name).toEqual([inherited ? source : undefined, inherited ? "derived" : undefined, "generated"]);
    }
  });
  it("prototype-chain keys are not treated as enum members", async () => {
    const p = await summaryOf([{ polarity: "constructor", provenance_status: "toString" }, { polarity: "__proto__", provenance_status: "user_confirmed" }, { polarity: "hasOwnProperty" }]);
    expect([has(p, "polarity"), p.provenance_status]).toEqual([false, "generated"]);
  });
  it("sources without polarity or tag: no polarity, no polarity_source, no gov field, and provenance is stamped all the same", async () => {
    for (const sources of [[{ source: "user" }, { provenance_status: "imported" }], [{}, { source: "cli" }, {}], [undefined, null, "str", { provenance_status: "user_confirmed" }]]) {
      const p = await summaryOf(sources);
      expect([has(p, "polarity"), has(p, "polarity_source"), has(p, "gov_approval_status"), p.provenance_status]).toEqual([false, false, false, "generated"]);
    }
  });
  it("equals the helpers of src/polarity.ts over every fixture input", async () => {
    const sets: unknown[][] = [...boost.most_restrictive_cases.map((c) => c.inputs.map((p) => ({ polarity: p }))), ...boost.least_trusted_cases.map((c) => c.inputs), ...boost.gov_cases.map((c) => c.inputs),
      ...boost.confirmation_cases.map((c) => c.inputs), ...boost.boost_cases.map((c) => [c.payload]), ...derivation.cases.map((c) => [{ source: c.source }])];
    for (const payloads of sets) {
      const p = await summaryOf(payloads), wanted = { ...polarity.derivedPolarityFields(payloads as any, "llm"), ...polarity.derivedGovFields(payloads as any) } as Json;
      for (const k of ["polarity", "polarity_source", "provenance_status", "requires_user_confirmation", "gov_approval_status"]) expect(p[k], `${k} ${JSON.stringify(payloads)}`).toEqual(wanted[k]);
    }
  }, 60_000);
});

describe("compaction: the stored payload", () => {
  it("constraint and pending_review sources: every field is there, beside the fields a summary always had", async () => {
    const p = await summaryOf([{ polarity: "constraint", provenance_status: "user_confirmed" }, { polarity: "directive", gov_approval_status: "pending_review", source: "user" }, { provenance_status: "imported" }]);
    expect(p).toMatchObject({ polarity: "constraint", polarity_source: "derived", provenance_status: "generated", gov_approval_status: "pending_review",
      type: "decision", project: "proj-t7", tier: "long_term", is_compacted: true, source_count: 30, source_ids: Array.from({ length: 30 }, (_, i) => id(i)), created_at: expect.any(String) });
    expect(p.content.startsWith("[COMPACTED: 30 decision memories from proj-t7]\n\n1. fact 0\n\n2. fact 1\n\n")).toBe(true);
  });
  it("H2: requires_user_confirmation is there and denies the boost; only the literal true counts", async () => {
    const p = await summaryOf([{ polarity: "constraint", provenance_status: "user_confirmed", requires_user_confirmation: true }, { polarity: "directive", provenance_status: "user_confirmed" }]);
    expect(p).toMatchObject({ polarity: "constraint", polarity_source: "derived", requires_user_confirmation: true });
    expect(polarity.polarityBoost(p)).toMatchObject({ boost: 1 });
    expect(polarity.polarityBoost({ ...p, provenance_status: "user_confirmed" })).toEqual({ boost: 1, reason: "ineligible:requires_confirmation" });
    expect(has(await summaryOf([{ polarity: "constraint", requires_user_confirmation: "true" }]), "requires_user_confirmation")).toBe(false);
  });
  it("a non-literal gov value is never forwarded", async () => {
    expect(has(await summaryOf([{ gov_approval_status: "approved" }, { gov_approval_status: "Pending_Review" }, { gov_approval_status: true }]), "gov_approval_status")).toBe(false);
  });
});

describe("copies between tiers keep polarity, polarity_source and gov_approval_status", () => {
  const FIELDS = { polarity: "constraint", polarity_source: "ollama", gov_approval_status: "pending_review" };
  it.each([
    [TRANSFER, WARM, LT, {}, "long_term"], [REHYDRATION, WARM, HOT, { access_count: 3 }, "hot"], [REHYDRATION, COLD, HOT, { access_count: 3 }, "hot"],
    [CONSOLIDATION, LT, WARM, { access_count: 5, tier: "long_term" }, "warm"], [CONSOLIDATION, LT, COLD, { access_count: 0, tier: "long_term" }, "cold"], [PRUNING, LT, COLD, { status: "superseded", tier: "long_term" }, "long_term"],
  ] as Array<[string, string, string, Json, string]>)("%s, %s to %s", async (name, from, to, more, tier) => {
    q.col(from).set(A, { content: "x", project: "p", type: "fact", created_at: OLD, ...more, ...FIELDS });
    await runWorkflow(name, bridge);
    expect(q.col(to).get(A)).toMatchObject({ ...FIELDS, tier });
  });
});
