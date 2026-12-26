// memory_share switches a stored memory between private and shared with its project. Only the owner
// can; for everybody else the memory does not exist. After it is taken back, no copy that the server
// made of it is left for teammates to read, or the answer says what is left.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT, cleanEnvironment, createStore, put, restoreEnvironment, serve, uuid, type Answer, type Server, type Store } from "./helpers/two-people.js";
import { noteId } from "../src/deletion-note.js";

type Json = Record<string, any>;
const MAIN = "claude_memories", HOT = "memories_hot", WARM = "memories_warm", SHORT = "short_term_memory", WORK = "working_memory", HELD = "memory_quarantine", AUDIT = "audit_log";
const ID = uuid(1), OLD = uuid(2), COPY = uuid(3), SUM = uuid(4), SUM2 = uuid(5), HIS = uuid(6), HIS2 = uuid(7), NONE = uuid(9);
const TEXT = "the pager code is zebrafish-nine";
let store: Store, alice: Server, bob: Server;
let extra: Server[] = [];
beforeEach(async () => {
  cleanEnvironment();
  store = createStore();
  store.install();
  alice = await serve({ BPM_PERSON: "alice" });
  bob = await serve({ BPM_PERSON: "bob" });
  extra = [];
});
afterEach(async () => { for (const s of [alice, bob, ...extra]) await s.close(); store.restore(); restoreEnvironment(); });
const also = async (env: Record<string, string>): Promise<Server> => { const s = await serve(env); extra.push(s); return s; };

const mem = (owner: string, visibility: string, more: Json = {}): Json =>
  ({ content: TEXT, type: "context", project: PROJECT, created_at: "2026-01-02T03:04:05.000Z", owner, owner_assurance: "self-declared", visibility, ...more });
const share = (s: Server, id: string, visibility: string): Promise<Answer> => s.call("memory_share", { memory_id: id, visibility });
const at = (collection: string, id: string): Json => store.col(collection).get(id) as Json;
const switches = (): Json[] => [...store.col(AUDIT).values()].filter((p) => (p as Json).action === "visibility_change") as Json[];
/** What bob gets for the words of the memory, from recall and from search. */
const bobReads = async (): Promise<string> => (await bob.call("memory_recall", { query: "pager code", limit: 10 })).text + (await bob.call("memory_forget", { mode: "search", query: "pager code" })).text;

describe("the owner", () => {
  it("shares a private memory and takes it back", async () => {
    put(store, MAIN, ID, mem("alice", "private"));
    expect(await bobReads()).not.toContain("zebrafish");
    const shared = await share(alice, ID, "project");
    expect(shared.isError, shared.text).toBe(false);
    expect(shared.json).toMatchObject({ success: true, memory_id: ID, visibility: "project", project: PROJECT, changed: [{ collection: MAIN, id: ID }] });
    expect(await bobReads()).toContain("zebrafish");
    const back = await share(alice, ID, "private");
    expect(back.json).toMatchObject({ success: true, visibility: "private", changed: [{ collection: MAIN, id: ID }] });
    expect(await bobReads()).not.toContain("zebrafish");
    expect(at(MAIN, ID)).toMatchObject({ content: TEXT, owner: "alice", owner_assurance: "self-declared", visibility: "private" });
  });

  it("is told what private means, and that teammates may have kept what they read", async () => {
    put(store, MAIN, ID, mem("alice", "project"));
    const { json } = await share(alice, ID, "private");
    expect(json.note).toContain("Private means hidden from teammates, not encrypted: whoever runs the memory server, and anyone with the store's keys or a backup, can read it.");
    expect(json.note).toMatch(/Teammates may have read it/);
  });

  it("can repeat it: nothing changes, and the answer is a success", async () => {
    put(store, MAIN, ID, mem("alice", "private"));
    const before = structuredClone(at(MAIN, ID));
    expect((await share(alice, ID, "private")).json).toMatchObject({ success: true, changed: [] });
    expect(at(MAIN, ID)).toEqual(before);
  });

  it("finds a memory that was moved by the id it had", async () => {
    put(store, MAIN, ID, mem("alice", "private", { original_id: OLD, original_ids: [OLD] }));
    expect((await share(alice, OLD, "project")).json).toMatchObject({ success: true, changed: [{ collection: MAIN, id: ID }] });
    expect(at(MAIN, ID).visibility).toBe("project");
  });

  it("leaves an entry in the audit log, private to them and without the text", async () => {
    put(store, MAIN, ID, mem("alice", "private"));
    await share(alice, ID, "project"); await share(alice, ID, "private");
    expect(switches().map((e) => [e.owner, e.visibility, e.details.memory_id, e.details.from, e.details.to])).toEqual([
      ["alice", "private", ID, "private", "project"], ["alice", "private", ID, "project", "private"]]);
    expect(JSON.stringify(switches())).not.toContain("zebrafish");
  });
});

