// memory-tier-transfer (daily 03:30) removes expired memories_cold points itself.
// "Find Expired" skips an id that is pinned in any tier collection, and the
// request of "Delete Expired" re-checks `pinned` at delete time.
// Its copies from warm to long-term are made by the server, pins and rollback
// marks included: workflows-on-server.test.ts.
//
// The Code nodes run in node:vm with $input/$json/$('<node>') and a
// helpers.httpRequest backed by an in-memory Qdrant.
import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKFLOWS = join(__dirname, "..", "..", "..", "workflows");
const TT = "memory-tier-transfer-daily-330am.json";

const PAST = new Date(Date.now() - 86_400_000).toISOString();

type Json = Record<string, any>;
let store: Record<string, Map<string, Json>>;
const col = (c: string): Map<string, Json> => (store[c] ??= new Map());

/** Qdrant has_id / match.value / is_empty / must / must_not selection, nested too (throws on anything else). */
function select(filter: Json, c: string): string[] {
  for (const k of Object.keys(filter)) if (k !== "must" && k !== "must_not") throw new Error(`unsupported clause ${k}`);
  const holds = (id: string, p: Json, cond: Json): boolean => {
    if ("must" in cond || "must_not" in cond) return select(cond, c).includes(id);
    if ("has_id" in cond) return cond.has_id.includes(id);
    if ("is_empty" in cond) return p?.[cond.is_empty.key] === undefined || p?.[cond.is_empty.key] === null;
    if (typeof cond.key === "string" && cond.match && "value" in cond.match) return p?.[cond.key] === cond.match.value;
    throw new Error(`unsupported condition ${JSON.stringify(cond)}`);
  };
  return [...col(c)].filter(([id, p]) =>
    (filter.must ?? []).every((x: Json) => holds(id, p, x)) && !(filter.must_not ?? []).some((x: Json) => holds(id, p, x)),
  ).map(([id]) => id);
}

/** The Qdrant REST subset the server and the workflows use, over `store`. */
function qdrant(method: string, url: string, body: any): Json {
  const path = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
  const m = path.match(/^\/collections\/([^/]+)\/points(?:\/(scroll|delete|payload))?$/);
  if (!m) return { result: [] };
  const c = decodeURIComponent(m[1]);
  const op = m[2] ?? "";
  if (op === "scroll") return { result: { points: [...col(c)].map(([id, payload]) => ({ id, payload: structuredClone(payload) })) } };
  if (op === "delete") {
    const ids: string[] = Array.isArray(body.points) ? body.points : select(body.filter, c);
    for (const id of ids) col(c).delete(id);
    return { result: { status: "completed" } };
  }
  if (op === "payload") {
    for (const id of body.points) { const p = col(c).get(id); if (p) col(c).set(id, { ...p, ...body.payload }); }
    return { result: { status: "completed" } };
  }
  if (method === "PUT") {
    for (const p of body.points) col(c).set(String(p.id), structuredClone(p.payload ?? {}));
    return { result: { status: "completed" } };
  }
  if (Array.isArray(body?.ids)) {
    const pick = (p: Json) => Array.isArray(body.with_payload)
      ? Object.fromEntries(body.with_payload.filter((k: string) => k in p).map((k: string) => [k, p[k]]))
      : structuredClone(p);
    return { result: body.ids.filter((id: string) => col(c).has(id)).map((id: string) => ({ id, payload: pick(col(c).get(id)!) })) };
  }
  return { result: {} };
}

function workflow(file: string): Json {
  return JSON.parse(readFileSync(join(WORKFLOWS, file), "utf8"));
}
function publishedNode(file: string, name: string): Json {
  const n = workflow(file).activeVersion.nodes.find((x: Json) => x.name === name);
  expect(n, `${file} :: ${name}`).toBeTruthy();
  return n;
}

