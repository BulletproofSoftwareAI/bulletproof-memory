// Memory polarity propagation: ssh tunnel lifecycle, key-file read and the allowlisted
// target client. Spec docs/specs/2026-10-10-memory-polarity-architecture.md rev 3.6,
// sections 6.11.2-6.11.4 (task T19). Runs only on the primary host.
//
// Every OS call goes through TunnelIo (spawn, execFile, kill, fs, clock), so the tests
// drive it with fakes and no real ssh, tunnel or replica.
//
// CISO conditions carried by this file:
//   C-POL-13b the listener on the local port must be proven to be OUR ssh child (lsof
//             shows exactly [child.pid]) before the key file is even opened.
//   C-POL-13c fixed ssh argv: BatchMode, ExitOnForwardFailure, -N, a 127.0.0.1-only bind,
//             no multiplexing (ControlMaster=no, ControlPath=none), and never
//             StrictHostKeyChecking=no or UserKnownHostsFile=/dev/null.
//   C-POL-13d the key file is a regular file owned by us with no group/other bits; its
//             value lives only in a closure of the client: never argv, env, log,
//             manifest, audit detail or thrown message.
//   C-POL-13e a transport error mid-run is never retried in-run; the caller checkpoints,
//             closes the tunnel and exits non-zero.
//   C-POL-14g the client allows only POST to points/scroll|count|payload|payload/delete of
//             a propagate-allowlisted collection, plus exactly one read: GET / with no
//             body and no query string (OD-39, the live version check). Payload bodies
//             carry only the three polarity keys. Everything else, including any other GET,
//             throws before sending, and the client never follows a redirect.
//   C-POL-14h every request is sent with redirect: "error", so fetch itself refuses a
//             redirect before any second request (the allowlist checks only the first hop);
//             any 3xx that still reaches the client is a refusal (HTTP 3xx, content-free).
//   C-POL-14i response bodies are read with a byte cap and refused (fail closed) over it,
//             by Content-Length and by bytes read, without buffering the rest: 64 KiB for
//             GET /, and for POST a cap sized to the largest legitimate scroll page.
//   C-POL-27a stale-tunnel cleanup runs only while this process holds <state>/lock.
//   C-POL-27b exact matching: pidfile (regular, ours, 0600, one strict integer > 1), ps
//             uid and args EXACTLY equal to our argv, and that pid the only listener.
//   C-POL-27c exactly one SIGTERM (never SIGKILL, never a negative pid), then step 1 again.
//   C-POL-27e before every request the child must still be alive; its exit event aborts
//             the run through the C-POL-13e path.

import { spawn, execFile } from "node:child_process";
import { unlinkSync as nodeUnlinkSync } from "node:fs";
import { join } from "node:path";
import {
  POLARITY_WRITE_KEYS, isDeniedCollection, writePrivateFile, nodeBackfillFs,
  type BackfillFs, type LockHandle, type QdrantResponse,
} from "./polarity-backfill-io.js";
import {
  PROPAGATE_TARGETS, PROPAGATE_ALLOWLIST, VERSION_RE, targetUrl,
  type TargetName, type TargetSpec, type TargetTable,
} from "./polarity-targets.js";
import { SCROLL_LIMIT } from "./polarity-backfill.js";

// ── IO seam ────────────────────────────────────────────────────────────────
export interface ChildLike {
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: "exit", listener: (...args: unknown[]) => void): unknown;
}

export interface TunnelIo {
  spawnImpl(cmd: string, args: readonly string[]): ChildLike;
  /** Never rejects: a non-zero exit is `code`, a spawn failure or timeout is code -1. */
  execFileImpl(file: string, args: readonly string[]): Promise<{ code: number; stdout: string }>;
  kill(pid: number, signal: "SIGTERM"): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  fs: BackfillFs;
  /** Synchronous, for the process `exit` handler. */
  unlinkSync(path: string): void;
  /** Registers fn for process exit, SIGINT and SIGTERM; returns the unregister function. */
  registerCleanup(fn: () => void): () => void;
  uid: number;
  home: string;
  /** Tests inject a table whose ports nothing binds (QA-10). Production: PROPAGATE_TARGETS. */
  targets: TargetTable;
}

export const SSH_BIN = "/usr/bin/ssh";
export const LSOF_BIN = "/usr/sbin/lsof";
export const PS_BIN = "/bin/ps";
export const PROOF_POLL_MS = 200;
export const PROOF_TIMEOUT_MS = 10_000;
export const STALE_WAIT_MS = 5_000;

