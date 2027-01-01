// T22: scripts/polarity/mcp-smoke.mjs (spec rev 3.6 10.10 step 5, 10.11 step 7, 10.6, 10.13 B5;
// OD-34: replicas store unlabelled).
//
// Hermetic. Every case runs the real script under node against a stub MCP stdio server written
// by this test into a temp dir (SDK low-level Server, imported by absolute file URL). The stub
// records how it was spawned (argv, cwd, env key names) and imitates memory_store / memory_recall /
// memory_forget for each polarity mode, with fault switches. No real server, Qdrant or Ollama runs.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  parseArgs, expandVars, loadRegistration, checkUnlabelledStore, checkExplicitStore, fmtEnum, percentile, parseToolJson,
} from "../scripts/polarity/mcp-smoke.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO, "scripts", "polarity", "mcp-smoke.mjs");
const SDK = join(REPO, "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm");
// Fixture marker strings (not credentials): each must never appear in the smoke's output.
const REG_VALUE = "EXAMPLE-registration-env-value-7c1d";   // a registration env value
const PARENT_VALUE = "EXAMPLE-parent-shell-value-9f8e";    // set only in the parent shell; must not reach the server

const STUB_SRC = `
import { Server } from ${JSON.stringify(pathToFileURL(join(SDK, "server", "index.js")).href)};
import { StdioServerTransport } from ${JSON.stringify(pathToFileURL(join(SDK, "server", "stdio.js")).href)};
import { ListToolsRequestSchema, CallToolRequestSchema } from ${JSON.stringify(pathToFileURL(join(SDK, "types.js")).href)};
import { writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const mode = process.env.STUB_MODE || "ollama";
const faults = (process.env.STUB_FAULT || "").split(",");
if (process.env.STUB_RECORD) {
  writeFileSync(process.env.STUB_RECORD, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(),
    access: process.env.BPM_ACCESS_DEFAULT, envKeys: Object.keys(process.env).sort(),parentLeak: Object.values(process.env).includes(${JSON.stringify(PARENT_VALUE)}) }));
}
console.error("stub server stderr: value=" + (process.env.STUB_REG_VALUE || ""));   // must be drained, not relayed
const mem = new Map();
const OTHER = { id: "0000aaaa-bbbb-cccc-dddd-000000000001", polarity: "constraint", polarity_boost: 1.5,
  payload: { content: "pre-existing memory text that must not be printed" } };
const text = (o) => ({ content: [{ type: "text", text: JSON.stringify(o) }] });
const server = new Server({ name: "stub-memory", version: "0.0.1" }, { capabilities: { tools: {} } });
const names = faults.includes("no_forget") ? ["memory_store", "memory_recall"] : ["memory_store", "memory_recall", "memory_forget"];
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: names.map((name) => ({ name, description: name, inputSchema: { type: "object" } })) }));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: a = {} } = req.params;
  if (name === "memory_store") {
    if (faults.includes("store_error")) return { content: [{ type: "text", text: "Error storing memory: " + a.content }], isError: true };
    const id = randomUUID();
    let polarity, polarity_source;
    if (a.polarity) { polarity = faults.includes("explicit_override") ? "preference" : a.polarity; polarity_source = faults.includes("explicit_override") ? "ollama" : "explicit"; }
    else if (mode === "ollama") { polarity = "constraint"; polarity_source = "ollama"; }
    else if (mode === "regex") { polarity = "constraint"; polarity_source = "regex"; }
    mem.set(id, { id, content: a.content, project: a.project, polarity });
    return text({ success: true, id, project: a.project, ...(polarity ? { polarity, polarity_source } : {}), message: "stored " + a.content });
  }
  if (name === "memory_recall") {
    const body = String(a.query).replace(/^\\[[^\\]]*\\] /, "");
    const hits = [...mem.values()].filter((m) => m.project === a.project && m.content.endsWith(body))
      .map((m) => ({ id: m.id, payload: { content: m.content }, polarity: m.polarity ?? null,
        polarity_boost: faults.includes("no_boost") ? 1 : (m.polarity === "constraint" ? 1.5 : 1), combined_score: 0.9 }));
    if (faults.includes("hide_explicit")) hits.splice(1);
    return text({ success: true, trace_id: "t", project: a.project, memories: [OTHER, ...hits] });
  }
  if (name === "memory_forget") {
    // As the real server: without this setting the session may not delete.
    if (process.env.BPM_ACCESS_DEFAULT !== "admin") return { ...text({ error: "AccessDenied" }), isError: true };
    const deleted = [];
    if (!faults.includes("forget_noop")) for (const id of a.memory_ids || []) if (mem.delete(id)) deleted.push(id);
    return text({ success: true, mode: "delete", deleted, failed: [] });
  }
  return { content: [{ type: "text", text: "unknown" }], isError: true };
});
await server.connect(new StdioServerTransport());
`;

