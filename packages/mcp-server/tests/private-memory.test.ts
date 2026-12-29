// Private memories stay on a person's own computer (docs/PRIVATE-MEMORY.md), from one end to the other:
// that computer's server with its store, the team server as a process of its own with its store, and
// between them a recorder of every byte.
//
// With BPM_STACK_TEST=1 the team server uses Qdrant and Postgres of docker-compose.yml in containers of
// its own (helpers/team-process.ts), and its backup is made, searched and restored. Without it the store
// is a fake and those parts are skipped.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROJECT, cleanEnvironment, createStore, put, restoreEnvironment, serve, uuid, type Person, type Server, type Store } from "./helpers/two-people.js";
import { rowsNotShared } from "../src/shared-only-tables.js";
import { dockerStores, recorder, secret, stubStores, teamProcess, type DockerStores, type Stores, type TeamProcess } from "./helpers/team-process.js";

type Json = Record<string, any>;
const HERE = dirname(fileURLToPath(import.meta.url)), REPO = join(HERE, "..", "..", "..");
const STACK = process.env.BPM_STACK_TEST === "1", MAIN = "claude_memories", MINUTES = 60_000;
const ALICE = secret(), HOOKS = secret(), realFetch = globalThis.fetch;
/** Words that are only in private memories. */
const MARKERS = { tool: "quokkaprivatetool", bridge: "quokkaprivatebridge", session: "quokkaprivatesession", episode: "quokkaprivateepisode" };
const SHARED = "The staging database is rebuilt every Monday, zebrashared.";

let stores: Stores, team: TeamProcess, line: Awaited<ReturnType<typeof recorder>>;
let own: Store, app: Server, bridge: HttpServer, bridgeUrl = "";
let asked: string[] = [], person: Person;

/** Every place of the team server that has this word. */
async function teamHas(word: string): Promise<string[]> {
  const places = { ...(await stores.holds()), "its log": team.log(), "sent to it": JSON.stringify(line.requests) };
  return Object.entries(places).filter(([, text]) => text.includes(word)).map(([name]) => name);
}
/** What the hooks and the workflows of this computer do: a call of its own bridge. */
async function here(tool: string, args: Json): Promise<Json> {
  const r = await realFetch(`${bridgeUrl}/tools/call`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": HOOKS }, body: JSON.stringify({ tool, args }) });
  return { status: r.status, ...(await r.json() as Json) };
}
const direct = async (path: string, body: Json): Promise<{ status: number; text: string }> => {
  const r = await realFetch(`${team.url}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": ALICE }, body: JSON.stringify(body) });
  return { status: r.status, text: await r.text() };
};
/** Let the fake store of this computer find everything it has. */
const findable = (): void => { for (const c of own.asked) own.searchHits[c] = [...own.col(c).keys()]; };

beforeAll(async () => {
  stores = STACK ? await dockerStores() : await stubStores();
  team = await teamProcess(stores, { alice: { grants: ["read", "write", "forget"], projects: [PROJECT], person: "alice", key: ALICE } }, { BPM_TEAM: "on", BPM_SHARED_ONLY: "on" });
  const first = await team.start();
  expect(first.running, first.log).toBe(true);
  line = await recorder(() => team.url);

  cleanEnvironment();
  own = createStore(); own.install();
  const stub = globalThis.fetch;
  globalThis.fetch = (async (to: string, init?: RequestInit) => {
    if (String(to).startsWith(line.url)) return realFetch(to, init);
    // The model of this computer, asked for the facts of the episodes.
    if (String(to).endsWith("/api/generate") && String(init?.body).includes("distinct factual statements")) return Response.json({ response: JSON.stringify(String(init?.body).match(/quokkaprivateepisode/) ? [`A fact about ${MARKERS.episode}`] : []) });
    return stub(to, init);
  }) as typeof fetch;
  app = await serve({ GOVERNANCE_API_KEY: HOOKS, GOVERNANCE_HTTP_PORT: "0", BPM_TEAM_SERVER_URL: line.url, BPM_TEAM_SERVER_KEY: ALICE }, (q) => { asked.push(q.message); return person(q); });
  bridge = createServer((req, res) => { void app.idx.governanceRequestHandler(req, res); });
  await new Promise<void>((r) => bridge.listen(0, "127.0.0.1", r));
  bridgeUrl = `http://127.0.0.1:${(bridge.address() as AddressInfo).port}`;
}, 5 * MINUTES);
afterAll(async () => {
  await app?.close();
  if (bridge) { bridge.closeAllConnections(); await new Promise<void>((r) => bridge.close(() => r())); }
  own?.restore(); restoreEnvironment();
  await line?.close(); await team?.stop(); await stores?.close();
}, 2 * MINUTES);

/** A Claude Code hook of this checkout, with the settings of this computer and those of the team server. */
function hook(script: string, input: Json, env: Record<string, string>): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn("bash", ["-p", join(REPO, "integrations", "claude-code", "hooks", script)], {
      env: { PATH: process.env.PATH, BPM_GOVERNANCE_URL: bridgeUrl, BPM_TEAM_SERVER_URL: line.url, BPM_TEAM_SERVER_KEY: ALICE, ...env }, stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    for (const s of [child.stdout, child.stderr]) s.on("data", (d) => { out += String(d); });
    child.on("close", (code) => resolve({ code, out }));
    child.stdin.end(JSON.stringify(input));
  });
}

