// Memory polarity propagation to the configured replicas (BULLETPROOF_MEMORY_REPLICAS). Spec
// docs/specs/2026-10-10-memory-polarity-architecture.md rev 3.6, section 6.11 (task T19),
// with 6.3 (propagate column), 6.4 drift rules, 6.5 snapshot, 6.7 propagation rollback,
// 6.8 resume and 6.10 (the N-1 seam: createPropagateSeam implements BackfillDeps.propagate).
//
// The sweep core (src/polarity-backfill.ts) never imports this file (N-1). This file
// imports the core's write machinery and points it at the target through the tunnel.
//
// CISO conditions carried by this file:
//   C-POL-14a only entries whose primary-host polarity and polarity_source are enum members are
//             planned; an empty source is planned as `legacy`; anything else is counted
//             skip_nonconforming and never sent.
//   C-POL-14b allowlist = the Qdrant allowlist minus short_term_memory; never PG; the
//             target client sends only the three polarity keys (polarity-tunnel.ts).
//   C-POL-14c a target without a recorded P3/P3b "enforced" result is refused with zero
//             requests (and before any ssh); there is NO read-before-write path here.
//   C-POL-14d the target's before-image of all three keys is SNAPSHOTTED at write start;
//             rollback restores it exactly, and only on points that still hold the value
//             this run wrote.
//   C-POL-14e the manifest header binds target and target_qdrant_version; a token is
//             verified only against its own manifest; 72 h expiry; a newer manifest wins;
//             tool_git_sha equality; more than 1% drift refuses.
//   C-POL-14f hourly runs (the seam) plan at most 500 per target, and a backlog over
//             5,000 refuses with polarity_propagate_refused and writes nothing. The
//             initial, explicitly approved run is not capped.
//   C-POL-14g method/path allowlist (polarity-tunnel.ts checkTargetRequest).
//   OD-39     (adversarial L6) every operation that opens the target (dry run, write and
//             canary, rollback, verify, the hourly seam's plan and run) first reads the
//             target's live version with GET / and refuses, before any other target request,
//             unless it equals the filter-probe record's qdrant_version. An unreadable
//             version refuses too (fail closed). The record's 30-day expiry is in
//             polarity-targets.ts readFilterRecord.
//   C-POL-8   manifests, snapshots, checkpoints, reports, audit details and stdout are
//             content-free: ids, enum values, counts and hashes only. Audit events go to
//             the primary-host audit_log, carrying `target`.

import { join } from "node:path";
import {
  POLARITY_VALUES, POLARITY_SOURCE_VALUES, type PolarityT, type PolaritySource,
} from "./polarity.js";
import {
  createGuardedQdrant, ensurePrivateDir, writePrivateFile, exists, sha256Hex, utcStamp, QdrantRequestError,
  type GuardedQdrant, type LockHandle, type PointId, type QdrantPoint, type QdrantTransport, type QdrantFilter,
} from "./polarity-backfill-io.js";
import {
  preflight, executeBatches, readBeforeImages, planBatches, markerFilter, entryKey, snapshotBytes, parseSnapshot,
  markerDir, runDirFor, readJsonOrNull, safeErr, currentSweepConfigSha, compareEntries,
  SWEEP_APPROVAL_FILE, PROPAGATE_MAX_POINTS, PROPAGATE_BACKLOG_REFUSE, EXIT, MANIFEST_MAX_AGE_MS, MANIFEST_CLOCK_SKEW_MS,
  DRIFT_REFUSE_SHARE, CANARY_COLLECTION, SCROLL_LIMIT, BF_RUN_RE,
  type BackfillDeps, type BackfillOptions, type RunResult, type RunContext, type ManifestEntry, type SnapshotEntry,
  type SnapshotMeta, type Checkpoint, type AuditNames, type ExecResult, type PropagateSeam, type PropagatePlan,
  type PropagateRunResult, type SweepApproval,
} from "./polarity-backfill.js";
import { PROPAGATE_ALLOWLIST, TARGET_NAME_RE, isTargetName, readFilterRecord, type TargetName, type FilterRecord } from "./polarity-targets.js";
import { openTunnel, connectTarget, readTargetVersion, type TunnelIo, type FetchLike } from "./polarity-tunnel.js";

export interface PropagateIo { tunnel: TunnelIo; fetchImpl: FetchLike }

export type PropagateOp =
  | { kind: "dry_run" }
  | { kind: "write"; approval: string; manifest: string; canary: boolean }
  | { kind: "rollback"; snapshot: string; snapshotSha: string; dryRun: boolean }
  | { kind: "verify"; runId: string };
export interface PropagateRequest { target: TargetName; op: PropagateOp }

export const PROP_RUN_RE = /^prop-([a-z][a-z0-9]{0,15})-\d{8}T\d{6}Z$/;
export const PROP_MARKER_RE = /^prop-([a-z][a-z0-9]{0,15})-\d{8}T\d{6}Z(?:-canary)?$/;
export const PROBE_CHUNK = 256;
export const PROP_AUDIT: AuditNames = {
  start: "polarity_propagate_start", batch: "polarity_propagate_batch", finish: "polarity_propagate_finish",
};
/** 6.11.5 step 1: the primary-host points that have a polarity. */
export const SOURCE_FILTER: QdrantFilter = { must_not: [{ is_empty: { key: "polarity" } }] };
const SHA_RE = /^[0-9a-f]{64}$/;

const isPolarity = (v: unknown): v is PolarityT => typeof v === "string" && (POLARITY_VALUES as readonly string[]).includes(v);
const isSource = (v: unknown): v is PolaritySource => typeof v === "string" && (POLARITY_SOURCE_VALUES as readonly string[]).includes(v);
const isEmpty = (v: unknown): boolean => v === undefined || v === null || (Array.isArray(v) && v.length === 0);

/** Internal: a content-free refusal, surfaced as RunResult.reason. */
class PropRefusal extends Error {
  constructor(message: string, readonly code: number = EXIT.REFUSED) { super(message); this.name = "PropRefusal"; }
}
function reasonOf(err: unknown): string {
  return err instanceof PropRefusal ? err.message : safeErr(err);
}

// ── Manifest (6.11.5 step 3) ───────────────────────────────────────────────
export interface PropLine { collection: string; id: PointId; polarity: PolarityT; polarity_source: PolaritySource }

export interface CollectionCounts {
  source_with_polarity: number;
  skip_nonconforming: number;
  candidates: number;
  /** Target has the id, polarity empty, source not explicit: planned before any cap. */
  planned: number;
  skip_target_explicit: number;
  /** Absent on the target (the mirror pushes it whole) or already labelled there. */
  not_needed: number;
  labels: Record<PolarityT, number>;
}
export interface PropCounts {
  by_collection: Record<string, CollectionCounts>;
  absent_local: string[];
  absent_target: string[];
  backlog: number;
  planned: number;
  capped: boolean;
}

