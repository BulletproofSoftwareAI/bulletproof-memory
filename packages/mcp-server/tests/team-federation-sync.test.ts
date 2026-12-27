// A federation sync merges near-duplicates: the newer text is written over the older record. It may do so only between
// records that the same people see, with team mode on or off.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROJECT, cleanEnvironment, createStore, put, restoreEnvironment, serve, uuid, type Server, type Store } from "./helpers/two-people.js";

type Json = Record<string, any>;
const MAIN = "claude_memories";
const OLDER = "2026-01-02T03:04:05.000Z", NEWER = "2026-02-02T03:04:05.000Z";
const SHARED = "the service listens on port 8443", OWN = "the service listens on port 8443, and I broke it";
let store: Store, open: Server[] = [];

beforeEach(() => { cleanEnvironment(); store = createStore(); store.searchScore = 0.97; store.install(); });
afterEach(async () => { for (const s of open) await s.close(); open = []; store.restore(); restoreEnvironment(); });
const start = async (env: Record<string, string>): Promise<Server> => { const s = await serve(env); open.push(s); return s; };

const record = (content: string, created_at: string, more: Json = {}): Json => ({ content, type: "context", project: PROJECT, created_at, ...more });
const of = (owner: string, visibility: string): Json => ({ owner, owner_assurance: "self-declared", visibility });
async function sync(s: Server, whose: Json = of("alice", "private")): Promise<Json> {
  for (const n of [1, 2]) put(store, "federation_registry", uuid(90 + n), { federation_id: uuid(90 + n), instance_name: `i${n}`, endpoint: "http://127.0.0.1:1", jurisdiction: "us", type: "federation_instance", ...whose });
  const a = await s.call("federation", { operation: "sync", target_federation_id: uuid(92), scope: "private" });
  expect(a.isError, a.text).toBe(false);
  return a.json;
}

