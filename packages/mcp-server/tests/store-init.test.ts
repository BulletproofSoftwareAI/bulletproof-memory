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
import { readFileSync, readdirSync, realpathSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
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
  failureCode,
  initAllowedHosts,
  functionInputArgs,
  MULTI_WORD_TYPE,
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
    // the loops: init-collections-v3.sh's over the five memory collections, init-evo-indexes.sh's over all
    for (const loop of scripts.matchAll(/for collection in ([a-z_ \\\n]+); do([\s\S]*?)done/g)) {
      const loopFields = [...loop[2].matchAll(/"field_name": "([a-z_]+)", "field_schema": "([a-z]+)"/g)];
      for (const c of loop[1].split(/[\s\\]+/).filter(Boolean)) for (const f of loopFields) want.add(`${c}.${f[1]}:${f[2]}`);
    }
    // every literal /collections/<name>/index call
    for (const m of scripts.matchAll(/collections\/([a-z_]+)\/index"[\s\S]*?"field_name": "([a-z_]+)", "field_schema": "([a-z]+)"/g)) {
      want.add(`${m[1]}.${m[2]}:${m[3]}`);
    }
    const got = new Set(QDRANT_INDEXES.map((i) => `${i.collection}.${i.field}:${i.schema}`));
    expect(got).toEqual(want);
  });

  it("every collection has an index on owner: the dashboard asks each one whether a record has an owner", () => {
    expect(QDRANT_INDEXES.filter((i) => i.field === "owner" && i.schema === "keyword").map((i) => i.collection).sort()).toEqual([...QDRANT_COLLECTIONS].sort());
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
      // An index dropped and created again in the same file (008: stage-18's promotable
      // index rider) is one object; ADD COLUMN IF NOT EXISTS objects are not CREATEs.
      const idx = [...stripped.matchAll(/\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+(\w+)/gi)].map((m) => m[1].toLowerCase());
      const redeclared = idx.length - new Set(idx).size;
      const objs = expectedSchemaObjects([f]).filter((o) => o.kind !== "column");
      expect(objs.length + redeclared, f.name).toBe(creates);
    }
  });

  it("expects the extensions, schemas, 19+ tables, their indexes and the prune function", () => {
    const objs = expectedSchemaObjects(files);
    const by = (k: string) => objs.filter((o) => o.kind === k).map((o) => o.name);
    expect(by("extension").sort()).toEqual(["btree_gin", "pg_trgm", "pgcrypto", "vector"]);
    expect(by("schema").sort()).toEqual(["audit", "memory", "operational", "telemetry"]);
    expect(by("table").length).toBeGreaterThanOrEqual(19);
    expect(by("table")).toContain("audit.recall_trace");
    expect(by("index")).toContain("memory.memories_cold_content_trgm_gin");
    expect(by("index")).toContain("operational.audit_log_payload_gin");
    expect(by("function")).toEqual(["audit.prune_recall_traces", "memory.journal_append_only", "memory.session_transcripts_state_guard", "audit.append_only"]);
    expect(by("trigger")).toEqual([
      "memory.journal.journal_no_update_delete",
      "memory.journal.journal_no_truncate",
      "memory.journal_anchor.journal_anchor_no_update_delete",
      "memory.session_transcripts.session_transcripts_state_guard_trg",
      // 010 (AMG P2 item 12): the audit mirror and the security events are append-only.
      "audit.security_events.security_events_no_update_delete",
      "audit.security_events.security_events_no_truncate",
      "operational.audit_log.audit_log_no_update_delete",
      "operational.audit_log.audit_log_no_truncate",
    ]);
    expect(by("view")).toContain("telemetry.tool_weekly");
    expect(by("column")).toContain("memory.session_transcripts.remediation_rounds");
  });

  it("an unqualified table name is refused (its schema would depend on search_path)", () => {
    expect(() => expectedSchemaObjects([{ name: "999_x.sql", sql: "CREATE TABLE IF NOT EXISTS t (a int);" }])).toThrow(StoreInitError);
  });

  it("a view: CREATE OR REPLACE VIEW with a qualified name; a plain or unqualified one is refused", () => {
    const objs = expectedSchemaObjects([{ name: "999_x.sql", sql: "CREATE OR REPLACE VIEW s.v AS SELECT 1;" }]);
    expect(objs).toEqual([{ kind: "view", name: "s.v", file: "999_x.sql" }]);
    for (const sql of ["CREATE VIEW s.v AS SELECT 1;", "CREATE OR REPLACE VIEW v AS SELECT 1;"]) {
      expect(() => expectedSchemaObjects([{ name: "999_x.sql", sql }]), sql).toThrow(StoreInitError);
    }
  });

  it("a column: every ADD COLUMN IF NOT EXISTS of an ALTER TABLE, on its table; one without IF NOT EXISTS is refused", () => {
    const sql = `ALTER TABLE s.t
      ADD COLUMN IF NOT EXISTS a int,   -- a comment; with a semicolon
      ADD COLUMN IF NOT EXISTS b text NOT NULL DEFAULT 'x;y',
      ADD CONSTRAINT c CHECK (a IN (1, 2));
    ALTER TABLE IF EXISTS ONLY s.u ADD COLUMN IF NOT EXISTS c jsonb;
    ALTER TABLE s.t ALTER COLUMN a SET NOT NULL;`;
    expect(expectedSchemaObjects([{ name: "999_x.sql", sql }])).toEqual([
      { kind: "column", name: "s.t.a", file: "999_x.sql", table: "s.t" },
      { kind: "column", name: "s.t.b", file: "999_x.sql", table: "s.t" },
      { kind: "column", name: "s.u.c", file: "999_x.sql", table: "s.u" },
    ]);
    for (const bad of ["ALTER TABLE s.t ADD COLUMN a int;", "ALTER TABLE t ADD COLUMN IF NOT EXISTS a int;"]) {
      expect(() => expectedSchemaObjects([{ name: "999_x.sql", sql: bad }]), bad).toThrow(/ADD COLUMN/);
    }
  });

  it("a trigger: on its table, executing its function; a plain CREATE TRIGGER only after DROP TRIGGER IF EXISTS of the same one", () => {
    const fn = "CREATE OR REPLACE FUNCTION s.f() RETURNS trigger AS $$ BEGIN RETURN NEW; END $$ LANGUAGE plpgsql;\n";
    const ok = [
      "DROP TRIGGER IF EXISTS g ON s.t;\nCREATE TRIGGER g\n  BEFORE UPDATE ON s.t\n  FOR EACH ROW EXECUTE FUNCTION s.f();",
      "CREATE OR REPLACE TRIGGER g AFTER INSERT OR UPDATE OF a ON s.t FOR EACH ROW EXECUTE PROCEDURE s.f();",
    ];
    for (const t of ok) {
      const objs = expectedSchemaObjects([{ name: "999_x.sql", sql: fn + t }]);
      expect(objs.find((o) => o.kind === "trigger"), t).toEqual({ kind: "trigger", name: "s.t.g", file: "999_x.sql", table: "s.t", executes: "s.f" });
    }
    const refused = [
      "CREATE TRIGGER g BEFORE UPDATE ON s.t FOR EACH ROW EXECUTE FUNCTION s.f();", // no DROP first
      "DROP TRIGGER IF EXISTS g ON s.other;\nCREATE TRIGGER g BEFORE UPDATE ON s.t FOR EACH ROW EXECUTE FUNCTION s.f();", // another table's
      "CREATE TRIGGER g BEFORE UPDATE ON s.t FOR EACH ROW EXECUTE FUNCTION s.f();\nDROP TRIGGER IF EXISTS g ON s.t;", // DROP after
      "CREATE OR REPLACE TRIGGER g BEFORE UPDATE ON t FOR EACH ROW EXECUTE FUNCTION s.f();", // unqualified table
      "CREATE OR REPLACE TRIGGER g BEFORE UPDATE ON s.t FOR EACH ROW EXECUTE FUNCTION f();", // unqualified function
    ];
    for (const t of refused) expect(() => expectedSchemaObjects([{ name: "999_x.sql", sql: fn + t }]), t).toThrow(StoreInitError);
  });
});