export interface PropHeader {
  type: "header";
  run_id: string;
  target: TargetName;
  target_qdrant_version: string;
  source_backfill_run: string | null;
  created_at: string;
  tool_git_sha: string;
  hourly: boolean;
  allowlist: string[];
  counts: PropCounts;
}

export function propManifestBytes(h: PropHeader, lines: PropLine[]): Buffer {
  const head = {
    type: "header", run_id: h.run_id, target: h.target, target_qdrant_version: h.target_qdrant_version,
    source_backfill_run: h.source_backfill_run, created_at: h.created_at, tool_git_sha: h.tool_git_sha,
    hourly: h.hourly, allowlist: h.allowlist, counts: h.counts,
  };
  const body = [...lines].sort(cmpLine).map((l) => JSON.stringify({ collection: l.collection, id: l.id, polarity: l.polarity, polarity_source: l.polarity_source }));
  return Buffer.from([JSON.stringify(head), ...body].join("\n") + "\n", "utf8");
}

function cmpLine(a: PropLine, b: PropLine): number {
  return compareEntries({ store: "qdrant", collection: a.collection, id: a.id }, { store: "qdrant", collection: b.collection, id: b.id });
}

export function parsePropManifest(buf: Buffer): { header: PropHeader; lines: PropLine[] } {
  const raw = buf.toString("utf8").split("\n").filter((l) => l.length > 0);
  if (raw.length === 0) throw new Error("polarity propagate manifest: empty");
  const header = JSON.parse(raw[0]) as PropHeader;
  if (header.type !== "header" || typeof header.run_id !== "string" || !PROP_RUN_RE.test(header.run_id) || typeof header.target !== "string" || !TARGET_NAME_RE.test(header.target)
    || header.run_id.split("-")[1] !== header.target || typeof header.hourly !== "boolean" || !Array.isArray(header.allowlist)) {
    throw new Error("polarity propagate manifest: bad header");
  }
  const lines = raw.slice(1).map((l) => JSON.parse(l) as PropLine);
  for (const l of lines) {
    if (!PROPAGATE_ALLOWLIST.includes(l.collection) || (typeof l.id !== "string" && typeof l.id !== "number")
      || !isPolarity(l.polarity) || !isSource(l.polarity_source)) {
      throw new Error("polarity propagate manifest: bad line");
    }
  }
  return { header, lines };
}

// ── Context and preflight (6.3, propagate column) ──────────────────────────
interface PropCtx {
  deps: BackfillDeps;
  io: PropagateIo;
  opts: BackfillOptions;
  target: TargetName;
  stateDir: string;
  lock: LockHandle;
  local: GuardedQdrant;
  collections: string[];
  record: FilterRecord;
}

function refuseResult(deps: BackfillDeps, code: number, reason: string, extra: Partial<RunResult> = {}): RunResult {
  deps.err(`[polarity-propagate] refused: ${reason}`);
  return { code, reason, ...extra };
}

/**
 * Steps 1 (allowlist minus short_term_memory and PG), 6 (state dir), local Qdrant
 * loopback, 4 (window), 5 (lock), then 9 (the P3/P3b record) BEFORE step 8: no ssh is
 * started for a target whose filter enforcement is not recorded.
 */
async function propPreflight(deps: BackfillDeps, io: PropagateIo, opts: BackfillOptions, target: TargetName):
  Promise<{ ok: true; p: PropCtx } | { ok: false; result: RunResult }> {
  if (!isTargetName(target, io.tunnel.targets)) return { ok: false, result: refuseResult(deps, EXIT.USAGE, "unknown propagate target") };
  if (opts.collections.length === 0 || opts.collections.some((c) => !PROPAGATE_ALLOWLIST.includes(c))) {
    return { ok: false, result: refuseResult(deps, EXIT.USAGE, "propagate collections must be a subset of the propagate allowlist (no short_term_memory, no PG; C-POL-14b)") };
  }
  const pf = await preflight(deps, opts, { mode: "propagate", modelPin: false, gateGuard: false, window: "refuse" });
  if (!pf.ok) return pf;
  const ctx = pf.ctx;
  const rec = await readFilterRecord(deps.fs, ctx.stateDir, target, deps.uid, deps.clock());
  if (!rec.ok) {
    await ctx.lock.release();
    return { ok: false, result: refuseResult(deps, EXIT.REFUSED, rec.reason) };
  }
  return {
    ok: true,
    p: { deps, io, opts, target, stateDir: ctx.stateDir, lock: ctx.lock, local: ctx.qdrant, collections: [...opts.collections], record: rec.record },
  };
}

/** A RunContext for the core's write machinery, aimed at `qdrant`, with `target` added to every audit detail. */
function runCtx(p: PropCtx, qdrant: GuardedQdrant): RunContext {
  const deps: BackfillDeps = { ...p.deps, appendAudit: (a, d) => p.deps.appendAudit(a, { target: p.target, ...d }) };
  return { deps, opts: p.opts, stateDir: p.stateDir, lock: p.lock, qdrant, qdrantCollections: p.collections, pgIncluded: false, chain: null, gate: null };
}

/**
 * Opens the tunnel (6.11.2), proves ownership, reads the key (6.11.3), checks the live
 * version (OD-39), runs fn, and always closes. Every target operation goes through here.
 */
async function withTarget<T>(p: PropCtx, fn: (tq: GuardedQdrant) => Promise<T>): Promise<T> {
  const o = await openTunnel(p.io.tunnel, p.target, p.stateDir, p.lock);
  if (!o.ok) throw new PropRefusal(o.reason);
  try {
    const c = await connectTarget(p.io.tunnel, p.io.fetchImpl, o.tunnel, p.collections);
    if (!c.ok) throw new PropRefusal(c.reason);
    // OD-39: the version P3/P3b proved filter enforcement on must still be the one running.
    const live = await readTargetVersion(c.client.transport);
    if (!live.ok) throw new PropRefusal(live.reason);
    if (live.version !== p.record.qdrant_version) {
      throw new PropRefusal(`target ${p.target} runs Qdrant ${live.version}, but the filter-probe record says ${p.record.qdrant_version}; ` +
        `re-run P3/P3b on ${p.target} and rewrite filter-probe-${p.target}.json (OD-39)`);
    }
    return await fn(createGuardedQdrant(c.client.transport as QdrantTransport, p.collections));
  } finally {
    await o.tunnel.close();
  }
}

// ── Plan: source scan + target probe (6.11.5 steps 1-2) ────────────────────
function emptyCollectionCounts(): CollectionCounts {
  return { source_with_polarity: 0, skip_nonconforming: 0, candidates: 0, planned: 0, skip_target_explicit: 0, not_needed: 0,
    labels: { constraint: 0, directive: 0, preference: 0 } };
}

