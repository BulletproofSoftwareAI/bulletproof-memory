// Round 15 (1.1.17): the erased texts are every string in the memory except the listed
// metadata keys (erasure.ts ERASED_TEXT_META_KEYS / isErasedTextMetaKey), not a list of
// text fields. The round-11 re-verify found text a writer stores in a field the list
// left out (task_type, domain, agent, error_type, files_modified, tools_used,
// agents_invoked, verification_test) kept in the audit log after `success: true`.
// - Each writer's field, through the real writer, then memory_forget.
// - A new string field nobody listed is erased too.
// - The metadata keys add nothing: an audit string about another memory that holds a
//   project name, a collection, a timestamp, an id, `tag_conflict` or a polarity
//   source of the erased memory is kept.
// - Without a content, the main text (a procedure's name, an episode's task) keeps the
//   whole-word rule under 12 characters, as in 1.1.16.
// - The window boundary: an audit string ending in an erased text's last 12
//   characters is hashed (the window that ends both strings).
//
// Hermetic: the stateful Qdrant fetch stub (tests/helpers/qdrant-erasure-stub.ts).
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const ENV_KEYS = [
  "QDRANT_URL", "OLLAMA_URL", "OLLAMA_HOST",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD",
  "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT",
  "STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE",
] as const;
const X = "eeeeeeee-6666-4ddd-8eee-eeeeeeeeeeee";
const OTHER = "eeeeeeee-6666-4ddd-8eee-bbbbbbbbbbbb";
const savedEnv: Record<string, string | undefined> = {};
let q: QdrantStub;

const cid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const AUDIT_KEY = "k".repeat(32);
/** What a delete puts in the log in place of a text. */
const sha = (s: string) => `hmac-sha256:${createHmac("sha256", AUDIT_KEY).update(s).digest("hex")}`;
beforeEach(() => { vi.stubEnv("BPM_AUDIT_KEY", AUDIT_KEY); });
afterEach(() => { vi.unstubAllEnvs(); });
const holding = (needle: string) =>
  [...q.col("audit_log")].filter(([, p]) => JSON.stringify(p).toLowerCase().includes(needle.toLowerCase())).map(([id]) => id);
const forget = (ids: string[]) => callTool("memory_forget", { mode: "delete", memory_ids: ids, confirm: true });
/** One recall entry per needle, quoting it inside a longer question. */
const quoteEach = (needles: string[], base: number) =>
  needles.forEach((n, i) => q.col("audit_log").set(cid(base + i), { action: "recall", details: { query: `what about ${n}?` } }));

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

