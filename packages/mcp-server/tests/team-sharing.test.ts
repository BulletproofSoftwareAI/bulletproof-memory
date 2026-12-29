// Sharing and taking back where other rules meet it: over the bridge, under an access policy, while a text is
// being made from the memory, when a teammate replaces it, and with the cold tier in Postgres.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, request, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT, cleanEnvironment, createStore, put, restoreEnvironment, serve, uuid, type Answer, type Server, type Store } from "./helpers/two-people.js";
import { audienceOf, newAudience, oneAudience, sharedAudience, visibilitySql, withViewerSource, type Viewer } from "../src/visibility.js";

type Json = Record<string, any>;
const MAIN = "claude_memories", WARM = "memories_warm", SHORT = "short_term_memory", AUDIT = "audit_log";
const TEXT = "the pager code is zebrafish-nine", SECRET = `${TEXT} and my own secret`;
let store: Store, open: Server[] = [];
beforeEach(() => { cleanEnvironment(); store = createStore(); store.install(); });
afterEach(async () => { for (const s of open) await s.close(); open = []; vi.unstubAllEnvs(); store.restore(); restoreEnvironment(); });
const start = async (env: Record<string, string>): Promise<Server> => { const s = await serve(env); open.push(s); return s; };
const mem = (owner: string, visibility: string, more: Json = {}): Json =>
  ({ content: TEXT, type: "context", project: PROJECT, created_at: "2026-01-02T03:04:05.000Z", owner, owner_assurance: "self-declared", visibility, ...more });
const at = (collection: string, id: string): Json => store.col(collection).get(id) as Json;
const share = (s: Server, id: string, visibility: string): Promise<Answer> => s.call("memory_share", { memory_id: id, visibility });
const policy = (principals: Json): string => {
  const file = join(mkdtempSync(join(tmpdir(), "team-sharing-")), "policy.json");
  writeFileSync(file, JSON.stringify({ version: 1, name: "t", principals }), { mode: 0o600 });
  return file;
};
/** Run `during` once, right before the first request that `when` picks. */
function before(when: (url: string, init?: RequestInit) => boolean, during: () => Promise<unknown> | void): () => boolean {
  const inner = globalThis.fetch;
  let done = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!done && when(String(input), init)) { done = true; await during(); }
    return inner(input, init);
  }) as typeof fetch;
  return () => done;
}

describe("over the bridge", () => {
  let http: HttpServer;
  const keys: Record<string, string> = {};
  const call = (as: string, tool: string, args: Json): Promise<{ status: number; text: string }> => new Promise((resolve, reject) => {
    const q = request({ host: "127.0.0.1", port: (http.address() as AddressInfo).port, path: "/tools/call", method: "POST", headers: { "content-type": "application/json", "x-api-key": keys[as] } }, (r) => {
      let text = ""; r.on("data", (d) => { text += d; }); r.on("end", () => resolve({ status: r.statusCode!, text }));
    });
    q.on("error", reject); q.end(JSON.stringify({ tool, args }));
  });
  beforeEach(async () => {
    for (const p of ["alice", "bob", "carol", "operator"]) keys[p] = randomBytes(24).toString("hex");
    for (const p of ["alice", "bob", "carol"]) vi.stubEnv(`T_${p.toUpperCase()}`, keys[p]);
    vi.stubEnv("GOVERNANCE_HTTP_PORT", "0");
    const s = await start({ GOVERNANCE_API_KEY: keys.operator, BPM_ACCESS_POLICY: policy({
      alice: { grants: ["read", "write"], projects: [PROJECT], person: "alice", key_env: "T_ALICE" },
      bob: { grants: ["read", "write"], projects: [PROJECT], person: "bob", key_env: "T_BOB" },
      carol: { grants: ["read"], projects: [PROJECT], person: "carol", key_env: "T_CAROL" },
    }) });
    http = createServer((q, r) => { void s.idx.governanceRequestHandler(q, r); });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  });
  afterEach(() => new Promise<void>((r) => http.close(() => r())));
  const verified = { owner_assurance: "verified" };

  it("a person with their own key shares later and takes back; the entry in the audit log is theirs", async () => {
    put(store, MAIN, uuid(1), mem("alice", "private", verified));
    for (const to of ["project", "private"]) {
      const a = await call("alice", "memory_share", { memory_id: uuid(1), visibility: to });
      expect(a.status, a.text).toBe(200);
      expect(at(MAIN, uuid(1)).visibility, a.text).toBe(to);
    }
    expect([...store.col(AUDIT).values()].map((e: any) => [e.action, e.owner, e.owner_assurance])).toEqual([1, 2].map(() => ["visibility_change", "alice", "verified"]));
  });

  it("nobody else can: a teammate and the operator's key get the answer for an id that does not exist", async () => {
    put(store, MAIN, uuid(1), mem("alice", "project", verified));
    for (const who of ["bob", "operator"]) {
      const [a, none] = [await call(who, "memory_share", { memory_id: uuid(1), visibility: "private" }), await call(who, "memory_share", { memory_id: uuid(9), visibility: "private" })];
      expect(a.status).toBe(none.status);
      expect(a.text.replaceAll(uuid(1), "<id>")).toBe(none.text.replaceAll(uuid(9), "<id>"));
      expect(at(MAIN, uuid(1)).visibility).toBe("project");
    }
  });

  it("without the right to write a person cannot share, but can always take back", async () => {
    put(store, MAIN, uuid(1), mem("carol", "private", verified));
    expect((await call("carol", "memory_share", { memory_id: uuid(1), visibility: "project" })).status).toBe(403);
    expect(at(MAIN, uuid(1)).visibility).toBe("private");
    at(MAIN, uuid(1)).visibility = "project";
    const back = await call("carol", "memory_share", { memory_id: uuid(1), visibility: "private" });
    expect(back.status, back.text).toBe(200);
    expect(at(MAIN, uuid(1)).visibility).toBe("private");
  });
});