describe("done: private memories stay on this computer", () => {
  it("1. private memories, then everything automatic: no word of them is on the team server", async () => {
    const stored = await app.call("memory_store", { content: `My salary talk is on Friday, ${MARKERS.tool}.`, type: "context" });
    expect(stored.json?.success, stored.text).toBe(true);
    await here("memory_store", { content: `I doubt the plan of my lead, ${MARKERS.bridge}.`, type: "fact", project: PROJECT });

    // The end of a session, with a fake model that writes the summary, and the recall before a prompt.
    const dir = mkdtempSync(join(tmpdir(), "private-memory-")), claude = join(dir, "claude"), settings = join(dir, "settings"), transcript = join(dir, "session.jsonl");
    writeFileSync(claude, `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '${JSON.stringify({ summary: `We prepared the ${MARKERS.session} letter.`, doing: "writing", pending: [], open_questions: [] })}'\n`, { mode: 0o755 });
    writeFileSync(settings, `GOVERNANCE_API_KEY=${HOOKS}\nBPM_TEAM_SERVER_URL=${line.url}\nBPM_TEAM_SERVER_KEY=${ALICE}\n`, { mode: 0o600 });
    writeFileSync(transcript, Array.from({ length: 6 }, (_, i) => JSON.stringify(i % 2 ? { type: "assistant", message: { id: `m${i}`, role: "assistant", content: [{ type: "text", text: `Step ${i} of the ${MARKERS.session} letter` }] } } : { type: "user", message: { role: "user", content: `Next part ${i} of the ${MARKERS.session} letter, please` } })).join("\n") + "\n");
    const env = { HOME: dir, BPM_ENV_FILE: settings, BPM_SESSION_STATE_DIR: join(dir, "state"), BPM_SESSION_CLAUDE_BIN: claude };
    const input = { session_id: "s-1", transcript_path: transcript, cwd: `/srv/work/${PROJECT}` };
    expect((await hook("session-end.sh", { ...input, hook_event_name: "SessionEnd", reason: "prompt_input_exit" }, env)).code).toBe(0);
    await expect.poll(() => JSON.stringify(own.dump()), { timeout: 20_000, interval: 200 }).toContain(MARKERS.session);
    findable();
    const recalled = await hook("prompt-memory-recall.sh", { ...input, hook_event_name: "UserPromptSubmit", prompt: `What about ${MARKERS.tool}?` }, env);
    expect(recalled.out).toContain(MARKERS.tool); // control: the hook did read this computer's store
    await hook("load-project-memory.sh", { ...input, hook_event_name: "SessionStart" }, env);
    await hook("session-warm-start.sh", { ...input, hook_event_name: "SessionStart" }, env);

    // The upkeep that the workflows and the assistant start.
    own.col("episodes").set(uuid(60), { task: `Wrote about ${MARKERS.episode}`, status: "completed", project: PROJECT, created_at: new Date().toISOString() });
    const upkeep: Array<[string, Json]> = [
      ["memory_recall", { query: MARKERS.bridge }], ["memory_organize", { operation: "cluster", query: MARKERS.tool }], ["contradiction_check", { operation: "detect", content: `Not ${MARKERS.bridge}` }], ["self_assess", { operation: "assess", task_type: MARKERS.tool }],
      ["compliance_dashboard", { operation: "overall" }], ["memory_consolidate", { operation: "consolidate" }], ["memory_prune", { operation: "identify" }], ["hippocampal_consolidation", { operation: "run_cycle" }],
      ["stigmergy_decay", { decay_rate: 0.1 }], ["session_recalled", {}],
    ];
    // Stopped at its arguments, or before: then its handler did nothing, and this test would show nothing.
    const notRun = /-32602|validation error|invalid arguments|not initialized|unsupported tool|unknown tool/i;
    expect((await app.call("memory_prune", {})).text, "control: without its arguments").toMatch(notRun);
    expect((await here("memory_organize", {})).status, "control: the same on the bridge").not.toBe(200);
    const onBridge = ["memory_recall", "memory_organize", "contradiction_check", "self_assess", "compliance_dashboard"];
    for (const [tool, args] of upkeep) {
      const answers = [await app.call(tool, args), ...(onBridge.includes(tool) ? [await here(tool, args)] : [])];
      for (const a of answers) expect([tool, a.isError ?? a.status !== 200, notRun.test(JSON.stringify(a))], JSON.stringify(a)).toEqual([tool, false, false]);
      if (tool === "memory_consolidate") expect((answers[0] as Json).json, "control: it had something to work on").toMatchObject({ episodes_processed: 1, facts_extracted: 1 });
    }
    findable();

    for (const marker of Object.values(MARKERS)) {
      expect(JSON.stringify(own.dump()), "control: it is stored here").toContain(marker);
      expect(await teamHas(marker)).toEqual([]);
    }
    expect(line.requests, "nothing by itself").toEqual([]);
    expect(asked).toEqual([]);
  }, 3 * MINUTES);

  it("3. no, a closed question and an app without it send nothing; after a yes the bytes sent are the bytes shown", async () => {
    for (const no of [{ action: "decline" }, { action: "cancel" }, { action: "accept", content: { share: false } }]) {
      person = async () => no;
      expect((await app.call("team_share", { content: SHARED, project: PROJECT })).json.shared).toBe(false);
    }
    expect(asked).toHaveLength(3);
    expect(line.requests).toEqual([]);

    person = async () => ({ action: "accept", content: { share: true } });
    const r = await app.call("team_share", { content: SHARED, project: PROJECT });
    expect(r.json, r.text).toMatchObject({ shared: true });
    const shown = asked[3]!.slice(asked[3]!.indexOf("\n\n") + 2), sent = JSON.parse(line.requests[0]!.raw) as Json;
    expect(line.requests).toHaveLength(1);
    expect(shown).toBe(SHARED);
    expect(Buffer.from(sent.args.content).equals(Buffer.from(shown))).toBe(true);
    expect(sent.args).toEqual({ content: SHARED, project: PROJECT, visibility: "project" });
    // Control for test 1: the same look finds what was shared, so it would find a private word too.
    expect(await teamHas("zebrashared")).toEqual(expect.arrayContaining(["store", "sent to it"]));
  }, MINUTES);

  it("3. an app without the question sends nothing", async () => {
    const other = await serve({ GOVERNANCE_HTTP_PORT: "0", BPM_TEAM_SERVER_URL: line.url, BPM_TEAM_SERVER_KEY: ALICE }), before = line.requests.length;
    expect((await other.call("team_share", { content: SHARED, project: PROJECT })).json).toMatchObject({ shared: false, error: expect.stringMatching(/cannot show the question/) });
    expect(line.requests).toHaveLength(before);
    await other.close();
  }, MINUTES);

  it("2. one search returns a private and a shared memory; the private one never reaches the team server", async () => {
    findable();
    const r = await app.call("team_search", { query: "is the staging database rebuilt on Friday or Monday", project: PROJECT });
    expect(JSON.stringify(r.json.this_computer)).toContain(MARKERS.tool);
    expect(JSON.stringify(r.json.team)).toContain("zebrashared");
    expect(JSON.stringify(r.json.team)).not.toContain("quokka");
    for (const marker of Object.values(MARKERS)) expect(await teamHas(marker)).toEqual([]);
  }, MINUTES);

  it("4. the team server refuses a private store, and starts again after normal use", async () => {
    for (const args of [{ content: "quokkarefused one" }, { content: "quokkarefused two", project: PROJECT, visibility: "private" }]) {
      expect((await direct("/tools/call", { tool: "memory_store", args })).text).toMatch(/shared memories only/);
    }
    expect((await direct("/memory/derive", { content: "quokkarefused three" })).status).toBe(403);
    expect(await teamHas("quokkarefused")).toEqual([]);
    const again = await team.start();
    expect(again.running, again.log).toBe(true);
    expect(JSON.stringify((await app.call("team_search", { query: "staging database", project: PROJECT })).json.team)).toContain("zebrashared");
  }, 2 * MINUTES);

  describe.runIf(STACK)("with the real databases", () => {
    let restored: DockerStores | undefined;
    afterAll(async () => { await restored?.close(); }, 2 * MINUTES);

    it("1. the backup has no private word; restored, it is the same store and the team server runs on it", async () => {
      const docker = stores as DockerStores;
      // The cold tier too: a shared row of its own, which only the Postgres part of the backup can bring back.
      await docker.sql(`INSERT INTO memory.memories_cold (id, qdrant_id, content, payload) VALUES ('${uuid(78)}', '${uuid(78)}', 'An old rule, zebracold.', '${JSON.stringify({ content: "An old rule, zebracold.", type: "fact", owner: "alice", visibility: "project", project: PROJECT })}')`);
      const { folder, out } = await docker.backup();
      expect(out).toMatch(/Backup complete/);
      expect(readFileSync(join(folder, "manifest"), "utf8")).toContain("\nmode shared-only\n");
      await team.stop();
      restored = await dockerStores();
      expect(await restored.restore(folder)).toMatch(/Restore complete: \d+ collections and Postgres/);
      const [was, is] = [await docker.records(), await restored.records()];
      const count = Object.values(was).flat().length;
      expect(count).toBeGreaterThan(0);
      expect(is).toEqual(was);
      const extensions = "SELECT extname, extversion, extnamespace::regnamespace FROM pg_extension ORDER BY 1";
      expect(await restored.sql(extensions)).toBe(await docker.sql(extensions));
      // A new database has it already, so the dump itself has to bring it.
      expect(gunzipSync(readFileSync(join(folder, "postgres.sql.gz"))).toString()).toContain("CREATE EXTENSION IF NOT EXISTS vector ");
      const rows = "SELECT to_jsonb(m) FROM memory.memories_cold m ORDER BY qdrant_id";
      expect(await restored.sql(rows)).toBe(await docker.sql(rows));
      expect(await restored.sql(rows)).toContain("zebracold");
      // Whose each table is, and who may use it: the server, n8n and the journal have a role each.
      const rights = "SELECT n.nspname, c.relname, c.relowner::regrole, c.relacl FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('audit', 'memory', 'operational', 'telemetry') AND c.relkind IN ('r', 'p', 'S', 'v') ORDER BY 1, 2";
      expect(await restored.sql(rights)).toBe(await docker.sql(rights));
      expect(await restored.sql(rights)).toContain("memory|journal|memory_journal");
      const held = Object.values(await restored.holds()).join("\n");
      expect(held, "control: the shared word is in the backup").toContain("zebrashared");
      expect(held).not.toContain("quokka");

      const second = await teamProcess(restored, { alice: { grants: ["read"], projects: [PROJECT], person: "alice", key: ALICE } }, { BPM_TEAM: "on", BPM_SHARED_ONLY: "on" });
      const started = await second.start();
      expect(started.running, started.log).toBe(true);
      const found = await realFetch(`${second.url}/tools/call`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": ALICE }, body: JSON.stringify({ tool: "memory_recall", args: { query: "staging database", project: PROJECT } }) });
      expect(await found.text()).toContain("zebrashared");
      await second.stop();
      console.log(`RESTORED: ${count} records in ${Object.keys(was).length} collections, equal to the original, and the Postgres dump`);
      const back = await team.start();
      expect(back.running, back.log).toBe(true);
    }, 6 * MINUTES);

    it("4. every table of Postgres is looked at: one row that may hold words is found, and none after normal use", async () => {
      const docker = stores as DockerStores;
      const sql = async (text: string): Promise<{ rows: Json[] }> => ({ rows: JSON.parse((await docker.sql(`SELECT coalesce(json_agg(t), '[]') FROM (${text}) t`)) || "[]") as Json[] });
      const cold = async (): Promise<number> => 0;
      expect(await rowsNotShared(sql, cold)).toEqual([]);
      expect(Number(await docker.sql("SELECT count(*) FROM operational.audit_log")), "control: there are rows").toBeGreaterThan(0);
      const id = `'${uuid(90)}'`, words = "'a quokka diary'";
      const rows: Array<[string, string, string]> = [
        ["operational.audit_log", "id, qdrant_id, payload", `${id}, 'x', '{}'`], ["operational.audit_log", "id, qdrant_id, project, payload", `${id}, 'x', ${words}, '{}'`],
        ["operational.audit_log", "id, qdrant_id, payload", `${id}, 'x', '{"details":{"deep":[{"reason":"a quokka diary"}]}}'`],
        ["audit.recall_trace", "trace_id, query", `${id}, ${words}`], ["audit.recall_trace", "trace_id, query, project", `${id}, 'sha256:${"0".repeat(64)}', ${words}`],
        ["audit.security_events", "id, ts, kind, flagged, payload", `${id}, now(), 'guard_decision', false, '{"decision":{"reason":"a quokka diary"}}'`],
        ["memory.beliefs", "id, content, confidence", `'x', ${words}, 1`], ["memory.session_transcripts", "id, qdrant_id, session_id, expires_at, payload", `${id}, 'x', 'x', now(), '{}'`],
        ["memory.episodes", "id, qdrant_id, payload", `${id}, 'x', '{}'`], ["operational.forensic_events", "id, qdrant_id, payload", `${id}, 'x', '{}'`],
        ["telemetry.sessions", "session_id, project_slug", `${id}, 'x'`],
      ];
      for (const [n, [table, columns, values]] of rows.entries()) {
        await docker.sql(`INSERT INTO ${table} (${columns}) VALUES (${values})`);
        const found = await rowsNotShared(sql, cold), key = columns.split(",")[0]!;
        await docker.sql(`SET session_replication_role = replica; DELETE FROM ${table} WHERE ${key} = ${values.split(",")[0]}`);
        expect([table, found]).toEqual([table, n === 0 ? [] : [{ place: `${table} in Postgres`, count: 1 }]]); // the first is the control: a row without words
      }
      expect(await rowsNotShared(sql, cold)).toEqual([]);
    }, 6 * MINUTES);

    it("1. with something in the databases that is not shared there is no backup; what n8n keeps is left out", async () => {
      const docker = stores as DockerStores;
      const refused = async (): Promise<string> => { const r = await docker.runBackup({}, mkdtempSync(join(tmpdir(), "backup-private-"))); expect(r.code, r.out + r.err).toBe(1); return r.out + r.err; };
      await docker.qdrant("PUT", "/collections/session_transcripts", { vectors: { size: 768, distance: "Cosine" } });
      await docker.qdrant("PUT", "/collections/session_transcripts/points?wait=true", { points: [{ id: uuid(91), vector: new Array(768).fill(0.1), payload: { content: "quokkasession" } }] });
      const said = await refused();
      expect(said).toMatch(/1 in session_transcripts/);
      expect(said).not.toContain("quokkasession");
      await docker.qdrant("POST", "/collections/session_transcripts/points/delete?wait=true", { points: [uuid(91)] });
      // n8n is not in this stack: a table of its name, with a run in it.
      await docker.sql("CREATE TABLE public.execution_data (data text); INSERT INTO public.execution_data VALUES ('quokkarun')");
      // A large object is in no table, so the check does not see it.
      await docker.sql("SELECT lo_from_bytea(0, 'quokkablob')");
      const { folder, out } = await docker.backup();
      expect(out).toMatch(/Backup complete[^]*What n8n keeps is not in it/);
      expect(readFileSync(join(folder, "manifest"), "utf8")).toContain("\nmode shared-only\n");
      const dump = gunzipSync(readFileSync(join(folder, "postgres.sql.gz"))).toString();
      expect(dump, "control: the rest is there").toContain("zebracold");
      expect(dump).not.toMatch(/quokkarun|execution_data/);
      expect(dump).not.toContain(Buffer.from("quokkablob").toString("hex"));
      await docker.sql("DROP TABLE public.execution_data");
      expect((await docker.backup()).out).toMatch(/Backup complete/); // control: what is left is shared
    }, 6 * MINUTES);

    it("a restore that fails leaves what writes stopped, and Postgres as it was", async () => {
      const at = restored!, { folder } = await (stores as DockerStores).backup();
      const before = await at.sql("SELECT count(*) FROM memory.memories_cold");
      writeFileSync(join(folder, "postgres.sql.gz"), gzipSync("DROP SCHEMA memory CASCADE;\nSELECT no_such_function();\n-- PostgreSQL database dump complete\n"));
      await expect(at.restore(folder)).rejects.toThrow(/postgres\.sql\.gz is not the file that was backed up[^]*Nothing was changed/);
      const list = join(folder, "manifest"), hash = createHash("sha256").update(readFileSync(join(folder, "postgres.sql.gz"))).digest("hex");
      writeFileSync(list, readFileSync(list, "utf8").replace(/\S+(?= {2}postgres)/, hash));
      await expect(at.restore(folder)).rejects.toThrow(/Postgres was not restored/);
      expect(await at.sql("SELECT count(*) FROM memory.memories_cold")).toBe(before);
    }, 3 * MINUTES);

    it("a backup that is not complete says so and keeps its .partial name", async () => {
      const docker = stores as DockerStores;
      for (const wrong of [{ QDRANT_API_KEY: "wrong" }, { COMPOSE_PROJECT_NAME: "no-such-project" }]) {
        const to = mkdtempSync(join(tmpdir(), "backup-fails-")), r = await docker.runBackup(wrong, to);
        expect(r.code, r.out + r.err).toBe(1);
        expect(r.err).toMatch(/This is not a backup: .*\.partial/);
        expect(r.out).not.toMatch(/Backup complete:/);
      }
    }, MINUTES);

    it("the backup of a normal server has n8n's tables too, and does not go into a stack for shared memories only", async () => {
      const from = stores as DockerStores, to = restored!, n8n = "SELECT name FROM public.workflow_entity";
      const shared = (await from.backup()).folder;
      await from.sql("CREATE TABLE public.workflow_entity (name text); INSERT INTO public.workflow_entity VALUES ('zebraflow')");
      from.normal();
      const { folder, out } = await from.backup();
      expect(out).not.toMatch(/n8n/);
      await expect(to.restore(folder)).rejects.toThrow(/keeps shared memories only, and the backup is not[^]*Nothing was changed/);
      expect(await to.sql("SELECT to_regclass('public.workflow_entity') IS NULL")).toBe("t");
      to.normal();
      expect(await to.restore(folder)).toMatch(/Restore complete/);
      expect(await to.records()).toEqual(await from.records());
      expect([await from.sql(n8n), await to.sql(n8n)]).toEqual(["zebraflow", "zebraflow"]);
      // A backup of shared memories only on top: what n8n has there stays.
      expect(await to.restore(shared)).toMatch(/Restore complete/);
      expect(await to.sql(n8n)).toBe("zebraflow");
    }, 6 * MINUTES);
  });

  it("4. it does not start on a store with a private memory", async () => {
    const put = await stores.qdrant("PUT", `/collections/${MAIN}/points?wait=true`, { points: [{ id: uuid(77), vector: new Array(768).fill(0.1), payload: { content: "x", type: "fact", owner: "alice", visibility: "private", project: PROJECT } }] });
    expect(put.status ?? "ok").toBe("ok");
    const r = await team.start();
    expect(r).toMatchObject({ running: false, code: 1 });
    expect(r.log).toMatch(/refusing to start: .*private/);
  }, MINUTES);
});

describe("done: a one-person install without the new settings", () => {
  it("5. behaves as before", async () => {
    const calls = line.requests.length, one = await serve({ GOVERNANCE_API_KEY: HOOKS, GOVERNANCE_HTTP_PORT: "0" });
    const manifest = JSON.parse(readFileSync(join(REPO, "contracts", "mcp-tools-v1.json"), "utf8")) as { tools: Array<{ name: string }> };
    expect((await one.tools()).map((t) => t.name).sort()).toEqual(manifest.tools.map((t) => t.name));
    put(own, MAIN, uuid(50), { content: "an old private note", type: "fact", owner: "someone", visibility: "private", project: PROJECT, created_at: "2026-01-02T03:04:05.000Z" });
    const stored = await one.call("memory_store", { content: "A note without any visibility", type: "fact" });
    expect(stored.json.success, stored.text).toBe(true);
    findable();
    expect((await one.call("memory_recall", { query: "note", limit: 20 })).text).toContain("A note without any visibility");
    const http = createServer((req, res) => { void one.idx.governanceRequestHandler(req, res); });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    const health = await (await realFetch(`http://127.0.0.1:${(http.address() as AddressInfo).port}/governance/health`, { headers: { "x-api-key": HOOKS } })).json() as Json;
    expect(health).not.toHaveProperty("shared_only");
    expect(health.team).toBe(false);
    http.closeAllConnections(); await new Promise<void>((r) => http.close(() => r()));
    await one.close();
    expect(line.requests).toHaveLength(calls);
  }, MINUTES);
});
