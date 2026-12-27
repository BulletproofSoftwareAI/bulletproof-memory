// Memory shared per project, private per person (docs/TEAM-MEMORY.md), through the registered
// tools and the bridge. Done check: a person's private memory never comes back for a
// teammate, and project memory does. Every tool at once: visibility-coverage.test.ts.
import { QDRANT_URL } from "./helpers/qdrant-erasure-stub.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT, cleanEnvironment, createStore, put, restoreEnvironment, serve, uuid, type Answer, type Server, type Store } from "./helpers/two-people.js";

type Json = Record<string, any>;
const MAIN = "claude_memories";
let store: Store;
let open: Server[] = [];

beforeEach(() => { cleanEnvironment(); store = createStore(); store.install(); });
afterEach(async () => {
  for (const s of open) await s.close();
  open = [];
  store.restore();
  restoreEnvironment();
});
const start = async (env: Record<string, string>): Promise<Server> => { const s = await serve(env); open.push(s); return s; };
const as = (person: string): Promise<Server> => start({ BPM_PERSON: person });

/** Store through the tool, and let searches find it. */
async function remember(s: Server, content: string, more: Json = {}): Promise<{ id: string; payload: Json }> {
  const before = new Set(store.col(MAIN).keys());
  const answer = await s.call("memory_store", { content, type: "context", ...more });
  expect(answer.isError, answer.text).toBe(false);
  const id = [...store.col(MAIN).keys()].find((k) => !before.has(k))!;
  expect(id, answer.text).toBeDefined();
  (store.searchHits[MAIN] ??= []).push(id);
  return { id, payload: store.col(MAIN).get(id)! };
}
const recall = (s: Server): Promise<Answer> => s.call("memory_recall", { query: "deploy" });
/** An answer without the id that was asked for: to compare "hidden" with "does not exist". */
const plain = (a: Answer, id: string): string => a.text.replaceAll(id, "<id>").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>");
const owned = (owner: string, visibility: string, more: Json = {}): Json =>
  ({ content: `text of ${owner}, ${visibility}`, type: "context", project: PROJECT, created_at: "2026-01-02T03:04:05.000Z", owner, owner_assurance: "self-declared", visibility, ...more });

