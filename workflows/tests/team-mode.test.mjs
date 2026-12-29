// The workflows and team memory (docs/TEAM-MEMORY.md). Run: node --test workflows/tests/team-mode.test.mjs
// Every workflow has an entry here; one without fails. No n8n and no store: Code nodes run against a fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = new URL("../", import.meta.url);
const read = (f) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));

// refuses: does not run in team mode. Otherwise: why it may.
const REFUSES = "refuses";
// per group: with several people the node after the start does the work through the server, one group of records after the other.
const PER_GROUP = "per group";
// counts only: numbers about the whole installation, stored without an owner, a name or a text.
const COUNTS = "counts only";
const inTeam = (f) => [PER_GROUP, COUNTS].includes(RULE[f.slice(0, -5)]);
const RULE = {
  "agent-output-visual-formatter": "touches no memory: formats the text its caller sends; in team mode for a person's own key, and without a file",
  "claude-memory-gateway": "asks the server with the key of its caller, and answers what the server lets that person see",
  "memory-active-pruning-weekly-sun-5am": PER_GROUP,
  "memory-benchmark-auto-record-weekly-sun-6am": COUNTS,
  "memory-benchmark-regression": PER_GROUP,
  "memory-causal-pattern-extraction-daily-530am": PER_GROUP,
  "memory-compaction-workflow": PER_GROUP,
  "memory-compliance-dashboard-weekly-fri-7am": COUNTS,
  "memory-compliance-report": COUNTS,
  "memory-contradiction-check-daily-100am": PER_GROUP,
  "memory-daily-conflict-resolver-130am": PER_GROUP,
  "memory-drm-canary-weekly-mon-3am": "stores its own fixed questions, ids and rates",
  "memory-exact-dedup-daily-2am": "adapted: only copies of the same owner and visibility are duplicates",
  "memory-formal-verify-weekly-sat-4am": COUNTS,
  "memory-hierarchical-abstraction-llm": PER_GROUP,
  "memory-hippocampal-consolidation-daily-3am": PER_GROUP,
  "memory-hot-rehydration-weekly-sun-2am": PER_GROUP,
  "memory-identity-auto-register-weekly-mon-7am": PER_GROUP,
  "memory-memory-organize-clusters-weekly-sun-230am": PER_GROUP,
  "memory-memory-verify-sweep-daily-630am": PER_GROUP,
  "memory-nhi-lifecycle-tracker-weekly-mon-730am": PER_GROUP,
  "memory-permission-review-weekly-mon-6am": PER_GROUP,
  "memory-predictive-pattern-extraction-daily-2am": PER_GROUP,
  "memory-red-team-scan-weekly-wed-2am": COUNTS,
  "memory-self-assessment-report-weekly-tue-6am": PER_GROUP,
  "memory-semantic-diff-weekly-thu-3am": REFUSES,
  "memory-session-recording-sync-daily-6am": PER_GROUP,
  "memory-skill-discovery": PER_GROUP,
  "memory-stigmergy-auto-reinforce-daily-430am": PER_GROUP,
  "memory-stigmergy-decay-daily-4am": "changes the strength of a trail, or deletes it; every other field stays",
  "memory-tier-transfer-daily-330am": PER_GROUP,
  "memory-ttl-sweep-daily-0300-utc": "deletes by date and passes on no text",
  "memory-world-model-sync-daily-5am": PER_GROUP,
};
const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
/** The draft and the published version: import-workflows.sh imports the second. */
const versions = (wf) => [wf, wf.activeVersion].filter((v) => Array.isArray(v?.nodes));
const isCheck = (n) => /await refuseInTeamMode\(\);/.test(n.parameters?.jsCode ?? "");
const isStart = (n) => /Trigger$|\.webhook$/.test(n.type);
const own = readFileSync(new URL("memory-rules.js", dir), "utf8");
const blockOf = (name) => own.slice(own.indexOf(`// >>> ${name}`), own.indexOf(`// <<< ${name}`));
const BLOCK = blockOf("team mode"), GROUPS = blockOf("team groups");
const PASSES = "if (!(await teamMode())) return $input.all();";
const isWork = (n) => (n.parameters?.jsCode ?? "").includes(PASSES);

test("every workflow has an entry", () => {
  assert.deepEqual(files.map((f) => f.slice(0, -5)), Object.keys(RULE).sort());
});

for (const f of files) {
  const wf = read(f), rule = RULE[f.slice(0, -5)], refuses = rule === REFUSES, checked = refuses || inTeam(f);
  test(`${f}: ${checked ? `nothing runs before the check (${rule})` : "has no check"}`, () => {
    assert.ok(versions(wf).length > 0);
    for (const v of versions(wf)) {
      const checks = v.nodes.filter((n) => isCheck(n) || isWork(n)), stops = refuses ? isCheck : isWork;
      if (!checked) { assert.equal(checks.length, 0); continue; }
      assert.ok(checks.every(stops), "every start has the check of its verdict");
      if (!refuses) for (const { parameters: { jsCode } } of checks) {
        assert.ok(GROUPS.length > 0 && jsCode.includes(GROUPS), "the block for groups, word for word");
        assert.ok(jsCode.endsWith("\nreturn []; // the work is done; nothing of the rest runs\n"));
      }
      assert.ok(BLOCK.length > 0 && checks.every((n) => n.parameters.jsCode.includes(BLOCK)), "the shared block, word for word");
      // From each start, without going through a check: only the start itself.
      const free = new Set(), next = v.nodes.filter(isStart).map((n) => n.name);
      while (next.length > 0) {
        const name = next.pop();
        if (free.has(name) || stops(v.nodes.find((n) => n.name === name))) continue;
        free.add(name);
        for (const out of v.connections[name]?.main ?? []) for (const c of out ?? []) next.push(c.node);
      }
      for (const name of free) {
        const node = v.nodes.find((n) => n.name === name);
        assert.ok(isStart(node), `${name} runs without the check`);
      }
      const all = new Set(), queue = v.nodes.filter(isStart).map((n) => n.name);
      while (queue.length > 0) { const n = queue.pop(); if (all.has(n)) continue; all.add(n); for (const o of v.connections[n]?.main ?? []) for (const c of o ?? []) queue.push(c.node); }
      assert.ok(all.size > free.size + 1, "the rest of the workflow hangs behind the check");
    }
  });
}

const run = (code, { $env = {}, httpRequest, input = [] }) =>
  new (Object.getPrototypeOf(async () => {}).constructor)("$env", "helpers", "$input", "console", code)(
    $env, { httpRequest }, { all: () => input, first: () => input[0] }, { log() {} });

