// The one-time cleaning of audit entries of earlier versions (src/audit-clean.ts): counted first, backed up, and only
// when the operator asks. Hermetic: tests/helpers/qdrant-erasure-stub.ts and a stand-in for the recall records.
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const A = id(701), LOG = "audit_log", MARK = "zanzibar-lantern", TEXT = `the ${MARK} hangs behind the blue door`;
const PRINT = /^hmac-sha256:[0-9a-f]{64}$/, T = "2026-12-01T10:00:00.000Z";
let q: QdrantStub, traces: Map<string, string>, dir: string;

/** Entries as earlier versions wrote them, and two that need nothing. */
const OLD: Record<string, Json> = {
  [id(1)]: { action: "store", timestamp: T, session_id: "s", project: "a project with a name", sensitivity: "internal", details: { memory_id: A, content_preview: TEXT, tags: [MARK] } },
  [id(2)]: { action: "dashboard_edit", timestamp: T, details: { memory_id: A, collection: "claude_memories", changes: { content: { from: TEXT, to: "other words" }, type: { from: "fact", to: "decision" } } }, content_preview: TEXT },
  [id(3)]: { action: "quarantine_reject", timestamp: T, project: "p", details: { memory_id: A, reason: "said twice, says Kim" } },
  [id(4)]: { action: "MEMORY_ORGANIZE", timestamp: T, tool: "memory_organize", source: "n8n_scheduled", cluster_summary: `[{"text":"${TEXT}"}]` },
  [id(5)]: { action: "pin", timestamp: T, project: "p", details: { memory_id: A, pinned: true } },
};
const DONE: Record<string, Json> = {
  [id(6)]: { action: "store", timestamp: T, details: { memory_id: A }, content_free: true },
  [id(7)]: { action: "delete_started", timestamp: T, details: { memory_id: A, memory_ids: [A] }, started_at: T, finished_at: T },
};

