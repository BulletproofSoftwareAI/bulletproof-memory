// Memory polarity backfill and sweep: CLI. Spec docs/specs/2026-10-10-memory-polarity-architecture.md
// rev 3.6, section 6.2. Run as `node dist/polarity-backfill-cli.js …`.
//
// Any unknown flag, or a value outside its range rule, is refused with zero requests.
// No flag overrides the window, the loopback rules, the target table or the allowlist (6.2).
// There is no --target-url (C-POL-13a): the replica URL, port, ssh alias and key file all
// come from the target table in src/polarity-targets.ts (operator config named by
// BULLETPROOF_MEMORY_REPLICAS; unset = no replicas); a leftover --target-url is an
// unknown flag.

import { spawn, execFile } from "node:child_process";
import { openSync, readSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyPolarity, checkPolarityModelChain } from "./polarity.js";
import {
  nodeBackfillFs, countNeedleLines, parseGateLogs, type GateLog, parseCollections, DEFAULT_STATE_DIR, exists,
  type QdrantTransport,
} from "./polarity-backfill-io.js";
import {
  runDryRun, runWrite, runResume, runVerify, runRollback, runSweep, approveSweep, defaultColdStore, EXIT, SWEEP_MAX_POINTS,
  type BackfillDeps, type BackfillOptions, type RunResult,
} from "./polarity-backfill.js";
import {
  PROPAGATE_ALLOWLIST, PROPAGATE_TARGETS_ERROR, REPLICAS_ENV, TARGET_NAMES, isTargetName, type TargetName,
} from "./polarity-targets.js";
import { defaultTunnelIo, type FetchLike } from "./polarity-tunnel.js";
import { runPropagate, createPropagateSeam, type PropagateIo, type PropagateOp } from "./polarity-propagate.js";

export type CliCommand =
  | { kind: "dry_run" }
  | { kind: "help" }
  | { kind: "write"; approval: string; manifest: string; canary: boolean; canaryExclude?: string }
  | { kind: "resume"; runId: string }
  | { kind: "verify"; runId: string }
  | { kind: "rollback"; snapshot: string; snapshotSha: string; dryRun: boolean }
  | { kind: "sweep"; dryRun: boolean }
  | { kind: "approve_sweep"; configSha: string; approverWords: string; decisionId: string }
  | { kind: "propagate"; target: TargetName; op: PropagateOp };

export interface ParsedArgs { command: CliCommand; options: BackfillOptions }
export type ParseResult = { ok: true; args: ParsedArgs } | { ok: false; error: string };

const VALUE_FLAGS = new Set(["--collections", "--concurrency", "--timeout-ms", "--batch-size", "--max-points", "--state-dir",
  "--approve", "--manifest", "--resume", "--verify", "--rollback", "--snapshot-sha256",
  "--approve-sweep", "--approver-words", "--decision-id", "--target", "--canary-exclude"]);
const BOOL_FLAGS = new Set(["--dry-run", "--help", "--canary", "--sweep", "--propagate"]);
/** The modes --propagate combines with (6.2); no mode is its dry run. */
const PROPAGATE_MODES = ["--approve", "--rollback", "--verify"];
/** The mode-selecting flags; at most one per invocation. */
const MODE_FLAGS = ["--approve", "--resume", "--verify", "--rollback", "--sweep", "--approve-sweep"];
const SHA_HEX = /^[0-9a-f]{64}$/;

function clampInt(raw: string, lo: number, hi: number): number | null {
  if (!/^\d{1,9}$/.test(raw)) return null;
  return Math.min(hi, Math.max(lo, Number(raw)));
}

