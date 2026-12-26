// A merge and the deletes around it: whose text goes, whose stays, and that the answers say what is so.
// For one person and for a team. Hermetic: tests/helpers/two-people.ts.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT, cleanEnvironment, createStore, put, restoreEnvironment, serve, uuid, type Answer, type Server, type Store } from "./helpers/two-people.js";

type Json = Record<string, any>;
const MAIN = "claude_memories", HOT = "memories_hot", SEP = "\n\n---\n\n";
const [FOUR, FIVE, SIX, D] = [4, 5, 6, 40].map(uuid);
const TEXT: Record<string, string> = { [FOUR]: "deploy alpha four", [FIVE]: "deploy bravo five", [SIX]: "deploy charlie six" };
let store: Store, open: Server[] = [];
beforeEach(() => { cleanEnvironment(); store = createStore(); store.install(); });
afterEach(async () => { for (const s of open) await s.close(); open = []; store.restore(); restoreEnvironment(); });

const start = async (env: Record<string, string> = {}): Promise<Server> => { const s = await serve(env); open.push(s); return s; };
const memory = (content: string, more: Json = {}): Json => ({ content, type: "context", project: PROJECT, created_at: "2026-01-02T03:04:05.000Z", ...more });
const add = (id: string, more: Json = {}): void => put(store, MAIN, id, memory(TEXT[id]!, more));
const lt = (id: string): Json | undefined => store.col(MAIN).get(id);
const sha = (text: string): string => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const merge = (s: Server, ids: string[]): Promise<Answer> => {
  store.searchHits[MAIN] = ids;
  return s.call("memory_organize", { operation: "cluster", action: "merge", query: "deploy", min_cluster_size: 2, project: PROJECT });
};
const merged = async (s: Server, ids: string[]): Promise<string> => {
  const r = await merge(s, ids);
  expect(r.json, r.text).toMatchObject({ success: true });
  return r.json.merged_id;
};
const forget = (s: Server, ...ids: string[]): Promise<Answer> => s.call("memory_forget", { mode: "delete", confirm: true, memory_ids: ids });
/** Runs `f` once, right before the n-th delete in the main collection: a merge removes its originals one by one. */
const atRemoval = (n: number, f: () => unknown): void => {
  const inner = globalThis.fetch;
  let seen = 0;
  globalThis.fetch = (async (u: any, i?: any) => {
    if (String(u).includes(`/collections/${MAIN}/points/delete`) && ++seen === n) await f();
    return inner(u, i);
  }) as typeof fetch;
};
/** The merged memory that is in the store next to `others`. */
const theMerge = (...others: string[]): [string, Json] => {
  const left = [...store.col(MAIN)].filter(([id]) => !others.includes(id));
  expect(left).toHaveLength(1);
  return left[0]!;
};

