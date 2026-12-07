// tests/recall-eval/lib/env.ts — the write-free harness the recall test set runs in
// (see tests/recall-eval/README.md).
//
// memory_recall is not read-only, so the harness does not go through the MCP server. It
// installs the probe's fetch guard (allowRetrieve: true) BEFORE src/index.ts loads, gives
// every RecallDeps.writes member a recorder, denies the trace and mirror pools, and gives
// COLD a harness-own read-only pool. That pool differs from the probe's: it admits the
// BEGIN READ ONLY / COMMIT / ROLLBACK that inColdReadOnlyTransaction sends, so the
// sessions sources (summary, transcript) are not silently switched off.
// scripts/polarity-latency-probe.ts is imported as-is and never modified.

import { Pool, type PoolClient } from "pg";
import {
  createFetchGuard,
  guardBasesFromEnv,
  denyPool,
  makeRecorders,
  readOnlyPgConfig,
  type GuardBases,
  type PgGuardStats,
} from "../../../scripts/polarity-latency-probe.js";

// Types only (erased): src/index.ts is loaded dynamically, after the guard is installed.
type IndexModule = typeof import("../../../src/index.js");
type RecallArgs = Parameters<IndexModule["handleMemoryRecall"]>[0];

const PG_WRITE_WORDS = /\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|COPY|CALL|CREATE|ALTER|DROP|GRANT|REVOKE)\b/i;
// Functions a SELECT can call that change state outside the read-only transaction.
const PG_SIDE_EFFECT_FUNCS = /(set_config|pg_advisory|pg_terminate_backend|pg_cancel_backend|dblink|lo_import|lo_export|nextval|setval)/i;

/**
 * True only for the statements the COLD and past-session read paths issue: SELECT, WITH,
 * SHOW, BEGIN READ ONLY, SET LOCAL statement_timeout, COMMIT and ROLLBACK. Refuses the
 * probe's write words anywhere, the side-effecting functions set_config, pg_advisory*,
 * pg_terminate_backend, pg_cancel_backend, dblink, lo_import, lo_export, nextval and setval
 * anywhere (any case), plain BEGIN, more than one statement (a `;` other than a single
 * trailing one), and everything else.
 */
export function isEvalReadOnlySql(sql: unknown): boolean {
  const text = typeof sql === "string" ? sql
    : (sql && typeof sql === "object" && typeof (sql as { text?: unknown }).text === "string") ? (sql as { text: string }).text : "";
  const s = text.trim().replace(/;$/, "").trim();
  if (s.length === 0 || s.includes(";") || PG_WRITE_WORDS.test(s) || PG_SIDE_EFFECT_FUNCS.test(s)) return false;
  return /^(SELECT|WITH|SHOW)\b/i.test(s)
    || /^BEGIN\s+READ\s+ONLY$/i.test(s)
    || /^SET\s+LOCAL\s+statement_timeout\b/i.test(s)
    || /^(COMMIT|ROLLBACK)$/i.test(s);
}

