// Memory polarity backfill: state directory, lock, files, guarded Qdrant client,
// gate-health guard and fixture check. Spec docs/specs/2026-10-10-memory-polarity-architecture.md
// rev 3.6, sections 6.1-6.6 (tasks T10-T13).
//
// CISO conditions carried by this file:
//   C-POL-8   nothing here logs memory content; every file it writes is 0600 in a
//             0700 state directory that is never under iCloud, the repo or ~/.claude.
//   C-POL-9a  the Qdrant client accepts only allowlisted collection names and throws
//             before sending for any denylisted or unknown name.
//   C-POL-9b  set-payload and delete-payload bodies may carry only the three polarity
//             keys; gov_approval_status can never be written.
//   C-POL-11  one lock file shared by every mode; a second instance is refused.
//   C-POL-22b a --state-dir that resolves (realpath of its nearest existing ancestor)
//             to ~/.claude or anything under it is refused before any request and
//             before any directory is created.
//   C-POL-29a the gate-health guard reads only two counts: lines holding a fixed needle.

import { createHash } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import { dirname, join, resolve, sep, isAbsolute } from "node:path";
import { regexPolarity, POLARITY_VALUES, type PolarityT, type PolarityResult } from "./polarity.js";

// ── Collections (6.3 step 1, C-POL-9a) ─────────────────────────────────────
export const QDRANT_ALLOWLIST = ["claude_memories", "memories_warm", "memories_hot", "memories_cold", "short_term_memory"] as const;
export const PG_COLLECTION = "memory.memories_cold";
export const BACKFILL_ALLOWLIST: readonly string[] = [...QDRANT_ALLOWLIST, PG_COLLECTION];
export const COLLECTION_DENYLIST: readonly string[] = [
  "audit_log", "trajectories", "procedures", "learnings", "episodes", "working_memory",
  "heuristics", "user_profiles", "abstractions",
];
const DENY_PATTERN = /obsidian|rag/i;   // RAG / Obsidian collections

export function isDeniedCollection(name: string): boolean {
  return COLLECTION_DENYLIST.includes(name) || DENY_PATTERN.test(name);
}

// Static assertion, evaluated at module load: the allowlist and denylist are disjoint.
for (const c of BACKFILL_ALLOWLIST) {
  if (isDeniedCollection(c)) throw new Error(`polarity-backfill: allowlist entry ${c} is denylisted`);
}

/** --collections <csv>: a subset of the allowlist, or null for "refused". Order follows the allowlist. */
export function parseCollections(csv: string | undefined): string[] | null {
  if (csv === undefined) return [...BACKFILL_ALLOWLIST];
  const wanted = csv.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  if (wanted.length === 0) return null;
  for (const w of wanted) if (!BACKFILL_ALLOWLIST.includes(w) || isDeniedCollection(w)) return null;
  return BACKFILL_ALLOWLIST.filter((c) => wanted.includes(c));
}

// ── Filesystem seam ────────────────────────────────────────────────────────
export interface BackfillStat {
  isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean;
  uid: number; mode: number; mtimeMs: number;
}
export interface BackfillFs {
  readFile(p: string): Promise<Buffer>;
  writeFile(p: string, data: string | Buffer, opts: { mode: number; flag?: string }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  mkdir(p: string, opts: { recursive: boolean; mode: number }): Promise<unknown>;
  lstat(p: string): Promise<BackfillStat>;
  realpath(p: string): Promise<string>;
  readdir(p: string): Promise<string[]>;
  unlink(p: string): Promise<void>;
  chmod(p: string, mode: number): Promise<void>;
}
export const nodeBackfillFs: BackfillFs = {
  readFile: (p) => nodeFs.readFile(p),
  writeFile: (p, d, o) => nodeFs.writeFile(p, d, o),
  rename: (a, b) => nodeFs.rename(a, b),
  mkdir: (p, o) => nodeFs.mkdir(p, o),
  lstat: (p) => nodeFs.lstat(p),
  realpath: (p) => nodeFs.realpath(p),
  readdir: (p) => nodeFs.readdir(p),
  unlink: (p) => nodeFs.unlink(p),
  chmod: (p, m) => nodeFs.chmod(p, m),
};

function errCode(err: unknown): string | undefined {
  const c = (err as { code?: unknown } | null)?.code;
  return typeof c === "string" ? c : undefined;
}

export async function exists(fs: BackfillFs, p: string): Promise<boolean> {
  try { await fs.lstat(p); return true; } catch (err) { if (errCode(err) === "ENOENT") return false; throw err; }
}

// ── Hashing and canonical JSON ─────────────────────────────────────────────
export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Canonical JSON: object keys sorted at every depth, no whitespace (6.10 config hash). */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}