export function parseArgs(argv: string[]): ParseResult {
  const values = new Map<string, string>();
  const bools = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (BOOL_FLAGS.has(a)) {
      if (bools.has(a)) return { ok: false, error: `duplicate flag ${a}` };
      bools.add(a);
      continue;
    }
    if (VALUE_FLAGS.has(a)) {
      if (values.has(a)) return { ok: false, error: `duplicate flag ${a}` };
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) return { ok: false, error: `flag ${a} needs a value` };
      values.set(a, v);
      i++;
      continue;
    }
    return { ok: false, error: `unknown flag ${a.slice(0, 40)}` };
  }
  const collections = parseCollections(values.get("--collections"));
  if (collections === null) return { ok: false, error: "--collections must be a subset of the allowlist (C-POL-9a)" };
  const num = (flag: string, dflt: number, lo: number, hi: number): number | null =>
    values.has(flag) ? clampInt(values.get(flag)!, lo, hi) : dflt;
  const concurrency = num("--concurrency", 1, 1, 2);
  const timeoutMs = num("--timeout-ms", 10_000, 1000, 30_000);
  const batchSize = num("--batch-size", 100, 10, 500);
  const maxPoints = num("--max-points", SWEEP_MAX_POINTS, 1, SWEEP_MAX_POINTS);
  if (concurrency === null || timeoutMs === null || batchSize === null || maxPoints === null) {
    return { ok: false, error: "numeric flags take a non-negative integer" };
  }
  const options: BackfillOptions = {
    collections, concurrency, timeoutMs, batchSize, maxPoints,
    stateDir: values.get("--state-dir") ?? DEFAULT_STATE_DIR,
  };
  if (bools.has("--help")) return { ok: true, args: { command: { kind: "help" }, options } };
  const modes = MODE_FLAGS.filter((f) => values.has(f) || bools.has(f));
  if (modes.length > 1) return { ok: false, error: `flags ${modes.join(" and ")} cannot be combined` };
  const mode = modes[0];
  if (values.has("--manifest") && mode !== "--approve") return { ok: false, error: "--manifest goes with --approve" };
  if (bools.has("--canary") && mode !== "--approve") return { ok: false, error: "--canary goes with --approve" };
  if (values.has("--snapshot-sha256") && mode !== "--rollback") return { ok: false, error: "--snapshot-sha256 goes with --rollback" };
  if ((values.has("--approver-words") || values.has("--decision-id")) && mode !== "--approve-sweep") {
    return { ok: false, error: "--approver-words and --decision-id go with --approve-sweep" };
  }
  if (values.has("--max-points") && mode !== "--sweep") return { ok: false, error: "--max-points goes with --sweep" };
  if (values.has("--canary-exclude") && !bools.has("--canary")) return { ok: false, error: "--canary-exclude goes with --approve --canary" };
  if (values.has("--target") && !bools.has("--propagate")) return { ok: false, error: "--target goes with --propagate" };
  if (mode !== undefined && mode !== "--rollback" && mode !== "--sweep" && bools.has("--dry-run")) {
    return { ok: false, error: `--dry-run cannot be combined with ${mode}` };
  }
  if (PROPAGATE_TARGETS_ERROR !== null && (bools.has("--propagate") || mode === "--sweep" || mode === "--approve-sweep" || mode === "--verify")) {
    return { ok: false, error: `${PROPAGATE_TARGETS_ERROR}; fix the replica config or unset ${REPLICAS_ENV}` };
  }
  if (bools.has("--propagate")) return parsePropagate(values, bools, mode, options);
  if (mode === "--sweep") return { ok: true, args: { command: { kind: "sweep", dryRun: bools.has("--dry-run") }, options } };
  if (mode === "--approve-sweep") {
    const configSha = values.get("--approve-sweep")!;
    if (!SHA_HEX.test(configSha)) return { ok: false, error: "--approve-sweep takes the config sha256 (64 lowercase hex)" };
    const approverWords = values.get("--approver-words");
    const decisionId = values.get("--decision-id");
    if (approverWords === undefined || decisionId === undefined) return { ok: false, error: "--approve-sweep needs --approver-words and --decision-id" };
    return { ok: true, args: { command: { kind: "approve_sweep", configSha, approverWords, decisionId }, options } };
  }
  if (mode === "--rollback") {
    const snapshotSha = values.get("--snapshot-sha256");
    if (snapshotSha === undefined || !SHA_HEX.test(snapshotSha)) return { ok: false, error: "--rollback needs --snapshot-sha256 <64 lowercase hex>" };
    if (values.has("--collections")) return { ok: false, error: "--rollback always covers the full allowlist (6.7 step 2)" };
    return { ok: true, args: { command: { kind: "rollback", snapshot: values.get("--rollback")!, snapshotSha, dryRun: bools.has("--dry-run") }, options } };
  }
  if (mode === "--approve") {
    const approval = values.get("--approve")!;
    if (!SHA_HEX.test(approval)) return { ok: false, error: "--approve takes the manifest sha256 (64 lowercase hex)" };
    if (!values.has("--manifest")) return { ok: false, error: "--approve needs --manifest <path>" };
    const command: CliCommand = { kind: "write", approval, manifest: values.get("--manifest")!, canary: bools.has("--canary") };
    if (values.has("--canary-exclude")) command.canaryExclude = values.get("--canary-exclude")!;
    return { ok: true, args: { command, options } };
  }
  if (mode === "--resume") return { ok: true, args: { command: { kind: "resume", runId: values.get("--resume")! }, options } };
  if (mode === "--verify") {
    if (values.has("--collections")) return { ok: false, error: "--verify always covers the full allowlist" };
    return { ok: true, args: { command: { kind: "verify", runId: values.get("--verify")! }, options } };
  }
  return { ok: true, args: { command: { kind: "dry_run" }, options } };
}

