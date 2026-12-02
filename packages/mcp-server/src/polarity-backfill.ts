// Memory polarity backfill and sweep: core. Spec docs/specs/2026-10-10-memory-polarity-architecture.md
// rev 3.6, section 6 (tasks T10-T13). The CLI is src/polarity-backfill-cli.ts.
//
// Every mode takes BackfillDeps (Qdrant transport, PG helpers, classify, appendAudit,
// clock, fs, redactor, ...), so the tests drive it with fakes and no live service.
//
// BRD 3.6 hard limits enforced here:
//   - no bulk write without a dry-run manifest, the operator's approval token (the manifest's
//     sha256) and an exact-rollback snapshot (C-POL-10, C-POL-11);
//   - an explicit polarity is never overwritten (filters `must_not explicit`, C-POL-9c);
//   - memory content never leaves the host: the classifier is loopback-only (C-POL-7),
//     manifests, snapshots, checkpoints, audit details and stdout are content-free
//     (C-POL-8); redacted samples go only to runs/<id>/samples.md (0600) in the local
//     state dir, never to the dry-run report (review H4).
// CISO conditions: C-POL-7, 8, 9a-g, 10, 11, 12, 22b, 28b, 29a (see each section).

import { dirname, join } from "node:path";
import * as pgCold from "./postgres-cold.js";
import {
  POLARITY_VALUES, POLARITY_SOURCE_VALUES, POLARITY_MODEL, POLARITY_PROMPT_VERSION,
  POLARITY_MODEL_MANIFEST_PREFIX, POLARITY_MODEL_LAYER_DIGEST,
  POLARITY_FALLBACK_REASONS, isLoopbackUrl, regexPolarity,
  type PolarityT, type PolarityResult, type PolarityChainResult, type PolarityFallbackReason,
} from "./polarity.js";
import {
  QDRANT_ALLOWLIST, PG_COLLECTION, BACKFILL_ALLOWLIST, isDeniedCollection,
  checkStateDir, ensureStateDir, ensurePrivateDir, writePrivateFile, exists,
  acquireLock, inQuietWindow, inWriteStopWindow, utcStamp, createGuardedQdrant, createGateGuard, runFixtureCheck,
  sha256Hex, canonicalJson, QdrantRequestError, GATE_CHECK_EVERY,
  type BackfillFs, type QdrantTransport, type GuardedQdrant, type QdrantFilter, type QdrantPoint,
  type PointId, type LockHandle, type GateGuard, type GateCounter, type GateName, type GateLog, type FixtureCheckResult,
} from "./polarity-backfill-io.js";

// ── Exit codes ─────────────────────────────────────────────────────────────
export const EXIT = {
  OK: 0,
  REFUSED: 1,      // preflight, drift, token or approval refusal; any failure
  USAGE: 2,        // bad flags (zero requests)
  GATE: 3,         // gate-health guard stop (C-POL-29a)
  DEGRADED: 4,     // regex share over 20% (REQ-POL-017)
  WINDOW: 75,      // C-POL-12: in, or reaching, the 02:00-07:00 window (EX_TEMPFAIL)
} as const;

// ── Seams ──────────────────────────────────────────────────────────────────
export interface ColdPolarityStore {
  scanColdPolarity: typeof pgCold.scanColdPolarity;
  labelColdPolarityBatch: typeof pgCold.labelColdPolarityBatch;
  stampColdLegacyBatch: typeof pgCold.stampColdLegacyBatch;
  restoreColdPolarityBatch: typeof pgCold.restoreColdPolarityBatch;
  scanColdByRun: typeof pgCold.scanColdByRun;
  snapshotColdPolarity: typeof pgCold.snapshotColdPolarity;
  countColdPolarity: typeof pgCold.countColdPolarity;
}
export const defaultColdStore: ColdPolarityStore = {
  scanColdPolarity: pgCold.scanColdPolarity,
  labelColdPolarityBatch: pgCold.labelColdPolarityBatch,
  stampColdLegacyBatch: pgCold.stampColdLegacyBatch,
  restoreColdPolarityBatch: pgCold.restoreColdPolarityBatch,
  scanColdByRun: pgCold.scanColdByRun,
  snapshotColdPolarity: pgCold.snapshotColdPolarity,
  countColdPolarity: pgCold.countColdPolarity,
};

export interface BackfillDeps {
  qdrant: QdrantTransport;                                   // raw transport; wrapped by the guarded client
  pg: ColdPolarityStore;
  /** classifyPolarity with bypassCap; never rejects in production. */
  classify: (content: string, opts: { timeoutMs: number }) => Promise<PolarityResult>;
  /** logAudit from src/index.ts (append-only, content-free details). null = not written. */
  appendAudit: (action: string, details: Record<string, unknown>) => Promise<string | null>;
  clock: () => Date;
  fs: BackfillFs;
  /** The BPM_REDACTOR_PATH executable as a stdin->stdout filter (P2). null = no redactor: no samples. */
  redactor: ((text: string) => Promise<string | null>) | null;
  /** C-POL-28b chain incl. step 3 (runner argv), the CLI composes it. */
  modelChain: () => Promise<PolarityChainResult>;
  gateCounter: GateCounter;
  /** The logs the gate guard watches (BPM_GATE_LOGS); empty: the guard is off. */
  gateLogs: readonly GateLog[];
  gitSha: () => Promise<string>;
  ollamaUrl: string;
  qdrantUrl: string;
  home: string;
  repoRoot: string;
  uid: number;
  fixtures: { scored: string; adversarial: string };
  /** Vault folder for the dry-run report (6.4); a missing folder falls back to the run dir. */
  reportDir: string;
  out: (line: string) => void;
  err: (line: string) => void;
  /** 6.10 N-1: the sweep's only route to propagation. Undefined until T19 wires runPropagate. */
  propagate?: PropagateSeam;
  /**
   * 6.11.1: the replica names in table order. The CLI passes the BULLETPROOF_MEMORY_REPLICAS
   * table (src/polarity-targets.ts); undefined or empty means no propagation. Part of the
   * approved sweep config, so a changed replica set needs a fresh approval.
   */
  propagateTargets?: readonly string[];
}

export interface BackfillOptions {
  collections: string[];   // a subset of BACKFILL_ALLOWLIST, allowlist order
  stateDir: string;        // the raw --state-dir value
  concurrency: number;     // 1-2
  timeoutMs: number;       // 1000-30000
  batchSize: number;       // 10-500
  maxPoints: number;       // sweep cap, 1-500
}

export interface RunResult {
  code: number;
  reason?: string;
  run_id?: string;
  token?: string;
  manifest?: string;
  report?: string;
  /** runs/<id>/samples.md in the state dir, when any redacted sample was kept (H4). */
  samples?: string;
}

// ── Per-point action (6.4) ─────────────────────────────────────────────────
export type BackfillAction = "skip_explicit" | "stamp_legacy" | "skip_already" | "skip_nonconforming"
  | "skip_null_payload" | "skip_no_content" | "label";
export const BACKFILL_ACTIONS: readonly BackfillAction[] = [
  "label", "stamp_legacy", "skip_explicit", "skip_already", "skip_nonconforming", "skip_null_payload", "skip_no_content",
];
export type Store = "qdrant" | "pg";
export type Method = "ollama" | "regex";

const isEmptyValue = (v: unknown): boolean => v === undefined || v === null;
const isPolarity = (v: unknown): v is PolarityT => typeof v === "string" && (POLARITY_VALUES as readonly string[]).includes(v);
const isSource = (v: unknown): boolean => typeof v === "string" && (POLARITY_SOURCE_VALUES as readonly string[]).includes(v);

/**
 * "Empty" means absent or null, which is what Qdrant's is_empty matches (an empty
 * string is not empty there), so the plan never schedules a write the filter would
 * silently skip.
 */
export function computeAction(p: { payloadNull?: boolean; polarity: unknown; polarity_source: unknown; content: unknown }): BackfillAction {
  if (p.payloadNull) return "skip_null_payload";
  if (p.polarity_source === "explicit") return "skip_explicit";
  if (!isEmptyValue(p.polarity)) {
    if (!isPolarity(p.polarity)) return "skip_nonconforming";
    if (isEmptyValue(p.polarity_source)) return "stamp_legacy";            // C-POL-9f
    return isSource(p.polarity_source) ? "skip_already" : "skip_nonconforming";
  }
  if (!isEmptyValue(p.polarity_source) && !isSource(p.polarity_source)) return "skip_nonconforming";
  if (typeof p.content !== "string" || p.content.trim().length === 0) return "skip_no_content";
  return "label";
}

/** Content-free rendering of a before-value: enum members verbatim, anything else as a short hash. */
export function safeValue(v: unknown, allowed: readonly string[]): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v === "string" && allowed.includes(v)) return v;
  return `#sha256:${sha256Hex(JSON.stringify(v)).slice(0, 12)}`;
}

export interface BeforeImage { had_polarity: boolean; polarity: string | null; had_polarity_source: boolean; polarity_source: string | null }
export interface ManifestEntry {
  store: Store;
  collection: string;
  id: PointId;
  before: BeforeImage;
  action: BackfillAction;
  polarity?: PolarityT;
  polarity_source?: "backfill_ollama" | "backfill_regex" | "legacy";
  method?: Method;
  fallback_reason?: PolarityFallbackReason;
}

export function beforeImage(had: { polarity: boolean; source: boolean }, polarity: unknown, source: unknown): BeforeImage {
  return {
    had_polarity: had.polarity,
    polarity: safeValue(polarity, POLARITY_VALUES),
    had_polarity_source: had.source,
    polarity_source: safeValue(source, POLARITY_SOURCE_VALUES),
  };
}

/** Fixed key order and `\n` line ends (6.4). */
export function manifestLine(e: ManifestEntry): string {
  const o: Record<string, unknown> = {
    store: e.store, collection: e.collection, id: e.id,
    before: { had_polarity: e.before.had_polarity, polarity: e.before.polarity,
      had_polarity_source: e.before.had_polarity_source, polarity_source: e.before.polarity_source },
    action: e.action,
  };
  if (e.polarity !== undefined) o.polarity = e.polarity;
  if (e.polarity_source !== undefined) o.polarity_source = e.polarity_source;
  if (e.method !== undefined) o.method = e.method;
  if (e.fallback_reason !== undefined) o.fallback_reason = e.fallback_reason;
  return JSON.stringify(o);
}

export function compareEntries(a: { store: string; collection: string; id: PointId }, b: { store: string; collection: string; id: PointId }): number {
  if (a.store !== b.store) return a.store < b.store ? -1 : 1;
  if (a.collection !== b.collection) return a.collection < b.collection ? -1 : 1;
  const x = String(a.id); const y = String(b.id);
  return x === y ? 0 : x < y ? -1 : 1;
}

// ── Counts and classification guards ──────────────────────────────────────
export interface RunCounts {
  total_points: number;
  classified: number;
  pg_reused: number;
  absent_collections: string[];
  by_collection: Record<string, Record<BackfillAction, number>>;
  labels: Record<string, Record<PolarityT, { ollama: number; regex: number }>>;
  regex_constraints: number;
}
export interface FallbackCounts { ollama: number; regex: number; by_reason: Record<string, number> }

export function emptyCounts(): RunCounts {
  return { total_points: 0, classified: 0, pg_reused: 0, absent_collections: [], by_collection: {}, labels: {}, regex_constraints: 0 };
}
export function emptyFallback(): FallbackCounts {
  return { ollama: 0, regex: 0, by_reason: Object.fromEntries(POLARITY_FALLBACK_REASONS.map((r) => [r, 0])) };
}

function bumpAction(c: RunCounts, collection: string, a: BackfillAction): void {
  const row = c.by_collection[collection] ??= Object.fromEntries(BACKFILL_ACTIONS.map((x) => [x, 0])) as Record<BackfillAction, number>;
  row[a]++;
  c.total_points++;
}
function bumpLabel(c: RunCounts, collection: string, polarity: PolarityT, method: Method): void {
  const row = c.labels[collection] ??= {
    constraint: { ollama: 0, regex: 0 }, directive: { ollama: 0, regex: 0 }, preference: { ollama: 0, regex: 0 },
  };
  row[polarity][method]++;
  if (polarity === "constraint" && method === "regex") c.regex_constraints++;   // C-POL-9g
}

export const DEGRADED_WINDOW = 100;
export const DEGRADED_SHARE = 0.2;

export type StopReason =
  | { kind: "gate"; gate: GateName; delta: number | null }
  | { kind: "degraded"; share: number; window: number }
  | { kind: "window" };

/**
 * Wraps deps.classify with the C-POL-29a gate-health check after every 100 calls, the
 * REQ-POL-017 degradation guard (regex share over the last 100 point classifications
 * above 20%), the C-POL-12 window, and the fallback counts. Returns null once stopped.
 */
export class GuardedClassifier {
  calls = 0;
  stop: StopReason | null = null;
  readonly fallback: FallbackCounts = emptyFallback();
  private window: Method[] = [];

  constructor(private readonly deps: BackfillDeps, private readonly gate: GateGuard, private readonly timeoutMs: number,
    private readonly windowStop: (d: Date) => boolean) {}

  async classify(text: string, trackPoint: boolean): Promise<PolarityResult | null> {
    if (this.stop) return null;
    if (this.windowStop(this.deps.clock())) { this.stop = { kind: "window" }; return null; }
    let r: PolarityResult;
    try {
      r = await this.deps.classify(text, { timeoutMs: this.timeoutMs });
    } catch {
      r = { polarity: regexPolarity(text), polarity_source: "regex", fallback_reason: "internal_error", latency_ms: 0 };
    }
    this.calls++;
    if (this.calls % GATE_CHECK_EVERY === 0 && !this.stop) {
      const g = await this.gate.check();
      if (!g.ok) this.stop = { kind: "gate", gate: g.gate, delta: "delta" in g ? g.delta : null };
    }
    if (trackPoint) {
      const m: Method = r.polarity_source === "ollama" ? "ollama" : "regex";
      this.fallback[m]++;
      if (r.fallback_reason) this.fallback.by_reason[r.fallback_reason] = (this.fallback.by_reason[r.fallback_reason] ?? 0) + 1;
      this.window.push(m);
      if (this.window.length > DEGRADED_WINDOW) this.window.shift();
      if (this.window.length >= DEGRADED_WINDOW) this.checkDegraded();
    }
    return r;
  }

  /**
   * 6.4: the share over the LAST 100 classifications, so it is judged only once 100 exist.
   * A smaller run (a typical hourly sweep) is never stopped by it; its fallback counts are
   * still recorded in the manifest header, the audit event and stdout (REQ-POL-017).
   */
  checkDegraded(): void {
    if (this.stop || this.window.length < DEGRADED_WINDOW) return;
    const share = this.window.filter((m) => m === "regex").length / this.window.length;
    if (share > DEGRADED_SHARE) this.stop = { kind: "degraded", share, window: this.window.length };
  }
}

export function describeStop(s: StopReason): string {
  if (s.kind === "gate") return `gate_contention gate=${s.gate} delta=${s.delta ?? "unreadable"}`;
  if (s.kind === "degraded") return `degraded regex_share=${Math.round(s.share * 100)}% window=${s.window}`;
  return "window";
}
export function stopExit(s: StopReason): number {
  return s.kind === "gate" ? EXIT.GATE : s.kind === "degraded" ? EXIT.DEGRADED : EXIT.WINDOW;
}

