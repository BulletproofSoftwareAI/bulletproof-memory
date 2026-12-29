// What a person with a key of their own may replace, and what the answers about other people's records say.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DASHBOARD, MAIN, owned, personBridge } from "./helpers/person-bridge.js";
import { PROJECT, put, uuid } from "./helpers/two-people.js";

type Json = Record<string, any>;
const PG = { CLAUDE_MEMORY_PG_USER: "u", CLAUDE_MEMORY_PG_DB: "d", CLAUDE_MEMORY_PG_PASSWORD: "p", CLAUDE_MEMORY_PG_HOST: "127.0.0.1", CLAUDE_MEMORY_PG_PORT: "1" };
const b = personBridge({
  alice: { grants: ["read", "write"], person: "alice" },
  "bella-dashboard": { grants: DASHBOARD, person: "bella", sign_in: true, projects: ["beta"] },
});
const OLD = uuid(1), main = (id: string): Json => b.store.col(MAIN).get(id) as Json;
const store = (more: Json = {}) => b.ask("alice", "/tools/call", { tool: "memory_store", args: { content: "the new text", type: "context", project: PROJECT, supersedes: OLD, ...more } });
const unowned = { content: "from before the team", type: "context", project: PROJECT }, declared = { owner_assurance: "self-declared" };

describe("a person with a key replaces a memory", () => {
  it.each<[string, Json]>([
    ["stored with the key", owned("alice", "private")], ["stored over stdio", owned("alice", "private", declared)], ["without an owner, given to them by the operator", unowned],
  ])("of their own: %s", async (_what, old) => {
    await b.start(true, { BPM_UNOWNED_OWNER: "alice" });
    put(b.store, MAIN, OLD, old);
    const answer = await store();
    expect(answer.status, answer.text).toBe(200);
    expect(main(OLD).status, answer.text).toBe("superseded");
    expect(main(main(OLD).superseded_by)).toMatchObject({ content: "the new text", owner: "alice", owner_assurance: "verified", visibility: "private" });
  });

  it.each<[string, Json, Json]>([
    ["their own shared one by a private one", owned("alice", "project"), {}], ["a teammate's shared one by a private one", owned("bob", "project"), {}],
    ["their private one by a shared one", owned("alice", "private"), { visibility: "project" }], ["one stored over stdio by a shared one", owned("alice", "private", declared), { visibility: "project" }],
    ["one without an owner by a shared one", unowned, { visibility: "project" }],
  ])("not %s, and the reason is true", async (_what, old, more) => {
    await b.start(true, { BPM_UNOWNED_OWNER: "alice" });
    put(b.store, MAIN, OLD, old);
    const before = structuredClone(main(OLD));
    const answer = await store(more);
    expect(answer.text).toContain(`a memory can replace only one that the same people see: ${OLD}`);
    expect(main(OLD)).toEqual(before);
    expect(b.store.col(MAIN).size).toBe(1);
  });

  it.each<[string, Json]>([["nobody's", unowned], ["a teammate's private one", owned("bob", "private")]])("%s is answered like one that does not exist", async (_what, old) => {
    await b.start(true);
    put(b.store, MAIN, OLD, old);
    const before = structuredClone(main(OLD));
    expect((await store()).text).toContain(`no memory with id ${OLD}`);
    expect(main(OLD)).toEqual(before);
  });
});

describe("a summary of a memory with a retired copy", () => {
  it.each([["one-person use", false], ["a team", true]])("is not kept, and the answer says retired: %s", async (_what, team) => {
    await b.start(false, team ? { BPM_PERSON: "alice" } : {});
    const memory = team ? owned("alice", "private", declared) : unowned;
    put(b.store, "short_term_memory", OLD, memory);
    put(b.store, "memories_warm", OLD, { ...memory, status: "retired" });
    const answer = (await b.server.call("memory_summarize", { memory_ids: [OLD], tier: "short_term" })).text;
    expect(answer).toContain("every source is retired, held in quarantine or being deleted; no summary was kept");
    expect([...b.store.col("short_term_memory").keys()]).toEqual([OLD]);
  });
});

describe("rows of the Postgres cold tier that the person does not see", () => {
  let rows: Json[];
  beforeEach(() => { rows = []; });
  afterEach(async () => { (await import("../src/postgres-cold.js")).setPoolForTests(null); });
  const pool = async (): Promise<typeof import("../src/postgres-cold.js")> => {
    const cold = await import("../src/postgres-cold.js");
    // Gives every row that is asked for, whatever the condition on the owner says: the second check is what is tested.
    const query = async (sql: string, values: any[] = []): Promise<Json> => {
      if (!/^SELECT .*memories_cold/.test(sql)) return { rows: [], rowCount: 0 };
      const found = sql.includes("?|") && sql.includes("LIMIT") ? rows.filter((r) => r.id >= values[1]).slice(0, values[2]) : sql.includes("?|") ? rows : [];
      return { rows: found, rowCount: found.length };
    };
    cold.setPoolForTests({ connect: async () => ({ query, release: () => {} }), query, on: () => {}, end: async () => {} } as never);
    return cold;
  };

  it("do not stop a delete, which would tell that they are there", async () => {
    await b.start(true, PG);
    await pool();
    put(b.store, MAIN, OLD, owned("alice", "project", { project: "beta" }));
    rows = [{ id: uuid(2), content: "hidden", payload: owned("alice", "private", { source_memory_id: OLD }) }];
    const answer = await b.ask("bella-dashboard", "/memory/change", { action: "forget", id: OLD });
    expect(answer.text).not.toContain("A copy of this memory");
    expect(answer.status, answer.text).toBe(200);
    expect(main(OLD)).toBeUndefined();
  });

  it("are left out of a page, and the rows after them are still found", async () => {
    await b.start(true, PG);
    const cold = await pool(), { withViewerSource } = await import("../src/visibility.js");
    const as = <T>(fn: () => T): T => withViewerSource(() => ({ team: true, person: { id: "bella", assurance: "verified" }, projects: ["beta"] }), fn);
    rows = [1, 2, 3, 4, 5].map((n) => ({ id: uuid(n), content: `row ${n}`, payload: owned(n === 5 ? "bella" : "alice", "private", { original_id: uuid(9) }) }));
    expect((await as(() => cold.coldPointsWith(["original_id"], 2))).map((r) => r.id)).toEqual([uuid(5)]);
    rows = rows.slice(0, 4);
    expect(await as(() => cold.coldPointsWith(["original_id"], 2))).toEqual([]);
  });
});
