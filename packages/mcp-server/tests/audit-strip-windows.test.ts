// Round 14 (1.1.16): what the round-10 re-verify found still holding erased text,
// and the honesty of every erasure step.
// - Honesty: an error from any step (the pre-edit scan, either audit pass, the
//   read-back, the conflict-reason strip, the recall-trace sink, the scan cap)
//   is returned and the erasure is not a success.
// - The window rule: an audit string, at any depth and in a list too, that holds
//   any 12-character window of an erased text is hashed (a passage quoted from
//   the middle, the detector's quote-stripped entity, NFD text, a 1 MB string).
// - The erased texts: every text field a writer stores (an episode's task, a
//   procedure's name / steps / notes, a trajectory's task_description / trace /
//   outcome) and the pre-edit texts a dashboard edit entry keeps.
// - audit.recall_trace: matching queries are hashed; an unreachable sink is an error.
//
// Hermetic: the stateful Qdrant fetch stub (tests/helpers/qdrant-erasure-stub.ts)
// and a fake pg Pool. The workflows' Code nodes run from the published JSON.
import { createHash, createHmac } from "node:crypto";
import { earlierSummary, earlierTag } from "./helpers/earlier-resolver.js";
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

const X = "eeeeeeee-5555-4ddd-8eee-eeeeeeeeeeee";
const A = "eeeeeeee-5555-4ddd-8eee-aaaaaaaaaaaa";
const OTHER = "eeeeeeee-5555-4ddd-8eee-bbbbbbbbbbbb";
const XT = "EXAMPLE note from the call: the vault passphrase is orange-kettle-41 until Friday";
const savedEnv: Record<string, string | undefined> = {};
let q: QdrantStub;

const cid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const AUDIT_KEY = "k".repeat(32);
/** What a delete puts in the log in place of a text. */
const sha = (s: string) => `hmac-sha256:${createHmac("sha256", AUDIT_KEY).update(s).digest("hex")}`;
beforeEach(() => { vi.stubEnv("BPM_AUDIT_KEY", AUDIT_KEY); });
afterEach(() => { vi.unstubAllEnvs(); });
/** What it puts in place of a note of another memory. */
const plain = (s: string) => createHash("sha256").update(s).digest("hex");
const holding = (needle: string, col = "audit_log") =>
  [...q.col(col)].filter(([, p]) => JSON.stringify(p).toLowerCase().includes(needle.toLowerCase())).map(([id]) => id);
const forget = (ids: string[]) => callTool("memory_forget", { mode: "delete", memory_ids: ids, confirm: true });
const auditScrolls = () => q.calls.filter((c) => c === "POST /collections/audit_log/points/scroll").length;

beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
  q = createQdrantStub();
  q.install();
});
afterEach(async () => {
  q.restore();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  const rt = await import("../src/recall-trace.js");
  rt.setPoolForTests(null);
  (await import("../src/postgres-cold.js")).setPoolForTests(null);
  const er = await import("../src/erasure.js");
  (er as { _setMaxScanPagesForTests?: () => void })._setMaxScanPagesForTests?.();
});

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

/** What the resolver stored before 3.1.0 for a model's answer, put into an audit entry by its Build Audit Point. */
async function conflictResolver(modelActions: Json[]) {
  const wfn = "memory-daily-conflict-resolver-130am";
  for (const a of modelActions) {
    const b = earlierTag(a);
    for (const pid of b.points) q.col("claude_memories").set(pid, { ...q.col("claude_memories").get(pid), ...b.payload });
  }
  const summary = earlierSummary(modelActions);
  const point = (await runNode(wfn, "Build Audit Point", { embedding: [0.1] }, { "Summarize Results": [summary] })).json.point;
  q.col("audit_log").set(point.id, point.payload);
  return point;
}

