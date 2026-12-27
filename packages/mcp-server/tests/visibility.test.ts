// The rule for whose memories a caller sees, and the guard every Qdrant request goes
// through (src/visibility.ts; docs/TEAM-MEMORY.md).
import { describe, expect, it } from "vitest";
import {
  NOT_THERE, asSystem, audienceOf, canSee, currentViewer, guardedQdrant, loadTeamSettings, sharedAudience, visibilitySql, withViewerSource,
  type Viewer,
} from "../src/visibility.js";

type Json = Record<string, any>;
const viewer = (over: Partial<Viewer> = {}): Viewer => ({
  team: true, person: { id: "alice", assurance: "self-declared" }, projects: ["*"], ...over,
});
const alice = viewer();
const bob = viewer({ person: { id: "bob", assurance: "self-declared" } });
const nobody = viewer({ person: null });
const solo = viewer({ team: false, person: null });
const priv = (owner: string, more: Json = {}) => ({ content: "x", project: "apollo", owner, owner_assurance: "self-declared", visibility: "private", ...more });
const shared = (owner: string, more: Json = {}) => priv(owner, { visibility: "project", ...more });

describe("canSee", () => {
  it("shows a private memory to its owner only", () => {
    expect(canSee(alice, priv("alice"))).toBe(true);
    expect(canSee(bob, priv("alice"))).toBe(false);
    expect(canSee(nobody, priv("alice"))).toBe(false);
    expect(canSee(solo, priv("alice"))).toBe(false);
  });
  it("treats a missing or unknown visibility as private", () => {
    for (const visibility of [undefined, null, "", "public", "Project", 1]) {
      expect(canSee(bob, priv("alice", { visibility }))).toBe(false);
    }
  });
  it("shows a project memory to people of that project only", () => {
    expect(canSee(bob, shared("alice"))).toBe(true);
    expect(canSee(viewer({ projects: ["apo*"] }), shared("carol"))).toBe(true);
    expect(canSee(viewer({ projects: ["zeus"], person: bob.person }), shared("alice"))).toBe(false);
    expect(canSee(bob, shared("alice", { project: "" }))).toBe(false);
    expect(canSee(bob, shared("alice", { project: undefined }))).toBe(false);
  });
  it("shows what is shared in global to everyone who may read a project, and to nobody else", () => {
    const g = shared("alice", { project: "global" });
    expect(canSee(viewer({ projects: ["zeus"], person: bob.person }), g)).toBe(true);
    expect(canSee(viewer({ projects: [], person: null }), g)).toBe(false);
    expect(canSee(viewer({ projects: ["zeus"], person: bob.person }), priv("alice", { project: "global" }))).toBe(false);
  });
  it("keeps a verified person's private memory from someone who only declares that name", () => {
    const m = priv("alice", { owner_assurance: "verified" });
    expect(canSee(alice, m)).toBe(false);
    expect(canSee(viewer({ person: { id: "alice", assurance: "verified" } }), m)).toBe(true);
  });
  it("gives memories without an owner to the named person only, and to everyone outside team mode", () => {
    const old = { content: "x", project: "apollo" };
    expect(canSee(alice, old)).toBe(false);
    expect(canSee(viewer({ unownedOwner: "alice" }), old)).toBe(true);
    expect(canSee({ ...bob, unownedOwner: "alice" }, old)).toBe(false);
    expect(canSee({ ...nobody, unownedOwner: "alice" }, old)).toBe(false);
    expect(canSee(solo, old)).toBe(true);
  });
  it("never lets a malformed owner count as no owner in team mode or as the viewer", () => {
    for (const owner of [{}, [], 0, "", " alice"]) expect(canSee({ ...bob, unownedOwner: "bob" }, priv(owner as any))).toBe(false);
  });
});