describe("everybody else gets the answer for an id that does not exist", () => {
  const same = async (s: Server): Promise<void> => {
    const before = store.dump();
    for (const to of ["project", "private"]) {
      const answer = await share(s, ID, to), absent = await share(s, NONE, to);
      expect(answer.isError).toBe(true);
      expect(answer.text).toContain(`no memory with id ${ID}`);
      expect(answer.text.replaceAll(ID, "<id>")).toBe(absent.text.replaceAll(NONE, "<id>"));
    }
    expect(store.dump()).toEqual({ ...store.dump(), ...before }); // no change, no note, no audit entry
    expect([store.col(AUDIT).size, store.col(AUDIT).has(noteId(ID))]).toEqual([0, false]);
  };

  it.each(["private", "project"])("a teammate, for a %s memory", async (visibility) => { put(store, MAIN, ID, mem("alice", visibility)); await same(bob); });
  it("a teammate with a preloaded copy of it", async () => {
    put(store, MAIN, ID, mem("alice", "project"));
    put(store, WORK, HIS, mem("bob", "private", { original_id: ID, original_ids: [ID], source_memory_id: ID, copied_ids: [ID] }));
    await same(bob);
  });
  it("someone who only declares the name of a verified person", async () => { put(store, MAIN, ID, mem("alice", "private", { owner_assurance: "verified" })); await same(alice); });
  it("a memory without an owner, until somebody is named for these", async () => {
    const { owner: _o, owner_assurance: _a, visibility: _v, ...old } = mem("", "");
    put(store, MAIN, ID, old);
    await same(alice);
    const named = await also({ BPM_PERSON: "alice", BPM_UNOWNED_OWNER: "alice" });
    expect((await share(named, ID, "project")).json).toMatchObject({ success: true, visibility: "project" });
    expect(at(MAIN, ID)).toMatchObject({ owner: "alice", owner_assurance: "self-declared", visibility: "project" });
    expect(await bobReads()).toContain("zebrafish");
  });
});

