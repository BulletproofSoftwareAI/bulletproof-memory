// Round 13 (1.1.15): an erasure strips an erased memory's text from the audit log
// by content as well as by id ("strip text, keep records").
// - F1: the daily contradiction check (published workflow nodes, the real
//   ContradictionDetector.detect and the real exported logAudit) writes the
//   erased text into entries that never name its id: contradiction_check's
//   content_preview of the joined batch, and the detector's entity in the other
//   memory's CONTRADICTION_CHECK_CYCLE element. The weekly organize workflow's
//   "Build Audit Point" keeps a top-level cluster_summary. memory_store's entry
//   keeps the tags. Each loses the text; the erasure reports what it stripped,
//   and is not a success while an entry still holds the text.
// - F2: tests for the walker mutants the round-9 re-verify showed unpinned:
//   string lists under a naming object (N4), an integer id as a JSON number (N5),
//   an entry stripped once and named again by a later erasure (N6), an audit log
//   longer than one page (N7), the top-level text of a stripped entry (N14),
//   plural *_ids keys (N1) and an upper-case quoted id (N3).
//
// Hermetic: the stateful Qdrant fetch stub (tests/helpers/qdrant-erasure-stub.ts).
// The workflows' Code nodes are run from the published (activeVersion) JSON.
import { createHash, createHmac } from "node:crypto";
import { earlierTag } from "./helpers/earlier-resolver.js";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const ENV_KEYS = [
  "QDRANT_URL", "OLLAMA_URL", "OLLAMA_HOST",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD",
  "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT",
  "STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE",
] as const;
const WORKFLOWS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "workflows");

const X = "cccccccc-3333-4ccc-8ddd-eeeeeeeeeeee";
const KEEP = "cccccccc-3333-4ccc-8ddd-999999999999";
const Y = "cccccccc-3333-4ccc-8ddd-777777777777";
const ERASED = "EXAMPLE private phrase: the deploy key is not correct";
const savedEnv: Record<string, string | undefined> = {};
let q: QdrantStub;

const cid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const AUDIT_KEY = "k".repeat(32);
/** What a delete puts in the log in place of a text. */
const sha = (s: string) => `hmac-sha256:${createHmac("sha256", AUDIT_KEY).update(s).digest("hex")}`;
beforeEach(() => { vi.stubEnv("BPM_AUDIT_KEY", AUDIT_KEY); });
/** What it puts in place of a note of another memory. */
const plain = (s: string) => createHash("sha256").update(s).digest("hex");
const auditHolding = (needle = "EXAMPLE") => [...q.col("audit_log")].filter(([, p]) => JSON.stringify(p).includes(needle)).map(([id]) => id);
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
async function runNode(workflow: string, node: string, $json: Json, items: Record<string, Json[]>, input?: Json): Promise<any> {
  const wf = JSON.parse(readFileSync(join(WORKFLOWS, `${workflow}.json`), "utf8"));
  const code = wf.activeVersion.nodes.find((n: Json) => n.name === node)?.parameters?.jsCode;
  if (typeof code !== "string") throw new Error(`${workflow}: no Code node ${node}`);
  const $ = (name: string) => {
    const list = (items[name] ?? []).map((json) => ({ json }));
    return { all: () => list, first: () => { if (!list.length) throw new Error(`no ${name}`); return list[0]; } };
  };
  const inp = input ?? $json;
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  return new AsyncFunction("$json", "$", "$input", code)($json, $, { first: () => ({ json: inp }), all: () => [{ json: inp }] });
}

/** The published workflow's "Check Contradictions" request body: the batch's contents joined. */
function contradictionRequestContent(): string {
  const wf = JSON.parse(readFileSync(join(WORKFLOWS, "memory-contradiction-check-daily-100am.json"), "utf8"));
  const node = wf.activeVersion.nodes.find((n: Json) => n.name === "Check Contradictions");
  expect(JSON.stringify(node.parameters)).toContain("batch.map(b=>b.content).join(' | ')");
  return " | ";
}

