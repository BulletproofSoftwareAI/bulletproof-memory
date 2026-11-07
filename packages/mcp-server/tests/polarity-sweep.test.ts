// T13: recurring sweep (spec rev 3.6, section 6.10; 9.1 `polarity-sweep` row; REQ-POL-014,
// A-4, AD-1, N-1, C-POL-29a).
//
// Unit class. Propagation is reached only through the injected BackfillDeps.propagate seam,
// which this file STUBS. It does not import the T19 propagation code (N-1): the per-target
// cap, the 5,001-backlog refusal and the per-call prop- run ids are T19's, in
// tests/polarity-propagate.test.ts.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync, existsSync, writeFileSync, appendFileSync, unlinkSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  runSweep, approveSweep, sweepConfig, sweepConfigSha, currentSweepConfigSha, runRollback, runDryRun, runWrite, runVerify, EXIT,
  SWEEP_APPROVAL_MAX_AGE_MS, type PropagateSeam, type PropagateTarget, type BackfillOptions,
} from "../src/polarity-backfill.js";
import { parseArgs, describeGitState } from "../src/polarity-backfill-cli.js";
import { nodeBackfillFs } from "../src/polarity-backfill-io.js";
import { checkPolarityModelChain, POLARITY_MODEL_MANIFEST_DIGEST, POLARITY_MODEL_LAYER_DIGEST, POLARITY_MODEL_PROJECTOR_DIGEST } from "../src/polarity.js";
import { makeHarness, fakeClassifier, REPO_ROOT, type Harness } from "./helpers/polarity-backfill-fakes.js";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const hourLater = (h: Harness, n = 1) => { h.now.d = new Date(h.now.d.getTime() + n * 3600 * 1000); };

async function approve(h: Harness, opts: BackfillOptions = h.opts): Promise<void> {
  const r = await approveSweep(h.deps, opts, { configSha: await currentSweepConfigSha(h.deps, opts), approverWords: "Yes, approve the hourly sweep", decisionId: "OD-99" });
  expect(r.code).toBe(EXIT.OK);
}

interface SeamLog { calls: string[]; seam: PropagateSeam }
function stubSeam(over: Partial<Record<PropagateTarget, { plan?: () => any; run?: () => any }>> = {}, order?: string[]): SeamLog {
  const calls: string[] = [];
  const seam: PropagateSeam = {
    plan: async (t) => { calls.push(`plan:${t}`); order?.push(`plan:${t}`); return over[t]?.plan ? over[t]!.plan!() : { planned: 7 }; },
    run: async (t) => { calls.push(`run:${t}`); order?.push(`run:${t}`); return over[t]?.run ? over[t]!.run!() : { run_id: `prop-${t}-x`, written: 3 }; },
  };
  return { calls, seam };
}

function seedSweep(h: Harness): void {
  h.q.add("claude_memories", "s-1", { content: "Never deploy relay services on host-alpha.", sensitivity: "internal" })
    .add("claude_memories", "s-2", { content: "The backup job ran last night.", sensitivity: "internal" })
    .add("claude_memories", "s-3", { content: "Do not log the string.", polarity: "constraint", polarity_source: "explicit" })
    .add("claude_memories", "s-4", { content: "Use only the local model.", polarity: "directive" })                     // legacy, unchanged by the sweep
    .add("claude_memories", "s-5", { content: "Colour is blue.", polarity: "preference", polarity_source: "ollama" })
    .add("claude_memories", "s-6", { content: "Explicit with no polarity yet.", polarity_source: "explicit" })
    .add("claude_memories", "s-7", { tags: ["no content"] })
    .add("memories_hot", "s-8", { content: "Always run the self-test after a deploy.", sensitivity: "internal" });
  h.pg.add("pg-1", "Make sure the lockfile is removed by its creator.", { sensitivity: "internal" })
    .add("pg-2", "Row that already has a label.", { polarity: "preference", polarity_source: "regex" })
    .add("pg-3", null, null);
}