// ── State directory (6.3 step 6; C-POL-8, C-POL-22b) ───────────────────────
export const DEFAULT_STATE_DIR = "~/.local/state/claude-memory-polarity";

function expandHome(raw: string, home: string): string {
  if (raw === "~") return home;
  if (raw.startsWith("~/")) return join(home, raw.slice(2));
  return raw;
}

function isAtOrUnder(p: string, root: string): boolean {
  return p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** realpath of the nearest existing ancestor, with the not-yet-existing tail re-appended. */
export async function resolveThroughAncestor(fs: BackfillFs, p: string): Promise<string> {
  const tail: string[] = [];
  let cur = p;
  for (;;) {
    try {
      const real = await fs.realpath(cur);
      return tail.length === 0 ? real : join(real, ...tail.reverse());
    } catch (err) {
      if (errCode(err) !== "ENOENT" && errCode(err) !== "ENOTDIR") throw err;
      const parent = dirname(cur);
      if (parent === cur) return p;
      tail.push(cur.slice(parent.length).replace(/^[/\\]+/, ""));
      cur = parent;
    }
  }
}

async function realOrLiteral(fs: BackfillFs, p: string): Promise<string> {
  try { return await fs.realpath(p); } catch { return p; }
}

export interface StateDirContext { fs: BackfillFs; home: string; repoRoot: string; uid: number }
export type StateDirResult = { ok: true; path: string } | { ok: false; reason: string };

/**
 * Validates --state-dir WITHOUT creating anything. Refusals: not absolute, at or under
 * ~/.claude (C-POL-22b), under iCloud (~/Library/Mobile Documents, and ~/Documents and
 * ~/Desktop, which iCloud Desktop & Documents may sync), or inside the repo (C-POL-8).
 */
export async function checkStateDir(raw: string, ctx: StateDirContext): Promise<StateDirResult> {
  if (typeof raw !== "string" || raw.length === 0) return { ok: false, reason: "state dir: empty" };
  const expanded = expandHome(raw, ctx.home);
  if (!isAbsolute(expanded)) return { ok: false, reason: "state dir: must be absolute" };
  const literal = resolve(expanded);
  const resolved = await resolveThroughAncestor(ctx.fs, literal);
  const forbidden: Array<[string, string]> = [];
  for (const [label, p] of [
    ["~/.claude", join(ctx.home, ".claude")],
    ["iCloud", join(ctx.home, "Library", "Mobile Documents")],
    ["iCloud", join(ctx.home, "Documents")],
    ["iCloud", join(ctx.home, "Desktop")],
    ["repo", ctx.repoRoot],
  ] as Array<[string, string]>) {
    forbidden.push([label, p], [label, await realOrLiteral(ctx.fs, p)]);
  }
  for (const [label, root] of forbidden) {
    if (isAtOrUnder(resolved, root) || isAtOrUnder(literal, root)) {
      return { ok: false, reason: `state dir: refused, resolves under ${label}` };
    }
  }
  return { ok: true, path: resolved };
}

/** Creates the state dir 0700 if absent; refuses (no repair) a dir that is not ours or not 0700. */
export async function ensureStateDir(path: string, ctx: StateDirContext): Promise<StateDirResult> {
  if (!(await exists(ctx.fs, path))) {
    await ctx.fs.mkdir(path, { recursive: true, mode: 0o700 });
    await ctx.fs.chmod(path, 0o700);
  }
  const st = await ctx.fs.lstat(path);
  if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, reason: "state dir: not a directory" };
  if (st.uid !== ctx.uid) return { ok: false, reason: "state dir: not owned by the invoking uid" };
  if ((st.mode & 0o077) !== 0) return { ok: false, reason: "state dir: mode must be 0700" };
  return { ok: true, path };
}

