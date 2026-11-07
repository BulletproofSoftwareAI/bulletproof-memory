// Hermetic fakes for the propagation tests (spec rev 3.6, 6.11; 9.1 `polarity-tunnel` and
// `polarity-propagate` rows). Nothing here opens a socket, runs ssh, lsof or ps, or reaches
// a replica: FakeTunnelIo answers spawn/execFile/kill from an in-memory listener table,
// and the fetch stub routes each request by port to an in-memory FakeQdrant "replica".
//
// QA-10: the injected target table uses ports nothing ever binds (46334/46335), never the
// production 16334/16335 that the hourly sweep uses on the same machine.
//
// OD-39: each fake replica answers `GET /` with Qdrant's root document; its version is
// `stub.versions` (by port), which defaults to the version the harness's filter record holds.

import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync, unlinkSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { nodeBackfillFs, type BackfillFs } from "../../src/polarity-backfill-io.js";
import { PROPAGATE_TARGETS, PROPAGATE_ALLOWLIST, type TargetName, type TargetTable } from "../../src/polarity-targets.js";
import type { ChildLike, TunnelIo, FetchLike } from "../../src/polarity-tunnel.js";
import type { PropagateIo } from "../../src/polarity-propagate.js";
import { FakeQdrant, makeHarness, type Harness } from "./polarity-backfill-fakes.js";
import type { BackfillDeps, BackfillOptions } from "../../src/polarity-backfill.js";

export const TEST_TABLE: TargetTable = {
  replica1: { ...PROPAGATE_TARGETS.replica1, localPort: 46334 },
  replica2: { ...PROPAGATE_TARGETS.replica2, localPort: 46335 },
};
export const KEYS: Record<TargetName, string> = { replica1: "KEY-replica1-aaaaaaaaaaaa", replica2: "KEY-replica2-bbbbbbbbbbbb" };

export class FakeChild extends EventEmitter implements ChildLike {
  exitCode: number | null = null;
  signalCode: string | null = null;
  constructor(readonly pid: number, private readonly io: FakeTunnelIo, private readonly port: number) { super(); }
  kill(sig: NodeJS.Signals = "SIGTERM"): boolean {
    this.io.log.push(`child.kill:${this.pid}:${sig}`);
    if (this.exitCode !== null || this.signalCode !== null) return false;
    this.signalCode = sig;
    this.io.unbind(this.port, this.pid);
    this.emit("exit", null, sig);
    return true;
  }
  /** The ssh process exits on its own (emits `exit`). */
  die(code = 255): void {
    this.exitCode = code;
    this.io.unbind(this.port, this.pid);
    this.emit("exit", code, null);
  }
}

export type SpawnMode = "bind" | "none" | "foreign" | "die";
const KEY_FILE_RE = /(replica1|replica2)-qdrant\.key$/;

export class FakeTunnelIo implements TunnelIo {
  t = 1_000_000;
  readonly listeners = new Map<number, number[]>();
  /** Ordered trace of every OS-level call: lsof:<port>, ps:<pid>, kill:<pid>:<sig>, spawn:<alias>. */
  readonly log: string[] = [];
  readonly kills: Array<[number, string]> = [];
  readonly spawns: string[][] = [];
  readonly children: FakeChild[] = [];
  readonly psTable = new Map<number, string>();
  readonly readPaths: string[] = [];
  readonly cleanupFns = new Set<() => void>();
  nextPid = 5000;
  spawnMode: SpawnMode = "bind";
  /** A stale-cleanup SIGTERM frees the port. */
  killFrees = true;
  /** Overrides an lsof answer (raw stdout + code) when set. */
  lsofOverride: ((port: number) => { code: number; stdout: string } | null) | null = null;
  lstatUidFor: Map<string, number> = new Map();
  fs: BackfillFs;