/** A store with these records per collection; a missing one answers 404. */
const ownersIn = (records, asked = []) => async ({ method, url, body }) => {
  const path = new URL(url).pathname; asked.push(`${method} ${path}`);
  assert.match(path, /\/points\/scroll$/);
  const all = records[path.split("/")[2]];
  if (!all) throw Object.assign(new Error("not found"), { status: 404 });
  assert.deepEqual(JSON.parse(body).filter, { must_not: [{ is_empty: { key: "owner" } }] });
  return { result: { points: all.filter((r) => (r.owner ?? null) !== null).slice(0, 1).map((payload, id) => ({ id, payload })) } };
};
const checkCode = () => versions(read("memory-semantic-diff-weekly-thu-3am.json"))[0].nodes.find(isCheck).parameters.jsCode;

test("the check refuses by setting, and by an owner in the store when no setting reached n8n", async () => {
  const none = ownersIn({ claude_memories: [{}] });
  for (const $env of [{ BPM_TEAM: "on" }, { BPM_TEAM: " ON " }, { BPM_TEAM: "yes" }, { BPM_PERSON: "ana" }, { BPM_TEAM: "off", BPM_PERSON: "ana" }]) {
    await assert.rejects(run(checkCode(), { $env, httpRequest: none }), /does not run in team mode/);
  }
  await assert.rejects(run(checkCode(), { httpRequest: ownersIn({ claude_memories: [{}], episodes: [{ owner: "ana" }] }) }), /does not run in team mode/);
  await assert.rejects(run(checkCode(), { httpRequest: async () => { throw new Error("secret detail"); } }), (e) => /could not be read/.test(e.message) && !/secret/.test(e.message));
  await assert.rejects(run(checkCode(), { httpRequest: async () => ({}) }), /could not be read/);
  await assert.rejects(run(checkCode(), { $env: { BPM_TEAM: "on" }, httpRequest: none }), /whoever runs the server can read them/);
});

// n8n 2.45.7, packages/workflow/src/workflow-data-proxy-env-provider.ts: unless N8N_BLOCK_ENV_ACCESS_IN_NODE is "false",
// reading any name of $env throws "access to env vars denied".
test("the check refuses when n8n does not let it read the setting", async () => {
  const $env = new Proxy({}, { has: () => true, get() { throw new Error("access to env vars denied"); } });
  const asked = [];
  await assert.rejects(run(checkCode(), { $env, httpRequest: ownersIn({ claude_memories: [{}] }, asked) }), /did not run: n8n does not let it read BPM_TEAM.*N8N_BLOCK_ENV_ACCESS_IN_NODE/);
  assert.deepEqual(asked, []);
});
test("the shipped compose file lets n8n read the setting", () => {
  const compose = readFileSync(new URL("../docker-compose.yml", dir), "utf8");
  const n8n = compose.slice(compose.indexOf("\n  n8n:\n"), compose.indexOf("\n  mcp-server:\n"));
  for (const line of ['N8N_BLOCK_ENV_ACCESS_IN_NODE: "false"', "BPM_TEAM: ${BPM_TEAM:-}", "BPM_PERSON: ${BPM_PERSON:-}"]) assert.ok(n8n.includes(`\n      ${line}\n`), line);
});

