/**
 * Memory journal: an append-only, hash-chained record of memory state changes.
 *
 * Spec: docs/specs/2026-11-23-memory-journal-supersession-spec.md (sections 3 and 7).
 *
 * The journal never holds memory text. Each entry carries the sha256 of a memory's
 * CANONICAL RECORD (a fixed list of identity/content fields), so verify can prove,
 * without any AI model, that:
 *   1. the chain is intact (every entry_hash recomputes and links to its predecessor),
 *   2. the anchors written outside the table still match it (a rewritten or truncated
 *      journal is caught), and
 *   3. every live memory matches its latest journal entry (an edit made outside the
 *      journal is named by memory id).
 *
 * Writers: syncJournal() is called inline (fire-and-forget) by the MCP server's Qdrant
 * write helpers, and by the scheduled sweep, which also catches the n8n and Python
 * writers that talk to Qdrant directly.
 */
import crypto from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { Pool, type PoolClient, type PoolConfig } from "pg";
import { asSystem, seesPayload, visibilitySql } from "./visibility.js";
import { guardPgPool, safeBackendError } from "./backend-error.js";
import { COLD_QUERY_TIMEOUT_MS } from "./postgres-cold.js";

// ---------------------------------------------------------------------------
// Canonical record and hashes (pure)
// ---------------------------------------------------------------------------

/** The fields whose change is a change to the memory. Bookkeeping fields are excluded. */
export const CANONICAL_FIELDS = [
  "content",
  "type",
  "project",
  "tags",
  "sensitivity",
  "provenance_status",
  "can_use_as_instruction",
  "status",
  "superseded_by",
  "supersedes",
] as const;

export const GENESIS_HASH = "0".repeat(64);

/** JSON with object keys sorted at every depth; arrays keep their order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * The canonical record of a memory payload. Absent and null fields are omitted, so adding
 * a field to CANONICAL_FIELDS later never changes the hash of a memory that lacks it.
 * Tags (and supersedes) are compared as sets: sorted and de-duplicated.
 */
export function canonicalRecord(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of CANONICAL_FIELDS) {
    const v = payload[field];
    if (v === undefined || v === null) continue;
    if ((field === "tags" || field === "supersedes") && Array.isArray(v)) {
      out[field] = [...new Set(v.map((x) => String(x)))].sort();
    } else {
      out[field] = v;
    }
  }
  return out;
}

export function contentHash(payload: Record<string, unknown>): string {
  return sha256Hex(canonicalJson(canonicalRecord(payload)));
}

/** True when an update touches at least one canonical field (bookkeeping updates are skipped). */
export function touchesCanonicalField(update: Record<string, unknown>): boolean {
  return Object.keys(update).some((k) => (CANONICAL_FIELDS as readonly string[]).includes(k));
}

export type JournalOp = "put" | "gone";
export type JournalOrigin = "baseline" | "inline" | "sweep";

export interface JournalEntry {
  seq: number;
  ts: string; // ISO 8601 UTC, millisecond precision
  memory_id: string;
  op: JournalOp;
  content_hash: string | null;
  origin: JournalOrigin;
  actor: string;
  prev_hash: string;
  entry_hash: string;
}

export function computeEntryHash(e: Omit<JournalEntry, "entry_hash">): string {
  return sha256Hex(canonicalJson({
    seq: e.seq,
    ts: e.ts,
    memory_id: e.memory_id,
    op: e.op,
    content_hash: e.content_hash,
    origin: e.origin,
    actor: e.actor,
    prev_hash: e.prev_hash,
  }));
}

export interface ChainBreak {
  seq: number;
  memory_id: string | null;
  reason: "seq_gap" | "prev_hash_mismatch" | "entry_hash_mismatch" | "bad_op";
}

/**
 * Incremental chain checker, so verify can stream the table page by page.
 * feed() returns the first break it finds (and keeps returning it).
 */
export class ChainVerifier {
  private expectedSeq: number;
  private prevHash: string;
  checked = 0;
  broken: ChainBreak | null = null;

  constructor(startSeq = 1, startPrevHash = GENESIS_HASH) {
    this.expectedSeq = startSeq;
    this.prevHash = startPrevHash;
  }

