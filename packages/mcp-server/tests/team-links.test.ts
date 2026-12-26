// Team mode: a link that a teammate made is hidden, and making the same link does not show that theirs exists.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROJECT, cleanEnvironment, createStore, put, restoreEnvironment, serve, uuid, type Answer, type Store } from "./helpers/two-people.js";
import { uuid5Id } from "../src/memgraph-link-import.js";

const MAIN = "claude_memories", LINKS = "memory_links";
const [A, B] = [uuid(1), uuid(2)];
let store: Store;
beforeEach(() => {
  cleanEnvironment(); store = createStore(); store.install();
  for (const id of [A, B]) put(store, MAIN, id, { content: `shared text ${id}`, type: "fact", project: PROJECT, owner: "alice", visibility: "project" });
});
afterEach(() => { store.restore(); restoreEnvironment(); });

const as = async (env: Record<string, string>, tool: string, args: Record<string, unknown>): Promise<Answer> => {
  const s = await serve(env);
  try { return await s.call(tool, args); } finally { await s.close(); }
};
const LINK = { node_type: "memory", node_id: A, edges: [{ target_id: B, relationship: "related" }] };
const ORGANIZE = { operation: "link", source_id: A, target_id: B, relationship: "related" };

describe("the same link by two people", () => {
  it.each([["graph_store", LINK], ["memory_organize", ORGANIZE]] as const)("%s answers the second as it answers the first", async (tool, args) => {
    const alice = await as({ BPM_PERSON: "alice" }, tool, args);
    expect(alice.isError, alice.text).toBe(false);
    const hers = structuredClone([...store.col(LINKS)]);
    expect(hers).toHaveLength(1);
    const bob = await as({ BPM_PERSON: "bob" }, tool, args);
    expect(bob.isError, bob.text).toBe(false);
    const blank = (t: string): string => t.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<id>");
    expect(blank(bob.text)).toBe(blank(alice.text));
    expect([...store.col(LINKS)].filter(([id]) => id === hers[0][0])).toEqual(hers);
    expect([...store.col(LINKS).values()].map((p) => p.owner).sort()).toEqual(["alice", "bob"]);
    // The other's id does not follow from what both know.
    expect(store.col(LINKS).has(uuid5Id(A, "related", B))).toBe(false);
  });

  it("a link of the same person is still skipped", async () => {
    await as({ BPM_PERSON: "bob" }, "graph_store", LINK);
    expect((await as({ BPM_PERSON: "bob" }, "graph_store", LINK)).json).toMatchObject({ edges_created: 0, edges_existing: 1 });
    expect(store.col(LINKS).size).toBe(1);
  });

  it("one-person use keeps the id it had", async () => {
    for (const id of [A, B]) store.col(MAIN).set(id, { content: "text", type: "fact", project: PROJECT });
    await as({}, "graph_store", LINK);
    expect([...store.col(LINKS).keys()]).toEqual([uuid5Id(A, "related", B)]);
  });
});
