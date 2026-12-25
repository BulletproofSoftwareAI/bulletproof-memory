// Recall deletes an expired memory after its search. Between the two, a rollback may retire the memory, an operator
// may pin it, or its date may move: then it stays. The same holds in the Qdrant tiers and for the row in Postgres.
// No real Postgres: the fake table evaluates the conditions of a DELETE one by one and refuses one it does not know.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROJECT, cleanEnvironment, createStore, put, restoreEnvironment, serve, uuid, type Server, type Store } from "./helpers/one-server.js";

type Json = Record<string, any>;
const X = uuid(1), PAST = "2025-02-01T00:00:00.000Z", FUTURE = "2999-01-01T00:00:00.000Z";
const RETIRED = { status: "retired", retired_by_rollback: "rb-1" };
const memory = (more: Json = {}): Json => ({ content: "the quarterly figures go to the finance folder", type: "fact", project: PROJECT, created_at: "2025-01-02T03:04:05.000Z", expires_at: PAST, ...more });

/** What each condition means for a payload, as Postgres reads it. */
const CONDITIONS: Array<[string, (p: Json, params: any[]) => boolean]> = [
  ["qdrant_id = $1", () => true], // applied by the caller
  ["coalesce(content, payload->>'content') IS NOT DISTINCT FROM $2::text", (p, params) => p.content === params[1]],
  ["payload->'pinned' IS DISTINCT FROM 'true'::jsonb", (p) => p.pinned !== true],
  ["payload->>'status' IS DISTINCT FROM 'retired'", (p) => p.status !== "retired"],
  ["jsonb_typeof(payload->'retired_by_rollback') IS DISTINCT FROM 'string'", (p) => typeof p.retired_by_rollback !== "string"],
  ["CASE WHEN payload->>'expires_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' AND pg_input_is_valid(payload->>'expires_at', 'timestamptz') THEN (payload->>'expires_at')::timestamptz < now() ELSE false END",
    (p) => validDate(p.expires_at) && new Date(p.expires_at) < new Date()],
];
/** A date that Postgres takes: unlike new Date(), it refuses February 31. */
const validDate = (d: unknown): boolean => {
  const m = typeof d === "string" ? /^(\d{4})-(\d{2})-(\d{2})/.exec(d) : null;
  return m !== null && !Number.isNaN(Date.parse(d as string)) && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDate() === +m[3];
};
function meets(sql: string, p: Json, params: any[]): boolean {
  let left = sql.replace(/\s+/g, " ").replace(/^.*? WHERE /, ""), ok = true;
  for (const [text, holds] of CONDITIONS) if (left.includes(text)) { left = left.replace(text, ""); ok &&= holds(p, params); }
  if (left.replace(/\bAND\b/g, "").trim() !== "") throw new Error(`the fake table does not know: ${left}`);
  return ok;
}

let rows: Map<string, Json>, deletes: number, between: (() => void) | null, readAgain: boolean;
const LINKS = ["original_id", "original_ids", "source_memory_id", "summarized_from"];
async function query(sql: string, p: any[] = []): Promise<Json> {
  if (/^\s*SET/i.test(sql) || !/memories_cold/.test(sql)) return { rows: [], rowCount: 0 };
  let found = [...rows];
  if (/similarity/.test(sql)) found = found.filter(([, x]) => String(x.content).includes(p[0]));
  else if (/\?\|/.test(sql)) found = found.filter(([, x]) => LINKS.some((f) => x[f] !== undefined));
  else found = found.filter(([id]) => id === p[0]);
  if (/^\s*DELETE/i.test(sql)) {
    deletes++;
    found = found.filter(([, x]) => meets(sql, x, p));
    for (const [id] of found) rows.delete(id);
  }
  const answer = { rows: found.map(([id, x]) => ({ id, qdrant_id: id, score: 0.9, content: x.content, payload: structuredClone(x) })), rowCount: found.length };
  if (/similarity/.test(sql) && found.length > 0) { between?.(); between = null; }
  return answer;
}

