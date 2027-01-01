// integrations/claude-code/mcp-stdio.sh: the no-build way to connect Claude Code. It runs
// the server inside the stack's mcp-server container with `docker compose exec`, so it must
// name this checkout's compose file by absolute path (Claude Code starts it from the user's
// project directory) and pass that directory as CLAUDE_PROJECT (inside the container the
// server's own working directory is always /app, which would put every memory in "app").
//
// Runs the real script with DOCKER pointing at a fake that prints its arguments.

import { describe, it, expect, afterEach } from "vitest";
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(__dirname, "..", "..", "..", "integrations", "claude-code", "mcp-stdio.sh");
const REPO = realpathSync(join(__dirname, "..", "..", ".."));
const temps: string[] = [];

afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function launch(cwd: string, extraEnv: Record<string, string> = {}) {
  const bin = mkdtempSync(join(tmpdir(), "bpm-fake-docker-"));
  temps.push(bin);
  const fake = join(bin, "docker");
  writeFileSync(fake, '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a"; done\n');
  chmodSync(fake, 0o755);
  return new Promise<{ code: number; args: string[]; stderr: string }>((resolve) => {
    execFile("sh", [SCRIPT], { cwd, env: { PATH: process.env.PATH, PWD: cwd, DOCKER: fake, ...extraEnv } },
      (err, stdout, stderr) => resolve({ code: err ? ((err as any).code ?? 1) : 0, args: stdout.split("\n").filter(Boolean), stderr }));
  });
}

describe("integrations/claude-code/mcp-stdio.sh", () => {
  it("execs the server in the running container, from any directory, scoped to that directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "bpm-proj-"));
    temps.push(root);
    const project = join(root, "my-project");
    mkdirSync(project);
    const r = await launch(project);
    expect(r.code, r.stderr).toBe(0);
    expect(r.args).toEqual([
      "compose", "-f", join(REPO, "docker-compose.yml"), "exec", "-T",
      "-e", "CLAUDE_PROJECT=my-project", "mcp-server", "node", "dist/index.js",
    ]);
  });

  it("keeps an explicit CLAUDE_PROJECT", async () => {
    const root = mkdtempSync(join(tmpdir(), "bpm-proj-"));
    temps.push(root);
    const r = await launch(root, { CLAUDE_PROJECT: "chosen" });
    expect(r.code, r.stderr).toBe(0);
    expect(r.args).toContain("CLAUDE_PROJECT=chosen");
  });

  it("passes the person of the client on: without it the server would write as the container's person", async () => {
    const r = await launch("/", { BPM_PERSON: "alice" });
    expect(r.code, r.stderr).toBe(0);
    expect(r.args.slice(r.args.indexOf("-T") + 1)).toEqual(["-e", "CLAUDE_PROJECT=", "-e", "PWD=/", "-e", "BPM_PERSON=alice", "mcp-server", "node", "dist/index.js"]);
  });

  it("names no project from the filesystem root, so the server chooses (and not the container's /app)", async () => {
    const r = await launch("/");
    expect(r.code, r.stderr).toBe(0);
    expect(r.args.slice(r.args.indexOf("-T") + 1)).toEqual(["-e", "CLAUDE_PROJECT=", "-e", "PWD=/", "mcp-server", "node", "dist/index.js"]);
  });

  it("passes an explicit CLAUDE_PROJECT=global on as it is", async () => {
    const r = await launch("/", { CLAUDE_PROJECT: "global" });
    expect(r.code, r.stderr).toBe(0);
    expect(r.args.slice(r.args.indexOf("-T") + 1)).toEqual(["-e", "CLAUDE_PROJECT=global", "mcp-server", "node", "dist/index.js"]);
  });
});