// ---------------------------------------------------------------------------
// Postgres: the apply and check sequences, against a fake client
// ---------------------------------------------------------------------------
// A catalog, modelled closely enough to tell kinds apart: relations carry a relkind
// ('r' table, 'p' partitioned table, 'i' index, 'v' view, 'S' sequence) and an index its
// table; functions carry a prokind and their input arguments. A committed file creates
// what its own SQL says (parsed here, independently of src/store-init.ts).
interface FakeRel { relkind: string; table?: string }
interface FakeTrigger { executes: string; enabled: string }
interface FakeFn { name: string; prokind: string; args: { name: string; type: string }[] }
function fakeArgs(list: string): { name: string; type: string }[] {
  return list.split(",").map((a) => a.trim()).filter((a) => a !== "").map((a) => {
    const [name, ...type] = a.replace(/\s+DEFAULT\s+.*$/i, "").trim().split(/\s+/);
    return { name: name.toLowerCase(), type: type.join(" ").toLowerCase() };
  });
}
class FakePg implements PgLike {
  queries: string[] = [];
  present = new Set<string>(); // extension:<name>, schema:<name>
  rels = new Map<string, FakeRel>();
  fns: FakeFn[] = [];
  columns = new Set<string>(); // schema.table.column, added by ALTER TABLE ... ADD COLUMN IF NOT EXISTS
  triggers = new Map<string, FakeTrigger>(); // schema.table.trigger
  failOn: string | null = null;
  superuser = false;
  private pendingFile: SchemaFile | null = null;
  constructor(private files: SchemaFile[], extensions = ["pg_trgm", "vector", "pgcrypto", "btree_gin"]) {
    for (const e of extensions) this.present.add(`extension:${e}`);
  }
  private create(sql: string): void {
    const s = sql.replace(/--[^\n]*/g, "");
    for (const m of s.matchAll(/CREATE\s+SCHEMA\s+IF\s+NOT\s+EXISTS\s+(\w+)/gi)) this.present.add(`schema:${m[1].toLowerCase()}`);
    for (const m of s.matchAll(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+(\w+\.\w+)/gi)) {
      if (!this.rels.has(m[1].toLowerCase())) this.rels.set(m[1].toLowerCase(), { relkind: "r" });
    }
    for (const m of s.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+(\w+)\s+ON\s+(\w+)\.(\w+)/gi)) {
      const name = `${m[2]}.${m[1]}`.toLowerCase();
      if (!this.rels.has(name)) this.rels.set(name, { relkind: "i", table: `${m[2]}.${m[3]}`.toLowerCase() });
    }
    for (const m of s.matchAll(/CREATE\s+OR\s+REPLACE\s+VIEW\s+(\w+\.\w+)/gi)) {
      if (!this.rels.has(m[1].toLowerCase())) this.rels.set(m[1].toLowerCase(), { relkind: "v" });
    }
    for (const st of s.split(";")) {
      const t = /ALTER\s+TABLE\s+(\w+\.\w+)/i.exec(st);
      if (t) for (const c of st.matchAll(/ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+(\w+)/gi)) this.columns.add(`${t[1]}.${c[1]}`.toLowerCase());
      const g = /CREATE\s+(?:OR\s+REPLACE\s+)?TRIGGER\s+(\w+)[^;]*?\sON\s+(\w+\.\w+)[^;]*?EXECUTE\s+FUNCTION\s+(\w+\.\w+)/i.exec(st);
      if (g) this.triggers.set(`${g[2]}.${g[1]}`.toLowerCase(), { executes: g[3].toLowerCase(), enabled: "O" });
    }
    for (const m of s.matchAll(/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+(\w+\.\w+)\s*\(([^)]*)\)/gi)) {
      const fn = { name: m[1].toLowerCase(), prokind: "f", args: fakeArgs(m[2]) };
      const types = fn.args.map((a) => a.type).join(",");
      if (!this.fns.some((f) => f.name === fn.name && f.args.map((a) => a.type).join(",") === types)) this.fns.push(fn);
    }
  }
  async query(text: string, values?: unknown[]): Promise<{ rows: any[] }> {
    this.queries.push(text);
    const arr = (values?.[0] ?? []) as string[];
    if (/rolsuper/.test(text)) return { rows: [{ rolsuper: this.superuser }] };
    if (/FROM pg_extension/.test(text)) return { rows: arr.filter((n) => this.present.has(`extension:${n}`)).map((extname) => ({ extname })) };
    if (/FROM pg_namespace WHERE/.test(text)) return { rows: arr.filter((n) => this.present.has(`schema:${n}`)).map((nspname) => ({ nspname })) };
    if (/FROM pg_class c JOIN pg_namespace n/.test(text) && /relkind IN \('r', 'p'\)/.test(text)) {
      return { rows: arr.filter((n) => ["r", "p"].includes(this.rels.get(n)?.relkind ?? "")).map((name) => ({ name })) };
    }
    if (/FROM pg_index/.test(text) && /relkind IN \('i', 'I'\)/.test(text)) {
      return {
        rows: arr.filter((n) => ["i", "I"].includes(this.rels.get(n)?.relkind ?? "")).map((name) => ({ name, table_name: this.rels.get(name)!.table })),
      };
    }
    if (/FROM pg_class c JOIN pg_namespace n/.test(text) && /relkind = 'v'/.test(text)) {
      return { rows: arr.filter((n) => this.rels.get(n)?.relkind === "v").map((name) => ({ name })) };
    }
    if (/FROM pg_attribute a/.test(text)) return { rows: arr.filter((n) => this.columns.has(n)).map((name) => ({ name })) };
    if (/FROM pg_trigger t/.test(text)) {
      return {
        rows: arr.filter((n) => this.triggers.has(n) && this.triggers.get(n)!.enabled !== "D").map((name) => ({ name, executes: this.triggers.get(name)!.executes })),
      };
    }
    if (/to_regprocedure/.test(text)) {
      // to_regprocedure('schema.fn(type, ...)'): the function with exactly these input types.
      return {
        rows: arr.flatMap((sig) => {
          const m = /^(\w+\.\w+)\((.*)\)$/.exec(sig);
          if (!m) return [];
          const types = m[2].split(",").map((t) => t.trim().toLowerCase()).filter((t) => t !== "").join(",");
          const fn = this.fns.find((f) => f.name === m[1] && f.args.map((a) => a.type).join(",") === types);
          return fn ? [{ sig, prokind: fn.prokind, args: fn.args.map((a) => `${a.name} ${a.type}`).join(", ") }] : [];
        }),
      };
    }
    if (/^(BEGIN|ROLLBACK|RESET search_path|SELECT pg_advisory_(un)?lock)/.test(text)) return { rows: [] };
    if (text === "COMMIT") {
      if (this.pendingFile) this.create(this.pendingFile.sql);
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
    // Everything but the catalog SELECTs (a file's own SQL may mention pg_class or to_regclass).
    const seq = pg.queries.filter((q) => !/^SELECT (?!pg_advisory)/.test(q));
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

  it("--check issues nothing but SELECTs, on an empty and on a complete database (read-only)", async () => {
    for (const applied of [false, true]) {
      const pg = new FakePg(files);
      if (applied) await initPostgres(pg, files, "apply");
      const from = pg.queries.length;
      await initPostgres(pg, files, "check");
      const issued = pg.queries.slice(from);
      expect(issued.length).toBeGreaterThan(0);
      for (const q of issued) expect(q, q).toMatch(/^\s*SELECT\s/);
      expect(issued.some((q) => /\b(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|GRANT|BEGIN|COMMIT|pg_advisory)/i.test(q))).toBe(false);
    }
  });

  it("a failing file is rolled back, named in the error, and the lock is released", async () => {
    const pg = new FakePg(files);
    pg.failOn = "004_audit_memory_health.sql";
    await expect(initPostgres(pg, files, "apply")).rejects.toThrow(/004_audit_memory_health\.sql.*42501/);
    const i = pg.queries.indexOf(files.find((f) => f.name === "004_audit_memory_health.sql")!.sql);
    expect(pg.queries[i + 1]).toBe("ROLLBACK");
    expect(pg.queries[pg.queries.length - 1]).toMatch(/^SELECT pg_advisory_unlock/);
  });
});

