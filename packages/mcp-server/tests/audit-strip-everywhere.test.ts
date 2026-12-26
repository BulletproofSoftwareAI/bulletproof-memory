// Round 12 (1.1.14): an erasure strips an erased memory's text from every audit
// entry that holds it, wherever in the entry it sits.
// - F1: the daily contradiction check's CONTRADICTION_CHECK_CYCLE entry
//   (workflows/memory-contradiction-check-daily-100am.json) keeps each
//   contradiction in details.details[], with existing_memory_id and
//   existing_content_preview (memory-enhancements.ts ContradictionDetector.detect).
//   MEMORY_PRUNED names the memory as original_id / cold_id. memory_verify keeps
//   free-text notes; the conflict resolver's CONFLICT_RESOLUTION_CYCLE keeps
//   "<action>: <reason> [<id>]" strings. Each loses the erased memory's text;
//   ids, time and sha256s stay, and the entry is re-embedded from the stripped
//   entry only.
// - F2: tests for the round-8..11 checks the re-verifier's mutants showed
//   unpinned (A20, A21, A24, A25).
// - Gaps: a failed second summarize pass, wait=true on writes, and
//   cascading_delete after memory_forget.
//
// Hermetic: the stateful Qdrant fetch stub (tests/helpers/qdrant-erasure-stub.ts).
// The workflow's Code nodes are run from the published (activeVersion) JSON.
import { createHmac } from "node:crypto";
import { earlierSummary } from "./helpers/earlier-resolver.js";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, createQdrantStub, MEMORY_COLLECTIONS, OLLAMA_URL, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const ENV_KEYS = [
  "QDRANT_URL", "OLLAMA_URL",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD",
  "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT",
  "STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE",
] as const;
const WORKFLOWS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "workflows");

const X = "aaaaaaaa-2222-4ccc-8ddd-eeeeeeeeeeee";
const KEEP = "aaaaaaaa-2222-4ccc-8ddd-999999999999";
const C = "aaaaaaaa-2222-4ccc-8ddd-00000000c001";
const ERASED = "EXAMPLE personal data to erase";
const savedEnv: Record<string, string | undefined> = {};
let q: QdrantStub;

const cid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const AUDIT_KEY = "k".repeat(32);
/** What a delete puts in the log in place of a text. */
const sha = (s: string) => `hmac-sha256:${createHmac("sha256", AUDIT_KEY).update(s).digest("hex")}`;
beforeEach(() => { vi.stubEnv("BPM_AUDIT_KEY", AUDIT_KEY); });
afterEach(() => { vi.unstubAllEnvs(); });
const auditHolding = () => [...q.col("audit_log")].filter(([, p]) => JSON.stringify(p).includes("EXAMPLE")).map(([id]) => id);
const prompts = () => q.ollamaBodies.map((b) => String(b.prompt ?? ""));
const forget = (ids: string[]) => callTool("memory_forget", { mode: "delete", memory_ids: ids, confirm: true });

beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
  q = createQdrantStub();
  q.install();
});
afterEach(() => {
  q.restore();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

/** Run one published n8n Code node: `$json` is the input item, `$(name)` the named nodes' items. */
async function runNode(workflow: string, node: string, $json: Json, items: Record<string, Json[]>): Promise<any> {
  const wf = JSON.parse(readFileSync(join(WORKFLOWS, `${workflow}.json`), "utf8"));
  const code = wf.activeVersion.nodes.find((n: Json) => n.name === node)?.parameters?.jsCode;
  if (typeof code !== "string") throw new Error(`${workflow}: no Code node ${node}`);
  const $ = (name: string) => {
    const list = (items[name] ?? []).map((json) => ({ json }));
    return { all: () => list, first: () => { if (!list.length) throw new Error(`no ${name}`); return list[0]; } };
  };
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  return new AsyncFunction("$json", "$", "$input", code)($json, $, { first: () => ({ json: $json }), all: () => [{ json: $json }] });
}

/** A logAudit that writes the entry the way index.ts logAudit does. */
function auditWriter() {
  let n = 0;
  return async (action: string, details: Json, sensitivity = "internal") => {
    const id = cid(700 + ++n);
    q.col("audit_log").set(id, { action, timestamp: new Date().toISOString(), session_id: "s", project: "p", sensitivity, details });
    return id;
  };
}

describe("R12-F1: every audit entry holding the erased memory's text loses it", () => {
  it("the daily contradiction check's CONTRADICTION_CHECK_CYCLE entry (real writer and workflow nodes)", async () => {
    const { ContradictionDetector } = await import("../src/memory-enhancements.js");
    q.col("claude_memories").set(X, { content: `${ERASED}: the deploy key is correct` });
    // ContradictionDetector.detect (memory-enhancements.ts) with the model down: the keyword fallback.
    const detected = await new ContradictionDetector({ ...q.deps(), ollamaGenerate: async () => null }).detect(
      "The deploy key is not correct",
      [
        { id: X, score: 0.95, payload: { content: `${ERASED}: the deploy key is correct` } },
        { id: KEEP, score: 0.95, payload: { content: "keep text: rotation is weekly" } },
      ],
    );
    expect(detected.contradictions.map((c) => c.existing_memory_id)).toEqual([X, KEEP]);
    // What the contradiction_check tool answers, then the workflow's own nodes.
    const toolText = JSON.stringify({ success: true, has_contradiction: detected.has_contradiction, contradiction_count: detected.contradictions.length, contradictions: detected.contradictions });
    const collected = (await runNode("memory-contradiction-check-daily-100am", "Collect Results", { result: { content: [{ text: toolText }] } }, {})).json;
    const summary = (await runNode("memory-contradiction-check-daily-100am", "Summarize", {}, { "Collect Results": [collected] }))[0].json;
    const point = (await runNode("memory-contradiction-check-daily-100am", "Build Audit", { embedding: [0.1] }, { Summarize: [summary] })).json.point;
    // As the workflow files of earlier versions stored it, with the texts (workflow-audit-without-text.test.ts has the new form).
    delete point.payload.content_free;
    point.payload.details.details = collected.contradictions.slice(0, 10);
    q.col("audit_log").set(point.id, point.payload);
    expect(JSON.stringify(point.payload)).toContain(ERASED);

    q.ollamaBodies.length = 0;
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(r.json.audit_entries_stripped).toBe(1);
    expect(auditHolding()).toEqual([]);
    const entry = q.col("audit_log").get(point.id)!;
    expect(entry).toMatchObject({ action: "CONTRADICTION_CHECK_CYCLE", project: "global", sensitivity: "internal", text_erased_at: expect.any(String) });
    const [mine, other] = entry.details.details;
    expect(mine).toMatchObject({ existing_memory_id: X, existing_content_preview_sha256: sha(`${ERASED}: the deploy key is correct`), similarity: 0.95 });
    expect(mine).not.toHaveProperty("existing_content_preview");
    expect(mine).not.toHaveProperty("explanation");
    expect(other).toMatchObject({ existing_memory_id: KEEP, existing_content_preview: "keep text: rotation is weekly" });
    // Re-embedded from the stripped entry only.
    expect(prompts()).toContain("CONTRADICTION_CHECK_CYCLE global internal");
    expect(prompts().some((t) => t.includes("EXAMPLE"))).toBe(false);
  });

  it("MEMORY_PRUNED (real writer): the entry names the memory as original_id and cold_id", async () => {
    const { PruningEngine } = await import("../src/memory-enhancements.js");
    q.col("claude_memories").set(X, { content: ERASED });
    const pruned = await new PruningEngine({ ...q.deps(), logAudit: auditWriter() }).executePrune(X, "claude_memories", `stale: ${ERASED}`);
    const entryId = pruned.audit_id!;
    expect(q.col("audit_log").get(entryId)?.details).toMatchObject({ original_id: X, cold_id: pruned.cold_id });
    expect(q.col("audit_log").get(entryId)?.details).not.toHaveProperty("content_preview");
    q.col("audit_log").get(entryId)!.details.content_preview = ERASED; // as an earlier version stored it
    q.ollamaBodies.length = 0;
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("memories_cold").has(pruned.cold_id)).toBe(false);
    expect(auditHolding()).toEqual([]);
    expect(q.col("audit_log").get(entryId)?.details).toMatchObject({
      original_id: X, cold_id: pruned.cold_id, original_collection: "claude_memories",
      content_preview_sha256: sha(ERASED), prune_explanation_sha256: sha(`stale: ${ERASED}`), retention_expires: pruned.retention_expires,
    });
    expect(prompts().some((t) => t.includes("EXAMPLE"))).toBe(false);
  });

  it("memory_verify notes (real writer) are free text about the memory", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    const v = await callTool("memory_verify", { memory_id: X, notes: `still true: ${ERASED}` });
    expect(v.isError, v.text).toBeFalsy();
    const [id, entry] = [...q.col("audit_log")].find(([, p]) => p.action === "verify")!;
    expect(entry.details.notes).toMatch(/^hmac-sha256:/);
    // As an earlier version wrote it.
    const { content_free: _new, ...old } = entry;
    q.col("audit_log").set(id, { ...old, details: { ...entry.details, notes: `still true: ${ERASED}` } });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("audit_log").get(id)?.details).toMatchObject({ memory_id: X, notes_sha256: sha(`still true: ${ERASED}`) });
    expect(auditHolding()).toEqual([]);
  });

  it("the conflict resolver's CONFLICT_RESOLUTION_CYCLE strings that quote the id are hashed; others kept", async () => {
    const actions = [
      { action: "tag_conflict", reason: `says ${ERASED}`, memory_id: X, related_id: KEEP },
      { action: "tag_duplicate", reason: "a duplicate of the kept note", memory_id: KEEP, related_id: C },
    ];
    const summary = earlierSummary(actions); // as stored before 3.1.0
    const point = (await runNode("memory-daily-conflict-resolver-130am", "Build Audit Point", { embedding: [0.1] }, { "Summarize Results": [summary] })).json.point;
    q.col("audit_log").set(point.id, point.payload);
    q.col("claude_memories").set(X, { content: ERASED });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    const details = q.col("audit_log").get(point.id)!.details;
    expect(details.details).toEqual([sha(`tag_conflict: says ${ERASED} [${X}]`), `tag_duplicate: a duplicate of the kept note [${KEEP}]`]);
    expect(details).toMatchObject({ status: "resolved", conflicts_found: 1, duplicates_found: 1 });
    expect(auditHolding()).toEqual([]);
  });

  it("an entry that names the id only deep inside a list keeps its other text, and is stripped once", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("audit_log").set(cid(1), { action: "batch", details: { note: "a batch", items: [{ group: [{ source_ids: [X], text: ERASED }] }, { memory_id: KEEP, text: "keep" }] } });
    const r = await forget([X]);
    expect(r.json.audit_entries_stripped).toBe(1);
    expect(q.col("audit_log").get(cid(1))?.details).toEqual({
      note: "a batch", items: [{ group: [{ source_ids: [X], text_sha256: sha(ERASED) }] }, { memory_id: KEEP, text: "keep" }],
    });
    q.col("claude_memories").set(X, { content: "again" });
    expect((await forget([X])).json.audit_entries_stripped).toBe(0);
  });
});

