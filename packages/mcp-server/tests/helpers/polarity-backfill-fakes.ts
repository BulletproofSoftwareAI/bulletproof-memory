// Hermetic fakes for the polarity backfill / sweep tests (spec rev 3.6, section 6; 9.1).
//
// FakeQdrant evaluates the filter shapes the tool sends (has_id, is_empty, key/match
// value|any, must / must_not) the way Qdrant does: is_empty matches a missing key, null
// or []. So a test proves the filters are ENFORCED, not just well formed.
// FakeColdStore mirrors the T9 SQL of src/postgres-cold.ts row by row.
// makeDeps wires both into BackfillDeps with temp dirs for home, state and the vault.

import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { regexPolarity, type PolarityResult, type PolarityChainResult, POLARITY_MODEL_MANIFEST_DIGEST, POLARITY_MODEL_LAYER_DIGEST } from "../../src/polarity.js";
import { nodeBackfillFs, countNeedleLines, type PointId, type QdrantTransport } from "../../src/polarity-backfill-io.js";
import type { BackfillDeps, BackfillOptions, ColdPolarityStore } from "../../src/polarity-backfill.js";
import type { ColdPolarityScanRow, ColdLabelRow, ColdRestoreEntry, ColdRunRow, ColdSnapshotRow, ColdPolarityCounts } from "../../src/postgres-cold.js";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

// ── Qdrant ─────────────────────────────────────────────────────────────────
export interface QCall { method: string; path: string; collection: string; op: string; body: any }
type Cond = Record<string, any>;

function isEmptyVal(v: unknown): boolean {
  return v === undefined || v === null || (Array.isArray(v) && v.length === 0);
}
function matchCond(pt: { id: PointId; payload: Record<string, unknown> }, c: Cond): boolean {
  if (Array.isArray(c.has_id)) return c.has_id.map(String).includes(String(pt.id));
  if (c.is_empty) return isEmptyVal(pt.payload[c.is_empty.key]);
  if (typeof c.key === "string" && c.match) {
    const v = pt.payload[c.key];
    if ("value" in c.match) return v === c.match.value;
    if (Array.isArray(c.match.any)) return c.match.any.includes(v as never);
  }
  throw new Error(`fake qdrant: unsupported condition ${JSON.stringify(c)}`);
}
export function matchFilter(pt: { id: PointId; payload: Record<string, unknown> }, f: any): boolean {
  if (!f) return true;
  const must: Cond[] = f.must ?? [];
  const mustNot: Cond[] = f.must_not ?? [];
  return must.every((c) => matchCond(pt, c)) && !mustNot.some((c) => matchCond(pt, c));
}

export class FakeQdrant {
  readonly cols = new Map<string, Map<string, { id: PointId; payload: Record<string, unknown> }>>();
  readonly calls: QCall[] = [];
  /** Runs before each request is applied; may mutate the store or throw. */
  before: ((call: QCall) => void | Promise<void>) | null = null;
  /** Runs after a request was applied; may throw (simulates a crash after the write landed). */
  after: ((call: QCall) => void | Promise<void>) | null = null;

  add(collection: string, id: PointId, payload: Record<string, unknown>): this {
    const m = this.cols.get(collection) ?? new Map();
    m.set(String(id), { id, payload: { ...payload } });
    this.cols.set(collection, m);
    return this;
  }
  ensure(collection: string): this { if (!this.cols.has(collection)) this.cols.set(collection, new Map()); return this; }
  get(collection: string, id: PointId): Record<string, unknown> | undefined { return this.cols.get(collection)?.get(String(id))?.payload; }
  remove(collection: string, id: PointId): void { this.cols.get(collection)?.delete(String(id)); }
  snapshot(): Record<string, Record<string, Record<string, unknown>>> {
    const out: Record<string, Record<string, Record<string, unknown>>> = {};
    for (const [c, m] of this.cols) {
      out[c] = {};
      for (const [k, v] of m) out[c][k] = JSON.parse(JSON.stringify(v.payload));
    }
    return out;
  }
  writes(): QCall[] { return this.calls.filter((c) => c.op === "payload" || c.op === "payload/delete"); }