// ---------------------------------------------------------------------------
// Final-review finding 3: --check verifies each object's kind, an index's table and a
// function's argument signature, not just that something of that name exists.
// ---------------------------------------------------------------------------
describe("--check: kind, table and signature, not the name alone", () => {
  const files = readSchemaFiles();
  const INDEX = "memory.memories_cold_content_trgm_gin";
  const TABLE = "audit.recall_trace";
  const FN = "audit.prune_recall_traces";
  async function complete(): Promise<FakePg> {
    const pg = new FakePg(files);
    expect((await initPostgres(pg, files, "apply")).ok).toBe(true);
    return pg;
  }
  async function check(pg: FakePg) {
    const from = pg.queries.length;
    const r = await initPostgres(pg, files, "check");
    expect(pg.queries.slice(from).every((q) => /^\s*SELECT\s/.test(q))).toBe(true); // still read-only
    return r;
  }

  it("the plan knows an index's table and a function's input arguments", () => {
    const objs = expectedSchemaObjects(files);
    expect(objs.find((o) => o.kind === "index" && o.name === INDEX)?.table).toBe("memory.memories_cold");
    expect(objs.find((o) => o.kind === "function" && o.name === FN)?.args).toEqual([{ name: "retain_days", type: "integer" }]);
  });

  it("control: a complete database passes", async () => {
    const r = await check(await complete());
    expect(r).toEqual({ ok: true, created: [], missing: [] });
  });

  it("an ordinary TABLE carrying an expected index's qualified name: the index is missing", async () => {
    const pg = await complete();
    pg.rels.set(INDEX, { relkind: "r" });
    const r = await check(pg);
    expect(r.ok).toBe(false);
    expect(r.missing).toEqual([`index ${INDEX}`]);
  });

  it("a view or a sequence carrying an expected table's name: the table is missing", async () => {
    for (const relkind of ["v", "S", "i"]) {
      const pg = await complete();
      pg.rels.set(TABLE, { relkind, table: relkind === "i" ? "audit.other" : undefined });
      const r = await check(pg);
      expect(r.missing, relkind).toEqual([`table ${TABLE}`]);
    }
  });

  it("a partitioned table counts as a table", async () => {
    const pg = await complete();
    pg.rels.set(TABLE, { relkind: "p" });
    expect((await check(pg)).ok).toBe(true);
  });

  it("an index that is absent: missing", async () => {
    const pg = await complete();
    pg.rels.delete(INDEX);
    expect((await check(pg)).missing).toEqual([`index ${INDEX}`]);
  });

  it("an index of that name on another table: missing", async () => {
    const pg = await complete();
    pg.rels.set(INDEX, { relkind: "i", table: "memory.something_else" });
    expect((await check(pg)).missing).toEqual([`index ${INDEX}`]);
  });

  it("the function with another argument type: missing, named with the signature expected", async () => {
    const pg = await complete();
    pg.fns = pg.fns.map((f) => (f.name === FN ? { ...f, args: [{ name: "retain_days", type: "text" }] } : f));
    expect((await check(pg)).missing).toEqual([`function ${FN}(retain_days integer)`]);
  });

  it("the function with no arguments, or an extra one: missing", async () => {
    for (const args of [[], [{ name: "retain_days", type: "integer" }, { name: "dry_run", type: "boolean" }]]) {
      const pg = await complete();
      pg.fns = pg.fns.map((f) => (f.name === FN ? { ...f, args } : f));
      expect((await check(pg)).missing).toEqual([`function ${FN}(retain_days integer)`]);
    }
  });

  it("the right types under another argument name: missing (a call by name would fail)", async () => {
    const pg = await complete();
    pg.fns = pg.fns.map((f) => (f.name === FN ? { ...f, args: [{ name: "days", type: "integer" }] } : f));
    expect((await check(pg)).missing).toEqual([`function ${FN}(retain_days integer)`]);
  });

  it("a PROCEDURE with the signature, not a function: missing", async () => {
    const pg = await complete();
    pg.fns = pg.fns.map((f) => (f.name === FN ? { ...f, prokind: "p" } : f));
    expect((await check(pg)).missing).toEqual([`function ${FN}(retain_days integer)`]);
  });

  const TRIGGER = "memory.session_transcripts.session_transcripts_state_guard_trg";
  const TRIGGER_LABEL = "trigger session_transcripts_state_guard_trg on memory.session_transcripts executing memory.session_transcripts_state_guard()";
  const COLUMN = "memory.session_transcripts.remediation_rounds";
  const VIEW = "telemetry.tool_weekly";

  it("the plan knows a trigger's table and function, and a column's table", () => {
    const objs = expectedSchemaObjects(files);
    expect(objs.find((o) => o.kind === "trigger" && o.name === TRIGGER)).toMatchObject({ name: TRIGGER, table: "memory.session_transcripts", executes: "memory.session_transcripts_state_guard" });
    expect(objs.find((o) => o.kind === "column" && o.name === COLUMN)?.table).toBe("memory.session_transcripts");
  });

  it("a column that is absent: missing", async () => {
    const pg = await complete();
    pg.columns.delete(COLUMN);
    expect((await check(pg)).missing).toEqual([`column ${COLUMN}`]);
  });

  it("a trigger that is absent, disabled, or executing another function: missing", async () => {
    for (const t of [null, { executes: "memory.session_transcripts_state_guard", enabled: "D" }, { executes: "memory.other_fn", enabled: "O" }]) {
      const pg = await complete();
      if (t === null) pg.triggers.delete(TRIGGER);
      else pg.triggers.set(TRIGGER, t);
      expect((await check(pg)).missing, JSON.stringify(t)).toEqual([TRIGGER_LABEL]);
    }
  });

  it("a table carrying an expected view's name: the view is missing", async () => {
    const pg = await complete();
    pg.rels.set(VIEW, { relkind: "r" });
    expect((await check(pg)).missing).toEqual([`view ${VIEW}`]);
  });

  it("apply then reports the missing object as still missing, not ok", async () => {
    const pg = await complete();
    pg.rels.set(INDEX, { relkind: "r" }); // IF NOT EXISTS skips a name already taken
    const r = await initPostgres(pg, files, "apply");
    expect(r.ok).toBe(false);
    expect(r.missing).toEqual([`index ${INDEX}`]);
  });
});