test("the check asks every collection the workflows may read", async () => {
  const listed = readFileSync(new URL("../init/n8n-qdrant-collections.txt", dir), "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const asked = [];
  await run(checkCode(), { httpRequest: ownersIn({}, asked) });
  assert.deepEqual(asked.map((a) => a.split("/")[2]).sort(), [...listed].sort());
  for (const name of listed) await assert.rejects(run(checkCode(), { httpRequest: ownersIn({ [name]: [{ owner: "ana" }] }) }), /does not run in team mode/);
});

test("one person: the check passes on exactly what it got", async () => {
  const input = [{ json: { a: 1 }, pairedItem: 0 }, { json: { b: [2] } }];
  for (const $env of [{}, { BPM_TEAM: "" }, { BPM_TEAM: "off" }]) {
    assert.equal(await run(checkCode(), { $env, httpRequest: ownersIn({ claude_memories: [{}], audit_log: [] }), input }), input);
    for (const f of files.filter(inTeam)) for (const n of versions(read(f)).flatMap((v) => v.nodes.filter(isWork))) {
      assert.equal(await run(n.parameters.jsCode, { $env, httpRequest: ownersIn({ claude_memories: [{}], audit_log: [] }), input }), input, `${f} ${n.name}`);
    }
  }
});

// ── The memory gateway, from the request to the answer ───────────────────────

/** Follows one request through the gateway's nodes. Gives the answer and every call but those of the check itself. */
async function gateway(v, { action, $env, httpRequest, key = "k", body = {} }) {
  const calls = [], seen = { "Memory Webhook": { headers: { "x-api-key": key }, body: { action, query: "q", content: "c", ...body } } };
  const env = { WEBHOOK_API_KEY: "k", ...$env };
  const $ = (name) => ({ item: { json: seen[name] }, first: () => ({ json: seen[name] }) });
  const value = (x, $json) => typeof x === "string" && x.startsWith("={{") && x.endsWith("}}") && !x.slice(3, -2).includes("{{")
    ? new Function("$env", "$json", "$", "return (" + x.slice(3, -2) + ")")(env, $json, $) : x;
  const holds = (c, $json) => c.conditions.every(({ leftValue, rightValue, operator: { operation } }) => {
    const l = value(leftValue, $json), r = value(rightValue, $json);
    if (operation === "equals") return l === r;
    assert.ok(["empty", "notEmpty"].includes(operation));
    return (l === "") === (operation === "empty");
  });
  let name = "Memory Webhook", json = seen[name];
  for (;;) {
    const node = v.nodes.find((n) => n.name === name), p = node.parameters;
    let out = 0;
    assert.equal(node.onError ?? node.continueOnFail, undefined, name);
    if (node.type.endsWith(".if")) out = holds(p.conditions, json) ? 0 : 1;
    else if (node.type.endsWith(".switch")) out = p.rules.values.findIndex((r) => holds(r.conditions, json));
    else if (node.type.endsWith(".respondToWebhook")) return { calls, status: value(p.options.responseCode, json), body: JSON.parse(value(p.responseBody, json)) };
    else if (node.type.endsWith(".httpRequest")) { calls.push(name); json = name.startsWith("Generate") ? { embedding: [1] } : name.startsWith("Search") ? { result: [] } : { content: [{ text: "stored" }] }; }
    else if (["Team Mode Check", "Call With Own Key"].includes(name)) [{ json }] = await run(p.jsCode, { $env: env, httpRequest, input: [{ json }] });
    else if (name === "Prepare Store Request") json = { tool: "memory_store", args: {} };
    else assert.ok(name === "Memory Webhook" || name === "Read Store Result", name);
    seen[name] = json;
    name = v.connections[name]?.main?.[out]?.[0]?.node;
    if (!name) return { calls };
  }
}
const ACTIONS = { store: ["Store via MCP Server"], recall: ["Generate Recall Embedding", "Search Qdrant"], rag_search: ["Generate RAG Embedding", "Search Obsidian Docs"] };
const nobody = ownersIn({ claude_memories: [{}] });
const broken = async () => { throw new Error("secret detail"); };

test("gateway: n8n's own keys open nothing in team mode, and the answer says which key does", async () => {
  const vs = versions(read("claude-memory-gateway.json"));
  assert.equal(vs.length, 2);
  for (const v of vs) {
    assert.deepEqual(v.nodes.find((n) => n.name === "Route Action").parameters.rules.values.map((r) => r.outputKey).sort(), Object.keys(ACTIONS).sort());
    for (const action of [...Object.keys(ACTIONS), "other", undefined]) {
      for (const [what, status, message] of [
        [{ $env: { BPM_TEAM: "on" }, httpRequest: broken }, 403, /your own key/],
        [{ $env: { BPM_PERSON: "ana" }, httpRequest: broken }, 403, /your own key/],
        [{ httpRequest: ownersIn({ claude_memories: [{}, { owner: "ana" }] }) }, 403, /your own key/],
        [{ httpRequest: broken }, 503, /store could not be read/],
        ...(action in ACTIONS ? ["GOVERNANCE_API_KEY", "BPM_WORKFLOW_KEY", "QDRANT_API_KEY"] : []).map((name) => [{ $env: { BPM_TEAM: "on", [name]: "other" }, key: "other", httpRequest: broken }, 403, /your own key/]),
      ]) {
        const r = await gateway(v, { action, ...what });
        assert.deepEqual([r.calls, r.status, r.body.error], [[], status, "Refused"]);
        assert.match(r.body.message, message);
        assert.doesNotMatch(r.body.message, /secret/);
      }
    }
  }
});

/** The memory server, for the calls a caller makes with a key. Gives what `answers` has for the tool, or throws its status. */
const serverFor = (answers, asked) => async ({ method, url, headers, body }) => {
  const { tool, args } = JSON.parse(body);
  asked.push({ to: `${method} ${url}`, key: headers["x-api-key"], tool, args });
  if (typeof answers[tool] === "number") throw Object.assign(new Error("secret detail"), { response: { status: answers[tool], data: "secret detail" } });
  return { content: [{ type: "text", text: typeof answers[tool] === "string" ? answers[tool] : JSON.stringify(answers[tool]) }], ...(typeof answers[tool] === "string" ? { isError: true } : {}) };
};
const TEAM = { BPM_TEAM: "on", GOVERNANCE_API_KEY: "gov", BPM_WORKFLOW_KEY: "flow", QDRANT_API_KEY: "store" };
const ANSWERS = {
  memory_store: { success: true, id: "new", message: "stored", provenance_status: "generated" },
  memory_recall: { success: true, memories: [{ id: 1, score: 0.9, tier: "hot", payload: { content: "zebra", type: "fact", created_at: "d", tags: ["t"], owner: "ana" } }] },
  rag_search: { success: true, documents: [{ id: 2, score: 0.8, payload: { file_path: "f", title: "t", content: "c", chunk_index: 0, total_chunks: 1 } }] },
};
const TOOL = { store: "memory_store", recall: "memory_recall", rag_search: "rag_search" };

test("gateway: in team mode every action asks the server once, with the caller's own key and nothing of n8n", async () => {
  for (const v of versions(read("claude-memory-gateway.json"))) {
    const call = async (action, body = {}) => { const asked = []; const r = await gateway(v, { action, body, $env: TEAM, key: "anas", httpRequest: serverFor(ANSWERS, asked) }); return { ...r, asked }; };
    const args = {
      store: [{ type: "decision", tags: ["a", 1], project: "blue", visibility: "project", owner: "ben" }, { content: "c", type: "decision", tags: ["a"], project: "blue", visibility: "project", source: "n8n-gateway" }],
      recall: [{ limit: 3, threshold: 0.2, project: "blue", include_all_projects: true, viewer: "ben" }, { query: "q", limit: 3, threshold: 0.2, project: "blue", include_all_projects: true }],
      rag_search: [{ limit: 3 }, { query: "q", limit: 3, threshold: 0.5 }],
    };
    for (const [action, [body, sent]] of Object.entries(args)) {
      const r = await call(action, body);
      assert.deepEqual(r.asked, [{ to: "POST http://mcp-server:5681/tools/call", key: "anas", tool: TOOL[action], args: sent }]);
      assert.deepEqual([r.calls, r.status], [[], 200], "no other node calls anything");
    }
    // The defaults are those of one-person use.
    assert.deepEqual((await call("recall")).asked[0].args, { query: "q", limit: 5, threshold: 0.7 });
    assert.deepEqual((await call("rag_search")).asked[0].args, { query: "q", limit: 10, threshold: 0.5 });
    // The answers have the shape of one-person use.
    assert.deepEqual((await call("store")).body, { success: true, message: "stored", id: "new", quarantined: false, provenance_status: "generated", can_use_as_instruction: false });
    assert.deepEqual((await call("recall")).body, { success: true, memories: [{ id: 1, score: 0.9, content: "zebra", type: "fact", created_at: "d", tags: ["t"] }] });
    assert.deepEqual((await call("rag_search")).body, { success: true, documents: [{ id: 2, score: 0.8, file_path: "f", title: "t", content: "c", chunk_index: 0, total_chunks: 1 }] });
  }
});
test("gateway: in team mode a refusal is passed on without detail, and a bad request reaches no server", async () => {
  for (const v of versions(read("claude-memory-gateway.json"))) {
    for (const action of Object.keys(ACTIONS)) {
      for (const [answer, status] of [[401, 401], [403, 403], [500, 502], ["secret detail", 502], [{ success: false }, 502]]) {
        const r = await gateway(v, { action, $env: TEAM, key: "anas", httpRequest: serverFor({ [TOOL[action]]: answer }, []) });
        assert.equal(r.status, status);
        assert.doesNotMatch(JSON.stringify(r.body), /secret|anas/);
      }
    }
    const none = async () => assert.fail("asked the server");
    for (const [action, body] of [["store", { id: "x" }], ["store", { content: " " }], ["recall", { query: "" }], ["rag_search", { query: 1 }], ["other", {}], [undefined, {}]]) {
      assert.equal((await gateway(v, { action, body, $env: TEAM, key: "anas", httpRequest: none })).status, 400, `${action}`);
    }
    for (const key of [undefined, "", "  ", ["anas"], "k\nx"]) assert.equal((await gateway(v, { action: "recall", $env: TEAM, key: key ?? null, httpRequest: none })).status, 401);
  }
});
test("gateway: one person gets what they asked for, and a wrong key gets nothing", async () => {
  for (const v of versions(read("claude-memory-gateway.json"))) {
    for (const [action, calls] of Object.entries(ACTIONS)) {
      const r = await gateway(v, { action, httpRequest: nobody });
      assert.deepEqual([r.calls, r.status, r.body.success], [calls, 200, true]);
      const wrong = await gateway(v, { action, httpRequest: nobody, key: "x" });
      assert.deepEqual([wrong.calls, wrong.status], [[], 401]);
    }
  }
});

// ── The formatter ───────────────────────────────────────────────────────────

test("formatter: one person needs no key; in team mode a person's own key, and no file is written", async () => {
  for (const v of versions(read("agent-output-visual-formatter.json"))) {
    const code = (name) => v.nodes.find((n) => n.name === name).parameters.jsCode;
    const [start] = v.nodes.filter(isStart).map((n) => n.name);
    assert.deepEqual(v.connections[start].main[0].map((c) => c.node), ["Caller Check"]);
    assert.deepEqual(v.connections["Caller Check"].main[0].map((c) => c.node), ["May Format"]);
    assert.deepEqual(v.connections["May Format"].main.map((o) => o[0].node), ["Classify Content", "Not Formatted"]);
    const check = async (key, $env, httpRequest = async () => assert.fail("asked")) => (await run(code("Caller Check"), { $env, httpRequest, input: [{ json: { headers: { "x-api-key": key }, body: { markdown: "m" } } }] }))[0].json;
    for (const $env of [{}, { BPM_TEAM: "off" }]) assert.deepEqual(await check(undefined, $env), { headers: { "x-api-key": undefined }, body: { markdown: "m" } });
    const asked = [], person = (status) => async ({ method, url, headers }) => { asked.push([`${method} ${url}`, headers["x-api-key"]]); if (status) throw { status }; return { person: "ana" }; };
    const ok = await check("anas", TEAM, person());
    assert.deepEqual(asked, [["GET http://mcp-server:5681/person", "anas"]]);
    assert.deepEqual([ok.refused, ok.team, ok.body], [undefined, true, { markdown: "m" }]);
    assert.equal((await check("x", TEAM, person(401))).refused.status, 401);
    assert.equal((await check("x", TEAM, person(500))).refused.status, 502);
    assert.equal((await check(undefined, TEAM)).refused.status, 401);
    for (const own of ["gov", "flow", "store"]) assert.equal((await check(own, TEAM)).refused.status, 403);
    // Nothing is left on the disk of n8n for others to read.
    const save = (json) => new (Object.getPrototypeOf(async () => {}).constructor)("$", "$input", "require", code("Save HTML File"))(() => ({ first: () => ({ json }) }), { first: () => ({ json: { title: "t", html: "h" } }) }, (m) => {
      if (json.team) assert.fail("used " + m);
      return m === "path" ? { join: (...x) => x.join("/") } : { mkdirSync() {}, writeFileSync() {} };
    });
    assert.deepEqual(await save({ team: true }), [{ json: { saved: false } }]);
    assert.equal((await save({}))[0].json.saved, true);
  }
});

// ── Installing ──────────────────────────────────────────────────────────────

/** Runs a script of this repo in a copy, with a fake docker and n8n. Gives its exit code, its output and the state each workflow was set to.
 *  `broken`: "import", or the id of a workflow whose state cannot be set. */
/** What n8n has once team mode is set up: the workflows' key, and no history. */
const READY = { BPM_WORKFLOW_KEY: "k".repeat(32), WEBHOOK_API_KEY: "hook", EXECUTIONS_DATA_SAVE_ON_SUCCESS: "none", EXECUTIONS_DATA_SAVE_ON_ERROR: "none", EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS: "false", EXECUTIONS_DATA_PRUNE_HARD_DELETE_INTERVAL: "1" };
function install(script, { host = {}, container = {}, dotenv = "", broken = "", ready = READY, server = "" }) {
  const tmp = mkdtempSync(join(tmpdir(), "bpm-team-install-"));
  try {
    const repo = join(tmp, "a repo"), bin = join(tmp, "bin"), log = join(tmp, "set.log");
    const exe = (path, text) => { writeFileSync(path, "#!/usr/bin/env bash\n" + text + "\n"); chmodSync(path, 0o755); };
    for (const d of [bin, join(repo, "init")]) mkdirSync(d, { recursive: true });
    cpSync(fileURLToPath(dir), join(repo, "workflows"), { recursive: true });
    cpSync(new URL("../install.sh", dir), join(repo, "install.sh"));
    writeFileSync(join(repo, ".env"), dotenv);
    for (const f of ["ensure-secrets", "ensure-session-secret", "ensure-qdrant-tokens", "init-pg-roles", "run-init", "seed-canary-fixtures"]) exe(join(repo, "init", f + ".sh"), `echo "ran ${f}"`);
    cpSync(new URL("../init/stack-lib.sh", dir), join(repo, "init", "stack-lib.sh"));
    exe(join(bin, "sleep"), "exit 0");
    mkdirSync(join(repo, "integrations", "claude-code"), { recursive: true });
    exe(join(repo, "integrations", "claude-code", "install-hooks.sh"), 'echo "ran install-hooks"');
    exe(join(bin, "claude"), "exit 0");
    const list = files.map((f) => { const { id, name } = read(f); return id + "|" + name; }).join("\n") + "\ntheirOwn1|A workflow of the user's own";
    // n8n 2.45.7 on Postgres 16 writes these lines of its log to the same output as the list.
    writeFileSync(join(tmp, "list"), "Postgres 16 is outside the supported range and receives compatibility support only. Upgrade to Postgres 17 or newer.\nAcquiring database migration lock...\n" + list + "\n");
    exe(join(bin, "n8n"), 'case "$1" in list:workflow) if [ "${2:-}" = --active=true ]; then sed -n "s/^--id=\\(.*\\) --active=true$/\\1|on/p" "' + log + '"; else cat "' + join(tmp, "list") + '"; fi ;; update:workflow) [ "$2" = "--id=' + broken + '" ] && exit 1; grep -q "^${2#--id=}|" "' + join(tmp, "list") + '" || exit 1; echo "$2 $3" >> "' + log + '" ;; import:workflow) for a in "$@"; do case "$a" in --input=*) cp -R "${a#--input=}" "' + join(tmp, "imported") + '" ;; esac; done; ' + (broken === "import" ? "exit 1" : ":") + ' ;; esac');
    writeFileSync(log, "");
    const inside = Object.entries({ BPM_TEAM: "", BPM_PERSON: "", ...ready, ...container }).map(([k, v]) => k + "='" + v + "'").join(" ");
    exe(join(bin, "docker"), [
      'if [ "$1 $2" = "compose ps" ]; then case "$*" in *Health*) echo healthy ;; *) echo id ;; esac; exit 0; fi',
      '[ "$1" = compose ] && echo "$*" | cut -c1-60 >> "' + join(tmp, "compose.log") + '"',
      'case "$*" in "compose exec -T mcp-server node"*) echo "' + server + '" ;; esac',
      '[ "$1" = exec ] || exit 0',
      'shift 2',
      'case "$1" in node) shift 2; exec env ' + inside + ' node "' + join(repo, "workflows", "prepare-import.mjs") + '" "' + join(repo, "workflows") + '" ;; psql) echo p ;; *) exec env ' + inside + ' "$@" ;; esac',
    ].join("\n"));
    const r = spawnSync("bash", [join(repo, script)], { cwd: repo, encoding: "utf8",
      env: { PATH: bin + ":" + process.env.PATH, HOME: tmp, TMPDIR: tmp, DOCKER: join(bin, "docker"), BPM_CLAUDE_HOOKS: "0", ...host } });
    const set = Object.fromEntries(readFileSync(log, "utf8").trim().split("\n").map((l) => l.replace("--id=", "").split(" --active=")));
    const imported = existsSync(join(tmp, "imported")) ? files.map((f) => JSON.parse(readFileSync(join(tmp, "imported", f), "utf8")).settings) : [];
    const compose = existsSync(join(tmp, "compose.log")) ? readFileSync(join(tmp, "compose.log"), "utf8").trim().split("\n") : [];
    return { compose, others: Object.keys(set).filter((id) => id && !files.some((f) => read(f).id === id)), imported, status: r.status, out: r.stdout + r.stderr, active: files.filter((f) => set[read(f).id] === "true"), inactive: files.filter((f) => set[read(f).id] === "false") };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
const refusing = files.filter((f) => RULE[f.slice(0, -5)] === REFUSES);
/** Waits for its fixtures: init/seed-canary-fixtures.sh switches it on. */
const CANARY = "memory-drm-canary-weekly-mon-3am.json", off = files.filter((f) => refusing.includes(f) || f === CANARY);
const IMPORT = "workflows/import-workflows.sh", LINE = new RegExp(`^==> Team mode: .* Off, .*: ${refusing.length} workflow `, "gm");

test("the importer neither switches on nor off a workflow that it did not import", () => {
  for (const how of [{}, { host: { BPM_TEAM: "on" }, container: { BPM_TEAM: "on" } }]) {
    const r = install(IMPORT, how);
    assert.equal(r.status, 0, r.out);
    assert.ok(r.active.length > 0, r.out);
    assert.deepEqual(r.others, []);
  }
});

for (const [script, how] of [["install.sh", { dotenv: "BPM_TEAM=on\n", container: { BPM_TEAM: "on" } }], ["install.sh", { dotenv: "BPM_PERSON=ana\n", container: { BPM_PERSON: "ana" } }], [IMPORT, { host: { BPM_TEAM: " ON " }, container: { BPM_TEAM: "on" } }],
  [IMPORT, { container: { BPM_TEAM: "on" } }], [IMPORT, { container: { BPM_TEAM: "off", BPM_PERSON: "ana" } }]]) {
  test(script + " leaves the refusing workflows inactive in team mode: " + JSON.stringify(how), () => {
    const r = install(script, how);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.inactive, off);
    assert.deepEqual(r.active, files.filter((f) => !off.includes(f)));
    assert.equal(r.out.match(LINE)?.length, 1);
    assert.equal(r.out.match(/^==> Team mode: the recall canary stays inactive .*seed-canary-fixtures\.sh/gm)?.length, 1);
  });
}
for (const [script, how] of [["install.sh", { dotenv: "BPM_TEAM=\nBPM_PERSON=\n" }], [IMPORT, {}], [IMPORT, { host: { BPM_TEAM: "off" } }]]) {
  test(script + " activates every workflow for one person: " + JSON.stringify(how), () => {
    const r = install(script, how);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual([r.active, r.inactive], [files, []]);
    assert.doesNotMatch(r.out, /Team mode/);
  });
}

for (const [dotenv, said] of [["BPM_TEAM=on\n", /^==> Team mode: the canary fixtures were not seeded/], ['BPM_PERSON="ana" # me\n', /^==> Team mode: the canary fixtures were not seeded/], ['BPM_PERSON=" # ana"\n', /^==> Team mode: the canary fixtures were not seeded/],
  ["BPM_TEAM=on\nBPM_SHARED_ONLY=on\n", /^==> This server keeps shared memories only/]]) {
  test("the canary script takes the team settings from .env: " + JSON.stringify(dotenv), () => {
    const tmp = mkdtempSync(join(tmpdir(), "canary-"));
    try {
      writeFileSync(join(tmp, ".env"), dotenv);
      const r = spawnSync("bash", [fileURLToPath(new URL("../init/seed-canary-fixtures.sh", dir))], { cwd: tmp, encoding: "utf8", env: { PATH: process.env.PATH, HOME: tmp, MEMORY_GATEWAY_URL: "http://127.0.0.1:9" } });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, said);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });
}

for (const line of ["BPM_TEAM=${MODE}", 'BPM_PERSON="$WHO"', "BPM_SHARED_ONLY=$X # me", 'BPM_TEAM="off # $MODE"', "BPM_TEAM='off # $MODE' # me", 'BPM_PERSON="ana\\" # $MODE"', 'BPM_PERSON="ana\\"b"']) {
  test("the canary script stops at a $ or an escaped quote in .env, unless the shell has the value: " + line, () => {
    const tmp = mkdtempSync(join(tmpdir(), "canary-")), name = line.split("=")[0];
    try {
      writeFileSync(join(tmp, ".env"), line + "\n");
      const go = (env) => spawnSync("bash", [fileURLToPath(new URL("../init/seed-canary-fixtures.sh", dir))], { cwd: tmp, encoding: "utf8", env: { PATH: process.env.PATH, HOME: tmp, MEMORY_GATEWAY_URL: "http://127.0.0.1:9", ...env } });
      const r = go({ WEBHOOK_API_KEY: "hook" });
      assert.deepEqual([r.status, r.stdout], [1, ""]);
      assert.match(r.stderr, new RegExp(`^${name} in \\.env holds a \\$`));
      assert.equal(go({ BPM_TEAM: "on", BPM_PERSON: "ana", BPM_SHARED_ONLY: "off" }).status, 0);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });
}

const SHARED = { BPM_TEAM: "on", BPM_SHARED_ONLY: "on" };
for (const value of ["on", "ON ", "true"]) {
  test("install.sh goes on when the running server says it takes shared memories only: " + value, () => {
    const r = install("install.sh", { dotenv: `BPM_TEAM=on\nBPM_SHARED_ONLY=${value}\n`, container: SHARED, server: "shared-only" });
    assert.equal(r.status, 0, r.out);
    const at = (what) => r.compose.findIndex((c) => c === what || (what.endsWith("node") && c.startsWith(what)));
    assert.ok(at("compose up -d mcp-server") >= 0 && at("compose up -d mcp-server") < at("compose exec -T mcp-server node"), r.compose.join("\n"));
    assert.ok(at("compose exec -T mcp-server node") < at("compose up -d"), r.compose.join("\n"));
    assert.deepEqual([r.active, r.inactive], [[], files]);
  });
  for (const [server, why] of [["takes-private", /image does not know it/], ["", /did not say that it takes shared memories only/]]) {
    test(`install.sh ends when the running server does not say so (${server || "no answer"}): ${value}`, () => {
      const r = install("install.sh", { dotenv: `BPM_TEAM=on\nBPM_SHARED_ONLY=${value}\n`, container: SHARED, server });
      assert.notEqual(r.status, 0);
      assert.match(r.out, why);
      assert.ok(!r.compose.includes("compose up -d"), "the rest is not started");
      assert.equal(r.compose.at(-1), "compose stop mcp-server n8n dashboard");
      assert.deepEqual([r.active, r.inactive, r.imported], [[], [], []]);
    });
  }
}
for (const [hooks, says] of [["1", "asked for"], ["", "by default"]]) {
  test("install.sh does not register the hooks, which send prompts, on a server for shared memories only: " + says, () => {
    const r = install("install.sh", { dotenv: "BPM_TEAM=on\nBPM_SHARED_ONLY=on\n", container: SHARED, server: "shared-only", host: { BPM_CLAUDE_HOOKS: hooks } });
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /ran install-hooks/);
    assert.match(r.out, /not registered: they would send the beginning of each of your prompts to this server/);
    // Control: any other installation registers them.
    const other = install("install.sh", { host: { BPM_CLAUDE_HOOKS: hooks } });
    assert.equal(other.status, 0, other.out);
    assert.match(other.out, /ran install-hooks/);
  });
}
test("install.sh takes BPM_SHARED_ONLY of the shell before an empty one in the settings, for the hooks too", () => {
  const r = install("install.sh", { dotenv: "BPM_TEAM=on\nBPM_SHARED_ONLY=\n", container: SHARED, server: "shared-only", host: { BPM_SHARED_ONLY: "on", BPM_CLAUDE_HOOKS: "1" } });
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /ran install-hooks/);
  assert.match(r.out, /not registered: they would send/);
});
test("install.sh does not register the hooks when the settings have a SHARED_ONLY of their own", () => {
  const r = install("install.sh", { dotenv: "BPM_TEAM=on\nSHARED_ONLY=on\nBPM_SHARED_ONLY=$SHARED_ONLY\n", container: SHARED, server: "shared-only", host: { BPM_CLAUDE_HOOKS: "1" } });
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /ran install-hooks/);
  assert.match(r.out, /not registered: they would send/);
});
test("install.sh registers the hooks on a normal server whose settings have a SHARED_ONLY of their own", () => {
  const r = install("install.sh", { dotenv: "BPM_SHARED_ONLY=off\nSHARED_ONLY=off\n", host: { BPM_CLAUDE_HOOKS: "1" } });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /ran install-hooks/);
  assert.doesNotMatch(r.out, /not registered: they would send/);
});
test("install.sh does not ask without BPM_SHARED_ONLY", () => {
  const r = install("install.sh", { dotenv: "BPM_SHARED_ONLY=off\n" });
  assert.equal(r.status, 0, r.out);
  assert.ok(!r.compose.some((c) => c.includes("mcp-server")), r.compose.join("\n"));
});