// ── Preflight (6.3) ────────────────────────────────────────────────────────
export type Mode = "dry_run" | "write" | "rollback" | "verify" | "sweep" | "sweep_dry_run" | "approve_sweep" | "propagate";

export interface RunContext {
  deps: BackfillDeps;
  opts: BackfillOptions;
  stateDir: string;
  lock: LockHandle;
  qdrant: GuardedQdrant;
  qdrantCollections: string[];
  pgIncluded: boolean;
  chain: PolarityChainResult | null;
  gate: GateGuard | null;
}

interface PreflightPlan {
  mode: Mode;
  modelPin: boolean;
  gateGuard: boolean;
  /** "refuse" exits 75 in the window; "sweep" exits 0 and logs `window`; "none" skips. */
  window: "refuse" | "sweep" | "none";
  /** Rollback and verify always cover the full allowlist (6.7 step 2). */
  fullAllowlist?: boolean;
}

export type PreflightOutcome = { ok: true; ctx: RunContext } | { ok: false; result: RunResult };

function refuse(deps: BackfillDeps, code: number, reason: string): { ok: false; result: RunResult } {
  deps.err(`[polarity-backfill] refused: ${reason}`);
  return { ok: false, result: { code, reason } };
}

/**
 * The 6.3 table. Order: allowlist (1), state dir (6; no request and no mkdir before it
 * passes), Ollama and Qdrant loopback (2, before any read), window (4), lock (5), model
 * pin (3; every sweep run, A-4), gate-health start counts (5a). The fixture check (7)
 * is the dry run's own first step.
 */
export async function preflight(deps: BackfillDeps, opts: BackfillOptions, plan: PreflightPlan): Promise<PreflightOutcome> {
  const collections = plan.fullAllowlist ? [...BACKFILL_ALLOWLIST] : opts.collections;
  if (collections.length === 0 || collections.some((c) => !BACKFILL_ALLOWLIST.includes(c) || isDeniedCollection(c))) {
    return refuse(deps, EXIT.USAGE, "collections outside the allowlist (C-POL-9a)");
  }
  const sdCtx = { fs: deps.fs, home: deps.home, repoRoot: deps.repoRoot, uid: deps.uid };
  const sd = await checkStateDir(opts.stateDir, sdCtx);
  if (!sd.ok) return refuse(deps, EXIT.REFUSED, `${sd.reason} (C-POL-8, C-POL-22b)`);
  if (!isLoopbackUrl(deps.ollamaUrl)) return refuse(deps, EXIT.REFUSED, "Ollama URL is not loopback (C-POL-7)");
  if (!isLoopbackUrl(deps.qdrantUrl)) return refuse(deps, EXIT.REFUSED, "Qdrant URL is not loopback (C-POL-8)");
  if (plan.window !== "none" && inQuietWindow(deps.clock())) {
    if (plan.window === "sweep") {
      deps.out("polarity_sweep window");
      return { ok: false, result: { code: EXIT.OK, reason: "window" } };
    }
    return refuse(deps, EXIT.WINDOW, "inside the 02:00-07:00 window (C-POL-12)");
  }
  const ensured = await ensureStateDir(sd.path, sdCtx);
  if (!ensured.ok) return refuse(deps, EXIT.REFUSED, `${ensured.reason} (C-POL-8)`);
  const locked = await acquireLock(deps.fs, sd.path, plan.mode, deps.clock());
  // A stale-lock reason already cites C-POL-11 and ends with the removal command (M5).
  if (!locked.ok) return refuse(deps, EXIT.REFUSED, locked.stale ? locked.reason : `${locked.reason} (C-POL-11)`);
  const lock = locked.lock;
  const fail = async (code: number, reason: string): Promise<PreflightOutcome> => {
    await lock.release();
    return refuse(deps, code, reason);
  };
  try {
    let chain: PolarityChainResult | null = null;
    if (plan.modelPin) {
      chain = await deps.modelChain();
      if (!chain.ok) return fail(EXIT.REFUSED, `model pin failed: ${chain.failure ?? "unknown"} (C-POL-28b)`);
    }
    let gate: GateGuard | null = null;
    if (plan.gateGuard) {
      gate = createGateGuard(deps.gateLogs, deps.gateCounter);
      const g = await gate.start();
      if (!g.ok) return fail(EXIT.REFUSED, `${g.reason} (C-POL-29a)`);
    }
    const qdrantCollections = collections.filter((c) => (QDRANT_ALLOWLIST as readonly string[]).includes(c));
    return {
      ok: true,
      ctx: {
        deps, opts, stateDir: sd.path, lock,
        qdrant: createGuardedQdrant(deps.qdrant, qdrantCollections),
        qdrantCollections, pgIncluded: collections.includes(PG_COLLECTION), chain, gate,
      },
    };
  } catch (err) {
    return fail(EXIT.REFUSED, `preflight error: ${safeErr(err)}`);
  }
}

/** A content-free error label: our own messages, or a code/class name. */
export function safeErr(err: unknown): string {
  if (err instanceof QdrantRequestError) return err.message;
  const e = err as { code?: unknown; name?: unknown; message?: unknown } | null;
  if (typeof e?.message === "string" && /^(?:qdrant|postgres-cold|polarity|fixture|gate|state dir|lock)[ :]/.test(e.message)) {
    return e.message.slice(0, 200);
  }
  if (typeof e?.code === "string") return `code=${e.code}`;
  return typeof e?.name === "string" ? e.name : "error";
}

// ── Scanning (6.4) ─────────────────────────────────────────────────────────
export const SCROLL_LIMIT = 256;
export const PG_PAGE = 500;
export const SCAN_PAYLOAD = ["content", "polarity", "polarity_source", "polarity_backfill_run", "sensitivity"];
const SAMPLE_SENSITIVITY = new Set(["public", "internal"]);
export const SAMPLES_PER_CELL = 5;
export const SAMPLE_CHARS = 120;
const SAMPLE_INPUT_CHARS = 2000;

export interface ScanState {
  entries: ManifestEntry[];
  counts: RunCounts;
  /** cell "collection|polarity|method" -> raw sample text (in memory only, report only). */
  samples: Map<string, string[]>;
  coldLabels: Map<string, ManifestEntry>;   // C-POL-9e: Qdrant memories_cold labels by id
  started: number;
  scannedQdrantTotal: number | null;
}

export function newScanState(started: number): ScanState {
  return { entries: [], counts: emptyCounts(), samples: new Map(), coldLabels: new Map(), started, scannedQdrantTotal: null };
}

function keepSample(state: ScanState, collection: string, e: ManifestEntry, content: unknown, sensitivity: unknown): void {
  if (e.action !== "label" || e.polarity === undefined || e.method === undefined) return;
  if (typeof sensitivity !== "string" || !SAMPLE_SENSITIVITY.has(sensitivity) || typeof content !== "string") return;
  const cell = `${collection}|${e.polarity}|${e.method}`;
  const list = state.samples.get(cell) ?? [];
  if (list.length >= SAMPLES_PER_CELL) return;
  list.push(content.slice(0, SAMPLE_INPUT_CHARS));
  state.samples.set(cell, list);
}

function labelFields(r: PolarityResult): Pick<ManifestEntry, "polarity" | "polarity_source" | "method" | "fallback_reason"> {
  const method: Method = r.polarity_source === "ollama" ? "ollama" : "regex";
  const out: Pick<ManifestEntry, "polarity" | "polarity_source" | "method" | "fallback_reason"> = {
    polarity: r.polarity, polarity_source: method === "ollama" ? "backfill_ollama" : "backfill_regex", method,
  };
  if (r.fallback_reason) out.fallback_reason = r.fallback_reason;
  return out;
}

/** Runs `fn` over `items` with at most `n` in flight; stops early when `stopped()` turns true. */
async function pool<T>(items: T[], n: number, stopped: () => boolean, fn: (t: T) => Promise<void>): Promise<void> {
  let i = 0;
  const worker = async (): Promise<void> => {
    while (i < items.length && !stopped()) {
      const t = items[i++];
      await fn(t);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(2, n)) }, worker));
}

function progress(ctx: RunContext, state: ScanState): void {
  const done = state.counts.total_points;
  if (done === 0 || done % 250 !== 0) return;
  const elapsed = Math.max(0.001, (ctx.deps.clock().getTime() - state.started) / 1000);
  const rate = done / elapsed;
  const total = state.scannedQdrantTotal;
  const eta = total !== null && total > done ? Math.round((total - done) / rate) : null;
  ctx.deps.err(`[polarity-backfill] progress done=${done} total=${total ?? "?"}+pg elapsed_s=${Math.round(elapsed)} rate=${rate.toFixed(1)}/s eta_s=${eta ?? "?"}`);
}

export interface ScanPlan {
  /** Sweep: only empty-polarity, non-explicit points with content (6.10). */
  filter?: QdrantFilter;
  /** Sweep: stop collecting labels at this many (the cap). */
  labelCap?: number;
}

/**
 * Scans the Qdrant collections, then PG, computing each point's action and classifying
 * the `label` ones. A 404 marks a collection absent. Returns false when a guard stopped it.
 */
export async function scanAndClassify(ctx: RunContext, clf: GuardedClassifier, state: ScanState, plan: ScanPlan = {}): Promise<boolean> {
  const capped = (): boolean => plan.labelCap !== undefined && labelledCount(state) >= plan.labelCap;
  for (const c of ctx.qdrantCollections) {
    let offset: PointId | null = null;
    let first = true;
    for (;;) {
      let page: { points: QdrantPoint[]; next: PointId | null };
      try {
        page = await ctx.qdrant.scrollPage(c, { filter: plan.filter, payload: SCAN_PAYLOAD, limit: SCROLL_LIMIT, offset });
      } catch (err) {
        if (first && err instanceof QdrantRequestError && err.status === 404) { state.counts.absent_collections.push(c); break; }
        throw err;
      }
      first = false;
      const toLabel: Array<{ e: ManifestEntry; content: string; sensitivity: unknown }> = [];
      for (const pt of page.points) {
        const pl = pt.payload;
        const action = computeAction({ polarity: pl.polarity, polarity_source: pl.polarity_source, content: pl.content });
        const e: ManifestEntry = {
          store: "qdrant", collection: c, id: pt.id, action,
          before: beforeImage({ polarity: Object.prototype.hasOwnProperty.call(pl, "polarity"),
            source: Object.prototype.hasOwnProperty.call(pl, "polarity_source") }, pl.polarity, pl.polarity_source),
        };
        if (action === "stamp_legacy") e.polarity_source = "legacy";
        if (action === "label") {
          if (capped() || (plan.labelCap !== undefined && labelledCount(state) + toLabel.length >= plan.labelCap)) continue;
          toLabel.push({ e, content: pl.content as string, sensitivity: pl.sensitivity });
          continue;
        }
        state.entries.push(e);
        bumpAction(state.counts, c, action);
        progress(ctx, state);
      }
      await pool(toLabel, ctx.opts.concurrency, () => clf.stop !== null, async ({ e, content, sensitivity }) => {
        const r = await clf.classify(content, true);
        if (r === null) return;
        Object.assign(e, labelFields(r));
        state.counts.classified++;
        state.entries.push(e);
        bumpAction(state.counts, c, "label");
        bumpLabel(state.counts, c, e.polarity!, e.method!);
        if (c === "memories_cold") state.coldLabels.set(String(e.id), e);
        keepSample(state, c, e, content, sensitivity);
        progress(ctx, state);
      });
      if (clf.stop) return false;
      if (page.next === null || capped()) break;
      offset = page.next;
    }
    if (capped()) break;
  }
  if (ctx.pgIncluded && !capped()) {
    let after: string | null = null;
    for (;;) {
      const rows = await ctx.deps.pg.scanColdPolarity(after, PG_PAGE);
      if (rows.length === 0) break;
      const toLabel: Array<{ e: ManifestEntry; content: string; sensitivity: unknown }> = [];
      for (const row of rows) {
        after = row.qdrant_id;
        const action = computeAction({ payloadNull: row.payload_null, polarity: row.polarity, polarity_source: row.polarity_source, content: row.content });
        // ->> gives NULL for an absent key and for a JSON null alike; the snapshot (6.5) reads the exact flags.
        const e: ManifestEntry = {
          store: "pg", collection: PG_COLLECTION, id: row.qdrant_id, action,
          before: beforeImage({ polarity: row.polarity !== null, source: row.polarity_source !== null }, row.polarity, row.polarity_source),
        };
        if (action === "stamp_legacy") e.polarity_source = "legacy";
        if (plan.filter && action !== "label") continue;   // sweep: only empty-polarity rows are its scope
        if (action === "label") {
          const reuse = state.coldLabels.get(row.qdrant_id);
          if (reuse && reuse.polarity && reuse.method) {                         // C-POL-9e
            e.polarity = reuse.polarity; e.polarity_source = reuse.polarity_source; e.method = reuse.method;
            if (reuse.fallback_reason) e.fallback_reason = reuse.fallback_reason;
            state.counts.pg_reused++;
            state.entries.push(e);
            bumpAction(state.counts, PG_COLLECTION, "label");
            bumpLabel(state.counts, PG_COLLECTION, e.polarity, e.method);
            continue;
          }
          if (plan.labelCap !== undefined && labelledCount(state) + toLabel.length >= plan.labelCap) continue;
          toLabel.push({ e, content: row.content as string, sensitivity: row.sensitivity });
          continue;
        }
        state.entries.push(e);
        bumpAction(state.counts, PG_COLLECTION, action);
        progress(ctx, state);
      }
      await pool(toLabel, ctx.opts.concurrency, () => clf.stop !== null, async ({ e, content, sensitivity }) => {
        const r = await clf.classify(content, true);
        if (r === null) return;
        Object.assign(e, labelFields(r));
        state.counts.classified++;
        state.entries.push(e);
        bumpAction(state.counts, PG_COLLECTION, "label");
        bumpLabel(state.counts, PG_COLLECTION, e.polarity!, e.method!);
        keepSample(state, PG_COLLECTION, e, content, sensitivity);
        progress(ctx, state);
      });
      if (clf.stop) return false;
      if (rows.length < PG_PAGE || capped()) break;
    }
  }
  clf.checkDegraded();
  return clf.stop === null;
}

function labelledCount(state: ScanState): number {
  let n = 0;
  for (const row of Object.values(state.counts.by_collection)) n += row.label;
  return n;
}

// ── Manifest (6.4) ─────────────────────────────────────────────────────────
export interface ManifestHeader {
  type: "header";
  run_id: string;
  created_at: string;
  tool_git_sha: string;
  model: string;
  model_digest: string | null;
  model_layer_digest: string | null;
  prompt_version: string;
  fixture_sha256: { scored: string; adversarial: string } | null;
  fixture_accuracy: FixtureCheckResult["accuracy"] | null;
  allowlist: string[];
  timeout_ms: number;
  counts: RunCounts;
  fallback: FallbackCounts;
}

export function manifestBytes(header: ManifestHeader, entries: ManifestEntry[]): Buffer {
  const h = {
    type: "header", run_id: header.run_id, created_at: header.created_at, tool_git_sha: header.tool_git_sha,
    model: header.model, model_digest: header.model_digest, model_layer_digest: header.model_layer_digest,
    prompt_version: header.prompt_version, fixture_sha256: header.fixture_sha256, fixture_accuracy: header.fixture_accuracy,
    allowlist: header.allowlist, timeout_ms: header.timeout_ms, counts: header.counts, fallback: header.fallback,
  };
  const sorted = [...entries].sort(compareEntries);
  return Buffer.from([JSON.stringify(h), ...sorted.map(manifestLine)].join("\n") + "\n", "utf8");
}