  get headHash(): string { return this.prevHash; }
  get headSeq(): number { return this.expectedSeq - 1; }

  feed(e: JournalEntry): ChainBreak | null {
    if (this.broken) return this.broken;
    if (e.seq !== this.expectedSeq) {
      this.broken = { seq: this.expectedSeq, memory_id: e.memory_id ?? null, reason: "seq_gap" };
    } else if (e.op !== "put" && e.op !== "gone") {
      this.broken = { seq: e.seq, memory_id: e.memory_id, reason: "bad_op" };
    } else if (e.prev_hash !== this.prevHash) {
      this.broken = { seq: e.seq, memory_id: e.memory_id, reason: "prev_hash_mismatch" };
    } else if (computeEntryHash(e) !== e.entry_hash) {
      this.broken = { seq: e.seq, memory_id: e.memory_id, reason: "entry_hash_mismatch" };
    }
    if (this.broken) return this.broken;
    this.prevHash = e.entry_hash;
    this.expectedSeq += 1;
    this.checked += 1;
    return null;
  }
}

export function verifyChain(entries: Iterable<JournalEntry>): { ok: boolean; checked: number; head_hash: string; broken: ChainBreak | null } {
  const v = new ChainVerifier();
  for (const e of entries) { if (v.feed(e)) break; }
  return { ok: v.broken === null, checked: v.checked, head_hash: v.headHash, broken: v.broken };
}

export interface Drift {
  created: string[]; // live, never journaled (or journaled as gone)
  changed: string[]; // live hash differs from journal head
  gone: string[];    // journal head says put, no longer live
}

/** Compare live hashes with journal heads (head null = latest op is 'gone'). */
export function diffAgainstHeads(heads: Map<string, string | null>, live: Map<string, string>): Drift {
  const drift: Drift = { created: [], changed: [], gone: [] };
  for (const [id, hash] of live) {
    if (!heads.has(id) || heads.get(id) === null) drift.created.push(id);
    else if (heads.get(id) !== hash) drift.changed.push(id);
  }
  for (const [id, head] of heads) {
    if (head !== null && !live.has(id)) drift.gone.push(id);
  }
  drift.created.sort(); drift.changed.sort(); drift.gone.sort();
  return drift;
}

// ---------------------------------------------------------------------------
// Live store reader (Qdrant tiers + Postgres cold)
// ---------------------------------------------------------------------------

export type QdrantRequest = (method: string, path: string, body?: unknown) => Promise<unknown>;

/** Priority order: the first store holding an id supplies its canonical record (spec 3.1). */
export const MEMORY_COLLECTIONS = [
  "claude_memories",
  "memories_warm",
  "memories_hot",
  "memories_cold",
  "short_term_memory",
] as const;

export const JOURNALED_COLLECTIONS: ReadonlySet<string> = new Set(MEMORY_COLLECTIONS);

const QDRANT_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+)$/i;

export interface StoreReader {
  /** Current payload per id (null = in no store). */
  readCurrent(ids: string[]): Promise<Map<string, Record<string, unknown> | null>>;
  /** Every live memory id with its content hash. */
  scanAll(): Promise<Map<string, string>>;
}

function isMissingCollection(err: unknown): boolean {
  return err instanceof Error && /Qdrant error: 404/.test(err.message);
}

