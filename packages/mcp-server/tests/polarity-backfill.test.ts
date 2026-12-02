// T10-T12: polarity backfill (spec rev 3.6, sections 6.1-6.9; 9.1 `polarity-backfill` row).
//
// Unit class: every test drives src/polarity-backfill.ts through BackfillDeps with
// FakeQdrant / FakeColdStore (tests/helpers/polarity-backfill-fakes.ts), temp dirs for
// home, state and the vault, and a fake classifier. No live Qdrant, Postgres or Ollama.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync, existsSync, statSync, writeFileSync, appendFileSync, mkdirSync, mkdtempSync, symlinkSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import {
  runDryRun, runWrite, runResume, runVerify, runRollback, runSweep, computeAction, safeValue, parseManifest, EXIT,
} from "../src/polarity-backfill.js";
import {
  parseCollections, createGuardedQdrant, checkStateDir, nodeBackfillFs, BACKFILL_ALLOWLIST, COLLECTION_DENYLIST,
  canonicalJson, acquireLock,
} from "../src/polarity-backfill-io.js";
import { parseArgs, runCli, filterRunnerArgv, spawnRedactor, redactorEnv, isDirectlyExecutable } from "../src/polarity-backfill-cli.js";
import { checkPolarityModelChain, POLARITY_MODEL_MANIFEST_DIGEST, POLARITY_MODEL_LAYER_DIGEST, POLARITY_MODEL_PROJECTOR_DIGEST } from "../src/polarity.js";
import { COLD_POLARITY_SQL } from "../src/postgres-cold.js";
import { makeHarness, fakeClassifier, type Harness } from "./helpers/polarity-backfill-fakes.js";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

// A small corpus: every 6.4 action appears at least once.
function seed(h: Harness): void {
  h.q.add("claude_memories", "a-1", { content: "Never deploy relay services on host-alpha.", sensitivity: "internal" })
    .add("claude_memories", "a-2", { content: "Always run the build after changing src.", sensitivity: "public" })
    .add("claude_memories", "a-3", { content: "The backup job ran last night. SECRETTOKEN123 was rotated.", sensitivity: "internal" })
    .add("claude_memories", "a-4", { content: "Do not log the connection string.", polarity: "constraint", polarity_source: "explicit" })
    .add("claude_memories", "a-5", { content: "Use only the local model.", polarity: "directive" })                       // legacy
    .add("claude_memories", "a-6", { content: "Prefers tabs to spaces.", polarity: "preference", polarity_source: "ollama" })
    .add("claude_memories", "a-7", { content: "x", polarity: "rule" })                                                       // nonconforming
    .add("claude_memories", "a-8", { tags: ["no-content"] })                                                                  // no content
    .add("claude_memories", "a-9", { content: "Never share the vault key with anyone.", sensitivity: "restricted" })
    .add("memories_hot", "h-1", { content: "Do not restart the mesh agent blindly.", sensitivity: "internal" })
    .add("memories_cold", "c-1", { content: "Never store an API key in a memory.", sensitivity: "internal" })
    .add("memories_warm", 7, { content: "The reranker runs on a loopback port.", sensitivity: "internal" });
  h.pg.add("c-1", "Completely different text that the regex calls preference.", { sensitivity: "internal" })   // C-POL-9e reuse
    .add("p-2", "Make sure every hook output includes the event name.", { sensitivity: "internal" })
    .add("p-3", null, null)                                                                                       // NULL payload
    .add("p-4", "Ensure the lockfile is removed by its creator.", { polarity: "directive", polarity_source: "explicit" });
}