describe("a merge of a merge whose original contains the separator", () => {
  it.each([1, 2, 3, 4, 5, 6, 50])("ten memories, one with %i separator lines, over three merges: a delete of one takes only its text", async (lines) => {
    const s = await start(), ids = Array.from({ length: 10 }, (_, i) => uuid(10 + i));
    const text = ids.map((_, i) => (i === 0 ? Array.from({ length: lines + 1 }, (_x, j) => `note zero, piece ${j}`).join(SEP) : `note number ${i} of ten`));
    ids.forEach((id, i) => put(store, MAIN, id, memory(text[i]!)));
    let last = await merged(s, [...ids]);
    for (const [id, more] of [[uuid(30), "a later note"], [uuid(31), "the last note"]] as const) {
      put(store, MAIN, id, memory(more));
      last = await merged(s, [last, id]);
    }
    for (const gone of [5, 0]) {
      const r = await forget(s, ids[gone]!);
      expect(r.json, r.text).toMatchObject({ success: true, deleted: [ids[gone]] });
      expect(r.json).not.toHaveProperty("other_text_removed");
      const kept = [...ids.keys()].filter((i) => i !== 5 && (gone === 5 || i !== 0));
      expect(lt(last)).toMatchObject({ content: [...kept.map((i) => text[i]), "a later note", "the last note"].join(SEP), source_ids: [...kept.map((i) => ids[i]), uuid(30), uuid(31)] });
    }
  });
  it.each([[FIVE, [FOUR, SIX]], [FOUR, [FIVE, SIX]]])("a delete of %s takes only its text", async (gone, kept) => {
    const s = await start(), text = { ...TEXT, [FOUR]: `deploy alpha four${SEP}and its second half` };
    for (const id of [FOUR, FIVE]) put(store, MAIN, id, memory(text[id]!));
    const M = await merged(s, [FOUR, FIVE]);
    add(SIX);
    const next = await merged(s, [M, SIX]);
    const r = await forget(s, gone);
    expect(lt(next)).toMatchObject({ content: kept.map((id) => text[id]).join(SEP), source_ids: kept });
    expect(r.json, r.text).toMatchObject({ success: true, deleted: [gone] });
    expect(r.json).not.toHaveProperty("other_text_removed");
  });

  /** As a version before this one stored it: M is one part. */
  const earlier = (more: string[] = [], marks: Json = {}): void => {
    const part = `deploy alpha four${SEP}and its second half${SEP}deploy bravo five`;
    put(store, MAIN, D, memory(`${part}${SEP}${TEXT[SIX]}`, {
      is_merged: true, source_ids: [uuid(30), SIX], section_sha256: [sha(part), sha(TEXT[SIX]!)],
      source_lineage: [{ id: uuid(30), original_ids: [FOUR, FIVE, ...more], made_from_several: true }], ...marks,
    }));
  };
  /** A delete of `id` that never goes on once the part is out of D. */
  const stopped = async (s: Server, id: string): Promise<void> => {
    const inner = globalThis.fetch;
    let dead = false, tell = (): void => {};
    const died = new Promise<void>((go) => { tell = go; });
    globalThis.fetch = (async (u: any, i?: any) => {
      if (!dead && lt(D)?.content === TEXT[SIX]) { dead = true; tell(); }
      return dead ? new Promise(() => {}) : inner(u, i);
    }) as typeof fetch;
    void forget(s, id).catch(() => {});
    await died;
    globalThis.fetch = inner;
  };
  it("made by an earlier version: a delete that stopped after it took the part out names them when it is repeated", async () => {
    const s = await start(), again = await start();
    earlier();
    add(FIVE);
    await stopped(s, FIVE);
    const records = [...store.col("open_deletes").values()].filter((p) => p.whole_parts);
    expect(records.map((p) => p.whole_parts)).toEqual([[{ collection: MAIN, id: D, part: uuid(30), of: [FOUR] }]]); // ids only
    const r = await forget(again, FIVE);
    expect(r.json, r.text).toMatchObject({ success: true, other_text_removed: [{ memory_id: FIVE, collection: "long_term", id: D, of: [FOUR] }] });
    expect(store.col("open_deletes").size).toBe(0);
    expect((await forget(again, FIVE)).json).not.toHaveProperty("other_text_removed"); // that delete is done
  });
  it("made by an earlier version: what the deleted memory was itself made from is not another memory", async () => {
    const s = await start(), M1 = uuid(20);
    for (const more of [[M1], [M1, uuid(21)]]) {
      store.empty();
      earlier(more);
      put(store, MAIN, M1, memory(`${TEXT[FOUR]}${SEP}${TEXT[FIVE]}`, { is_merged: true, source_ids: [FOUR, FIVE], section_sha256: [sha(TEXT[FOUR]!), sha(TEXT[FIVE]!)] }));
      const r = await forget(s, M1);
      expect(r.json, r.text).toMatchObject({ success: true, deleted: [M1], sources_not_deleted: { [M1]: [FOUR, FIVE] } });
      expect(lt(D)?.content).toBe(TEXT[SIX]);
      expect((r.json.other_text_removed ?? []).flatMap((x: Json) => x.of)).toEqual(more.slice(1));
    }
  });
  describe.each([
    ["a summary", { is_summary: true }, "summarized_from"],
    ["a cluster summary", { is_cluster_summary: true }, "member_ids"],
    ["a text with source_ids that is no merge", {}, "source_ids"],
  ])("made by an earlier version, from %s and its sources", (_name, marks, field) => {
    const S = uuid(22), NOT_DELETED = "were not deleted";
    /** S was merged with its sources FOUR and FIVE, and that merge again: one part. S still has a copy in the hot tier. */
    const summarized = (names: string[] = [FOUR, FIVE]): void => {
      const four = `deploy alpha four${SEP}and its second half`, own = "both of them in short", part = [own, four, TEXT[FIVE]].join(SEP);
      put(store, MAIN, D, memory(`${part}${SEP}${TEXT[SIX]}`, {
        is_merged: true, source_ids: [uuid(30), SIX], section_sha256: [sha(part), sha(TEXT[SIX]!)],
        source_lineage: [{ id: uuid(30), original_ids: [S, FOUR, FIVE], made_from_several: true }],
      }));
      put(store, HOT, S, memory(own, { ...marks, [field]: names, tier: "hot" }));
    };
    it("a delete of it names the sources whose text went too, and does not say that they are left", async () => {
      const s = await start();
      summarized();
      const r = await forget(s, S);
      expect(lt(D)).toMatchObject({ content: TEXT[SIX], source_ids: [SIX] });
      expect(r.json, r.text).toMatchObject({ success: true, deleted: [S], other_text_removed: [{ memory_id: S, collection: "long_term", id: D, of: [FOUR, FIVE] }] });
      expect(r.json).not.toHaveProperty("sources_not_deleted");
      expect(r.json.message).not.toContain(NOT_DELETED);
    });
    it("a source that is still a memory is not named as gone, and nothing is said of a merge", async () => {
      const s = await start();
      summarized();
      add(FIVE);
      const r = await forget(s, S);
      expect(r.json, r.text).toMatchObject({ success: true, other_text_removed: [{ id: D, of: [FOUR] }], sources_not_deleted: { [S]: [FIVE] } });
      expect(r.json.message).toContain(`The memories it was made from were not deleted: ${FIVE}.`);
      expect(r.json.message).not.toContain("A merge ");
      expect(lt(FIVE)?.content).toBe(TEXT[FIVE]);
    });
    it("a delete of it that stopped after it took the part out says the same when it is repeated", async () => {
      const s = await start(), again = await start();
      summarized();
      await stopped(s, S);
      const r = await forget(again, S);
      expect(r.json, r.text).toMatchObject({ success: true, other_text_removed: [{ memory_id: S, id: D, of: [FOUR, FIVE] }] });
      expect(r.json.message).not.toContain(NOT_DELETED);
      expect(store.col("open_deletes").size).toBe(0);
    });
    it("a delete of a merge that has it in it names its sources, and not the originals of the merge", async () => {
      const s = await start(), M1 = uuid(23);
      summarized();
      store.col(HOT).delete(S);
      const d = lt(D)!;
      put(store, MAIN, D, { ...d, source_lineage: [{ ...d.source_lineage[0], original_ids: [M1, S, uuid(24), FOUR, FIVE] }] });
      put(store, HOT, M1, memory(`both of them in short${SEP}another`, {
        is_merged: true, source_ids: [S, uuid(24)], section_sha256: [sha("both of them in short"), sha("another")],
        source_lineage: [{ id: S, original_ids: [FOUR, FIVE], made_from_several: true }],
      }));
      const r = await forget(s, M1);
      expect(r.json, r.text).toMatchObject({ success: true, deleted: [M1], other_text_removed: [{ id: D, of: [FOUR, FIVE] }], sources_not_deleted: { [M1]: [S, uuid(24)] } });
    });
  });
  it("in a team the answer is the same whether a teammate has a private memory with that id or not", async () => {
    const bob = await start({ BPM_PERSON: "bob" }), said: string[] = [];
    const of = (visibility: string): Json => ({ owner: "alice", owner_assurance: "self-declared", visibility });
    for (const there of [true, false]) {
      store.empty();
      earlier([], of("project"));
      add(FIVE, of("project"));
      if (there) add(FOUR, of("private"));
      const r = await forget(bob, FIVE);
      expect(r.json, r.text).toMatchObject({ success: true, other_text_removed: [{ id: D, of: [FOUR] }] });
      expect(r.json.message).toContain("You have no memory with that id.");
      expect(lt(FOUR)?.content).toBe(there ? TEXT[FOUR] : undefined);
      said.push(r.text);
    }
    expect(said[0]).toBe(said[1]);
  });
  it("made by an earlier version: the deleted text goes, and the answer names whose text went with it", async () => {
    const s = await start();
    earlier();
    const r = await forget(s, FIVE);
    expect(lt(D)).toMatchObject({ content: TEXT[SIX], source_ids: [SIX] });
    expect(r.json, r.text).toMatchObject({ success: true, other_text_removed: [{ memory_id: FIVE, collection: "long_term", id: D, of: [FOUR] }] });
    expect(r.json.message).toContain(`What it had there of ${FOUR} is gone`);
    expect(r.text).not.toContain("alpha four");
  });
  it("made by an earlier version: nothing is named that is still there, or is deleted by the same call", async () => {
    const s = await start();
    earlier();
    add(FOUR);
    const r = await forget(s, FIVE);
    expect(r.json, r.text).toMatchObject({ success: true, deleted: [FIVE] });
    expect(r.json).not.toHaveProperty("other_text_removed");
    expect(lt(FOUR)?.content).toBe(TEXT[FOUR]);
    store.empty();
    earlier();
    expect((await forget(s, FIVE, FOUR)).json).not.toHaveProperty("other_text_removed");
    store.empty();
    earlier();
    const all = await forget(s, uuid(30)); // the merged one itself: all of its text was meant
    expect(all.json, all.text).toMatchObject({ success: true, deleted: [uuid(30)] });
    expect(all.json).not.toHaveProperty("other_text_removed");
  });
});

