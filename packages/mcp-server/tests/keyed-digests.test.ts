/**
 * What a delete leaves in the audit log and in the recall record in place of a text is the keyed fingerprint that the
 * writers use too (src/audit-text.ts): a plain sha256 would let anybody who reads the log try out texts against it.
 */
import { createHash, createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const A = id(701), B = id(702), LOG = "audit_log", LT = "claude_memories", T = "2026-12-01T10:00:00.000Z", KEY = "k".repeat(32);
const OLD = "the lantern hangs behind the blue door of the harbour office", NOW = "it is in the drawer now, on the left side";
const plain = (s: string) => createHash("sha256").update(s).digest("hex");
const keyed = (s: string) => `hmac-sha256:${createHmac("sha256", KEY).update(s).digest("hex")}`;
let q: QdrantStub;

beforeEach(() => {
  vi.stubEnv("QDRANT_URL", QDRANT_URL); vi.stubEnv("OLLAMA_URL", OLLAMA_URL); vi.stubEnv("BPM_AUDIT_KEY", KEY);
  vi.spyOn(console, "error").mockImplementation(() => {});
  q = createQdrantStub(); q.install();
  q.col(LT).set(A, { content: NOW, project: "p", created_at: T });
  q.col(LT).set(B, { content: "a memory of its own", project: "p", created_at: T });
});
afterEach(() => { q.restore(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const forget = async () => (await callTool("memory_forget", { mode: "delete", memory_ids: [A], confirm: true })).json;
const details = (n: number) => q.col(LOG).get(id(n))!.details;
const log = () => JSON.stringify([...q.col(LOG)]);

describe("a delete puts the keyed fingerprint in the audit log", () => {
  it("in the entry of an edit that an earlier version wrote, for texts and for lists", async () => {
    q.col(LOG).set(id(1), { action: "dashboard_edit", timestamp: T, details: { memory_id: A, changes: { content: { from: OLD, to: NOW }, tags: { from: ["harbour"], to: null } } } });
    expect(await forget()).toMatchObject({ success: true });
    expect(details(1).changes).toEqual({
      content: { from_sha256: keyed(OLD), to_sha256: keyed(NOW) },
      tags: { from_sha256: keyed('["harbour"]'), to_sha256: keyed("null") },
    });
    for (const s of [OLD, NOW, '["harbour"]']) expect(log()).not.toContain(plain(s));
  });

  it("in place of a typed reason that quotes the memory", async () => {
    const reason = `not wanted: ${NOW}`;
    q.col(LOG).set(id(2), { action: "quarantine_reject", timestamp: T, content_free: true, details: { memory_id: B, reason } });
    expect(await forget()).toMatchObject({ success: true });
    expect(details(2)).toEqual({ memory_id: B, reason_sha256: keyed(reason) });
    expect(log()).not.toContain(plain(reason));
  });

  it("in place of a line in a list, and of words under a key for ids", async () => {
    const line = `tag_conflict: says ${NOW}`;
    q.col(LOG).set(id(3), { action: "conflict", timestamp: T, details: { details: [line, "another line"] } });
    q.col(LOG).set(id(4), { action: "verify", timestamp: T, details: { memory_id: A, request_id: NOW } });
    expect(await forget()).toMatchObject({ success: true });
    expect(details(3).details).toEqual([keyed(line), "another line"]);
    expect(details(4)).toEqual({ memory_id: A, request_id: keyed(NOW) });
  });

  it("and leaves what an earlier delete put there, plain or keyed", async () => {
    const was = { memory_id: A, changes: { content: { from_sha256: plain(OLD), to_sha256: keyed(NOW) } }, lines: [`sha256:${plain(OLD)}`, keyed(OLD)] };
    q.col(LOG).set(id(5), { action: "dashboard_edit", timestamp: T, details: structuredClone(was) });
    expect(await forget()).toMatchObject({ success: true });
    expect(details(5)).toEqual(was);
  });
});

it("the recall record gets the keyed fingerprint from a delete", async () => {
  const { DataSovereignty } = await import("../src/advanced-memory.js");
  let digest: (s: string) => string = () => "";
  const stripRecallTrace = async (_: unknown, d: typeof digest) => { digest = d; return { configured: true, stripped: 0 }; };
  await new DataSovereignty({ ...q.deps(), stripRecallTrace } as any).cascadingDelete(A, "eu");
  expect(digest(NOW)).toBe(keyed(NOW));
});

it("and from the hourly look at rows whose recall ended early", async () => {
  const trace = await import("../src/recall-trace.js"), { noteEntry, noteId } = await import("../src/deletion-note.js");
  const rows = new Map([[id(9), NOW]]);
  const query = async (sql: string, args: any[] = []) => {
    if (/^UPDATE audit\.recall_trace SET query/.test(sql.trim())) rows.set(args[0], args[1]);
    return { rows: /^SELECT DISTINCT/.test(sql.trim()) ? [{ trace_id: id(9), query: NOW }] : [] };
  };
  q.col(LOG).set(noteId(A), noteEntry(A, [A], T, T));
  trace.setPoolForTests({ query, connect: async () => ({ query, release: () => {} }) } as any);
  try {
    await (await import("../src/index.js"))._tidyHeldForTests();
    expect(rows.get(id(9))).toBe(keyed(NOW));
  } finally { trace.setPoolForTests(null); }
});

it("in a note of another memory the digest stays plain: another copy of that memory is compared with it, also after a restart without a configured key", async () => {
  const note = `because ${NOW}`;
  q.col(LT).set(B, { ...q.col(LT).get(B)!, release_note: note });
  expect(await forget()).toMatchObject({ success: true });
  expect(q.col(LT).get(B)!.release_note).toBe(`sha256:${plain(note)}`);
  // A move that broke off had put the note back in another copy; the server starts again with no key.
  q.col("memories_warm").set(B, { ...q.col(LT).get(B)!, release_note: note });
  vi.stubEnv("BPM_AUDIT_KEY", undefined);
  await (await import("../src/index.js"))._tidyHeldForTests();
  expect(q.col("memories_warm").get(B)!.release_note).toBe(`sha256:${plain(note)}`);
});