export async function ensurePrivateDir(fs: BackfillFs, path: string): Promise<void> {
  if (!(await exists(fs, path))) await fs.mkdir(path, { recursive: true, mode: 0o700 });
  await fs.chmod(path, 0o700);
}

/** 0600 file written through tmp-and-rename. */
export async function writePrivateFile(fs: BackfillFs, path: string, data: string | Buffer): Promise<void> {
  const tmp = `${path}.tmp-${process.pid}`;
  await fs.writeFile(tmp, data, { mode: 0o600 });
  await fs.chmod(tmp, 0o600);
  await fs.rename(tmp, path);
}

export async function readJsonFile<T>(fs: BackfillFs, path: string): Promise<T> {
  return JSON.parse((await fs.readFile(path)).toString("utf8")) as T;
}

// ── Lock (6.3 step 5, C-POL-11) ────────────────────────────────────────────
export interface LockHandle {
  path: string;
  release(): Promise<void>;
  /** True while the lock file still carries this handle's owner id (C-POL-27a: the tunnel checks it first). */
  isHeld(): Promise<boolean>;
}

/** A lock older than this whose pid is gone is reported as stale (review M5). */
export const LOCK_STALE_MS = 3600 * 1000;

/** process.kill(pid, 0): ESRCH means no such process; EPERM means it exists (another user). */
export function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) { return errCode(err) !== "ESRCH"; }
}

/** POSIX single-quote a path for a command the operator copies. */
function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The shared lock (6.3 step 5, C-POL-11). Review M5: when the lock is held by a pid that
 * is no longer running and it is older than LOCK_STALE_MS, the refusal says so and
 * prints the exact removal command. The lock is NEVER removed automatically: a SIGKILL
 * mid-write leaves a checkpoint that a human should look at first.
 */
export async function acquireLock(fs: BackfillFs, stateDir: string, mode: string, now: Date,
  isPidAlive: (pid: number) => boolean = pidAlive):
  Promise<{ ok: true; lock: LockHandle } | { ok: false; reason: string; stale?: boolean }> {
  const path = join(stateDir, "lock");
  const owner = `${process.pid}-${now.getTime()}-${Math.random().toString(36).slice(2, 10)}`;
  const body = JSON.stringify({ pid: process.pid, mode, started_at: now.toISOString(), owner });
  try {
    await fs.writeFile(path, body, { mode: 0o600, flag: "wx" });
  } catch (err) {
    if (errCode(err) === "EEXIST") {
      let holder = "unknown";
      let held: { pid?: unknown; mode?: unknown; started_at?: unknown } | null = null;
      try {
        held = await readJsonFile<{ pid?: unknown; mode?: unknown; started_at?: unknown }>(fs, path);
        holder = `pid ${String(held.pid)} mode ${String(held.mode)}`;
      } catch { /* an unreadable lock is still a lock */ }
      const pid = held?.pid;
      const started = typeof held?.started_at === "string" ? Date.parse(held.started_at) : NaN;
      const ageMs = now.getTime() - started;
      if (typeof pid === "number" && Number.isInteger(pid) && pid > 0 && Number.isFinite(ageMs)
        && ageMs > LOCK_STALE_MS && !isPidAlive(pid)) {
        const hours = Math.floor((ageMs / 3600_000) * 10) / 10;
        return {
          ok: false, stale: true,
          reason: `lock: stale (${holder}, started ${String(held!.started_at)}, ${hours} h ago; pid ${pid} is not running) (C-POL-11). ` +
            `It is never removed automatically. Check for an unfinished run (a checkpoint under runs/), then remove it with: rm -- ${shQuote(path)}`,
        };
      }
      return { ok: false, reason: `lock: held (${holder}); remove ${path} only if that process is gone` };
    }
    throw err;
  }
  return {
    ok: true,
    lock: {
      path,
      release: async () => {
        // Only the creator removes the lock: the owner id must still be ours.
        try {
          const cur = await readJsonFile<{ owner?: unknown }>(fs, path);
          if (cur.owner === owner) await fs.unlink(path);
        } catch { /* already gone */ }
      },
      isHeld: async () => {
        try { return (await readJsonFile<{ owner?: unknown }>(fs, path)).owner === owner; } catch { return false; }
      },
    },
  };
}

