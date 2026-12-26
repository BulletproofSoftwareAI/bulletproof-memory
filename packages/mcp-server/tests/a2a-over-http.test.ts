// BPM_A2A_OVER_HTTP: a2a_protocol on the HTTP bridge, off by default. Asked over a socket, against the server's real
// request handler and its real gateway client; only the store, the model and the gateway behind fetch are fakes.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanEnvironment, createStore, restoreEnvironment, serve as startServer, uuid, type Server, type Store } from "./helpers/two-people.js";
import { serve, type Bridge } from "./helpers/workflow-run.js";

type Json = Record<string, any>;
const GATEWAY = "http://127.0.0.1:18199", JOB = "11111111-2222-4333-8444-555555555555", AGENT = "bp-test:reader";
const key = () => randomBytes(24).toString("hex");
const KEYS = { operator: key(), writer: key(), ann: key(), gateway: key() };
const TEXT = "MARKER the text of a memory", ANSWER = "the words of the agent";
const OFF = '{"error":"Unsupported tool: a2a_protocol"}'; // the answer of 3.3.1, byte for byte
const policy = (principals: Json): string => {
  const file = join(mkdtempSync(join(tmpdir(), "a2a-over-http-")), "policy.json");
  writeFileSync(file, JSON.stringify({ version: 1, name: "a2a", principals }), { mode: 0o600 });
  return file;
};

let store: Store, sent: Array<{ url: string; method: string; headers: Json; body: any }>, printed: string[], onJob: (() => Promise<void>) | null = null;
const open: Array<() => Promise<void>> = [];
beforeAll(() => {
  cleanEnvironment();
  store = createStore(); store.install();
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input);
    if (/qdrant|ollama/i.test(url) || url.startsWith(process.env.QDRANT_URL!) || url.startsWith(process.env.OLLAMA_URL!)) return inner(input, init);
    sent.push({ url, method: init?.method ?? "GET", headers: init?.headers ?? {}, body: init?.body ? JSON.parse(init.body) : undefined });
    const answer = (status: number, json: unknown) => new Response(JSON.stringify(json), { status, headers: { "content-type": "application/json" } });
    if (url === `${GATEWAY}/.well-known/agent.json`) return answer(200, { agents: [{ id: AGENT, name: "Reader", description: "reads", capabilities: ["reading"] }] });
    if (url === `${GATEWAY}/api/v1/agents/${AGENT}/invoke`) return answer(202, { job_id: JOB, status: "pending" });
    if (url === `${GATEWAY}/api/v1/jobs/${JOB}`) await onJob?.();
    if (url === `${GATEWAY}/api/v1/jobs/${JOB}`) return answer(200, { job_id: JOB, status: "completed", result: ANSWER });
    return answer(404, {});
  }) as typeof fetch;
  printed = [];
  for (const m of ["log", "error", "warn"] as const) vi.spyOn(console, m).mockImplementation((...a) => { printed.push(a.map(String).join(" ")); });
});
afterEach(async () => { for (const close of open.splice(0)) await close(); });
afterAll(() => { vi.restoreAllMocks(); restoreEnvironment(); });

async function start(env: Record<string, string>): Promise<{ server: Server; bridge: Bridge }> {
  sent = []; printed.length = 0; onJob = null;
  store.empty();
  const server = await startServer({ GOVERNANCE_API_KEY: KEYS.operator, GOVERNANCE_HTTP_PORT: "0", RERANK_ENABLED: "false", A2A_GATEWAY_URL: GATEWAY, A2A_GATEWAY_API_KEY: KEYS.gateway, ...env });
  const bridge = await serve(server.idx as any, KEYS.operator);
  open.push(async () => { await bridge.close(); await server.close(); });
  return { server, bridge };
}
async function ask(bridge: Bridge, args: Json, as = KEYS.operator, tool = "a2a_protocol"): Promise<{ status: number; body: string; json: any }> {
  const { request } = await import("node:http");
  return new Promise((resolve, reject) => {
    const r = request(`${bridge.url}/tools/call`, { method: "POST", headers: { "x-api-key": as, "content-type": "application/json" } }, (res) => {
      let body = ""; res.on("data", (d) => { body += d; }); res.on("end", () => {
        const outer = JSON.parse(body), text = outer?.content?.[0]?.text;
        let json: any = outer; try { if (text) json = JSON.parse(text); } catch { json = text; }
        resolve({ status: res.statusCode!, body, json });
      });
    });
    r.on("error", reject); r.end(JSON.stringify({ tool, args }));
  });
}
const DELEGATE = { operation: "delegate", agent_id: AGENT, task_type: "review", payload: { text: TEXT } };
const audits = (): Json[] => Object.values(store.dump().audit_log ?? {});
const ON = { BPM_A2A_OVER_HTTP: "true" };