describe("done check", () => {
  it("alice's private memory never comes back for bob; her project memory does", async () => {
    const alice = await as("alice"), bob = await as("bob");
    const mine = await remember(alice, "deploy: my own reminder about the rota");
    const ours = await remember(alice, "deploy: the service listens on port 8443", { visibility: "project" });
    expect(mine.payload).toMatchObject({ owner: "alice", owner_assurance: "self-declared", visibility: "private", project: PROJECT });
    expect(ours.payload).toMatchObject({ owner: "alice", visibility: "project", project: PROJECT });

    const hers = await recall(alice), his = await recall(bob);
    expect(hers.text).toContain("my own reminder");
    expect(hers.text).toContain("port 8443");
    expect(his.text).toContain("port 8443");
    expect(his.text).not.toContain("my own reminder");
    expect(his.text).not.toContain(mine.id);
  });

  it("a memory in a tier that was empty a moment ago is found: the kept count of a tier is not used for a team", async () => {
    const alone = await start({}), bob = await as("bob"), HOT = "memories_hot";
    for (const s of [alone, bob]) s.idx.collectionSizeCache.set(HOT, { count: 0, refreshed_at: Date.now() });
    put(store, HOT, uuid(1), owned("alice", "project", { content: "deploy: the service listens on port 8443" }));
    expect(await bob.idx.getCachedCollectionCount(HOT)).toBeNull();
    expect((await recall(bob)).text).toContain("port 8443");
    expect(await alone.idx.getCachedCollectionCount(HOT)).toBe(0); // control: one person's server uses it
  });

  it("a shared memory whose project is an empty text is hidden, and not counted either", async () => {
    const { guardedQdrant, withViewerSource } = await import("../src/visibility.js");
    const HOT = "memories_hot", bob = { team: true, person: { id: "bob", assurance: "self-declared" as const }, projects: ["*"] };
    put(store, HOT, uuid(1), owned("alice", "project", { project: "" }));
    put(store, HOT, uuid(2), owned("alice", "project"));
    const send = async (method: string, path: string, body?: unknown) => (await fetch(`${QDRANT_URL}${path}`, { method, body: JSON.stringify(body) })).json();
    const ask = (op: string, body: unknown): Promise<any> => withViewerSource(() => bob, () => guardedQdrant("POST", `/collections/${HOT}/points/${op}`, body, send));
    expect((await ask("scroll", { limit: 9 })).result.points.map((p: { id: string }) => p.id)).toEqual([uuid(2)]);
    expect((await ask("count", { exact: true })).result.count).toBe(1);
  });

  it("the answer of memory_store says who sees it; without a visibility it is hidden from teammates", async () => {
    const alice = await as("alice");
    const a = await alice.call("memory_store", { content: "deploy notes, one", type: "context" });
    const b = await alice.call("memory_store", { content: "release notes, two", type: "context", visibility: "project" });
    expect(a.json?.visibility).toBe("private");
    expect(b.json?.visibility).toBe("project");
    expect((await alice.call("memory_store", { content: "three", type: "context", visibility: "everybody" })).isError).toBe(true);
  });

  it("a project memory of a project the person may not read stays out", async () => {
    const policy = join(mkdtempSync(join(tmpdir(), "team-policy-")), "policy.json");
    writeFileSync(policy, JSON.stringify({ version: 1, name: "team", principals: { b: { grants: ["agent"], projects: ["beta"] } } }), { mode: 0o600 });
    const bob = await start({ BPM_PERSON: "bob", BPM_ACCESS_POLICY: policy, BPM_PRINCIPAL: "b", CLAUDE_PROJECT: "beta" });
    put(store, MAIN, uuid(1), owned("alice", "project"));
    put(store, MAIN, uuid(2), owned("alice", "project", { project: "beta", content: "text for beta" }));
    const text = (await recall(bob)).text;
    expect(text).toContain("text for beta");
    expect(text).not.toContain("text of alice");
  });
});

describe("a teammate's private memory by its id", () => {
  const HERS = uuid(1), NONE = uuid(2);
  it.each<[string, (id: string) => Json]>([
    ["memory_forget", (id) => ({ mode: "delete", confirm: true, memory_ids: [id] })],
    ["memory_boost", (id) => ({ memory_id: id })],
    ["pin_memory", (id) => ({ memory_id: id, pinned: true })],
    ["memory_supersede", (id) => ({ operation: "link", old_ids: [id], new_id: uuid(3) })],
    ["memory_supersede", (id) => ({ operation: "undo", id })],
    ["memory_store", (id) => ({ content: "a newer text about deploys", type: "context", supersedes: id })],
    ["memory_provenance", (id) => ({ operation: "trace", memory_id: id })],
    ["memory_impact", (id) => ({ memory_id: id })],
  ])("%s answers as for a memory that does not exist, and changes nothing", async (tool, args) => {
    const bob = await as("bob");
    put(store, MAIN, HERS, owned("alice", "private"));
    put(store, MAIN, uuid(3), owned("bob", "private"));
    const there = structuredClone(store.col(MAIN).get(HERS));
    const hidden = await bob.call(tool, args(HERS)), absent = await bob.call(tool, args(NONE));
    expect(plain(hidden, HERS)).toBe(plain(absent, NONE));
    expect(hidden.isError).toBe(absent.isError);
    expect(hidden.text).not.toMatch(/validation error|Unrecognized|not initialized/);
    expect(store.col(MAIN).get(HERS)).toEqual(there);
  });

  it("a forget of it leaves no note of a delete, which would hide the memory from its owner", async () => {
    const bob = await as("bob");
    put(store, MAIN, HERS, owned("alice", "private"));
    const before = globalThis.fetch, written: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") written.push(String(init.body));
      return before(input, init);
    }) as typeof fetch;
    await bob.call("memory_forget", { mode: "delete", confirm: true, memory_ids: [HERS] });
    globalThis.fetch = before;
    expect(written.filter((w) => w.includes(HERS))).toEqual([]);
  });

  it("control: its owner forgets it, and a project memory is forgotten by a teammate", async () => {
    const alice = await as("alice"), bob = await as("bob");
    put(store, MAIN, HERS, owned("alice", "private"));
    put(store, MAIN, NONE, owned("alice", "project"));
    const hers = await alice.call("memory_forget", { mode: "delete", confirm: true, memory_ids: [HERS] });
    expect(hers.json, hers.text).toMatchObject({ success: true });
    expect((await bob.call("memory_forget", { mode: "delete", confirm: true, memory_ids: [NONE] })).isError).toBe(false);
    expect([...store.col(MAIN).keys()]).toEqual([]);
  });
});

