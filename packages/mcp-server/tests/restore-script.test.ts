// init/restore.sh with a fake docker and a fake Qdrant: the first error ends it, and after an error nothing that
// writes is started. The real databases are in private-memory.test.ts (BPM_STACK_TEST=1).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "init", "restore.sh");
const DUMP = "CREATE TABLE t ();\n--\n-- PostgreSQL database dump complete\n--\n", DAY = "2026-01-31";
let dir: string, from: string, http: Server, port: string, did: string[], refuse: string, answer: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "restore-script-")); from = join(dir, "2026-01-31-030000"); did = []; refuse = ""; answer = '{"result": true,"status":"ok"}';
  mkdirSync(join(from, "qdrant"), { recursive: true });
  for (const c of ["claude_memories", "earlier_wordings"]) writeFileSync(join(from, "qdrant", `${c}-${DAY}.snapshot`), `SNAPSHOT ${c}`);
  writeFileSync(join(from, "postgres.sql.gz"), gzipSync(DUMP));
  writeFileSync(join(dir, "up"), "mcp-server\nn8n\nqdrant\npostgres\n");
  http = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += String(d); }).on("end", () => {
      const name = /^\/collections\/([^/]+)\/snapshots\/upload\?priority=snapshot$/.exec(req.url ?? "")?.[1];
      if (req.headers["api-key"] !== "made-up") { res.writeHead(401); res.end(); return; }
      if (name) writeFileSync(join(dir, "calls"), `upload ${name} ${raw.includes(`SNAPSHOT ${name}`)}\n`, { flag: "a" });
      if (name === refuse) { res.writeHead(500); res.end('{"status":{"error":"no"}}'); return; }
      res.end(answer);
    });
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  port = `127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterEach(async () => { http.closeAllConnections(); await new Promise<void>((r) => http.close(() => r())); rmSync(dir, { recursive: true, force: true }); });

/** The script; its docker keeps which services run in the file `up`, and gives this exit status for a command. */
async function run(o: { fails?: string; args?: string[]; env?: Record<string, string>; stays?: boolean } = {}): Promise<{ code: number | null; out: string }> {
  writeFileSync(join(dir, "docker"), `#!/bin/bash
[ "$1 $2" = "compose -f" ] || exit 9
shift 3
case "$*" in
  "port qdrant 6333") echo ${port}; exit 0 ;;
  ps*) cat "${join(dir, "up")}"; exit 0 ;;
  *psql*) sql="$(cat)"; what=psql; [ "$sql" = "SELECT 1;" ] && what=ping; echo "$what" >> "${join(dir, "calls")}"; [ "$what" = psql ] && printf '%s\\n' "$sql" > "${join(dir, "sql")}" ;;
  stop*) what=stop; echo "$*" >> "${join(dir, "calls")}"; ${o.stays ? ":" : `printf 'qdrant\\npostgres\\n' > "${join(dir, "up")}"`} ;;
  *) what="$1"; echo "$*" >> "${join(dir, "calls")}" ;;