/** `--propagate --target <replica>` with no mode (dry run), --dry-run, --approve [--canary], --rollback, --verify. */
function parsePropagate(values: Map<string, string>, bools: Set<string>, mode: string | undefined, options: BackfillOptions): ParseResult {
  const target = values.get("--target");
  if (!isTargetName(target)) {
    return { ok: false, error: TARGET_NAMES.length === 0
      ? `--propagate needs a configured replica; none is configured (${REPLICAS_ENV})`
      : `--propagate needs --target ${TARGET_NAMES.join("|")}` };
  }
  if (mode !== undefined && !PROPAGATE_MODES.includes(mode)) return { ok: false, error: `--propagate cannot be combined with ${mode}` };
  if (values.has("--canary-exclude")) return { ok: false, error: "--canary-exclude is a backfill canary flag, not a propagate flag" };
  let collections = [...PROPAGATE_ALLOWLIST];
  if (values.has("--collections")) {
    if (mode === "--rollback" || mode === "--verify") return { ok: false, error: `--propagate ${mode} always covers the full propagate allowlist` };
    if (options.collections.some((c) => !PROPAGATE_ALLOWLIST.includes(c))) {
      return { ok: false, error: "--collections for --propagate excludes short_term_memory and memory.memories_cold (C-POL-14b)" };
    }
    collections = [...options.collections];
  }
  const opts: BackfillOptions = { ...options, collections };
  let op: PropagateOp;
  if (mode === "--approve") {
    const approval = values.get("--approve")!;
    if (!SHA_HEX.test(approval)) return { ok: false, error: "--approve takes the manifest sha256 (64 lowercase hex)" };
    if (!values.has("--manifest")) return { ok: false, error: "--approve needs --manifest <path>" };
    op = { kind: "write", approval, manifest: values.get("--manifest")!, canary: bools.has("--canary") };
  } else if (mode === "--rollback") {
    const snapshotSha = values.get("--snapshot-sha256");
    if (snapshotSha === undefined || !SHA_HEX.test(snapshotSha)) return { ok: false, error: "--rollback needs --snapshot-sha256 <64 lowercase hex>" };
    op = { kind: "rollback", snapshot: values.get("--rollback")!, snapshotSha, dryRun: bools.has("--dry-run") };
  } else if (mode === "--verify") {
    op = { kind: "verify", runId: values.get("--verify")! };
  } else {
    op = { kind: "dry_run" };
  }
  return { ok: true, args: { command: { kind: "propagate", target, op }, options: opts } };
}