let store: Store, s: Server;
beforeEach(async () => {
  cleanEnvironment(); store = createStore(); store.install();
  rows = new Map(); deletes = 0; between = null; readAgain = false;
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input), search = /\/collections\/([^/]+)\/points\/search/.exec(url);
    const answer = await inner(input, init);
    if (search && store.col(search[1]).has(X)) { between?.(); between = null; } // the hit is in the answer already
    if (/\/points(\?|$|\/0)/.test(url) && `${url}${init?.body ?? ""}`.includes(X) && init?.method !== "PUT") readAgain = true;
    return answer;
  }) as typeof fetch;
  s = await serve({});
  (await import("../src/postgres-cold.js")).setPoolForTests({ connect: async () => ({ query, release: () => {} }), query, on: () => {}, end: async () => {} } as never);
});
afterEach(async () => { await s.close(); store.restore(); restoreEnvironment(); });

interface Tier { seed: (p: Json) => void; now: () => Json | undefined; change: (more: Json) => void; tried: () => boolean }
const qdrant = (c: string): Tier => ({
  seed: (p) => put(store, c, X, p),
  now: () => store.col(c).get(X),
  change: (more) => { store.col(c).set(X, { ...store.col(c).get(X), ...more }); },
  tried: () => readAgain,
});
const TIERS: Array<[string, Tier]> = [
  ["long-term", qdrant("claude_memories")], ["warm", qdrant("memories_warm")], ["hot", qdrant("memories_hot")],
  ["cold", { seed: (p) => { rows.set(X, p); }, now: () => rows.get(X), change: (more) => { rows.set(X, { ...rows.get(X), ...more }); }, tried: () => deletes > 0 }],
];
const recall = () => s.call("memory_recall", { query: "quarterly figures", limit: 10, include_all_projects: true, verify_top: false });
const settled = () => new Promise((ok) => setTimeout(ok, 100));
const audited = (): number => [...store.col("audit_log").values()].filter((p) => p.action === "expire").length;

describe.each(TIERS)("an expired memory in the %s tier", (name, tier) => {
  it.each([
    ["nothing marks it", {}],
    ["its marks are null", { status: null, retired_by_rollback: null, pinned: null }],
  ])("goes, with an audit entry, when %s", async (_n, more) => {
    tier.seed(memory(more));
    await recall();
    await vi.waitFor(() => { expect(tier.now()).toBeUndefined(); expect(audited()).toBe(1); }, 5_000);
  });

  it.each([["retired", RETIRED], ["pinned", { pinned: true }]])("stays when it was %s before the recall", async (_n, more) => {
    tier.seed(memory(more));
    await recall();
    await settled();
    expect(tier.now()).toMatchObject(more);
    expect(audited()).toBe(0);
  });

  it.each<[string, Json]>([
    ["retired", RETIRED],
    ["given only the status of a retired one", { status: "retired" }],
    ["given only the id of a rollback", { retired_by_rollback: "rb-1" }],
    ["pinned", { pinned: true }],
    ["given a later date", { expires_at: FUTURE }],
    ["left without a date", { expires_at: null }],
    ["given something that is no date", { expires_at: "soon" }],
    ...(name === "cold" ? [["given a date that does not exist", { expires_at: "2025-02-31T00:00:00.000Z" }] as [string, Json]] : []),
  ])("stays when it is %s after the search", async (_n, more) => {
    tier.seed(memory());
    between = () => { readAgain = false; tier.change(more); };
    await recall();
    await vi.waitFor(() => expect(tier.tried()).toBe(true), 5_000); // recall did set out to delete it
    await settled();
    expect(between).toBeNull();
    expect(tier.now()).toMatchObject(more);
    expect(audited()).toBe(0);
  });
});

it.each(["claude_memories", "memories_warm", "memories_hot"])("an expired memory in %s stays when it is retired after the last read, just before the delete request", async (c) => {
  put(store, c, X, memory());
  let marked = 0;
  store.onChange = (collection, op) => { if (collection === c && op === "delete" && marked++ === 0) store.col(c).set(X, { ...store.col(c).get(X), ...RETIRED }); };
  await recall();
  await vi.waitFor(() => expect(marked).toBeGreaterThan(0), 5_000); // the delete request was sent
  await settled();
  expect(store.col(c).get(X)).toMatchObject(RETIRED);
  expect(audited()).toBe(0);
});

it("a deliberate forget removes a retired memory from the cold tier too", async () => {
  rows.set(X, memory(RETIRED));
  const { json, text } = await s.call("memory_forget", { mode: "delete", confirm: true, memory_ids: [X] });
  expect(json, text).toMatchObject({ success: true, deleted: [X] });
  expect(rows.size).toBe(0);
});
