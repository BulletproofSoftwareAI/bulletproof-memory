// Memory polarity propagation: the single target table and the replica filter record.
// Spec docs/specs/2026-10-10-memory-polarity-architecture.md rev 3.6, sections 6.11.1,
// 6.3 steps 1 and 9, 6.11.4 and 6.11.7 (task T19).
//
// CISO conditions carried by this file:
//   C-POL-13a one table holds the ssh alias, the local port, the remote address and the key
//             file of each replica. The URL is always derived from it; there is no CLI flag
//             or per-field env override. The table itself is operator config: the JSON file
//             named by BULLETPROOF_MEMORY_REPLICAS (absolute path, a regular file owned by
//             the invoking uid, not group/other-writable), read once at startup and
//             validated field by field. Unset means an empty table: no replication.
//   C-POL-14b the propagate allowlist is the backfill's Qdrant allowlist minus
//             short_term_memory (not mirrored, finding 19); Postgres is never a target.
//   C-POL-14c propagation is refused for a target without a recorded P3/P3b result that
//             says the replica's Qdrant ENFORCES the 6.6 filter selectors (6.3 step 9,
//             G-5). There is no read-before-write fallback for a replica.
//             (OD-39, adversarial L6) The record expires: one older than 30 days from its own
//             recorded_at (FILTER_RECORD_MAX_AGE_MS), dated in the future, or without
//             recorded_at refuses. Every operation that opens the target also reads the
//             target's live version (GET /, polarity-tunnel.ts) and refuses unless it equals
//             the record's qdrant_version (polarity-propagate.ts withTarget).

import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { QDRANT_ALLOWLIST, isDeniedCollection, type BackfillFs } from "./polarity-backfill-io.js";

export interface TargetSpec {
  readonly sshAlias: string;
  readonly localPort: number;
  readonly remoteHost: string;
  readonly remotePort: number;
  /** Relative to $HOME. */
  readonly keyFile: string;
  readonly keyVar: string;
}

/** A replica name. It appears in run ids (`prop-<name>-<stamp>`) and state file names, so it has no "-". */
export type TargetName = string;
export type TargetTable = Readonly<Record<TargetName, TargetSpec>>;

/** The env var naming the replica config file (6.11.1). Unset or empty: no replicas. */
export const REPLICAS_ENV = "BULLETPROOF_MEMORY_REPLICAS";
export const TARGET_NAME_RE = /^[a-z][a-z0-9]{0,15}$/;
const SSH_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;     // never a leading "-" (ssh option injection)
const REMOTE_HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;   // no ":" (it is spliced into -L)
const KEY_FILE_RE = /^[A-Za-z0-9._][A-Za-z0-9._/-]{0,199}$/;
const KEY_VAR_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const SPEC_KEYS = ["keyFile", "keyVar", "localPort", "remoteHost", "remotePort", "sshAlias"];
const MAX_REPLICAS = 8;
const MAX_CONFIG_BYTES = 16 * 1024;

export type TableResult = { ok: true; table: TargetTable } | { ok: false; error: string };

