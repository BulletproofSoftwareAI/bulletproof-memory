// A federation sync never writes over another memory: similar ones stay as they are, with team mode on or off, also when
// a memory is deleted while the sync runs.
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

  it("a teammate's shared near-duplicate keeps its text and its owner", async () => {
    const alice = await start({ BPM_PERSON: "alice" });
    put(store, MAIN, uuid(1), record(SHARED, OLDER, of("bob", "project")));
    put(store, MAIN, uuid(3), record(OWN, NEWER, of("alice", "project")));
    const before = store.dump()[MAIN];
    expect((await sync(alice)).conflicts_resolved).toBe(0);
    expect(store.dump()[MAIN]).toEqual(before);
  });

  it.each<[string, Record<string, string>, Json]>([["one-person install", {}, {}], ["team mode", { BPM_PERSON: "alice" }, of("alice", "private")]])(
    "%s: a copy that is not finished yet is not written over a near-duplicate, which would then be dropped with it", async (_, env, whose) => {
      const s = await start(env);
      put(store, MAIN, uuid(1), record(SHARED, OLDER, whose));
      put(store, MAIN, uuid(2), record(OWN, NEWER, { ...whose, unfinished_until: "2999-01-01T00:00:00.000Z" }));
      const before = store.dump()[MAIN];
      // Also when no search finds a similar one, which is when a sync stores a copy.
      for (const score of [0.97, 0.5]) {
        store.searchScore = score;
        put(store, MAIN, uuid(1), { ...before[uuid(1)], federation_scope: "none" });
        expect(await sync(s, whose)).toMatchObject({ conflicts_resolved: 0, memories_sent: 0 });
        expect(Object.keys(store.dump()[MAIN])).toEqual(Object.keys(before));
      }
    });

  it.each<[string, Record<string, string>, Json]>([["one-person install", {}, {}], ["team mode", { BPM_PERSON: "alice" }, of("alice", "private")]])(
    "%s: a memory deleted while the sync runs does not take an older, similar one with it, pinned or not", async (_, env, whose) => {
      const s = await start(env);
      put(store, MAIN, uuid(1), record(SHARED, OLDER, { ...whose, pinned: true }));
      put(store, MAIN, uuid(2), record("the service listens on 8443", OLDER, whose));
      put(store, MAIN, uuid(3), record(OWN, NEWER, whose));
      const before = store.dump()[MAIN], inner = globalThis.fetch;
      let deleted = false;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!deleted && new RegExp(`/collections/${MAIN}/points/(search|query)`).test(String(input))) { deleted = true; store.col(MAIN).delete(uuid(3)); }
        return inner(input, init);
      }) as typeof fetch;
      expect((await sync(s, whose)).conflicts_resolved).toBe(0);
      expect(deleted).toBe(true);
      const { [uuid(3)]: _gone, ...rest } = before;
      expect(store.dump()[MAIN]).toEqual(rest);
    });

  it.each<[string, Record<string, string>, Json]>([["one-person install", {}, {}], ["team mode", { BPM_PERSON: "alice" }, of("alice", "private")]])(
    "%s: near-duplicates stay two memories, each with its own text", async (_, env, whose) => {
      const s = await start(env);
      put(store, MAIN, uuid(1), record(SHARED, OLDER, whose));
      put(store, MAIN, uuid(2), record(OWN, NEWER, whose));
      const before = store.dump()[MAIN];
      expect(await sync(s, whose)).toMatchObject({ conflicts_resolved: 0, memories_sent: 0 });
      expect(store.dump()[MAIN]).toEqual(before);
    });
});
