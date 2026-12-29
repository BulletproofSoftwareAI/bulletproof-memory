// The operator hands the memories of somebody who has left to a teammate: counted first, changed
// only when the count is given back, private ones only when asked for, and written to the audit log.
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/memory-handover-cli.js";
import { HANDED_OVER, type HandoverDeps } from "../src/memory-handover.js";
import { EARLIER_WORDINGS } from "../src/open-delete.js";
import { WRITE_TARGETS } from "../src/workflow-groups.js";
import { PROJECT, cleanEnvironment, createStore, put, restoreEnvironment, serve, uuid, type Server, type Store } from "./helpers/two-people.js";
import { QDRANT_URL } from "./helpers/qdrant-erasure-stub.js";

type Json = Record<string, any>;
const MAIN = "claude_memories", HOT = "memories_hot", AUDIT = "audit_log";
const SHARED = uuid(1), PRIVATE = uuid(2), HIS = uuid(3), NONE = uuid(4), HOTTER = uuid(5), NOWHERE = uuid(6);
let store: Store, servers: Server[], lines: string[], statements: Array<{ text: string; params: unknown[] }>, requests: string[];
let deps: HandoverDeps, dir: string, policy: string;
const write = (text: string): void => writeFileSync(policy, text, { mode: 0o600 });
const mem = (owner: string | undefined, visibility: string, more: Json = {}): Json =>
  ({ content: "the pager code is zebrafish-nine", type: "context", project: PROJECT, created_at: "2026-01-02T03:04:05.000Z", ...(owner ? { owner, owner_assurance: "self-declared" } : {}), visibility, ...more });

beforeEach(() => {
  cleanEnvironment();
  store = createStore(); store.install();
  servers = []; lines = []; statements = []; requests = [];
  dir = mkdtempSync(join(tmpdir(), "bpm-handover-")); policy = join(dir, "policy.json");
  write(JSON.stringify({ version: 1, name: "team", principals: { bob: { person: "bob", grants: ["read"] } } }));
  put(store, MAIN, SHARED, mem("alex", "project"));
  put(store, MAIN, PRIVATE, mem("alex", "private"));
  put(store, MAIN, HIS, mem("bob", "private"));
  put(store, MAIN, NONE, mem(undefined, "project"));
  put(store, MAIN, NOWHERE, mem("alex", "project", { project: "" })); // shared with nobody
  put(store, HOT, HOTTER, mem("alex", "project", { owner_assurance: "verified" }));
  deps = {
    qdrant: async (method, path, body) => {
      requests.push(`${method} ${path.split("?")[0]}`);
      const res = await fetch(`${QDRANT_URL}${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Qdrant answered ${res.status}`);
      return ((await res.json()) as Json).result;
    },
    sql: null, mirrorAudit: async () => true,
  };
});
afterEach(async () => { for (const s of servers) await s.close(); store.restore(); restoreEnvironment(); rmSync(dir, { recursive: true, force: true }); });
const go = async (...argv: string[]): Promise<number> => {
  lines = [];
  process.env.BPM_ACCESS_POLICY = policy;
  try { return await run(argv, deps, (l) => lines.push(l)); } finally { delete process.env.BPM_ACCESS_POLICY; }
};
const said = (): string => lines.join("\n");
const owner = (collection: string, id: string): unknown => (store.col(collection).get(id) as Json).owner;
const entries = (): Json[] => [...store.col(AUDIT).values()].filter((p) => (p as Json).action === "ownership_handover") as Json[];
const records = (collection: string): Json => structuredClone(Object.fromEntries(store.col(collection)));
const memories = (): string => JSON.stringify([records(MAIN), records(HOT)]);

describe("the count", () => {
  it("says what there is, changes nothing and names the number to give back", async () => {
    const before = memories();
    expect(await go("--from", "alex", "--to", "bob")).toBe(0);
    expect(said()).toMatch(/claude_memories\s+1 shared\s+2 private/);
    expect(said()).toMatch(/memories_hot\s+1 shared\s+0 private/);
    expect(said()).toContain("--confirm 2");
    expect(said()).toContain("2 private records stay hidden with alex");
    expect(said()).not.toContain("zebrafish");
    expect(memories()).toBe(before);
    expect(requests.every((r) => r.endsWith("/points/count"))).toBe(true);
    expect(await go("--from", "alex", "--to", "bob", "--include-private")).toBe(0);
    expect(said()).toContain("--confirm 4");
  });

  it("warns about a name that the access policy does not know, and says when Postgres was not looked at", async () => {
    await go("--from", "alex", "--to", "bbo");
    expect(said()).toContain("bbo is not in the access policy");
    expect(said()).not.toContain("--confirm 2");
    expect(said()).toContain("Postgres is not set up here");
  });

  it("does not count when a place cannot be read", async () => {
    const real = deps.qdrant;
    deps.qdrant = async (m, p, b) => { if (p.includes(HOT)) throw new Error("Qdrant answered 500"); return real(m, p, b); };
    expect(await go("--from", "alex", "--to", "bob")).toBe(1);
    expect(said()).not.toContain("--confirm");
  });
});

