// bulletproof-memory-init (stack integration, item 4): a store initialiser that needs no
// bash, curl, jq or openssl and never puts a credential in argv. It creates what
// init/run-init.sh creates in Qdrant (init-qdrant.sh, init-collections-v3.sh,
// init-session-transcripts.sh, init-evo-indexes.sh) and applies db/init/*.sql to an
// existing database as the role it connects as; --check exits 0 only when everything
// it would create exists. Hermetic: a fake Qdrant over real HTTP and a fake pg client.
// The live run against PostgreSQL + Qdrant is tests/memory-migration/store-init/.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync, readdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

import {
  QDRANT_COLLECTIONS,
  QDRANT_INDEXES,
  QDRANT_VECTOR_SIZE,
  StoreInitError,
  expectedSchemaObjects,
  initPostgres,
  readSchemaFiles,
  runCli,
  type PgLike,
  type SchemaFile,
} from "../src/store-init.js";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, "..");
const repo = join(pkg, "..", "..");

// ---------------------------------------------------------------------------
// The plan matches the shell scripts it replaces
// ---------------------------------------------------------------------------
describe("the Qdrant plan is the one init/run-init.sh creates", () => {
  const scripts = ["init-qdrant.sh", "init-collections-v3.sh", "init-session-transcripts.sh", "init-evo-indexes.sh"]
    .map((f) => readFileSync(join(repo, "init", f), "utf8"))
    .join("\n");

  it("every collection a script creates is in the plan, and nothing else", () => {
    const fromScripts = new Set<string>();
    for (const m of scripts.matchAll(/create_collection "([a-z_]+)"/g)) fromScripts.add(m[1]);
    for (const m of scripts.matchAll(/-X PUT "\$\{?QDRANT_URL\}?\/collections\/([a-z_]+)"/g)) fromScripts.add(m[1]);
    expect(new Set(QDRANT_COLLECTIONS)).toEqual(fromScripts);
    expect(QDRANT_VECTOR_SIZE).toBe(768);
  });

  it("every payload index a script creates is in the plan, with its type", () => {
    const want = new Set<string>();
    // init-collections-v3.sh's loop over the five memory collections
    const loop = /for collection in ([a-z_ ]+); do([\s\S]*?)done/.exec(scripts)!;
    const loopFields = [...loop[2].matchAll(/"field_name": "([a-z_]+)", "field_schema": "([a-z]+)"/g)];
    for (const c of loop[1].trim().split(/\s+/)) for (const f of loopFields) want.add(`${c}.${f[1]}:${f[2]}`);
    // every literal /collections/<name>/index call
    for (const m of scripts.matchAll(/collections\/([a-z_]+)\/index"[\s\S]*?"field_name": "([a-z_]+)", "field_schema": "([a-z]+)"/g)) {
      want.add(`${m[1]}.${m[2]}:${m[3]}`);
    }
    const got = new Set(QDRANT_INDEXES.map((i) => `${i.collection}.${i.field}:${i.schema}`));
    expect(got).toEqual(want);
  });
});

describe("the Postgres plan is read from db/init", () => {
  const files = readSchemaFiles();

  it("applies every db/init/NNN_*.sql, in order", () => {
    const onDisk = readdirSync(join(pkg, "db", "init")).filter((f) => /^\d{3}_.*\.sql$/.test(f)).sort();
    expect(files.map((f) => f.name)).toEqual(onDisk);
    expect(onDisk[0]).toBe("000_init.sql");
  });

  it("recognises every CREATE statement in the shipped files (a new kind must be taught to --check)", () => {
    for (const f of files) {
      const stripped = f.sql.replace(/--[^\n]*/g, "");
      const creates = (stripped.match(/\bCREATE\s/gi) ?? []).length;
      expect(expectedSchemaObjects([f]).length, f.name).toBe(creates);
    }
  });

  it("expects the extensions, schemas, 19+ tables, their indexes and the prune function", () => {
    const objs = expectedSchemaObjects(files);
    const by = (k: string) => objs.filter((o) => o.kind === k).map((o) => o.name);
    expect(by("extension").sort()).toEqual(["btree_gin", "pg_trgm", "pgcrypto", "vector"]);
    expect(by("schema").sort()).toEqual(["audit", "memory", "operational"]);
    expect(by("table").length).toBeGreaterThanOrEqual(19);
    expect(by("table")).toContain("audit.recall_trace");
    expect(by("index")).toContain("memory.memories_cold_content_trgm_gin");
    expect(by("index")).toContain("operational.audit_log_payload_gin");
    expect(by("function")).toEqual(["audit.prune_recall_traces"]);
  });

  it("an unqualified table name is refused (its schema would depend on search_path)", () => {
    expect(() => expectedSchemaObjects([{ name: "999_x.sql", sql: "CREATE TABLE IF NOT EXISTS t (a int);" }])).toThrow(StoreInitError);
  });
});

// ---------------------------------------------------------------------------
// Postgres: the apply and check sequences, against a fake client
// ---------------------------------------------------------------------------
class FakePg implements PgLike {
  queries: string[] = [];
  present = new Set<string>();
  failOn: string | null = null;
  private pendingFile: SchemaFile | null = null;
  constructor(private files: SchemaFile[], extensions = ["pg_trgm", "vector", "pgcrypto", "btree_gin"]) {
    for (const e of extensions) this.present.add(`extension:${e}`);
  }
  async query(text: string, values?: unknown[]): Promise<{ rows: any[] }> {
    this.queries.push(text);
    const arr = (values?.[0] ?? []) as string[];
    if (/FROM pg_extension/.test(text)) return { rows: arr.filter((n) => this.present.has(`extension:${n}`)).map((extname) => ({ extname })) };
    if (/FROM pg_namespace WHERE/.test(text)) return { rows: arr.filter((n) => this.present.has(`schema:${n}`)).map((nspname) => ({ nspname })) };
    if (/to_regclass/.test(text)) return { rows: arr.filter((n) => this.present.has(`table:${n}`) || this.present.has(`index:${n}`)).map((name) => ({ name })) };
    if (/FROM pg_proc/.test(text)) return { rows: arr.filter((n) => this.present.has(`function:${n}`)).map((name) => ({ name })) };
    if (/^(BEGIN|ROLLBACK|RESET search_path|SELECT pg_advisory_(un)?lock)/.test(text)) return { rows: [] };
    if (text === "COMMIT") {
      if (this.pendingFile) for (const o of expectedSchemaObjects([this.pendingFile])) this.present.add(`${o.kind}:${o.name}`);
      this.pendingFile = null;
      return { rows: [] };
    }
    const file = this.files.find((f) => f.sql === text);
    if (file) {
      if (this.failOn === file.name) throw Object.assign(new Error("permission denied for schema audit"), { code: "42501" });
      this.pendingFile = file;
      return { rows: [] };
    }
    throw new Error(`unexpected query: ${text.slice(0, 80)}`);
  }
}

describe("initPostgres", () => {
  const files = readSchemaFiles();

  it("--check on an empty database: not ok, lists what is missing, runs no DDL", async () => {
    const pg = new FakePg(files);
    const r = await initPostgres(pg, files, "check");
    expect(r.ok).toBe(false);
    expect(r.missing).toContain("table audit.recall_trace");
    expect(pg.queries.some((q) => /^BEGIN|CREATE/i.test(q))).toBe(false);
  });

  it("apply: advisory lock, one transaction per file in order, unlock; then --check is ok", async () => {
    const pg = new FakePg(files);
    const r = await initPostgres(pg, files, "apply");
    expect(r.ok).toBe(true);
    const seq = pg.queries.filter((q) => !/FROM pg_|to_regclass/.test(q));
    expect(seq[0]).toMatch(/^SELECT pg_advisory_lock/);
    expect(seq[seq.length - 1]).toMatch(/^SELECT pg_advisory_unlock/);
    const fileOrder = seq.filter((q) => files.some((f) => f.sql === q)).map((q) => files.find((f) => f.sql === q)!.name);
    expect(fileOrder).toEqual(files.map((f) => f.name));
    for (const f of files) {
      const i = seq.indexOf(f.sql);
      expect(seq[i - 1]).toBe("BEGIN");
      expect(seq[i + 1]).toBe("COMMIT");
      expect(seq[i + 2]).toBe("RESET search_path");
    }
    expect((await initPostgres(pg, files, "check")).ok).toBe(true);
  });

  it("a missing extension stops before any DDL and names the superuser prerequisite", async () => {
    const pg = new FakePg(files, ["pg_trgm", "pgcrypto"]);
    await expect(initPostgres(pg, files, "apply")).rejects.toThrow(/btree_gin.*vector|vector.*btree_gin/);
    await expect(initPostgres(new FakePg(files, ["pg_trgm"]), files, "apply")).rejects.toThrow(/superuser/);
    expect(pg.queries.some((q) => q === "BEGIN")).toBe(false);
  });

  it("a failing file is rolled back, named in the error, and the lock is released", async () => {
    const pg = new FakePg(files);
    pg.failOn = "004_audit_memory_health.sql";
    await expect(initPostgres(pg, files, "apply")).rejects.toThrow(/004_audit_memory_health\.sql.*permission denied/);
    const i = pg.queries.indexOf(files.find((f) => f.name === "004_audit_memory_health.sql")!.sql);
    expect(pg.queries[i + 1]).toBe("ROLLBACK");
    expect(pg.queries[pg.queries.length - 1]).toMatch(/^SELECT pg_advisory_unlock/);
  });
});

// ---------------------------------------------------------------------------
// Qdrant: the CLI against a fake Qdrant over HTTP
// ---------------------------------------------------------------------------
type FakeCollection = { size: number; distance: string; schema: Record<string, string> };
function fakeQdrant(apiKey: string) {
  const cols = new Map<string, FakeCollection>();
  const log: Array<{ method: string; path: string; key: string | undefined }> = [];
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    const key = req.headers["api-key"] as string | undefined;
    log.push({ method: req.method!, path: req.url!, key });
    const send = (status: number, obj: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (key !== apiKey) return send(401, { status: { error: "Unauthorized" } });
    const url = new URL(req.url!, "http://x");
    const m = /^\/collections\/([^/]+)(\/index)?$/.exec(url.pathname);
    if (!m) return send(404, { status: { error: "not found" } });
    const name = decodeURIComponent(m[1]);
    const col = cols.get(name);
    if (!m[2] && req.method === "GET") {
      if (!col) return send(404, { status: { error: `Collection \`${name}\` doesn't exist!` } });
      const payload_schema = Object.fromEntries(Object.entries(col.schema).map(([f, t]) => [f, { data_type: t, points: 0 }]));
      return send(200, { status: "ok", result: { config: { params: { vectors: { size: col.size, distance: col.distance } } }, payload_schema } });
    }
    if (!m[2] && req.method === "PUT") {
      if (col) return send(409, { status: { error: `Wrong input: Collection \`${name}\` already exists!` } });
      cols.set(name, { size: body.vectors.size, distance: body.vectors.distance, schema: {} });
      return send(200, { status: "ok", result: true });
    }
    if (m[2] && req.method === "PUT") {
      if (!col) return send(404, { status: { error: "no collection" } });
      col.schema[body.field_name] = body.field_schema;
      return send(200, { status: "ok", result: { status: "acknowledged" } });
    }
    return send(405, {});
  });
  return { server, cols, log };
}