export function createStoreReader(qdrant: QdrantRequest, pool: Pool | null): StoreReader {
  const includeFields = [...CANONICAL_FIELDS];
  return {
    async readCurrent(ids) {
      const wanted = [...new Set(ids)].filter((id) => QDRANT_ID.test(id));
      const found = new Map<string, Record<string, unknown> | null>();
      let remaining = wanted;
      for (const collection of MEMORY_COLLECTIONS) {
        if (remaining.length === 0) break;
        let points: Array<{ id: string | number; payload?: Record<string, unknown> }> = [];
        try {
          const res = await qdrant("POST", `/collections/${collection}/points`, {
            ids: remaining, with_payload: true, with_vector: false,
          }) as { result?: typeof points };
          points = res.result ?? [];
        } catch (err) {
          if (isMissingCollection(err)) continue;
          throw err;
        }
        for (const p of points) found.set(String(p.id), p.payload ?? {});
        remaining = remaining.filter((id) => !found.has(id));
      }
      if (remaining.length > 0 && pool) {
        const seen = visibilitySql("payload", 2); // as the caller sees the store; the journal itself reads as the system
        const res = await pool.query(
          `SELECT qdrant_id, payload FROM memory.memories_cold WHERE qdrant_id = ANY($1::text[])${seen.sql}`,
          [remaining, ...seen.params],
        );
        for (const row of res.rows as Array<{ qdrant_id: string; payload: Record<string, unknown> }>) {
          if (seesPayload(row.payload ?? {})) found.set(row.qdrant_id, row.payload ?? {});
        }
        remaining = remaining.filter((id) => !found.has(id));
      }
      for (const id of remaining) found.set(id, null);
      for (const id of ids) if (!found.has(id)) found.set(id, null);
      return found;
    },

    async scanAll() {
      const live = new Map<string, string>();
      for (const collection of MEMORY_COLLECTIONS) {
        let offset: unknown = undefined;
        for (;;) {
          let res: { result?: { points?: Array<{ id: string | number; payload?: Record<string, unknown> }>; next_page_offset?: unknown } };
          try {
            res = await qdrant("POST", `/collections/${collection}/points/scroll`, {
              limit: 1000, with_payload: { include: includeFields }, with_vector: false,
              ...(offset !== undefined && offset !== null ? { offset } : {}),
            }) as typeof res;
          } catch (err) {
            if (isMissingCollection(err)) break;
            throw err;
          }
          for (const p of res.result?.points ?? []) {
            const id = String(p.id);
            if (!live.has(id)) live.set(id, contentHash(p.payload ?? {}));
          }
          offset = res.result?.next_page_offset;
          if (offset === undefined || offset === null) break;
        }
      }
      if (pool) {
        let after = "";
        for (;;) {
          const res = await pool.query(
            "SELECT qdrant_id, payload FROM memory.memories_cold WHERE qdrant_id > $1 ORDER BY qdrant_id LIMIT 2000",
            [after],
          );
          const rows = res.rows as Array<{ qdrant_id: string; payload: Record<string, unknown> }>;
          for (const row of rows) {
            if (seesPayload(row.payload ?? {}) && !live.has(row.qdrant_id)) live.set(row.qdrant_id, contentHash(row.payload ?? {}));
          }
          if (rows.length < 2000) break;
          after = rows[rows.length - 1].qdrant_id;
        }
      }
      return live;
    },
  };
}

/**
 * The reader for the journal itself. It sees every record, whoever runs it: the scheduled service has
 * no team settings and would otherwise take a private row of the cold tier for a memory that is gone.
 */
export function createJournalReader(qdrant: QdrantRequest, pool: Pool | null): StoreReader {
  const reader = createStoreReader(qdrant, pool);
  return { readCurrent: (ids) => asSystem(() => reader.readCurrent(ids)), scanAll: () => asSystem(() => reader.scanAll()) };
}

// ---------------------------------------------------------------------------
// Postgres journal
// ---------------------------------------------------------------------------

const TABLE_NAME = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;

function checkedTable(table: string): { table: string; anchor: string; fn: string; trg: string } {
  if (!TABLE_NAME.test(table)) throw new Error(`memory-journal: invalid table name ${table}`);
  return { table, anchor: `${table}_anchor`, fn: `${table}_append_only`, trg: table.split(".")[1] };
}

/**
 * Tables and index only: every statement is IF NOT EXISTS with a schema-qualified name,
 * so it can ship as a db/init file that a store initialiser can --check.
 */
export function journalTablesSql(table = "memory.journal"): string {
  const { anchor, trg } = checkedTable(table);
  return `
CREATE TABLE IF NOT EXISTS ${table} (
  seq          bigint PRIMARY KEY,
  ts           timestamptz NOT NULL,
  memory_id    text NOT NULL,
  op           text NOT NULL CHECK (op IN ('put','gone')),
  content_hash text,
  origin       text NOT NULL CHECK (origin IN ('baseline','inline','sweep')),
  actor        text NOT NULL,
  prev_hash    text NOT NULL,
  entry_hash   text NOT NULL UNIQUE,
  CHECK ((op = 'put') = (content_hash IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS ${trg}_memory_seq_idx ON ${table} (memory_id, seq DESC);
CREATE TABLE IF NOT EXISTS ${anchor} (
  seq        bigint PRIMARY KEY REFERENCES ${table}(seq),
  entry_hash text NOT NULL,
  ts         timestamptz NOT NULL DEFAULT now()
);
`;
}