describe("the memory's own project decides, not the one the server was started in", () => {
  const limited = (project: string) => start({ BPM_ACCESS_POLICY: policy({ a: { person: "alice", projects: [PROJECT], grants: ["read", "write"] } }), BPM_PRINCIPAL: "a", CLAUDE_PROJECT: project });
  it.each(["beta", "global"])("a server started in %s", async (project) => {
    const alice = await limited(project);
    put(store, MAIN, uuid(1), mem("alice", "private"));
    for (const to of ["project", "private"]) {
      const a = await share(alice, uuid(1), to);
      expect(a.json, a.text).toMatchObject({ success: true, visibility: to });
    }
  });
  it("the owner takes back a memory of a project they may no longer write in, and cannot share it", async () => {
    const alice = await limited(PROJECT);
    put(store, MAIN, uuid(1), mem("alice", "project", { project: "beta" }));
    expect((await share(alice, uuid(1), "private")).json).toMatchObject({ success: true });
    expect((await share(alice, uuid(1), "project")).text).toContain("does not allow writing in project beta");
    expect(at(MAIN, uuid(1)).visibility).toBe("private");
  });
});

describe("a summary that is being stored while its source changes", () => {
  const storing = (url: string, init?: RequestInit): boolean => init?.method === "PUT" && url.includes(`/collections/${SHORT}/points`) && String(init.body).includes("summarized_from");
  const made = (): Json[] => [...store.col(SHORT)].filter(([id]) => ![uuid(1), uuid(2)].includes(id)).map(([, p]) => p as Json);
  const summarize = (s: Server, ...ids: string[]) => s.call("memory_summarize", { memory_ids: ids, tier: "short_term" });

  it("is shared when its source stays shared", async () => {
    const alice = await start({ BPM_PERSON: "alice" });
    put(store, SHORT, uuid(1), mem("alice", "project"));
    await summarize(alice, uuid(1));
    expect(made().map((p) => [p.owner, p.visibility, p.unfinished_until ?? null])).toEqual([["alice", "project", null]]);
  });

  it("is private when the source is taken back meanwhile", async () => {
    const alice = await start({ BPM_PERSON: "alice" }), again = await start({ BPM_PERSON: "alice" });
    put(store, SHORT, uuid(1), mem("alice", "project")); put(store, SHORT, uuid(2), mem("alice", "project", { content: "another shared note" }));
    const happened = before(storing, () => share(again, uuid(1), "private"));
    await summarize(alice, uuid(1), uuid(2));
    expect([happened(), at(SHORT, uuid(1)).visibility]).toEqual([true, "private"]);
    expect(made().map((p) => [p.owner, p.visibility, p.unfinished_until ?? null])).toEqual([["alice", "private", null]]);
  });

  it("is not kept when it was a teammate's source that is taken back meanwhile", async () => {
    const alice = await start({ BPM_PERSON: "alice" }), bob = await start({ BPM_PERSON: "bob" });
    put(store, SHORT, uuid(1), mem("alice", "project"));
    before(storing, () => share(alice, uuid(1), "private"));
    const answer = await summarize(bob, uuid(1));
    expect(answer.isError).toBe(true);
    expect(made()).toEqual([]);
  });

  it.each([["in team mode", { BPM_PERSON: "alice" }], ["in one-person use", {}]])("is not kept when the source is retired meanwhile, %s", async (_name, env) => {
    const s = await start(env as Record<string, string>);
    put(store, SHORT, uuid(1), "BPM_PERSON" in env ? mem("alice", "project") : { content: TEXT, type: "context", project: PROJECT });
    const happened = before(storing, () => { Object.assign(at(SHORT, uuid(1)), { status: "retired", retired_by_rollback: "r1" }); });
    const answer = await summarize(s, uuid(1));
    expect(happened()).toBe(true);
    expect(made(), answer.text).toEqual([]);
  });

  it.each([true, false])("is not stored when the source cannot be read again: team %s", async (team) => {
    const { storeDerived } = await import("../src/stored-text.js"), { withViewerSource } = await import("../src/visibility.js"); // of one module graph
    const col = new Map<unknown, Json>(), who: Viewer = { team, person: team ? { id: "alice", assurance: "self-declared" } : null, projects: ["*"] };
    const run = withViewerSource(() => who, () => storeDerived({
      getPoint: async (c: string, id: any) => (c === MAIN && col.has(id) ? { payload: col.get(id)! } : null),
      storePoint: async (_c: string, id: any, _v: number[], p: Json) => { col.set(id, { ...p }); },
      deletePoints: async () => { col.clear(); }, scrollPoints: async () => [],
      changePayload: async (_c: string, id: any, fields: Json) => { for (const [k, v] of Object.entries(fields)) if (v === null) delete col.get(id)![k]; else col.get(id)![k] = v; },
      readAll: async () => { throw new Error("the store does not answer"); },
    }, { collection: MAIN, id: uuid(5) }, [1], { content: "made" }, [{ id: uuid(1), read: mem("alice", "project") }]));
    await expect(run).rejects.toThrow("the store does not answer");
    expect(col.size).toBe(0);
  });

  it("does not take over an owner that the payload copied", async () => {
    const { storeDerived } = await import("../src/stored-text.js"), { withViewerSource } = await import("../src/visibility.js"); // of one module graph
    const written: Json[] = [];
    const bob: Viewer = { team: true, person: { id: "bob", assurance: "self-declared" }, projects: ["*"] };
    const point = () => (written[0] ? { payload: written[0] } : null);
    await withViewerSource(() => bob, () => storeDerived({
      getPoint: async (c: string, id: any) => (c === MAIN && id === uuid(5) ? point() : null),
      storePoint: async (_c: string, _id: any, _v: number[], p: Json) => { written.push({ ...p }); },
      deletePoints: async () => {}, scrollPoints: async () => [],
      changePayload: async (_c: string, _id: any, fields: Json) => { for (const [k, v] of Object.entries(fields)) if (v === null) delete written[0][k]; else written[0][k] = v; },
    }, { collection: MAIN, id: uuid(5) }, [1], { content: "made", ...mem("alice", "project", { owner_assurance: "verified" }) }, [{ id: uuid(1), read: mem("alice", "private") }]));
    for (const k of ["owner", "owner_assurance"]) expect(written[0]).not.toHaveProperty(k);
    expect(written[0].visibility).not.toBe("project");
  });
});

