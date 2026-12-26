// The records a workflow may handle together: groupOf, and what a caller limited to one group
// reads and writes through the guard (src/visibility.ts).
import { describe, expect, it } from "vitest";
import {
  canSee, groupKey, groupOf, guardedQdrant, isOwner, viewerOf, visibilityFilter, visibilitySql, withViewerSource, WORKFLOWS_OWNER,
  type Group, type Viewer,
} from "../src/visibility.js";
import type { Principal } from "../src/access-control.js";

type P = Record<string, any>;
const settings = { team: true, person: null, unownedOwner: "carol" };
const viewer = (group: Group, unownedOwner: string | undefined = "carol"): Viewer =>
  viewerOf({ id: "_workflows", via: "bridge", grants: new Set(), projects: ["*"], group } as Principal, { ...settings, unownedOwner });

// Every combination of the fields that decide.
const RECORDS: P[] = [];
for (const owner of [undefined, null, "ann", "ben", "_workflows", ""]) {
  for (const owner_assurance of [undefined, "verified", "self-declared", "odd"]) {
    for (const visibility of [undefined, "private", "project", "odd"]) {
      for (const project of [undefined, null, "", "alpha", "beta"]) {
        const p: P = { owner, owner_assurance, visibility, project };
        for (const k of Object.keys(p)) if (p[k] === undefined) delete p[k];
        RECORDS.push(p);
      }
    }
  }
}
const groups = (kind: Group["kind"]): Group[] => [...new Map(RECORDS.map((p) => groupOf(kind, p)).filter((g) => g !== null).map((g) => [groupKey(g), g])).values()];

/** Qdrant's rules for the conditions this module uses. */
function meets(f: any, p: P): boolean {
  if (f.is_empty) return p[f.is_empty.key] === undefined || p[f.is_empty.key] === null;
  if (f.key) return "value" in f.match ? p[f.key] === f.match.value : f.match.any.includes(p[f.key]);
  return (f.must ?? []).every((c: any) => meets(c, p)) && !(f.must_not ?? []).some((c: any) => meets(c, p)) && (!f.should || f.should.some((c: any) => meets(c, p)));
}

describe("groupOf", () => {
  it("separates owner, assurance, visibility and project for work that writes", () => {
    const base = { owner: "ann", owner_assurance: "verified", visibility: "private", project: "alpha" };
    const other = [{ owner: "ben" }, { owner_assurance: "self-declared" }, { visibility: "project" }, { project: "beta" }, { owner: null }];
    const keys = [base, ...other.map((o) => ({ ...base, ...o }))].map((p) => groupKey(groupOf("owner", p)!));
    expect(new Set(keys).size).toBe(6);
  });

  it("puts together what the same people see, for finding conflicts", () => {
    const shared = (owner: string) => groupKey(groupOf("readers", { owner, visibility: "project", project: "alpha" })!);
    expect(shared("ann")).toBe(shared("ben"));
    const own = (project: string) => groupKey(groupOf("readers", { owner: "ann", visibility: "private", project })!);
    expect(own("alpha")).toBe(own("beta"));
    expect(own("alpha")).not.toBe(shared("ann"));
  });

  it("knows no group for an owner that is not a person's id", () => {
    expect(groupOf("owner", { owner: WORKFLOWS_OWNER, visibility: "project", project: "alpha" })).toBeNull();
    expect(groupOf("owner", { owner: 7 })).toBeNull();
    expect(groupOf("readers", { owner: "" })).toBeNull();
  });
});

