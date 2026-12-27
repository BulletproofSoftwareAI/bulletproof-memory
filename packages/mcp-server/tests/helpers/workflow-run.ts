// Runs a published n8n workflow from its trigger to its end, node by node along its connections. Requests to the memory
// server go over a loopback socket to the server's real handler; those to Qdrant and Ollama go to whatever `fetch` is stubbed with.
import { readFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

type Json = Record<string, any>;
export const workflowFile = (name: string) => fileURLToPath(new URL(`../../../../workflows/${name}`, import.meta.url));
export const loadWorkflow = (name: string): Json => JSON.parse(readFileSync(workflowFile(name), "utf8"));
export const TRANSFER = "memory-tier-transfer-daily-330am.json", PRUNING = "memory-active-pruning-weekly-sun-5am.json", CONSOLIDATION = "memory-hippocampal-consolidation-daily-3am.json",
  REHYDRATION = "memory-hot-rehydration-weekly-sun-2am.json", COMPACTION = "memory-compaction-workflow.json", ABSTRACTION = "memory-hierarchical-abstraction-llm.json";
export type Bridge = { url: string; key: string; close: () => Promise<void> };
/** The handler of an imported src/index.js on a free loopback port. GOVERNANCE_API_KEY has to be `key`. */
export async function serve(idx: { governanceRequestHandler: (req: any, res: any) => unknown }, key: string): Promise<Bridge> {
  const server = createServer((req, res) => { void idx.governanceRequestHandler(req, res); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, key, close: () => new Promise<void>((r) => server.close(() => r())) };
}
export type Options = {
  env?: Json;
  /** Something that happens just before a node runs. */
  before?: (node: string) => unknown;
  /** Filled with the requests to the memory server, and with the workflow's own writes to the store. */
  asked?: Array<{ path: string; body: Json; status: number }>; direct?: string[];
};
/** What a Code node of n8n 2.45.7 gets, seen there: a plain object, no Error. With an answer, its status only in `status`; without one, the socket's code. */
const noAnswer = (e: NodeJS.ErrnoException) => ({ message: e.message, name: "Error", code: e.code });
const failWith = (status: number) => ({ message: `Request failed with status code ${status}`, name: "AxiosError", code: status >= 500 ? "ERR_BAD_RESPONSE" : "ERR_BAD_REQUEST", status });
/** A server that gives every request this status. */
export async function answering(status: number): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((_req, res) => { res.writeHead(status, { "content-type": "application/json" }); res.end('{"error":"no"}'); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}
/** The request helper of n8n: the memory server over a socket, everything else at the fakes. */
async function send(o: Json, opts: Options): Promise<any> {
  const url = String(o.url), body = typeof o.body === "string" ? o.body : JSON.stringify(o.body);
  if (!url.includes("qdrant:6333") && !url.includes("ollama")) {
    const u = new URL(url);
    return new Promise((resolve, reject) => {
      const r = httpRequest({ host: u.hostname, port: u.port, path: u.pathname, method: o.method, headers: o.headers }, (res) => {
        let text = ""; res.on("data", (d) => { text += d; }); res.on("end", () => {
          opts.asked?.push({ path: u.pathname, body: body ? JSON.parse(body) : null, status: res.statusCode! });
          if (res.statusCode! >= 400) reject(failWith(res.statusCode!)); else resolve(JSON.parse(text));
        });
      });
      r.on("error", (e) => reject(noAnswer(e))); r.end(body);
    });
  }
  if (url.includes("qdrant:6333") && !/\/(scroll|points)$/.test(url) || o.method === "PUT") opts.direct?.push(`${o.method} ${url.replace("http://qdrant:6333/collections/", "")}`);
  const r = await fetch(url.replace("http://qdrant:6333", process.env.QDRANT_URL!).replace("http://ollama:11434", process.env.OLLAMA_URL!), { method: o.method, body });
  if (!r.ok) throw failWith(r.status);
  return r.json();
}
const items = (list: any): Json[] => (Array.isArray(list) ? list : [list]).map((x: Json) => ("json" in x ? x : { json: x }));
/** The exports that never had a published version: prepare-import.mjs imports their draft. Any other one without it is broken. */
const DRAFTS = ["memory-exact-dedup-daily-2am.json"];
/** Runs a published workflow along its connections. A node without output ends its branch, as in n8n. */
export async function runWorkflow(name: string, bridge: Bridge, opts: Options = {}): Promise<Record<string, Json[]>> {
  const file = loadWorkflow(name), wf = (DRAFTS.includes(name) ? file : file.activeVersion) as Json, out: Record<string, Json[]> = {}, batches: Record<string, Json[]> = {};
  const $env = { QDRANT_API_KEY: "k", GOVERNANCE_API_KEY: bridge.key, MEMORY_SERVER_URL: bridge.url, ...opts.env };
  const step = async (n: Json, input: Json[]): Promise<void> => {
    await opts.before?.(n.name);
    const ctx: Json = { $env, $json: input[0]?.json, $input: { first: () => input[0], all: () => input }, helpers: { httpRequest: (o: Json) => send(o, opts) }, console,
      $: (x: string) => { if (!out[x]) throw new Error(`Node '${x}' hasn't been executed`); return { first: () => out[x][0], all: () => out[x] }; } };
    const value = (s: any): any => (typeof s === "string" && s.startsWith("=") ? (/^=\{\{[\s\S]*\}\}$/.test(s) ? vm.runInNewContext(s.slice(3, -2), ctx) : s.slice(1).replace(/\{\{([\s\S]+?)\}\}/g, (_m, e) => vm.runInNewContext(e, ctx))) : s);
    const p = n.parameters as Json, kind = String(n.type).split(".").pop();
    let branch = 0, result = input;
    if (kind === "code") result = items(await vm.runInNewContext(`(async () => {${p.jsCode}\n})()`, ctx));
    else if (kind === "httpRequest") { // one request per item; a node that goes on after an error hands the error on
      result = [];
      for (const item of input) {
        ctx.$json = item.json;
        result.push({ json: await send({ method: p.method, url: value(p.url), body: value(p.jsonBody) }, opts).catch((error) => { if (n.continueOnFail) return { error }; throw error; }) });
      }
    }
    else if (kind === "if") { const c = p.conditions.conditions[0], v = value(c.leftValue); branch = (c.operator.operation === "gt" ? v > c.rightValue : v === true) ? 0 : 1; }
    else if (kind === "splitInBatches") { // one item at a time on the second output; the first one follows when none is left
      const left = (batches[n.name] ??= [...input]); branch = left.length > 0 ? 1 : 0; result = branch === 1 ? [left.shift()!] : input;
    }
    else if (kind === "set") result = [{ json: Object.fromEntries(p.assignments.assignments.map((a: Json) => [a.name, value(a.value)])) }];
    else if (kind !== "scheduleTrigger" && kind !== "noOp") throw new Error(`no such node in this test: ${n.type}`);
    if (result.length === 0 && n.alwaysOutputData) result = [{ json: {} }];
    out[n.name] = result;
    if (result.length > 0) for (const next of wf.connections[n.name]?.main?.[branch] ?? []) await step(wf.nodes.find((x: Json) => x.name === next.node), result);
  };
  await step(wf.nodes.find((n: Json) => String(n.type).endsWith("scheduleTrigger")), [{ json: {} }]);
  return out;
}

/** Runs one Code node of a published workflow on its own, with `json` as its input. */
export async function runNode(name: string, node: string, json: Json, bridge: Bridge, opts: Options = {}): Promise<Json[]> {
  const n = loadWorkflow(name).activeVersion.nodes.find((x: Json) => x.name === node), input = [{ json }];
  const $env = { QDRANT_API_KEY: "k", GOVERNANCE_API_KEY: bridge.key, MEMORY_SERVER_URL: bridge.url, ...opts.env };
  return items(await vm.runInNewContext(`(async () => {${n.parameters.jsCode}\n})()`, { $env, $input: { first: () => input[0], all: () => input }, helpers: { httpRequest: (o: Json) => send(o, opts) }, console }));
}