describe("a delete of a merged memory that was merged again", () => {
  it("says which part stays because its memory is still there", async () => {
    const s = await start();
    add(FOUR); add(FIVE);
    put(store, HOT, FOUR, memory(TEXT[FOUR]!, { tier: "hot" }));
    const M = await merged(s, [FOUR, FIVE]);
    add(SIX);
    const next = await merged(s, [M, SIX]);
    const left = [{ memory_id: M, collection: "long_term", id: next, part_of: FOUR }];
    const r = await forget(s, M);
    expect(lt(next)?.source_ids).toEqual([FOUR, SIX]);
    expect(r.json, r.text).toMatchObject({ success: true, deleted: [M], parts_left: left });
    expect(r.json.message).toContain(`${next} keeps the part of ${FOUR}`);
    expect((await forget(s, M)).json).toMatchObject({ parts_left: left }); // a repeat, that removes nothing, says it too
    const both = await forget(s, M, FOUR);
    expect(both.json).not.toHaveProperty("parts_left");
    expect(lt(next)?.source_ids).toEqual([SIX]);
  });
  it("finds its parts also by an id the merged one had before it was moved", async () => {
    const s = await start(), before = uuid(9);
    const both = `${TEXT[FOUR]}${SEP}${TEXT[FIVE]}`;
    put(store, MAIN, D, memory(both, { is_merged: true, source_ids: [FOUR, FIVE], section_sha256: [sha(TEXT[FOUR]!), sha(TEXT[FIVE]!)], original_id: before, original_ids: [before] }));
    add(SIX);
    const next = await merged(s, [D, SIX]);
    await forget(s, before);
    expect(lt(next)).toMatchObject({ content: TEXT[SIX], source_ids: [SIX] });
  });
});