/** The guard function. Creating or replacing it needs CREATE on the schema. */
export function journalGuardFunctionSql(table = "memory.journal"): string {
  const { fn } = checkedTable(table);
  return `
CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'memory journal is append-only: % refused on %', TG_OP, TG_TABLE_NAME;
END $$;
`;
}

/** The guard triggers. The tables' owner can (re)create them without CREATE on the schema. */
export function journalGuardTriggersSql(table = "memory.journal"): string {
  const { anchor, fn, trg } = checkedTable(table);
  return `
CREATE OR REPLACE TRIGGER ${trg}_no_update_delete BEFORE UPDATE OR DELETE ON ${table}
  FOR EACH ROW EXECUTE FUNCTION ${fn}();
CREATE OR REPLACE TRIGGER ${trg}_no_truncate BEFORE TRUNCATE ON ${table}
  FOR EACH STATEMENT EXECUTE FUNCTION ${fn}();
CREATE OR REPLACE TRIGGER ${trg}_anchor_no_update_delete BEFORE UPDATE OR DELETE ON ${anchor}
  FOR EACH ROW EXECUTE FUNCTION ${fn}();
`;
}

/**
 * The append-only guard: a function and triggers refusing UPDATE, DELETE and TRUNCATE.
 * Idempotent (CREATE OR REPLACE, Postgres 14+). db/init/006_memory_journal.sql ships it with
 * the tables; ensureSchema() restores whatever part of it is missing.
 */
export function journalGuardSql(table = "memory.journal"): string {
  return journalGuardFunctionSql(table) + journalGuardTriggersSql(table);
}

/** Full schema: tables, then the append-only guard. */
export function journalSchemaSql(table = "memory.journal"): string {
  return journalTablesSql(table) + journalGuardSql(table);
}

/**
 * pg_trigger.tgtype of each guard trigger: ROW(1) | BEFORE(2) | DELETE(8) | UPDATE(16) = 27,
 * and BEFORE(2) | TRUNCATE(32) = 34 for the statement-level truncate guard.
 */
export function journalGuardTriggers(table = "memory.journal"): Array<{ table: string; name: string; tgtype: number }> {
  const { anchor, trg } = checkedTable(table);
  return [
    { table, name: `${trg}_no_update_delete`, tgtype: 27 },
    { table, name: `${trg}_no_truncate`, tgtype: 34 },
    { table: anchor, name: `${trg}_anchor_no_update_delete`, tgtype: 27 },
  ];
}

// ---------------------------------------------------------------------------
// Trust of a memory record (for the out-of-band creation alert)
// ---------------------------------------------------------------------------

/** Provenance values that make a memory instruction-grade once confirmed (provenance.ts). */
export const HIGH_TRUST_PROVENANCE: ReadonlySet<string> = new Set(["user_confirmed", "imported"]);

/**
 * True when a record carries trust a writer outside the server should never be able to grant:
 * instruction use, or a confirmed or imported provenance. The server caps what a model asks
 * for (AMG P0 C1) and journals its own writes inline, so a record like this that appears
 * without a journal entry was made around the server.
 */
export function isHighTrustRecord(payload: Record<string, unknown> | null | undefined): boolean {
  if (!payload) return false;
  if (payload.can_use_as_instruction === true) return true;
  return typeof payload.provenance_status === "string" && HIGH_TRUST_PROVENANCE.has(payload.provenance_status);
}

export interface PendingEvent {
  memory_id: string;
  op: JournalOp;
  content_hash: string | null;
}

function rowToEntry(r: Record<string, unknown>): JournalEntry {
  return {
    seq: Number(r.seq),
    ts: (r.ts instanceof Date ? r.ts : new Date(String(r.ts))).toISOString(),
    memory_id: String(r.memory_id),
    op: r.op as JournalOp,
    content_hash: (r.content_hash as string | null) ?? null,
    origin: r.origin as JournalOrigin,
    actor: String(r.actor),
    prev_hash: String(r.prev_hash),
    entry_hash: String(r.entry_hash),
  };
}