const isPort = (v: unknown, lo: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= lo && v <= 65535;

/** Validates a parsed replica config: `{ "<name>": TargetSpec, ... }`, at most 8, local ports unique. */
export function parseTargetTable(doc: unknown): TableResult {
  const bad = (why: string): TableResult => ({ ok: false, error: `replica config: ${why}` });
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return bad("not a JSON object");
  const names = Object.keys(doc);
  if (names.length > MAX_REPLICAS) return bad(`more than ${MAX_REPLICAS} replicas`);
  const table: Record<string, TargetSpec> = {};
  const ports = new Set<number>();
  for (const name of names) {
    if (!TARGET_NAME_RE.test(name)) return bad(`replica name must match ${TARGET_NAME_RE.source}`);
    const s = (doc as Record<string, unknown>)[name];
    if (s === null || typeof s !== "object" || Array.isArray(s)) return bad(`${name} is not an object`);
    const o = s as Record<string, unknown>;
    if (Object.keys(o).sort().join(",") !== SPEC_KEYS.join(",")) return bad(`${name} needs exactly the fields ${SPEC_KEYS.join(", ")}`);
    if (typeof o.sshAlias !== "string" || !SSH_ALIAS_RE.test(o.sshAlias)) return bad(`${name}.sshAlias is not a valid ssh alias`);
    if (!isPort(o.localPort, 1024)) return bad(`${name}.localPort must be an integer 1024-65535`);
    if (ports.has(o.localPort)) return bad(`${name}.localPort is used by another replica`);
    if (typeof o.remoteHost !== "string" || !REMOTE_HOST_RE.test(o.remoteHost)) return bad(`${name}.remoteHost is not a host name or IPv4 address`);
    if (!isPort(o.remotePort, 1)) return bad(`${name}.remotePort must be an integer 1-65535`);
    if (typeof o.keyFile !== "string" || !KEY_FILE_RE.test(o.keyFile) || isAbsolute(o.keyFile) || o.keyFile.split("/").includes("..")) {
      return bad(`${name}.keyFile must be a path relative to $HOME without ".."`);
    }
    if (typeof o.keyVar !== "string" || !KEY_VAR_RE.test(o.keyVar)) return bad(`${name}.keyVar must match ${KEY_VAR_RE.source}`);
    ports.add(o.localPort);
    table[name] = Object.freeze({
      sshAlias: o.sshAlias, localPort: o.localPort, remoteHost: o.remoteHost, remotePort: o.remotePort, keyFile: o.keyFile, keyVar: o.keyVar,
    });
  }
  return { ok: true, table: Object.freeze(table) };
}

export interface ConfigFsSync {
  lstatSync(p: string): { isFile(): boolean; isSymbolicLink(): boolean; uid: number; mode: number; size: number };
  readFileSync(p: string): Buffer;
}

/**
 * Reads the replica table from the file that `env[REPLICAS_ENV]` names. Unset or empty gives
 * an empty table (no replication). Any problem is an error, never a partial table.
 */
export function loadTargetTable(env: Readonly<Record<string, string | undefined>>, fs: ConfigFsSync = { lstatSync, readFileSync },
  uid: number | null = typeof process.getuid === "function" ? process.getuid() : null): TableResult {
  const path = env[REPLICAS_ENV];
  if (path === undefined || path === "") return { ok: true, table: Object.freeze({}) };
  const bad = (why: string): TableResult => ({ ok: false, error: `${REPLICAS_ENV}: ${why}` });
  if (!isAbsolute(path)) return bad("must be an absolute path to a JSON file");
  let st;
  try { st = fs.lstatSync(path); } catch { return bad("file not found"); }
  if (st.isSymbolicLink() || !st.isFile()) return bad("not a regular file");
  if (uid !== null && st.uid !== uid) return bad("not owned by the invoking uid");
  if ((st.mode & 0o022) !== 0) return bad("must not be group- or other-writable");
  if (st.size > MAX_CONFIG_BYTES) return bad("too large");
  let doc: unknown;
  try { doc = JSON.parse(fs.readFileSync(path).toString("utf8")); } catch { return bad("does not parse as JSON"); }
  const r = parseTargetTable(doc);
  return r.ok ? r : bad(r.error);
}

const LOADED = loadTargetTable(process.env);
/** 6.11.1: the production table, from operator config. Empty when unset or invalid. */
export const PROPAGATE_TARGETS: TargetTable = LOADED.ok ? LOADED.table : Object.freeze({});
/** Why the configured table was rejected; the CLI refuses --propagate and --sweep while this is set. */
export const PROPAGATE_TARGETS_ERROR: string | null = LOADED.ok ? null : LOADED.error;
/** Table order (the config file's key order). */
export const TARGET_NAMES: readonly TargetName[] = Object.freeze(Object.keys(PROPAGATE_TARGETS));

export function isTargetName(v: unknown, table: TargetTable = PROPAGATE_TARGETS): v is TargetName {
  return typeof v === "string" && TARGET_NAME_RE.test(v) && Object.prototype.hasOwnProperty.call(table, v);
}

/** The only way a target URL is formed (C-POL-13a). The table parameter exists for tests (QA-10). */
export function targetUrl(t: TargetName, table: TargetTable = PROPAGATE_TARGETS): string {
  if (!isTargetName(t, table)) throw new Error("polarity-targets: unknown target");
  return `http://127.0.0.1:${table[t].localPort}`;
}

/** 6.3 step 1 (propagate column) and 6.11.4: never short_term_memory, never PG. */
export const PROPAGATE_ALLOWLIST: readonly string[] = QDRANT_ALLOWLIST.filter((c) => c !== "short_term_memory");

for (const c of PROPAGATE_ALLOWLIST) {
  if (isDeniedCollection(c)) throw new Error(`polarity-targets: allowlist entry ${c} is denylisted`);
}

// ── Replica filter record (C-POL-14c; G-5) ─────────────────────────────────
/**
 * Written by the orchestrator into the state dir after the T0b probes for that target,
 * one file per target: `<state>/filter-probe-<target>.json`, mode 0600, owned by the
 * invoking uid. Every field is required; any other value refuses propagation.
 *
 *   { "target": "replica1", "qdrant_version": "1.19.1",
 *     "p3_filter_selector": "supported", "p3b": "enforced", "p17_forwarding": "ok",
 *     "recorded_at": "<ISO-8601>",
 *     "probe_record": "docs/analysis/2026-10-10-memory-polarity-probe-record.md" }
 *
 * "accepted but not enforced" and "unsupported" are written as any other p3b value, and
 * are refused exactly like a missing file (6.6 result use).
 *
 * `recorded_at` is when P3/P3b ran for this target. OD-39: the record is valid for 30 days
 * after it; after that, or when it is in the future, P3/P3b is re-run and the file rewritten.
 */
export interface FilterRecord {
  target: TargetName;
  qdrant_version: string;
  p3_filter_selector: "supported";
  p3b: "enforced";
  p17_forwarding: "ok";
  recorded_at: string;
  probe_record: string;
}

export const filterRecordPath = (stateDir: string, t: TargetName): string => join(stateDir, `filter-probe-${t}.json`);
const MAX_RECORD_BYTES = 4096;
/** A Qdrant version as P3 records it and as the live check (OD-39) accepts it. */
export const VERSION_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}$/;
/** OD-39: a filter-probe record is used for at most 30 days after its recorded_at. */
export const FILTER_RECORD_MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const PROBE_RECORD_RE = /^docs\/analysis\/[A-Za-z0-9._-]{1,120}\.md$/;
const RECORD_KEYS = ["target", "qdrant_version", "p3_filter_selector", "p3b", "p17_forwarding", "recorded_at", "probe_record"];

