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
import { withMark } from "./shared-only.js";
import { loadTeamSettings } from "./visibility.js";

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
      body: body === undefined ? undefined : JSON.stringify(loadTeamSettings(process.env, false).sharedOnly ? withMark(method, path, body) : body),
    });
  } catch { throw new Error(`Qdrant did not answer (${method} ${where})`); }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Qdrant answered ${res.status} (${method} ${where})`);
  return ((await res.json()) as { result?: unknown }).result ?? {};
}

/** Why nothing may be given to `to`, or null; and whether `from` still has an entry. */
function look({ from, to }: Handover): { refusal: string | null; stillHere: boolean } {
  const policy = loadAccessPolicy(process.env), people = [...policy.principals.values()].map((p) => p.person);
  const refusal = policy.error ? `the access policy could not be read, so it is not known whether ${to} is a person here`
    : !people.includes(to) ? `${to} is not in the access policy: check the spelling. Nobody sees what is given to a name that nobody has` : null;
  return { refusal, stillHere: people.includes(from) };
}

const records = (n: number): string => `${n} record${n === 1 ? "" : "s"}`;
const table = (counts: ReadonlyMap<string, Counts>): string =>
  [...counts].map(([place, c]) => `  ${place.padEnd(28)} ${String(c.shared).padStart(7)} shared ${String(c.private).padStart(7)} private`).join("\n");

export async function run(argv: string[], deps: HandoverDeps, out: (line: string) => void): Promise<number> {
  const args = parse(argv);
  if (!args) { out(USAGE); return 64; }
  const { what, confirm } = args, { from, to, includePrivate } = what;
  try {
    checkHandover(what);
    const { refusal, stillHere } = look(what);
    if (confirm !== null) {
      if (refusal) throw new HandoverRefused(refusal);
      const { left, moved } = await handOver(deps, what, confirm), missed = toMove(left, includePrivate);
      if (left.size > 0) out(`${from} still owns:\n${table(left)}`);
      out(missed > 0 ? `Handed over: ${records(moved)}. Not finished: ${records(missed)} ${missed === 1 ? "was" : "were"} added or changed meanwhile. Start again with the count.`
        : `Done: ${records(moved)} of ${from} now belong${moved === 1 ? "s" : ""} to ${to}${moved === confirm ? "" : `, ${confirm} were counted before`}. It is in the audit log.`);
      return missed > 0 ? 1 : 0;
    }
    const counts = await countOwned(deps, from), n = toMove(counts, includePrivate);
    if (!deps.sql) out("Postgres is not set up here: past sessions and rows of the cold tier were not looked at.");
    if (counts.size === 0) { out(`${from} owns nothing here.`); return 0; }
    out(`${from} owns:\n${table(counts)}`);
    if (stillHere) out(`${from} still has a key. Remove it first, or new memories may be added meanwhile.`);
    const hidden = toMove(counts, true) - n;
    if (hidden > 0) out(`${hidden === 1 ? "1 private record stays" : `${hidden} private records stay`} hidden with ${from}. Only --include-private hands ${hidden === 1 ? "it" : "them"} over; ${to} can then read ${hidden === 1 ? "it" : "them"}.`);
    if (refusal) out(`Nothing was changed, and nothing can be handed over: ${refusal}.`);
    else if (n > 0) out(`Nothing was changed. No command undoes a hand-over: make a backup first. Then, to hand ${records(n)} to ${to}, repeat the command with --confirm ${n}.`);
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