describe("the answer of a merge while its memories change", () => {
  it("says that the text of a memory is in it all the same when another merged memory brought it", async () => {
    const s = await start();
    add(FOUR); add(FIVE);
    const M = await merged(s, [FOUR, FIVE]);
    add(FOUR); add(FIVE); // as a merge that broke off leaves it
    atRemoval(1, () => { lt(FOUR)!.pinned = true; });
    const r = await merge(s, [M, FOUR, FIVE]);
    const [id, p] = theMerge(FOUR);
    expect(p.content).toContain(TEXT[FOUR]);
    expect(r.json, r.text).toMatchObject({ success: true, merged_id: id, changed_meanwhile: [FOUR], still_in_merge: [FOUR] });
    expect(r.json.message).toContain("still_in_merge");
    expect(r.json.message).not.toMatch(/not in the merge/);
  });
  it("leaves an edit of the merged memory, and says that the text of a pinned one is still in it", async () => {
    const s = await start();
    add(FOUR); add(FIVE);
    atRemoval(1, () => { lt(FIVE)!.pinned = true; const p = theMerge(FOUR, FIVE)[1]; p.content = `${p.content} (seen)`; });
    const r = await merge(s, [FOUR, FIVE]);
    expect(theMerge(FIVE)[1].content).toBe(`${TEXT[FOUR]}${SEP}${TEXT[FIVE]} (seen)`);
    expect(r.json, r.text).toMatchObject({ changed_meanwhile: [FIVE], still_in_merge: [FIVE] });
    expect(r.json.message).not.toMatch(/not in the merge/);
  });
  it("says of a memory that was moved whether its text is still in an edited merge", async () => {
    const s = await start();
    add(FOUR); add(FIVE);
    atRemoval(1, () => { store.col(MAIN).delete(FIVE); const p = theMerge(FOUR)[1]; p.content = `${p.content} (seen)`; });
    const r = await merge(s, [FOUR, FIVE]);
    expect(r.json, r.text).toMatchObject({ gone_meanwhile: [FIVE], still_in_merge: [FIVE] });
    expect(r.json.note).not.toMatch(/not in the merge/);
  });
  it("control: a pinned one that was taken out again is not in the merge, nor is what only it had", async () => {
    const s = await start();
    add(FOUR); add(SIX); add(FIVE, { sensitivity: "confidential" });
    atRemoval(1, () => { lt(FIVE)!.pinned = true; });
    const r = await merge(s, [FOUR, FIVE, SIX]);
    const [, p] = theMerge(FIVE);
    expect(p).toMatchObject({ content: `${TEXT[FOUR]}${SEP}${TEXT[SIX]}`, source_ids: [FOUR, SIX] });
    expect(p.sensitivity).not.toBe("confidential");
    expect(r.json, r.text).toMatchObject({ success: true, changed_meanwhile: [FIVE] });
    expect(r.json).not.toHaveProperty("still_in_merge");
    expect(r.json.message).toMatch(/not in the merge/);
  });
  it("names no merged memory that is gone, and is not a success then", async () => {
    const s = await start();
    add(FOUR); add(FIVE);
    atRemoval(2, () => { store.col(MAIN).delete(theMerge(FIVE)[0]); });
    const r = await merge(s, [FOUR, FIVE]);
    expect([...store.col(MAIN).keys()]).toEqual([]);
    expect(r.json, r.text).toMatchObject({ success: false, merge_gone: expect.any(String), originals_deleted: [FOUR, FIVE] });
    expect(r.json).not.toHaveProperty("merged_id");
  });
  it("leaves nothing behind when every memory changed", async () => {
    const s = await start();
    add(FOUR); add(FIVE);
    atRemoval(1, () => { for (const id of [FOUR, FIVE]) lt(id)!.pinned = true; });
    const r = await merge(s, [FOUR, FIVE]);
    expect([...store.col(MAIN).keys()].sort()).toEqual([FOUR, FIVE]);
    expect(r.json, r.text).toMatchObject({ success: false, memories_merged: 0, changed_meanwhile: [FOUR, FIVE] });
    expect(r.json).not.toHaveProperty("merged_id");
  });
});