async function scrollAll(q: GuardedQdrant, c: string, filter: QdrantFilter, payload: string[]): Promise<QdrantPoint[] | null> {
  const out: QdrantPoint[] = [];
  let offset: PointId | null = null;
  let first = true;
  for (;;) {
    let page: { points: QdrantPoint[]; next: PointId | null };
    try {
      page = await q.scrollPage(c, { filter, payload, limit: SCROLL_LIMIT, offset });
    } catch (err) {
      if (first && err instanceof QdrantRequestError && err.status === 404) return null;
      throw err;
    }
    first = false;
    out.push(...page.points);
    if (page.next === null) return out;
    offset = page.next;
  }
}

/** The primary-host value of a point, if it conforms (C-POL-14a): an empty source is planned as legacy. */
export function conformingValue(payload: Record<string, unknown>): { polarity: PolarityT; polarity_source: PolaritySource } | null {
  const pol = payload.polarity;
  const src = isEmpty(payload.polarity_source) ? "legacy" : payload.polarity_source;
  return isPolarity(pol) && isSource(src) ? { polarity: pol, polarity_source: src } : null;
}

export interface PlanOut { lines: PropLine[]; counts: PropCounts }

async function planTarget(p: PropCtx, tq: GuardedQdrant): Promise<PlanOut> {
  const counts: PropCounts = { by_collection: {}, absent_local: [], absent_target: [], backlog: 0, planned: 0, capped: false };
  const lines: PropLine[] = [];
  for (const c of p.collections) {
    const cc = counts.by_collection[c] = emptyCollectionCounts();
    const src = await scrollAll(p.local, c, SOURCE_FILTER, ["polarity", "polarity_source"]);
    if (src === null) { counts.absent_local.push(c); continue; }
    const cand = new Map<string, PropLine>();
    for (const pt of src) {
      cc.source_with_polarity++;
      const v = conformingValue(pt.payload);
      if (!v) { cc.skip_nonconforming++; continue; }
      cand.set(String(pt.id), { collection: c, id: pt.id, ...v });
    }
    cc.candidates = cand.size;
    const ids = [...cand.values()].map((l) => l.id);
    let targetAbsent = false;
    let returned = 0;
    for (let i = 0; i < ids.length && !targetAbsent; i += PROBE_CHUNK) {
      const chunk = ids.slice(i, i + PROBE_CHUNK);
      let page: { points: QdrantPoint[]; next: PointId | null };
      try {
        page = await tq.scrollPage(c, {
          filter: { must: [{ has_id: chunk }, { is_empty: { key: "polarity" } }] },
          payload: ["polarity", "polarity_source", "polarity_backfill_run"], limit: chunk.length,
        });
      } catch (err) {
        if (i === 0 && err instanceof QdrantRequestError && err.status === 404) { targetAbsent = true; counts.absent_target.push(c); break; }
        throw err;
      }
      for (const pt of page.points) {
        const l = cand.get(String(pt.id));
        if (!l) continue;
        returned++;
        if (pt.payload.polarity_source === "explicit") { cc.skip_target_explicit++; continue; }
        lines.push(l);
        cc.planned++;
        cc.labels[l.polarity]++;
      }
    }
    cc.not_needed = cc.candidates - returned;
  }
  lines.sort(cmpLine);
  counts.backlog = lines.length;
  counts.planned = lines.length;
  return { lines, counts };
}

/** C-POL-14f for hourly runs: null = refused (backlog over 5,000). */
export function capHourly(plan: PlanOut): PlanOut | null {
  if (plan.counts.backlog > PROPAGATE_BACKLOG_REFUSE) return null;
  if (plan.lines.length <= PROPAGATE_MAX_POINTS) return plan;
  const lines = plan.lines.slice(0, PROPAGATE_MAX_POINTS);
  const by: Record<string, CollectionCounts> = {};
  for (const [c, cc] of Object.entries(plan.counts.by_collection)) by[c] = { ...cc, planned: 0, labels: { constraint: 0, directive: 0, preference: 0 } };
  for (const l of lines) { by[l.collection].planned++; by[l.collection].labels[l.polarity]++; }
  return { lines, counts: { ...plan.counts, by_collection: by, planned: lines.length, capped: true } };
}

// ── State-dir lookups ──────────────────────────────────────────────────────
async function listRuns(p: PropCtx): Promise<string[]> {
  try { return (await p.deps.fs.readdir(join(p.stateDir, "runs"))).sort().reverse(); } catch { return []; }
}

async function headerOf(p: PropCtx, runId: string): Promise<PropHeader | null> {
  try {
    const first = (await p.deps.fs.readFile(join(runDirFor(p.stateDir, runId), "manifest.jsonl"))).toString("utf8").split("\n", 1)[0];
    return JSON.parse(first) as PropHeader;
  } catch { return null; }
}

/** The newest completed (non-canary) primary-host backfill run, for the header's source_backfill_run. */
async function sourceBackfillRun(p: PropCtx): Promise<string | null> {
  for (const n of await listRuns(p)) {
    if (!BF_RUN_RE.test(n)) continue;
    const cp = await readJsonOrNull<Checkpoint>(p.deps, join(runDirFor(p.stateDir, n), "checkpoint.json"));
    if (cp && cp.phase === "done" && !cp.canary) return n;
  }
  return null;
}

/** 10.7 step 7 happened for this target: an approved (non-hourly) run finished after its canary.ok. */
async function initialPropagationDone(p: PropCtx): Promise<boolean> {
  for (const n of await listRuns(p)) {
    if (!PROP_RUN_RE.test(n) || n.split("-")[1] !== p.target) continue;
    const h = await headerOf(p, n);
    if (!h || h.hourly) continue;
    const dir = runDirFor(p.stateDir, n);
    const cp = await readJsonOrNull<Checkpoint>(p.deps, join(dir, "checkpoint.json"));
    if (cp && cp.phase === "done" && !cp.canary && (await exists(p.deps.fs, join(dir, "canary.ok")))
      && !(await exists(p.deps.fs, join(dir, "rollback.done")))) return true;
  }
  return false;
}

async function newRunDir(p: PropCtx): Promise<{ runId: string; dir: string }> {
  const runId = `prop-${p.target}-${utcStamp(p.deps.clock())}`;
  const dir = runDirFor(p.stateDir, runId);
  if (await exists(p.deps.fs, dir)) throw new PropRefusal(`run id ${runId} already exists; retry in a second`);
  await ensurePrivateDir(p.deps.fs, join(p.stateDir, "runs"));
  await ensurePrivateDir(p.deps.fs, dir);
  return { runId, dir };
}

async function writeManifest(p: PropCtx, runId: string, dir: string, plan: PlanOut, hourly: boolean): Promise<{ sha: string; path: string }> {
  const header: PropHeader = {
    type: "header", run_id: runId, target: p.target, target_qdrant_version: p.record.qdrant_version,
    source_backfill_run: await sourceBackfillRun(p), created_at: p.deps.clock().toISOString(), tool_git_sha: await p.deps.gitSha(),
    hourly, allowlist: [...p.collections], counts: plan.counts,
  };
  const bytes = propManifestBytes(header, plan.lines);
  const path = join(dir, "manifest.jsonl");
  await writePrivateFile(p.deps.fs, path, bytes);
  await writePrivateFile(p.deps.fs, join(dir, "report.json"), JSON.stringify(reportOf(p.target, runId, plan.counts)) + "\n");
  return { sha: sha256Hex(bytes), path };
}