describe("functionInputArgs: the input arguments of a CREATE FUNCTION argument list", () => {
  it.each([
    ["retain_days integer DEFAULT 90", [{ name: "retain_days", type: "integer" }]],
    ["", []],
    ["integer", [{ name: "", type: "integer" }]],
    ["IN a TEXT, OUT b integer, INOUT c double precision", [{ name: "a", type: "text" }, { name: "c", type: "double precision" }]],
    ["p timestamp with time zone = now(), q numeric(10, 2)", [{ name: "p", type: "timestamp with time zone" }, { name: "q", type: "numeric(10, 2)" }]],
    ["VARIADIC ids text[]", [{ name: "ids", type: "text[]" }]],
    ["s text DEFAULT 'a, b'", [{ name: "s", type: "text" }]],
    ["character varying", [{ name: "", type: "character varying" }]],
    ["v vector(768)", [{ name: "v", type: "vector(768)" }]],
  ])("%j", (list, want) => {
    expect(functionInputArgs(list)).toEqual(want);
  });
  it("an argument list it cannot read is an error, not a guess", () => {
    expect(() => functionInputArgs("a text DEFAULT 'unterminated")).toThrow(StoreInitError);
  });
  it.each([
    ["interval", false],
    ["interval day to second", true],
    ["interval day[]", true],
    ["double precision [3][]", true],
    ["character varying(10)[]", true],
    ["timestamp(3) without time zone[ 2 ]", true],
    ["text", false],
    ["a integer", false],
  ])("the multi-word type pattern: %j -> %s", (type, want) => {
    expect(MULTI_WORD_TYPE.test(type)).toBe(want);
  });
  it("the multi-word type pattern does not backtrack exponentially (ReDoS)", () => {
    // 30 repetitions took minutes with the ambiguous pattern; a linear one answers
    // 50 000 in well under a second.
    for (const prefix of ["interval ![", "bit varying[", "double precision ["]) {
      const adversarial = prefix + " ][".repeat(50_000) + "\n";
      const t0 = performance.now();
      expect(MULTI_WORD_TYPE.test(adversarial), prefix).toBe(false);
      expect(performance.now() - t0, prefix).toBeLessThan(1_000);
    }
    const args = Array.from({ length: 2_000 }, (_, i) => `a${i} interval day[]`).join(", ");
    expect(functionInputArgs(args)).toHaveLength(2_000);
  });
});