export class PgJournal {
  readonly table: string;
  readonly anchorTable: string;

  constructor(readonly pool: Pool, table = "memory.journal") {
    if (!TABLE_NAME.test(table)) throw new Error(`memory-journal: invalid table name ${table}`);
    this.table = table;
    this.anchorTable = `${table}_anchor`;
  }

  /**
   * The parts of the schema and append-only guard that are missing: a table, the function,
   * or a trigger that is absent, disabled, of another kind, or executing another function.
   * Catalog reads only, so any role that can connect can run it.
   */
  async guardStatus(): Promise<string[]> {
    const { fn } = checkedTable(this.table);
    const res = await this.pool.query(
      `SELECT to_regclass($1) IS NOT NULL AS has_table, to_regclass($2) IS NOT NULL AS has_anchor,
              to_regprocedure($3) IS NOT NULL AS has_fn`,
      [this.table, this.anchorTable, `${fn}()`]);
    const row = res.rows[0] as { has_table: boolean; has_anchor: boolean; has_fn: boolean };
    const missing: string[] = [];
    if (!row.has_table) missing.push(`table ${this.table}`);
    if (!row.has_anchor) missing.push(`table ${this.anchorTable}`);
    if (!row.has_fn) missing.push(`function ${fn}()`);
    const wanted = journalGuardTriggers(this.table);
    const present = new Set<string>();
    if (row.has_table && row.has_anchor && row.has_fn) {
      const t = await this.pool.query(
        `SELECT n.nspname || '.' || c.relname AS tbl, t.tgname, t.tgtype
           FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE t.tgrelid IN (to_regclass($1), to_regclass($2)) AND NOT t.tgisinternal
            AND t.tgenabled IN ('O', 'A') AND t.tgqual IS NULL AND t.tgattr::text = '' AND t.tgfoid = to_regprocedure($3)`,
        [this.table, this.anchorTable, `${fn}()`]);
      for (const r of t.rows as Array<{ tbl: string; tgname: string; tgtype: number }>) {
        present.add(`${r.tbl}|${r.tgname}|${Number(r.tgtype)}`);
      }
    }
    for (const w of wanted) {
      if (!present.has(`${w.table}|${w.name}|${w.tgtype}`)) missing.push(`trigger ${w.name} on ${w.table}`);
    }
    return missing;
  }

  /**
   * Create whatever part of the schema and guard is missing, and only that, so the journal's
   * owner can restore a dropped or disabled trigger without CREATE on the schema. Returns what
   * was missing (empty when nothing was). Throws when this role cannot restore it.
   */
  async ensureSchema(): Promise<string[]> {
    const missing = await this.guardStatus();
    if (missing.length === 0) return [];
    if (missing.some((m) => m.startsWith("table "))) await this.pool.query(journalTablesSql(this.table));
    if (missing.some((m) => m.startsWith("function "))) await this.pool.query(journalGuardFunctionSql(this.table));
    if (missing.some((m) => m.startsWith("trigger ") || m.startsWith("table ") || m.startsWith("function "))) {
      await this.pool.query(journalGuardTriggersSql(this.table));
    }
    const still = await this.guardStatus();
    if (still.length > 0) throw new Error(`memory-journal: append-only guard still incomplete: ${still.join(", ")}`);
    return missing;
  }

  /** Latest content hash per memory id (null when the latest op is 'gone'). All ids when none given. */
  async heads(ids?: string[], client?: PoolClient): Promise<Map<string, string | null>> {
    const q = client ?? this.pool;
    const res = ids
      ? await q.query(
        `SELECT DISTINCT ON (memory_id) memory_id, content_hash FROM ${this.table}
          WHERE memory_id = ANY($1::text[]) ORDER BY memory_id, seq DESC`, [ids])
      : await q.query(
        `SELECT DISTINCT ON (memory_id) memory_id, content_hash FROM ${this.table}
          ORDER BY memory_id, seq DESC`);
    const out = new Map<string, string | null>();
    for (const r of res.rows as Array<{ memory_id: string; content_hash: string | null }>) {
      out.set(r.memory_id, r.content_hash);
    }
    return out;
  }