export function parseManifest(buf: Buffer): { header: ManifestHeader; entries: ManifestEntry[] } {
  const lines = buf.toString("utf8").split("\n").filter((l) => l.length > 0);
  if (lines.length === 0) throw new Error("polarity manifest: empty");
  const header = JSON.parse(lines[0]) as ManifestHeader;
  if (header.type !== "header" || typeof header.run_id !== "string") throw new Error("polarity manifest: bad header");
  const entries = lines.slice(1).map((l) => JSON.parse(l) as ManifestEntry);
  for (const e of entries) {
    if ((e.store !== "qdrant" && e.store !== "pg") || typeof e.collection !== "string" || !BACKFILL_ACTIONS.includes(e.action)
      || (typeof e.id !== "string" && typeof e.id !== "number")) {
      throw new Error("polarity manifest: bad entry");
    }
  }
  return { header, entries };
}

export function runDirFor(stateDir: string, runId: string): string {
  return join(stateDir, "runs", runId);
}

// ── Report (6.4; vault only, C-POL-8, AD-3) ────────────────────────────────
function localDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function oneLine(s: string): string {
  // Backslashes first: a sample's own trailing "\" must not turn the "\|" added next back into a bare "|".
  return s.replace(/[\r\n\t]+/g, " ").replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/`/g, "'");
}

async function redactedSamples(deps: BackfillDeps, samples: Map<string, string[]>): Promise<Map<string, string[]> | null> {
  if (deps.redactor === null) return null;
  const out = new Map<string, string[]>();
  for (const [cell, list] of [...samples.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const kept: string[] = [];
    for (const raw of list) {
      let red: string | null = null;
      try { red = await deps.redactor(raw); } catch { red = null; }
      if (red === null) continue;                    // fail closed per sample
      kept.push(oneLine(red).slice(0, SAMPLE_CHARS));
    }
    if (kept.length > 0) out.set(cell, kept);
  }
  return out;
}

export interface ReportInput {
  status: string;
  runId: string;
  token: string | null;
  manifestPath: string | null;
  counts: RunCounts;
  fallback: FallbackCounts;
  fixture: FixtureCheckResult | null;
  samples: Map<string, string[]>;
  started: number;
  finished: number;
  modelDigest: string | null;
  layerDigest: string | null;
}

/** Where the samples went, as the vault report states it (H4): never the samples themselves. */
export type SamplesNote =
  | { kind: "file"; path: string }
  | { kind: "none" }
  | { kind: "no_redactor" }
  | { kind: "stopped" };

/**
 * The dry-run report. It goes to the report folder (BPM_POLARITY_REPORT_DIR), which
 * may be synced or shared, so it holds counts, hashes, the approval token and file
 * paths only, never memory content (BRD 3.6, review H4).
 * The redacted samples are rendered by renderSamples into the local state dir.
 */
export function renderReport(r: ReportInput, samples: SamplesNote, now: Date): string {
  const L: string[] = [];
  const elapsed = Math.max(0.001, (r.finished - r.started) / 1000);
  L.push("---", `title: Memory polarity backfill dry-run report ${r.runId}`, "project: claude-memory-mcp", "type: report",
    `status: ${r.status === "complete" ? "complete" : "stopped"}`, `date: ${localDate(now)}`,
    "tags: [memory-polarity, backfill, dry-run]", "---", "");
  L.push("> [!warning] Counts only (AD-3, HL-3, C-POL-8, review H4)",
    "> This report holds counts, hashes, the approval token and file paths, and no memory content. The redacted samples stay in the local state dir (named below). That samples file, the manifest, the snapshot and the checkpoint are never given to a hosted model or a review tool. Only counts, hashes and file paths may go into such prompts.", "");
  L.push(`# Memory polarity backfill dry run ${r.runId}`, "");
  L.push(`- Status: ${r.status}`);
  L.push(`- Approval token (manifest sha256): ${r.token ?? "none (no manifest emitted)"}`);
  L.push(`- Manifest: ${r.manifestPath ?? "none"}`);
  L.push(`- Model: ${POLARITY_MODEL}, manifest digest ${r.modelDigest ?? "?"}, layer ${r.layerDigest ?? "?"}, prompt ${POLARITY_PROMPT_VERSION}`, "");
  L.push("## Fixture check (6.3 step 7)", "");
  if (r.fixture) {
    const a = r.fixture.accuracy;
    L.push("| Classifier | design | heldout | combined |", "|---|---|---|---|",
      `| ollama | ${a.ollama.design} | ${a.ollama.heldout} | ${a.ollama.combined} |`,
      `| regex | ${a.regex.design} | ${a.regex.heldout} | ${a.regex.combined} |`, "",
      `Adversarial rows (scored separately, not gated): ollama ${a.adversarial.ollama}, regex ${a.adversarial.regex}.`);
    if (r.fixture.heldoutOllama[1] === 0) L.push("", "Held-out rows: **none**. Spec 8.1 (S-8) and 10.7 require a scored held-out set before 10.7 step 1.");
    L.push("");
  } else {
    L.push("Not run.", "");
  }
  L.push("## Counts by collection x polarity x method", "", "| collection | polarity | ollama | regex |", "|---|---|---|---|");
  for (const [c, row] of Object.entries(r.counts.labels).sort()) {
    for (const p of POLARITY_VALUES) L.push(`| ${c} | ${p} | ${row[p].ollama} | ${row[p].regex} |`);
  }
  L.push("", `**Regex-labelled constraints (C-POL-9g): ${r.counts.regex_constraints}**`, "");
  L.push("## Actions by collection", "", `| collection | ${BACKFILL_ACTIONS.join(" | ")} |`, `|---|${BACKFILL_ACTIONS.map(() => "---").join("|")}|`);
  for (const [c, row] of Object.entries(r.counts.by_collection).sort()) {
    L.push(`| ${c} | ${BACKFILL_ACTIONS.map((a) => row[a]).join(" | ")} |`);
  }
  if (r.counts.absent_collections.length > 0) L.push("", `Absent collections: ${r.counts.absent_collections.join(", ")}`);
  L.push("", `PG rows labelled by reusing the Qdrant memories_cold label (C-POL-9e): ${r.counts.pg_reused}`, "");
  const reasons = Object.entries(r.fallback.by_reason).filter(([, n]) => n > 0).map(([k, n]) => `${k}=${n}`).join(", ") || "none";
  const total = r.fallback.ollama + r.fallback.regex;
  L.push("## Fallback (REQ-POL-017)", "", `ollama ${r.fallback.ollama}, regex ${r.fallback.regex}` +
    `, rate ${total === 0 ? "n/a" : `${Math.round((r.fallback.regex / total) * 1000) / 10}%`}; reasons: ${reasons}`, "");
  L.push("## Rate", "", `done ${r.counts.total_points} / total ${r.counts.total_points} points, ${r.counts.classified} classified; ` +
    `elapsed ${Math.round(elapsed)} s; rate ${(r.counts.total_points / elapsed).toFixed(1)} points/s, ` +
    `${(r.counts.classified / elapsed).toFixed(2)} classifications/s`, "");
  L.push("## Samples", "");
  if (samples.kind === "no_redactor") {
    L.push("No samples: no redactor is configured (BPM_REDACTOR_PATH unset or not found), so none were kept (fail closed).");
  } else if (samples.kind === "none") {
    L.push("No samples.");
  } else if (samples.kind === "stopped") {
    L.push("No samples: the run stopped, and a stopped dry run creates no run dir in the state dir, so none were kept.");
  } else {
    L.push(`Redacted samples are not in this report. They are in the local state dir (0600): \`${samples.path}\``);
  }
  return L.join("\n") + "\n";
}

/** runs/<id>/samples.md: the redacted samples, local state dir only (H4). */
export function renderSamples(r: Pick<ReportInput, "runId" | "status">, redacted: Map<string, string[]>, now: Date): string {
  const L: string[] = [];
  L.push(`# Memory polarity backfill dry-run samples ${r.runId}`, "");
  L.push("> Local only (AD-3, HL-3, C-POL-8, review H4). Redacted samples of real memories. Never copy this file to a synced or shared folder, or into a prompt for a hosted model or a review tool.", "");
  L.push(`- Status: ${r.status}`, `- Written: ${now.toISOString()}`, "");
  L.push("## Samples (redacted; public/internal only; at most 5 per cell, 120 chars)", "");
  for (const [cell, list] of redacted) {
    L.push(`### ${cell.split("|").join(" / ")}`, "");
    for (const s of list) L.push(`- ${s}`);
    L.push("");
  }
  return L.join("\n") + "\n";
}

export const SAMPLES_FILE = "samples.md";

export async function writeReport(deps: BackfillDeps, runDir: string, input: ReportInput,
  opts: { keepSamples: boolean } = { keepSamples: true }): Promise<{ report: string; samples?: string }> {
  const now = deps.clock();
  const redacted = opts.keepSamples ? await redactedSamples(deps, input.samples) : null;
  let note: SamplesNote = !opts.keepSamples ? { kind: "stopped" } : redacted === null ? { kind: "no_redactor" } : { kind: "none" };
  let samplesPath: string | undefined;
  if (redacted !== null && redacted.size > 0) {
    // H4: the samples never go to the vault; runDir is <state>/runs/<id> (0700 dirs, 0600 file).
    await ensurePrivateDir(deps.fs, dirname(runDir));
    await ensurePrivateDir(deps.fs, runDir);
    samplesPath = join(runDir, SAMPLES_FILE);
    await writePrivateFile(deps.fs, samplesPath, renderSamples(input, redacted, now));
    note = { kind: "file", path: samplesPath };
  }
  const text = renderReport(input, note, now);
  let path: string;
  if (await exists(deps.fs, deps.reportDir)) {
    const base = `${localDate(now)}-memory-polarity-backfill-dryrun-report`;
    path = join(deps.reportDir, `${base}.md`);
    if (await exists(deps.fs, path)) path = join(deps.reportDir, `${base}-${input.runId}.md`);
  } else {
    await ensurePrivateDir(deps.fs, dirname(runDir));
    await ensurePrivateDir(deps.fs, runDir);
    path = join(runDir, "report.md");
    deps.err("[polarity-backfill] report folder absent; report written to the run dir instead");
  }
  await writePrivateFile(deps.fs, path, text);
  return samplesPath === undefined ? { report: path } : { report: path, samples: samplesPath };
}

// ── Dry run (6.4; REQ-POL-011a) ────────────────────────────────────────────
/** No store writes and no audit. Writes only the manifest (state dir) and the report. */
export async function runDryRun(deps: BackfillDeps, opts: BackfillOptions): Promise<RunResult> {
  const pf = await preflight(deps, opts, { mode: "dry_run", modelPin: true, gateGuard: true, window: "refuse" });
  if (!pf.ok) return pf.result;
  const ctx = pf.ctx;
  try {
    const now = deps.clock();
    const runId = `bf-${utcStamp(now)}`;
    const runDir = runDirFor(ctx.stateDir, runId);
    if (await exists(deps.fs, runDir)) return finish(deps, { code: EXIT.REFUSED, reason: `run id ${runId} already exists; retry in a second` });
    const clf = new GuardedClassifier(deps, ctx.gate!, opts.timeoutMs, inQuietWindow);
    // 6.3 step 7: both fixture files must exist (G-1 closes before the first dry run).
    let scored: Buffer; let adversarial: Buffer;
    try {
      scored = await deps.fs.readFile(deps.fixtures.scored);
      adversarial = await deps.fs.readFile(deps.fixtures.adversarial);
    } catch {
      return finish(deps, { code: EXIT.REFUSED, reason: "fixture file missing (6.3 step 7)" });
    }
    const fixture = await runFixtureCheck(scored, adversarial, (t) => clf.classify(t, false));
    if (fixture === null) return stopped(ctx, clf, runId, runDir, null, newScanState(now.getTime()));
    deps.out(`polarity_fixture ollama=${fixture.accuracy.ollama.combined} heldout=${fixture.accuracy.ollama.heldout} ` +
      `regex=${fixture.accuracy.regex.combined} adversarial_ollama=${fixture.accuracy.adversarial.ollama}`);
    if (!fixture.pass) return finish(deps, { code: EXIT.REFUSED, reason: `fixture accuracy under 90% (${fixture.accuracy.ollama.combined})` });

    const state = newScanState(now.getTime());
    let qTotal = 0;
    for (const c of ctx.qdrantCollections) {
      try { qTotal += await ctx.qdrant.count(c); } catch (err) {
        if (!(err instanceof QdrantRequestError && err.status === 404)) throw err;
      }
    }
    state.scannedQdrantTotal = qTotal;
    const complete = await scanAndClassify(ctx, clf, state);
    if (!complete) return stopped(ctx, clf, runId, runDir, fixture, state);

    const header: ManifestHeader = {
      type: "header", run_id: runId, created_at: now.toISOString(), tool_git_sha: await deps.gitSha(),
      model: POLARITY_MODEL, model_digest: ctx.chain?.manifest_digest ?? null, model_layer_digest: ctx.chain?.layer_digest ?? null,
      prompt_version: POLARITY_PROMPT_VERSION, fixture_sha256: fixture.sha256, fixture_accuracy: fixture.accuracy,
      allowlist: [...opts.collections], timeout_ms: opts.timeoutMs, counts: state.counts, fallback: clf.fallback,
    };
    const bytes = manifestBytes(header, state.entries);
    const token = sha256Hex(bytes);
    await ensurePrivateDir(deps.fs, join(ctx.stateDir, "runs"));
    await ensurePrivateDir(deps.fs, runDir);
    const manifestPath = join(runDir, "manifest.jsonl");
    await writePrivateFile(deps.fs, manifestPath, bytes);
    const written = await writeReport(deps, runDir, {
      status: "complete", runId, token, manifestPath, counts: state.counts, fallback: clf.fallback, fixture,
      samples: state.samples, started: state.started, finished: deps.clock().getTime(),
      modelDigest: header.model_digest, layerDigest: header.model_layer_digest,
    });
    const report = written.report;
    deps.out(`polarity_dry_run run_id=${runId} token=${token} manifest=${manifestPath} report=${report}`);
    deps.out(`polarity_dry_run_counts ${JSON.stringify({ total: state.counts.total_points, classified: state.counts.classified,
      regex_constraints: state.counts.regex_constraints, fallback: { ollama: clf.fallback.ollama, regex: clf.fallback.regex } })}`);
    return { code: EXIT.OK, run_id: runId, token, manifest: manifestPath, report,
      ...(written.samples !== undefined ? { samples: written.samples } : {}) };
  } catch (err) {
    return finish(deps, { code: EXIT.REFUSED, reason: `dry run failed: ${safeErr(err)}` });
  } finally {
    await ctx.lock.release();
  }
}

function finish(deps: BackfillDeps, r: RunResult): RunResult {
  if (r.code !== EXIT.OK && r.reason) deps.err(`[polarity-backfill] ${r.reason}`);
  return r;
}