describe("a delete takes a part out while the merge removes its originals, and others change", () => {
  it("what the delete took out does not come back, and what changed goes too", async () => {
    const s = await start();
    add(FOUR); add(FIVE); add(SIX);
    atRemoval(2, async () => { await forget(s, FOUR); lt(FIVE)!.pinned = true; });
    const r = await merge(s, [FOUR, FIVE, SIX]);
    expect(theMerge(FIVE)[1]).toMatchObject({ content: TEXT[SIX], source_ids: [SIX] });
    expect(r.json, r.text).toMatchObject({ success: true, changed_meanwhile: [FIVE] });
  });
  it("many that changed go in one step", async () => {
    const s = await start(), many = Array.from({ length: 12 }, (_, i) => uuid(20 + i));
    add(FOUR); add(SIX);
    for (const id of many) put(store, MAIN, id, memory(`deploy number ${id.slice(-2)}`));
    atRemoval(2, async () => { await forget(s, FOUR); for (const id of many) lt(id)!.pinned = true; });
    const r = await merge(s, [FOUR, ...many, SIX]);
    expect(r.isError, r.text).toBe(false);
    expect(theMerge(...many)[1]).toMatchObject({ content: TEXT[SIX], source_ids: [SIX] });
  });
  it("a merged text that shows no parts any more stays whole, and the answer is an error that names it", async () => {
    const s = await start();
    add(FOUR); add(FIVE); add(SIX);
    const edited = "deploy, all of it told in other words";
    atRemoval(2, async () => { await forget(s, FOUR); lt(FIVE)!.pinned = true; theMerge(FIVE, SIX)[1].content = edited; });
    const r = await merge(s, [FOUR, FIVE, SIX]);
    const [id, p] = theMerge(FIVE);
    expect(p.content).toBe(edited);
    expect(r.isError, r.text).toBe(true);
    expect(r.text).toContain(id);
    expect(r.text).toContain(FIVE);
  });
});

