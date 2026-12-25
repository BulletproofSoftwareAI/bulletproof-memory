// The routes for a program that acts for one signed-in person (src/person-routes.ts), over HTTP
// against the bridge's own handler, with a key per person.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAccessPolicy } from "../src/access-control.js";
import { PROJECT, cleanEnvironment, createStore, put, restoreEnvironment, serve, uuid, type Server, type Store } from "./helpers/two-people.js";

type Json = Record<string, any>;
const MAIN = "claude_memories";
const realFetch = globalThis.fetch;
const key = (): string => randomBytes(24).toString("hex");
const DASHBOARD = ["read", "write", "verify", "forget"];
const PRINCIPALS: Record<string, Json> = {
  alice: { grants: ["read", "write"], person: "alice" },
  "alice-dashboard": { grants: DASHBOARD, person: "alice", sign_in: true },
  "bob-dashboard": { grants: DASHBOARD, person: "bob", sign_in: true, projects: ["beta"] },
  "carol-dashboard": { grants: ["read"], person: "carol", sign_in: true },
  bot: { grants: ["*"] },
};
const KEYS: Record<string, string> = { operator: key(), nobody: key(), ...Object.fromEntries(Object.keys(PRINCIPALS).map((p) => [p, key()])) };
const envOf = (principal: string): string => `PERSON_TEST_${principal.replaceAll("-", "_").toUpperCase()}`;
const owned = (owner: string, visibility: string, more: Json = {}): Json =>
  ({ content: `text of ${owner}, ${visibility}`, type: "context", project: PROJECT, created_at: "2026-01-02T03:04:05.000Z", owner, owner_assurance: "verified", visibility, ...more });