beforeEach(() => {
  for (const k of ["USER", "DB", "PASSWORD", "HOST", "PORT"]) vi.stubEnv(`CLAUDE_MEMORY_PG_${k}`, undefined);
  for (const k of ["STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE"]) vi.stubEnv(k, undefined);
  vi.stubEnv("QDRANT_URL", QDRANT_URL);
  vi.stubEnv("OLLAMA_URL", OLLAMA_URL);
  vi.stubEnv("BPM_AUDIT_KEY", "k".repeat(32));
  vi.spyOn(console, "error").mockImplementation(() => {});
  q = createQdrantStub();
  q.install();
  for (const [k, v] of Object.entries({ ...OLD, ...DONE })) q.col(LOG).set(k, structuredClone(v));
  traces = new Map([[id(801), `where is the ${MARK}`], [id(802), `sha256:${"a".repeat(64)}`]]);
  dir = mkdtempSync(join(tmpdir(), "audit-clean-"));
});
afterEach(() => { q.restore(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const all = () => Object.fromEntries([...q.col(LOG)].map(([k, v]) => [k, structuredClone(v)]));
async function run(argv: string[], change: (deps: any) => any = (d) => d): Promise<{ code: number; out: string; err: string }> {
  vi.resetModules();
  const { runCli } = await import("../src/audit-clean-cli.js");
  const { settleDeps } = await import("../src/index.js");
  const said: string[] = [], wrong: string[] = [];
  const deps = {
    ...settleDeps,
    readableTraces: () => (async function* () { for (const [trace_id, query] of [...traces]) if (!PRINT.test(query)) yield { trace_id, query }; })(),
    replaceTraceQuery: async (t: any, query: string) => traces.get(t.trace_id) === t.query && !!traces.set(t.trace_id, query),
  };
  const code = await runCli(argv, async () => change(deps), (l) => said.push(l), (l) => wrong.push(l));
  return { code, out: said.join("\n"), err: wrong.join("\n") };
}

it("only counts unless it is asked to clean, and shows no text", async () => {
  const before = all();
  const r = await run([]);
  expect(r, r.err).toMatchObject({ code: 0 });
  expect(r.out).toContain("Audit entries read: 7");
  expect(r.out).toContain("Written by an earlier version: 5, of them with text: 3");
  expect(r.out).toContain("  1  dashboard_edit");
  expect(r.out).toContain("Recall records with a readable query: 1");
  expect(r.out).toContain("Nothing was changed.");
  expect(r.out).not.toContain(MARK);
  expect(all()).toEqual(before);
  expect(traces.get(id(801))).toContain(MARK);
});

it("cleans what it has backed up: no text is left, and what the log is used for stays", async () => {
  const backup = join(dir, "old.jsonl"), before = all();
  const r = await run(["--apply", "--backup", backup]);
  expect(r, r.err + r.out).toMatchObject({ code: 0 });
  expect(r.out).toContain("Cleaned: 5 audit entries, 2 recall records");
  expect(JSON.stringify(all()) + JSON.stringify([...traces])).not.toContain(MARK);

  const after = all();
  expect(Object.values(after).map((p) => [p.action, p.timestamp, p.project])).toEqual(Object.values(before).map((p) => [p.action, p.timestamp, p.project]));
  expect(after[id(1)]).toMatchObject({ session_id: "s", sensitivity: "internal", content_free: true, details: { memory_id: A, content_preview: expect.stringMatching(PRINT) } });
  expect(after[id(2)]!.details.changes).toEqual({ content: { from: expect.stringMatching(PRINT), to: expect.stringMatching(PRINT) }, type: { from: "fact", to: "decision" } });
  expect(after[id(1)]!.details.content_preview).toBe(after[id(2)]!.details.changes.content.from); // the same text
  expect(after[id(3)]!.details.reason).toBe("said twice, says Kim"); // typed by a person
  expect(after[id(4)]).toMatchObject({ tool: "memory_organize", source: "n8n_scheduled" });
  expect([after[id(6)], after[id(7)]]).toEqual([before[id(6)], before[id(7)]]);
  // The vectors come from the action's name only.
  expect(q.ollamaBodies.map((b) => String(b.prompt ?? b.input))).toEqual(expect.arrayContaining(["store", "dashboard_edit"]));
  expect(JSON.stringify(q.ollamaBodies)).not.toContain(MARK);

  // The backup has every changed record as it was, and only its owner can read it.
  const lines = readFileSync(backup, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(Object.fromEntries(lines.filter((l) => l.collection === LOG).map((l) => [l.id, l.payload]))).toEqual(OLD);
  expect(lines.filter((l) => l.collection !== LOG)).toEqual([{ collection: "audit.recall_trace", id: id(801), payload: { query: `where is the ${MARK}` } }, { collection: "audit.recall_trace", id: id(802), payload: { query: `sha256:${"a".repeat(64)}` } }]);
  expect(statSync(backup).mode & 0o777).toBe(0o600);

  // A second run finds nothing.
  expect((await run([])).out).toContain("There is nothing to clean.");
});

it("changes nothing without a backup file, with one that exists, or without the key", async () => {
  const before = all(), there = join(dir, "there.jsonl");
  writeFileSync(there, "mine");
  for (const [argv, why] of [[["--apply"], /--backup <file>/], [["--apply", "--backup", there], /cannot be created/], [["--backup", there], /only used with --apply/], [["--aply"], /unknown argument/]] as const) {
    const r = await run([...argv]);
    expect([r.code, r.err]).toEqual([2, expect.stringMatching(why)]);
  }
  vi.stubEnv("BPM_AUDIT_KEY", undefined);
  const r = await run(["--apply", "--backup", join(dir, "new.jsonl")]);
  expect([r.code, r.err]).toEqual([2, expect.stringContaining("BPM_AUDIT_KEY is not set")]);
  expect(existsSync(join(dir, "new.jsonl"))).toBe(false);
  expect(readFileSync(there, "utf8")).toBe("mine");
  expect(all()).toEqual(before);
});

it("changes nothing when the log or the recall records cannot be read whole", async () => {
  const before = all();
  for (const [n, bad] of [{ scrollPoints: async () => { throw new Error("no answer"); } }, { readableTraces: () => (async function* () { throw new Error("no answer"); })() }].entries()) {
    const r = await run(["--apply", "--backup", join(dir, `${n}.jsonl`)], (d) => ({ ...d, ...bad }));
    expect([r.code, r.err]).toEqual([1, "audit-clean: no answer"]);
  }
  expect(all()).toEqual(before);
});

it("leaves alone what somebody changed after the backup, and says so", async () => {
  const r = await run(["--apply", "--backup", join(dir, "b.jsonl")], (d) => ({ ...d, generateEmbedding: async (t: string) => {
    if (t === "store") q.col(LOG).get(id(1))!.details = { memory_id: A, outcome: "changed meanwhile" };
    return d.generateEmbedding(t);
  } }));
  expect(r.code).toBe(1);
  expect(r.out).toContain("Cleaned: 4 audit entries");
  expect(r.out).toContain("so left alone: 1. Run this again.");
  expect(q.col(LOG).get(id(1))!.details).toEqual({ memory_id: A, outcome: "changed meanwhile" });
});

it("a delete works with cleaned entries, and knows the earlier wording that the cleaning took out of them", async () => {
  await run(["--apply", "--backup", join(dir, "c.jsonl")]);
  q.col("claude_memories").set(A, { content: "other words, longer than before", tags: [], created_at: T, project: "p" });
  const r = await callTool("memory_forget", { mode: "delete", memory_ids: [A], confirm: true });
  expect(r.json, r.text).toMatchObject({ success: true });
  expect(r.json.earlier_wording_not_checked).toBeUndefined();
  expect(q.col("earlier_wordings").size).toBe(0);
  expect(q.col("claude_memories").has(A)).toBe(false);
});

it("puts the key over plain digests of texts, which an earlier delete left, and leaves the program's own digests", async () => {
  const hex = (c: string) => c.repeat(64), backup = join(dir, "d.jsonl");
  const old: Record<string, Json> = {
    [id(20)]: { action: "dashboard_edit", timestamp: T, details: { memory_id: A, changes: { content: { from_sha256: hex("1"), to_sha256: hex("2") } }, lines: [`sha256:${hex("1")}`] } },
    [id(21)]: { action: "quarantine_reject", timestamp: T, content_free: true, details: { memory_id: A, reason_sha256: hex("1") } },
    [id(22)]: { action: "polarity_write", timestamp: T, content_free: true, details: { run_id: "r", manifest_sha256: hex("3"), snapshot_sha256: hex("4"), config_sha256: hex("5"), policy: { name: "x", sha256: hex("6") }, version: `sha256:${hex("7")}` } },
  };
  for (const [k, v] of Object.entries(old)) q.col(LOG).set(k, structuredClone(v));
  const counted = await run([]);
  expect(counted.out).toContain("With a plain digest of a text: 2 audit entries, 1 recall records");
  expect(q.col(LOG).get(id(21))).toEqual(old[id(21)]);

  const r = await run(["--apply", "--backup", backup]);
  expect(r, r.err + r.out).toMatchObject({ code: 0 });
  const edit = q.col(LOG).get(id(20))!.details, { reason_sha256 } = q.col(LOG).get(id(21))!.details;
  expect(edit).toEqual({ memory_id: A, changes: { content: { from_sha256: expect.stringMatching(PRINT), to_sha256: expect.stringMatching(PRINT) } }, lines: [expect.stringMatching(PRINT)] });
  expect(new Set([edit.changes.content.from_sha256, edit.lines[0], reason_sha256]).size).toBe(1); // the same text is still the same text
  expect(edit.changes.content.to_sha256).not.toBe(reason_sha256);
  expect(q.col(LOG).get(id(22))).toEqual(old[id(22)]);
  expect(traces.get(id(802))).toMatch(PRINT);
  expect(readFileSync(backup, "utf8")).toContain(hex("1"));
  expect((await run([])).out).toContain("There is nothing to clean.");
});