export type FilterRecordResult = { ok: true; record: FilterRecord } | { ok: false; reason: string };

/** `now` is the injected clock (BackfillDeps.clock), used for the OD-39 expiry. */
export async function readFilterRecord(fs: BackfillFs, stateDir: string, t: TargetName, uid: number, now: Date): Promise<FilterRecordResult> {
  const refused = (why: string): FilterRecordResult =>
    ({ ok: false, reason: `replica filter record for ${t}: ${why}; propagation refused (C-POL-14c, 6.3 step 9, G-5)` });
  const path = filterRecordPath(stateDir, t);
  let st;
  try { st = await fs.lstat(path); } catch { return refused("missing (P3/P3b not recorded)"); }
  if (st.isSymbolicLink() || !st.isFile()) return refused("not a regular file");
  if (st.uid !== uid) return refused("not owned by the invoking uid");
  if ((st.mode & 0o077) !== 0) return refused("mode must be 0600");
  let doc: Record<string, unknown>;
  try {
    const buf = await fs.readFile(path);
    if (buf.length > MAX_RECORD_BYTES) return refused("too large");
    const parsed = JSON.parse(buf.toString("utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return refused("not a JSON object");
    doc = parsed as Record<string, unknown>;
  } catch {
    return refused("does not parse");
  }
  if (!Object.prototype.hasOwnProperty.call(doc, "recorded_at")) return refused("recorded_at missing, treated as expired; re-run P3/P3b and rewrite the record (OD-39)");
  if (Object.keys(doc).sort().join(",") !== [...RECORD_KEYS].sort().join(",")) return refused("unexpected or missing fields");
  if (doc.target !== t) return refused("names another target");
  if (typeof doc.qdrant_version !== "string" || !VERSION_RE.test(doc.qdrant_version)) return refused("qdrant_version is not x.y.z");
  if (doc.p3_filter_selector !== "supported") return refused("P3 does not record filter-selector support");
  if (doc.p3b !== "enforced") return refused("P3b is not \"enforced\"");
  if (doc.p17_forwarding !== "ok") return refused("P17 does not record local forwarding");
  if (typeof doc.recorded_at !== "string" || !Number.isFinite(Date.parse(doc.recorded_at))) return refused("recorded_at is not a timestamp");
  const recordedMs = Date.parse(doc.recorded_at);
  const nowMs = now.getTime();
  if (recordedMs > nowMs) return refused("recorded_at is in the future (OD-39)");
  if (nowMs - recordedMs > FILTER_RECORD_MAX_AGE_MS) {
    return refused("older than 30 days (OD-39); re-run P3/P3b and rewrite the record");
  }
  if (typeof doc.probe_record !== "string" || !PROBE_RECORD_RE.test(doc.probe_record)) return refused("probe_record is not a docs/analysis path");
  return { ok: true, record: doc as unknown as FilterRecord };
}
