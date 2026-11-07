// Shared collection-migration runner. Each migrate-<collection>.ts is a
// 6-line shim that calls runCollection() with its collection name.

import type { Pool } from "pg";
import { makePool } from "./pg.js";
import { qdrantScroll, type QdrantPoint } from "./qdrant.js";
import { EXTRACTORS } from "./extract.js";

const BATCH = 200;

export interface MigrationReport {
  collection: string;
  table: string;
  scrolled: number;
  inserted: number;
  skipped: number;
  errored: number;
  dryRun: boolean;
  startedAt: string;
  completedAt: string;
}

function pgIdFromQdrantId(qdrantId: string | number): string {
  // Qdrant points are UUIDs in this codebase (see generateUUID at src/index.ts).
  // Coerce to string; preserve as-is so id and qdrant_id match for migrated rows.
  return String(qdrantId);
}

function buildInsertSql(table: string, hotCols: string[]): string {
  // Fixed column ordering: id, qdrant_id, <hot...>, payload, migrated_at.
  // Only table/schema constants and hot-column NAMES (constants) appear
  // template-interpolated. ALL values are $N parameters.
  const cols = ["id", "qdrant_id", ...hotCols, "payload", "migrated_at"];
  const placeholders = cols
    .map((c, i) => (c === "payload" ? `$${i + 1}::jsonb` : `$${i + 1}`))
    .join(", ");
  return `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders}) ON CONFLICT (qdrant_id) DO NOTHING`;
}

async function migrateBatch(
  pool: Pool,
  table: string,
  collection: string,
  points: QdrantPoint[],
  dryRun: boolean,
  report: MigrationReport
): Promise<void> {
  const extractor = EXTRACTORS[collection];
  if (!extractor) {
    throw new Error(`run-collection: no extractor registered for ${collection}`);
  }
  const client = await pool.connect();
  try {
    if (dryRun) await client.query("BEGIN");
    for (const p of points) {
      report.scrolled++;
      const qid = pgIdFromQdrantId(p.id);
      const { cols, values } = extractor(p.payload);
      const sql = buildInsertSql(table, cols);
      // Parameter order: id, qdrant_id, <hot values...>, payload, migrated_at
      const params: unknown[] = [
        qid, // id (UUID — Qdrant point id is already a UUID in this codebase)
        qid, // qdrant_id (same as id, as text)
        ...values,
        JSON.stringify(p.payload ?? {}),
        new Date().toISOString(), // migrated_at
      ];
      try {
        const r = await client.query(sql, params);
        if (r.rowCount === 1) report.inserted++;
        else report.skipped++;
      } catch (e) {
        report.errored++;
        process.stderr.write(
          `[migrate][${collection}][${qid}] ${(e as Error).message}\n`
        );
      }
    }
    if (dryRun) await client.query("ROLLBACK");
  } finally {
    client.release();
  }
}

export async function runCollection(
  collection: string,
  options: { dryRun?: boolean; pool?: Pool } = {}
): Promise<MigrationReport> {
  const dryRun = options.dryRun ?? false;
  const ownsPool = !options.pool;
  const pool = options.pool ?? makePool();

  const tableName = `operational.${collection}`;
  const report: MigrationReport = {
    collection,
    table: tableName,
    scrolled: 0,
    inserted: 0,
    skipped: 0,
    errored: 0,
    dryRun,
    startedAt: new Date().toISOString(),
    completedAt: "",
  };

  let offset: string | number | null = null;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const { points, nextOffset } = await qdrantScroll(collection, BATCH, offset);
    if (points.length === 0) {
      if (nextOffset === null) break;
      // pathological case: empty batch with nextOffset set — bail to avoid loop
      offset = nextOffset;
      continue;
    }
    await migrateBatch(pool, tableName, collection, points, dryRun, report);
    if (nextOffset === null) break;
    offset = nextOffset;
  }

  report.completedAt = new Date().toISOString();
  if (ownsPool) await pool.end();
  return report;
}