describe("the hand-over", () => {
  it("gives the shared ones to the teammate, and nothing else changes in them", async () => {
    const main = records(MAIN), hot = records(HOT);
    expect(await go("--from", "alex", "--to", "bob", "--confirm", "2")).toBe(0);
    expect(records(MAIN)).toEqual({ ...main, [SHARED]: { ...main[SHARED], owner: "bob" } });
    expect(records(HOT)).toEqual({ [HOTTER]: { ...hot[HOTTER], owner: "bob" } });
    expect(said()).toMatch(/alex still owns:\n\s+claude_memories\s+0 shared\s+2 private/);
  });

  it("gives the private ones only when asked: then they are the new owner's, and nobody else's", async () => {
    const bob = await serve({ BPM_PERSON: "bob" }), carol = await serve({ BPM_PERSON: "carol" });
    servers.push(bob, carol);
    const mine = async (s: Server): Promise<boolean> => (await s.call("memory_share", { memory_id: PRIVATE, visibility: "private" })).json.success;
    expect([await mine(bob), await mine(carol)]).toEqual([false, false]);
    expect(await go("--from", "alex", "--to", "bob", "--include-private", "--confirm", "4")).toBe(0);
    expect([owner(MAIN, SHARED), owner(MAIN, PRIVATE), owner(MAIN, NOWHERE), owner(HOT, HOTTER), owner(MAIN, NONE)]).toEqual(["bob", "bob", "bob", "bob", undefined]);
    expect([await mine(bob), await mine(carol)]).toEqual([true, false]);
  });

  it("is refused with another number than there are now, and without one that is a number", async () => {
    const before = memories();
    for (const n of ["1", "3", "4"]) expect(await go("--from", "alex", "--to", "bob", "--confirm", n), n).toBe(2);
    expect(said()).toContain("there are 2 records to hand over now, not 4");
    for (const n of ["yes", "", "-1"]) expect(await go("--from", "alex", "--to", "bob", "--confirm", n), n).toBe(64);
    expect(await go("--from", "carol", "--to", "bob", "--confirm", "0")).toBe(2);
    expect(memories()).toBe(before);
    expect(entries()).toEqual([]);
  });

  it("is refused for one person twice, a name that is none, and words it does not know", async () => {
    expect(await go("--from", "alex", "--to", "alex")).toBe(2);
    expect(await go("--from", "alex", "--to", "a b")).toBe(2);
    for (const bad of [["--from", "alex"], ["--from", "alex", "--to", "bob", "--force"], ["--from", "alex", "--from", "x", "--to", "bob"], []]) expect(await go(...bad)).toBe(64);
    expect(requests).toEqual([]);
  });
});

describe("the receiver", () => {
  it.each<[string, () => void, string, string]>([
    ["is not in the access policy", () => {}, "bbo", "bbo is not in the access policy"],
    ["cannot be looked up: the file is broken", () => write("{"), "bob", "could not be read"],
    ["cannot be looked up: there is no file", () => rmSync(policy), "bob", "could not be read"],
    ["cannot be looked up: none is set", () => { policy = ""; }, "bob", "bob is not in the access policy"],
  ])("%s: nothing is handed over", async (_what, prepare, to, text) => {
    const before = memories();
    prepare();
    expect(await go("--from", "alex", "--to", to, "--confirm", "2")).toBe(2);
    expect(said()).toContain(text);
    expect([memories(), entries(), requests]).toEqual([before, [], []]);
  });
});

