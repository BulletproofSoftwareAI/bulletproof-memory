// A delete removes the memory first and searches for its quotes after that. What the search needs is kept in one
// internal record until it is done (src/open-delete.ts): "success" only when the text is nowhere, and a repeat finishes.
// Hermetic: tests/helpers/qdrant-erasure-stub.ts.
import { readFileSync, readdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INTERNAL_COLLECTIONS, OPEN_DELETES, OpenDelete, openDeletes } from "../src/open-delete.js";
import { ALL_ERASURE_COLLECTIONS, eraseMemory, finishErasure } from "../src/erasure.js";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const A = id(901), B = id(902), COPY = id(903), SUM = id(904), NEW = id(905);
const LT = "claude_memories", HOT = "memories_hot", WARM = "memories_warm", T = "2026-01-01T00:00:00.000Z";
const WORD = "zanzibarquokka", TEXT = `the ${WORD} opens the north door of the old mill`, BEFORE = `an earlier ${WORD} text that was edited away`;
const FULL = Number(process.env.OPEN_DELETE_STEP ?? 0) || 1;
let q: QdrantStub;
beforeEach(() => {
  for (const k of ["USER", "DB", "PASSWORD", "HOST", "PORT"]) vi.stubEnv(`CLAUDE_MEMORY_PG_${k}`, undefined);
  vi.stubEnv("QDRANT_URL", QDRANT_URL);
  vi.stubEnv("OLLAMA_URL", OLLAMA_URL);
  vi.stubEnv("CLAUDE_PROJECT", "p");
  vi.spyOn(console, "error").mockImplementation(() => {});
  q = createQdrantStub();
  q.install();
});
afterEach(() => { q.restore(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

/** A memory with a copy, and everything that quotes it. */
function fill(): void {
  q.col(LT).set(A, { content: TEXT, type: "fact", project: "p", created_at: T, tags: ["north"] });
  q.col(HOT).set(A, { content: TEXT, type: "fact", project: "p", created_at: T });
  q.col(WARM).set(COPY, { content: TEXT, project: "p", original_id: A, created_at: T });
  q.col(LT).set(SUM, { content: `[Summary of 2 memories]\n\n1. ${TEXT}\n\n2. another memory`, project: "p", created_at: T, source_ids: [A, B], summarized_from: [A, B] });
  q.col(LT).set(B, { content: "another memory", project: "p", created_at: T, conflict_related_id: A, conflict_reason: `the other one says ${TEXT}` });
  q.col(LT).set(NEW, { content: "the newer one", project: "p", created_at: T, supersedes: [A], previously: [{ id: A, preview: TEXT, superseded_at: T }] });
  q.col("audit_log").set(id(910), { action: "recall", timestamp: T, details: { query: TEXT } });
  q.col("audit_log").set(id(911), { action: "dashboard_edit", timestamp: T, details: { memory_id: A, changes: { content: { from: BEFORE, to: TEXT } } } });
  q.col("audit_log").set(id(912), { action: "recall", timestamp: T, details: { query: BEFORE } });
  q.col("causal_analysis").set(id(913), { memories_available_not_recalled: [{ id: A, content: TEXT, relevance_score: 1 }], divergence_assessment: `so ${TEXT}` });
  q.col("self_assessments").set(id(914), { error_patterns: [{ pattern: TEXT.slice(0, 100).toLowerCase(), mitigation: "m", frequency: 1, last_occurred: T }] });
}
/** Where the word is: in any collection, the internal one too. */
const left = () => Object.entries(q.store).flatMap(([c, m]) => [...m].filter(([, p]) => JSON.stringify(p).toLowerCase().includes(WORD)).map(([x]) => `${c}/${x}`));
const shown = () => ALL_ERASURE_COLLECTIONS.flatMap((c) => [A, COPY].filter((x) => q.col(c.name).has(x)));
const openNotes = () => [...q.col("audit_log").values()].filter((p) => p.action === "delete_started" && !p.finished_at);
const FORGET = async (x = A, more: Json = {}) => (await callTool("memory_forget", { mode: "delete", memory_ids: [x], confirm: true, ...more })).json as Json;
const CASCADE = async () => {
  const { DataSovereignty } = await import("../src/advanced-memory.js");
  const r = await new DataSovereignty(q.deps()).cascadingDelete(A, "eu" as any).catch((err: Error) => ({ gdpr_compliant: false, errors: [err.message], unfinished: undefined }));
  return { ...r, success: r.gdpr_compliant } as Json;
};
type How = "refused" | "applied, but answered with an error" | "the process dies" | "a read fails";

/** One delete, with the n-th request disturbed. Returns its answer and whether the n-th request came. */
async function disturbed(erase: () => Promise<Json | undefined>, how: How, n: number): Promise<{ answer: Json | undefined; came: boolean }> {
  const inner = globalThis.fetch;
  let count = 0, dead = false;
  const no = () => new Response(JSON.stringify({ status: { error: "Service internal error" } }), { status: 500 });
  globalThis.fetch = (async (u: any, i?: any) => {
    const url = String(u), method = String(i?.method ?? "GET").toUpperCase();
    if (!url.startsWith(QDRANT_URL)) return inner(u, i);
    if (dead) return no();
    const write = method === "PUT" || /\/points\/(delete|payload|vectors)/.test(url);
    if (how === "a read fails" ? write || !/\/points/.test(url) : !write) return inner(u, i);
    if (++count !== n) return inner(u, i);
    if (how === "the process dies") dead = true;
    if (how === "applied, but answered with an error") await inner(u, i);
    return no();
  }) as typeof fetch;
  try { return { answer: await erase().catch((err) => ({ success: false, threw: String(err) })), came: count >= n }; } finally { globalThis.fetch = inner; }
}
describe("a delete that is disturbed at one request and then repeated", () => {
  it.each((["refused", "applied, but answered with an error", "the process dies", "a read fails"] as How[]))("says success only when the text is nowhere, and the repeat finishes it: %s", async (how) => {
    const bad: string[] = [];
    let n = 1, incomplete = 0;
    for (; n < 2000; n += FULL) {
      q.restore(); q = createQdrantStub(); q.install();
      fill();
      const first = await disturbed(() => FORGET(), how, n);
      if (!first.came) break;
      const say = (what: string) => bad.push(`${how} ${n}: ${what} | ${JSON.stringify(first.answer).slice(0, 300)}`);
      if (first.answer?.success === true && left().length > 0) say(`success with ${left()}`);
      if (first.answer?.success !== true) {
        incomplete++;
        // It is gone for every tool, or the answer names what is left of it.
        if (how !== "the process dies" && first.answer?.removed === true && shown().length > 0) say(`"removed", but there is ${shown()}`);
        // Nothing of it is lost for the search: the text is in the memory, in the internal record, or nowhere.
        const second = await FORGET();
        if (second.success !== true) say(`the repeat: ${JSON.stringify(second).slice(0, 300)}`);
      }
      if (left().length > 0) say(`after the repeat: ${left()}`);
      if (q.col(OPEN_DELETES).size > 0) say("an internal record is left");
      if (openNotes().length > 0) say("a note is not finished");
      if (![B, NEW].every((x) => q.col(LT).has(x))) say("another memory is lost");
    }
    if (process.env.OPEN_DELETE_COUNT) process.stdout.write(`COUNT ${how}: ${n - 1} requests, ${incomplete} incomplete\n`);
    expect(bad).toEqual([]);
    expect([n > 15, incomplete > 5]).toEqual([true, true]);
  }, 170_000);
});

describe("a repeated delete and an unrelated memory that had the same scratch key later", () => {
  const X = id(920), LATER = "2026-02-01T00:00:00.000Z";
  const old = () => q.col(LT).set(A, { content: TEXT, type: "fact", project: "p", created_at: T, original_id: X });
  const newer = (c: string, x: string, more: Json = {}) => q.col(c).set(x, { content: "about something else", type: "fact", project: "p", created_at: LATER, ...more });

  it("stays when the collection it is in could not be listed the first time", async () => {
    const bad: string[] = [];
    let incomplete = 0;
    for (let n = 1, count = n; count >= n; n++) {
      q.restore(); q = createQdrantStub(); q.install();
      old(); newer(WARM, B, { original_id: X });
      count = 0;
      q.failScroll = (c) => c === WARM && ++count === n;
      if ((await FORGET()).success !== true) incomplete++;
      q.failScroll = null;
      const again = await FORGET();
      if (!q.col(WARM).has(B)) bad.push(`${n}: the other memory is lost`);
      if (left().length > 0) bad.push(`${n}: left ${left()} | ${JSON.stringify(again).slice(0, 200)}`);
    }
    expect(bad).toEqual([]);
    expect(incomplete).toBeGreaterThan(0);
  });

  it("stays when it could not be read the first time", async () => {
    old(); newer("short_term_memory", X);
    const inner = globalThis.fetch;
    globalThis.fetch = (async (u: any, i?: any) => (/short_term_memory\/points(\/[0-9a-f-]{36})?$/.test(String(u)) && String(i?.method ?? "GET").toUpperCase() !== "PUT" ? new Response("{}", { status: 500 }) : inner(u, i))) as typeof fetch;
    const first = await FORGET().finally(() => { globalThis.fetch = inner; });
    expect(first.success).not.toBe(true);
    expect((await FORGET()).success).toBe(true);
    expect([q.col(LT).has(A), q.col("short_term_memory").has(X), left()]).toEqual([false, true, []]);
  });

  it("stays when it was made after the first try", async () => {
    old();
    q.failScroll = (c) => c === "audit_log"; // the search in the other records does not finish
    expect((await FORGET()).success).not.toBe(true);
    q.failScroll = null;
    newer(WARM, B, { original_id: X, created_at: new Date(Date.now() + 60_000).toISOString() });
    expect((await FORGET()).success).toBe(true);
    expect([q.col(LT).has(A), q.col(WARM).has(B), left()]).toEqual([false, true, []]);
  });

  const LATE = new Date(Date.now() + 86_400_000).toISOString(); // read when the file is loaded: a full run may reach these tests minutes later
  /** A first try that removes the memory and does not finish the search in the other records. */
  const firstTry = async (x: string) => {
    q.failScroll = (c) => c === "causal_analysis";
    expect((await FORGET(x)).success).not.toBe(true);
    q.failScroll = null;
  };

  it("stays when it is stored under the asked id itself, and can be deleted after that", async () => {
    q.col("short_term_memory").set(X, { content: TEXT, type: "fact", project: "p", created_at: T });
    await firstTry(X);
    newer("short_term_memory", X, { created_at: LATE });
    newer(WARM, B, { original_id: X, created_at: LATE });
    const again = await FORGET(X);
    expect([again.success, again.newer_left, q.col("short_term_memory").has(X), q.col(WARM).has(B), left(), openNotes()], JSON.stringify(again)).toEqual([true, [X], true, true, [], []]);
    expect(again.message).toContain("texts made from the deleted memory under it were not looked for and may remain");
    // The note does not stop the newer one from being moved.
    const { isBeingDeleted } = await import("../src/deletion-note.js");
    expect(await isBeingDeleted(q.deps(), X, q.col("short_term_memory").get(X))).toBe(false);
    const third = await FORGET(X);
    expect([third.success, third.newer_left, q.col("short_term_memory").has(X)]).toEqual([true, undefined, false]);
  });

  it("keeps everything that names its id, whatever its date, and the answer names the id", async () => {
    old();
    newer("short_term_memory", X);
    newer(WARM, B, { original_id: X, original_ids: [X, NEW] }); // it had other ids of its own before
    newer(HOT, NEW);
    q.col(LT).set(id(921), { content: "a fact about something else", source_ids: [X], project: "p", created_at: LATE });
    q.col(LT).set(id(922), { content: "a fact with an early date", source_ids: [X], project: "p", created_at: T });
    const other = () => JSON.stringify([q.col("short_term_memory").get(X), q.col(WARM).get(B), q.col(HOT).get(NEW), q.col(LT).get(id(921)), q.col(LT).get(id(922))]), before = other();
    const r = await FORGET();
    expect([r.success, r.newer_left, q.col(LT).has(A), left()], JSON.stringify(r)).toEqual([true, [X], false, []]);
    expect(other()).toBe(before);
    expect([...q.col("audit_log").values()].filter((p) => p.action === "delete_started").map((p) => p.details.memory_ids)).toEqual([[A]]);
  });

  it("stays when only something copied from it still says that it had the id", async () => {
    old();
    newer(WARM, B, { source_memory_id: X });
    q.col(LT).set(id(921), { content: "a fact about something else", source_ids: [X], project: "p", created_at: LATE });
    const r = await FORGET();
    expect([r.success, r.newer_left, q.col(WARM).has(B), q.col(LT).get(id(921))?.source_ids], JSON.stringify(r)).toEqual([true, [X], true, [X]]);
  });

  it("stays when it moved on to an id of its own, and nothing it had before is followed in the repeat", async () => {
    const Y = id(923);
    q.col("short_term_memory").set(X, { content: TEXT, type: "fact", project: "p", created_at: T });
    await firstTry(X);
    newer("short_term_memory", X, { created_at: LATE, original_id: Y });
    q.col(HOT).set(Y, { content: "about something else", project: "p", created_at: LATE });
    q.col(LT).set(id(921), { content: "a fact about something else", source_ids: [Y], project: "p", created_at: LATE });
    const r = await FORGET(X);
    expect([r.newer_left, q.col("short_term_memory").has(X), q.col(HOT).has(Y), q.col(LT).get(id(921))?.source_ids], JSON.stringify(r)).toEqual([[X], true, true, [Y]]);
  });

  it("keeps the finished note of its id as it was", async () => {
    q.col("short_term_memory").set(X, { content: "an older one", type: "fact", project: "p", created_at: T });
    expect((await FORGET(X)).success).toBe(true);
    const note = () => JSON.stringify([...q.col("audit_log").values()].find((p) => p.action === "delete_started" && p.details.memory_id === X)), was = note();
    old();
    newer("short_term_memory", X, { created_at: LATE });
    const r = await FORGET();
    expect([r.success, r.newer_left, note()]).toEqual([true, [X], was]);
  });

  it.each([["the note of the delete", "audit_log"], ["the collection it is in", "short_term_memory"]])("nothing is removed when %s cannot be read in the repeat", async (_n, broken) => {
    q.col("short_term_memory").set(X, { content: TEXT, type: "fact", project: "p", created_at: T });
    q.col(WARM).set(B, { content: TEXT, type: "fact", project: "p", created_at: T, original_id: X });
    const write = q.failWrite;
    q.failWrite = (c) => c === WARM;
    expect((await FORGET(X)).success).not.toBe(true);
    q.failWrite = write;
    newer("short_term_memory", X, { created_at: LATE });
    const inner = globalThis.fetch;
    globalThis.fetch = (async (u: any, i?: any) => (new RegExp(`/${broken}/points(/[0-9a-f-]{36})?$`).test(String(u)) && String(i?.method ?? "GET").toUpperCase() !== "PUT" ? new Response("{}", { status: 500 }) : inner(u, i))) as typeof fetch;
    const r = await FORGET(X).finally(() => { globalThis.fetch = inner; });
    expect([r.success, r.not_started, q.col("short_term_memory").has(X), q.col(WARM).has(B)], JSON.stringify(r)).toEqual([false, [X], true, true]);
    const again = await FORGET(X);
    expect([again.success, again.newer_left, q.col("short_term_memory").has(X), left()], JSON.stringify(again)).toEqual([true, [X], true, []]);
  });

  it("a copy that could not be read in the repeat is not called removed", async () => {
    const bad: string[] = [];
    let n = 1;
    for (let came = true; came; n++) {
      q.restore(); q = createQdrantStub(); q.install();
      old(); q.col(HOT).set(X, { content: TEXT, type: "fact", project: "p", created_at: T });
      const inner = globalThis.fetch, no = () => new Response("{}", { status: 500 });
      globalThis.fetch = (async (u: any, i?: any) => (String(u).includes(`/${HOT}/points/delete`) ? no() : inner(u, i))) as typeof fetch;
      expect((await FORGET()).success).not.toBe(true);
      let count = 0;
      globalThis.fetch = (async (u: any, i?: any) => {
        const read = String(u).includes(`/${HOT}/points`) && !/\/points\/(delete|payload|vectors|scroll)/.test(String(u)) && `${u}${i?.body ?? ""}`.includes(X);
        return read && ++count === n ? no() : inner(u, i);
      }) as typeof fetch;
      const again = await FORGET();
      globalThis.fetch = inner;
      came = count >= n;
      if (again.removed === true && q.col(HOT).has(X)) bad.push(`${n}: ${JSON.stringify(again).slice(0, 300)}`);
      if ((await FORGET()).success !== true || left().length > 0) bad.push(`${n}: left ${left()}`);
    }
    expect(bad).toEqual([]);
    expect(n).toBeGreaterThan(4);
  });
});

// What only the first attempt could still read, or had done already, is on record for the repeat.
describe("a disturbed delete that is repeated leaves the text nowhere", () => {
  const summary = (of: string) => q.col(LT).set(SUM, { content: `[Summary of 2 memories]\n\n1. ${TEXT}\n\n2. another memory`, project: "p", created_at: T, source_ids: [of, B], summarized_from: [of, B] });
  /** The n-th scroll of a collection fails; or, without one, the process dies at the n-th write. */
  const cases: Array<[string, string | null, string[], () => void]> = [
    ["in a summary that names only the id the memory had before", LT, [A], () => {
      q.col(LT).set(A, { content: TEXT, type: "fact", project: "p", created_at: T, original_id: COPY });
      summary(COPY);
    }],
    ["in an analysis of a summary", null, [A], () => {
      q.col(LT).set(A, { content: TEXT, type: "fact", project: "p", created_at: T });
      summary(A);
      q.col("causal_analysis").set(id(913), { memories_available_not_recalled: [{ id: SUM, relevance_score: 1 }], divergence_assessment: `the ${WORD} would have helped` });
    }],
    ["in a note about the other memory of the call", WARM, [A, B], () => {
      q.col(LT).set(A, { content: "another memory", type: "fact", project: "p", created_at: T });
      q.col(LT).set(B, { content: TEXT, type: "fact", project: "p", created_at: T });
      q.col(WARM).set(NEW, { content: "a third memory", project: "p", created_at: T, conflict_related_id: B, conflict_reason: `the other one says ${TEXT}` });
    }],
  ];
  it.each(cases)("%s (scrolls of %s)", async (_n, scrolls, ids, prepare) => {
    const bad: string[] = [];
    let n = 1;
    for (let came = true; came && n < 200; n++) {
      q.restore(); q = createQdrantStub(); q.install();
      prepare();
      const forget = () => FORGET(A, { memory_ids: ids });
      let answer: Json | undefined, count = 0;
      if (scrolls) {
        q.failScroll = (c) => c === scrolls && ++count === n;
        answer = await forget();
        q.failScroll = null;
        came = count >= n;
      } else ({ answer, came } = await disturbed(forget, "the process dies", n));
      if (answer?.success === true && left().length > 0) bad.push(`${n}: success with ${left()}`);
      const again = [];
      for (const x of ids) again.push((await FORGET(x)).success);
      if (left().length > 0) bad.push(`${n}: after the repeats, which said ${again}: ${left()}`);
    }
    expect(bad).toEqual([]);
    expect(n).toBeGreaterThan(5);
  }, 170_000);
});

describe("a cascading delete", () => {
  it("is disturbed at every write and repeated: success only when the text is nowhere", async () => {
    const bad: string[] = [];
    let n = 1;
    for (; n < 2000; n += FULL) {
      q.restore(); q = createQdrantStub(); q.install();
      fill();
      let count = 0;
      q.failWrite = () => ++count === n;
      const first = await CASCADE();
      q.failWrite = null;
      if (count < n) break;
      if (first.success && left().length > 0) bad.push(`${n}: success with ${left()}`);
      if (!first.success) { const second = await CASCADE(); if (!second.success) bad.push(`${n}: the repeat ${JSON.stringify(second).slice(0, 300)}`); }
      if (left().length + q.col(OPEN_DELETES).size + openNotes().length > 0) bad.push(`${n}: ${left()} ${q.col(OPEN_DELETES).size} ${openNotes().length}`);
    }
    expect(bad).toEqual([]);
    expect(n).toBeGreaterThan(15);
  }, 170_000);
});

describe("a collection that does not exist", () => {
  const OTHERS = ["audit_log", "causal_analysis", "self_assessments", "memory_links", "sovereignty_zones", "memory_quarantine", OPEN_DELETES, "earlier_wordings"];
  const NAMES = [...new Set([...ALL_ERASURE_COLLECTIONS.map((c) => c.name), ...OTHERS])];
  /** As the server runs it: with its own way to write an audit entry. */
  const cascade = async () => {
    const { _storeAuditEntryForTests: storeAuditEntry } = await import("../src/index.js");
    const { DataSovereignty } = await import("../src/advanced-memory.js");
    const r = await new DataSovereignty({ ...q.deps(), storeAuditEntry }).cascadingDelete(A, "eu" as any).catch((err: Error) => ({ gdpr_compliant: false, errors: [err.message] }));
    return { ...r, success: r.gdpr_compliant } as Json;
  };
  const RUNS: Array<[string, () => Promise<Json>]> = [["memory_forget", () => FORGET()], ["cascading_delete", cascade]];
  const without = (names: string[]) => {
    q.restore(); q = createQdrantStub(); q.install();
    fill();
    for (const c of names) { q.col(c).clear(); q.missing.add(c); }
  };
  it.each(RUNS)("counts as empty for %s, and the audit log is made: one at a time and all but the memory's own", async (_n, run) => {
    const bad: string[] = [];
    for (const names of [...NAMES.filter((c) => c !== LT).map((c) => [c]), NAMES.filter((c) => c !== LT)]) {
      without(names);
      const r = await run();
      const notes = [...q.col("audit_log").values()].filter((p) => p.action === "delete_started");
      if (!r.success || left().length > 0 || q.col(LT).has(A)) bad.push(`${names.length > 1 ? "all" : names[0]}: ${JSON.stringify(r).slice(0, 300)} ${left()}`);
      else if (q.missing.has("audit_log") || notes.length === 0 || notes.some((p) => !p.finished_at)) bad.push(`${names.length > 1 ? "all" : names[0]}: not on record`);
    }
    expect(bad).toEqual([]);
  }, 60_000);
  it("the audit log is made as at the start of the server, and also with the Postgres mirror off", async () => {
    vi.stubEnv("BPM_AUDIT_MIRROR", "off");
    without(["audit_log"]);
    delete q.sizeOf.audit_log;
    expect((await FORGET()).success).toBe(true);
    expect([q.sizeOf.audit_log, q.calls.filter((c) => c === "PUT /collections/audit_log").length]).toEqual([768, 1]);
  });
  it.each(RUNS)("is the only thing that counts as empty for %s: another error stays an error", async (_n, run) => {
    for (const c of OTHERS.filter((x) => _n === "cascading_delete" || !["memory_links", "sovereignty_zones"].includes(x))) {
      without([]);
      q.missing.delete(OPEN_DELETES);
      q.missing.delete(c);
      q.failing.add(c);
      expect((await run()).success, c).not.toBe(true);
      expect([...q.calls].filter((x) => x === `PUT /collections/${c}`), c).toEqual([]);
    }
  }, 60_000);
  it("stays an error when it cannot be made either", async () => {
    without(["audit_log"]);
    const inner = globalThis.fetch;
    globalThis.fetch = (async (u: any, i?: any) => (String(u).endsWith("/collections/audit_log") && i?.method === "PUT" ? new Response("{}", { status: 403 }) : inner(u, i))) as typeof fetch;
    const r = await FORGET();
    globalThis.fetch = inner;
    expect(r.success).toBe(false);
  });
});

describe("a cascading delete whose memory could not be started", () => {
  it("leaves what is derived from it and its jurisdiction records alone", async () => {
    fill();
    q.col("memory_links").set(id(920), { source_id: B, target_id: A, relationship: "derived_from" });
    q.col("sovereignty_zones").set(id(921), { memory_id: A, jurisdiction: "eu" });
    q.failWrite = (c) => c === OPEN_DELETES;
    const r = await CASCADE();
    expect(r.success).toBe(false);
    expect([q.col(LT).has(A), q.col(LT).has(B), q.col("sovereignty_zones").has(id(921))]).toEqual([true, true, true]);
    q.failWrite = null;
    expect((await CASCADE()).success).toBe(true);
    expect([q.col(LT).has(A), q.col("sovereignty_zones").has(id(921))]).toEqual([false, false]);
  });
});

describe("what changes while a delete runs", () => {
  const EDIT = "Quite different: harbour gate, south side, code 4711"; // shares no phrase with the text that was read
  it("an edit between its read and its removal is searched for too", async () => {
    fill();
    let edited = false;
    q.onChange = (c, op, body) => {
      if (edited || c !== LT || op !== "delete" || !JSON.stringify(body).includes(A)) return;
      edited = true;
      q.col(LT).set(A, { ...q.col(LT).get(A)!, content: EDIT, updated_at: new Date().toISOString() });
      q.col(LT).set(B, { ...q.col(LT).get(B)!, conflict_reason: `the other one says ${EDIT}` });
      q.col("audit_log").set(id(930), { action: "recall", timestamp: T, details: { query: EDIT } });
    };
    expect([(await FORGET()).success, edited, left()]).toEqual([true, true, []]);
    expect(JSON.stringify(Object.values(q.store).map((m) => [...m]))).not.toContain(EDIT);
  });
  it("one that changes every time makes it incomplete, and the repeat finishes it", async () => {
    fill();
    let n = 0;
    q.onChange = (c, op) => { if (c === LT && op === "delete" && q.col(LT).has(A)) q.col(LT).set(A, { ...q.col(LT).get(A)!, content: `${TEXT} ${++n}` }); };
    expect((await FORGET()).success).toBe(false);
    q.onChange = null;
    expect([(await FORGET()).success, left()]).toEqual([true, []]);
  });
  it("the text of a copy that turns up late is on record before the copy goes", async () => {
    fill();
    const LATE = "in quite another wording that only the late copy has"; // no word of the first text: only its own record can find it
    let landed = false, dead = false;
    q.onDelete = (c) => { if (!landed && c === LT) { landed = true; q.col("memories_cold").set(id(931), { content: LATE, original_id: A, created_at: T }); q.col("audit_log").set(id(932), { action: "recall", timestamp: T, details: { query: LATE } }); } };
    q.failWrite = () => (dead ||= landed && !q.col("memories_cold").has(id(931))); // it dies as soon as the late copy is gone
    expect((await FORGET()).success).not.toBe(true);
    q.onDelete = null; q.failWrite = null;
    expect([dead, JSON.stringify(q.col("audit_log").get(id(932)))?.includes(LATE)]).toEqual([true, true]); // still to be found
    expect([(await FORGET()).success, left()]).toEqual([true, []]);
    expect(JSON.stringify(Object.values(q.store).map((m) => [...m]))).not.toContain(LATE);
  });
  it("a summary that is edited right before it would go is planned again", async () => {
    q.col(LT).set(A, { content: TEXT, project: "p", created_at: T });
    q.col(LT).set(SUM, { content: `about ${TEXT}`, is_summary: true, summarized_from: [A], created_at: T });
    let edited = false;
    q.onChange = (c, op, body) => {
      if (edited || c !== LT || op !== "delete" || !JSON.stringify(body).includes(SUM)) return;
      edited = true;
      q.col(LT).set(SUM, { content: "written anew by hand", created_at: T, updated_at: new Date().toISOString() });
    };
    expect([(await FORGET()).success, edited, q.col(LT).get(SUM)?.content]).toEqual([true, true, "written anew by hand"]);
  });
});

describe("the internal record of a delete", () => {
  it("is there before anything is removed; without it nothing is removed and the answer says so", async () => {
    fill();
    q.failWrite = (c) => c === OPEN_DELETES;
    const r = await FORGET();
    expect([r.success, r.not_started, r.deleted, r.removed]).toEqual([false, [A], [], undefined]);
    expect(r.message).toMatch(/nothing was removed yet, repeat the delete/);
    expect(shown()).toEqual([A, A, COPY]);
    expect(JSON.stringify(q.col("causal_analysis").get(id(913)))).toContain(WORD); // the quotes stay with the memory
    q.failWrite = null;
    expect([(await FORGET()).success, left()]).toEqual([true, []]);
  });
  it("a collection that cannot be read is not said to be empty", async () => {
    fill();
    const inner = globalThis.fetch, { COPY_MAY_BE_LEFT } = await import("../src/erasure.js");
    globalThis.fetch = (async (url: any, init?: any) => String(url).includes(`/collections/${WARM}/`)
      ? new Response(JSON.stringify({ status: { error: "Service internal error" } }), { status: 500 }) : inner(url, init)) as typeof fetch;
    const r = await FORGET();
    globalThis.fetch = inner;
    expect([r.success, r.removed]).toEqual([false, undefined]);
    expect(r.message).toContain(COPY_MAY_BE_LEFT);
    expect(q.col(WARM).has(COPY)).toBe(true);
    expect((await FORGET()).success).toBe(true);
    expect(left()).toEqual([]);
  });
  it("cascading_delete says the same", async () => {
    fill();
    q.col(WARM).delete(COPY); // whether another memory has the id of a copy has to be read before anything goes
    const { DataSovereignty } = await import("../src/advanced-memory.js"), { COPY_MAY_BE_LEFT } = await import("../src/erasure.js"), deps = q.deps();
    const getPoint = async (c: string, x: string) => { if (c === WARM) throw new Error("Service internal error"); return deps.getPoint(c, x); };
    const r = await new DataSovereignty({ ...deps, getPoint } as any).cascadingDelete(A, "eu" as any);
    expect([r.gdpr_compliant, r.unfinished]).toEqual([false, COPY_MAY_BE_LEFT]);
  });
  it("a summary whose vector was not written is found by the repeat", async () => {
    fill();
    Object.assign(q.col(LT).get(SUM)!, { content: `[SUMMARIZED from 2 memories]\n\n[1] ${TEXT}\n\n---\n\n[2] another memory`, is_summary: true });
    const inner = globalThis.fetch, vectors: string[] = [];
    let down = true;
    globalThis.fetch = (async (url: any, init?: any) => {
      if (String(url).includes(`/collections/${LT}/points/vectors`)) {
        if (down) return new Response(JSON.stringify({ status: { error: "Service internal error" } }), { status: 500 });
        vectors.push(JSON.parse(init.body).points[0].id);
      }
      return inner(url, init);
    }) as typeof fetch;
    const r = await FORGET();
    expect(r.success).toBe(false);
    expect((r.errors as Json[]).map((e) => e.id)).toContain(SUM);
    down = false;
    expect((await FORGET()).success).toBe(true);
    expect(vectors).toContain(SUM);
    expect(left()).toEqual([]);
    globalThis.fetch = inner;
  });
  it("stays while a quote cannot be taken out, and the answer and the search name it", async () => {
    fill();
    q.failWrite = (c, op) => c === "causal_analysis" && op === "payload";
    const r = await FORGET();
    expect([r.success, r.removed, r.search_unfinished, shown()]).toEqual([false, true, true, []]);
    expect(r.message).toMatch(/^The delete is incomplete: the memory is removed, but the search for quotes in other records is not finished\. .*Repeat the delete/);
    expect([...q.col(OPEN_DELETES).values()].map((p) => p.memory_id)).toEqual([A]);
    const again = await FORGET();
    expect([again.success, q.col(OPEN_DELETES).size]).toEqual([false, 1]);
    const found = (await callTool("memory_forget", { mode: "search", query: "x" })).json as Json;
    expect(found.unfinished_deletes).toEqual([{ id: A, started_at: expect.any(String) }]);
    expect(JSON.stringify(found)).not.toContain(WORD);
    q.failWrite = null;
    const done = await FORGET();
    expect([done.success, done.finished, done.failed, left(), q.col(OPEN_DELETES).size]).toEqual([true, [A], [], [], 0]);
  });
  it("is named by the search however many there are, and a list that cannot be read says so", async () => {
    for (let n = 0; n < 230; n++) {
      q.col("audit_log").set(id(3000 + n), { action: "delete_started", timestamp: T, started_at: T, details: { memory_id: id(5000 + n), memory_ids: [] } });
      q.missing.delete(OPEN_DELETES);
      q.col(OPEN_DELETES).set(id(4000 + n), { memory_id: id(6000 + n), ids: [id(6000 + n)], started_at: T, mark: "m", texts: [] });
    }
    const search = async () => (await callTool("memory_forget", { mode: "search", query: "x" })).json as Json;
    const found = await search();
    expect([found.unfinished_deletes.length, found.unfinished_deletes_error]).toEqual([460, undefined]);
    for (const c of ["audit_log", OPEN_DELETES]) {
      q.failScroll = (x) => x === c;
      const r = await search();
      expect([r.unfinished_deletes, r.unfinished_deletes_error], c).toEqual([undefined, expect.stringMatching(/could not be read/)]);
    }
  });
  it("stays until the note can be written", async () => {
    fill();
    q.failWrite = (c, op, body) => c === "audit_log" && op === "put" && JSON.stringify(body).includes("delete_started");
    const r = await FORGET();
    expect([r.success, r.record_missing, shown(), q.col(OPEN_DELETES).size]).toEqual([false, true, [], 1]);
    q.failWrite = null;
    expect([(await FORGET()).success, left(), q.col(OPEN_DELETES).size, openNotes().length]).toEqual([true, [], 0, 0]);
  });
  it("is finished under the id of a copy too", async () => {
    fill();
    q.failWrite = (c) => c === "causal_analysis";
    await FORGET();
    q.failWrite = null;
    expect([(await FORGET(COPY)).success, left(), q.col(OPEN_DELETES).size]).toEqual([true, [], 0]);
  });
  it("of a delete from one collection names it, and only the same delete or a full one finishes it", async () => {
    q.col(HOT).set(A, { content: TEXT, project: "p", created_at: T });
    q.col(LT).set(B, { content: "another", project: "p", created_at: T, conflict_related_id: A, conflict_reason: `it says ${TEXT}` });
    const stop = () => { q.failWrite = (c, op) => c === LT && op === "payload"; };
    stop();
    expect((await FORGET(A, { collection: HOT })).success).toBe(false);
    expect(await openDeletes(q.deps())).toEqual([{ id: A, started_at: expect.any(String), ids: [A], collection: HOT }]);
    q.failWrite = null;
    await FORGET(A, { collection: WARM });
    expect(q.col(OPEN_DELETES).size).toBe(1);
    expect([(await FORGET(A, { collection: HOT })).success, left(), q.col(OPEN_DELETES).size]).toEqual([true, [], 0]);
    q.col(HOT).set(A, { content: TEXT, project: "p", created_at: T });
    q.col(LT).get(B)!.conflict_reason = `it says ${TEXT}`;
    stop();
    await FORGET(A, { collection: HOT });
    q.failWrite = null;
    expect([(await FORGET()).success, left(), q.col(OPEN_DELETES).size]).toEqual([true, [], 0]);
  });
  it("is removed only while it has the mark it was read with", async () => {
    const texts = (t: string) => [{ id: A, content: t }];
    const one = new OpenDelete(q.deps(), A, T), two = new OpenDelete(q.deps(), A, new Date().toISOString());
    await one.keep([A], texts("first"));
    await two.load();
    await one.keep([A], texts("second")); // after `two` has read it
    await two.keep([A], []);
    expect([...q.col(OPEN_DELETES).values()].map((p) => p.texts.map((t: Json) => t.content)).sort()).toEqual([["first"], ["first", "second"]]);
    expect(await two.close()).toBe(false); // it takes the rest in and must search again
    expect([two.texts.map((t) => t.content), two.startedAt]).toEqual([["first", "second"], T]);
    expect([await two.close(), await one.close(), q.col(OPEN_DELETES).size]).toEqual([true, true, 0]);
  });
  it("of its own run too: one that has another mark by now stays, and the run is not finished", async () => {
    const one = new OpenDelete(q.deps(), A, T);
    await one.keep([A], [{ id: A, content: "first" }]);
    const [own, p] = [...q.col(OPEN_DELETES)][0];
    q.onChange = (c, op) => { if (c === OPEN_DELETES && op === "delete") q.col(OPEN_DELETES).set(own, { ...p, mark: "another" }); };
    await expect(one.close()).rejects.toThrow(/could not be removed/);
    expect(q.col(OPEN_DELETES).get(own)?.mark).toBe("another");
  });
  it("two deletes of one memory at once both finish, at every point where the second one starts", async () => {
    const bad: string[] = [];
    for (let n = 1; n < 2000; n += FULL) {
      q.restore(); q = createQdrantStub(); q.install();
      fill();
      let count = 0, other: Promise<unknown> | null = null;
      const run = async () => { const r = await eraseMemory(A, q.deps()); const f = await finishErasure([r], q.deps(), ALL_ERASURE_COLLECTIONS, false); return r.errors.length + f.errors.length + r.still_present.length; };
      q.onChange = () => { if (++count === n) other = run(); };
      const first = await run();
      const second = await other;
      if (!other) break;
      if (first !== 0 || second !== 0 || left().length + q.col(OPEN_DELETES).size > 0) bad.push(`${n}: ${first} ${second} ${left()} ${q.col(OPEN_DELETES).size}`);
    }
    expect(bad).toEqual([]);
  }, 170_000);
});

describe("a collection", () => {
  // Read by a tool or shown on a page. A new collection belongs here or, when only the server's own code may read it, in INTERNAL_COLLECTIONS.
  const READABLE = new Set(`
    a2a_agents a2a_tasks agent_identities agent_marketplace audit_log benchmark_runs benchmarks bft_consensus causal_analysis claude_memories
    compiled_workflows compliance_dashboard consolidation_cycles constitutional_assessments constitutional_contracts cost_routing delegation_tokens
    dev_environments discovered_skills episodes federation_registry formal_verification heuristics learnings memories_cold memories_hot memories_warm
    memory_links meta_agent_assessments multimodal_artifacts nhi_lifecycle nhi_transitions obsidian_docs pheromone_trails predictive_patterns procedures
    process_knowledge red_team_campaigns sandbox_runs self_assessments semantic_diffs session_recordings short_term_memory sovereignty_zones swarm_runs
    task_specialization temporal_plans trajectories workflow_flows workflow_optimizations working_memory world_model`.trim().split(/\s+/));
  it("that the server names is known as readable or internal", () => {
    const named = new Set<string>();
    for (const f of readdirSync(new URL("../src/", import.meta.url)).filter((x) => x.endsWith(".ts"))) {
      const src = readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
      for (const m of src.matchAll(/COLLECTIONS?\b[^=\n]*= (?:Object\.freeze\()?\{([^}]*)\}/g)) for (const v of m[1].matchAll(/: *"([a-z0-9_]+)"/g)) named.add(v[1]);
      for (const m of src.matchAll(/COLLECTION\b[^=\n]*= "([a-z0-9_]+)"/g)) named.add(m[1]);
      for (const m of src.matchAll(/\/collections\/([a-z0-9_]+)|ensureCollection\("([a-z0-9_]+)"/g)) named.add(m[1] ?? m[2]);
    }
    named.add(OPEN_DELETES);
    expect([...named].filter((c) => !READABLE.has(c) && !INTERNAL_COLLECTIONS.includes(c)).sort()).toEqual([]);
  });
  it.each(INTERNAL_COLLECTIONS)("that is internal is refused as an argument of every tool: %s", async (c) => {
    for (const [tool, args] of [["memory_forget", { mode: "delete", memory_ids: [A], confirm: true, collection: c }], ["causal_debug", { operation: "find_alternatives", query_used: "x", collection: c }]] as const) expect((await callTool(tool, args)).text).toMatch(/not readable or writable by tools/);
  });
});
