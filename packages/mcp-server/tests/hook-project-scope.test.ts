// integrations/claude-code/hooks: load-project-memory.sh and prompt-memory-recall.sh.
//
// Both hooks recall memories through the governance bridge (POST /tools/call
// memory_recall, ASI06 P0 control C4) and must scope it to the current project; the
// prompt hook's episode and trajectory one-liners still search Qdrant and must send the
// filter memory_recall applies: payload.project is the current project or "global".
//
// Runs the real scripts against a fake Ollama + Qdrant + bridge on 127.0.0.1:<ephemeral>.
// The fake applies a `should` filter the way Qdrant does (a point matches when at least
// one clause matches; a point with no payload.project matches none), and answers
// memory_recall with the current project's and global memories, as the server does.

import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { AddressInfo } from "node:net";

const __dirname = dirname(fileURLToPath(import.meta.url));
const HOOKS = join(__dirname, "..", "..", "..", "integrations", "claude-code", "hooks");
const temps: string[] = [];
let server: Server | null = null;

afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = null;
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Search { collection: string; body: any; key: string }

function matches(payload: Record<string, unknown>, filter: any): boolean {
  if (!filter) return true;
  const should = Array.isArray(filter.should) ? filter.should : [];
  return should.some((c: any) => payload[c.key] !== undefined && payload[c.key] === c.match?.value);
}

/** Fake Ollama (/api/embeddings) and Qdrant (/collections/<name>/points/search). */
/** `health` is what the bridge answers to GET /governance/health; null: it has no such answer. */
async function fakeStack(mine: string, other: string, more: Record<string, unknown> = {}, health: unknown = { ok: true, team: false }) {
  const points: Record<string, Record<string, unknown>[]> = {
    claude_memories: [
      { type: "fact", content: "MINE-MEMORY", project: mine },
      { type: "fact", content: "GLOBAL-MEMORY", project: "global" },
      { type: "fact", content: "OTHER-MEMORY", project: other },
      { type: "fact", content: "UNSCOPED-MEMORY" },
    ],
    // One point each: the hook asks for limit 1, and must never be handed the other project's.
    episodes: [{ task: "OTHER-EPISODE", status: "done", project: other, ...more }],
    trajectories: [{ task_description: "OTHER-TRAJECTORY", execution_trace: ["step"], project: other, ...more }],
  };
  const searches: Search[] = [];
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const send = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      if (req.url === "/governance/health") return health === null ? send(500, { error: "no" }) : send(200, health);
      if (req.url === "/api/embeddings") return send(200, { embedding: [0.1, 0.2, 0.3] });
      if (req.url === "/tools/call" && req.method === "POST") {
        const call = JSON.parse(raw);
        searches.push({ collection: call.tool, body: call.args, key: String(req.headers["x-api-key"] ?? "") });
        const memories = points.claude_memories.filter((p) => matches(p, scopeOf(call.args.project)))
          .map((payload, i) => ({ id: String(i), use: "evidence", payload }));
        return send(200, { content: [{ type: "text", text: JSON.stringify({ success: true, memories }) }] });
      }
      const m = (req.url ?? "").match(/^\/collections\/([^/]+)\/points\/search$/);
      if (!m || req.method !== "POST") return send(404, {});
      let body: any;
      try { body = JSON.parse(raw); } catch { return send(400, { status: { error: "body is not JSON" } }); }
      searches.push({ collection: m[1], body, key: String(req.headers["api-key"] ?? "") });
      const result = (points[m[1]] ?? []).filter((p) => matches(p, body.filter)).map((payload, i) => ({ id: i, score: 0.9, payload }));
      send(200, { result, status: "ok" });
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  const { port } = server!.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, searches };
}

function runHook(script: string, url: string, input: unknown, extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bpm-hook-"));
  temps.push(dir);
  const key = randomBytes(16).toString("hex");
  writeFileSync(join(dir, "env"), `GOVERNANCE_API_KEY=${key}\nQDRANT_API_KEY=${key}\n`);
  // The hooks read /dev/stdin, which Linux cannot open when stdin is the socket pair
  // node gives a child, so the payload is redirected from a file.
  writeFileSync(join(dir, "input.json"), JSON.stringify(input));
  return new Promise<{ code: number; stdout: string; stderr: string; key: string }>((resolve) => {
    execFile("bash", ["-c", 'exec bash "$1" < "$2"', "bash", join(HOOKS, script), join(dir, "input.json")], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, BPM_ENV_FILE: join(dir, "env"), OLLAMA_URL: url, QDRANT_URL: url, BPM_GOVERNANCE_URL: url, ...extraEnv },
    }, (err, stdout, stderr) => resolve({ code: err ? ((err as any).code ?? 1) : 0, stdout, stderr, key }));
  });
}