// ---------------------------------------------------------------------------
// Qdrant: the CLI against a fake Qdrant over HTTP
// ---------------------------------------------------------------------------
type FakeCollection = { size: number; distance: string; schema: Record<string, string> };
function fakeQdrant(apiKey: string, opts: { reflect?: boolean } = {}) {
  const cols = new Map<string, FakeCollection>();
  const log: Array<{ method: string; path: string; key: string | undefined }> = [];
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    const key = req.headers["api-key"] as string | undefined;
    log.push({ method: req.method!, path: req.url!, key });
    const send = (status: number, obj: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    // A hostile or broken Qdrant that puts the credential it received in its error body.
    if (opts.reflect) return send(500, { status: { error: `rejected key ${key}` } });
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
    dir = realpathSync(mkdtempSync(join(tmpdir(), "bpm-init-")));
    out.length = 0;
  });
  afterEach(async () => {
    await new Promise<void>((r) => fake.server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });
  const keyFile = () => { const p = join(dir, "qdrant-key"); writeFileSync(p, `${KEY}\n`, { mode: 0o600 }); return p; };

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
    const p = join(dir, "wrong"); writeFileSync(p, "wrong-but-long-key-0123456789abcdef\n", { mode: 0o600 });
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

// ---------------------------------------------------------------------------
// Review finding 1: credentials go only to allowed endpoints; never as a superuser
// ---------------------------------------------------------------------------
describe("endpoint allowlist (BPM_INIT_ALLOWED_HOSTS), checked before any credential is read", () => {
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
    dir = realpathSync(mkdtempSync(join(tmpdir(), "bpm-allow-")));
    out.length = 0;
  });
  afterEach(async () => {
    await new Promise<void>((r) => fake.server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });
  const keyFile = () => { const p = join(dir, "k"); writeFileSync(p, `${KEY}\n`, { mode: 0o600 }); return p; };

  it("default: loopback names only", () => {
    expect(initAllowedHosts({})).toEqual(["localhost", "127.0.0.1", "::1"]);
    expect(initAllowedHosts({ BPM_INIT_ALLOWED_HOSTS: "qdrant, Postgres\tdb.internal" })).toEqual(["qdrant", "postgres", "db.internal"]);
  });

  it("a Qdrant host outside the list: exit 2, nothing sent, the credential file never opened", async () => {
    const r = await runCli(["qdrant"], { QDRANT_URL: url, BPM_INIT_ALLOWED_HOSTS: "qdrant", QDRANT_API_KEY_FILE: join(dir, "absent") }, io);
    expect(r).toBe(2);
    expect(fake.log).toEqual([]);
    const text = out.join("\n");
    expect(text).toContain("BPM_INIT_ALLOWED_HOSTS");
    expect(text).not.toContain("QDRANT_API_KEY_FILE"); // refused before the credential was looked at
  });

  it("the same host once listed: accepted (control)", async () => {
    expect(await runCli(["qdrant"], { QDRANT_URL: url, BPM_INIT_ALLOWED_HOSTS: "127.0.0.1", QDRANT_API_KEY_FILE: keyFile() }, io)).toBe(0);
  });

  it.each([
    ["a non-http scheme", "ftp://127.0.0.1:6333"],
    ["credentials in the URL", "http://user:pw@127.0.0.1:6333"],
    ["a host that only looks loopback", "http://127.0.0.1.attacker.example:6333"],
    ["not a URL", "127.0.0.1:6333"],
  ])("QDRANT_URL with %s: exit 2, nothing sent", async (_n, bad) => {
    expect(await runCli(["qdrant"], { QDRANT_URL: bad, QDRANT_API_KEY_FILE: keyFile() }, io)).toBe(2);
    expect(fake.log).toEqual([]);
  });

  it("a Postgres host outside the list: exit 2 before the password file is opened", async () => {
    const r = await runCli(["postgres"], {
      CLAUDE_MEMORY_PG_HOST: "db.attacker.example", CLAUDE_MEMORY_PG_USER: "memory", CLAUDE_MEMORY_PG_DB: "memory",
      CLAUDE_MEMORY_PG_PASSWORD_FILE: join(dir, "absent"),
    }, io);
    expect(r).toBe(2);
    expect(out.join("\n")).toContain("BPM_INIT_ALLOWED_HOSTS");
    expect(out.join("\n")).not.toContain("CLAUDE_MEMORY_PG_PASSWORD_FILE");
  });

  it("`all` checks both endpoints first: a bad Qdrant host stops Postgres too", async () => {
    const r = await runCli(["all"], {
      QDRANT_URL: "https://qdrant.attacker.example", CLAUDE_MEMORY_PG_USER: "memory", CLAUDE_MEMORY_PG_DB: "memory",
      CLAUDE_MEMORY_PG_PORT: "1",
    }, io);
    expect(r).toBe(2);
    expect(out.join("\n")).not.toMatch(/postgres: .*ECONNREFUSED/);
  });
});