describe("sharing", () => {
  it("covers the copies with the same text, and no other", async () => {
    put(store, MAIN, ID, mem("alice", "private"));
    put(store, HOT, ID, mem("alice", "private"));
    put(store, WARM, COPY, mem("alice", "private", { original_id: ID, original_ids: [ID] }));
    put(store, WORK, OLD, mem("alice", "private", { source_memory_id: ID, content: `${TEXT}, and the spare is 4711` }));
    put(store, HELD, uuid(8), mem("alice", "private", { original_id: ID, quarantine_status: "quarantined" }));
    const { json } = await share(alice, ID, "project");
    expect(json.stays_private).toHaveLength(2);
    expect([at(MAIN, ID), at(HOT, ID), at(WARM, COPY), at(WORK, OLD), at(HELD, uuid(8))].map((p) => p.visibility)).toEqual(["project", "project", "project", "private", "private"]);
  });

  it("does not share the texts made from it, nor the preview of a memory it replaced", async () => {
    put(store, MAIN, ID, mem("alice", "private", { supersedes: [OLD], previously: [{ id: OLD, preview: "the old code was walrus-two" }] }));
    put(store, MAIN, SUM, mem("alice", "private", { summarized_from: [ID], is_summary: true, content: "summary" }));
    await share(alice, ID, "project");
    expect(JSON.stringify(at(MAIN, ID))).not.toContain("walrus");
    expect(at(MAIN, ID).previously).toEqual([{ id: OLD }]);
    expect(at(MAIN, SUM).visibility).toBe("private");
  });

  it("names the notes on it that teammates now see", async () => {
    put(store, MAIN, ID, mem("alice", "private", { release_note: "asked carol", verification_history: [{ date: "2026-01-02", notes: "called them" }] }));
    expect((await share(alice, ID, "project")).json.also_visible.sort()).toEqual(["release_note", "verification_history"]);
  });

  it.each<[string, string, Json]>([
    ["has no project", MAIN, { project: undefined }], ["is held for review", HELD, { quarantine_status: "quarantined" }],
  ])("is refused, with the reason, when the memory %s", async (_what, collection, more) => {
    put(store, collection, ID, mem("alice", "private", more));
    const answer = await share(alice, ID, "project");
    expect(answer.isError).toBe(true);
    expect(answer.text).toMatch(/project|review/);
    expect(answer.text).not.toMatch(/no memory with id/);
    expect(at(collection, ID).visibility).toBe("private");
  });
});

describe("taking it back leaves nothing that the server made of it for teammates", () => {
  it("in every tier, under every id, in whatever version of the text", async () => {
    put(store, MAIN, ID, mem("alice", "project"));
    put(store, HOT, ID, mem("alice", "project"));
    put(store, SHORT, COPY, mem("alice", "project", { original_id: ID, original_ids: [ID], content: `${TEXT} (earlier)` }));
    put(store, WORK, OLD, mem("alice", "project", { source_memory_id: COPY }));
    const { json } = await share(alice, ID, "private");
    expect(json).toMatchObject({ success: true });
    expect(json.changed).toHaveLength(4);
    expect(await bobReads()).not.toContain("zebrafish");
  });

  it("nor in the owner's summaries of it, summaries of those, and previews", async () => {
    put(store, MAIN, ID, mem("alice", "project"));
    put(store, MAIN, SUM, mem("alice", "project", { summarized_from: [ID], is_summary: true, content: `summary: ${TEXT}` }));
    put(store, WARM, SUM2, mem("alice", "project", { member_ids: [SUM], content: `all: ${TEXT}` }));
    put(store, MAIN, COPY, mem("alice", "project", { supersedes: [ID], previously: [{ id: ID, preview: TEXT }], content: "the pager code changed" }));
    const { json } = await share(alice, ID, "private");
    expect(json.changed).toHaveLength(4);
    expect([at(MAIN, SUM), at(WARM, SUM2), at(MAIN, COPY)].map((p) => p.visibility)).toEqual(["private", "private", "project"]);
    expect(at(MAIN, COPY).previously).toEqual([{ id: ID }]);
    expect(await bobReads()).not.toContain("zebrafish");
  });

  const STAYS = "Copies that teammates made of it stay with them.";
  it("and says what teammates still have: with its id when the caller sees it", async () => {
    put(store, MAIN, ID, mem("alice", "project"));
    put(store, MAIN, HIS, mem("bob", "project", { summarized_from: [ID], is_summary: true }));
    put(store, WORK, HIS2, mem("bob", "private", { source_memory_id: ID }));
    const answer = await share(alice, ID, "private");
    expect(answer.json).toMatchObject({ success: true, still_shared: [{ collection: MAIN, id: HIS }] });
    expect(answer.text).not.toContain(HIS2);
    expect(at(MAIN, HIS)).toMatchObject({ owner: "bob", visibility: "project" }); // not alice's to change
  });

  it("and answers the same whether or not teammates have copies that the caller does not see", async () => {
    const answers: string[] = [];
    for (const copy of [false, true]) {
      put(store, MAIN, ID, mem("alice", "project"));
      if (copy) put(store, WORK, HIS2, mem("bob", "private", { source_memory_id: ID }));
      const answer = await share(alice, ID, "private");
      expect(answer.json.note).toContain(STAYS);
      answers.push(answer.text);
    }
    expect(answers[1]).toBe(answers[0]);
  });

  it("and says so when a tier could not be read or changed", async () => {
    put(store, MAIN, ID, mem("alice", "project"));
    put(store, HOT, ID, mem("alice", "project"));
    const send = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => (String(input).includes(`/${HOT}/points/payload`) ? new Response("{}", { status: 500 }) : send(input, init))) as typeof fetch;
    const answer = await share(alice, ID, "private");
    globalThis.fetch = send;
    expect(answer.isError).toBe(true);
    expect(answer.json).toMatchObject({ success: false, incomplete: [{ collection: HOT }] });
    expect(at(MAIN, ID).visibility).toBe("private");
    expect((await share(alice, ID, "private")).json).toMatchObject({ success: true, changed: [{ collection: HOT, id: ID }] });
  });
});