// ── 6.11.2 step 3: the argv (C-POL-13c) ────────────────────────────────────
export function sshArgv(spec: TargetSpec): string[] {
  return [
    "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-o", "ConnectTimeout=15",
    "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2",
    "-o", "ControlMaster=no", "-o", "ControlPath=none",
    "-N", "-L", `127.0.0.1:${spec.localPort}:${spec.remoteHost}:${spec.remotePort}`, spec.sshAlias,
  ];
}
/** What `ps -ww -o args=` prints for our child: the argv joined by single spaces. */
export function expectedPsArgs(spec: TargetSpec): string {
  return [SSH_BIN, ...sshArgv(spec)].join(" ");
}

export const pidfilePath = (stateDir: string, t: TargetName): string => join(stateDir, `tunnel-${t}.pid`);

// ── 6.11.2 step 1 ──────────────────────────────────────────────────────────
export type Listeners = { ok: true; pids: number[] } | { ok: false };
const STRICT_PID = /^[1-9][0-9]{0,9}$/;

export async function listenerPids(io: TunnelIo, port: number): Promise<Listeners> {
  const r = await io.execFileImpl(LSOF_BIN, ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]);
  const lines = r.stdout.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  if (r.code === 1 && lines.length === 0) return { ok: true, pids: [] };
  if (r.code !== 0 || lines.length === 0 || lines.some((l) => !STRICT_PID.test(l))) return { ok: false };
  return { ok: true, pids: [...new Set(lines.map(Number))] };
}

// ── 6.11.2 step 2 (B-3, C-POL-27b/c) ──────────────────────────────────────
type Step = { ok: true } | { ok: false; reason: string };

/** Content of the pidfile: exactly one strict decimal integer > 1, optional single trailing \n. */
export function parsePidfile(text: string): number | null {
  const m = /^([1-9][0-9]{0,9})\n?$/.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 1 ? n : null;
}

async function cleanupStale(io: TunnelIo, t: TargetName, stateDir: string, port: number, pids: number[]): Promise<Step> {
  const held: Step = { ok: false, reason: `tunnel: port ${port} held by another process` };
  const spec = io.targets[t];
  const pf = pidfilePath(stateDir, t);
  let st;
  try { st = await io.fs.lstat(pf); } catch { return held; }
  if (st.isSymbolicLink() || !st.isFile() || st.uid !== io.uid || (st.mode & 0o077) !== 0) return held;
  let pid: number | null;
  try { pid = parsePidfile((await io.fs.readFile(pf)).toString("utf8")); } catch { return held; }
  if (pid === null) return held;
  if (pids.length !== 1 || pids[0] !== pid) return held;                        // the ONLY listener
  const ps = await io.execFileImpl(PS_BIN, ["-ww", "-o", "uid=,args=", "-p", String(pid)]);
  if (ps.code !== 0) return held;
  const lines = ps.stdout.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length !== 1) return held;
  const m = /^\s*(\d+)\s+(.*?)\s*$/.exec(lines[0]);
  if (!m || Number(m[1]) !== io.uid || m[2] !== expectedPsArgs(spec)) return held;   // exact, not "contains"
  io.kill(pid, "SIGTERM");                                                         // exactly one signal
  const deadline = io.now() + STALE_WAIT_MS;
  for (;;) {
    const again = await listenerPids(io, port);
    if (!again.ok) return held;
    if (again.pids.length === 0) break;
    if (io.now() >= deadline) return held;
    await io.sleep(PROOF_POLL_MS);
  }
  try { await io.fs.unlink(pf); } catch { /* already gone */ }
  return { ok: true };
}

// ── The tunnel ─────────────────────────────────────────────────────────────
export interface Tunnel {
  readonly target: TargetName;
  readonly port: number;
  /** C-POL-27e: exitCode and signalCode both null, and no exit event seen. */
  alive(): boolean;
  onExit(cb: () => void): void;
  close(): Promise<void>;
}

export type OpenResult = { ok: true; tunnel: Tunnel } | { ok: false; reason: string };

/**
 * 6.11.2 steps 1-5. Precondition (C-POL-27a): this process holds <state>/lock. Returns
 * only after the ownership proof; on any failure the child is killed, the pidfile removed,
 * and no key byte has been read.
 */