describe("what was added or changed while it ran", () => {
  const LATE = uuid(7);
  /** Do `what` just before the first request to `path` in the main collection. */
  const before = (path: string, nth: number, what: () => void): void => {
    const real = deps.qdrant;
    let n = 0;
    deps.qdrant = async (m, p, b) => { if (p.startsWith(`/collections/${MAIN}/points/${path}`) && ++n === nth) what(); return real(m, p, b); };
  };
  const last = (): Json => entries().at(-1)!.details;

  it("the number is of the records that were really handed over, in the answer and in the audit log", async () => {
    before("scroll", 1, () => put(store, MAIN, LATE, mem("alex", "project")));
    expect(await go("--from", "alex", "--to", "bob", "--confirm", "2")).toBe(0);
    expect(owner(MAIN, LATE)).toBe("bob");
    expect(said()).toContain("Done: 3 records of alex now belong to bob, 2 were counted before.");
    expect(last()).toMatchObject({ phase: "finished", complete: true, moved: { [MAIN]: 2, [HOT]: 1 } });
  });

  it("a record that is taken back meanwhile stays, and is not counted", async () => {
    before("payload", 1, () => { (store.col(MAIN).get(SHARED) as Json).visibility = "private"; });
    expect(await go("--from", "alex", "--to", "bob", "--confirm", "2")).toBe(0);
    expect(owner(MAIN, SHARED)).toBe("alex");
    expect(said()).toContain("Done: 1 record of alex now belongs to bob, 2 were counted before.");
    expect(last()).toMatchObject({ moved: { [HOT]: 1 } });
  });

  it("a record that comes too late is left, and the command says that it has not finished", async () => {
    before("payload", 1, () => put(store, MAIN, LATE, mem("alex", "project")));
    expect(await go("--from", "alex", "--to", "bob", "--confirm", "2")).toBe(1);
    expect(owner(MAIN, LATE)).toBe("alex");
    expect(said()).toContain("Handed over: 2 records. Not finished: 1 record was added or changed meanwhile.");
    expect(last()).toMatchObject({ complete: false, moved: { [MAIN]: 1, [HOT]: 1 } });
  });

  it("more records than one request takes", async () => {
    for (let i = 100; i < 1350; i++) put(store, MAIN, uuid(i), mem("alex", "project"));
    expect(await go("--from", "alex", "--to", "bob", "--confirm", "1252")).toBe(0);
    expect(said()).toContain("Done: 1252 records of alex now belong to bob. It is in the audit log.");
    expect(last()).toMatchObject({ moved: { [MAIN]: 1251, [HOT]: 1 } });
  });
});

describe("the audit log", () => {
  it("has an entry from before the first change and one from the end, with counts and no text", async () => {
    await go("--from", "alex", "--to", "bob", "--confirm", "2");
    expect(entries().map((e) => e.details)).toEqual([
      { from: "alex", to: "bob", include_private: false, phase: "started", records: { [MAIN]: { shared: 1, private: 2 }, [HOT]: { shared: 1, private: 0 } } },
      { from: "alex", to: "bob", include_private: false, phase: "finished", complete: true, moved: { [MAIN]: 1, [HOT]: 1 }, left: { [MAIN]: { shared: 0, private: 2 } } },
    ]);
    const first = requests.findIndex((r) => r === `PUT /collections/${AUDIT}/points`), change = requests.findIndex((r) => r.endsWith("/points/payload"));
    expect(first).toBeGreaterThan(-1);
    expect(change).toBeGreaterThan(first);
  });

  it("comes first: when it cannot be written, in either place, nothing changes", async () => {
    const before = memories(), real = deps.qdrant;
    deps.qdrant = async (m, p, b) => { if (m === "PUT") throw new Error("Qdrant answered 500"); return real(m, p, b); };
    expect(await go("--from", "alex", "--to", "bob", "--confirm", "2")).toBe(1);
    deps = { ...deps, qdrant: real, mirrorAudit: async () => false };
    expect(await go("--from", "alex", "--to", "bob", "--confirm", "2")).toBe(1);
    expect(memories()).toBe(before);
  });
});

