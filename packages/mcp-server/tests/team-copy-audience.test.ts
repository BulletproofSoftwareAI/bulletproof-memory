// A copy of a memory in another tier is never read by more people than the memory: a copy that more can see keeps its
// text, and whoever wanted to move the memory says that it stays.
import { describe, expect, it } from "vitest";
import { MAIN, owned, personBridge } from "./helpers/person-bridge.js";
import { put, uuid } from "./helpers/two-people.js";

type Json = Record<string, any>;
const WARM = "memories_warm", ID = uuid(1);
const NEWER = "the newer wording, for its owner alone", OLDER = "the older wording, for the project";
const b = personBridge({ alice: { grants: ["read", "write", "forget"], person: "alice" } });
const at = (collection: string): Json | undefined => b.store.col(collection).get(ID) as Json | undefined;
const moveAs = async (who: string): Promise<Json> => (await b.ask(who, "/memory/move", { workflow: "test", version: "1", move: "warm_to_long_term", items: [{ id: ID, reason: "aged" }] })).json;
const source = (visibility = "private", more: Json = {}): Json => owned("alice", visibility, { content: NEWER, updated_at: "2026-03-01T00:00:00.000Z", ...more });
const shared = (more: Json = {}): Json => owned("alice", "project", { content: OLDER, ...more });
/** Nobody but the owner reads the newer wording. */
const keptPrivate = (): void => {
  const open = Object.entries(b.store.dump()).flatMap(([c, points]) => Object.values(points).filter((p) => p.visibility === "project" && JSON.stringify(p).includes(NEWER)).map(() => c));
  expect(open).toEqual([]);
};
/** Run `act` just before the first change of the copy is applied. Returns whether it has run. */
const beforeChange = (act: () => void): (() => boolean) => {
  let done = false;
  b.store.onChange = (c, op) => { if (!done && c === MAIN && op === "payload") { done = true; act(); } };
  return () => done;
};
/** Do it as alice, outside a request. */
const asAlice = async <T>(fn: () => Promise<T>): Promise<T> => {
  const { withViewerSource } = await import("../src/visibility.js");
  return withViewerSource(() => ({ team: true, person: { id: "alice", assurance: "verified" }, projects: null }) as never, fn);
};
/** The store as the server uses it: a write never changes who sees a point that is there. */
const guarded = (): any => {
  const deps = b.store.deps(), { changePayload } = deps;
  deps.changePayload = (c: string, id: string, { visibility: _v, owner: _o, owner_assurance: _a, ...fields }: Json, only: Json) => changePayload(c, id, fields, only);
  return deps;
};

