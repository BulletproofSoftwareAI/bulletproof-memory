import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

// docker-compose.yml: the access policy and the people's keys, as compose itself renders them
// (`docker compose config` starts nothing). Skipped where there is no docker compose.
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const dir = mkdtempSync(join(tmpdir(), "bpm-people-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const available = (() => { try { execFileSync("docker", ["compose", "version"], { stdio: "ignore" }); return true; } catch { return false; } })();
const DUMMY = Object.fromEntries(
  ["QDRANT_API_KEY", "MEMPG_PASSWORD", "N8N_ENCRYPTION_KEY", "WEBHOOK_API_KEY", "GOVERNANCE_API_KEY", "SESSION_SECRET"].map((k) => [k, "dummy-for-config"]),
);
function services(extra: Record<string, string>): Record<string, any> {
  const out = execFileSync("docker", ["compose", "--env-file", "/dev/null", "-f", "docker-compose.yml", "config", "--format", "json"],
    { cwd: root, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...DUMMY, ...extra }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return JSON.parse(out).services;
}
const TARGET = "/etc/bulletproof/access-policy.json";

describe.skipIf(!available)("the people's settings in docker-compose.yml", () => {
  it("one person: no policy is named and nothing of the machine is mounted", () => {
    const server = services({})["mcp-server"];
    expect(server.environment.BPM_ACCESS_POLICY).toBe("");
    expect(server.volumes).toEqual([expect.objectContaining({ type: "bind", source: "/dev/null", target: TARGET, read_only: true })]);
  });

  it("the access default: what is set reaches the server, and unset stays unset, so that the server can say so", () => {
    expect(services({})["mcp-server"].environment.BPM_ACCESS_DEFAULT).toBe("");
    for (const v of ["admin", "agent"]) expect(services({ BPM_ACCESS_DEFAULT: v })["mcp-server"].environment.BPM_ACCESS_DEFAULT).toBe(v);
  });

  it("a team: the policy is mounted read-only and only mcp-server gets the keys", () => {
    const policy = join(dir, "access-policy.json"), keys = join(dir, "people.txt");
    writeFileSync(policy, "{}");
    writeFileSync(keys, "BPM_KEY_ALEX=made-up-value-for-this-test\nGOVERNANCE_API_KEY=not-this-one\n");
    const all = services({ BPM_ACCESS_POLICY_FILE: policy, BPM_PEOPLE_KEYS_FILE: keys });
    const server = all["mcp-server"];
    expect(server.environment.BPM_ACCESS_POLICY).toBe(TARGET);
    expect(server.volumes).toEqual([expect.objectContaining({ type: "bind", source: policy, target: TARGET, read_only: true })]);
    expect(server.environment.BPM_KEY_ALEX).toBe("made-up-value-for-this-test");
    expect(server.environment.GOVERNANCE_API_KEY).toBe("dummy-for-config");
    const others = Object.entries(all).filter(([name]) => name !== "mcp-server");
    expect(others.length).toBeGreaterThan(3);
    for (const [, service] of others) expect(JSON.stringify(service)).not.toContain("made-up-value-for-this-test");
  });

  it("the workflows' key: only the server and n8n get it, only from its own setting, and never the dashboard", () => {
    const KEY = "made-up-workflow-key-for-this-test", HISTORY = ["EXECUTIONS_DATA_SAVE_ON_SUCCESS", "EXECUTIONS_DATA_SAVE_ON_ERROR", "EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS", "EXECUTIONS_DATA_PRUNE_HARD_DELETE_INTERVAL"];
    const team = services({ BPM_TEAM: "on", BPM_WORKFLOW_KEY: KEY, [HISTORY[0]!]: "none", [HISTORY[1]!]: "none", [HISTORY[2]!]: "false", [HISTORY[3]!]: "1" });
    expect(Object.keys(team).filter((name) => JSON.stringify(team[name]).includes(KEY)).sort()).toEqual(["mcp-server", "n8n"]);
    expect(Object.keys(team).filter((name) => "BPM_WORKFLOW_KEY" in (team[name].environment ?? {})).sort()).toEqual(["mcp-server", "n8n"]);
    expect(HISTORY.map((n) => team.n8n.environment[n])).toEqual(["none", "none", "false", "1"]);
    // The people's keys file cannot give it: the server's own line wins, also when it is empty.
    const policy = join(dir, "policy-2.json"), keys = join(dir, "people-2.txt");
    writeFileSync(policy, "{}");
    writeFileSync(keys, `BPM_WORKFLOW_KEY=${KEY}\n`);
    const files = services({ BPM_ACCESS_POLICY_FILE: policy, BPM_PEOPLE_KEYS_FILE: keys });
    expect(files["mcp-server"].environment.BPM_WORKFLOW_KEY).toBe("");
    expect(JSON.stringify(files)).not.toContain(KEY);
    // One person: no key, and n8n's own defaults (an empty text would not be read as the default).
    const one = services({}).n8n.environment;
    expect([one.BPM_WORKFLOW_KEY, ...HISTORY.map((n) => one[n]), one.N8N_RUNNERS_TASK_TIMEOUT]).toEqual(["", "all", "all", "true", "15", "300"]);
  });
});
