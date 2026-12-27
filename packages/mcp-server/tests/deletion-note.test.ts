// The note of a delete, and what a move does with it (src/deletion-note.ts). Hermetic: tests/helpers/qdrant-erasure-stub.ts.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noteEntry, noteId } from "../src/deletion-note.js";
import { dropUnfinished, settleCopy, storeNew, storeOver } from "../src/stored-text.js";
import { eraseMemory } from "../src/erasure.js";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const A = "11111111-1111-4111-8111-11111111111a", B = "00000000-0000-4000-8000-000000000902";
const TEXT = "the text", HOT = "memories_hot", LT = "claude_memories", LOG = "audit_log";
const T0 = "2026-01-02T00:00:00.000Z", BEFORE = "2026-01-01T00:00:00.000Z", AFTER = "2026-01-03T00:00:00.000Z", V = new Array(768).fill(0.01);
let q: QdrantStub;
beforeEach(() => {
  for (const k of ["USER", "DB", "PASSWORD", "HOST", "PORT"]) vi.stubEnv(`CLAUDE_MEMORY_PG_${k}`, undefined);
  vi.stubEnv("QDRANT_URL", QDRANT_URL);
  vi.stubEnv("OLLAMA_URL", OLLAMA_URL);
  vi.spyOn(console, "error").mockImplementation(() => {});
  q = createQdrantStub();
  q.install();
});
afterEach(() => { q.restore(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
const note = (id: string, ids = [id], finished?: string) => q.col(LOG).set(noteId(id), noteEntry(id, ids, T0, finished) as Json);
const notes = () => [...q.col(LOG).values()].filter((p) => p.action === "delete_started");

it("the note is where the dashboard looks for it", () => {
  expect(noteId(`{${A.toUpperCase()}}`)).toBe("949393b8-9bf2-5f18-84e3-8e68cd6a0a16"); // packages/dashboard/tests/test_delete_note.py has the same value
});

describe("a move of a memory that is being deleted", () => {
  // When the memory was made, against a delete at T0: in doubt it is the deleted one.
  it.each([["before it", BEFORE, false], ["at the same time", T0, false], ["at a time nobody knows", undefined, false], ["at no real time", "yesterday", false], ["after it: a scratch entry written again", AFTER, true]])("made %s", async (_n, created_at, moved) => {
    note(A);
    const read = { content: TEXT, ...(created_at ? { created_at } : {}) };
    q.col(LT).set(A, { ...read });
    expect(Boolean(await storeOver(q.deps(), HOT, A, V, read, "m"))).toBe(moved);
    expect(await storeNew(q.deps(), { id: A, read }, { collection: HOT, id: B, mine: "m" }, V, read)).toBe(moved && B);
    expect([q.col(HOT).has(A), q.col(HOT).has(B)]).toEqual([moved, moved]);
  });
  it("counts under every id it had", async () => {
    note(B);
    expect(await storeOver(q.deps(), HOT, A, V, { content: TEXT, original_ids: [B] }, "m")).toBe(false);
  });
  it.each([["a copy it made", false], ["a copy that was there and that it wrote over", true]])("removes %s when the note comes after it was stored, and leaves the source", async (_n, there) => {
    const read = { content: TEXT, created_at: BEFORE };
    q.col(LT).set(A, { ...read });
    if (there) q.col(HOT).set(A, { ...read });
    const stored = await storeOver(q.deps(), HOT, A, V, read, "m");
    expect(stored).toBe(there ? "changed" : "made");
    note(A);
    expect(await settleCopy(q.deps(), { collection: LT, id: A, read }, { collection: HOT, id: A, wrote: "m", ...(there ? {} : { mine: "m" }) }, "move")).toBe(false);
    expect([q.col(HOT).has(A), q.col(LT).has(A)]).toEqual([false, true]);
  });
  it("does nothing while the note cannot be read, and removes no source", async () => {
    const read = { content: TEXT, created_at: BEFORE };
    q.col(LT).set(A, { ...read });
    q.failingReads.add(LOG);
    await expect(storeOver(q.deps(), HOT, A, V, read, "m")).rejects.toThrow();
    expect(q.col(HOT).size).toBe(0);
    q.failingReads.clear();
    await storeOver(q.deps(), HOT, A, V, read, "m");
    q.failingReads.add(LOG);
    await expect(settleCopy(q.deps(), { collection: LT, id: A, read }, { collection: HOT, id: A, wrote: "m", mine: "m" }, "move")).rejects.toThrow();
    expect(q.col(LT).has(A)).toBe(true);
    expect(q.col(HOT).get(A)?.unfinished_until).toEqual(expect.any(String)); // and nobody is shown the copy
  });
});

describe("a delete", () => {
  it("writes its note before it removes anything, without the text, and finishes it", async () => {
    q.col(LT).set(A, { content: TEXT, created_at: BEFORE });
    let first: Json[] | undefined;
    q.onChange = (c, op) => { if (c === LT && op === "delete") first ??= structuredClone(notes()); };
    expect((await callTool("memory_forget", { mode: "delete", memory_ids: [A], confirm: true })).json?.success).toBe(true);
    expect(first?.map((n) => [n.details.memory_id, n.finished_at])).toEqual([[A, undefined]]);
    expect(notes().every((n) => typeof n.finished_at === "string")).toBe(true);
    expect(JSON.stringify(notes())).not.toContain(TEXT);
  });
  it("says what it covers and what it does not, in the same words as the dashboard", async () => {
    q.col(LT).set(A, { content: TEXT, created_at: BEFORE });
    const r = await callTool("memory_forget", { mode: "delete", memory_ids: [A], confirm: true });
    expect(r.json?.covers).toMatch(/^A delete covers .* Not covered: .*backups\.$/);
    expect(readFileSync(new URL("../../dashboard/app/main.py", import.meta.url), "utf8")).toContain(`_DELETE_COVERS = "${r.json?.covers}"`);
  });
  it("that is repeated covers the ids of the one that stopped, but not a new entry under one of them", async () => {
    for (const [created_at, left] of [[BEFORE, false], [undefined, false], [AFTER, true]] as const) {
      note(A, [A, B]);
      q.col(HOT).set(B, { content: TEXT, ...(created_at ? { created_at } : {}) });
      await eraseMemory(A, q.deps() as any);
      expect(q.col(HOT).has(B), String(created_at)).toBe(left);
      q.col(HOT).clear();
    }
  });
  it("from one collection writes no note: the memory lives on in the others and can still be moved", async () => {
    const read = { content: TEXT, created_at: BEFORE };
    q.col(LT).set(A, { ...read });
    q.col(HOT).set(A, { ...read });
    const r = await callTool("memory_forget", { mode: "delete", memory_ids: [A], confirm: true, collection: HOT });
    expect([r.json?.success, q.col(HOT).has(A), q.col(LT).has(A), notes().length], r.text).toEqual([true, false, true, 0]);
    expect(r.json?.message).toMatch(/Only memories_hot was looked at.*may live on in other collections.*can bring a copy back.*without `collection`/);
    expect(await storeOver(q.deps(), HOT, A, V, read, "m")).toBe("made");
    const none = await callTool("memory_forget", { mode: "delete", memory_ids: [B], confirm: true, collection: HOT });
    expect(none.json?.message).not.toMatch(/Nothing is left/);
  });
  it("from one collection does not promise more than it did when a move brings the copy back at the same moment", async () => {
    const read = { content: TEXT, created_at: BEFORE };
    q.col(LT).set(A, { ...read });
    q.col(HOT).set(A, { ...read });
    q.onChange = (c, op) => { if (c === HOT && op === "delete") setTimeout(() => q.col(HOT).set(A, { ...read, copied_by: "m" }), 0); };
    const r = await callTool("memory_forget", { mode: "delete", memory_ids: [A], confirm: true, collection: HOT });
    // Seen at its last look: not a success. Later than that: the answer has said that it can happen.
    expect(r.json?.success ? r.json.message : r.json?.still_present, r.text).toEqual(r.json?.success ? expect.stringMatching(/can bring a copy back/) : { [A]: [expect.any(String)] });
    expect(q.col(LT).has(A)).toBe(true);
  });
  it("removes a copy that is not settled too, and a search names a delete that did not finish", async () => {
    q.col(LT).set(A, { content: TEXT, created_at: BEFORE });
    q.col(HOT).set(B, { content: TEXT, original_ids: [A], unfinished_until: "2999-01-01T00:00:00Z", copied_by: "m" });
    note(B);
    expect((await callTool("memory_forget", { mode: "search", query: "x" })).json?.unfinished_deletes).toEqual([{ id: B, started_at: T0 }]);
    await callTool("memory_forget", { mode: "delete", memory_ids: [A], confirm: true });
    expect(q.col(HOT).size).toBe(0);
  });
  it("of a scratch entry does not keep a new one from being written and promoted", async () => {
    const write = () => callTool("memory_scratch", { operation: "create", key: "k", content: "scratch text" });
    await write();
    const id = [...q.col("working_memory").keys()][0];
    await callTool("memory_forget", { mode: "delete", memory_ids: [id], confirm: true });
    expect(q.col("working_memory").size).toBe(0);
    await new Promise((r) => { setTimeout(r, 5); });
    await write();
    const r = await callTool("memory_promote", { memory_id: id, from_tier: "working", to_tier: "short_term" });
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("short_term_memory").size).toBe(1);
  });
});

it("a copy whose mover died is dropped after its time, unless it was settled meanwhile", async () => {
  const until = new Date(Date.now() + 1000).toISOString();
  q.col(HOT).set(A, { content: TEXT, copied_by: "m", unfinished_until: until }).set(B, { content: TEXT, copied_by: "n" });
  await dropUnfinished(q.deps() as any, [HOT]);
  expect(q.col(HOT).size).toBe(2);
  const deps = q.deps() as any;
  const settled = { ...deps, scrollPoints: async (...a: unknown[]) => { const r = await deps.scrollPoints(...a); delete (q.col(HOT).get(A) as Json).unfinished_until; return r; } };
  await dropUnfinished(settled, [HOT], Date.now() + 5000);
  expect(q.col(HOT).has(A)).toBe(true);
  (q.col(HOT).get(A) as Json).unfinished_until = until;
  await dropUnfinished(deps, [HOT], Date.now() + 5000);
  expect([...q.col(HOT).keys()]).toEqual([B]);
});