/** A pg Pool fake holding audit.recall_trace rows (trace_id -> query). */
function fakeTracePool(rows: Map<string, string>, opts: { failOn?: RegExp; missingTable?: boolean } = {}) {
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      if (opts.missingTable) throw Object.assign(new Error('relation "audit.recall_trace" does not exist'), { code: "42P01" });
      if (opts.failOn?.test(sql)) throw new Error("canceling statement due to statement timeout");
      if (/^SELECT trace_id::text/.test(sql.trim())) {
        const after = params[0] as string | null;
        const limit = Number(/LIMIT (\d+)/.exec(sql)![1]);
        const keys = [...rows.keys()].sort().filter((k) => after === null || k > after).slice(0, limit);
        return { rows: keys.map((k) => ({ trace_id: k, query: rows.get(k)! })) };
      }
      if (/^UPDATE audit\.recall_trace SET query/.test(sql.trim())) { rows.set(params[0] as string, params[1] as string); return { rows: [] }; }
      throw new Error(`unexpected SQL ${sql}`);
    },
    release: () => {},
  };
  return { connect: async () => client } as any;
}

describe("R14 honesty: no erasure answers success unless every step read and wrote everything", () => {
  const setup = () => {
    q.col("claude_memories").set(X, { content: XT });
    q.col("audit_log").set(cid(1), { action: "recall", details: { query: "an unrelated question" } });
  };

  it("T28: the audit strip pass cannot read the log", async () => {
    setup();
    q.failScroll = (c) => c === "audit_log" && auditScrolls() === 2; // 1: pre-edit scan, 2: strip pass
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(false);
    expect(r.json.errors).toEqual(expect.arrayContaining([expect.objectContaining({ collection: "audit_log", id: "*" })]));
  });

  it("T27: the read-back cannot read the log", async () => {
    setup();
    q.failScroll = (c) => c === "audit_log" && auditScrolls() === 3;
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(false);
    expect(r.json.errors).toEqual(expect.arrayContaining([expect.objectContaining({ collection: "audit_log", id: "*" })]));
  });

  it("the pre-edit scan cannot read the log", async () => {
    setup();
    q.failScroll = (c) => c === "audit_log" && auditScrolls() === 1;
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(false);
    expect(r.json.errors).toEqual(expect.arrayContaining([expect.objectContaining({ collection: "audit_log", id: "*" })]));
  });

  it("H2: cascading_delete's pre-edit scan cannot read the log", async () => {
    setup();
    q.failScroll = (c) => c === "audit_log" && auditScrolls() === 1;
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const res = await new DataSovereignty(q.deps()).cascadingDelete(X, "eu");
    expect(res.gdpr_compliant).toBe(false);
    expect(res.errors).toEqual(expect.arrayContaining([expect.objectContaining({ collection: "audit_log", id: "*", memory_id: X })]));
  });

  it("T20: memory_forget's conflict-reason scan fails", async () => {
    setup();
    q.failScroll = (c, body) => c === "claude_memories" && JSON.stringify(body?.filter ?? null).includes("conflict_reason");
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(false);
    expect(r.json.errors).toEqual(expect.arrayContaining([expect.objectContaining({ id: "*", error: expect.stringMatching(/500|error/i) })]));
  });

  it("T21: cascading_delete's conflict-reason scan fails", async () => {
    setup();
    q.failScroll = (c, body) => c === "claude_memories" && JSON.stringify(body?.filter ?? null).includes("conflict_reason");
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const res = await new DataSovereignty(q.deps()).cascadingDelete(X, "eu");
    expect(res.gdpr_compliant).toBe(false);
    expect(res.errors).toEqual(expect.arrayContaining([expect.objectContaining({ collection: "claude_memories", id: "*" })]));
  });

  it("the scan cap reached with pages left is an error, not a silent end", async () => {
    const er = await import("../src/erasure.js");
    for (let i = 0; i < 300; i++) q.col("audit_log").set(cid(100 + i), { action: "recall", details: { query: `q${i}` } });
    er._setMaxScanPagesForTests(1);
    const res = await er.stripAuditText(new Set([X]), q.deps(), "audit_log", [{ id: X, content: XT }]);
    expect(res.errors).toEqual([expect.objectContaining({ id: "*", error: expect.stringMatching(/more than 1 pages of audit_log/) })]);
  });

  it("an unreachable recall-trace sink makes memory_forget incomplete", async () => {
    setup();
    Object.assign(process.env, {
      CLAUDE_MEMORY_PG_USER: "u", CLAUDE_MEMORY_PG_DB: "d", CLAUDE_MEMORY_PG_PASSWORD: "p",
      CLAUDE_MEMORY_PG_HOST: "127.0.0.1", CLAUDE_MEMORY_PG_PORT: "1",
    });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(false);
    expect(r.json.errors).toEqual(expect.arrayContaining([expect.objectContaining({ collection: "audit.recall_trace", error: expect.stringMatching(/^audit\.recall_trace: /) })]));
  });

  it("cascading_delete reports a recall-trace sink error", async () => {
    setup();
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const res = await new DataSovereignty({ ...q.deps(), stripRecallTrace: async () => ({ configured: true, stripped: 0, error: "audit.recall_trace: down" }) }).cascadingDelete(X, "eu");
    expect(res.gdpr_compliant).toBe(false);
    expect(res.errors).toEqual(expect.arrayContaining([expect.objectContaining({ collection: "audit.recall_trace", error: "audit.recall_trace: down" })]));
  });
});