export const USAGE = [
  "usage: node dist/polarity-backfill-cli.js [--dry-run] [tuning]",
  "  --dry-run (default)   preflight, fixture check, scan, classify; manifest + report; no store writes, no audit",
  "  --approve <sha256> --manifest <path> [--canary]   write mode; the sha256 is the manifest's (6.4 drift rules)",
  "  --resume <run_id>     continue a checkpointed write (hashes re-verified, marked entries skipped)",
  "  --verify <run_id>     post-run counts; for <run_id>-canary after its rollback, records canary.ok",
  "  --rollback <snapshot> --snapshot-sha256 <hex> [--dry-run]   restore before-images, then marker-carrying copies",
  "  --sweep [--dry-run] [--max-points <1-500>]   the standing hourly job; --dry-run prints the approval counts only",
  "  --approve-sweep <config_sha256> --approver-words \"<text>\" --decision-id <OD-n>   writes the standing approval",
  "  --approve <sha256> --manifest <path> --canary --canary-exclude <file>   canary minus the listed point ids (10.7 step 4)",
  "  --propagate --target <replica> [--dry-run]   plan label propagation to a replica; manifest + token, no target writes",
  "  --propagate --target <t> --approve <sha256> --manifest <path> [--canary]   write; the token is bound to that target",
  "  --propagate --target <t> --rollback <snapshot> --snapshot-sha256 <hex> [--dry-run] | --verify <prop-run_id>",
  "    the tunnel, port, ssh alias and key file come from the target table; there is no --target-url.",
  "    the table is the JSON file named by BULLETPROOF_MEMORY_REPLICAS (unset: no replicas; see replicas.example.json).",
  "    needs <state>/filter-probe-<t>.json recording P3b \"enforced\" (C-POL-14c), at most 30 days old,",
  "    whose qdrant_version equals the version the target's GET / reports (OD-39)",
  "tuning: --collections <csv> --concurrency <1-2> --timeout-ms <1000-30000> --batch-size <10-500>",
  "        --max-points <n> --state-dir <path> (default ~/.local/state/claude-memory-polarity)",
].join("\n");

/**
 * `pio` is the propagation transport (ssh tunnel + fetch). When given, it also wires the
 * sweep's BackfillDeps.propagate seam (N-1) for --sweep and for --verify's final sweep.
 */
export async function runCli(argv: string[], deps: BackfillDeps, pio?: PropagateIo): Promise<RunResult> {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    deps.err(`[polarity-backfill] refused: ${parsed.error}`);
    deps.err(USAGE);
    return { code: EXIT.USAGE, reason: parsed.error };
  }
  const { command, options } = parsed.args;
  if (pio && !deps.propagate && (command.kind === "sweep" || command.kind === "verify")) {
    deps = { ...deps, propagate: createPropagateSeam(deps, pio, options) };
  }
  switch (command.kind) {
    case "help":
      deps.out(USAGE);
      return { code: EXIT.OK };
    case "dry_run":
      return runDryRun(deps, options);
    case "write":
      return runWrite(deps, options, { approval: command.approval, manifestPath: command.manifest, canary: command.canary,
        ...(command.canaryExclude !== undefined ? { canaryExclude: command.canaryExclude } : {}) });
    case "resume":
      return runResume(deps, options, command.runId);
    case "verify":
      return runVerify(deps, options, command.runId);
    case "rollback":
      return runRollback(deps, options, { snapshotPath: command.snapshot, snapshotSha: command.snapshotSha, dryRun: command.dryRun });
    case "sweep":
      return runSweep(deps, options, { dryRun: command.dryRun });
    case "approve_sweep":
      return approveSweep(deps, options, { configSha: command.configSha, approverWords: command.approverWords, decisionId: command.decisionId });
    case "propagate":
      if (!pio) {
        deps.err("[polarity-backfill] refused: propagation transport not configured");
        return { code: EXIT.REFUSED, reason: "propagation transport not configured" };
      }
      return runPropagate(deps, pio, options, { target: command.target, op: command.op });
  }
}

// ── Default (production) dependencies ──────────────────────────────────────
// Optional secret redactor used on report samples: the executable BPM_REDACTOR_PATH
// names (a stdin -> stdout filter). Unset or absent = fail closed (no samples).
// Folder the dry-run report is written to (BPM_POLARITY_REPORT_DIR). When it does not
// exist the report is written into the run directory instead.
export const REPORT_DIR_REL = [".config", "bulletproof-memory", "reports"];

/** Lines of `ps -ww -axo args=` that are model runners; nothing else is kept. */
export function filterRunnerArgv(psOutput: string): string[] {
  return psOutput.split("\n").map((l) => l.trim()).filter((l) => /(?:^|\/)(?:llama-server|ollama)\b/.test(l) && /sha256-[0-9a-f]{64}/i.test(l));
}