  constructor(readonly home: string, readonly uid: number, public targets: TargetTable = TEST_TABLE) {
    const self = this;
    this.fs = {
      ...nodeBackfillFs,
      readFile: async (p) => {
        self.readPaths.push(p);
        const k = KEY_FILE_RE.exec(p);
        if (k) self.log.push(`keyread:${k[1]}`);
        return nodeBackfillFs.readFile(p);
      },
      lstat: async (p) => {
        const st = await nodeBackfillFs.lstat(p);
        const uid = self.lstatUidFor.get(p);
        return uid === undefined ? st : Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid });
      },
    };
  }

  unbind(port: number, pid: number): void {
    const l = (this.listeners.get(port) ?? []).filter((x) => x !== pid);
    if (l.length === 0) this.listeners.delete(port); else this.listeners.set(port, l);
  }

  spawnImpl(cmd: string, args: readonly string[]): ChildLike {
    this.spawns.push([cmd, ...args]);
    this.log.push(`spawn:${args[args.length - 1]}`);
    const fwd = args[args.indexOf("-L") + 1] ?? "";
    const port = Number(fwd.split(":")[1]);
    const c = new FakeChild(this.nextPid++, this, port);
    this.children.push(c);
    this.psTable.set(c.pid, `${this.uid} ${[cmd, ...args].join(" ")}`);
    if (this.spawnMode === "bind") this.listeners.set(port, [c.pid]);
    if (this.spawnMode === "foreign") this.listeners.set(port, [9999]);
    if (this.spawnMode === "die") c.exitCode = 255;
    return c;
  }

  async execFileImpl(file: string, args: readonly string[]): Promise<{ code: number; stdout: string }> {
    if (file === "/usr/sbin/lsof") {
      const port = Number(String(args.find((a) => a.startsWith("-iTCP:"))).slice("-iTCP:".length));
      this.log.push(`lsof:${port}`);
      const o = this.lsofOverride?.(port);
      if (o) return o;
      const pids = this.listeners.get(port) ?? [];
      return pids.length > 0 ? { code: 0, stdout: pids.join("\n") + "\n" } : { code: 1, stdout: "" };
    }
    if (file === "/bin/ps") {
      const pid = Number(args[args.length - 1]);
      this.log.push(`ps:${pid}`);
      const row = this.psTable.get(pid);
      return row ? { code: 0, stdout: `  ${row}\n` } : { code: 1, stdout: "" };
    }
    throw new Error(`fake io: unexpected execFile ${file}`);
  }

  kill(pid: number, signal: "SIGTERM"): void {
    this.kills.push([pid, signal]);
    this.log.push(`kill:${pid}:${signal}`);
    if (this.killFrees) for (const port of [...this.listeners.keys()]) this.unbind(port, pid);
  }
  async sleep(ms: number): Promise<void> { this.t += ms; }
  now(): number { return this.t; }
  unlinkSync(p: string): void { try { unlinkSync(p); } catch { /* gone */ } }
  registerCleanup(fn: () => void): () => void {
    this.cleanupFns.add(fn);
    return () => { this.cleanupFns.delete(fn); };
  }
  /** OS-level calls other than reads: lsof, ps, kill, spawn. */
  osCalls(): string[] { return this.log.filter((l) => /^(lsof|ps|kill|spawn):/.test(l)); }
  keyReads(): string[] { return this.readPaths.filter((p) => KEY_FILE_RE.test(p)); }
}

export interface FetchCall { url: string; port: number; method: string; path: string; headers: Record<string, string>; body: any; redirect: unknown }

/** A real WHATWG Response carrying `json` (C-POL-14i: the client reads the body stream). */
export function jsonResponse(status: number, json: unknown): Response {
  return new Response(json === undefined ? null : JSON.stringify(json), { status, headers: { "content-type": "application/json" } });
}
export interface FetchStub {
  fetchImpl: FetchLike;
  calls: FetchCall[];
  /** OD-39: the `version` each replica's `GET /` reports, by port. */
  versions: Map<number, string>;
  /** Runs before routing; may return a canned response, or throw (transport error). */
  hook: ((c: FetchCall) => { status: number; json: unknown } | void | Promise<{ status: number; json: unknown } | void>) | null;
}

