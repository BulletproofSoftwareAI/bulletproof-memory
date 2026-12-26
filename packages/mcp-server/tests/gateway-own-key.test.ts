// The memory gateway of n8n in team mode, against the server's real handler: each caller sends their own key, and the
// answer has what the server lets that person see (docs/TEAM-MEMORY.md).
import { afterEach, beforeEach, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT, cleanEnvironment, createStore, put, restoreEnvironment, serve, uuid, type Server, type Store } from "./helpers/two-people.js";
import { runNode, serve as listen, type Bridge } from "./helpers/workflow-run.js";

type Json = Record<string, any>;
const key = () => randomBytes(24).toString("hex");
const KEYS: Record<string, string> = { operator: key(), alice: key(), bob: key(), reader: key(), stranger: key() };
const PEOPLE: Record<string, Json> = { alice: { grants: ["read", "write"], person: "alice" }, bob: { grants: ["read", "write"], person: "bob" }, reader: { grants: ["read"], person: "carol" } };
const env = (id: string) => `GATEWAY_TEST_${id.toUpperCase()}`;
let store: Store, server: Server, bridge: Bridge;

beforeEach(async () => {
  cleanEnvironment();
  process.env.GOVERNANCE_HTTP_PORT = "0";
  store = createStore(); store.install();
  const file = join(mkdtempSync(join(tmpdir(), "gateway-policy-")), "policy.json");
  writeFileSync(file, JSON.stringify({ version: 1, name: "team", principals: Object.fromEntries(Object.entries(PEOPLE).map(([id, p]) => [id, { ...p, key_env: env(id) }])) }), { mode: 0o600 });
  for (const id of Object.keys(PEOPLE)) process.env[env(id)] = KEYS[id];
  server = await serve({ GOVERNANCE_API_KEY: KEYS.operator, BPM_ACCESS_POLICY: file });
  bridge = await listen(server.idx, KEYS.operator);
  const memory = (owner: string, visibility: string) => ({ content: `${visibility} zebra of ${owner}`, type: "fact", project: PROJECT, created_at: new Date().toISOString(), owner, owner_assurance: "verified", visibility });
  put(store, "claude_memories", uuid(1), memory("alice", "private"));
  put(store, "claude_memories", uuid(2), memory("bob", "private"));
  put(store, "claude_memories", uuid(3), memory("bob", "project"));
  put(store, "claude_memories", uuid(4), { content: "nobody's zebra", type: "fact", project: PROJECT });
  put(store, "obsidian_docs", uuid(5), { ...memory("alice", "private"), file_path: "a.md", title: "a" });
});
afterEach(async () => {
  await bridge.close(); await server.close(); store.restore();
  for (const id of Object.keys(PEOPLE)) delete process.env[env(id)];
  delete process.env.GOVERNANCE_HTTP_PORT;
  restoreEnvironment();
});
const ask = async (as: string, body: Json): Promise<{ status: number; body: Json }> =>
  (await runNode("claude-memory-gateway.json", "Call With Own Key", { headers: { "x-api-key": KEYS[as] }, body }, bridge, { env: { BPM_TEAM: "on" } }))[0].json;
const texts = (r: { body: Json }) => (r.body.memories ?? r.body.documents ?? []).map((m: Json) => m.content).sort();

it("each person recalls their own memories and what is shared, and nobody finds one without an owner", async () => {
  const q = { action: "recall", query: "zebra", threshold: 0.01, limit: 10 };
  expect(texts(await ask("alice", q))).toEqual(["private zebra of alice", "project zebra of bob"]);
  expect(texts(await ask("bob", q))).toEqual(["private zebra of bob", "project zebra of bob"]);
  expect(texts(await ask("reader", q))).toEqual(["project zebra of bob"]);
});
it("the vault is searched as the person too", async () => {
  const q = { action: "rag_search", query: "zebra", threshold: 0.01 };
  expect(texts(await ask("alice", q))).toEqual(["private zebra of alice"]);
  expect(texts(await ask("bob", q))).toEqual([]);
});
it("a store belongs to the person of the key, whatever the request says", async () => {
  const r = await ask("alice", { action: "store", content: "giraffe", project: PROJECT, visibility: "project", owner: "bob", owner_assurance: "verified" });
  expect(r).toMatchObject({ status: 200, body: { success: true } });
  expect(store.col("claude_memories").get(r.body.id)).toMatchObject({ content: "giraffe", owner: "alice", owner_assurance: "verified", visibility: "project" });
  const plain = await ask("alice", { action: "store", content: "okapi", project: PROJECT });
  expect(store.col("claude_memories").get(plain.body.id)).toMatchObject({ owner: "alice", visibility: "private" });
});
it("who may only read stores nothing, and an unknown key gets nothing", async () => {
  const before = JSON.stringify(store.dump().claude_memories);
  expect((await ask("reader", { action: "store", content: "x", project: PROJECT })).status).toBe(403);
  for (const as of ["stranger", "operator"]) for (const action of ["store", "recall", "rag_search"]) {
    const r = await ask(as, { action, content: "x", query: "zebra" });
    expect(r.status).toBe(as === "stranger" ? 401 : 403);
    expect(JSON.stringify(r.body)).not.toContain("zebra");
  }
  expect(JSON.stringify(store.dump().claude_memories)).toBe(before);
});
it("the formatter's check knows a person's key", async () => {
  const check = async (as: string) => (await runNode("agent-output-visual-formatter.json", "Caller Check", { headers: { "x-api-key": KEYS[as] }, body: {} }, bridge, { env: { BPM_TEAM: "on" } }))[0].json.refused?.status;
  expect([await check("alice"), await check("reader"), await check("stranger")]).toEqual([undefined, undefined, 401]);
});