describe("the rows in Postgres", () => {
  const use = (counts: Record<string, [number, number]>, fail?: { on: RegExp; code: string }): void => {
    deps.sql = async (text, params) => {
      statements.push({ text, params });
      if (fail?.on.test(text)) throw Object.assign(new Error("no"), { code: fail.code });
      const name = /memory\.(\w+)/.exec(text)![1], [all, shared] = counts[name] ?? [0, 0];
      if (!text.startsWith("UPDATE")) return { rows: [{ all, shared }], rowCount: 1 };
      const some = text.includes(" AND ");
      counts[name] = [some ? all - shared : 0, 0];
      return { rows: [], rowCount: some ? shared : all };
    };
  };
  const updates = () => statements.filter((s) => s.text.startsWith("UPDATE"));

  it("past sessions are private: they go along only when asked", async () => {
    use({ session_transcripts: [3, 0], session_concepts: [2, 0], memories_cold: [5, 1] });
    expect(await go("--from", "alex", "--to", "bob")).toBe(0);
    expect(said()).toContain("--confirm 3");
    expect(await go("--from", "alex", "--to", "bob", "--confirm", "3")).toBe(0);
    expect(updates()).toHaveLength(4);
    for (const { text, params } of updates()) {
      expect(params).toEqual(["alex", "bob"]);
      expect(text).toMatch(/session_/.test(text) ? / AND false$/ : / AND \(payload->>'visibility' = 'project'/);
    }
    statements = [];
    expect(await go("--from", "alex", "--to", "bob", "--include-private", "--confirm", "11")).toBe(0);
    expect(said()).toContain("Done: 11 records of alex");
    expect(entries().at(-1)!.details.moved).toEqual({ [MAIN]: 2, "memory.session_transcripts": 3, "memory.session_concepts": 2, "memory.memories_cold": 4 });
    expect(updates()).toHaveLength(4);
    for (const { text } of updates()) expect(text).toMatch(/WHERE (payload->>'owner'|owner) = \$1::text$/);
  });

  it("a table or column that does not exist has none; any other error stops it", async () => {
    use({}, { on: /session_concepts/, code: "42703" });
    expect(await go("--from", "alex", "--to", "bob")).toBe(0);
    use({}, { on: /session_concepts/, code: "57P01" });
    expect(await go("--from", "alex", "--to", "bob", "--confirm", "2")).toBe(1);
    expect(said()).toContain("Postgres error 57P01");
    expect(owner(MAIN, SHARED)).toBe("alex");
  });
});

it("no part of the memory server leads to it: only the command does", () => {
  const src = new URL("../src/", import.meta.url);
  const users = readdirSync(src).filter((f) => f.endsWith(".ts") && /["']\.\/memory-handover/.test(readFileSync(new URL(f, src), "utf8")));
  expect(users).toEqual(["memory-handover-cli.ts"]);
});

it("covers every collection the server stores memories in, and leaves the audit log as it is", () => {
  const names = [...readFileSync(new URL("../src/index.ts", import.meta.url), "utf8").match(/const COLLECTIONS = \{[\s\S]*?\n\};/)![0].matchAll(/^\s+[A-Z_]+: "(\w+)"/gm)].map((m) => m[1]);
  expect(names.length).toBeGreaterThan(10);
  expect(names.filter((n) => !HANDED_OVER.includes(n))).toEqual(["obsidian_docs", "audit_log"]);
  expect(WRITE_TARGETS.filter((n) => !HANDED_OVER.includes(n))).toEqual(["audit_log"]); // what the workflows write has an owner too
});

it("covers what the other tools store for a person", () => {
  const src = new URL("../src/", import.meta.url), text = readdirSync(src).filter((f) => f.endsWith(".ts")).map((f) => readFileSync(new URL(f, src), "utf8"));
  const all = text.join("\n"), asked = [...all.matchAll(/ensureCollection\((\w+_COLLECTIONS)\.(\w+)\)/g)];
  const names = asked.map(([, group, key]) => {
    const file = text.find((t) => t.includes(`export const ${group} = {`))!;
    const value = new RegExp(`\\b${key}: ([\\w"]+)`).exec(file.slice(file.indexOf(`export const ${group} = {`)))![1];
    return value.startsWith('"') ? value.slice(1, -1) : new RegExp(`const ${value} = "(\\w+)"`).exec(file)![1];
  });
  expect(names.length).toBeGreaterThan(30);
  expect(names.filter((n) => !HANDED_OVER.includes(n))).toEqual(["delegation_tokens"]); // a right, not a memory
});

it("hands over what a memory said before an edit", async () => {
  store.missing.delete(EARLIER_WORDINGS);
  put(store, EARLIER_WORDINGS, SHARED, mem("alex", "private"));
  expect(await go("--from", "alex", "--to", "bob", "--include-private", "--confirm", "5")).toBe(0);
  expect(owner(EARLIER_WORDINGS, SHARED)).toBe("bob");
});

it("hands over a record of another tool", async () => {
  put(store, "self_assessments", SHARED, mem("alex", "private"));
  expect(await go("--from", "alex", "--to", "bob", "--include-private", "--confirm", "5")).toBe(0);
  expect(owner("self_assessments", SHARED)).toBe("bob");
});
