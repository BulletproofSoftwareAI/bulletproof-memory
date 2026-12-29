// The TTL sweep as n8n runs it: from its trigger to its end, node by node along its connections. Every single node was
// right for a long time, and the output of the loop led nowhere. What it may remove: docs/ADMINISTRATOR.md.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync } from "node:fs";
import { noteEntry, noteId } from "../src/deletion-note.js";
import { loadWorkflow, runWorkflow, workflowFile, type Options } from "./helpers/workflow-run.js";
import { createQdrantStub, QDRANT_URL, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

type Json = Record<string, any>;
const TTL = "memory-ttl-sweep-daily-0300-utc.json", LT = "claude_memories";
// Recall treats an expired record of these as gone, and it can be pinned or is a scratch entry. The tools of the other four go on returning theirs, and nobody can pin one.
const SWEPT = [LT, "short_term_memory", "working_memory"], LAST = "working_memory";
const OTHERS = ["learnings", "procedures", "trajectories", "episodes", "memories_warm", "memories_hot", "memories_cold", "session_transcripts"];
const PAST = "2020-01-01T00:00:00.000Z", FUTURE = "2999-01-01T00:00:00.000Z", OLD = "2019-01-01T00:00:00.000Z";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, [A, B, C] = [901, 902, 903].map(id);
let q: QdrantStub;
beforeAll(() => { vi.stubEnv("QDRANT_URL", QDRANT_URL); });
afterAll(() => { vi.unstubAllEnvs(); });
beforeEach(() => { q = createQdrantStub(); q.install(); });
afterEach(() => { q.restore(); });
/** It needs no memory server. */
const sweep = (opts: Options = {}) => runWorkflow(TTL, { url: "http://127.0.0.1:1", key: "k", close: async () => {} }, opts);
const mem = (more: Json = {}): Json => ({ content: "one", created_at: OLD, expires_at: PAST, ...more });

describe("the TTL sweep, along its connections", () => {
  it("removes what has expired in each of its collections, and nothing else", async () => {
    for (const c of SWEPT) q.col(c).set(A, mem()).set(B, mem({ expires_at: FUTURE })).set(C, { content: "three", created_at: OLD });
    for (const c of OTHERS) q.col(c).set(A, mem());
    await sweep();
    expect(SWEPT.map((c) => [c, [...q.col(c).keys()]])).toEqual(SWEPT.map((c) => [c, [B, C]]));
    expect(OTHERS.map((c) => q.col(c).size)).toEqual(OTHERS.map(() => 1));
  });
  it.each<[string, Json]>([
    ["pinned", { pinned: true }], ["held for the operator", { quarantine_status: "quarantined" }], ["not finished yet", { unfinished_until: FUTURE }],
    ["hidden by a rollback", { retired_by_rollback: "rb" }], ["retired by its status", { status: "retired" }], ["with a date that is none", { expires_at: "soon" }], ["with a date that is no text", { expires_at: 1 }],
  ])("leaves one that is %s", async (_what, more) => {
    q.col(LT).set(A, mem(more)).set(B, mem());
    await sweep();
    expect(q.col(LT).get(A)).toEqual(mem(more));
    expect(q.col(LT).has(B)).toBe(false);
  });
  it("leaves one that is being deleted, and goes on with the next collection", async () => {
    q.col(LT).set(A, mem()); q.col(LAST).set(B, mem()); q.col("audit_log").set(noteId(A), noteEntry(A, [A], new Date().toISOString()));
    await sweep();
    expect([q.col(LT).size, q.col(LAST).size]).toEqual([1, 0]);
  });
  it.each<[string, Json]>([["given more time", { expires_at: FUTURE }], ["pinned", { pinned: true }], ["edited", { content: "two" }], ["held", { quarantine_status: "quarantined" }], ["begun to be written anew", { unfinished_until: FUTURE }]])(
    "looks again as it removes: one %s since it was read stays", async (_what, more) => {
      q.col(LT).set(A, mem()).set(B, mem());
      await sweep({ before: (n) => { const now = q.col(LT).get(A); if (n === "Delete Expired" && now) Object.assign(now, more); } });
      expect([...q.col(LT).keys()]).toEqual([A]);
    });
  it("finds expired ones behind more than a page of others, and removes all of them", async () => {
    for (let i = 0; i < 1100; i++) q.col(LT).set(id(i), mem(i % 2 ? { pinned: true } : { expires_at: FUTURE }));
    for (let i = 2000; i < 2250; i++) q.col(LT).set(id(i), mem());
    await sweep();
    expect(q.col(LT).size).toBe(1100);
  });
  it.each([["newer", "2019-02-01T00:00:00.000Z"], ["older", "2018-01-01T00:00:00.000Z"]])("after the exact dedup, the copy without a date is still there when the one with a date is %s", async (_n, created_at) => {
    q.col(LT).set(A, mem({ sensitivity: "sensitive", created_at })).set(B, { content: "one", created_at: OLD, sensitivity: "internal" });
    await runWorkflow("memory-exact-dedup-daily-2am.json", { url: "http://127.0.0.1:1", key: "k", close: async () => {} });
    await sweep();
    expect([...q.col(LT).keys()]).toEqual([B]);
  });
  it("the exact dedup removes nothing when the copy that would stay gets a date meanwhile", async () => {
    const run = async (at: number): Promise<number> => { // the date comes right before this read of the collection; how many reads there were before the removal
      q.col(LT).clear(); q.col(LT).set(A, { content: "one", created_at: "2019-02-01T00:00:00.000Z" }).set(B, { content: "one", created_at: OLD });
      let reads = 0, removed = 0;
      q.failRead = (c) => { if (c === LT && ++reads === at) q.col(LT).set(A, { ...q.col(LT).get(A)!, expires_at: FUTURE }); return false; };
      q.onDelete = (c) => { if (c === LT) removed ||= reads; };
      await runWorkflow("memory-exact-dedup-daily-2am.json", { url: "http://127.0.0.1:1", key: "k", close: async () => {} });
      return removed;
    };
    const last = await run(0);
    expect([last > 1, q.col(LT).size]).toEqual([true, 1]); // without a date it does remove one
    await run(last);
    expect([...q.col(LT).keys()].sort()).toEqual([A, B]);
  });
  it("a collection that does not exist does not end the run", async () => {
    q.missing.add("short_term_memory"); q.col(LAST).set(A, mem());
    await sweep();
    expect(q.col(LAST).size).toBe(0);
  });
  it("the run fails when a collection cannot be read, or the removal is refused", async () => {
    q.col(LT).set(A, mem());
    q.failRead = (c) => c === LT;
    await expect(sweep()).rejects.toMatchObject({ status: 500 });
    q.failRead = () => false; q.failWrite = (c, op) => c === LT && op === "delete";
    await expect(sweep()).rejects.toMatchObject({ status: 500 });
    expect(q.col(LT).size).toBe(1);
  });
  it("the draft is the published version", () => {
    const wf = loadWorkflow(TTL);
    expect([wf.nodes, wf.connections]).toEqual([wf.activeVersion.nodes, wf.activeVersion.connections]);
  });
});

describe("every workflow with a loop", () => {
  it("leaves the loop node by its second output, and comes back to it", () => {
    const loops: string[] = [];
    for (const name of readdirSync(workflowFile("")).filter((f) => f.endsWith(".json"))) {
      const wf = loadWorkflow(name);
      for (const v of [wf, wf.activeVersion].filter((x) => x?.nodes) as Json[]) for (const n of v.nodes.filter((x: Json) => String(x.type).endsWith(".splitInBatches"))) {
        const seen = new Set<string>(), left: string[] = (v.connections[n.name]?.main?.[1] ?? []).map((x: Json) => x.node);
        while (left.length > 0) {
          const at = left.pop()!;
          if (seen.has(at)) continue;
          seen.add(at);
          if (at !== n.name) for (const o of v.connections[at]?.main ?? []) left.push(...(o ?? []).map((x: Json) => x.node));
        }
        expect([name, n.name, seen.has(n.name)]).toEqual([name, n.name, true]);
        loops.push(name);
      }
    }
    expect(loops).toContain(TTL);
  });
});