describe("off", () => {
  it.each<[string, Record<string, string>]>([["unset", {}], ...["", "false", "TRUE", "True", " true", "true ", "true\n", "1", "on", "yes", "true,delegate"].map((v): [string, Record<string, string>] => [JSON.stringify(v), { BPM_A2A_OVER_HTTP: v }])])(
    "%s: every operation is refused as before, and nothing is sent", async (_name, env) => {
      const { bridge } = await start(env);
      for (const args of [DELEGATE, { operation: "poll", task_id: uuid(1) }, { operation: "discover", query: "x" }, {}]) {
        const r = await ask(bridge, args);
        expect([r.status, r.body]).toEqual([400, OFF]);
      }
      expect(sent).toEqual([]);
      expect((await ask(bridge, { operation: "guidance" }, KEYS.operator, "stigmergy")).body).toBe(OFF.replace("a2a_protocol", "stigmergy")); // control: like any tool that is not on the bridge
    });

  it("in team mode it stays off with the setting on, for the operator's key and for a person's", async () => {
    const env = { BPM_ACCESS_POLICY: policy({ ann: { grants: ["read", "write", "forget", "admin", "all_projects"], person: "ann", key_env: "ANN_KEY" } }), ANN_KEY: KEYS.ann };
    const { bridge } = await start({ ...ON, ...env });
    for (const who of [KEYS.operator, KEYS.ann]) {
      const r = await ask(bridge, DELEGATE, who);
      expect([r.status, r.body]).toEqual([400, OFF]);
    }
    expect(sent).toEqual([]);
    expect(printed.join("\n")).toContain("BPM_A2A_OVER_HTTP has no effect in team mode");
  });
});

