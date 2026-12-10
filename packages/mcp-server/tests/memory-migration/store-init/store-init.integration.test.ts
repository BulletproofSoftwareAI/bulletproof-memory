// bulletproof-memory-init against a live PostgreSQL (with pgvector) and Qdrant.
// Runs only when BPM_INIT_IT_PG_HOST is set; tests/memory-migration/** is outside
// `npm run test:ci`. It performs the documented superuser prerequisite itself
// (docs/ADMINISTRATOR.md, "Initialising the stores without bash"), then runs the
// initialiser as a role WITHOUT superuser, the way the stack's first start does.
//
//   BPM_INIT_IT_PG_HOST, BPM_INIT_IT_PG_PORT     the server
//   BPM_INIT_IT_PG_SUPERUSER, BPM_INIT_IT_PG_SUPERPASS   a superuser for the prerequisite
//   BPM_INIT_IT_QDRANT_URL, BPM_INIT_IT_QDRANT_KEY      optional: a Qdrant to initialise (it must be empty)

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Client } from "pg";
import { realpathSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { runCli, QDRANT_COLLECTIONS } from "../../../src/store-init.js";

const E = process.env;
const enabled = !!E.BPM_INIT_IT_PG_HOST;
const host = E.BPM_INIT_IT_PG_HOST ?? "";
const port = E.BPM_INIT_IT_PG_PORT ?? "5432";
const ROLE = "bpm_init_it";
const DB = "bpm_init_it";
const DB2 = "bpm_init_it_race";
const pass = randomBytes(18).toString("hex");
const lines: string[] = [];
const io = { out: (s: string) => lines.push(s), err: (s: string) => lines.push(s) };

async function superuser(database = "postgres"): Promise<Client> {
  const c = new Client({ host, port: Number(port), user: E.BPM_INIT_IT_PG_SUPERUSER, password: E.BPM_INIT_IT_PG_SUPERPASS, database });
  await c.connect();
  return c;
}

describe.skipIf(!enabled)("bulletproof-memory-init, live Postgres", () => {
  let dir = "";
  let env: Record<string, string> = {};

  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "bpm-init-it-")));
    const pwFile = join(dir, "pg-password");
    writeFileSync(pwFile, `${pass}\n`, { mode: 0o600 });
    env = {
      CLAUDE_MEMORY_PG_HOST: host,
      CLAUDE_MEMORY_PG_PORT: port,
      CLAUDE_MEMORY_PG_USER: ROLE,
      CLAUDE_MEMORY_PG_DB: DB,
      CLAUDE_MEMORY_PG_PASSWORD_FILE: pwFile,
      BPM_REQUIRED_VARS: "CLAUDE_MEMORY_PG_PASSWORD",
    };
    const su = await superuser();
    for (const d of [DB, DB2]) await su.query(`DROP DATABASE IF EXISTS ${d}`);
    await su.query(`DROP ROLE IF EXISTS ${ROLE}`);
    // The documented prerequisite, step 1: a login role without superuser, and a database it owns.
    await su.query(`CREATE ROLE ${ROLE} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${pass}'`);
    for (const d of [DB, DB2]) await su.query(`CREATE DATABASE ${d} OWNER ${ROLE}`);
    await su.end();
  });

  afterAll(async () => {
    rmSync(dir, { recursive: true, force: true });
    const su = await superuser();
    for (const d of [DB, DB2]) await su.query(`DROP DATABASE IF EXISTS ${d}`);
    await su.query(`DROP ROLE IF EXISTS ${ROLE}`);
    await su.end();
  });

  it("without the extensions: exit 3, nothing created, the superuser step is named", async () => {
    lines.length = 0;
    expect(await runCli(["postgres"], env, io)).toBe(3);
    expect(lines.join("\n")).toMatch(/superuser/);
    expect(lines.join("\n")).not.toContain(pass);
  });

  it("step 2 of the prerequisite (extensions, as superuser), then --check exits 1", async () => {
    for (const d of [DB, DB2]) {
      const su = await superuser(d);
      for (const ext of ["pg_trgm", "vector", "pgcrypto", "btree_gin"]) await su.query(`CREATE EXTENSION IF NOT EXISTS ${ext}`);
      await su.end();
    }
    expect(await runCli(["postgres", "--check"], env, io)).toBe(1);
  });

  it("apply as the non-superuser role: exit 0; --check exits 0; a second apply exits 0", async () => {
    lines.length = 0;
    expect(await runCli(["postgres"], env, io)).toBe(0);
    expect(lines.some((l) => /created table audit\.recall_trace/.test(l))).toBe(true);
    expect(await runCli(["postgres", "--check"], env, io)).toBe(0);
    expect(await runCli(["postgres"], env, io)).toBe(0);
    expect(lines.join("\n")).not.toContain(pass);
  });

  it("the role owns what it created, and the 19+ tables are there", async () => {
    const c = new Client({ host, port: Number(port), user: ROLE, password: pass, database: DB });
    await c.connect();
    try {
      const su = await c.query("SELECT rolsuper FROM pg_roles WHERE rolname = current_user");
      expect(su.rows[0].rolsuper).toBe(false);
      const n = await c.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema IN ('audit','memory','operational')");
      expect(n.rows[0].n).toBeGreaterThanOrEqual(19);
      const owners = await c.query("SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname IN ('audit','memory','operational')");
      expect(owners.rows.map((r) => r.tableowner)).toEqual([ROLE]);
    } finally {
      await c.end();
    }
  });

  it("two initialisers at once on a fresh database both succeed (advisory lock)", async () => {
    const env2 = { ...env, CLAUDE_MEMORY_PG_DB: DB2 };
    const [a, b] = await Promise.all([runCli(["postgres"], env2, io), runCli(["postgres"], env2, io)]);
    expect([a, b]).toEqual([0, 0]);
    expect(await runCli(["postgres", "--check"], env2, io)).toBe(0);
  });

  // db/init/007_memory_beliefs.sql: an existing install's beliefs copy row for row, and a
  // whole-table row hash tells a complete copy from an incomplete one.
  it("memory.beliefs: five columns, confidence bounded, a copy keeps the row hash and a lost row changes it", async () => {
    const as = async (database: string) => {
      const c = new Client({ host, port: Number(port), user: ROLE, password: pass, database });
      await c.connect();
      return c;
    };
    // row(...)::text keeps every field's position (NULL included) and full precision.
    const ROW_HASH = `SELECT count(*)::int AS n, md5(coalesce(string_agg(
        row(id, content, confidence, provenance, freshness_ts)::text, E'\\n' ORDER BY id), '')) AS h
      FROM memory.beliefs`;
    const src = await as(DB);
    const dst = await as(DB2);
    try {
      const cols = await src.query(`SELECT column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = 'memory' AND table_name = 'beliefs' ORDER BY ordinal_position`);
      expect(cols.rows.map((r) => `${r.column_name} ${r.data_type} ${r.is_nullable}`)).toEqual([
        "id text NO", "content text YES", "confidence numeric NO", "provenance jsonb NO", "freshness_ts timestamp with time zone NO",
      ]);
      await expect(src.query("INSERT INTO memory.beliefs (id, confidence) VALUES ('out-of-range', 1.5)")).rejects.toThrow(/check/i);

      await src.query(`INSERT INTO memory.beliefs (id, content, confidence, provenance, freshness_ts) VALUES
        ('b1', 'the build cache is warm', 0.9, '{"derived_from": ["m1", "m2"]}', '2026-06-21T17:00:00Z'),
        ('b2', NULL, 0, '{}', '2026-06-21T17:00:01Z'),
        ('b3', 'axiom', 1, '{"derived_from": []}', '2026-06-21T17:00:02Z')`);
      // A now()-stamped row carries microseconds, and a top-level jsonb array: the copy must keep both.
      await src.query(`INSERT INTO memory.beliefs (id, content, confidence, provenance) VALUES ('b4', 'fresh', 0.123456789, '["m3"]')`);
      // Copy as text, so no value passes through a lossy client type (Date keeps only milliseconds).
      const rows = await src.query(`SELECT id, content, confidence::text AS confidence, provenance::text AS provenance,
        freshness_ts::text AS freshness_ts FROM memory.beliefs ORDER BY id`);
      for (const r of rows.rows) {
        await dst.query(`INSERT INTO memory.beliefs (id, content, confidence, provenance, freshness_ts)
          VALUES ($1, $2, $3::numeric, $4::jsonb, $5::timestamptz)`, [r.id, r.content, r.confidence, r.provenance, r.freshness_ts]);
      }
      const a = (await src.query(ROW_HASH)).rows[0];
      const b = (await dst.query(ROW_HASH)).rows[0];
      expect(a.n).toBe(4);
      expect(b).toEqual(a);

      // Negative control: one row lost in the copy, and the hash no longer matches.
      await dst.query("DELETE FROM memory.beliefs WHERE id = 'b2'");
      expect((await dst.query(ROW_HASH)).rows[0].h).not.toBe(a.h);
    } finally {
      await src.end();
      await dst.end();
    }
  });

  // Final-review finding 3: an object of the right name but the wrong kind, or a function
  // with another argument signature, is missing; --check changes nothing.
  it("--check: a table under an index's name, or the function with another signature, exits 1 and changes nothing", async () => {
    const env2 = { ...env, CLAUDE_MEMORY_PG_DB: DB2 };
    const c = new Client({ host, port: Number(port), user: ROLE, password: pass, database: DB2 });
    await c.connect();
    try {
      await c.query("DROP INDEX memory.memories_cold_content_trgm_gin");
      await c.query("CREATE TABLE memory.memories_cold_content_trgm_gin (x int)");
      lines.length = 0;
      expect(await runCli(["postgres", "--check"], env2, io)).toBe(1);
      expect(lines).toContain("postgres: missing index memory.memories_cold_content_trgm_gin");
      const kind = await c.query("SELECT relkind::text AS k FROM pg_class WHERE oid = to_regclass('memory.memories_cold_content_trgm_gin')");
      expect(kind.rows).toEqual([{ k: "r" }]); // --check left the stand-in alone
      await c.query("DROP TABLE memory.memories_cold_content_trgm_gin");
      expect(await runCli(["postgres"], env2, io)).toBe(0);

      await c.query("DROP FUNCTION audit.prune_recall_traces(integer)");
      await c.query("CREATE FUNCTION audit.prune_recall_traces(retain_days text) RETURNS integer LANGUAGE sql AS 'SELECT 0'");
      lines.length = 0;
      expect(await runCli(["postgres", "--check"], env2, io)).toBe(1);
      expect(lines).toContain("postgres: missing function audit.prune_recall_traces(retain_days integer)");
      await c.query("DROP FUNCTION audit.prune_recall_traces(text)");
      expect(await runCli(["postgres"], env2, io)).toBe(0);
      expect(await runCli(["postgres", "--check"], env2, io)).toBe(0);
    } finally {
      await c.end();
    }
  });
});

