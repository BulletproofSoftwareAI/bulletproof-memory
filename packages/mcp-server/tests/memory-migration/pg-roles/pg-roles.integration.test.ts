// init/init-pg-roles.sh + init/pg-roles.sql against a live PostgreSQL with pgvector (AMG P2
// item 8): the app and n8n roles have no DDL rights, the journal is append-only to the app,
// and the journal role can restore a dropped trigger. Runs only when BPM_INIT_IT_PG_HOST is
// set (CI's postgres-schema job, which also needs psql on PATH; PSQL overrides the command).
// It uses its own database and roles, so it can run beside the store-init tests.
//
//   control   the shared superuser every service used before can do all of the DDL below,
//             so the refusals are the roles' doing, not the test's.
//   app       rows yes; CREATE/ALTER/DROP/TRUNCATE/TRIGGER/TEMP no, in every schema; journal
//             INSERT yes, UPDATE refused by the guard, DELETE and TRUNCATE refused by privilege.
//   n8n       nothing in the memory schemas; creates and alters its own tables in public,
//             including the ones it made while it ran as the superuser.
//   journal   owns the journal, restores a trigger the superuser dropped, reads the cold tier,
//             creates nothing.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client, Pool } from "pg";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readSchemaFiles } from "../../../src/store-init.js";
import { PgJournal } from "../../../src/memory-journal.js";

const E = process.env;
const enabled = !!E.BPM_INIT_IT_PG_HOST;
const host = E.BPM_INIT_IT_PG_HOST ?? "";
const port = Number(E.BPM_INIT_IT_PG_PORT ?? "5432");
const SUPER = E.BPM_INIT_IT_PG_SUPERUSER ?? "memory";
const SUPERPASS = E.BPM_INIT_IT_PG_SUPERPASS ?? "";
const DB = "bpm_roles_it";
const APP = "bpm_roles_it_app";
const N8N = "bpm_roles_it_n8n";
const JOURNAL = "bpm_roles_it_journal";
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
const SCRIPT = join(REPO, "init", "init-pg-roles.sh");
const SCHEMAS = ["public", "audit", "memory", "operational", "telemetry"];

let dir = "";
let envFile = "";
let scriptOut = "";
const pw = (name: string) => {
  const line = readFileSync(envFile, "utf8").split("\n").filter((l) => l.startsWith(`${name}=`)).at(-1) ?? "";
  return line.slice(name.length + 1);
};

async function as(user: string, password: string): Promise<Client> {
  const c = new Client({ host, port, user, password, database: DB });
  await c.connect();
  return c;
}

async function denied(c: Client, sql: string): Promise<string> {
  try {
    await c.query(sql);
  } catch (err) {
    return (err as { code?: string }).code ?? "error";
  }
  return "allowed";
}