test("lines of n8n's log are not taken for workflows", () => {
  for (const how of [{}, { container: { BPM_TEAM: "on" } }]) {
    const r = install(IMPORT, how);
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /could not be/);
    assert.match(r.out, new RegExp(`Workflows present in n8n: ${files.length + 1}$`, "m"));
  }
});

test("a failed import activates nothing, and says so with its exit code", () => {
  for (const container of [{}, { BPM_TEAM: "on" }]) {
    const r = install(IMPORT, { container, broken: "import" });
    assert.notEqual(r.status, 0);
    assert.deepEqual(r.active, []);
    assert.match(r.out, /import failed/);
    // What n8n still has may be from before team mode, with a dedup that removes a teammate's copy.
    assert.deepEqual(r.inactive, container.BPM_TEAM ? files : []);
  }
  const all = install("install.sh", { broken: "import" });
  assert.notEqual(all.status, 0);
  assert.deepEqual(all.active, []);
  assert.doesNotMatch(all.out, /ran seed-canary-fixtures|Install complete/);
});
test("a workflow whose state could not be set is named; one that should be inactive makes the script fail", () => {
  const id = (f) => read(f).id, on = files.find((f) => !off.includes(f));
  const failed = install(IMPORT, { container: { BPM_TEAM: "on" }, broken: id(refusing[0]) });
  assert.notEqual(failed.status, 0);
  assert.ok(failed.out.includes(id(refusing[0])));
  const one = install(IMPORT, { broken: id(on) });
  assert.equal(one.status, 0, one.out);
  assert.ok(one.out.includes(id(on)));
});
test("team mode that has not reached the n8n container yet stops the script, with the commands to run", () => {
  for (const how of [{ dotenv: "BPM_TEAM=on\n" }, { dotenv: "BPM_TEAM=\nBPM_PERSON='ana' # me\n" }, { dotenv: 'export BPM_TEAM="on"\n' }, { host: { BPM_TEAM: "on" } }, { dotenv: "BPM_TEAM=off\nBPM_TEAM=on\n" }]) {
    const r = install(IMPORT, how);
    assert.notEqual(r.status, 0, JSON.stringify(how));
    assert.deepEqual([r.active, r.inactive], [[], []]);
    assert.match(r.out, /docker compose up -d[^]*import-workflows\.sh[^]*docker compose restart n8n/);
  }
  // compose lets the shell win over .env
  for (const how of [{ dotenv: "BPM_TEAM=on\n", host: { BPM_TEAM: "off" } }, { dotenv: "# BPM_TEAM=on\nBPM_TEAM=off # not yet\n" }, { dotenv: "BPM_TEAM=\n" }]) {
    assert.deepEqual(install(IMPORT, how).active, files, JSON.stringify(how));
  }
});