describe("R14 audit.recall_trace (the default-on Postgres sink)", () => {
  it("hashes every matching query, page by page; other rows and unconfigured sinks are left", async () => {
    const rt = await import("../src/recall-trace.js");
    const er = await import("../src/erasure.js");
    const match = er.erasedTextMatcher(new Set([X]), [{ id: X, content: XT }]);
    expect(await rt.stripRecallTraceQueries(match, sha)).toEqual({ configured: false, stripped: 0 });
    const rows = new Map<string, string>();
    for (let i = 0; i < 1200; i++) rows.set(cid(5000 + i), `unrelated query ${i}`);
    rows.set(cid(4000), "what is the vault passphrase is orange-kettle-41?");
    rows.set(cid(7000), `about ${X.toUpperCase()}`);
    rt.setPoolForTests(fakeTracePool(rows));
    expect(await rt.stripRecallTraceQueries(match, sha)).toEqual({ configured: true, stripped: 2 });
    expect(rows.get(cid(4000))).toBe(sha("what is the vault passphrase is orange-kettle-41?"));
    expect(rows.get(cid(7000))).toBe(sha(`about ${X.toUpperCase()}`));
    expect(rows.get(cid(5000))).toBe("unrelated query 0");
    rt.setPoolForTests(fakeTracePool(rows, { failOn: /^SELECT/ }));
    expect(await rt.stripRecallTraceQueries(match, sha)).toEqual({ configured: true, stripped: 0, error: expect.stringMatching(/^audit\.recall_trace: postgres query failed \((SQLSTATE 57014|error)\)$/) });
    rt.setPoolForTests(fakeTracePool(rows, { missingTable: true }));
    expect(await rt.stripRecallTraceQueries(match, sha)).toEqual({ configured: true, stripped: 0 });
  });

  it("cascading_delete strips the sink with the erased texts", async () => {
    q.col("claude_memories").set(X, { content: XT });
    let seen: ((s: string) => boolean) | null = null;
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const res = await new DataSovereignty({ ...q.deps(), stripRecallTrace: async (m: (s: string) => boolean) => { const first = !seen; seen = m; return { configured: true, stripped: first ? 1 : 0 }; } }).cascadingDelete(X, "eu");
    expect(res.gdpr_compliant, JSON.stringify(res.errors)).toBe(true);
    expect(res.recall_traces_stripped).toBe(1);
    expect(seen!("is orange-kettle-41 still valid")).toBe(true);
    expect(seen!("nothing to do with it")).toBe(false);
  });
});