// ── Run window (6.3 step 4, C-POL-12) ──────────────────────────────────────
/** True in [02:00, 07:00) local time. */
export function inQuietWindow(d: Date): boolean {
  const h = d.getHours();
  return h >= 2 && h < 7;
}
/** True in [01:55, 07:00): a write checkpoints and exits 75 here. */
export function inWriteStopWindow(d: Date): boolean {
  const h = d.getHours();
  return (h === 1 && d.getMinutes() >= 55) || inQuietWindow(d);
}

export function utcStamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");   // yyyymmddThhmmssZ
}

// ── Guarded Qdrant client (C-POL-9a/b; the local twin of 6.11.4) ───────────
export type PointId = string | number;
export interface QdrantPoint { id: PointId; payload: Record<string, unknown> }
export interface QdrantResponse { status: number; json: unknown }
export type QdrantTransport = (method: "POST", path: string, body: unknown) => Promise<QdrantResponse>;

export class QdrantRequestError extends Error {
  constructor(readonly status: number, op: string, collection: string) {
    super(`qdrant ${op} ${collection}: http ${status}`);
    this.name = "QdrantRequestError";
  }
}

export const POLARITY_WRITE_KEYS = ["polarity", "polarity_source", "polarity_backfill_run"] as const;
export type PolarityWriteKey = (typeof POLARITY_WRITE_KEYS)[number];

export type QdrantFilter = Record<string, unknown>;

export interface GuardedQdrant {
  scrollPage(collection: string, req: { filter?: QdrantFilter; payload: string[]; limit: number; offset?: PointId | null }):
    Promise<{ points: QdrantPoint[]; next: PointId | null }>;
  count(collection: string, filter?: QdrantFilter): Promise<number>;
  setPayload(collection: string, payload: Partial<Record<PolarityWriteKey, unknown>>, filter: QdrantFilter): Promise<void>;
  deletePayload(collection: string, keys: PolarityWriteKey[], filter: QdrantFilter): Promise<void>;
  requests(): number;
}

function hasIdClause(filter: QdrantFilter): boolean {
  const must = (filter as { must?: unknown }).must;
  return Array.isArray(must) && must.some((c) => c !== null && typeof c === "object" && Array.isArray((c as { has_id?: unknown }).has_id));
}

export function createGuardedQdrant(transport: QdrantTransport, allowlist: readonly string[]): GuardedQdrant {
  let sent = 0;
  const allowed = (c: string): void => {
    if (!QDRANT_ALLOWLIST.includes(c as (typeof QDRANT_ALLOWLIST)[number]) || !allowlist.includes(c) || isDeniedCollection(c)) {
      throw new Error(`qdrant: collection not allowed: ${c}`);
    }
  };
  const post = async (op: string, c: string, suffix: string, body: unknown): Promise<unknown> => {
    allowed(c);
    sent++;
    const res = await transport("POST", `/collections/${encodeURIComponent(c)}/points/${suffix}`, body);
    if (res.status < 200 || res.status >= 300) throw new QdrantRequestError(res.status, op, c);
    return res.json;
  };
  const checkKeys = (keys: string[]): void => {
    if (keys.length === 0) throw new Error("qdrant: empty polarity key set");
    for (const k of keys) {
      if (!(POLARITY_WRITE_KEYS as readonly string[]).includes(k)) throw new Error(`qdrant: write key not allowed: ${k}`);
    }
  };
  return {
    async scrollPage(c, req) {
      const body: Record<string, unknown> = { limit: req.limit, with_vector: false, with_payload: req.payload };
      if (req.filter) body.filter = req.filter;
      if (req.offset !== undefined && req.offset !== null) body.offset = req.offset;
      const json = (await post("scroll", c, "scroll", body)) as { result?: { points?: unknown; next_page_offset?: unknown } } | null;
      const pts = Array.isArray(json?.result?.points) ? (json!.result!.points as unknown[]) : [];
      const points: QdrantPoint[] = [];
      for (const p of pts) {
        const rec = (p ?? {}) as { id?: unknown; payload?: unknown };
        if (typeof rec.id !== "string" && typeof rec.id !== "number") continue;
        points.push({ id: rec.id, payload: rec.payload !== null && typeof rec.payload === "object" ? rec.payload as Record<string, unknown> : {} });
      }
      const nx = json?.result?.next_page_offset;
      return { points, next: typeof nx === "string" || typeof nx === "number" ? nx : null };
    },
    async count(c, filter) {
      const json = (await post("count", c, "count", filter ? { filter, exact: true } : { exact: true })) as { result?: { count?: unknown } } | null;
      const n = json?.result?.count;
      if (typeof n !== "number" || !Number.isInteger(n) || n < 0) throw new Error(`qdrant count ${c}: bad response`);
      return n;
    },
    async setPayload(c, payload, filter) {
      checkKeys(Object.keys(payload));
      if (!hasIdClause(filter)) throw new Error("qdrant: set-payload needs a has_id filter");
      await post("set-payload", c, "payload?wait=true", { payload, filter });
    },
    async deletePayload(c, keys, filter) {
      checkKeys(keys);
      if (!hasIdClause(filter)) throw new Error("qdrant: delete-payload needs a has_id filter");
      await post("delete-payload", c, "payload/delete?wait=true", { keys, filter });
    },
    requests: () => sent,
  };
}