/** A guard stopped the dry run: partial report, no manifest (6.4), no audit (REQ-POL-011a). */
async function stopped(ctx: RunContext, clf: GuardedClassifier, runId: string, runDir: string,
  fixture: FixtureCheckResult | null, state: ScanState): Promise<RunResult> {
  const s = clf.stop!;
  const reason = describeStop(s);
  ctx.deps.out(`polarity_dry_run stopped run_id=${runId} ${reason}`);
  if (s.kind === "gate") ctx.deps.out(`polarity_gate_contention ${JSON.stringify({ gate: s.gate, delta: s.delta })}`);
  const written = await writeReport(ctx.deps, runDir, {
    status: `stopped: ${reason}`, runId, token: null, manifestPath: null, counts: state.counts, fallback: clf.fallback,
    fixture, samples: state.samples, started: state.started, finished: ctx.deps.clock().getTime(),
    modelDigest: ctx.chain?.manifest_digest ?? null, layerDigest: ctx.chain?.layer_digest ?? null,
  }, { keepSamples: false });
  return finish(ctx.deps, { code: stopExit(s), reason, run_id: runId, report: written.report });
}

// ════════════════════════════════════════════════════════════════════════════
// T11: approval, drift, snapshot, write, checkpoint, resume, audit, verify, canary
// (6.4 drift, 6.5, 6.6, 6.8, 6.9; C-POL-9b/c/d, C-POL-10, C-POL-11, C-POL-12)
// ════════════════════════════════════════════════════════════════════════════

export const BF_RUN_RE = /^bf-\d{8}T\d{6}Z$/;
export const MARKER_RE = /^(?:bf-\d{8}T\d{6}Z(?:-canary)?|sweep-\d{8}T\d{6}Z)$/;
export const MANIFEST_MAX_AGE_MS = 72 * 3600 * 1000;
export const MANIFEST_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const DRIFT_REFUSE_SHARE = 0.01;
export const CANARY_COLLECTION = "memories_hot";
export const SNAPSHOT_PAYLOAD = ["polarity", "polarity_source", "polarity_backfill_run"];
const APPROVAL_SHA_RE = /^[0-9a-f]{64}$/;

/** 6.6 label filter: only an empty polarity, never an explicit source (C-POL-9c). */
export function labelFilter(ids: PointId[]): QdrantFilter {
  return {
    must: [{ has_id: ids }, { is_empty: { key: "polarity" } }],
    must_not: [{ key: "polarity_source", match: { value: "explicit" } }],
  };
}
/** 6.6 legacy stamp filter: a polarity present and no source (C-POL-9f). */
export function legacyFilter(ids: PointId[]): QdrantFilter {
  return { must: [{ has_id: ids }, { is_empty: { key: "polarity_source" } }], must_not: [{ is_empty: { key: "polarity" } }] };
}
/** 6.6 verified count and 6.7 restore selector: these ids carrying this run's marker. */
export function markerFilter(ids: PointId[], marker: string, explicitExcluded = false): QdrantFilter {
  const f: QdrantFilter = { must: [{ has_id: ids }, { key: "polarity_backfill_run", match: { value: marker } }] };
  if (explicitExcluded) f.must_not = [{ key: "polarity_source", match: { value: "explicit" } }];
  return f;
}

export interface SnapshotEntry {
  store: Store; collection: string; id: PointId;
  had_polarity: boolean; polarity: unknown;
  had_polarity_source: boolean; polarity_source: unknown;
  had_polarity_backfill_run: boolean; polarity_backfill_run: unknown;
}
export interface SnapshotMeta {
  run_id: string; manifest_sha256: string; snapshot_sha256: string; created_at: string;
  manifest_run_id: string; canary: boolean;
}
export interface Checkpoint {
  run_id: string; manifest_sha256: string; snapshot_sha256: string;
  phase: "write" | "stopped" | "done";
  canary: boolean; completed_batches: number; batch_size: number; manifest_run_id: string;
}

export function snapshotLine(e: SnapshotEntry): string {
  return JSON.stringify({
    store: e.store, collection: e.collection, id: e.id,
    had_polarity: e.had_polarity, polarity: e.polarity ?? null,
    had_polarity_source: e.had_polarity_source, polarity_source: e.polarity_source ?? null,
    had_polarity_backfill_run: e.had_polarity_backfill_run, polarity_backfill_run: e.polarity_backfill_run ?? null,
  });
}
export function snapshotBytes(entries: SnapshotEntry[]): Buffer {
  return Buffer.from([...entries].sort(compareEntries).map(snapshotLine).map((l) => `${l}\n`).join(""), "utf8");
}
export function parseSnapshot(buf: Buffer): SnapshotEntry[] {
  return buf.toString("utf8").split("\n").filter((l) => l.length > 0).map((l) => {
    const e = JSON.parse(l) as SnapshotEntry;
    if ((e.store !== "qdrant" && e.store !== "pg") || typeof e.collection !== "string"
      || typeof e.had_polarity !== "boolean" || typeof e.had_polarity_source !== "boolean" || typeof e.had_polarity_backfill_run !== "boolean") {
      throw new Error("polarity snapshot: bad entry");
    }
    return e;
  });
}

/** Run directory layout: runs/<bf-…>/ for a full write, runs/<bf-…>/canary/ for its canary, runs/<sweep-…>/. */
export function markerDir(stateDir: string, marker: string): string {
  const base = marker.endsWith("-canary") ? marker.slice(0, -"-canary".length) : marker;
  const d = runDirFor(stateDir, base);
  return marker.endsWith("-canary") ? join(d, "canary") : d;
}

export const entryKey = (e: { store: string; collection: string; id: PointId }): string => `${e.store}|${e.collection}|${String(e.id)}`;

/** Fresh content-free before-images of the three keys (6.5), keyed store|collection|id. */
export async function readBeforeImages(ctx: RunContext, wanted: Array<{ store: Store; collection: string; id: PointId }>): Promise<Map<string, SnapshotEntry>> {
  const out = new Map<string, SnapshotEntry>();
  const byCol = new Map<string, PointId[]>();
  const pgIds: string[] = [];
  for (const w of wanted) {
    if (w.store === "pg") pgIds.push(String(w.id));
    else { const l = byCol.get(w.collection) ?? []; l.push(w.id); byCol.set(w.collection, l); }
  }
  for (const [c, ids] of byCol) {
    for (let i = 0; i < ids.length; i += SCROLL_LIMIT) {
      const chunk = ids.slice(i, i + SCROLL_LIMIT);
      let page: { points: QdrantPoint[]; next: PointId | null };
      try {
        page = await ctx.qdrant.scrollPage(c, { filter: { must: [{ has_id: chunk }] }, payload: SNAPSHOT_PAYLOAD, limit: chunk.length });
      } catch (err) {
        if (err instanceof QdrantRequestError && err.status === 404) continue;
        throw err;
      }
      for (const p of page.points) {
        const has = (k: string) => Object.prototype.hasOwnProperty.call(p.payload, k);
        out.set(entryKey({ store: "qdrant", collection: c, id: p.id }), {
          store: "qdrant", collection: c, id: p.id,
          had_polarity: has("polarity"), polarity: has("polarity") ? p.payload.polarity : null,
          had_polarity_source: has("polarity_source"), polarity_source: has("polarity_source") ? p.payload.polarity_source : null,
          had_polarity_backfill_run: has("polarity_backfill_run"), polarity_backfill_run: has("polarity_backfill_run") ? p.payload.polarity_backfill_run : null,
        });
      }
    }
  }
  for (let i = 0; i < pgIds.length; i += 1000) {
    for (const r of await ctx.deps.pg.snapshotColdPolarity(pgIds.slice(i, i + 1000))) {
      out.set(entryKey({ store: "pg", collection: PG_COLLECTION, id: r.qdrant_id }), {
        store: "pg", collection: PG_COLLECTION, id: r.qdrant_id,
        had_polarity: r.had_polarity, polarity: r.polarity, had_polarity_source: r.had_polarity_source, polarity_source: r.polarity_source,
        had_polarity_backfill_run: r.had_polarity_backfill_run, polarity_backfill_run: r.polarity_backfill_run,
      });
    }
  }
  return out;
}

/** "Changed state" (6.4 drift): the effective polarity or source differs from the manifest's before-image. */
export function driftedFrom(e: ManifestEntry, fresh: SnapshotEntry): boolean {
  return safeValue(fresh.polarity, POLARITY_VALUES) !== e.before.polarity
    || safeValue(fresh.polarity_source, POLARITY_SOURCE_VALUES) !== e.before.polarity_source;
}

export interface WriteBatch {
  store: Store; collection: string; action: "label" | "stamp_legacy";
  polarity?: PolarityT; polarity_source: "backfill_ollama" | "backfill_regex" | "legacy";
  ids: PointId[];
}

/** Deterministic batches: grouped by (store, collection, action, polarity, polarity_source), then chunked. */
export function planBatches(entries: ManifestEntry[], batchSize: number): WriteBatch[] {
  const groups = new Map<string, WriteBatch & { all: PointId[] }>();
  for (const e of [...entries].sort(compareEntries)) {
    if (e.action !== "label" && e.action !== "stamp_legacy") continue;
    if (!e.polarity_source || (e.action === "label" && !e.polarity)) continue;
    const k = [e.store, e.collection, e.action, e.polarity ?? "", e.polarity_source].join("|");
    const g = groups.get(k) ?? { store: e.store, collection: e.collection, action: e.action, polarity: e.polarity,
      polarity_source: e.polarity_source, ids: [], all: [] };
    g.all.push(e.id);
    groups.set(k, g);
  }
  const out: WriteBatch[] = [];
  for (const k of [...groups.keys()].sort()) {
    const g = groups.get(k)!;
    for (let i = 0; i < g.all.length; i += batchSize) {
      const b: WriteBatch = { store: g.store, collection: g.collection, action: g.action, polarity_source: g.polarity_source, ids: g.all.slice(i, i + batchSize) };
      if (g.polarity) b.polarity = g.polarity;
      out.push(b);
    }
  }
  return out;
}

/** Sends one batch with the 6.6 conditional filter and returns the verified count. */
export async function sendBatch(ctx: RunContext, b: WriteBatch, marker: string): Promise<number> {
  if (b.ids.length === 0) return 0;
  if (b.store === "qdrant") {
    if (b.action === "label") {
      await ctx.qdrant.setPayload(b.collection, { polarity: b.polarity, polarity_source: b.polarity_source, polarity_backfill_run: marker }, labelFilter(b.ids));
    } else {
      await ctx.qdrant.setPayload(b.collection, { polarity_source: "legacy", polarity_backfill_run: marker }, legacyFilter(b.ids));
    }
    return ctx.qdrant.count(b.collection, markerFilter(b.ids, marker));         // 6.6 verified count, exact
  }
  const counts = b.action === "label"
    ? await ctx.deps.pg.labelColdPolarityBatch(marker, b.ids.map((id) => ({
      qdrant_id: String(id), polarity: b.polarity!, polarity_source: b.polarity_source as "backfill_ollama" | "backfill_regex" })))
    : await ctx.deps.pg.stampColdLegacyBatch(marker, b.ids.map(String));
  return counts.reduce((a, n) => a + n, 0);
}

/** Ids of `b` that already carry `marker` (6.8: skipped on resume). */
async function alreadyMarked(ctx: RunContext, b: WriteBatch, marker: string, pgMarked: Set<string> | null): Promise<Set<string>> {
  if (b.store === "pg") return pgMarked ?? new Set();
  const page = await ctx.qdrant.scrollPage(b.collection, { filter: markerFilter(b.ids, marker), payload: ["polarity_backfill_run"], limit: b.ids.length });
  return new Set(page.points.map((p) => String(p.id)));
}

export async function allPgMarked(ctx: RunContext, marker: string): Promise<Set<string>> {
  const out = new Set<string>();
  let after: string | null = null;
  for (;;) {
    const rows = await ctx.deps.pg.scanColdByRun(marker, after, PG_PAGE);
    for (const r of rows) out.add(r.qdrant_id);
    if (rows.length < PG_PAGE) break;
    after = rows[rows.length - 1].qdrant_id;
  }
  return out;
}

export interface VerifyCounts {
  run_id: string;
  qdrant: Record<string, { empty_polarity: number; marked: number } | "absent">;
  pg: { empty_polarity: number; null_payload: number; marked: number } | null;
  total_marked: number;
}

/** 6.9: per collection the exact count of is_empty(polarity) and of the marker; PG the same two. */
export async function verifyCounts(ctx: RunContext, marker: string): Promise<VerifyCounts> {
  const out: VerifyCounts = { run_id: marker, qdrant: {}, pg: null, total_marked: 0 };
  for (const c of ctx.qdrantCollections) {
    try {
      const empty = await ctx.qdrant.count(c, { must: [{ is_empty: { key: "polarity" } }] });
      const marked = await ctx.qdrant.count(c, { must: [{ key: "polarity_backfill_run", match: { value: marker } }] });
      out.qdrant[c] = { empty_polarity: empty, marked };
      out.total_marked += marked;
    } catch (err) {
      if (!(err instanceof QdrantRequestError && err.status === 404)) throw err;
      out.qdrant[c] = "absent";
    }
  }
  if (ctx.pgIncluded) {
    out.pg = await ctx.deps.pg.countColdPolarity(marker);
    out.total_marked += out.pg.marked;
  }
  return out;
}

export interface AuditNames { start?: string; batch?: string; finish?: string }
const BACKFILL_AUDIT: AuditNames = { start: "polarity_backfill_start", batch: "polarity_backfill_batch", finish: "polarity_backfill_finish" };

export interface ExecPlan {
  marker: string;
  manifestRunId: string;
  manifestSha: string;
  snapshotSha: string;
  canary: boolean;
  batches: WriteBatch[];
  completed: number;
  batchSize: number;
  checkpointPath: string;
  resume: boolean;
  startDetails: Record<string, unknown>;
  audit: AuditNames;
}

export interface ExecResult { code: number; reason?: string; written: number; verified: number; skipped_marked: number; counts?: VerifyCounts }

/**
 * 6.6 / 6.8: start audit (must be written, else no write happens), then per batch: window
 * check (01:55 -> checkpoint, exit 75), conditional write, verified count, checkpoint,
 * batch audit. Any error or failed audit checkpoints and stops; --resume continues.
 */