/** 6.11.5 step 3 report: counts per collection x polarity. No samples, no content. */
function reportOf(target: TargetName, runId: string, c: PropCounts): Record<string, unknown> {
  const by: Record<string, unknown> = {};
  for (const [col, cc] of Object.entries(c.by_collection)) {
    by[col] = { ...cc.labels, planned: cc.planned, skip_nonconforming: cc.skip_nonconforming, skip_target_explicit: cc.skip_target_explicit, not_needed: cc.not_needed };
  }
  return { target, run_id: runId, backlog: c.backlog, planned: c.planned, capped: c.capped, absent_local: c.absent_local, absent_target: c.absent_target, by_collection: by };
}

// ── Write (6.11.5 steps 4-6) ───────────────────────────────────────────────
const toEntry = (l: PropLine): ManifestEntry => ({
  store: "qdrant", collection: l.collection, id: l.id, action: "label", polarity: l.polarity,
  polarity_source: l.polarity_source as ManifestEntry["polarity_source"],
  before: { had_polarity: false, polarity: null, had_polarity_source: false, polarity_source: null },
});

interface WriteSpec { runId: string; marker: string; manifestSha: string; lines: PropLine[]; canary: boolean; hourly: boolean }

/**
 * Fresh primary-host re-read (its value must still equal the manifest's) and fresh target
 * re-read (the point must still exist with an empty polarity and a non-explicit source).
 * More than 1% changed refuses (6.4 via C-POL-14e); below that they are skipped. The target
 * re-read IS the snapshot (C-POL-14d). Then the core's batch loop: conditional filter,
 * verified count, checkpoint, audit per batch.
 */
async function freshWrite(p: PropCtx, tq: GuardedQdrant, w: WriteSpec): Promise<ExecResult & { drifted: number; vanished: number; snapshotSha: string; dir: string }> {
  const deps = p.deps;
  const entries = w.lines.map(toEntry);
  const localNow = await readBeforeImages(runCtx(p, p.local), entries);
  const targetNow = await readBeforeImages(runCtx(p, tq), entries);
  const keep: PropLine[] = []; const snap: SnapshotEntry[] = [];
  let drifted = 0; let vanished = 0;
  for (const l of w.lines) {
    const k = entryKey({ store: "qdrant", collection: l.collection, id: l.id });
    const src = localNow.get(k); const tgt = targetNow.get(k);
    if (!src || !tgt) { vanished++; continue; }
    const v = conformingValue({ polarity: src.polarity, polarity_source: src.had_polarity_source ? src.polarity_source : undefined });
    if (!v || v.polarity !== l.polarity || v.polarity_source !== l.polarity_source) { drifted++; continue; }
    if (!isEmpty(tgt.polarity) || tgt.polarity_source === "explicit") { drifted++; continue; }
    keep.push(l); snap.push(tgt);
  }
  if (w.lines.length > 0 && drifted / w.lines.length > DRIFT_REFUSE_SHARE) {
    throw new PropRefusal(`drift: ${drifted} of ${w.lines.length} entries changed state (> 1%); run a new --propagate --dry-run`);
  }
  const dir = markerDir(p.stateDir, w.marker);
  await ensurePrivateDir(deps.fs, dir);
  const sBytes = snapshotBytes(snap);
  const snapshotSha = sha256Hex(sBytes);
  await writePrivateFile(deps.fs, join(dir, "snapshot.jsonl"), sBytes);
  const meta: SnapshotMeta = { run_id: w.marker, manifest_sha256: w.manifestSha, snapshot_sha256: snapshotSha,
    created_at: deps.clock().toISOString(), manifest_run_id: w.runId, canary: w.canary };
  await writePrivateFile(deps.fs, join(dir, "snapshot.meta.json"), JSON.stringify({ ...meta, target: p.target }) + "\n");
  const batches = planBatches(keep.map(toEntry), p.opts.batchSize);
  deps.out(`polarity_propagate write target=${p.target} run_id=${w.marker} planned=${w.lines.length} drifted=${drifted} vanished=${vanished} batches=${batches.length} snapshot_sha256=${snapshotSha}`);
  const r = await executeBatches(runCtx(p, tq), {
    marker: w.marker, manifestRunId: w.runId, manifestSha: w.manifestSha, snapshotSha, canary: w.canary, batches, completed: 0,
    batchSize: p.opts.batchSize, checkpointPath: join(dir, "checkpoint.json"), resume: false, audit: PROP_AUDIT,
    startDetails: { run_id: w.marker, manifest_run_id: w.runId, manifest_sha256: w.manifestSha, snapshot_sha256: snapshotSha,
      canary: w.canary, hourly: w.hourly, planned: w.lines.length, drifted, vanished, batches: batches.length },
  });
  return { ...r, drifted, vanished, snapshotSha, dir };
}

/** Loads a started run and re-verifies both hashes (6.5, 6.8). */
async function loadPropRun(p: PropCtx, marker: string):
  Promise<{ cp: Checkpoint; lines: PropLine[]; snapshot: SnapshotEntry[]; dir: string; header: PropHeader }> {
  const fs = p.deps.fs;
  const dir = markerDir(p.stateDir, marker);
  let cp: Checkpoint; let meta: SnapshotMeta; let mBytes: Buffer; let sBytes: Buffer;
  try {
    cp = JSON.parse((await fs.readFile(join(dir, "checkpoint.json"))).toString("utf8")) as Checkpoint;
    meta = JSON.parse((await fs.readFile(join(dir, "snapshot.meta.json"))).toString("utf8")) as SnapshotMeta;
    sBytes = await fs.readFile(join(dir, "snapshot.jsonl"));
    mBytes = await fs.readFile(join(runDirFor(p.stateDir, cp.manifest_run_id), "manifest.jsonl"));
  } catch {
    throw new PropRefusal(`resume: checkpoint, snapshot or manifest missing for ${marker}`);
  }
  if (cp.run_id !== marker || meta.run_id !== marker) throw new PropRefusal("resume: run id mismatch");
  if (sha256Hex(mBytes) !== cp.manifest_sha256 || meta.manifest_sha256 !== cp.manifest_sha256) throw new PropRefusal("resume: manifest hash mismatch");
  if (sha256Hex(sBytes) !== cp.snapshot_sha256 || meta.snapshot_sha256 !== cp.snapshot_sha256) throw new PropRefusal("resume: snapshot hash mismatch");
  const m = parsePropManifest(mBytes);
  if (m.header.target !== p.target) throw new PropRefusal("resume: the run belongs to another target");
  return { cp, lines: m.lines, snapshot: parseSnapshot(sBytes), dir, header: m.header };
}