describe("sweep scope and idempotence (REQ-POL-014)", () => {
  let h: Harness;
  beforeEach(async () => { h = makeHarness(); seedSweep(h); await approve(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("labels only empty-polarity, non-explicit points with content; every existing value is unchanged", async () => {
    const before = { q: h.q.snapshot(), pg: h.pg.snapshot() };
    const r = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r.code).toBe(EXIT.OK);
    expect(r.run_id).toMatch(/^sweep-\d{8}T\d{6}Z$/);
    for (const [c, id] of [["claude_memories", "s-1"], ["claude_memories", "s-2"], ["memories_hot", "s-8"]]) {
      expect(h.q.get(c, id)).toMatchObject({ polarity_source: "backfill_ollama", polarity_backfill_run: r.run_id });
    }
    expect(h.pg.rows.get("pg-1")!.payload).toMatchObject({ polarity: "directive", polarity_source: "backfill_ollama", polarity_backfill_run: r.run_id });
    for (const id of ["s-3", "s-4", "s-5", "s-6", "s-7"]) expect(h.q.get("claude_memories", id)).toEqual(before.q.claude_memories[id]);
    expect(h.pg.rows.get("pg-2")!.payload).toEqual(before.pg["pg-2"]);
    expect(h.pg.rows.get("pg-3")!.payload).toBeNull();
    for (const b of h.q.writes().map((c) => c.body)) {
      expect(b.filter.must).toContainEqual({ is_empty: { key: "polarity" } });
      expect(b.filter.must_not).toEqual([{ key: "polarity_source", match: { value: "explicit" } }]);
      expect(JSON.stringify(b)).not.toContain("gov_approval_status");
    }
  });

  it("a second run writes nothing", async () => {
    await runSweep(h.deps, h.opts, { dryRun: false });
    const nq = h.q.writes().length; const npg = h.pg.writeCalls().length;
    hourLater(h);
    const r2 = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r2.code).toBe(EXIT.OK);
    expect(h.q.writes()).toHaveLength(nq);
    expect(h.pg.writeCalls()).toHaveLength(npg);
    expect(h.audit.filter((a) => a.action === "polarity_sweep_run").map((a) => a.details.labelled)).toEqual([4, 0]);
  });

  it("logs and audits one content-free polarity_sweep_run per run", async () => {
    h.deps.classify = fakeClassifier(new Map([["The backup job ran last night.", { polarity_source: "regex", fallback_reason: "timeout" }]]), h.classifyCalls);
    const r = await runSweep(h.deps, h.opts, { dryRun: false });
    const runs = h.audit.filter((a) => a.action === "polarity_sweep_run");
    expect(runs).toHaveLength(1);
    expect(runs[0].details).toMatchObject({ run_id: r.run_id, scanned: 4, labelled: 4, by_method: { ollama: 3, regex: 1 }, backlog: 4 });
    expect((runs[0].details.fallback as Record<string, number>).timeout).toBe(1);
    expect(h.out.some((l) => l.startsWith(`polarity_sweep run_id=${r.run_id} scanned=4 labelled=4`))).toBe(true);
    const all = [...h.out, ...h.err, JSON.stringify(h.audit)].join("\n");
    for (const t of ["relay services", "backup job", "self-test", "lockfile"]) expect(all).not.toContain(t);
    expect(h.audit.some((a) => a.action === "polarity_backfill_batch")).toBe(false);
  });

  it("a sweep run has a snapshot and marker, so it rolls back exactly", async () => {
    const before = { q: h.q.snapshot(), pg: h.pg.snapshot() };
    const r = await runSweep(h.deps, h.opts, { dryRun: false });
    const snap = join(h.stateDir, "runs", r.run_id!, "snapshot.jsonl");
    expect((await runRollback(h.deps, h.opts, { snapshotPath: snap, snapshotSha: sha(readFileSync(snap)), dryRun: false })).code).toBe(EXIT.OK);
    expect(h.q.snapshot()).toEqual(before.q);
    expect(h.pg.snapshot()).toEqual(before.pg);
  });

  it("C-POL-12: in the window the sweep exits 0, logs `window`, and sends nothing", async () => {
    h.now.d = new Date(2026, 9, 12, 3, 30, 0);
    const r = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r.code).toBe(EXIT.OK);
    expect(h.out).toContain("polarity_sweep window");
    expect(h.q.calls).toHaveLength(0);
    expect(h.chainCalls.n).toBe(0);
  });

  it("C-POL-11: the shared lock refuses a sweep while another mode holds it", async () => {
    writeFileSync(join(h.stateDir, "lock"), JSON.stringify({ pid: 4242, mode: "write", owner: "x" }), { mode: 0o600 });
    const r = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(h.q.calls).toHaveLength(0);
  });
});