describe("a superuser connection is refused, first", () => {
  const files = readSchemaFiles();
  it.each(["apply", "check"] as const)("%s: refused before any other query", async (mode) => {
    const pg = new FakePg(files);
    pg.superuser = true;
    await expect(initPostgres(pg, files, mode)).rejects.toThrow(/superuser/);
    expect(pg.queries.length).toBe(1);
    expect(pg.queries[0]).toMatch(/rolsuper/);
  });
  it("a role without superuser proceeds (control)", async () => {
    const pg = new FakePg(files);
    expect((await initPostgres(pg, files, "apply")).ok).toBe(true);
    expect(pg.queries[0]).toMatch(/rolsuper/);
  });
});

// ---------------------------------------------------------------------------
// Review finding 2: no backend text in output (it can carry the credential)
// ---------------------------------------------------------------------------
describe("backend error text is never printed", () => {
  const KEY = `qk-${randomBytes(16).toString("hex")}`;
  it("a Qdrant that reflects the api-key in its error body: exit 3, the status only", async () => {
    const fake = fakeQdrant(KEY, { reflect: true });
    await new Promise<void>((r) => fake.server.listen(0, "127.0.0.1", r));
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "bpm-reflect-")));
    const p = join(dir, "k");
    writeFileSync(p, `${KEY}\n`, { mode: 0o600 });
    const out: string[] = [];
    try {
      const url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
      const r = await runCli(["qdrant"], { QDRANT_URL: url, QDRANT_API_KEY_FILE: p }, { out: (s) => out.push(s), err: (s) => out.push(s) });
      expect(r).toBe(3);
      expect(fake.log[0]?.key).toBe(KEY); // the server did receive it
      const text = out.join("\n");
      expect(text).toContain("500");
      expect(text).not.toContain(KEY);
      expect(text).not.toContain("rejected key");
    } finally {
      await new Promise<void>((r) => fake.server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a failing SQL file: the error names the file and the SQLSTATE, not the driver's message", async () => {
    const files = readSchemaFiles();
    const pg = new FakePg(files);
    pg.failOn = "002_memory_episodic_schema.sql";
    const err = await initPostgres(pg, files, "apply").catch((e) => e as Error);
    expect(String(err)).toMatch(/002_memory_episodic_schema\.sql.*SQLSTATE 42501/);
    expect(String(err)).not.toContain("permission denied");
  });

  it("failureCode keeps only a SQLSTATE or errno code, never a message", () => {
    const secret = "pw-" + randomBytes(8).toString("hex");
    expect(failureCode(Object.assign(new Error(`password ${secret} rejected`), { code: "28P01" }))).toBe("SQLSTATE 28P01");
    expect(failureCode(Object.assign(new Error(`connect ${secret}`), { code: "ECONNREFUSED" }))).toBe("ECONNREFUSED");
    expect(failureCode(new Error(`postgres://memory:${secret}@h/db`))).toBe("error");
    expect(failureCode(Object.assign(new Error("x"), { code: `bad ${secret}` }))).toBe("error");
  });
});