describe("R12-F2: the erasure checks the round-8 mutants left unpinned", () => {
  it("A20: a stripped entry is re-embedded without the erased preview", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("audit_log").set(cid(2), { action: "store", project: "p", sensitivity: "internal", details: { memory_id: X, content_preview: ERASED } });
    q.ollamaBodies.length = 0;
    const r = await forget([X]);
    expect(r.json.audit_entries_stripped).toBe(1);
    // The forget's own audit entries are embedded too; the stripped entry from its action, project and sensitivity only.
    expect(prompts().filter((t) => t.startsWith("store"))).toEqual(["store p internal"]);
    expect(prompts().some((t) => t.includes("EXAMPLE"))).toBe(false);
  });

  it("A24: cascading_delete is not GDPR-compliant when an audit entry cannot be stripped", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("audit_log").set(cid(3), { action: "store", details: { memory_id: X, content_preview: ERASED } });
    q.embedDown = true;
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const res = await new DataSovereignty(q.deps()).cascadingDelete(X, "eu");
    expect(res.gdpr_compliant).toBe(false);
    expect(res.errors).toEqual([expect.objectContaining({ collection: "audit_log", id: cid(3) })]);
  });

  it("A25: memory_summarize that cannot re-read its sources does not keep the summary", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("claude_memories").set(KEEP, { content: "keep" });
    q.onWrite = (c) => { if (c === "claude_memories") q.failingReads.add("claude_memories"); };
    const s = await callTool("memory_summarize", { memory_ids: [X, KEEP], tier: "long_term" });
    expect(s.isError, s.text).toBe(true);
    expect([...q.col("claude_memories").keys()].sort()).toEqual([KEEP, X].sort());
  });
});