describe("R15 every string a writer stores is an erased text (real writers)", () => {
  it("a procedure's task_type and domain", async () => {
    const p = await callTool("procedure", {
      operation: "capture", name: "EXAMPLE drain the cluster", task_type: "saffron-weasel-maintenance-window",
      domain: "puffin-harbour-platform-ops", steps: [{ step: 1, action: "cordon" }],
    });
    const id = p.json?.procedure_id;
    expect(id, p.text).toBeTruthy();
    const needles = ["saffron-weasel-maintenance", "puffin-harbour-platform"];
    quoteEach(needles, 10);
    const r = await forget([id]);
    expect(r.json?.success, r.text).toBe(true);
    for (const n of needles) expect(holding(n), n).toEqual([]);
  });

  it("a trajectory's task_type", async () => {
    const t = await callTool("trajectory", { operation: "store", task_description: "EXAMPLE a plain trajectory", task_type: "walrus-point-ledger-migration", execution_trace: [], key_decisions: [], outcome: { success: true } });
    const id = t.json?.trajectory_id;
    expect(id, t.text).toBeTruthy();
    quoteEach(["walrus-point-ledger"], 20);
    const r = await forget([id]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holding("walrus-point-ledger")).toEqual([]);
  });

  it("a learning's domain, agent and error_type", async () => {
    const l = await callTool("learning", { operation: "store", content: "EXAMPLE plain learning body", domain: "puffin-cove-billing-domain", agent: "agent-of-the-kestrel-ridge", error_type: "timeout-at-the-gannet-proxy" });
    const id = l.json?.learning_id;
    expect(id, l.text).toBeTruthy();
    const needles = ["puffin-cove-billing", "agent-of-the-kestrel", "timeout-at-the-gannet"];
    quoteEach(needles, 30);
    const r = await forget([id]);
    expect(r.json?.success, r.text).toBe(true);
    for (const n of needles) expect(holding(n), n).toEqual([]);
  });

  it("an episode's files_modified, tools_used and agents_invoked", async () => {
    const e = await callTool("episode", { operation: "start", task: "EXAMPLE a plain episode" });
    const id = e.json?.episode_id;
    expect(id, e.text).toBeTruthy();
    const u = await callTool("episode", {
      operation: "update", episode_id: id, files_modified: ["/srv/customers/okapi-meadow-contracts.csv"],
      tools_used: ["marmot-valley-exporter"], agents_invoked: ["heron-lake-reconciler"],
    });
    expect(u.isError, u.text).toBeFalsy();
    const needles = ["okapi-meadow-contracts", "marmot-valley-export", "heron-lake-reconcil"];
    quoteEach(needles, 40);
    const r = await forget([id]);
    expect(r.json?.success, r.text).toBe(true);
    for (const n of needles) expect(holding(n), n).toEqual([]);
  });

  it("memory_store's verification_test", async () => {
    const st = await callTool("memory_store", { content: "EXAMPLE the depot health check is green", type: "fact", verification_test: "curl -s https://depot.example/health?key=heron-77-plover" });
    const id = st.json?.memory_id ?? st.json?.id;
    expect(id, st.text).toBeTruthy();
    q.col("audit_log").set(cid(50), { action: "recall", details: { query: "health?key=heron-77-plover" } });
    const r = await forget([id]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holding("heron-77-plover")).toEqual([]);
  });

  it("a string field no writer lists today is erased too, at any depth and in lists", async () => {
    q.col("claude_memories").set(X, {
      content: "a memory about builds", favourite_snack: "EXAMPLE salted-heron crackers",
      extra: { nested: [{ remark: "EXAMPLE the lantern-moth cupboard" }] },
    });
    quoteEach(["salted-heron crack", "the lantern-moth cup"], 60);
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(holding("salted-heron")).toEqual([]);
    expect(holding("lantern-moth")).toEqual([]);
  });
});

describe("R15 the metadata keys add no text", () => {
  it("a string under a metadata key of the erased memory is not matched in another memory's audit text", async () => {
    q.col("claude_memories").set(X, {
      content: "EXAMPLE the vault passphrase is orange-kettle-41",
      project: "EXAMPLE-shared-project-name", collection: "claude_memories", source_collection: "memories_warm_tier",
      type: "long_term_fact", memory_type: "semantic_memory", tier: "long_term_tier", sensitivity: "internal_only",
      provenance_status: "user_confirmed", temporal_class: "permanent_class", sector: "procedural_sector",
      status: "archived_status", conflict_status: "tag_conflict", polarity: "constraint_rule", polarity_source: "backfill_ollama",
      gov_approval_status: "pending_review",
      created_at: "2026-11-06T10:00:00.000Z", last_verified_date: "2026-11-06-verified", timestamp: "2026-11-05T09:00:00.000Z", time: "08:15:30.250 UTC+2",
      content_sha256: "0123456789abcdef0123456789abcdef", related_memory_id: OTHER, summarized_from: [OTHER],
    });
    const kept = [
      "store in EXAMPLE-shared-project-name", "copied from claude_memories", "tier memories_warm_tier",
      "a long_term_fact entry", "the semantic_memory class", "tier long_term_tier", "is internal_only",
      "status user_confirmed", "permanent_class decay", "procedural_sector row", "archived_status row",
      `tag_conflict: duplicate wording [${OTHER}]`, "a constraint_rule here", "the backfill_ollama run", "queued as pending_review",
      "ran at 2026-11-06T10:00:00.000Z", "2026-11-06-verified ok", "at 2026-11-05T09:00:00.000Z",
      "digest 0123456789abcdef0123456789abcdef", `linked ${OTHER}`, "logged 08:15:30.250 UTC+2",
    ];
    kept.forEach((s, i) => q.col("audit_log").set(cid(100 + i), { action: "log", details: { note: s, memory_id: OTHER } }));
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    kept.forEach((s, i) => expect(q.col("audit_log").get(cid(100 + i))!.details, s).toEqual({ note: s, memory_id: OTHER }));
  });

  it("a short closed-vocabulary value (type fact) is not a short content: other audit text holding the word is kept", async () => {
    q.col("claude_memories").set(X, { content: "EXAMPLE the vault passphrase is orange-kettle-41", type: "fact", domain: "ops" });
    q.col("audit_log").set(cid(130), { action: "recall", details: { query: "is this a fact about ops" } });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("audit_log").get(cid(130))!.details).toEqual({ query: "is this a fact about ops" });
  });
});

