// The wording a memory had before an edit is kept beside the audit log and is private to the owner of that memory. A
// delete by a teammate looks at the wordings of the memories it deletes, and at no other one of somebody else
// (docs/TEAM-MEMORY.md, "Copies").
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROJECT, cleanEnvironment, createStore, put, restoreEnvironment, serve, uuid, type Server, type Store } from "./helpers/two-people.js";

type Json = Record<string, any>;
const MAIN = "claude_memories", HOT = "memories_hot", EW = "earlier_wordings";
const TEXT = "the greenhouse key hangs behind the blue door of the old harbour office";
const HIS = uuid(1), HERS = uuid(2), HER_WORDING = uuid(3), HIS_WORDING = uuid(4);
let store: Store, bob: Server;
beforeEach(async () => { cleanEnvironment(); store = createStore(); store.install(); bob = await serve({ BPM_PERSON: "bob" }); });
afterEach(async () => { await bob.close(); store.restore(); restoreEnvironment(); });

const of = (owner: string, more: Json): Json => ({ project: PROJECT, created_at: "2026-01-02T03:04:05.000Z", owner, owner_assurance: "self-declared", visibility: "private", ...more });
const wording = (owner: string, memory: string, from: string): Json =>
  of(owner, { content: undefined, action: "dashboard_edit", timestamp: "2026-01-03T00:00:00.000Z", details: { memory_id: memory, changes: { content: { from } } } });

describe("a delete by a teammate", () => {
  beforeEach(() => {
    store.missing.delete(EW);
    // His memory is in two collections, and the delete is for one of them: the id is still his to look at afterwards.
    for (const c of [MAIN, HOT]) put(store, c, HIS, of("bob", { content: TEXT, type: "context" }));
    put(store, MAIN, HERS, of("alice", { content: "it says something else now", type: "context" }));
  });
  const forget = () => bob.call("memory_forget", { mode: "delete", confirm: true, memory_ids: [HIS], collection: "long_term" });

  it("leaves a private earlier wording of another memory as it was, and does not name it", async () => {
    put(store, EW, HER_WORDING, wording("alice", HERS, `she wrote that ${TEXT} since May`));
    const before = structuredClone(store.col(EW).get(HER_WORDING));
    const r = await forget();
    expect(r.isError, r.text).toBe(false);
    expect(store.col(MAIN).has(HIS)).toBe(false);
    expect(store.col(EW).get(HER_WORDING)).toEqual(before);
    expect(r.text).not.toContain(HERS);
    expect(r.text).not.toContain(HER_WORDING);
  });

  it("removes the earlier wording of the memory it deletes, and does not rewrite it before", async () => {
    put(store, EW, HIS_WORDING, wording("bob", HIS, `he wrote that ${TEXT} since May`));
    const ops: string[] = [];
    store.onChange = (c, op) => { if (c === EW) ops.push(op); };
    const r = await bob.call("memory_forget", { mode: "delete", confirm: true, memory_ids: [HIS] });
    expect(r.isError, r.text).toBe(false);
    expect(store.col(EW).size).toBe(0);
    expect(ops).toEqual(["delete"]);
  });

  it("does not say that a part of the text is in one", async () => {
    put(store, EW, HER_WORDING, wording("alice", HERS, "the greenhouse key hangs on a nail"));
    const r = await forget();
    expect(r.isError, r.text).toBe(false);
    expect(r.text).not.toContain(HER_WORDING);
  });

  it("still takes the text out of a wording of his own", async () => {
    put(store, EW, HIS_WORDING, wording("bob", uuid(5), `he wrote that ${TEXT} since May`));
    const r = await forget();
    expect(r.isError, r.text).toBe(false);
    expect(JSON.stringify(store.col(EW).get(HIS_WORDING) ?? {})).not.toContain("greenhouse");
  });
});
