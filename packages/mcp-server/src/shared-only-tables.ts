// src/shared-only-tables.ts: what Postgres may hold on a server that keeps shared memories only (shared-only.ts).
//
// The tables are read from the catalogue, so a new one is looked at from its first day. One with a rule below may hold
// rows that keep it; every other one must be empty: episodes, transcripts, beliefs, forensics, telemetry and whatever comes next.
// The schema "public" belongs to n8n, and the server's role cannot read it: it is not looked at, and init/backup.sh leaves it out.
import { Pool } from "pg";
import { coldPoolConfig, coldRowsNotShared } from "./postgres-cold.js";
import { configValue } from "./secret-env.js";
import type { Place } from "./shared-only.js";

/**
 * Whether this server has a Postgres, or what is wrong with its settings. The parts that write to it have different defaults for
 * a setting that is left out, so only with all of them given is what is looked at here also what they use.
 */
export function postgresSettings(): { used: boolean; problem: string | null } {
  if (!Object.entries(process.env).some(([name, value]) => name.startsWith("CLAUDE_MEMORY_PG_") && value)) return { used: false, problem: null };
  const missing = ["HOST", "PORT", "USER", "DB", "PASSWORD"].map((n) => `CLAUDE_MEMORY_PG_${n}`).filter((n) => !configValue(n));
  if (missing.length > 0) return { used: true, problem: `BPM_SHARED_ONLY is on, and Postgres is set up only in part, so it is not known where private text could be. Missing: ${missing.join(", ")}` };
  const port = process.env.CLAUDE_MEMORY_PG_PORT!;
  return { used: true, problem: /^[1-9][0-9]{0,4}$/.test(port) && Number(port) <= 65535 ? null : "BPM_SHARED_ONLY is on, and CLAUDE_MEMORY_PG_PORT is not the number of a port" };
}

type Sql = (text: string) => Promise<{ rows: Array<Record<string, unknown>> }>;
/** The form of a label, a list of them, a time or a keyed fingerprint (audit-text.ts): no words. */
const LABEL = "^[A-Za-z0-9_.:+,/@-]*$";
const wordsIn = (...columns: string[]): string => columns.map((c) => `${c} !~ '${LABEL}'`).join(" OR ");
/** A string at any depth of this document that is not a label. */
const wordsAtAnyDepth = (json: string): string => `jsonb_path_exists(${json}, '$.** ? (@.type() == "string" && !(@ like_regex "${LABEL}"))')`;
/** The rows of a table that may hold words somebody typed. */
export const RULES: Readonly<Record<string, string>> = {
  "operational.audit_log": `${wordsIn("action", "session_id", "project", "sensitivity")} OR ${wordsAtAnyDepth("details")} OR ${wordsAtAnyDepth("payload")}`,
  "audit.recall_trace": `query !~ '^(hmac-)?sha256:[0-9a-f]{64}$' OR ${wordsIn("project", "strategy", "session_id", "agent_id")}`,
  "audit.recall_trace_result": `ignore_reason IS NOT NULL OR ${wordsIn("memory_id", "tier")}`,
  // The name of the operator's own guard policy may have spaces.
  "audit.security_events": `${wordsIn("kind", "action")} OR ${wordsAtAnyDepth("payload #- '{decision,policy,name}'")}`,
  "memory.journal": wordsIn("memory_id", "actor"),
  "memory.journal_anchor": wordsIn("entry_hash"),
};
const COLD = "memory.memories_cold";

/** Where Postgres holds what may be private, and how many rows. Throws when it cannot be read. */
export async function rowsNotShared(sql: Sql, cold: () => Promise<number> = coldRowsNotShared): Promise<Place[]> {
  const { rows } = await sql(`SELECT format('%I.%I', n.nspname, c.relname) AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p', 'm', 'f') AND n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema', 'public') ORDER BY 1`);
  const found: Place[] = [], inCold = await cold();
  if (inCold > 0) found.push({ place: `${COLD} in Postgres`, count: inCold });
  for (const name of rows.map((r) => String(r.name)).filter((n) => n !== COLD)) {
    const rule = Object.hasOwn(RULES, name) ? ` WHERE ${RULES[name]}` : "";
    const count = Number((await sql(`SELECT count(*)::int AS n FROM ${name}${rule}`)).rows[0]?.n);
    if (!Number.isInteger(count)) throw new Error(`no answer about ${name}`);
    if (count > 0) found.push({ place: `${name} in Postgres`, count });
  }
  return found;
}

/** The same with a connection of its own: these statements read whole tables, and may take longer than a caller waits. */
export async function tablesNotShared(): Promise<Place[]> {
  const pool = new Pool({ ...coldPoolConfig(), max: 1, statement_timeout: 120_000, query_timeout: 125_000 });
  pool.on("error", () => {}); // the statement at work fails with it
  try { return await rowsNotShared((text) => pool.query(text)); } finally { await pool.end(); }
}