describe("in a team", () => {
  const owned = (visibility: string) => ({ owner: "alice", owner_assurance: "self-declared", visibility });
  const as = (person: string) => start({ BPM_PERSON: person });
  /** Alice's M (4 and 5), merged on into the memory that is returned second. */
  const twice = async (alice: Server, visibility: string): Promise<[string, string]> => {
    store.empty();
    add(FOUR, owned(visibility)); add(FIVE, owned(visibility));
    const M = await merged(alice, [FOUR, FIVE]);
    add(SIX, owned(visibility));
    return [M, await merged(alice, [M, SIX])];
  };
  const outsider = (): Promise<Server> => {
    const policy = join(mkdtempSync(join(tmpdir(), "merge-policy-")), "policy.json");
    writeFileSync(policy, JSON.stringify({ version: 1, name: "team", principals: { b: { grants: ["agent"], projects: ["beta"] } } }), { mode: 0o600 });
    return start({ BPM_PERSON: "bob", BPM_ACCESS_POLICY: policy, BPM_PRINCIPAL: "b", CLAUDE_PROJECT: "beta" });
  };

  it.each([["private", "alice"], ["project", "alice"], ["project", "bob"]])("a merged %s memory that was merged again is deleted by %s: its parts go", async (visibility, person) => {
    const alice = await as("alice"), who = person === "alice" ? alice : await as(person);
    const [M, next] = await twice(alice, visibility);
    const r = await forget(who, M);
    expect(r.json, r.text).toMatchObject({ success: true, deleted: [M], failed: [] });
    expect(lt(next)).toMatchObject({ content: TEXT[SIX], source_ids: [SIX], visibility });
  });
  it.each([["private", "a teammate"], ["project", "somebody without the project"]])("a merged %s memory that was merged again is not found by %s, and nothing changes", async (visibility, person) => {
    const alice = await as("alice"), bob = person === "a teammate" ? await as("bob") : await outsider();
    const [M, next] = await twice(alice, visibility);
    // The log of who called what is written for every call.
    const all = () => JSON.stringify(store.dump(), (k, v) => (k === "audit_log" ? Object.fromEntries(Object.entries(v as Json).filter(([, e]) => e.action !== "access")) : v));
    const before = all(), plain = (a: Answer, id: string) => a.text.replaceAll(id, "<id>").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>");
    const hidden = await forget(bob, M);
    expect(all()).toBe(before);
    expect(hidden.text).not.toContain(next);
    expect(hidden.text).not.toContain(FOUR);
    expect(plain(hidden, M)).toBe(plain(await forget(bob, uuid(99)), uuid(99)));
  });
  it.each(["private", "project"])("a delete of a merged %s memory that comes at any request of the next merge", async (visibility) => {
    const alice = await as("alice"), other = await as("alice");
    const inner = globalThis.fetch;
    let late = 0;
    for (let n = 1, ended = false; !ended; n++) {
      store.empty();
      add(FOUR, owned(visibility)); add(FIVE, owned(visibility));
      const M = await merged(alice, [FOUR, FIVE]);
      add(SIX, owned(visibility));
      for (let i = 0; i < 20; i++) await new Promise((go) => setImmediate(go)); // what the merge before still writes
      let seen = 0, answer: Promise<Answer> | undefined, there = false;
      globalThis.fetch = (async (u: any, i?: any) => {
        if (++seen === n) { there = lt(M) !== undefined; await (answer = forget(other, M)); }
        return inner(u, i);
      }) as typeof fetch;
      await merge(alice, [M, SIX]);
      globalThis.fetch = inner;
      ended = !answer;
      if (ended) break;
      const said = await answer!;
      if (!there) late++;
      const left = [...store.col(MAIN).values()].map((p) => p.content).join(SEP);
      expect(left, `request ${n}: ${said.text}`).not.toMatch(/alpha|bravo/);
      expect(left, `request ${n}`).toContain(TEXT[SIX]);
      expect(said.json.deleted, `request ${n}: ${said.text}`).toEqual([M]);
    }
    expect(late).toBeGreaterThan(0); // some came when only the new merged memory still named it
  }, 60_000);
});