let dir: string;
let stub: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "mcp-smoke-"));
  stub = join(dir, "stub-server.mjs");
  writeFileSync(stub, STUB_SRC);
});
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

interface Reg { command?: string; args?: string[]; env?: Record<string, string>; cwd?: string; type?: string }
function writeConfig(name: string, reg: Reg, opts: { server?: string; projectScope?: string } = {}): string {
  const p = join(dir, name);
  const servers = { [opts.server ?? "claude-memory"]: reg, "other-server": { command: "false" } };
  const cfg = opts.projectScope ? { mcpServers: {}, projects: { [opts.projectScope]: { mcpServers: servers } } } : { mcpServers: servers };
  writeFileSync(p, JSON.stringify(cfg, null, 2));
  return p;
}
function stubReg(mode: string, extraEnv: Record<string, string> = {}, record?: string): Reg {
  return { command: process.execPath, args: [stub, "--flag-a", "value b"], cwd: dir,
    env: { STUB_MODE: mode, STUB_REG_VALUE: REG_VALUE, ...(record ? { STUB_RECORD: record } : {}), ...extraEnv } };
}
function run(args: string[], opts: { cwd?: string; stdinScript?: boolean; env?: Record<string, string> } = {}) {
  const env = { ...process.env, PARENT_ONLY_VALUE: PARENT_VALUE, ...(opts.env ?? {}) };
  const r = opts.stdinScript
    ? spawnSync(process.execPath, ["--input-type=module", "-", ...args], { input: readFileSync(SCRIPT), cwd: opts.cwd ?? REPO, env, encoding: "utf8", timeout: 60_000 })
    : spawnSync(process.execPath, [SCRIPT, ...args], { cwd: opts.cwd ?? REPO, env, encoding: "utf8", timeout: 60_000 });
  const all = `${r.stdout}\n${r.stderr}`;
  return { code: r.status, out: r.stdout, all };
}
function assertContentFree(all: string) {
  expect(all).not.toContain(REG_VALUE);
  expect(all).not.toContain(PARENT_VALUE);
  expect(all).not.toContain("Never run the mcp-smoke");        // probe body
  expect(all).not.toContain("pre-existing memory text");       // other memory's content
  expect(all).not.toContain("stub server stderr");             // server stderr is drained
  expect(all).not.toMatch(/polarity-probe-\d/);                 // marker / query text
}