describe("team settings", () => {
  it("is off without any setting", () => expect(loadTeamSettings({}, false)).toEqual({ team: false, person: null }));
  it("is on with BPM_PERSON, BPM_TEAM or a policy person", () => {
    expect(loadTeamSettings({ BPM_PERSON: "alice" }, false)).toMatchObject({ team: true, person: { id: "alice", assurance: "self-declared" } });
    expect(loadTeamSettings({ BPM_TEAM: "on" }, false)).toMatchObject({ team: true, person: null });
    expect(loadTeamSettings({}, true)).toMatchObject({ team: true, person: null });
  });
  it("an unusable value turns team mode on with no person, and is reported without its text", () => {
    for (const env of [{ BPM_PERSON: "a b" }, { BPM_TEAM: "maybe" }, { BPM_PERSON: "alice", BPM_TEAM: "off" }, { BPM_UNOWNED_OWNER: "a b" }]) {
      const s = loadTeamSettings(env, false);
      expect(s).toMatchObject({ team: true, person: null });
      expect(s.problem).toBeTruthy();
      expect(s.problem).not.toContain("a b");
      expect(s.unownedOwner).toBeUndefined();
    }
  });
});

describe("audience of a derived text", () => {
  it("is shared only when every source is shared in one project", () => {
    expect(sharedAudience([shared("alice"), shared("bob")])).toBe("apollo");
    expect(sharedAudience([shared("alice"), priv("bob")])).toBeNull();
    expect(sharedAudience([shared("alice"), shared("bob", { project: "zeus" })])).toBeNull();
    expect(sharedAudience([shared("alice"), undefined])).toBeNull();
    expect(sharedAudience([])).toBeNull();
  });
  it("differs between a private and a shared memory", () => {
    expect(audienceOf(priv("alice"))).not.toBe(audienceOf(shared("alice")));
    expect(audienceOf(shared("alice"))).toBe(audienceOf(shared("bob")));
  });
});

/** Run one request as `v` against a store that answers `answer`; returns what was sent and what came back. */
async function run(v: Viewer, method: string, path: string, body: unknown, answer: (method: string, path: string, body: any) => unknown) {
  const sent: Array<{ method: string; path: string; body: any }> = [];
  const send = async (m: string, p: string, b?: unknown) => { sent.push({ method: m, path: p, body: b }); return answer(m, p, b); };
  const out = await withViewerSource(() => v, () => guardedQdrant(method, path, body, send));
  return { out: out as any, sent };
}
const points = [{ id: 1, payload: priv("alice") }, { id: 2, payload: shared("alice") }, { id: 3, payload: priv("bob") }];