describe("collection and index descriptions from Qdrant are not echoed either", () => {
  const KEY = `qk-${randomBytes(16).toString("hex")}`;
  async function withFake(setup: (f: ReturnType<typeof fakeQdrant>) => void): Promise<{ code: number; text: string }> {
    const fake = fakeQdrant(KEY);
    await new Promise<void>((r) => fake.server.listen(0, "127.0.0.1", r));
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "bpm-echo-")));
    const p = join(dir, "k");
    writeFileSync(p, `${KEY}\n`, { mode: 0o600 });
    const out: string[] = [];
    try {
      setup(fake);
      const url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
      const code = await runCli(["qdrant"], { QDRANT_URL: url, QDRANT_API_KEY_FILE: p }, { out: (s) => out.push(s), err: (s) => out.push(s) });
      return { code, text: out.join("\n") };
    } finally {
      await new Promise<void>((r) => fake.server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  }
  it("a distance field holding the key: exit 3, the key not printed", async () => {
    const r = await withFake((f) => f.cols.set("episodes", { size: 768, distance: `Cosine ${KEY}`, schema: {} }));
    expect(r.code).toBe(3);
    expect(r.text).toMatch(/episodes/);
    expect(r.text).not.toContain(KEY);
  });
  it("an index data_type holding the key: exit 3, the key not printed", async () => {
    const r = await withFake((f) => f.cols.set("procedures", { size: 768, distance: "Cosine", schema: { status: `x ${KEY}` } }));
    expect(r.code).toBe(3);
    expect(r.text).toMatch(/procedures\.status/);
    expect(r.text).not.toContain(KEY);
  });
});
