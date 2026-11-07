// T19: label propagation to the replicas (spec rev 3.6, 6.11.5-6.11.7, 6.3 propagate
// column, 6.10 N-1; 9.1 `polarity-propagate` row; C-POL-14a-g, REQ-POL-014).
//
// Unit class. Two in-memory "replicas" (FakeQdrant replica1 and replica2) behind a fetch stub
// routed by port, the primary-host FakeQdrant, a fake tunnel IO (no ssh, lsof, ps or socket).
// Owns the N-1 end-to-end cases: the REAL BackfillDeps.propagate seam (createPropagateSeam
// -> runPropagate machinery) under runSweep, dry and real.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync, existsSync, writeFileSync, rmSync, statSync, symlinkSync, chmodSync, unlinkSync, copyFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  runSweep, approveSweep, currentSweepConfigSha, EXIT, type BackfillOptions,
} from "../src/polarity-backfill.js";
import { parseArgs, runCli, USAGE } from "../src/polarity-backfill-cli.js";
import { PROPAGATE_ALLOWLIST, TARGET_NAMES, FILTER_RECORD_MAX_AGE_MS, type TargetName } from "../src/polarity-targets.js";
import { openTunnel, connectTarget } from "../src/polarity-tunnel.js";
import { acquireLock } from "../src/polarity-backfill-io.js";
import { runPropagate, createPropagateSeam, parsePropManifest, conformingValue } from "../src/polarity-propagate.js";
import { makePropHarness, KEYS, type PropHarness } from "./helpers/polarity-propagate-fakes.js";
import { REPO_ROOT } from "./helpers/polarity-backfill-fakes.js";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const later = (h: PropHarness, s: number) => { h.now.d = new Date(h.now.d.getTime() + s * 1000); };

interface Dry { token: string; manifest: string; runId: string }
async function dry(h: PropHarness, t: TargetName = "replica1", opts: BackfillOptions = h.popts): Promise<Dry> {
  const r = await runPropagate(h.deps, h.pio, opts, { target: t, op: { kind: "dry_run" } });
  expect(r.code, r.reason).toBe(EXIT.OK);
  return { token: r.token!, manifest: r.manifest!, runId: r.run_id! };
}
const write = (h: PropHarness, d: Dry, canary: boolean, t: TargetName = "replica1", opts: BackfillOptions = h.popts) =>
  runPropagate(h.deps, h.pio, opts, { target: t, op: { kind: "write", approval: d.token, manifest: d.manifest, canary } });
const snapPath = (h: PropHarness, runId: string, canary: boolean) => join(h.stateDir, "runs", runId, ...(canary ? ["canary"] : []), "snapshot.jsonl");
const rollback = (h: PropHarness, runId: string, canary: boolean, t: TargetName = "replica1", dryRun = false) => {
  const p = snapPath(h, runId, canary);
  return runPropagate(h.deps, h.pio, h.popts, { target: t, op: { kind: "rollback", snapshot: p, snapshotSha: sha(readFileSync(p)), dryRun } });
};
const verify = (h: PropHarness, runId: string, t: TargetName = "replica1") => runPropagate(h.deps, h.pio, h.popts, { target: t, op: { kind: "verify", runId } });

/** 10.7 step 7 for one target: dry run, canary, rollback, canary.ok, full write, verify. */
async function initialPropagation(h: PropHarness, t: TargetName = "replica1"): Promise<Dry> {
  const d = await dry(h, t);
  expect((await write(h, d, true, t)).code).toBe(EXIT.OK);
  expect((await rollback(h, d.runId, true, t)).code).toBe(EXIT.OK);
  expect((await verify(h, `${d.runId}-canary`, t)).code).toBe(EXIT.OK);
  const w = await write(h, d, false, t);
  expect(w.code, w.reason).toBe(EXIT.OK);
  expect((await verify(h, d.runId, t)).code).toBe(EXIT.OK);
  return d;
}

/** Each target body ids sent in has_id clauses of target requests. */
const sentIds = (h: PropHarness): string[] => h.fetch.calls.flatMap((c) => (c.body?.filter?.must ?? []).flatMap((m: any) => m.has_id ?? []).map(String));

function seed(h: PropHarness): void {
  const m = (id: string, p: Record<string, unknown>) => h.q.add("claude_memories", id, { content: `memory text ${id}`, ...p });
  m("a-1", { polarity: "constraint", polarity_source: "backfill_ollama" });     // planned
  m("a-2", { polarity: "directive", polarity_source: "explicit" });            // planned; explicit copied unchanged
  m("a-3", { polarity: "preference" });                                       // empty source: planned as legacy
  m("a-4", { polarity: "rule", polarity_source: "backfill_ollama" });          // non-enum polarity
  m("a-5", { polarity: "constraint", polarity_source: "weird" });              // non-enum source
  m("a-6", { polarity: "directive", polarity_source: "backfill_regex" });      // target already labelled
  m("a-7", { polarity: "constraint", polarity_source: "backfill_ollama" });    // absent on the target
  m("a-8", { polarity: "directive", polarity_source: "backfill_ollama" });     // target: source set, polarity empty
  m("a-9", { polarity: "preference", polarity_source: "backfill_ollama" });    // target: stale marker, polarity empty
  m("a-10", { polarity: "constraint", polarity_source: "backfill_ollama" });   // target: explicit source, polarity empty
  m("a-11", {});                                                              // no primary-host polarity
  h.q.add("memories_hot", "h-1", { content: "hot text", polarity: "constraint", polarity_source: "backfill_ollama" });
  h.q.add("short_term_memory", "s-1", { content: "short", polarity: "constraint", polarity_source: "backfill_ollama" });
  h.pg.add("a-1", "cold row", { polarity: "constraint", polarity_source: "backfill_ollama" });
  for (const q of [h.replica1, h.replica2]) {
    const t = (id: string, p: Record<string, unknown> = {}) => q.add("claude_memories", id, { content: `memory text ${id}`, ...p });
    for (const id of ["a-1", "a-2", "a-3", "a-4", "a-5", "a-11"]) t(id);
    t("a-6", { polarity: "preference", polarity_source: "ollama" });
    t("a-8", { polarity_source: "regex" });
    t("a-9", { polarity_backfill_run: "bf-20260101T000000Z" });
    t("a-10", { polarity_source: "explicit" });
    q.add("memories_hot", "h-1", { content: "hot text" });
    q.ensure("short_term_memory").add("short_term_memory", "s-1", { content: "short" });
  }
}
const PLANNED = ["claude_memories|a-1", "claude_memories|a-2", "claude_memories|a-3", "claude_memories|a-8", "claude_memories|a-9", "memories_hot|h-1"];

