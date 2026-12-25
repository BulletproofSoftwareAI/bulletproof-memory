// The workflows and team memory (docs/TEAM-MEMORY.md). Run: node --test workflows/tests/team-mode.test.mjs
// Every workflow has an entry here; one without fails. No n8n and no store: Code nodes run against a fake.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const dir = new URL("../", import.meta.url);
const read = (f) => JSON.parse(readFileSync(new URL(f, dir), "utf8"));

// refuses: does not run in team mode. Otherwise: why it may.
const REFUSES = "refuses";
const RULE = {
  "agent-output-visual-formatter": "touches no memory: formats the text its caller sends",
  "claude-memory-gateway": REFUSES,
  "memory-active-pruning-weekly-sun-5am": "moves by age and status through the server, which applies the rule; its report has numbers only",
  "memory-benchmark-auto-record-weekly-sun-6am": REFUSES,
  "memory-benchmark-regression": REFUSES,
  "memory-causal-pattern-extraction-daily-530am": REFUSES,
  "memory-compaction-workflow": REFUSES,
  "memory-compliance-dashboard-weekly-fri-7am": REFUSES,
  "memory-compliance-report": REFUSES,
  "memory-contradiction-check-daily-100am": REFUSES,
  "memory-daily-conflict-resolver-130am": REFUSES,
  "memory-drm-canary-weekly-mon-3am": "stores its own fixed questions, ids and rates",
  "memory-exact-dedup-daily-2am": "adapted: only copies of the same owner and visibility are duplicates",
  "memory-formal-verify-weekly-sat-4am": REFUSES,
  "memory-hierarchical-abstraction-llm": REFUSES,
  "memory-hippocampal-consolidation-daily-3am": REFUSES,
  "memory-hot-rehydration-weekly-sun-2am": "moves by use through the server, which applies the rule",
  "memory-identity-auto-register-weekly-mon-7am": REFUSES,
  "memory-memory-organize-clusters-weekly-sun-230am": REFUSES,
  "memory-memory-verify-sweep-daily-630am": REFUSES,
  "memory-nhi-lifecycle-tracker-weekly-mon-730am": REFUSES,
  "memory-permission-review-weekly-mon-6am": REFUSES,
  "memory-predictive-pattern-extraction-daily-2am": REFUSES,
  "memory-red-team-scan-weekly-wed-2am": REFUSES,
  "memory-self-assessment-report-weekly-tue-6am": REFUSES,
  "memory-semantic-diff-weekly-thu-3am": REFUSES,
  "memory-session-recording-sync-daily-6am": REFUSES,
  "memory-skill-discovery": REFUSES,
  "memory-stigmergy-auto-reinforce-daily-430am": REFUSES,
  "memory-stigmergy-decay-daily-4am": "changes the strength of a trail, or deletes it; every other field stays",
  "memory-tier-transfer-daily-330am": "moves by age through the server; deletes by date",
  "memory-ttl-sweep-daily-0300-utc": "deletes by date and passes on no text",
  "memory-world-model-sync-daily-5am": REFUSES,
};
const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
/** The draft and the published version: import-workflows.sh imports the second. */
const versions = (wf) => [wf, wf.activeVersion].filter((v) => Array.isArray(v?.nodes));
const isCheck = (n) => /await refuseInTeamMode\(\);/.test(n.parameters?.jsCode ?? "");
const isStart = (n) => /Trigger$|\.webhook$/.test(n.type);
const own = readFileSync(new URL("memory-rules.js", dir), "utf8");
const BLOCK = own.slice(own.indexOf("// >>> team mode"), own.indexOf("// <<< team mode"));

test("every workflow has an entry", () => {
  assert.deepEqual(files.map((f) => f.slice(0, -5)), Object.keys(RULE).sort());
});

for (const f of files) {
  const wf = read(f), refuses = RULE[f.slice(0, -5)] === REFUSES;
  test(`${f}: ${refuses ? "nothing runs before the check" : "has no check"}`, () => {
    assert.ok(versions(wf).length > 0);
    for (const v of versions(wf)) {
      const checks = v.nodes.filter(isCheck);
      if (!refuses) { assert.equal(checks.length, 0); continue; }
      assert.ok(BLOCK.length > 0 && checks.every((n) => n.parameters.jsCode.includes(BLOCK)), "the shared block, word for word");
      // From each start, without going through a check: only the start itself, and what tells the gateway's callers apart.
      const free = new Set(), next = v.nodes.filter(isStart).map((n) => n.name);
      while (next.length > 0) {
        const name = next.pop();
        if (free.has(name) || isCheck(v.nodes.find((n) => n.name === name))) continue;
        free.add(name);
        for (const out of v.connections[name]?.main ?? []) for (const c of out ?? []) next.push(c.node);
      }
      const allowed = f === "claude-memory-gateway.json" ? ["Validate API Key", "Unauthorized Response"] : [];
      for (const name of free) {
        const node = v.nodes.find((n) => n.name === name);
        assert.ok(isStart(node) || allowed.includes(name), `${name} runs without the check`);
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
const checkCode = () => versions(read("memory-compaction-workflow.json"))[0].nodes.find(isCheck).parameters.jsCode;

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
  }
});

// ── Exact dedup ─────────────────────────────────────────────────────────────

/** Runs the dedup over `payloads` (all with the same project and text) and gives the numbers of those that stay. */
async function dedup(payloads) {
  const left = new Map(payloads.map((p, i) => [`00000000-0000-4000-8000-00000000000${i}`, { project: "blue", content: "same", created_at: `2026-01-0${i + 1}`, ...p }]));
  const code = versions(read("memory-exact-dedup-daily-2am.json"))[0].nodes.find((n) => n.name === "Dedup Cycle").parameters.jsCode;
  const point = (id) => ({ id, payload: structuredClone(left.get(id)) });
  const httpRequest = async ({ url, body }) => {
    const [, , coll, , op] = new URL(url).pathname.split("/"), b = JSON.parse(body);
    if (coll === "workflow_runs") return { result: {} };
    if (coll !== "claude_memories") return { result: { points: [], next_page_offset: null } };
    if (op === "scroll") return { result: { points: [...left.keys()].map(point), next_page_offset: null } };
    const idsIn = (flt) => flt.should ? flt.should.flatMap(idsIn) : flt.must.find((c) => c.has_id).has_id;
    if (op === "payload") { for (const id of idsIn(b.filter)) Object.assign(left.get(id), b.payload); return { result: { status: "completed" } }; }
    if (op === "delete") { for (const id of idsIn(b.filter)) left.delete(id); return { result: { status: "completed" } }; }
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