describe("R13-F1: audit entries that hold an erased memory's text lose it, named or not", () => {
  it("RV9-1: the daily contradiction check end to end (published nodes, real detect, real logAudit)", async () => {
    const KEEP_TEXT = "keep note: rotation is weekly";
    q.col("claude_memories").set(X, { content: ERASED, type: "fact" });
    q.col("claude_memories").set(KEEP, { content: KEEP_TEXT, type: "fact" });
    q.searchHits.claude_memories = [X, KEEP];
    // Scroll Memories -> Build Batches -> Check Contradictions (published nodes).
    const scroll = { result: { points: [{ id: X, payload: q.col("claude_memories").get(X) }, { id: KEEP, payload: q.col("claude_memories").get(KEEP) }] } };
    const batch = (await runNode("memory-contradiction-check-daily-100am", "Build Batches", scroll, {}))[0].json.batch;
    const content = batch.map((b: Json) => b.content).join(contradictionRequestContent());
    // The contradiction_check tool (index.ts) runs detect, then logAudit with these arguments;
    // its detector is built in main(), so the same two steps run here with the real code.
    const { ContradictionDetector } = await import("../src/memory-enhancements.js");
    const idx = await import("../src/index.js");
    const existing = (await q.deps().searchPoints("claude_memories")) as any[];
    const result = await new ContradictionDetector({ ...q.deps(), ollamaGenerate: async () => null }).detect(content, existing);
    await idx.logAudit("contradiction_check", {
      content_preview: content.slice(0, 80),
      contradictions_found: result.contradictions.length,
      has_contradiction: result.has_contradiction,
    });
    const toolText = JSON.stringify({ success: true, has_contradiction: result.has_contradiction, contradiction_count: result.contradictions.length, contradictions: result.contradictions }, null, 2);
    const collected = (await runNode("memory-contradiction-check-daily-100am", "Collect Results", { result: { content: [{ text: toolText }] } }, {})).json;
    const summary = (await runNode("memory-contradiction-check-daily-100am", "Summarize", {}, { "Collect Results": [collected] }))[0].json;
    const point = (await runNode("memory-contradiction-check-daily-100am", "Build Audit", { embedding: [0.1] }, { Summarize: [summary] })).json.point;
    // As the workflow files of earlier versions stored it, with the texts (workflow-audit-without-text.test.ts has the new form).
    delete point.payload.content_free;
    point.payload.details.details = collected.contradictions.slice(0, 10);
    q.col("audit_log").set(point.id, point.payload);
    const check = [...q.col("audit_log")].find(([, p]) => p.action === "contradiction_check")!;
    // The server's own entry never had the words; the workflow's entry below did in earlier versions.
    expect(JSON.stringify(check[1])).not.toContain("EXAMPLE private phrase");
    // As an earlier version wrote the first of them.
    const { content_free: _new, ...old } = check[1];
    q.col("audit_log").set(check[0], { ...old, details: { ...check[1].details, content_preview: content.slice(0, 80) } });
    const keepEl = point.payload.details.details.find((d: Json) => d.existing_memory_id === KEEP);
    expect(keepEl.entity).toBe("EXAMPLE private phrase: the deploy");

    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(r.json.audit_entries_stripped).toBeGreaterThanOrEqual(2);
    expect(auditHolding()).toEqual([]);
    // The contradiction_check entry names no id: its preview is hashed, the counts stay.
    expect(q.col("audit_log").get(check[0])!.details).toMatchObject({
      content_preview_sha256: sha(content.slice(0, 80)), contradictions_found: result.contradictions.length, has_contradiction: result.has_contradiction,
    });
    // KEEP's element keeps KEEP's own preview; the entity built from X's text is hashed.
    const after = q.col("audit_log").get(point.id)!.details.details.find((d: Json) => d.existing_memory_id === KEEP);
    expect(after).toMatchObject({ existing_memory_id: KEEP, existing_content_preview: KEEP_TEXT, entity_sha256: sha("EXAMPLE private phrase: the deploy") });
    expect(after).not.toHaveProperty("entity");
  });

  it("N14: the organize workflow's Build Audit Point keeps a top-level cluster_summary; it is hashed and stays hashed", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("claude_memories").set(KEEP, { content: "keep: second cluster member" });
    q.col("claude_memories").set(Y, { content: "keep: third cluster member" });
    q.searchHits.claude_memories = [X, KEEP, Y];
    q.searchScore = 0.95;
    const cluster = await callTool("memory_organize", { operation: "cluster", query: "all recent memories" });
    expect(cluster.json?.cluster?.members?.length, cluster.text).toBe(3);
    const prune = { content: [{ type: "text", text: JSON.stringify({ success: true, pruned: 0 }) }] };
    const combined = (await runNode("memory-memory-organize-clusters-weekly-sun-230am", "Combine Results", prune,
      { "Call Organize Cluster": [{ content: [{ type: "text", text: cluster.text }] }] }))[0].json;
    const point = (await runNode("memory-memory-organize-clusters-weekly-sun-230am", "Build Audit Point", { embedding: [0.1] }, { "Combine Results": [combined] })).json.point;
    // As the workflow files of earlier versions stored it, with the start of the answer.
    delete point.payload.content_free;
    combined.cluster_summary = JSON.stringify([{ type: "text", text: cluster.text }]).substring(0, 300);
    combined.prune_summary = JSON.stringify(prune.content);
    Object.assign(point.payload, { cluster_summary: combined.cluster_summary, prune_summary: combined.prune_summary });
    q.col("audit_log").set(point.id, point.payload);
    expect(point.payload.cluster_summary).toContain("EXAMPLE");

    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    const entry = q.col("audit_log").get(point.id)!;
    expect(entry).toMatchObject({
      action: "MEMORY_ORGANIZE", tool: "memory_organize", source: "n8n_scheduled", timestamp: point.payload.timestamp,
      cluster_summary_sha256: sha(point.payload.cluster_summary), prune_summary: point.payload.prune_summary,
      text_erased_at: expect.any(String),
    });
    expect(entry).not.toHaveProperty("cluster_summary");
    expect(auditHolding()).toEqual([]);
  });

  it("N4: memory_store's entry keeps the tags; they are hashed with the preview", async () => {
    const s = await callTool("memory_store", { content: ERASED, type: "fact", tags: ["EXAMPLE-tag-alpha", "proj-x"] });
    const id = s.json?.id;
    expect(id, s.text).toBeTruthy();
    const store = [...q.col("audit_log")].find(([, p]) => p.action === "store")!;
    expect(store[1].details.tags).toEqual([expect.stringMatching(/^hmac-sha256:/), expect.stringMatching(/^hmac-sha256:/)]);
    // As an earlier version wrote it.
    const { content_free: _new, ...old } = store[1];
    q.col("audit_log").set(store[0], { ...old, details: { ...store[1].details, content_preview: ERASED, tags: ["EXAMPLE-tag-alpha", "proj-x"] } });
    const r = await forget([id]);
    expect(r.json?.success, r.text).toBe(true);
    const details = q.col("audit_log").get(store[0])!.details;
    expect(details).toMatchObject({ memory_id: id, tags_sha256: sha(JSON.stringify(["EXAMPLE-tag-alpha", "proj-x"])) });
    expect(details).not.toHaveProperty("tags");
    expect(auditHolding()).toEqual([]);
  });

  it("tag rule: in an entry that names the id, a string equal to one of its tags is hashed; elsewhere it is kept", async () => {
    q.col("claude_memories").set(X, { content: "a memory about builds", tags: ["Proj-Zeta"] });
    q.col("audit_log").set(cid(1), { action: "tagger", details: { memory_id: X }, extra: { topic: "proj-zeta", other: "kept text" } });
    q.col("audit_log").set(cid(2), { action: "tagger", details: { memory_id: KEEP }, extra: { topic: "proj-zeta" } });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("audit_log").get(cid(1))!.extra).toEqual({ topic_sha256: sha("proj-zeta"), other: "kept text" });
    expect(q.col("audit_log").get(cid(2))!.extra).toEqual({ topic: "proj-zeta" });
  });

  it("content rules: a prefix inside longer text, a truncated preview, a joined batch part, any case and spacing", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    const entries: Record<number, Json> = {
      3: { action: "recall", details: { query: "what is the example  PRIVATE\tphrase: the deploy key" } },
      4: { action: "recall", details: { results: [{ preview: "…phrase: the deploy key is not" }] } },
      5: { action: "batch", details: { content_preview: "keep note: other | the deploy key is not correct" } },
      6: { action: "recall", details: { query: "the deploy key", note: "keep note: other" } },
    };
    for (const [n, p] of Object.entries(entries)) q.col("audit_log").set(cid(Number(n)), p);
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(r.json.audit_entries_stripped).toBe(4);
    expect(q.col("audit_log").get(cid(3))!.details).toEqual({ query_sha256: sha(entries[3].details.query) });
    expect(q.col("audit_log").get(cid(4))!.details).toEqual({ results: [{ preview_sha256: sha("…phrase: the deploy key is not") }] });
    expect(q.col("audit_log").get(cid(5))!.details).toEqual({ content_preview_sha256: sha(entries[5].details.content_preview) });
    // "the deploy key" is 14 characters inside the content (rule b), "keep note: other" is not.
    expect(q.col("audit_log").get(cid(6))!.details).toEqual({ query_sha256: sha("the deploy key"), note: "keep note: other" });
  });

  it("a short content matches as whole words only; the detector's first-5-words entity of a short-worded memory matches", async () => {
    q.col("claude_memories").set(X, { content: "Ok" });
    q.col("claude_memories").set(Y, { content: "I a b c d then more words follow here" });
    q.col("audit_log").set(cid(7), { action: "recall", details: { a: "token count", b: "is it ok?" } });
    q.col("audit_log").set(cid(8), { action: "CONTRADICTION_CHECK_CYCLE", details: { details: [{ existing_memory_id: KEEP, entity: "I a b c d" }] } });
    const r = await forget([X, Y]);
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("audit_log").get(cid(7))!.details).toEqual({ a: "token count", b_sha256: sha("is it ok?") });
    expect(q.col("audit_log").get(cid(8))!.details.details[0]).toEqual({ existing_memory_id: KEEP, entity_sha256: sha("I a b c d") });
  });

  it("metadata is never content-matched: a project equal to the erased content stays", async () => {
    q.col("claude_memories").set(X, { content: "bulletproof" });
    q.col("audit_log").set(cid(9), { action: "recall", project: "bulletproof", details: { project: "bulletproof", query: "bulletproof" } });
    await forget([X]);
    expect(q.col("audit_log").get(cid(9))).toMatchObject({ project: "bulletproof", details: { project: "bulletproof", query_sha256: sha("bulletproof") } });
  });

  it("the erasure is not a success while an audit entry still holds the text (a rewrite that did not stick)", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("audit_log").set(cid(10), { action: "recall", details: { query: ERASED } });
    q.stickyWrites.add("audit_log");
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(false);
    expect(r.json.errors).toEqual(expect.arrayContaining([expect.objectContaining({ collection: "audit_log", id: cid(10), error: expect.stringMatching(/still holds the erased text/) })]));
    expect(r.json.message).toMatch(/incomplete/);
  });

  it("cascading_delete strips by content too", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("audit_log").set(cid(11), { action: "recall", details: { query: ERASED } });
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const res = await new DataSovereignty(q.deps()).cascadingDelete(X, "eu");
    expect(res.gdpr_compliant, JSON.stringify(res.errors)).toBe(true);
    expect(res.audit_entries_stripped).toBe(1);
    expect(auditHolding()).toEqual([]);
  });
});