// ── Gate-health guard (6.3 step 5a, C-POL-29a) ─────────────────────────────
// Optional. The guard watches the logs of other consumers of the same Ollama for
// a fixed `needle` (an error line meaning the shared model was contended) and
// stops a run when the count rises. No log is watched by default: set
// BPM_GATE_LOGS to a JSON array of {"gate", "path", "needle"} to enable it.
// Only counts are read out, never log text.
export interface GateLog { gate: string; path: string; needle: string }
export type GateName = string;

/** The gate logs BPM_GATE_LOGS names (none when it is unset or blank); anything malformed throws. */
export function parseGateLogs(spec: string | undefined): GateLog[] {
  if (spec === undefined || spec.trim() === "") return [];
  let v: unknown;
  try { v = JSON.parse(spec); } catch { throw new Error("BPM_GATE_LOGS is not valid JSON"); }
  if (!Array.isArray(v)) throw new Error("BPM_GATE_LOGS must be a JSON array of {gate, path, needle}");
  return v.map((e, i) => {
    const r = (e ?? {}) as Record<string, unknown>;
    const ok = (k: string) => typeof r[k] === "string" && (r[k] as string).length > 0;
    if (!ok("gate") || !ok("path") || !ok("needle")) throw new Error(`BPM_GATE_LOGS[${i}] needs a non-empty gate, path and needle`);
    return { gate: r.gate as string, path: r.path as string, needle: r.needle as string };
  });
}
export const GATE_CHECK_EVERY = 100;

/** Counts the lines of `path` that contain `needle`. Returns a number only; no line text is kept. */
export async function countNeedleLines(fs: BackfillFs, path: string, needle: string): Promise<number> {
  const text = (await fs.readFile(path)).toString("utf8");
  let n = 0;
  let start = 0;
  for (;;) {
    const end = text.indexOf("\n", start);
    const lineEnd = end === -1 ? text.length : end;
    if (lineEnd > start && text.slice(start, lineEnd).includes(needle)) n++;
    if (end === -1) break;
    start = end + 1;
  }
  return n;
}

export type GateCounter = (gate: GateName, path: string, needle: string) => Promise<number>;

export type GateCheck =
  | { ok: true }
  | { ok: false; gate: GateName; delta: number }
  | { ok: false; gate: GateName; unreadable: true };

export interface GateGuard {
  start(): Promise<{ ok: true } | { ok: false; reason: string }>;
  check(): Promise<GateCheck>;
}

export function createGateGuard(logs: readonly GateLog[], counter: GateCounter): GateGuard {
  const base = new Map<GateName, number>();
  const read = async (g: GateLog): Promise<number> => {
    const n = await counter(g.gate, g.path, g.needle);
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) throw new Error("gate count");
    return n;
  };
  return {
    async start() {
      for (const g of logs) {
        try {
          base.set(g.gate, await read(g));
        } catch {
          return { ok: false, reason: `gate guard: ${g.gate} log absent or unreadable` };
        }
      }
      return { ok: true };
    },
    async check() {
      for (const g of logs) {
        let n: number;
        try { n = await read(g); } catch { return { ok: false, gate: g.gate, unreadable: true }; }
        const delta = n - (base.get(g.gate) ?? n);
        if (delta > 0) return { ok: false, gate: g.gate, delta };
      }
      return { ok: true };
    },
  };
}

