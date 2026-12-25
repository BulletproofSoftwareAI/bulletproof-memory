#!/usr/bin/env node
/**
 * memory-journal CLI (spec 2026-11-23 §3.4-3.5).
 *
 *   node dist/memory-journal-cli.js migrate            create the journal tables and append-only triggers
 *   node dist/memory-journal-cli.js sweep [--dry-run]  journal every live memory change (first run = baseline)
 *   node dist/memory-journal-cli.js verify [--json]    model-free check; exit 0 clean, 1 drift, 2 tampered
 *   node dist/memory-journal-cli.js anchor             record the head in the anchor table and anchor file
 *   node dist/memory-journal-cli.js status             counts and head
 *   node dist/memory-journal-cli.js cycle [--json]     guard check, verify, sweep, anchor, verify, with
 *                                                      alerts (the scheduled job; src/memory-journal-cycle.ts)
 *
 * Options: --table <schema.table> (default memory.journal; a scratch table for tests)
 *          --anchor-file <path>   (default $MEMORY_JOURNAL_ANCHOR_FILE or ~/.local/state/memory-journal/anchors.jsonl)
 *
 * Environment: QDRANT_URL, QDRANT_API_KEY, CLAUDE_MEMORY_PG_HOST/PORT/USER/DB/PASSWORD
 * (the same settings the MCP server uses; the cycle needs only read access to Qdrant).
 * cycle also reads MEMORY_JOURNAL_ALERT_URL (optional webhook the alerts are POSTed to),
 * MEMORY_JOURNAL_ALERT_API_KEY (sent as x-api-key) and MEMORY_JOURNAL_ALERT_GRACE_MS (default
 * 5000). Each alert is also written to stderr as one JSON line. Prints no secret and no
 * memory text.
 */
import { DEFAULT_ALERT_GRACE_MS, describeAlert, runCycle, sendAlertWebhook } from "./memory-journal-cycle.js";
import {
  PgJournal, closeJournalPool, createJournalReader, defaultAnchorFile, getJournalPool,
  journalEnabled, sweep, verifyJournal, type JournalDeps, type VerifyReport,
} from "./memory-journal.js";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function qdrantRequestFactory() {
  const base = process.env.QDRANT_URL || "http://localhost:6334";
  const key = process.env.QDRANT_API_KEY || "";
  return async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...(key ? { "api-key": key } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`Qdrant error: ${res.status} - ${(await res.text()).slice(0, 300)}`);
    return res.json();
  };
}

/** MEMORY_JOURNAL_ALERT_GRACE_MS: a non-negative integer, else the default. */
function graceMs(): number {
  const raw = process.env.MEMORY_JOURNAL_ALERT_GRACE_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_ALERT_GRACE_MS;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_ALERT_GRACE_MS;
}

function summarize(r: VerifyReport): string {
  const lines = [
    `chain:   ${r.chain.ok ? "OK" : "BROKEN"}  entries=${r.chain.checked} head_seq=${r.chain.head_seq} head=${r.chain.head_hash.slice(0, 16)}`,
  ];
  if (r.chain.broken) lines.push(`         first break at seq ${r.chain.broken.seq} (memory ${r.chain.broken.memory_id}): ${r.chain.broken.reason}`);
  lines.push(`anchors: ${r.anchors.ok ? "OK" : "MISMATCH"}  table=${r.anchors.checked_table} file=${r.anchors.checked_file}`);
  for (const p of r.anchors.problems.slice(0, 10)) lines.push(`         ${p}`);
  lines.push(`drift:   ${r.drift.ok ? "none" : "FOUND"}  live=${r.drift.live} created=${r.drift.counts.created} changed=${r.drift.counts.changed} gone=${r.drift.counts.gone}`);
  for (const id of r.drift.created.slice(0, 20)) lines.push(`         created without journal: ${id}`);
  for (const id of r.drift.changed.slice(0, 20)) lines.push(`         changed without journal: ${id}`);
  for (const id of r.drift.gone.slice(0, 20)) lines.push(`         gone without journal:    ${id}`);
  lines.push(`exit ${r.exit_code} (${r.exit_code === 0 ? "clean" : r.exit_code === 1 ? "unjournaled drift" : "TAMPERED"})`);
  return lines.join("\n");
}