/** Run an n8n Code node in node:vm. Records every helpers.httpRequest call. */
async function runNode(code: string, input: Json, refs: Record<string, Json> = {}, onEmbed?: () => void): Promise<{ out: any; calls: Json[] }> {
  const calls: Json[] = [];
  const $input = { first: () => ({ json: input }), all: () => [{ json: input }] };
  const $ = (n: string) => {
    if (!(n in refs)) throw new Error(`no output for node ${n}`);
    return { first: () => ({ json: refs[n] }), all: () => [{ json: refs[n] }] };
  };
  const helpers = {
    httpRequest: async (req: Json) => {
      if (String(req.url).includes("/api/embed")) { onEmbed?.(); return { embeddings: [[0.1, 0.2]], embedding: [0.1, 0.2] }; }
      const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
      calls.push({ method: req.method, url: req.url, body });
      return qdrant(req.method, req.url, body);
    },
  };
  const ctx = vm.createContext({ $input, $, $json: input, $env: {}, helpers, console });
  const out = await vm.runInContext(`(async () => {\n${code}\n})()`, ctx);
  return { out, calls };
}

/** Evaluate an HTTP node's `={{ ... }}` jsonBody with `$json`. */
function evalBody(expr: string, $json: Json): Json {
  expect(expr.startsWith("={{") && expr.endsWith("}}")).toBe(true);
  const out = vm.runInContext(expr.slice(3, -2), vm.createContext({ $json, JSON }));
  return typeof out === "string" ? JSON.parse(out) : out;
}

const scrollOf = (c: string) => ({ result: { points: [...col(c)].map(([id, payload]) => ({ id, payload: structuredClone(payload) })) } });

beforeEach(() => { store = {}; });

describe("tier-transfer cold expiry never deletes an id pinned in any tier", () => {
  const ids = {
    coldPinned: "11111111-2222-4333-8444-000000000001",
    ltPinned: "11111111-2222-4333-8444-000000000002",
    hotPinned: "11111111-2222-4333-8444-000000000003",
    plain: "11111111-2222-4333-8444-000000000004",
    fresh: "11111111-2222-4333-8444-000000000005",
  };
  function seedCold(): void {
    col("memories_cold").set(ids.coldPinned, { content: "a", retention_expires: PAST, pinned: true });
    col("memories_cold").set(ids.ltPinned, { content: "b", retention_expires: PAST });
    col("memories_cold").set(ids.hotPinned, { content: "c", retention_expires: PAST });
    col("memories_cold").set(ids.plain, { content: "d", retention_expires: PAST });
    col("memories_cold").set(ids.fresh, { content: "e", retention_expires: new Date(Date.now() + 86_400_000).toISOString() });
    col("claude_memories").set(ids.ltPinned, { content: "b", pinned: true });
    col("claude_memories").set(ids.plain, { content: "d" });
    col("memories_hot").set(ids.hotPinned, { content: "c", pinned: true });
  }

  it("published Find Expired lists only the unpinned expired id", async () => {
    seedCold();
    const r = await runNode(publishedNode(TT, "Find Expired").parameters.jsCode, scrollOf("memories_cold"), { "Count Promoted": { promoted: 0 } });
    expect(r.out[0].json.expired_ids).toEqual([ids.plain]);
    expect(r.out[0].json.expired).toBe(1);
  });

  it("published Delete Expired re-checks pinned at delete time", () => {
    seedCold();
    // ids.plain was listed unpinned, then pinned before the delete ran.
    col("memories_cold").set(ids.plain, { ...col("memories_cold").get(ids.plain)!, pinned: true });
    const node = publishedNode(TT, "Delete Expired");
    const other = "11111111-2222-4333-8444-000000000006";
    col("memories_cold").set(other, { content: "f", retention_expires: PAST });
    const body = evalBody(node.parameters.jsonBody, { expired_ids: [ids.plain, other] });
    qdrant("POST", node.parameters.url, body);
    expect(col("memories_cold").has(ids.plain)).toBe(true);
    expect(col("memories_cold").has(other)).toBe(false); // not vacuous: the unpinned listed id goes
  });
});