describe("a text made from shared memories, when one of them is not there any more", () => {
  const shared = mem("alice", "project"), FIRST = { id: uuid(1), payload: shared }, SECOND = { id: uuid(2), payload: shared };
  it.each<[string, Json[], string[], Json | null]>([
    ["both", [FIRST, SECOND], [], { visibility: "project" }], ["both, one of them private now", [FIRST, { ...SECOND, payload: mem("alice", "private") }], [], { visibility: "private" }],
    ["one", [FIRST], [uuid(2)], null], ["none", [], [uuid(1), uuid(2)], null],
  ])("found again: %s", async (_n, found, gone, stored) => {
    const { storeDerived } = await import("../src/stored-text.js"), { withViewerSource } = await import("../src/visibility.js"); // of one module graph
    let written: Json | null = null;
    const alice: Viewer = { team: true, person: { id: "alice", assurance: "self-declared" }, projects: ["*"] }, read = shared;
    const left = await withViewerSource(() => alice, () => storeDerived({
      getPoint: async (c: string) => (c === MAIN && written ? { payload: written } : null),
      storePoint: async (_c: string, _id: any, _v: number[], p: Json) => { written = { ...p }; },
      deletePoints: async () => { written = null; }, scrollPoints: async () => [],
      readAll: async () => found as any,
      changePayload: async (_c: string, _id: any, fields: Json) => { written = { ...written, ...fields }; },
    }, { collection: MAIN, id: uuid(5) }, [1], { content: "made" }, [{ id: uuid(1), read }, { id: uuid(2), read }]));
    expect(left).toEqual(gone);
    if (stored) expect(written).toMatchObject(stored); else expect(written).toBeNull();
  });
});