  transport: QdrantTransport = async (method, path, body) => {
    const m = /^\/collections\/([^/]+)\/points\/(scroll|count|payload\/delete|payload)(\?wait=true)?$/.exec(path);
    if (!m || method !== "POST") throw new Error(`fake qdrant: unexpected ${method} ${path}`);
    const call: QCall = { method, path, collection: decodeURIComponent(m[1]), op: m[2], body: JSON.parse(JSON.stringify(body)) };
    this.calls.push(call);
    if (this.before) await this.before(call);
    const col = this.cols.get(call.collection);
    if (!col) return { status: 404, json: { status: { error: "Not found" } } };
    const pts = [...col.values()].sort((a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
    let json: unknown;
    if (call.op === "scroll") {
      const matched = pts.filter((p) => matchFilter(p, call.body.filter));
      const start = call.body.offset === undefined ? 0 : Math.max(0, matched.findIndex((p) => String(p.id) === String(call.body.offset)));
      const page = matched.slice(start, start + call.body.limit);
      const next = matched[start + call.body.limit];
      const keys: string[] | true = Array.isArray(call.body.with_payload) ? call.body.with_payload : true;
      json = {
        result: {
          points: page.map((p) => ({
            id: p.id,
            payload: keys === true ? { ...p.payload } : Object.fromEntries(keys.filter((k) => k in p.payload).map((k) => [k, p.payload[k]])),
          })),
          next_page_offset: next ? next.id : null,
        },
      };
    } else if (call.op === "count") {
      json = { result: { count: pts.filter((p) => matchFilter(p, call.body.filter)).length } };
    } else if (call.op === "payload") {
      for (const p of pts) if (matchFilter(p, call.body.filter)) Object.assign(p.payload, JSON.parse(JSON.stringify(call.body.payload)));
      json = { result: { status: "completed" } };
    } else {
      for (const p of pts) if (matchFilter(p, call.body.filter)) for (const k of call.body.keys) delete p.payload[k];
      json = { result: { status: "completed" } };
    }
    if (this.after) await this.after(call);
    return { status: 200, json };
  };
}

// ── Postgres COLD (mirrors COLD_POLARITY_SQL) ──────────────────────────────
interface ColdRow { content: string | null; payload: Record<string, unknown> | null }
const text = (v: unknown): string | null => (v === undefined || v === null ? null : typeof v === "string" ? v : JSON.stringify(v));

export class FakeColdStore implements ColdPolarityStore {
  readonly rows = new Map<string, ColdRow>();
  readonly calls: Array<{ fn: string; args: unknown[] }> = [];
  before: ((fn: string) => void | Promise<void>) | null = null;

  add(id: string, content: string | null, payload: Record<string, unknown> | null): this {
    this.rows.set(id, { content, payload: payload === null ? null : { ...payload } });
    return this;
  }
  snapshot(): Record<string, Record<string, unknown> | null> {
    return Object.fromEntries([...this.rows].map(([k, v]) => [k, v.payload === null ? null : JSON.parse(JSON.stringify(v.payload))]));
  }
  writeCalls(): Array<{ fn: string; args: unknown[] }> {
    return this.calls.filter((c) => /^(label|stamp|restore)/.test(c.fn));
  }
  private ids(): string[] { return [...this.rows.keys()].sort(); }
  private async rec(fn: string, args: unknown[]): Promise<void> {
    this.calls.push({ fn, args: JSON.parse(JSON.stringify(args)) });
    if (this.before) await this.before(fn);
  }

  scanColdPolarity = async (after: string | null, limit: number): Promise<ColdPolarityScanRow[]> => {
    await this.rec("scanColdPolarity", [after, limit]);
    return this.ids().filter((id) => after === null || id > after).slice(0, limit).map((id) => {
      const r = this.rows.get(id)!;
      return {
        qdrant_id: id, content: r.content, payload_null: r.payload === null,
        polarity: text(r.payload?.polarity), polarity_source: text(r.payload?.polarity_source),
        polarity_backfill_run: text(r.payload?.polarity_backfill_run), sensitivity: text(r.payload?.sensitivity),
      };
    });
  };
  labelColdPolarityBatch = async (runId: string, rows: ColdLabelRow[]): Promise<number[]> => {
    await this.rec("labelColdPolarityBatch", [runId, rows]);
    return rows.map((x) => {
      const r = this.rows.get(x.qdrant_id);
      if (!r || r.payload === null || (text(r.payload.polarity) ?? "") !== "" || (text(r.payload.polarity_source) ?? "") === "explicit") return 0;
      Object.assign(r.payload, { polarity: x.polarity, polarity_source: x.polarity_source, polarity_backfill_run: runId });
      return 1;
    });
  };
  stampColdLegacyBatch = async (runId: string, ids: string[]): Promise<number[]> => {
    await this.rec("stampColdLegacyBatch", [runId, ids]);
    return ids.map((id) => {
      const r = this.rows.get(id);
      if (!r || r.payload === null || (text(r.payload.polarity) ?? "") === "" || (text(r.payload.polarity_source) ?? "") !== "") return 0;
      Object.assign(r.payload, { polarity_source: "legacy", polarity_backfill_run: runId });
      return 1;
    });
  };
  restoreColdPolarityBatch = async (runId: string, entries: ColdRestoreEntry[]): Promise<number[]> => {
    await this.rec("restoreColdPolarityBatch", [runId, entries]);
    return entries.map((e) => {
      const r = this.rows.get(e.qdrant_id);
      if (!r || r.payload === null || text(r.payload.polarity_backfill_run) !== runId) return 0;
      const src = text(r.payload.polarity_source);
      if (e.kind === "snapshot") {
        if ((src ?? "") === "explicit") return 0;
        delete r.payload.polarity; delete r.payload.polarity_source; delete r.payload.polarity_backfill_run;
        if (e.had_polarity) r.payload.polarity = e.polarity ?? null;
        if (e.had_polarity_source) r.payload.polarity_source = e.polarity_source ?? null;
        if (e.had_polarity_backfill_run) r.payload.polarity_backfill_run = e.polarity_backfill_run ?? null;
        return 1;
      }
      if (src === "legacy") { delete r.payload.polarity_source; delete r.payload.polarity_backfill_run; return 1; }
      if (src !== null && src.startsWith("backfill_")) {
        delete r.payload.polarity; delete r.payload.polarity_source; delete r.payload.polarity_backfill_run; return 1;
      }
      return 0;
    });
  };
  scanColdByRun = async (runId: string, after: string | null = null, limit = 500): Promise<ColdRunRow[]> => {
    await this.rec("scanColdByRun", [runId, after, limit]);
    return this.ids().filter((id) => (after === null || id > after) && text(this.rows.get(id)!.payload?.polarity_backfill_run) === runId)
      .slice(0, limit).map((id) => {
        const p = this.rows.get(id)!.payload!;
        return { qdrant_id: id, polarity: text(p.polarity), polarity_source: text(p.polarity_source), polarity_backfill_run: runId };
      });
  };
  snapshotColdPolarity = async (ids: string[]): Promise<ColdSnapshotRow[]> => {
    await this.rec("snapshotColdPolarity", [ids]);
    return ids.filter((id) => this.rows.has(id)).sort().map((id) => {
      const p = this.rows.get(id)!.payload;
      const has = (k: string) => p !== null && Object.prototype.hasOwnProperty.call(p, k);
      return {
        qdrant_id: id,
        had_polarity: has("polarity"), polarity: has("polarity") ? p!.polarity : null,
        had_polarity_source: has("polarity_source"), polarity_source: has("polarity_source") ? p!.polarity_source : null,
        had_polarity_backfill_run: has("polarity_backfill_run"), polarity_backfill_run: has("polarity_backfill_run") ? p!.polarity_backfill_run : null,
      };
    });
  };
  countColdPolarity = async (runId: string): Promise<ColdPolarityCounts> => {
    await this.rec("countColdPolarity", [runId]);
    let empty = 0; let nul = 0; let marked = 0;
    for (const r of this.rows.values()) {
      if (r.payload === null) { nul++; continue; }
      if ((text(r.payload.polarity) ?? "") === "") empty++;
      if (text(r.payload.polarity_backfill_run) === runId) marked++;
    }
    return { empty_polarity: empty, null_payload: nul, marked };
  };
}

// ── Deps ───────────────────────────────────────────────────────────────────
export interface Harness {
  deps: BackfillDeps;
  opts: BackfillOptions;
  q: FakeQdrant;
  pg: FakeColdStore;
  tmp: string;
  home: string;
  stateDir: string;
  reportDir: string;
  out: string[];
  err: string[];
  audit: Array<{ action: string; details: Record<string, unknown> }>;
  classifyCalls: string[];
  chainCalls: { n: number };
  now: { d: Date };
  gateLog(gate: "subagent" | "completion"): string;
  /** Returns everything the tool printed, audited or wrote into the state dir, as one string. */
  allOutputs(): string;
}

export const GOOD_CHAIN: PolarityChainResult = {
  ok: true, variant: "list", manifest_digest: POLARITY_MODEL_MANIFEST_DIGEST, layer_digest: POLARITY_MODEL_LAYER_DIGEST,
};

/** The fake model: the regex label reported as an Ollama answer, unless `labels` overrides the text. */
export function fakeClassifier(labels: Map<string, Partial<PolarityResult>> = new Map(), calls: string[] = []) {
  return async (content: string): Promise<PolarityResult> => {
    calls.push(content);
    const o = labels.get(content);
    return { polarity: regexPolarity(content), polarity_source: "ollama", latency_ms: 1, ...(o ?? {}) } as PolarityResult;
  };
}

export function makeHarness(over: Partial<BackfillDeps> = {}, optsOver: Partial<BackfillOptions> = {}): Harness {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "polarity-bf-")));
  const home = join(tmp, "home");
  const verdicts = join(tmp, "gate-logs");
  mkdirSync(verdicts, { recursive: true });
  mkdirSync(join(home, ".claude"), { recursive: true }); // the state-dir refusal tests need a real ~/.claude
  writeFileSync(join(verdicts, "subagent_gate.log"), "2026-10-10 Verdict=PASS ok\n2026-10-10 Verdict=ERROR — timeout\n");
  writeFileSync(join(verdicts, "completion_gate.log"), "2026-10-10 Verdict=ERROR — Ollama down\n2026-10-10 Verdict=PASS\n");
  const reportDir = join(tmp, "reports");
  mkdirSync(reportDir, { recursive: true });
  const stateDir = join(tmp, "state");
  const q = new FakeQdrant();
  for (const c of ["claude_memories", "memories_warm", "memories_hot", "memories_cold", "short_term_memory"]) q.ensure(c);
  const pg = new FakeColdStore();
  const out: string[] = []; const err: string[] = [];
  const audit: Array<{ action: string; details: Record<string, unknown> }> = [];
  const classifyCalls: string[] = [];
  const chainCalls = { n: 0 };
  const now = { d: new Date(2026, 9, 11, 12, 0, 0) };
  const deps: BackfillDeps = {
    qdrant: q.transport,
    pg,
    classify: fakeClassifier(new Map(), classifyCalls),
    appendAudit: async (action, details) => { audit.push({ action, details: JSON.parse(JSON.stringify(details)) }); return `a${audit.length}`; },
    clock: () => new Date(now.d.getTime()),
    fs: nodeBackfillFs,
    redactor: async (t) => t.replace(/SECRET[A-Za-z0-9_-]*/g, "[REDACTED]"),
    modelChain: async () => { chainCalls.n++; return GOOD_CHAIN; },
    gateCounter: (_g, path, needle) => countNeedleLines(nodeBackfillFs, path, needle),
    // Two watched logs, as an operator would name them in BPM_GATE_LOGS.
    gateLogs: [
      { gate: "subagent", path: join(verdicts, "subagent_gate.log"), needle: "Verdict=ERROR" },
      { gate: "completion", path: join(verdicts, "completion_gate.log"), needle: "Verdict=ERROR — Ollama" },
    ],
    gitSha: async () => "0123abcd",
    // The replica names of tests/fixtures/replicas.json (6.11.1 table order).
    propagateTargets: ["replica1", "replica2"],
    ollamaUrl: "http://127.0.0.1:11434",
    qdrantUrl: "http://127.0.0.1:6334",
    home,
    repoRoot: REPO_ROOT,
    uid: process.getuid!(),
    fixtures: {
      scored: join(REPO_ROOT, "tests", "fixtures", "polarity-classifier.json"),
      adversarial: join(REPO_ROOT, "tests", "fixtures", "polarity-classifier-adversarial.json"),
    },
    reportDir,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...over,
  };
  const opts: BackfillOptions = {
    collections: ["claude_memories", "memories_warm", "memories_hot", "memories_cold", "short_term_memory", "memory.memories_cold"],
    stateDir, concurrency: 1, timeoutMs: 10_000, batchSize: 100, maxPoints: 500, ...optsOver,
  };
  const h: Harness = {
    deps, opts, q, pg, tmp, home, stateDir, reportDir, out, err, audit, classifyCalls, chainCalls, now,
    gateLog: (g) => join(verdicts, g === "subagent" ? "subagent_gate.log" : "completion_gate.log"),
    allOutputs: () => {
      const files: string[] = [];
      const walk = (d: string) => {
        let names: string[] = [];
        try { names = readdirSync(d); } catch { return; }
        for (const n of names) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else files.push(readFileSync(p, "utf8")); }
      };
      walk(stateDir);
      return [...out, ...err, JSON.stringify(audit), ...files].join("\n");
    },
  };
  return h;
}