describe("on", () => {
  it("delegates to an agent of the gateway's registry, at the configured address, and a poll gives the result", async () => {
    const { bridge } = await start(ON);
    const r = await ask(bridge, { ...DELEGATE, priority: "low", deadline: "2999-01-01T00:00:00Z" });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ success: true, status: "completed", result: { output: ANSWER, output_len: ANSWER.length } });
    expect(sent.map((s) => s.url)).toEqual([`${GATEWAY}/.well-known/agent.json`, `${GATEWAY}/api/v1/agents/${AGENT}/invoke`, `${GATEWAY}/api/v1/jobs/${JOB}`]);
    expect(JSON.stringify(sent[1].body)).toContain(TEXT);
    const again = await ask(bridge, { operation: "poll", task_id: r.json.task_id });
    expect(again.json).toMatchObject({ success: true, status: "completed", result: { already_terminal: true, output: ANSWER } });
  });

  it.each<[string, Json]>([
    ["agent_card", { operation: "agent_card" }],
    ["handle_task", { operation: "handle_task", task_type: "review", source_agent: "someone" }],
    ["discover", { operation: "discover", query: "x" }],
    ["no operation", {}],
    ["an unknown operation", { operation: TEXT }],
    ["delegate with an address", { ...DELEGATE, url: "http://elsewhere.test/" }],
    ["delegate with a gateway", { ...DELEGATE, gateway_url: "http://elsewhere.test/" }],
    ["delegate with a caller", { ...DELEGATE, source_agent: "someone-else" }],
    ["delegate to an address", { ...DELEGATE, agent_id: "http://elsewhere.test/x" }],
    ["delegate to a path", { ...DELEGATE, agent_id: "bp-test:reader/../../x" }],
    ["delegate to a stored agent card", { ...DELEGATE, agent_id: uuid(7) }],
    ["delegate without an agent", { operation: "delegate", task_type: "review" }],
    ["delegate with a text as its type", { ...DELEGATE, task_type: TEXT }],
    ["delegate with a text as its deadline", { ...DELEGATE, deadline: TEXT }],
    ["poll without an id", { operation: "poll" }],
    ["poll with an address", { operation: "poll", task_id: uuid(1), url: "http://elsewhere.test/" }],
    ["poll with a field of delegate", { operation: "poll", task_id: uuid(1), payload: { text: TEXT } }],
    ["poll with a text as its id", { operation: "poll", task_id: TEXT }],
  ])("refuses %s: nothing sent, stored or repeated", async (_name, args) => {
    const { bridge } = await start(ON);
    const before = JSON.stringify([store.dump().a2a_agents ?? {}, store.dump().a2a_tasks ?? {}]);
    const r = await ask(bridge, args);
    expect(r.status).toBe(400);
    expect(r.body).toContain("a2a_protocol on the bridge takes");
    expect(r.body).not.toMatch(/MARKER|elsewhere|someone/);
    expect(sent).toEqual([]);
    expect(JSON.stringify([store.dump().a2a_agents ?? {}, store.dump().a2a_tasks ?? {}])).toBe(before);
    expect((await ask(bridge, DELEGATE)).json).toMatchObject({ status: "completed" }); // control
  });

  it("an address inside the payload is data: the request goes to the configured gateway only", async () => {
    const { bridge } = await start(ON);
    expect((await ask(bridge, { ...DELEGATE, payload: { url: "http://elsewhere.test/", gateway_url: "http://elsewhere.test/" } })).json).toMatchObject({ status: "completed" });
    expect(sent.length).toBe(3);
    for (const s of sent) expect(s.url.startsWith(`${GATEWAY}/`)).toBe(true);
  });

  it("a poll during the wait follows the running job in the real store requests, and both get the text", async () => {
    const { bridge } = await start(ON);
    let during: Promise<{ json: any }> | undefined;
    onJob = async () => {
      onJob = null; // the poll's own question to the gateway is not held up
      const id = Object.keys(store.dump().a2a_tasks)[0];
      expect(store.dump().a2a_tasks[id]).toMatchObject({ job_id: JOB, status: "pending" });
      during = ask(bridge, { operation: "poll", task_id: id });
      await during;
    };
    const mine = await ask(bridge, DELEGATE);
    expect(mine.json).toMatchObject({ status: "completed", result: { output: ANSWER } });
    expect(mine.json.result.persistence_error).toBeUndefined();
    expect((await during)?.json).toMatchObject({ success: true, status: "completed", result: { output: ANSWER } });
    expect(store.dump().a2a_tasks[mine.json.task_id]).toMatchObject({ status: "completed", terminal: true, result: { output: ANSWER } });
  });

  it("needs the admin grant for both operations, and a known key", async () => {
    const { bridge } = await start({ ...ON, BPM_ACCESS_POLICY: policy({ writer: { grants: ["read", "write", "all_projects"], key_env: "WRITER_KEY" } }), WRITER_KEY: KEYS.writer });
    const mine = await ask(bridge, DELEGATE);
    expect(mine.json).toMatchObject({ status: "completed" }); // control: the operator
    sent.length = 0;
    for (const args of [DELEGATE, { operation: "poll", task_id: mine.json.task_id }]) {
      const r = await ask(bridge, args, KEYS.writer);
      expect(r.status).toBe(403);
      expect(r.body).toContain("AccessDenied");
      expect(r.body).not.toContain("done");
    }
    expect((await ask(bridge, DELEGATE, key())).status).toBe(401);
    expect(sent).toEqual([]);
  });

  it("checks the admin grant once for each call: a broker takes a proof only once", async () => {
    const { bridge } = await start(ON);
    const checks = () => audits().filter((a) => a.action === "access" && String(a.details?.target).startsWith("a2a_protocol")).map((a) => a.details.operations);
    const mine = await ask(bridge, DELEGATE);
    await vi.waitFor(() => expect(checks()).toEqual(["admin"]));
    await ask(bridge, { operation: "poll", task_id: mine.json.task_id });
    await vi.waitFor(() => expect(checks()).toEqual(["admin", "admin"]));
  });

  it("no key and no text of the payload in the log, the audit records or an error", async () => {
    const { bridge } = await start(ON);
    const ok = await ask(bridge, DELEGATE);
    const failed = await ask(bridge, { ...DELEGATE, agent_id: "bp-test:nobody" });
    expect(failed.json).toMatchObject({ success: false, status: "failed" });
    expect(sent.some((s) => JSON.stringify(s.headers).includes(KEYS.gateway))).toBe(true); // control: the key was used
    const records = audits().filter((a) => String(a.action).startsWith("a2a_"));
    expect(records.map((a) => a.action).sort()).toEqual(expect.arrayContaining(["a2a_task_delegated", "a2a_task_failed"]));
    for (const text of [printed.join("\n"), JSON.stringify(audits()), failed.body, ok.body])
      for (const secret of ["MARKER", KEYS.gateway, KEYS.operator]) expect(text).not.toContain(secret);
  });

  it("changes neither the terminal's tool list nor what else is on the bridge", async () => {
    const off = await start({}), offTools = JSON.stringify(await off.server.tools());
    const on = await start(ON);
    expect(JSON.stringify(await on.server.tools())).toBe(offTools);
    expect(offTools).toContain("a2a_protocol"); // control
    expect((await ask(on.bridge, {}, KEYS.operator, "agent_identity")).body).toBe(OFF.replace("a2a_protocol", "agent_identity"));
  });
});