export async function executeBatches(ctx: RunContext, plan: ExecPlan): Promise<ExecResult> {
  const deps = ctx.deps;
  const cp: Checkpoint = {
    run_id: plan.marker, manifest_sha256: plan.manifestSha, snapshot_sha256: plan.snapshotSha, phase: "write",
    canary: plan.canary, completed_batches: plan.completed, batch_size: plan.batchSize, manifest_run_id: plan.manifestRunId,
  };
  const save = (phase: Checkpoint["phase"]) => writePrivateFile(deps.fs, plan.checkpointPath, JSON.stringify({ ...cp, phase }) + "\n");
  const res: ExecResult = { code: EXIT.OK, written: 0, verified: 0, skipped_marked: 0 };
  if (plan.audit.start) {
    const id = await deps.appendAudit(plan.audit.start, { ...plan.startDetails, resumed_from: plan.resume ? plan.completed : null });
    if (id === null) { await save("stopped"); return { ...res, code: EXIT.REFUSED, reason: "audit: start event not written; no write sent" }; }
  }
  await save("write");
  const pgMarked = plan.resume && plan.batches.slice(plan.completed).some((b) => b.store === "pg") ? await allPgMarked(ctx, plan.marker) : null;
  for (let i = plan.completed; i < plan.batches.length; i++) {
    if (inWriteStopWindow(deps.clock())) {
      await save("stopped");
      deps.out(`polarity_write stopped run_id=${plan.marker} window completed_batches=${cp.completed_batches}`);
      return { ...res, code: EXIT.WINDOW, reason: "window: checkpointed at 01:55 (C-POL-12)" };
    }
    let b = plan.batches[i];
    try {
      if (plan.resume) {
        const marked = await alreadyMarked(ctx, b, plan.marker, pgMarked);
        if (marked.size > 0) {
          res.skipped_marked += b.ids.filter((id) => marked.has(String(id))).length;
          b = { ...b, ids: b.ids.filter((id) => !marked.has(String(id))) };
        }
      }
      const verified = await sendBatch(ctx, b, plan.marker);
      res.written += b.ids.length;
      res.verified += verified;
      cp.completed_batches = i + 1;
      await save("write");
      if (plan.audit.batch) {
        const d: Record<string, unknown> = { run_id: plan.marker, batch: i, store: b.store, collection: b.collection, action: b.action,
          polarity: b.polarity ?? null, polarity_source: b.polarity_source, sent: b.ids.length, verified };
        if ((await deps.appendAudit(plan.audit.batch, d)) === null) {
          await save("stopped");
          return { ...res, code: EXIT.REFUSED, reason: `audit: batch ${i} event not written; stopped after checkpoint` };
        }
      }
    } catch (err) {
      await save("stopped");
      return { ...res, code: EXIT.REFUSED, reason: `batch ${i} failed: ${safeErr(err)}; checkpointed, use --resume ${plan.marker}` };
    }
  }
  res.counts = await verifyCounts(ctx, plan.marker);
  cp.completed_batches = plan.batches.length;
  if (plan.audit.finish) {
    const id = await deps.appendAudit(plan.audit.finish, { run_id: plan.marker, canary: plan.canary, written: res.written,
      verified: res.verified, skipped_marked: res.skipped_marked, counts: res.counts });
    if (id === null) deps.err("[polarity-backfill] audit: finish event not written");
  }
  await save("done");
  return res;
}

// ── Approval and drift (6.2 --approve, 6.4 drift, C-POL-11) ────────────────
export interface WriteRequest {
  approval: string; manifestPath: string; canary: boolean;
  /** 10.7 step 4 (QA-3): a newline list of point ids excluded from the canary selection. */
  canaryExclude?: string;
}

export const CANARY_EXCLUDE_MAX_BYTES = 1024 * 1024;
const CANARY_EXCLUDE_ID_RE = /^[A-Za-z0-9-]{1,64}$/;

/**
 * `--canary-exclude <file>`: one point id per line (a UUID or an unsigned integer; blank
 * lines ignored). Ids are compared case-insensitively as strings. Any other line refuses.
 */
export async function readCanaryExclude(fs: BackfillFs, path: string):
  Promise<{ ok: true; ids: Set<string>; sha256: string } | { ok: false; reason: string }> {
  let buf: Buffer;
  try {
    const st = await fs.lstat(path);
    if (!st.isFile() && !st.isSymbolicLink()) return { ok: false, reason: "canary-exclude: not a file" };
    buf = await fs.readFile(path);
  } catch {
    return { ok: false, reason: "canary-exclude: unreadable" };
  }
  if (buf.length > CANARY_EXCLUDE_MAX_BYTES) return { ok: false, reason: "canary-exclude: larger than 1 MiB" };
  const ids = new Set<string>();
  const lines = buf.toString("utf8").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].replace(/\r$/, "").trim();
    if (l.length === 0) continue;
    if (!CANARY_EXCLUDE_ID_RE.test(l)) return { ok: false, reason: `canary-exclude: line ${i + 1} is not a point id` };
    ids.add(l.toLowerCase());
  }
  return { ok: true, ids, sha256: sha256Hex(buf) };
}