describe("a source is found again", () => {
  const AT = "2026-01-01T00:00:00.000Z", LATER = "2026-02-01T00:00:00.000Z";
  it.each<[string, Json[], boolean]>([
    ["where it was read", [{ collection: MAIN, payload: { created_at: AT } }], true],
    ["where it was read, written another way", [{ collection: MAIN, payload: { created_at: "2026-01-01T01:00:00.000+01:00" } }], true],
    ["where it was read, without a date", [{ collection: MAIN, payload: {} }], true],
    ["not when another memory is there now", [{ collection: MAIN, payload: { created_at: LATER } }], false],
    ["in the tier it was moved to", [{ collection: WARM, payload: { created_at: AT } }], true],
    ["not when another memory in another tier has its id", [{ collection: WARM, payload: { created_at: LATER } }], false],
    ["not when nothing says that the one in another tier is it", [{ collection: WARM, payload: {} }], false],
  ])("%s", async (_n, rows, found) => {
    const { storeDerived } = await import("../src/stored-text.js");
    let written: Json | null = null;
    const left = await storeDerived({
      getPoint: async (c: string) => (c === MAIN && written ? { payload: written } : null),
      storePoint: async (_c: string, _id: any, _v: number[], p: Json) => { written = { ...p }; },
      deletePoints: async () => { written = null; }, scrollPoints: async () => [],
      readAll: async () => rows.map((r) => ({ ...r, id: uuid(1) })) as any,
      changePayload: async (_c: string, _id: any, fields: Json) => { written = Object.fromEntries(Object.entries({ ...written, ...fields }).filter(([, v]) => v !== null)); },
    }, { collection: MAIN, id: uuid(5) }, [1], { content: "made" }, [{ collection: MAIN, id: uuid(1), read: { created_at: AT } }]);
    expect([left, written !== null]).toEqual(found ? [[], true] : [[uuid(1)], false]);
  });
});

describe("a teammate replaces a shared memory", () => {
  const link = (s: Server) => s.call("memory_supersede", { operation: "link", new_id: uuid(3), old_ids: uuid(1) });
  const copy = (more: Json): Json => mem("alice", "private", { original_id: uuid(1), original_ids: [uuid(1)], ...more });
  beforeEach(() => { put(store, MAIN, uuid(1), mem("alice", "project")); put(store, MAIN, uuid(3), mem("bob", "project", { content: "the pager code changed" })); });

  it("the owner's private copy with other text stays in use", async () => {
    const bob = await start({ BPM_PERSON: "bob" });
    put(store, WARM, uuid(2), copy({ content: SECRET }));
    const a = await link(bob);
    expect(a.json, a.text).toMatchObject({ success: true, superseded: [uuid(1)] });
    expect(at(MAIN, uuid(1)).status).toBe("superseded");
    expect(at(WARM, uuid(2))).toEqual({ ...copy({ content: SECRET }), content_sha256: expect.any(String) });
  });

  it("copies that say the same go along, and shared ones with an earlier text", async () => {
    const bob = await start({ BPM_PERSON: "bob" });
    put(store, WARM, uuid(2), copy({}));
    put(store, WARM, uuid(4), copy({ content: "an earlier wording", visibility: "project" }));
    await link(bob);
    expect([at(WARM, uuid(2)).status, at(WARM, uuid(4)).status]).toEqual(["superseded", "superseded"]);
  });

  it("the new memory and its copies are not marked, also when they were copied from the old one", async () => {
    const bob = await start({ BPM_PERSON: "bob" });
    Object.assign(at(MAIN, uuid(3)), { original_id: uuid(1), original_ids: [uuid(1)] });
    put(store, WARM, uuid(4), mem("bob", "project", { content: "the pager code changed", original_id: uuid(3), original_ids: [uuid(3), uuid(1)] }));
    const a = await link(bob);
    expect(a.json, a.text).toMatchObject({ success: true });
    expect([at(MAIN, uuid(3)).status, at(WARM, uuid(4)).status]).toEqual([undefined, undefined]);
  });
});