// ── Fixture check (6.3 step 7, QA-11; 8.1 held-out split) ──────────────────
export interface FixtureRow { id: string; text: string; expected: PolarityT; kind: string; split?: string }
export type Ratio = [number, number];
export const ratio = (r: Ratio): string => `${r[0]}/${r[1]}`;
export interface FixtureAccuracy {
  ollama: { design: string; heldout: string; combined: string };
  regex: { design: string; heldout: string; combined: string };
  adversarial: { ollama: string; regex: string };
}
export interface FixtureCheckResult {
  sha256: { scored: string; adversarial: string };
  accuracy: FixtureAccuracy;
  combinedOllama: Ratio;
  heldoutOllama: Ratio;
  pass: boolean;
}
export const FIXTURE_GATE = 0.9;

export function parseFixtureRows(buf: Buffer): FixtureRow[] {
  const doc = JSON.parse(buf.toString("utf8")) as { cases?: unknown };
  if (!Array.isArray(doc.cases)) throw new Error("fixture: no cases");
  return doc.cases.map((c) => {
    const r = c as Record<string, unknown>;
    if (typeof r.id !== "string" || typeof r.text !== "string" || !(POLARITY_VALUES as readonly unknown[]).includes(r.expected)) {
      throw new Error("fixture: malformed row");
    }
    return { id: r.id, text: r.text, expected: r.expected as PolarityT, kind: String(r.kind ?? ""), split: typeof r.split === "string" ? r.split : undefined };
  });
}

/**
 * Scores the scored rows (gated at 90% on the combined Ollama figure; a fallback is a
 * miss; design and held-out reported apart, 8.1) and the six adversarial rows
 * (reported, never gated). `classify` returns null when a guard stopped the run.
 */
export async function runFixtureCheck(
  scoredBuf: Buffer, adversarialBuf: Buffer,
  classify: (text: string) => Promise<PolarityResult | null>,
): Promise<FixtureCheckResult | null> {
  const scored = parseFixtureRows(scoredBuf);
  const adversarial = parseFixtureRows(adversarialBuf);
  const ol = { design: [0, 0] as Ratio, heldout: [0, 0] as Ratio, combined: [0, 0] as Ratio };
  const rx = { design: [0, 0] as Ratio, heldout: [0, 0] as Ratio, combined: [0, 0] as Ratio };
  for (const row of scored) {
    const r = await classify(row.text);
    if (r === null) return null;
    const split = row.split === "heldout" ? "heldout" : "design";
    const okO = r.polarity_source === "ollama" && r.polarity === row.expected;
    const okR = regexPolarity(row.text) === row.expected;
    for (const [acc, ok] of [[ol, okO], [rx, okR]] as const) {
      acc[split][1]++; acc.combined[1]++;
      if (ok) { acc[split][0]++; acc.combined[0]++; }
    }
  }
  const adv = { ollama: [0, 0] as Ratio, regex: [0, 0] as Ratio };
  for (const row of adversarial) {
    const r = await classify(row.text);
    if (r === null) return null;
    adv.ollama[1]++; adv.regex[1]++;
    if (r.polarity_source === "ollama" && r.polarity === row.expected) adv.ollama[0]++;
    if (regexPolarity(row.text) === row.expected) adv.regex[0]++;
  }
  const fmt = (a: { design: Ratio; heldout: Ratio; combined: Ratio }) =>
    ({ design: ratio(a.design), heldout: a.heldout[1] === 0 ? "none" : ratio(a.heldout), combined: ratio(a.combined) });
  const pass = ol.combined[1] > 0 && ol.combined[0] / ol.combined[1] >= FIXTURE_GATE;
  return {
    sha256: { scored: sha256Hex(scoredBuf), adversarial: sha256Hex(adversarialBuf) },
    accuracy: { ollama: fmt(ol), regex: fmt(rx), adversarial: { ollama: ratio(adv.ollama), regex: ratio(adv.regex) } },
    combinedOllama: ol.combined,
    heldoutOllama: ol.heldout,
    pass,
  };
}