const NOTHING = { saveDataSuccessExecution: "none", saveDataErrorExecution: "none", saveManualExecutions: false, saveExecutionProgress: false };
test("in team mode every imported workflow keeps no run, also no failed one; for one person the settings stay as in the files", () => {
  const team = install(IMPORT, { container: { BPM_TEAM: "on" } }), one = install(IMPORT, {}), own = files.map((f) => read(f).settings ?? {});
  assert.deepEqual(team.imported, own.map((s) => ({ ...s, ...NOTHING })));
  assert.deepEqual(one.imported, own);
});
test("team mode without the workflows' key, or with a history, stops the script before it changes anything", () => {
  const wrong = [["BPM_WORKFLOW_KEY", ""], ["BPM_WORKFLOW_KEY", "short"], ["BPM_WORKFLOW_KEY", "w".repeat(40), { WEBHOOK_API_KEY: "w".repeat(40) }],
    ["EXECUTIONS_DATA_SAVE_ON_SUCCESS", "all"], ["EXECUTIONS_DATA_SAVE_ON_ERROR", ""], ["EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS", "true"],
    // A run by a web address stays in n8n's database, with the caller's key and text, until n8n's next clean-up.
    ["EXECUTIONS_DATA_PRUNE_HARD_DELETE_INTERVAL", ""], ["EXECUTIONS_DATA_PRUNE_HARD_DELETE_INTERVAL", "15"]];
  for (const [name, value, more] of wrong) {
    const r = install(IMPORT, { container: { BPM_TEAM: "on" }, ready: { ...READY, ...more, [name]: value } });
    assert.notEqual(r.status, 0, name);
    assert.deepEqual([r.imported, r.active, r.inactive], [[], [], []]);
    assert.match(r.out, new RegExp(name + "[^]*ensure-secrets\\.sh[^]*docker compose up -d[^]*import-workflows\\.sh[^]*docker compose restart n8n"));
    if (value.length > 6) assert.ok(!r.out.includes(value), "the value is never printed");
    assert.equal(install(IMPORT, { ready: { ...READY, ...more, [name]: value } }).status, 0, "one person needs none of it");
  }
});
test("ensure-secrets.sh sets up the key and the history in team mode only, and keeps what is set", () => {
  const ensure = (text, host = {}) => {
    const tmp = mkdtempSync(join(tmpdir(), "bpm-ensure-"));
    try {
      writeFileSync(join(tmp, "settings"), text);
      const r = spawnSync("bash", [fileURLToPath(new URL("../init/ensure-secrets.sh", dir)), join(tmp, "settings")], { encoding: "utf8", env: { PATH: process.env.PATH, ...host } });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const after = readFileSync(join(tmp, "settings"), "utf8");
      return { out: r.stdout + r.stderr, get: (n) => after.split("\n").filter((l) => l.startsWith(n + "=")).map((l) => l.slice(n.length + 1)) };
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  };
  const history = ["EXECUTIONS_DATA_SAVE_ON_SUCCESS", "EXECUTIONS_DATA_SAVE_ON_ERROR", "EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS", "EXECUTIONS_DATA_PRUNE_HARD_DELETE_INTERVAL"];
  for (const [text, host] of [["BPM_TEAM=on\nBPM_WORKFLOW_KEY=\n"], ["BPM_TEAM=\nBPM_PERSON='ana' # me\n"], ["", { BPM_TEAM: "on" }]]) {
    const r = ensure(text, host), [made, ...more] = r.get("BPM_WORKFLOW_KEY");
    assert.match(made, /^[0-9a-f]{64}$/); assert.deepEqual(more, []);
    assert.ok(!r.out.includes(made));
    assert.deepEqual(history.map(r.get), [["none"], ["none"], ["false"], ["1"]]);
  }
  for (const text of ["", "BPM_TEAM=off\nBPM_PERSON=\n", "# BPM_TEAM=on\n"]) assert.deepEqual(["BPM_WORKFLOW_KEY", ...history].map(ensure(text).get), [[], [], [], [], []]);
  const kept = ensure("BPM_TEAM=on\nBPM_WORKFLOW_KEY=" + "a".repeat(40) + "\nEXECUTIONS_DATA_SAVE_ON_ERROR=all\n");
  assert.deepEqual([kept.get("BPM_WORKFLOW_KEY"), kept.get(history[1])], [["a".repeat(40)], ["all"]]);
});

/** Runs the seeding with a fake curl and docker. Gives what was sent, and what docker was asked. */
function seed(env, curl = "exit 0") {
  const tmp = mkdtempSync(join(tmpdir(), "bpm-seed-"));
  try {
    const exe = (name, text) => { writeFileSync(join(tmp, name), "#!/usr/bin/env bash\n" + text + "\n"); chmodSync(join(tmp, name), 0o755); };
    writeFileSync(join(tmp, "sent"), ""); writeFileSync(join(tmp, "asked"), "");
    exe("curl", `for a in "$@"; do case "$a" in @/dev/fd/*|@/*) a="$(cat "\${a#@}")" ;; esac; printf '%s\\t' "$a"; done >> "${tmp}/sent"; echo >> "${tmp}/sent"; ${curl}`);
    exe("docker", `echo "$*" >> "${tmp}/asked"; [ "$1 $2" = "compose ps" ] && echo n8n-id; exit 0`);
    const r = spawnSync("bash", [fileURLToPath(new URL("../init/seed-canary-fixtures.sh", dir))], { encoding: "utf8", env: { PATH: tmp + ":" + process.env.PATH, HOME: tmp, ...env } });
    const sent = readFileSync(join(tmp, "sent"), "utf8").trim().split("\n").filter(Boolean).map((l) => l.split("\t"));
    return { status: r.status, out: r.stdout + r.stderr, keys: [...new Set(sent.map((a) => a.find((x) => x.startsWith("x-api-key: "))?.trim()))], bodies: sent.map((a) => JSON.parse(a.find((x) => x.startsWith("{")))), asked: readFileSync(join(tmp, "asked"), "utf8") };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
test("canary fixtures: one person as before; a team shares them with a person's key, and then the canary runs", () => {
  const one = seed({ WEBHOOK_API_KEY: "hook" });
  assert.equal(one.status, 0, one.out);
  assert.deepEqual([one.bodies.length, one.keys, one.asked], [10, ["x-api-key: hook"], ""]);
  for (const b of one.bodies) assert.deepEqual(Object.keys(b), ["action", "content", "type", "tags"]);

  for (const env of [{ BPM_TEAM: "on" }, { BPM_PERSON: "ana" }]) {
    const waits = seed({ WEBHOOK_API_KEY: "hook", ...env });
    assert.deepEqual([waits.status, waits.bodies, waits.asked], [0, [], ""]);
    assert.match(waits.out, /not seeded[^]*MEMORY_PERSON_KEY/i);
    const team = seed({ WEBHOOK_API_KEY: "hook", MEMORY_PERSON_KEY: "anas", ...env });
    assert.equal(team.status, 0, team.out);
    assert.deepEqual([team.bodies.length, team.keys], [10, ["x-api-key: anas"]]);
    for (const b of team.bodies) assert.deepEqual([b.project, b.visibility, b.tags], ["global", "project", ["canary-fixture"]]);
    assert.ok(team.asked.includes(`exec n8n-id n8n update:workflow --id=${read(CANARY).id} --active=true`));
    assert.match(team.out, /docker compose restart n8n/);
    assert.doesNotMatch(team.out, /anas/);
  }
  const failed = seed({ BPM_TEAM: "on", MEMORY_PERSON_KEY: "anas" }, "exit 22");
  assert.notEqual(failed.status, 0);
  assert.equal(failed.asked, "");
});

// ── Exact dedup ─────────────────────────────────────────────────────────────

/** Whether a record meets the store's conditions. */
const meets = (id, payload, flt) => (flt.should ? flt.should.some((f) => meets(id, payload, f)) : true)
  && (flt.must ?? []).every((c) => c.has_id ? c.has_id.includes(id) : c.is_empty ? (payload[c.is_empty.key] ?? null) === null : c.values_count ? [payload[c.key]].flat().length === c.values_count.gte : [payload[c.key]].flat().includes(c.match.value))
  && !(flt.must_not ?? []).some((c) => payload[c.key] === c.match.value);
/** Runs the dedup over `payloads` (all with the same project and text) and gives the numbers of those that stay.
 *  `before(op, records)` is called before each request, to change a record in between. */
async function dedup(payloads, before = () => {}) {
  const left = new Map(payloads.map((p, i) => [`00000000-0000-4000-8000-00000000000${i}`, { project: "blue", content: "same", created_at: `2026-01-0${i + 1}`, ...p }]));
  const code = versions(read("memory-exact-dedup-daily-2am.json"))[0].nodes.find((n) => n.name === "Dedup Cycle").parameters.jsCode;
  const point = (id) => ({ id, payload: structuredClone(left.get(id)) });
  const httpRequest = async ({ url, body }) => {
    const [, , coll, , op] = new URL(url).pathname.split("/"), b = JSON.parse(body);
    if (coll === "workflow_runs") return { result: {} };
    if (coll !== "claude_memories") return { result: op === "scroll" ? { points: [], next_page_offset: null } : [] };
    before(op ?? "read", [...left.values()]);
    if (op === "scroll") return { result: { points: [...left.keys()].map(point), next_page_offset: null } };
    const hit = () => [...left].filter(([id, p]) => meets(id, p, b.filter)).map(([id]) => id);
    if (op === "payload") { for (const id of hit()) Object.assign(left.get(id), b.payload); return { result: { status: "completed" } }; }
    if (op === "delete") { for (const id of hit()) left.delete(id); return { result: { status: "completed" } }; }
    return { result: b.ids.filter((id) => left.has(id)).map(point) };
  };
  await run(code, { httpRequest });
  return [...left.keys()].map((id) => Number(id.slice(-1)));
}
const by = (owner, visibility, owner_assurance = "verified") => ({ owner, visibility, owner_assurance });

test("dedup: copies of one person become one, as do copies without an owner", async () => {
  assert.deepEqual(await dedup([{}, {}]), [1]);
  assert.deepEqual(await dedup([by("ana", "private"), by("ana", "private")]), [1]);
  assert.deepEqual(await dedup([by("ana", undefined), by("ana", "private")]), [1]); // a missing value counts as private
});
test("dedup: copies of different people, or of different visibility, all stay", async () => {
  assert.deepEqual(await dedup([by("ana", "private"), by("ben", "private")]), [0, 1]);
  assert.deepEqual(await dedup([by("ana", "private"), by("ana", "project")]), [0, 1]);
  assert.deepEqual(await dedup([by("ana", "project"), by("ben", "project")]), [0, 1]);
  assert.deepEqual(await dedup([by("ana", "private"), by("ana", "private", "self-declared")]), [0, 1]);
  assert.deepEqual(await dedup([by("ana", "private"), {}]), [0, 1]);
});

test("dedup: nothing goes when the owner, the visibility or the expiry date of either copy changes during the run", async () => {
  const shared = by("ana", "project");
  for (const which of [0, 1]) { // 1 is the copy that is kept, 0 the one that goes
    for (const change of [{ visibility: "private" }, { owner: "ben" }, { owner_assurance: "self-declared" }, { expires_at: "2999-01-01T00:00:00Z" }]) {
      // before: it is looked for elsewhere, the kept one is looked at a last time, the delete
      for (const [op, nth] of [["read", 1], ["read", 2], ["delete", 1]]) {
        if (op === "delete" && which === 1) continue; // the store cannot check one record while it deletes another
        let count = 0;
        const stay = await dedup([shared, shared], (now, records) => { if (now === op && ++count === nth) Object.assign(records[which], change); });
        assert.deepEqual(stay, [0, 1], `${JSON.stringify(change)} on ${which} before ${op} ${nth}`);
      }
    }
  }
});

// ── Housekeeping that runs for everybody ────────────────────────────────────

test("decay keeps whose a trail is", async () => {
  const code = versions(read("memory-stigmergy-decay-daily-4am.json"))[0].nodes.find((n) => n.name === "Apply Decay").parameters.jsCode;
  const [{ json }] = await run(code, { input: [{ json: { result: { points: [{ id: 1, vector: [1], payload: { ...by("ana", "private"), strength: 1 } }] } } }] });
  const { owner, visibility, owner_assurance } = json.updates[0].payload;
  assert.deepEqual({ owner, visibility, owner_assurance }, by("ana", "private"));
});

test("the pruning report has numbers and fixed words only", async () => {
  const wf = versions(read("memory-active-pruning-weekly-sun-5am.json"))[0], node = (n) => wf.nodes.find((x) => x.name === n).parameters.jsCode;
  const old = { ...by("ana", "private"), content: "zebra-private-text", created_at: "2020-01-01", project: "p" };
  const found = await run(node("Find Prune Candidates"), { input: [{ json: { result: { points: [{ id: 1, payload: old }, { id: 2, payload: { ...old, status: "superseded" } }] } } }] });
  assert.equal(found.length, 2);
  const $ = (name) => ({ all: () => found, first: () => ({ json: { moved: 2 } }), name });
  const report = await new (Object.getPrototypeOf(async () => {}).constructor)("$", node("Summarize Pruned"))($);
  assert.doesNotMatch(JSON.stringify(report), /zebra|ana/);
});
