// A full delete covers the memory's row in the Postgres cold tier too. While that row cannot be removed, the delete is
// not a success, and recall neither shows the row nor copies it back into a warmer tier.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { PROJECT, cleanEnvironment, createStore, put, restoreEnvironment, serve, uuid, type Answer, type Server, type Store } from "./helpers/two-people.js";
import { noteId } from "../src/deletion-note.js";

type Json = Record<string, any>;
const MAIN = "claude_memories", WARM = "memories_warm";
const A = uuid(1), B = uuid(2), C = uuid(3);
const TEXT = "the quarterly figures go to the finance folder";
const memory = (more: Json = {}): Json => ({ content: TEXT, type: "fact", project: PROJECT, created_at: "2026-01-02T03:04:05.000Z", ...more });

/** memory.memories_cold: id -> payload; the text is in the payload and in its own column. */
let rows: Map<string, Json>, down = false;
const LINKS = ["original_id", "original_ids", "source_memory_id"];
async function query(sql: string, p: any[] = []): Promise<Json> {
  if (/^\s*SET/i.test(sql) || !/memories_cold/.test(sql)) return { rows: [], rowCount: 0 };
  if (down) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  let found = [...rows].sort(([a], [b]) => (a < b ? -1 : 1));
  if (/similarity/.test(sql)) found = found.filter(([, x]) => String(x.content).includes(p[0]));
  else if (/\?\|/.test(sql)) {
    const fields: string[] = p.find((x) => Array.isArray(x) && x.some((f) => LINKS.includes(f) || f === "summarized_from")), from = p.find((x) => typeof x === "string");
    found = found.filter(([id, x]) => fields.some((f) => x[f] !== undefined) && (from === undefined || id >= from));
  } else found = found.filter(([id]) => id === p[0]);
  if (/^\s*DELETE/i.test(sql)) for (const [id] of found) rows.delete(id);
  if (/^\s*UPDATE/i.test(sql) && /payload = \$/.test(sql)) for (const [id] of found) rows.set(id, JSON.parse(p.find((x) => typeof x === "string" && x.startsWith("{"))));
  return { rows: found.map(([id, x]) => ({ id, qdrant_id: id, score: 0.9, content: x.content, payload: structuredClone(x) })), rowCount: found.length };
}

let store: Store, s: Server;
const start = async (env: Record<string, string> = {}): Promise<void> => {
  s = await serve(env);
  (await import("../src/postgres-cold.js")).setPoolForTests({ connect: async () => ({ query, release: () => {} }), query, on: () => {}, end: async () => {} } as never);
};
beforeEach(async () => { cleanEnvironment(); store = createStore(); store.install(); rows = new Map(); down = false; await start(); });
afterEach(async () => { await s.close(); store.restore(); restoreEnvironment(); });

const forget = (id: string, more: Json = {}): Promise<Answer> => s.call("memory_forget", { mode: "delete", confirm: true, memory_ids: [id], ...more });
const cascade = (id: string): Promise<Answer> => s.call("data_sovereignty", { operation: "cascading_delete", memory_id: id, jurisdiction: "eu" });
const recall = async (): Promise<string> => {
  const { text } = await s.call("memory_recall", { query: "quarterly figures", limit: 10, include_all_projects: true, verify_top: false });
  await new Promise((ok) => setTimeout(ok, 50)); // the copy into the warm tier runs after the answer
  return text;
};

