// D6.7 (spec docs/specs/2026-12-21-amg-access-control-spec.md, "Grant source"): live
// round trip between this server's PEP and a real authz broker, driven by
// scripts/amg-authz-broker-smoke.sh. Steps:
//   keys <dir>    three agent keys (PKCS#8 PEM, 0600)
//   policy <dir>  the broker policy: curator (every project, server-wide), scoped (one
//                 project), agent (no memory grant); all in enforce mode
//   run <dir>     decisions straight from the PEP, then the MCP server over stdio and its
//                 governance bridge with BPM_AUTHZ=broker
// Exit 0 only when every check passes. Qdrant is an in-process stand-in on a loopback
// port that counts erasure requests: an allowed forget reaches it, a refused one never does.
import { generateKeyPairSync, createPrivateKey, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, chmodSync } from "node:fs";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createAabSigner, didKeyFromPrivate } from "../dist/aab-principal.js";
import { brokerDecide } from "../dist/authz-broker.js";

const [step, dir] = process.argv.slice(2);
const CLASSES = ["memory-curator", "memory-scoped", "memory-agent"];
const keyPath = (c) => join(dir, `${c}.pem`);

if (step === "keys") {
  for (const c of CLASSES) {
    writeFileSync(keyPath(c), generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }));
    chmodSync(keyPath(c), 0o600);
  }
  process.exit(0);
}

const did = (c) => didKeyFromPrivate(createPrivateKey(readFileSync(keyPath(c))));

if (step === "policy") {
  // JSON is YAML: the broker loads this as its policy file.
  // global_write: memory_forget is not confined to one project, so it may reach "global".
  const all = { "memory.forget": ["delete"], "memory.bulk": ["update"], "memory.rollback": ["retire"], "memory.global_write": ["create"] };
  const policy = {
    policy_version: "2026-12-20.1",
    classification_levels: ["public", "internal", "confidential", "restricted"],
    delegation: { capabilities: ["a2a.invoke"], max_age_s: 3600 },
    decisions: { ttl_s: 60 },
    identity: { audience: "aab", proof_max_age_s: 300 },
    agents: {
      "memory-curator": { mode: "enforce", identities: [did("memory-curator")], grant: { capabilities: all, ceiling: "internal", reach: ["memory:*.project", "memory:server"] } },
      "memory-scoped": { mode: "enforce", identities: [did("memory-scoped")], grant: { capabilities: { "memory.forget": ["delete"] }, ceiling: "internal", reach: ["memory:alpha.project"] } },
      "memory-agent": { mode: "enforce", identities: [did("memory-agent")], grant: { capabilities: { "memory.read": ["read"] }, ceiling: "internal", reach: ["memory:*.project"] } },
    },
  };
  writeFileSync(join(dir, "node", "policy.yaml"), JSON.stringify(policy, null, 2));
  process.exit(0);
}

if (step !== "run") { console.error(`unknown step ${step}`); process.exit(2); }

const init = JSON.parse(readFileSync(join(dir, "init.json"), "utf8"));
const cfg = { url: process.env.AAB_SMOKE_URL, token: init.tokens.pep, nodeId: init.node_id, timeoutMs: 5000, classification: "internal" };
const VERSION = `sha256:${"c".repeat(64)}`;
const header = (keyClass, claimedClass = keyClass) => createAabSigner({
  key: createPrivateKey(readFileSync(keyPath(keyClass))), agentClass: claimedClass, agentInstance: `${claimedClass}-smoke`, agentVersion: VERSION,
}).principalHeader();

let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
  if (!ok) failures++;
};

// 1. Decisions straight from the PEP: the broker accepts our digest and we verify its signature.
const cases = [
  ["curator forget in alpha", "memory-curator", "forget", "alpha", true],
  ["curator forget in another project (memory:*.project)", "memory-curator", "forget", "beta", true],
  ["curator rollback, no project (memory:server)", "memory-curator", "rollback", undefined, true],
  ["scoped forget in alpha", "memory-scoped", "forget", "alpha", true],
  ["scoped forget in beta (reach)", "memory-scoped", "forget", "beta", false],
  ["scoped forget with no project (reach memory:server)", "memory-scoped", "forget", undefined, false],
  ["agent forget (capability)", "memory-agent", "forget", "alpha", false],
  ["curator all_projects (not granted)", "memory-curator", "all_projects", "alpha", false],
];
for (const [name, cls, op, project, want] of cases) {
  const v = await brokerDecide(cfg, header(cls), op, "smoke", project);
  check(name, v.allowed === want && (want ? v.decision === "allow" : true), `${v.decision ?? "no decision"}: ${v.reason}`);
}
const forged = await brokerDecide(cfg, header("memory-agent", "memory-curator"), "forget", "smoke", "alpha");
check("agent key claiming the curator class is refused", !forged.allowed, forged.reason);
const badToken = await brokerDecide({ ...cfg, token: randomBytes(24).toString("hex") }, header("memory-curator"), "forget", "smoke", "alpha");
check("a wrong PEP token fails closed", !badToken.allowed && badToken.failClosed === true, badToken.reason);
const wrongNode = await brokerDecide({ ...cfg, nodeId: didKeyFromPrivate(generateKeyPairSync("ed25519").privateKey) }, header("memory-curator"), "forget", "smoke", "alpha");
check("a decision from another node id is refused", !wrongNode.allowed && /verification/.test(wrongNode.reason), wrongNode.reason);