  /**
   * Append the events that still differ from the journal head, under one advisory lock so
   * concurrent MCP processes can't fork the chain. Returns the number of rows written.
   */
  async append(events: PendingEvent[], origin: JournalOrigin, actor: string): Promise<number> {
    if (events.length === 0) return 0;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [this.table]);
      const head = await client.query(`SELECT seq, entry_hash FROM ${this.table} ORDER BY seq DESC LIMIT 1`);
      let seq = head.rows.length ? Number(head.rows[0].seq) : 0;
      let prev = head.rows.length ? String(head.rows[0].entry_hash) : GENESIS_HASH;
      const current = await this.heads([...new Set(events.map((e) => e.memory_id))], client);
      const rows: JournalEntry[] = [];
      const ts = new Date().toISOString();
      for (const ev of events) {
        const headHash = current.has(ev.memory_id) ? current.get(ev.memory_id)! : undefined;
        if (ev.op === "put" && headHash === ev.content_hash) continue;
        if (ev.op === "gone" && (headHash === undefined || headHash === null)) continue;
        seq += 1;
        const base = { seq, ts, memory_id: ev.memory_id, op: ev.op, content_hash: ev.op === "put" ? ev.content_hash : null, origin, actor, prev_hash: prev };
        const entry_hash = computeEntryHash(base);
        rows.push({ ...base, entry_hash });
        prev = entry_hash;
        current.set(ev.memory_id, base.content_hash);
      }
      for (let i = 0; i < rows.length; i += 500) {
        const chunk = rows.slice(i, i + 500);
        await client.query(
          `INSERT INTO ${this.table} (seq, ts, memory_id, op, content_hash, origin, actor, prev_hash, entry_hash)
           SELECT * FROM unnest($1::bigint[], $2::timestamptz[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[])`,
          [
            chunk.map((r) => r.seq), chunk.map((r) => r.ts), chunk.map((r) => r.memory_id),
            chunk.map((r) => r.op), chunk.map((r) => r.content_hash), chunk.map((r) => r.origin),
            chunk.map((r) => r.actor), chunk.map((r) => r.prev_hash), chunk.map((r) => r.entry_hash),
          ],
        );
      }
      await client.query("COMMIT");
      return rows.length;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** Stream the journal in seq order, page by page. */
  async *entries(pageSize = 5000): AsyncGenerator<JournalEntry> {
    let after = 0;
    for (;;) {
      const res = await this.pool.query(
        `SELECT seq, ts, memory_id, op, content_hash, origin, actor, prev_hash, entry_hash
           FROM ${this.table} WHERE seq > $1 ORDER BY seq LIMIT $2`, [after, pageSize]);
      for (const r of res.rows) yield rowToEntry(r);
      if (res.rows.length < pageSize) return;
      after = Number(res.rows[res.rows.length - 1].seq);
    }
  }

  async entriesFor(memoryId: string): Promise<JournalEntry[]> {
    const res = await this.pool.query(
      `SELECT seq, ts, memory_id, op, content_hash, origin, actor, prev_hash, entry_hash
         FROM ${this.table} WHERE memory_id = $1 ORDER BY seq`, [memoryId]);
    return res.rows.map(rowToEntry);
  }

  async head(): Promise<{ seq: number; entry_hash: string } | null> {
    const res = await this.pool.query(`SELECT seq, entry_hash FROM ${this.table} ORDER BY seq DESC LIMIT 1`);
    return res.rows.length ? { seq: Number(res.rows[0].seq), entry_hash: String(res.rows[0].entry_hash) } : null;
  }

  async stats(): Promise<Record<string, number>> {
    const res = await this.pool.query(
      `SELECT count(*)::int AS entries,
              count(*) FILTER (WHERE origin = 'baseline')::int AS baseline,
              count(*) FILTER (WHERE origin = 'inline')::int AS inline,
              count(*) FILTER (WHERE origin = 'sweep')::int AS sweep,
              (SELECT count(*)::int FROM ${this.anchorTable}) AS anchors
         FROM ${this.table}`);
    return res.rows[0];
  }

