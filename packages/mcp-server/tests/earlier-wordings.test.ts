/**
 * What a memory said before an edit is not in the audit log any more (audit-text.ts), but a delete needs it to find the
 * quotes of it in other records. It is kept in an internal collection (earlier-wordings.ts), as long as the memory
 * exists: a delete uses it and removes it, and for every other way a memory goes away the hourly tidy removes it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL } from "./helpers/qdrant-erasure-stub.js";

const A = "00000000-0000-4000-8000-000000000701", N = "00000000-0000-4000-8000-000000000702", B = "00000000-0000-4000-8000-000000000703";
const NEW_ID = "00000000-0000-4000-8000-000000000704", ENTRY = "00000000-0000-4000-8000-000000000705";
const OLD = "the lantern hangs behind the blue door of the harbour office", NOW = "it is in the drawer now, on the left side";
const EW = "earlier_wordings", LT = "claude_memories";

let q: any;
const server = () => import("../src/index.js");
const edit = async (id = A, from = OLD, to = NOW, memory: Record<string, unknown> = {}) =>
  (await server()).logAudit("dashboard_edit", { memory_id: id, changes: { content: { from, to } } }, "internal", "default", [{ id, payload: memory }]);
/** The memory A, edited, and N, which quotes what it said before. */
async function edited(): Promise<string> {
  q.col(LT).set(A, { content: OLD, project: "default" });
  q.col(LT).set(N, { content: "a memory of its own", project: "default", release_note: `because ${OLD}` });
  const entry = await edit();
  q.col(LT).get(A).content = NOW;
  return entry!;
}
const forget = async (id = A): Promise<any> => (await callTool("memory_forget", { mode: "delete", memory_ids: [id], confirm: true })).json;
const tidy = async () => (await server())._tidyHeldForTests();
const everything = () => JSON.stringify(Object.fromEntries(Object.entries(q.store).map(([c, m]: any) => [c, [...m]])));