// 2. The server, over stdio and over its governance bridge.
const freePort = () => new Promise((resolve) => {
  const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
});
// The Qdrant stand-in: empty collections, every id asked for exists, erasures counted.
let erasures = 0;
const ERASE_PATH = /\/points\/delete$/;
const qdrant = createHttpServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { body = {}; }
    const path = (req.url ?? "").split("?")[0];
    if (ERASE_PATH.test(path) && !path.includes("/audit_log/")) erasures++;
    let result = { status: "acknowledged", operation_id: 1 };
    if (path === "/collections") result = { collections: [] };
    else if (/\/points\/search$/.test(path)) result = [];
    else if (/\/points\/scroll$/.test(path)) result = { points: [], next_page_offset: null };
    else if (/\/points\/count$/.test(path)) result = { count: 0 };
    else if (req.method === "POST" && /^\/collections\/[^/]+\/points$/.test(path)) result = (body.ids ?? []).map((id) => ({ id, payload: { content: "smoke" } }));
    else if (req.method === "GET" && /^\/collections\/[^/]+$/.test(path)) result = { points_count: 0, config: { params: { vectors: { size: 768 } } } };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ result, status: "ok", time: 0 }));
  });
});
await new Promise((r) => qdrant.listen(0, "127.0.0.1", r));
const qdrantUrl = `http://127.0.0.1:${qdrant.address().port}`;
const deadOllama = `http://127.0.0.1:${await freePort()}`;
const bridgePort = await freePort();
const KEY = randomBytes(24).toString("hex");
const env = (cls) => ({
  PATH: process.env.PATH, HOME: process.env.HOME, QDRANT_URL: qdrantUrl, OLLAMA_URL: deadOllama, RERANK_ENABLED: "false",
  CLAUDE_PROJECT: "alpha", BPM_ACCESS_DEFAULT: "admin", BPM_AUTHZ: "broker", AAB_URL: cfg.url, AAB_PEP_TOKEN: cfg.token, AAB_NODE_ID: cfg.nodeId,
  AAB_AGENT_KEY_FILE: keyPath(cls), AAB_AGENT_CLASS: cls, AAB_AGENT_VERSION: VERSION,
  GOVERNANCE_API_KEY: KEY, GOVERNANCE_HTTP_PORT: String(bridgePort), GOVERNANCE_BIND_ADDR: "127.0.0.1",
});
async function session(cls, fn) {
  const transport = new StdioClientTransport({ command: "node", args: ["dist/index.js"], env: env(cls), stderr: process.env.SMOKE_DEBUG ? "inherit" : "ignore" });
  const client = new Client({ name: "authz-broker-smoke", version: "1" });
  await client.connect(transport);
  try { return await fn(client); } finally { await client.close(); }
}
const forget = async (c) => {
  const r = await c.callTool({ name: "memory_forget", arguments: { mode: "delete", memory_ids: ["00000000-0000-4000-8000-000000000001"], confirm: true } });
  return r.content?.[0]?.text ?? "";
};
const retire = async (aabHeader) => {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${bridgePort}/memory/rollback`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": KEY, ...(aabHeader ? { "x-aab-principal": aabHeader } : {}) },
        body: JSON.stringify({ operation: "retire", predicate: { ids: ["00000000-0000-4000-8000-000000000007"] }, actor: "smoke", reason: "smoke", dry_run: true }),
      });
      return { status: r.status, text: await r.text() };
    } catch { await new Promise((res) => setTimeout(res, 250)); }
  }
  return { status: 0, text: "bridge never answered" };
};

await session("memory-agent", async (c) => {
  const text = await forget(c);
  check("stdio memory_forget as memory-agent is refused by the broker; nothing erased", /AccessDenied: authz broker refused forget/.test(text) && erasures === 0, text.slice(0, 160));
  const none = await retire(undefined);
  check("bridge retire with the operator key and no X-AAB-Principal: 403", none.status === 403 && /no AAB principal/.test(none.text), `${none.status}`);
  const agent = await retire(header("memory-agent"));
  check("bridge retire as memory-agent: 403", agent.status === 403 && /authz broker refused rollback/.test(agent.text), `${agent.status}`);
  const curator = await retire(header("memory-curator"));
  check("bridge retire (dry run) as memory-curator passes the broker", curator.status === 200, `${curator.status} ${curator.text.slice(0, 120)}`);
});
await session("memory-curator", async (c) => {
  const text = await forget(c);
  check("stdio memory_forget as memory-curator passes the broker and erases", !/AccessDenied/.test(text) && erasures > 0, text.slice(0, 160));
});

qdrant.close();
console.log(failures === 0 ? "authz broker smoke: all checks passed" : `authz broker smoke: ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
