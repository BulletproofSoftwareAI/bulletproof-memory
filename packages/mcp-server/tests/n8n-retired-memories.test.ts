// A memory retired by a rollback "stays stored, and no read path returns it. One call undoes
// the rollback" (docs/specs/2026-12-19-amg-rollback-spec.md). So no scheduled workflow may
// delete it, or send its text to a tool that compares it. Compaction, the conflict resolver and
// the jobs that move memories have their own tests (workflow-memory-rules, workflows-on-server).
//
// The node code and the request bodies are taken from the workflow files and run in node:vm
// against an in-memory store, in both copies of each file: `activeVersion.nodes` (imported)
// and `nodes` (the draft).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { createQdrantStub, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const WORKFLOWS = fileURLToPath(new URL("../../../workflows/", import.meta.url));
const TTL = "memory-ttl-sweep-daily-0300-utc.json", TRANSFER = "memory-tier-transfer-daily-330am.json",
  CONTRADICTIONS = "memory-contradiction-check-daily-100am.json", DEDUP = "memory-exact-dedup-daily-2am.json";
const LT = "claude_memories", COLD = "memories_cold", PAST = "2020-01-01T00:00:00Z", OLD = "2019-01-01T00:00:00.000Z";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [A, B, C] = [id(901), id(902), id(903)];
const RETIRED = { status: "retired", retired_by_rollback: "0b9f6f0e-0000-4000-8000-000000000001" };
/** As a rollback writes it, and with the status that another writer set since. */
const SHAPES: Array<[string, Json]> = [["as a rollback writes it", RETIRED], ["with its status overwritten", { ...RETIRED, status: "superseded" }]];

const load = (file: string): Json => JSON.parse(readFileSync(WORKFLOWS + file, "utf8"));
const copies = (file: string): Array<[string, Json[]]> => {
  const wf = load(file);
  return ([["published", wf.activeVersion?.nodes], ["draft", wf.nodes]] as Array<[string, Json[] | undefined]>).filter((c): c is [string, Json[]] => Array.isArray(c[1]));
};

let q: QdrantStub;
beforeEach(() => { q = createQdrantStub(); q.install(); });
afterEach(() => q.restore());
const request = async (o: Json) => {
  const r = await fetch(String(o.url).replace("http://qdrant:6333", QDRANT_URL), { method: o.method, body: typeof o.body === "string" ? o.body : JSON.stringify(o.body) });
  const body = await r.json();
  if (!r.ok) throw Object.assign(new Error(`status ${r.status}`), { statusCode: r.status });
  return body;
};
/** Runs one node on what the one before it gave; `seen` holds the output of earlier nodes by name. */
async function run(nodes: Json[], name: string, input: Json, seen: Record<string, Json> = {}): Promise<Json[]> {
  const n = nodes.find((x) => x.name === name)!;
  const ctx: Json = { $json: input, $env: { QDRANT_API_KEY: "test" }, helpers: { httpRequest: request }, console, $input: { first: () => ({ json: input }) },
    $: (x: string) => { if (!seen[x]) throw new Error(`Node '${x}' hasn't been executed`); return { first: () => ({ json: seen[x] }) }; } };
  if (n.type.endsWith(".code")) return (await vm.runInNewContext(`(async () => {${n.parameters.jsCode}\n})()`, ctx)).map((x: Json) => x.json);
  const expr = (s: string) => (s.startsWith("=") ? s.slice(1).replace(/\{\{([\s\S]+?)\}\}(?!\})/g, (_m, e) => String(vm.runInNewContext(e, ctx))) : s);
  return [await request({ method: n.parameters.method, url: expr(n.parameters.url), body: expr(n.parameters.jsonBody) })];
}
const ids = (found: Json) => found.result.points.map((p: Json) => p.id);

describe.each(copies(TTL))("the TTL sweep leaves a retired memory alone, %s", (_copy, nodes) => {
  const old = { expires_at: PAST, created_at: OLD }, each = { collection: LT };
  const sweep = async (between = () => {}) => {
    const [found] = await run(nodes, "Scroll Collection", each);
    const [due] = await run(nodes, "Filter Expired", found, { "Each Collection": each });
    between();
    if (due.count > 0) await run(nodes, "Delete Expired", due);
  };
  it.each(SHAPES)("%s: it stays past its expiry date, and is swept after its undo", async (_shape, marks) => {
    q.col(LT).set(A, { content: "one", ...old }).set(B, { content: "two", ...old, ...marks });
    await sweep();
    expect([...q.col(LT).keys()]).toEqual([B]);
    q.col(LT).set(B, { content: "two", ...old });
    await sweep();
    expect(q.col(LT).size).toBe(0);
  });
  it("it is not read, so it takes no place on the page", async () => {
    q.col(LT).set(A, { content: "one", ...old }).set(B, { content: "two", ...old, ...RETIRED });
    expect(ids((await run(nodes, "Scroll Collection", each))[0])).toEqual([A]);
  });
  it("it is not chosen, whatever the read gave", async () => {
    const points = [{ id: A, payload: { content: "one", ...old } }, { id: B, payload: { content: "two", ...old, ...RETIRED } }];
    expect((await run(nodes, "Filter Expired", { result: { points } }, { "Each Collection": each }))[0].point_ids).toEqual([A]);
  });
  it("whoever owns them: expired ones go, retired ones stay, and one given to somebody else meanwhile stays", async () => {
    const of = (owner: string): Json => ({ owner, owner_assurance: "verified", visibility: "private" });
    q.col(LT).set(A, { content: "one", ...old, ...of("ann") }).set(B, { content: "two", ...old, ...of("ben"), ...RETIRED }).set(C, { content: "three", ...old, ...of("ben") });
    await sweep(() => Object.assign(q.col(LT).get(C)!, of("ann")));
    expect([...q.col(LT).keys()]).toEqual([B, C]);
  });
  it("one retired between the read and the delete stays", async () => {
    q.col(LT).set(A, { content: "one", ...old }).set(B, { content: "two", ...old });
    await sweep(() => Object.assign(q.col(LT).get(B)!, RETIRED));
    expect([...q.col(LT).keys()]).toEqual([B]);
  });
});

