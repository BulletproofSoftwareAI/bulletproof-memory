// What is written after a pause looks for the delete note afterwards: the audit log and the recall trace.
// Hermetic: tests/helpers/qdrant-erasure-stub.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noteEntry, noteId } from "../src/deletion-note.js";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [A, B, N] = [901, 902, 903].map(id);
const LT = "claude_memories", LOG = "audit_log", T = "2026-12-01T00:00:00.000Z";
const TA = "the greenhouse key hangs behind the blue door", TB = "the harbour gate is shut at nine";
const base = { project: "p", type: "fact", created_at: T };
let q: QdrantStub, step: (() => Promise<void>) | null = null;
// Many deletes in one test: more than the usual limit when the whole suite runs beside it.
vi.setConfig({ testTimeout: 60_000 });
beforeEach(() => {
  for (const k of ["USER", "DB", "PASSWORD", "HOST", "PORT"]) vi.stubEnv(`CLAUDE_MEMORY_PG_${k}`, undefined);
  vi.stubEnv("QDRANT_URL", QDRANT_URL);
  vi.stubEnv("OLLAMA_URL", OLLAMA_URL);
  vi.stubEnv("RERANK_ENABLED", "false");
  vi.stubEnv("CLAUDE_PROJECT", "p");
  vi.spyOn(console, "error").mockImplementation(() => {});
  q = createQdrantStub();
  q.install();
  const inner = globalThis.fetch;
  globalThis.fetch = (async (u: any, i?: any) => { await step?.(); return inner(u, i); }) as typeof fetch;
});
afterEach(() => { step = null; q.restore(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
const forget = async (x: string) => (await callTool("memory_forget", { mode: "delete", memory_ids: [x], confirm: true })).json;
const log = () => JSON.stringify([...q.col(LOG)]);
const fill = () => {
  for (const m of Object.values(q.store)) m.clear();
  q.missing.add("open_deletes");
  q.col(LT).set(A, { ...base, content: TA }).set(B, { ...base, content: TB });
  q.searchHits[LT] = [A, B];
};
const still = async () => { for (let n = 0; n < 20; n++) await new Promise((r) => setImmediate(r)); };

/** `run`, with a complete delete of `x` right before its request `n`; null when it has fewer. */
async function overtaken<R>(n: number, x: string, run: () => Promise<R>): Promise<{ r: R; said: Json } | null> {
  let seen = 0, other: Promise<Json> | null = null;
  step = async () => {
    if (other || ++seen !== n) return;
    other = Promise.resolve().then(() => forget(x));
    await other;
  };
  const r = await run();
  const said = await (other as Promise<Json> | null); // not every request is waited for
  await still();
  step = null;
  return said && { r, said };
}

const WRITERS: Record<string, () => Promise<{ text: string }>> = {
  "a verification with notes": () => callTool("memory_verify", { memory_id: A, notes: `checked: ${TA}` }),
  "a boost with a reason": () => callTool("memory_boost", { memory_id: A, boost_reason: `because ${TA}` }),
  "a recall that asks with the text": () => callTool("memory_recall", { query: TA, project: "p" }),
};
describe("a delete that runs completely while a tool is at work", () => {
  for (const [name, write] of Object.entries(WRITERS)) it(`leaves no text in the log: ${name}`, async () => {
    const bad: string[] = [];
    let runs = 0;
    for (let n = 1; n < 80; n++) {
      fill();
      const at = await overtaken(n, A, write);
      if (!at) break;
      if (name.startsWith("a recall") && !at.r.text.includes(TA)) continue; // it came after the delete: its question is the user's own
      runs++;
      if (at.said.success === true && log().includes(TA)) bad.push(`request ${n}`);
    }
    expect(runs).toBeGreaterThan(3);
    expect(bad).toEqual([]);
  });

  it("the log keeps a typed reason while nothing is deleted, and says nothing of having looked", async () => {
    fill();
    const { logAudit } = await import("../src/index.js");
    await logAudit("quarantine_reject", { memory_id: A, reason: `it says ${TA}` });
    const [entry] = [...q.col(LOG).values()].filter((p) => p.action === "quarantine_reject");
    expect(entry).toMatchObject({ details: { memory_id: A, reason: `it says ${TA}` } });
    expect(entry).not.toHaveProperty("unsettled_ids");
  });
});

describe("an entry about memories it does not name", () => {
  it("loses its text when one of them was deleted while it was written", async () => {
    const { logAudit } = await import("../src/index.js");
    fill();
    let gone = false;
    q.onEmbed = () => { if (gone) return; gone = true; q.col(LT).delete(A); q.col(LOG).set(noteId(A), noteEntry(A, [A], new Date().toISOString(), new Date().toISOString())); };
    await logAudit("rollback_retire", { reason: TA, count: 1 }, "internal", "p", [{ id: A, payload: { ...base, content: TA } }, { id: B, payload: { ...base, content: TB } }]);
    const [entry] = [...q.col(LOG).values()].filter((p) => p.action === "rollback_retire");
    expect(entry).toMatchObject({ details: { count: 1, reason_sha256: expect.any(String) } });
    expect(log()).not.toContain(TA);
  });
});

describe("a writer that ends before it has looked", () => {
  it("its entry is looked at when the server starts and every hour", async () => {
    const { _tidyHeldForTests: tidy } = await import("../src/index.js");
    fill();
    q.col(LT).delete(A);
    q.col(LOG).set(noteId(A), noteEntry(A, [A], "2026-12-02T00:00:00.000Z", "2026-12-02T00:00:01.000Z"));
    q.col(LOG).set(id(1), { action: "dashboard_edit", timestamp: T, unsettled_ids: [A], details: { memory_id: A, content_preview: TA } });
    q.col(LOG).set(id(2), { action: "recall", timestamp: T, unsettled_ids: [B, A], details: { query: TA } });
    q.col(LOG).set(id(3), { action: "recall", timestamp: T, unsettled_ids: [B], details: { query: TB } });
    await tidy();
    expect(log()).not.toContain(TA);
    expect(q.col(LOG).get(id(3))).toEqual({ action: "recall", timestamp: T, details: { query: TB } });
    expect([1, 2].map((n) => q.col(LOG).get(id(n))?.unsettled_ids)).toEqual([undefined, undefined]);
  });

  it("an entry about a memory made again under the id keeps its text", async () => {
    const { _tidyHeldForTests: tidy } = await import("../src/index.js");
    fill();
    q.col(LOG).set(noteId(A), noteEntry(A, [A], "2026-11-01T00:00:00.000Z", "2026-11-01T00:00:01.000Z"));
    q.col(LOG).set(id(1), { action: "verify", timestamp: T, unsettled_ids: [A], details: { memory_id: A, collection: LT, notes: TA } });
    await tidy();
    expect(q.col(LOG).get(id(1))).toEqual({ action: "verify", timestamp: T, details: { memory_id: A, collection: LT, notes: TA } });
  });
});

describe("two deletes that take their texts out of the same entry", () => {
  it("neither puts back what the other took out, also when the entry names no memory", async () => {
    const bad: string[] = [];
    let runs = 0;
    for (let n = 1; n < 120; n++) {
      fill();
      q.col(LOG).set(N, { action: "note", timestamp: T, details: { first: `one: ${TA}`, second: `two: ${TB}` } });
      const at = await overtaken(n, B, () => forget(A));
      if (!at) break;
      runs++;
      if (at.r.success === true && log().includes(TA)) bad.push(`${n}: A`);
      if (at.said.success === true && log().includes(TB)) bad.push(`${n}: B`);
    }
    expect(runs).toBeGreaterThan(10);
    expect(bad).toEqual([]);
  }, 60_000); // 119 rounds: more than 10 s on a busy computer
});

describe("the recall trace in Postgres", () => {
  const rows = new Map<string, string>(), asked: Array<[string, any[]]> = [];
  const query = async (sql: string, args: any[] = []) => {
    asked.push([sql, args]);
    if (/^INSERT INTO audit\.recall_trace\s/.test(sql.trim())) rows.set(args[0], args[1]);
    if (/^UPDATE audit\.recall_trace SET query/.test(sql.trim())) rows.set(args[0], args[1]);
    return { rows: /^SELECT DISTINCT/.test(sql.trim()) ? [...rows].filter(([, said]) => !said.startsWith("sha256:")).map(([trace_id, said]) => ({ trace_id, query: said })) : [] };
  };
  beforeEach(() => { rows.clear(); asked.length = 0; });

  it("a recall's row has a fingerprint of the question: nothing in it for a delete to take", async () => {
    const trace = await import("../src/recall-trace.js");
    trace.setPoolForTests({ query, connect: async () => ({ query, release: () => {} }) } as any);
    try {
      await trace.writeRecallTrace({ trace_id: id(1), query: TA, project: "p", strategy: "vector-first", results: [{ memory_id: A, rank: 1, score: 1, tier: "long_term" }] });
      expect(rows.get(id(1))).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
      expect(JSON.stringify(asked)).not.toContain(TA);
    } finally { trace.setPoolForTests(null); }
  });

  it("a row whose recall ended before it had looked is found by the time of the delete", async () => {
    const trace = await import("../src/recall-trace.js");
    trace.setPoolForTests({ query, connect: async () => ({ query, release: () => {} }) } as any);
    try {
      rows.set(id(3), TA);
      await trace.settleRecallTraces([], () => "sha256:x");
      expect([asked.length, rows.get(id(3))]).toEqual([0, TA]); // no delete, no request
      await trace.settleRecallTraces([{ ids: [A, B], from: T, to: "2026-12-01T00:00:05.000Z" }, { ids: [N], from: T }], () => "sha256:x");
      expect(asked[0]![1]).toEqual([[A, B, N], [T, T, T], ["2026-12-01T00:00:05.000Z", "2026-12-01T00:00:05.000Z", null]]);
      expect(rows.get(id(3))).toBe("sha256:x");
    } finally { trace.setPoolForTests(null); }
  });
});

it("the wording an edit replaced goes to a delete that began before and has not read the memory yet", async () => {
  fill();
  const { _tidyHeldForTests: tidy } = await import("../src/index.js"), quote = `because ${TA}`;
  q.col(LT).set(N, { ...base, content: "a memory of its own", release_note: quote });
  q.col(LOG).set(noteId(A), noteEntry(A, [A], "2026-12-20T00:00:00.000Z"));
  // An entry of an earlier version, whose writer had not looked yet.
  q.col(LOG).set(id(1), { action: "dashboard_edit", timestamp: T, unsettled_ids: [A], details: { memory_id: A, changes: { content: { from: TA, to: "it is in the drawer" } } } });
  await tidy();
  expect(log()).not.toContain(TA);
  q.col(LT).set(A, { ...base, content: "it is in the drawer" }); // saved after its entry
  expect((await forget(A)).success).toBe(true);
  expect(String(q.col(LT).get(N)?.release_note)).toMatch(/^sha256:/);
  expect([JSON.stringify([...q.col(LOG)]).includes(TA), q.col("open_deletes").size]).toEqual([false, 0]);
});
it("the same when the memory is a summary: what quotes the wording it had before stays and is named", async () => {
  fill();
  const { _tidyHeldForTests: tidy } = await import("../src/index.js"), quote = `because ${TA}`;
  q.col(LT).set(N, { ...base, content: "a memory of its own", release_note: quote });
  q.col(LOG).set(noteId(A), noteEntry(A, [A], "2026-12-20T00:00:00.000Z"));
  // An entry of an earlier version, whose writer had not looked yet.
  q.col(LOG).set(id(1), { action: "dashboard_edit", timestamp: T, unsettled_ids: [A], details: { memory_id: A, changes: { content: { from: TA, to: "it is in the drawer" } } } });
  await tidy();
  q.col(LT).set(A, { ...base, content: "it is in the drawer", is_compacted: true });
  const r = await forget(A);
  expect([r.success, q.col(LT).get(N)?.release_note, r.may_quote]).toEqual([true, quote, [expect.objectContaining({ memory_id: N, field: "release_note" })]]);
});