export async function openTunnel(io: TunnelIo, t: TargetName, stateDir: string, lock: LockHandle): Promise<OpenResult> {
  if (!(await lock.isHeld())) return { ok: false, reason: "tunnel: refused, <state>/lock is not held by this run (C-POL-27a)" };
  const spec = io.targets[t];
  const port = spec.localPort;
  const pre = await listenerPids(io, port);
  if (!pre.ok) return { ok: false, reason: `tunnel: port ${port} held by another process` };
  if (pre.pids.length > 0) {
    const c = await cleanupStale(io, t, stateDir, port, pre.pids);
    if (!c.ok) return c;
  }
  const pf = pidfilePath(stateDir, t);
  let child: ChildLike;
  try { child = io.spawnImpl(SSH_BIN, sshArgv(spec)); } catch { return { ok: false, reason: "tunnel: ssh did not start" }; }
  let exited = false;
  const exitCbs: Array<() => void> = [];
  child.once("exit", () => { exited = true; for (const cb of exitCbs.splice(0)) { try { cb(); } catch { /* abort path only */ } } });
  const alive = (): boolean => !exited && child.exitCode === null && child.signalCode === null;
  let closed = false;
  let unregister: () => void = () => {};
  const killChild = (): void => { if (alive()) { try { child.kill("SIGTERM"); } catch { /* gone */ } } };
  const syncCleanup = (): void => { killChild(); try { io.unlinkSync(pf); } catch { /* gone */ } };
  unregister = io.registerCleanup(syncCleanup);
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    killChild();
    unregister();
    try { await io.fs.unlink(pf); } catch { /* gone */ }
  };
  const pid = child.pid;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1) {
    await close();
    return { ok: false, reason: "tunnel: ssh did not start" };
  }
  try {
    await writePrivateFile(io.fs, pf, `${pid}\n`);
  } catch {
    await close();
    return { ok: false, reason: "tunnel: pidfile not written" };
  }
  // Step 4: the ownership proof.
  const deadline = io.now() + PROOF_TIMEOUT_MS;
  for (;;) {
    if (!alive()) { await close(); return { ok: false, reason: "tunnel: ssh exited before the ownership proof" }; }
    const l = await listenerPids(io, port);
    if (!l.ok) { await close(); return { ok: false, reason: "tunnel: ownership proof failed (lsof)" }; }
    if (l.pids.length === 1 && l.pids[0] === pid && alive()) break;
    if (l.pids.length > 0) { await close(); return { ok: false, reason: `tunnel: port ${port} listener is not our ssh child` }; }
    if (io.now() >= deadline) { await close(); return { ok: false, reason: "tunnel: ownership proof timed out" }; }
    await io.sleep(PROOF_POLL_MS);
  }
  return {
    ok: true,
    tunnel: {
      target: t, port, alive,
      onExit: (cb) => { if (exited) cb(); else exitCbs.push(cb); },
      close,
    },
  };
}

// ── 6.11.3 key file (C-POL-13d) ────────────────────────────────────────────
type KeyResult = { ok: true; key: string } | { ok: false; reason: string };
const KEY_VALUE_RE = /^[\x21-\x7e]{8,512}$/;

async function readTargetKey(io: TunnelIo, spec: TargetSpec): Promise<KeyResult> {
  const refused = (why: string): KeyResult => ({ ok: false, reason: `key file ~/${spec.keyFile}: ${why}; zero requests sent (C-POL-13d)` });
  const path = join(io.home, spec.keyFile);
  let st;
  try { st = await io.fs.lstat(path); } catch { return refused("missing"); }
  if (st.isSymbolicLink() || !st.isFile()) return refused("not a regular file");
  if (st.uid !== io.uid) return refused("not owned by the invoking uid");
  if ((st.mode & 0o077) !== 0) return refused("mode must be 0600");
  let text: string;
  try { text = (await io.fs.readFile(path)).toString("utf8"); } catch { return refused("unreadable"); }
  const prefix = `${spec.keyVar}=`;
  const hits = text.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.startsWith(prefix));
  if (hits.length !== 1) return refused(`expected exactly one ${spec.keyVar}= line`);
  const value = hits[0].slice(prefix.length).trim();
  if (!KEY_VALUE_RE.test(value)) return refused(`${spec.keyVar} value is malformed`);
  return { ok: true, key: value };
}

