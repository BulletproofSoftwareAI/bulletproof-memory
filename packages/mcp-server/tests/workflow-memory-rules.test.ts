// The workflows write to the store themselves, so they follow the server's rules: leave a memory alone that is being
// deleted, change or remove one only as it was read, keep no text of it, and say which version ran.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { noteEntry, noteId } from "../src/deletion-note.js";
import { ERASURE_COLLECTIONS } from "../src/erasure.js";
import { createQdrantStub, QDRANT_URL, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

type Json = Record<string, any>;
const file = (name: string) => fileURLToPath(new URL(`../../../workflows/${name}`, import.meta.url));
const load = (name: string): Json => JSON.parse(readFileSync(file(name), "utf8"));
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [A, B, C] = [id(901), id(902), id(903)], LT = "claude_memories", PAST = "2020-01-01T00:00:00Z", OLD = "2019-01-01T00:00:00.000Z";
let q: QdrantStub;
beforeEach(() => { q = createQdrantStub(); q.install(); });
afterEach(() => q.restore());

/** Runs the nodes of a published workflow in the given order, each on what the one before gave. */
const nodes = (wf: Json) => (wf.activeVersion?.nodes ?? wf.nodes) as Json[];
const request = async (o: Json) => {
  const url = String(o.url).replace("http://qdrant:6333", QDRANT_URL);
  const r = await fetch(url, { method: o.method, body: typeof o.body === "string" ? o.body : JSON.stringify(o.body) });
  const body = await r.json();
  if (!r.ok) throw Object.assign(new Error(`Request failed with status code ${r.status}`), { statusCode: r.status, response: { status: r.status } });
  return body;
};
async function run(wf: Json, name: string, input: Json, seen: Record<string, Json> = {}, httpRequest = request): Promise<Json[]> {
  const n = nodes(wf).find((x) => x.name === name)!;
  const ctx: Json = { $json: input, $env: { QDRANT_API_KEY: "k" }, helpers: { httpRequest }, console, $input: { first: () => ({ json: input }), all: () => (Array.isArray(input) ? input : [input]).map((json: Json) => ({ json })) }, $: (x: string) => ({ first: () => ({ json: seen[x] }) }) };
  if (n.type.endsWith(".code")) return (await vm.runInNewContext(`(async () => {${n.parameters.jsCode}\n})()`, ctx)).map((x: Json) => x.json);
  const expr = (s: string) => (s.startsWith("=") ? s.slice(1).replace(/\{\{([\s\S]+?)\}\}/g, (_m, e) => { const v = vm.runInNewContext(e, ctx); return typeof v === "string" ? v : JSON.stringify(v); }) : s);
  return [await request({ method: n.parameters.method, url: expr(n.parameters.url), body: expr(n.parameters.jsonBody) })];
}
const note = (x: string, at = new Date().toISOString()) => q.col("audit_log").set(noteId(x), noteEntry(x, [x], at));

describe("ttl sweep", () => {
  const wf = load("memory-ttl-sweep-daily-0300-utc.json");
  const sweep = async (between: () => void = () => {}) => {
    const each = { collection: LT };
    const [found] = await run(wf, "Scroll Collection", each);
    const [filtered] = await run(wf, "Filter Expired", found, { "Each Collection": each });
    between();
    if (filtered.count > 0) await run(wf, "Delete Expired", filtered);
    return filtered;
  };
  beforeEach(() => { q.col(LT).set(A, { content: "one", expires_at: PAST, created_at: OLD }).set(B, { content: "two", expires_at: PAST, created_at: OLD }).set(C, { content: "three", created_at: OLD }); });
  it("removes what has expired", async () => {
    await sweep();
    expect([...q.col(LT).keys()]).toEqual([C]);
  });
  it("leaves one that is being deleted: the delete needs its text", async () => {
    note(A);
    await sweep();
    expect([...q.col(LT).keys()]).toEqual([A, C]);
  });
  it("removes one made after a delete under the same id", async () => {
    note(A, "2018-01-01T00:00:00Z");
    await sweep();
    expect([...q.col(LT).keys()]).toEqual([C]);
  });
  it("leaves one that got more time, or was pinned or edited, since it was read", async () => {
    await sweep(() => { q.col(LT).get(A)!.expires_at = "2999-01-01T00:00:00Z"; q.col(LT).get(B)!.pinned = true; });
    expect([...q.col(LT).keys()]).toEqual([A, B, C]);
    delete q.col(LT).get(B)!.pinned; q.col(LT).get(A)!.expires_at = PAST;
    await sweep(() => { q.col(LT).get(A)!.content = "edited"; });
    expect([...q.col(LT).keys()]).toEqual([A, C]);
  });
  it("removes nothing when the notes cannot be read", async () => {
    q.failRead = (c) => c === "audit_log";
    await expect(sweep()).rejects.toThrow(/500/);
    expect(q.col(LT).size).toBe(3);
  });
  it("passes on no text of a memory", async () => {
    expect(JSON.stringify(await sweep())).not.toMatch(/"preview"/);
  });
  it("says which version ran, once per workflow, also when nobody has yet", async () => {
    q.missing.add("workflow_runs");
    for (let i = 0; i < 2; i++) await run(wf, "List Collections", {});
    expect([...q.col("workflow_runs").values()]).toEqual([{ workflow: wf.name, version: "3.5.1", ran_at: expect.any(String) }]);
  });
});

describe("exact dedup", () => {
  const wf = load("memory-exact-dedup-daily-2am.json"), SAME = "the same words twice in the store", S = id(904);
  const cycle = async () => (await run(wf, "Dedup Cycle", {}))[0];
  beforeEach(() => { q.col(LT).set(A, { content: SAME, tags: ["x", "y"], created_at: OLD }).set(B, { content: SAME, created_at: OLD }).set(C, { content: "another", created_at: OLD }); });
  it("keeps the richest copy, which records the id of the other", async () => {
    const r = await cycle();
    expect([[...q.col(LT).keys()], r.deleted[LT], r.errors]).toEqual([[A, C], 1, []]);
    expect(q.col(LT).get(A)?.original_ids).toEqual([B]);
  });
  it("a delete of the one that stays finds what was built from the other", async () => {
    q.col(LT).set(S, { content: `[1] ${SAME}`, is_summary: true, summarized_from: [B], created_at: OLD });
    await cycle();
    const { eraseMemory, ALL_ERASURE_COLLECTIONS } = await import("../src/erasure.js");
    await eraseMemory(A, q.deps(), [...ALL_ERASURE_COLLECTIONS]);
    expect(JSON.stringify([...q.col(LT)])).not.toContain(SAME);
  });
  it.each([["the one that would go", B], ["the one that would stay", A]])("changes nothing while %s is being deleted", async (_n, x) => {
    note(x);
    await cycle();
    expect([q.col(LT).size, q.col(LT).get(A)?.original_ids]).toEqual([3, undefined]);
  });
  it.each([["unfinished_until", "2999-01-01T00:00:00Z"], ["retired_by_rollback", "rb"], ["quarantine_status", "quarantined"]])("does not count one with %s", async (k, v) => {
    q.col(LT).get(A)![k] = v;
    await cycle();
    expect(q.col(LT).size).toBe(3);
  });
  it.each([["the richer copy", A], ["the other copy", B]])("does not count %s when it has an expiry date: what outlives it must stay", async (_n, x) => {
    q.col(LT).get(x)!.expires_at = "2999-01-01T00:00:00Z";
    const r = await cycle();
    expect([q.col(LT).size, r.deleted[LT], r.errors]).toEqual([3, 0, []]);
  });
  it("still removes one of two copies without a date beside one that has a date", async () => {
    q.col(LT).set(S, { content: SAME, tags: ["x", "y", "z"], created_at: OLD, expires_at: "2999-01-01T00:00:00Z" });
    await cycle();
    expect([...q.col(LT).keys()].sort()).toEqual([A, C, S].sort());
  });
  it.each([["was given an expiry date", (p: Json) => { p.expires_at = "2999-01-01T00:00:00Z"; }], ["was edited", (p: Json) => { p.content = "edited"; }], ["went to another project", (p: Json) => { p.project = "other"; }],
    ["was retired", (p: Json) => { p.retired_by_rollback = "rb"; }], ["was removed", null]] as Array<[string, ((p: Json) => void) | null]>)("removes nothing when the one that stays %s meanwhile", async (_n, change) => {
    q.failRead = (c) => { if (c === "memories_cold") { if (change) change(q.col(LT).get(A)!); else q.col(LT).delete(A); } return false; }; // the last thing it looks at before the copies
    const r = await cycle();
    expect([q.col(LT).has(B), q.col(LT).get(A)?.original_ids, r.deleted[LT], r.errors.length]).toEqual([true, undefined, 0, 1]);
  });
  it.each([["edited", { content: "edited" }], ["pinned", { pinned: true }], ["moved to another project", { project: "other" }], ["made a procedure", { type: "procedure" }], ["shared", { visibility: "project" }], ["given an owner", { owner: "ana" }]])("leaves one that was %s meanwhile, and says so", async (_n, change) => {
    let done = false;
    q.onChange = (c, op) => { if (!done && c === LT && op === "delete") { done = true; Object.assign(q.col(LT).get(B)!, change); } };
    const r = await cycle();
    expect([done, q.col(LT).size, r.deleted[LT], r.errors.length]).toEqual([true, 3, 0, 1]);
    expect(r.errors[0]).toMatch(new RegExp(`${B}.*${A}`));
    // It is still a memory, so the one that stays does not list it as replaced: a delete of that one leaves it.
    const listed = q.col(LT).get(A)?.original_ids ?? [];
    const { eraseMemory, ALL_ERASURE_COLLECTIONS } = await import("../src/erasure.js");
    await eraseMemory(A, q.deps(), [...ALL_ERASURE_COLLECTIONS]);
    expect([q.col(LT).has(A), q.col(LT).has(B), listed]).toEqual([false, true, []]);
  });
  it.each([
    ["a project and a text that only join to the same", { project: "alpha", content: "beta\u0000gamma", tags: ["x"] }, { project: "alpha\u0000beta", content: "gamma" }],
    ["a text that ends like the mark of an owner", { content: 'log\u0000["ana",true,false]', tags: ["x"] }, { content: "log", owner: "ana", owner_assurance: "verified", visibility: "private" }],
  ])("leaves two memories that differ: %s", async (_n, one, other) => {
    const [X, Y] = [id(921), id(922)];
    q.col(LT).set(X, { ...one, created_at: OLD }).set(Y, { ...other, created_at: OLD });
    const r = await cycle();
    expect([q.col(LT).has(X), q.col(LT).has(Y), q.col(LT).get(X)?.original_ids, q.col(LT).get(Y)?.original_ids, r.deleted[LT]]).toEqual([true, true, undefined, undefined, 1]);
  });
  it("says so when the one that stays could not take the other off its list", async () => {
    let done = false, writes = 0;
    q.onChange = (c, op) => { if (!done && c === LT && op === "delete") { done = true; q.col(LT).get(B)!.content = "edited"; } };
    q.failWrite = (c, op) => c === LT && op === "payload" && ++writes > 1;
    const r = await cycle();
    expect([q.col(LT).has(B), q.col(LT).get(A)?.original_ids, r.errors]).toEqual([true, [B], [expect.stringMatching(new RegExp(`${B}.*${A}.*lists it as replaced`))]]);
  });
  it("takes off its list only the copy that stayed", async () => {
    const D = id(905);
    q.col(LT).set(D, { content: SAME, created_at: PAST });
    let done = false;
    q.onChange = (c, op) => { if (!done && c === LT && op === "delete") { done = true; q.col(LT).get(B)!.pinned = true; } };
    const r = await cycle();
    const gone = [B, D].filter((x) => !q.col(LT).has(x));
    expect([gone.length, q.col(LT).get(A)?.original_ids, r.errors.length]).toEqual([1, gone, 1]);
  });
  it("names both copies when the delete fails, and the next run removes the one that stayed", async () => {
    q.failWrite = (c, op) => c === LT && op === "delete";
    const r = await cycle();
    expect([r.deleted[LT], q.col(LT).has(B), r.errors]).toEqual([0, true, [expect.stringMatching(new RegExp(`${B}.*${A}`))]]);
    expect(q.col(LT).get(A)?.original_ids ?? []).toEqual([]); // it is seen to be still there, so it is not listed as replaced
    q.failWrite = () => false;
    expect([(await cycle()).errors, q.col(LT).has(B), q.col(LT).get(A)?.original_ids]).toEqual([[], false, [B]]);
  });
  it("removes nothing when the copy that stays could not record the other, and names both", async () => {
    q.failWrite = (c, op) => c === LT && op === "payload";
    const r = await cycle();
    expect([q.col(LT).has(A), q.col(LT).has(B), r.deleted[LT], r.errors]).toEqual([true, true, 0, [expect.stringMatching(new RegExp(`${B}.*${A}`))]]);
  });
  it("names the pair that was changed also when the run ends with an error at the next pair", async () => {
    const [D, E] = [id(911), id(912)];
    q.col(LT).set(D, { content: "a second pair", tags: ["x"], created_at: OLD }).set(E, { content: "a second pair", created_at: OLD });
    q.failRead = (c) => { if (c === "memories_cold") q.col(LT).get(A)!.content = "edited"; return false; };
    q.failWrite = (c, op) => c === LT && op === "delete";
    const r = await cycle();
    expect([q.col(LT).size, r.errors]).toEqual([5, [expect.stringMatching(new RegExp(`${B}.*${A}`)), expect.stringMatching(new RegExp(`${E}.*${D}`))]]);
  });
  /** The store, with something that happens right after the removal of B. */
  const after = (then: () => void) => async (o: Json) => { const r = await request(o); if (String(o.url).includes(`/${LT}/points/delete`)) then(); return r; };
  it.each([["the answer to the removal is lost", () => { throw new Error("socket hang up"); }], ["it cannot be read whether it is gone", () => { q.failRead = (c) => c === LT; }]])("names both copies when %s", async (_n, then) => {
    const [r] = await run(wf, "Dedup Cycle", {}, {}, after(then));
    expect(q.col(LT).has(B)).toBe(false);
    expect(r.errors).toEqual([expect.stringMatching(new RegExp(`^${LT}: .*${B}.*${A}`))]);
  });
  it("removes nothing when a later memory has the id of the one that stays", async () => {
    q.failRead = (c) => { if (c === "memories_cold") q.col(LT).set(A, { content: SAME, created_at: "2026-12-01T00:00:00Z" }); return false; };
    const r = await cycle();
    expect([q.col(LT).has(B), r.deleted[LT], r.errors]).toEqual([true, 0, [expect.stringMatching(new RegExp(`${B}.*${A}`))]]);
  });
  it.each([["no date", undefined], ["a date that cannot be read", "yesterday"]])("leaves both copies, and counts them, when the one that would stay has %s", async (_n, created_at) => {
    q.col(LT).get(A)!.created_at = created_at;
    const r = await cycle();
    expect([q.col(LT).size, q.col(LT).get(A)?.original_ids, r.deleted[LT], r.undated, r.errors]).toEqual([3, undefined, 0, 1, []]);
  });
  it.each([["original_id", { original_id: 0 }], ["original_ids", { original_ids: [0] }]])("knows 0 as an id: %s", async (_n, had) => {
    Object.assign(q.col(LT).get(B)!, had);
    await cycle();
    expect(q.col(LT).get(A)?.original_ids).toEqual([B, "0"]);
    q.col(LT).set(B, { content: SAME, created_at: OLD, ...had });
    q.col("memory_links").set(id(1), { source_id: 0, target_id: C, edge_type: "related" });
    expect([(await cycle()).linked, q.col(LT).has(B)]).toEqual([1, true]);
  });
  it("leaves a copy that says it was made from the memory 0", async () => {
    q.col(LT).get(B)!.source_memory_id = 0;
    await cycle();
    expect(q.col(LT).has(B)).toBe(true);
  });
  it("reads the page that begins with the id 0", async () => {
    const page = (ids: string[], next: number | null) => ({ result: { points: ids.map((x) => ({ id: x, payload: structuredClone(q.col(LT).get(x)) })), next_page_offset: next } });
    const [r] = await run(wf, "Dedup Cycle", {}, {}, async (o: Json) => (String(o.url).endsWith(`/${LT}/points/scroll`) ? (JSON.parse(o.body).offset === undefined ? page([A], 0) : page([B, C], null)) : request(o)));
    expect(r.deleted[LT]).toBe(1);
  });
  it("keeps what another job adds to the list meanwhile, and what is on it already", async () => {
    q.col(LT).get(A)!.original_ids = [id(905)];
    q.col(LT).get(B)!.original_ids = [id(906)];
    let done = false;
    q.onChange = (c, op) => { if (!done && c === LT && op === "payload") { done = true; q.col(LT).get(A)!.original_ids = [id(905), id(907)]; } };
    const r = await cycle();
    expect([done, r.errors, q.col(LT).get(A)?.original_ids.sort()]).toEqual([true, [], [B, id(905), id(906), id(907)].sort()]);
  });
  it.each([["from it", { source_id: B, target_id: C }], ["to it", { source_id: C, target_id: B.toUpperCase() }]])("leaves a copy with a link %s, and the link", async (_n, link) => {
    q.col("memory_links").set(id(1), { ...link, edge_type: "related" });
    const r = await cycle();
    expect([q.col(LT).size, q.col(LT).get(A)?.original_ids, r.deleted[LT], r.linked, r.errors]).toEqual([3, undefined, 0, 1, []]);
    expect([...q.col("memory_links")]).toEqual([[id(1), { ...link, edge_type: "related" }]]);
  });
  it("removes a copy without links beside one whose links stay as they are", async () => {
    q.col("memory_links").set(id(1), { source_id: A, target_id: C, edge_type: "related" });
    await cycle();
    expect([[...q.col(LT).keys()], q.col("memory_links").size]).toEqual([[A, C], 1]);
  });
  it("removes nothing when the links cannot be read; without the collection there are none", async () => {
    q.failScroll = (c) => c === "memory_links";
    const r = await cycle();
    expect([q.col(LT).size, r.deleted[LT], r.errors]).toEqual([3, 0, [expect.stringContaining("memory_links could not be read")]]);
    q.failScroll = null; q.missing.add("memory_links");
    expect((await cycle()).deleted[LT]).toBe(1);
  });
  const mayRead = readFileSync(new URL("../../../init/n8n-qdrant-collections.txt", import.meta.url), "utf8").split("\n");
  it.each(Object.values(ERASURE_COLLECTIONS).filter((c) => c !== LT && mayRead.includes(c)))("leaves a copy whose id is also in %s: a delete of the other would remove that one too", async (tier) => {
    q.col(tier).set(B, { content: "the same id in another tier", created_at: OLD });
    await cycle();
    expect([q.col(LT).has(B), q.col(LT).get(A)?.original_ids]).toEqual([true, undefined]);
  });
});

describe.each([["the same one", ["5"]], ["one of those before", ["5", "6"]]])("a list whose next page is %s again", (_n, next) => {
  let asked = 0;
  const again = async (o: Json) => {
    if (!String(o.url).endsWith("/points/scroll")) return request(o);
    if (++asked > 60) throw new Error("endless");
    return { result: { points: [{ id: 1, payload: { owner: "ana" } }], next_page_offset: next[(asked - 1) % next.length] } };
  };
  beforeEach(() => { asked = 0; });
  it("exact dedup says so and removes nothing", async () => {
    const [r] = await run(load("memory-exact-dedup-daily-2am.json"), "Dedup Cycle", {}, {}, again);
    expect(r.errors[0]).toMatch(/same page twice/);
  });
  it("exact dedup says so and removes nothing when it is the list of the delete notes", async () => {
    q.col(LT).set(A, { content: "twice", created_at: OLD }).set(B, { content: "twice", created_at: OLD });
    const [r] = await run(load("memory-exact-dedup-daily-2am.json"), "Dedup Cycle", {}, {}, (o: Json) => (String(o.url).includes("/audit_log/") ? again(o) : request(o)));
    expect([q.col(LT).size, r.errors]).toEqual([2, [expect.stringMatching(/same page twice/)]]);
  });
  it.each(["Compute Weekly Metrics", "Team Mode Check"])("weekly benchmark, %s: ends with an error", async (node) => {
    const wf = load("memory-benchmark-auto-record-weekly-sun-6am.json");
    for (const v of [{ nodes: wf.nodes }, wf.activeVersion]) {
      asked = 0;
      await expect(run(v, node, { result: { points: [], next_page_offset: "4" } }, {}, again)).rejects.toThrow(/same page twice/);
    }
  });
});

describe("weekly benchmark", () => {
  it("keeps no old row while it reads the log, and counts those of the last seven days on every page", async () => {
    const wf = load("memory-benchmark-auto-record-weekly-sun-6am.json"), events: string[] = [];
    const row = (n: number, timestamp: string) => ({ id: n, get payload() { events.push(`row ${n}`); return { timestamp, action: "store" }; } });
    const now = new Date().toISOString();
    for (const v of [{ nodes: wf.nodes }, wf.activeVersion]) {
      events.length = 0;
      const [r] = await run(v, "Compute Weekly Metrics", { result: { points: [row(1, OLD), row(2, now)], next_page_offset: 3 } }, {}, async (o: Json) => {
        const { offset } = JSON.parse(o.body);
        events.push(`page ${offset}`);
        return { result: offset === 3 ? { points: [row(3, OLD), row(4, now)], next_page_offset: 5 } : { points: [row(5, OLD)], next_page_offset: null } };
      });
      expect([r.total_operations, r.stores]).toEqual([2, 2]);
      expect(events.indexOf("row 1")).toBeLessThan(events.indexOf("page 3"));
      expect(events.indexOf("row 3")).toBeLessThan(events.indexOf("page 5"));
      expect(["row 1", "row 3", "row 5"].map((x) => events.filter((e) => e === x).length)).toEqual([1, 1, 1]);
    }
  });
});

describe("verify sweep", () => {
  it("sends a number id as text, as the tool wants it", () => {
    const wf = load("memory-memory-verify-sweep-daily-630am.json");
    for (const list of [wf.nodes, wf.activeVersion.nodes] as Json[][]) {
      const call = list.find((n) => n.name === "Call Memory Verify")!.parameters.jsonBody;
      expect(JSON.parse(vm.runInNewContext(call.slice(3, -2), { $json: { memory_id: 7 } })).args.memory_id).toBe("7");
    }
  });
  it("asks for the warm copy, and leaves one that was verified in the last 30 days", async () => {
    const wf = load("memory-memory-verify-sweep-daily-630am.json"), call = nodes(wf).find((n) => n.name === "Call Memory Verify")!.parameters.jsonBody;
    q.col("memories_warm").set(A, { content: "one", created_at: OLD }).set(B, { content: "two", created_at: OLD, last_verified_date: new Date().toISOString() });
    const old = await run(wf, "Filter Old Memories", (await run(wf, "Scroll Warm Memories", {}))[0]);
    expect(old.map((m) => m.memory_id)).toEqual([A]);
    expect(JSON.parse(vm.runInNewContext(call.slice(3, -2), { $json: old[0] }))).toEqual({ tool: "memory_verify", args: { memory_id: A, collection: "memories_warm" } });
  });
});

describe("the visual formatter", () => {
  const html = async (body: Json) => {
    const wf = load("agent-output-visual-formatter.json");
    return (await run(wf, "Generate HTML", (await run(wf, "Classify Content", { body }))[0]))[0].html as string;
  };
  const EVIL = `<img src=x onerror="alert('1')">`;
  it("puts what it gets into the page as text", async () => {
    const page = await html({ title: EVIL, agent: EVIL, markdown: `# ${EVIL}\nsome ${EVIL} **bold ${EVIL}**\n- ${EVIL}\n## ${EVIL}\n| ${EVIL} | b |\n|---|---|\n| ${EVIL} | c |\n` });
    expect(page).not.toMatch(/<img|onerror="/);
    expect(page.split("&#60;img src=x onerror=&#34;alert(&#39;1&#39;)&#34;&#62;")).toHaveLength(11);
  });
  it("makes a link of a web or mail address only", async () => {
    const link = async (url: string) => (await html({ markdown: `see [here](${url})` })).match(/<a href="([^"]*)"/)?.[1];
    expect([await link("https://example.com/?a=1&b=2"), await link("http://example.com"), await link("mailto:a@example.com")]).toEqual(["https://example.com/?a=1&#38;b=2", "http://example.com", "mailto:a@example.com"]);
    for (const url of ["javascript:alert`1`", "JavaScript:alert`1`", " javascript:alert`1`", "data:text/html,x", "vbscript:x", `https://a/" onclick="x`, "https://a/**b** onclick=x"]) expect(await link(url), url).toBeUndefined();
  });
});

describe("daily conflict resolver", () => {
  const wf = load("memory-daily-conflict-resolver-130am.json"), TEXT = "the vault code of the north door is blue";
  const resolve = async (actions: Json[], between: () => void = () => {}) => {
    const [scan] = await run(wf, "Scroll All Memories", {});
    const [prep] = await run(wf, "Prepare for Analysis", scan);
    between();
    const parsed = await run(wf, "Parse Actions", { message: { content: JSON.stringify(actions) } });
    const tags: Json[] = [];
    for (const a of parsed.filter((x) => !x._empty)) tags.push(...await run(wf, "Tag Memory in Qdrant", a, { "Scroll All Memories": scan }));
    const [sum] = await run(wf, "Summarize Results", tags, { "Prepare for Analysis": prep });
    return { scan, prep, sum };
  };
  const conflict = (x: string, more: Json = {}) => ({ action: "tag_conflict", memory_id: x, reason: `it says ${TEXT}`, related_id: B, confidence: "high", ...more });
  beforeEach(() => { q.col(LT).set(A, { content: TEXT, created_at: OLD }).set(B, { content: "another", created_at: OLD }).set(C, { content: "a third", created_at: OLD }); });
  it("tags the memory with ids only, and the audit entry has none of its words", async () => {
    const { sum } = await resolve([conflict(A)]);
    expect(q.col(LT).get(A)).toMatchObject({ conflict_status: "tag_conflict", conflict_reason: `tag_conflict: compare with ${B}`, conflict_related_id: B });
    expect([sum.total_tagged, sum.skipped, sum.details]).toEqual([1, 0, [`tag_conflict: ${A}`]]);
  });
  it.each([["retired_by_rollback", "rb"], ["quarantine_status", "quarantined"], ["unfinished_until", "2999-01-01T00:00:00Z"]])("does not read one with %s, and skips it when it gets that meanwhile", async (k, v) => {
    const { sum } = await resolve([conflict(A)], () => { q.col(LT).get(A)![k] = v; });
    if (k !== "quarantine_status") expect([sum.skipped, q.col(LT).get(A)?.conflict_status]).toEqual([1, undefined]);
    expect(JSON.stringify((await resolve([])).prep)).not.toContain(TEXT);
  });
  it("skips one that is edited or deleted meanwhile, and an id it has not read", async () => {
    const { sum } = await resolve([conflict(A), conflict(C), conflict(id(999))], () => { q.col(LT).get(A)!.content = "edited"; note(C); });
    expect([sum.total_tagged, sum.skipped, [...q.col(LT).values()].some((p) => p.conflict_status)]).toEqual([0, 3, false]);
  });
  it("reads every page", async () => {
    for (let i = 0; i < 1100; i++) q.col(LT).set(id(10_000 + i), { content: `number ${i}`, created_at: OLD });
    expect((await resolve([])).prep.total_memories).toBe(1103);
  });
  it("asks the model about at most 100 memories at a time, each once, and says that batches were not compared", async () => {
    for (let i = 0; i < 247; i++) q.col(LT).set(id(10_000 + i), { content: `number ${i} `.padEnd(900, "x"), project: i % 2 ? "one" : "two", created_at: OLD });
    const [scan] = await run(wf, "Scroll All Memories", {});
    const batches = await run(wf, "Prepare for Analysis", scan), ids = batches.map((b) => [...String(b.prompt).matchAll(/^\[([0-9a-f-]{36})\]/gm)].map((m) => m[1]));
    expect(batches.map((b) => [b.batch, b.batches, b.total_memories])).toEqual([[1, 3, 250], [2, 3, 250], [3, 3, 250]]);
    expect(ids.map((x) => x.length)).toEqual([100, 100, 50]);
    expect(new Set(ids.flat()).size).toBe(250);
    for (const b of batches) { expect(String(b.prompt).length).toBeLessThan(50_000); expect(b.prompt).toMatch(/--- (one|two|global)\/unknown ---/); }
    const model = (list: unknown) => ({ message: { content: typeof list === "string" ? list : JSON.stringify(list) } });
    const parsed = await run(wf, "Parse Actions", [model([conflict(A)]), model("I cannot say"), model([{ ...conflict(C), action: "tag_duplicate" }])]);
    expect(parsed.map((p) => [p.memory_id, p.unreadable_answers])).toEqual([[A, 1], [C, 1]]);
    const [sum] = await run(wf, "Summarize Results", [{ action: "tag_conflict", memory_id: A, tagged: true }], { "Prepare for Analysis": batches[0]! });
    expect(sum).toMatchObject({ total_memories_scanned: 250, batches: 3, not_compared: "memories in different batches were not compared with each other" });
    const [clean] = await run(wf, "Log Clean", { unreadable_answers: 1 }, { "Prepare for Analysis": batches[0]! });
    expect(clean).toMatchObject({ batches: 3, unreadable_answers: 1, not_compared: "memories in different batches were not compared with each other" });
  });
  it("counts an empty answer as one that cannot be read", async () => {
    await expect(run(wf, "Parse Actions", [{ message: { content: "" } }, {}])).rejects.toThrow(/no JSON list in any of 2 answer/);
  });
  it("fails visibly when no answer of the model can be read", async () => {
    await expect(run(wf, "Parse Actions", [{ message: { content: "no" } }, { message: { content: "[oops" } }])).rejects.toThrow(/no JSON list in any of 2 answer/);
    expect(await run(wf, "Parse Actions", [{ message: { content: "[]" } }])).toEqual([{ _empty: true, total_actions: 0, filtered_out: 0, unreadable_answers: 0 }]);
  });
});

describe("the address of the memory server", () => {
  const uses = readdirSync(file("")).filter((x) => x.endsWith(".json")).flatMap((f) => { const wf = load(f); return [...(wf.nodes ?? []), ...(wf.activeVersion?.nodes ?? [])].filter((n: Json) => JSON.stringify(n.parameters).includes("5681")).map((n: Json) => ({ f, n })); });
  const ADDRESS = /\$env\.MEMORY_SERVER_URL \|\| 'http:\/\/mcp-server:5681'/g;
  it("is read from one setting in every workflow, with the container as the default", () => {
    expect(uses.length).toBeGreaterThan(12);
    for (const { f, n } of uses) expect(JSON.stringify(n.parameters).replace(ADDRESS, ""), `${f} ${n.name}`).not.toContain("5681");
    const compose = readFileSync(fileURLToPath(new URL("../../../docker-compose.yml", import.meta.url)), "utf8");
    expect(compose).toContain("MEMORY_SERVER_URL: ${MEMORY_SERVER_URL:-http://mcp-server:5681}");
  });
  it.each([[undefined, "http://mcp-server:5681"], ["http://10.0.0.7:9000", "http://10.0.0.7:9000"]])("set to %s, a call goes to %s", (set, base) => {
    for (const { n } of uses.filter(({ n }) => n.parameters.url)) {
      const url = String(n.parameters.url).slice(1).replace(/\{\{([\s\S]+?)\}\}/g, (_m, e) => vm.runInNewContext(e, { $env: { MEMORY_SERVER_URL: set } }));
      expect(url).toMatch(new RegExp(`^${base.replace(/[.]/g, "\\.")}/(tools/call|guard/screen)$`));
    }
  });
});

describe("the shared block", () => {
  it("stands word for word in every workflow that uses it", () => {
    const own = readFileSync(file("memory-rules.js"), "utf8"), block = own.slice(own.indexOf("// >>> memory rules"), own.indexOf("// <<< memory rules"));
    const used: string[] = [];
    for (const f of readdirSync(file("")).filter((x) => x.endsWith(".json"))) {
      const wf = load(f);
      for (const n of [...(wf.nodes ?? []), ...(wf.activeVersion?.nodes ?? [])]) {
        const code = String(n.parameters?.jsCode ?? "");
        if (!code.includes("memory rules")) continue;
        expect(code.includes(block), `${f} ${n.name}`).toBe(true);
        used.push(f);
      }
    }
    expect([...new Set(used)]).toEqual(["memory-benchmark-auto-record-weekly-sun-6am.json", "memory-compliance-report.json", "memory-daily-conflict-resolver-130am.json", "memory-exact-dedup-daily-2am.json", "memory-tier-transfer-daily-330am.json", "memory-ttl-sweep-daily-0300-utc.json"]);
  });
});