  /** Record the current head in the anchor table and in the anchor file outside the database. */
  async anchor(anchorFile: string): Promise<{ seq: number; entry_hash: string } | null> {
    const h = await this.head();
    if (!h) return null;
    await this.pool.query(
      `INSERT INTO ${this.anchorTable} (seq, entry_hash) VALUES ($1, $2) ON CONFLICT (seq) DO NOTHING`,
      [h.seq, h.entry_hash]);
    const last = readAnchorFile(anchorFile).at(-1);
    if (!last || last.seq !== h.seq) {
      mkdirSync(dirname(anchorFile), { recursive: true, mode: 0o700 });
      appendFileSync(anchorFile, `${JSON.stringify({ table: this.table, seq: h.seq, entry_hash: h.entry_hash, ts: new Date().toISOString() })}\n`, { mode: 0o600 });
    }
    return h;
  }

  async anchorRows(): Promise<Array<{ seq: number; entry_hash: string }>> {
    const res = await this.pool.query(`SELECT seq, entry_hash FROM ${this.anchorTable} ORDER BY seq`);
    return res.rows.map((r: Record<string, unknown>) => ({ seq: Number(r.seq), entry_hash: String(r.entry_hash) }));
  }
}

export interface FileAnchor { table?: string; seq: number; entry_hash: string; ts?: string }

export function readAnchorFile(path: string): FileAnchor[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as FileAnchor);
}

export function defaultAnchorFile(): string {
  return process.env.MEMORY_JOURNAL_ANCHOR_FILE
    || join(homedir(), ".local", "state", "memory-journal", "anchors.jsonl");
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

export interface JournalDeps {
  journal: PgJournal;
  reader: StoreReader;
}

/** Bring the journal up to date for these ids. Returns rows written. */
export async function syncJournal(deps: JournalDeps, ids: string[], actor: string, origin: JournalOrigin = "inline"): Promise<number> {
  const unique = [...new Set(ids.map(String))].filter((id) => QDRANT_ID.test(id));
  if (unique.length === 0) return 0;
  const current = await deps.reader.readCurrent(unique);
  const events: PendingEvent[] = unique.map((id) => {
    const payload = current.get(id) ?? null;
    return payload === null
      ? { memory_id: id, op: "gone" as const, content_hash: null }
      : { memory_id: id, op: "put" as const, content_hash: contentHash(payload) };
  });
  return deps.journal.append(events, origin, actor);
}

export interface SweepResult { live: number; drift: Drift; written: number; origin: JournalOrigin; dry_run: boolean }

/** Journal every live memory and every disappearance. The first sweep on an empty journal is the baseline. */
export async function sweep(deps: JournalDeps, opts: { dryRun?: boolean; actor?: string } = {}): Promise<SweepResult> {
  const [live, heads] = await Promise.all([deps.reader.scanAll(), deps.journal.heads()]);
  const drift = diffAgainstHeads(heads, live);
  const origin: JournalOrigin = heads.size === 0 ? "baseline" : "sweep";
  if (opts.dryRun) return { live: live.size, drift, written: 0, origin, dry_run: true };
  const events: PendingEvent[] = [
    ...[...drift.created, ...drift.changed].map((id) => ({ memory_id: id, op: "put" as const, content_hash: live.get(id)! })),
    ...drift.gone.map((id) => ({ memory_id: id, op: "gone" as const, content_hash: null })),
  ];
  const written = await deps.journal.append(events, origin, opts.actor ?? "sweep");
  return { live: live.size, drift, written, origin, dry_run: false };
}

export interface VerifyReport {
  exit_code: 0 | 1 | 2;
  chain: { ok: boolean; checked: number; head_seq: number; head_hash: string; broken: ChainBreak | null };
  anchors: { ok: boolean; checked_table: number; checked_file: number; problems: string[] };
  /** Lists are clipped to maxListed ids; `counts` are the full totals. */
  drift: Drift & { ok: boolean; live: number; counts: { created: number; changed: number; gone: number } };
}

/** Model-free verification (spec 3.4). exit 2 = tampered, 1 = unjournaled drift, 0 = clean. */
export async function verifyJournal(deps: JournalDeps, opts: { anchorFile?: string; maxListed?: number } = {}): Promise<VerifyReport> {
  const maxListed = opts.maxListed ?? 50;
  const v = new ChainVerifier();
  const bySeq = new Map<number, string>();
  for await (const e of deps.journal.entries()) {
    if (v.feed(e)) break;
    bySeq.set(e.seq, e.entry_hash);
  }

  const problems: string[] = [];
  const tableAnchors = await deps.journal.anchorRows();
  for (const a of tableAnchors) {
    if (bySeq.get(a.seq) !== a.entry_hash) problems.push(`table anchor seq ${a.seq} does not match the journal`);
  }
  const fileAnchors = readAnchorFile(opts.anchorFile ?? defaultAnchorFile())
    .filter((a) => !a.table || a.table === deps.journal.table);
  for (const a of fileAnchors) {
    if (bySeq.get(a.seq) !== a.entry_hash) {
      problems.push(a.seq > v.headSeq
        ? `file anchor seq ${a.seq} is beyond the journal head ${v.headSeq} (journal truncated)`
        : `file anchor seq ${a.seq} does not match the journal`);
    }
  }

  const [live, heads] = await Promise.all([deps.reader.scanAll(), deps.journal.heads()]);
  const drift = diffAgainstHeads(heads, live);
  const driftOk = drift.created.length + drift.changed.length + drift.gone.length === 0;
  const clip = (xs: string[]) => xs.slice(0, maxListed);

  const chainOk = v.broken === null;
  const anchorsOk = problems.length === 0;
  return {
    exit_code: !chainOk || !anchorsOk ? 2 : driftOk ? 0 : 1,
    chain: { ok: chainOk, checked: v.checked, head_seq: v.headSeq, head_hash: v.headHash, broken: v.broken },
    anchors: { ok: anchorsOk, checked_table: tableAnchors.length, checked_file: fileAnchors.length, problems },
    drift: {
      ok: driftOk, live: live.size,
      counts: { created: drift.created.length, changed: drift.changed.length, gone: drift.gone.length },
      created: clip(drift.created), changed: clip(drift.changed), gone: clip(drift.gone),
    },
  };
}

// ---------------------------------------------------------------------------
// Pool from the server's existing Postgres settings
// ---------------------------------------------------------------------------

let sharedPool: Pool | null = null;
let rowsPool: Pool | null = null;

/** The journal is on when Postgres is configured and MEMORY_JOURNAL is not "off". */
export function journalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if ((env.MEMORY_JOURNAL || "").toLowerCase() === "off") return false;
  return Boolean(env.CLAUDE_MEMORY_PG_HOST && env.CLAUDE_MEMORY_PG_USER && env.CLAUDE_MEMORY_PG_DB && env.CLAUDE_MEMORY_PG_PASSWORD);
}