describe("guardedQdrant: reads", () => {
  const C = "/collections/claude_memories";
  it.each([
    ["POST", `${C}/points/search`, { vector: [1], limit: 9, with_payload: true }, () => ({ result: points })],
    ["POST", `${C}/points/scroll`, { limit: 9, with_payload: true }, () => ({ result: { points, next_page_offset: null } })],
    ["POST", `${C}/points`, { ids: [1, 2, 3], with_payload: true }, () => ({ result: points })],
  ])("%s %s returns only what the person sees", async (m, p, b, a) => {
    const got = (r: any) => (Array.isArray(r.result) ? r.result : r.result.points).map((x: any) => x.id);
    expect(got((await run(bob, m, p, b, a)).out)).toEqual([2, 3]);
    expect(got((await run(alice, m, p, b, a)).out)).toEqual([1, 2]);
    expect(got((await run(nobody, m, p, b, a)).out)).toEqual([2]);
    expect(got((await run(solo, m, p, b, a)).out)).toEqual([2]);
  });
  it("sends a one-person request unchanged", async () => {
    const body = { limit: 9, with_payload: true, filter: { must: [{ key: "type", match: { value: "fact" } }] } };
    expect((await run(solo, "POST", `${C}/points/scroll`, body, () => ({ result: { points: [] } }))).sent).toEqual([{ method: "POST", path: `${C}/points/scroll`, body }]);
  });
  it("decides on a request that asks for no payload, and does not add the fields to the answer", async () => {
    for (const with_payload of [false, ["type"], { include: ["type"] }, { exclude: ["owner"] }]) {
      const { out, sent } = await run(bob, "POST", `${C}/points/scroll`, { limit: 9, with_payload }, () => ({ result: { points: structuredClone(points) } }));
      expect(out.result.points.map((p: any) => p.id)).toEqual([2, 3]);
      expect(sent[0].body.with_payload).not.toEqual(with_payload);
      for (const p of out.result.points) expect(p.payload ?? {}).not.toHaveProperty("owner");
    }
  });
  it("knows that a scroll and a read by id return the payload unless told otherwise, and a search does not", async () => {
    const scroll = await run(bob, "POST", `${C}/points/scroll`, { limit: 9 }, () => ({ result: { points } }));
    expect(scroll.out.result.points).toEqual([points[1], points[2]]);
    expect((await run(bob, "POST", `${C}/points`, { ids: [1, 2] }, () => ({ result: points.slice(0, 2) }))).out.result).toEqual([points[1]]);
    expect((await run(bob, "POST", `${C}/points/search`, { vector: [1], limit: 9 }, () => ({ result: points }))).out.result).toEqual([{ id: 2 }, { id: 3 }]);
  });
  it("sends one request when nothing was hidden, and hands the answer on as it is", async () => {
    const answer = { result: { points: [points[1]], next_page_offset: 9 }, status: "ok" };
    const { out, sent } = await run(bob, "POST", `${C}/points/scroll`, { limit: 5 }, () => answer);
    expect(sent).toHaveLength(1);
    expect(out).toEqual(answer);
  });
  it("drops a point whose payload did not come back", async () => {
    expect((await run(bob, "POST", `${C}/points`, { ids: [1], with_payload: true }, () => ({ result: [{ id: 1 }] }))).out.result).toEqual([]);
  });
  it("answers a hidden point by id like one that is not there", async () => {
    await expect(run(bob, "GET", `${C}/points/1`, undefined, () => ({ result: points[0] }))).rejects.toBe(NOT_THERE);
    expect((await run(bob, "GET", `${C}/points/2`, undefined, () => ({ result: points[1] }))).out.result.id).toBe(2);
  });
  it("counts only what the person sees", async () => {
    const asked = await run(bob, "POST", `${C}/points/count`, { filter: { must: [{ key: "type", match: { value: "fact" } }] }, exact: true }, () => ({ result: { count: 1 } }));
    expect(asked.sent).toHaveLength(1);
    expect(JSON.stringify(asked.sent[0].body)).toMatch(/"fact".*"owner".*"bob"/);
    const { out, sent } = await run(bob, "GET", C, undefined, (_m, p) => (p.endsWith("/count") ? { result: { count: 2 } } : { result: { points_count: 99, vectors_count: 99, indexed_vectors_count: 99, config: {} } }));
    expect(out.result).toEqual({ points_count: 2, config: {} });
    expect(sent[1].body.exact).toBe(true);
    expect(JSON.stringify(sent[1].body.filter)).toContain("bob");
  });
  it("counts only what the person sees when the policy names projects by prefix", async () => {
    // The filter cannot say "starts with": without a second look the count would hold what the person may not read.
    const prefix = viewer({ person: bob.person, projects: ["apo*"] });
    const all = [{ id: 1, payload: shared("alice") }, { id: 2, payload: shared("alice", { project: "zeus" }) }, { id: 3, payload: shared("alice", { project: "zeus-two" }) }, { id: 4, payload: priv("bob", { project: "zeus" }) }];
    const pages: Json = { first: { points: all.slice(0, 2), next_page_offset: 3 }, 3: { points: all.slice(2), next_page_offset: null } };
    const store = (_m: string, p: string, b: any) => (p.endsWith("/count") ? { result: { count: all.length } } : p.endsWith("/scroll") ? { result: pages[b.offset ?? "first"] } : { result: { points_count: 99, config: {} } });
    const filter = { must: [{ key: "type", match: { value: "fact" } }] };
    const counted = await run(prefix, "POST", `${C}/points/count`, { filter, exact: true }, store);
    expect(counted.out.result).toEqual({ count: 2 });
    for (const s of counted.sent) expect(s.body.filter.must[0]).toEqual(filter);
    expect((await run(prefix, "GET", C, undefined, store)).out.result).toEqual({ points_count: 2, config: {} });
  });
  it("asks the store only for what the person may see, so that hidden records take no place in the answer", async () => {
    const own = { must: [{ key: "type", match: { value: "fact" } }] };
    const seenBy = { should: [
      { must: [{ key: "visibility", match: { value: "project" } }, { key: "project", match: { any: ["apollo", "global"] } }], must_not: [{ is_empty: { key: "project" } }, { key: "project", match: { value: "" } }, { is_empty: { key: "owner" } }] },
      { must: [{ key: "owner", match: { value: "bob" } }], must_not: [{ key: "owner_assurance", match: { value: "verified" } }] },
    ] };
    const v = viewer({ person: bob.person, projects: ["apollo"] });
    for (const op of ["search", "scroll"]) {
      const answer = () => ({ result: op === "search" ? [] : { points: [] } });
      expect((await run(v, "POST", `${C}/points/${op}`, { limit: 3, filter: own }, answer)).sent[0].body.filter).toEqual({ must: [own, seenBy] });
      expect((await run(v, "POST", `${C}/points/${op}`, { limit: 3 }, answer)).sent[0].body.filter).toEqual(seenBy);
    }
  });
  it("reads on until a page is full, so a pager does not stop early", async () => {
    const pages: Json = { none: { points: [points[0]], next_page_offset: 2 }, 2: { points: [points[1]], next_page_offset: 3 }, 3: { points: [points[2]], next_page_offset: null } };
    const { out } = await run(bob, "POST", `${C}/points/scroll`, { limit: 1, with_payload: true }, (_m, _p, b) => ({ result: pages[b.offset ?? "none"] }));
    expect(out.result).toEqual({ points: [points[1]], next_page_offset: 3 });
  });
  describe("with a project prefix, which the store's filter cannot express", () => {
    const prefix = viewer({ person: bob.person, projects: ["apo*"] });
    /** A store that pages like Qdrant: the offset is the id of the next match, and there is none with order_by. */
    const paging = (all: Array<{ id: number; payload: Json }>) => (_m: string, _p: string, b: any) => {
      const from = all.filter((p) => b.offset === undefined || p.id >= b.offset), list = from.slice(0, b.limit ?? 10);
      return { result: { points: structuredClone(list), next_page_offset: b.order_by ? null : from[list.length]?.id ?? null } };
    };
    const at = (id: number, project: string) => ({ id, payload: shared("alice", { project }) });
    const page = (all: Array<{ id: number; payload: Json }>, body: Json) => run(prefix, "POST", `${C}/points/scroll`, body, paging(all));

    it("names no hidden record as the start of the next page", async () => {
      const all = [at(1, "apollo"), at(2, "zeus"), at(3, "zeus"), at(4, "apollo"), at(5, "zeus")];
      expect((await page(all, { limit: 1 })).out.result).toEqual({ points: [all[0]], next_page_offset: 4 });
      expect((await page(all, { limit: 1, offset: 4 })).out.result).toEqual({ points: [all[3]], next_page_offset: null });
    });
    it("answers as if the hidden records did not exist, whatever the page size", async () => {
      const all = Array.from({ length: 250 }, (_, i) => at(i + 1, i % 7 === 0 || i > 100 && i < 230 ? "apollo-two" : "zeus")), seen = all.filter((p) => p.payload.project !== "zeus");
      for (const limit of [1, 3, 100]) {
        const got: number[] = [];
        for (let offset: number | undefined; ;) {
          const body = { limit, with_payload: false, filter: { must: [{ key: "type", match: { value: "fact" } }] }, ...(offset === undefined ? {} : { offset }) };
          const { out, sent } = await page(all, body);
          expect(out).toEqual(paging(seen.map((p) => ({ id: p.id }) as any))("", "", body));
          for (const s of sent) expect(s.body.filter.must[0]).toEqual(body.filter);
          got.push(...out.result.points.map((p: { id: number }) => p.id));
          if (out.result.next_page_offset === null) break;
          offset = out.result.next_page_offset;
        }
        expect(got).toEqual(seen.map((p) => p.id));
      }
    });
    it("fills an ordered page, which the store gives no offset for", async () => {
      const all = [at(1, "apollo"), at(2, "zeus"), at(3, "zeus"), at(4, "zeus"), at(5, "apollo"), at(6, "apollo")], order_by = { key: "created_at" };
      expect((await page(all, { limit: 2, order_by })).out.result).toEqual({ points: [all[0], all[4]], next_page_offset: null });
      expect((await page(all, { limit: 9, order_by })).out.result).toEqual({ points: [all[0], all[4], all[5]], next_page_offset: null });
    });
    it("fills a search, which hidden records would shorten", async () => {
      const all = [at(1, "apollo"), at(2, "zeus"), at(3, "zeus"), at(4, "zeus"), at(5, "zeus"), at(6, "apollo")];
      const search = (body: Json) => run(prefix, "POST", `${C}/points/search`, { vector: [1], with_payload: true, ...body }, (_m, _p, b) => ({ result: structuredClone(all.slice(0, b.limit)) }));
      expect((await search({ limit: 2 })).out.result).toEqual([all[0], all[5]]);
      expect((await search({ limit: 1 })).out.result).toEqual([all[0]]);
      expect((await search({ limit: 5 })).out.result).toEqual([all[0], all[5]]);
    });
    it("asks once more only when the filter is not exact", async () => {
      const all = [at(1, "apollo"), at(2, "apollo")];
      expect((await run(viewer({ person: bob.person, projects: ["apollo"] }), "POST", `${C}/points/scroll`, { limit: 1 }, paging(all))).sent).toHaveLength(1);
      expect((await page(all, { limit: 1 })).sent).toHaveLength(2);
    });
  });
  it.each(["query", "recommend", "search/groups", "facet", "discover", "anything-new"])("refuses points/%s, which it does not know, in team mode", async (op) => {
    await expect(run(bob, "POST", `${C}/points/${op}`, {}, () => ({ result: points }))).rejects.toThrow(/refused/);
  });
});