// ── 6.11.4 request allowlist (C-POL-14g, C-POL-14b) ────────────────────────
export type TargetTransport = (method: string, path: string, body: unknown) => Promise<QdrantResponse>;

const TARGET_PATH_RE = /^\/collections\/([A-Za-z0-9_]{1,64})\/points\/(scroll|count|payload|payload\/delete)(\?wait=true)?$/;
/** OD-39: the one allowed read outside points/*: Qdrant's root, which returns its version. */
export const TARGET_VERSION_PATH = "/";

export class TargetRequestRefused extends Error {
  constructor(why: string) { super(`polarity target request refused before sending: ${why}`); this.name = "TargetRequestRefused"; }
}
export class TargetTransportError extends Error {
  constructor(readonly kind: string) { super(`polarity target transport: ${kind}`); this.name = "TargetTransportError"; }
}

function onlyKeys(o: unknown, allowed: readonly string[]): boolean {
  return o !== null && typeof o === "object" && !Array.isArray(o) && Object.keys(o).every((k) => allowed.includes(k));
}

/** Throws (before any byte is sent) for anything outside 6.11.4. */
export function checkTargetRequest(method: string, path: string, body: unknown, collections: readonly string[]): void {
  if (method === "GET") {
    // OD-39: exactly `GET /`, no query string, no body. Any other GET is refused.
    if (path !== TARGET_VERSION_PATH) throw new TargetRequestRefused("path not allowlisted");
    if (body !== undefined) throw new TargetRequestRefused("GET / takes no body");
    return;
  }
  if (method !== "POST") throw new TargetRequestRefused(`method ${method.slice(0, 10)}`);
  const m = TARGET_PATH_RE.exec(path);
  if (!m) throw new TargetRequestRefused("path not allowlisted");
  const c = m[1];
  if (isDeniedCollection(c) || !PROPAGATE_ALLOWLIST.includes(c) || !collections.includes(c)) {
    throw new TargetRequestRefused(`collection ${c} not allowlisted`);
  }
  const op = m[2];
  const b = body as Record<string, unknown> | null;
  if (op === "payload") {
    if (!onlyKeys(b, ["payload", "filter"]) || !onlyKeys(b!.payload, POLARITY_WRITE_KEYS) || Object.keys(b!.payload as object).length === 0) {
      throw new TargetRequestRefused("set-payload body may carry only polarity, polarity_source, polarity_backfill_run");
    }
  } else if (op === "payload/delete") {
    const keys = b?.keys;
    if (!onlyKeys(b, ["keys", "filter"]) || !Array.isArray(keys) || keys.length === 0
      || keys.some((k) => !(POLARITY_WRITE_KEYS as readonly unknown[]).includes(k))) {
      throw new TargetRequestRefused("delete-payload keys may be only polarity, polarity_source, polarity_backfill_run");
    }
  }
}

function transportKind(err: unknown): string {
  const e = err as { name?: unknown; code?: unknown; cause?: { code?: unknown; name?: unknown; message?: unknown } } | null;
  // C-POL-14h: undici rejects a redirect under redirect: "error" with this fixed cause message.
  if (e?.cause?.message === "unexpected redirect") return "redirect_refused";
  const code = typeof e?.cause?.code === "string" ? e.cause.code : typeof e?.code === "string" ? e.code : "";
  if (code === "ECONNREFUSED") return "connection_refused";
  if (code === "ECONNRESET" || code === "EPIPE" || code === "UND_ERR_SOCKET") return "connection_reset";
  if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT" || e?.name === "TimeoutError") return "timeout";
  if (e?.name === "AbortError") return "aborted";
  return "network_error";
}

/** What the client reads of a response (C-POL-14i): a WHATWG `Response` satisfies it. */
export interface FetchResponseLike {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  readonly body: ReadableStream<Uint8Array> | null;
}

/** `body` is absent only for the OD-39 `GET /`. `redirect` is always "error" (C-POL-14h). */
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect: "error" }) =>
  Promise<FetchResponseLike>;

export const TARGET_REQUEST_TIMEOUT_MS = 30_000;
/** C-POL-14i: Qdrant's root document is a few hundred bytes. */
export const TARGET_VERSION_MAX_BYTES = 64 * 1024;
/**
 * C-POL-14i: the largest legitimate response is a scroll page: at most SCROLL_LIMIT (256)
 * points (the target probe sends at most PROBE_CHUNK = 256 ids), with_vector false, and a
 * payload of at most polarity, polarity_source and polarity_backfill_run, a few hundred bytes
 * per point. 4 KiB per point is a ceiling more than ten times that.
 */