async function currentFixtureShas(deps: BackfillDeps): Promise<{ scored: string; adversarial: string } | null> {
  try {
    return { scored: sha256Hex(await deps.fs.readFile(deps.fixtures.scored)), adversarial: sha256Hex(await deps.fs.readFile(deps.fixtures.adversarial)) };
  } catch { return null; }
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** A newer manifest for the same scope (allowlist) supersedes this one. */
async function newerManifestExists(ctx: RunContext, header: ManifestHeader): Promise<boolean> {
  const runs = join(ctx.stateDir, "runs");
  let names: string[] = [];
  try { names = await ctx.deps.fs.readdir(runs); } catch { return false; }
  for (const n of names) {
    if (!BF_RUN_RE.test(n) || n === header.run_id) continue;
    try {
      const first = (await ctx.deps.fs.readFile(join(runs, n, "manifest.jsonl"))).toString("utf8").split("\n", 1)[0];
      const h = JSON.parse(first) as ManifestHeader;
      if (sameJson(h.allowlist, header.allowlist) && Date.parse(h.created_at) > Date.parse(header.created_at)) return true;
    } catch { /* not a manifest */ }
  }
  return false;
}

/** Every 6.4 write-start check. Returns the parsed manifest, or a refusal reason. */
export async function checkApproval(ctx: RunContext, req: WriteRequest):
  Promise<{ ok: true; bytes: Buffer; header: ManifestHeader; entries: ManifestEntry[] } | { ok: false; reason: string }> {
  const deps = ctx.deps;
  if (!APPROVAL_SHA_RE.test(req.approval)) return { ok: false, reason: "approval: not a sha256 hex string" };
  let bytes: Buffer;
  try { bytes = await deps.fs.readFile(req.manifestPath); } catch { return { ok: false, reason: "manifest: unreadable" }; }
  if (sha256Hex(bytes) !== req.approval) return { ok: false, reason: "approval: does not equal the manifest sha256 (edited, truncated or wrong value)" };
  let parsed: { header: ManifestHeader; entries: ManifestEntry[] };
  try { parsed = parseManifest(bytes); } catch { return { ok: false, reason: "manifest: does not parse" }; }
  const h = parsed.header;
  if (!BF_RUN_RE.test(h.run_id)) return { ok: false, reason: "manifest: not a backfill run id" };
  const expected = join(runDirFor(ctx.stateDir, h.run_id), "manifest.jsonl");
  let realGiven: string; let realExpected: string;
  try { realGiven = await deps.fs.realpath(req.manifestPath); realExpected = await deps.fs.realpath(expected); }
  catch { return { ok: false, reason: "manifest: not in this state dir's run directory" }; }
  if (realGiven !== realExpected) return { ok: false, reason: "manifest: not in this state dir's run directory" };
  const now = deps.clock().getTime();
  const created = Date.parse(h.created_at);
  if (!Number.isFinite(created) || now - created > MANIFEST_MAX_AGE_MS) return { ok: false, reason: "manifest: older than 72 h" };
  if (created - now > MANIFEST_CLOCK_SKEW_MS) return { ok: false, reason: "manifest: created in the future" };
  if (await newerManifestExists(ctx, h)) return { ok: false, reason: "manifest: superseded by a newer manifest for the same scope" };
  const fx = await currentFixtureShas(deps);
  const drift: Array<[string, unknown, unknown]> = [
    ["model_digest", h.model_digest, ctx.chain?.manifest_digest ?? null],
    ["model_layer_digest", h.model_layer_digest, ctx.chain?.layer_digest ?? null],
    ["prompt_version", h.prompt_version, POLARITY_PROMPT_VERSION],
    ["fixture_sha256", h.fixture_sha256, fx],
    ["allowlist", h.allowlist, ctx.opts.collections],
    ["tool_git_sha", h.tool_git_sha, await deps.gitSha()],
  ];
  for (const [k, a, b] of drift) {
    if (a === null || !sameJson(a, b)) return { ok: false, reason: `drift: ${k} differs from the current value` };
  }
  return { ok: true, bytes, header: h, entries: parsed.entries };
}

// ── Write (6.5, 6.6) ───────────────────────────────────────────────────────
/**
 * `--approve <sha256> --manifest <path> [--canary]`. The canary writes only the
 * memories_hot entries, under the marker `<run_id>-canary`, into runs/<run_id>/canary/.
 * A full write is refused until that canary has been written, rolled back and verified
 * (`canary.ok`, 6.2).
 */
export async function runWrite(deps: BackfillDeps, opts: BackfillOptions, req: WriteRequest): Promise<RunResult> {
  const pf = await preflight(deps, opts, { mode: "write", modelPin: true, gateGuard: true, window: "refuse" });
  if (!pf.ok) return pf.result;
  const ctx = pf.ctx;
  try {
    const ap = await checkApproval(ctx, req);
    if (!ap.ok) return finish(deps, { code: EXIT.REFUSED, reason: ap.reason });
    const { header, entries } = ap;
    const runDir = runDirFor(ctx.stateDir, header.run_id);
    const marker = req.canary ? `${header.run_id}-canary` : header.run_id;
    const dir = markerDir(ctx.stateDir, marker);
    const checkpointPath = join(dir, "checkpoint.json");
    if (await exists(deps.fs, checkpointPath)) {
      return finish(deps, { code: EXIT.REFUSED, reason: `write already started for ${marker}; use --resume ${marker}` });
    }
    if (!req.canary) {
      const ok = await readCanaryOk(deps, runDir);
      if (!ok || ok.manifest_sha256 !== req.approval) {
        return finish(deps, { code: EXIT.REFUSED, reason: "canary: no canary.ok for this manifest (canary write, rollback and verify first)" });
      }
    }
    let exclude: { ids: Set<string>; sha256: string } | null = null;
    if (req.canaryExclude !== undefined) {
      if (!req.canary) return finish(deps, { code: EXIT.USAGE, reason: "--canary-exclude goes with --canary" });
      const ex = await readCanaryExclude(deps.fs, req.canaryExclude);
      if (!ex.ok) return finish(deps, { code: EXIT.REFUSED, reason: ex.reason });
      exclude = ex;
    }
    const candidates = entries.filter((e) => (e.action === "label" || e.action === "stamp_legacy")
      && (!req.canary || (e.store === "qdrant" && e.collection === CANARY_COLLECTION)));
    const planned = exclude ? candidates.filter((e) => !exclude!.ids.has(String(e.id).toLowerCase())) : candidates;
    const canaryExcluded = candidates.length - planned.length;
    if (exclude && canaryExcluded > 0 && planned.length === 0) {
      return finish(deps, { code: EXIT.REFUSED, reason: "canary: --canary-exclude leaves no memories_hot entry, so the canary would prove nothing" });
    }
    const excludeInfo = exclude ? { sha256: exclude.sha256, listed: exclude.ids.size, excluded: canaryExcluded } : null;
    // 6.5 fresh before-images, which double as the 6.4 drift re-read.
    const fresh = await readBeforeImages(ctx, planned);
    const keep: ManifestEntry[] = []; const snap: SnapshotEntry[] = [];
    let drifted = 0; let vanished = 0;
    for (const e of planned) {
      const f = fresh.get(entryKey(e));
      if (!f) { vanished++; continue; }
      if (driftedFrom(e, f)) { drifted++; continue; }
      keep.push(e); snap.push(f);
    }
    if (planned.length > 0 && drifted / planned.length > DRIFT_REFUSE_SHARE) {
      return finish(deps, { code: EXIT.REFUSED, reason: `drift: ${drifted} of ${planned.length} entries changed state (> 1%); run a new dry run` });
    }
    await ensurePrivateDir(deps.fs, dir);
    const sBytes = snapshotBytes(snap);
    const snapshotSha = sha256Hex(sBytes);
    await writePrivateFile(deps.fs, join(dir, "snapshot.jsonl"), sBytes);
    const meta: SnapshotMeta = { run_id: marker, manifest_sha256: req.approval, snapshot_sha256: snapshotSha,
      created_at: deps.clock().toISOString(), manifest_run_id: header.run_id, canary: req.canary };
    await writePrivateFile(deps.fs, join(dir, "snapshot.meta.json"), JSON.stringify(excludeInfo ? { ...meta, canary_exclude: excludeInfo } : meta) + "\n");
    const batches = planBatches(keep, opts.batchSize);
    deps.out(`polarity_write start run_id=${marker} planned=${planned.length} drifted=${drifted} vanished=${vanished} batches=${batches.length} snapshot_sha256=${snapshotSha}` +
      (excludeInfo ? ` canary_excluded=${excludeInfo.excluded} canary_exclude_sha256=${excludeInfo.sha256}` : ""));
    const r = await executeBatches(ctx, {
      marker, manifestRunId: header.run_id, manifestSha: req.approval, snapshotSha, canary: req.canary, batches, completed: 0,
      batchSize: opts.batchSize, checkpointPath, resume: false, audit: BACKFILL_AUDIT,
      startDetails: { run_id: marker, manifest_run_id: header.run_id, manifest_sha256: req.approval, snapshot_sha256: snapshotSha,
        canary: req.canary, planned: planned.length, drifted, vanished, batches: batches.length,
        ...(excludeInfo ? { canary_exclude: excludeInfo } : {}) },
    });
    return reportExec(deps, marker, r, join(dir, "snapshot.jsonl"), snapshotSha);
  } catch (err) {
    return finish(deps, { code: EXIT.REFUSED, reason: `write failed: ${safeErr(err)}` });
  } finally {
    await ctx.lock.release();
  }
}

function reportExec(deps: BackfillDeps, marker: string, r: ExecResult, snapshotPath: string, snapshotSha: string): RunResult {
  if (r.code !== EXIT.OK) return finish(deps, { code: r.code, reason: r.reason, run_id: marker });
  deps.out(`polarity_write done run_id=${marker} written=${r.written} verified=${r.verified} skipped_marked=${r.skipped_marked}`);
  deps.out(`polarity_write_counts ${JSON.stringify(r.counts)}`);
  deps.out(`polarity_write rollback: --rollback ${snapshotPath} --snapshot-sha256 ${snapshotSha}`);
  return { code: EXIT.OK, run_id: marker };
}

interface CanaryOk { run_id: string; manifest_sha256: string; verified_at: string }
async function readCanaryOk(deps: BackfillDeps, runDir: string): Promise<CanaryOk | null> {
  return readJsonOrNull<CanaryOk>(deps, join(runDir, "canary.ok"));
}

/** Loads a run's checkpoint, manifest and snapshot, re-verifying both hashes (6.5, 6.8). */
export async function loadRun(ctx: RunContext, marker: string):
  Promise<{ ok: true; cp: Checkpoint; meta: SnapshotMeta; manifest: ManifestEntry[]; snapshot: SnapshotEntry[]; dir: string } | { ok: false; reason: string }> {
  const fs = ctx.deps.fs;
  const dir = markerDir(ctx.stateDir, marker);
  let cp: Checkpoint; let meta: SnapshotMeta; let mBytes: Buffer; let sBytes: Buffer;
  try {
    cp = JSON.parse((await fs.readFile(join(dir, "checkpoint.json"))).toString("utf8")) as Checkpoint;
    meta = JSON.parse((await fs.readFile(join(dir, "snapshot.meta.json"))).toString("utf8")) as SnapshotMeta;
    sBytes = await fs.readFile(join(dir, "snapshot.jsonl"));
    mBytes = await fs.readFile(join(runDirFor(ctx.stateDir, cp.manifest_run_id ?? marker), "manifest.jsonl"));
  } catch {
    return { ok: false, reason: `resume: checkpoint, snapshot or manifest missing for ${marker}` };
  }
  if (cp.run_id !== marker || meta.run_id !== marker) return { ok: false, reason: "resume: run id mismatch" };
  if (sha256Hex(mBytes) !== cp.manifest_sha256 || meta.manifest_sha256 !== cp.manifest_sha256) return { ok: false, reason: "resume: manifest hash mismatch" };
  if (sha256Hex(sBytes) !== cp.snapshot_sha256 || meta.snapshot_sha256 !== cp.snapshot_sha256) return { ok: false, reason: "resume: snapshot hash mismatch" };
  return { ok: true, cp, meta, manifest: parseManifest(mBytes).entries, snapshot: parseSnapshot(sBytes), dir };
}

/** `--resume <run_id>` (6.8): hashes re-verified; entries already carrying the marker are skipped. */
export async function runResume(deps: BackfillDeps, opts: BackfillOptions, marker: string): Promise<RunResult> {
  if (!MARKER_RE.test(marker) || marker.startsWith("sweep-")) {
    deps.err("[polarity-backfill] refused: --resume takes a bf-<ts> or bf-<ts>-canary run id");
    return { code: EXIT.USAGE, reason: "bad run id" };
  }
  const pf = await preflight(deps, opts, { mode: "write", modelPin: true, gateGuard: true, window: "refuse" });
  if (!pf.ok) return pf.result;
  const ctx = pf.ctx;
  try {
    const run = await loadRun(ctx, marker);
    if (!run.ok) return finish(deps, { code: EXIT.REFUSED, reason: run.reason });
    if (await exists(deps.fs, join(run.dir, "rollback.done"))) return finish(deps, { code: EXIT.REFUSED, reason: "resume: this run was rolled back" });
    if (run.cp.phase === "done") { deps.out(`polarity_write nothing to resume run_id=${marker}`); return { code: EXIT.OK, run_id: marker }; }
    const byKey = new Map(run.manifest.map((e) => [entryKey(e), e]));
    const keep = run.snapshot.map((s) => byKey.get(entryKey(s))).filter((e): e is ManifestEntry => e !== undefined);
    const batches = planBatches(keep, run.cp.batch_size);
    const r = await executeBatches(ctx, {
      marker, manifestRunId: run.cp.manifest_run_id, manifestSha: run.cp.manifest_sha256, snapshotSha: run.cp.snapshot_sha256,
      canary: run.cp.canary, batches, completed: run.cp.completed_batches, batchSize: run.cp.batch_size,
      checkpointPath: join(run.dir, "checkpoint.json"), resume: true, audit: BACKFILL_AUDIT,
      startDetails: { run_id: marker, manifest_run_id: run.cp.manifest_run_id, manifest_sha256: run.cp.manifest_sha256,
        snapshot_sha256: run.cp.snapshot_sha256, canary: run.cp.canary, planned: keep.length, batches: batches.length },
    });
    return reportExec(deps, marker, r, join(run.dir, "snapshot.jsonl"), run.cp.snapshot_sha256);
  } catch (err) {
    return finish(deps, { code: EXIT.REFUSED, reason: `resume failed: ${safeErr(err)}` });
  } finally {
    await ctx.lock.release();
  }
}

// ── Verify (6.9) and canary.ok (6.2) ───────────────────────────────────────
/**
 * `--verify <run_id>`: content-free counts over the full allowlist, saved as verify.json.
 * For a `-canary` id it records canary.ok only when the canary rollback is recorded
 * (rollback.done) and no point carries the canary marker any more.
 */
export async function runVerify(deps: BackfillDeps, opts: BackfillOptions, marker: string): Promise<RunResult> {
  if (!MARKER_RE.test(marker)) {
    deps.err("[polarity-backfill] refused: --verify takes a bf-, bf-…-canary or sweep- run id");
    return { code: EXIT.USAGE, reason: "bad run id" };
  }
  const pf = await preflight(deps, opts, { mode: "verify", modelPin: false, gateGuard: false, window: "none", fullAllowlist: true });
  if (!pf.ok) return pf.result;
  const ctx = pf.ctx;
  let result: RunResult;
  try {
    const counts = await verifyCounts(ctx, marker);
    const dir = markerDir(ctx.stateDir, marker);
    deps.out(`polarity_verify ${JSON.stringify(counts)}`);
    if (await exists(deps.fs, dir)) await writePrivateFile(deps.fs, join(dir, "verify.json"), JSON.stringify(counts) + "\n");
    result = { code: EXIT.OK, run_id: marker };
    if (marker.endsWith("-canary")) {
      const cp = await readJsonOrNull<Checkpoint>(deps, join(dir, "checkpoint.json"));
      const rb = await readJsonOrNull<{ run_id?: string }>(deps, join(dir, "rollback.done"));
      if (!cp || cp.phase !== "done") result = finish(deps, { code: EXIT.REFUSED, reason: "canary: the canary write has not finished", run_id: marker });
      else if (!rb || rb.run_id !== marker) result = finish(deps, { code: EXIT.REFUSED, reason: "canary: no recorded rollback of the canary", run_id: marker });
      else if (counts.total_marked !== 0) result = finish(deps, { code: EXIT.REFUSED, reason: `canary: ${counts.total_marked} points still carry the canary marker`, run_id: marker });
      else {
        const ok: CanaryOk = { run_id: marker, manifest_sha256: cp.manifest_sha256, verified_at: deps.clock().toISOString() };
        await writePrivateFile(deps.fs, join(runDirFor(ctx.stateDir, cp.manifest_run_id), "canary.ok"), JSON.stringify({ ...ok, counts }) + "\n");
        deps.out(`polarity_verify canary.ok run_id=${marker}`);
      }
    }
  } catch (err) {
    result = finish(deps, { code: EXIT.REFUSED, reason: `verify failed: ${safeErr(err)}` });
  } finally {
    await ctx.lock.release();
  }
  if (result.code === EXIT.OK && BF_RUN_RE.test(marker)) await finalSweep(deps, opts, marker);
  return result;
}

/**
 * 6.9: after the counts, the final sweep for mid-run arrivals, then a recount. The sweep
 * writes only under the standing sweep approval (10.7 step 8 comes after verify), so
 * without one this is reported as skipped and the hourly sweep picks the arrivals up.
 */
async function finalSweep(deps: BackfillDeps, opts: BackfillOptions, marker: string): Promise<void> {
  const sd = await checkStateDir(opts.stateDir, { fs: deps.fs, home: deps.home, repoRoot: deps.repoRoot, uid: deps.uid });
  if (!sd.ok) return;
  const a = await readJsonOrNull<SweepApproval>(deps, join(sd.path, SWEEP_APPROVAL_FILE));
  const ap = checkSweepApproval(a, await currentSweepConfigSha(deps, opts), deps.clock());
  if (!ap.ok) {
    const why = ap.audit.reason === "approval_missing" || ap.audit.reason === "approval_mismatch"
      ? "no standing sweep approval" : `standing sweep approval refused: ${String(ap.audit.reason)}`;
    deps.out(`polarity_verify final_sweep skipped (${why}; 10.7 step 8)`);
    return;
  }
  const r = await runSweep(deps, opts, { dryRun: false });
  deps.out(`polarity_verify final_sweep code=${r.code}${r.run_id ? ` run_id=${r.run_id}` : ""}`);
  const pf = await preflight(deps, opts, { mode: "verify", modelPin: false, gateGuard: false, window: "none", fullAllowlist: true });
  if (!pf.ok) return;
  try {
    const counts = await verifyCounts(pf.ctx, marker);
    deps.out(`polarity_verify recount ${JSON.stringify(counts)}`);
    await writePrivateFile(deps.fs, join(markerDir(pf.ctx.stateDir, marker), "verify.json"), JSON.stringify({ ...counts, final_sweep: r.run_id ?? null }) + "\n");
  } finally {
    await pf.ctx.lock.release();
  }
}

export async function readJsonOrNull<T>(deps: BackfillDeps, path: string): Promise<T | null> {
  try { return JSON.parse((await deps.fs.readFile(path)).toString("utf8")) as T; } catch { return null; }
}

// ════════════════════════════════════════════════════════════════════════════
// T12: rollback, including mid-run tier moves (6.7; C-POL-10, REQ-POL-017)
// ════════════════════════════════════════════════════════════════════════════

export interface RollbackRequest { snapshotPath: string; snapshotSha: string; dryRun: boolean }
export interface RollbackCounts {
  run_id: string;
  dry_run: boolean;
  /** snapshot entries found carrying the marker and restored to their before-image */
  restored: number;
  /** marker-carrying copies the snapshot did not cover (copies made mid-run), restored by the derived rule */
  moved: number;
  /** snapshot entries no longer present at their location */
  vanished: number;
  /** snapshot entries present but not carrying the marker (never written, or already restored) */
  unchanged: number;
  /** marker-carrying points that are explicit now: untouched (C-POL-9c) */
  untouched_explicit: number;
  /** marker-carrying copies whose source is neither legacy nor backfill_*: untouched */
  untouched_other: number;
  /** snapshot entries carrying the marker whose value is no longer what this run wrote: untouched (M3) */
  changed_since: number;
  remaining_marked?: number;
  /** remaining_marked minus the points left by design (untouched_*, changed_since); > 0 refuses (M2) */
  incomplete?: number;
}

interface MarkedValue { polarity: unknown; polarity_source: unknown }

const BACKFILL_SOURCES = ["backfill_ollama", "backfill_regex"];
const RESTORE_CHUNK = 256;

function chunks<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

/** The points of `ids` in `c` that carry `marker`, with their current value (404 -> none). */
async function qdrantMarked(ctx: RunContext, c: string, ids: PointId[], marker: string): Promise<Map<string, MarkedValue>> {
  const out = new Map<string, MarkedValue>();
  for (const ch of chunks(ids, RESTORE_CHUNK)) {
    try {
      const page = await ctx.qdrant.scrollPage(c, { filter: markerFilter(ch, marker), payload: ["polarity", "polarity_source"], limit: ch.length });
      for (const p of page.points) out.set(String(p.id), { polarity: p.payload.polarity, polarity_source: p.payload.polarity_source });
    } catch (err) {
      if (err instanceof QdrantRequestError && err.status === 404) return out;
      throw err;
    }
  }
  return out;
}

async function qdrantExisting(ctx: RunContext, c: string, ids: PointId[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const ch of chunks(ids, RESTORE_CHUNK)) {
    try {
      const page = await ctx.qdrant.scrollPage(c, { filter: { must: [{ has_id: ch }] }, payload: [], limit: ch.length });
      for (const p of page.points) out.add(String(p.id));
    } catch (err) {
      if (err instanceof QdrantRequestError && err.status === 404) return out;
      throw err;
    }
  }
  return out;
}

async function pgMarkedRows(ctx: RunContext, marker: string): Promise<Map<string, MarkedValue & { polarity_source: string | null }>> {
  const out = new Map<string, MarkedValue & { polarity_source: string | null }>();
  let after: string | null = null;
  for (;;) {
    const rows = await ctx.deps.pg.scanColdByRun(marker, after, PG_PAGE);
    for (const r of rows) out.set(r.qdrant_id, { polarity: r.polarity, polarity_source: r.polarity_source });
    if (rows.length < PG_PAGE) break;
    after = rows[rows.length - 1].qdrant_id;
  }
  return out;
}

/** All points of `c` carrying `marker` (6.7 step 2 scan), id -> source. */
async function qdrantAllMarked(ctx: RunContext, c: string, marker: string): Promise<Map<string, { id: PointId; source: unknown }>> {
  const out = new Map<string, { id: PointId; source: unknown }>();
  let offset: PointId | null = null;
  for (;;) {
    let page: { points: QdrantPoint[]; next: PointId | null };
    try {
      page = await ctx.qdrant.scrollPage(c, { filter: { must: [{ key: "polarity_backfill_run", match: { value: marker } }] },
        payload: ["polarity_source"], limit: SCROLL_LIMIT, offset });
    } catch (err) {
      if (err instanceof QdrantRequestError && err.status === 404) return out;
      throw err;
    }
    for (const p of page.points) out.set(String(p.id), { id: p.id, source: p.payload.polarity_source });
    if (page.next === null) return out;
    offset = page.next;
  }
}

/** 6.7 step 1 for Qdrant: present keys set back, absent keys deleted, the marker restored last. */
async function restoreQdrantGroup(ctx: RunContext, c: string, ids: PointId[], img: SnapshotEntry, marker: string): Promise<void> {
  const f = (ch: PointId[]) => markerFilter(ch, marker, true);
  const set: Partial<Record<"polarity" | "polarity_source", unknown>> = {};
  const del: Array<"polarity" | "polarity_source"> = [];
  if (img.had_polarity) set.polarity = img.polarity; else del.push("polarity");
  if (img.had_polarity_source) set.polarity_source = img.polarity_source; else del.push("polarity_source");
  for (const ch of chunks(ids, RESTORE_CHUNK)) {
    if (Object.keys(set).length === 0 && !img.had_polarity_backfill_run) {
      await ctx.qdrant.deletePayload(c, [...del, "polarity_backfill_run"], f(ch));       // the common case: one request
      continue;
    }
    if (Object.keys(set).length > 0) await ctx.qdrant.setPayload(c, set, f(ch));
    if (del.length > 0) await ctx.qdrant.deletePayload(c, del, f(ch));
    if (img.had_polarity_backfill_run) await ctx.qdrant.setPayload(c, { polarity_backfill_run: img.polarity_backfill_run }, f(ch));
    else await ctx.qdrant.deletePayload(c, ["polarity_backfill_run"], f(ch));
  }
}

/**
 * `--rollback <snapshot> --snapshot-sha256 <hex> [--dry-run]` (6.7).
 * 1. Snapshot phase: every snapshot entry still carrying the marker (and not explicit)
 *    gets its recorded before-image of all three keys back, at its location.
 * 2. Marker phase: every allowlisted collection and PG is scanned for points carrying
 *    the marker that the snapshot did not cover (copies made mid-run, e.g. auto-promote
 *    to memories_hot or COLD -> WARM); legacy loses source + marker, backfill_* loses all
 *    three keys, explicit is untouched.
 * 3. Report restored / moved / vanished. --dry-run counts only: zero writes, no audit.
 */
export async function runRollback(deps: BackfillDeps, opts: BackfillOptions, req: RollbackRequest): Promise<RunResult> {
  const pf = await preflight(deps, opts, { mode: "rollback", modelPin: false, gateGuard: false, window: "refuse", fullAllowlist: true });
  if (!pf.ok) return pf.result;
  const ctx = pf.ctx;
  try {
    if (!APPROVAL_SHA_RE.test(req.snapshotSha)) return finish(deps, { code: EXIT.USAGE, reason: "--snapshot-sha256 takes 64 lowercase hex" });
    let real: string; let runsReal: string;
    try { real = await deps.fs.realpath(req.snapshotPath); runsReal = await deps.fs.realpath(join(ctx.stateDir, "runs")); }
    catch { return finish(deps, { code: EXIT.REFUSED, reason: "rollback: snapshot missing" }); }
    if (!real.startsWith(runsReal + "/") || !real.endsWith("/snapshot.jsonl")) {
      return finish(deps, { code: EXIT.REFUSED, reason: "rollback: the snapshot must be a runs/…/snapshot.jsonl in this state dir" });
    }
    const dir = real.slice(0, -"/snapshot.jsonl".length);
    const bytes = await deps.fs.readFile(real);
    const meta = await readJsonOrNull<SnapshotMeta>(deps, join(dir, "snapshot.meta.json"));
    if (sha256Hex(bytes) !== req.snapshotSha) return finish(deps, { code: EXIT.REFUSED, reason: "rollback: snapshot sha256 mismatch" });
    if (!meta || meta.snapshot_sha256 !== req.snapshotSha || !MARKER_RE.test(meta.run_id) || markerDir(ctx.stateDir, meta.run_id) !== dir) {
      return finish(deps, { code: EXIT.REFUSED, reason: "rollback: snapshot.meta.json missing or does not match" });
    }
    const marker = meta.run_id;
    // M3: what this run wrote, from its manifest (bound to the snapshot by meta.manifest_sha256).
    let mBytes: Buffer;
    try { mBytes = await deps.fs.readFile(join(runDirFor(ctx.stateDir, meta.manifest_run_id), "manifest.jsonl")); }
    catch { return finish(deps, { code: EXIT.REFUSED, reason: "rollback: the run's manifest is missing" }); }
    if (sha256Hex(mBytes) !== meta.manifest_sha256) return finish(deps, { code: EXIT.REFUSED, reason: "rollback: manifest hash mismatch" });
    const written = new Map(parseManifest(mBytes).entries
      .filter((e) => e.action === "label" || e.action === "stamp_legacy").map((e) => [entryKey(e), e] as const));
    /** The current value is still exactly what this run wrote (label: both keys; legacy: source only, polarity as before). */
    const stillOurs = (e: SnapshotEntry, cur: MarkedValue): boolean => {
      const w = written.get(entryKey(e));
      if (!w) return false;
      if (w.action === "label") return cur.polarity === w.polarity && cur.polarity_source === w.polarity_source;
      return cur.polarity_source === "legacy" && cur.polarity === e.polarity;
    };
    const snap = parseSnapshot(bytes);
    const counts: RollbackCounts = { run_id: marker, dry_run: req.dryRun, restored: 0, moved: 0, vanished: 0, unchanged: 0,
      untouched_explicit: 0, untouched_other: 0, changed_since: 0 };
    const covered = new Set(snap.map(entryKey));

    // ── Phase 1: snapshot ──
    const byCol = new Map<string, SnapshotEntry[]>();
    for (const e of snap) if (e.store === "qdrant") { const l = byCol.get(e.collection) ?? []; l.push(e); byCol.set(e.collection, l); }
    for (const [c, list] of byCol) {
      if (!ctx.qdrantCollections.includes(c)) return finish(deps, { code: EXIT.REFUSED, reason: `rollback: snapshot names a collection outside the allowlist (${c})` });
      const marked = await qdrantMarked(ctx, c, list.map((e) => e.id), marker);
      const markedNow = list.filter((e) => marked.has(String(e.id)));
      const notExplicit = markedNow.filter((e) => marked.get(String(e.id))!.polarity_source !== "explicit");
      counts.untouched_explicit += markedNow.length - notExplicit.length;
      const restorable = notExplicit.filter((e) => stillOurs(e, marked.get(String(e.id))!));
      counts.changed_since += notExplicit.length - restorable.length;
      const unmarked = list.filter((e) => !marked.has(String(e.id)));
      const present = await qdrantExisting(ctx, c, unmarked.map((e) => e.id));
      counts.unchanged += unmarked.filter((e) => present.has(String(e.id))).length;
      counts.vanished += unmarked.filter((e) => !present.has(String(e.id))).length;
      counts.restored += restorable.length;
      if (!req.dryRun) {
        const groups = new Map<string, { img: SnapshotEntry; ids: PointId[] }>();
        for (const e of restorable) {
          const sig = JSON.stringify([e.had_polarity, e.polarity, e.had_polarity_source, e.polarity_source, e.had_polarity_backfill_run, e.polarity_backfill_run]);
          const g = groups.get(sig) ?? { img: e, ids: [] };
          g.ids.push(e.id);
          groups.set(sig, g);
        }
        for (const g of groups.values()) await restoreQdrantGroup(ctx, c, g.ids, g.img, marker);
      }
    }
    const pgSnap = snap.filter((e) => e.store === "pg");
    const pgMarked = pgSnap.length > 0 || ctx.pgIncluded ? await pgMarkedRows(ctx, marker)
      : new Map<string, MarkedValue & { polarity_source: string | null }>();
    if (pgSnap.length > 0) {
      const markedNow = pgSnap.filter((e) => pgMarked.has(String(e.id)));
      const notExplicit = markedNow.filter((e) => pgMarked.get(String(e.id))!.polarity_source !== "explicit");
      counts.untouched_explicit += markedNow.length - notExplicit.length;
      const restorable = notExplicit.filter((e) => stillOurs(e, pgMarked.get(String(e.id))!));
      counts.changed_since += notExplicit.length - restorable.length;
      const unmarked = pgSnap.filter((e) => !pgMarked.has(String(e.id)));
      const present = new Set<string>();
      for (const ch of chunks(unmarked.map((e) => String(e.id)), 1000)) for (const r of await deps.pg.snapshotColdPolarity(ch)) present.add(r.qdrant_id);
      counts.unchanged += unmarked.filter((e) => present.has(String(e.id))).length;
      counts.vanished += unmarked.filter((e) => !present.has(String(e.id))).length;
      counts.restored += restorable.length;
      if (!req.dryRun) {
        for (const ch of chunks(restorable, 500)) {
          await deps.pg.restoreColdPolarityBatch(marker, ch.map((e) => ({
            kind: "snapshot" as const, qdrant_id: String(e.id),
            had_polarity: e.had_polarity, polarity: e.polarity,
            had_polarity_source: e.had_polarity_source, polarity_source: e.polarity_source,
            had_polarity_backfill_run: e.had_polarity_backfill_run, polarity_backfill_run: e.polarity_backfill_run,
          })));
        }
      }
    }

    // ── Phase 2: marker (copies the snapshot did not cover) ──
    for (const c of ctx.qdrantCollections) {
      const all = await qdrantAllMarked(ctx, c, marker);
      const legacy: PointId[] = []; const backfill: PointId[] = [];
      for (const v of all.values()) {
        if (covered.has(entryKey({ store: "qdrant", collection: c, id: v.id }))) continue;
        if (v.source === "legacy") legacy.push(v.id);
        else if (typeof v.source === "string" && BACKFILL_SOURCES.includes(v.source)) backfill.push(v.id);
        else if (v.source === "explicit") counts.untouched_explicit++;
        else counts.untouched_other++;
      }
      counts.moved += legacy.length + backfill.length;
      if (!req.dryRun) {
        for (const ch of chunks(legacy, RESTORE_CHUNK)) {
          await ctx.qdrant.deletePayload(c, ["polarity_source", "polarity_backfill_run"], { must: [{ has_id: ch },
            { key: "polarity_backfill_run", match: { value: marker } }, { key: "polarity_source", match: { value: "legacy" } }] });
        }
        for (const ch of chunks(backfill, RESTORE_CHUNK)) {
          await ctx.qdrant.deletePayload(c, ["polarity", "polarity_source", "polarity_backfill_run"], { must: [{ has_id: ch },
            { key: "polarity_backfill_run", match: { value: marker } }, { key: "polarity_source", match: { any: BACKFILL_SOURCES } }] });
        }
      }
    }
    if (ctx.pgIncluded) {
      const extra: string[] = [];
      for (const [id, { polarity_source: src }] of pgMarked) {
        if (covered.has(entryKey({ store: "pg", collection: PG_COLLECTION, id }))) continue;
        if (src === "legacy" || (src !== null && BACKFILL_SOURCES.includes(src))) extra.push(id);
        else if (src === "explicit") counts.untouched_explicit++;
        else counts.untouched_other++;
      }
      counts.moved += extra.length;
      if (!req.dryRun) for (const ch of chunks(extra, 500)) await deps.pg.restoreColdPolarityBatch(marker, ch.map((id) => ({ kind: "marker" as const, qdrant_id: id })));
    }

    // ── Phase 3: report ──
    if (!req.dryRun) {
      const after = await verifyCounts(ctx, marker);
      counts.remaining_marked = after.total_marked;
      counts.incomplete = Math.max(0, after.total_marked - counts.untouched_explicit - counts.untouched_other - counts.changed_since);
      // M2: a partial rollback is not done: no rollback.done and a non-zero exit. The audit
      // still records the writes this attempt made.
      if (counts.incomplete > 0) {
        if ((await deps.appendAudit("polarity_backfill_rollback", { ...counts })) === null) deps.err("[polarity-backfill] audit: rollback event not written");
        deps.out(`polarity_rollback ${JSON.stringify(counts)}`);
        return finish(deps, { code: EXIT.REFUSED, reason: `refused: rollback incomplete ${counts.incomplete}`, run_id: marker });
      }
      await writePrivateFile(deps.fs, join(dir, "rollback.done"), JSON.stringify({ ...counts, snapshot_sha256: req.snapshotSha,
        finished_at: deps.clock().toISOString() }) + "\n");
      if ((await deps.appendAudit("polarity_backfill_rollback", { ...counts })) === null) deps.err("[polarity-backfill] audit: rollback event not written");
    }
    deps.out(`polarity_rollback ${JSON.stringify(counts)}`);
    return { code: EXIT.OK, run_id: marker };
  } catch (err) {
    return finish(deps, { code: EXIT.REFUSED, reason: `rollback failed: ${safeErr(err)}` });
  } finally {
    await ctx.lock.release();
  }
}

// ════════════════════════════════════════════════════════════════════════════
// T13: recurring sweep (6.10; REQ-POL-014, OD-8, D-5, A-4, AD-1, N-1, C-POL-29a)
// ════════════════════════════════════════════════════════════════════════════

/** A replica name from BackfillDeps.propagateTargets (6.11.1 table order). The sweep reaches propagation ONLY through BackfillDeps.propagate (N-1). */
export type PropagateTarget = string;
export type PropagatePlan = { planned: number } | { refused: { backlog: number } };
export interface PropagateRunResult { run_id?: string; written?: number; refused?: { backlog: number } }
/**
 * The N-1 seam. T13 defines and stubs it; T19 implements it with runPropagate and the
 * C-POL-14f caps (500 per target, a backlog over 5,000 refuses). The sweep never imports
 * runPropagate and never applies those caps itself.
 */
export interface PropagateSeam {
  plan(target: PropagateTarget): Promise<PropagatePlan>;
  run(target: PropagateTarget): Promise<PropagateRunResult>;
}

export const SWEEP_INTERVAL_S = 3600;
export const SWEEP_MAX_POINTS = 500;
export const SWEEP_BACKLOG_REFUSE = 5000;
export const PROPAGATE_MAX_POINTS = 500;          // C-POL-14f; enforced by T19's seam, hashed here
export const PROPAGATE_BACKLOG_REFUSE = 5000;     // C-POL-14f; enforced by T19's seam, hashed here
export const SWEEP_PAUSE_FILE = "sweep-paused-gate";
export const SWEEP_APPROVAL_FILE = "sweep-approval.json";
export const SWEEP_GATE_STOPS_FILE = "sweep-gate-stops.json";
export const SWEEP_PAUSE_STOPS = 3;
export const SWEEP_PAUSE_WINDOW_MS = 24 * 3600 * 1000;
const SWEEP_AUDIT: AuditNames = {};               // 6.10: one polarity_sweep_run per run, no per-batch events
const DECISION_ID_RE = /^OD-\d+$/;
// A git object id (abbreviated or full). "unknown" (git failed) and "<sha>-dirty" (a
// tracked file differs from HEAD, describeGitState) never match, so an approval cannot
// bind a code state nobody can name (review H3 and its round-2 residual).
const TOOL_GIT_SHA_RE = /^[0-9a-f]{7,64}$/;

export interface SweepConfig {
  allowlist: string[];
  max_points: number;
  interval_s: number;
  model: string;
  model_digest_prefix: string;
  model_layer_digest: string;
  prompt_version: string;
  window: string;
  propagate_targets: string[];
  propagate_max_points: number;
  propagate_backlog_refuse: number;
  tool_git_sha: string;
}

/**
 * The canonical 6.10 config. Its sha256 (canonical JSON) is what the operator approves.
 * Review H3: it binds `tool_git_sha` (deps.gitSha(), the checkout the job runs), so
 * a code change invalidates a standing approval and needs a fresh one.
 */
export function sweepConfig(opts: BackfillOptions, toolGitSha: string, propagateTargets: readonly string[] = []): SweepConfig {
  return {
    allowlist: [...opts.collections],
    max_points: opts.maxPoints,
    interval_s: SWEEP_INTERVAL_S,
    model: POLARITY_MODEL,
    model_digest_prefix: POLARITY_MODEL_MANIFEST_PREFIX,
    model_layer_digest: POLARITY_MODEL_LAYER_DIGEST,
    prompt_version: POLARITY_PROMPT_VERSION,
    window: "02:00-07:00",
    propagate_targets: [...propagateTargets],
    propagate_max_points: PROPAGATE_MAX_POINTS,
    propagate_backlog_refuse: PROPAGATE_BACKLOG_REFUSE,
    tool_git_sha: toolGitSha,
  };
}
export function sweepConfigSha(cfg: SweepConfig): string {
  return sha256Hex(canonicalJson(cfg));
}
/** sweepConfigSha of the config for the code on disk now. */
export async function currentSweepConfigSha(deps: Pick<BackfillDeps, "gitSha" | "propagateTargets">, opts: BackfillOptions): Promise<string> {
  return sweepConfigSha(sweepConfig(opts, await deps.gitSha(), deps.propagateTargets ?? []));
}

export interface SweepApproval { approved_at: string; approver_words: string; decision_id: string; config_sha256: string }

/**
 * OD-38 (adversarial L6, "30 days"): the standing approval also expires 30 days after
 * `approved_at`, on top of the config-hash and tool_git_sha binding (H3). A sweep runs
 * while `now - approved_at <= SWEEP_APPROVAL_MAX_AGE_MS` and refuses after that.
 */
export const SWEEP_APPROVAL_MAX_AGE_MS = 30 * 24 * 3600 * 1000;
// approveSweep writes Date#toISOString(); nothing else is accepted.
const APPROVED_AT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export type SweepApprovalCheck =
  | { ok: true; expiresAt: string }
  | { ok: false; audit: Record<string, unknown>; reason: string };

/** The standing-approval gate for a real sweep run (6.10; H3; OD-38). Content-free. */
export function checkSweepApproval(a: SweepApproval | null, cfgSha: string, now: Date): SweepApprovalCheck {
  if (!a) return { ok: false, audit: { reason: "approval_missing" }, reason: "sweep: no standing approval" };
  if (a.config_sha256 !== cfgSha) {
    return { ok: false, audit: { reason: "approval_mismatch" }, reason: "sweep: approval does not match the current config (re-approve)" };
  }
  const at = typeof a.approved_at === "string" && APPROVED_AT_RE.test(a.approved_at) ? Date.parse(a.approved_at) : NaN;
  if (!Number.isFinite(at)) {
    return { ok: false, audit: { reason: "approval_unparseable" },
      reason: "sweep: approval approved_at is not a UTC ISO-8601 timestamp (re-run --sweep --dry-run and re-approve)" };
  }
  // A time ahead of this clock cannot come from approveSweep on this host; it would also
  // stretch the 30 days, so it refuses too.
  if (at > now.getTime()) {
    return { ok: false, audit: { reason: "approval_future" },
      reason: "sweep: approval approved_at is later than now (re-run --sweep --dry-run and re-approve)" };
  }
  const expiresAt = new Date(at + SWEEP_APPROVAL_MAX_AGE_MS).toISOString();
  if (now.getTime() - at > SWEEP_APPROVAL_MAX_AGE_MS) {
    return { ok: false, audit: { reason: "approval_expired", expired_at: expiresAt },
      reason: `sweep: standing approval expired at ${expiresAt} (30 days after approved_at; re-run --sweep --dry-run and re-approve)` };
  }
  return { ok: true, expiresAt };
}

/** `--approve-sweep <config_sha256> --approver-words "<text>" --decision-id <OD-n>` (6.10). */
export async function approveSweep(deps: BackfillDeps, opts: BackfillOptions,
  req: { configSha: string; approverWords: string; decisionId: string }): Promise<RunResult> {
  if (!APPROVAL_SHA_RE.test(req.configSha)) return finish(deps, { code: EXIT.USAGE, reason: "--approve-sweep takes the config sha256 (64 lowercase hex)" });
  if (typeof req.decisionId !== "string" || !DECISION_ID_RE.test(req.decisionId)) {
    return finish(deps, { code: EXIT.USAGE, reason: "--decision-id must look like OD-<n>" });
  }
  // Review H3: the words are kept exactly as given (no trim, no rewrite).
  const words = req.approverWords;
  if (typeof words !== "string" || words.trim().length === 0 || words.length > 2000) {
    return finish(deps, { code: EXIT.USAGE, reason: "--approver-words must be the operator's recorded words (1-2000 chars)" });
  }
  const pf = await preflight(deps, opts, { mode: "approve_sweep", modelPin: false, gateGuard: false, window: "none" });
  if (!pf.ok) return pf.result;
  const ctx = pf.ctx;
  try {
    const toolGitSha = await deps.gitSha();
    if (!TOOL_GIT_SHA_RE.test(toolGitSha)) {
      const reason = toolGitSha.endsWith("-dirty")
        ? "approve-sweep: the checkout has uncommitted changes to tracked files; commit or discard them, then re-run the dry run"
        : "approve-sweep: the tool git sha is unknown; an approval must bind the code it approves";
      return finish(deps, { code: EXIT.REFUSED, reason });
    }
    const current = sweepConfigSha(sweepConfig(opts, toolGitSha, deps.propagateTargets ?? []));
    if (req.configSha !== current) {
      return finish(deps, { code: EXIT.REFUSED, reason: "approve-sweep: the hash does not match the current sweep config; rerun --sweep --dry-run" });
    }
    const approvedAt = deps.clock();
    const a: SweepApproval = { approved_at: approvedAt.toISOString(), approver_words: words, decision_id: req.decisionId, config_sha256: current };
    await writePrivateFile(deps.fs, join(ctx.stateDir, SWEEP_APPROVAL_FILE), JSON.stringify(a) + "\n");
    const expiresAt = new Date(approvedAt.getTime() + SWEEP_APPROVAL_MAX_AGE_MS).toISOString();
    deps.out(`polarity_sweep approved config_sha256=${current} decision_id=${req.decisionId} expires_at=${expiresAt}`);
    return { code: EXIT.OK };
  } finally {
    await ctx.lock.release();
  }
}

/**
 * The sweep's filter: empty polarity, not explicit, with content (6.10 scope).
 * Review L5: Qdrant's is_empty does not match "", so an empty-string content is
 * excluded by value too; otherwise it is rescanned and counted in the backlog hourly.
 */
export const SWEEP_FILTER: QdrantFilter = {
  must: [{ is_empty: { key: "polarity" } }],
  must_not: [{ key: "polarity_source", match: { value: "explicit" } }, { is_empty: { key: "content" } },
    { key: "content", match: { value: "" } }],
};

async function sweepBacklog(ctx: RunContext): Promise<{ total: number; by_collection: Record<string, number> }> {
  const by: Record<string, number> = {};
  let total = 0;
  for (const c of ctx.qdrantCollections) {
    try { by[c] = await ctx.qdrant.count(c, SWEEP_FILTER); } catch (err) {
      if (!(err instanceof QdrantRequestError && err.status === 404)) throw err;
      by[c] = 0;
    }
    total += by[c];
  }
  if (ctx.pgIncluded) {
    let n = 0; let after: string | null = null;
    for (;;) {
      const rows = await ctx.deps.pg.scanColdPolarity(after, PG_PAGE);
      for (const r of rows) {
        if (computeAction({ payloadNull: r.payload_null, polarity: r.polarity, polarity_source: r.polarity_source, content: r.content }) === "label") n++;
      }
      if (rows.length < PG_PAGE) break;
      after = rows[rows.length - 1].qdrant_id;
    }
    by[PG_COLLECTION] = n;
    total += n;
  }
  return { total, by_collection: by };
}

async function recordGateStop(deps: BackfillDeps, stateDir: string): Promise<boolean> {
  const path = join(stateDir, SWEEP_GATE_STOPS_FILE);
  const now = deps.clock().getTime();
  const prev = (await readJsonOrNull<{ stops?: unknown }>(deps, path))?.stops;
  const stops = (Array.isArray(prev) ? prev : []).filter((s): s is string => typeof s === "string")
    .filter((s) => now - Date.parse(s) < SWEEP_PAUSE_WINDOW_MS);
  stops.push(new Date(now).toISOString());
  await writePrivateFile(deps.fs, path, JSON.stringify({ stops }) + "\n");
  if (stops.length >= SWEEP_PAUSE_STOPS) {
    await writePrivateFile(deps.fs, join(stateDir, SWEEP_PAUSE_FILE), JSON.stringify({ paused_at: new Date(now).toISOString(), stops }) + "\n");
    return true;
  }
  return false;
}

/**
 * `--sweep [--dry-run]` (6.10). Every run: the 6.3 sweep preflight with the model pin
 * (A-4) and no fixture check; a window run exits 0 and logs `window`; the gate-health
 * guard at start and every 100 calls. Scope: empty polarity only; never changes a value.
 * Real run: needs sweep-approval.json whose config_sha256 matches; cap 500, a backlog
 * over 5,000 refuses; run id sweep-<UTC> with manifest, snapshot, marker and checkpoint;
 * one polarity_sweep_run audit; then run(target) per target through the seam.
 * Dry run (AD-1): the same scan and classification, plan(target) per target, zero
 * writes, no audit, no approval file.
 */
export async function runSweep(deps: BackfillDeps, opts: BackfillOptions, req: { dryRun: boolean }): Promise<RunResult> {
  const sd = await checkStateDir(opts.stateDir, { fs: deps.fs, home: deps.home, repoRoot: deps.repoRoot, uid: deps.uid });
  if (sd.ok && !req.dryRun && (await exists(deps.fs, join(sd.path, SWEEP_PAUSE_FILE)))) {
    deps.out("polarity_sweep paused: gate");
    return { code: EXIT.OK, reason: "paused: gate" };
  }
  const pf = await preflight(deps, opts, { mode: req.dryRun ? "sweep_dry_run" : "sweep", modelPin: true, gateGuard: true, window: "sweep" });
  if (!pf.ok) return pf.result;
  const ctx = pf.ctx;
  const cfgSha = await currentSweepConfigSha(deps, opts);
  const audit = async (action: string, details: Record<string, unknown>): Promise<void> => {
    if (req.dryRun) return;                                    // AD-1: the dry run never audits
    if ((await deps.appendAudit(action, details)) === null) deps.err(`[polarity-backfill] audit: ${action} not written`);
  };
  let local: RunResult;
  try {
    if (!req.dryRun) {
      const a = await readJsonOrNull<SweepApproval>(deps, join(ctx.stateDir, SWEEP_APPROVAL_FILE));
      const ap = checkSweepApproval(a, cfgSha, deps.clock());
      if (!ap.ok) {
        await audit("polarity_sweep_refused", ap.audit);
        return finish(deps, { code: EXIT.REFUSED, reason: ap.reason });
      }
    }
    const now = deps.clock();
    const runId = `sweep-${utcStamp(now)}`;
    const backlog = await sweepBacklog(ctx);
    if (backlog.total > SWEEP_BACKLOG_REFUSE) {
      await audit("polarity_sweep_refused", { backlog: backlog.total });
      deps.out(`polarity_sweep refused ${JSON.stringify({ backlog: backlog.total })}`);
      local = { code: req.dryRun ? EXIT.OK : EXIT.REFUSED, reason: `backlog ${backlog.total} > ${SWEEP_BACKLOG_REFUSE}` };
    } else {
      const clf = new GuardedClassifier(deps, ctx.gate!, opts.timeoutMs, inQuietWindow);
      const state = newScanState(now.getTime());
      const complete = await scanAndClassify(ctx, clf, state, { filter: SWEEP_FILTER, labelCap: opts.maxPoints });
      if (!complete) {
        const s = clf.stop!;
        if (s.kind === "window") { deps.out("polarity_sweep window"); return { code: EXIT.OK, reason: "window" }; }
        if (s.kind === "gate") {
          deps.out(`polarity_gate_contention ${JSON.stringify({ gate: s.gate, delta: s.delta })}`);
          await audit("polarity_gate_contention", { gate: s.gate, delta: s.delta });
          if (!req.dryRun && (await recordGateStop(deps, ctx.stateDir))) deps.out(`polarity_sweep paused: gate (${SWEEP_PAUSE_STOPS} stops in 24 h; ${SWEEP_PAUSE_FILE} written)`);
        } else {
          await audit("polarity_sweep_refused", { reason: "degraded", regex_share: Math.round(s.share * 100) / 100 });
        }
        return finish(deps, { code: stopExit(s), reason: `sweep stopped: ${describeStop(s)}`, run_id: runId });
      }
      const labels = state.entries.filter((e) => e.action === "label");
      const byMethod = { ollama: clf.fallback.ollama, regex: clf.fallback.regex };
      const summary: SweepSummary = { run_id: runId, scanned: state.counts.total_points, labelled: 0, by_method: byMethod,
        fallback: clf.fallback.by_reason, backlog: backlog.total };
      if (req.dryRun) {
        deps.out(`polarity_sweep_dry_run counts ${JSON.stringify({ labels: state.counts.labels, backlog: backlog.total,
          backlog_by_collection: backlog.by_collection, planned: labels.length, config_sha256: cfgSha })}`);
        local = { code: EXIT.OK, run_id: runId };
      } else if (labels.length === 0) {
        await audit("polarity_sweep_run", { ...summary });
        deps.out(`polarity_sweep run_id=${runId} scanned=${summary.scanned} labelled=0 backlog=${backlog.total}`);
        local = { code: EXIT.OK, run_id: runId };
      } else {
        local = await sweepWrite(ctx, runId, now, state, labels, clf, summary, audit);
      }
    }
  } catch (err) {
    return finish(deps, { code: EXIT.REFUSED, reason: `sweep failed: ${safeErr(err)}` });
  } finally {
    await ctx.lock.release();
  }
  if (local.code === EXIT.OK || /^backlog /.test(local.reason ?? "")) await sweepPropagate(deps, req.dryRun);
  return local;
}

interface SweepSummary {
  run_id: string; scanned: number; labelled: number;
  by_method: { ollama: number; regex: number }; fallback: Record<string, number>; backlog: number;
}

async function sweepWrite(ctx: RunContext, runId: string, now: Date, state: ScanState, labels: ManifestEntry[],
  clf: GuardedClassifier, summary: SweepSummary, audit: (a: string, d: Record<string, unknown>) => Promise<void>): Promise<RunResult> {
  const deps = ctx.deps;
  const dir = runDirFor(ctx.stateDir, runId);
  if (await exists(deps.fs, dir)) return finish(deps, { code: EXIT.REFUSED, reason: `run id ${runId} already exists` });
  await ensurePrivateDir(deps.fs, join(ctx.stateDir, "runs"));
  await ensurePrivateDir(deps.fs, dir);
  const header: ManifestHeader = {
    type: "header", run_id: runId, created_at: now.toISOString(), tool_git_sha: await deps.gitSha(), model: POLARITY_MODEL,
    model_digest: ctx.chain?.manifest_digest ?? null, model_layer_digest: ctx.chain?.layer_digest ?? null,
    prompt_version: POLARITY_PROMPT_VERSION, fixture_sha256: null, fixture_accuracy: null,
    allowlist: [...ctx.opts.collections], timeout_ms: ctx.opts.timeoutMs, counts: state.counts, fallback: clf.fallback,
  };
  const mBytes = manifestBytes(header, labels);
  const manifestSha = sha256Hex(mBytes);
  await writePrivateFile(deps.fs, join(dir, "manifest.jsonl"), mBytes);
  const fresh = await readBeforeImages(ctx, labels);
  const keep: ManifestEntry[] = []; const snap: SnapshotEntry[] = [];
  let drifted = 0;
  for (const e of labels) {
    const f = fresh.get(entryKey(e));
    if (!f || driftedFrom(e, f)) { drifted++; continue; }       // arrived a polarity since the scan: never changed
    keep.push(e); snap.push(f);
  }
  const sBytes = snapshotBytes(snap);
  const snapshotSha = sha256Hex(sBytes);
  await writePrivateFile(deps.fs, join(dir, "snapshot.jsonl"), sBytes);
  const meta: SnapshotMeta = { run_id: runId, manifest_sha256: manifestSha, snapshot_sha256: snapshotSha,
    created_at: deps.clock().toISOString(), manifest_run_id: runId, canary: false };
  await writePrivateFile(deps.fs, join(dir, "snapshot.meta.json"), JSON.stringify(meta) + "\n");
  const r = await executeBatches(ctx, {
    marker: runId, manifestRunId: runId, manifestSha, snapshotSha, canary: false, batches: planBatches(keep, ctx.opts.batchSize),
    completed: 0, batchSize: ctx.opts.batchSize, checkpointPath: join(dir, "checkpoint.json"), resume: false,
    startDetails: {}, audit: SWEEP_AUDIT,
  });
  if (r.code === EXIT.WINDOW) { deps.out("polarity_sweep window"); return { code: EXIT.OK, reason: "window", run_id: runId }; }
  if (r.code !== EXIT.OK) return finish(deps, { code: r.code, reason: r.reason, run_id: runId });
  const done = { ...summary, labelled: r.verified, drifted };
  await audit("polarity_sweep_run", done);
  deps.out(`polarity_sweep run_id=${runId} scanned=${done.scanned} labelled=${r.verified} drifted=${drifted} backlog=${done.backlog} ` +
    `ollama=${clf.fallback.ollama} regex=${clf.fallback.regex}`);
  deps.out(`polarity_sweep rollback: --rollback ${join(dir, "snapshot.jsonl")} --snapshot-sha256 ${snapshotSha}`);
  return { code: EXIT.OK, run_id: runId };
}

/** After the primary host's sweep: each target independently, in table order, through the seam only. */
async function sweepPropagate(deps: BackfillDeps, dryRun: boolean): Promise<void> {
  for (const t of deps.propagateTargets ?? []) {
    if (!deps.propagate) { deps.out(`polarity_sweep propagate target=${t} not configured`); continue; }
    try {
      if (dryRun) {
        const p = await deps.propagate.plan(t);
        deps.out("refused" in p
          ? `polarity_sweep_dry_run propagate target=${t} refused ${JSON.stringify({ backlog: p.refused.backlog })}`
          : `polarity_sweep_dry_run propagate target=${t} planned=${p.planned}`);
      } else {
        const r = await deps.propagate.run(t);
        deps.out(`polarity_sweep propagate target=${t} ${r.refused ? `refused ${JSON.stringify(r.refused)}` : `ok written=${r.written ?? 0}`}`);
      }
    } catch (err) {
      deps.out(`polarity_sweep propagate target=${t} failed: ${safeErr(err)}`);
      if (!dryRun && (await deps.appendAudit("polarity_propagate_refused", { target: t, reason: "error" })) === null) {
        deps.err("[polarity-backfill] audit: polarity_propagate_refused not written");
      }
    }
  }
}