describe("guardedQdrant: writes", () => {
  const C = "/collections/claude_memories";
  const holding = (_m: string, p: string, b: any) => (p === `${C}/points` && _m === "POST" ? { result: points.filter((x) => b.ids.map(Number).includes(x.id)) } : { result: { status: "completed" }, status: "ok" });
  const last = (sent: Array<{ method: string; path: string; body: any }>) => sent[sent.length - 1];

  it("stamps a new memory with its person, private unless it says project", async () => {
    const put = async (payload: Json) => last((await run(alice, "PUT", `${C}/points?wait=true`, { points: [{ id: 7, vector: [1], payload }] }, holding)).sent).body.points[0].payload;
    expect(await put({ content: "n", project: "apollo" })).toMatchObject({ owner: "alice", owner_assurance: "self-declared", visibility: "private" });
    expect(await put({ content: "n", project: "apollo", visibility: "project" })).toMatchObject({ owner: "alice", visibility: "project" });
    expect(await put({ content: "n", project: "apollo", visibility: "everyone" })).toMatchObject({ visibility: "private" });
  });
  it("keeps the owner and the visibility of a memory that is written again", async () => {
    const { sent } = await run(bob, "PUT", `${C}/points`, { points: [{ id: 2, vector: [1], payload: { content: "n", project: "apollo", visibility: "private" } }] }, holding);
    expect(last(sent).body.points[0].payload).toMatchObject({ owner: "alice", visibility: "project" });
  });
  it("refuses to write over somebody else's private memory", async () => {
    await expect(run(bob, "PUT", `${C}/points`, { points: [{ id: 1, vector: [1], payload: { content: "n" } }] }, holding)).rejects.toThrow(/refused/);
  });
  it("refuses a new memory that claims another person's private ownership", async () => {
    await expect(run(bob, "PUT", `${C}/points`, { points: [{ id: 7, vector: [1], payload: priv("alice") }] }, holding)).rejects.toThrow(/refused/);
  });
  it.each([["points/delete", {}], ["points/payload", { payload: { pinned: true } }], ["points/payload/delete", { keys: ["pinned"] }]])(
    "%s leaves somebody else's private memory out, without an error", async (op, more) => {
      const { sent } = await run(bob, "POST", `${C}/${op}?wait=true`, { ...more, points: [1, 3] }, holding);
      expect(last(sent).body.points).toEqual([3]);
      const none = await run(bob, "POST", `${C}/${op}?wait=true`, { ...more, points: [1] }, holding);
      expect(none.sent.filter((s) => s.path.includes(op))).toEqual([]);
      expect(none.out).toMatchObject({ status: "ok" });
    });
  it("narrows a write by filter to what the person sees", async () => {
    const { sent } = await run(bob, "POST", `${C}/points/delete`, { filter: { must: [{ key: "type", match: { value: "fact" } }] } }, holding);
    expect(JSON.stringify(last(sent).body.filter)).toContain('"bob"');
  });
  it("refuses a write by filter that it cannot narrow exactly", async () => {
    await expect(run({ ...bob, projects: ["apo*"] }, "POST", `${C}/points/delete`, { filter: { must: [] } }, holding)).rejects.toThrow(/refused/);
  });
  it("never changes who owns a memory or who sees it through a payload write", async () => {
    const set = await run(alice, "POST", `${C}/points/payload`, { payload: { owner: "bob", owner_assurance: "verified", visibility: "project", pinned: true }, points: [1] }, holding);
    expect(last(set.sent).body.payload).toEqual({ pinned: true });
    const del = await run(alice, "POST", `${C}/points/payload/delete`, { keys: ["owner", "visibility", "pinned"], points: [1] }, holding);
    expect(last(del.sent).body.keys).toEqual(["pinned"]);
  });
});