describe("R14 the window rule", () => {
  it("RV10-1a / T26: the published resolver quoting a middle passage: the cycle's list string and A's conflict_reason are hashed", async () => {
    q.col("claude_memories").set(X, { content: XT, type: "fact" });
    q.col("claude_memories").set(A, { content: "keep: rotation is weekly", type: "fact" });
    const reason = `older note says "the vault passphrase is orange-kettle-41"`;
    const point = await conflictResolver([{ action: "tag_conflict", memory_id: A, related_id: X, confidence: "high", reason }]);
    const line = point.payload.details.details[0];
    expect(line).toContain("orange-kettle-41");
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(r.json.conflict_reasons_stripped).toBe(1);
    expect(q.col("audit_log").get(point.id)!.details.details).toEqual([sha(line)]);
    expect(q.col("claude_memories").get(A)).toMatchObject({ content: "keep: rotation is weekly", conflict_reason: `sha256:${plain(reason)}` });
    expect(holding("orange-kettle-41")).toEqual([]);
  });

  it("T24: a reason on another pair goes too when it quotes the memory, and stays when it does not", async () => {
    q.col("claude_memories").set(X, { content: XT });
    q.col("claude_memories").set(A, { content: "keep", conflict_reason: "quotes the vault passphrase is orange-kettle-41", conflict_related_id: OTHER });
    q.col("claude_memories").set(OTHER, { content: "keep b", conflict_reason: "both name a day", conflict_related_id: OTHER });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("claude_memories").get(A)!.conflict_reason).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(q.col("claude_memories").get(OTHER)!.conflict_reason).toBe("both name a day");
  });

  it("RV10-1c: the detector stores a model's entity without quote marks; it is hashed", async () => {
    const T = `Dana's "prod" vault password is orange-kettle-41 and must not be shared`;
    q.col("claude_memories").set(X, { content: T, type: "fact" });
    q.col("claude_memories").set(A, { content: "keep: rotation is weekly", type: "fact" });
    q.searchHits.claude_memories = [X, A];
    const { ContradictionDetector } = await import("../src/memory-enhancements.js");
    const existing = (await q.deps().searchPoints("claude_memories")) as any[];
    const ollama = async (prompt: string) => prompt.startsWith("Extract") ? `Dana's "prod" vault password` : `{"score": 0.9, "explanation": "opposite"}`;
    const result = await new ContradictionDetector({ ...q.deps(), ollamaGenerate: ollama }).detect(`${T} | keep: rotation is weekly`, existing);
    const toolText = JSON.stringify({ success: true, has_contradiction: result.has_contradiction, contradiction_count: result.contradictions.length, contradictions: result.contradictions });
    const collected = (await runNode("memory-contradiction-check-daily-100am", "Collect Results", { result: { content: [{ text: toolText }] } }, {})).json;
    const summary = (await runNode("memory-contradiction-check-daily-100am", "Summarize", {}, { "Collect Results": [collected] }))[0].json;
    const point = (await runNode("memory-contradiction-check-daily-100am", "Build Audit", { embedding: [0.1] }, { Summarize: [summary] })).json.point;
    // As the workflow files of earlier versions stored it, with the texts (workflow-audit-without-text.test.ts has the new form).
    delete point.payload.content_free;
    point.payload.details.details = collected.contradictions.slice(0, 10);
    q.col("audit_log").set(point.id, point.payload);
    const keepEl = point.payload.details.details.find((d: Json) => d.existing_memory_id === A);
    expect(keepEl.entity).toBe("Danas prod vault password");
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("audit_log").get(point.id)!.details.details.find((d: Json) => d.existing_memory_id === A))
      .toMatchObject({ existing_content_preview: "keep: rotation is weekly", entity_sha256: sha("Danas prod vault password") });
  });

  it("RV10-3: a query typed in NFD quoting an NFC memory, and NFKC forms, are hashed", async () => {
    const T = "EXAMPLE Café Zürich: the façade alarm code is 4471-crème";
    q.col("claude_memories").set(X, { content: T.normalize("NFC") });
    q.col("audit_log").set(cid(2), { action: "recall", details: { query: T.normalize("NFD") } });
    q.col("audit_log").set(cid(3), { action: "recall", details: { query: "ｔｈｅ ｆａçａｄｅ ａｌａｒｍ ｃｏｄｅ" } }); // full-width (NFKC)
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("audit_log").get(cid(2))!.details).toEqual({ query_sha256: sha(T.normalize("NFD")) });
    expect(q.col("audit_log").get(cid(3))!.details).toEqual({ query_sha256: sha("ｔｈｅ ｆａçａｄｅ ａｌａｒｍ ｃｏｄｅ") });
  });

  it("W1: the erased text is also windowed with its quote marks removed", async () => {
    const T = "'Vault' 'pin' “is” \"under\" ‘the’ 'mat' 'by' 'the' 'door'";
    q.col("claude_memories").set(X, { content: T });
    q.col("audit_log").set(cid(9), { action: "log", details: { note: "model says: vault pin is under the mat by the door" } });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("audit_log").get(cid(9))!.details).toEqual({ note_sha256: sha("model says: vault pin is under the mat by the door") });
  });

  it("whitespace is collapsed on both sides: every 12-character run of the erased text spans a doubled space or a newline", async () => {
    const T = "Vault  token  is  under  the  blue\n\ndesk  lamp";
    q.col("claude_memories").set(X, { content: T });
    q.col("audit_log").set(cid(7), { action: "recall", details: { query: "vault token is under the blue desk lamp" } });
    q.col("audit_log").set(cid(8), { action: "log", details: { text: "note:  token\tis  under   the   blue  desk" } });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("audit_log").get(cid(7))!.details).toEqual({ query_sha256: sha("vault token is under the blue desk lamp") });
    expect(q.col("audit_log").get(cid(8))!.details).toEqual({ text_sha256: sha("note:  token\tis  under   the   blue  desk") });
  });

  it("a 1 MB audit string is matched in linear time; one without a window is kept", async () => {
    q.col("claude_memories").set(X, { content: XT });
    const big = "lorem ipsum dolor sit amet ".repeat(40_000); // 1.08 MB
    q.col("audit_log").set(cid(4), { action: "log", details: { text: `${big}the vault passphrase is orange` } });
    q.col("audit_log").set(cid(5), { action: "log", details: { text: big } });
    const t0 = Date.now();
    const r = await forget([X]);
    expect(Date.now() - t0).toBeLessThan(20_000);
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("audit_log").get(cid(4))!.details).toHaveProperty("text_sha256");
    expect(q.col("audit_log").get(cid(5))!.details.text).toBe(big);
  });

  it("text under 12 characters that is not a short content's whole word is kept", async () => {
    q.col("claude_memories").set(X, { content: XT });
    q.col("audit_log").set(cid(6), { action: "recall", details: { query: "orange-kett" } }); // 11 characters
    await forget([X]);
    expect(q.col("audit_log").get(cid(6))!.details).toEqual({ query: "orange-kett" });
  });
});

