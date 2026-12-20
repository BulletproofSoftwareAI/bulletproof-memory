/**
 * The scheduled journal cycle as a control (OWASP Agent Memory Guard P2 item 8).
 *
 *   1. guard     the append-only guard (tables, function, triggers) is checked; a missing or
 *                disabled part is restored and raises guard_restored, or guard_unrestorable
 *                (exit 2) when this role cannot restore it.
 *   2. verify    against the previous anchor, BEFORE the sweep folds new changes into the
 *                chain; a broken chain or anchor raises tampered (exit 2) and stops.
 *   3. classify  memories created since the last run without a journal entry are read; those
 *                carrying instruction-grade trust (isHighTrustRecord) raise high_trust_creation.
 *                The server journals its own writes inline within a second, so the candidates
 *                are re-checked after a grace period and any the server journaled meanwhile
 *                are dropped. The baseline (an empty journal) raises nothing.
 *   4. sweep, anchor, verify again.
 *
 * Creations and disappearances of ordinary memories outside the server are routine (n8n
 * compaction, tiering, TTL) and raise nothing. A change to an existing memory's canonical
 * record outside the server raises changed_outside, as the cycle always has (exit 1).
 *
 * Alerts carry memory ids and counts, never memory text.
 */
import {
  contentHash, isHighTrustRecord, sweep, verifyJournal,
  type JournalDeps, type PgJournal, type SweepResult, type VerifyReport,
} from "./memory-journal.js";

export type CycleAlertKind =
  | "high_trust_creation"
  | "changed_outside"
  | "guard_restored"
  | "guard_unrestorable"
  | "tampered";

export interface CycleAlert {
  kind: CycleAlertKind;
  count: number;
  /** Memory ids, clipped to maxListed; `count` is the full total. */
  ids: string[];
  /** Guard parts, chain or anchor problems. */
  detail: string[];
}

export interface CycleResult {
  exit_code: 0 | 1 | 2;
  alerts: CycleAlert[];
  before: VerifyReport | null;
  sweep: SweepResult | null;
  anchored_seq: number | null;
  after: VerifyReport | null;
}

/** The journal surface the cycle needs; PgJournal provides it. */
export type CycleJournal = Pick<PgJournal, "table" | "heads" | "append" | "entries" | "anchorRows" | "anchor" | "ensureSchema">;

export interface CycleDeps extends Omit<JournalDeps, "journal"> {
  journal: CycleJournal;
  sleep?: (ms: number) => Promise<void>;
}

export interface CycleOptions {
  anchorFile: string;
  /** Wait before classifying out-of-band creations, so inline journaling can land. Default 5000. */
  graceMs?: number;
  /** Ids listed per alert. Default 50. */
  maxListed?: number;
}

export const DEFAULT_ALERT_GRACE_MS = 5000;

function alert(kind: CycleAlertKind, ids: string[], max: number, detail: string[] = []): CycleAlert {
  return { kind, count: ids.length || detail.length, ids: ids.slice(0, max), detail };
}