describe("a private memory never becomes part of a shared one", () => {
  const seed = (): void => {
    put(store, MAIN, uuid(1), owned("alice", "private", { content: "deploy secret of alice" }));
    put(store, MAIN, uuid(2), owned("alice", "project", { content: "deploy text of the project" }));
  };

  it("a merge of both is refused, with nothing written or deleted; one of shared memories stays shared", async () => {
    const alice = await as("alice");
    seed();
    const merge = { operation: "cluster", action: "merge", query: "deploy", min_cluster_size: 2, project: PROJECT };
    const mixed = await alice.call("memory_organize", merge);
    expect(mixed.isError, mixed.text).toBe(true);
    expect(mixed.text).toContain("MixedVisibility");
    expect([...store.col(MAIN).keys()].sort()).toEqual([uuid(1), uuid(2)]);

    store.empty();
    for (const n of [4, 5]) put(store, MAIN, uuid(n), owned("alice", "project", { content: `deploy text ${n}` }));
    const same = await alice.call("memory_organize", merge);
    expect(same.isError, same.text).toBe(false);
    const left = [...store.col(MAIN).values()];
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ visibility: "project", project: PROJECT });
  });

  it("a merge that is made again without a memory that was changed meanwhile keeps its owner and stays shared", async () => {
    const alice = await as("alice");
    for (const n of [4, 5, 6]) put(store, MAIN, uuid(n), owned("alice", "project", { content: `deploy text ${n}` }));
    const inner = globalThis.fetch;
    globalThis.fetch = (async (u: any, i?: any) => {
      if (String(u).includes(`/collections/${MAIN}/points/delete`)) store.col(MAIN).get(uuid(6))!.pinned = true;
      return inner(u, i);
    }) as typeof fetch;
    const r = await alice.call("memory_organize", { operation: "cluster", action: "merge", query: "deploy", min_cluster_size: 2, project: PROJECT });
    globalThis.fetch = inner;
    expect(r.isError, r.text).toBe(false);
    const [merged] = [...store.col(MAIN)].filter(([id]) => id !== uuid(6)).map(([, p]) => p);
    expect(merged!.content).not.toContain("deploy text 6");
    expect(merged).toMatchObject({ owner: "alice", visibility: "project", project: PROJECT });
  });

  it("a teammate's merge of what they see leaves the private one alone", async () => {
    const bob = await as("bob");
    seed();
    put(store, MAIN, uuid(3), owned("bob", "project", { content: "deploy text of bob" }));
    await bob.call("memory_organize", { operation: "cluster", action: "merge", query: "deploy", min_cluster_size: 2, project: PROJECT });
    expect(store.col(MAIN).get(uuid(1))).toMatchObject({ content: "deploy secret of alice", owner: "alice", visibility: "private" });
    const others = [...store.col(MAIN)].filter(([id]) => id !== uuid(1)).map(([, p]) => p);
    expect(others).toHaveLength(1);
    expect(JSON.stringify(others)).not.toContain("secret of alice");
  });

  it("a private memory cannot supersede a project memory, nor the other way round", async () => {
    const alice = await as("alice");
    seed();
    const link = await alice.call("memory_supersede", { operation: "link", old_ids: [uuid(2)], new_id: uuid(1) });
    const store_ = await alice.call("memory_store", { content: "deploy: a private successor", type: "context", supersedes: uuid(2) });
    const resolve = await alice.call("contradiction_check", { operation: "resolve", winner_id: uuid(1), loser_id: uuid(2), collection: MAIN });
    for (const a of [link, store_, resolve]) { expect(a.isError, a.text).toBe(true); expect(a.text).toMatch(/only one that the same people see/); }
    expect(resolve.text).not.toMatch(/validation error|Unrecognized|not initialized/);
    expect(store.col(MAIN).get(uuid(2))!.superseded_by).toBeUndefined();
    expect(store.col(MAIN).get(uuid(1))!.superseded_by).toBeUndefined();
    const same = await alice.call("memory_store", { content: "deploy: a shared successor", type: "context", supersedes: uuid(2), visibility: "project" });
    expect(same.isError, same.text).toBe(false);
  });
});

