// T19: tunnel lifecycle, stale-tunnel cleanup, key file and target client (spec rev 3.6,
// 6.11.1-6.11.4; 9.1 `polarity-tunnel` row; C-POL-13a-e, B-3, C-POL-27a-e, QA-10).
//
// Unit class. spawn, execFile (lsof, ps), kill, the clock and the fetch to the replica are
// all injected (tests/helpers/polarity-propagate-fakes.ts): no ssh, no tunnel and no
// replica is ever contacted. The one real socket (case b) is a net.createServer bound to
// port 0 on 127.0.0.1, found with the real lsof; the OS picks its port (QA-10).
// The host-contract parity case runs only with POLARITY_HOST_CONTRACT=1.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync, existsSync, writeFileSync, rmSync, symlinkSync, chmodSync, unlinkSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { join } from "node:path";
import { EXIT } from "../src/polarity-backfill.js";
import { parseArgs, runCli, defaultPropagateIo } from "../src/polarity-backfill-cli.js";
import { PROPAGATE_TARGETS, PROPAGATE_ALLOWLIST, REPLICAS_ENV, loadTargetTable, targetUrl, type TargetName } from "../src/polarity-targets.js";
import {
  sshArgv, expectedPsArgs, parsePidfile, sshEnv, defaultTunnelIo, connectTarget, openTunnel, checkTargetRequest,
  TargetTransportError, SSH_BIN, abortOrTimeout, readTargetVersion, TARGET_VERSION_PATH, type FetchLike,
} from "../src/polarity-tunnel.js";
// C-POL-14i exports through the namespace, so a run against an older polarity-tunnel.ts fails
// only the tests that use them.
import * as tunnelMod from "../src/polarity-tunnel.js";
import { runPropagate } from "../src/polarity-propagate.js";
import { acquireLock } from "../src/polarity-backfill-io.js";
import { makePropHarness, TEST_TABLE, KEYS, type PropHarness } from "./helpers/polarity-propagate-fakes.js";
import { skipUnless } from "./helpers/polarity-skip.js";
import { REPO_ROOT } from "./helpers/polarity-backfill-fakes.js";

const dryRun = (h: PropHarness, t: TargetName = "replica1") => runPropagate(h.deps, h.pio, h.popts, { target: t, op: { kind: "dry_run" } });
const pidfile = (h: PropHarness, t: TargetName = "replica1") => join(h.stateDir, `tunnel-${t}.pid`);

/** One point in memories_hot and one in memories_cold, so a dry run sends two target probes. */
function seedOne(h: PropHarness): void {
  h.q.add("memories_hot", "h-1", { content: "x", polarity: "constraint", polarity_source: "backfill_ollama" })
    .add("memories_cold", "c-1", { content: "y", polarity: "preference", polarity_source: "legacy" });
  for (const q of [h.replica1, h.replica2]) q.add("memories_hot", "h-1", { content: "x" }).add("memories_cold", "c-1", { content: "y" });
}

/** Every refusal of 6.11.2 step 2 / 4 and 6.11.3 asserts these three zeros (C-POL-27d). */
function zeroKillsKeysRequests(h: PropHarness): void {
  expect(h.io.kills).toEqual([]);
  expect(h.io.keyReads()).toEqual([]);
  expect(h.fetch.calls).toEqual([]);
}

/** A stale tunnel of ours: pidfile (0600), the only listener, ps uid + args exactly our argv. */
function staleTunnel(h: PropHarness, pid = 777, t: TargetName = "replica1"): void {
  writeFileSync(pidfile(h, t), `${pid}\n`, { mode: 0o600 });
  chmodSync(pidfile(h, t), 0o600);
  h.io.listeners.set(TEST_TABLE[t].localPort, [pid]);
  h.io.psTable.set(pid, `${h.deps.uid} ${expectedPsArgs(TEST_TABLE[t])}`);
}