describe("R13-F2: the walker mutants the round-9 re-verify showed unpinned", () => {
  // The text in these entries is attributable by id only: it does not match the erased content.
  const BODY = "integer memory body text";
  const NOTE = "EXAMPLE note written about it";

  it("N5: an integer id written as a JSON number names the memory", async () => {
    q.col("claude_memories").set("4242", { content: BODY });
    q.col("audit_log").set(cid(20), { action: "CONTRADICTION_CHECK_CYCLE", details: { details: [{ existing_memory_id: 4242, explanation: NOTE }] } });
    const r = await forget(["4242"]);
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("audit_log").get(cid(20))!.details.details[0]).toEqual({ existing_memory_id: 4242, explanation_sha256: sha(NOTE) });
  });

  it("N6: an entry stripped for one erasure loses a second memory's text when that one is erased later", async () => {
    q.col("claude_memories").set(X, { content: BODY });
    q.col("claude_memories").set(KEEP, { content: "second memory body" });
    q.col("audit_log").set(cid(21), { action: "pair", details: { a: { memory_id: X, notes: NOTE }, b: { memory_id: KEEP, notes: "EXAMPLE second note" } } });
    await forget([X]);
    expect(q.col("audit_log").get(cid(21))!.details.b).toEqual({ memory_id: KEEP, notes: "EXAMPLE second note" });
    expect(q.col("audit_log").get(cid(21))!.text_erased_at).toEqual(expect.any(String));
    const r = await forget([KEEP]);
    expect(r.json?.success, r.text).toBe(true);
    expect(r.json.audit_entries_stripped).toBe(1);
    expect(q.col("audit_log").get(cid(21))!.details.b).toEqual({ memory_id: KEEP, notes_sha256: sha("EXAMPLE second note") });
    expect(auditHolding()).toEqual([]);
  });

  it("N7: an audit log longer than one page (600 entries, the one to strip last)", async () => {
    q.col("claude_memories").set(X, { content: BODY });
    for (let i = 0; i < 600; i++) q.col("audit_log").set(cid(1000 + i), { action: "recall", details: { query: `q${i}` } });
    q.col("audit_log").set("ffffffff-0000-4000-8000-000000000001", { action: "verify", details: { memory_id: X, notes: NOTE } });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(r.json.audit_entries_stripped).toBe(1);
    expect(auditHolding()).toEqual([]);
  });

  it("N1: a plural *_ids key names the memory", async () => {
    q.col("claude_memories").set(X, { content: BODY });
    q.col("audit_log").set(cid(22), { action: "merge", details: { related_ids: [KEEP, X], notes: NOTE } });
    await forget([X]);
    expect(q.col("audit_log").get(cid(22))!.details).toEqual({ related_ids: [KEEP, X], notes_sha256: sha(NOTE) });
  });

  it("N3: free text quoting the id in upper case is hashed", async () => {
    q.col("claude_memories").set(X, { content: BODY });
    const line = `EXAMPLE moved {${X.toUpperCase()}} to the archive`;
    q.col("audit_log").set(cid(23), { action: "log", details: { lines: [line] } });
    await forget([X]);
    expect(q.col("audit_log").get(cid(23))!.details).toEqual({ lines: [sha(line)] });
  });
});