describe("6.4 per-point action", () => {
  it("covers every action, treating only absent/null as empty (the Qdrant is_empty rule)", () => {
    expect(computeAction({ polarity: undefined, polarity_source: undefined, content: "x" })).toBe("label");
    expect(computeAction({ polarity: null, polarity_source: "regex", content: "x" })).toBe("label");
    expect(computeAction({ polarity: "constraint", polarity_source: "explicit", content: "x" })).toBe("skip_explicit");
    expect(computeAction({ polarity: undefined, polarity_source: "explicit", content: "x" })).toBe("skip_explicit");
    expect(computeAction({ polarity: "directive", polarity_source: undefined, content: "x" })).toBe("stamp_legacy");
    expect(computeAction({ polarity: "directive", polarity_source: null, content: "x" })).toBe("stamp_legacy");
    expect(computeAction({ polarity: "directive", polarity_source: "ollama", content: "x" })).toBe("skip_already");
    expect(computeAction({ polarity: "rule", polarity_source: undefined, content: "x" })).toBe("skip_nonconforming");
    expect(computeAction({ polarity: "", polarity_source: undefined, content: "x" })).toBe("skip_nonconforming");
    expect(computeAction({ polarity: "directive", polarity_source: "", content: "x" })).toBe("skip_nonconforming");
    expect(computeAction({ polarity: undefined, polarity_source: "bogus", content: "x" })).toBe("skip_nonconforming");
    expect(computeAction({ polarity: undefined, polarity_source: undefined, content: "  " })).toBe("skip_no_content");
    expect(computeAction({ polarity: undefined, polarity_source: undefined, content: 42 })).toBe("skip_no_content");
    expect(computeAction({ payloadNull: true, polarity: null, polarity_source: null, content: "x" })).toBe("skip_null_payload");
  });

  it("renders a non-enum before-value as a content-free hash", () => {
    expect(safeValue("constraint", ["constraint"])).toBe("constraint");
    expect(safeValue(null, ["constraint"])).toBeNull();
    const h = safeValue("Never do X with the prod key", ["constraint"]);
    expect(h).toMatch(/^#sha256:[0-9a-f]{12}$/);
  });
});

describe("C-POL-9a allowlist and denylist", () => {
  it("parseCollections accepts only allowlist subsets", () => {
    expect(parseCollections(undefined)).toEqual([...BACKFILL_ALLOWLIST]);
    expect(parseCollections("memories_hot,claude_memories")).toEqual(["claude_memories", "memories_hot"]);
    expect(parseCollections("memory.memories_cold")).toEqual(["memory.memories_cold"]);
    for (const bad of [...COLLECTION_DENYLIST, "obsidian_vault", "rag_docs", "memories_hot,audit_log", "", ","]) {
      expect(parseCollections(bad)).toBeNull();
    }
  });

  it("the guarded client throws before sending for a denylisted or unlisted collection", async () => {
    let sent = 0;
    const c = createGuardedQdrant(async () => { sent++; return { status: 200, json: {} }; }, ["memories_hot"]);
    for (const name of ["audit_log", "trajectories", "claude_memories", "obsidian_notes"]) {
      await expect(c.scrollPage(name, { payload: [], limit: 1 })).rejects.toThrow(/not allowed/);
      await expect(c.count(name)).rejects.toThrow(/not allowed/);
    }
    expect(sent).toBe(0);
  });

  it("C-POL-9b: a write body may carry only the three polarity keys (gov_approval_status throws before sending)", async () => {
    let sent = 0;
    const c = createGuardedQdrant(async () => { sent++; return { status: 200, json: {} }; }, ["memories_hot"]);
    const f = { must: [{ has_id: ["x"] }] };
    await expect(c.setPayload("memories_hot", { gov_approval_status: "pending_review" } as never, f)).rejects.toThrow(/write key not allowed/);
    await expect(c.setPayload("memories_hot", { polarity: "constraint", content: "x" } as never, f)).rejects.toThrow(/write key not allowed/);
    await expect(c.deletePayload("memories_hot", ["gov_approval_status"] as never, f)).rejects.toThrow(/write key not allowed/);
    await expect(c.setPayload("memories_hot", { polarity: "constraint" }, { must: [] })).rejects.toThrow(/has_id/);
    expect(sent).toBe(0);
  });

  it("C-POL-9d: every PG statement the tool uses is a static template with no interpolation", () => {
    for (const sql of Object.values(COLD_POLARITY_SQL)) expect(sql).not.toContain("${");
  });
});

describe("dry run (REQ-POL-011a, 6.4)", () => {
  let h: Harness;
  beforeEach(() => { h = makeHarness(); seed(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("(a) makes zero store writes and no audit, and emits a 0600 manifest whose sha is the token", async () => {
    const before = { q: h.q.snapshot(), pg: h.pg.snapshot() };
    const r = await runDryRun(h.deps, h.opts);
    expect(r.code).toBe(EXIT.OK);
    expect(h.q.writes()).toHaveLength(0);
    expect(h.pg.writeCalls()).toHaveLength(0);
    expect(h.audit).toHaveLength(0);
    expect(h.q.snapshot()).toEqual(before.q);
    expect(h.pg.snapshot()).toEqual(before.pg);
    const bytes = readFileSync(r.manifest!);
    expect(sha(bytes)).toBe(r.token);
    expect(statSync(r.manifest!).mode & 0o777).toBe(0o600);
    expect(statSync(h.stateDir).mode & 0o777).toBe(0o700);
    expect(bytes.toString("utf8").endsWith("\n")).toBe(true);
    expect(existsSync(join(h.stateDir, "lock"))).toBe(false);   // released
  });

  it("writes the 6.4 header and one sorted, fixed-key-order, content-free line per point", async () => {
    const r = await runDryRun(h.deps, h.opts);
    const raw = readFileSync(r.manifest!, "utf8");
    const { header, entries } = parseManifest(Buffer.from(raw));
    expect(Object.keys(JSON.parse(raw.split("\n")[0]))).toEqual([
      "type", "run_id", "created_at", "tool_git_sha", "model", "model_digest", "model_layer_digest", "prompt_version",
      "fixture_sha256", "fixture_accuracy", "allowlist", "timeout_ms", "counts", "fallback",
    ]);
    expect(header.run_id).toMatch(/^bf-\d{8}T\d{6}Z$/);
    expect(header.model).toBe("gemma4:26b-32k");
    expect(header.model_digest).toBe(POLARITY_MODEL_MANIFEST_DIGEST);
    expect(header.model_layer_digest).toBe(POLARITY_MODEL_LAYER_DIGEST);
    expect(header.prompt_version).toBe("pol-v1");
    expect(header.tool_git_sha).toBe("0123abcd");
    expect(header.fixture_sha256).toEqual({
      scored: sha(readFileSync(h.deps.fixtures.scored)), adversarial: sha(readFileSync(h.deps.fixtures.adversarial)),
    });
    // 8.1: held-out reported apart from design (BT-1 added the held-out split).
    const scoredRows = JSON.parse(readFileSync(h.deps.fixtures.scored, "utf8")).cases as Array<{ split: string }>;
    const heldoutN = scoredRows.filter((c) => c.split === "heldout").length;
    expect(heldoutN).toBeGreaterThan(0);
    expect(header.fixture_accuracy!.ollama.heldout).toMatch(new RegExp(`^\\d+/${heldoutN}$`));   // fake classifier is regex-backed
    expect(header.fixture_accuracy!.adversarial.ollama).toMatch(/^\d\/6$/);
    const keys = entries.map((e) => `${e.store}|${e.collection}|${String(e.id)}`);
    expect(keys).toEqual([...keys].sort((a, b) => {
      const [sa, ca, ia] = a.split("|"); const [sb, cb, ib] = b.split("|");
      return sa !== sb ? (sa < sb ? -1 : 1) : ca !== cb ? (ca < cb ? -1 : 1) : ia < ib ? -1 : ia > ib ? 1 : 0;
    }));
    for (const line of raw.split("\n").slice(1).filter(Boolean)) {
      const k = Object.keys(JSON.parse(line));
      expect(k.slice(0, 5)).toEqual(["store", "collection", "id", "before", "action"]);
    }
    expect(raw).not.toContain("relay services");
    expect(raw).not.toContain("SECRETTOKEN123");
    expect(raw).not.toContain("loopback port");
    const by = (id: string | number) => entries.find((e) => String(e.id) === String(id) && e.store === "qdrant")!;
    expect(by("a-4").action).toBe("skip_explicit");
    expect(by("a-5")).toMatchObject({ action: "stamp_legacy", polarity_source: "legacy" });        // C-POL-9f
    expect(by("a-6").action).toBe("skip_already");
    expect(by("a-7").action).toBe("skip_nonconforming");
    expect(by("a-7").before.polarity).toMatch(/^#sha256:/);
    expect(by("a-8").action).toBe("skip_no_content");
    expect(by("a-1")).toMatchObject({ action: "label", polarity: "constraint", polarity_source: "backfill_ollama", method: "ollama" });
    expect(by(7)).toMatchObject({ action: "label", polarity: "preference" });
    expect(typeof by(7).id).toBe("number");
    const pg = (id: string) => entries.find((e) => e.store === "pg" && e.id === id)!;
    expect(pg("p-3").action).toBe("skip_null_payload");
    expect(pg("p-4").action).toBe("skip_explicit");
  });

  it("C-POL-9e: a PG row with a memories_cold id reuses the Qdrant label without a second classification", async () => {
    const r = await runDryRun(h.deps, h.opts);
    const { entries, header } = parseManifest(readFileSync(r.manifest!));
    const q = entries.find((e) => e.store === "qdrant" && e.collection === "memories_cold" && e.id === "c-1")!;
    const p = entries.find((e) => e.store === "pg" && e.id === "c-1")!;
    expect(q.polarity).toBe("constraint");
    expect(p).toMatchObject({ action: "label", polarity: q.polarity, polarity_source: q.polarity_source, method: q.method });
    expect(h.classifyCalls).not.toContain("Completely different text that the regex calls preference.");
    expect(header.counts.pg_reused).toBe(1);
  });

  it("the report lists counts by collection x polarity x method and the regex constraints row separately", async () => {
    h.deps.classify = fakeClassifier(new Map([["Never deploy relay services on host-alpha.",
      { polarity_source: "regex", fallback_reason: "timeout" }]]), h.classifyCalls);
    const r = await runDryRun(h.deps, h.opts);
    expect(r.report!.startsWith(h.reportDir)).toBe(true);
    expect(r.report).toMatch(/\d{4}-\d{2}-\d{2}-memory-polarity-backfill-dryrun-report\.md$/);
    const rep = readFileSync(r.report!, "utf8");
    expect(rep).toContain(r.token!);
    expect(rep).toContain("| claude_memories | constraint | 1 | 1 |");   // a-9 (restricted) is ollama
    expect(rep).toContain("**Regex-labelled constraints (C-POL-9g): 1**");
    expect(rep).toContain("timeout=1");
    expect(rep).not.toContain("Held-out rows: **none**");   // BT-1: the held-out set exists
    expect(rep).toMatch(/\| ollama \| \d+\/\d+ \| \d+\/\d+ \| \d+\/\d+ \|/);
    expect(rep).toMatch(/^---\ntitle: /);
    const { header } = parseManifest(readFileSync(r.manifest!));
    expect(header.counts.regex_constraints).toBe(1);
    expect(header.fallback.by_reason.timeout).toBe(1);
  });

  it("C-POL-8 samples: redacted, at most 5 per cell, public/internal only, 120 chars", async () => {
    for (let i = 0; i < 8; i++) {
      h.q.add("short_term_memory", `s-${i}`, { content: `The build took ${i} minutes on the laptop and ${"padding ".repeat(30)}`, sensitivity: "internal" });
    }
    const r = await runDryRun(h.deps, h.opts);
    // H4: the samples are in runs/<id>/samples.md in the state dir, not in the vault report.
    expect(r.samples).toBe(join(h.stateDir, "runs", r.run_id!, "samples.md"));
    const rep = readFileSync(r.samples!, "utf8");
    expect(rep).not.toContain("SECRETTOKEN123");
    expect(rep).toContain("[REDACTED]");
    expect(rep).not.toContain("vault key");                         // restricted: never sampled
    const cell = rep.split("### short_term_memory / preference / ollama")[1].split("###")[0];
    const lines = cell.split("\n").filter((l) => l.startsWith("- "));
    expect(lines).toHaveLength(5);
    for (const l of lines) expect(l.length - 2).toBeLessThanOrEqual(120);
  });

  it("C-POL-8 samples: backslashes are escaped before pipes, so a sample cannot unescape a pipe", async () => {
    h.deps.redactor = async () => "path C:\\tmp\\ | x";
    const r = await runDryRun(h.deps, h.opts);
    const lines = readFileSync(r.samples!, "utf8").split("\n").filter((l) => l.startsWith("- ") && !l.startsWith("- Status:") && !l.startsWith("- Written:"));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).toBe("- path C:\\\\tmp\\\\ \\| x");
  });

  it("C-POL-8: a missing redactor gives no samples at all", async () => {
    h.deps.redactor = null;
    const r = await runDryRun(h.deps, h.opts);
    const rep = readFileSync(r.report!, "utf8");
    expect(rep).toContain("No samples: no redactor is configured (BPM_REDACTOR_PATH unset or not found)");
    for (const t of ["relay services", "build after", "backup job", "mesh agent", "API key"]) expect(rep).not.toContain(t);
    expect(r.samples).toBeUndefined();
    expect(existsSync(join(h.stateDir, "runs", r.run_id!, "samples.md"))).toBe(false);
  });

  it("a redactor that fails a sample drops that sample (fail closed)", async () => {
    h.deps.redactor = async (t) => (t.includes("backup job") ? null : t);
    const r = await runDryRun(h.deps, h.opts);
    expect(readFileSync(r.samples!, "utf8")).not.toContain("backup job");
    expect(readFileSync(r.report!, "utf8")).not.toContain("backup job");
  });

  it("H4: the vault report holds counts, hashes and the token only; the samples file is 0600 in the state dir", async () => {
    const r = await runDryRun(h.deps, h.opts);
    expect(r.code).toBe(EXIT.OK);
    expect(r.report!.startsWith(h.reportDir)).toBe(true);
    const vault = readFileSync(r.report!, "utf8");
    const samples = readFileSync(r.samples!, "utf8");
    const sampleLines = samples.split("\n").filter((l) => l.startsWith("- ") && !l.startsWith("- Status:") && !l.startsWith("- Written:"));
    expect(sampleLines.length).toBeGreaterThan(0);
    for (const l of sampleLines) expect(vault, l).not.toContain(l.slice(2));
    // No seeded memory text reaches the vault, redacted or not.
    for (const [, col] of h.q.cols) {
      for (const [, pt] of col) {
        const c = (pt.payload as { content?: unknown })?.content;
        if (typeof c === "string" && c.length >= 12) expect(vault).not.toContain(c.slice(0, 12));
      }
    }
    expect(vault).not.toContain("[REDACTED]");
    expect(vault).not.toMatch(/^### /m);
    expect(vault).toContain(r.token!);
    expect(vault).toContain(r.samples!);
    expect(r.samples!.startsWith(h.stateDir)).toBe(true);
    expect(statSync(r.samples!).mode & 0o777).toBe(0o600);
    expect(statSync(join(h.stateDir, "runs", r.run_id!)).mode & 0o777).toBe(0o700);
  });

  it("an absent Qdrant collection (404) is recorded, not fatal", async () => {
    h.q.cols.delete("memories_cold");
    const r = await runDryRun(h.deps, h.opts);
    expect(r.code).toBe(EXIT.OK);
    expect(parseManifest(readFileSync(r.manifest!)).header.counts.absent_collections).toEqual(["memories_cold"]);
  });

  it("--collections limits the scan and is recorded as the header allowlist", async () => {
    const r = await runDryRun(h.deps, { ...h.opts, collections: ["memories_hot"] });
    const { header, entries } = parseManifest(readFileSync(r.manifest!));
    expect(header.allowlist).toEqual(["memories_hot"]);
    expect(new Set(entries.map((e) => e.collection))).toEqual(new Set(["memories_hot"]));
    expect(h.pg.calls).toHaveLength(0);
    expect(new Set(h.q.calls.map((c) => c.collection))).toEqual(new Set(["memories_hot"]));
  });

  it("--concurrency 2 gives the same manifest entries as 1", async () => {
    const r1 = await runDryRun(h.deps, h.opts);
    const e1 = parseManifest(readFileSync(r1.manifest!)).entries;
    h.now.d = new Date(h.now.d.getTime() + 1000);
    const r2 = await runDryRun(h.deps, { ...h.opts, concurrency: 2 });
    expect(parseManifest(readFileSync(r2.manifest!)).entries).toEqual(e1);
  });
});

describe("preflight refusals (6.3)", () => {
  let h: Harness;
  beforeEach(() => { h = makeHarness(); seed(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  const noRequests = () => {
    expect(h.q.calls).toHaveLength(0);
    expect(h.pg.calls).toHaveLength(0);
    expect(h.classifyCalls).toHaveLength(0);
  };

  it("C-POL-7: a non-loopback Ollama exits before any Qdrant or PG read", async () => {
    h.deps.ollamaUrl = "http://192.0.2.10:11434";
    const r = await runDryRun(h.deps, h.opts);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/C-POL-7/);
    noRequests();
    expect(h.chainCalls.n).toBe(0);
  });

  it("a non-loopback Qdrant URL is refused before any request", async () => {
    h.deps.qdrantUrl = "http://198.51.100.4:6334";
    expect((await runDryRun(h.deps, h.opts)).code).toBe(EXIT.REFUSED);
    noRequests();
  });

  it("C-POL-12: 03:00 is refused with exit 75 and zero requests", async () => {
    h.now.d = new Date(2026, 9, 11, 3, 0, 0);
    const r = await runDryRun(h.deps, h.opts);
    expect(r.code).toBe(EXIT.WINDOW);
    noRequests();
    expect(existsSync(h.stateDir)).toBe(false);
  });

  it("C-POL-11: the lock refuses a second instance", async () => {
    mkdirSync(h.stateDir, { mode: 0o700 });
    writeFileSync(join(h.stateDir, "lock"), JSON.stringify({ pid: 999999, mode: "sweep", owner: "other" }), { mode: 0o600 });
    const r = await runDryRun(h.deps, h.opts);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/lock: held \(pid 999999 mode sweep\)/);
    noRequests();
    expect(JSON.parse(readFileSync(join(h.stateDir, "lock"), "utf8")).owner).toBe("other");   // not removed
  });

  it("M5: a lock from a dead pid older than 1 h is reported stale with the exact removal command, never removed", async () => {
    mkdirSync(h.stateDir, { mode: 0o700 });
    const lockPath = join(h.stateDir, "lock");
    const deadPid = 2147483646;                                                  // no such process on macOS or Linux
    const started = new Date(h.now.d.getTime() - 2 * 3600 * 1000).toISOString();
    writeFileSync(lockPath, JSON.stringify({ pid: deadPid, mode: "sweep", started_at: started, owner: "other" }), { mode: 0o600 });
    const r = await runSweep(h.deps, h.opts, { dryRun: false });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/^lock: stale \(pid 2147483646 mode sweep, started .*, 2 h ago; pid 2147483646 is not running\) \(C-POL-11\)\. /);
    expect(r.reason!.endsWith(`remove it with: rm -- '${lockPath}'`)).toBe(true);
    expect(h.err.some((l) => l.includes(`rm -- '${lockPath}'`))).toBe(true);
    noRequests();
    expect(JSON.parse(readFileSync(lockPath, "utf8")).owner).toBe("other");   // never auto-deleted
    expect((await runSweep(h.deps, h.opts, { dryRun: false })).code).toBe(EXIT.REFUSED);   // still refuses
  });

  it("M5: a dead pid under 1 h, a live pid over 1 h, and a lock without started_at stay plain 'held'", async () => {
    const fs = h.deps.fs;
    mkdirSync(h.stateDir, { mode: 0o700 });
    const lockPath = join(h.stateDir, "lock");
    const now = h.now.d;
    const at = (msAgo: number) => new Date(now.getTime() - msAgo).toISOString();
    const cases: Array<[Record<string, unknown>, boolean]> = [
      [{ pid: 4242, mode: "sweep", started_at: at(30 * 60 * 1000), owner: "o" }, false],   // dead, 30 min
      [{ pid: 4242, mode: "sweep", started_at: at(5 * 3600 * 1000), owner: "o" }, true],   // live, 5 h
      [{ pid: 4242, mode: "sweep", owner: "o" }, false],                                  // dead, no age
      [{ pid: 0, mode: "sweep", started_at: at(5 * 3600 * 1000), owner: "o" }, false],     // pid 0 is never probed
    ];
    for (const [body, alive] of cases) {
      writeFileSync(lockPath, JSON.stringify(body), { mode: 0o600 });
      const probed: number[] = [];
      const r = await acquireLock(fs, h.stateDir, "sweep", now, (pid) => { probed.push(pid); return alive; });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.reason, JSON.stringify(body)).toMatch(/^lock: held /);
        expect(r.stale).toBeUndefined();
      }
      if (body.pid === 0) expect(probed).toEqual([]);
      expect(existsSync(lockPath)).toBe(true);
    }
    // The same body, dead pid and 5 h old, is stale.
    writeFileSync(lockPath, JSON.stringify({ pid: 4242, mode: "sweep", started_at: at(5 * 3600 * 1000), owner: "o" }), { mode: 0o600 });
    const stale = await acquireLock(fs, h.stateDir, "sweep", now, () => false);
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.stale).toBe(true);
    expect(existsSync(lockPath)).toBe(true);
  });

  it("C-POL-8: a state dir that is not 0700 is refused, not repaired", async () => {
    mkdirSync(h.stateDir, { mode: 0o755 });
    const r = await runDryRun(h.deps, h.opts);
    expect(r.reason).toMatch(/mode must be 0700/);
    expect(statSync(h.stateDir).mode & 0o777).toBe(0o755);
    noRequests();
  });

  describe("C-POL-22b: --state-dir at or under ~/.claude refuses with zero requests and creates no directory", () => {
    it.each([["~/.claude/x"], ["~/.claude/scripts/s"]])("%s", async (raw) => {
      const r = await runDryRun(h.deps, { ...h.opts, stateDir: raw });
      expect(r.code).toBe(EXIT.REFUSED);
      expect(r.reason).toMatch(/~\/\.claude/);
      noRequests();
      expect(h.chainCalls.n).toBe(0);
      expect(existsSync(join(h.home, ".claude", "x"))).toBe(false);
      expect(existsSync(join(h.home, ".claude", "scripts"))).toBe(false);
    });

    it("a symlink under a temp dir that resolves into ~/.claude", async () => {
      const linkParent = join(h.tmp, "elsewhere");
      mkdirSync(linkParent);
      symlinkSync(join(h.home, ".claude"), join(linkParent, "link"));
      const r = await runDryRun(h.deps, { ...h.opts, stateDir: join(linkParent, "link", "state", "deep") });
      expect(r.code).toBe(EXIT.REFUSED);
      noRequests();
      expect(existsSync(join(h.home, ".claude", "state", "deep"))).toBe(false);
    });

    it("the iCloud tree and the repo are refused too; a plain temp path is accepted", async () => {
      const ctx = { fs: nodeBackfillFs, home: h.home, repoRoot: h.deps.repoRoot, uid: process.getuid!() };
      expect((await checkStateDir("~/Library/Mobile Documents/x", ctx)).ok).toBe(false);
      expect((await checkStateDir(join(h.deps.repoRoot, "state"), ctx)).ok).toBe(false);
      expect((await checkStateDir("relative/dir", ctx)).ok).toBe(false);
      expect((await checkStateDir(join(h.tmp, "fine"), ctx)).ok).toBe(true);
      expect(existsSync(join(h.tmp, "fine"))).toBe(false);
    });
  });

  it.each([["manifest_digest_mismatch"], ["model_layer_mismatch"], ["projector_mismatch"]] as const)(
    "C-POL-28b: a model chain failure (%s) aborts before any Qdrant or PG read", async (failure) => {
      h.deps.modelChain = async () => ({ ok: false, failure });
      const r = await runDryRun(h.deps, h.opts);
      expect(r.code).toBe(EXIT.REFUSED);
      expect(r.reason).toContain(failure);
      noRequests();
      expect(existsSync(join(h.stateDir, "lock"))).toBe(false);
    });

  it("C-POL-28b chain step 3: a running llama-server whose --model names another blob aborts the preflight", async () => {
    const other = "a".repeat(64);
    const manifest = {
      mediaType: "application/vnd.docker.distribution.manifest.v2+json",
      layers: [
        { mediaType: "application/vnd.ollama.image.model", digest: POLARITY_MODEL_LAYER_DIGEST.replace("sha256-", "sha256:") },
        { mediaType: "application/vnd.ollama.image.projector", digest: POLARITY_MODEL_PROJECTOR_DIGEST.replace("sha256-", "sha256:") },
      ],
    };
    const deps = {
      ollamaUrl: "http://127.0.0.1:11434",
      fetchImpl: (async () => new Response(JSON.stringify({ models: [{ name: "gemma4:26b-32k", digest: POLARITY_MODEL_MANIFEST_DIGEST }] }))) as typeof fetch,
      readFile: async () => JSON.stringify(manifest),
      modelsDir: "/nonexistent",
    };
    const projector = POLARITY_MODEL_PROJECTOR_DIGEST;
    const argv = filterRunnerArgv([
      "/usr/sbin/syslogd",
      `/Applications/Ollama.app/Contents/Resources/llama-server --model /m/blobs/sha256-${other} --mmproj /m/blobs/${projector} -c 16384`,
    ].join("\n"));
    expect(argv).toHaveLength(1);
    h.deps.modelChain = () => checkPolarityModelChain({ ...deps, runnerArgv: argv });
    const r = await runDryRun(h.deps, h.opts);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toContain("runner_layer_mismatch");
    noRequests();
    // Positive control: the runner serving the pinned layer passes.
    const good = filterRunnerArgv(`/x/llama-server --model /m/blobs/${POLARITY_MODEL_LAYER_DIGEST} --mmproj /m/blobs/${projector}`);
    h.deps.modelChain = () => checkPolarityModelChain({ ...deps, runnerArgv: good });
    expect((await runDryRun(h.deps, h.opts)).code).toBe(EXIT.OK);
  });

  it("REQ-POL-005: fixture accuracy under 90% aborts before the scan, with no manifest", async () => {
    h.deps.classify = async () => ({ polarity: "preference", polarity_source: "ollama", latency_ms: 1 });
    const r = await runDryRun(h.deps, h.opts);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/fixture accuracy under 90%/);
    expect(h.q.calls).toHaveLength(0);
    expect(existsSync(join(h.stateDir, "runs"))).toBe(false);
  });

  it("a fixture fallback counts as a miss for the Ollama figure", async () => {
    h.deps.classify = async (t) => ({ polarity: "preference", polarity_source: "regex", fallback_reason: "timeout", latency_ms: 1 } as never);
    const r = await runDryRun(h.deps, h.opts);
    const total = (JSON.parse(readFileSync(h.deps.fixtures.scored, "utf8")).cases as unknown[]).length;
    expect(r.reason).toContain(`fixture accuracy under 90% (0/${total})`);
  });

  it("6.3 step 7: a missing adversarial fixture refuses the dry run", async () => {
    h.deps.fixtures = { ...h.deps.fixtures, adversarial: join(h.tmp, "absent.json") };
    const r = await runDryRun(h.deps, h.opts);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(h.classifyCalls).toHaveLength(0);
  });
});

describe("guards during the scan (REQ-POL-017, C-POL-29a)", () => {
  let h: Harness;
  beforeEach(() => { h = makeHarness(); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  function bulk(n: number, prefix = "b"): string[] {
    const texts: string[] = [];
    for (let i = 0; i < n; i++) {
      const t = `Fact number ${i} about ${prefix} host-beta.`;
      texts.push(t);
      h.q.add("claude_memories", `${prefix}-${String(i).padStart(4, "0")}`, { content: t, sensitivity: "internal" });
    }
    return texts;
  }

  it("degradation guard: a regex share over 20% in the last 100 stops the run, partial report, no manifest", async () => {
    const texts = bulk(150);
    const labels = new Map(texts.filter((_, i) => i % 4 === 0).map((t) => [t, { polarity_source: "regex" as const, fallback_reason: "timeout" as const }]));
    h.deps.classify = fakeClassifier(labels, h.classifyCalls);
    const r = await runDryRun(h.deps, h.opts);
    expect(r.code).toBe(EXIT.DEGRADED);
    expect(r.manifest).toBeUndefined();
    expect(existsSync(join(h.stateDir, "runs"))).toBe(false);
    const rep = readFileSync(r.report!, "utf8");
    expect(rep).toContain("status: stopped");
    expect(rep).toContain("none (no manifest emitted)");
    // H4: a stopped run keeps no samples, and none reach the vault report.
    expect(rep).toContain("No samples: the run stopped");
    for (const t of texts) expect(rep).not.toContain(t);
    expect(r.samples).toBeUndefined();
    expect(h.audit).toHaveLength(0);
  });

  it("degradation guard: under 100 classifications it never stops, and the fallbacks are recorded", async () => {
    const texts = bulk(40);
    const labels = new Map(texts.map((t) => [t, { polarity_source: "regex" as const, fallback_reason: "timeout" as const }]));
    h.deps.classify = fakeClassifier(labels, h.classifyCalls);
    const r = await runDryRun(h.deps, h.opts);
    expect(r.code).toBe(EXIT.OK);
    expect(parseManifest(readFileSync(r.manifest!)).header.fallback).toMatchObject({ ollama: 0, regex: 40 });
  });

  it("degradation guard: exactly 20% does not stop", async () => {
    const texts = bulk(100);
    const labels = new Map(texts.filter((_, i) => i % 5 === 0).map((t) => [t, { polarity_source: "regex" as const, fallback_reason: "timeout" as const }]));
    h.deps.classify = fakeClassifier(labels, h.classifyCalls);
    expect((await runDryRun(h.deps, h.opts)).code).toBe(EXIT.OK);
  });

  it("gate guard: an absent log refuses the start with zero classifications", async () => {
    unlinkSync(h.gateLog("completion"));
    bulk(5);
    const r = await runDryRun(h.deps, h.opts);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/completion log absent or unreadable/);
    expect(h.classifyCalls).toHaveLength(0);
    expect(h.q.calls).toHaveLength(0);
  });

  it("gate guard: a count rise after a 100-call block stops the run with a contention event and no manifest", async () => {
    bulk(200);
    let n = 0;
    const base = fakeClassifier(new Map(), h.classifyCalls);
    h.deps.classify = async (t, o) => {
      n++;
      if (n === 150) appendFileSync(h.gateLog("subagent"), "2026-10-11 Verdict=ERROR — slot busy\n");
      return base(t, o as never);
    };
    const r = await runDryRun(h.deps, h.opts);
    expect(r.code).toBe(EXIT.GATE);
    expect(n).toBe(200);           // stopped at the 200-call check, not later
    expect(h.out).toContain('polarity_gate_contention {"gate":"subagent","delta":1}');
    expect(r.manifest).toBeUndefined();
    expect(h.audit).toHaveLength(0);   // REQ-POL-011a: a dry run never audits
  });

  it("gate guard: an unrelated log line (no needle) does not stop; a rise of 0 lets the run finish", async () => {
    bulk(120);
    appendFileSync(h.gateLog("completion"), "2026-10-11 Verdict=ERROR — timeout (not Ollama)\n");
    appendFileSync(h.gateLog("subagent"), "2026-10-11 Verdict=PASS\n");
    expect((await runDryRun(h.deps, h.opts)).code).toBe(EXIT.OK);
  });

  it("gate guard: the reader returns only counts; no log text reaches any output", async () => {
    appendFileSync(h.gateLog("subagent"), "SENTINEL-GATE-LINE Verdict=PASS secret-ish words\n");
    const seen: unknown[] = [];
    const real = h.deps.gateCounter;
    h.deps.gateCounter = async (g, p, needle) => { const v = await real(g, p, needle); seen.push(v); return v; };
    bulk(100);
    const r = await runDryRun(h.deps, h.opts);
    expect(r.code).toBe(EXIT.OK);
    expect(seen.length).toBeGreaterThanOrEqual(4);
    for (const v of seen) expect(typeof v).toBe("number");
    expect(h.allOutputs()).not.toContain("SENTINEL-GATE-LINE");
    expect(readFileSync(r.report!, "utf8")).not.toContain("SENTINEL-GATE-LINE");
  });
});

describe("CLI (6.2)", () => {
  let h: Harness;
  beforeEach(() => { h = makeHarness(); seed(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("refuses an unknown flag (incl. the removed --target-url) with zero requests", async () => {
    for (const argv of [["--target-url", "http://127.0.0.1:16334"], ["--frobnicate"], ["--dry-run", "--dry-run"]]) {
      const r = await runCli(argv, h.deps);
      expect(r.code).toBe(EXIT.USAGE);
    }
    expect(h.q.calls).toHaveLength(0);
    expect(h.chainCalls.n).toBe(0);
  });

  it("refuses --collections outside the allowlist with zero requests", async () => {
    const r = await runCli(["--collections", "memories_hot,audit_log"], h.deps);
    expect(r.code).toBe(EXIT.USAGE);
    expect(h.q.calls).toHaveLength(0);
  });

  it("clamps tuning values and rejects non-integers", () => {
    const p = parseArgs(["--sweep", "--concurrency", "9", "--timeout-ms", "5", "--batch-size", "100000", "--max-points", "0"]);
    expect(p.ok && p.args.options).toMatchObject({ concurrency: 2, timeoutMs: 1000, batchSize: 500, maxPoints: 1 });
    expect(parseArgs(["--concurrency", "1.5"]).ok).toBe(false);
    expect(parseArgs(["--timeout-ms", "-1"]).ok).toBe(false);
    expect(parseArgs(["--state-dir"]).ok).toBe(false);
  });

  it("runs the dry run by default, against --state-dir, and --state-dir ~/.claude/x refuses", async () => {
    const ok = await runCli(["--state-dir", h.stateDir], h.deps);
    expect(ok.code).toBe(EXIT.OK);
    expect(h.out.some((l) => l.startsWith(`polarity_dry_run run_id=${ok.run_id} token=${ok.token}`))).toBe(true);
    const bad = await runCli(["--state-dir", "~/.claude/x"], h.deps);
    expect(bad.code).toBe(EXIT.REFUSED);
  });

  it("filterRunnerArgv keeps only model-runner argv lines that name a blob", () => {
    const b = "b".repeat(64);
    expect(filterRunnerArgv([
      "/bin/zsh", `/opt/x/llama-server --model /m/sha256-${b}`, `/usr/local/bin/ollama runner --model /m/sha256-${b}`,
      "/usr/bin/vim notes-about-llama-server.txt", "",
    ].join("\n"))).toEqual([`/opt/x/llama-server --model /m/sha256-${b}`, `/usr/local/bin/ollama runner --model /m/sha256-${b}`]);
  });

  it("canonicalJson sorts keys at every depth", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[2,{"y":2,"z":1}]},"b":1}');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// T11: approval, drift, snapshot, write, checkpoint, resume, audit, verify, canary
// ════════════════════════════════════════════════════════════════════════════

interface Dry { approval: string; manifest: string; runId: string }
async function dry(h: Harness, opts = h.opts): Promise<Dry> {
  const r = await runDryRun(h.deps, opts);
  expect(r.code).toBe(EXIT.OK);
  return { approval: r.token!, manifest: r.manifest!, runId: r.run_id! };
}
/** Stands in for the canary write + rollback + verify sequence (exercised end to end in the T12 block). */
function grantCanary(h: Harness, d: Dry): void {
  writeFileSync(join(h.stateDir, "runs", d.runId, "canary.ok"), JSON.stringify({ run_id: `${d.runId}-canary`, manifest_sha256: d.approval }), { mode: 0o600 });
}
const writeBodies = (h: Harness) => h.q.writes().map((c) => c.body);
const writeIds = (h: Harness): string[] => h.q.writes().flatMap((c) => (c.body.filter.must.find((m: any) => m.has_id)?.has_id ?? []).map(String));

describe("approval and drift (6.2, 6.4; C-POL-11)", () => {
  let h: Harness;
  beforeEach(() => { h = makeHarness(); seed(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  const noWrites = () => {
    expect(h.q.writes()).toHaveLength(0);
    expect(h.pg.writeCalls()).toHaveLength(0);
    expect(h.audit).toHaveLength(0);
  };

  it("refuses a wrong approval value", async () => {
    const d = await dry(h);
    const r = await runWrite(h.deps, h.opts, { approval: "0".repeat(64), manifestPath: d.manifest, canary: true });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/does not equal the manifest sha256/);
    noWrites();
  });

  it("refuses a truncated manifest and an edited manifest under the original approval", async () => {
    const d = await dry(h);
    const raw = readFileSync(d.manifest, "utf8");
    writeFileSync(d.manifest, raw.slice(0, raw.length - 40));
    expect((await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: true })).code).toBe(EXIT.REFUSED);
    writeFileSync(d.manifest, raw.replace('"action":"skip_explicit"', '"action":"label","polarity":"constraint"'));
    expect((await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: true })).code).toBe(EXIT.REFUSED);
    noWrites();
  });

  it("refuses a manifest copied out of its run directory, even with a matching sha", async () => {
    const d = await dry(h);
    const copy = join(h.tmp, "copy.jsonl");
    writeFileSync(copy, readFileSync(d.manifest));
    const r = await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: copy, canary: true });
    expect(r.reason).toMatch(/not in this state dir's run directory/);
    noWrites();
  });

  it("refuses a stale (> 72 h) manifest", async () => {
    const d = await dry(h);
    h.now.d = new Date(h.now.d.getTime() + 73 * 3600 * 1000);
    const r = await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: true });
    expect(r.reason).toMatch(/older than 72 h/);
    noWrites();
  });

  it("refuses a manifest superseded by a newer one for the same scope; another scope does not supersede", async () => {
    const d1 = await dry(h);
    h.now.d = new Date(h.now.d.getTime() + 60_000);
    await dry(h, { ...h.opts, collections: ["memories_hot"] });                 // different scope
    expect((await runWrite(h.deps, h.opts, { approval: d1.approval, manifestPath: d1.manifest, canary: true })).code).toBe(EXIT.OK);
    rmSync(join(h.stateDir, "runs", d1.runId, "canary"), { recursive: true });
    h.now.d = new Date(h.now.d.getTime() + 60_000);
    await dry(h);                                                                 // same scope, newer
    const r = await runWrite(h.deps, h.opts, { approval: d1.approval, manifestPath: d1.manifest, canary: true });
    expect(r.reason).toMatch(/superseded/);
  });

  it.each([
    ["tool_git_sha", (h: Harness) => { h.deps.gitSha = async () => "fedcba98"; }],
    ["model_layer_digest", (h: Harness) => { h.deps.modelChain = async () => ({ ok: true, manifest_digest: POLARITY_MODEL_MANIFEST_DIGEST, layer_digest: "sha256-" + "e".repeat(64) }); }],
    ["model_digest", (h: Harness) => { h.deps.modelChain = async () => ({ ok: true, manifest_digest: "sha256:" + "d".repeat(64), layer_digest: POLARITY_MODEL_LAYER_DIGEST }); }],
    ["allowlist", (h: Harness) => { h.opts = { ...h.opts, collections: ["claude_memories", "memories_hot"] }; }],
  ] as const)("refuses on header drift: %s", async (field, mutate) => {
    const d = await dry(h);
    mutate(h);
    const r = await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: true });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toContain(`drift: ${field}`);
    noWrites();
  });

  it("refuses on fixture drift (a fixture file changed after the dry run)", async () => {
    const scored = join(h.tmp, "scored.json"); const adv = join(h.tmp, "adv.json");
    writeFileSync(scored, readFileSync(h.deps.fixtures.scored)); writeFileSync(adv, readFileSync(h.deps.fixtures.adversarial));
    h.deps.fixtures = { scored, adversarial: adv };
    const d = await dry(h);
    appendFileSync(adv, "\n");
    const r = await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: true });
    expect(r.reason).toContain("drift: fixture_sha256");
    noWrites();
  });

  it("more than 1% of planned entries changed state: refused with zero writes", async () => {
    const d = await dry(h);
    h.q.get("claude_memories", "a-2")!.polarity = "directive";         // 1 of 10 planned = 10%
    const r = await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: false });
    // canary gate comes first for a full write; check the canary path, which plans only memories_hot
    expect(r.reason).toMatch(/canary/);
    grantCanary(h, d);
    const r2 = await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: false });
    expect(r2.reason).toMatch(/drift: 1 of 10 entries changed state/);
    noWrites();
    expect(existsSync(join(h.stateDir, "runs", d.runId, "snapshot.jsonl"))).toBe(false);
  });

  it("at most 1% changed: the write runs and skips the drifted entry, leaving it untouched; vanished ids are reported", async () => {
    for (let i = 0; i < 200; i++) h.q.add("claude_memories", `z-${String(i).padStart(3, "0")}`, { content: `Fact ${i} about host-beta.`, sensitivity: "internal" });
    const d = await dry(h);
    grantCanary(h, d);
    h.q.get("claude_memories", "z-007")!.polarity = "directive";     // 1 of 210 < 1%
    h.q.remove("claude_memories", "z-008");                          // vanished
    const r = await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: false });
    expect(r.code).toBe(EXIT.OK);
    expect(h.out.find((l) => l.startsWith("polarity_write start"))).toMatch(/drifted=1 vanished=1/);
    expect(h.q.get("claude_memories", "z-007")).toEqual({ content: "Fact 7 about host-beta.", sensitivity: "internal", polarity: "directive" });
    expect(writeIds(h)).not.toContain("z-007");
  });
});