describe.each(copies(TRANSFER))("the cold-tier expiry of the tier transfer leaves a retired memory alone, %s", (_copy, nodes) => {
  const old = { retention_expires: PAST, created_at: OLD };
  const expire = async (between = () => {}) => {
    const [found] = await run(nodes, "Scroll Cold Memories", {});
    const [due] = await run(nodes, "Find Expired", found, { "Skip to Cold Check": { promoted: 0 } });
    between();
    if (due.expired > 0) await run(nodes, "Delete Expired", due);
  };
  it.each(SHAPES)("%s: it stays past its retention date, and expires after its undo", async (_shape, marks) => {
    q.col(COLD).set(A, { content: "one", ...old }).set(B, { content: "two", ...old, ...marks });
    await expire();
    expect([...q.col(COLD).keys()]).toEqual([B]);
    q.col(COLD).set(B, { content: "two", ...old });
    await expire();
    expect(q.col(COLD).size).toBe(0);
  });
  it("it is not read, so it takes no place on the page", async () => {
    q.col(COLD).set(A, { content: "one", ...old }).set(B, { content: "two", ...old, ...RETIRED });
    expect(ids((await run(nodes, "Scroll Cold Memories", {}))[0])).toEqual([A]);
  });
  it("it is not chosen, whatever the read gave", async () => {
    const points = [{ id: A, payload: old }, { id: B, payload: { ...old, ...RETIRED } }];
    expect((await run(nodes, "Find Expired", { result: { points } }, { "Skip to Cold Check": { promoted: 0 } }))[0].expired_ids).toEqual([A]);
  });
  it.each(SHAPES)("%s: one retired between the read and the delete stays, and so does one pinned", async (_shape, marks) => {
    for (const x of [A, B, C]) q.col(COLD).set(x, { content: x, ...old });
    await expire(() => { Object.assign(q.col(COLD).get(B)!, marks); q.col(COLD).get(C)!.pinned = true; });
    expect([...q.col(COLD).keys()]).toEqual([B, C]);
  });
});

describe.each(copies(CONTRADICTIONS))("the contradiction check does not send a retired memory, %s", (_copy, nodes) => {
  it("it is not read, so it takes no place on the page", async () => {
    q.col(LT).set(A, { content: "one" }).set(B, { content: "two", ...RETIRED });
    expect(ids((await run(nodes, "Scroll Memories", {}))[0])).toEqual([A]);
  });
  it.each(SHAPES)("%s: it is in no batch, whatever the read gave", async (_shape, marks) => {
    const points = [{ id: A, payload: { content: "one" } }, { id: B, payload: { content: "HIDDEN", ...marks } }];
    const batches = await run(nodes, "Build Batches", { result: { points } });
    expect(JSON.stringify(batches)).toContain(A);
    expect(JSON.stringify(batches)).not.toContain(B);
    expect(JSON.stringify(batches)).not.toContain("HIDDEN");
  });
});

describe.each(copies(DEDUP))("the exact dedup, %s", (_copy, nodes) => {
  const SAME = { content: "the same words twice in the store", created_at: OLD };
  it("one retired just before the delete stays", async () => {
    q.col(LT).set(A, { ...SAME, tags: ["x", "y"] }).set(B, { ...SAME });
    let done = false;
    q.onChange = (c, op) => { if (!done && c === LT && op === "delete") { done = true; Object.assign(q.col(LT).get(B)!, RETIRED); } };
    await run(nodes, "Dedup Cycle", {});
    expect([done, [...q.col(LT).keys()]]).toEqual([true, [A, B]]);
  });
  it.each<[string, Json]>([...SHAPES, ["by its status only", { status: "retired" }]])("%s: a retired memory of the same owner is no duplicate, and an active one of the same owner is", async (_shape, marks) => {
    const ann = { owner: "ann", owner_assurance: "verified", visibility: "private" };
    q.col(LT).set(A, { ...SAME, ...ann, tags: ["x", "y"] }).set(B, { ...SAME, ...ann, ...marks }).set(C, { ...SAME, ...ann, owner: "ben" }).set(id(904), { ...SAME, ...ann });
    await run(nodes, "Dedup Cycle", {});
    expect([...q.col(LT).keys()]).toEqual([A, B, C]);
  });
});

describe("every request of a workflow that deletes points", () => {
  const files = readdirSync(WORKFLOWS).filter((f) => f.endsWith(".json"));
  const nodesOf = (f: string): Json[] => { const wf = load(f); return (Array.isArray(wf) ? wf : [wf]).flatMap((w: Json) => [...(w.activeVersion?.nodes ?? []), ...(w.nodes ?? [])]); };
  it("is one that the tests above run, or deletes no memories", () => {
    const at = files.flatMap((f) => nodesOf(f).filter((n) => /points\/delete/.test(JSON.stringify(n.parameters))).map((n) => `${f} | ${n.name}`));
    expect([...new Set(at)].sort()).toEqual([
      `${DEDUP} | Dedup Cycle`,
      "memory-stigmergy-decay-daily-4am.json | Delete Evaporated", // pheromone_trails: strengths of paths, not memories
      `${TRANSFER} | Delete Expired`,
      `${TRANSFER} | Team Mode Check`, // team-workflows
      `${TTL} | Delete Expired`,
    ]);
  });
});