describe.skipIf(!E.BPM_INIT_IT_QDRANT_URL)("bulletproof-memory-init, live Qdrant", () => {
  let dir = "";
  let env: Record<string, string> = {};
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "bpm-init-it-q-")));
    const keyFile = join(dir, "qdrant-key");
    writeFileSync(keyFile, `${E.BPM_INIT_IT_QDRANT_KEY ?? ""}\n`, { mode: 0o600 });
    env = { QDRANT_URL: E.BPM_INIT_IT_QDRANT_URL!, QDRANT_API_KEY_FILE: keyFile };
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("--check 1, apply 0, --check 0, apply again 0; the server's GET sees every collection", async () => {
    expect(await runCli(["qdrant", "--check"], env, io)).toBe(1);
    expect(await runCli(["qdrant"], env, io)).toBe(0);
    expect(await runCli(["qdrant", "--check"], env, io)).toBe(0);
    lines.length = 0;
    expect(await runCli(["qdrant"], env, io)).toBe(0);
    expect(lines.filter((l) => / created /.test(l))).toEqual([]);
    for (const name of QDRANT_COLLECTIONS) {
      const r = await fetch(`${E.BPM_INIT_IT_QDRANT_URL}/collections/${name}`, { headers: { "api-key": E.BPM_INIT_IT_QDRANT_KEY ?? "" } });
      expect(r.status, name).toBe(200);
    }
    expect(lines.join("\n")).not.toContain(E.BPM_INIT_IT_QDRANT_KEY ?? "\u0000");
  }, 60_000); // 13 collections and their indexes; a just-started Qdrant on a loaded host can exceed the 10 s default
});