describe("R13 gaps", () => {
  /** What the resolver stored before 3.1.0 for one parsed action. */
  function tagMemoryBody(action: Json): Json {
    return earlierTag(action);
  }

  it("a surviving memory's conflict_reason that quotes the erased text is hashed; the memory and its other fields stay", async () => {
    q.col("claude_memories").set(X, { content: ERASED });
    q.col("claude_memories").set(KEEP, { content: "keep: the deploy key is correct" });
    q.col("claude_memories").set(Y, { content: "keep: another" });
    const tag = tagMemoryBody({ action: "tag_conflict", reason: `contradicts "${ERASED}"`, memory_id: KEEP, related_id: X, confidence: "high" });
    const other = tagMemoryBody({ action: "tag_duplicate", reason: "same wording as the other note", memory_id: Y, related_id: X, confidence: "high" });
    for (const b of [tag, other]) q.col("claude_memories").set(b.points[0], { ...q.col("claude_memories").get(b.points[0]), ...b.payload });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(r.json.conflict_reasons_stripped).toBe(1);
    expect(q.col("claude_memories").get(KEEP)).toMatchObject({
      content: "keep: the deploy key is correct", conflict_status: "tag_conflict", conflict_related_id: X,
      conflict_reason: `sha256:${plain(`contradicts "${ERASED}"`)}`,
    });
    // A reason that neither quotes the id nor holds the text is kept (documented).
    expect(q.col("claude_memories").get(Y)).toMatchObject({ conflict_reason: "same wording as the other note" });
    // The payload rewrite waits until Qdrant has applied it (updatePayload, wait=true).
    const payloadWrites = q.urls.filter((u) => u.startsWith("POST /collections/claude_memories/points/payload"));
    expect(payloadWrites.length).toBe(1);
    expect(payloadWrites.filter((u) => !u.includes("wait=true"))).toEqual([]);
  });

  it("stigmergy writes, payload updates and deletes ask Qdrant to wait", async () => {
    process.env.OLLAMA_HOST = OLLAMA_URL;
    vi.resetModules();
    const st = await import("../src/stigmergy-tools.js");
    await st.stigmergyDeposit({ trace_type: "success", content: "a trace", ttl_hours: 1 } as any);
    q.col("pheromone_trails").set(cid(60), { content: "strong", strength: 1 });
    q.col("pheromone_trails").set(cid(61), { content: "weak", strength: 0.11 });
    const d = await st.stigmergyDecay({ decay_rate: 0.5 });
    expect(d).toEqual({ traces_decayed: 2, traces_removed: 1 });
    const writes = q.urls.filter((u) => /^(PUT \/collections\/pheromone_trails\/points|POST \/collections\/pheromone_trails\/points\/(payload|delete))/.test(u));
    expect(writes.length).toBe(4);
    expect(writes.filter((u) => !u.includes("wait=true"))).toEqual([]);
  });
});
