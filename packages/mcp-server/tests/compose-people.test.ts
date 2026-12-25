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
});