describe("dry run (6.11.5 steps 1-3)", () => {
  let h: PropHarness;
  beforeEach(() => { h = makePropHarness(); seed(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("zero target writes; the manifest lists only ids present on the target with empty polarity, content-free", async () => {
    const before = h.replica1.snapshot();
    const d = await dry(h);
    expect(h.replica1.writes()).toEqual([]);
    expect(h.replica1.snapshot()).toEqual(before);
    const bytes = readFileSync(d.manifest);
    expect(sha(bytes)).toBe(d.token);
    expect(statSync(d.manifest).mode & 0o777).toBe(0o600);
    const { header, lines } = parsePropManifest(bytes);
    expect(lines.map((l) => `${l.collection}|${l.id}`)).toEqual(PLANNED);
    expect(lines.find((l) => l.id === "a-2")).toEqual({ collection: "claude_memories", id: "a-2", polarity: "directive", polarity_source: "explicit" });
    expect(lines.find((l) => l.id === "a-3")!.polarity_source).toBe("legacy");
    expect(header).toMatchObject({ type: "header", run_id: d.runId, target: "replica1", target_qdrant_version: "1.19.1", tool_git_sha: "0123abcd",
      hourly: false, allowlist: [...PROPAGATE_ALLOWLIST], source_backfill_run: null });
    expect(d.runId).toMatch(/^prop-replica1-\d{8}T\d{6}Z$/);
    expect(header.counts.by_collection.claude_memories).toMatchObject({ source_with_polarity: 10, skip_nonconforming: 2, candidates: 8,
      planned: 5, skip_target_explicit: 1, not_needed: 2, labels: { constraint: 1, directive: 2, preference: 2 } });
    expect(header.counts.backlog).toBe(6);
    expect(bytes.toString()).not.toMatch(/memory text|hot text|content/);
    expect(h.audit).toEqual([]);
    const report = JSON.parse(readFileSync(join(h.stateDir, "runs", d.runId, "report.json"), "utf8"));
    expect(report.by_collection.claude_memories).toMatchObject({ constraint: 1, directive: 2, preference: 2 });
    expect(h.out.some((l) => l.startsWith(`polarity_propagate_dry_run target=replica1 run_id=${d.runId} token=${d.token}`))).toBe(true);
  });

  it("C-POL-14b: short_term_memory and PG are never read or sent; the target's short_term_memory is untouched", async () => {
    await dry(h);
    expect(h.q.calls.some((c) => c.collection === "short_term_memory")).toBe(false);
    expect(h.replica1.calls.some((c) => c.collection === "short_term_memory")).toBe(false);
    expect(h.pg.calls).toEqual([]);
    const r = await runPropagate(h.deps, h.pio, { ...h.popts, collections: ["short_term_memory"] }, { target: "replica1", op: { kind: "dry_run" } });
    expect(r.code).toBe(EXIT.USAGE);
    const r2 = await runPropagate(h.deps, h.pio, { ...h.popts, collections: ["memory.memories_cold"] }, { target: "replica1", op: { kind: "dry_run" } });
    expect(r2.code).toBe(EXIT.USAGE);
    expect(PROPAGATE_ALLOWLIST).toEqual(["claude_memories", "memories_warm", "memories_hot", "memories_cold"]);
  });

  it("(a) C-POL-14a: a non-enum polarity or source is skip_nonconforming and never sent to the target", async () => {
    await dry(h);
    const ids = sentIds(h);
    expect(ids).not.toContain("a-4");
    expect(ids).not.toContain("a-5");
    expect(ids).toContain("a-1");
    expect(conformingValue({ polarity: "constraint" })).toEqual({ polarity: "constraint", polarity_source: "legacy" });
    expect(conformingValue({ polarity: "constraint", polarity_source: null })).toEqual({ polarity: "constraint", polarity_source: "legacy" });
    expect(conformingValue({ polarity: "Constraint", polarity_source: "ollama" })).toBeNull();
    expect(conformingValue({ polarity: "constraint", polarity_source: "" })).toBeNull();
    expect(conformingValue({ polarity: ["constraint"], polarity_source: "ollama" })).toBeNull();
  });
});

describe("write, canary and rollback (6.11.5 steps 4-6; C-POL-14b, C-POL-14d)", () => {
  let h: PropHarness;
  beforeEach(() => { h = makePropHarness(); seed(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("a full write is refused until the target canary has been written, rolled back and verified", async () => {
    const d = await dry(h);
    h.io.log.length = 0;
    const r = await write(h, d, false);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/no canary\.ok/);
    expect(h.io.log).toEqual([]);                                                // refused before any lsof or ssh
    expect(h.replica1.writes()).toEqual([]);
  });

  it("the canary writes only the target's memories_hot, with the mandatory filter and only three keys", async () => {
    const d = await dry(h);
    const r = await write(h, d, true);
    expect(r.code, r.reason).toBe(EXIT.OK);
    const writes = h.replica1.writes();
    expect(new Set(writes.map((w) => w.collection))).toEqual(new Set(["memories_hot"]));
    for (const w of writes) {
      expect(w.op).toBe("payload");
      expect(Object.keys(w.body.payload).sort()).toEqual(["polarity", "polarity_backfill_run", "polarity_source"]);
      expect(w.body.filter.must).toContainEqual({ is_empty: { key: "polarity" } });
      expect(w.body.filter.must.some((m: any) => Array.isArray(m.has_id))).toBe(true);
      expect(w.body.filter.must_not).toEqual([{ key: "polarity_source", match: { value: "explicit" } }]);
    }
    expect(h.replica1.get("memories_hot", "h-1")).toMatchObject({ polarity: "constraint", polarity_source: "backfill_ollama", polarity_backfill_run: `${d.runId}-canary` });
    expect(h.replica1.get("claude_memories", "a-1")!.polarity).toBeUndefined();
  });

  it("canary -> rollback -> canary.ok -> full write -> verify -> rollback: the target is deep-equal to before (incl. pre-existing source and stale marker)", async () => {
    const before = h.replica1.snapshot();
    const miniBefore = h.replica2.snapshot();
    const d = await dry(h);
    expect((await write(h, d, true)).code).toBe(EXIT.OK);
    expect((await verify(h, `${d.runId}-canary`)).code).toBe(EXIT.REFUSED);       // not yet rolled back
    expect((await rollback(h, d.runId, true)).code).toBe(EXIT.OK);
    expect(h.replica1.snapshot()).toEqual(before);
    expect((await verify(h, `${d.runId}-canary`)).code).toBe(EXIT.OK);
    expect(existsSync(join(h.stateDir, "runs", d.runId, "canary.ok"))).toBe(true);
    const w = await write(h, d, false);
    expect(w.code, w.reason).toBe(EXIT.OK);
    const g = (id: string) => h.replica1.get("claude_memories", id)!;
    expect(g("a-1")).toMatchObject({ polarity: "constraint", polarity_source: "backfill_ollama", polarity_backfill_run: d.runId });
    expect(g("a-2")).toMatchObject({ polarity: "directive", polarity_source: "explicit", polarity_backfill_run: d.runId });
    expect(g("a-3")).toMatchObject({ polarity: "preference", polarity_source: "legacy" });
    expect(g("a-8")).toMatchObject({ polarity: "directive", polarity_source: "backfill_ollama", polarity_backfill_run: d.runId });
    expect(g("a-9")).toMatchObject({ polarity: "preference", polarity_backfill_run: d.runId });
    expect(g("a-6")).toEqual(before.claude_memories["a-6"]);                     // already labelled: never overwritten
    expect(g("a-10")).toEqual(before.claude_memories["a-10"]);                   // explicit on the target: untouched
    for (const id of ["a-4", "a-5", "a-11"]) expect(g(id)).toEqual(before.claude_memories[id]);
    expect(h.replica1.get("claude_memories", "a-7")).toBeUndefined();                  // never created
    expect(Object.keys(h.replica1.snapshot().claude_memories).sort()).toEqual(Object.keys(before.claude_memories).sort());
    expect(h.replica1.snapshot().short_term_memory).toEqual(before.short_term_memory);
    expect(h.replica2.snapshot()).toEqual(miniBefore);
    const v = await verify(h, d.runId);
    expect(v.code, v.reason).toBe(EXIT.OK);
    const vline = JSON.parse(h.out.filter((l) => l.startsWith("polarity_propagate_verify {")).at(-1)!.slice("polarity_propagate_verify ".length));
    expect(vline).toMatchObject({ target: "replica1", target_empty_among_shared: 0, total_marked: 6 });
    const rd = await rollback(h, d.runId, false, "replica1", true);                      // dry: counts only
    expect(rd.code).toBe(EXIT.OK);
    expect(h.replica1.get("claude_memories", "a-1")!.polarity).toBe("constraint");
    expect((await rollback(h, d.runId, false)).code).toBe(EXIT.OK);
    expect(h.replica1.snapshot()).toEqual(before);
    const rb = JSON.parse(readFileSync(join(h.stateDir, "runs", d.runId, "rollback.done"), "utf8"));
    expect(rb).toMatchObject({ target: "replica1", restored: 6, changed_since: 0, marker_only: 0, remaining_marked: 0 });
  });

  it("rollback leaves a point changed on the target after the write untouched", async () => {
    const d = await initialPropagation(h);
    h.replica1.get("claude_memories", "a-1")!.polarity_source = "explicit";            // a user re-labelled it on replica1
    h.replica1.get("claude_memories", "a-1")!.polarity = "preference";
    expect((await rollback(h, d.runId, false)).code).toBe(EXIT.OK);
    expect(h.replica1.get("claude_memories", "a-1")).toMatchObject({ polarity: "preference", polarity_source: "explicit" });
    expect(h.replica1.get("claude_memories", "a-2")!.polarity).toBeUndefined();
    const rb = JSON.parse(readFileSync(join(h.stateDir, "runs", d.runId, "rollback.done"), "utf8"));
    expect(rb).toMatchObject({ changed_since: 1, restored: 5 });
  });

  it("H5: a point that turns explicit after the pre-check is never touched by the restore", async () => {
    const d = await initialPropagation(h);
    let flipped = false;
    h.fetch.hook = (c) => {
      if (!flipped && c.path.includes("/points/payload")) {
        flipped = true;                                                            // a user marks it explicit mid-rollback
        h.replica1.get("claude_memories", "a-1")!.polarity_source = "explicit";
      }
    };
    const r = await rollback(h, d.runId, false);
    expect(flipped).toBe(true);
    expect(h.replica1.get("claude_memories", "a-1")).toMatchObject({ polarity: "constraint", polarity_source: "explicit", polarity_backfill_run: d.runId });
    // M2: the explicit point still carries the marker and the pre-check counted it as restorable: incomplete.
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toBe("refused: rollback incomplete 1");
    expect(existsSync(join(h.stateDir, "runs", d.runId, "rollback.done"))).toBe(false);
  });

  it("H5: phase 2 never touches an explicit marker-carrying point outside the snapshot", async () => {
    const d = await initialPropagation(h);
    h.replica1.add("claude_memories", "x-1", { content: "copied later", polarity: "directive", polarity_source: "explicit", polarity_backfill_run: d.runId });
    h.replica1.add("claude_memories", "x-2", { content: "copied later", polarity: "directive", polarity_source: "backfill_ollama", polarity_backfill_run: d.runId });
    const r = await rollback(h, d.runId, false);
    expect(r.code, r.reason).toBe(EXIT.OK);
    expect(h.replica1.get("claude_memories", "x-1")).toMatchObject({ polarity: "directive", polarity_source: "explicit", polarity_backfill_run: d.runId });
    expect(h.replica1.get("claude_memories", "x-2")).not.toHaveProperty("polarity");
    const rb = JSON.parse(readFileSync(join(h.stateDir, "runs", d.runId, "rollback.done"), "utf8"));
    expect(rb).toMatchObject({ marker_only: 1, untouched_explicit: 1, remaining_marked: 1, incomplete: 0 });
  });

  it("R2-1: an explicit line over a non-empty before-image restores every key and clears the marker", async () => {
    h.q.add("claude_memories", "r-1", { content: "memory text r-1", polarity: "directive", polarity_source: "explicit" });
    h.q.add("claude_memories", "r-2", { content: "memory text r-2", polarity: "constraint", polarity_source: "explicit" });
    h.replica1.add("claude_memories", "r-1", { content: "memory text r-1", polarity_source: "regex" });
    h.replica1.add("claude_memories", "r-2", { content: "memory text r-2", polarity_source: "regex", polarity_backfill_run: "bf-20260101T000000Z" });
    const before = h.replica1.snapshot();
    const d = await initialPropagation(h);
    expect(h.replica1.get("claude_memories", "r-1")).toMatchObject({ polarity: "directive", polarity_source: "explicit", polarity_backfill_run: d.runId });
    const r = await rollback(h, d.runId, false);
    expect(r.code, r.reason).toBe(EXIT.OK);
    expect(h.replica1.get("claude_memories", "r-1")).toEqual(before.claude_memories["r-1"]);
    expect(h.replica1.get("claude_memories", "r-2")).toEqual(before.claude_memories["r-2"]);
    expect(h.replica1.snapshot()).toEqual(before);
    const rb = JSON.parse(readFileSync(join(h.stateDir, "runs", d.runId, "rollback.done"), "utf8"));
    expect(rb).toMatchObject({ remaining_marked: 0, incomplete: 0 });
  });

  it("R2-1: a user re-label between restore steps is never overwritten, and the rollback refuses", async () => {
    h.q.add("claude_memories", "r-1", { content: "memory text r-1", polarity: "directive", polarity_source: "explicit" });
    h.replica1.add("claude_memories", "r-1", { content: "memory text r-1", polarity_source: "regex" });
    const d = await initialPropagation(h);
    let payloadCalls = 0;
    h.fetch.hook = (c) => {
      if (c.path.includes("/points/payload") && (c.body.filter?.must ?? []).some((m: any) => (m.has_id ?? []).map(String).includes("r-1"))
        && ++payloadCalls === 2) {
        Object.assign(h.replica1.get("claude_memories", "r-1")!, { polarity: "preference", polarity_source: "explicit" });   // after the polarity step
      }
    };
    const r = await rollback(h, d.runId, false);
    expect(payloadCalls).toBeGreaterThanOrEqual(2);
    expect(h.replica1.get("claude_memories", "r-1")).toMatchObject({ polarity: "preference", polarity_source: "explicit", polarity_backfill_run: d.runId });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toBe("refused: rollback incomplete 1");
  });

  it("M2: a rollback that leaves points marked writes no rollback.done and exits non-zero", async () => {
    const d = await initialPropagation(h);
    h.fetch.hook = (c) => (c.path.includes("/points/payload") ? { status: 200, json: {} } : undefined);   // acknowledged, not applied
    const r = await rollback(h, d.runId, false);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toBe("refused: rollback incomplete 6");
    expect(existsSync(join(h.stateDir, "runs", d.runId, "rollback.done"))).toBe(false);
    expect(h.err.some((l) => l.includes("refused: rollback incomplete 6"))).toBe(true);
    const line = JSON.parse(h.out.filter((l) => l.startsWith("polarity_propagate_rollback {")).at(-1)!.slice("polarity_propagate_rollback ".length));
    expect(line).toMatchObject({ restored: 6, remaining_marked: 6, incomplete: 6 });
  });

  it("audit events carry target, go to the primary-host audit_log only, and never hold the key", async () => {
    const d = await initialPropagation(h);
    const prop = h.audit.filter((a) => a.action.startsWith("polarity_propagate_"));
    expect(new Set(prop.map((a) => a.action))).toEqual(new Set(["polarity_propagate_start", "polarity_propagate_batch", "polarity_propagate_finish", "polarity_propagate_rollback"]));
    for (const a of prop) expect(a.details.target).toBe("replica1");
    expect(h.fetch.calls.some((c) => /audit_log/.test(c.path))).toBe(false);
    expect(h.replica1.calls.some((c) => c.collection === "audit_log")).toBe(false);
    const all = h.allOutputs();
    expect(all).not.toContain(KEYS.replica1);
    expect(all).not.toContain(KEYS.replica2);
    expect(all).not.toMatch(/memory text|hot text/);
    expect(d.runId).toMatch(/^prop-replica1-/);
  });

  it("C-POL-11/12: the shared lock and the 02:00-07:00 window refuse with zero ssh and zero requests", async () => {
    const lk = await acquireLock(h.deps.fs, h.stateDir, "dry_run", new Date());
    expect(lk.ok).toBe(true);
    const r = await runPropagate(h.deps, h.pio, h.popts, { target: "replica1", op: { kind: "dry_run" } });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/lock: held/);
    if (lk.ok) await lk.lock.release();
    h.now.d = new Date(2026, 9, 12, 3, 0, 0);
    const w = await runPropagate(h.deps, h.pio, h.popts, { target: "replica1", op: { kind: "dry_run" } });
    expect(w.code).toBe(EXIT.WINDOW);
    expect(h.io.log).toEqual([]);
    expect(h.fetch.calls).toEqual([]);
  });

  it("6.8: a full write stopped by a transport error resumes on the next invocation of the same command", async () => {
    const d = await dry(h);
    expect((await write(h, d, true)).code).toBe(EXIT.OK);
    expect((await rollback(h, d.runId, true)).code).toBe(EXIT.OK);
    expect((await verify(h, `${d.runId}-canary`)).code).toBe(EXIT.OK);
    let n = 0;
    h.fetch.hook = (c) => {
      if (c.path.includes("/points/payload") && ++n === 2) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    };
    const w1 = await runPropagate(h.deps, h.pio, { ...h.popts, batchSize: 10 }, { target: "replica1", op: { kind: "write", approval: d.token, manifest: d.manifest, canary: false } });
    expect(w1.code).toBe(EXIT.REFUSED);
    expect(w1.reason).toMatch(/connection_refused/);
    h.fetch.hook = null;
    const w2 = await write(h, d, false);
    expect(w2.code, w2.reason).toBe(EXIT.OK);
    expect(h.out.some((l) => l.startsWith(`polarity_propagate resume target=replica1 run_id=${d.runId}`))).toBe(true);
    expect((await verify(h, d.runId)).code).toBe(EXIT.OK);
    expect((await write(h, d, false)).reason).toMatch(/already written/);
  });
});

describe("(c) C-POL-14c: the P3/P3b filter record gates every propagation", () => {
  let h: PropHarness;
  beforeEach(() => { h = makePropHarness(); seed(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  const refusedNoContact = async (pattern: RegExp) => {
    const r = await runPropagate(h.deps, h.pio, h.popts, { target: "replica1", op: { kind: "dry_run" } });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(pattern);
    expect(r.reason).toMatch(/C-POL-14c/);
    expect(h.io.log).toEqual([]);                                                // no lsof, no ssh
    expect(h.fetch.calls).toEqual([]);
    expect(h.io.keyReads()).toEqual([]);
  };

  it("a missing record (P3b has not run) refuses with zero requests", async () => {
    unlinkSync(h.recordPath("replica1"));
    await refusedNoContact(/missing/);
  });
  it.each([
    ["accepted but not enforced", { p3b: "accepted_not_enforced" }, /P3b is not "enforced"/],
    ["unsupported", { p3b: "unsupported" }, /P3b is not "enforced"/],
    ["P3 unsupported", { p3_filter_selector: "unsupported" }, /P3 does not record/],
    ["P17 forwarding disabled", { p17_forwarding: "disabled" }, /P17/],
    ["another target's record", { target: "replica2" }, /another target/],
    ["a bad version", { qdrant_version: "latest" }, /x\.y\.z/],
    ["an extra field", { note: "x" }, /unexpected or missing fields/],
  ])("%s refuses with zero requests", async (_n, over, pattern) => {
    h.writeRecord("replica1", over);
    await refusedNoContact(pattern);
  });
  it("a group-readable or symlinked record refuses", async () => {
    chmodSync(h.recordPath("replica1"), 0o644);
    await refusedNoContact(/mode must be 0600/);
    const real = join(h.tmp, "rec.json");
    copyFileSync(h.recordPath("replica1"), real);
    unlinkSync(h.recordPath("replica1"));
    symlinkSync(real, h.recordPath("replica1"));
    await refusedNoContact(/not a regular file/);
  });
  it("replica2's record does not open replica1, and every mode (write, rollback, verify, the seam) is gated", async () => {
    const d = await dry(h);
    unlinkSync(h.recordPath("replica1"));
    h.io.log.length = 0; h.fetch.calls.length = 0;
    expect((await write(h, d, true)).reason).toMatch(/C-POL-14c/);
    expect((await verify(h, `${d.runId}-canary`)).reason).toMatch(/C-POL-14c/);
    await expect(createPropagateSeam(h.deps, h.pio, h.opts).plan("replica1")).rejects.toThrow(/C-POL-14c/);
    expect(h.io.log).toEqual([]);
    expect(h.fetch.calls).toEqual([]);
  });
  it("static: the propagate code has no read-before-write path", () => {
    const src = readFileSync(join(REPO_ROOT, "src", "polarity-propagate.ts"), "utf8");
    const code = src.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    expect(code).not.toMatch(/read.?before.?write|readBeforeWrite|\brbw\b|points\?wait|upsert/i);
    expect(code).not.toMatch(/setPayload\([^)]*\{\s*must:\s*\[\s*\{\s*has_id[^}]*\}\s*\]\s*\}/);   // no bare has_id-only label write
  });
});

describe("OD-39 (adversarial L6): live version check and the 30-day filter-record expiry", () => {
  let h: PropHarness;
  beforeEach(() => { h = makePropHarness(); seed(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  const DAY = 24 * 3600 * 1000;
  const ageRecord = (ms: number) => h.writeRecord("replica1", { recorded_at: new Date(h.now.d.getTime() - ms).toISOString() });
  const isVersionRead = (c: { method: string; path: string }) => c.method === "GET" && c.path === "/";
  const dryRun = (t: TargetName = "replica1") => runPropagate(h.deps, h.pio, h.popts, { target: t, op: { kind: "dry_run" } });

  it("FILTER_RECORD_MAX_AGE_MS is 30 days", () => {
    expect(FILTER_RECORD_MAX_AGE_MS).toBe(30 * 24 * 3600 * 1000);
  });

  it("matching version: GET / is the first target request of every operation, then the run proceeds", async () => {
    const d = await dry(h);
    expect(isVersionRead(h.fetch.calls[0])).toBe(true);
    expect(h.fetch.calls[0].headers["api-key"]).toBe(KEYS.replica1);
    expect(h.fetch.calls[0].body).toBeUndefined();
    expect(h.fetch.calls.filter(isVersionRead)).toHaveLength(1);
    const ops: Array<() => Promise<{ code: number; reason?: string }>> = [
      () => write(h, d, true), () => rollback(h, d.runId, true), () => verify(h, `${d.runId}-canary`), () => write(h, d, false), () => verify(h, d.runId),
    ];
    for (const op of ops) {
      const n0 = h.fetch.calls.length;
      const r = await op();
      expect(r.code, r.reason).toBe(EXIT.OK);
      expect(isVersionRead(h.fetch.calls[n0])).toBe(true);
      expect(h.fetch.calls.slice(n0).filter(isVersionRead)).toHaveLength(1);
    }
    expect((await dry(h, "replica2")).token).toMatch(/^[0-9a-f]{64}$/);              // replica2's record says 1.17.1, as its GET / does
  });

  it("mismatch (record 1.19.1, live 1.20.0): dry run, canary, full write, rollback and verify all refuse with zero target writes", async () => {
    const d = await dry(h);
    expect((await write(h, d, true)).code).toBe(EXIT.OK);
    expect((await rollback(h, d.runId, true)).code).toBe(EXIT.OK);
    expect((await verify(h, `${d.runId}-canary`)).code).toBe(EXIT.OK);         // canary.ok: the full write would run
    later(h, 2);
    const hot: BackfillOptions = { ...h.popts, collections: ["memories_hot"] };  // another scope, so d is not superseded
    const d2 = await dry(h, "replica1", hot);                                         // an unwritten manifest for the canary case
    h.setLiveVersion("replica1", "1.20.0");
    const before = h.replica1.snapshot();
    const writes0 = h.replica1.writes().length;
    const n0 = h.fetch.calls.length;
    const results = [
      ["dry run", await dryRun()],
      ["canary write", await write(h, d2, true, "replica1", hot)],
      ["full write", await write(h, d, false)],
      ["rollback", await rollback(h, d.runId, true)],
      ["rollback --dry-run", await rollback(h, d.runId, true, "replica1", true)],
      ["verify", await verify(h, `${d.runId}-canary`)],
    ] as const;
    for (const [name, r] of results) {
      expect(r.code, name).toBe(EXIT.REFUSED);
      expect(r.reason, name).toBe("target replica1 runs Qdrant 1.20.0, but the filter-probe record says 1.19.1; re-run P3/P3b on replica1 and rewrite filter-probe-replica1.json (OD-39)");
    }
    const after = h.fetch.calls.slice(n0);
    expect(after.length).toBe(results.length);                                  // the version read and nothing else
    expect(after.every(isVersionRead)).toBe(true);
    expect(h.replica1.writes().length).toBe(writes0);
    expect(h.replica1.snapshot()).toEqual(before);
    expect(h.io.children.every((c) => c.signalCode === "SIGTERM")).toBe(true);    // every tunnel closed
    h.setLiveVersion("replica1", "1.19.1");
    expect((await write(h, d, false)).code).toBe(EXIT.OK);                      // the same command runs once they match again
  });

  it("mismatch: the hourly seam's plan and run refuse before any scroll or write", async () => {
    await approveStanding(h);
    await initialPropagation(h);
    later(h, 3600);
    backlog(h, "replica1", 5, "b");
    h.setLiveVersion("replica1", "1.20.0");
    const writes0 = h.replica1.writes().length;
    const n0 = h.fetch.calls.length;
    const seam = createPropagateSeam(h.deps, h.pio, h.opts);
    await expect(seam.plan("replica1")).rejects.toThrow(/runs Qdrant 1\.20\.0, but the filter-probe record says 1\.19\.1/);
    await expect(seam.run("replica1")).rejects.toThrow(/runs Qdrant 1\.20\.0, but the filter-probe record says 1\.19\.1/);
    expect(h.fetch.calls.slice(n0).every(isVersionRead)).toBe(true);
    expect(h.fetch.calls.slice(n0)).toHaveLength(2);
    expect(h.replica1.writes().length).toBe(writes0);
    expect(existsSync(join(h.stateDir, "runs")) && readdirSync(join(h.stateDir, "runs")).filter((n) => n.startsWith("prop-replica1-")).length).toBe(1);
  });

  it("under runSweep: a replica1 mismatch logs the failed line and the sweep still runs replica2 (the runbook's 5.2 text)", async () => {
    await approveStanding(h);
    await initialPropagation(h, "replica1");
    await initialPropagation(h, "replica2");
    later(h, 3600);
    backlog(h, "replica1", 2, "n");
    backlog(h, "replica2", 2, "n");
    h.setLiveVersion("replica1", "1.20.0");
    const c2Writes = h.replica1.writes().length;
    h.out.length = 0;
    h.deps.propagate = createPropagateSeam(h.deps, h.pio, h.opts);
    expect((await runSweep(h.deps, h.opts, { dryRun: false })).code).toBe(EXIT.OK);
    expect(h.out).toContain("polarity_sweep propagate target=replica1 failed: polarity propagate replica1: target replica1 runs Qdrant 1.20.0, " +
      "but the filter-probe record says 1.19.1; re-run P3/P3b on replica1 and rewrite filter-probe-replica1.json (OD-39)");
    expect(h.out.some((l) => /^polarity_sweep propagate target=replica2 ok written=[1-9]\d*$/.test(l))).toBe(true);
    expect(h.replica1.writes().length).toBe(c2Writes);
  }, 30_000);

  it.each([
    ["HTTP 500", () => ({ status: 500, json: { status: { error: "boom" } } }), /unreadable \(HTTP 500\)/],
    ["HTTP 401", () => ({ status: 401, json: null }), /unreadable \(HTTP 401\)/],
    ["a body that is not an object", () => ({ status: 200, json: "qdrant 1.19.1" }), /unreadable \(response is not a JSON object\)/],
    ["no version field", () => ({ status: 200, json: { title: "qdrant - vector search engine" } }), /unreadable \(no x\.y\.z version/],
    ["a non x.y.z version", () => ({ status: 200, json: { version: "1.19.1-dev" } }), /unreadable \(no x\.y\.z version/],
    ["a numeric version", () => ({ status: 200, json: { version: 1.19 } }), /unreadable \(no x\.y\.z version/],
    ["connection refused", () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); }, /unreadable \(connection_refused\)/],
  ] as const)("version unreadable (%s): refused, fail closed, nothing sent after GET /", async (_n, answer, pattern) => {
    h.fetch.hook = (c) => (isVersionRead(c) ? answer() : undefined);
    const r = await dryRun();
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(pattern);
    expect(r.reason).toMatch(/fail closed \(OD-39\)/);
    expect(r.reason).not.toMatch(/boom|qdrant 1\.19\.1/);                         // no response text is echoed
    expect(h.fetch.calls).toHaveLength(1);
    expect(isVersionRead(h.fetch.calls[0])).toBe(true);
    expect(h.replica1.calls).toEqual([]);
    expect(existsSync(join(h.stateDir, "runs"))).toBe(false);
  });

  it("a record 29 days old runs, and one exactly 30 days old still runs", async () => {
    ageRecord(29 * DAY);
    expect((await dryRun()).code).toBe(EXIT.OK);
    later(h, 1);
    ageRecord(30 * DAY);
    expect((await dryRun()).code).toBe(EXIT.OK);
  });

  const refusedNoContact = async (pattern: RegExp) => {
    h.io.log.length = 0; h.fetch.calls.length = 0;
    const r = await dryRun();
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(pattern);
    expect(r.reason).toMatch(/C-POL-14c/);
    expect(h.io.log).toEqual([]);                                                // refused before any lsof or ssh
    expect(h.fetch.calls).toEqual([]);
  };

  it("a record 30 days + 1 s old refuses with zero requests", async () => {
    ageRecord(30 * DAY + 1000);
    await refusedNoContact(/replica filter record for replica1: older than 30 days \(OD-39\); re-run P3\/P3b and rewrite the record/);
  });

  it("a future-dated record refuses with zero requests", async () => {
    ageRecord(-1000);
    await refusedNoContact(/recorded_at is in the future \(OD-39\)/);
  });

  it("a record without recorded_at is treated as expired and refuses with zero requests", async () => {
    h.writeRecord("replica1", { recorded_at: undefined });
    expect(JSON.parse(readFileSync(h.recordPath("replica1"), "utf8"))).not.toHaveProperty("recorded_at");
    await refusedNoContact(/recorded_at missing, treated as expired/);
  });

  it("the expiry uses the injected clock, and gates write, rollback, verify and the seam too", async () => {
    const d = await dry(h);
    expect((await write(h, d, true)).code).toBe(EXIT.OK);                       // a canary snapshot exists to roll back
    later(h, 31 * 24 * 3600);                                                   // the record (written an hour before start) is now 31 days old
    h.io.log.length = 0; h.fetch.calls.length = 0;
    expect((await write(h, d, true)).reason).toMatch(/older than 30 days/);
    expect((await rollback(h, d.runId, true)).reason).toMatch(/older than 30 days/);
    expect((await verify(h, `${d.runId}-canary`)).reason).toMatch(/older than 30 days/);
    await expect(createPropagateSeam(h.deps, h.pio, h.opts).plan("replica1")).rejects.toThrow(/older than 30 days/);
    expect(h.io.log).toEqual([]);
    expect(h.fetch.calls).toEqual([]);
  });
});

describe("(e) C-POL-14e: token, target binding and drift", () => {
  let h: PropHarness;
  beforeEach(() => { h = makePropHarness(); seed(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  const noTargetContact = () => {
    expect(h.io.log.some((l) => l.startsWith("spawn:"))).toBe(false);
    expect(h.replica1.writes()).toEqual([]);
    expect(h.replica2.writes()).toEqual([]);
  };
  const fresh = () => { h.io.log.length = 0; };

  it("a replica1 token is refused on replica2 (and the reverse), before any ssh", async () => {
    const c = await dry(h, "replica1");
    const m = await dry(h, "replica2");
    fresh();
    const r1 = await write(h, c, true, "replica2");
    expect(r1.code).toBe(EXIT.REFUSED);
    expect(r1.reason).toMatch(/manifest is for target replica1, not replica2/);
    const r2 = await write(h, m, true, "replica1");
    expect(r2.reason).toMatch(/manifest is for target replica2, not replica1/);
    const r3 = await runPropagate(h.deps, h.pio, h.popts, { target: "replica2", op: { kind: "write", approval: c.token, manifest: m.manifest, canary: true } });
    expect(r3.reason).toMatch(/does not equal the manifest sha256/);
    noTargetContact();
    expect((await write(h, m, true, "replica2")).code).toBe(EXIT.OK);               // each token verifies against its own manifest
  });

  it("a wrong, truncated or edited manifest is refused", async () => {
    const d = await dry(h);
    fresh();
    expect((await runPropagate(h.deps, h.pio, h.popts, { target: "replica1", op: { kind: "write", approval: "0".repeat(64), manifest: d.manifest, canary: true } })).reason)
      .toMatch(/does not equal/);
    const raw = readFileSync(d.manifest, "utf8");
    writeFileSync(d.manifest, raw.replace('"id":"a-1","polarity":"constraint"', '"id":"a-1","polarity":"directive"'));
    expect((await write(h, d, true)).reason).toMatch(/does not equal/);
    writeFileSync(d.manifest, raw);
    const copy = join(h.tmp, "copy.jsonl");
    copyFileSync(d.manifest, copy);
    expect((await write(h, { ...d, manifest: copy }, true)).reason).toMatch(/not in this state dir/);
    noTargetContact();
  });

  it("72 h expiry, a newer manifest wins, tool_git_sha and target_qdrant_version drift", async () => {
    const d1 = await dry(h);
    later(h, 2);
    const d2 = await dry(h);
    fresh();
    expect((await write(h, d1, true)).reason).toMatch(/superseded by a newer manifest/);
    later(h, 73 * 3600);
    expect((await write(h, d2, true)).reason).toMatch(/older than 72 h/);
    later(h, -73 * 3600);
    h.deps.gitSha = async () => "fffffff";
    expect((await write(h, d2, true)).reason).toMatch(/tool_git_sha/);
    h.deps.gitSha = async () => "0123abcd";
    h.writeRecord("replica1", { qdrant_version: "1.20.0" });
    expect((await write(h, d2, true)).reason).toMatch(/target_qdrant_version/);
    noTargetContact();
    h.writeRecord("replica1");
    expect((await write(h, d2, true)).code).toBe(EXIT.OK);
  });

  it("more than 1% drift refuses with zero writes; at or below 1% the drifted entries are skipped", async () => {
    const d = await dry(h);
    h.replica1.get("claude_memories", "a-1")!.polarity = "preference";               // 1 of 6 changed on the target
    const r = await initialCanaryThenFull(h, d);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/drift: 1 of 6 entries changed state/);
    expect(h.replica1.writes().filter((w) => w.collection === "claude_memories")).toEqual([]);

    rmSync(h.tmp, { recursive: true, force: true });
    h = makePropHarness();
    for (let i = 0; i < 200; i++) {
      const id = `p-${String(i).padStart(3, "0")}`;
      h.q.add("memories_warm", id, { content: "t", polarity: "directive", polarity_source: "backfill_ollama" });
      h.replica1.add("memories_warm", id, { content: "t" });
    }
    h.q.add("memories_hot", "h-1", { content: "t", polarity: "directive", polarity_source: "backfill_ollama" });
    h.replica1.add("memories_hot", "h-1", { content: "t" });
    const d2 = await dry(h);
    h.q.get("memories_warm", "p-007")!.polarity = "constraint";                  // the primary-host value changed since the dry run
    h.replica1.remove("memories_warm", "p-008");                                       // vanished on the target
    const r2 = await initialCanaryThenFull(h, d2);
    expect(r2.code, r2.reason).toBe(EXIT.OK);
    expect(h.out.some((l) => /polarity_propagate write target=replica1 run_id=prop-replica1-\S+ planned=201 drifted=1 vanished=1 /.test(l))).toBe(true);
    expect(h.replica1.get("memories_warm", "p-007")!.polarity).toBeUndefined();
    expect(h.replica1.get("memories_warm", "p-009")!.polarity).toBe("directive");
  });

  it("an hourly manifest cannot be approved", async () => {
    await approveStanding(h);
    await initialPropagation(h);
    later(h, 3600);
    h.q.add("memories_warm", "w-1", { content: "t", polarity: "directive", polarity_source: "backfill_ollama" });
    h.replica1.add("memories_warm", "w-1", { content: "t" });
    const r = await createPropagateSeam(h.deps, h.pio, h.opts).run("replica1");
    const m = join(h.stateDir, "runs", r.run_id!, "manifest.jsonl");
    const w = await runPropagate(h.deps, h.pio, h.popts, { target: "replica1", op: { kind: "write", approval: sha(readFileSync(m)), manifest: m, canary: false } });
    expect(w.reason).toMatch(/hourly manifest is not approvable/);
  });
});

async function initialCanaryThenFull(h: PropHarness, d: Dry) {
  expect((await write(h, d, true)).code).toBe(EXIT.OK);
  expect((await rollback(h, d.runId, true)).code).toBe(EXIT.OK);
  expect((await verify(h, `${d.runId}-canary`)).code).toBe(EXIT.OK);
  return write(h, d, false);
}

async function approveStanding(h: PropHarness): Promise<void> {
  const r = await approveSweep(h.deps, h.opts, { configSha: await currentSweepConfigSha(h.deps, h.opts), approverWords: "Yes, approve the hourly sweep", decisionId: "OD-99" });
  expect(r.code).toBe(EXIT.OK);
}

function backlog(h: PropHarness, t: TargetName, n: number, prefix: string, collection = "claude_memories"): void {
  for (let i = 0; i < n; i++) {
    const id = `${prefix}-${String(i).padStart(5, "0")}`;
    if (!h.q.get(collection, id)) h.q.add(collection, id, { content: "t", polarity: "constraint", polarity_source: "backfill_ollama" });
    h.replica(t).add(collection, id, { content: "t" });
  }
}

describe("(f) C-POL-14f: hourly caps; the initial approved run is not capped", () => {
  let h: PropHarness;
  beforeEach(() => { h = makePropHarness(); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("the initial approved run is not capped: 600 planned -> 600 written", async () => {
    h.q.add("memories_hot", "h-1", { content: "t", polarity: "constraint", polarity_source: "backfill_ollama" });
    h.replica1.add("memories_hot", "h-1", { content: "t" });
    backlog(h, "replica1", 600, "b");
    await initialPropagation(h);
    const marked = Object.values(h.replica1.snapshot().claude_memories).filter((p) => p.polarity === "constraint").length;
    expect(marked).toBe(600);
  });

  it("hourly: 600 planned -> 500 written, the next hour the other 100; each run its own prop- id, snapshot and checkpoint", async () => {
    await approveStanding(h);
    h.q.add("memories_hot", "h-1", { content: "t", polarity: "constraint", polarity_source: "backfill_ollama" });
    h.replica1.add("memories_hot", "h-1", { content: "t" });
    await initialPropagation(h);
    later(h, 3600);
    backlog(h, "replica1", 600, "b");
    const seam = createPropagateSeam(h.deps, h.pio, h.opts);
    expect(await seam.plan("replica1")).toEqual({ planned: 500 });
    const r1 = await seam.run("replica1");
    expect(r1.written).toBe(500);
    later(h, 3600);
    const r2 = await seam.run("replica1");
    expect(r2.written).toBe(100);
    expect(r1.run_id).not.toBe(r2.run_id);
    for (const id of [r1.run_id!, r2.run_id!]) {
      expect(id).toMatch(/^prop-replica1-\d{8}T\d{6}Z$/);
      for (const f of ["manifest.jsonl", "snapshot.jsonl", "snapshot.meta.json", "checkpoint.json"]) expect(existsSync(join(h.stateDir, "runs", id, f))).toBe(true);
      expect(parsePropManifest(readFileSync(join(h.stateDir, "runs", id, "manifest.jsonl"))).header.hourly).toBe(true);
    }
    expect(await seam.plan("replica1")).toEqual({ planned: 0 });
    // Each hourly run rolls back on its own.
    const before = h.replica1.get("claude_memories", "b-00000");
    expect(before!.polarity_backfill_run).toBe(r1.run_id);
    expect((await rollback(h, r1.run_id!, false)).code).toBe(EXIT.OK);
    expect(h.replica1.get("claude_memories", "b-00000")!.polarity).toBeUndefined();
    expect(h.replica1.get("claude_memories", "b-00599")!.polarity_backfill_run).toBe(r2.run_id);
  });

  it("hourly: a 5,001 backlog refuses with polarity_propagate_refused and zero writes", async () => {
    await approveStanding(h);
    h.q.add("memories_hot", "h-1", { content: "t", polarity: "constraint", polarity_source: "backfill_ollama" });
    h.replica1.add("memories_hot", "h-1", { content: "t" });
    await initialPropagation(h);
    later(h, 3600);
    backlog(h, "replica1", 5001, "big");
    const nWrites = h.replica1.writes().length;
    const audits = h.audit.length;
    const seam = createPropagateSeam(h.deps, h.pio, h.opts);
    expect(await seam.plan("replica1")).toEqual({ refused: { backlog: 5001 } });
    expect(await seam.run("replica1")).toEqual({ refused: { backlog: 5001 } });
    expect(h.replica1.writes().length).toBe(nWrites);
    expect(h.audit.slice(audits)).toEqual([{ action: "polarity_propagate_refused", details: { target: "replica1", backlog: 5001 } }]);
  }, 30_000);

  it("hourly runs need the standing sweep approval and a completed, canaried initial propagation", async () => {
    backlog(h, "replica1", 3, "b");
    const seam = createPropagateSeam(h.deps, h.pio, h.opts);
    await expect(seam.run("replica1")).rejects.toThrow(/no standing sweep approval/);
    await approveStanding(h);
    await expect(seam.run("replica1")).rejects.toThrow(/no completed, canaried initial propagation for replica1/);
    expect(h.replica1.writes()).toEqual([]);
  });

  it("6.8: an hourly run stopped by a transport error is resumed by the next hourly run", async () => {
    await approveStanding(h);
    h.q.add("memories_hot", "h-1", { content: "t", polarity: "constraint", polarity_source: "backfill_ollama" });
    h.replica1.add("memories_hot", "h-1", { content: "t" });
    await initialPropagation(h);
    later(h, 3600);
    backlog(h, "replica1", 30, "b");
    const seam = createPropagateSeam(h.deps, h.pio, { ...h.opts, batchSize: 10 });
    let n = 0;
    h.fetch.hook = (c) => { if (c.path.includes("/points/payload") && ++n === 2) throw Object.assign(new Error("reset"), { code: "ECONNRESET" }); };
    await expect(seam.run("replica1")).rejects.toThrow(/connection_reset/);
    h.fetch.hook = null;
    later(h, 3600);
    const r = await seam.run("replica1");
    expect(h.out.some((l) => l.includes("resumed run_id="))).toBe(true);
    const all = Object.entries(h.replica1.snapshot().claude_memories).filter(([k]) => k.startsWith("b-"));
    expect(all.every(([, p]) => p.polarity === "constraint" && p.polarity_backfill_run === r.run_id)).toBe(true);
  });
});

describe("(g) C-POL-14g: method/path allowlist at the real target client", () => {
  let h: PropHarness;
  beforeEach(() => { h = makePropHarness(); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("PUT /collections/c/points, /points/delete, DELETE /collections/c, any GET but a bare GET /, and audit_log throw before the fetch stub is called", async () => {
    const lk = await acquireLock(h.deps.fs, h.stateDir, "propagate", new Date());
    if (!lk.ok) throw new Error("lock");
    const o = await openTunnel(h.io, "replica1", h.stateDir, lk.lock);
    if (!o.ok) throw new Error(o.reason);
    const c = await connectTarget(h.io, h.pio.fetchImpl, o.tunnel, PROPAGATE_ALLOWLIST);
    if (!c.ok) throw new Error(c.reason);
    const cases: Array<[string, string, unknown]> = [
      ["PUT", "/collections/memories_hot/points", { points: [] }],
      ["PUT", "/collections/memories_hot/points/payload?wait=true", { payload: { polarity: "x" }, filter: {} }],   // overwrite-payload
      ["POST", "/collections/memories_hot/points/delete", { points: ["h-1"] }],
      ["DELETE", "/collections/memories_hot", {}],
      ["GET", "/", {}],                                                          // GET / with a body
      ["GET", "/collections", undefined],
      ["GET", "/?x=1", undefined],
      ["GET", "/collections/memories_hot/points/scroll", undefined],
      ["HEAD", "/", undefined],
      ["POST", "/", undefined],
      ["POST", "/collections/audit_log/points/scroll", {}],
      ["POST", "/collections/procedures/points/payload", { payload: { polarity: "x" }, filter: {} }],
      ["POST", "/collections/memories_hot/points/payload", { payload: { gov_approval_status: "pending_review" }, filter: {} }],
    ];
    for (const [m, p, b] of cases) await expect(c.client.transport(m, p, b)).rejects.toThrow(/refused before sending/);
    expect(h.fetch.calls).toEqual([]);
    expect(c.client.sent()).toBe(0);
    const ok = await c.client.transport("POST", "/collections/memories_hot/points/count", { exact: true });
    expect(ok.status).toBe(200);
    expect(h.fetch.calls).toHaveLength(1);
    const root = await c.client.transport("GET", "/", undefined);                  // OD-39: the one allowed GET
    expect(root).toMatchObject({ status: 200, json: { version: "1.19.1" } });
    expect(h.fetch.calls).toHaveLength(2);
    expect(h.fetch.calls[1]).toMatchObject({ method: "GET", path: "/", body: undefined });
    expect(h.fetch.calls[1].headers["api-key"]).toBe(KEYS.replica1);
    expect(h.fetch.calls[1].headers).not.toHaveProperty("Content-Type");
    await o.tunnel.close();
    await lk.lock.release();
  });
});

describe("N-1 (owned by T19): the real seam under runSweep", () => {
  let h: PropHarness;
  beforeEach(() => { h = makePropHarness(); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("the target table order is the sweep's order", () => {
    expect(TARGET_NAMES).toEqual(["replica1", "replica2"]);
    expect(h.deps.propagateTargets).toEqual([...TARGET_NAMES]);
  });

  it("--sweep --dry-run: replica1 (600 backlog) plans 500, replica2 (5,001) refused; zero writes, no audit, no approval file", async () => {
    backlog(h, "replica2", 5001, "big");
    for (let i = 0; i < 600; i++) h.replica1.add("claude_memories", `big-${String(i).padStart(5, "0")}`, { content: "t" });
    h.deps.propagate = createPropagateSeam(h.deps, h.pio, h.opts);
    const r = await runSweep(h.deps, h.opts, { dryRun: true });
    expect(r.code).toBe(EXIT.OK);
    expect(h.out).toContain("polarity_sweep_dry_run propagate target=replica1 planned=500");
    expect(h.out).toContain('polarity_sweep_dry_run propagate target=replica2 refused {"backlog":5001}');
    expect(h.replica1.writes()).toEqual([]);
    expect(h.replica2.writes()).toEqual([]);
    expect(h.q.writes()).toEqual([]);
    expect(h.audit).toEqual([]);
    expect(existsSync(join(h.stateDir, "sweep-approval.json"))).toBe(false);
    expect(existsSync(join(h.stateDir, "runs"))).toBe(false);
    expect(h.io.children.every((c) => c.signalCode === "SIGTERM")).toBe(true);    // both tunnels closed
  }, 30_000);

  it("the CLI wires the real seam for --sweep (no 'not configured')", async () => {
    backlog(h, "replica1", 3, "b");
    const r = await runCli(["--sweep", "--dry-run", "--state-dir", h.stateDir], h.deps, h.pio);
    expect(r.code).toBe(EXIT.OK);
    expect(h.out).toContain("polarity_sweep_dry_run propagate target=replica1 planned=3");
    expect(h.out).toContain("polarity_sweep_dry_run propagate target=replica2 planned=0");
    expect(h.out.some((l) => l.includes("not configured"))).toBe(false);
  });

  it("a real sweep: each run(target) gets its own prop-<target> run id, snapshot and checkpoint; a 5,001 target writes nothing and is refused", async () => {
    await approveStanding(h);
    h.q.add("memories_hot", "h-1", { content: "t", polarity: "constraint", polarity_source: "backfill_ollama" });
    h.replica1.add("memories_hot", "h-1", { content: "t" });
    h.replica2.add("memories_hot", "h-1", { content: "t" });
    await initialPropagation(h, "replica1");
    await initialPropagation(h, "replica2");
    later(h, 3600);
    backlog(h, "replica1", 4, "n");
    backlog(h, "replica2", 3, "n");
    h.deps.propagate = createPropagateSeam(h.deps, h.pio, h.opts);
    expect((await runSweep(h.deps, h.opts, { dryRun: false })).code).toBe(EXIT.OK);
    const lines = h.out.filter((l) => l.startsWith("polarity_sweep propagate target="));
    expect(lines).toEqual(["polarity_sweep propagate target=replica1 ok written=4", "polarity_sweep propagate target=replica2 ok written=3"]);
    const runs = readdirSync(join(h.stateDir, "runs")).filter((n) => /^prop-/.test(n));
    const hourly = runs.filter((n) => parsePropManifest(readFileSync(join(h.stateDir, "runs", n, "manifest.jsonl"))).header.hourly);
    expect(hourly.map((n) => n.split("-")[1]).sort()).toEqual(["replica1", "replica2"]);
    for (const n of hourly) {
      for (const f of ["snapshot.jsonl", "checkpoint.json"]) expect(existsSync(join(h.stateDir, "runs", n, f))).toBe(true);
      const t = n.split("-")[1] as TargetName;
      expect(h.replica(t).get("claude_memories", "n-00000")!.polarity_backfill_run).toBe(n);
    }

    later(h, 3600);
    backlog(h, "replica2", 5001, "big");
    const miniWrites = h.replica2.writes().length;
    h.out.length = 0;
    expect((await runSweep(h.deps, h.opts, { dryRun: false })).code).toBe(EXIT.OK);
    expect(h.out).toContain('polarity_sweep propagate target=replica2 refused {"backlog":5001}');
    expect(h.replica2.writes().length).toBe(miniWrites);
    expect(h.audit.filter((a) => a.action === "polarity_propagate_refused").at(-1)).toEqual({ action: "polarity_propagate_refused", details: { target: "replica2", backlog: 5001 } });
  }, 60_000);
});

describe("CLI flags (6.2) and build note (a)", () => {
  const hex = "a".repeat(64);
  it("--propagate --target <t> combines with --dry-run, --approve [--canary], --rollback, --verify only", () => {
    expect(parseArgs(["--propagate", "--target", "replica1"])).toMatchObject({ ok: true, args: { command: { kind: "propagate", target: "replica1", op: { kind: "dry_run" } }, options: { collections: [...PROPAGATE_ALLOWLIST] } } });
    expect(parseArgs(["--propagate", "--target", "replica2", "--dry-run"])).toMatchObject({ ok: true, args: { command: { target: "replica2", op: { kind: "dry_run" } } } });
    expect(parseArgs(["--propagate", "--target", "replica1", "--approve", hex, "--manifest", "/m", "--canary"])).toMatchObject({ ok: true, args: { command: { op: { kind: "write", canary: true } } } });
    expect(parseArgs(["--propagate", "--target", "replica1", "--rollback", "/s", "--snapshot-sha256", hex, "--dry-run"])).toMatchObject({ ok: true, args: { command: { op: { kind: "rollback", dryRun: true } } } });
    expect(parseArgs(["--propagate", "--target", "replica1", "--verify", "prop-replica1-20261011T120000Z"])).toMatchObject({ ok: true, args: { command: { op: { kind: "verify" } } } });
    expect(parseArgs(["--propagate", "--target", "replica1", "--collections", "memories_hot"])).toMatchObject({ ok: true, args: { options: { collections: ["memories_hot"] } } });
    for (const bad of [
      ["--propagate"], ["--target", "replica1"], ["--propagate", "--target", "nosuchreplica"], ["--propagate", "replica1"],
      ["--propagate", "--target", "replica1", "--sweep"], ["--propagate", "--target", "replica1", "--resume", "prop-replica1-x"],
      ["--propagate", "--target", "replica1", "--approve-sweep", hex, "--approver-words", "x", "--decision-id", "OD-1"],
      ["--propagate", "--target", "replica1", "--collections", "short_term_memory"], ["--propagate", "--target", "replica1", "--collections", "memory.memories_cold"],
      ["--propagate", "--target", "replica1", "--verify", "prop-replica1-x", "--collections", "memories_hot"],
      ["--propagate", "--target", "replica1", "--max-points", "10"], ["--propagate", "--target", "replica1", "--approve", hex],
      ["--propagate", "--target", "replica1", "--approve", hex, "--manifest", "/m", "--canary", "--canary-exclude", "/x"],
      ["--propagate", "--target", "replica1", "--target-url", "http://127.0.0.1:16334"],
    ]) expect(parseArgs(bad).ok, bad.join(" ")).toBe(false);
    expect(USAGE).toMatch(/--propagate --target <replica>/);
    expect(USAGE).toMatch(/BULLETPROOF_MEMORY_REPLICAS/);
    expect(USAGE).toMatch(/no --target-url/);
  });

  it("npm script polarity:propagate exists; the hourly wrapper runs only --sweep (propagation is in-sweep, N-1)", () => {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
    expect(pkg.scripts["polarity:propagate"]).toBe("node dist/polarity-backfill-cli.js --propagate");
    const wrapper = readFileSync(join(REPO_ROOT, "scripts", "polarity", "memory-polarity-sweep.sh"), "utf8");
    const invocations = wrapper.split("\n").filter((l) => !/^\s*#/.test(l) && /"\$CLI"/.test(l) && /"\$NODE"/.test(l));
    expect(invocations).toHaveLength(1);
    expect(invocations[0]).toMatch(/--sweep\b/);
    expect(wrapper.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n")).not.toMatch(/--propagate/);
  });

  it("--propagate without a configured transport is refused", async () => {
    const h = makePropHarness();
    try {
      const r = await runCli(["--propagate", "--target", "replica1", "--state-dir", h.stateDir], h.deps);
      expect(r.code).toBe(EXIT.REFUSED);
    } finally { rmSync(h.tmp, { recursive: true, force: true }); }
  });
});

describe("C-POL-14h (CISO OD-41 re-review, R13): no request to a replica follows a redirect", () => {
  let h: PropHarness;
  beforeEach(() => { h = makePropHarness(); seed(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("dry run, canary, rollback, verify and the full write: every request carries redirect \"error\"", async () => {
    await initialPropagation(h);
    expect(h.fetch.calls.length).toBeGreaterThan(10);
    const ops = new Set(h.fetch.calls.map((c) => `${c.method} ${c.path.replace(/^\/collections\/[^/]+/, "")}`));
    for (const op of ["GET /", "POST /points/scroll", "POST /points/payload?wait=true"]) expect(ops.has(op), op).toBe(true);
    const bad = h.fetch.calls.filter((c) => c.redirect !== "error").map((c) => `${c.method} ${c.path}`);
    expect(bad).toEqual([]);
  });

  it("a replica answering 307 to the first canary payload write: refused, that request is the last one, no write applied", async () => {
    const d = await dry(h);
    const n0 = h.fetch.calls.length;
    h.fetch.hook = (c) => (c.path.includes("/points/payload")
      ? new Response(null, { status: 307, headers: { location: "http://127.0.0.1:6334/collections/claude_memories/points/payload" } })
      : undefined) as never;
    const r = await write(h, d, true);
    expect(r.code).toBe(EXIT.REFUSED);
    const after = h.fetch.calls.slice(n0);
    const first = after.findIndex((c) => c.path.includes("/points/payload"));
    expect(first).toBeGreaterThanOrEqual(0);
    expect(after.length).toBe(first + 1);
    expect(h.replica1.writes()).toEqual([]);
    expect(r.reason ?? "").not.toContain("6334/collections");
  });
});

