// src/security-events.ts — structured security events, counters and alerts
// (OWASP Agent Memory Guard P2 item 12; spec docs/specs/2026-12-20-amg-policy-events-pinning-spec.md).
//
// One event per guard decision. Each event carries its decision trace (every
// finding and the action the policy took for it), the policy that decided, and
// ids and digests only: never memory text, tags, sources or projects.
//
// Sinks, all on by default:
//   counters   in process, served as Prometheus text on the governance bridge
//              (GET /metrics). Always on.
//   stderr     one `[security-event] {json}` line. BPM_SECURITY_EVENTS_STDERR:
//              flagged (default: anything but an allow, every model pin failure
//              and every audit-write failure) | all | off.
//   postgres   audit.security_events, append-only (db/init/010). On whenever the
//              Postgres connection (CLAUDE_MEMORY_PG_*) is configured;
//              BPM_SECURITY_EVENTS_PG=off turns it off.
//   alert      audit-write failures and model pin failures are POSTed to
//              BPM_SECURITY_ALERT_URL when set (x-api-key BPM_SECURITY_ALERT_API_KEY),
//              at most once per kind per minute, with the count suppressed since.
//
// A sink that fails never fails the caller: the failure is counted
// (bpm_security_event_sink_failures_total) and reported on stderr.

import { randomUUID } from "node:crypto";
import type { GuardTraceEntry } from "./memory-guard.js";

export const SECURITY_EVENT_SCHEMA = "bpm.security_event.v1";

export type SecurityEventKind = "guard_decision" | "model_pin" | "audit_write_failure";

/** What happened to the write the decision was about. */
export type GuardApplied = "stored" | "restricted" | "quarantined" | "rejected" | "monitored" | "answered";

export interface GuardDecisionInput {
  /** Which path decided: store_point, memory_store, guard_screen. */
  writer: string;
  collection: string;
  point_id?: string;
  /** The collection the point landed in (the quarantine collection when held). */
  landed_in?: string;
  action: string;
  outcome: string;
  applied: GuardApplied;
  mode: string;
  policy: { name: string; sha256: string } | null;
  trace: readonly GuardTraceEntry[];
  /** Keyed fingerprint (audit-text.ts) of the content as screened (masked), so two events about one write can be joined. */
  content_sha256?: string | null;
  /** Why a reject happened outside the screen (rate_limit, provenance). */
  reason?: string;
}

export interface SecurityEvent {
  schema: typeof SECURITY_EVENT_SCHEMA;
  id: string;
  ts: string;
  kind: SecurityEventKind;
  /** True when the event needs a person: anything but an allow, a pin failure, an audit failure. */
  flagged: boolean;
  decision?: GuardDecisionInput;
  model_pin?: ModelPinEventInput;
  audit_failure?: { action: string; reason: string };
}

export interface ModelPinEventInput {
  /** embedding, classifier or reranker. */
  role: string;
  model: string;
  state: string;
  expected?: string;
  observed?: string | null;
}

// ── Counters ───────────────────────────────────────────────────────────────

const counters = new Map<string, { help: string; values: Map<string, number> }>();

function labelKey(labels: Record<string, string>): string {
  return Object.keys(labels).sort().map((k) => `${k}="${escapeLabel(labels[k])}"`).join(",");
}

function escapeLabel(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, "\\\"");
}

/** Add `n` to a counter. Label values come from fixed vocabularies, never from caller text. */
export function incCounter(name: string, help: string, labels: Record<string, string> = {}, n = 1): void {
  let c = counters.get(name);
  if (!c) { c = { help, values: new Map() }; counters.set(name, c); }
  const k = labelKey(labels);
  c.values.set(k, (c.values.get(k) ?? 0) + n);
}

/** Read one counter value (tests, health). */
export function counterValue(name: string, labels: Record<string, string> = {}): number {
  return counters.get(name)?.values.get(labelKey(labels)) ?? 0;
}

/** Gauges are computed at scrape time from the callbacks registered here. */
type GaugeRow = { labels: Record<string, string>; value: number };
const gauges = new Map<string, { help: string; read: () => GaugeRow[] }>();