export function journalPoolConfig(env: NodeJS.ProcessEnv = process.env): PoolConfig {
  const port = Number.parseInt(env.CLAUDE_MEMORY_PG_PORT || "5438", 10);
  return {
    host: env.CLAUDE_MEMORY_PG_HOST, port, user: env.CLAUDE_MEMORY_PG_USER,
    database: env.CLAUDE_MEMORY_PG_DB, password: env.CLAUDE_MEMORY_PG_PASSWORD,
    max: 2, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 2_000,
    application_name: "claude-memory-mcp.journal",
  };
}

export function getJournalPool(): Pool {
  if (!sharedPool) {
    sharedPool = new Pool(journalPoolConfig());
    sharedPool.on("error", (err) => process.stderr.write(`[memory-journal][pool-error] ${err.message}\n`));
  }
  return sharedPool;
}

/**
 * For memory.memories_cold in the same database: a caller waits for these statements, so each one has a limit. Apart from
 * the journal's own pool, whose statements run in the background and may take long.
 */
export function getColdRowsPool(): Pool {
  if (!rowsPool) {
    rowsPool = guardPgPool(new Pool({ ...journalPoolConfig(), query_timeout: COLD_QUERY_TIMEOUT_MS, application_name: "claude-memory-mcp.cold-rows" }));
    rowsPool.on("error", (err) => process.stderr.write(`[memory-journal][rows-pool-error] ${safeBackendError(err)}\n`));
  }
  return rowsPool;
}

export async function closeJournalPool(): Promise<void> {
  const open = [sharedPool, rowsPool];
  sharedPool = rowsPool = null;
  await Promise.all(open.map((p) => p?.end()));
}