describe("cap and backlog refusal (6.10)", () => {
  let h: Harness;
  beforeEach(() => { h = makeHarness(); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  const bulk = (n: number) => {
    for (let i = 0; i < n; i++) h.q.add("short_term_memory", `b-${String(i).padStart(5, "0")}`, { content: `Fact ${i} about host-beta.` });
  };

  it("600 empty points: the first run labels 500 and logs backlog=600, the next labels 100", async () => {
    bulk(600);
    await approve(h);
    const r1 = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r1.code).toBe(EXIT.OK);
    expect(h.out.some((l) => l.startsWith(`polarity_sweep run_id=${r1.run_id} scanned=500 labelled=500`) && l.includes("backlog=600"))).toBe(true);
    hourLater(h);
    await runSweep(h.deps, h.opts, { dryRun: false });
    expect(h.audit.filter((a) => a.action === "polarity_sweep_run").map((a) => [a.details.labelled, a.details.backlog])).toEqual([[500, 600], [100, 100]]);
  });

  it("a backlog over 5,000 refuses with polarity_sweep_refused {backlog}, zero writes and zero classifications", async () => {
    bulk(5001);
    await approve(h);
    const r = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(h.audit).toEqual([{ action: "polarity_sweep_refused", details: { backlog: 5001 } }]);
    expect(h.q.writes()).toHaveLength(0);
    expect(h.classifyCalls).toHaveLength(0);
  });

  it("a backlog of exactly 5,000 is worked 500 at a time", async () => {
    bulk(5000);
    await approve(h);
    expect((await runSweep(h.deps, h.opts, { dryRun: false })).code).toBe(EXIT.OK);
    expect(h.audit.find((a) => a.action === "polarity_sweep_run")!.details).toMatchObject({ labelled: 500, backlog: 5000 });
  });

  it("--max-points lowers the cap, and is part of the approved config", async () => {
    bulk(30);
    const opts = { ...h.opts, maxPoints: 10 };
    expect((await runSweep(h.deps, opts, { dryRun: false })).code).toBe(EXIT.REFUSED);   // approval is for nothing yet
    await approve(h, opts);
    expect((await runSweep(h.deps, opts, { dryRun: false })).code).toBe(EXIT.OK);
    expect(h.audit.filter((a) => a.action === "polarity_sweep_run")[0].details.labelled).toBe(10);
    hourLater(h);
    expect((await runSweep(h.deps, h.opts, { dryRun: false })).reason).toMatch(/does not match the current config/);
  });
});

describe("standing approval and config hash (6.10)", () => {
  let h: Harness;
  beforeEach(() => { h = makeHarness(); seedSweep(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("a missing approval refuses, audited, with zero writes and zero classifications", async () => {
    const r = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/no standing approval/);
    expect(h.audit).toEqual([{ action: "polarity_sweep_refused", details: { reason: "approval_missing" } }]);
    expect(h.q.writes()).toHaveLength(0);
    expect(h.classifyCalls).toHaveLength(0);
  });

  it("an approval whose hash does not match refuses", async () => {
    await approve(h);
    const p = join(h.stateDir, "sweep-approval.json");
    writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), config_sha256: "9".repeat(64) }));
    const r = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r.reason).toMatch(/does not match/);
    expect(h.audit[0]).toEqual({ action: "polarity_sweep_refused", details: { reason: "approval_mismatch" } });
    expect(h.q.writes()).toHaveLength(0);
  });

  it("the config hash covers model_layer_digest, propagate_max_points and propagate_backlog_refuse", () => {
    const cfg = sweepConfig(h.opts, "0123abcd", h.deps.propagateTargets);
    expect(cfg).toMatchObject({
      max_points: 500, interval_s: 3600, model: "gemma4:26b-32k", model_digest_prefix: "15a360f7ed5c",
      model_layer_digest: POLARITY_MODEL_LAYER_DIGEST, prompt_version: "pol-v1", window: "02:00-07:00",
      propagate_targets: ["replica1", "replica2"], propagate_max_points: 500, propagate_backlog_refuse: 5000,
      tool_git_sha: "0123abcd",
    });
    const base = sweepConfigSha(cfg);
    for (const k of ["model_layer_digest", "propagate_max_points", "propagate_backlog_refuse", "model_digest_prefix", "allowlist", "propagate_targets", "tool_git_sha"] as const) {
      const changed = { ...cfg, [k]: k === "model_layer_digest" || k === "model_digest_prefix" || k === "tool_git_sha" ? "x" : Array.isArray(cfg[k]) ? ["replica1"] : 1 };
      expect(sweepConfigSha(changed as never)).not.toBe(base);
    }
    expect(sweepConfigSha({ ...cfg })).toBe(base);   // canonical: key order does not matter
  });

  it.each(["model_layer_digest", "propagate_max_points", "propagate_backlog_refuse"] as const)(
    "an approval of a config with a different %s refuses the sweep until re-approved", async (k) => {
      const cfg = sweepConfig(h.opts, await h.deps.gitSha(), h.deps.propagateTargets);
      const other = sweepConfigSha({ ...cfg, [k]: k === "model_layer_digest" ? "sha256-" + "0".repeat(64) : 400 } as never);
      mkdirSync(h.stateDir, { mode: 0o700 });
      writeFileSync(join(h.stateDir, "sweep-approval.json"), JSON.stringify({ approved_at: "x", approver_words: "y", decision_id: "OD-1", config_sha256: other }), { mode: 0o600 });
      expect((await runSweep(h.deps, h.opts, { dryRun: false })).code).toBe(EXIT.REFUSED);
      await approve(h);
      expect((await runSweep(h.deps, h.opts, { dryRun: false })).code).toBe(EXIT.OK);
    });

  it("--approve-sweep refuses a hash that is not the current config's, a bad decision id and empty words", async () => {
    const good = await currentSweepConfigSha(h.deps, h.opts);
    expect((await approveSweep(h.deps, h.opts, { configSha: "a".repeat(64), approverWords: "yes", decisionId: "OD-9" })).reason).toMatch(/does not match/);
    expect((await approveSweep(h.deps, h.opts, { configSha: good, approverWords: "yes", decisionId: "D-9" })).code).toBe(EXIT.USAGE);
    expect((await approveSweep(h.deps, h.opts, { configSha: good, approverWords: "  ", decisionId: "OD-9" })).code).toBe(EXIT.USAGE);
    expect(existsSync(join(h.stateDir, "sweep-approval.json"))).toBe(false);
    await approve(h);
    const a = JSON.parse(readFileSync(join(h.stateDir, "sweep-approval.json"), "utf8"));
    expect(Object.keys(a)).toEqual(["approved_at", "approver_words", "decision_id", "config_sha256"]);
    expect(a).toMatchObject({ approver_words: "Yes, approve the hourly sweep", decision_id: "OD-99", config_sha256: good });
  });

  it("H3: a code change (tool_git_sha) invalidates the standing approval until re-approved", async () => {
    await approve(h);
    expect((await runSweep(h.deps, h.opts, { dryRun: false })).code).toBe(EXIT.OK);
    hourLater(h);
    h.deps.gitSha = async () => "fedcba98";
    const r = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/does not match/);
    await approve(h);
    expect((await runSweep(h.deps, h.opts, { dryRun: false })).code).toBe(EXIT.OK);
  });

  it("H3: an approval cannot bind an unknown tool git sha", async () => {
    h.deps.gitSha = async () => "unknown";
    const cfgSha = await currentSweepConfigSha(h.deps, h.opts);
    const r = await approveSweep(h.deps, h.opts, { configSha: cfgSha, approverWords: "yes", decisionId: "OD-9" });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/git sha is unknown/);
    expect(existsSync(join(h.stateDir, "sweep-approval.json"))).toBe(false);
  });

  it("H3 round 2: an approval cannot bind a checkout with uncommitted tracked changes", async () => {
    expect(describeGitState("0123abcd\n", "")).toBe("0123abcd");
    expect(describeGitState("0123abcd\n", " M dist/polarity-backfill.js\n")).toBe("0123abcd-dirty");
    h.deps.gitSha = async () => describeGitState("0123abcd", " M src/polarity-backfill.ts\n");
    const cfgSha = await currentSweepConfigSha(h.deps, h.opts);
    const r = await approveSweep(h.deps, h.opts, { configSha: cfgSha, approverWords: "yes", decisionId: "OD-9" });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/uncommitted changes/);
    expect(existsSync(join(h.stateDir, "sweep-approval.json"))).toBe(false);
  });

  it("H3 round 2: a standing approval stops matching once a tracked file is edited", async () => {
    await approve(h);
    expect((await runSweep(h.deps, h.opts, { dryRun: false })).code).toBe(EXIT.OK);
    hourLater(h);
    h.deps.gitSha = async () => describeGitState("0123abcd", " M dist/polarity-backfill.js\n");
    const r = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/does not match/);
  });

  it("H3: approver words and the OD id are kept exactly as given; empty or malformed values refuse", async () => {
    const good = await currentSweepConfigSha(h.deps, h.opts);
    for (const decisionId of ["", " OD-9", "OD-9 ", "od-9", "OD-", "OD-9a", "OD-1\n"]) {
      expect((await approveSweep(h.deps, h.opts, { configSha: good, approverWords: "yes", decisionId })).code, decisionId).toBe(EXIT.USAGE);
    }
    expect((await approveSweep(h.deps, h.opts, { configSha: good, approverWords: "", decisionId: "OD-9" })).code).toBe(EXIT.USAGE);
    expect(existsSync(join(h.stateDir, "sweep-approval.json"))).toBe(false);
    const words = "  Yes, approve the hourly sweep.\n  -- operator  ";
    const r = await approveSweep(h.deps, h.opts, { configSha: good, approverWords: words, decisionId: "OD-12345" });
    expect(r.code).toBe(EXIT.OK);
    const a = JSON.parse(readFileSync(join(h.stateDir, "sweep-approval.json"), "utf8"));
    expect(a.approver_words).toBe(words);
    expect(a.decision_id).toBe("OD-12345");
  });
});