describe("mcp-smoke against a stub MCP server", () => {
  it("off mode (OD-34 replica): unlabelled store has no polarity fields, explicit constraint kept, probes forgotten", { timeout: 60_000 }, () => {
    const record = join(dir, "record-off.json");
    const cfg = writeConfig("off.json", stubReg("off", {}, record));
    const r = run(["--config", cfg, "--expect-mode", "off"]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("connect: ok=true tools=3 missing=0");
    expect(r.out).toMatch(/store_unlabelled: success=true polarity=absent polarity_source=absent latency_ms=\d+/);
    expect(r.out).toContain("store_explicit: success=true polarity=constraint polarity_source=explicit");
    expect(r.out).toContain("probes_found=2/2 other_ids=0000aaaa-bbbb-cccc-dddd-000000000001");
    expect(r.out).toContain("recall_unlabelled: polarity=null polarity_boost=1");
    expect(r.out).toContain("recall_explicit: polarity=constraint polarity_boost=1.5");
    expect(r.out).toContain("forget: success=true deleted=2/2");
    expect(r.out).toContain("recall_after_forget: success=true probes_present=0/2");
    expect(r.out).toMatch(/probe_ids: [0-9a-f-]{36},[0-9a-f-]{36}/);
    expect(r.out).toContain("registration_env_keys=3");
    expect(r.out.trim().split("\n").at(-1)).toBe("result: PASS");
    assertContentFree(r.all);
    // Spawned exactly as registered: argv, cwd and env keys; the parent shell's env does not leak.
    const rec = JSON.parse(readFileSync(record, "utf8"));
    expect(rec.argv).toEqual(["--flag-a", "value b"]);
    expect(rec.cwd).toBe(realpathSync(dir));
    expect(rec.envKeys).toEqual(expect.arrayContaining(["STUB_MODE", "STUB_REG_VALUE", "STUB_RECORD", "PATH", "HOME"]));
    expect(rec.envKeys).not.toContain("PARENT_ONLY_VALUE");
    expect(rec.parentLeak).toBe(false);
  });

  it("ollama mode (primary host): the unlabelled store must come back constraint/ollama", { timeout: 60_000 }, () => {
    const cfg = writeConfig("ollama.json", stubReg("ollama"));
    const r = run(["--config", cfg, "--expect-mode", "ollama"]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("store_unlabelled: success=true polarity=constraint polarity_source=ollama");
    expect(r.out).toContain("recall_unlabelled: polarity=constraint polarity_boost=1.5");
    assertContentFree(r.all);
  });

  it("regex mode is accepted only with --expect-mode regex", { timeout: 60_000 }, () => {
    const cfg = writeConfig("regex.json", stubReg("regex"));
    expect(run(["--config", cfg, "--expect-mode", "regex"]).code).toBe(0);
    const r = run(["--config", cfg, "--expect-mode", "ollama"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("forget: success=true deleted=2/2");      // cleanup still runs on FAIL
  });

  it("a labelling server fails the off expectation, and its probes are still forgotten", { timeout: 60_000 }, () => {
    const cfg = writeConfig("labels.json", stubReg("ollama"));
    const r = run(["--config", cfg, "--expect-mode", "off"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("store_unlabelled: success=true polarity=constraint polarity_source=ollama");
    expect(r.out).toContain("forget: success=true deleted=2/2");
    expect(r.out).toContain("probes_present=0/2");
    expect(r.out.trim().split("\n").at(-1)).toBe("result: FAIL");
    assertContentFree(r.all);
  });

  it.each([
    ["explicit_override", "store_explicit: success=true polarity=preference polarity_source=ollama"],
    ["no_boost", "recall_explicit: polarity=constraint polarity_boost=1"],
    ["hide_explicit", "probes_found=1/2"],
    ["forget_noop", "probes_present=2/2"],
    ["store_error", "store_unlabelled: success=false polarity=absent polarity_source=absent"],
    ["no_forget", "connect: ok=true tools=2 missing=1"],
  ])("fault %s gives FAIL with a content-free line", { timeout: 60_000 }, (fault, line) => {
    const cfg = writeConfig(`fault-${fault}.json`, stubReg("off", { STUB_FAULT: fault }));
    const r = run(["--config", cfg, "--expect-mode", "off"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(line);
    assertContentFree(r.all);
  });

  it("latency series: N extra stores, timed, all forgotten; labelled count must be 0 in off mode", { timeout: 60_000 }, () => {
    const cfg = writeConfig("lat.json", stubReg("off"));
    const r = run(["--config", cfg, "--expect-mode", "off", "--latency", "3"]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/latency: n=3 ok=3 p50_ms=\d+ p95_ms=\d+ labelled=0/);
    expect(r.out).toContain("forget: success=true deleted=5/5");
    expect(r.out).toContain("probes_present=0/5");
    const lab = run(["--config", writeConfig("lat2.json", stubReg("regex")), "--expect-mode", "off", "--latency", "2"]);
    expect(lab.code).toBe(1);
    expect(lab.out).toContain("labelled=2");
  });

  it("the server it starts may forget the probes, whatever the registration says; with --recall-only it gets no such right", { timeout: 60_000 }, () => {
    const record = join(dir, "record-access.json");
    const cfg = writeConfig("access.json", stubReg("off", { BPM_ACCESS_DEFAULT: "agent" }, record));
    const r = run(["--config", cfg, "--expect-mode", "off"]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("probes_present=0/2");
    expect(JSON.parse(readFileSync(record, "utf8")).access).toBe("admin");
    run(["--config", cfg, "--recall-only", "--query", "q"]);
    expect(JSON.parse(readFileSync(record, "utf8")).access).toBe("agent");
  });

  it("recall-only mode makes no store and reports counts only", { timeout: 60_000 }, () => {
    const cfg = writeConfig("ro.json", stubReg("off"));
    const r = run(["--config", cfg, "--recall-only", "--query", "a known propagated constraint"]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("recall: success=true count=1 boosted=1 constraint=1 directive=0 preference=0 none=0");
    expect(r.out).not.toContain("store_");
    expect(r.out).not.toContain("forget:");
    expect(r.all).not.toContain("a known propagated constraint");
    const r2 = run(["--config", cfg, "--recall-only", "--query", "q", "--min-boosted", "2"]);
    expect(r2.code).toBe(1);
  });

  it("the ssh form: script on stdin, SDK resolved from cwd or --sdk-root", { timeout: 60_000 }, () => {
    const cfg = writeConfig("stdin.json", stubReg("off"));
    const fromRepo = run(["--config", cfg, "--expect-mode", "off"], { stdinScript: true, cwd: REPO });
    expect(fromRepo.code, fromRepo.out).toBe(0);
    const noSdk = run(["--config", cfg, "--expect-mode", "off"], { stdinScript: true, cwd: dir });
    expect(noSdk.code).toBe(2);
    expect(noSdk.out).toContain("refused: MCP SDK not found");
    const withRoot = run(["--config", cfg, "--expect-mode", "off", "--sdk-root", REPO], { stdinScript: true, cwd: dir });
    expect(withRoot.code, withRoot.out).toBe(0);
  });

  it("project-scoped registrations and ${VAR} expansion", { timeout: 60_000 }, () => {
    const reg = stubReg("off");
    reg.args = ["${STUB_HOME_DIR}/stub-server.mjs"];
    const cfg = writeConfig("scoped.json", reg, { projectScope: "/root" });
    expect(run(["--config", cfg, "--expect-mode", "off"]).code).toBe(2);   // not at top level
    const r = run(["--config", cfg, "--config-project", "/root", "--expect-mode", "off"], { env: { STUB_HOME_DIR: dir } });
    expect(r.code, r.out).toBe(0);
    const unset = run(["--config", cfg, "--config-project", "/root", "--expect-mode", "off"], { env: { STUB_HOME_DIR: "" } });
    expect(unset.code).toBe(2);
    expect(unset.out).toContain("refused: registration uses unset variable STUB_HOME_DIR");
  });

  it("refusals exit 2 and name no value", { timeout: 60_000 }, () => {
    const cfg = writeConfig("ref.json", stubReg("off"));
    const cases: [string[], string][] = [
      [["--config", cfg], "--expect-mode must be off, ollama or regex"],
      [["--config", cfg, "--expect-mode", "off", "--server", "nope"], "server nope is not registered"],
      [["--config", cfg, "--expect-mode", "off", "--bogus", "x"], "unknown flag --bogus"],
      [["--config", join(dir, "missing.json"), "--expect-mode", "off"], "config file not readable"],
      [["--config", writeConfig("http.json", { type: "http" } as Reg), "--expect-mode", "off"], "not a stdio server"],
      [["--config", cfg, "--expect-mode", "off", "--latency", "99"], "--latency must be an integer 0-50"],
    ];
    for (const [args, msg] of cases) {
      const r = run(args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.out).toContain(msg);
      expect(r.out.trim().split("\n").at(-1)).toBe("result: REFUSED");
      assertContentFree(r.all);
    }
  });
});

describe("mcp-smoke pure helpers", () => {
  it("parseArgs defaults and validation", () => {
    expect(parseArgs(["--config", "c", "--expect-mode", "off"])).toMatchObject({ server: "claude-memory", project: "claude-memory-mcp", latency: 0 });
    expect(() => parseArgs(["--expect-mode", "off"])).toThrow(/--config is required/);
    expect(() => parseArgs(["--config", "c", "--recall-only"])).toThrow(/needs --query/);
    expect(() => parseArgs(["--config", "c", "--expect-mode", "off", "--query", "q"])).toThrow(/needs --recall-only/);
  });
  it("expandVars", () => {
    expect(expandVars("${A}/x", { A: "1" })).toBe("1/x");
    expect(expandVars("${B:-d}", {})).toBe("d");
    expect(() => expandVars("${C}", {})).toThrow(/unset variable C/);
  });
  it("loadRegistration rejects malformed entries", () => {
    const p = join(dir, "bad-env.json");
    writeFileSync(p, JSON.stringify({ mcpServers: { "claude-memory": { command: "x", env: { K: 5 } } } }));
    expect(() => loadRegistration(p, "claude-memory", undefined, {})).toThrow(/env K is not a string/);
    writeFileSync(p, "{not json");
    expect(() => loadRegistration(p, "claude-memory", undefined, {})).toThrow(/not JSON/);
    expect(existsSync(p)).toBe(true);
  });
  it("store expectations per mode", () => {
    expect(checkUnlabelledStore({ success: true }, "off")).toBeNull();
    expect(checkUnlabelledStore({ success: true, polarity: "constraint", polarity_source: "regex" }, "off")).toBe("labelled_in_off_mode");
    expect(checkUnlabelledStore({ success: true, polarity_source: "ollama" }, "off")).toBe("labelled_in_off_mode");
    expect(checkUnlabelledStore({ success: true, polarity: "constraint", polarity_source: "ollama" }, "ollama")).toBeNull();
    expect(checkUnlabelledStore({ success: true, polarity: "constraint", polarity_source: "regex" }, "ollama")).toBe("not_ollama_constraint");
    expect(checkUnlabelledStore({ success: true, polarity: "directive", polarity_source: "regex" }, "regex")).toBeNull();
    expect(checkUnlabelledStore({ success: false }, "off")).toBe("store_failed");
    expect(checkExplicitStore({ success: true, polarity: "constraint", polarity_source: "explicit" })).toBeNull();
    expect(checkExplicitStore({ success: true, polarity: "constraint", polarity_source: "regex" })).toBe("explicit_not_kept");
  });
  it("fmtEnum never echoes a non-enum value; percentile; parseToolJson ignores error text", () => {
    expect(fmtEnum({ polarity: "rm -rf /" }, "polarity", ["constraint"])).toBe("nonconforming");
    expect(fmtEnum({}, "polarity", ["constraint"])).toBe("absent");
    expect(fmtEnum({ polarity: null }, "polarity", ["constraint"])).toBe("null");
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([5, 1, 3, 2, 4], 95)).toBe(5);
    expect(parseToolJson({ isError: true, content: [{ type: "text", text: "{\"success\":true}" }] })).toBeNull();
    expect(parseToolJson({ content: [{ type: "text", text: "Error: x" }] })).toBeNull();
  });
});