export async function runCycle(deps: CycleDeps, opts: CycleOptions): Promise<CycleResult> {
  const max = opts.maxListed ?? 50;
  const grace = opts.graceMs ?? DEFAULT_ALERT_GRACE_MS;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const jdeps = deps as unknown as JournalDeps;
  const alerts: CycleAlert[] = [];
  const result: CycleResult = { exit_code: 0, alerts, before: null, sweep: null, anchored_seq: null, after: null };

  // 1. The append-only guard.
  let restored: string[] = [];
  try {
    restored = await deps.journal.ensureSchema();
  } catch (err) {
    alerts.push(alert("guard_unrestorable", [], max, [err instanceof Error ? err.message : String(err)]));
    result.exit_code = 2;
    return result;
  }
  if (restored.length > 0) alerts.push(alert("guard_restored", [], max, restored));

  // 2. Verify against the previous anchor, with every drifted id listed.
  const before = await verifyJournal(jdeps, { anchorFile: opts.anchorFile, maxListed: Number.MAX_SAFE_INTEGER });
  result.before = before;
  if (before.exit_code === 2) {
    alerts.push(alert("tampered", [], max, [
      ...(before.chain.broken ? [`chain broken at seq ${before.chain.broken.seq}: ${before.chain.broken.reason}`] : []),
      ...before.anchors.problems,
    ]));
    result.exit_code = 2;
    return result;
  }

  // 3. Out-of-band creations that carry instruction-grade trust. None on the baseline.
  let highTrust: string[] = [];
  const baseline = before.chain.checked === 0;
  if (!baseline && before.drift.created.length > 0) {
    const current = await deps.reader.readCurrent(before.drift.created);
    highTrust = before.drift.created.filter((id) => isHighTrustRecord(current.get(id)));
    if (highTrust.length > 0 && grace > 0) {
      await sleep(grace);
      // Drop a candidate only when the server journaled exactly the record seen above: a
      // later write through the server (a memory_update on the planted id) leaves a
      // different head, and the alert stands.
      const heads = await deps.journal.heads(highTrust);
      highTrust = highTrust.filter((id) => {
        const seen = current.get(id);
        return !seen || heads.get(id) !== contentHash(seen);
      });
    }
  }

  // 4. Sweep, anchor, verify again.
  result.sweep = await sweep(jdeps);
  const h = await deps.journal.anchor(opts.anchorFile);
  result.anchored_seq = h?.seq ?? null;
  const after = await verifyJournal(jdeps, { anchorFile: opts.anchorFile, maxListed: max });
  result.after = after;

  if (highTrust.length > 0) alerts.push(alert("high_trust_creation", highTrust, max));
  if (before.drift.changed.length > 0) alerts.push(alert("changed_outside", before.drift.changed, max));
  if (after.exit_code === 2) {
    alerts.push(alert("tampered", [], max, [
      ...(after.chain.broken ? [`chain broken at seq ${after.chain.broken.seq}: ${after.chain.broken.reason}`] : []),
      ...after.anchors.problems,
    ]));
  }
  // Clip the before report's lists only now, after classification used them in full.
  for (const k of ["created", "changed", "gone"] as const) before.drift[k] = before.drift[k].slice(0, max);

  const raised = alerts.some((a) => a.kind !== "tampered") ? 1 : 0;
  result.exit_code = Math.max(after.exit_code, raised) as 0 | 1 | 2;
  return result;
}

/** One line per alert for the log, ids only. */
export function describeAlert(a: CycleAlert): string {
  switch (a.kind) {
    case "high_trust_creation":
      return `ALERT high_trust_creation: ${a.count} memor${a.count === 1 ? "y" : "ies"} created outside the server with instruction-grade trust: ${a.ids.join(", ")}`;
    case "changed_outside":
      return `ALERT changed_outside: ${a.count} memor${a.count === 1 ? "y" : "ies"} changed outside the server: ${a.ids.join(", ")}`;
    case "guard_restored":
      return `ALERT guard_restored: the journal's append-only guard was incomplete and has been restored (${a.detail.join("; ")})`;
    case "guard_unrestorable":
      return `ALERT guard_unrestorable: the journal's append-only guard is incomplete and this role cannot restore it (${a.detail.join("; ")})`;
    case "tampered":
      return `ALERT tampered: the journal no longer matches its chain or anchors (${a.detail.join("; ")})`;
  }
}

/**
 * POST the alerts to MEMORY_JOURNAL_ALERT_URL (http or https), with MEMORY_JOURNAL_ALERT_API_KEY
 * as x-api-key when set. Returns an error string, or null when sent or nothing was configured.
 */
export async function sendAlertWebhook(
  alerts: CycleAlert[], meta: { table: string; exit_code: number },
  env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const url = (env.MEMORY_JOURNAL_ALERT_URL || "").trim();
  if (!url || alerts.length === 0) return null;
  let u: URL;
  try { u = new URL(url); } catch { return "MEMORY_JOURNAL_ALERT_URL is not a URL"; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "MEMORY_JOURNAL_ALERT_URL must be http:// or https://";
  if (u.username || u.password) return "MEMORY_JOURNAL_ALERT_URL must not carry a user name or password";
  const key = env.MEMORY_JOURNAL_ALERT_API_KEY || "";
  try {
    const res = await fetchImpl(u, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(key ? { "x-api-key": key } : {}) },
      body: JSON.stringify({ event: "memory_journal_alert", table: meta.table, exit_code: meta.exit_code, ts: new Date().toISOString(), alerts }),
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    return res.ok ? null : `alert webhook answered HTTP ${res.status}`;
  } catch (err) {
    return `alert webhook failed: ${err instanceof Error ? err.name : "error"}`;
  }
}