describe("OD-38: the standing approval expires 30 days after approved_at", () => {
  const DAY = 24 * 3600 * 1000;
  let h: Harness;
  const advance = (ms: number) => { h.now.d = new Date(h.now.d.getTime() + ms); };
  const approvalPath = () => join(h.stateDir, "sweep-approval.json");
  const setApprovedAt = (v: unknown) => {
    writeFileSync(approvalPath(), JSON.stringify({ ...JSON.parse(readFileSync(approvalPath(), "utf8")), approved_at: v }));
  };
  beforeEach(() => { h = makeHarness(); seedSweep(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("SWEEP_APPROVAL_MAX_AGE_MS is exported and is 30 days", () => {
    expect(SWEEP_APPROVAL_MAX_AGE_MS).toBe(30 * DAY);
  });

  it("the approval output states the expiry date, 30 days after approved_at", async () => {
    const approvedAt = h.now.d.toISOString();
    await approve(h);
    const want = new Date(h.now.d.getTime() + 30 * DAY).toISOString();
    expect(JSON.parse(readFileSync(approvalPath(), "utf8")).approved_at).toBe(approvedAt);
    expect(h.out[h.out.length - 1]).toBe(
      `polarity_sweep approved config_sha256=${await currentSweepConfigSha(h.deps, h.opts)} decision_id=OD-99 expires_at=${want}`);
  });

  it("29 days after approval the sweep runs", async () => {
    await approve(h);
    advance(29 * DAY);
    const r = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r.code, r.reason).toBe(EXIT.OK);
    expect(h.audit.some((a) => a.action === "polarity_sweep_run")).toBe(true);
  });

  it("exactly 30 days still runs; 30 days + 1 s refuses, audited, with zero writes and zero classifications", async () => {
    await approve(h);
    const expires = new Date(h.now.d.getTime() + 30 * DAY).toISOString();
    advance(30 * DAY + 1000);
    const r = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toBe(`sweep: standing approval expired at ${expires} (30 days after approved_at; re-run --sweep --dry-run and re-approve)`);
    expect(h.audit).toEqual([{ action: "polarity_sweep_refused", details: { reason: "approval_expired", expired_at: expires } }]);
    expect(h.q.writes()).toHaveLength(0);
    expect(h.classifyCalls).toHaveLength(0);
    // The boundary itself: one second earlier (exactly 30 days) is still inside the approval.
    advance(-1000);
    expect((await runSweep(h.deps, h.opts, { dryRun: false })).code).toBe(EXIT.OK);
  });

  it("a re-approval resets the clock", async () => {
    await approve(h);
    advance(29 * DAY);
    await approve(h);                                   // same config and commit, fresh approved_at
    advance(29 * DAY);                                  // 58 days after the first approval
    expect((await runSweep(h.deps, h.opts, { dryRun: false })).code).toBe(EXIT.OK);
    advance(DAY + 1000);                                // 30 days + 1 s after the re-approval
    const r = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/expired at/);
  });

  it.each([["x"], [""], ["2026-10-11"], ["2026-10-11T12:00:00Z"], ["2026-13-40T00:00:00.000Z"], [12345], [null]])(
    "an unparseable approved_at (%j) refuses, audited, with zero writes", async (bad) => {
      await approve(h);
      setApprovedAt(bad);
      const r = await runSweep(h.deps, h.opts, { dryRun: false });
      expect(r.code).toBe(EXIT.REFUSED);
      expect(r.reason).toMatch(/approved_at is not a UTC ISO-8601 timestamp/);
      expect(h.audit).toEqual([{ action: "polarity_sweep_refused", details: { reason: "approval_unparseable" } }]);
      expect(h.q.writes()).toHaveLength(0);
      expect(h.classifyCalls).toHaveLength(0);
    });

  it("a missing approved_at refuses", async () => {
    await approve(h);
    const { approved_at: _drop, ...rest } = JSON.parse(readFileSync(approvalPath(), "utf8"));
    writeFileSync(approvalPath(), JSON.stringify(rest));
    expect((await runSweep(h.deps, h.opts, { dryRun: false })).reason).toMatch(/approved_at is not a UTC ISO-8601 timestamp/);
  });

  it("an approved_at later than now refuses (it would stretch the 30 days)", async () => {
    await approve(h);
    setApprovedAt(new Date(h.now.d.getTime() + DAY).toISOString());
    const r = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/later than now/);
    expect(h.audit).toEqual([{ action: "polarity_sweep_refused", details: { reason: "approval_future" } }]);
  });

  it("the dry run needs no approval, so an expired one does not stop it", async () => {
    await approve(h);
    advance(31 * DAY);
    const r = await runSweep(h.deps, h.opts, { dryRun: true });
    expect(r.code).toBe(EXIT.OK);
    expect(h.audit).toHaveLength(0);
  });
});