describe("rows in Postgres", () => {
  it("are switched like the copies in Qdrant", async () => {
    const rows: Json[] = [{ qdrant_id: ID, payload: mem("alice", "project") }, { qdrant_id: HIS, payload: mem("bob", "private") }];
    const sent: string[] = [];
    const query = async (sql: string, params: any[] = []): Promise<Json> => {
      sent.push(sql);
      if (/^\s*SELECT.*memories_cold/s.test(sql)) return { rows: rows.map((r) => ({ ...r, id: r.qdrant_id })), rowCount: rows.length };
      if (/^\s*UPDATE memory\.memories_cold/.test(sql)) {
        const hit = rows.filter((r) => r.qdrant_id === params[0] && r.payload.owner === params[2]);
        for (const r of hit) Object.assign(r.payload, JSON.parse(params[1]));
        return { rows: [], rowCount: hit.length };
      }
      return { rows: [], rowCount: 0 };
    };
    const own = await also({ BPM_PERSON: "alice" });
    (await import("../src/postgres-cold.js")).setPoolForTests({ connect: async () => ({ query, release: () => {} }), query, on: () => {}, end: async () => {} } as never);
    const answer = await share(own, ID, "private");
    expect(answer.json, sent.join("\n")).toMatchObject({ success: true, changed: [{ collection: "postgres_cold", id: ID }] });
    expect(rows.map((r) => r.payload.visibility)).toEqual(["private", "private"]);
    expect((await share(own, HIS, "project")).text).toContain("no memory with id");
  });
});

describe("access policy", () => {
  it("sharing needs the right to write in the memory's own project", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "share-policy-")), "policy.json");
    writeFileSync(file, JSON.stringify({ version: 1, name: "share", principals: { a: { person: "alice", projects: [PROJECT], grants: ["read", "write"] } } }), { mode: 0o600 });
    const limited = await also({ BPM_ACCESS_POLICY: file, BPM_PRINCIPAL: "a" });
    for (const project of ["beta", "global"]) {
      put(store, MAIN, ID, mem("alice", "private", { project }));
      const answer = await share(limited, ID, "project");
      expect(answer.isError, answer.text).toBe(true);
      expect(at(MAIN, ID).visibility).toBe("private");
    }
    put(store, MAIN, ID, mem("alice", "private"));
    expect((await share(limited, ID, "project")).json, (await share(limited, ID, "project")).text).toMatchObject({ success: true });
  });
});

describe("without team mode", () => {
  it("changes nothing and says that team mode is off", async () => {
    const alone = await also({});
    const { owner: _o, owner_assurance: _a, visibility: _v, ...plain } = mem("", "");
    put(store, MAIN, ID, plain);
    const before = structuredClone(at(MAIN, ID));
    for (const id of [ID, NONE]) {
      const answer = await share(alone, id, "project");
      expect(answer.text).toMatch(/team mode is off/i);
      expect(answer.json.success).toBe(false);
    }
    expect(at(MAIN, ID)).toEqual(before);
    expect(switches()).toEqual([]);
  });
});