describe("R14 the erased texts: every field a writer stores, and the pre-edit texts", () => {
  it("T17: a tiered copy's tags count for the root id an entry names", async () => {
    q.col("claude_memories").set(X, { content: "a memory about builds" });
    q.col("memories_warm").set(cid(11), { content: "a memory about builds", original_id: X, tags: ["Proj-Kappa"] });
    q.col("audit_log").set(cid(12), { action: "tagger", details: { memory_id: X }, extra: { topic: "proj-kappa", other: "kept text" } });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("memories_warm").has(cid(11))).toBe(false);
    expect(q.col("audit_log").get(cid(12))!.extra).toEqual({ topic_sha256: sha("proj-kappa"), other: "kept text" });
  });

  it("W5: a point holding several main text fields has each one read, not only the first", async () => {
    q.col("claude_memories").set(X, { content: "a memory about builds", name: "EXAMPLE the saffron-quarry escrow code", task_description: "EXAMPLE unlock the teal-orchard cabinet" });
    q.col("audit_log").set(cid(13), { action: "recall", details: { query: "what is the saffron-quarry escrow code" } });
    q.col("audit_log").set(cid(14), { action: "recall", details: { query: "how to unlock the teal-orchard cabinet" } });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holding("saffron-quarry")).toEqual([]);
    expect(holding("teal-orchard")).toEqual([]);
  });

  it("T15: an episode's task (real writer)", async () => {
    const s = await callTool("episode", { operation: "start", task: "EXAMPLE migrate the plum-harbor billing database" });
    const id = s.json?.episode_id;
    expect(id, s.text).toBeTruthy();
    q.col("audit_log").set(cid(10), { action: "recall", details: { query: "how did we migrate the plum-harbor billing db" } });
    const r = await forget([id]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holding("plum-harbor")).toEqual([]);
  });

  it("RV10-7: a procedure's name, steps and notes, and a trajectory's task, trace and outcome (real writers)", async () => {
    const p = await callTool("procedure", {
      operation: "capture", name: "EXAMPLE rotate the orange-kettle vault passphrase",
      steps: [{ step: 1, action: "open the cobalt-ledger admin console" }], notes: "ask the night-heron on-call first",
    });
    const t = await callTool("trajectory", {
      operation: "store", task_description: "EXAMPLE migrate the amber-quarry billing database",
      execution_trace: [{ step: 1, action: "dump", output_summary: "wrote the saffron-dune backup" }],
      key_decisions: ["kept the violet-anchor replica"], outcome: { success: true, metrics: { note: "finished at the teal-lantern window" } },
    });
    const pid = p.json?.procedure_id;
    const tid = t.json?.trajectory_id;
    expect(pid, p.text).toBeTruthy();
    expect(tid, t.text).toBeTruthy();
    const queries = ["rotate the orange-kettle vault", "the cobalt-ledger admin", "ask the night-heron", "the amber-quarry billing",
      "the saffron-dune backup", "the violet-anchor replica", "the teal-lantern window"];
    queries.forEach((qq, i) => q.col("audit_log").set(cid(20 + i), { action: "recall", details: { query: qq } }));
    const r = await forget([pid, tid]);
    expect(r.json?.success, r.text).toBe(true);
    for (const n of ["orange-kettle", "cobalt-ledger", "night-heron", "amber-quarry", "saffron-dune", "violet-anchor", "teal-lantern"]) expect(holding(n), n).toEqual([]);
  });

  it("RV10-2: a dashboard edit, then the contradiction check and a recall quoting the pre-edit text", async () => {
    const OLD = "EXAMPLE customer IBAN DE89 3704 0044 0532 0130 00 for the refund";
    const NEW = "customer refund details removed";
    q.col("claude_memories").set(X, { content: NEW, type: "fact" });
    const idx = await import("../src/index.js");
    await idx.logAudit("contradiction_check", { content_preview: `refunds go through finance | ${OLD}`.slice(0, 80), contradictions_found: 0, has_contradiction: false });
    await idx.logAudit("recall", { query: "customer IBAN DE89 3704 0044 0532 0130 00" });
    // What the dashboard's api_update_memory writes (main.py _log_audit("edit")).
    q.col("audit_log").set(cid(30), { action: "dashboard_edit", timestamp: "t", session_id: "dashboard",
      details: { memory_id: X, collection: "claude_memories", content_preview: OLD.slice(0, 200), changes: { content: { from: OLD, to: NEW } } } });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holding("DE89 3704")).toEqual([]);
    expect(holding("0532 0130")).toEqual([]);
  });

  it("E3: cascading_delete reads the pre-edit texts too (dashboard edit, then the contradiction check)", async () => {
    const OLD = "EXAMPLE courier gate code 5521-west for the loading bay";
    const NEW = "courier details removed";
    q.col("claude_memories").set(X, { content: NEW, type: "fact" });
    const idx = await import("../src/index.js");
    await idx.logAudit("contradiction_check", { content_preview: `deliveries need a badge | ${OLD}`.slice(0, 80), contradictions_found: 0, has_contradiction: false });
    q.col("audit_log").set(cid(31), { action: "dashboard_edit", timestamp: "t", session_id: "dashboard",
      details: { memory_id: X, collection: "claude_memories", content_preview: OLD.slice(0, 200), changes: { content: { from: OLD, to: NEW } } } });
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const res = await new DataSovereignty(q.deps()).cascadingDelete(X, "eu");
    expect(res.gdpr_compliant, JSON.stringify(res.errors)).toBe(true);
    expect(holding("5521-west")).toEqual([]);
  });
});