describe("A-4: model pin every run, no fixture check", () => {
  let h: Harness;
  beforeEach(async () => { h = makeHarness(); seedSweep(h); await approve(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("checks the model chain on every run and never reads the classifier fixtures (fs spy)", async () => {
    const reads: string[] = [];
    h.deps.fs = { ...nodeBackfillFs, readFile: (p) => { reads.push(p); return nodeBackfillFs.readFile(p); } };
    h.deps.fixtures = { scored: join(h.tmp, "absent-scored.json"), adversarial: join(h.tmp, "absent-adv.json") };
    await runSweep(h.deps, h.opts, { dryRun: false });
    hourLater(h);
    await runSweep(h.deps, h.opts, { dryRun: true });
    expect(h.chainCalls.n).toBe(2);
    expect(reads.some((p) => p.includes("polarity-classifier"))).toBe(false);
    expect(reads.some((p) => p.includes("absent-"))).toBe(false);
  });

  it.each([["manifest_digest_mismatch"], ["model_layer_mismatch"]] as const)("a pin failure (%s) aborts with zero writes", async (failure) => {
    h.deps.modelChain = async () => ({ ok: false, failure });
    const r = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(h.q.calls).toHaveLength(0);
    expect(h.classifyCalls).toHaveLength(0);
  });

  it("C-POL-28b chain step 3: a stub ps argv naming another --model blob aborts the sweep", async () => {
    const manifest = { mediaType: "application/vnd.docker.distribution.manifest.v2+json", layers: [
      { mediaType: "application/vnd.ollama.image.model", digest: POLARITY_MODEL_LAYER_DIGEST.replace("sha256-", "sha256:") },
      { mediaType: "application/vnd.ollama.image.projector", digest: POLARITY_MODEL_PROJECTOR_DIGEST.replace("sha256-", "sha256:") }] };
    h.deps.modelChain = () => checkPolarityModelChain({
      ollamaUrl: "http://127.0.0.1:11434", modelsDir: "/nonexistent", readFile: async () => JSON.stringify(manifest),
      fetchImpl: (async () => new Response(JSON.stringify({ models: [{ name: "gemma4:26b-32k", digest: POLARITY_MODEL_MANIFEST_DIGEST }] }))) as typeof fetch,
      runnerArgv: [`/x/llama-server --model /b/sha256-${"7".repeat(64)} --mmproj /b/${POLARITY_MODEL_PROJECTOR_DIGEST}`],
    });
    const r = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r.reason).toContain("runner_layer_mismatch");
    expect(h.q.writes()).toHaveLength(0);
  });
});

describe("N-1: propagation only through the injected BackfillDeps.propagate seam", () => {
  let h: Harness;
  beforeEach(async () => { h = makeHarness(); seedSweep(h); await approve(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("run(target) is called once per configured target, in table order, after the primary host's sweep", async () => {
    const order: string[] = [];
    const s = stubSeam({}, order);
    h.deps.propagate = s.seam;
    const realAudit = h.deps.appendAudit;
    h.deps.appendAudit = async (a, d) => { order.push(a); return realAudit(a, d); };
    expect((await runSweep(h.deps, h.opts, { dryRun: false })).code).toBe(EXIT.OK);
    expect(h.deps.propagateTargets).toEqual(["replica1", "replica2"]);
    expect(s.calls).toEqual(["run:replica1", "run:replica2"]);
    expect(order).toEqual(["polarity_sweep_run", "run:replica1", "run:replica2"]);
    expect(h.out).toContain("polarity_sweep propagate target=replica1 ok written=3");
  });

  it("a run that throws for replica1 still leads to the replica2 call; the failure is logged and audited", async () => {
    const s = stubSeam({ replica1: { run: () => { throw new Error("tunnel: port 16334 held by another process"); } } });
    h.deps.propagate = s.seam;
    expect((await runSweep(h.deps, h.opts, { dryRun: false })).code).toBe(EXIT.OK);
    expect(s.calls).toEqual(["run:replica1", "run:replica2"]);
    expect(h.out.some((l) => l.startsWith("polarity_sweep propagate target=replica1 failed"))).toBe(true);
    expect(h.audit).toContainEqual({ action: "polarity_propagate_refused", details: { target: "replica1", reason: "error" } });
  });

  it("a refused target result is reported as such", async () => {
    h.deps.propagate = stubSeam({ replica2: { run: () => ({ refused: { backlog: 5001 } }) } }).seam;
    await runSweep(h.deps, h.opts, { dryRun: false });
    expect(h.out).toContain('polarity_sweep propagate target=replica2 refused {"backlog":5001}');
  });

  it("with no seam wired (before T19) each target is reported as not configured", async () => {
    await runSweep(h.deps, h.opts, { dryRun: false });
    expect(h.out).toContain("polarity_sweep propagate target=replica1 not configured");
    expect(h.out).toContain("polarity_sweep propagate target=replica2 not configured");
  });

  it("no propagation after a refused (approval) or stopped (pin) local sweep", async () => {
    const s = stubSeam();
    h.deps.propagate = s.seam;
    unlinkSync(join(h.stateDir, "sweep-approval.json"));
    await runSweep(h.deps, h.opts, { dryRun: false });
    h.deps.modelChain = async () => ({ ok: false, failure: "model_layer_mismatch" });
    await runSweep(h.deps, h.opts, { dryRun: true });
    expect(s.calls).toEqual([]);
  });

  it("static: neither this file nor the sweep core imports the propagation implementation", () => {
    const self = readFileSync(join(REPO_ROOT, "tests", "polarity-sweep.test.ts"), "utf8");
    const core = readFileSync(join(REPO_ROOT, "src", "polarity-backfill.ts"), "utf8");
    const importLines = (t: string) => t.split("\n").filter((l) => /^\s*import\b/.test(l) || /\bimport\(/.test(l)).join("\n");
    for (const t of [importLines(self), importLines(core)]) {
      expect(t).not.toMatch(/runPropagate|polarity-targets|polarity-tunnel|polarity-propagate/);
    }
  });
});

describe("AD-1: --sweep --dry-run", () => {
  let h: Harness;
  beforeEach(() => { h = makeHarness(); seedSweep(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("L5: an empty-string content is neither counted in the backlog nor rescanned", async () => {
    h.q.add("claude_memories", "e-1", { content: "", sensitivity: "internal" });
    const r = await runSweep(h.deps, h.opts, { dryRun: true });
    expect(r.code).toBe(EXIT.OK);
    const counts = JSON.parse(h.out.find((l) => l.startsWith("polarity_sweep_dry_run counts "))!.slice("polarity_sweep_dry_run counts ".length));
    expect(counts).toMatchObject({ backlog: 4, planned: 4 });
    expect(h.classifyCalls).not.toContain("");
  });

  it("zero store writes, no audit, no sweep-approval.json; prints counts and exactly what plan(target) returns; never calls run", async () => {
    const before = { q: h.q.snapshot(), pg: h.pg.snapshot() };
    const s = stubSeam({ replica1: { plan: () => ({ planned: 500 }) }, replica2: { plan: () => ({ refused: { backlog: 5001 } }) } });
    h.deps.propagate = s.seam;
    const r = await runSweep(h.deps, h.opts, { dryRun: true });
    expect(r.code).toBe(EXIT.OK);
    expect(h.q.writes()).toHaveLength(0);
    expect(h.pg.writeCalls()).toHaveLength(0);
    expect(h.audit).toHaveLength(0);
    expect(existsSync(join(h.stateDir, "sweep-approval.json"))).toBe(false);
    expect(existsSync(join(h.stateDir, "runs"))).toBe(false);
    expect(h.q.snapshot()).toEqual(before.q);
    expect(h.pg.snapshot()).toEqual(before.pg);
    expect(s.calls).toEqual(["plan:replica1", "plan:replica2"]);
    expect(h.out).toContain("polarity_sweep_dry_run propagate target=replica1 planned=500");
    expect(h.out).toContain('polarity_sweep_dry_run propagate target=replica2 refused {"backlog":5001}');
    const counts = JSON.parse(h.out.find((l) => l.startsWith("polarity_sweep_dry_run counts "))!.slice("polarity_sweep_dry_run counts ".length));
    expect(counts).toMatchObject({ backlog: 4, planned: 4, config_sha256: await currentSweepConfigSha(h.deps, h.opts) });
    expect(counts.labels.claude_memories.constraint.ollama).toBe(1);
    expect(counts.labels.memories_hot.directive.ollama).toBe(1);
    expect(counts.backlog_by_collection).toMatchObject({ claude_memories: 2, memories_hot: 1, "memory.memories_cold": 1 });
  });

  it("a backlog over 5,000 is printed as refused, with no audit", async () => {
    for (let i = 0; i < 5001; i++) h.q.add("short_term_memory", `x-${i}`, { content: `F ${i}` });
    const r = await runSweep(h.deps, h.opts, { dryRun: true });
    expect(r.code).toBe(EXIT.OK);
    expect(h.out).toContain('polarity_sweep refused {"backlog":5005}');
    expect(h.audit).toHaveLength(0);
    expect(h.classifyCalls).toHaveLength(0);
  });
});

describe("C-POL-29a gate-health guard and the three-stop pause (6.10)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = makeHarness();
    for (let i = 0; i < 150; i++) h.q.add("claude_memories", `g-${String(i).padStart(3, "0")}`, { content: `Gate fact ${i} about host-alpha.` });
    await approve(h);
  });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  /** Each stopped run makes exactly 100 calls; its 50th adds one gate error, so its 100-call check sees a rise. */
  function contend(): void {
    let n = 0;
    const base = fakeClassifier(new Map(), h.classifyCalls);
    h.deps.classify = async (t, o) => {
      if (++n % 100 === 50) appendFileSync(h.gateLog("completion"), "2026-10-11 Verdict=ERROR — Ollama unreachable\n");
      return base(t, o as never);
    };
  }

  it("a count rise stops the run: exit non-zero, polarity_gate_contention audited, nothing written", async () => {
    contend();
    const r = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r.code).toBe(EXIT.GATE);
    expect(h.audit).toEqual([{ action: "polarity_gate_contention", details: { gate: "completion", delta: 1 } }]);
    expect(h.q.writes()).toHaveLength(0);
    expect(existsSync(join(h.stateDir, "sweep-paused-gate"))).toBe(false);
  });

  it("an absent gate log refuses the start with zero classifications", async () => {
    unlinkSync(h.gateLog("subagent"));
    const r = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(h.classifyCalls).toHaveLength(0);
    expect(h.q.writes()).toHaveLength(0);
  });

  it("three stops within 24 h write sweep-paused-gate; later runs exit 0 with `paused: gate`; removing the file resumes", async () => {
    contend();
    for (let i = 0; i < 3; i++) {
      expect((await runSweep(h.deps, h.opts, { dryRun: false })).code).toBe(EXIT.GATE);
      hourLater(h);
    }
    const pause = join(h.stateDir, "sweep-paused-gate");
    expect(existsSync(pause)).toBe(true);
    expect(JSON.parse(readFileSync(pause, "utf8")).stops).toHaveLength(3);
    expect(h.out.some((l) => l.startsWith("polarity_sweep paused: gate (3 stops in 24 h"))).toBe(true);
    h.deps.classify = fakeClassifier(new Map(), h.classifyCalls);
    const n = h.q.calls.length; const chain = h.chainCalls.n;
    const r = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r.code).toBe(EXIT.OK);
    expect(h.out[h.out.length - 1]).toBe("polarity_sweep paused: gate");
    expect(h.q.calls).toHaveLength(n);
    expect(h.chainCalls.n).toBe(chain);
    unlinkSync(pause);                                    // the operator's recorded words remove it
    const r2 = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r2.code).toBe(EXIT.OK);
    expect(h.audit.filter((a) => a.action === "polarity_sweep_run")[0].details.labelled).toBe(150);
  });

  it("stops more than 24 h apart do not pause", async () => {
    contend();
    for (let i = 0; i < 3; i++) {
      await runSweep(h.deps, h.opts, { dryRun: false });
      hourLater(h, 13);
    }
    expect(existsSync(join(h.stateDir, "sweep-paused-gate"))).toBe(false);
  });

  it("a dry-run stop is reported but neither audited nor counted toward the pause", async () => {
    contend();
    for (let i = 0; i < 3; i++) {
      expect((await runSweep(h.deps, h.opts, { dryRun: true })).code).toBe(EXIT.GATE);
      hourLater(h);
    }
    expect(h.audit).toHaveLength(0);
    expect(h.out.filter((l) => l.startsWith("polarity_gate_contention"))).toHaveLength(3);
    expect(existsSync(join(h.stateDir, "sweep-paused-gate"))).toBe(false);
  });
});

describe("6.9 final sweep from --verify", () => {
  let h: Harness;
  beforeEach(() => { h = makeHarness(); seedSweep(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  async function backfill(): Promise<string> {
    const d = await runDryRun(h.deps, h.opts);
    writeFileSync(join(h.stateDir, "runs", d.run_id!, "canary.ok"), JSON.stringify({ manifest_sha256: d.token }));
    expect((await runWrite(h.deps, h.opts, { approval: d.token!, manifestPath: d.manifest!, canary: false })).code).toBe(EXIT.OK);
    return d.run_id!;
  }

  it("without a standing approval the final sweep is reported as skipped", async () => {
    const id = await backfill();
    h.q.add("claude_memories", "late-1", { content: "Arrived mid-run." });
    await runVerify(h.deps, h.opts, id);
    expect(h.out).toContain("polarity_verify final_sweep skipped (no standing sweep approval; 10.7 step 8)");
    expect(h.q.get("claude_memories", "late-1")!.polarity).toBeUndefined();
  });

  it("OD-38: with an expired standing approval the final sweep is skipped and says why", async () => {
    await approve(h);
    h.now.d = new Date(h.now.d.getTime() + SWEEP_APPROVAL_MAX_AGE_MS + 1000);
    const id = await backfill();
    h.q.add("claude_memories", "late-1", { content: "Arrived mid-run." });
    await runVerify(h.deps, h.opts, id);
    expect(h.out).toContain("polarity_verify final_sweep skipped (standing sweep approval refused: approval_expired; 10.7 step 8)");
    expect(h.q.get("claude_memories", "late-1")!.polarity).toBeUndefined();
  });

  it("with the standing approval it labels mid-run arrivals and recounts", async () => {
    const id = await backfill();
    await approve(h);
    h.now.d = new Date(h.now.d.getTime() + 1000);
    h.q.add("claude_memories", "late-1", { content: "Never touch the late arrival." });
    await runVerify(h.deps, h.opts, id);
    expect(h.out.some((l) => /^polarity_verify final_sweep code=0 run_id=sweep-/.test(l))).toBe(true);
    expect(h.q.get("claude_memories", "late-1")).toMatchObject({ polarity: "constraint", polarity_source: "backfill_ollama" });
    expect(h.out.some((l) => l.startsWith("polarity_verify recount "))).toBe(true);
  });
});

describe("CLI sweep flags (6.2)", () => {
  it("parses --sweep, --sweep --dry-run, --max-points and --approve-sweep", () => {
    const hex = "b".repeat(64);
    expect(parseArgs(["--sweep"])).toMatchObject({ ok: true, args: { command: { kind: "sweep", dryRun: false } } });
    expect(parseArgs(["--sweep", "--dry-run", "--max-points", "50"])).toMatchObject({ ok: true, args: { command: { kind: "sweep", dryRun: true }, options: { maxPoints: 50 } } });
    expect(parseArgs(["--approve-sweep", hex, "--approver-words", "Yes, go", "--decision-id", "OD-40"]))
      .toMatchObject({ ok: true, args: { command: { kind: "approve_sweep", configSha: hex, approverWords: "Yes, go", decisionId: "OD-40" } } });
    expect(parseArgs(["--approve-sweep", hex]).ok).toBe(false);
    expect(parseArgs(["--approver-words", "x"]).ok).toBe(false);
    expect(parseArgs(["--sweep", "--approve", hex, "--manifest", "/m"]).ok).toBe(false);
    expect(parseArgs(["--max-points", "5"]).ok).toBe(false);
    expect(parseArgs(["--sweep", "--propagate"]).ok).toBe(false);          // T19's flag: unknown until then
  });

  it("the sweep's state-dir rule is the backfill's (C-POL-22b)", async () => {
    const h = makeHarness();
    try {
      mkdirSync(join(h.home, ".claude"), { recursive: true });
      const r = await runSweep(h.deps, { ...h.opts, stateDir: "~/.claude/polarity" }, { dryRun: false });
      expect(r.code).toBe(EXIT.REFUSED);
      expect(h.q.calls).toHaveLength(0);
      expect(existsSync(join(h.home, ".claude", "polarity"))).toBe(false);
    } finally { rmSync(h.tmp, { recursive: true, force: true }); }
  });
});