describe("a private memory and an older copy of it that is shared", () => {
  it("the copy keeps its text, and the memory stays where it is", async () => {
    await b.start(true);
    put(b.store, WARM, ID, source());
    put(b.store, MAIN, ID, shared());
    const before = structuredClone([at(WARM), at(MAIN)]), answer = await moveAs("alice");
    keptPrivate();
    expect(answer).toMatchObject({ moved: 0, refused: 1, results: [{ id: ID, result: "refused", reason: "target_differs" }] });
    expect([at(WARM), at(MAIN)]).toEqual(before);
  });

  it("a copy that another job has not finished is not taken over", async () => {
    await b.start(true);
    put(b.store, WARM, ID, source());
    put(b.store, MAIN, ID, shared({ copied_by: uuid(7), unfinished_until: new Date(Date.now() + 60_000).toISOString() }));
    const answer = await moveAs("alice");
    keptPrivate();
    expect(answer).toMatchObject({ moved: 0, refused: 1 });
    expect([at(WARM)!.content, at(MAIN)!.content]).toEqual([NEWER, OLDER]);
  });

  it("a copy that is shared between the read and the write keeps its text", async () => {
    await b.start(true);
    put(b.store, WARM, ID, source());
    put(b.store, MAIN, ID, owned("alice", "private", { content: OLDER }));
    const done = beforeChange(() => { at(MAIN)!.visibility = "project"; });
    const answer = await moveAs("alice");
    expect(done()).toBe(true);
    keptPrivate();
    expect(answer).toMatchObject({ moved: 0, refused: 1 });
    expect(at(WARM)!.content).toBe(NEWER);
  });

  it("notes do not reach a copy with the same text that is shared between the read and the write", async () => {
    await b.start(true);
    const { storeOver } = await import("../src/stored-text.js");
    put(b.store, MAIN, ID, owned("alice", "private", { content: NEWER }));
    const done = beforeChange(() => { at(MAIN)!.visibility = "project"; });
    await asAlice(() => storeOver(guarded(), MAIN, ID, new Array(768).fill(0.01), source("private", { notes: "a private note" }), uuid(8)));
    expect(done()).toBe(true);
    expect(at(MAIN)!.notes).toBeUndefined();
  });

  it.each<[string, () => void]>([
    ["copied", () => { put(b.store, WARM, ID, shared()); }],
    ["written over its older copy", () => { put(b.store, WARM, ID, shared({ content: "a wording in between", updated_at: "2026-02-01T00:00:00.000Z" })); put(b.store, MAIN, ID, shared()); }],
  ])("a memory that is taken back and edited while it is %s does not reach the project", async (_n, prepare) => {
    await b.start(true);
    prepare();
    const done = beforeChange(() => { b.store.col(WARM).set(ID, source()); });
    const answer = await moveAs("alice");
    expect(done()).toBe(true);
    keptPrivate();
    expect(answer).toMatchObject({ moved: 0, refused: 1 });
    expect(at(WARM)!.content).toBe(NEWER);
  });

  it("a memory that is taken back and edited just before its copy is settled does not reach the project", async () => {
    await b.start(true);
    const { settleCopy, storeOver } = await import("../src/stored-text.js");
    put(b.store, WARM, ID, shared());
    const deps = guarded(), read = structuredClone(at(WARM)!), mine = uuid(8);
    await asAlice(async () => {
      expect(await storeOver(deps, MAIN, ID, new Array(768).fill(0.01), read, mine)).toBe("made");
      b.store.col(WARM).set(ID, source());
      expect(await settleCopy(deps, { collection: WARM, id: ID, read }, { collection: MAIN, id: ID, mine, wrote: mine }, "copy")).toBe(false);
    });
    keptPrivate();
    expect([at(WARM)!.content, at(MAIN)]).toEqual([NEWER, undefined]);
  });

  it("the consolidation leaves it where it is, and its record says so", async () => {
    await b.start(true);
    const { HippocampalConsolidation } = await import("../src/frontier-capabilities.js");
    const ago = (days: number): string => new Date(Date.now() - days * 86_400_000).toISOString();
    put(b.store, WARM, ID, source("private", { created_at: ago(30), updated_at: ago(1), last_consolidated: ago(1) }));
    put(b.store, MAIN, ID, shared({ created_at: ago(30) }));
    const job = new HippocampalConsolidation({ ...guarded(), qdrantRequest: async () => ({ result: { points_count: 25 } }) } as never);
    const cycle: Json = await asAlice(() => job.runConsolidationCycle());
    keptPrivate();
    expect([at(WARM)!.content, at(MAIN)!.content]).toEqual([NEWER, OLDER]);
    expect(cycle).toMatchObject({ reorganized: 0, not_moved: 1, not_moved_reason: expect.stringMatching(/more people/) });
  });
});

describe("what goes on as before", () => {
  it.each<[string, string, string]>([["both private", "private", "private"], ["both shared", "project", "project"], ["a shared memory and its private copy", "project", "private"]])("%s: the older copy gets the newer text", async (_n, memory, copy) => {
    await b.start(true);
    put(b.store, WARM, ID, source(memory));
    put(b.store, MAIN, ID, owned("alice", copy, { content: OLDER }));
    expect(await moveAs("alice")).toMatchObject({ moved: 1, refused: 0 });
    expect(at(MAIN)).toMatchObject({ content: NEWER, visibility: copy });
  });

  it.each([["without owners", {}, {}], ["with a copy that is marked as shared", {}, { visibility: "project", project: "alpha" }]])("one person, %s: the older copy gets the newer text", async (_n, memory, copy) => {
    await b.start(false);
    put(b.store, WARM, ID, { content: NEWER, type: "context", created_at: "2026-01-02T03:04:05.000Z", updated_at: "2026-03-01T00:00:00.000Z", ...memory });
    put(b.store, MAIN, ID, { content: OLDER, type: "context", created_at: "2026-01-02T03:04:05.000Z", ...copy });
    expect(await moveAs("operator")).toMatchObject({ moved: 1, refused: 0 });
    expect(at(MAIN)!.content).toBe(NEWER);
  });
});