describe("asSystem", () => {
  it("lifts the rule for the call and what it awaits, not after it", async () => {
    await withViewerSource(() => bob, async () => {
      expect(await asSystem(async () => { await Promise.resolve(); return currentViewer().system; })).toBe(true);
      expect(currentViewer().system).toBeUndefined();
    });
  });
});

describe("visibilitySql", () => {
  const sql = (v: Viewer) => withViewerSource(() => v, () => visibilitySql("payload", 3));
  it("adds nothing outside team mode or for upkeep", () => {
    expect(sql(solo)).toEqual({ sql: "", params: [] });
    expect(sql({ ...bob, system: true })).toEqual({ sql: "", params: [] });
  });
  it("names the person, the projects and global as parameters, never in the text", () => {
    const { sql: text, params } = sql(viewer({ person: bob.person, projects: ["zeus", "apo*"] }));
    expect(text).toMatch(/^ AND \(/);
    expect(text).toContain("$3");
    expect(text).not.toMatch(/bob|zeus|apo/);
    expect(params).toEqual([["zeus", "global"], ["apo"], "bob"]);
  });
  it("lets nothing through for a caller with no person and no project", () => {
    expect(sql(viewer({ person: null, projects: [] }))).toEqual({ sql: " AND (false)", params: [] });
  });
});