esac
[ "$what" != "${o.fails ?? ""}" ]
`, { mode: 0o755 });
  const r = await new Promise<{ code: number | null; out: string }>((resolve) => {
    const child = spawn("bash", [script, ...(o.args ?? [from])], { env: { PATH: process.env.PATH, HOME: dir, DOCKER: join(dir, "docker"), QDRANT_API_KEY: "made-up", ...o.env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    for (const s of [child.stdout, child.stderr]) s.on("data", (d) => { out += String(d); });
    child.on("close", (code) => resolve({ code, out }));
  });
  did = existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : [];
  return r;
}

describe("init/restore.sh", () => {
  it("stops what writes, restores both databases, and only then starts it again", async () => {
    const r = await run();
    expect(r.code, r.out).toBe(0);
    expect(did).toEqual(["ping", "stop mcp-server n8n", "upload claude_memories true", "upload earlier_wordings true", "psql", "start mcp-server n8n"]);
    expect(readFileSync(join(dir, "sql"), "utf8")).toBe(DUMP);
    expect(r.out).toContain("Restore complete: 2 collections and Postgres");
  });

  it("starts nothing that was not running", async () => {
    writeFileSync(join(dir, "up"), "qdrant\npostgres\n");
    const r = await run();
    expect(r.code, r.out).toBe(0);
    expect(did.filter((d) => /^(stop|start|up )/.test(d))).toEqual([]);
    expect(r.out).toContain("docker compose up -d");
  });

  it.each<[string, () => Parameters<typeof run>[0], RegExp, string[]]>([
    ["the first collection fails", () => { refuse = "claude_memories"; return {}; }, /did not take claude_memories/, ["upload claude_memories true"]],
    ["the last collection fails", () => { refuse = "earlier_wordings"; return {}; }, /did not take earlier_wordings/, ["upload claude_memories true", "upload earlier_wordings true"]],
    ["Qdrant answers without a result", () => { answer = '{"result":false}'; return {}; }, /did not restore claude_memories/, ["upload claude_memories true"]],
    ["Postgres fails", () => ({ fails: "psql" }), /Postgres was not restored/, ["upload claude_memories true", "upload earlier_wordings true", "psql"]],
    ["a service cannot be stopped", () => ({ fails: "stop" }), /could not stop/, []],
    ["a service goes on running", () => ({ stays: true }), /still running: mcp-server/, []],
  ])("%s: it ends there, starts nothing, and says what is stopped", async (_name, set, why, after) => {
    const r = await run(set());
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(why);
    expect(r.out).toMatch(/not complete[\s\S]*Do not start the stack[\s\S]*Stopped: mcp-server n8n/);
    expect(r.out).not.toContain("Restore complete");
    expect(did).toEqual(["ping", "stop mcp-server n8n", ...after]);
  });

  const at = (...p: string[]): string => join(from, ...p);
  it.each<[string, () => Parameters<typeof run>[0] | void, RegExp]>([
    ["a backup that never became complete", () => ({ args: [`${from}.partial`] }), /not a complete backup/],
    ["no such folder", () => ({ args: [join(dir, "none")] }), /there is no folder/],
    ["no snapshots", () => rmSync(at("qdrant"), { recursive: true }), /has no snapshots/],
    ["an empty snapshot", () => writeFileSync(at("qdrant", `episodes-${DAY}.snapshot`), ""), /is empty/],
    ["a file that is no snapshot", () => writeFileSync(at("qdrant", "a;b.snapshot"), "x"), /is not a snapshot/],
    ["no dump", () => rmSync(at("postgres.sql.gz")), /missing or empty/],
    ["a damaged dump", () => writeFileSync(at("postgres.sql.gz"), gzipSync(DUMP).subarray(0, 30)), /is damaged/],
    ["a dump that is cut off", () => writeFileSync(at("postgres.sql.gz"), gzipSync("CREATE TABLE t ();\n")), /is cut off/],
    ["a wrong key", () => ({ env: { QDRANT_API_KEY: "wrong" } }), /Qdrant does not answer/],
    ["the Qdrant of another stack", () => ({ env: { QDRANT_URL: "http://127.0.0.1:9" } }), /another Qdrant/],
    ["Postgres does not answer", () => ({ fails: "ping" }), /Postgres does not answer/],
  ])("%s: nothing is stopped and nothing is changed", async (_name, set, why) => {
    const r = await run(set() ?? {});
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(why);
    expect(r.out).toContain("Nothing was changed.");
    expect(did.filter((d) => d !== "ping")).toEqual([]);
  });

  it.each([[[]], [["--help"]], [["a", "b"]]])("%j: says how it is used", async (args) => {
    expect(await run({ args })).toMatchObject({ code: 2, out: expect.stringMatching(/^Usage:/) });
  });
});
