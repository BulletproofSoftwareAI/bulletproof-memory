// init/restore.sh with a fake docker and a fake Qdrant: the first error ends it, and after an error nothing that
// writes is started. The real databases are in private-memory.test.ts (BPM_STACK_TEST=1).
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
/** What init/backup.sh writes last. */
function manifest(mode = "normal"): void {
  const files = [...readdirSync(join(from, "qdrant")).map((f) => `qdrant/${f}`), "postgres.sql.gz"];
  writeFileSync(join(from, "manifest"), ["bulletproof-memory backup 1", `mode ${mode}`, ...files.map((f) => `${createHash("sha256").update(readFileSync(join(from, f))).digest("hex")}  ${f}`)].join("\n") + "\n");
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "restore-script-")); from = join(dir, "2026-01-31-030000"); did = []; refuse = ""; answer = '{"result": true,"status":"ok"}';
  mkdirSync(join(from, "qdrant"), { recursive: true });
  for (const c of ["claude_memories", "earlier_wordings"]) writeFileSync(join(from, "qdrant", `${c}-${DAY}.snapshot`), `SNAPSHOT ${c}`);
  writeFileSync(join(from, "postgres.sql.gz"), gzipSync(DUMP));
  manifest();
  writeFileSync(join(dir, "up"), "mcp-server\nn8n\nqdrant\npostgres\n");
  http = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += String(d); }).on("end", () => {
      const name = ["claude_memories", "earlier_wordings"].find((n) => req.url === `/collections/${n}/snapshots/upload?priority=snapshot`);
      if (req.headers["api-key"] !== "made-up") { res.writeHead(401); res.end(); return; }
      if (!name && req.url?.includes("/snapshots/upload")) writeFileSync(join(dir, "calls"), "unexpected upload\n", { flag: "a" });
      if (name) writeFileSync(join(dir, "calls"), `upload ${name} ${raw.includes(`SNAPSHOT ${name}`)}\n`, { flag: "a" });
      if (name === refuse) { res.writeHead(500); res.end('{"status":{"error":"no"}}'); return; }
      res.end(answer);
    });
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  port = `127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterEach(async () => { http.closeAllConnections(); await new Promise<void>((r) => http.close(() => r())); rmSync(dir, { recursive: true, force: true }); });

/** The script; its docker keeps which services run in the file `up`, and gives this exit status for a command.
 *  `server`: BPM_SHARED_ONLY in the container of the memory server, null when it cannot be read. */
async function run(o: { fails?: string; args?: string[]; env?: Record<string, string>; stays?: boolean; server?: string | null; endpoint?: string } = {}): Promise<{ code: number | null; out: string }> {
  writeFileSync(join(dir, "docker"), `#!/bin/bash
[ "$1 $2" = "context inspect" ] && { echo "${o.endpoint ?? "unix:///run/docker.sock"}"; exit 0; }
case "$*" in "container inspect"*BPM_SHARED_ONLY*c-server) echo "setting=BPM_SHARED_ONLY=${o.server ?? ""}"; exit ${o.server === null ? 1 : 0} ;; esac
[ "$1 $2" = "compose -f" ] || exit 9
shift 3
case "$*" in
  "ps --all --quiet mcp-server") echo c-server; exit 0 ;;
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

  it.each<[string, Parameters<typeof run>[0]]>([["for shared memories only", { env: { BPM_SHARED_ONLY: "on" }, server: "on" }], ["any other", {}]])("a backup of shared memories only goes into a stack %s", async (_name, o) => {
    manifest("shared-only");
    const r = await run(o);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("Restore complete: 2 collections and Postgres");
  });

  it("can be repeated after it failed, with the server stopped, and still takes no personal backup", async () => {
    manifest("shared-only");
    expect((await run({ server: "on", fails: "psql" })).code).toBe(1);
    const again = await run({ server: "on" });
    expect(again.code, again.out).toBe(0);
    expect(again.out).toContain("Restore complete: 2 collections and Postgres");
    manifest("normal");
    expect((await run({ server: "on" })).out).toMatch(/keeps shared memories only, and the backup is not/);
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
    ["a backup without a manifest", () => rmSync(at("manifest")), /manifest is missing/],
    ["a manifest that is cut off", () => writeFileSync(at("manifest"), readFileSync(at("manifest"), "utf8").split("\n").slice(0, 3).join("\n") + "\n"), /manifest is cut off/],
    ["a manifest without its mode", () => writeFileSync(at("manifest"), readFileSync(at("manifest"), "utf8").replace("mode normal\n", "")), /manifest is damaged/],
    ["a manifest that names another folder", () => writeFileSync(at("manifest"), readFileSync(at("manifest"), "utf8").replace("  qdrant/", "  ../qdrant/")), /manifest is damaged/],
    ["a snapshot is missing", () => rmSync(at("qdrant", `earlier_wordings-${DAY}.snapshot`)), /earlier_wordings-\S+ is in the manifest and not in the backup/],
    ["a snapshot was cut off on its way", () => writeFileSync(at("qdrant", `earlier_wordings-${DAY}.snapshot`), "SNAP"), /earlier_wordings-\S+ is not the file that was backed up/],
    ["a snapshot too many", () => writeFileSync(at("qdrant", `episodes-${DAY}.snapshot`), "SNAPSHOT episodes"), /episodes-\S+ is not in the manifest/],
    ["another dump", () => writeFileSync(at("postgres.sql.gz"), gzipSync(`SELECT 2;\n${DUMP}`)), /postgres\.sql\.gz is not the file that was backed up/],
    ["a personal backup, and a stack for shared memories only", () => ({ env: { BPM_SHARED_ONLY: "on" } }), /keeps shared memories only, and the backup is not/],
    ["the same when only the server's container has the setting, and it does not run", () => { writeFileSync(join(dir, "up"), "qdrant\npostgres\n"); return { server: "on" }; }, /keeps shared memories only, and the backup is not/],
    ["the server's container does not say what it takes", () => ({ server: null }), /does not say whether it takes shared memories only/],
    ["docker on another machine", () => ({ endpoint: "tcp://192.0.2.1:2375" }), /works on another machine/],
    ["docker over ssh", () => ({ endpoint: "ssh://me@192.0.2.1" }), /works on another machine/],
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
