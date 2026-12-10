import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// docker-compose.sessions.yml: the opt-in overlay that gives the past-session tools the
// Claude Code session folder. The contract the docs promise, checked on the file itself.
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const overlay = readFileSync(join(root, "docker-compose.sessions.yml"), "utf8");
const base = readFileSync(join(root, "docker-compose.yml"), "utf8");
const body = overlay.split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");

describe("docker-compose.sessions.yml", () => {
  it("points SESSIONS_JSONL_DIR at the mount target", () => {
    expect(body).toMatch(/^\s+SESSIONS_JSONL_DIR: \/sessions$/m);
    expect(body).toMatch(/^\s+target: \/sessions$/m);
  });

  it("mounts the folder read-only, as a bind of SESSIONS_HOST_DIR with no default", () => {
    expect(body).toMatch(/^\s+read_only: true$/m);
    expect(body).toMatch(/^\s+- type: bind$/m);
    // `:?` makes compose refuse to start without the variable; a `:-` default would mount
    // some folder the operator never named.
    expect(body).toMatch(/source: \$\{SESSIONS_HOST_DIR:\?[^}]+\}/);
    expect(body).not.toMatch(/SESSIONS_HOST_DIR:-/);
  });

  it("touches only the mcp-server service", () => {
    const services = [...body.matchAll(/^ {2}([a-z0-9-]+):$/gm)].map((m) => m[1]);
    expect(services).toEqual(["mcp-server"]);
  });

  it("is opt-in: the base stack mounts no session folder", () => {
    expect(base).not.toMatch(/SESSIONS_JSONL_DIR|\/sessions/);
  });
});

// The same contract on compose's own merge of the two files, where Docker is available
// (skipped otherwise). Catches what text checks cannot: a key under the wrong parent, a
// mount that is not the one the variable names.
function composeAvailable(): boolean {
  try { execFileSync("docker", ["compose", "version"], { stdio: "ignore" }); return true; } catch { return false; }
}
const DUMMY = Object.fromEntries(
  ["QDRANT_API_KEY", "MEMPG_PASSWORD", "N8N_ENCRYPTION_KEY", "WEBHOOK_API_KEY", "GOVERNANCE_API_KEY", "SESSION_SECRET"]
    .map((k) => [k, "dummy-for-config"]),
);
function config(extra: Record<string, string>): { ok: boolean; out: string } {
  try {
    const out = execFileSync("docker", ["compose", "-f", "docker-compose.yml", "-f", "docker-compose.sessions.yml", "config", "--format", "json", "mcp-server"],
      { cwd: root, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...DUMMY, ...extra }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, out };
  } catch (e: any) {
    return { ok: false, out: String(e.stderr ?? e.message) };
  }
}

describe.skipIf(!composeAvailable())("docker-compose.sessions.yml, merged by docker compose", () => {
  it("mcp-server gets exactly one read-only bind of SESSIONS_HOST_DIR at /sessions, and the setting", () => {
    const r = config({ SESSIONS_HOST_DIR: here });
    expect(r.ok).toBe(true);
    const svc = JSON.parse(r.out).services["mcp-server"];
    expect(svc.environment.SESSIONS_JSONL_DIR).toBe("/sessions");
    const mounts = (svc.volumes ?? []).filter((v: any) => v.target === "/sessions");
    expect(mounts).toEqual([expect.objectContaining({ type: "bind", source: here, target: "/sessions", read_only: true })]);
  });

  it("refuses to render without SESSIONS_HOST_DIR", () => {
    const r = config({});
    expect(r.ok).toBe(false);
    expect(r.out).toMatch(/SESSIONS_HOST_DIR is empty/);
  });
});