/**
 * The code state the sweep config binds (review round 2, H3 residual): HEAD, plus
 * "-dirty" when a tracked file under GIT_STATE_PATHS (the src/ and committed dist/ the
 * job runs, and its package manifests) differs from it. "-dirty" fails TOOL_GIT_SHA_RE,
 * so no approval binds an uncommitted tree. Scoped to code: the deploy checkout's
 * .conductor/change-log.jsonl is rewritten by hooks and must not block approval.
 */
export const GIT_STATE_PATHS = ["src", "dist", "package.json", "package-lock.json"] as const;

export function describeGitState(head: string, porcelainStatus: string): string {
  const sha = head.trim();
  return porcelainStatus.trim().length > 0 ? `${sha}-dirty` : sha;
}

function execText(file: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err); else resolve(String(stdout));
    });
  });
}

/**
 * Review L7: the redactor child gets a minimal env, never the Qdrant key, PG password or
 * anything else the wrapper exported. PYTHONUTF8 / PYTHONIOENCODING keep a Python redactor's
 * stdin/stdout UTF-8 without a locale.
 */
export function redactorEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" };
  if (env.HOME !== undefined) out.HOME = env.HOME;
  return out;
}

/**
 * True when the kernel can exec `path` itself: the file starts with `#!` or with a native
 * binary magic number (ELF, Mach-O, Mach-O universal). Anything else is refused before the
 * spawn, because what happens next depends on the platform: macOS fails with ENOEXEC, but
 * on Linux the C library's execvp falls back to running the file with /bin/sh, so a file
 * that is not a program would be run as shell commands. An unreadable file is refused too.
 */
const NATIVE_MAGICS = [
  "7f454c46", // ELF
  "feedface", "feedfacf", "cefaedfe", "cffaedfe", // Mach-O, 32/64-bit, either byte order
  "cafebabe", "bebafeca", "cafebabf", "bfbafeca", // Mach-O universal, 32/64-bit offsets
];

export function isDirectlyExecutable(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const head = Buffer.alloc(4);
    const n = readSync(fd, head, 0, 4, 0);
    if (n >= 2 && head[0] === 0x23 && head[1] === 0x21) return true; // "#!"
    return n === 4 && NATIVE_MAGICS.includes(head.toString("hex"));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* nothing to release */ } }
  }
}

/**
 * stdin -> stdout through the BPM_REDACTOR_PATH executable (P2), run directly with no
 * arguments. Fails closed (null): a file the kernel cannot exec itself (a script without
 * a `#!` line: refused by isDirectlyExecutable on every platform, never handed to a
 * shell), a non-zero exit, a spawn failure, or a run longer than `timeoutMs`, which is
 * sent SIGTERM and, when it is still running `graceMs` later, SIGKILL.
 */
export function spawnRedactor(executable: string, timeoutMs = 10_000, graceMs = 2_000): (text: string) => Promise<string | null> {
  return (text) => new Promise((resolve) => {
    let settled = false;
    const done = (v: string | null) => { if (!settled) { settled = true; resolve(v); } };
    if (!isDirectlyExecutable(executable)) { done(null); return; }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable, [], { stdio: ["pipe", "pipe", "ignore"], env: redactorEnv(process.env) });
    } catch {
      done(null);
      return;
    }
    const chunks: Buffer[] = [];
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      // Too slow: the sample is dropped whatever the filter does next.
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => { child.kill("SIGKILL"); done(null); }, graceMs);
    }, timeoutMs);
    const stop = () => { clearTimeout(timer); if (killTimer) clearTimeout(killTimer); };
    child.stdout!.on("data", (b: Buffer) => chunks.push(b));
    child.on("error", () => { stop(); done(null); });
    child.on("close", (code) => {
      stop();
      done(code === 0 && !timedOut ? Buffer.concat(chunks).toString("utf8") : null);
    });
    child.stdin!.on("error", () => { /* surfaced through close */ });
    child.stdin!.end(text);
  });
}