function scopeOf(project: string) {
  return { should: [{ key: "project", match: { value: project } }, { key: "project", match: { value: "global" } }] };
}

function names() {
  const tag = randomBytes(4).toString("hex");
  return { mine: `mine-${tag}`, other: `other-${tag}` };
}

describe("load-project-memory.sh project scope", () => {
  it("loads the current project's and global memories, not another project's", async () => {
    const { mine, other } = names();
    const { url, searches } = await fakeStack(mine, other);
    const r = await runHook("load-project-memory.sh", url, { cwd: `/srv/work/${mine}` });
    expect(r.code, r.stderr).toBe(0);
    expect(searches.map((s) => s.collection)).toEqual(["memory_recall"]);
    expect(searches[0].key).toBe(r.key);
    expect(searches[0].body.project).toBe(mine);
    expect(r.stdout).toContain("MINE-MEMORY");
    expect(r.stdout).toContain("GLOBAL-MEMORY");
    expect(r.stdout).not.toContain("OTHER-MEMORY");
    expect(r.stdout).not.toContain("UNSCOPED-MEMORY");
  });

  it("uses CLAUDE_PROJECT over the directory name, as the MCP server does", async () => {
    const { mine, other } = names();
    const { url, searches } = await fakeStack(mine, other);
    const r = await runHook("load-project-memory.sh", url, { cwd: `/srv/work/${other}` }, { CLAUDE_PROJECT: mine });
    expect(r.code, r.stderr).toBe(0);
    expect(searches[0].body.project).toBe(mine);
    expect(r.stdout).toContain("MINE-MEMORY");
    expect(r.stdout).not.toContain("OTHER-MEMORY");
  });

  it("sends a directory name holding a quote and a backslash as data, not as JSON", async () => {
    const { other } = names();
    const mine = `we"ird\\${randomBytes(3).toString("hex")}`;
    const { url, searches } = await fakeStack(mine, other);
    const r = await runHook("load-project-memory.sh", url, { cwd: `/srv/work/${mine}` });
    expect(r.code, r.stderr).toBe(0);
    expect(searches).toHaveLength(1);
    expect(searches[0].body.project).toBe(mine);
    expect(r.stdout).toContain("MINE-MEMORY");
    expect(r.stdout).not.toContain("OTHER-MEMORY");
  });
});

describe("prompt-memory-recall.sh project scope", () => {
  it("scopes the memory, episode and trajectory searches to the current project and global", async () => {
    const { mine, other } = names();
    const { url, searches } = await fakeStack(mine, other);
    const r = await runHook("prompt-memory-recall.sh", url, { cwd: `/srv/work/${mine}`, message: { content: "how is the stack deployed" } });
    expect(r.code, r.stderr).toBe(0);
    expect(searches.map((s) => s.collection).sort()).toEqual(["episodes", "memory_recall", "trajectories"]);
    for (const s of searches) {
      if (s.collection === "memory_recall") expect(s.body.project).toBe(mine);
      else expect(s.body.filter, s.collection).toEqual(scopeOf(mine));
    }
    const context: string = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    expect(context).toContain("MINE-MEMORY");
    expect(context).toContain("GLOBAL-MEMORY");
    expect(context).not.toContain("OTHER-MEMORY");
    expect(context).not.toContain("UNSCOPED-MEMORY");
    expect(context).not.toContain("OTHER-EPISODE");
    expect(context).not.toContain("OTHER-TRAJECTORY");
  });

  it("still surfaces an episode and a trajectory of the current project", async () => {
    const { mine, other } = names();
    // The fake's episode and trajectory belong to `other`; run the hook from that project.
    const { url } = await fakeStack(mine, other);
    const r = await runHook("prompt-memory-recall.sh", url, { cwd: `/srv/work/${other}`, message: { content: "how is the stack deployed" } });
    expect(r.code, r.stderr).toBe(0);
    const context: string = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    expect(context).toContain("OTHER-EPISODE");
    expect(context).toContain("OTHER-TRAJECTORY");
    expect(context).toContain("OTHER-MEMORY");
    expect(context).not.toContain("MINE-MEMORY");
  });

  // Team mode (docs/TEAM-MEMORY.md): a direct read does not pass the server's rule about whose memory it is.
  it.each([[{ BPM_PERSON: "bob" }], [{ BPM_TEAM: "on" }], [{ BPM_TEAM: "misspelt" }]])("reads nothing from Qdrant itself with %j", async (env) => {
    const { mine, other } = names();
    const { url, searches } = await fakeStack(mine, other);
    const r = await runHook("prompt-memory-recall.sh", url, { cwd: `/srv/work/${other}`, message: { content: "how is the stack deployed" } }, env);
    expect(r.code, r.stderr).toBe(0);
    expect(searches.map((s) => s.collection)).toEqual(["memory_recall"]);
    expect(JSON.parse(r.stdout).hookSpecificOutput.additionalContext).toContain("OTHER-MEMORY");
  });

  // A person may be named only in the server's access policy, which the hook does not read: the server says so.
  it.each([["is in team mode", { ok: true, team: true }], ["does not say", { ok: true }], ["does not answer", null]])("reads nothing from Qdrant itself when the server %s", async (_name, health) => {
    const { mine, other } = names();
    const { url, searches } = await fakeStack(mine, other, {}, health);
    const r = await runHook("prompt-memory-recall.sh", url, { cwd: `/srv/work/${other}`, message: { content: "how is the stack deployed" } });
    expect(r.code, r.stderr).toBe(0);
    expect(searches.map((s) => s.collection)).toEqual(["memory_recall"]);
    expect(JSON.parse(r.stdout).hookSpecificOutput.additionalContext).toContain("OTHER-MEMORY");
  });

  it("does not show an episode or a trajectory that has an owner, where team mode is not set for the hook", async () => {
    const { mine, other } = names();
    const { url } = await fakeStack(mine, other, { owner: "alice", visibility: "private" });
    const r = await runHook("prompt-memory-recall.sh", url, { cwd: `/srv/work/${other}`, message: { content: "how is the stack deployed" } });
    expect(r.code, r.stderr).toBe(0);
    const context: string = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    expect(context).toContain("OTHER-MEMORY");
    expect(context).not.toContain("OTHER-EPISODE");
    expect(context).not.toContain("OTHER-TRAJECTORY");
  });
});