describe("a full delete and the row in Postgres", () => {
  it.each([["memory_forget", forget], ["cascading_delete", cascade]] as const)("%s removes it, and recall does not bring it back", async (_tool, del) => {
    put(store, MAIN, A, memory()); rows.set(A, memory()); rows.set(B, memory({ content: "another note" }));
    const answer = await del(A);
    expect(answer.isError, answer.text).toBe(false);
    expect([...rows.keys()]).toEqual([B]);
    expect(answer.text).toMatch(/"postgres_cold"|memory\.memories_cold/); // named among what was deleted
    expect(await recall()).not.toContain("finance folder");
    expect(store.col(WARM).size).toBe(0);
  });

  it("a memory that is only there is found and deleted", async () => {
    rows.set(A, memory());
    expect((await forget(A)).json).toMatchObject({ success: true, deleted: [A], deleted_from: { [A]: ["postgres_cold"] } });
    expect(rows.size).toBe(0);
  });

  it("a row under another id goes too, and what is left in Qdrant under that id", async () => {
    put(store, MAIN, A, memory()); rows.set(B, memory({ original_id: A })); put(store, WARM, C, memory({ original_id: B }));
    const { json } = await forget(A);
    expect(json).toMatchObject({ success: true, copies_deleted: { [A]: expect.arrayContaining([{ collection: "postgres_cold", id: B }, { collection: "warm", id: C }]) } });
    expect([rows.size, store.col(WARM).size]).toEqual([0, 0]);
  });

  it("a summary there loses the section of the memory", async () => {
    put(store, MAIN, A, memory()); put(store, MAIN, B, memory({ content: "the printer is on the second floor" }));
    rows.set(C, memory({ content: `[SUMMARIZED from 2 memories]\n\n[1] ${TEXT}\n\n---\n\n[2] the printer is on the second floor`, is_summary: true, summarized_from: [A, B] }));
    const { json, text } = await forget(A);
    expect(json.success, text).toBe(true);
    expect(rows.get(C)).toMatchObject({ summarized_from: [B] });
    expect(rows.get(C)!.content).toContain("second floor");
    expect(rows.get(C)!.content).not.toContain("finance folder");
  });

  it.each([["with `collection`", { collection: "long_term" }], ["without a limit", {}]])("a source of a summary that has only a row there is still a memory: a delete %s", async (_name, limit) => {
    const part = "both in short\n\n---\n\nthe first\n\n---\n\nthe second", M = uuid(9), [F, G] = [uuid(7), uuid(8)];
    const at = (): void => {
      put(store, MAIN, A, memory({ content: "both in short", is_summary: true, summarized_from: [F, G] }));
      put(store, MAIN, C, memory({ content: `${part}\n\n---\n\nlater`, is_merged: true, source_ids: [M, B], source_lineage: [{ id: M, original_ids: [A, F, G], made_from_several: true }], section_sha256: [part, "later"].map((t) => `sha256:${createHash("sha256").update(t).digest("hex")}`) }));
    };
    at(); rows.set(F, memory({ content: "the first" }));
    const { json, text } = await forget(A, limit);
    expect(json, text).toMatchObject({ success: true, other_text_removed: [{ id: C, of: [G] }], sources_not_deleted: { [A]: [F] } });
    expect(rows.has(F)).toBe(true);
    store.empty(); at(); down = true;
    const r = await forget(A, limit);
    expect(r.json, r.text).toMatchObject({ success: false });
    expect(r.json).not.toHaveProperty("other_text_removed");
  });

  it("with `collection` it stays: the memory lives on", async () => {
    put(store, MAIN, A, memory()); rows.set(A, memory());
    expect((await forget(A, { collection: "long_term" })).json.success).toBe(true);
    expect(rows.has(A)).toBe(true);
    expect(await recall()).toContain("finance folder");
  });
});

describe("while Postgres does not answer", () => {
  it.each([["memory_forget", forget], ["cascading_delete", cascade]] as const)("%s is no success; recall refuses the row, and a repeat finishes", async (_tool, del) => {
    put(store, MAIN, A, memory()); rows.set(A, memory());
    down = true;
    const { json } = await del(A);
    expect(JSON.stringify(json.errors)).toMatch(/"postgres_cold"|memory\.memories_cold/);
    expect(json.success ?? json.gdpr_compliant).toBe(false);
    down = false;
    expect(await recall()).not.toContain("finance folder");
    expect(store.col(WARM).size).toBe(0);
    const again = await del(A);
    expect(again.json.success ?? again.json.gdpr_compliant, again.text).toBe(true);
    expect(rows.size).toBe(0);
  });

  it("a memory stored under the id after the delete is shown", async () => {
    down = true; await forget(A); down = false;
    rows.set(A, memory({ created_at: new Date(Date.now() + 60_000).toISOString() }));
    expect(await recall()).toContain("finance folder");
  });

  it("when the notes of the deletes cannot be read, recall leaves the rows out and says so", async () => {
    rows.set(A, memory());
    expect(await recall()).toContain("finance folder");
    store.col(WARM).clear();
    store.failRead = (c) => c === "audit_log";
    const text = await recall();
    expect(text).not.toContain("finance folder");
    expect(text).toMatch(/"component": "cold"/);
  });

  it("team mode: no note is left on a memory whose row cannot be read", async () => {
    await s.close(); await start({ BPM_PERSON: "bob" });
    rows.set(A, memory({ owner: "alice", visibility: "private" }));
    put(store, MAIN, B, memory({ owner: "bob", visibility: "private", summarized_from: [A], is_summary: true }));
    down = true;
    for (const del of [forget, cascade]) { await del(A); expect(store.col("audit_log").has(noteId(A))).toBe(false); }
  });
});