/** 6.8 for propagation: re-sent batches are harmless (conditional filters + marker count). */
async function resumeWrite(p: PropCtx, tq: GuardedQdrant, marker: string): Promise<ExecResult> {
  const run = await loadPropRun(p, marker);
  const byKey = new Map(run.lines.map((l) => [entryKey({ store: "qdrant", collection: l.collection, id: l.id }), l]));
  const keep = run.snapshot.map((s) => byKey.get(entryKey(s))).filter((l): l is PropLine => l !== undefined);
  const batches = planBatches(keep.map(toEntry), run.cp.batch_size);
  p.deps.out(`polarity_propagate resume target=${p.target} run_id=${marker} completed_batches=${run.cp.completed_batches} of ${batches.length}`);
  return executeBatches(runCtx(p, tq), {
    marker, manifestRunId: run.cp.manifest_run_id, manifestSha: run.cp.manifest_sha256, snapshotSha: run.cp.snapshot_sha256,
    canary: run.cp.canary, batches, completed: run.cp.completed_batches, batchSize: run.cp.batch_size,
    checkpointPath: join(run.dir, "checkpoint.json"), resume: true, audit: PROP_AUDIT,
    startDetails: { run_id: marker, manifest_run_id: run.cp.manifest_run_id, manifest_sha256: run.cp.manifest_sha256,
      snapshot_sha256: run.cp.snapshot_sha256, canary: run.cp.canary, hourly: run.header.hourly, planned: keep.length, batches: batches.length },
  });
}

function execOutcome(p: PropCtx, marker: string, r: ExecResult, snapshotPath?: string, snapshotSha?: string): RunResult {
  if (r.code !== EXIT.OK) {
    const reason = (r.reason ?? "write failed").replace(/use --resume \S+/, "re-run the same command to resume (6.8)");
    return refuseResult(p.deps, r.code, reason, { run_id: marker });
  }
  p.deps.out(`polarity_propagate done target=${p.target} run_id=${marker} written=${r.written} verified=${r.verified} skipped_marked=${r.skipped_marked}`);
  p.deps.out(`polarity_propagate_counts ${JSON.stringify(r.counts)}`);
  if (snapshotPath && snapshotSha) {
    p.deps.out(`polarity_propagate rollback: --propagate --target ${p.target} --rollback ${snapshotPath} --snapshot-sha256 ${snapshotSha}`);
  }
  return { code: EXIT.OK, run_id: marker };
}

// ── Approval and drift for propagation manifests (6.11.5 step 4, C-POL-14e) ─
async function checkPropApproval(p: PropCtx, req: { approval: string; manifest: string }):
  Promise<{ header: PropHeader; lines: PropLine[] }> {
  const fs = p.deps.fs;
  if (!SHA_RE.test(req.approval)) throw new PropRefusal("approval: not a sha256 hex string", EXIT.USAGE);
  let bytes: Buffer;
  try { bytes = await fs.readFile(req.manifest); } catch { throw new PropRefusal("manifest: unreadable"); }
  if (sha256Hex(bytes) !== req.approval) throw new PropRefusal("approval: does not equal the manifest sha256 (edited, truncated or another target's token)");
  let m: { header: PropHeader; lines: PropLine[] };
  try { m = parsePropManifest(bytes); } catch { throw new PropRefusal("manifest: not a propagation manifest"); }
  const h = m.header;
  if (h.target !== p.target) throw new PropRefusal(`approval: the manifest is for target ${h.target}, not ${p.target} (C-POL-14e)`);
  if (h.hourly) throw new PropRefusal("approval: an hourly manifest is not approvable; run --propagate --dry-run");
  let given: string; let expected: string;
  try {
    given = await fs.realpath(req.manifest);
    expected = await fs.realpath(join(runDirFor(p.stateDir, h.run_id), "manifest.jsonl"));
  } catch { throw new PropRefusal("manifest: not in this state dir's run directory"); }
  if (given !== expected) throw new PropRefusal("manifest: not in this state dir's run directory");
  const now = p.deps.clock().getTime();
  const created = Date.parse(h.created_at);
  if (!Number.isFinite(created) || now - created > MANIFEST_MAX_AGE_MS) throw new PropRefusal("manifest: older than 72 h");
  if (created - now > MANIFEST_CLOCK_SKEW_MS) throw new PropRefusal("manifest: created in the future");
  for (const n of await listRuns(p)) {
    if (!PROP_RUN_RE.test(n) || n === h.run_id || n.split("-")[1] !== p.target) continue;
    const o = await headerOf(p, n);
    if (o && !o.hourly && JSON.stringify(o.allowlist) === JSON.stringify(h.allowlist) && Date.parse(o.created_at) > created) {
      throw new PropRefusal("manifest: superseded by a newer manifest for this target and scope");
    }
  }
  if (h.tool_git_sha !== (await p.deps.gitSha())) throw new PropRefusal("drift: tool_git_sha differs from the current value");
  if (h.target_qdrant_version !== p.record.qdrant_version) throw new PropRefusal("drift: target_qdrant_version differs from the recorded P3 version");
  if (JSON.stringify(h.allowlist) !== JSON.stringify(p.collections)) throw new PropRefusal("drift: allowlist differs from --collections");
  return m;
}

// ── Rollback on the target (6.7, C-POL-14d) ────────────────────────────────
export interface PropRollbackCounts {
  target: TargetName; run_id: string; dry_run: boolean;
  restored: number; vanished: number; unchanged: number;
  /** Carry the marker but no longer hold the value this run wrote: untouched. */
  changed_since: number;
  /** Carry the marker but are not in the snapshot (cannot arise; handled for exactness). */
  marker_only: number;
  /** Outside the snapshot, carry the marker and are explicit: never touched (H5). */
  untouched_explicit: number;
  remaining_marked?: number;
  /** remaining_marked minus the points left by design (changed_since, untouched_explicit); > 0 refuses (M2). */
  incomplete?: number;
}