describe("a memory is only said to be gone when no collection has it", () => {
  const S = uuid(22), PART = uuid(30), OWN = "both of them in short", NO_MEMORY = "You have no memory with that id";
  const LIMITS: Array<[string, Json]> = [["with `collection`", { collection: "long_term" }], ["without a limit", {}]];
  const ELSEWHERE = [HOT, "memories_warm", "memories_cold", "memory_quarantine"];
  const CASES = LIMITS.flatMap(([name, limit]) => ELSEWHERE.map((c) => [c, name, limit] as const));
  const del = (s: Server, id: string, limit: Json): Promise<Answer> => s.call("memory_forget", { mode: "delete", confirm: true, memory_ids: [id], ...limit });
  /** S, a summary of FOUR and FIVE; D has all three in one part, as a version before this one stored it. */
  const stored = (more: Json = {}): void => {
    const part = [OWN, TEXT[FOUR], TEXT[FIVE]].join(SEP);
    put(store, MAIN, S, memory(OWN, { is_summary: true, summarized_from: [FOUR, FIVE], ...more }));
    put(store, MAIN, D, memory(`${part}${SEP}${TEXT[SIX]}`, {
      is_merged: true, source_ids: [PART, SIX], section_sha256: [sha(part), sha(TEXT[SIX]!)],
      source_lineage: [{ id: PART, original_ids: [S, FOUR, FIVE], made_from_several: true }], ...more,
    }));
  };
  /** The store does not answer whether `c` has one of the sources until the returned function is called. */
  const unreadable = (c: string, ids: string[] = [FOUR, FIVE]): (() => void) => {
    const inner = globalThis.fetch;
    globalThis.fetch = (async (u: any, i?: any) => (new URL(String(u)).pathname === `/collections/${c}/points` && ids.includes(JSON.parse(i?.body ?? "{}").ids?.[0]) ? new Response("{}", { status: 500 }) : inner(u, i))) as typeof fetch;
    return () => { globalThis.fetch = inner; };
  };

  it.each(CASES)("a source in %s, a delete %s: only the other one is gone", async (where, _name, limit) => {
    const s = await start();
    stored();
    put(store, where, FOUR, memory(TEXT[FOUR]!));
    const r = await del(s, S, limit);
    expect(r.json, r.text).toMatchObject({ success: true, deleted: [S], other_text_removed: [{ memory_id: S, collection: "long_term", id: D, of: [FIVE] }], sources_not_deleted: { [S]: [FOUR] } });
    expect(r.json.message).toContain(`What it had there of ${FIVE} is gone. ${NO_MEMORY}`);
    expect(lt(D)?.content).toBe(TEXT[SIX]);
    expect(store.col(where).get(FOUR)?.content).toBe(TEXT[FOUR]);
  });
  it.each(LIMITS)("both sources in other collections, a delete %s: nothing is gone", async (_name, limit) => {
    const s = await start();
    stored();
    put(store, HOT, FOUR, memory(TEXT[FOUR]!)); put(store, "memories_warm", FIVE, memory(TEXT[FIVE]!));
    const r = await del(s, S, limit);
    expect(r.json, r.text).toMatchObject({ success: true, sources_not_deleted: { [S]: [FOUR, FIVE] } });
    expect(r.json).not.toHaveProperty("other_text_removed");
    expect(r.text).not.toContain(NO_MEMORY);
  });
  it.each(CASES)("%s cannot be read, a delete %s: that is not \"gone\", and the repeat says what is so", async (where, _name, limit) => {
    const s = await start();
    stored();
    const readable = unreadable(where);
    const r = await del(s, S, limit);
    expect(r.json, r.text).toMatchObject({ success: false });
    expect(r.json).not.toHaveProperty("other_text_removed");
    expect(r.json).not.toHaveProperty("sources_not_deleted"); // nor is it "not deleted"
    expect(r.text).not.toContain(NO_MEMORY);
    readable();
    put(store, where, FOUR, memory(TEXT[FOUR]!));
    const again = await del(s, S, limit);
    expect(again.json, again.text).toMatchObject({ success: true, other_text_removed: [{ id: D, of: [FIVE] }] });
  });
  it.each(CASES)("a part whose memory is in %s stays, a delete %s, and is named", async (where, _name, limit) => {
    const s = await start(), M = uuid(20);
    put(store, MAIN, M, memory(`${TEXT[FOUR]}${SEP}${TEXT[FIVE]}`, { is_merged: true, source_ids: [FOUR, FIVE], section_sha256: [sha(TEXT[FOUR]!), sha(TEXT[FIVE]!)] }));
    put(store, MAIN, D, memory(`${TEXT[FOUR]}${SEP}${TEXT[SIX]}`, { is_merged: true, source_ids: [FOUR, SIX], section_sha256: [sha(TEXT[FOUR]!), sha(TEXT[SIX]!)], source_lineage: [{ id: FOUR, original_ids: [M] }] }));
    put(store, where, FOUR, memory(TEXT[FOUR]!));
    const r = await del(s, M, limit);
    expect(r.json, r.text).toMatchObject({ success: true, parts_left: [{ memory_id: M, collection: "long_term", id: D, part_of: FOUR }] });
    expect(lt(D)?.source_ids).toEqual([FOUR, SIX]);
  });
  it.each(CASES)("a merged text that cannot be split, the other memory in %s: a delete %s does not say that it is only there", async (where, _name, limit) => {
    const s = await start();
    put(store, MAIN, FIVE, memory(TEXT[FIVE]!));
    put(store, MAIN, D, memory("an edited text of the two", { is_merged: true, source_ids: [FOUR, FIVE] }));
    put(store, where, FOUR, memory(TEXT[FOUR]!));
    const r = await del(s, FIVE, limit);
    expect(r.json, r.text).toMatchObject({ success: true });
    expect(r.json).not.toHaveProperty("merged_to_check");
    expect(lt(D)).toBeUndefined();
    expect(store.col(where).get(FOUR)?.content).toBe(TEXT[FOUR]);
  });
  const ONLY_THERE = "One of these memories exists only there", NOT_READ = "It could not be read whether the other memories still exist, so nothing was removed from it. Repeat this delete.";
  const edited = (ids: string[], more: Json = {}): void => {
    put(store, MAIN, FIVE, memory(TEXT[FIVE]!, more));
    put(store, MAIN, D, memory("an edited text of them", { is_merged: true, source_ids: ids, ...more }));
  };
  it.each(CASES)("a merged text that cannot be split, %s cannot be read: a delete %s says only that, and the repeat finishes", async (where, _name, limit) => {
    const s = await start();
    edited([FOUR, FIVE]);
    put(store, where, FOUR, memory(TEXT[FOUR]!));
    const readable = unreadable(where, [FOUR]);
    const r = await del(s, FIVE, limit);
    expect(r.json, r.text).toMatchObject({ success: false, merged_to_check: [{ memory_id: FIVE, collection: "long_term", id: D, not_read: true }] });
    expect(r.json.message).toContain(`INCOMPLETE. Not finished: ${D} was merged`);
    expect(r.json.message).toContain(NOT_READ);
    expect(r.text).not.toMatch(/exists only there|Store the part|delete the merged|delete this merged/);
    expect(lt(D)?.content).toBe("an edited text of them");
    readable();
    const again = await del(s, FIVE, limit);
    expect(again.json, again.text).toMatchObject({ success: true });
    expect(again.json).not.toHaveProperty("merged_to_check");
    expect(lt(D)).toBeUndefined();
    expect(store.col(where).get(FOUR)?.content).toBe(TEXT[FOUR]);
  });
  it("cascading_delete says the same", async () => {
    const s = await start();
    edited([FOUR, FIVE]);
    unreadable(HOT, [FOUR]);
    const r = await s.call("data_sovereignty", { operation: "cascading_delete", memory_id: FIVE, jurisdiction: "us" });
    expect(r.json.unfinished, r.text).toContain(NOT_READ);
    expect(r.text).not.toMatch(/exists only there|Store the part|delete the merged|delete this merged/);
    expect(lt(D)?.content).toBe("an edited text of them");
  });
  it.each([[[FOUR, SIX, FIVE]], [[SIX, FOUR, FIVE]]])("one of the others is gone and one could not be read (%j): the text is kept for the one that is gone", async (ids) => {
    const s = await start();
    edited(ids);
    unreadable(HOT, [FOUR]);
    const r = await del(s, FIVE, {});
    expect(r.json, r.text).toMatchObject({ success: false });
    expect(r.json.merged_to_check).toEqual([{ memory_id: FIVE, collection: "long_term", id: D }]);
    expect(r.json.message).toContain(`${ONLY_THERE}, so nothing was removed from it. Store the part you want to keep`);
    expect(r.json.message).not.toContain(NOT_READ);
    expect(lt(D)?.content).toBe("an edited text of them");
  });
  it.each(LIMITS.flatMap(([name, limit]) => [false, true].map((broken) => [name, broken, limit] as const)))("in a team, a merged text that cannot be split, a delete %s, the store in trouble: %s: a teammate's private memory changes nothing", async (_name, broken, limit) => {
    const bob = await start({ BPM_PERSON: "bob" }), said: string[] = [];
    const of = (visibility: string): Json => ({ owner: "alice", owner_assurance: "self-declared", visibility });
    for (const there of [false, true]) {
      store.empty();
      edited([FOUR, FIVE], of("project"));
      if (there) put(store, HOT, FOUR, memory(TEXT[FOUR]!, of("private")));
      const readable = broken ? unreadable(HOT, [FOUR]) : () => undefined;
      const r = await del(bob, FIVE, limit);
      readable();
      expect(r.json, r.text).toMatchObject({ success: false, merged_to_check: [{ id: D }] });
      expect(r.json.message).toContain(broken ? NOT_READ : ONLY_THERE);
      said.push(r.text);
    }
    expect(said[1]).toBe(said[0]);
  });
  it.each(CASES)("a copy whose source is in %s: a delete of the copy %s leaves the source its part", async (where, _name, limit) => {
    const s = await start(), COPY = uuid(25);
    put(store, MAIN, COPY, memory(TEXT[FOUR]!, { source_memory_id: FOUR, original_id: FOUR }));
    put(store, MAIN, D, memory(`${TEXT[FOUR]}${SEP}${TEXT[SIX]}`, { is_merged: true, source_ids: [FOUR, SIX], section_sha256: [sha(TEXT[FOUR]!), sha(TEXT[SIX]!)] }));
    put(store, where, FOUR, memory(TEXT[FOUR]!));
    const r = await del(s, COPY, limit);
    expect(r.json, r.text).toMatchObject({ success: true, deleted: [COPY] });
    expect(lt(D)?.source_ids).toEqual([FOUR, SIX]);
  });
  it.each(LIMITS)("in a team, a delete %s says the same whether a teammate has a private memory with that id or not", async (_name, limit) => {
    const bob = await start({ BPM_PERSON: "bob" }), said: string[] = [];
    const of = (visibility: string): Json => ({ owner: "alice", owner_assurance: "self-declared", visibility });
    for (const where of [undefined, ...ELSEWHERE]) {
      store.empty();
      stored(of("project"));
      if (where) put(store, where, FOUR, memory(TEXT[FOUR]!, of("private")));
      const r = await del(bob, S, limit);
      expect(r.json, r.text).toMatchObject({ success: true, other_text_removed: [{ id: D, of: [FOUR, FIVE] }] });
      if (where) expect(store.col(where).get(FOUR)?.content).toBe(TEXT[FOUR]);
      said.push(r.text);
    }
    expect(new Set(said).size).toBe(1);
  });
});