export const TARGET_POST_MAX_BYTES = SCROLL_LIMIT * 4096;

/** Cancels a body we will not read; never throws. */
function discard(body: ReadableStream<Uint8Array> | null | undefined): void {
  try { body?.cancel().catch(() => { /* already closed */ }); } catch { /* locked or gone */ }
}

/**
 * C-POL-14i: the JSON body, read with a byte cap. Over the cap (by Content-Length, or by
 * bytes read) throws TargetTransportError("response_too_large") and cancels the stream, so
 * the rest is never buffered. An empty, unparseable or interrupted body is null, as
 * `res.json()` rejecting was before.
 */
export async function readCappedJson(res: FetchResponseLike, maxBytes: number): Promise<unknown> {
  const cl = res.headers?.get("content-length") ?? null;
  if (cl !== null) {
    const t = cl.trim();
    if (!/^[0-9]{1,15}$/.test(t)) { discard(res.body); throw new TargetTransportError("bad_content_length"); }
    if (Number(t) > maxBytes) { discard(res.body); throw new TargetTransportError("response_too_large"); }
  }
  const body = res.body;
  if (body === null || body === undefined) return null;
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      let r: ReadableStreamReadResult<Uint8Array>;
      try { r = await reader.read(); } catch { return null; }
      if (r.done) break;
      if (!(r.value instanceof Uint8Array)) { reader.cancel().catch(() => { /* closed */ }); return null; }
      total += r.value.byteLength;
      if (total > maxBytes) {
        reader.cancel().catch(() => { /* closed */ });
        throw new TargetTransportError("response_too_large");
      }
      parts.push(r.value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* released */ }
  }
  try { return JSON.parse(new TextDecoder("utf-8").decode(Buffer.concat(parts))); } catch { return null; }
}

export interface TargetClient {
  transport: TargetTransport;
  /** Requests handed to fetch (each one passed the allowlist and the alive check). */
  sent(): number;
}

export type ConnectResult = { ok: true; client: TargetClient } | { ok: false; reason: string };

/**
 * 6.11.1 / 6.11.3: the URL and the key are both derived from `tunnel.target` here, in one
 * function, so one replica's key can never be paired with another replica's port. Reads the key only now,
 * after openTunnel's ownership proof. The key stays in this closure.
 */
type AnySignal = ((signals: AbortSignal[]) => AbortSignal) | undefined;

/**
 * Review L2: `base` (the tunnel's exit) or a `ms` timeout, whichever comes first.
 * AbortSignal.any is missing before Node 18.17 / 20.3 (package.json allows 18), and the
 * fallback used to drop the timeout. `done` clears the fallback's timer and listener.
 */
export function abortOrTimeout(base: AbortSignal, ms: number,
  anyImpl: AnySignal | null = (AbortSignal as unknown as { any?: AnySignal }).any): { signal: AbortSignal; done(): void } {
  if (typeof anyImpl === "function") return { signal: anyImpl.call(AbortSignal, [base, AbortSignal.timeout(ms)]), done: () => {} };
  const c = new AbortController();
  const onAbort = (): void => c.abort(base.reason);
  if (base.aborted) c.abort(base.reason); else base.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => c.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), ms);
  (timer as { unref?: () => void }).unref?.();
  return { signal: c.signal, done: () => { clearTimeout(timer); base.removeEventListener("abort", onAbort); } };
}