describe("a copy in another project", () => {
  it("is not shared along", async () => {
    const alice = await start({ BPM_PERSON: "alice" });
    put(store, MAIN, uuid(1), mem("alice", "private"));
    put(store, WARM, uuid(2), mem("alice", "private", { project: "beta", original_id: uuid(1), original_ids: [uuid(1)] }));
    expect((await share(alice, uuid(1), "project")).json).toMatchObject({ success: true, stays_private: [{ collection: WARM, id: uuid(2) }] });
    expect(at(WARM, uuid(2)).visibility).toBe("private");
  });
});

describe("a memory that changes while it is switched", () => {
  const switching = (url: string, init?: RequestInit): boolean => init?.method === "POST" && url.includes(`/collections/${MAIN}/points/payload`) && String(init.body).includes("visibility");
  it("sharing does not show a text that was not looked at", async () => {
    const alice = await start({ BPM_PERSON: "alice" });
    put(store, MAIN, uuid(1), mem("alice", "private"));
    let shownAtOnce: unknown;
    before(switching, () => { at(MAIN, uuid(1)).content = SECRET; });
    before((url, init) => init?.method === "POST" && url.includes("/points/scroll") && at(MAIN, uuid(1)).content === SECRET, () => { shownAtOnce = at(MAIN, uuid(1)).visibility; });
    await share(alice, uuid(1), "project");
    expect(shownAtOnce).toBe("private");
  });
  it("is left alone when it belongs to somebody else by then", async () => {
    const alice = await start({ BPM_PERSON: "alice" });
    put(store, MAIN, uuid(1), mem("alice", "project"));
    before(switching, () => { at(MAIN, uuid(1)).owner = "bob"; });
    await share(alice, uuid(1), "private");
    expect(at(MAIN, uuid(1))).toMatchObject({ owner: "bob", visibility: "project" });
  });
  it("gives up after some passes and says that it is not finished", async () => {
    const alice = await start({ BPM_PERSON: "alice" });
    put(store, MAIN, uuid(1), mem("alice", "private"));
    const inner = globalThis.fetch;
    let n = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (switching(String(input), init)) at(MAIN, uuid(1)).content = `wording ${++n}`;
      return inner(input, init);
    }) as typeof fetch;
    const a = await share(alice, uuid(1), "project");
    expect(a.json).toMatchObject({ success: false, incomplete: [{ collection: MAIN, id: uuid(1) }] });
    expect(a.json.note).toContain("Not finished");
    expect(n).toBeLessThan(10);
    expect(at(MAIN, uuid(1)).visibility).toBe("private");
  });
});

