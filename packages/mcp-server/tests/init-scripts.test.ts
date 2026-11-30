// init/backup-qdrant.sh and init/init-governance.sh.
//
// backup: snapshots every collection the server lists, and exits non-zero when one
// fails (it once backed up a fixed pair, one of which does not exist, and always
// reported "Backup complete"). Runs against a fake Qdrant on 127.0.0.1:<ephemeral>.
//
// governance: writes the Ed25519 keypair where the MCP server reads it
// (packages/mcp-server/keys), not a claude-memory-mcp/ directory nothing reads.

import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { AddressInfo } from "node:net";
import { proofConfigFromEnv } from "../src/proof-config.js";

const run = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, "..", "..", "..");
const temps: string[] = [];
let server: Server | null = null;

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = null;
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Fake Qdrant: lists `names`; snapshots fail for collections in `broken`. */
async function fakeQdrant(names: string[], broken: string[] = []) {
  const seen: string[] = [];
  server = createServer((req, res) => {
    const url = req.url ?? "";
    seen.push(`${req.method} ${url} key=${req.headers["api-key"] ?? ""}`);
    const send = (code: number, body: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.method === "GET" && url === "/collections") return send(200, { result: { collections: names.map((name) => ({ name })) }, status: "ok" });
    const m = url.match(/^\/collections\/([^/]+)\/snapshots(?:\/(.+))?$/);
    if (m && broken.includes(m[1])) return send(500, { status: { error: "boom" } });
    if (m && req.method === "POST") return send(200, { result: { name: `${m[1]}-snap.snapshot` }, status: "ok" });
    if (m && req.method === "GET") { res.writeHead(200); return res.end(`SNAPSHOT:${m[1]}`); }
    send(404, {});
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  const { port } = server!.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, seen };
}

async function backup(url: string, dir: string) {
  return run("bash", [join(REPO, "init", "backup-qdrant.sh")], {
    env: { PATH: process.env.PATH, HOME: dir, QDRANT_URL: url, QDRANT_API_KEY: "test-placeholder", BACKUP_DIR: join(dir, "out"), BPM_ENV_FILE: join(dir, "none") },
  }).then((r) => ({ code: 0, ...r }), (e) => ({ code: e.code as number, stdout: e.stdout as string, stderr: e.stderr as string }));
}

describe("init/backup-qdrant.sh", () => {
  it("snapshots every listed collection", async () => {
    const names = ["claude_memories", "short_term_memory", "memories_hot", "memories_warm", "memories_cold", "episodes"];
    const { url, seen } = await fakeQdrant(names);
    const dir = tmp("bpm-backup-");
    const r = await backup(url, dir);
    expect(r.code, r.stderr).toBe(0);
    const files = readdirSync(join(dir, "out")).sort();
    expect(files.map((f) => f.replace(/-\d{4}-\d{2}-\d{2}\.snapshot$/, "")).sort()).toEqual([...names].sort());
    expect(readFileSync(join(dir, "out", files[0]), "utf8")).toMatch(/^SNAPSHOT:/);
    expect(seen.every((s) => s.endsWith("key=test-placeholder"))).toBe(true);
  });

  it("exits non-zero when a snapshot fails, and does not claim completion", async () => {
    const { url } = await fakeQdrant(["claude_memories", "episodes"], ["episodes"]);
    const dir = tmp("bpm-backup-");
    const r = await backup(url, dir);
    expect(r.code).not.toBe(0);
    expect(r.stdout).not.toMatch(/Backup complete/);
    expect(readdirSync(join(dir, "out")).length).toBe(1);
  });

  it("exits non-zero when the collection list cannot be read", async () => {
    const dir = tmp("bpm-backup-");
    const r = await backup("http://127.0.0.1:9", dir);
    expect(r.code).not.toBe(0);
  });
});

describe("init/backup-qdrant.sh default env file", () => {
  it("reads QDRANT_API_KEY from the checkout's .env (where install.sh writes it) when nothing else is set", async () => {
    const { url, seen } = await fakeQdrant(["claude_memories"]);
    // Same layout as the repo: <root>/init/backup-qdrant.sh, <root>/.env.
    const root = tmp("bpm-backup-root-");
    mkdirSync(join(root, "init"));
    copyFileSync(join(REPO, "init", "backup-qdrant.sh"), join(root, "init", "backup-qdrant.sh"));
    writeFileSync(join(root, ".env"), "QDRANT_API_KEY=from-checkout-env\n");
    const r = await run("bash", [join(root, "init", "backup-qdrant.sh")], {
      env: { PATH: process.env.PATH, HOME: root, QDRANT_URL: url, BACKUP_DIR: join(root, "out") },
    });
    expect(r.stdout).toMatch(/Backup complete/);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.endsWith("key=from-checkout-env"))).toBe(true);
  });
});

describe("init/init-governance.sh", () => {
  it("writes the keypair into packages/mcp-server/keys, where src/index.ts reads it", async () => {
    // Same layout as the repo: <root>/init/init-governance.sh, <root>/packages/mcp-server/.
    const root = tmp("bpm-gov-");
    mkdirSync(join(root, "init"));
    mkdirSync(join(root, "packages", "mcp-server"), { recursive: true });
    copyFileSync(join(REPO, "init", "init-governance.sh"), join(root, "init", "init-governance.sh"));
    const r = await run("bash", [join(root, "init", "init-governance.sh")], { env: { PATH: process.env.PATH } });
    expect(r.stdout).toMatch(/Init complete/);
    const keys = join(root, "packages", "mcp-server", "keys");
    expect(readdirSync(keys).sort()).toEqual(["ed25519-private.pem", "ed25519-public.pem"]);
    expect(existsSync(join(root, "claude-memory-mcp"))).toBe(false);

    // The default paths now come from src/proof-config.ts (PROOF_STATE_DIR unset), given
    // the package directory by index.ts.
    const src = readFileSync(join(__dirname, "..", "src", "index.ts"), "utf8");
    expect(src).toMatch(/proofConfigFromEnv\(process\.env, join\(__dirname, "\.\."\)\)/);
    const pkgDir = join(__dirname, "..");
    const cfg = proofConfigFromEnv({}, pkgDir);
    expect(cfg.privateKeyPath).toBe(join(pkgDir, "keys", "ed25519-private.pem"));
    expect(cfg.publicKeyPath).toBe(join(pkgDir, "keys", "ed25519-public.pem"));
  });
});
