#!/usr/bin/env node
/**
 * memory-handover: hand the memories of somebody who has left to a teammate. For the operator, on the server.
 *
 *   node dist/memory-handover-cli.js --from alex --to sam                    count, change nothing
 *   node dist/memory-handover-cli.js --from alex --to sam --confirm 12       hand over the 12 shared records
 *   … --include-private                                                      private ones and past sessions as well
 *
 * Environment: QDRANT_URL, QDRANT_API_KEY, CLAUDE_MEMORY_PG_*, BPM_ACCESS_POLICY (the memory server's own settings).
 * Exit: 0 done or counted, 1 failed or not finished, 2 refused, 64 wrong use. Prints no secret and no memory text.
 */
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadAccessPolicy } from "./access-control.js";
import { closeJournalPool, getJournalPool } from "./memory-journal.js";
import { checkHandover, countOwned, handOver, HandoverRefused, toMove, type Counts, type Handover, type HandoverDeps } from "./memory-handover.js";
import { coldTierConfigured } from "./postgres-cold.js";
import { mirrorAuditLog } from "./postgres-mirror.js";

const USAGE = "usage: memory-handover-cli --from <person> --to <person> [--include-private] [--confirm <count>]";

function parse(argv: string[]): { what: Handover; confirm: number | null } | null {
  const values = new Map<string, string>();
  let includePrivate = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--include-private" && !includePrivate) { includePrivate = true; continue; }
    if (!["--from", "--to", "--confirm"].includes(a) || values.has(a) || argv[i + 1] === undefined) return null;
    values.set(a, argv[++i]);
  }
  const from = values.get("--from"), to = values.get("--to"), confirm = values.get("--confirm");
  if (from === undefined || to === undefined || (confirm !== undefined && !/^\d{1,9}$/.test(confirm))) return null;
  return { what: { from, to, includePrivate }, confirm: confirm === undefined ? null : Number(confirm) };
}

async function qdrant(method: string, path: string, body?: unknown): Promise<any> {
  const key = process.env.QDRANT_API_KEY || "", where = path.split("?")[0];
  let res: Response;
  try {
    res = await fetch(`${process.env.QDRANT_URL || "http://localhost:6334"}${path}`, {
      method, redirect: "error", signal: AbortSignal.timeout(120_000),
      headers: { "Content-Type": "application/json", ...(key ? { "api-key": key } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch { throw new Error(`Qdrant did not answer (${method} ${where})`); }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Qdrant answered ${res.status} (${method} ${where})`);
  return ((await res.json()) as { result?: unknown }).result ?? {};
}

/** What the operator should know about the two names before confirming. */
function remarks({ from, to }: Handover): string[] {
  const policy = loadAccessPolicy(process.env), people = [...policy.principals.values()].map((p) => p.person);
  return [
    ...(policy.error ? ["The access policy could not be read, so the names were not checked."] : []),
    ...(!policy.error && !people.includes(to) ? [`${to} is not in the access policy: check the spelling. Nobody sees what is given to a name that nobody has.`] : []),
    ...(people.includes(from) ? [`${from} still has a key. Remove it first, or new memories may be added meanwhile.`] : []),
  ];
}

const table = (counts: ReadonlyMap<string, Counts>): string =>
  [...counts].map(([place, c]) => `  ${place.padEnd(28)} ${String(c.shared).padStart(7)} shared ${String(c.private).padStart(7)} private`).join("\n");

export async function run(argv: string[], deps: HandoverDeps, out: (line: string) => void): Promise<number> {
  const args = parse(argv);
  if (!args) { out(USAGE); return 64; }
  const { what, confirm } = args, { from, to, includePrivate } = what;
  try {
    checkHandover(what);
    if (confirm !== null) {
      const left = await handOver(deps, what, confirm), missed = toMove(left, includePrivate);
      if (left.size > 0) out(`${from} still owns:\n${table(left)}`);
      out(missed > 0 ? `Not finished: ${missed} records were added or changed meanwhile. Start again with the count.` : `Done: ${confirm} records of ${from} now belong to ${to}. It is in the audit log.`);
      return missed > 0 ? 1 : 0;
    }
    const counts = await countOwned(deps, from), n = toMove(counts, includePrivate);
    if (!deps.sql) out("Postgres is not set up here: past sessions and rows of the cold tier were not looked at.");
    if (counts.size === 0) { out(`${from} owns nothing here.`); return 0; }
    out(`${from} owns:\n${table(counts)}`);
    for (const r of remarks(what)) out(r);
    const hidden = toMove(counts, true) - n;
    if (hidden > 0) out(`${hidden} private records stay hidden with ${from}. Only --include-private hands them over; ${to} can then read them.`);
    if (n > 0) out(`Nothing was changed. To hand ${n} records to ${to}, repeat the command with --confirm ${n}. No command undoes it.`);
    return 0;
  } catch (err) {
    if (err instanceof HandoverRefused) { out(`Refused: ${err.message}.`); return 2; }
    const code = (err as { code?: unknown }).code;
    out(`Failed: ${typeof code === "string" ? `Postgres error ${code}` : (err as Error).message}.${confirm === null ? "" : " Some records may already be handed over: start again with the count."}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const pool = coldTierConfigured() ? getJournalPool() : null;
  const code = await run(process.argv.slice(2), {
    qdrant, sql: pool ? (text, params) => pool.query(text, params) : null, mirrorAudit: mirrorAuditLog,
  }, (line) => console.log(line));
  await closeJournalPool();
  process.exit(code);
}