/** Wraps a real pool: only isEvalReadOnlySql statements reach it (shape of the probe's readOnlyPool). */
export function evalReadOnlyPool(real: Pool, stats: PgGuardStats): Pool {
  const check = (sql: unknown) => {
    if (!isEvalReadOnlySql(sql)) { stats.refused++; throw new Error("[recall-eval-guard] non-read statement refused"); }
    stats.reads++;
  };
  const wrapClient = (c: PoolClient): PoolClient => new Proxy(c, {
    get(target, prop, receiver) {
      if (prop === "query") {
        return (sql: unknown, ...rest: unknown[]) => { check(sql); return (target.query as (...a: unknown[]) => unknown)(sql, ...rest); };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return {
    connect: async () => wrapClient(await real.connect()),
    query: (sql: unknown, ...rest: unknown[]) => { check(sql); return (real.query as (...a: unknown[]) => unknown)(sql, ...rest); },
    on(ev: string, fn: (...a: unknown[]) => void) { real.on(ev as "error", fn as () => void); return this; },
    end: () => real.end(),
  } as unknown as Pool;
}

export interface Harness {
  recall(args: Record<string, unknown>): Promise<unknown>;
  sessionsSearch(args: Record<string, unknown>): Promise<unknown>;
  sessionsRead(args: Record<string, unknown>): Promise<unknown>;
  /** The unguarded fetch, captured before the guard was installed (judge only). */
  network: typeof fetch;
  bases: GuardBases;
  coldQuery: ((sql: string, params: unknown[]) => Promise<{ rows: any[] }>) | null;
  recorderCounts: Record<string, number>;
  guardStats(): { passed: Record<string, number>; blocked: Record<string, number>; escapes: number };
  pgStats: PgGuardStats;
  /** Facts about how the harness came up (for RunFile.notes). Never carries content or secrets. */
  notes: string[];
  close(): Promise<void>;
}

/**
 * Install the guards, then import src in-process. Exercised only by a live run:
 * the unit tests never call it, because it imports src/index.ts.
 */
export async function installHarness(): Promise<Harness> {
  // 1-2. Guard first: src/index.ts fires a rerank health probe at load.
  const network = globalThis.fetch;
  const bases = guardBasesFromEnv();
  const guard = createFetchGuard({ network, bases, policy: "recall", allowRetrieve: true });
  globalThis.fetch = guard.fetch;
  const notes: string[] = [];
  const pgStats: PgGuardStats = { reads: 0, refused: 0 };
  let coldPool: Pool | null = null;
  try {
    // 3. Import src (not dist): pool and fetch swaps land on the handlers' own module instances.
    const index: IndexModule = await import("../../../src/index.js");
    const cold = await import("../../../src/postgres-cold.js");
    const trace = await import("../../../src/recall-trace.js");
    const mirror = await import("../../../src/postgres-mirror.js");
    const sessions = await import("../../../src/past-sessions/service.js");

    // 4. Trace and mirror writes are refused.
    trace.setPoolForTests(denyPool(pgStats));
    mirror.setPoolForTests(denyPool(pgStats));

    // 5. COLD gets the harness-own read-only pool.
    const cfg = readOnlyPgConfig();
    let guardedCold: Pool | null = null;
    if (cfg) {
      coldPool = new Pool({ ...cfg, application_name: "recall-eval" });
      // An idle client that the server drops (restart, 57P01 admin shutdown) emits "error" on the
      // pool; with no listener Node aborts the whole run. Fail open: count it as a note, and the
      // affected queries surface as source errors (ungraded), never as a crash.
      let idleErrors = 0;
      coldPool.on("error", (err: Error & { code?: string }) => {
        idleErrors++;
        if (idleErrors === 1) notes.push(`COLD tier: idle connection dropped by server (${err.code ?? "no code"})`);
      });
      guardedCold = evalReadOnlyPool(coldPool, pgStats);
      cold.setPoolForTests(guardedCold);
      notes.push("COLD tier: harness read-only pool (default_transaction_read_only=on)");
    } else {
      notes.push("COLD tier: CLAUDE_MEMORY_PG_* not set, unconfigured");
    }

    // 6. The same expression src/index.ts evaluates at load.
    if (process.env.RERANK_ENABLED !== "false") {
      await index.probeRerankHealth();
      notes.push(`rerank: on (gate ${index.rerankGate})`);
    } else {
      notes.push("rerank: off");
    }
    notes.push("coactivation history never fills (recorder): every question runs as the first recall of a fresh session");

    // 7. Every recall write goes to a recorder.
    const recorders = makeRecorders();
    const pool = guardedCold;
    return {
      // memory_recall here always returns full payloads (it has no `format` option).
      recall: (args) => index.handleMemoryRecall(args as RecallArgs, { writes: recorders.writes }),
      sessionsSearch: (args) => sessions.handleSessionsSearch(args),
      sessionsRead: (args) => sessions.handleSessionsRead(args),
      network,
      bases,
      // 8. Through the guarded COLD pool.
      coldQuery: pool ? async (sql, params) => (await pool.query(sql, params)) as { rows: any[] } : null,
      recorderCounts: recorders.counts,
      guardStats: () => ({ passed: { ...guard.stats.passed }, blocked: { ...guard.stats.blocked }, escapes: guard.stats.escapes }),
      pgStats,
      notes,
      close: async () => {
        if (coldPool) await coldPool.end().catch(() => {});
        globalThis.fetch = network;
      },
    };
  } catch (err) {
    if (coldPool) await coldPool.end().catch(() => {});
    globalThis.fetch = network;
    throw err;
  }
}