describe("write discipline (6.5, 6.6; C-POL-9b/c, C-POL-10)", () => {
  let h: Harness; let d: Dry;
  beforeEach(async () => { h = makeHarness(); seed(h); d = await dry(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("a full write is refused until canary.ok exists for this manifest", async () => {
    const r = await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: false });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/no canary\.ok/);
    writeFileSync(join(h.stateDir, "runs", d.runId, "canary.ok"), JSON.stringify({ manifest_sha256: "1".repeat(64) }));
    expect((await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: false })).reason).toMatch(/no canary\.ok/);
    expect(h.q.writes()).toHaveLength(0);
  });

  it("the canary writes only the memories_hot entries, under <run_id>-canary, with its own snapshot", async () => {
    const before = h.q.snapshot();
    const r = await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: true });
    expect(r.code).toBe(EXIT.OK);
    expect(new Set(h.q.writes().map((c) => c.collection))).toEqual(new Set(["memories_hot"]));
    expect(h.pg.writeCalls()).toHaveLength(0);
    expect(h.q.get("memories_hot", "h-1")).toMatchObject({ polarity: "constraint", polarity_source: "backfill_ollama", polarity_backfill_run: `${d.runId}-canary` });
    expect(h.q.get("claude_memories", "a-1")).toEqual(before.claude_memories["a-1"]);
    const cdir = join(h.stateDir, "runs", d.runId, "canary");
    const meta = JSON.parse(readFileSync(join(cdir, "snapshot.meta.json"), "utf8"));
    expect(meta).toMatchObject({ run_id: `${d.runId}-canary`, manifest_sha256: d.approval, canary: true });
    expect(sha(readFileSync(join(cdir, "snapshot.jsonl")))).toBe(meta.snapshot_sha256);
    expect(statSync(join(cdir, "snapshot.jsonl")).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(cdir, "checkpoint.json"), "utf8"))).toMatchObject({ phase: "done", canary: true, completed_batches: 1 });
    // A second canary for the same manifest is refused.
    expect((await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: true })).reason).toMatch(/already started/);
  });

  it("(e) bodies carry is_empty(polarity) + must_not explicit, only the three keys, never gov_approval_status; each batch is count-verified", async () => {
    grantCanary(h, d);
    const r = await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: false });
    expect(r.code).toBe(EXIT.OK);
    const bodies = writeBodies(h);
    expect(bodies.length).toBeGreaterThan(0);
    for (const b of bodies) {
      expect(JSON.stringify(b)).not.toContain("gov_approval_status");
      expect(Object.keys(b.payload).every((k) => ["polarity", "polarity_source", "polarity_backfill_run"].includes(k))).toBe(true);
      expect(b.payload.polarity_backfill_run).toBe(d.runId);
      if (b.payload.polarity_source === "legacy") {
        expect(b.filter).toEqual({ must: [{ has_id: b.filter.must[0].has_id }, { is_empty: { key: "polarity_source" } }], must_not: [{ is_empty: { key: "polarity" } }] });
        expect(Object.keys(b.payload).sort()).toEqual(["polarity_backfill_run", "polarity_source"]);
      } else {
        expect(b.filter.must).toContainEqual({ is_empty: { key: "polarity" } });
        expect(b.filter.must_not).toEqual([{ key: "polarity_source", match: { value: "explicit" } }]);
        expect(Object.keys(b.payload).sort()).toEqual(["polarity", "polarity_backfill_run", "polarity_source"]);
      }
    }
    // every write is followed by an exact count filtered on has_id + marker
    const calls = h.q.calls;
    for (let i = 0; i < calls.length; i++) {
      if (calls[i].op !== "payload") continue;
      expect(calls[i + 1].op).toBe("count");
      expect(calls[i + 1].body).toEqual({ filter: { must: [{ has_id: calls[i].body.filter.must[0].has_id }, { key: "polarity_backfill_run", match: { value: d.runId } }] }, exact: true });
    }
    expect(h.q.get("claude_memories", "a-4")).toMatchObject({ polarity: "constraint", polarity_source: "explicit" });
    expect(h.q.get("claude_memories", "a-4")!.polarity_backfill_run).toBeUndefined();
    expect(h.q.get("claude_memories", "a-5")).toMatchObject({ polarity: "directive", polarity_source: "legacy", polarity_backfill_run: d.runId });
    expect(h.q.get("claude_memories", "a-6")!.polarity_backfill_run).toBeUndefined();
    expect(h.q.get("claude_memories", "a-7")).toEqual({ content: "x", polarity: "rule" });
    expect(h.pg.rows.get("p-3")!.payload).toBeNull();
    expect(h.pg.rows.get("p-4")!.payload).toEqual({ polarity: "directive", polarity_source: "explicit" });
    // C-POL-9e: same id, same label in Qdrant and PG
    expect(h.pg.rows.get("c-1")!.payload).toMatchObject({ polarity: h.q.get("memories_cold", "c-1")!.polarity, polarity_source: h.q.get("memories_cold", "c-1")!.polarity_source });
  });

  it("(e) a point made explicit mid-run is untouched; the verified count records the shortfall", async () => {
    grantCanary(h, d);
    h.q.before = (c) => {
      if (c.op === "payload" && c.collection === "claude_memories") {
        const p = h.q.get("claude_memories", "a-2")!;
        if (p.polarity_source === undefined) { p.polarity_source = "explicit"; }
      }
    };
    const r = await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: false });
    expect(r.code).toBe(EXIT.OK);
    expect(h.q.get("claude_memories", "a-2")).toEqual({ content: "Always run the build after changing src.", sensitivity: "public", polarity_source: "explicit" });
    const batchAudits = h.audit.filter((a) => a.action === "polarity_backfill_batch");
    expect(batchAudits.some((a) => (a.details.sent as number) > (a.details.verified as number))).toBe(true);
  });

  it("C-POL-12 audit: start, one event per batch, finish; content-free; never a request to audit_log", async () => {
    grantCanary(h, d);
    await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: false });
    const actions = h.audit.map((a) => a.action);
    expect(actions[0]).toBe("polarity_backfill_start");
    expect(actions[actions.length - 1]).toBe("polarity_backfill_finish");
    expect(actions.filter((a) => a === "polarity_backfill_batch").length).toBe(h.q.writes().length + h.pg.writeCalls().length);
    const all = JSON.stringify(h.audit);
    for (const t of ["relay services", "build after", "backup job", "mesh agent", "API key", "lockfile", "event name"]) expect(all).not.toContain(t);
    expect(h.q.calls.every((c) => c.collection !== "audit_log")).toBe(true);
    const fin = h.audit[h.audit.length - 1].details as any;
    expect(fin.counts.qdrant.claude_memories.marked).toBe(5);
    expect(fin.counts.pg.marked).toBe(2);
  });

  it("no write is sent when the start audit event cannot be written", async () => {
    grantCanary(h, d);
    h.deps.appendAudit = async () => null;
    const r = await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: false });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/start event not written/);
    expect(h.q.writes()).toHaveLength(0);
    expect(h.pg.writeCalls()).toHaveLength(0);
  });

  it("(f) --verify gives the exact per-collection counts and saves verify.json", async () => {
    grantCanary(h, d);
    await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: false });
    const r = await runVerify(h.deps, h.opts, d.runId);
    expect(r.code).toBe(EXIT.OK);
    const v = JSON.parse(readFileSync(join(h.stateDir, "runs", d.runId, "verify.json"), "utf8"));
    expect(v.qdrant.claude_memories).toEqual({ empty_polarity: 1, marked: 5 });    // a-8 (no content) stays empty
    expect(v.qdrant.memories_hot).toEqual({ empty_polarity: 0, marked: 1 });
    expect(v.qdrant.short_term_memory).toEqual({ empty_polarity: 0, marked: 0 });
    expect(v.pg).toEqual({ empty_polarity: 0, null_payload: 1, marked: 2 });
    expect(v.total_marked).toBe(10);
  });

  it("--verify of a canary without a recorded rollback does not record canary.ok", async () => {
    await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: true });
    const r = await runVerify(h.deps, h.opts, `${d.runId}-canary`);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/no recorded rollback/);
    expect(existsSync(join(h.stateDir, "runs", d.runId, "canary.ok"))).toBe(false);
  });
});