describe("R15 the main text without a content", () => {
  it("a procedure's short name, an episode's short task and a trajectory's short task_description keep the whole-word rule", async () => {
    const P = "eeeeeeee-6666-4ddd-8eee-cccccccccccc";
    const T = "eeeeeeee-6666-4ddd-8eee-dddddddddddd";
    q.col("procedures").set(X, { name: "drain-db", steps: [{ step: 1, action: "cordon the node" }] });
    q.col("episodes").set(P, { task: "fix-vpn", status: "completed" });
    q.col("trajectories").set(T, { task_description: "ship-it", outcome: { success: true } });
    q.col("audit_log").set(cid(150), { action: "recall", details: { query: "how do I drain-db today" } });
    q.col("audit_log").set(cid(151), { action: "recall", details: { query: "did fix-vpn work" } });
    q.col("audit_log").set(cid(153), { action: "recall", details: { query: "when did we ship-it" } });
    q.col("audit_log").set(cid(152), { action: "recall", details: { query: "drain-dbx is another word" } });
    const r = await forget([X, P, T]);
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("audit_log").get(cid(150))!.details).toEqual({ query_sha256: sha("how do I drain-db today") });
    expect(q.col("audit_log").get(cid(151))!.details).toEqual({ query_sha256: sha("did fix-vpn work") });
    expect(q.col("audit_log").get(cid(153))!.details).toEqual({ query_sha256: sha("when did we ship-it") });
    expect(q.col("audit_log").get(cid(152))!.details).toEqual({ query: "drain-dbx is another word" });
  });
});

describe("R15 the quote-stripped entity of a short content (M3)", () => {
  it("an audit string equal to a short content's first words with the quote marks removed is hashed", async () => {
    q.col("claude_memories").set(X, { content: '"Al" is ok' });
    q.col("audit_log").set(cid(160), { action: "CONTRADICTION_CHECK_CYCLE", details: { details: [{ entity: "Al is ok" }] } });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("audit_log").get(cid(160))!.details).toEqual({ details: [{ entity_sha256: sha("Al is ok") }] });
  });
});

describe("R15 the window boundary", () => {
  it("M1 / M2: an audit string ending in exactly the erased text's last 12 characters is hashed", async () => {
    const T = '"Al" is at 12 Elm Rd, the spare key sits under the third flowerpot';
    q.col("claude_memories").set(X, { content: T });
    q.col("audit_log").set(cid(140), { action: "recall", details: { query: "found: rd flowerpot" } });
    q.col("audit_log").set(cid(141), { action: "recall", details: { query: "rd flowerpot" } });
    const r = await forget([X]);
    expect(r.json?.success, r.text).toBe(true);
    expect(q.col("audit_log").get(cid(140))!.details).toEqual({ query_sha256: sha("found: rd flowerpot") });
    expect(q.col("audit_log").get(cid(141))!.details).toEqual({ query_sha256: sha("rd flowerpot") });
  });
});