beforeEach(() => {
  vi.stubEnv("QDRANT_URL", QDRANT_URL); vi.stubEnv("OLLAMA_URL", OLLAMA_URL);
  vi.spyOn(console, "error").mockImplementation(() => {});
  q = createQdrantStub(); q.missing.add(EW); q.install();
});
afterEach(() => { q.restore(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("a delete after an edit", () => {
  it("takes the earlier wording out of the notes of other memories, and leaves it nowhere", async () => {
    await edited();
    const r = await forget();
    expect(r.success).toBe(true);
    expect(r.earlier_wording_not_checked).toBeUndefined();
    expect(everything()).not.toContain("lantern");
    expect(q.col(EW).size).toBe(0);
  });
  it("by an erase of all a memory left (cascading_delete) does the same", async () => {
    await edited();
    const { DataSovereignty } = await import("../src/advanced-memory.js"), { _storeAuditEntryForTests: storeAuditEntry } = await server();
    const r = await new DataSovereignty({ ...q.deps(), storeAuditEntry }).cascadingDelete(A, "eu" as any);
    expect(r.gdpr_compliant, JSON.stringify(r)).toBe(true);
    expect(everything()).not.toContain("lantern");
    expect(q.col(EW).size).toBe(0);
  });
  it("that half fails keeps the wording and says that it is not finished; the repeat takes it", async () => {
    await edited();
    q.failWrite = (c: string, _op: string, body: any) => c === LT && JSON.stringify(body).includes("release_note");
    const first = await forget();
    expect(first.success).not.toBe(true);
    expect(JSON.stringify(first)).toMatch(/Repeat the delete/);
    expect(q.col(EW).size).toBe(1);
    await tidy();
    expect(q.col(EW).size).toBe(1); // the delete is not finished: the tidy leaves it
    q.failWrite = null;
    expect((await forget()).success).toBe(true);
    expect(everything()).not.toContain("lantern");
    expect(q.col(EW).size).toBe(0);
  });
  it("that cannot remove the wording is not finished", async () => {
    await edited();
    q.failWrite = (c: string, op: string) => c === EW && op === "delete";
    expect((await forget()).success).not.toBe(true);
    q.failWrite = null;
    expect((await forget()).success).toBe(true);
    expect(q.col(EW).size).toBe(0);
  });
  it("says that the earlier wording was not checked when it cannot be read", async () => {
    await edited();
    q.failRead = (c: string) => c === EW;
    const first = await forget();
    expect(first.earlier_wording_not_checked).toEqual([A]);
    expect(first.success).not.toBe(true); // it is still there: a repeat finds it
    q.failRead = null;
    const again = await forget();
    expect(again).toMatchObject({ success: true });
    expect(again.earlier_wording_not_checked).toBeUndefined();
    expect(everything()).not.toContain("lantern");
  });
  it("says so too when no wording was kept for an edit", async () => {
    await edited();
    q.col(EW).clear();
    const r = await forget();
    expect(r.earlier_wording_not_checked).toEqual([A]);
    expect(JSON.stringify(r)).toMatch(/Not looked for/);
  });
  it("of a memory that was never edited is not finished while the collection cannot be read: another wording may quote it", async () => {
    q.col(LT).set(A, { content: OLD, project: "default" });
    q.missing.delete(EW); q.failing.add(EW);
    const r = await forget();
    expect(r.success).not.toBe(true);
    expect(JSON.stringify(r.errors)).toContain(EW);
    expect(r.earlier_wording_not_checked).toBeUndefined();
    q.failing.delete(EW);
    expect((await forget()).success).toBe(true);
  });
  it("that runs while the edit is written leaves the wording nowhere, whichever of the writes it comes before", async () => {
    const real = globalThis.fetch;
    let runs = 0;
    for (let nth = 1; nth < 20; nth++, runs++) {
      q.restore(); q = createQdrantStub(); q.missing.add(EW); q.install();
      q.col(LT).set(A, { content: OLD, project: "default", created_at: "2026-01-01T00:00:00Z" });
      q.col(LT).set(N, { content: "a memory of its own", project: "default", release_note: `because ${OLD}` });
      const inner = globalThis.fetch;
      let count = 0, said: any;
      globalThis.fetch = (async (u: any, i?: any) => {
        if (said === undefined && i?.method === "PUT" && String(u).includes("/collections/") && ++count === nth) { said = null; said = await forget(); }
        return inner(u, i);
      }) as typeof fetch;
      try { await edit(A, OLD, NOW, { ...q.col(LT).get(A) }); } finally { globalThis.fetch = inner; }
      if (said === undefined) break;
      expect(said.success, `${nth}`).toBe(true);
      expect(everything(), `${nth}`).not.toContain("lantern");
    }
    globalThis.fetch = real;
    expect(runs).toBeGreaterThan(2);
  });
  it("of another memory takes its quote out of a kept wording", async () => {
    q.col(LT).set(B, { content: OLD, project: "default" });
    q.col(LT).set(A, { content: NOW, project: "default" });
    await edit(A, `first line. ${OLD}`);
    expect(JSON.stringify([...q.col(EW).values()])).toContain("lantern");
    expect((await forget(B)).success).toBe(true);
    expect(everything()).not.toContain("lantern");
  });
});

describe("the collection", () => {
  it("is made by the first edit, also when two make it at once", async () => {
    const other = B;
    await Promise.all([edit(), edit(other)]);
    expect(q.col(EW).size).toBe(2);
    expect(q.sizeOf[EW]).toBe(4);
  });
  it("is made when the other program was faster: its refusal is not an error", async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: any, init: any) => {
      if (init?.method === "PUT" && String(input).endsWith(`/collections/${EW}`)) { await real(input, init); return new Response(`{"status":{"error":"Wrong input: Collection already exists!"}}`, { status: 409 }); }
      return real(input, init);
    }) as typeof fetch;
    try { await edit(); } finally { globalThis.fetch = real; }
    expect(q.col(EW).size).toBe(1);
  });
  it("holds the wording under the id of the audit entry, with the owner fields of the memory and nothing else of it", async () => {
    const id = await edit(A, OLD, NOW, { content: OLD, owner: "p1", owner_assurance: "verified", visibility: "private", project: "x", sensitivity: "internal", notes: "other text" });
    expect(q.col(EW).get(id)).toEqual({
      action: "dashboard_edit", timestamp: expect.any(String), details: { memory_id: A, changes: { content: { from: OLD } } },
      owner: "p1", owner_assurance: "verified", visibility: "private", project: "x", sensitivity: "internal",
    });
    expect(JSON.stringify(q.col("audit_log").get(id))).not.toContain("lantern");
  });
  it("gets nothing for a change of labels", async () => {
    await (await server()).logAudit("dashboard_edit", { memory_id: A, changes: { status: { from: "active", to: "archived" } } });
    expect(q.col(EW).size).toBe(0);
  });
  it("is refused as an argument of a tool, and no answer shows what it holds", async () => {
    const { INTERNAL_COLLECTIONS } = await import("../src/open-delete.js");
    expect(INTERNAL_COLLECTIONS).toContain(EW);
    await edited();
    q.col(LT).delete(N);
    for (const c of [LT, "memories_hot", "memories_warm", EW]) q.searchHits[c] = [...q.col(c).keys()];
    const said: string[] = [];
    for (const [tool, args] of [
      ["memory_recall", { query: "lantern", tier: "all" }], ["memory_recall", { query: "lantern", collection: EW }],
      ["digital_twin", { operation: "create_snapshot", name: "s" }],
      ["memory_audit", { operation: "query" }], ["memory_audit", { operation: "export" }],
    ] as const) said.push(JSON.stringify(await callTool(tool, args as any).catch((e: Error) => e.message)));
    expect(said.join()).not.toContain("lantern");
    // Nothing was copied to a place that a tool reads.
    expect(Object.entries(q.store).filter(([c, m]: any) => c !== EW && JSON.stringify([...m]).includes("lantern")).map(([c]) => c)).toEqual([]);
  });
});