export function fetchQdrantTransport(baseUrl: string, apiKeyName = "QDRANT_API_KEY"): QdrantTransport {
  return async (method, path, body) => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const key = process.env[apiKeyName];
    if (key) headers["api-key"] = key;
    const res = await fetch(`${baseUrl}${path}`, {
      method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
      redirect: "error", // a request carrying the key never follows a redirect
    });
    let json: unknown = null;
    try { json = await res.json(); } catch { json = null; }
    return { status: res.status, json };
  };
}

export async function createDefaultDeps(): Promise<BackfillDeps> {
  const home = homedir();
  const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const ollamaUrl = process.env.OLLAMA_URL || "http://localhost:11434";
  const qdrantUrl = process.env.QDRANT_URL || "http://localhost:6333";
  const redactorPath = process.env.BPM_REDACTOR_PATH || "";
  let gateLogs: GateLog[];
  try {
    gateLogs = parseGateLogs(process.env.BPM_GATE_LOGS);
  } catch (err) {
    process.stderr.write(`[polarity-backfill] ${(err as Error).message}\n`);
    throw err;
  }
  return {
    qdrant: fetchQdrantTransport(qdrantUrl),
    pg: defaultColdStore,
    classify: (content, o) => classifyPolarity(content, { timeoutMs: o.timeoutMs, bypassCap: true, ollamaUrl }),
    appendAudit: async (action, details) => {
      const { logAudit } = await import("./index.js");
      return logAudit(action, details);
    },
    clock: () => new Date(),
    fs: nodeBackfillFs,
    redactor: redactorPath && (await exists(nodeBackfillFs, redactorPath)) ? spawnRedactor(redactorPath) : null,
    modelChain: async () => {
      let runnerArgv: string[] = [];
      try { runnerArgv = filterRunnerArgv(await execText("/bin/ps", ["-ww", "-axo", "args="], 5000)); } catch { runnerArgv = []; }
      return checkPolarityModelChain({ ollamaUrl, runnerArgv });
    },
    gateCounter: (_gate, path, needle) => countNeedleLines(nodeBackfillFs, path, needle),
    gateLogs,
    gitSha: async () => {
      try {
        const head = await execText("/usr/bin/git", ["-C", repoRoot, "rev-parse", "HEAD"], 5000);
        const status = await execText("/usr/bin/git", ["-C", repoRoot, "status", "--porcelain", "--untracked-files=no", "--", ...GIT_STATE_PATHS], 5000);
        return describeGitState(head, status);
      } catch { return "unknown"; }
    },
    ollamaUrl, qdrantUrl, home, repoRoot,
    propagateTargets: TARGET_NAMES,
    uid: typeof process.getuid === "function" ? process.getuid() : -1,
    fixtures: {
      scored: join(repoRoot, "tests", "fixtures", "polarity-classifier.json"),
      adversarial: join(repoRoot, "tests", "fixtures", "polarity-classifier-adversarial.json"),
    },
    reportDir: process.env.BPM_POLARITY_REPORT_DIR || join(home, ...REPORT_DIR_REL),
    out: (l) => process.stdout.write(`${l}\n`),
    err: (l) => process.stderr.write(`${l}\n`),
  };
}

/**
 * The production propagation transport: real ssh/lsof/ps through polarity-tunnel.ts, global
 * fetch. C-POL-14h: redirect "error" is forced here too, whatever the caller passed, so a
 * replica's 3xx can never send the api-key or a payload body to a second URL.
 */
export function defaultPropagateIo(deps: BackfillDeps): PropagateIo {
  const fetchImpl: FetchLike = (url, init) => fetch(url, { ...init, redirect: "error" });
  return { tunnel: defaultTunnelIo(deps.home, deps.uid), fetchImpl };
}

const isDirectRun = (() => {
  try {
    const entry = process.argv[1] ? new URL(`file://${process.argv[1]}`).href : "";
    return import.meta.url === entry;
  } catch {
    return false;
  }
})();
if (isDirectRun) {
  createDefaultDeps()
    .then((deps) => runCli(process.argv.slice(2), deps, defaultPropagateIo(deps)))
    .then((r) => process.exit(r.code))
    .catch(() => { process.stderr.write("[polarity-backfill] fatal error\n"); process.exit(EXIT.REFUSED); });
}