describe("a caller limited to one group", () => {
  it.each(["owner", "readers"] as const)("sees exactly the records of its %s group, by the rule and by the store's filter", (kind) => {
    const all = groups(kind);
    expect(all.length).toBeGreaterThan(kind === "owner" ? 15 : 6);
    for (const g of all) {
      const v = viewer(g), { filter, exact } = visibilityFilter(v);
      expect(exact).toBe(true);
      for (const p of RECORDS) {
        const its = groupOf(kind, p), belongs = its !== null && groupKey(its) === groupKey(g);
        expect(canSee(v, p), `${groupKey(g)} ${JSON.stringify(p)}`).toBe(belongs);
        expect(meets(filter, p), `filter ${groupKey(g)} ${JSON.stringify(p)}`).toBe(belongs);
      }
    }
  });

  it("owns the records of its group only when the group is one person's", () => {
    const priv = groupOf("owner", { owner: "ann", project: "alpha" })!, shared = groupOf("readers", { owner: "ann", visibility: "project", project: "alpha" })!;
    expect(isOwner(viewer(priv), { owner: "ann", project: "alpha" })).toBe(true);
    expect(isOwner(viewer(priv), { owner: "ann", project: "beta" })).toBe(false);
    expect(isOwner(viewer(shared), { owner: "ann", visibility: "project", project: "alpha" })).toBe(false);
  });

  it("has the same rule for the cold rows", () => {
    const sql = (g: Group) => withViewerSource(() => viewer(g), () => visibilitySql("payload", 3));
    const own = sql(groupOf("owner", { owner: "ann", project: "alpha" })!);
    expect(own.params).toEqual(["ann", "alpha"]);
    expect(own.sql).toContain("payload->>'owner' = $3::text");
    expect(own.sql).toContain("COALESCE(payload->>'owner_assurance', '') <> 'verified'");
    expect(own.sql).toContain("NOT (COALESCE(payload->>'visibility', '') = 'project' AND COALESCE(payload->>'project', '') <> '')");
    expect(own.sql).toContain("COALESCE(payload->>'project', '') = $4::text");
    const readers = sql(groupOf("readers", { owner: "ann", visibility: "project", project: "alpha" })!);
    expect(readers.params).toEqual(["alpha"]);
    expect(readers.sql).toContain("payload->>'owner' IS NOT NULL");
    expect(sql(groupOf("owner", { project: "alpha" })!).sql).toContain("payload->>'owner' IS NULL");
  });
});

describe("a write limited to one group", () => {
  /** What reaches the store when `body` is sent as group `g`, over a store that holds `there`. */
  async function sent(g: Group, method: string, path: string, body: unknown, there: Record<string, P> = {}): Promise<any> {
    let last: any = null;
    await withViewerSource(() => viewer(g), () => guardedQdrant(method, path, body, async (_m, p, b) => {
      if (p === "/collections/c/points" && (b as P).ids) return { result: (b as P).ids.filter((id: string) => there[id]).map((id: string) => ({ id, payload: there[id] })) };
      last = b; return { status: "ok" };
    }));
    return last;
  }
  const put = async (g: Group, payload: P, there?: Record<string, P>) => (await sent(g, "PUT", "/collections/c/points", { points: [{ id: "1", payload }] }, there)).points[0].payload;

  it("stamps the group, whatever project the payload names", async () => {
    const shared = groupOf("owner", { owner: "ann", owner_assurance: "verified", visibility: "project", project: "alpha" })!;
    expect(await put(shared, { content: "x", project: "beta", visibility: "private" }))
      .toEqual({ content: "x", project: "alpha", owner: "ann", owner_assurance: "verified", visibility: "project" });
    const none = groupOf("owner", { owner: "ann" })!;
    expect(await put(none, { content: "x", project: "beta" })).toEqual({ content: "x", owner: "ann", owner_assurance: "self-declared", visibility: "private" });
    expect(await put(groupOf("owner", { project: "alpha" })!, { content: "x" })).toEqual({ content: "x", project: "alpha" });
  });

  it("notes for a project under no person's name, and leaves a record its owner", async () => {
    const readers = groupOf("readers", { owner: "ann", visibility: "project", project: "alpha" })!;
    expect(await put(readers, { n: 1, project: "beta" })).toEqual({ n: 1, project: "alpha", owner: WORKFLOWS_OWNER, owner_assurance: "self-declared", visibility: "project" });
    const there = { "1": { owner: "ben", owner_assurance: "verified", visibility: "project", project: "alpha" } };
    expect(await put(readers, { n: 2 }, there)).toEqual({ n: 2, ...there["1"] });
  });

  it("refuses a payload with another owner, and a point of another group", async () => {
    const own = groupOf("owner", { owner: "ann", project: "alpha" })!;
    await expect(put(own, { owner: "ben", project: "alpha" })).rejects.toThrow("cannot be written");
    await expect(put(own, { owner: "ann", project: "beta" })).rejects.toThrow("cannot be written");
    await expect(put(own, { n: 1 }, { "1": { owner: "ann", project: "beta" } })).rejects.toThrow("cannot be written");
  });

  it("changes no field that decides the group, and no point outside it", async () => {
    const own = groupOf("owner", { owner: "ann", project: "alpha" })!;
    const there = { "1": { owner: "ann", project: "alpha" }, "2": { owner: "ben", project: "alpha" } };
    expect(await sent(own, "POST", "/collections/c/points/payload", { points: ["1", "2"], payload: { a: 1, project: "beta", owner: "ben" } }, there)).toEqual({ points: ["1"], payload: { a: 1 } });
    expect(await sent(own, "POST", "/collections/c/points/payload/delete", { points: ["1"], keys: ["a", "project", "visibility"] }, there)).toEqual({ points: ["1"], keys: ["a"] });
  });
});
