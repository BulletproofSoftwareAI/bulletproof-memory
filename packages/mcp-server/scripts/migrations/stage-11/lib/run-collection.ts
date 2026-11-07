// Stage #11 shared collection-migration runner. Pattern matches Stage #13.

import type { Pool } from "pg";
import { makePool } from "../../stage-8/lib/pg.js";
import { qdrantScroll, qdrantCount, type QdrantPoint } from "../../stage-8/lib/qdrant.js";
import { EXTRACTORS, STAGE_11_SCHEMA } from "./extract.js";

const BATCH = 200;

export interface Stage11MigrationReport {
  collection: string;
  table: string;
  scrolled: number;
  inserted: number;
  skipped: number;
  errored: number;
  dryRun: boolean;
  startedAt: string;
  completedAt: string;
  qCountBefore: number;
  pCountAfter: number;
}

function pgIdFromQdrantId(qdrantId: string | number): string {
  return String(qdrantId);
}

function buildInsertSql(table: string, hotCols: string[]): string {
  const cols = ["id", "qdrant_id", ...hotCols, "payload", "migrated_at"];
  const placeholders = cols
    .map((c, i) => {
      if (c === "payload") return `$${i + 1}::jsonb`;
      if (c === "tags") return `$${i + 1}::text[]`;
      return `$${i + 1}`;
    })
    .join(", ");
  return `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders}) ON CONFLICT (qdrant_id) DO NOTHING`;
}

async function migrateBatch(
  pool: Pool,
  table: string,
  collection: string,
  points: QdrantPoint[],
  dryRun: boolean,
  report: Stage11MigrationReport
): Promise<void> {
  const extractor = EXTRACTORS[collection];
  if (!extractor) {
    throw new Error(`run-collection-stage11: no extractor for ${collection}`);
  }
  const client = await pool.connect();
  try {
    if (dryRun) await client.query("BEGIN");
    for (const p of points) {
      report.scrolled++;
      const qid = pgIdFromQdrantId(p.id);
      const { cols, values } = extractor(p.payload);
      const sql = buildInsertSql(table, cols);
      const params: unknown[] = [
        qid, qid, ...values, JSON.stringify(p.payload ?? {}), new Date().toISOString(),
      ];
      try {
        const r = await client.query(sql, params);
        if (r.rowCount === 1) report.inserted++;
        else report.skipped++;
      } catch (e) {
        report.errored++;
        process.stderr.write(`[migrate-stage11][${collection}][${qid}] ${(e as Error).message}\n`);
      }
    }
    if (dryRun) await client.query("ROLLBACK");
  } finally {
    client.release();
  }
}

async function writeTrackerRow(pool: Pool, report: Stage11MigrationReport): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query(
      `INSERT INTO memory.migration_tracker (stage, collection, q_count, p_count, scrolled, inserted, skipped, errored, dry_run, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      ["#11", report.collection, report.qCountBefore, report.pCountAfter, report.scrolled, report.inserted, report.skipped, report.errored, report.dryRun, null]
    );
  } catch (e) {
    process.stderr.write(`[migrate-stage11][${report.collection}][tracker-write-failed] ${(e as Error).message}\n`);
  } finally {
    client.release();
  }
}

async function pgCount(pool: Pool, table: string): Promise<number> {
  const r = await pool.query("SELECT COUNT(*)::int AS c FROM " + table);
  return (r.rows[0] as { c: number }).c;
}

export async function runCollection(
  collection: string,
  options: { dryRun?: boolean; pool?: Pool; writeTracker?: boolean } = {}
): Promise<Stage11MigrationReport> {
  const dryRun = options.dryRun ?? false;
  const writeTracker = options.writeTracker ?? true;
  const ownsPool = !options.pool;
  const pool = options.pool ?? makePool();

  const tableName = `${STAGE_11_SCHEMA}.${collection}`;
  const report: Stage11MigrationReport = {
    collection, table: tableName, scrolled: 0, inserted: 0, skipped: 0, errored: 0,
    dryRun, startedAt: new Date().toISOString(), completedAt: "", qCountBefore: 0, pCountAfter: 0,
  };

  try {
    report.qCountBefore = await qdrantCount(collection);
  } catch (e) {
    process.stderr.write(`[migrate-stage11][${collection}][qcount-failed] ${(e as Error).message}\n`);
  }

  let offset: string | number | null = null;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const { points, nextOffset } = await qdrantScroll(collection, BATCH, offset);
    if (points.length === 0) {
      if (nextOffset === null) break;
      offset = nextOffset; continue;
    }
    await migrateBatch(pool, tableName, collection, points, dryRun, report);
    if (nextOffset === null) break;
    offset = nextOffset;
  }

  report.pCountAfter = await pgCount(pool, tableName);
  report.completedAt = new Date().toISOString();

  if (writeTracker && !dryRun) {
    await writeTrackerRow(pool, report);
  }

  if (ownsPool) await pool.end();
  return report;
}