describe("a person that is missing, not usable, or somebody else", () => {
  const seed = (): void => {
    put(store, MAIN, uuid(1), owned("alice", "private"));
    put(store, MAIN, uuid(2), owned("alice", "project"));
    put(store, MAIN, uuid(3), { content: "text without an owner", type: "context", project: PROJECT, created_at: "2026-01-02T03:04:05.000Z" });
  };
  it.each<[string, Record<string, string>]>([
    ["no person", { BPM_TEAM: "on" }],
    ["an id that is not valid", { BPM_PERSON: "alice smith/../" }],
    ["a misspelt mode", { BPM_PERSON: "alice", BPM_TEAM: "yes" }],
    ["team mode off with a person", { BPM_PERSON: "alice", BPM_TEAM: "off" }],
    ["an unusable owner for memories without one", { BPM_PERSON: "alice", BPM_UNOWNED_OWNER: "a b" }],
  ])("%s: project memories only, and nothing can be written", async (_, env) => {
    const s = await start(env);
    seed();
    const text = (await recall(s)).text;
    expect(text).toContain("alice, project");
    expect(text).not.toContain("alice, private");
    expect(text).not.toContain("without an owner");
    const before = store.dump()[MAIN];
    for (const [tool, args] of [["memory_store", { content: "x y z", type: "context" }], ["memory_forget", { mode: "delete", confirm: true, memory_ids: [uuid(2)] }], ["memory_boost", { memory_id: uuid(2) }]] as Array<[string, Json]>) {
      expect((await s.call(tool, args)).text).toContain("no person is known");
    }
    expect(Object.keys(store.dump()[MAIN])).toEqual(Object.keys(before));
  });

  it("memories without an owner: seen by the person named for them, and by nobody else", async () => {
    const alice = await start({ BPM_PERSON: "alice", BPM_UNOWNED_OWNER: "alice" }), bob = await start({ BPM_PERSON: "bob", BPM_UNOWNED_OWNER: "alice" }), unset = await as("alice");
    seed();
    expect((await recall(alice)).text).toContain("without an owner");
    for (const s of [bob, unset]) expect((await recall(s)).text).not.toContain("without an owner");
  });
});

describe("an installation for one person", () => {
  it("stores and reads as before: no owner fields, and an old memory is found", async () => {
    const s = await start({});
    const { payload } = await remember(s, "deploy: only one of us here");
    for (const k of ["owner", "owner_assurance", "visibility"]) expect(payload).not.toHaveProperty(k);
    put(store, MAIN, uuid(3), { content: "deploy text without an owner", type: "context", project: PROJECT, created_at: "2026-01-02T03:04:05.000Z" });
    const text = (await recall(s)).text;
    expect(text).toContain("only one of us");
    expect(text).toContain("without an owner");
  });

  it.each(["private", "project"])("a request for visibility %s is refused: nothing is stored as something else", async (visibility) => {
    const s = await start({ BPM_PERSN: "alice", BPM_TEEM: "on" }); // misspelt names: team mode stays off
    const a = await s.call("memory_store", { content: "deploy: who sees this", type: "context", visibility });
    expect(a.isError, a.text).toBe(true);
    expect(a.json).toMatchObject({ success: false });
    expect(a.text).toContain("Team mode is off");
    expect(a.text).toContain("BPM_PERSON");
    expect(store.col(MAIN).size).toBe(0);
  });

  it("a private memory that has an owner is not shown: nobody is known to be them", async () => {
    const s = await start({});
    put(store, MAIN, uuid(1), owned("alice", "private"));
    expect((await recall(s)).text).not.toContain("alice, private");
  });
});