export function registerGauge(name: string, help: string, read: () => GaugeRow[]): void {
  gauges.set(name, { help, read });
}

/** The Prometheus text exposition (format 0.0.4) of every counter and gauge. */
export function renderPrometheus(): string {
  const out: string[] = [];
  for (const [name, c] of [...counters.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    out.push(`# HELP ${name} ${c.help}`, `# TYPE ${name} counter`);
    for (const [k, v] of c.values) out.push(`${name}${k ? `{${k}}` : ""} ${v}`);
  }
  for (const [name, g] of [...gauges.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    let rows: GaugeRow[] = [];
    try { rows = g.read(); } catch { rows = []; }
    out.push(`# HELP ${name} ${g.help}`, `# TYPE ${name} gauge`);
    for (const r of rows) {
      const k = labelKey(r.labels);
      out.push(`${name}${k ? `{${k}}` : ""} ${Number.isFinite(r.value) ? r.value : 0}`);
    }
  }
  return out.join("\n") + "\n";
}

// ── Sinks ──────────────────────────────────────────────────────────────────

export type PostgresEventSink = (ev: SecurityEvent) => Promise<void>;
let postgresSink: PostgresEventSink | null = null;
const listeners = new Set<(ev: SecurityEvent) => void>();

/** Wire the Postgres sink (index.ts, from postgres-mirror). */
export function setPostgresEventSink(sink: PostgresEventSink | null): void {
  postgresSink = sink;
}

/** Observe every event (tests). Returns the unsubscribe function. */
export function onSecurityEvent(fn: (ev: SecurityEvent) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

type StderrMode = "flagged" | "all" | "off";
function stderrMode(env: NodeJS.ProcessEnv = process.env): StderrMode {
  const v = (env.BPM_SECURITY_EVENTS_STDERR ?? "").trim().toLowerCase();
  return v === "all" || v === "off" ? v : "flagged";
}

function postgresEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.BPM_SECURITY_EVENTS_PG ?? "").trim().toLowerCase();
  return !(v === "off" || v === "false" || v === "0" || v === "no");
}

const SINK_FAILURES = "bpm_security_event_sink_failures_total";

function sinkFailed(sink: string, err: unknown): void {
  incCounter(SINK_FAILURES, "Security events a sink could not record.", { sink });
  process.stderr.write(`[security-event] ${sink} sink failed: ${err instanceof Error ? err.name : "error"}\n`);
}

function dispatch(ev: SecurityEvent): void {
  incCounter("bpm_security_events_total", "Security events emitted, by kind.", { kind: ev.kind });
  const mode = stderrMode();
  if (mode === "all" || (mode === "flagged" && ev.flagged)) {
    try { process.stderr.write(`[security-event] ${JSON.stringify(ev)}\n`); } catch (err) { sinkFailed("stderr", err); }
  }
  if (postgresSink && postgresEnabled()) {
    try {
      postgresSink(ev).catch((err: unknown) => sinkFailed("postgres", err));
    } catch (err) {
      sinkFailed("postgres", err);
    }
  }
  for (const fn of listeners) {
    try { fn(ev); } catch { /* a test listener never breaks a write */ }
  }
}

function base(kind: SecurityEventKind, flagged: boolean): Omit<SecurityEvent, "decision" | "model_pin" | "audit_failure"> {
  return { schema: SECURITY_EVENT_SCHEMA, id: randomUUID(), ts: new Date().toISOString(), kind, flagged };
}

/** One guard decision. Counted by writer, action and what was applied. */
export function emitGuardDecision(d: GuardDecisionInput): SecurityEvent {
  const ev: SecurityEvent = { ...base("guard_decision", d.action !== "allow" || d.applied === "rejected"), decision: { ...d, trace: [...d.trace] } };
  incCounter("bpm_guard_decisions_total", "Guard decisions, by writer, action and what was applied.", {
    writer: d.writer, action: d.action, applied: d.applied,
  });
  for (const t of d.trace) {
    incCounter("bpm_guard_findings_total", "Guard findings, by finding family and action.", {
      finding: t.finding.startsWith("secret.") ? t.finding : t.finding.split(".")[0], action: t.action,
    });
  }
  dispatch(ev);
  return ev;
}

/** A model pin check that did not verify (or a change of state). */
export function emitModelPin(p: ModelPinEventInput): SecurityEvent {
  const flagged = p.state !== "verified" && p.state !== "unpinned";
  const ev: SecurityEvent = { ...base("model_pin", flagged), model_pin: { ...p } };
  incCounter("bpm_model_pin_checks_total", "Model digest pin checks, by role and result.", { role: p.role, state: p.state });
  dispatch(ev);
  if (flagged) void alert("model_pin", { role: p.role, model: p.model, state: p.state });
  return ev;
}

/**
 * An audit record that could not be written. Counted, reported on stderr and
 * alerted; the caller's operation is not failed (the audit log is a record of
 * it, not a gate on it).
 */
export function recordAuditWriteFailure(action: string, reason: string): SecurityEvent {
  incCounter("bpm_audit_write_failures_total", "Audit records that could not be written, by reason.", { reason });
  const ev: SecurityEvent = { ...base("audit_write_failure", true), audit_failure: { action, reason } };
  dispatch(ev);
  void alert("audit_write_failure", { action, reason });
  return ev;
}

// ── Alert webhook ──────────────────────────────────────────────────────────

const ALERT_INTERVAL_MS = 60_000;
const lastAlert = new Map<string, { at: number; suppressed: number }>();
let alertFetch: typeof fetch = (...a) => fetch(...a);

/** Test seam: the fetch the alert webhook uses, and the throttle reset. */
export function _setAlertFetchForTests(f: typeof fetch | null): void {
  alertFetch = f ?? ((...a) => fetch(...a));
  lastAlert.clear();
}

/**
 * POST one alert to BPM_SECURITY_ALERT_URL, at most once per kind per minute.
 * Returns an error string, or null when sent, throttled or not configured.
 */
export async function alert(kind: string, detail: Record<string, string>, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const url = (env.BPM_SECURITY_ALERT_URL || "").trim();
  if (!url) return null;
  const now = Date.now();
  // Throttled per kind and per subject (the model role, or the failure reason), so an
  // embedding pin failure does not hide a classifier pin failure in the same minute.
  const throttleKey = `${kind}\u0000${detail.role ?? detail.reason ?? ""}`;
  const last = lastAlert.get(throttleKey);
  if (last && now - last.at < ALERT_INTERVAL_MS) { last.suppressed++; return null; }
  const suppressed = last?.suppressed ?? 0;
  lastAlert.set(throttleKey, { at: now, suppressed: 0 });
  let u: URL;
  try { u = new URL(url); } catch { return report("BPM_SECURITY_ALERT_URL is not a URL"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") return report("BPM_SECURITY_ALERT_URL must be http:// or https://");
  if (u.username || u.password) return report("BPM_SECURITY_ALERT_URL must not carry a user name or password");
  const key = env.BPM_SECURITY_ALERT_API_KEY || "";
  try {
    const res = await alertFetch(u, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(key ? { "x-api-key": key } : {}) },
      body: JSON.stringify({ event: "bpm_security_alert", kind, ts: new Date(now).toISOString(), suppressed_since_last: suppressed, ...detail }),
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    await res.body?.cancel().catch(() => {});
    return res.ok ? null : report(`alert webhook answered HTTP ${res.status}`);
  } catch (err) {
    return report(`alert webhook failed: ${err instanceof Error ? err.name : "error"}`);
  }
}

function report(msg: string): string {
  incCounter(SINK_FAILURES, "Security events a sink could not record.", { sink: "alert" });
  process.stderr.write(`[security-event] ${msg}\n`);
  return msg;
}

/** Test seam: clear every counter and listener. */
export function _resetSecurityEventsForTests(): void {
  counters.clear();
  listeners.clear();
  lastAlert.clear();
}