describe("R12 gaps", () => {
  it("a failed second summarize pass leaves no summary holding the erased text", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("claude_memories").set(KEEP, { content: "keep" });
    let first = true;
    q.onWrite = (c) => {
      if (c !== "claude_memories" || !first) return;
      first = false;
      q.col("claude_memories").delete(X); // erased while the summary was written
      q.failingWrites.add("claude_memories"); // and the rewrite fails
    };
    const s = await callTool("memory_summarize", { memory_ids: [X, KEEP], tier: "long_term" });
    expect(s.isError, s.text).toBe(true);
    expect(MEMORY_COLLECTIONS.flatMap((c) => [...q.col(c).values()]).some((p) => JSON.stringify(p).includes("EXAMPLE"))).toBe(false);
    expect([...q.col("claude_memories").keys()]).toEqual([KEEP]);
  });

  it("every point write and delete an erasure sends asks Qdrant to wait until it is applied", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("memories_warm").set(cid(4), { content: ERASED, original_id: X });
    q.col("claude_memories").set(cid(5), { content: `[SUMMARIZED from 2 memories]\n\n[1] ${ERASED}\n\n---\n\n[2] keep`, is_summary: true, summarized_from: [X, KEEP] });
    q.col("audit_log").set(cid(6), { action: "store", details: { memory_id: X, content_preview: ERASED } });
    q.urls.length = 0;
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    const writes = q.urls.filter((u) => /^PUT \/collections\/[^/]+\/points|\/points\/(delete|payload)/.test(u));
    expect(writes.length).toBeGreaterThanOrEqual(4);
    expect(writes.filter((u) => !u.includes("wait=true"))).toEqual([]);
  });

  it("cascading_delete after memory_forget still erases what was derived from the memory", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("claude_memories").set(C, { content: "derived from x" });
    q.col("memory_links").set(cid(7), { source_id: C, target_id: X, edge_type: "derived_from" });
    expect((await forget([X])).json?.success).toBe(true);
    expect(q.col("claude_memories").has(C)).toBe(true);
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const res = await new DataSovereignty(q.deps()).cascadingDelete(X, "eu");
    expect(res.flagged_descendants).toEqual([C]);
    expect(q.col("claude_memories").has(C)).toBe(false);
    expect(res.gdpr_compliant).toBe(true);
  });

  it("cascading_delete of an id with nothing left and nothing derived from it is still 'not found'", async () => {
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    await expect(new DataSovereignty(q.deps()).cascadingDelete(X, "eu")).rejects.toThrow(/not found/);
  });
});