describe("checkpoint, resume and window (6.6, 6.8; C-POL-12)", () => {
  let h: Harness; let d: Dry;
  beforeEach(async () => {
    h = makeHarness({}, { batchSize: 10 });
    for (let i = 0; i < 35; i++) h.q.add("claude_memories", `k-${String(i).padStart(2, "0")}`, { content: `Fact ${i} about host-alpha.`, sensitivity: "internal" });
    for (let i = 0; i < 12; i++) h.pg.add(`g-${String(i).padStart(2, "0")}`, `Row ${i} about host-beta.`, { sensitivity: "internal" });
    d = await dry(h);
    grantCanary(h, d);
  });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("(d) killed mid-batch, then resumed: every id is written exactly once and the run completes", async () => {
    let n = 0;
    h.q.after = (c) => { if (c.op === "payload" && ++n === 2) throw new Error("killed"); };
    const r1 = await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: false });
    expect(r1.code).toBe(EXIT.REFUSED);
    expect(r1.reason).toMatch(/checkpointed, use --resume/);
    const cp = JSON.parse(readFileSync(join(h.stateDir, "runs", d.runId, "checkpoint.json"), "utf8"));
    // Batch order: pg 10 + pg 2, then qdrant 10/10/10/5. The 2nd qdrant batch (index 3) landed, then the process died.
    expect(cp).toMatchObject({ phase: "stopped", completed_batches: 3, batch_size: 10 });
    h.q.after = null;
    const r2 = await runResume(h.deps, h.opts, d.runId);
    expect(r2.code).toBe(EXIT.OK);
    const ids = writeIds(h);
    expect(ids).toHaveLength(35);
    expect(new Set(ids).size).toBe(35);
    for (let i = 0; i < 35; i++) expect(h.q.get("claude_memories", `k-${String(i).padStart(2, "0")}`)!.polarity_backfill_run).toBe(d.runId);
    expect(h.out).toContain(`polarity_write done run_id=${d.runId} written=15 verified=15 skipped_marked=10`);
    expect([...h.pg.rows.values()].every((r) => r.payload!.polarity_backfill_run === d.runId)).toBe(true);
    expect((await runResume(h.deps, h.opts, d.runId)).code).toBe(EXIT.OK);          // nothing to resume
    expect(h.out[h.out.length - 1]).toBe(`polarity_write nothing to resume run_id=${d.runId}`);
  });

  it("a resent PG batch is harmless: rows already carrying the marker are skipped on resume", async () => {
    let n = 0;
    h.pg.before = (fn) => { if (fn === "labelColdPolarityBatch" && ++n === 2) throw new Error("killed"); };
    expect((await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: false })).code).toBe(EXIT.REFUSED);
    h.pg.before = null;
    expect((await runResume(h.deps, h.opts, d.runId)).code).toBe(EXIT.OK);
    const sent = h.pg.calls.filter((c) => c.fn === "labelColdPolarityBatch").flatMap((c) => (c.args[1] as any[]).map((r) => r.qdrant_id));
    expect(sent.filter((id) => id === "g-00")).toHaveLength(1);
  });

  it("resume re-verifies both hashes", async () => {
    h.q.after = (c) => { if (c.op === "payload") throw new Error("killed"); };
    await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: false });
    h.q.after = null;
    const snap = join(h.stateDir, "runs", d.runId, "snapshot.jsonl");
    const orig = readFileSync(snap);
    appendFileSync(snap, "\n");
    expect((await runResume(h.deps, h.opts, d.runId)).reason).toMatch(/snapshot hash mismatch/);
    writeFileSync(snap, orig);
    appendFileSync(d.manifest, "\n");
    expect((await runResume(h.deps, h.opts, d.runId)).reason).toMatch(/manifest hash mismatch/);
    expect(writeIds(h)).toHaveLength(10);
  });

  it("C-POL-12: a write starting at 01:55 checkpoints and exits 75 with no write; resumed at 07:00 it completes", async () => {
    h.now.d = new Date(2026, 9, 12, 1, 55, 0);
    const r = await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: false });
    expect(r.code).toBe(EXIT.WINDOW);
    expect(h.q.writes()).toHaveLength(0);
    expect(JSON.parse(readFileSync(join(h.stateDir, "runs", d.runId, "checkpoint.json"), "utf8"))).toMatchObject({ phase: "stopped", completed_batches: 0 });
    h.now.d = new Date(2026, 9, 12, 3, 0, 0);
    expect((await runResume(h.deps, h.opts, d.runId)).code).toBe(EXIT.WINDOW);    // refused in the window
    h.now.d = new Date(2026, 9, 12, 7, 0, 0);
    expect((await runResume(h.deps, h.opts, d.runId)).code).toBe(EXIT.OK);
  });

  it("C-POL-12: the clock reaching 01:55 between batches checkpoints after the finished batch", async () => {
    h.now.d = new Date(2026, 9, 12, 1, 50, 0);
    h.pg.before = (fn) => { if (fn === "labelColdPolarityBatch") h.now.d = new Date(2026, 9, 12, 1, 55, 30); };
    const r = await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: false });
    expect(r.code).toBe(EXIT.WINDOW);
    expect(h.pg.writeCalls()).toHaveLength(1);
    expect(h.q.writes()).toHaveLength(0);
    expect(JSON.parse(readFileSync(join(h.stateDir, "runs", d.runId, "checkpoint.json"), "utf8")).completed_batches).toBe(1);
  });
});