describe("federation sync and who sees a record", () => {
  it.each<[string, Record<string, string>, Json]>([
    ["one-person install, a private memory without an owner", {}, {}],
    ["team mode, a private memory of the same person", { BPM_PERSON: "alice" }, of("alice", "private")],
  ])("%s is not written over a shared near-duplicate", async (_, env, mine) => {
    const s = await start(env);
    put(store, MAIN, uuid(1), record(SHARED, OLDER, of("alice", "project")));
    put(store, MAIN, uuid(2), record(OWN, NEWER, mine));
    const before = store.dump()[MAIN];
    expect((await sync(s, mine)).conflicts_resolved).toBe(0);
    expect(store.col(MAIN).get(uuid(1))?.content).toBe(SHARED);
    expect(store.dump()[MAIN]).toEqual(before);
  });

  it("a shared text is not written over a private near-duplicate either", async () => {
    const alice = await start({ BPM_PERSON: "alice" });
    put(store, MAIN, uuid(1), record(OWN, OLDER, of("alice", "private")));
    put(store, MAIN, uuid(2), record(SHARED, NEWER, of("alice", "project")));
    await sync(alice);
    expect(store.col(MAIN).get(uuid(1))).toMatchObject({ content: OWN, visibility: "private" });
  });

  it("a record that is shared while the sync runs does not get the private text", async () => {
    const alice = await start({ BPM_PERSON: "alice" });
    put(store, MAIN, uuid(1), record(SHARED, OLDER, of("alice", "private")));
    put(store, MAIN, uuid(2), record(OWN, NEWER, of("alice", "private")));
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new RegExp(`/collections/${MAIN}/points/payload(\\?|$)`).test(String(input))) store.col(MAIN).get(uuid(1))!.visibility = "project";
      return inner(input, init);
    }) as typeof fetch;
    await sync(alice);
    expect(store.col(MAIN).get(uuid(1))).toMatchObject({ content: SHARED, visibility: "project" });
  });

  it("a teammate's shared near-duplicate keeps its text and its owner", async () => {
    const alice = await start({ BPM_PERSON: "alice" });
    put(store, MAIN, uuid(1), record(SHARED, OLDER, of("bob", "project")));
    put(store, MAIN, uuid(3), record(OWN, NEWER, of("alice", "project")));
    const before = store.dump()[MAIN];
    expect((await sync(alice)).conflicts_resolved).toBe(0);
    expect(store.dump()[MAIN]).toEqual(before);
  });

  it("the person's own shared near-duplicate is found behind a teammate's", async () => {
    const alice = await start({ BPM_PERSON: "alice" });
    put(store, MAIN, uuid(1), record(SHARED, OLDER, of("bob", "project")));
    const before = store.dump()[MAIN];
    put(store, MAIN, uuid(2), record("the service listens on 8443", OLDER, of("alice", "project")));
    put(store, MAIN, uuid(3), record(OWN, NEWER, of("alice", "project")));
    expect((await sync(alice)).conflicts_resolved).toBe(1);
    expect(store.dump()[MAIN][uuid(1)]).toEqual(before[uuid(1)]);
    expect(store.col(MAIN).get(uuid(2))).toMatchObject({ content: OWN, owner: "alice" });
  });

  it("a near-duplicate that gets another owner while the sync runs keeps its text", async () => {
    const alice = await start({ BPM_PERSON: "alice" });
    put(store, MAIN, uuid(1), record(SHARED, OLDER, of("alice", "project")));
    put(store, MAIN, uuid(2), record(OWN, NEWER, of("alice", "project")));
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new RegExp(`/collections/${MAIN}/points/payload(\\?|$)`).test(String(input))) store.col(MAIN).get(uuid(1))!.owner = "bob";
      return inner(input, init);
    }) as typeof fetch;
    await sync(alice);
    expect(store.col(MAIN).get(uuid(1))).toMatchObject({ content: SHARED, owner: "bob" });
  });

  it("known limit: a memory taken back while the sync runs may leave its shared text in the owner's other memory, until the take-back is repeated", async () => {
    const alice = await start({ BPM_PERSON: "alice" });
    put(store, MAIN, uuid(1), record(SHARED, OLDER, of("alice", "project")));
    put(store, MAIN, uuid(2), record(OWN, NEWER, of("alice", "project")));
    const inner = globalThis.fetch;
    let taken = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!taken && new RegExp(`/collections/${MAIN}/points/(search|query)`).test(String(input))) { taken = true; store.col(MAIN).get(uuid(2))!.visibility = "private"; }
      return inner(input, init);
    }) as typeof fetch;
    await sync(alice);
    globalThis.fetch = inner;
    expect(taken).toBe(true);
    expect(store.col(MAIN).get(uuid(1))).toMatchObject({ content: OWN, visibility: "project" });
    const again = await alice.call("memory_share", { memory_id: uuid(2), visibility: "private" });
    expect(again.isError, again.text).toBe(false);
    expect(store.col(MAIN).get(uuid(1))).toMatchObject({ content: OWN, visibility: "private" });
  });

  it.each<[string, Record<string, string>, Json]>([["one-person install", {}, {}], ["team mode", { BPM_PERSON: "alice" }, of("alice", "private")]])(
    "%s: a copy that is not finished yet is not written over a near-duplicate, which would then be dropped with it", async (_, env, whose) => {
      const s = await start(env);
      put(store, MAIN, uuid(1), record(SHARED, OLDER, whose));
      put(store, MAIN, uuid(2), record(OWN, NEWER, { ...whose, unfinished_until: "2999-01-01T00:00:00.000Z" }));
      const before = store.dump()[MAIN];
      expect(await sync(s, whose)).toMatchObject({ conflicts_resolved: 0, memories_sent: 0 });
      expect(store.dump()[MAIN]).toEqual(before);
    });

  it.each<[string, Record<string, string>, Json]>([["one-person install", {}, {}], ["team mode", { BPM_PERSON: "alice" }, of("alice", "private")]])(
    "%s: near-duplicates that the same people see are still merged", async (_, env, whose) => {
      const s = await start(env);
      put(store, MAIN, uuid(1), record(SHARED, OLDER, whose));
      put(store, MAIN, uuid(2), record(OWN, NEWER, whose));
      expect((await sync(s, whose)).conflicts_resolved).toBe(1);
      expect(store.col(MAIN).get(uuid(1))?.content).toBe(OWN);
    });

  it.each<[string, Record<string, string>, Json]>([["one-person install", {}, {}], ["team mode", { BPM_PERSON: "alice" }, of("alice", "private")]])(
    "%s: a retired near-duplicate is not written over, and hides no other one", async (_, env, whose) => {
      const s = await start(env);
      put(store, MAIN, uuid(1), record(SHARED, OLDER, { ...whose, status: "retired", retired_by_rollback: "rb-1" }));
      put(store, MAIN, uuid(2), record("the service listens on 8443", OLDER, whose));
      put(store, MAIN, uuid(3), record(OWN, NEWER, whose));
      const before = store.dump()[MAIN];
      expect((await sync(s, whose)).conflicts_resolved).toBe(1);
      expect(store.dump()[MAIN][uuid(1)]).toEqual(before[uuid(1)]);
      expect(store.col(MAIN).get(uuid(2))?.content).toBe(OWN);
    });
});