async function main(): Promise<number> {
  const cmd = process.argv[2];
  if (!cmd || !["migrate", "sweep", "verify", "anchor", "status", "cycle"].includes(cmd)) {
    process.stderr.write("usage: memory-journal-cli <migrate|sweep|verify|anchor|status|cycle> [--dry-run] [--json] [--table schema.table] [--anchor-file path]\n");
    return 64;
  }
  if (!journalEnabled()) {
    process.stderr.write("memory-journal: Postgres is not configured (CLAUDE_MEMORY_PG_*) or MEMORY_JOURNAL=off\n");
    return 78;
  }
  const pool = getJournalPool();
  const journal = new PgJournal(pool, arg("--table") || process.env.MEMORY_JOURNAL_TABLE || "memory.journal");
  const deps: JournalDeps = { journal, reader: createJournalReader(qdrantRequestFactory(), pool) };
  const anchorFile = arg("--anchor-file") || defaultAnchorFile();
  const json = process.argv.includes("--json");

  try {
    switch (cmd) {
      case "migrate": {
        const created = await journal.ensureSchema();
        console.log(`schema ready: ${journal.table}, ${journal.anchorTable}${created.length ? ` (created: ${created.join(", ")})` : ""}`);
        return 0;
      }
      case "status":
        console.log(JSON.stringify({ table: journal.table, ...(await journal.stats()), head: await journal.head() }, null, 2));
        return 0;
      case "anchor": {
        const h = await journal.anchor(anchorFile);
        console.log(h ? `anchored seq ${h.seq} ${h.entry_hash.slice(0, 16)} -> ${anchorFile}` : "journal empty; nothing to anchor");
        return 0;
      }
      case "sweep": {
        if (!process.argv.includes("--dry-run")) await journal.ensureSchema();
        const r = await sweep(deps, { dryRun: process.argv.includes("--dry-run") });
        console.log(json ? JSON.stringify(r, null, 2)
          : `sweep (${r.origin}${r.dry_run ? ", dry run" : ""}): live=${r.live} created=${r.drift.created.length} changed=${r.drift.changed.length} gone=${r.drift.gone.length} written=${r.written}`);
        return 0;
      }
      case "verify": {
        const r = await verifyJournal(deps, { anchorFile });
        console.log(json ? JSON.stringify(r, null, 2) : summarize(r));
        return r.exit_code;
      }
      case "cycle": {
        // Verify runs FIRST against the previous anchor, so tampering since the last run is
        // reported before the sweep folds later changes into the chain (runCycle).
        const r = await runCycle(deps, { anchorFile, graceMs: graceMs() });
        for (const a of r.alerts) {
          process.stderr.write(`${JSON.stringify({ event: "memory_journal_alert", table: journal.table, ...a })}\n`);
        }
        const hook = await sendAlertWebhook(r.alerts, { table: journal.table, exit_code: r.exit_code });
        if (hook) process.stderr.write(`memory-journal: ${hook}\n`);
        if (json) {
          console.log(JSON.stringify(r, null, 2));
        } else {
          for (const a of r.alerts) console.log(describeAlert(a));
          if (r.before) {
            console.log(`pre-sweep drift: created=${r.before.drift.counts.created} changed=${r.before.drift.counts.changed} gone=${r.before.drift.counts.gone}`);
            if (r.before.exit_code === 2) console.log(summarize(r.before));
          }
          if (r.sweep) console.log(`sweep (${r.sweep.origin}): live=${r.sweep.live} written=${r.sweep.written}; anchored seq ${r.anchored_seq ?? 0}`);
          if (r.after) console.log(summarize(r.after));
        }
        return r.exit_code;
      }
    }
    return 64;
  } finally {
    await closeJournalPool();
  }
}

main().then((code) => process.exit(code)).catch((err) => {
  process.stderr.write(`memory-journal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(3);
});
