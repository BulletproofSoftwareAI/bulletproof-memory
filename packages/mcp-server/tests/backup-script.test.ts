// init/backup.sh with a fake docker and a fake Qdrant: what it calls complete, and what not. The real
// databases and the restore are in private-memory.test.ts (BPM_STACK_TEST=1).
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "init", "backup.sh");
const sha = (of: string | Buffer): string => createHash("sha256").update(of).digest("hex");
const DUMP ="CREATE TABLE t ();\n--\n-- PostgreSQL database dump complete\n--\n";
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

/** The script, with a docker that knows the published port of Qdrant and prints this dump. `server`: BPM_SHARED_ONLY in the
 *  container of the memory server, which may be stopped, null when it cannot be read; when it is left out, only a stack
 *  that has the setting itself has such a container. `database`: the one that server uses. */
function run(o: { dump?: string; dumpExit?: number; portExit?: number; key?: string; args?: string[]; env?: Record<string, string>; server?: string | null; endpoint?: string; checks?: number[]; database?: string; stopped?: boolean } = {}): Promise<{ code: number | null; out: string; made: string[] }> {
  writeFileSync(join(dir, "dump"), o.dump ?? DUMP);
  // The check of the server's container: one exit status per run.
  writeFileSync(join(dir, "checks"), (o.checks ?? []).join("\n") + "\n");
  const inside = `${o.stopped ? `*"exec -T mcp-server"*) echo 'service "mcp-server" is not running' >&2; exit 1 ;; ` : ""}*"exec -T mcp-server node dist/shared-only-check.js") echo check >> "${join(dir, "calls")}"; exit "$(sed -n "$(grep -c check "${join(dir, "calls")}")p" "${join(dir, "checks")}")" ;; *" ps --all --quiet mcp-server") ${o.server === undefined && (o.env?.BPM_SHARED_ONLY ?? "off") === "off" ? ":" : "echo c-server"}; exit 0 ;; *" ps --all --quiet postgres") echo c-postgres; exit 0 ;; *" ps "*) printf 'qdrant\\npostgres\\n'; exit 0 ;; "container inspect"*BPM_SHARED_ONLY*c-server) echo "setting=BPM_SHARED_ONLY=${o.server ?? ""}"; exit ${o.server === null ? 1 : 0} ;; "container inspect"*CLAUDE_MEMORY_PG_DB*c-server) echo "setting=${o.database === "" ? "" : `CLAUDE_MEMORY_PG_DB=${o.database ?? "memory"}`}"; exit 0 ;; "container inspect"*POSTGRES_DB*c-postgres) echo setting=POSTGRES_DB=memory; exit 0 ;; "context inspect"*) echo "${o.endpoint ?? "unix:///run/docker.sock"}"; exit 0 ;;`;
  writeFileSync(join(dir, "docker"), `#!/bin/sh\ncase "$*" in ${inside} *" port qdrant 6333") echo ${port}; exit ${o.portExit ?? 0} ;; *pg_dump*) while [ "$1" != sh ] || [ "$2" = -c ]; do shift; done; shift; echo dump $* >>"${join(dir, "calls")}"; cat "${join(dir, "dump")}"; exit ${o.dumpExit ?? 0} ;; esac\nexit 9\n`, { mode: 0o755 });
  return new Promise((resolve) => {
    const child = spawn("bash", [script, ...(o.args ?? [join(dir, "to")])], { env: { PATH: process.env.PATH, HOME: dir, DOCKER: join(dir, "docker"), QDRANT_API_KEY: o.key ?? "made-up", BPM_ENV_FILE: "/dev/null", ...o.env }, stdio: ["ignore", "pipe", "pipe"] });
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
    expect(readFileSync(join(at, "manifest"), "utf8")).toBe(`bulletproof-memory backup 1\nmode normal\n${sha("SNAPSHOT")}  qdrant/${file}\n${sha(readFileSync(join(at, "postgres.sql.gz")))}  postgres.sql.gz\n`);
  });

  it.each<[string, Parameters<typeof run>[0] & { snapshot?: string }, RegExp]>([
    ["Qdrant refuses the key", { key: "wrong" }, /Qdrant was not backed up/],
    ["an empty snapshot", { snapshot: "" }, /an empty snapshot/],
    ["the stack does not run", { portExit: 1 }, /Qdrant is not running/],
    ["pg_dump fails", { dumpExit: 1 }, /Postgres was not backed up/],
    ["a dump that is cut off", { dump: "CREATE TABLE t ();\n" }, /cut off/],
    ["docker on another machine", { endpoint: "tcp://192.0.2.1:2375" }, /works on another machine/],
    ["docker over ssh", { endpoint: "ssh://me@192.0.2.1" }, /works on another machine/],
    ["docker does not say where it works", { endpoint: "" }, /does not say where/],
    ["the server's container does not say what it takes", { server: null }, /does not say whether it takes shared memories only/],
    ["set only in the server's container, which does not run", { server: "on", stopped: true }, /"mcp-server" is not running[^]*not sure that the databases hold shared memories only/],
    ["shared memories only, and the server uses another database", { env: { BPM_SHARED_ONLY: "on" }, database: "other" }, /uses another Postgres database than the one that would be copied/],
    ["shared memories only, and the server has no database", { env: { BPM_SHARED_ONLY: "on" }, database: "" }, /no CLAUDE_MEMORY_PG_DB in it/],
  ])("%s: it is not called a backup", async (_name, o, why) => {
    if (o.snapshot !== undefined) snapshot = o.snapshot;
    const r = await run(o);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(why);
    expect(r.out).not.toContain("Backup complete:");
    expect(r.made).toEqual([expect.stringMatching(/\.partial$/)]);
  });

  it("takes Qdrant from this stack only: an inherited address of another one is refused", async () => {
    const other = await run({ env: { QDRANT_URL: "http://127.0.0.1:9" } });
    expect(other.code).toBe(1);
    expect(other.out).toMatch(/another Qdrant than the one of this stack/);
    expect(other.made).toEqual([expect.stringMatching(/\.partial$/)]);
    const same = await run({ env: { QDRANT_URL: `http://localhost:${port.split(":")[1]}/` }, args: [join(dir, "to2")] });
    expect(same.code, same.out).toBe(0);
  });

  const calls = (): string[] => { try { return readFileSync(join(dir, "calls"), "utf8").trim().split("\n"); } catch { return []; } };
  it.each<[string, Parameters<typeof run>[0]]>([["set here", { env: { BPM_SHARED_ONLY: "on" } }], ["set only in the server's container", { server: "on" }], ["set to something unusable", { env: { BPM_SHARED_ONLY: "yes" } }]])("shared memories only, %s: looked at before and after both databases are copied", async (_name, o) => {
    const r = await run({ ...o, checks: [0, 0] });
    expect(r.code, r.out).toBe(0);
    expect(calls()).toEqual(["check", "dump --exclude-schema=public --no-large-objects", "check"]);
    expect(readFileSync(join(dir, "to", r.made[0]!, "manifest"), "utf8")).toContain("\nmode shared-only\n");
    expect(r.out).toMatch(/What n8n keeps is not in it/);
  });
  it.each<[string, Parameters<typeof run>[0], RegExp, string[]]>([
    ["something private is there", { checks: [1, 0] }, /not sure/, ["check"]],
    ["something private came while it was copied", { checks: [0, 1] }, /not sure/, ["check", "dump --exclude-schema=public --no-large-objects", "check"]],
  ])("shared memories only, %s: it is not called a backup", async (_name, o, why, after) => {
    const r = await run({ ...o, env: { BPM_SHARED_ONLY: "on" } });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(why);
    expect(r.made).toEqual([expect.stringMatching(/\.partial$/)]);
    expect(calls()).toEqual(after);
  });
  it.each<[string, Parameters<typeof run>[0]]>([["off here and in the running server", { env: { BPM_SHARED_ONLY: "off" }, server: "off" }], ["never set", { server: "" }], ["off here, and no server runs", { env: { BPM_SHARED_ONLY: "off" } }]])("without the setting nothing is looked at and nothing is left out: %s", async (_name, o) => {
    const r = await run({ ...o, checks: [1, 1] });
    expect(r.code, r.out).toBe(0);
    expect(calls()).toEqual(["dump"]);
    expect(r.out).not.toMatch(/n8n/);
  });

  it.each([[["--help"]], [["a", "b"]]])("%j: says how it is used and makes nothing", async (args) => {
    expect(await run({ args })).toMatchObject({ code: 2, made: [], out: expect.stringMatching(/^Usage:/) });
  });
});
