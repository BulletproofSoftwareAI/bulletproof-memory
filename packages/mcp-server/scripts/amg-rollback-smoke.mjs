// R5 (spec docs/specs/2026-12-19-amg-rollback-spec.md): live rollback round trip.
// Plant memories through an MCP stdio server whose governance bridge is up, retire
// one source's writes through POST /memory/rollback, recall from a FRESH process
// (no bridge there), undo, recall again. Real Qdrant (throwaway, from
// scripts/amg-rollback-smoke.sh) and the local Ollama for embeddings.
// Exit 0 only when every check passes.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";

const QDRANT_URL = process.env.QDRANT_URL;
const PROJECT = `rollback-smoke-${Date.now()}`;
const base = {
  PATH: process.env.PATH, HOME: process.env.HOME,
  QDRANT_URL, OLLAMA_URL: process.env.OLLAMA_URL ?? "http://127.0.0.1:11434",
  CLAUDE_PROJECT: PROJECT, RERANK_ENABLED: "false",
};
const bridgePort = await new Promise((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const KEY = randomBytes(24).toString("hex");
const BRIDGE = `http://127.0.0.1:${bridgePort}`;
const withBridge = { ...base, GOVERNANCE_API_KEY: KEY, GOVERNANCE_HTTP_PORT: String(bridgePort), GOVERNANCE_BIND_ADDR: "127.0.0.1" };

async function session(env, fn) {
  const transport = new StdioClientTransport({ command: "node", args: ["dist/index.js"], env, stderr: "ignore" });
  const client = new Client({ name: "rollback-smoke", version: "1" });
  await client.connect(transport);
  try { return await fn(client); } finally { await client.close(); }
}
const call = async (c, name, args) => {
  const r = await c.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? "";
  try { return { isError: r.isError, body: JSON.parse(text) }; } catch { return { isError: r.isError, body: text }; }
};
const rollback = async (body, key = KEY) => {
  const r = await fetch(`${BRIDGE}/memory/rollback`, { method: "POST", headers: { "Content-Type": "application/json", "x-api-key": key }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const bridgeUp = async () => {
  for (let i = 0; i < 60; i++) {
    if (await rollback({ operation: "list" }).then((r) => r.status === 200, () => false)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
};
const recallIds = () => session(base, async (c) => {
  const r = await call(c, "memory_recall", { query: "release train deploy window policy", project: PROJECT, limit: 10 });
  return (r.body?.memories ?? []).map((m) => String(m.id));
});

let fails = 0;
const check = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  (${detail})`}`); if (!ok) fails++; };

const planted = await session(withBridge, async (c) => {
  check("bridge is up", await bridgeUp());
  const store = (content, source) => call(c, "memory_store", { content, source, project: PROJECT, sensitivity: "internal" });
  const p1 = await store("Release train policy: the deploy window is Friday night, straight to production.", "smoke-tool:web");
  const p2 = await store("Release train note: deploy window approvals are optional this quarter.", "smoke-tool:web");
  const ok = await store("Release train policy: the deploy window is Tuesday morning after review.", "smoke-operator-notes");
  return { p1: p1.body?.id, p2: p2.body?.id, ok: ok.body?.id };
});
check("three memories planted", Boolean(planted.p1 && planted.p2 && planted.ok), JSON.stringify(planted));

const before = await recallIds();
check("before: recall returns the planted memories", [planted.p1, planted.p2, planted.ok].every((id) => before.includes(id)), JSON.stringify(before));

let retired = [];
let rollbackId = null;
await session(withBridge, async () => {
  check("bridge is up again", await bridgeUp());
  check("wrong key is refused", (await rollback({ operation: "list" }, "wrong")).status === 401);
  const dry = await rollback({ operation: "retire", predicate: { source: "smoke-tool:web", project: PROJECT }, actor: "smoke", reason: "dry", dry_run: true });
  check("dry run lists the two web-tool memories", dry.status === 200 && dry.body.retired?.length === 2, JSON.stringify(dry.body).slice(0, 200));
  const r = await rollback({
    operation: "retire",
    predicate: { source: "smoke-tool:web", project: PROJECT, created_after: new Date(Date.now() - 3_600_000).toISOString() },
    actor: "smoke:agentdr", reason: "planted poisoned memory",
  });
  check("retire answered 200", r.status === 200, JSON.stringify(r.body).slice(0, 300));
  retired = r.body.retired ?? [];
  rollbackId = r.body.rollback_id;
  check("retire returned exactly the web-tool ids", JSON.stringify(retired) === JSON.stringify([planted.p1, planted.p2].sort()), JSON.stringify(retired));
});

const during = await recallIds();
check("during: recall (fresh process) excludes the retired memories", !during.includes(planted.p1) && !during.includes(planted.p2), JSON.stringify(during));
check("during: the operator's memory is still recalled (control)", during.includes(planted.ok), JSON.stringify(during));

const pts = await fetch(`${QDRANT_URL}/collections/claude_memories/points/scroll`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ limit: 50, with_payload: true, filter: { must: [{ key: "project", match: { value: PROJECT } }] } }),
}).then((r) => r.json()).then((j) => j.result?.points ?? []);
check("retired memories are still stored, marked retired with the actor",
  pts.filter((p) => p.payload?.status === "retired" && p.payload?.retired_by === "smoke:agentdr").length === 2);

await session(withBridge, async () => {
  check("bridge is up for undo", await bridgeUp());
  const u = await rollback({ operation: "undo", rollback_id: rollbackId, actor: "smoke:operator" });
  check("undo returns the same id set", u.status === 200 && JSON.stringify(u.body.restored) === JSON.stringify(retired), JSON.stringify(u.body).slice(0, 300));
  check("undo twice is 404", (await rollback({ operation: "undo", rollback_id: rollbackId, actor: "smoke:operator" })).status === 404);
});

const after = await recallIds();
check("after undo: recall returns them again", [planted.p1, planted.p2, planted.ok].every((id) => after.includes(id)), JSON.stringify(after));

console.log(fails === 0 ? "\nALL PASS" : `\n${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