export function makeFetch(byPort: Map<number, FakeQdrant>, versions: Map<number, string> = new Map()): FetchStub {
  const stub: FetchStub = {
    calls: [],
    versions,
    hook: null,
    fetchImpl: async (url, init) => {
      const u = new URL(url);
      const c: FetchCall = { url, port: Number(u.port), method: init.method, path: u.pathname + u.search, headers: { ...init.headers },
        body: init.body === undefined ? undefined : JSON.parse(init.body), redirect: init.redirect };
      stub.calls.push(c);
      if (stub.hook) {
        const canned = await stub.hook(c);
        if (canned) return canned instanceof Response ? canned : jsonResponse(canned.status, canned.json);
      }
      const q = byPort.get(c.port);
      if (!q) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
      if (c.method === "GET" && c.path === "/") {                                // Qdrant's root document
        const version = stub.versions.get(c.port);
        return jsonResponse(200, { title: "qdrant - vector search engine", version, commit: "0000000" });
      }
      if (c.method !== "POST") throw new Error(`fake fetch: unexpected ${c.method} ${c.path}`);
      const r = await q.transport("POST", c.path, c.body);
      return jsonResponse(r.status, r.json);
    },
  };
  return stub;
}

export interface PropHarness extends Harness {
  io: FakeTunnelIo;
  pio: PropagateIo;
  fetch: FetchStub;
  replica1: FakeQdrant;
  replica2: FakeQdrant;
  replica(t: TargetName): FakeQdrant;
  popts: BackfillOptions;
  keyPath(t: TargetName): string;
  recordPath(t: TargetName): string;
  /** Writes the filter record; `recorded_at` defaults to one hour before the harness clock. A key set to undefined is omitted. */
  writeRecord(t: TargetName, over?: Record<string, unknown>): void;
  /** OD-39: sets the version the target's `GET /` reports. */
  setLiveVersion(t: TargetName, v: string): void;
}

export const RECORD_VERSION: Record<TargetName, string> = { replica1: "1.19.1", replica2: "1.17.1" };
export const RECORD = (t: TargetName, recordedAt: string): Record<string, unknown> => ({
  target: t, qdrant_version: RECORD_VERSION[t],
  p3_filter_selector: "supported", p3b: "enforced", p17_forwarding: "ok",
  recorded_at: recordedAt, probe_record: "docs/analysis/2026-10-10-memory-polarity-probe-record.md",
});

export function makePropHarness(over: Partial<BackfillDeps> = {}, keys: Record<TargetName, string> = KEYS): PropHarness {
  const h = makeHarness(over);
  const stateDir = h.stateDir;
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  const keyPath = (t: TargetName) => join(h.home, TEST_TABLE[t].keyFile);
  for (const t of ["replica1", "replica2"] as const) {
    mkdirSync(dirname(keyPath(t)), { recursive: true });
    writeFileSync(keyPath(t), `# key file\n${TEST_TABLE[t].keyVar}=${keys[t]}\n`, { mode: 0o600 });
    chmodSync(keyPath(t), 0o600);
  }
  const recordPath = (t: TargetName) => join(stateDir, `filter-probe-${t}.json`);
  const writeRecord = (t: TargetName, o: Record<string, unknown> = {}) => {
    const recordedAt = new Date(h.now.d.getTime() - 3600_000).toISOString();
    writeFileSync(recordPath(t), JSON.stringify({ ...RECORD(t, recordedAt), ...o }), { mode: 0o600 });
    chmodSync(recordPath(t), 0o600);
  };
  writeRecord("replica1"); writeRecord("replica2");
  const replica1 = new FakeQdrant(); const replica2 = new FakeQdrant();
  for (const q of [replica1, replica2]) for (const c of PROPAGATE_ALLOWLIST) q.ensure(c);
  const io = new FakeTunnelIo(h.home, h.deps.uid);
  const fetch = makeFetch(new Map([[TEST_TABLE.replica1.localPort, replica1], [TEST_TABLE.replica2.localPort, replica2]]),
    new Map([[TEST_TABLE.replica1.localPort, RECORD_VERSION.replica1], [TEST_TABLE.replica2.localPort, RECORD_VERSION.replica2]]));
  const pio: PropagateIo = { tunnel: io, fetchImpl: fetch.fetchImpl };
  return Object.assign(h, {
    io, pio, fetch, replica1, replica2, replica: (t: TargetName) => (t === "replica1" ? replica1 : replica2),
    popts: { ...h.opts, collections: [...PROPAGATE_ALLOWLIST] },
    keyPath, recordPath, writeRecord,
    setLiveVersion: (t: TargetName, v: string) => { fetch.versions.set(TEST_TABLE[t].localPort, v); },
  });
}
