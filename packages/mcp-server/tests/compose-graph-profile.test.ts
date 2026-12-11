import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// docker-compose.yml: Memgraph is opt-in (profile "graph"). A plain `docker compose up -d`
// does not start it, the dashboard does not probe it unless told to, and its volume stays
// declared so an upgrade loses no graph data.
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const base = readFileSync(join(root, "docker-compose.yml"), "utf8");
const body = base.split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");

/** The lines of one top-level service block (two-space key), comments dropped. */
function service(name: string): string {
  const m = body.match(new RegExp(`^ {2}${name}:\\n((?: {4}.*\\n|\\s*\\n)*)`, "m"));
  return m ? m[1]! : "";
}

describe("docker-compose.yml: Memgraph opt-in, read as text", () => {
  it("puts memgraph in the graph profile", () => {
    expect(service("memgraph")).toMatch(/^ {4}profiles: \["graph"\]$/m);
  });

  it("gives no other service a profile, so everything else starts by default", () => {
    const profiled = [...body.matchAll(/^ {2}([a-z0-9-]+):\n(?:(?: {4}.*|\s*)\n)*? {4}profiles:/gm)].map((m) => m[1]);
    expect(profiled).toEqual(["memgraph"]);
  });

  it("defaults the dashboard's Memgraph probe to off", () => {
    expect(service("dashboard")).toMatch(/^ {6}MEMGRAPH_PROBE_ENABLED: \$\{MEMGRAPH_PROBE_ENABLED:-false\}$/m);
  });

  it("keeps the memgraph_data volume", () => {
    expect(body).toMatch(/^volumes:\n(?: {2}\w+:\n)*? {2}memgraph_data:$/m);
  });

  it("no default service depends on memgraph", () => {
    expect(body).not.toMatch(/depends_on:(?:\n {6,}.*)*\n {6}memgraph:/);
  });
});

// The same contract from compose itself, where Docker is available (skipped otherwise;
// CI's graph-integration job runs on a Docker host and fails if this is skipped).
function composeAvailable(): boolean {
  try { execFileSync("docker", ["compose", "version"], { stdio: "ignore" }); return true; } catch { return false; }
}
const DUMMY = Object.fromEntries(
  ["QDRANT_API_KEY", "MEMPG_PASSWORD", "N8N_ENCRYPTION_KEY", "WEBHOOK_API_KEY", "GOVERNANCE_API_KEY", "SESSION_SECRET"]
    .map((k) => [k, "dummy-for-config"]),
);
function compose(args: string[]): string {
  return execFileSync("docker", ["compose", "-f", "docker-compose.yml", ...args],
    { cwd: root, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...DUMMY }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

describe.skipIf(!composeAvailable())("docker-compose.yml, as docker compose resolves it", () => {
  const services = (out: string) => out.split("\n").map((s) => s.trim()).filter(Boolean).sort();

  it("leaves memgraph out without --profile graph", () => {
    const s = services(compose(["config", "--services"]));
    expect(s).not.toContain("memgraph");
    expect(s).toEqual(["dashboard", "mcp-server", "n8n", "ollama", "postgres", "qdrant"]);
  });

  it("includes memgraph with --profile graph", () => {
    const s = services(compose(["--profile", "graph", "config", "--services"]));
    expect(s).toEqual(["dashboard", "mcp-server", "memgraph", "n8n", "ollama", "postgres", "qdrant"]);
  });

  it("resolves the dashboard probe to false by default and honours an override", () => {
    const dflt = JSON.parse(compose(["config", "--format", "json", "dashboard"]));
    expect(dflt.services.dashboard.environment.MEMGRAPH_PROBE_ENABLED).toBe("false");
    const on = JSON.parse(execFileSync("docker", ["compose", "-f", "docker-compose.yml", "config", "--format", "json", "dashboard"],
      { cwd: root, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...DUMMY, MEMGRAPH_PROBE_ENABLED: "true" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
    expect(on.services.dashboard.environment.MEMGRAPH_PROBE_ENABLED).toBe("true");
  });
});