describe("bulletproof-memory-init qdrant (CLI, real HTTP)", () => {
  const KEY = `qk-${randomBytes(16).toString("hex")}`;
  let fake: ReturnType<typeof fakeQdrant>;
  let url = "";
  let dir = "";
  const out: string[] = [];
  const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s) };
  beforeEach(async () => {
    fake = fakeQdrant(KEY);
    await new Promise<void>((r) => fake.server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
    dir = mkdtempSync(join(tmpdir(), "bpm-init-"));
    out.length = 0;
  });
  afterEach(async () => {
    await new Promise<void>((r) => fake.server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });
  const keyFile = () => { const p = join(dir, "qdrant-key"); writeFileSync(p, `${KEY}\n`); return p; };

  it("--check on an empty Qdrant exits 1; apply exits 0 and creates everything; --check then exits 0", async () => {
    const env = { QDRANT_URL: url, QDRANT_API_KEY_FILE: keyFile() };
    expect(await runCli(["qdrant", "--check"], env, io)).toBe(1);
    expect(fake.log.every((l) => l.method === "GET")).toBe(true);
    expect(await runCli(["qdrant"], env, io)).toBe(0);
    expect(new Set(fake.cols.keys())).toEqual(new Set(QDRANT_COLLECTIONS));
    for (const c of fake.cols.values()) expect([c.size, c.distance]).toEqual([768, "Cosine"]);
    for (const i of QDRANT_INDEXES) expect(fake.cols.get(i.collection)!.schema[i.field]).toBe(i.schema);
    expect(await runCli(["qdrant", "--check"], env, io)).toBe(0);
  });

  it("is idempotent: a second apply sends no PUT", async () => {
    const env = { QDRANT_URL: url, QDRANT_API_KEY_FILE: keyFile() };
    expect(await runCli(["qdrant"], env, io)).toBe(0);
    fake.log.length = 0;
    expect(await runCli(["qdrant"], env, io)).toBe(0);
    expect(fake.log.filter((l) => l.method !== "GET")).toEqual([]);
  });

  it("the key travels only in the api-key header and is never printed", async () => {
    const env = { QDRANT_URL: url, QDRANT_API_KEY_FILE: keyFile() };
    await runCli(["qdrant"], env, io);
    expect(fake.log.length).toBeGreaterThan(0);
    expect(fake.log.every((l) => l.key === KEY && !l.path.includes(KEY))).toBe(true);
    expect(out.join("\n")).not.toContain(KEY);
  });

  it("a collection that exists with another vector size is an error (exit 3), never recreated", async () => {
    fake.cols.set("episodes", { size: 384, distance: "Cosine", schema: {} });
    const env = { QDRANT_URL: url, QDRANT_API_KEY_FILE: keyFile() };
    expect(await runCli(["qdrant"], env, io)).toBe(3);
    expect(out.join("\n")).toMatch(/episodes/);
    expect(fake.cols.get("episodes")!.size).toBe(384);
  });

  it("an index of another type is an error, not overwritten", async () => {
    const env = { QDRANT_URL: url, QDRANT_API_KEY_FILE: keyFile() };
    await runCli(["qdrant"], env, io);
    fake.cols.get("procedures")!.schema.status = "integer";
    expect(await runCli(["qdrant"], env, io)).toBe(3);
    expect(fake.cols.get("procedures")!.schema.status).toBe("integer");
  });

  it("a wrong key is a store error (exit 3) that does not echo the key", async () => {
    const p = join(dir, "wrong"); writeFileSync(p, "wrong-but-long-key-0123456789abcdef\n");
    expect(await runCli(["qdrant"], { QDRANT_URL: url, QDRANT_API_KEY_FILE: p }, io)).toBe(3);
    expect(out.join("\n")).not.toContain("wrong-but-long-key");
  });

  it("an unreachable Qdrant is exit 3", async () => {
    expect(await runCli(["qdrant", "--check"], { QDRANT_URL: "http://127.0.0.1:1", QDRANT_API_KEY_FILE: keyFile() }, io)).toBe(3);
  });

  it("usage errors are exit 2: an unknown target, an unknown flag, a credential flag", async () => {
    expect(await runCli(["everything"], { QDRANT_URL: url }, io)).toBe(2);
    expect(await runCli(["qdrant", "--force"], { QDRANT_URL: url }, io)).toBe(2);
    expect(await runCli(["qdrant", `--api-key=${KEY}`], { QDRANT_URL: url }, io)).toBe(2);
    expect(out.join("\n")).not.toContain(KEY);
  });

  it("a bad *_FILE setting is exit 2, naming the variable", async () => {
    expect(await runCli(["qdrant"], { QDRANT_URL: url, QDRANT_API_KEY_FILE: join(dir, "absent") }, io)).toBe(2);
    expect(out.join("\n")).toContain("QDRANT_API_KEY_FILE");
  });
});

describe("no shell, no child process, no credential in argv", () => {
  it("src/store-init.ts imports nothing that spawns a process", () => {
    const src = readFileSync(join(pkg, "src", "store-init.ts"), "utf8");
    expect(src).not.toMatch(/child_process|execa|spawn\(|exec\(/);
  });
  it("package.json exposes the initialiser as a bin", () => {
    const p = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
    expect(p.bin["bulletproof-memory-init"]).toBe("./dist/store-init.js");
  });
});