describe("(a) C-POL-13a: the URL, port, alias and key come only from the target table", () => {
  let h: PropHarness;
  beforeEach(() => { h = makePropHarness(); seedOne(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("targetUrl is derived from the table; the production table is the configured one (6.11.1)", () => {
    expect(targetUrl("replica1")).toBe("http://127.0.0.1:16334");
    expect(targetUrl("replica2")).toBe("http://127.0.0.1:16335");
    // tests/setup/replicas-env.ts points BULLETPROOF_MEMORY_REPLICAS at tests/fixtures/replicas.json.
    expect(PROPAGATE_TARGETS).toEqual(JSON.parse(readFileSync(join(REPO_ROOT, "tests", "fixtures", "replicas.json"), "utf8")));
    expect(targetUrl("replica2", TEST_TABLE)).toBe("http://127.0.0.1:46335");
    expect(() => targetUrl("nosuchreplica")).toThrow(/unknown target/);
  });

  it("--target replica2: the ssh child, every request and the key are replica2's; replica1 is never touched", async () => {
    const r = await runCli(["--propagate", "--target", "replica2", "--state-dir", h.stateDir], h.deps, h.pio);
    expect(r.code).toBe(EXIT.OK);
    expect(h.io.spawns).toHaveLength(1);
    expect(h.io.spawns[0].at(-1)).toBe("replica2");
    expect(h.io.spawns[0]).toContain(`127.0.0.1:${TEST_TABLE.replica2.localPort}:127.0.0.1:6334`);
    expect(h.fetch.calls.length).toBeGreaterThan(0);
    for (const c of h.fetch.calls) {
      expect(c.url.startsWith(`http://127.0.0.1:${TEST_TABLE.replica2.localPort}/`)).toBe(true);
      expect(c.headers["api-key"]).toBe(KEYS.replica2);
    }
    expect(h.io.keyReads()).toEqual([h.keyPath("replica2")]);
    expect(h.replica1.calls).toEqual([]);
  });

  it("--target-url is an unknown flag: refused with zero ssh, lsof, key reads or requests", async () => {
    const r = await runCli(["--propagate", "--target", "replica1", "--target-url", "http://127.0.0.1:9", "--state-dir", h.stateDir], h.deps, h.pio);
    expect(r.code).toBe(EXIT.USAGE);
    expect(r.reason).toMatch(/unknown flag --target-url/);
    expect(h.io.log).toEqual([]);
    zeroKillsKeysRequests(h);
    expect(parseArgs(["--propagate", "replica1"]).ok).toBe(false);                       // the target is never positional
    expect(parseArgs(["--propagate", "--target", "nosuchreplica"]).ok).toBe(false);
  });
});

describe("(b) a pre-existing foreign listener (real socket on an OS-chosen port, real lsof)", () => {
  let h: PropHarness; let server: Server | null = null;
  afterEach(async () => {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    server = null;
    if (h) rmSync(h.tmp, { recursive: true, force: true });
  });

  it("non-zero exit, zero kills, zero key-file reads and zero requests", async (ctx) => {
    skipUnless(ctx, existsSync("/usr/sbin/lsof"), "/usr/sbin/lsof not present");
    server = createServer();
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    expect(port).not.toBe(16334);
    expect(port).not.toBe(16335);
    h = makePropHarness(); seedOne(h);
    const real = defaultTunnelIo(h.home, h.deps.uid);
    h.io.targets = { ...TEST_TABLE, replica1: { ...TEST_TABLE.replica1, localPort: port } };
    h.io.execFileImpl = real.execFileImpl;                                         // the real /usr/sbin/lsof and /bin/ps
    const r = await dryRun(h);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toBe(`tunnel: port ${port} held by another process`);
    expect(h.io.spawns).toEqual([]);
    zeroKillsKeysRequests(h);
  });

  it("static (QA-10): no listen call in this file names 16334 or 16335", () => {
    const self = readFileSync(join(REPO_ROOT, "tests", "polarity-tunnel.test.ts"), "utf8");
    const calls = self.split("\n").filter((l) => l.includes("." + "listen("));
    expect(calls.length).toBeGreaterThan(0);
    for (const l of calls) expect(l).not.toMatch(/1633[45]/);
  });
});

describe("C-POL-27d: stale-tunnel cleanup refusals (each: zero kills, key reads and requests)", () => {
  let h: PropHarness;
  beforeEach(() => { h = makePropHarness(); seedOne(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  const refusedHeld = async () => {
    const r = await dryRun(h);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toBe(`tunnel: port ${TEST_TABLE.replica1.localPort} held by another process`);
    expect(h.io.spawns).toEqual([]);
    zeroKillsKeysRequests(h);
  };

  it("a listener with no pidfile", async () => {
    h.io.listeners.set(TEST_TABLE.replica1.localPort, [777]);
    await refusedHeld();
  });

  it("foreign pid: the pidfile pid is not the listener", async () => {
    staleTunnel(h, 777);
    h.io.listeners.set(TEST_TABLE.replica1.localPort, [778]);
    h.io.psTable.set(778, `${h.deps.uid} ${expectedPsArgs(TEST_TABLE.replica1)}`);
    await refusedHeld();
  });

  it("foreign pid: the listener belongs to another uid", async () => {
    staleTunnel(h, 777);
    h.io.psTable.set(777, `0 ${expectedPsArgs(TEST_TABLE.replica1)}`);
    await refusedHeld();
  });

  it("two listeners on the port", async () => {
    staleTunnel(h, 777);
    h.io.listeners.set(TEST_TABLE.replica1.localPort, [777, 778]);
    await refusedHeld();
  });

  it.each([
    ["an alias suffix (replica1x)", (a: string) => `${a}x`],
    ["a missing ControlPath=none", (a: string) => a.replace(" -o ControlPath=none", "")],
    ["a 'contains' match with extra args", (a: string) => `${a} -v`],
    ["another binary", (a: string) => a.replace("/usr/bin/ssh", "/opt/homebrew/bin/ssh")],
  ])("args mismatch: %s", async (_n, mutate) => {
    staleTunnel(h, 777);
    h.io.psTable.set(777, `${h.deps.uid} ${mutate(expectedPsArgs(TEST_TABLE.replica1))}`);
    await refusedHeld();
  });

  it("a pidfile that is a symlink", async () => {
    staleTunnel(h, 777);
    const real = join(h.tmp, "elsewhere.pid");
    writeFileSync(real, "777\n", { mode: 0o600 });
    unlinkSync(pidfile(h));
    symlinkSync(real, pidfile(h));
    await refusedHeld();
  });

  it("a pidfile that is group-readable", async () => {
    staleTunnel(h, 777);
    chmodSync(pidfile(h), 0o640);
    await refusedHeld();
  });

  it.each(["", "0777\n", "+777\n", " 777\n", "777\n\n", "777 778\n", "1\n", "1e3\n", "abc\n", "-777\n", "777\r\n"])(
    "a pidfile holding %j (anything other than one strict decimal integer > 1)", async (text) => {
      staleTunnel(h, 777);
      writeFileSync(pidfile(h), text, { mode: 0o600 });
      await refusedHeld();
    });

  it("parsePidfile accepts exactly one strict integer > 1 with an optional single trailing newline", () => {
    expect(parsePidfile("777")).toBe(777);
    expect(parsePidfile("777\n")).toBe(777);
    for (const bad of ["", "1", "0", "01", "777\n\n", " 777", "777 ", "+7", "7.0", "99999999999"]) expect(parsePidfile(bad)).toBeNull();
  });

  it("an unparseable lsof answer is a refusal", async () => {
    staleTunnel(h, 777);
    h.io.lsofOverride = () => ({ code: 0, stdout: "p777\nfsomething\n" });
    const r = await dryRun(h);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/held by another process/);
    zeroKillsKeysRequests(h);
  });

  it("a listener still present when step 1 is re-run after 5 s: exactly one SIGTERM, then refusal", async () => {
    staleTunnel(h, 777);
    h.io.killFrees = false;
    const t0 = h.io.now();
    const r = await dryRun(h);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/held by another process/);
    expect(h.io.kills).toEqual([[777, "SIGTERM"]]);                               // one signal; no SIGKILL, no negative pid
    expect(h.io.now() - t0).toBeGreaterThanOrEqual(5000);
    expect(h.io.spawns).toEqual([]);
    expect(h.io.keyReads()).toEqual([]);
    expect(h.fetch.calls).toEqual([]);
  });

  it("C-POL-27a: <state>/lock held elsewhere exits before any lsof, ps or kill", async () => {
    staleTunnel(h, 777);
    const held = await acquireLock(h.deps.fs, h.stateDir, "sweep", new Date());
    expect(held.ok).toBe(true);
    const r = await dryRun(h);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/lock: held/);
    expect(h.io.log).toEqual([]);
    zeroKillsKeysRequests(h);
    expect(existsSync(pidfile(h))).toBe(true);                                  // the other run's tunnel is untouched
  });

  it("C-POL-27a: openTunnel itself refuses when the handle no longer holds the lock", async () => {
    const lk = await acquireLock(h.deps.fs, h.stateDir, "propagate", new Date());
    if (!lk.ok) throw new Error("lock");
    writeFileSync(lk.lock.path, JSON.stringify({ owner: "someone-else" }));
    const o = await openTunnel(h.io, "replica1", h.stateDir, lk.lock);
    expect(o).toMatchObject({ ok: false });
    expect(h.io.log).toEqual([]);
  });
});

describe("C-POL-27d positive case and the ownership proof (6.11.2 steps 2-4)", () => {
  let h: PropHarness;
  beforeEach(() => { h = makePropHarness(); seedOne(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("our own stale tunnel: exactly one kill(pid, SIGTERM), step 1 re-run, then the normal spawn and proof", async () => {
    staleTunnel(h, 777);
    const r = await dryRun(h);
    expect(r.code).toBe(EXIT.OK);
    expect(h.io.kills).toEqual([[777, "SIGTERM"]]);
    const port = TEST_TABLE.replica1.localPort;
    expect(h.io.osCalls().slice(0, 6)).toEqual([`lsof:${port}`, "ps:777", "kill:777:SIGTERM", `lsof:${port}`, "spawn:replica1", `lsof:${port}`]);
    expect(h.io.children).toHaveLength(1);
    expect(h.io.children[0].signalCode).toBe("SIGTERM");                         // closed on completion
    expect(existsSync(pidfile(h))).toBe(false);
    expect(h.io.cleanupFns.size).toBe(0);
  });

  it("the pidfile holds the child's pid (0600) while the tunnel is open", async () => {
    let seen: { text: string; mode: number } | null = null;
    h.fetch.hook = () => {
      if (!seen) seen = { text: readFileSync(pidfile(h), "utf8"), mode: 0 };
    };
    expect((await dryRun(h)).code).toBe(EXIT.OK);
    expect(seen!.text).toBe(`${h.io.children[0].pid}\n`);
  });

  it("a listener pid other than the child after spawn kills the child and refuses, with no key read", async () => {
    h.io.spawnMode = "foreign";
    const r = await dryRun(h);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/not our ssh child/);
    expect(h.io.children[0].signalCode).toBe("SIGTERM");
    expect(existsSync(pidfile(h))).toBe(false);
    zeroKillsKeysRequests(h);
  });

  it("no listener within 10 s: the child is killed and nothing is read or sent", async () => {
    h.io.spawnMode = "none";
    const t0 = h.io.now();
    const r = await dryRun(h);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/timed out/);
    expect(h.io.now() - t0).toBeGreaterThanOrEqual(10_000);
    expect(h.io.children[0].signalCode).toBe("SIGTERM");
    zeroKillsKeysRequests(h);
  });

  it("the child exits before the proof: refused, nothing read or sent", async () => {
    h.io.spawnMode = "die";
    const r = await dryRun(h);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/exited before the ownership proof/);
    zeroKillsKeysRequests(h);
  });

  it("6.11.2 step 5: the exit/SIGINT/SIGTERM cleanup kills the child and removes the pidfile synchronously", async () => {
    let ran = false;
    h.fetch.hook = () => {
      if (ran) return;
      ran = true;
      expect(h.io.cleanupFns.size).toBe(1);
      for (const fn of h.io.cleanupFns) fn();                                     // what process.on("exit"|"SIGINT"|"SIGTERM") runs
      expect(h.io.children[0].signalCode).toBe("SIGTERM");
      expect(existsSync(pidfile(h))).toBe(false);
    };
    const r = await dryRun(h);
    expect(ran).toBe(true);
    expect(r.code).toBe(EXIT.REFUSED);                                          // the in-flight request aborted the run (C-POL-27e)
    expect(h.fetch.calls).toHaveLength(1);
  });
});

describe("(c) C-POL-13c: the static ssh argv", () => {
  it("is exactly the 6.11.2 step 3 argv: 127.0.0.1-only bind, no host-key bypass, no multiplexing", () => {
    for (const t of ["replica1", "replica2"] as const) {
      const a = sshArgv(PROPAGATE_TARGETS[t]);
      expect(a).toEqual(["-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=2", "-o", "ControlMaster=no", "-o", "ControlPath=none", "-N", "-L",
        `127.0.0.1:${PROPAGATE_TARGETS[t].localPort}:127.0.0.1:6334`, t]);
      const joined = a.join(" ");
      expect(joined).not.toMatch(/StrictHostKeyChecking/i);
      expect(joined).not.toMatch(/UserKnownHostsFile/i);
      expect(a[a.indexOf("-L") + 1].startsWith("127.0.0.1:")).toBe(true);
      expect(a.filter((x) => x === "-L")).toHaveLength(1);
      expect(a).not.toContain("-R");
      expect(a).not.toContain("-D");
    }
    expect(SSH_BIN).toBe("/usr/bin/ssh");
    expect(expectedPsArgs(PROPAGATE_TARGETS.replica1).startsWith("/usr/bin/ssh -o BatchMode=yes")).toBe(true);
    expect(expectedPsArgs(PROPAGATE_TARGETS.replica1).endsWith(" replica1")).toBe(true);
  });

  it("the ssh child's env carries no secret (only HOME, PATH, USER, LOGNAME, SSH_AUTH_SOCK, TMPDIR, LANG)", () => {
    const env = sshEnv({ HOME: "/h", PATH: "/bin", QDRANT_API_KEY: "k", REPLICA1_QDRANT_API_KEY: "k", CLAUDE_MEMORY_PG_PASSWORD: "p", SSH_AUTH_SOCK: "/s" });
    expect(env).toEqual({ HOME: "/h", PATH: "/bin", SSH_AUTH_SOCK: "/s" });
  });
});

describe("(d) C-POL-13d: key file checks, after the ownership proof", () => {
  let h: PropHarness;
  beforeEach(() => { h = makePropHarness(); seedOne(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  const refusedKey = async (pattern: RegExp) => {
    const r = await dryRun(h);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(pattern);
    expect(h.fetch.calls).toEqual([]);
    expect(h.io.children[0].signalCode).toBe("SIGTERM");                         // the tunnel is closed
    expect(existsSync(pidfile(h))).toBe(false);
  };

  it("a symlink refuses with zero requests", async () => {
    const real = join(h.tmp, "real.env");
    writeFileSync(real, `REPLICA1_QDRANT_API_KEY=${KEYS.replica1}\n`, { mode: 0o600 });
    unlinkSync(h.keyPath("replica1"));
    symlinkSync(real, h.keyPath("replica1"));
    await refusedKey(/not a regular file/);
    expect(h.io.keyReads()).toEqual([]);
  });

  it("the wrong owner refuses with zero requests", async () => {
    h.io.lstatUidFor.set(h.keyPath("replica1"), h.deps.uid + 1);
    await refusedKey(/not owned by the invoking uid/);
    expect(h.io.keyReads()).toEqual([]);
  });

  it("mode 0640 refuses with zero requests", async () => {
    chmodSync(h.keyPath("replica1"), 0o640);
    await refusedKey(/mode must be 0600/);
    expect(h.io.keyReads()).toEqual([]);
  });

  it("a missing file, or not exactly one REPLICA1_QDRANT_API_KEY= line, refuses", async () => {
    writeFileSync(h.keyPath("replica1"), `REPLICA1_QDRANT_API_KEY=${KEYS.replica1}\nREPLICA1_QDRANT_API_KEY=${KEYS.replica1}\n`, { mode: 0o600 });
    await refusedKey(/exactly one REPLICA1_QDRANT_API_KEY= line/);
    rmSync(h.tmp, { recursive: true, force: true });
    h = makePropHarness(); seedOne(h);
    writeFileSync(h.keyPath("replica1"), `REPLICA2_QDRANT_API_KEY=${KEYS.replica2}\n`, { mode: 0o600 });          // the other host's key var
    await refusedKey(/exactly one REPLICA1_QDRANT_API_KEY= line/);
    rmSync(h.tmp, { recursive: true, force: true });
    h = makePropHarness(); seedOne(h);
    unlinkSync(h.keyPath("replica1"));
    await refusedKey(/missing/);
  });

  it("the key is opened only after the ownership proof (pre-check lsof, spawn, proof lsof, then the key)", async () => {
    expect((await dryRun(h)).code).toBe(EXIT.OK);
    const port = TEST_TABLE.replica1.localPort;
    expect(h.io.log.slice(0, 4)).toEqual([`lsof:${port}`, "spawn:replica1", `lsof:${port}`, "keyread:replica1"]);
    expect(h.io.log.filter((l) => l.startsWith("keyread:"))).toEqual(["keyread:replica1"]);
  });
});

describe("(e) C-POL-13e: a transport error mid-run", () => {
  let h: PropHarness;
  beforeEach(() => {
    h = makePropHarness();
    for (const id of ["h-1", "h-2", "h-3"]) {
      h.q.add("memories_hot", id, { content: "x", polarity: "directive", polarity_source: id === "h-2" ? "backfill_regex" : "backfill_ollama" });
      h.replica1.add("memories_hot", id, { content: "x" });
    }
  });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("checkpoints, exits non-zero, closes the tunnel and makes no retry; the same command resumes", async () => {
    const d = await dryRun(h);
    expect(d.code).toBe(EXIT.OK);
    const write = () => runPropagate(h.deps, h.pio, { ...h.popts, batchSize: 10 }, { target: "replica1", op: { kind: "write", approval: d.token!, manifest: d.manifest!, canary: true } });
    let failed = false;
    h.fetch.hook = (c) => {
      if (!failed && c.path.startsWith("/collections/memories_hot/points/payload")) {
        failed = true;
        throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
      }
    };
    const r = await write();
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/polarity target transport: connection_reset/);
    expect(r.reason).toMatch(/re-run the same command to resume/);
    const payloadCalls = h.fetch.calls.filter((c) => c.path.includes("/points/payload"));
    expect(payloadCalls).toHaveLength(1);                                         // no in-run retry
    const cp = JSON.parse(readFileSync(join(h.stateDir, "runs", d.run_id!, "canary", "checkpoint.json"), "utf8"));
    expect(cp).toMatchObject({ phase: "stopped", completed_batches: 0 });
    expect(h.io.children.at(-1)!.signalCode).toBe("SIGTERM");
    expect(existsSync(pidfile(h))).toBe(false);
    h.fetch.hook = null;
    const again = await write();
    expect(again.code).toBe(EXIT.OK);
    expect(h.replica1.get("memories_hot", "h-1")).toMatchObject({ polarity: "directive", polarity_backfill_run: `${d.run_id}-canary` });
  });
});

describe("C-POL-27e: child alive before every request; the exit event aborts the run", () => {
  let h: PropHarness;
  beforeEach(() => {
    h = makePropHarness();
    for (const id of ["h-1", "h-2"]) {
      h.q.add("memories_hot", id, { content: "x", polarity: "directive", polarity_source: id === "h-1" ? "backfill_ollama" : "backfill_regex" });
      h.replica1.add("memories_hot", id, { content: "x" });
    }
    h.q.add("memories_cold", "c-1", { content: "y", polarity: "preference", polarity_source: "legacy" });
    h.replica1.add("memories_cold", "c-1", { content: "y" });
  });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("a stub child whose exitCode is set after the proof gives zero further requests", async () => {
    h.fetch.hook = () => { h.io.children[0].exitCode = 255; };                   // set silently, no exit event
    const r = await dryRun(h);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/tunnel_closed/);
    expect(h.fetch.calls).toHaveLength(1);
  });

  it("a stub child whose signalCode is set gives zero further requests", async () => {
    h.fetch.hook = () => { h.io.children[0].signalCode = "SIGHUP"; };
    expect((await dryRun(h)).code).toBe(EXIT.REFUSED);
    expect(h.fetch.calls).toHaveLength(1);
  });

  it("the child's exit event mid-write takes the step 6 path: checkpoint, close, non-zero, no further request", async () => {
    const d = await dryRun(h);
    const n0 = h.fetch.calls.length;
    h.fetch.hook = (c) => { if (c.path.includes("/points/payload")) h.io.children.at(-1)!.die(255); };
    const r = await runPropagate(h.deps, h.pio, h.popts, { target: "replica1", op: { kind: "write", approval: d.token!, manifest: d.manifest!, canary: true } });
    expect(r.code).toBe(EXIT.REFUSED);
    const after = h.fetch.calls.slice(n0);
    const firstPayload = after.findIndex((c) => c.path.includes("/points/payload"));
    expect(firstPayload).toBeGreaterThanOrEqual(0);
    expect(after.length).toBe(firstPayload + 1);                                   // nothing after the batch in flight
    const cp = JSON.parse(readFileSync(join(h.stateDir, "runs", d.run_id!, "canary", "checkpoint.json"), "utf8"));
    expect(cp.phase).toBe("stopped");
  });
});

describe("6.11.3 sentinel-key leak test", () => {
  const SENTINEL = "SENTINEL-KEY-c0ffee-0123456789";
  let h: PropHarness;
  beforeEach(() => {
    h = makePropHarness({}, { replica1: SENTINEL, replica2: KEYS.replica2 });
    h.q.add("memories_hot", "h-1", { content: "x", polarity: "constraint", polarity_source: "backfill_ollama" });
    h.replica1.add("memories_hot", "h-1", { content: "x" });
  });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  const assertNoLeak = (extra: string[] = []) => {
    const all = [h.allOutputs(), ...extra].join("\n");
    expect(all).not.toContain(SENTINEL);
    expect(all).not.toContain("c0ffee-0123456789");
  };

  it.each([
    ["success", null],
    ["HTTP 401", () => ({ status: 401, json: { status: { error: `Invalid api-key ${SENTINEL}` } } })],
    ["ECONNREFUSED", () => { throw Object.assign(new TypeError(`connect ECONNREFUSED ${SENTINEL}`), { cause: { code: "ECONNREFUSED" } }); }],
    ["timeout", () => { throw Object.assign(new Error(`The operation was aborted due to timeout ${SENTINEL}`), { name: "TimeoutError" }); }],
  ] as const)("%s: the key is sent to the replica but appears in no output, file, audit detail or error", async (_n, hook) => {
    h.fetch.hook = hook as never;
    const d = await dryRun(h);
    const texts = [d.reason ?? ""];
    if (d.code === EXIT.OK) {
      const w = await runPropagate(h.deps, h.pio, h.popts, { target: "replica1", op: { kind: "write", approval: d.token!, manifest: d.manifest!, canary: true } });
      texts.push(w.reason ?? "");
      expect(w.code).toBe(EXIT.OK);
      expect(h.audit.length).toBeGreaterThan(0);
    } else {
      expect(d.code).toBe(EXIT.REFUSED);
    }
    expect(h.fetch.calls.length).toBeGreaterThan(0);
    for (const c of h.fetch.calls) expect(c.headers["api-key"]).toBe(SENTINEL);   // positive control: the key IS used
    assertNoLeak(texts);
  });

  it.each([
    ["HTTP 401", async () => new Response(JSON.stringify({ msg: SENTINEL }), { status: 401 })],
    ["ECONNREFUSED", async () => { throw Object.assign(new TypeError(`x ${SENTINEL}`), { cause: { code: "ECONNREFUSED" } }); }],
    ["timeout", async () => { throw Object.assign(new Error(`t ${SENTINEL}`), { name: "TimeoutError" }); }],
    ["reset", async () => { throw Object.assign(new Error(`r ${SENTINEL}`), { code: "ECONNRESET" }); }],
  ])("%s: a caught Error's message and stack never hold the key", async (_n, impl) => {
    const lk = await acquireLock(h.deps.fs, h.stateDir, "propagate", new Date());
    if (!lk.ok) throw new Error("lock");
    const o = await openTunnel(h.io, "replica1", h.stateDir, lk.lock);
    if (!o.ok) throw new Error(o.reason);
    const c = await connectTarget(h.io, impl as never, o.tunnel, PROPAGATE_ALLOWLIST);
    if (!c.ok) throw new Error(c.reason);
    let caught: unknown = null;
    try {
      const res = await c.client.transport("POST", "/collections/memories_hot/points/count", { exact: true });
      expect(res.status).toBe(401);
      expect(JSON.stringify(res.json)).toContain(SENTINEL);                       // the server's own body, never logged by the tool
    } catch (err) { caught = err; }
    if (caught) {
      expect(caught).toBeInstanceOf(TargetTransportError);
      expect(String((caught as Error).message)).not.toContain(SENTINEL);
      expect(String((caught as Error).stack)).not.toContain(SENTINEL);
      expect(JSON.stringify(caught)).not.toContain(SENTINEL);
    }
    let refused: unknown = null;
    try { await c.client.transport("PUT", "/collections/memories_hot/points", {}); } catch (err) { refused = err; }
    expect(String((refused as Error).stack)).not.toContain(SENTINEL);
    await o.tunnel.close();
    await lk.lock.release();
  });
});

describe("6.11.4 request allowlist at the transport (C-POL-14g)", () => {
  it("OD-39: a bare GET / (no body, no query string) is the one allowed GET; every other GET is refused", () => {
    const req = (m: string, p: string, b: unknown) => () => checkTargetRequest(m, p, b, PROPAGATE_ALLOWLIST);
    expect(TARGET_VERSION_PATH).toBe("/");
    expect(req("GET", "/", undefined)).not.toThrow();
    for (const [m, p, b] of [
      ["GET", "/collections", undefined], ["GET", "/?x=1", undefined], ["GET", "/?", undefined], ["GET", "//", undefined],
      ["GET", "", undefined], ["GET", "/collections/memories_hot", undefined], ["GET", "/collections/memories_hot/points/scroll", undefined],
      ["GET", "/telemetry", undefined], ["GET", "/metrics", undefined], ["GET", "/#x", undefined], ["GET", " /", undefined],
      ["get", "/", undefined], ["HEAD", "/", undefined], ["POST", "/", undefined], ["PUT", "/", undefined], ["DELETE", "/", undefined],
      ["GET", "/", {}], ["GET", "/", null], ["GET", "/", ""],
    ] as Array<[string, string, unknown]>) {
      expect(req(m, p, b), `${m} ${JSON.stringify(p)} ${JSON.stringify(b)}`).toThrow(/refused before sending/);
    }
  });

  it("readTargetVersion fails closed and echoes no response text", async () => {
    const t = (status: number, json: unknown) => async () => ({ status, json });
    expect(await readTargetVersion(t(200, { title: "qdrant - vector search engine", version: "1.19.1" }))).toEqual({ ok: true, version: "1.19.1" });
    for (const [tr, why] of [
      [t(503, { version: "1.19.1" }), "HTTP 503"], [t(200, null), "response is not a JSON object"], [t(200, ["1.19.1"]), "response is not a JSON object"],
      [t(200, {}), "no x.y.z version"], [t(200, { version: "v1.19.1 LEAKMARK" }), "no x.y.z version"],
      [async () => { throw new TargetTransportError("timeout"); }, "timeout"], [async () => { throw new Error("LEAKMARK"); }, "request failed"],
    ] as Array<[() => Promise<{ status: number; json: unknown }>, string]>) {
      const r = await readTargetVersion(tr);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.reason).toContain(`(${why}`);
        expect(r.reason).not.toContain("LEAKMARK");
      }
    }
    const seen: unknown[][] = [];
    await readTargetVersion(async (...a: unknown[]) => { seen.push(a); return { status: 200, json: { version: "1.0.0" } }; });
    expect(seen).toEqual([["GET", "/", undefined]]);
  });

  it("throws before sending for anything outside the four POST endpoints of an allowlisted collection", () => {
    const ok = (m: string, p: string, b: unknown = {}) => () => checkTargetRequest(m, p, b, PROPAGATE_ALLOWLIST);
    expect(ok("POST", "/collections/memories_hot/points/scroll")).not.toThrow();
    expect(ok("POST", "/collections/claude_memories/points/count")).not.toThrow();
    expect(ok("POST", "/collections/memories_warm/points/payload?wait=true", { payload: { polarity: "directive" }, filter: {} })).not.toThrow();
    expect(ok("POST", "/collections/memories_cold/points/payload/delete?wait=true", { keys: ["polarity"], filter: {} })).not.toThrow();
    for (const [m, p] of [["PUT", "/collections/memories_hot/points"], ["POST", "/collections/memories_hot/points/delete"],
      ["DELETE", "/collections/memories_hot"], ["GET", "/"], ["PUT", "/collections/memories_hot"], ["POST", "/collections/memories_hot/points"],
      ["POST", "/collections/audit_log/points/scroll"], ["POST", "/collections/short_term_memory/points/scroll"],
      ["POST", "/collections/trajectories/points/count"], ["POST", "/collections/obsidian_vault/points/scroll"],
      ["POST", "/collections/memories_hot/points/scroll/../../../x"], ["POST", "/collections/memories_hot/points/search"],
      // An allowlisted path with another method: PUT points/payload is Qdrant's OVERWRITE-payload.
      ["PUT", "/collections/memories_hot/points/payload?wait=true"], ["GET", "/collections/memories_hot/points/scroll"],
      ["DELETE", "/collections/memories_hot/points/payload/delete"], ["post", "/collections/memories_hot/points/count"]]) {
      expect(ok(m, p)).toThrow(/refused before sending/);
    }
    expect(ok("POST", "/collections/memories_hot/points/payload", { payload: { polarity: "x", gov_approval_status: "pending_review" }, filter: {} })).toThrow(/only polarity/);
    expect(ok("POST", "/collections/memories_hot/points/payload", { payload: { content: "x" }, filter: {} })).toThrow(/only polarity/);
    expect(ok("POST", "/collections/memories_hot/points/payload", { payload: {}, filter: {} })).toThrow(/only polarity/);
    expect(ok("POST", "/collections/memories_hot/points/payload", { payload: { polarity: "x" }, filter: {}, points: [1] })).toThrow(/only polarity/);
    expect(ok("POST", "/collections/memories_hot/points/payload/delete", { keys: ["content"], filter: {} })).toThrow(/keys may be only/);
  });
});

// Host-contract class (9, QA-10): registered only under POLARITY_HOST_CONTRACT=1, so the
// unit run has no skip to explain (QA-2 "skipped 0"); the class command is
// `POLARITY_HOST_CONTRACT=1 POLARITY_HOST_REPLICAS=<replica config> POLARITY_MIRROR_SCRIPT=<mirror.py>
//  npx vitest run tests/polarity-tunnel.test.ts -t parity`.
// POLARITY_HOST_REPLICAS is the host's real BULLETPROOF_MEMORY_REPLICAS file (the unit run
// points that variable at the fixture); POLARITY_MIRROR_SCRIPT is the operator's Qdrant
// mirror job, a Python file with a `TARGETS = {...}` dict. A missing mirror script skips,
// and fails under POLARITY_QA_STRICT=1.
if (process.env.POLARITY_HOST_CONTRACT === "1") describe("parity of the replica config with the mirror's TARGETS (host-contract class, 6.11.1)", () => {
  it("parity: alias, port, key file and key var match the mirror script", (ctx) => {
    const file = process.env.POLARITY_MIRROR_SCRIPT ?? "";
    skipUnless(ctx, file !== "" && existsSync(file), `POLARITY_MIRROR_SCRIPT ${file || "(unset)"} absent`);
    const loaded = loadTargetTable({ [REPLICAS_ENV]: process.env.POLARITY_HOST_REPLICAS ?? "" });
    expect(loaded.ok, loaded.ok ? "" : loaded.error).toBe(true);
    const table = loaded.ok ? loaded.table : {};
    expect(Object.keys(table).length, "POLARITY_HOST_REPLICAS names no replicas").toBeGreaterThan(0);
    const text = readFileSync(file, "utf8");
    const block = /^TARGETS = \{([\s\S]*?)^\}/m.exec(text);
    expect(block).not.toBeNull();
    for (const t of Object.keys(table)) {
      const re = new RegExp(`"${t}":\\s*\\{[^}]*?"ssh":\\s*"([^"]+)"[^}]*?"port":\\s*"(\\d+)"[^}]*?"key_file":\\s*"([^"]+)"[^}]*?"key_var":\\s*"([^"]+)"`);
      const m = re.exec(block![1]);
      expect(m, `TARGETS["${t}"] not found`).not.toBeNull();
      const spec = table[t];
      expect({ ssh: m![1], port: Number(m![2]), key_file: m![3], key_var: m![4] })
        .toEqual({ ssh: spec.sshAlias, port: spec.remotePort, key_file: spec.keyFile, key_var: spec.keyVar });
    }
  });
});

describe("L2: abortOrTimeout keeps the timeout without AbortSignal.any (Node 18 before 18.17)", () => {
  // null stands for "AbortSignal.any is absent" (undefined would select the default).
  it("the fallback aborts on the timeout with a TimeoutError", async () => {
    const base = new AbortController();
    const { signal, done } = abortOrTimeout(base.signal, 30, null);
    expect(signal.aborted).toBe(false);
    await new Promise((res) => setTimeout(res, 60));
    expect(signal.aborted).toBe(true);
    expect((signal.reason as { name?: string }).name).toBe("TimeoutError");
    done();
  });
  it("the fallback follows the tunnel's abort, and done() stops the timer", async () => {
    const base = new AbortController();
    const a = abortOrTimeout(base.signal, 10_000, null);
    base.abort(new Error("tunnel closed"));
    expect(a.signal.aborted).toBe(true);
    a.done();
    const quiet = abortOrTimeout(new AbortController().signal, 30, null);
    quiet.done();
    await new Promise((res) => setTimeout(res, 60));
    expect(quiet.signal.aborted).toBe(false);
    const pre = new AbortController();
    pre.abort();
    expect(abortOrTimeout(pre.signal, 10_000, null).signal.aborted).toBe(true);
  });
  it("with AbortSignal.any present it is used", () => {
    const seen: AbortSignal[][] = [];
    const fake = (s: AbortSignal[]) => { seen.push(s); return s[0]; };
    const base = new AbortController();
    expect(abortOrTimeout(base.signal, 50, fake).signal).toBe(base.signal);
    expect(seen[0]).toHaveLength(2);
  });
});

// ── CISO OD-41 re-review (B): C-POL-14h (no redirects, R13) and C-POL-14i (size cap) ────────
describe("C-POL-14h: the target client never follows a redirect (CISO R13)", () => {
  let h: PropHarness;
  beforeEach(() => { h = makePropHarness(); seedOne(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  const connect = async (fetchImpl = h.pio.fetchImpl) => {
    const lk = await acquireLock(h.deps.fs, h.stateDir, "propagate", new Date());
    if (!lk.ok) throw new Error("lock");
    const o = await openTunnel(h.io, "replica1", h.stateDir, lk.lock);
    if (!o.ok) throw new Error(o.reason);
    const c = await connectTarget(h.io, fetchImpl as FetchLike, o.tunnel, PROPAGATE_ALLOWLIST);
    if (!c.ok) throw new Error(c.reason);
    return { client: c.client, close: async () => { await o.tunnel.close(); await lk.lock.release(); } };
  };
  const PAYLOAD_PATH = "/collections/memories_hot/points/payload?wait=true";
  const PAYLOAD_BODY = { payload: { polarity: "directive" }, filter: { must: [{ has_id: ["h-1"] }] } };

  it("every request is sent with redirect: \"error\" (GET / and POST alike)", async () => {
    const d = await dryRun(h);
    expect(d.code, d.reason).toBe(EXIT.OK);
    expect(h.fetch.calls.length).toBeGreaterThan(1);
    expect(h.fetch.calls.some((c) => c.method === "GET") && h.fetch.calls.some((c) => c.method === "POST")).toBe(true);
    for (const c of h.fetch.calls) expect(c.redirect, `${c.method} ${c.path}`).toBe("error");
  });

  it("a fake answering 302 to GET / and 307 to POST points/payload: refused, exactly one request seen", async () => {
    const LOC = "http://127.0.0.1:9/collections/other/points/delete";
    h.fetch.hook = (c) => (c.method === "GET" ? new Response(null, { status: 302, headers: { location: LOC } })
      : c.path.includes("/points/payload") ? new Response(null, { status: 307, headers: { location: LOC } }) : undefined) as never;
    const r = await dryRun(h);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/unreadable \(HTTP 302 redirect_refused\)/);
    expect(r.reason).not.toContain("127.0.0.1:9");                               // content-free
    expect(h.fetch.calls).toHaveLength(1);
  });

  it("a 307 on POST points/payload throws a content-free transport error; nothing follows it", async () => {
    h.fetch.hook = (c) => (c.path.includes("/points/payload")
      ? new Response("LEAKMARK", { status: 307, headers: { location: "http://127.0.0.1:9/LEAKMARK" } }) : undefined) as never;
    const { client, close } = await connect();
    let caught: unknown = null;
    try { await client.transport("POST", PAYLOAD_PATH, PAYLOAD_BODY); } catch (err) { caught = err; }
    expect(caught).toBeInstanceOf(TargetTransportError);
    expect((caught as TargetTransportError).kind).toBe("HTTP 307 redirect_refused");
    expect(String((caught as Error).message)).not.toContain("LEAKMARK");
    expect(h.fetch.calls).toHaveLength(1);
    for (const s of [300, 301, 303, 304, 308, 399]) {
      h.fetch.hook = () => new Response(null, { status: s }) as never;
      await expect(client.transport("POST", "/collections/memories_hot/points/count", { exact: true })).rejects.toThrow(`HTTP ${s} redirect_refused`);
    }
    await close();
  });

  it("a write whose payload POST gets a 307 stops on the C-POL-13e path with no request after it", async () => {
    const d = await dryRun(h);
    expect(d.code, d.reason).toBe(EXIT.OK);
    const n0 = h.fetch.calls.length;
    h.fetch.hook = (c) => (c.path.includes("/points/payload")
      ? new Response(null, { status: 307, headers: { location: "http://127.0.0.1:9/x" } }) : undefined) as never;
    const r = await runPropagate(h.deps, h.pio, h.popts, { target: "replica1", op: { kind: "write", approval: d.token!, manifest: d.manifest!, canary: true } });
    expect(r.code).toBe(EXIT.REFUSED);
    const after = h.fetch.calls.slice(n0);
    const first = after.findIndex((c) => c.path.includes("/points/payload"));
    expect(first).toBeGreaterThanOrEqual(0);
    expect(after.length).toBe(first + 1);
    expect(h.replica1.writes()).toEqual([]);
  });

  it("the production fetch against two loopback servers: the redirect target receives zero requests", async () => {
    const seen: Array<{ method: string; url: string; apiKey: boolean }> = [];
    const sink: HttpServer = createHttpServer((req, res) => {
      seen.push({ method: String(req.method), url: String(req.url), apiKey: req.headers["api-key"] !== undefined });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ title: "sink", version: "1.19.1", result: { count: 0 } }));
    });
    await new Promise<void>((r) => sink.listen(0, "127.0.0.1", () => r()));
    const sinkPort = (sink.address() as { port: number }).port;
    const to = `http://127.0.0.1:${sinkPort}/collections/other/points/delete`;
    const replicaSaw: string[] = [];
    const replica: HttpServer = createHttpServer((req, res) => {
      replicaSaw.push(`${req.method} ${req.url}`);
      req.resume();
      res.writeHead(req.method === "GET" ? 302 : 307, { location: to });
      res.end();
    });
    await new Promise<void>((r) => replica.listen(0, "127.0.0.1", () => r()));
    const replicaPort = (replica.address() as { port: number }).port;
    try {
      h.io.targets = { ...TEST_TABLE, replica1: { ...TEST_TABLE.replica1, localPort: replicaPort } };
      const { client, close } = await connect(defaultPropagateIo(h.deps).fetchImpl);
      const v = await readTargetVersion(client.transport);
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.reason).toMatch(/unreadable \(redirect_refused\)/);
      await expect(client.transport("POST", PAYLOAD_PATH, PAYLOAD_BODY)).rejects.toThrow(/redirect_refused/);
      await close();
      expect(replicaSaw).toEqual(["GET /", `POST ${PAYLOAD_PATH}`]);
      expect(seen).toEqual([]);                                                  // zero requests at the second server
      // Positive control: the rig does redirect when asked, so the zero above is meaningful.
      const followed = await fetch(`http://127.0.0.1:${replicaPort}/`, { redirect: "follow" });
      expect(followed.status).toBe(200);
      expect(seen).toHaveLength(1);
    } finally {
      await new Promise<void>((r) => replica.close(() => r()));
      await new Promise<void>((r) => sink.close(() => r()));
    }
  });
});