describe("CLI write flags (6.2)", () => {
  it("validates --approve / --manifest / --canary / --resume / --verify combinations", () => {
    const hex = "a".repeat(64);
    expect(parseArgs(["--approve", hex, "--manifest", "/m"])).toMatchObject({ ok: true, args: { command: { kind: "write", canary: false } } });
    expect(parseArgs(["--approve", hex, "--manifest", "/m", "--canary"])).toMatchObject({ ok: true, args: { command: { kind: "write", canary: true } } });
    expect(parseArgs(["--approve", hex]).ok).toBe(false);
    expect(parseArgs(["--approve", "XYZ", "--manifest", "/m"]).ok).toBe(false);
    expect(parseArgs(["--canary"]).ok).toBe(false);
    expect(parseArgs(["--manifest", "/m"]).ok).toBe(false);
    expect(parseArgs(["--approve", hex, "--manifest", "/m", "--resume", "bf-x"]).ok).toBe(false);
    expect(parseArgs(["--approve", hex, "--manifest", "/m", "--dry-run"]).ok).toBe(false);
    expect(parseArgs(["--verify", "bf-20261011T120000Z", "--collections", "memories_hot"]).ok).toBe(false);
    expect(parseArgs(["--resume", "bf-20261011T120000Z"])).toMatchObject({ ok: true, args: { command: { kind: "resume" } } });
  });

  it("--resume and --verify refuse a malformed run id with zero requests", async () => {
    const h = makeHarness();
    try {
      expect((await runCli(["--resume", "../../etc"], h.deps)).code).toBe(EXIT.USAGE);
      expect((await runCli(["--verify", "prop-replica1-x"], h.deps)).code).toBe(EXIT.USAGE);
      expect(h.q.calls).toHaveLength(0);
    } finally { rmSync(h.tmp, { recursive: true, force: true }); }
  });
});

