// `node dist/audit-clean-cli.js` (npm run audit:clean): counts the audit entries and recall records that earlier versions
// wrote with readable text or a plain digest of it, and with --apply --backup <file> replaces both with fingerprints.
// Never run by the server.
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { AuditCleanRefused, cleanAudit, type AuditCleanDeps, type AuditCleanResult } from "./audit-clean.js";
import { asSystem } from "./visibility.js";

export const HELP = `Usage: node dist/audit-clean-cli.js [--apply --backup <file>] [--json]

Without --apply it only counts. With --apply it first writes every entry it is going to change to
<file> (a new file, readable by you only), then replaces the text in them, and plain digests of
texts, with fingerprints made with BPM_AUDIT_KEY.
The backup holds the old text: delete it when you no longer need it.`;

export function parseArgs(argv: string[]): { apply: boolean; json: boolean; help: boolean; backup?: string } | { error: string } {
  const out: { apply: boolean; json: boolean; help: boolean; backup?: string } = { apply: false, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--apply") out.apply = true;
    else if (a === "--json") out.json = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--backup") {
      const file = argv[++i];
      if (!file || file.startsWith("--")) return { error: "--backup needs a file name" };
      out.backup = file;
    } else return { error: `unknown argument ${a}` };
  }
  if (out.backup && !out.apply) return { error: "--backup is only used with --apply" };
  return out;
}

export function report(r: AuditCleanResult): string {
  const total = Object.values(r.to_clean).reduce((a, b) => a + b, 0);
  const lines = [
    `Audit entries read: ${r.entries_read}`,
    `Written by an earlier version: ${total}, of them with text: ${r.with_text}`,
    ...Object.entries(r.to_clean).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([action, n]) => `  ${n}  ${action}`),
    r.recall_queries === null ? "Recall records: not looked at, Postgres is not configured" : `Recall records with a readable query: ${r.recall_queries}`,
  ];
  if (r.with_digest + r.recall_digests > 0) lines.push(`With a plain digest of a text: ${r.with_digest} audit entries, ${r.recall_digests} recall records`);
  if (r.in_use > 0) lines.push(`Left out, because a delete is still comparing them: ${r.in_use}. Run this again in an hour.`);
  const done = r.applied;
  if (!done) lines.push(total + (r.recall_queries ?? 0) + r.with_digest + r.recall_digests > 0 ? "Nothing was changed. To clean them: --apply --backup <file>" : "There is nothing to clean.");
  else {
    lines.push(`Cleaned: ${done.entries} audit entries, ${done.recall_queries} recall records`);
    if (done.changed_since > 0) lines.push(`Changed or removed by somebody else meanwhile, so left alone: ${done.changed_since}. Run this again.`);
    lines.push(...done.errors.map((e) => `Error: ${e}`));
    lines.push(`Backup: ${done.backup}. It holds the old text; delete it when you no longer need it.`);
  }
  return lines.join("\n");
}

type Out = (line: string) => void;
export async function runCli(argv: string[], load: () => Promise<AuditCleanDeps>, out: Out, err: Out): Promise<number> {
  const args = parseArgs(argv);
  if ("error" in args) { err(`${args.error}\n\n${HELP}`); return 2; }
  if (args.help) { out(HELP); return 0; }
  try {
    const deps = await load(), r = await asSystem(() => cleanAudit(deps, args)); // in team mode an entry can belong to a person
    out(args.json ? JSON.stringify(r) : report(r));
    return r.applied && (r.applied.errors.length > 0 || r.applied.changed_since > 0) ? 1 : 0;
  } catch (e) {
    err(`audit-clean: ${e instanceof Error ? e.message : String(e)}`);
    return e instanceof AuditCleanRefused ? 2 : 1;
  }
}

async function defaultDeps(): Promise<AuditCleanDeps> {
  const { settleDeps } = await import("./index.js");
  const { readableTraces, replaceTraceQuery } = await import("./recall-trace.js");
  return { ...settleDeps, readableTraces, replaceTraceQuery };
}

const isDirectRun = (() => {
  try {
    return process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();
if (isDirectRun) {
  void runCli(process.argv.slice(2), defaultDeps, (l) => process.stdout.write(`${l}\n`), (l) => process.stderr.write(`${l}\n`))
    .then((code) => process.exit(code));
}