export async function connectTarget(io: TunnelIo, fetchImpl: FetchLike, tunnel: Tunnel, collections: readonly string[]): Promise<ConnectResult> {
  const spec = io.targets[tunnel.target];
  if (!tunnel.alive()) return { ok: false, reason: "tunnel: ssh child exited before the key read" };
  const k = await readTargetKey(io, spec);
  if (!k.ok) return k;
  const key = k.key;
  const base = targetUrl(tunnel.target, io.targets);
  const abort = new AbortController();
  tunnel.onExit(() => abort.abort());
  let sent = 0;
  const transport: TargetTransport = async (method, path, body) => {
    checkTargetRequest(method, path, body, collections);
    if (!tunnel.alive()) throw new TargetTransportError("tunnel_closed");            // C-POL-27e, synchronously before sending
    const { signal, done } = abortOrTimeout(abort.signal, TARGET_REQUEST_TIMEOUT_MS);
    let res: FetchResponseLike;
    sent++;
    try {
      try {
        // C-POL-14h: redirect "error" on both request forms; fetch never sends a second hop.
        res = await fetchImpl(`${base}${path}`, method === "GET"
          ? { method, headers: { "api-key": key }, signal, redirect: "error" }
          : { method, headers: { "Content-Type": "application/json", "api-key": key }, body: JSON.stringify(body), signal, redirect: "error" });
      } catch (err) {
        throw new TargetTransportError(transportKind(err));
      }
      const status = Number(res.status);
      if (status >= 300 && status <= 399) {                                          // C-POL-14h: never followed
        discard(res.body);
        throw new TargetTransportError(`HTTP ${status} redirect_refused`);
      }
      const json = await readCappedJson(res, method === "GET" ? TARGET_VERSION_MAX_BYTES : TARGET_POST_MAX_BYTES);
      return { status, json };
    } finally {
      done();
    }
  };
  return { ok: true, client: { transport, sent: () => sent } };
}

// ── OD-39 live version read ────────────────────────────────────────────────
export type VersionResult = { ok: true; version: string } | { ok: false; reason: string };

/**
 * Reads the target Qdrant's version with `GET /` through the allowlisted client. Fails
 * closed: a transport error, a non-200 status, an unparseable body or a missing or non
 * x.y.z `version` is a refusal. The reason is content-free (status, error kind, or the
 * version only when it is x.y.z); no response text is echoed.
 */
export async function readTargetVersion(transport: TargetTransport): Promise<VersionResult> {
  const unreadable = (why: string): VersionResult =>
    ({ ok: false, reason: `target Qdrant version unreadable (${why}); propagation refused, fail closed (OD-39)` });
  let res: QdrantResponse;
  try {
    res = await transport("GET", TARGET_VERSION_PATH, undefined);
  } catch (err) {
    return unreadable(err instanceof TargetTransportError ? err.kind : err instanceof TargetRequestRefused ? "request refused" : "request failed");
  }
  if (res.status !== 200) return unreadable(`HTTP ${Number(res.status)}`);
  const j = res.json as { version?: unknown } | null;
  if (j === null || typeof j !== "object" || Array.isArray(j)) return unreadable("response is not a JSON object");
  if (typeof j.version !== "string" || !VERSION_RE.test(j.version)) return unreadable("no x.y.z version in the response");
  return { ok: true, version: j.version };
}

// ── Production IO ──────────────────────────────────────────────────────────
/** A minimal env for ssh: no QDRANT_API_KEY or any other secret the wrapper exported. */
export function sshEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of ["HOME", "PATH", "USER", "LOGNAME", "SSH_AUTH_SOCK", "TMPDIR", "LANG"]) if (env[k] !== undefined) out[k] = env[k];
  return out;
}

export function defaultTunnelIo(home: string, uid: number): TunnelIo {
  return {
    spawnImpl: (cmd, args) => spawn(cmd, [...args], { stdio: "ignore", env: sshEnv(process.env), detached: false }) as unknown as ChildLike,
    execFileImpl: (file, args) => new Promise((resolve) => {
      execFile(file, [...args], { timeout: 5000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
        if (!err) { resolve({ code: 0, stdout: String(stdout) }); return; }
        const code = (err as { code?: unknown }).code;
        resolve({ code: typeof code === "number" ? code : -1, stdout: String(stdout ?? "") });
      });
    }),
    kill: (pid, signal) => { if (Number.isSafeInteger(pid) && pid > 1) process.kill(pid, signal); },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    fs: nodeBackfillFs,
    unlinkSync: (p) => nodeUnlinkSync(p),
    registerCleanup: (fn) => {
      const onExit = (): void => fn();
      const onInt = (): void => { fn(); process.exit(130); };
      const onTerm = (): void => { fn(); process.exit(143); };
      process.once("exit", onExit);
      process.once("SIGINT", onInt);
      process.once("SIGTERM", onTerm);
      return () => { process.off("exit", onExit); process.off("SIGINT", onInt); process.off("SIGTERM", onTerm); };
    },
    uid, home,
    targets: PROPAGATE_TARGETS,
  };
}