// ════════════════════════════════════════════════════════════════════════════
// T12: rollback, including mid-run tier moves (6.7; C-POL-10, REQ-POL-017, AD-8)
// ════════════════════════════════════════════════════════════════════════════

function rollbackArgs(h: Harness, marker: string): { snapshotPath: string; snapshotSha: string } {
  const base = marker.replace(/-canary$/, "");
  const dir = marker.endsWith("-canary") ? join(h.stateDir, "runs", base, "canary") : join(h.stateDir, "runs", base);
  const snapshotPath = join(dir, "snapshot.jsonl");
  return { snapshotPath, snapshotSha: sha(readFileSync(snapshotPath)) };
}
const lastJson = (h: Harness, prefix: string) => JSON.parse(h.out.filter((l) => l.startsWith(prefix)).pop()!.slice(prefix.length));

/** dry run -> canary -> canary rollback -> verify (canary.ok) -> full write, all through the real code. */
async function fullWrite(h: Harness): Promise<Dry> {
  const d = await dry(h);
  expect((await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: true })).code).toBe(EXIT.OK);
  expect((await runRollback(h.deps, h.opts, { ...rollbackArgs(h, `${d.runId}-canary`), dryRun: false })).code).toBe(EXIT.OK);
  expect((await runVerify(h.deps, h.opts, `${d.runId}-canary`)).code).toBe(EXIT.OK);
  expect(existsSync(join(h.stateDir, "runs", d.runId, "canary.ok"))).toBe(true);
  expect((await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: false })).code).toBe(EXIT.OK);
  return d;
}

describe("rollback (6.7; C-POL-10)", () => {
  let h: Harness;
  beforeEach(() => {
    h = makeHarness();
    seed(h);
    // Before-images that a naive "delete all three keys" rollback would lose (C-POL-14d class):
    h.q.add("claude_memories", "r-1", { content: "Fact with an orphan source.", polarity_source: "regex", sensitivity: "internal" });
    h.q.add("claude_memories", "r-2", { content: "Fact with a stale marker.", polarity_backfill_run: "bf-20260101T000000Z", sensitivity: "internal" });
    h.q.add("claude_memories", "r-3", { content: "Fact with a null polarity.", polarity: null, sensitivity: "internal" });
    h.pg.add("p-5", "Row with an orphan source.", { polarity_source: "regex", polarity: null });
  });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("the canary end to end: write, rollback and verify record canary.ok; the hot tier is back to its before-image", async () => {
    const before = h.q.snapshot();
    const d = await dry(h);
    await runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: true });
    expect(h.q.get("memories_hot", "h-1")!.polarity_backfill_run).toBe(`${d.runId}-canary`);
    await runRollback(h.deps, h.opts, { ...rollbackArgs(h, `${d.runId}-canary`), dryRun: false });
    expect(h.q.snapshot()).toEqual(before);
    expect((await runVerify(h.deps, h.opts, `${d.runId}-canary`)).code).toBe(EXIT.OK);
    expect(JSON.parse(readFileSync(join(h.stateDir, "runs", d.runId, "canary.ok"), "utf8"))).toMatchObject({ manifest_sha256: d.approval });
  });

  it("(b) write then rollback leaves every Qdrant payload and PG row deep-equal, including absent keys and odd before-images", async () => {
    const before = { q: h.q.snapshot(), pg: h.pg.snapshot() };
    const d = await fullWrite(h);
    expect(h.q.get("claude_memories", "r-1")).toMatchObject({ polarity_source: "backfill_ollama", polarity_backfill_run: d.runId });
    expect(h.q.get("claude_memories", "r-2")!.polarity_backfill_run).toBe(d.runId);
    expect(h.q.get("claude_memories", "r-3")!.polarity).toBeDefined();
    expect(h.pg.rows.get("p-5")!.payload!.polarity_backfill_run).toBe(d.runId);
    const r = await runRollback(h.deps, h.opts, { ...rollbackArgs(h, d.runId), dryRun: false });
    expect(r.code).toBe(EXIT.OK);
    expect(h.q.snapshot()).toEqual(before.q);
    expect(h.pg.snapshot()).toEqual(before.pg);
    expect(h.q.get("claude_memories", "r-3")).toEqual({ content: "Fact with a null polarity.", polarity: null, sensitivity: "internal" });
    const c = lastJson(h, "polarity_rollback ");
    expect(c).toMatchObject({ run_id: d.runId, restored: 14, moved: 0, vanished: 0, unchanged: 0, remaining_marked: 0 });
    const done = JSON.parse(readFileSync(join(h.stateDir, "runs", d.runId, "rollback.done"), "utf8"));
    expect(done).toMatchObject({ restored: 14, remaining_marked: 0 });
    expect(h.audit.filter((a) => a.action === "polarity_backfill_rollback")).toHaveLength(2);   // canary + full
    expect((await runResume(h.deps, h.opts, d.runId)).reason).toMatch(/rolled back/);
  });

  it("every restore request is conditional on the marker and excludes explicit points", async () => {
    const d = await fullWrite(h);
    const n = h.q.calls.length;
    await runRollback(h.deps, h.opts, { ...rollbackArgs(h, d.runId), dryRun: false });
    const restores = h.q.calls.slice(n).filter((c) => c.op === "payload" || c.op === "payload/delete");
    expect(restores.length).toBeGreaterThan(0);
    for (const c of restores) {
      expect(c.body.filter.must).toContainEqual({ key: "polarity_backfill_run", match: { value: d.runId } });
      expect(JSON.stringify(c.body)).not.toContain("gov_approval_status");
      const keys: string[] = c.op === "payload" ? Object.keys(c.body.payload) : c.body.keys;
      expect(keys.every((k) => ["polarity", "polarity_source", "polarity_backfill_run"].includes(k))).toBe(true);
    }
  });

  it("--rollback --dry-run gives the same counts with zero writes, no audit and no rollback.done", async () => {
    const d = await fullWrite(h);
    const afterWrite = { q: h.q.snapshot(), pg: h.pg.snapshot() };
    const nq = h.q.writes().length; const npg = h.pg.writeCalls().length; const na = h.audit.length;
    expect((await runRollback(h.deps, h.opts, { ...rollbackArgs(h, d.runId), dryRun: true })).code).toBe(EXIT.OK);
    const dryCounts = lastJson(h, "polarity_rollback ");
    expect(h.q.writes()).toHaveLength(nq);
    expect(h.pg.writeCalls()).toHaveLength(npg);
    expect(h.audit).toHaveLength(na);
    expect(h.q.snapshot()).toEqual(afterWrite.q);
    expect(h.pg.snapshot()).toEqual(afterWrite.pg);
    expect(existsSync(join(h.stateDir, "runs", d.runId, "rollback.done"))).toBe(false);
    await runRollback(h.deps, h.opts, { ...rollbackArgs(h, d.runId), dryRun: false });
    const real = lastJson(h, "polarity_rollback ");
    for (const k of ["restored", "moved", "vanished", "unchanged", "untouched_explicit"]) expect(dryCounts[k]).toBe(real[k]);
    expect(dryCounts.dry_run).toBe(true);
  });

  it("refuses a wrong sha, a snapshot outside runs/, and a meta mismatch, with zero writes", async () => {
    const d = await fullWrite(h);
    const a = rollbackArgs(h, d.runId);
    const nq = h.q.writes().length;
    expect((await runRollback(h.deps, h.opts, { snapshotPath: a.snapshotPath, snapshotSha: "f".repeat(64), dryRun: false })).reason).toMatch(/sha256 mismatch/);
    const outside = join(h.tmp, "snapshot.jsonl");
    writeFileSync(outside, readFileSync(a.snapshotPath));
    expect((await runRollback(h.deps, h.opts, { snapshotPath: outside, snapshotSha: a.snapshotSha, dryRun: false })).reason).toMatch(/must be a runs/);
    const metaPath = join(h.stateDir, "runs", d.runId, "snapshot.meta.json");
    const meta = JSON.parse(readFileSync(metaPath, "utf8"));
    writeFileSync(metaPath, JSON.stringify({ ...meta, run_id: "bf-20260101T000000Z" }));
    expect((await runRollback(h.deps, h.opts, { ...a, dryRun: false })).reason).toMatch(/meta/);
    expect(h.q.writes()).toHaveLength(nq);
  });

  it("M3: a non-explicit value changed after the write keeps its marker and value, and is counted", async () => {
    const d = await fullWrite(h);
    const q = h.q.get("claude_memories", "a-1")!;
    expect(q).toMatchObject({ polarity: "constraint", polarity_backfill_run: d.runId });
    q.polarity = "preference";                                                   // a later non-explicit correction
    const row = h.pg.rows.get("p-5")!.payload!;
    expect(row.polarity_backfill_run).toBe(d.runId);
    const wrote = row.polarity;
    row.polarity = wrote === "constraint" ? "directive" : "constraint";
    const r = await runRollback(h.deps, h.opts, { ...rollbackArgs(h, d.runId), dryRun: false });
    expect(r.code, r.reason).toBe(EXIT.OK);
    expect(h.q.get("claude_memories", "a-1")).toMatchObject({ polarity: "preference", polarity_backfill_run: d.runId });
    expect(h.pg.rows.get("p-5")!.payload!).toMatchObject({ polarity: row.polarity, polarity_backfill_run: d.runId });
    const c = lastJson(h, "polarity_rollback ");
    expect(c).toMatchObject({ changed_since: 2, restored: 12, remaining_marked: 2, incomplete: 0 });
    const done = JSON.parse(readFileSync(join(h.stateDir, "runs", d.runId, "rollback.done"), "utf8"));
    expect(done).toMatchObject({ changed_since: 2 });
  });

  it("M3: the rollback refuses when the run's manifest is missing or altered, with zero writes", async () => {
    const d = await fullWrite(h);
    const a = rollbackArgs(h, d.runId);
    const nq = h.q.writes().length;
    const mPath = join(h.stateDir, "runs", d.runId, "manifest.jsonl");
    const orig = readFileSync(mPath);
    appendFileSync(mPath, "\n");
    expect((await runRollback(h.deps, h.opts, { ...a, dryRun: false })).reason).toMatch(/manifest hash mismatch/);
    unlinkSync(mPath);
    expect((await runRollback(h.deps, h.opts, { ...a, dryRun: false })).reason).toMatch(/manifest is missing/);
    expect(h.q.writes()).toHaveLength(nq);
    writeFileSync(mPath, orig);
  });

  it("M2: a rollback that leaves points marked writes no rollback.done and exits non-zero", async () => {
    const d = await fullWrite(h);
    const orig = h.deps.qdrant;
    h.deps.qdrant = async (m, path, body) => (path.includes("/points/payload") ? { status: 200, json: {} } : orig(m, path, body));
    const r = await runRollback(h.deps, h.opts, { ...rollbackArgs(h, d.runId), dryRun: false });
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/^refused: rollback incomplete [1-9]\d*$/);
    expect(existsSync(join(h.stateDir, "runs", d.runId, "rollback.done"))).toBe(false);
    const c = lastJson(h, "polarity_rollback ");
    expect(c.incomplete).toBeGreaterThan(0);
    expect(r.reason).toBe(`refused: rollback incomplete ${c.incomplete}`);
    expect(h.err.some((l) => l.includes(r.reason!))).toBe(true);
  });

  it("a point made explicit after the write is left untouched by the rollback", async () => {
    const d = await fullWrite(h);
    h.q.get("claude_memories", "a-1")!.polarity_source = "explicit";
    await runRollback(h.deps, h.opts, { ...rollbackArgs(h, d.runId), dryRun: false });
    expect(h.q.get("claude_memories", "a-1")).toMatchObject({ polarity: "constraint", polarity_source: "explicit", polarity_backfill_run: d.runId });
    expect(lastJson(h, "polarity_rollback ")).toMatchObject({ untouched_explicit: 1, remaining_marked: 1 });
  });

  it("a point made explicit between the rollback's pre-scan and its restore request is still untouched (filter-enforced)", async () => {
    const d = await fullWrite(h);
    let flipped = false;
    h.q.before = (c) => {
      if (!flipped && (c.op === "payload" || c.op === "payload/delete") && c.collection === "claude_memories") {
        h.q.get("claude_memories", "a-1")!.polarity_source = "explicit";
        flipped = true;
      }
    };
    await runRollback(h.deps, h.opts, { ...rollbackArgs(h, d.runId), dryRun: false });
    expect(flipped).toBe(true);
    expect(h.q.get("claude_memories", "a-1")).toMatchObject({ polarity: "constraint", polarity_source: "explicit", polarity_backfill_run: d.runId });
  });

  it("C-POL-12: a rollback at 03:00 is refused with zero requests", async () => {
    const d = await fullWrite(h);
    const n = h.q.calls.length;
    h.now.d = new Date(2026, 9, 12, 3, 0, 0);
    expect((await runRollback(h.deps, h.opts, { ...rollbackArgs(h, d.runId), dryRun: false })).code).toBe(EXIT.WINDOW);
    expect(h.q.calls).toHaveLength(n);
  });
});