describe("C-POL-14i: target responses are read with a byte cap, fail closed", () => {
  let h: PropHarness;
  beforeEach(() => { h = makePropHarness(); seedOne(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  const connect = async (fetchImpl: FetchLike | ((...a: any[]) => Promise<any>)) => {
    const lk = await acquireLock(h.deps.fs, h.stateDir, "propagate", new Date());
    if (!lk.ok) throw new Error("lock");
    const o = await openTunnel(h.io, "replica1", h.stateDir, lk.lock);
    if (!o.ok) throw new Error(o.reason);
    const c = await connectTarget(h.io, fetchImpl as FetchLike, o.tunnel, PROPAGATE_ALLOWLIST);
    if (!c.ok) throw new Error(c.reason);
    return { client: c.client, close: async () => { await o.tunnel.close(); await lk.lock.release(); } };
  };
  /** A lazily generated body of `total` bytes in `chunk`-byte pieces; counts pulls and cancels. */
  const streamed = (total: number, chunk: number) => {
    const st = { pulls: 0, sent: 0, cancelled: false };
    const piece = new TextEncoder().encode("x".repeat(chunk));
    const body = new ReadableStream<Uint8Array>({
      pull(ctl) {
        st.pulls++;
        if (st.sent >= total) { ctl.close(); return; }
        st.sent += piece.byteLength;
        ctl.enqueue(piece);
      },
      cancel() { st.cancelled = true; },
    }, { highWaterMark: 0 });
    return { st, body };
  };

  it("the caps: 64 KiB for GET /, and a POST cap sized to the largest legitimate scroll page", () => {
    expect(tunnelMod.TARGET_VERSION_MAX_BYTES).toBe(64 * 1024);
    expect(tunnelMod.TARGET_POST_MAX_BYTES).toBe(256 * 4096);
    // The largest legitimate page: 256 points, uuid ids, the three polarity keys at their longest.
    const pt = (i: number) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, payload: {
      polarity: "preference", polarity_source: "backfill_ollama", polarity_backfill_run: "bf-20261010T120000Z-0123456789abcdef-canary" }, vector: null });
    const page = JSON.stringify({ result: { points: Array.from({ length: 256 }, (_, i) => pt(i)), next_page_offset: pt(999).id }, status: "ok", time: 0.001 });
    expect(page.length * 10).toBeLessThan(tunnelMod.TARGET_POST_MAX_BYTES);
  });

  it("GET / over 64 KiB (bytes read, valid JSON with a version): version unreadable, no echoed text", async () => {
    const big = JSON.stringify({ title: "LEAKMARK", version: "1.19.1", pad: "LEAKMARK".repeat(9000) });
    expect(big.length).toBeGreaterThan(64 * 1024);
    const { client, close } = await connect(async () => new Response(big, { status: 200 }));
    const v = await readTargetVersion(client.transport);
    await close();
    expect(v.ok).toBe(false);
    if (!v.ok) {
      expect(v.reason).toMatch(/version unreadable \(response_too_large\)/);
      expect(v.reason).not.toContain("LEAKMARK");
      expect(v.reason).not.toContain("1.19.1");
    }
  });

  it("an endless GET / body stops at the cap: the stream is cancelled, the rest never read", async () => {
    const s = streamed(8 * 1024 * 1024, 16 * 1024);
    const { client, close } = await connect(async () => ({ status: 200, headers: new Headers(), body: s.body }));
    const v = await readTargetVersion(client.transport);
    await close();
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toMatch(/\(response_too_large\)/);
    expect(s.st.sent).toBeLessThanOrEqual(64 * 1024 + 16 * 1024);                // at most one chunk past the cap
    expect(s.st.pulls).toBeLessThan(10);
    expect(s.st.cancelled).toBe(true);
  });

  it("a Content-Length over the cap is refused before any byte is read; a malformed one too", async () => {
    for (const [cl, kind] of [["70000", "response_too_large"], ["12abc", "bad_content_length"], ["-1", "bad_content_length"]] as const) {
      const s = streamed(10, 10);
      const { client, close } = await connect(async () => ({ status: 200, headers: new Headers({ "content-length": cl }), body: s.body }));
      const v = await readTargetVersion(client.transport);
      await close();
      expect(v.ok, cl).toBe(false);
      if (!v.ok) expect(v.reason).toContain(`(${kind})`);
      expect(s.st.sent, cl).toBe(0);
    }
  });

  it("a POST response over the POST cap throws response_too_large; one under it is read", async () => {
    const huge = JSON.stringify({ result: { points: [], pad: "y".repeat(tunnelMod.TARGET_POST_MAX_BYTES) } });
    let answer = huge;
    const { client, close } = await connect(async () => new Response(answer, { status: 200 }));
    await expect(client.transport("POST", "/collections/memories_hot/points/scroll", { limit: 256 })).rejects.toThrow(/response_too_large/);
    answer = JSON.stringify({ result: { count: 3 } });
    expect(await client.transport("POST", "/collections/memories_hot/points/count", { exact: true })).toEqual({ status: 200, json: { result: { count: 3 } } });
    await close();
  });

  it("readCappedJson: exactly the cap is read; an empty or unparseable body is null", async () => {
    const at = JSON.stringify({ v: "z".repeat(100 - 8) });
    expect(at.length).toBe(100);
    expect(await tunnelMod.readCappedJson(new Response(at), 100)).toEqual({ v: "z".repeat(92) });
    await expect(tunnelMod.readCappedJson(new Response(at + " "), 100)).rejects.toThrow(/response_too_large/);
    expect(await tunnelMod.readCappedJson(new Response(null), 100)).toBeNull();
    expect(await tunnelMod.readCappedJson(new Response("not json"), 100)).toBeNull();
  });
});