describe("a memory that goes away in another way", () => {
  /** What each way leaves behind; the tidy runs at the start of the server and once an hour. */
  const GONE: Record<string, () => void> = {
    "expiry, the TTL sweep, pheromone decay or a purge: nothing is left": () => { q.col(LT).delete(A); },
    "a rejected quarantined write: the held copy went too": () => { q.col(LT).delete(A); q.col("memory_quarantine").clear(); },
  };
  it.each(Object.keys(GONE))("%s, and the wording goes", async (way) => {
    await edited();
    expect(q.col(EW).size).toBe(1);
    GONE[way]!();
    await tidy();
    expect(q.col(EW).size).toBe(0);
  });
  const LIVES: Record<string, () => void> = {
    "a move to cold storage": () => { q.col("memories_cold").set(A, q.col(LT).get(A)); q.col(LT).delete(A); },
    "a move under a new id": () => { q.col("memories_warm").set(NEW_ID, { ...q.col(LT).get(A), original_id: A }); q.col(LT).delete(A); },
    "a hold in quarantine": () => { q.col("memory_quarantine").set(A, q.col(LT).get(A)); q.col(LT).delete(A); },
    "a merge, whose text names it as a source": () => { q.col(LT).set(NEW_ID, { content: `${NOW} and more`, source_ids: [A, B] }); q.col(LT).delete(A); },
    "a move, and a merge of what was moved": () => { q.col(LT).set(NEW_ID, { content: `${NOW} and more`, source_ids: [B], source_lineage: [{ id: B, original_ids: [A] }] }); q.col(LT).delete(A); },
  };
  it.each(Object.keys(LIVES))("%s keeps the wording while the text exists there, and then it goes", async (way) => {
    await edited();
    LIVES[way]!();
    await tidy();
    expect(q.col(EW).size).toBe(1);
    for (const c of ["memories_cold", "memories_warm", "memory_quarantine"]) q.col(c).clear();
    q.col(LT).delete(NEW_ID);
    await tidy();
    expect(q.col(EW).size).toBe(0);
  });
  it("after a move and a merge, a delete under the first id still knows the earlier wording, and names who quotes it", async () => {
    await edited();
    LIVES["a move, and a merge of what was moved"]!();
    await tidy();
    const r = await forget();
    expect([r.success, r.earlier_wording_not_checked]).toEqual([true, undefined]);
    expect(r.may_quote).toEqual([expect.objectContaining({ memory_id: N, field: "release_note" })]);
    expect(q.col(EW).size).toBe(0);
  });
  it.each([["a number", 4711], ["a number as text", "4711"], ["without hyphens", A.replaceAll("-", "")], ["in upper case", A.toUpperCase()]])("the wording goes too when the id is written as %s", async (_, written) => {
    await edit(written as string);
    expect(q.col(EW).size).toBe(1);
    await tidy();
    expect(q.col(EW).size).toBe(0);
  });
  it("the tidy asks as often for many edited memories as for one", async () => {
    const { tidyWordings } = await import("../src/earlier-wordings.js");
    const cost = async (n: number) => {
      q.col(EW).clear(); q.col(LT).clear();
      for (let i = 0; i < n; i++) {
        const x = `00000000-0000-4000-8000-${String(1000 + i).padStart(12, "0")}`;
        if (i % 2 === 0) q.col(LT).set(x, { content: `now ${i}` });
        await edit(x, `the earlier text of memory number ${i}`);
      }
      const deps = q.deps(), asked: string[] = [];
      for (const k of ["getPoint", "scrollPoints", "deletePoints"]) { const real = deps[k]; deps[k] = (...a: any[]) => { asked.push(k); return real(...a); }; }
      await tidyWordings(deps, [LT, "memories_warm"], async () => { asked.push("cold"); return []; });
      expect(q.col(EW).size).toBe(Math.ceil(n / 2)); // the memories that are still there keep theirs
      return asked.length;
    };
    const few = await cost(2);
    expect(await cost(60)).toBe(few);
  });
  it("a row in the cold tier of Postgres keeps the wording; one that cannot be read keeps it too", async () => {
    const { tidyWordings } = await import("../src/earlier-wordings.js");
    await edited();
    q.col(LT).delete(A);
    // The query returns every row that names a source, also one of other memories.
    const other = { id: NEW_ID, payload: { source_ids: [B] } };
    for (const row of [{ id: A, payload: { content: NOW } }, { id: NEW_ID, payload: { source_ids: [A, B] } }, { id: NEW_ID, payload: { source_ids: [B], source_lineage: [{ id: B, original_ids: [A] }] } }]) {
      await tidyWordings(q.deps(), [LT], async () => [other, row]);
      expect(q.col(EW).size).toBe(1);
    }
    await expect(tidyWordings(q.deps(), [LT], async () => { throw new Error("down"); })).rejects.toThrow("down");
    expect(q.col(EW).size).toBe(1);
    await tidyWordings(q.deps(), [LT], async () => [other]);
    expect(q.col(EW).size).toBe(0);
  });
  it("a collection that cannot be read keeps the wording", async () => {
    await edited();
    q.col(LT).delete(A);
    q.failing.add("memories_warm");
    await tidy();
    expect(q.col(EW).size).toBe(1);
  });
  it("a copy that is stored while the tidy looks keeps the wording", async () => {
    const { tidyWordings } = await import("../src/earlier-wordings.js");
    await edited();
    const text = q.col(LT).get(A), deps = q.deps(), scroll = deps.scrollPoints;
    q.col(LT).delete(A);
    let looks = 0;
    deps.scrollPoints = async (c: string, ...a: any[]) => { const r = await scroll(c, ...a); if (c === LT && ++looks === 1) q.col(LT).set(A, text); return r; };
    await tidyWordings(deps, [LT], null);
    expect(q.col(EW).size).toBe(1);
  });
});