describe("mid-run tier moves (REQ-POL-017; AD-8 cases i and ii)", () => {
  let h: Harness;
  beforeEach(() => { h = makeHarness(); seed(h); });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  it("(i) a point labelled by this run is copied to memories_hot mid-run (recall auto-promote): the marker phase restores the copy, counted as moved", async () => {
    const before = { q: h.q.snapshot(), pg: h.pg.snapshot() };
    const copied = new Set<string>();
    // Auto-promote (src/index.ts recall): same id, payload spread plus tier fields, into memories_hot,
    // once each point carries the full-run marker (a-1 labelled, a-5 legacy-stamped).
    h.q.after = (c) => {
      if (c.op !== "count" || c.collection !== "claude_memories") return;
      for (const id of ["a-1", "a-5"]) {
        const p = h.q.get("claude_memories", id);
        if (!copied.has(id) && typeof p?.polarity_backfill_run === "string" && !p.polarity_backfill_run.endsWith("-canary")) {
          h.q.add("memories_hot", id, { ...p, tier: "hot", promoted_from: "long_term" });
          copied.add(id);
        }
      }
    };
    const d = await fullWrite(h);
    h.q.after = null;
    expect([...copied].sort()).toEqual(["a-1", "a-5"]);
    expect(h.q.get("memories_hot", "a-1")!.polarity_backfill_run).toBe(d.runId);
    await runRollback(h.deps, h.opts, { ...rollbackArgs(h, d.runId), dryRun: false });
    const c = lastJson(h, "polarity_rollback ");
    expect(c.moved).toBe(2);
    // The copy keeps only what it had before this run touched it: backfill_* loses all three keys,
    // legacy keeps its polarity and loses source + marker (6.7 step 2).
    expect(h.q.get("memories_hot", "a-1")).toEqual({ content: "Never deploy relay services on host-alpha.", sensitivity: "internal", tier: "hot", promoted_from: "long_term" });
    expect(h.q.get("memories_hot", "a-5")).toEqual({ content: "Use only the local model.", polarity: "directive", tier: "hot", promoted_from: "long_term" });
    const q = h.q.snapshot();
    delete q.memories_hot["a-1"]; delete q.memories_hot["a-5"];
    expect(q).toEqual(before.q);
    expect(h.pg.snapshot()).toEqual(before.pg);
    expect(c.remaining_marked).toBe(0);
  });

  it("(ii) a memories_cold point and its PG row move to memories_warm mid-run (COLD -> WARM on recall): warm copy restored by marker, PG row by restoreColdPolarityBatch, in step", async () => {
    const before = { q: h.q.snapshot(), pg: h.pg.snapshot() };
    let moved = false;
    h.q.after = (c) => {
      if (moved || c.op !== "count" || c.collection !== "memories_cold") return;
      const p = h.q.get("memories_cold", "c-1");
      if (!p?.polarity_backfill_run) return;
      h.q.add("memories_warm", "c-1", { ...p, promoted_at: "2026-10-11T12:00:00Z" });       // copy into warm
      h.q.remove("memories_cold", "c-1");                                                    // the cold Qdrant copy is gone
      moved = true;
    };
    const d = await fullWrite(h);
    h.q.after = null;
    expect(moved).toBe(true);
    expect(h.pg.rows.get("c-1")!.payload!.polarity_backfill_run).toBe(d.runId);
    expect(h.q.get("memories_warm", "c-1")!.polarity).toBe(h.pg.rows.get("c-1")!.payload!.polarity);
    await runRollback(h.deps, h.opts, { ...rollbackArgs(h, d.runId), dryRun: false });
    const c = lastJson(h, "polarity_rollback ");
    expect(c).toMatchObject({ moved: 1, vanished: 1, remaining_marked: 0 });
    const warm = h.q.get("memories_warm", "c-1")!;
    const row = h.pg.rows.get("c-1")!.payload!;
    for (const k of ["polarity", "polarity_source", "polarity_backfill_run"]) {
      expect(warm).not.toHaveProperty(k);
      expect(row).not.toHaveProperty(k);
    }
    expect(h.pg.snapshot()).toEqual(before.pg);
    const restoreCalls = h.pg.calls.filter((x) => x.fn === "restoreColdPolarityBatch" && x.args[0] === d.runId);
    expect(restoreCalls.some((x) => (x.args[1] as any[]).some((e) => e.qdrant_id === "c-1" && e.kind === "snapshot"))).toBe(true);
  });

  it("a PG row labelled by this run but not in the snapshot is restored by the derived rule (marker phase)", async () => {
    const d = await fullWrite(h);
    // A row that appeared mid-run carrying this run's marker (e.g. mirrored from a labelled Qdrant point).
    h.pg.add("p-9", "Mirrored row.", { polarity: "constraint", polarity_source: "backfill_regex", polarity_backfill_run: d.runId, sensitivity: "internal" });
    await runRollback(h.deps, h.opts, { ...rollbackArgs(h, d.runId), dryRun: false });
    expect(h.pg.rows.get("p-9")!.payload).toEqual({ sensitivity: "internal" });
    expect(lastJson(h, "polarity_rollback ").moved).toBe(1);
  });

  it("CLI: --rollback needs --snapshot-sha256, takes --dry-run, and refuses --collections", () => {
    const hex = "c".repeat(64);
    expect(parseArgs(["--rollback", "/s", "--snapshot-sha256", hex])).toMatchObject({ ok: true, args: { command: { kind: "rollback", dryRun: false } } });
    expect(parseArgs(["--rollback", "/s", "--snapshot-sha256", hex, "--dry-run"])).toMatchObject({ ok: true, args: { command: { kind: "rollback", dryRun: true } } });
    expect(parseArgs(["--rollback", "/s"]).ok).toBe(false);
    expect(parseArgs(["--snapshot-sha256", hex]).ok).toBe(false);
    expect(parseArgs(["--rollback", "/s", "--snapshot-sha256", hex, "--collections", "memories_hot"]).ok).toBe(false);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// T19 build note (b): --canary-exclude <file> (10.7 step 4, QA-3)
// ════════════════════════════════════════════════════════════════════════════

describe("--canary-exclude: ids a live recall touched are excluded from the canary (10.7 step 4, QA-3)", () => {
  let h: Harness; let d: Dry; let file: string;
  beforeEach(async () => {
    h = makeHarness(); seed(h);
    h.q.add("memories_hot", "h-2", { content: "Always rotate the backup key monthly.", sensitivity: "internal" });
    d = await dry(h);
    file = join(h.tmp, "touched-ids.txt");
  });
  afterEach(() => { rmSync(h.tmp, { recursive: true, force: true }); });

  const canary = (exclude?: string, canaryFlag = true) =>
    runWrite(h.deps, h.opts, { approval: d.approval, manifestPath: d.manifest, canary: canaryFlag, ...(exclude !== undefined ? { canaryExclude: exclude } : {}) });

  it("the canary writes memories_hot minus the listed ids (case-insensitive, blank lines and unknown ids ignored)", async () => {
    writeFileSync(file, "H-1\n\n  \nnot-in-hot-0001\r\n");
    const r = await canary(file);
    expect(r.code).toBe(EXIT.OK);
    expect(h.q.get("memories_hot", "h-1")!.polarity).toBeUndefined();
    expect(h.q.get("memories_hot", "h-2")).toMatchObject({ polarity_backfill_run: `${d.runId}-canary` });
    expect(writeIds(h)).toEqual(["h-2"]);
    const meta = JSON.parse(readFileSync(join(h.stateDir, "runs", d.runId, "canary", "snapshot.meta.json"), "utf8"));
    expect(meta.canary_exclude).toEqual({ sha256: sha(readFileSync(file)), listed: 2, excluded: 1 });
    expect(h.audit.find((a) => a.action === "polarity_backfill_start")!.details.canary_exclude).toEqual(meta.canary_exclude);
    const start = h.out.find((l) => l.startsWith(`polarity_write start run_id=${d.runId}-canary `))!;
    expect(start).toContain(" planned=1 ");
    expect(start).toContain(` canary_excluded=1 canary_exclude_sha256=${meta.canary_exclude.sha256}`);
  });

  it("an exclusion that leaves no memories_hot entry refuses with zero writes (the canary would prove nothing)", async () => {
    writeFileSync(file, "h-1\nh-2\n");
    const r = await canary(file);
    expect(r.code).toBe(EXIT.REFUSED);
    expect(r.reason).toMatch(/leaves no memories_hot entry/);
    expect(h.q.writes()).toHaveLength(0);
    expect(h.audit).toHaveLength(0);
  });

  it.each(["h 1\n", "../etc/passwd\n", '{"id":"h-1"}\n', "h-1,h-2\n", `${"a".repeat(65)}\n`])(
    "a line that is not a point id (%j) refuses with zero writes", async (text) => {
      writeFileSync(file, text);
      const r = await canary(file);
      expect(r.code).toBe(EXIT.REFUSED);
      expect(r.reason).toMatch(/canary-exclude: line 1 is not a point id/);
      expect(h.q.writes()).toHaveLength(0);
    });

  it("a missing file refuses; a full (non-canary) write refuses the flag", async () => {
    expect((await canary(join(h.tmp, "absent.txt"))).reason).toMatch(/canary-exclude: unreadable/);
    writeFileSync(file, "h-1\n");
    grantCanary(h, d);
    const r = await canary(file, false);
    expect(r.code).toBe(EXIT.USAGE);
    expect(r.reason).toMatch(/--canary-exclude goes with --canary/);
    expect(h.q.writes()).toHaveLength(0);
  });

  it("CLI: --canary-exclude needs --approve --canary, and reaches the write", async () => {
    const hex = "a".repeat(64);
    expect(parseArgs(["--approve", hex, "--manifest", "/m", "--canary", "--canary-exclude", "/x"]))
      .toMatchObject({ ok: true, args: { command: { kind: "write", canary: true, canaryExclude: "/x" } } });
    expect(parseArgs(["--approve", hex, "--manifest", "/m", "--canary-exclude", "/x"]).ok).toBe(false);
    expect(parseArgs(["--canary-exclude", "/x"]).ok).toBe(false);
    expect(parseArgs(["--sweep", "--canary-exclude", "/x"]).ok).toBe(false);
    expect(parseArgs(["--approve", hex, "--manifest", "/m", "--canary"])).not.toHaveProperty("args.command.canaryExclude");
    writeFileSync(file, "h-1\n");
    const r = await runCli(["--approve", d.approval, "--manifest", d.manifest, "--canary", "--canary-exclude", file, "--state-dir", h.stateDir], h.deps);
    expect(r.code).toBe(EXIT.OK);
    expect(writeIds(h)).toEqual(["h-2"]);
  });
});

describe("L7: the redactor child gets a scrubbed environment", () => {
  const SECRET_KEYS = ["QDRANT_API_KEY", "CLAUDE_MEMORY_PG_PASSWORD", "GOVERNANCE_API_KEY"];
  it("redactorEnv keeps only PATH, HOME and the UTF-8 switches", () => {
    const env = redactorEnv({ HOME: "/h", PATH: "/opt/x", QDRANT_API_KEY: "k", CLAUDE_MEMORY_PG_PASSWORD: "p", FOO: "bar" });
    expect(env).toEqual({ PATH: "/usr/bin:/bin", HOME: "/h", PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" });
  });
  it.runIf(existsSync("/usr/bin/python3"))("a spawned redactor does not see the Qdrant key or the PG password", async () => {
    const dir = mkdtempSync(join(tmpdir(), "redactor-env-"));
    const script = join(dir, "dump-env");
    writeFileSync(script, "#!/usr/bin/python3\nimport json, os, sys\nsys.stdin.read()\nprint(json.dumps(dict(os.environ)))\n", { mode: 0o755 });
    const saved: Record<string, string | undefined> = {};
    for (const k of SECRET_KEYS) { saved[k] = process.env[k]; process.env[k] = `test-${k.toLowerCase()}-value`; }
    try {
      const out = await spawnRedactor(script)("sample text");
      expect(out).not.toBeNull();
      const env = JSON.parse(out!) as Record<string, string>;
      for (const k of SECRET_KEYS) {
        expect(env).not.toHaveProperty(k);
        expect(out).not.toContain(`test-${k.toLowerCase()}-value`);
      }
      expect(env.PYTHONUTF8).toBe("1");
    } finally {
      for (const k of SECRET_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("R12: BPM_REDACTOR_PATH is run as an executable", () => {
  it("an executable shell-script filter redacts the sample", async () => {
    const dir = mkdtempSync(join(tmpdir(), "redactor-sh-"));
    try {
      const script = join(dir, "redact");
      writeFileSync(script, "#!/bin/sh\nsed 's/SECRET[A-Za-z0-9_-]*/[REDACTED]/g'\n", { mode: 0o755 });
      expect(await spawnRedactor(script)("token SECRET_abc here")).toBe("token [REDACTED] here");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a path that is not executable, or a filter that fails, gives no sample (fail closed)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "redactor-bad-"));
    try {
      const plain = join(dir, "plain");
      writeFileSync(plain, "#!/bin/sh\ncat\n", { mode: 0o644 });
      const failing = join(dir, "failing");
      writeFileSync(failing, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
      expect(await spawnRedactor(plain)("x")).toBeNull();
      expect(await spawnRedactor(failing)("x")).toBeNull();
      expect(await spawnRedactor(join(dir, "missing"))("x")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("R13: a redactor run past its time limit drops the sample", () => {
  it("a filter that ignores SIGTERM is killed after the grace and gives no sample", async () => {
    const dir = mkdtempSync(join(tmpdir(), "redactor-slow-"));
    try {
      const stubborn = join(dir, "stubborn");
      writeFileSync(stubborn, "#!/bin/sh\ntrap '' TERM\nsleep 3\ncat\n", { mode: 0o755 });
      const t0 = Date.now();
      expect(await spawnRedactor(stubborn, 300, 200)("late-kept?")).toBeNull();
      expect(Date.now() - t0).toBeLessThan(2_500);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a filter that answers SIGTERM by printing and exiting 0 still gives no sample", async () => {
    const dir = mkdtempSync(join(tmpdir(), "redactor-term-"));
    try {
      const late = join(dir, "late");
      writeFileSync(late, "#!/bin/sh\ntrap 'cat; exit 0' TERM\nwhile :; do sleep 0.05; done\n", { mode: 0o755 });
      expect(await spawnRedactor(late, 300, 2_000)("late-kept?")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // macOS fails such a spawn with ENOEXEC; on Linux execvp would fall back to /bin/sh and
  // run the file. The product refuses it before the spawn, so neither platform runs it.
  it("a script without a #! line fails to start (ENOEXEC) and gives no sample", async () => {
    const dir = mkdtempSync(join(tmpdir(), "redactor-noexec-"));
    try {
      const bare = join(dir, "bare");
      const ran = join(dir, "ran");
      writeFileSync(bare, `: > '${ran}'\ncat\n`, { mode: 0o755 });
      expect(isDirectlyExecutable(bare)).toBe(false);
      await expect(spawnRedactor(bare)("x")).resolves.toBeNull();
      expect(existsSync(ran)).toBe(false);
      const empty = join(dir, "empty");
      writeFileSync(empty, "", { mode: 0o755 });
      await expect(spawnRedactor(empty)("x")).resolves.toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a native binary and a #! script are both still run", async () => {
    expect(isDirectlyExecutable("/bin/cat")).toBe(true);
    await expect(spawnRedactor("/bin/cat")("kept")).resolves.toBe("kept");
    const dir = mkdtempSync(join(tmpdir(), "redactor-absent-"));
    try {
      expect(isDirectlyExecutable(join(dir, "does-not-exist"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("R8: no private default paths (the gate logs and the redactor are opt-in)", () => {
  it("with no gate logs configured (the default) the gate guard is off and a dry run starts", async () => {
    const h = makeHarness();
    h.deps.gateLogs = [];
    unlinkSync(h.gateLog("subagent"));
    unlinkSync(h.gateLog("completion"));
    h.q.add("claude_memories", "g-1", { content: "Always run the tests first.", sensitivity: "internal" });
    const r = await runDryRun(h.deps, h.opts);
    expect(r.code, r.reason).toBe(EXIT.OK);
  });

  it("BPM_GATE_LOGS names the gate logs as JSON; anything else is refused", async () => {
    const { parseGateLogs } = await import("../src/polarity-backfill-io.js");
    expect(parseGateLogs(undefined)).toEqual([]);
    expect(parseGateLogs(" ")).toEqual([]);
    expect(parseGateLogs('[{"gate":"g","path":"/var/log/a.log","needle":"ERROR"}]')).toEqual([{ gate: "g", path: "/var/log/a.log", needle: "ERROR" }]);
    for (const bad of ["not json", "{}", '[{"gate":"g","path":"","needle":"x"}]', '[{"gate":"g","path":"/a"}]']) {
      expect(() => parseGateLogs(bad), bad).toThrow(/BPM_GATE_LOGS/);
    }
  });

  it("createDefaultDeps reads no gate log and no redactor from the home or config dir unless configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bpm-defaults-"));
    const saved = { cfg: process.env.CLAUDE_CONFIG_DIR, red: process.env.BPM_REDACTOR_PATH, gate: process.env.BPM_GATE_LOGS };
    try {
      mkdirSync(join(dir, "scripts", "governance"), { recursive: true });
      writeFileSync(join(dir, "scripts", "governance", "redactor"), "#!/bin/sh\ncat\n", { mode: 0o755 });
      process.env.CLAUDE_CONFIG_DIR = dir;
      delete process.env.BPM_REDACTOR_PATH;
      delete process.env.BPM_GATE_LOGS;
      const { createDefaultDeps } = await import("../src/polarity-backfill-cli.js");
      const deps = await createDefaultDeps();
      expect(deps.redactor).toBeNull();
      expect(deps.gateLogs).toEqual([]);
    } finally {
      for (const [k, v] of [["CLAUDE_CONFIG_DIR", saved.cfg], ["BPM_REDACTOR_PATH", saved.red], ["BPM_GATE_LOGS", saved.gate]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
