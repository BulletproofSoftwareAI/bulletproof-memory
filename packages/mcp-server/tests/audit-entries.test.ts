// Every audited action has its entry: without an embedding, and when the embedding model has
// another vector size than the audit_log collection. The entry of a delete holds a digest and no
// text, and the answer to the delete says when it could not be written.
// Hermetic: tests/helpers/qdrant-erasure-stub.ts.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";
import { DataSovereignty } from "../src/advanced-memory.js";
import { stripAuditText } from "../src/erasure.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const A = id(901), OLDER = id(902), LT = "claude_memories", LOG = "audit_log";
const TEXT = "the greenhouse key hangs behind the blue door";
let q: QdrantStub;
/** The size audit_log has (null: it cannot be read), and the vectors written to it. */
let size: number | null, vectors: number[][];
/** Ids whose write times out ("*": every one), and how often the size was read. */
let hanging: Set<string>, sizeReads: number, refusing: boolean;

beforeEach(() => {
  for (const k of ["USER", "DB", "PASSWORD", "HOST", "PORT"]) vi.stubEnv(`CLAUDE_MEMORY_PG_${k}`, undefined);
  for (const k of ["STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE"]) vi.stubEnv(k, undefined);
  vi.stubEnv("QDRANT_URL", QDRANT_URL);
  vi.stubEnv("OLLAMA_URL", OLLAMA_URL);
  vi.spyOn(console, "error").mockImplementation(() => {});
  q = createQdrantStub();
  q.install();
  size = 768;
  vectors = [];
  hanging = new Set();
  sizeReads = 0;
  refusing = false;
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "").split("?")[0], method = init?.method ?? "GET";
    if (path === `/collections/${LOG}` && method === "GET") {
      sizeReads++;
      return size === null ? new Response("{}", { status: 500 }) : new Response(JSON.stringify({ result: { config: { params: { vectors: { size } } } } }));
    }
    if (path === `/collections/${LOG}/points` && method === "PUT") {
      const sent: number[][] = JSON.parse(init.body).points.map((p: Json) => p.vector);
      if (JSON.parse(init.body).points.some((p: Json) => hanging.has("*") || hanging.has(p.id))) {
        vectors.push(...sent);
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      if (refusing) vectors.push(...sent);
      if (refusing || sent.some((v) => v.length !== (size ?? 768))) return new Response(`{"status":{"error":"Wrong input: Vector dimension error"}}`, { status: 400 });
      vectors.push(...sent);
    }
    // An entry that is there is changed in place (index.ts replaceAuditEntry).
    if (path === `/collections/${LOG}/points/payload` && [...hanging].some((x) => String(init.body).includes(`"has_id":["${x}"]`))) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    if (size) q.sizeOf[LOG] = size;
    return inner(input, init);
  }) as typeof fetch;
  q.col(LT).set(A, { content: TEXT, created_at: "2026-12-01T00:00:00Z" });
});
afterEach(() => { q.restore(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const entries = (action: string) => [...q.col(LOG).values()].filter((p) => p.action === action);
const forget = () => callTool("memory_forget", { mode: "delete", memory_ids: [A], confirm: true });
const isNeutral = (v: number[]) => v[0] === 1 && v.slice(1).every((x) => x === 0);

describe("an audit entry", () => {
  it.each([
    ["without an embedding", 768, true],
    ["at another vector size than the model has", 1024, false],
    ["at another vector size, without an embedding", 1024, true],
    ["when the size cannot be read, without an embedding", null, true],
  ])("is written %s", async (_n, has, down) => {
    size = has;
    q.embedDown = down;
    const { logAudit } = await import("../src/index.js");
    expect(await logAudit("promote", { memory_id: A })).toEqual(expect.any(String));
    expect(entries("promote")).toHaveLength(1);
    expect(vectors.map((v) => [v.length, isNeutral(v)])).toEqual([[has ?? 768, true]]);
  });
  it("keeps its embedding when it has one", async () => {
    const { logAudit } = await import("../src/index.js");
    await logAudit("promote", { memory_id: A });
    expect(vectors.map(isNeutral)).toEqual([false]);
  });
  it.each([[true], [false]])("that the store refuses is not reported as written, and not tried again (embedder down: %s)", async (down) => {
    q.embedDown = down;
    q.failingWrites.add(LOG);
    const { logAudit } = await import("../src/index.js");
    expect([await logAudit("promote", { memory_id: A }), entries("promote"), vectors.length]).toEqual([null, [], 1]);
  });
});

it.each(["times out", "is a server error"])("a write with an embedding that %s is not tried again", async (how) => {
  if (how === "times out") hanging.add("*"); else q.failingWrites.add(LOG);
  const { logAudit } = await import("../src/index.js");
  expect([await logAudit("promote", { memory_id: A }), vectors.length, sizeReads]).toEqual([null, 1, 0]);
});

it("a write that is refused for another reason than its size is not tried again", async () => {
  refusing = true;
  const { logAudit } = await import("../src/index.js");
  expect([await logAudit("promote", { memory_id: A }), vectors.length, sizeReads]).toEqual([null, 1, 1]);
});

describe("the entry of a delete", () => {
  it("is written without an embedding, with a digest and no text", async () => {
    q.embedDown = true;
    const r = await forget();
    expect([r.json?.success, r.json?.audit_entries_missing, q.col(LT).size], r.text).toEqual([true, undefined, 0]);
    const [entry] = entries("forget");
    expect(entry.details).toMatchObject({ memory_id: A, content_sha256: createHash("sha256").update(TEXT).digest("hex") });
    expect(Object.keys(entry.details)).not.toContain("content_preview");
    expect(JSON.stringify([...q.col(LOG).values()])).not.toContain(TEXT);
  });
  it("whose note cannot be written is not complete, though the memory is gone", async () => {
    q.failingWrites.add(LOG);
    const r = await forget();
    expect(r.json?.success, r.text).not.toBe(true);
    expect([r.json?.removed, r.json?.record_missing, r.json?.deleted, r.json?.still_present]).toEqual([true, true, [A], undefined]);
    expect(r.json?.message).toMatch(/^REMOVED, BUT NOT ON RECORD.*may have left a copy.*Repeat the delete/);
    expect(q.col(LT).size).toBe(0);
    // Repeated, also though the memory is gone, and it finds what a move left meanwhile.
    q.failingWrites.clear();
    q.col("memories_hot").set(id(950), { content: TEXT, original_ids: [A] });
    const again = await forget();
    expect([again.json?.success, q.col("memories_hot").size]).toEqual([true, 0]);
    expect((await forget()).json).toMatchObject({ success: true, failed: [A], message: expect.stringMatching(/their delete is on record/) });
    expect([...q.col(LOG).values()].filter((p) => p.action === "delete_started").every((p) => p.finished_at)).toBe(true);
  });
  it("that cannot be written is said, and the delete stands", async () => {
    q.failWrite = (c, _op, body) => c === LOG && Array.isArray(body.points) && body.points[0]?.payload !== undefined && body.points[0].payload.action !== "delete_started";
    const r = await forget();
    expect([r.json?.success, r.json?.audit_entries_missing, r.json?.audit_note, q.col(LT).size], r.text).toEqual([true, 1, expect.stringMatching(/^Not every audit entry/), 0]);
  });
  it("counts the summaries that the delete changed too", async () => {
    q.col(LT).set(id(903), { content: `[SUMMARIZED from 1 memories]\n\n[1] ${TEXT}`, is_summary: true, summarized_from: [A] });
    q.failingWrites.add(LOG);
    expect((await forget()).json?.audit_entries_missing).toBe(2);
  });
  it.each([["written", "an entry", undefined, undefined], ["not written", null, 1, expect.stringMatching(/^Not every audit entry/)]])("of a cascading delete was %s", async (_n, entry, missing, note) => {
    const r = await new DataSovereignty({ ...q.deps(), logAudit: async () => entry } as any).cascadingDelete(A, "eu" as any);
    expect([r.audit_entries_missing, r.audit_note, r.deleted_ids, q.col(LT).size]).toEqual([missing, note, [A], 0]);
  });
});

/** Which steps run without an embedder. */
const OFF: Array<[string, boolean, boolean]> = [["on", false, false], ["off for the change", true, false], ["off for the delete", false, true], ["off for both", true, true]];
describe.each([[768], [1024]])("an entry of a change is written again by the delete, model size %s", (model) => {
  it.each(OFF)("embedder %s", async (_n, change, erase) => {
    q.size = model;
    const { _storeAuditEntryForTests: storeAuditEntry } = await import("../src/index.js");
    // As an earlier version wrote it, with a vector of the text or without one.
    await storeAuditEntry(OLDER, change ? null : new Array(model).fill(0.01), { action: "store", details: { memory_id: A, content_preview: TEXT } });
    q.embedDown = erase;
    const r = await forget();
    expect([r.json?.success, r.json?.audit_entries_stripped, r.json?.audit_entries_missing], r.text).toEqual([true, 1, undefined]);
    expect([q.col(LT).size, JSON.stringify([...q.col(LOG).values()]).includes(TEXT)]).toEqual([0, false]);
  });
});

describe("an earlier entry with the text", () => {
  beforeEach(() => {
    q.col(LOG).set(OLDER, { action: "store", details: { memory_id: A, content_preview: TEXT } });
    q.embedDown = true;
  });
  const older = () => q.col(LOG).get(OLDER)!;
  it.each([[768], [1024]])("loses it without an embedding too, and the delete is complete (size %s)", async (has) => {
    size = has;
    const r = await forget();
    expect([r.json?.success, r.json?.audit_entries_stripped], r.text).toEqual([true, 1]);
    expect(JSON.stringify([...q.col(LOG).values()])).not.toContain(TEXT);
    expect([older().action, typeof older().text_erased_at, older().details.memory_id]).toEqual(["store", "string", A]);
    expect(vectors.every(isNeutral)).toBe(true);
  });
  it.each([[true], [false]])("whose write times out is reported, and the next ones lose it (embedder down: %s)", async (down) => {
    q.embedDown = down;
    for (const n of [904, 905]) q.col(LOG).set(id(n), { action: "store", details: { memory_id: A, content_preview: TEXT } });
    hanging.add(OLDER);
    const r = await forget();
    expect([r.json?.success, r.json?.audit_entries_stripped, r.json?.errors.map((e: Json) => e.id), q.col(LT).size], r.text).toEqual([false, 2, [OLDER], 0]);
    expect(r.json.errors[0].error).not.toMatch(/still holds/);
    expect([OLDER, id(904), id(905)].map((x) => JSON.stringify(q.col(LOG).get(x)).includes(TEXT))).toEqual([true, false, false]);
  });
  it("is an error for a caller without the audit writer, and does not count as stripped", async () => {
    const r = await stripAuditText(new Set([A]), q.deps());
    expect(r).toEqual({ stripped: 0, maybe: [], errors: [{ id: OLDER, error: expect.stringMatching(/could not be re-embedded/) }] });
  });
  it("in a cascading delete", async () => {
    const { _storeAuditEntryForTests: storeAuditEntry } = await import("../src/index.js");
    const r = await new DataSovereignty({ ...q.deps(), logAudit: async () => "an entry", storeAuditEntry } as any).cascadingDelete(A, "eu" as any);
    expect([r.gdpr_compliant, r.audit_entries_stripped, JSON.stringify(older()).includes(TEXT)], JSON.stringify(r.errors)).toEqual([true, 1, false]);
  });
});