describe("the cleaning of old audit entries", () => {
  it("keeps the earlier wording for a later delete before it takes it out of the entry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bpm-wordings-"));
    try {
      vi.stubEnv("BPM_AUDIT_KEY", "k".repeat(64));
      const { cleanAudit } = await import("../src/audit-clean.js");
      const { settleDeps } = await server();
      q.col(LT).set(A, { content: NOW, project: "default" });
      q.col(LT).set(N, { content: "a memory of its own", project: "default", release_note: `because ${OLD}` });
      q.col("audit_log").set(ENTRY, { action: "dashboard_edit", timestamp: "2026-01-01T00:00:00.000Z", details: { memory_id: A, changes: { content: { from: OLD, to: NOW } } } });
      const done = await cleanAudit({ ...settleDeps, readableTraces: () => null, replaceTraceQuery: async () => false }, { apply: true, backup: join(dir, "backup.jsonl") });
      expect(done.applied).toMatchObject({ entries: 1, errors: [] });
      expect(JSON.stringify(q.col("audit_log").get(ENTRY))).not.toContain("lantern");
      expect(JSON.stringify(q.col(EW).get(ENTRY))).toContain("lantern");
      const r = await forget();
      expect(r.success).toBe(true);
      expect(r.earlier_wording_not_checked).toBeUndefined();
      expect(everything()).not.toContain("lantern");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