describe("the cold tier in Postgres", () => {
  type Row = { id: string; content: string | null; payload: Json };
  /** Answers the statements of this module as Postgres would; `rows` null: the table does not exist. */
  async function cold(rows: Row[] | null, beforeUpdate: () => void = () => {}): Promise<Server> {
    const s = await start({ BPM_PERSON: "alice" });
    const query = async (sql: string, params: any[] = []): Promise<Json> => {
      if (!/memories_cold/.test(sql)) return { rows: [], rowCount: 0 };
      if (rows === null) throw Object.assign(new Error('relation "memory.memories_cold" does not exist'), { code: "42P01" });
      if (/^\s*SELECT/.test(sql)) return { rows: rows.map((r) => structuredClone({ id: r.id, payload: r.payload, ...(/\bcontent\b/.test(sql) ? { content: r.content } : {}) })), rowCount: rows.length };
      beforeUpdate();
      const byText = /coalesce\(content, payload->>'content'\) IS NOT DISTINCT FROM \$(\d+)::text/.exec(sql);
      const hit = rows.filter((r) => r.id === params[0] && (!/payload->>'owner' IS NOT DISTINCT FROM \$3::text/.test(sql) || (r.payload.owner ?? null) === params[2]) && (!byText || (params[Number(byText[1]) - 1] ?? null) === (r.content ?? r.payload.content ?? null)));
      for (const r of hit) Object.assign(r.payload, JSON.parse(params[1]));
      return { rows: [], rowCount: hit.length };
    };
    (await import("../src/postgres-cold.js")).setPoolForTests({ connect: async () => ({ query, release: () => {} }), query, on: () => {}, end: async () => {} } as never);
    return s;
  }
  const copyRow = (more: Json = {}, content: string | null = TEXT): Row => ({ id: uuid(2), content, payload: mem("alice", "private", { original_id: uuid(1), original_ids: [uuid(1)], ...more }) });

  it("a store without the table has no rows there: the switch is complete", async () => {
    const alice = await cold(null);
    put(store, MAIN, uuid(1), mem("alice", "private"));
    for (const to of ["project", "private"]) expect((await share(alice, uuid(1), to)).json).toMatchObject({ success: true, changed: [{ collection: MAIN, id: uuid(1) }] });
  });

  it("the text in its own column counts, which is the one that recall searches", async () => {
    const rows = [copyRow({}, SECRET)], alice = await cold(rows);
    put(store, MAIN, uuid(1), mem("alice", "private"));
    expect((await share(alice, uuid(1), "project")).json).toMatchObject({ success: true, stays_private: [{ collection: "postgres_cold", id: uuid(2) }] });
    expect(rows[0].payload.visibility).toBe("private");
  });

  it("a row whose text changed since it was read is not shared", async () => {
    const rows = [copyRow()], alice = await cold(rows, () => { rows[0].content = SECRET; });
    put(store, MAIN, uuid(1), mem("alice", "private"));
    await share(alice, uuid(1), "project");
    expect(rows[0].payload.visibility).toBe("private");
  });

  it("a row is taken back whatever its text is by then, but not from another owner", async () => {
    const rows = [copyRow({ visibility: "project" })], alice = await cold(rows, () => { rows[0].content = SECRET; });
    put(store, MAIN, uuid(1), mem("alice", "project"));
    expect((await share(alice, uuid(1), "private")).json).toMatchObject({ success: true });
    expect(rows[0].payload.visibility).toBe("private");
    const his = [copyRow({ visibility: "project" })], again = await cold(his, () => { his[0].payload.owner = "bob"; });
    at(MAIN, uuid(1)).visibility = "project";
    await share(again, uuid(1), "private");
    expect(his[0].payload).toMatchObject({ owner: "bob", visibility: "project" });
  });
});

describe("a verified person and somebody who only declares that name", () => {
  const as = <T>(assurance: "verified" | "self-declared", fn: () => T, more: Partial<Viewer> = {}): T => withViewerSource(() => ({ team: true, person: { id: "alice", assurance }, projects: ["*"], ...more }), fn);
  const verified = mem("alice", "private", { owner_assurance: "verified" }), declared = mem("alice", "private");
  it("are two audiences for private memories, so these do not become one", () => {
    as("verified", () => {
      expect(audienceOf(verified)).not.toBe(audienceOf(declared));
      expect(oneAudience([verified, declared])).toBe(false);
      expect(oneAudience([verified, { ...verified }])).toBe(true);
      expect(newAudience("private", PROJECT)).toBe(audienceOf(verified));
    });
    as("self-declared", () => { expect(newAudience("private", PROJECT)).toBe(audienceOf(declared)); });
  });
  it("are one audience for shared ones", () => {
    const [a, b] = [verified, declared].map((p) => ({ ...p, visibility: "project" }));
    as("verified", () => { expect(audienceOf(a)).toBe(audienceOf(b)); expect(sharedAudience([a, b])).toBe(PROJECT); });
  });
  it("the condition for Postgres hides the verified person's rows from the other", () => {
    expect(as("self-declared", () => visibilitySql("payload", 2)).sql).toContain("payload->>'owner_assurance' IS DISTINCT FROM 'verified'");
    expect(as("verified", () => visibilitySql("payload", 2)).sql).not.toContain("owner_assurance");
  });
});
