// A delete by any id a memory has had. Hermetic: tests/helpers/qdrant-erasure-stub.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [A, B, C] = [1, 2, 3].map((n) => id(900 + n));
const TEXT = "the text that was read", OTHER = "another memory", LT = "claude_memories";
const OLD = new Date(Date.now() - 10 * 86_400_000).toISOString();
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

describe("a delete by an id the memory had before it was moved", () => {
  const forget = (x: string) => callTool("memory_forget", { mode: "delete", memory_ids: [x], confirm: true });
  const promote = async () => (await callTool("memory_promote", { memory_id: A, from_tier: "short_term", to_tier: "long_term", type: "fact" })).json.new_id as string;
  const holds = () => Object.entries(q.store).flatMap(([c, m]) => [...(m as Map<string, Json>)].filter(([, p]) => JSON.stringify(p).includes(TEXT)).map(([x]) => `${c}/${x}`));
  beforeEach(() => {
    q.col("short_term_memory").set(A, { content: TEXT, type: "fact", created_at: OLD, polarity: "neutral" });
    q.col(LT).set(B, { content: OTHER, created_at: OLD }).set(C, { content: "a third", created_at: OLD });
  });
  it("reaches a merge that was made after the move", async () => {
    q.searchHits[LT] = [await promote(), B, C];
    const r = await callTool("memory_organize", { operation: "cluster", action: "merge", query: "q", min_cluster_size: 2 });
    expect((await forget(A)).json?.success).toBe(true);
    expect(holds()).toEqual([]);
    expect(q.col(LT).get(r.json.merged_id)?.content).toContain(OTHER);
  });
  it("and by its new id reaches a summary that was made before the move", async () => {
    q.col("short_term_memory").set(B, { content: OTHER, created_at: OLD });
    const s = await callTool("memory_summarize", { memory_ids: [A, B], tier: "short_term" });
    expect(s.isError, s.text).toBeFalsy();
    const now = await promote();
    expect((await forget(now)).json?.success).toBe(true);
    expect(holds()).toEqual([]);
  });
  it("a summary that cannot be changed yet keeps the memory, and the same delete finds it the next time", async () => {
    q.col("short_term_memory").set(B, { content: OTHER, created_at: OLD });
    await callTool("memory_summarize", { memory_ids: [A, B], tier: "short_term" });
    const now = await promote();
    q.embedDown = true;
    const first = await forget(now);
    expect(first.json?.success, first.text).not.toBe(true);
    expect(q.col(LT).has(now)).toBe(true);
    q.embedDown = false;
    expect((await forget(now)).json?.success).toBe(true);
    expect(holds()).toEqual([]);
  });
  it("a delete of a copy leaves the memory it was copied from, and that memory's section", async () => {
    q.col(LT).set(A, { content: TEXT, created_at: OLD });
    await callTool("memory_summarize", { memory_ids: [A, B], tier: "long_term" });
    q.col("short_term_memory").clear();
    q.col("working_memory").set(id(950), { content: TEXT, original_id: A, original_ids: [A], source_memory_id: A });
    const summary = holds().find((x) => x !== `${LT}/${A}` && x.startsWith(LT));
    expect(summary).toBeTruthy();
    expect((await forget(id(950))).json?.success).toBe(true);
    expect(holds().sort()).toEqual([`${LT}/${A}`, summary].sort());
  });
  it("nor while another copy of it is left, when the original itself has moved on", async () => {
    q.col("short_term_memory").set(B, { content: OTHER, created_at: OLD });
    await callTool("memory_summarize", { memory_ids: [A, B], tier: "short_term" });
    const now = await promote();
    q.col("working_memory").set(id(950), { content: TEXT, original_id: A, original_ids: [A], source_memory_id: A });
    const before = holds().filter((x) => !x.startsWith("working_memory"));
    expect(before).toContain(`${LT}/${now}`);
    expect((await forget(id(950))).json?.success).toBe(true);
    expect(holds().sort()).toEqual(before.sort());
  });
  it("a merge of a merge loses only the section of the erased memory", async () => {
    const D = id(904);
    q.searchHits[LT] = [await promote(), B];
    const one = await callTool("memory_organize", { operation: "cluster", action: "merge", query: "q", min_cluster_size: 2 });
    q.col(LT).set(D, { content: "a fourth", created_at: OLD });
    q.searchHits[LT] = [one.json.merged_id, D];
    const two = await callTool("memory_organize", { operation: "cluster", action: "merge", query: "q", min_cluster_size: 2 });
    expect(q.col(LT).has(one.json.merged_id)).toBe(false);
    expect((await forget(A)).json?.success).toBe(true);
    expect(holds()).toEqual([]);
    expect(q.col(LT).get(two.json.merged_id)?.content).toBe(`${OTHER}\n\n---\n\na fourth`);
  });
  describe("a delete by the new id also removes what is left under an id from before the move", () => {
    const recalled = async () => JSON.stringify((await callTool("memory_recall", { query: "anything", limit: 10, include_all_projects: true })).json ?? {});
    it("a copy that recall made in the hot tier", async () => {
      q.col("memories_hot").set(A, { content: TEXT, type: "fact", project: "global", created_at: OLD, tier: "hot", promoted_from: "short_term", promoted_at: OLD });
      const now = await promote();
      q.searchHits["memories_hot"] = [A];
      expect(await recalled()).toContain(TEXT);
      expect((await forget(now)).json?.success).toBe(true);
      expect(holds()).toEqual([]);
      expect(await recalled()).not.toContain(TEXT);
    });
    it("a preload copy", async () => {
      q.col("working_memory").set(id(950), { content: TEXT, original_id: A, original_ids: [A], source_memory_id: A, created_at: OLD, preloaded_by_pattern: "p" });
      expect((await forget(await promote())).json?.success).toBe(true);
      expect(holds()).toEqual([]);
    });
    it("but a delete of a federation copy, as they were stored before, leaves its living source", async () => {
      q.col("short_term_memory").delete(A);
      q.col(LT).set(A, { content: TEXT, created_at: OLD }).set(id(970), { content: TEXT, original_id: A, original_ids: [A], sync_source: "here", federation_scope: "team" });
      expect((await forget(id(970))).json?.success).toBe(true);
      expect(holds()).toEqual([`${LT}/${A}`]);
    });
    it("after two moves", async () => {
      q.col("memories_hot").set(A, { content: TEXT, tier: "hot" });
      q.col(LT).set(id(960), { content: TEXT, original_id: id(959), original_ids: [A, id(959)], transferred_from: "warm" });
      q.col("short_term_memory").delete(A);
      q.col("working_memory").set(id(950), { content: TEXT, original_ids: [id(959)], source_memory_id: id(959) });
      expect((await forget(id(960))).json?.success).toBe(true);
      expect(holds()).toEqual([]);
    });
    it("but not the memory that a federation copy was made from, also when that copy has moved", async () => {
      q.col("short_term_memory").delete(A);
      q.col(LT).set(A, { content: TEXT, created_at: OLD });
      const [F, G] = [id(970), id(971)];
      q.col(LT).set(G, { content: TEXT, original_id: F, original_ids: [A, F], copied_ids: [A], federation_scope: "team", transferred_from: "warm" });
      q.col("memories_hot").set(F, { content: TEXT, tier: "hot" });
      expect((await forget(G)).json?.success).toBe(true);
      expect(holds()).toEqual([`${LT}/${A}`]);
    });
  });
  describe("an entry made later under an id from before the move is another memory", () => {
    const WORK = "working_memory", NEW = "the next note under the same name", QUOTE = `they wrote: ${NEW}`;
    const scratch = async (content: string) => {
      expect((await callTool("memory_scratch", { operation: "create", key: "k", content })).json.success).toBe(true);
      return [...q.col(WORK)].find(([, p]) => p.content === content)![0];
    };
    const move = async (x: string) => (await callTool("memory_promote", { memory_id: x, from_tier: "working", to_tier: "long_term", type: "fact" })).json.new_id as string;
    /** A scratch entry that was promoted ten days ago; its name is in use again, so there is an entry under its old id. */
    const reuse = async () => {
      const old = await scratch(TEXT);
      q.col(WORK).get(old)!.created_at = OLD;
      const kept = await move(old);
      expect(q.col(LT).get(kept)?.created_at).toBe(OLD);
      expect(await scratch(NEW)).toBe(old);
      return { old, kept };
    };
    beforeEach(() => { q.col("short_term_memory").clear(); });
    it("it stays, and so does a text that quotes it", async () => {
      const { old, kept } = await reuse();
      q.col("audit_log").set(id(980), { action: "note", details: { reason: QUOTE }, timestamp: OLD });
      expect((await forget(kept)).json?.success).toBe(true);
      expect([holds(), q.col(WORK).get(old)?.content, q.col("audit_log").get(id(980))?.details.reason]).toEqual([[], NEW, QUOTE]);
    });
    it("it is not taken for one that is being deleted: it can still be promoted", async () => {
      const { old, kept } = await reuse();
      await forget(kept);
      expect(q.col(LT).get(await move(old))?.content).toBe(NEW);
    });
    it("what was promoted from it stays too", async () => {
      const { old, kept } = await reuse();
      const second = await move(old);
      expect((await forget(kept)).json?.success).toBe(true);
      expect([holds(), q.col(LT).get(second)?.content]).toEqual([[], NEW]);
    });
    it("it stays when the delete stops halfway and is repeated", async () => {
      const { old, kept } = await reuse();
      q.col("memories_hot").set(kept, { content: TEXT, created_at: OLD });
      q.failWrite = (c, op) => c === "memories_hot" && op === "delete";
      expect((await forget(kept)).json?.success).not.toBe(true);
      q.failWrite = () => false;
      expect((await forget(kept)).json?.success).toBe(true);
      expect([holds(), q.col(WORK).get(old)?.content]).toEqual([[], NEW]);
    });
    it("a real copy next to the later entry stays with it, and the answer names the id", async () => {
      const { old, kept } = await reuse();
      q.col("memories_hot").set(old, { content: TEXT, created_at: OLD, tier: "hot" });
      const r = await forget(kept);
      expect(r.json?.success).toBe(true);
      expect(r.text).toContain("newer_left");
      expect(r.text).toContain(old);
      expect([q.col(LT).has(kept), holds(), q.col(WORK).get(old)?.content]).toEqual([false, [`memories_hot/${old}`], NEW]);
    });
    it.each([["missing", undefined], ["not a date", "last week"]])("a date that is %s, on either side, does not make it the same memory: it stays and is named", async (_n, created_at) => {
      for (const side of ["entry", "memory"]) {
        const { old, kept } = await reuse();
        const p = side === "entry" ? q.col(WORK).get(old)! : q.col(LT).get(kept)!;
        if (created_at === undefined) delete p.created_at; else p.created_at = created_at;
        const r = await forget(kept);
        expect(r.json?.success).toBe(true);
        expect(r.text).toContain("newer_left");
        expect([side, q.col(LT).has(kept), q.col(WORK).get(old)?.content, holds()]).toEqual([side, false, NEW, []]);
        q.col(WORK).clear();
        q.col("audit_log").clear();
      }
    });
    it("a delete limited to one collection leaves a summary of the later entry there", async () => {
      const { old, kept } = await reuse();
      q.col(WORK).set(B, { content: OTHER, created_at: OLD });
      const s = await callTool("memory_summarize", { memory_ids: [old, B], tier: "working" });
      expect(s.isError, s.text).toBeFalsy();
      await move(old);
      const before = JSON.stringify([...q.col(WORK)]);
      expect(before).toContain(NEW);
      await callTool("memory_forget", { mode: "delete", memory_ids: [kept], collection: "working", confirm: true });
      expect(JSON.stringify([...q.col(WORK)])).toBe(before);
    });
    it("a delete limited to one collection does not follow the ids that another memory with this id had elsewhere", async () => {
      q.col("memories_warm").set(A, { content: TEXT, created_at: OLD }).set(B, { content: OTHER, created_at: OLD });
      q.col("memories_hot").set(A, { content: OTHER, created_at: OLD, original_id: B, original_ids: [B], transferred_from: "warm" });
      expect((await callTool("memory_forget", { mode: "delete", memory_ids: [A], collection: "warm", confirm: true })).json?.success).toBe(true);
      expect([...q.col("memories_warm").keys()]).toEqual([B]);
    });
    it("a delete by its own id removes it", async () => {
      const { old } = await reuse();
      expect((await forget(old)).json?.success).toBe(true);
      expect(q.col(WORK).has(old)).toBe(false);
    });
  });
});