function chunk<T>(xs: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

/**
 * The filter of one restore request (H5): has_id + this run's marker, and never an
 * explicit polarity (markerFilter's explicit exclusion, as the backfill rollback does).
 * The one exception is a line this run itself wrote as explicit (the primary host's own
 * explicit label, copied): that is matched on exactly the value written, so an explicit
 * the target holds with any other value stays untouched.
 */
function restoreFilter(ids: PointId[], marker: string, wroteExplicit: PolarityT | null): QdrantFilter {
  if (wroteExplicit === null) return markerFilter(ids, marker, true);
  return {
    must: [{ has_id: ids }, { key: "polarity_backfill_run", match: { value: marker } },
      { key: "polarity_source", match: { value: "explicit" } }, { key: "polarity", match: { value: wroteExplicit } }],
  };
}

/**
 * The filter of a restore step after the polarity step (review R2-1): has_id + this
 * run's marker, the polarity no longer an enum label (it now holds the before-image's
 * empty value, and a user re-label fails it), and the source guard the step still
 * holds: `explicit` before the source step of an explicit line, never explicit otherwise.
 */
function restoreStepFilter(ids: PointId[], marker: string, sourceExplicit: boolean): QdrantFilter {
  const source = { key: "polarity_source", match: { value: "explicit" } };
  const notLabelled = { key: "polarity", match: { any: [...POLARITY_VALUES] } };
  return {
    must: [{ has_id: ids }, { key: "polarity_backfill_run", match: { value: marker } }, ...(sourceExplicit ? [source] : [])],
    must_not: sourceExplicit ? [notLabelled] : [source, notLabelled],
  };
}

/**
 * Restores one before-image group, in three steps: polarity, then polarity_source, then
 * the marker (last, so a point still carrying it is found again). Each step's filter
 * matches the state the step before it left (R2-1): reusing the first filter for every
 * step stopped matching once polarity or source changed, so the marker was left behind.
 */
async function restoreGroup(tq: GuardedQdrant, c: string, ids: PointId[], img: SnapshotEntry, marker: string,
  wroteExplicit: PolarityT | null): Promise<void> {
  const write = (keys: Array<"polarity" | "polarity_source" | "polarity_backfill_run">, value: Record<string, unknown> | null, f: QdrantFilter) =>
    (value ? tq.setPayload(c, value, f) : tq.deletePayload(c, keys, f));
  for (const ch of chunk(ids, PROBE_CHUNK)) {
    const first = restoreFilter(ch, marker, wroteExplicit);
    if (!img.had_polarity && !img.had_polarity_source && !img.had_polarity_backfill_run) {
      await tq.deletePayload(c, ["polarity", "polarity_source", "polarity_backfill_run"], first);
      continue;
    }
    await write(["polarity"], img.had_polarity ? { polarity: img.polarity } : null, first);
    await write(["polarity_source"], img.had_polarity_source ? { polarity_source: img.polarity_source } : null,
      restoreStepFilter(ch, marker, wroteExplicit !== null));
    await write(["polarity_backfill_run"], img.had_polarity_backfill_run ? { polarity_backfill_run: img.polarity_backfill_run } : null,
      restoreStepFilter(ch, marker, false));
  }
}

async function propRollback(p: PropCtx, req: { snapshot: string; snapshotSha: string; dryRun: boolean }): Promise<RunResult> {
  const fs = p.deps.fs;
  if (!SHA_RE.test(req.snapshotSha)) throw new PropRefusal("--snapshot-sha256 takes 64 lowercase hex", EXIT.USAGE);
  let real: string; let runsReal: string;
  try { real = await fs.realpath(req.snapshot); runsReal = await fs.realpath(join(p.stateDir, "runs")); }
  catch { throw new PropRefusal("rollback: snapshot missing"); }
  if (!real.startsWith(runsReal + "/") || !real.endsWith("/snapshot.jsonl")) {
    throw new PropRefusal("rollback: the snapshot must be a runs/…/snapshot.jsonl in this state dir");
  }
  const dir = real.slice(0, -"/snapshot.jsonl".length);
  const bytes = await fs.readFile(real);
  if (sha256Hex(bytes) !== req.snapshotSha) throw new PropRefusal("rollback: snapshot sha256 mismatch");
  const meta = await readJsonOrNull<SnapshotMeta & { target?: string }>(p.deps, join(dir, "snapshot.meta.json"));
  if (!meta || meta.snapshot_sha256 !== req.snapshotSha || !PROP_MARKER_RE.test(meta.run_id) || meta.target !== p.target
    || meta.run_id.split("-")[1] !== p.target || markerDir(p.stateDir, meta.run_id) !== dir) {
    throw new PropRefusal("rollback: snapshot.meta.json missing, or not a propagation snapshot for this target");
  }
  const marker = meta.run_id;
  let mBytes: Buffer;
  try { mBytes = await fs.readFile(join(runDirFor(p.stateDir, meta.manifest_run_id), "manifest.jsonl")); }
  catch { throw new PropRefusal("rollback: the run's manifest is missing"); }
  if (sha256Hex(mBytes) !== meta.manifest_sha256) throw new PropRefusal("rollback: manifest hash mismatch");
  const written = new Map(parsePropManifest(mBytes).lines.map((l) => [entryKey({ store: "qdrant", collection: l.collection, id: l.id }), l]));
  const snap = parseSnapshot(bytes);
  const counts: PropRollbackCounts = { target: p.target, run_id: marker, dry_run: req.dryRun, restored: 0, vanished: 0, unchanged: 0, changed_since: 0, marker_only: 0, untouched_explicit: 0 };
  const covered = new Set(snap.map(entryKey));
  await withTarget(p, async (tq) => {
    const byCol = new Map<string, SnapshotEntry[]>();
    for (const e of snap) {
      if (e.store !== "qdrant" || !p.collections.includes(e.collection)) throw new PropRefusal(`rollback: snapshot names a collection outside the propagate allowlist`);
      const l = byCol.get(e.collection) ?? []; l.push(e); byCol.set(e.collection, l);
    }
    // Phase 1: snapshot entries still carrying the marker AND still holding the value this run wrote.
    for (const [c, list] of byCol) {
      const current = new Map<string, Record<string, unknown>>();
      const existing = new Set<string>();
      for (const ch of chunk(list.map((e) => e.id), PROBE_CHUNK)) {
        const marked = await tq.scrollPage(c, { filter: markerFilter(ch, marker), payload: ["polarity", "polarity_source"], limit: ch.length });
        for (const pt of marked.points) current.set(String(pt.id), pt.payload);
        const present = await tq.scrollPage(c, { filter: { must: [{ has_id: ch }] }, payload: [], limit: ch.length });
        for (const pt of present.points) existing.add(String(pt.id));
      }
      const groups = new Map<string, { img: SnapshotEntry; ids: PointId[]; wroteExplicit: PolarityT | null }>();
      for (const e of list) {
        const cur = current.get(String(e.id));
        if (!cur) { if (existing.has(String(e.id))) counts.unchanged++; else counts.vanished++; continue; }
        const w = written.get(entryKey(e));
        // Changed since the write (an explicit the run did not write included): left untouched.
        if (!w || cur.polarity !== w.polarity || cur.polarity_source !== w.polarity_source) { counts.changed_since++; continue; }
        counts.restored++;
        const wroteExplicit = w.polarity_source === "explicit" ? w.polarity : null;
        const sig = JSON.stringify([e.had_polarity, e.polarity, e.had_polarity_source, e.polarity_source, e.had_polarity_backfill_run, e.polarity_backfill_run, wroteExplicit]);
        const g = groups.get(sig) ?? { img: e, ids: [], wroteExplicit };
        g.ids.push(e.id);
        groups.set(sig, g);
      }
      if (!req.dryRun) for (const g of groups.values()) await restoreGroup(tq, c, g.ids, g.img, marker, g.wroteExplicit);
    }
    // Phase 2: marker-carrying points outside the snapshot lose all three keys, unless
    // they are explicit (H5: never touched, counted, and excluded by the filter too).
    for (const c of p.collections) {
      const all = await scrollAll(tq, c, { must: [{ key: "polarity_backfill_run", match: { value: marker } }] }, ["polarity_source"]);
      if (all === null) continue;
      const outside = all.filter((pt) => !covered.has(entryKey({ store: "qdrant", collection: c, id: pt.id })));
      const extra = outside.filter((pt) => pt.payload.polarity_source !== "explicit").map((pt) => pt.id);
      counts.untouched_explicit += outside.length - extra.length;
      counts.marker_only += extra.length;
      if (!req.dryRun) for (const ch of chunk(extra, PROBE_CHUNK)) await tq.deletePayload(c, ["polarity", "polarity_source", "polarity_backfill_run"], markerFilter(ch, marker, true));
    }
    if (!req.dryRun) {
      let remaining = 0;
      for (const c of p.collections) {
        try { remaining += await tq.count(c, { must: [{ key: "polarity_backfill_run", match: { value: marker } }] }); }
        catch (err) { if (!(err instanceof QdrantRequestError && err.status === 404)) throw err; }
      }
      counts.remaining_marked = remaining;
      counts.incomplete = Math.max(0, remaining - counts.changed_since - counts.untouched_explicit);
    }
  });
  if (!req.dryRun) {
    // M2: a partial rollback is not done: no rollback.done, a non-zero exit. The audit
    // still records the writes this attempt made.
    if ((counts.incomplete ?? 0) > 0) {
      if ((await p.deps.appendAudit("polarity_propagate_rollback", { ...counts })) === null) p.deps.err("[polarity-propagate] audit: rollback event not written");
      p.deps.out(`polarity_propagate_rollback ${JSON.stringify(counts)}`);
      throw new PropRefusal(`refused: rollback incomplete ${counts.incomplete}`);
    }
    await writePrivateFile(fs, join(dir, "rollback.done"), JSON.stringify({ ...counts, snapshot_sha256: req.snapshotSha, finished_at: p.deps.clock().toISOString() }) + "\n");
    if ((await p.deps.appendAudit("polarity_propagate_rollback", { ...counts })) === null) p.deps.err("[polarity-propagate] audit: rollback event not written");
  }
  p.deps.out(`polarity_propagate_rollback ${JSON.stringify(counts)}`);
  return { code: EXIT.OK, run_id: marker };
}

// ── Verify (6.11.5 step 8) ─────────────────────────────────────────────────
export interface PropVerifyCounts {
  target: TargetName; run_id: string;
  marked: Record<string, number | "absent">;
  total_marked: number;
  /** Among ids both hosts hold with a conforming primary-host polarity: target is_empty(polarity), explicit excluded. Must be 0. */
  target_empty_among_shared: number | null;
}

async function propVerify(p: PropCtx, marker: string): Promise<RunResult> {
  if (!PROP_MARKER_RE.test(marker) || marker.split("-")[1] !== p.target) {
    throw new PropRefusal(`--verify takes a prop-${p.target}-<ts> or prop-${p.target}-<ts>-canary run id`, EXIT.USAGE);
  }
  const canary = marker.endsWith("-canary");
  const counts: PropVerifyCounts = { target: p.target, run_id: marker, marked: {}, total_marked: 0, target_empty_among_shared: canary ? null : 0 };
  await withTarget(p, async (tq) => {
    for (const c of p.collections) {
      try {
        const n = await tq.count(c, { must: [{ key: "polarity_backfill_run", match: { value: marker } }] });
        counts.marked[c] = n; counts.total_marked += n;
      } catch (err) {
        if (!(err instanceof QdrantRequestError && err.status === 404)) throw err;
        counts.marked[c] = "absent";
        continue;
      }
      if (canary) continue;
      const src = await scrollAll(p.local, c, SOURCE_FILTER, ["polarity", "polarity_source"]);
      if (src === null) continue;
      const ids = src.filter((pt) => conformingValue(pt.payload) !== null).map((pt) => pt.id);
      for (const ch of chunk(ids, PROBE_CHUNK)) {
        counts.target_empty_among_shared! += await tq.count(c, {
          must: [{ has_id: ch }, { is_empty: { key: "polarity" } }], must_not: [{ key: "polarity_source", match: { value: "explicit" } }],
        });
      }
    }
  });
  p.deps.out(`polarity_propagate_verify ${JSON.stringify(counts)}`);
  const dir = markerDir(p.stateDir, marker);
  if (await exists(p.deps.fs, dir)) await writePrivateFile(p.deps.fs, join(dir, "verify.json"), JSON.stringify(counts) + "\n");
  if (canary) {
    const cp = await readJsonOrNull<Checkpoint>(p.deps, join(dir, "checkpoint.json"));
    const rb = await readJsonOrNull<{ run_id?: string }>(p.deps, join(dir, "rollback.done"));
    if (!cp || cp.phase !== "done") throw new PropRefusal("canary: the canary write has not finished");
    if (!rb || rb.run_id !== marker) throw new PropRefusal("canary: no recorded rollback of the canary");
    if (counts.total_marked !== 0) throw new PropRefusal(`canary: ${counts.total_marked} target points still carry the canary marker`);
    await writePrivateFile(p.deps.fs, join(runDirFor(p.stateDir, cp.manifest_run_id), "canary.ok"),
      JSON.stringify({ run_id: marker, manifest_sha256: cp.manifest_sha256, verified_at: p.deps.clock().toISOString(), target: p.target, counts }) + "\n");
    p.deps.out(`polarity_propagate_verify canary.ok target=${p.target} run_id=${marker}`);
  } else if (counts.target_empty_among_shared !== 0) {
    throw new PropRefusal(`verify: ${counts.target_empty_among_shared} shared ids still lack polarity on ${p.target} (6.11.5 step 8)`);
  }
  return { code: EXIT.OK, run_id: marker };
}

// ── Entry point: --propagate --target <t> [...] ────────────────────────────
/**
 * Dry run: plan (uncapped: the initial propagation is an explicitly approved run), write
 * the content-free manifest and report; zero target writes; no audit.
 * Write (--approve [--canary]): token, target binding and drift checks BEFORE any ssh;
 * canary on memories_hot first; full run only after canary.ok. A checkpointed run that
 * stopped (transport error, window) resumes when the same command is run again (6.8).
 */
export async function runPropagate(deps: BackfillDeps, io: PropagateIo, opts: BackfillOptions, req: PropagateRequest): Promise<RunResult> {
  const pf = await propPreflight(deps, io, opts, req.target);
  if (!pf.ok) return pf.result;
  const p = pf.p;
  try {
    switch (req.op.kind) {
      case "dry_run": return await propDryRun(p);
      case "write": return await propWrite(p, req.op);
      case "rollback": return await propRollback(p, req.op);
      case "verify": return await propVerify(p, req.op.runId);
    }
  } catch (err) {
    const code = err instanceof PropRefusal ? err.code : EXIT.REFUSED;
    return refuseResult(deps, code, reasonOf(err));
  } finally {
    await p.lock.release();
  }
}

async function propDryRun(p: PropCtx): Promise<RunResult> {
  const plan = await withTarget(p, (tq) => planTarget(p, tq));
  const { runId, dir } = await newRunDir(p);
  const m = await writeManifest(p, runId, dir, plan, false);
  p.deps.out(`polarity_propagate_dry_run target=${p.target} run_id=${runId} token=${m.sha} manifest=${m.path}`);
  p.deps.out(`polarity_propagate_report ${JSON.stringify(reportOf(p.target, runId, plan.counts))}`);
  return { code: EXIT.OK, run_id: runId, token: m.sha, manifest: m.path };
}

async function propWrite(p: PropCtx, op: { approval: string; manifest: string; canary: boolean }): Promise<RunResult> {
  const { header, lines } = await checkPropApproval(p, op);
  const marker = op.canary ? `${header.run_id}-canary` : header.run_id;
  const dir = markerDir(p.stateDir, marker);
  if (await exists(p.deps.fs, join(dir, "rollback.done"))) throw new PropRefusal(`${marker} was rolled back; run a new --propagate --dry-run`);
  const cp = await readJsonOrNull<Checkpoint>(p.deps, join(dir, "checkpoint.json"));
  if (cp && cp.phase === "done") throw new PropRefusal(`${marker} is already written; use --verify ${marker}`);
  if (!op.canary) {
    const ok = await readJsonOrNull<{ manifest_sha256?: string }>(p.deps, join(runDirFor(p.stateDir, header.run_id), "canary.ok"));
    if (!ok || ok.manifest_sha256 !== op.approval) throw new PropRefusal("canary: no canary.ok for this manifest (canary write, rollback and verify on the target first)");
  }
  const planned = op.canary ? lines.filter((l) => l.collection === CANARY_COLLECTION) : lines;
  return withTarget(p, async (tq) => {
    if (cp) return execOutcome(p, marker, await resumeWrite(p, tq, marker));
    const r = await freshWrite(p, tq, { runId: header.run_id, marker, manifestSha: op.approval, lines: planned, canary: op.canary, hourly: false });
    return execOutcome(p, marker, r, join(r.dir, "snapshot.jsonl"), r.snapshotSha);
  });
}

// ── The N-1 seam: hourly propagation under the standing sweep approval ─────
/**
 * Implements BackfillDeps.propagate for the sweep (6.10). `sweepOpts` are the sweep's
 * options: the standing approval is checked against THEIR config hash, and propagation
 * covers their collections minus short_term_memory and PG.
 */
export function createPropagateSeam(deps: BackfillDeps, io: PropagateIo, sweepOpts: BackfillOptions): PropagateSeam {
  const opts: BackfillOptions = { ...sweepOpts, collections: sweepOpts.collections.filter((c) => PROPAGATE_ALLOWLIST.includes(c)) };
  const fail = (t: TargetName, r: RunResult): never => { throw new Error(`polarity propagate ${t}: ${r.reason ?? "refused"}`); };
  return {
    async plan(target): Promise<PropagatePlan> {
      const pf = await propPreflight(deps, io, opts, target);
      if (!pf.ok) return fail(target, pf.result);
      const p = pf.p;
      try {
        const plan = await withTarget(p, (tq) => planTarget(p, tq));
        const capped = capHourly(plan);
        return capped === null ? { refused: { backlog: plan.counts.backlog } } : { planned: capped.counts.planned };
      } catch (err) {
        return fail(target, { code: EXIT.REFUSED, reason: reasonOf(err) });
      } finally {
        await p.lock.release();
      }
    },
    async run(target): Promise<PropagateRunResult> {
      const pf = await propPreflight(deps, io, opts, target);
      if (!pf.ok) return fail(target, pf.result);
      const p = pf.p;
      try {
        return await runHourly(p, sweepOpts);
      } catch (err) {
        return fail(target, { code: EXIT.REFUSED, reason: reasonOf(err) });
      } finally {
        await p.lock.release();
      }
    },
  };
}

async function runHourly(p: PropCtx, sweepOpts: BackfillOptions): Promise<PropagateRunResult> {
  const a = await readJsonOrNull<SweepApproval>(p.deps, join(p.stateDir, SWEEP_APPROVAL_FILE));
  if (!a || a.config_sha256 !== (await currentSweepConfigSha(p.deps, sweepOpts))) throw new PropRefusal("hourly propagation: no standing sweep approval for the current config (6.10)");
  if (!(await initialPropagationDone(p))) throw new PropRefusal(`hourly propagation: no completed, canaried initial propagation for ${p.target} (10.7 step 7)`);
  const pending = await pendingHourly(p);
  if (pending) {
    const r = await withTarget(p, (tq) => resumeWrite(p, tq, pending));
    if (r.code !== EXIT.OK) throw new PropRefusal(r.reason ?? "resume failed");
    p.deps.out(`polarity_propagate hourly target=${p.target} resumed run_id=${pending} written=${r.written}`);
    return { run_id: pending, written: r.verified };
  }
  return withTarget(p, async (tq) => {
    const plan = await planTarget(p, tq);
    const capped = capHourly(plan);
    if (capped === null) {
      const d = { backlog: plan.counts.backlog };
      if ((await p.deps.appendAudit("polarity_propagate_refused", { target: p.target, ...d })) === null) p.deps.err("[polarity-propagate] audit: polarity_propagate_refused not written");
      p.deps.out(`polarity_propagate hourly target=${p.target} refused ${JSON.stringify(d)}`);
      return { refused: d };
    }
    if (capped.lines.length === 0) {
      p.deps.out(`polarity_propagate hourly target=${p.target} planned=0`);
      return { written: 0 };
    }
    const { runId, dir } = await newRunDir(p);
    const m = await writeManifest(p, runId, dir, capped, true);
    const r = await freshWrite(p, tq, { runId, marker: runId, manifestSha: m.sha, lines: capped.lines, canary: false, hourly: true });
    if (r.code !== EXIT.OK) throw new PropRefusal(`${(r.reason ?? "write failed").replace(/use --resume \S+/, "the next hourly run resumes it (6.8)")}`);
    p.deps.out(`polarity_propagate hourly target=${p.target} run_id=${runId} backlog=${plan.counts.backlog} planned=${capped.lines.length} ` +
      `written=${r.verified} drifted=${r.drifted} vanished=${r.vanished}`);
    return { run_id: runId, written: r.verified };
  });
}

/** A checkpointed, not finished, not rolled back hourly run for this target (the newest), to resume (6.8). */
async function pendingHourly(p: PropCtx): Promise<string | null> {
  for (const n of await listRuns(p)) {
    if (!PROP_RUN_RE.test(n) || n.split("-")[1] !== p.target) continue;
    const h = await headerOf(p, n);
    if (!h || !h.hourly) continue;
    const dir = runDirFor(p.stateDir, n);
    const cp = await readJsonOrNull<Checkpoint>(p.deps, join(dir, "checkpoint.json"));
    if (cp && cp.phase !== "done" && !(await exists(p.deps.fs, join(dir, "rollback.done")))) return n;
  }
  return null;
}
