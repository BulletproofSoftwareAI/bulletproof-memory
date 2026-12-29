// init/backup.sh with a fake docker and a fake Qdrant: what it calls complete, and what not. The real
// databases and the restore are in private-memory.test.ts (BPM_STACK_TEST=1).
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "init", "backup.sh");
const DUMP = "CREATE TABLE t ();\n--\n-- PostgreSQL database dump complete\n--\n";
let dir: string, http: Server, snapshot: string, port: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "backup-script-")); snapshot = "SNAPSHOT";
  http = createServer((req, res) => {
    if (req.headers["api-key"] !== "made-up") { res.writeHead(401); res.end(); return; }
    if (req.url === "/collections") res.end('{"result":{"collections":[{"name":"claude_memories"}]},"status":"ok"}');
    else if (req.method === "POST") res.end('{"result":{"name":"s1.snapshot"},"status":"ok"}');
    else res.end(snapshot);
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  port = `127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterEach(async () => { http.closeAllConnections(); await new Promise<void>((r) => http.close(() => r())); rmSync(dir, { recursive: true, force: true }); });

/** The script, with a docker that knows the published port of Qdrant and prints this dump. */
function run(o: { dump?: string; dumpExit?: number; portExit?: number; key?: string; args?: string[] } = {}): Promise<{ code: number | null; out: string; made: string[] }> {
  writeFileSync(join(dir, "dump"), o.dump ?? DUMP);
  writeFileSync(join(dir, "docker"), `#!/bin/sh\ncase "$*" in *" port qdrant 6333") echo ${port}; exit ${o.portExit ?? 0} ;; *pg_dump*) cat "${join(dir, "dump")}"; exit ${o.dumpExit ?? 0} ;; esac\nexit 9\n`, { mode: 0o755 });
  return new Promise((resolve) => {
    const child = spawn("bash", [script, ...(o.args ?? [join(dir, "to")])], { env: { PATH: process.env.PATH, HOME: dir, DOCKER: join(dir, "docker"), QDRANT_API_KEY: o.key ?? "made-up", BPM_ENV_FILE: "/dev/null" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    for (const s of [child.stdout, child.stderr]) s.on("data", (d) => { out += String(d); });
    child.on("close", (code) => { let made: string[] = []; try { made = readdirSync(join(dir, "to")); } catch { /* nothing was made */ } resolve({ code, out, made }); });
  });
}

describe("init/backup.sh", () => {
  it("puts both databases into one new folder that only its owner can read", async () => {
    const r = await run();
    expect(r.code, r.out).toBe(0);
    expect(r.made).toEqual([expect.stringMatching(/^\d{4}-\d{2}-\d{2}-\d{6}$/)]);
    const at = join(dir, "to", r.made[0]!), [file] = readdirSync(join(at, "qdrant"));
    expect(file).toMatch(/^claude_memories-\d{4}-\d{2}-\d{2}\.snapshot$/);
    expect(readFileSync(join(at, "qdrant", file!), "utf8")).toBe("SNAPSHOT");
    expect(gunzipSync(readFileSync(join(at, "postgres.sql.gz"))).toString()).toBe(DUMP);
    expect(statSync(at).mode & 0o077).toBe(0);
    expect(statSync(join(at, "postgres.sql.gz")).mode & 0o077).toBe(0);
    expect(r.out).toContain(`Backup complete: ${at}`);
  });

  it.each<[string, Parameters<typeof run>[0] & { snapshot?: string }, RegExp]>([
    ["Qdrant refuses the key", { key: "wrong" }, /Qdrant was not backed up/],
    ["an empty snapshot", { snapshot: "" }, /an empty snapshot/],
    ["the stack does not run", { portExit: 1 }, /Qdrant is not running/],
    ["pg_dump fails", { dumpExit: 1 }, /Postgres was not backed up/],
    ["a dump that is cut off", { dump: "CREATE TABLE t ();\n" }, /cut off/],
  ])("%s: it is not called a backup", async (_name, o, why) => {
    if (o.snapshot !== undefined) snapshot = o.snapshot;
    const r = await run(o);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(why);
    expect(r.out).not.toContain("Backup complete:");
    expect(r.made).toEqual([expect.stringMatching(/\.partial$/)]);
  });

  it.each([[["--help"]], [["a", "b"]]])("%j: says how it is used and makes nothing", async (args) => {
    expect(await run({ args })).toMatchObject({ code: 2, made: [], out: expect.stringMatching(/^Usage:/) });
  });
});