function runScript(): string {
  return execFileSync("bash", [SCRIPT, "--local", envFile], {
    env: { PATH: E.PATH ?? "", HOME: E.HOME ?? "", PGHOST: host, PGPORT: String(port), ...(E.PSQL ? { PSQL: E.PSQL } : {}), ...(E.PSQL_CONTAINER ? { PSQL_CONTAINER: E.PSQL_CONTAINER } : {}) },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe.skipIf(!enabled)("init/init-pg-roles.sh against a live PostgreSQL", () => {
  beforeAll(async () => {
    const su = new Client({ host, port, user: SUPER, password: SUPERPASS, database: "postgres" });
    await su.connect();
    try {
      await su.query(`DROP DATABASE IF EXISTS ${DB}`);
      for (const r of [APP, N8N, JOURNAL]) {
        const exists = await su.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [r]);
        if (exists.rowCount) { await su.query(`DROP OWNED BY ${r}`); await su.query(`DROP ROLE ${r}`); }
      }
      await su.query(`CREATE DATABASE ${DB}`);
    } finally {
      await su.end();
    }
    // The schema as the postgres image applies it (as the superuser), and the tables n8n made
    // while it ran as the superuser.
    const db = new Client({ host, port, user: SUPER, password: SUPERPASS, database: DB });
    await db.connect();
    try {
      for (const f of readSchemaFiles()) await db.query(f.sql);
      await db.query("CREATE TYPE public.n8n_status AS ENUM ('new', 'done')");
      await db.query("CREATE TABLE public.workflow_entity (id serial PRIMARY KEY, name text, status public.n8n_status)");
      await db.query("INSERT INTO public.workflow_entity (name) VALUES ('w1')");
    } finally {
      await db.end();
    }
    dir = mkdtempSync(join(tmpdir(), "bpm-roles-it-"));
    envFile = join(dir, ".env");
    writeFileSync(envFile, [
      `MEMPG_USER=${SUPER}`, `MEMPG_PASSWORD=${SUPERPASS}`, `MEMPG_DB=${DB}`,
      `MEMPG_APP_USER=${APP}`, `MEMPG_N8N_USER=${N8N}`, `MEMPG_JOURNAL_USER=${JOURNAL}`, "",
    ].join("\n"), { mode: 0o600 });
    scriptOut = runScript();
  }, 60_000);

  afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("writes a password for each role, prints none, and summarises the roles", () => {
    for (const n of ["MEMPG_APP_PASSWORD", "MEMPG_N8N_PASSWORD", "MEMPG_JOURNAL_PASSWORD"]) {
      expect(pw(n)).toMatch(/^[0-9a-f]{64}$/);
      expect(scriptOut).not.toContain(pw(n));
    }
    expect(scriptOut).toContain(`roles ready: app=${APP} n8n=${N8N} journal=${JOURNAL}`);
  });

  it("control: the superuser every service shared before can do the DDL the roles cannot", async () => {
    const c = await as(SUPER, SUPERPASS);
    try {
      await c.query("BEGIN");
      expect(await denied(c, "CREATE TABLE memory.ctl_probe (x int)")).toBe("allowed");
      expect(await denied(c, "DROP TRIGGER journal_no_truncate ON memory.journal")).toBe("allowed");
      await c.query("ROLLBACK");
    } finally {
      await c.end();
    }
  });

  it("app: not a superuser, owns nothing, can create in no schema and not in the database", async () => {
    const c = await as(APP, pw("MEMPG_APP_PASSWORD"));
    try {
      const r = await c.query(`SELECT rolsuper, rolcreatedb, rolcreaterole,
          has_database_privilege(current_user, current_database(), 'CREATE') AS db_create,
          has_database_privilege(current_user, current_database(), 'TEMP') AS db_temp,
          (SELECT count(*)::int FROM pg_class WHERE relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)) AS owned
        FROM pg_roles WHERE rolname = current_user`);
      expect(r.rows[0]).toEqual({ rolsuper: false, rolcreatedb: false, rolcreaterole: false, db_create: false, db_temp: false, owned: 0 });
      for (const s of SCHEMAS) {
        const p = await c.query("SELECT has_schema_privilege(current_user, $1, 'CREATE') AS c", [s]);
        expect(p.rows[0].c, s).toBe(false);
      }
    } finally {
      await c.end();
    }
  });

  it("app: every DDL statement is refused (42501); rows are read and written", async () => {
    const c = await as(APP, pw("MEMPG_APP_PASSWORD"));
    try {
      for (const s of SCHEMAS) expect(await denied(c, `CREATE TABLE ${s}.ddl_probe (x int)`), s).toBe("42501");
      const ddl = [
        "CREATE SCHEMA ddl_probe",
        "CREATE TEMP TABLE ddl_probe (x int)",
        "ALTER TABLE memory.memories_cold ADD COLUMN ddl_probe int",
        "CREATE INDEX ddl_probe ON memory.memories_cold (qdrant_id)",
        "DROP TABLE memory.memories_cold",
        "TRUNCATE memory.memories_cold",
        "CREATE FUNCTION memory.ddl_probe() RETURNS int LANGUAGE sql AS 'SELECT 1'",
        "DROP TRIGGER journal_no_truncate ON memory.journal",
        "ALTER TABLE memory.journal DISABLE TRIGGER ALL",
        "CREATE TRIGGER ddl_probe BEFORE INSERT ON memory.memories_cold FOR EACH ROW EXECUTE FUNCTION memory.journal_append_only()",
        "TRUNCATE memory.journal",
        "DELETE FROM memory.journal",
        "INSERT INTO memory.journal_anchor (seq, entry_hash) VALUES (1, 'x')",
        "ALTER TABLE operational.audit_log OWNER TO CURRENT_USER",
      ];
      for (const sql of ddl) expect(await denied(c, sql), sql).toBe("42501");
      // Rows: the tables the server writes.
      expect(await denied(c, "SELECT count(*) FROM memory.memories_cold")).toBe("allowed");
      expect(await denied(c, "UPDATE memory.memories_cold SET payload = payload WHERE false")).toBe("allowed");
      expect(await denied(c, "DELETE FROM memory.memories_cold WHERE false")).toBe("allowed");
      expect(await denied(c, "SELECT count(*) FROM telemetry.sessions")).toBe("allowed");
      expect(await denied(c, "SELECT audit.prune_recall_traces(36500)")).toBe("allowed");
      // n8n's store is not the app's.
      expect(await denied(c, "SELECT * FROM public.workflow_entity")).toBe("42501");
    } finally {
      await c.end();
    }
  });

  it("app: the journal is append-only (inline journaling appends; UPDATE is not granted)", async () => {
    const pool = new Pool({ host, port, user: APP, password: pw("MEMPG_APP_PASSWORD"), database: DB, max: 1 });
    try {
      const j = new PgJournal(pool);
      expect(await j.append([{ memory_id: "00000000-0000-4000-8000-000000000001", op: "put", content_hash: "a".repeat(64) }], "inline", "it")).toBe(1);
      await expect(pool.query("UPDATE memory.journal SET actor = 'x'")).rejects.toThrow(/permission denied for table journal/);
      expect(await j.guardStatus()).toEqual([]);
    } finally {
      await pool.end();
    }
  });

  it("app: the audit mirror and the security events are append-only (AMG P2 item 12: INSERT yes, UPDATE/DELETE/TRUNCATE no)", async () => {
    const c = await as(APP, pw("MEMPG_APP_PASSWORD"));
    try {
      const id = "00000000-0000-4000-8000-0000000000e1";
      await c.query("INSERT INTO operational.audit_log (id, qdrant_id, action, payload) VALUES ($1::uuid, $2::text, 'store', '{}'::jsonb)", [id, id]);
      await c.query("INSERT INTO audit.security_events (id, ts, kind, action, flagged, payload) VALUES ($1, now(), 'guard_decision', 'block', true, '{}'::jsonb)", [id]);
      for (const t of ["operational.audit_log", "audit.security_events"]) {
        expect(await denied(c, `UPDATE ${t} SET payload = '{"x":1}'::jsonb`), t).toBe("42501");
        expect(await denied(c, `DELETE FROM ${t}`), t).toBe("42501");
        expect(await denied(c, `TRUNCATE ${t}`), t).toBe("42501");
      }
    } finally {
      await c.end();
    }
    // The trigger refuses the superuser too (P0001 from audit.append_only()), so the refusal
    // above is not only a missing grant.
    const su = await as(SUPER, SUPERPASS);
    try {
      for (const t of ["operational.audit_log", "audit.security_events"]) {
        await expect(su.query(`DELETE FROM ${t}`)).rejects.toThrow(/audit table is append-only: DELETE refused/);
        await expect(su.query(`TRUNCATE ${t}`)).rejects.toThrow(/audit table is append-only: TRUNCATE refused/);
      }
    } finally {
      await su.end();
    }
  });

  it("n8n: no access to the memory schemas, no DDL there; its own public tables (made as the superuser) are its own", async () => {
    const c = await as(N8N, pw("MEMPG_N8N_PASSWORD"));
    try {
      for (const s of ["audit", "memory", "operational", "telemetry"]) {
        expect(await denied(c, `CREATE TABLE ${s}.ddl_probe (x int)`), s).toBe("42501");
        const p = await c.query("SELECT has_schema_privilege(current_user, $1, 'USAGE') AS u, has_schema_privilege(current_user, $1, 'CREATE') AS c", [s]);
        expect(p.rows[0], s).toEqual({ u: false, c: false });
      }
      expect(await denied(c, "SELECT count(*) FROM memory.memories_cold")).toBe("42501");
      expect(await denied(c, "SELECT count(*) FROM memory.journal")).toBe("42501");
      expect(await denied(c, "CREATE SCHEMA ddl_probe")).toBe("42501");
      const r = await c.query("SELECT rolsuper, has_database_privilege(current_user, current_database(), 'CREATE') AS db_create FROM pg_roles WHERE rolname = current_user");
      expect(r.rows[0]).toEqual({ rolsuper: false, db_create: false });
      // n8n runs its own migrations in public.
      expect(await denied(c, "ALTER TABLE public.workflow_entity ADD COLUMN migrated boolean")).toBe("allowed");
      expect(await denied(c, "INSERT INTO public.workflow_entity (name, status) VALUES ('w2', 'done')")).toBe("allowed");
      expect(await denied(c, "CREATE TABLE public.execution_entity (id serial PRIMARY KEY)")).toBe("allowed");
      expect(await denied(c, "ALTER TYPE public.n8n_status ADD VALUE IF NOT EXISTS 'failed'")).toBe("allowed");
    } finally {
      await c.end();
    }
  });

  it("journal: owns the journal, restores a trigger the superuser dropped, reads the cold tier, creates nothing", async () => {
    const su = await as(SUPER, SUPERPASS);
    await su.query("DROP TRIGGER journal_no_truncate ON memory.journal");
    await su.query("ALTER TABLE memory.journal_anchor DISABLE TRIGGER journal_anchor_no_update_delete");
    await su.end();
    const pool = new Pool({ host, port, user: JOURNAL, password: pw("MEMPG_JOURNAL_PASSWORD"), database: DB, max: 1 });
    try {
      const j = new PgJournal(pool);
      expect(await j.guardStatus()).toEqual([
        "trigger journal_no_truncate on memory.journal",
        "trigger journal_anchor_no_update_delete on memory.journal_anchor",
      ]);
      expect(await j.ensureSchema()).toEqual([
        "trigger journal_no_truncate on memory.journal",
        "trigger journal_anchor_no_update_delete on memory.journal_anchor",
      ]);
      expect(await j.guardStatus()).toEqual([]);
      // Even the owner cannot rewrite the journal: the restored guard refuses it.
      await expect(pool.query("UPDATE memory.journal SET actor = 'x'")).rejects.toThrow(/append-only: UPDATE refused/);
      await expect(pool.query("TRUNCATE memory.journal CASCADE")).rejects.toThrow(/append-only: TRUNCATE refused/);
      const owners = await pool.query("SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'memory' AND tablename IN ('journal', 'journal_anchor') ORDER BY 1");
      expect(owners.rows).toEqual([{ tablename: "journal", tableowner: JOURNAL }, { tablename: "journal_anchor", tableowner: JOURNAL }]);
      expect((await pool.query("SELECT count(*)::int AS n FROM memory.memories_cold")).rows[0].n).toBe(0);
      const c = await as(JOURNAL, pw("MEMPG_JOURNAL_PASSWORD"));
      try {
        for (const s of SCHEMAS) expect(await denied(c, `CREATE TABLE ${s}.ddl_probe (x int)`), s).toBe("42501");
        expect(await denied(c, "CREATE OR REPLACE FUNCTION memory.journal_append_only() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$")).toBe("42501");
        expect(await denied(c, "SELECT count(*) FROM memory.episodes")).toBe("42501");
      } finally {
        await c.end();
      }
    } finally {
      await pool.end();
    }
  });

  it("journal: a guard trigger narrowed to UPDATE OF one column is reported and repaired", async () => {
    const pool = new Pool({ host, port, user: JOURNAL, password: pw("MEMPG_JOURNAL_PASSWORD"), database: DB, max: 1 });
    try {
      // The journal role owns the table, so it can narrow its own guard.
      await pool.query(`CREATE OR REPLACE TRIGGER journal_no_update_delete BEFORE UPDATE OF actor OR DELETE ON memory.journal
        FOR EACH ROW EXECUTE FUNCTION memory.journal_append_only()`);
      const j = new PgJournal(pool);
      expect(await j.guardStatus()).toEqual(["trigger journal_no_update_delete on memory.journal"]);
      expect(await j.ensureSchema()).toEqual(["trigger journal_no_update_delete on memory.journal"]);
      expect(await j.guardStatus()).toEqual([]);
      await expect(pool.query("UPDATE memory.journal SET origin = origin")).rejects.toThrow(/append-only: UPDATE refused/);
    } finally {
      await pool.end();
    }
  });

  it("journal: a guard trigger that exists but never fires (ENABLE REPLICA, WHEN (false)) is reported and repaired", async () => {
    const su = await as(SUPER, SUPERPASS);
    await su.query("ALTER TABLE memory.journal ENABLE REPLICA TRIGGER journal_no_truncate");
    await su.query(`CREATE OR REPLACE TRIGGER journal_no_update_delete BEFORE UPDATE OR DELETE ON memory.journal
      FOR EACH ROW WHEN (false) EXECUTE FUNCTION memory.journal_append_only()`);
    await su.end();
    const pool = new Pool({ host, port, user: JOURNAL, password: pw("MEMPG_JOURNAL_PASSWORD"), database: DB, max: 1 });
    try {
      const j = new PgJournal(pool);
      const altered = ["trigger journal_no_update_delete on memory.journal", "trigger journal_no_truncate on memory.journal"];
      expect(await j.guardStatus()).toEqual(altered);
      expect(await j.ensureSchema()).toEqual(altered);
      expect(await j.guardStatus()).toEqual([]);
      await expect(pool.query("UPDATE memory.journal SET actor = 'x'")).rejects.toThrow(/append-only: UPDATE refused/);
      await expect(pool.query("TRUNCATE memory.journal CASCADE")).rejects.toThrow(/append-only: TRUNCATE refused/);
    } finally {
      await pool.end();
    }
  });

  it("a second run is a no-op: passwords kept, exit 0, privileges unchanged", async () => {
    const before = pw("MEMPG_APP_PASSWORD");
    expect(() => { scriptOut = runScript(); }).not.toThrow();
    expect(pw("MEMPG_APP_PASSWORD")).toBe(before);
    const c = await as(APP, before);
    try {
      expect(await denied(c, "CREATE TABLE memory.ddl_probe (x int)")).toBe("42501");
      expect(await denied(c, "SELECT count(*) FROM memory.memories_cold")).toBe("allowed");
    } finally {
      await c.end();
    }
  });
});