describe("the bridge: a person is who their own key belongs to", () => {
  const OPERATOR = randomBytes(24).toString("hex"), ALICE = randomBytes(24).toString("hex"), BOB = randomBytes(24).toString("hex"), BOT = randomBytes(24).toString("hex");
  const realFetch = globalThis.fetch;
  let http: HttpServer | null = null, base = "";
  beforeEach(async () => {
    const policy = join(mkdtempSync(join(tmpdir(), "team-policy-")), "policy.json");
    writeFileSync(policy, JSON.stringify({
      version: 1, name: "team", principals: {
        "alice-key": { grants: ["*"], person: "alice", key_env: "TEAM_TEST_ALICE" },
        "bob-key": { grants: ["*"], person: "bob", key_env: "TEAM_TEST_BOB" },
        bot: { grants: ["*"], key_env: "TEAM_TEST_BOT" },
      },
    }), { mode: 0o600 });
    Object.assign(process.env, { TEAM_TEST_ALICE: ALICE, TEAM_TEST_BOB: BOB, TEAM_TEST_BOT: BOT, GOVERNANCE_HTTP_PORT: "0" });
    const s = await start({ BPM_ACCESS_POLICY: policy, GOVERNANCE_API_KEY: OPERATOR });
    http = createServer((req, res) => { void s.idx.governanceRequestHandler(req, res); });
    await new Promise<void>((r) => http!.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise<void>((r) => http!.close(() => r()));
    for (const k of ["TEAM_TEST_ALICE", "TEAM_TEST_BOB", "TEAM_TEST_BOT", "GOVERNANCE_HTTP_PORT"]) delete process.env[k];
  });
  const post = async (path: string, key: string, body: unknown): Promise<{ status: number; text: string }> => {
    const r = await realFetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": key }, body: JSON.stringify(body) });
    return { status: r.status, text: await r.text() };
  };
  const recallAs = async (key: string): Promise<string> => (await post("/tools/call", key, { tool: "memory_recall", args: { query: "deploy" } })).text;

  it("the health answer says that team mode is on, also when only the policy names people", async () => {
    const r = await realFetch(`${base}/governance/health`, { headers: { "x-api-key": BOB } });
    expect(await r.json()).toMatchObject({ team: true });
  });

  it("a memory stored with a key belongs to its person, as verified, and only they see it", async () => {
    const r = await post("/tools/call", ALICE, { tool: "memory_store", args: { content: "deploy reminder of alice", type: "context" } });
    expect(r.status, r.text).toBe(200);
    const [[id, payload]] = [...store.col(MAIN)];
    expect(payload).toMatchObject({ owner: "alice", owner_assurance: "verified", visibility: "private" });
    store.searchHits[MAIN] = [id];
    put(store, MAIN, uuid(2), owned("alice", "project"));
    expect(await recallAs(ALICE)).toContain("reminder of alice");
    for (const key of [BOB, BOT, OPERATOR]) {
      const text = await recallAs(key);
      expect(text).not.toContain("reminder of alice");
      expect(text).toContain("alice, project");
    }
  });

  it("a text that a workflow makes is shared only when all its sources are, and never replaces a mixture", async () => {
    const TEXT = "source 0, source 1 and source 2";
    const derive = async (kind: string, from: string, visibilities: string[]): Promise<{ text: string; made: Json[] }> => {
      store.empty();
      visibilities.forEach((v, i) => put(store, from, uuid(i + 1), owned("alice", v, { owner_assurance: "verified", content: `source ${i}` })));
      const sources = visibilities.map((_, i) => ({ id: uuid(i + 1), content_sha256: createHash("sha256").update(`source ${i}`).digest("hex") }));
      const { text } = await post("/memory/derive", ALICE, { workflow: "w", version: "1", kind, text: TEXT, sources });
      return { text, made: ["procedures", MAIN].flatMap((c) => [...store.col(c).values()]).filter((p) => p.content === TEXT) };
    };
    const shared = await derive("principle", "learnings", ["project", "project", "project"]);
    expect(shared.made, shared.text).toMatchObject([{ owner: "alice", visibility: "project", project: PROJECT }]);
    const mixed = await derive("principle", "learnings", ["project", "private", "project"]);
    expect(mixed.made, mixed.text).toMatchObject([{ owner: "alice", visibility: "private" }]);
    const compacted = await derive("compaction", MAIN, ["project", "project", "project"]);
    expect(compacted.made, compacted.text).toMatchObject([{ visibility: "project" }]);
    const refused = await derive("compaction", MAIN, ["project", "private", "project"]);
    expect(refused.text).toContain("refused");
    expect(refused.made).toEqual([]);
    expect([...store.col(MAIN).keys()].sort()).toEqual([uuid(1), uuid(2), uuid(3)]);
  });

  it("what one person recalled does not change the order for another", async () => {
    const seed = (): void => {
      store.empty();
      for (const n of [1, 2]) put(store, MAIN, uuid(n), owned("bob", "project", { content: `deploy text ${n}` }));
      put(store, "memory_links", uuid(3), { source_id: uuid(1), target_id: uuid(2), strength: 1, edge_type: "related", owner: "bob", owner_assurance: "verified", visibility: "private" });
    };
    const boosts = async (key: string): Promise<number[]> => JSON.parse(JSON.parse(await recallAs(key)).content[0].text).memories.map((m: Json) => m.coactivation_boost);
    seed();
    await recallAs(ALICE);
    expect(await boosts(BOB)).toEqual([1, 1]);
    expect((await boosts(BOB))[0]).toBeGreaterThan(1); // control: his own recall does count
  });

  it("requests at the same time keep their own person", async () => {
    put(store, MAIN, uuid(1), owned("alice", "private"));
    put(store, MAIN, uuid(2), owned("bob", "private"));
    const texts = await Promise.all([ALICE, BOB, ALICE, BOB].map(recallAs));
    texts.forEach((t, i) => {
      expect(t).toContain(i % 2 === 0 ? "alice, private" : "bob, private");
      expect(t).not.toContain(i % 2 === 0 ? "bob, private" : "alice, private");
    });
  });

  it("the routes that take ids do not say that a teammate's memory is there, and a key without a person cannot write", async () => {
    put(store, MAIN, uuid(1), owned("alice", "private"));
    const there = structuredClone(store.col(MAIN).get(uuid(1)));
    const move = (id: string): Json => ({ workflow: "hot-to-warm", ids: [id], from: MAIN, to: "memories_warm" });
    for (const [path, body] of [["/memory/move", move], ["/memory/quarantine", (id: string) => ({ operation: "reject", id, reason: "x", actor: "t" })]] as Array<[string, (id: string) => Json]>) {
      const hidden = await post(path, BOB, body(uuid(1))), absent = await post(path, BOB, body(uuid(9)));
      expect(hidden.status).toBe(absent.status);
      expect(hidden.text.replaceAll(uuid(1), "<id>")).toBe(absent.text.replaceAll(uuid(9), "<id>"));
      expect((await post(path, BOT, body(uuid(1)))).text).toContain("no person is known");
    }
    expect((await post("/memory/rollback", ALICE, { operation: "list" })).text).toContain("not available in team mode");
    expect(store.col(MAIN).get(uuid(1))).toEqual(there);
  });
});
