// workflows/import-workflows.sh imports into this stack's n8n and no other.
//
// 1.1.19 known issue: when `docker compose ps -q n8n` failed and N8N_CONTAINER was not
// set, the script fell back to a container literally named `n8n`, which on a host with
// another n8n is somebody else's instance: the workflows were imported and activated
// there. The project-id lookup had the same fallback to a container named `postgres`.
//
// A fake `docker` (a script named by DOCKER) records every call and answers
// `compose ps -q <service>` as the case says. Expected: with no container from compose and
// none named by the operator the script stops before any `exec`; a container is only
// ever the one compose printed or the one N8N_CONTAINER names.

import { describe, it, expect, afterEach } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const run = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(__dirname, "..", "..", "..", "workflows", "import-workflows.sh");

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Compose = "fails" | "prints nothing" | "prints ids";

/** Run the script with a fake docker; returns its exit code, output and docker's calls. */
async function importWith(compose: Compose, env: Record<string, string> = {}): Promise<{ code: number; out: string; calls: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), "bpm-import-"));
  temps.push(dir);
  const log = join(dir, "calls.log");
  const docker = join(dir, "docker");
  writeFileSync(docker, [
    "#!/usr/bin/env bash",
    `printf '%s\\n' "$*" >> "${log}"`,
    'if [ "$1" = compose ]; then',
    `  case "${compose}" in`,
    '    fails) echo "no configuration file provided: not found" >&2; exit 1 ;;',
    '    "prints nothing") exit 0 ;;',
    '    *) [ "$4" = n8n ] && echo n8n-id-of-this-stack || echo pg-id-of-this-stack; exit 0 ;;',
    "  esac",
    "fi",
    'case "$*" in',
    '  *"psql "*) echo project-1 ;;',
    '  *"list:workflow"*) echo "count 33" ;;',
    "esac",
    "exit 0",
    "",
  ].join("\n"));
  chmodSync(docker, 0o755);
  const childEnv: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, DOCKER: docker, ...env };
  let code = 0;
  let out = "";
  try {
    const r = await run("bash", [SCRIPT], { cwd: dir, env: childEnv });
    out = r.stdout + r.stderr;
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    code = typeof err.code === "number" ? err.code : 1;
    out = (err.stdout ?? "") + (err.stderr ?? "");
  }
  const calls = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l !== "") : [];
  return { code, out, calls };
}

const execCalls = (calls: string[]) => calls.filter((c) => c.startsWith("exec "));
const execTargets = (calls: string[]) => [...new Set(execCalls(calls).map((c) => c.split(" ")[1]))];

describe("workflows/import-workflows.sh picks only this stack's containers", () => {
  it.each(["fails", "prints nothing"] as const)(
    "compose %s and N8N_CONTAINER is not set: it stops before any exec", async (compose) => {
      const r = await importWith(compose);
      expect(r.code).toBe(1);
      expect(execCalls(r.calls)).toEqual([]);
      expect(r.out).toContain("n8n container not found");
      expect(r.out).toContain("N8N_CONTAINER");
    });

  it("compose prints the ids: every exec goes to those ids", async () => {
    const r = await importWith("prints ids");
    expect(r.code).toBe(0);
    expect(execTargets(r.calls).sort()).toEqual(["n8n-id-of-this-stack", "pg-id-of-this-stack"]);
    expect(r.calls.some((c) => c.includes("--projectId=project-1"))).toBe(true);
    expect(r.out).toContain("Workflows present in n8n: 33");
  });

  it("N8N_CONTAINER names the container and compose fails: it imports there and asks no container called postgres", async () => {
    const r = await importWith("fails", { N8N_CONTAINER: "the-operators-n8n" });
    expect(r.code).toBe(0);
    expect(execTargets(r.calls)).toEqual(["the-operators-n8n"]);
    expect(r.out).toContain("No project id discovered");
  });

  it("N8N_PROJECT_ID is given: the database is not asked at all", async () => {
    const r = await importWith("prints ids", { N8N_PROJECT_ID: "project-9" });
    expect(r.code).toBe(0);
    expect(execTargets(r.calls)).toEqual(["n8n-id-of-this-stack"]);
    expect(r.calls.some((c) => c.includes("--projectId=project-9"))).toBe(true);
  });
});