let store: Store, server: Server, http: HttpServer, base = "";
async function bridge(env: Record<string, string>): Promise<void> {
  server = await serve({ GOVERNANCE_API_KEY: KEYS.operator, ...env });
  http = createServer((req, res) => { void server.idx.governanceRequestHandler(req, res); });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
}
function teamPolicy(): string {
  const file = join(mkdtempSync(join(tmpdir(), "person-policy-")), "policy.json");
  const principals = Object.fromEntries(Object.entries(PRINCIPALS).map(([id, p]) => [id, { ...p, key_env: envOf(id) }]));
  writeFileSync(file, JSON.stringify({ version: 1, name: "team", principals }), { mode: 0o600 });
  for (const id of Object.keys(PRINCIPALS)) process.env[envOf(id)] = KEYS[id];
  return file;
}
beforeEach(() => { cleanEnvironment(); process.env.GOVERNANCE_HTTP_PORT = "0"; store = createStore(); store.install(); });
afterEach(async () => {
  await new Promise<void>((r) => http.close(() => r()));
  await server.close();
  store.restore();
  for (const id of Object.keys(PRINCIPALS)) delete process.env[envOf(id)];
  delete process.env.GOVERNANCE_HTTP_PORT;
  restoreEnvironment();
});
async function ask(as: string, path: string, body?: unknown): Promise<{ status: number; text: string; json: any }> {
  const r = await realFetch(`${base}${path}`, {
    method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", "x-api-key": KEYS[as] }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  return { status: r.status, text, json: JSON.parse(text) };
}
const read = (as: string, body: Json) => ask(as, "/person/read", body);

describe("sign_in in the access policy", () => {
  beforeEach(() => bridge({}));
  const parse = (entry: Json) => parseAccessPolicy({ version: 1, principals: { p: entry } }, "f", "");
  it("is off unless the entry sets it, and needs a person and a key", () => {
    expect(parse({ grants: ["read"], person: "a", key_env: "K" }).principals.get("p")).not.toHaveProperty("signIn");
    expect(parse({ grants: ["read"], person: "a", key_env: "K", sign_in: false }).principals.get("p")).not.toHaveProperty("signIn");
    expect(parse({ grants: ["read"], person: "a", key_env: "K", sign_in: true }).principals.get("p")).toMatchObject({ signIn: true });
    expect(() => parse({ grants: ["read"], key_env: "K", sign_in: true })).toThrow(/sign_in/);
    expect(() => parse({ grants: ["read"], person: "a", sign_in: true })).toThrow(/sign_in/);
  });
});

describe("one-person use", () => {
  it("has no person routes for the operator's key", async () => {
    await bridge({});
    put(store, MAIN, uuid(1), { content: "a text", project: PROJECT });
    for (const [path, body] of [["/person", undefined], ["/person/read", { read: "scroll", collection: MAIN }], ["/person/rights", { collection: MAIN, ids: [uuid(1)] }]] as const) {
      const a = await ask("operator", path, body);
      expect(a.status, path).toBe(403);
      expect(a.text).not.toContain("a text");
    }
  });
});

describe("a team", () => {
  beforeEach(() => bridge({ BPM_ACCESS_POLICY: teamPolicy() }));

  it("says whose key it is", async () => {
    expect((await ask("alice-dashboard", "/person")).json).toEqual({ person: "alice", assurance: "verified", principal: "alice-dashboard", sign_in: true, grants: DASHBOARD, projects: ["*"] });
    expect((await ask("alice", "/person")).json).toMatchObject({ person: "alice", principal: "alice", sign_in: false });
    expect((await ask("bob-dashboard", "/person")).json).toMatchObject({ person: "bob", projects: ["beta"] });
  });

  it("refuses the operator, a key without a person and an unknown key", async () => {
    put(store, MAIN, uuid(1), owned("alice", "project"));
    for (const [path, body] of [["/person", undefined], ["/person/read", { read: "scroll", collection: MAIN }], ["/person/rights", { collection: MAIN, ids: [uuid(1)] }]] as const) {
      for (const as of ["operator", "bot"]) {
        const a = await ask(as, path, body);
        expect(a.status, `${as} ${path}`).toBe(403);
        expect(a.text).not.toContain("alice");
      }
      expect((await ask("nobody", path, body)).status).toBe(401);
    }
  });

  it("answers only its own methods", async () => {
    expect((await ask("alice-dashboard", "/person", {})).status).toBe(404);
    expect((await ask("alice-dashboard", "/person/read")).status).toBe(404);
  });

  it("every read shows a person their own and what is shared with them, and never what is private to somebody else", async () => {
    put(store, MAIN, uuid(1), owned("alice", "private"));
    put(store, MAIN, uuid(2), owned("alice", "project"));
    put(store, MAIN, uuid(3), owned("bob", "private"));
    put(store, MAIN, uuid(4), owned("bob", "project", { project: "beta" }));
    put(store, MAIN, uuid(5), { content: "text of nobody", project: PROJECT });
    const all = [1, 2, 3, 4, 5].map(uuid), vector = Array(768).fill(0.1);
    const idsIn = async (as: string): Promise<string[][]> => [
      (await read(as, { read: "scroll", collection: MAIN, limit: 100, with_payload: true })).json.result.points,
      (await read(as, { read: "search", collection: MAIN, limit: 100, vector, with_payload: true })).json.result,
      (await read(as, { read: "points", collection: MAIN, ids: all, with_payload: true })).json.result,
    ].map((list: Json[]) => list.map((p) => String(p.id)).sort());
    for (const ids of await idsIn("alice-dashboard")) expect(ids).toEqual([uuid(1), uuid(2), uuid(4)]);
    for (const ids of await idsIn("bob-dashboard")) expect(ids).toEqual([uuid(3), uuid(4)]); // project beta only
    for (const ids of await idsIn("carol-dashboard")) expect(ids).toEqual([uuid(2), uuid(4)]);
    expect((await read("alice-dashboard", { read: "count", collection: MAIN, exact: true })).json.result.count).toBe(3);
    expect((await read("bob-dashboard", { read: "count", collection: MAIN, exact: true })).json.result.count).toBe(2);
    expect((await read("alice-dashboard", { read: "point", collection: MAIN, id: uuid(1) })).json.result.payload.content).toBe("text of alice, private");
  });

  it("a filter of the caller cannot widen what they see", async () => {
    put(store, MAIN, uuid(1), owned("alice", "private"));
    for (const filter of [{ should: [{ key: "owner", match: { value: "alice" } }] }, { must: [{ has_id: [uuid(1)] }] }, { must_not: [{ key: "owner", match: { value: "x" } }] }]) {
      expect((await read("bob-dashboard", { read: "scroll", collection: MAIN, filter })).json.result.points).toEqual([]);
      expect((await read("bob-dashboard", { read: "count", collection: MAIN, filter })).json.result.count).toBe(0);
    }
  });

  it("a hidden memory is answered like one that does not exist", async () => {
    put(store, MAIN, uuid(1), owned("alice", "private"));
    const both = async (body: (id: string) => Json, path = "/person/read"): Promise<void> => {
      const hidden = await ask("bob-dashboard", path, body(uuid(1))), missing = await ask("bob-dashboard", path, body(uuid(9)));
      expect(hidden).toEqual(missing);
    };
    await both((id) => ({ read: "point", collection: MAIN, id }));
    await both((id) => ({ read: "points", collection: MAIN, ids: [id] }));
    await both((id) => ({ collection: MAIN, ids: [id] }), "/person/rights");
  });

  it("the list of reads is closed", async () => {
    put(store, MAIN, uuid(1), owned("alice", "project"));
    const before = store.dump();
    for (const body of [
      null, {}, [], { read: "delete", collection: MAIN, ids: [uuid(1)] }, { read: "scroll" }, { read: "scroll", collection: "a/points/delete" }, { read: "scroll", collection: "../x" },
      { read: "scroll", collection: MAIN, with_vector: true }, { read: "scroll", collection: MAIN, limit: 10_001 }, { read: "point", collection: MAIN, id: "../../memory_quarantine/points/1" },
      { read: "search", collection: MAIN, vector: [] }, { read: "scroll", collection: MAIN, path: "/x" },
    ]) {
      expect((await ask("alice-dashboard", "/person/read", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(store.dump()).toEqual(before);
  });

  it("internal collections do not exist here", async () => {
    for (const collection of ["memory_quarantine", "open_deletes"]) {
      put(store, collection, uuid(1), owned("alice", "private"));
      for (const more of [{ read: "collection" }, { read: "scroll" }, { read: "count" }, { read: "point", id: uuid(1) }]) {
        expect((await read("alice-dashboard", { collection, ...more })).status).toBe(404);
      }
      expect((await ask("alice-dashboard", "/person/rights", { collection, ids: [uuid(1)] })).status).toBe(404);
    }
    put(store, MAIN, uuid(1), owned("alice", "private"));
    const listed = (await read("alice-dashboard", { read: "collections" })).json.result.collections.map((c: Json) => c.name);
    expect(listed).toContain(MAIN);
    expect(listed).not.toContain("memory_quarantine");
    expect(listed).not.toContain("open_deletes");
  });

  it("a store that fails is a fixed text, and never an empty answer", async () => {
    store.failing.add(MAIN);
    const a = await read("alice-dashboard", { read: "scroll", collection: MAIN });
    expect(a.status).toBe(502);
    expect(a.json).toEqual({ error: "The store could not be read" });
  });

  it("the rights follow owner, project, grants and the kind of key", async () => {
    put(store, MAIN, uuid(1), owned("alice", "private"));
    put(store, MAIN, uuid(2), owned("bob", "project", { project: "beta" }));
    put(store, MAIN, uuid(3), owned("alice", "project"));
    put(store, MAIN, uuid(4), owned("alice", "project", { project: "global" }));
    const rights = async (as: string): Promise<Record<string, Json>> => {
      const a = await ask(as, "/person/rights", { collection: MAIN, ids: [1, 2, 3, 4, 9].map(uuid) });
      expect(a.status, a.text).toBe(200);
      return Object.fromEntries(a.json.memories.map((m: Json) => [Number(m.id.slice(-2)), { ...m, may: Object.keys(m.may).filter((k) => m.may[k]) }]));
    };
    const alice = await rights("alice-dashboard");
    expect(Object.keys(alice)).toEqual(["1", "2", "3", "4"]);
    expect(alice[1]).toMatchObject({ owner: "alice", visibility: "private", project: PROJECT, mine: true, may: ["edit", "confirm", "forget", "share"] });
    expect(alice[2]).toMatchObject({ owner: "bob", visibility: "project", mine: false, may: ["edit", "confirm", "forget"] });
    expect(alice[3].may).toEqual(["edit", "confirm", "forget", "take_back"]);
    expect(alice[4].may).toEqual([]); // "global" needs global_write
    const assistant = await rights("alice");
    expect(assistant[1].may).toEqual(["edit", "share"]); // no forget grant, and its key is not for signing in
    const bob = await rights("bob-dashboard");
    expect(Object.keys(bob)).toEqual(["2", "4"]);
    expect(bob[2].may).toEqual(["edit", "confirm", "forget", "take_back"]);
    const carol = await rights("carol-dashboard");
    for (const m of Object.values(carol)) expect(m.may).toEqual([]);
  });
});