// Which env file the hooks read when BPM_ENV_FILE is unset: the .env install.sh writes at
// the checkout root (they once defaulted to ~/.bulletproof-memory/.env, which install.sh
// never writes, so a standalone install recalled nothing until the user exported a path).
describe("hooks: default env file", () => {
  /** A copy of the hook at <root>/integrations/claude-code/hooks/, the repo layout. */
  function layout(script: string) {
    const root = mkdtempSync(join(tmpdir(), "bpm-hook-root-"));
    temps.push(root);
    const dir = join(root, "integrations", "claude-code", "hooks");
    mkdirSync(dir, { recursive: true });
    copyFileSync(join(HOOKS, script), join(dir, script));
    const home = join(root, "home");
    mkdirSync(home);
    writeFileSync(join(root, "input.json"), JSON.stringify({ cwd: "/srv/work/p" }));
    return { root, home, hook: join(dir, script) };
  }
  function run(hook: string, root: string, home: string, url: string) {
    return new Promise<{ code: number; stderr: string }>((resolve) => {
      execFile("bash", ["-c", 'exec bash "$1" < "$2"', "bash", hook, join(root, "input.json")], {
        cwd: root,
        env: { PATH: process.env.PATH, HOME: home, OLLAMA_URL: url, QDRANT_URL: url, BPM_GOVERNANCE_URL: url },
      }, (err, _stdout, stderr) => resolve({ code: err ? ((err as any).code ?? 1) : 0, stderr }));
    });
  }

  it("reads the checkout's .env when BPM_ENV_FILE is unset", async () => {
    const { url, searches } = await fakeStack("p", "q");
    const { root, home, hook } = layout("load-project-memory.sh");
    const key = randomBytes(16).toString("hex");
    writeFileSync(join(root, ".env"), `GOVERNANCE_API_KEY=${key}\n`);
    mkdirSync(join(home, ".bulletproof-memory"));
    writeFileSync(join(home, ".bulletproof-memory", ".env"), "GOVERNANCE_API_KEY=not-this-one\n");
    const r = await run(hook, root, home, url);
    expect(r.code, r.stderr).toBe(0);
    expect(searches.map((s) => s.key)).toEqual([key]);
  });

  it("falls back to ~/.bulletproof-memory/.env when the checkout has no .env", async () => {
    const { url, searches } = await fakeStack("p", "q");
    const { root, home, hook } = layout("load-project-memory.sh");
    const key = randomBytes(16).toString("hex");
    mkdirSync(join(home, ".bulletproof-memory"));
    writeFileSync(join(home, ".bulletproof-memory", ".env"), `GOVERNANCE_API_KEY=${key}\n`);
    const r = await run(hook, root, home, url);
    expect(r.code, r.stderr).toBe(0);
    expect(searches.map((s) => s.key)).toEqual([key]);
  });
});
