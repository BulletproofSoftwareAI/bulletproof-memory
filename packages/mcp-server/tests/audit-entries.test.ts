// Every audited action has its entry: without an embedding, and when the embedding model has
// another vector size than the audit_log collection. The entry of a delete holds a digest and no
// text, and the answer to the delete says when it could not be written.
// Hermetic: tests/helpers/qdrant-erasure-stub.ts.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";
import { DataSovereignty } from "../src/advanced-memory.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const A = id(901), OLDER = id(902), LT = "claude_memories", LOG = "audit_log";
const TEXT = "the greenhouse key hangs behind the blue door";
let q: QdrantStub;
/** The size audit_log has (null: it cannot be read), and the vectors written to it. */
let size: number | null, vectors: number[][];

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
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "").split("?")[0], method = init?.method ?? "GET";
    if (path === `/collections/${LOG}` && method === "GET") {
      return size === null ? new Response("{}", { status: 500 }) : new Response(JSON.stringify({ result: { config: { params: { vectors: { size } } } } }));
    }
    if (path === `/collections/${LOG}/points` && method === "PUT") {
      const sent: number[][] = JSON.parse(init.body).points.map((p: Json) => p.vector);
      if (sent.some((v) => v.length !== (size ?? 768))) return new Response(`{"status":{"error":"Wrong input: Vector dimension error"}}`, { status: 400 });
      vectors.push(...sent);
    }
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
  it("that cannot be written is said, and the delete stands", async () => {
    q.failingWrites.add(LOG);
    const r = await forget();
    expect([r.json?.success, r.json?.audit_entries_missing, r.json?.audit_note, q.col(LT).size], r.text).toEqual([true, 1, expect.stringMatching(/not every audit entry/), 0]);
  });
  it("counts the summaries that the delete changed too", async () => {
    q.col(LT).set(id(903), { content: `[SUMMARIZED from 1 memories]\n\n[1] ${TEXT}`, is_summary: true, summarized_from: [A] });
    q.failingWrites.add(LOG);
    expect((await forget()).json?.audit_entries_missing).toBe(2);
  });
  it.each([["written", "an entry", undefined], ["not written", null, 1]])("of a cascading delete was %s", async (_n, entry, missing) => {
    const r = await new DataSovereignty({ ...q.deps(), logAudit: async () => entry } as any).cascadingDelete(A, "eu" as any);
    expect([r.audit_entries_missing, r.deleted_ids, q.col(LT).size]).toEqual([missing, [A], 0]);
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
  it("in a cascading delete", async () => {
    const { _storeAuditEntryForTests: storeAuditEntry } = await import("../src/index.js");
    const r = await new DataSovereignty({ ...q.deps(), logAudit: async () => "an entry", storeAuditEntry } as any).cascadingDelete(A, "eu" as any);
    expect([r.gdpr_compliant, r.audit_entries_stripped, JSON.stringify(older()).includes(TEXT)], JSON.stringify(r.errors)).toEqual([true, 1, false]);
  });
});
