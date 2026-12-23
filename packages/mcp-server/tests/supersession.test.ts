import { describe, expect, it } from "vitest";
import {
  SupersessionError, applySupersession, filterSuperseded, linkExisting, normalizeSupersedes,
  planSupersession, undoSupersession, type SupersessionDeps,
} from "../src/supersession.js";

const OLD = "11111111-1111-4111-8111-111111111111";
const OLD2 = "22222222-2222-4222-8222-222222222222";
const NEW = "33333333-3333-4333-8333-333333333333";
const RULE = "44444444-4444-4444-8444-444444444444";

function fakeDeps(initial: Record<string, Record<string, unknown>>) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, { ...v }]));
  const links: Array<[string, string]> = [];
  const deps: SupersessionDeps = {
    async readCurrent(ids) { return new Map(ids.map((id) => [id, data.get(id) ? { ...data.get(id)! } : null] as const)); },
    async updateEverywhere(id, fields) { if (!data.has(id)) return 0; Object.assign(data.get(id)!, fields); return 1; },
    async deleteKeysEverywhere(id, keys) { const p = data.get(id); if (!p) return 0; for (const k of keys) delete p[k]; return 1; },
    async writeLink(s, t) { links.push([s, t]); },
    now: () => "2026-11-23T12:00:00.000Z",
  };
  return { data, links, deps };
}

describe("normalizeSupersedes", () => {
  it("accepts a string or array and de-duplicates", () => {
    expect(normalizeSupersedes(undefined)).toEqual([]);
    expect(normalizeSupersedes(` ${OLD} `)).toEqual([OLD]);
    expect(normalizeSupersedes([OLD, OLD, OLD2])).toEqual([OLD, OLD2]);
  });
});

describe("planSupersession", () => {
  it("returns null when nothing is superseded", async () => {
    const { deps } = fakeDeps({});
    expect(await planSupersession(deps, undefined, "observed")).toBeNull();
  });

  it("a target mayRetire refuses is answered exactly as a missing one, even when it is retired", async () => {
    const { deps } = fakeDeps({
      [OLD]: { content: "a", project: "beta", retired_by_rollback: "rb-1" },
      [OLD2]: { content: "b", project: "alpha" },
    });
    const asked: Array<[string, string | null]> = [];
    const onlyAlpha = async (id: string, project: string | null) => { asked.push([id, project]); return project === "alpha"; };
    // OLD is retired AND in a refused project: the answer is NotFound, never "retired by a rollback".
    await expect(planSupersession(deps, OLD, "observed", undefined, onlyAlpha)).rejects.toThrow(`SupersedesNotFound: no memory with id ${OLD}`);
    // A refused id and a missing one are listed together, in request order, as for two missing ids.
    await expect(planSupersession(deps, [OLD, NEW], "observed", undefined, onlyAlpha)).rejects.toThrow(`SupersedesNotFound: no memory with id ${OLD}, ${NEW}`);
    // An allowed target plans as before, and mayRetire saw each existing target's project.
    const plan = (await planSupersession(deps, OLD2, "observed", undefined, onlyAlpha))!;
    expect(plan.retire).toEqual([OLD2]);
    expect(asked).toContainEqual([OLD, "beta"]);
    expect(asked).toContainEqual([OLD2, "alpha"]);
    // Control: without mayRetire the retired target gets its own answer.
    await expect(planSupersession(deps, OLD, "observed")).rejects.toThrow(/retired by a rollback/);
  });

  it("rejects a missing, malformed or self target before anything is written", async () => {
    const { deps } = fakeDeps({ [OLD]: { content: "a" } });
    await expect(planSupersession(deps, OLD2, "observed")).rejects.toThrow(/SupersedesNotFound/);
    await expect(planSupersession(deps, "not-an-id", "observed")).rejects.toThrow(/SupersedesInvalid/);
    await expect(planSupersession(deps, OLD, "observed", OLD)).rejects.toBeInstanceOf(SupersessionError);
  });

  it("builds supersedes and previously", async () => {
    const { deps } = fakeDeps({ [OLD]: { content: "Mortgage rate 6.1%".padEnd(300, ".") } });
    const plan = (await planSupersession(deps, OLD, "observed"))!;
    expect(plan.retire).toEqual([OLD]);
    expect(plan.payloadFields.supersedes).toEqual([OLD]);
    // The preview is not stored: recall looks it up (tests/quoted-text.test.ts).
    expect(plan.payloadFields.previously).toEqual([{ id: OLD, superseded_at: expect.any(String) }]);
  });

  it("trust rule: an untrusted memory cannot retire an instruction-grade one", async () => {
    const { deps } = fakeDeps({
      [RULE]: { content: "never push to main", can_use_as_instruction: true, provenance_status: "user_confirmed" },
      [OLD]: { content: "plain fact" },
    });
    const untrusted = (await planSupersession(deps, [RULE, OLD], "generated"))!;
    expect(untrusted.retire).toEqual([OLD]);
    expect(untrusted.pending).toEqual([RULE]);
    expect(untrusted.payloadFields.supersession_pending).toEqual([RULE]);
    const trusted = (await planSupersession(deps, [RULE, OLD], "user_confirmed"))!;
    expect(trusted.retire).toEqual([RULE, OLD]);
    expect(trusted.pending).toEqual([]);
  });
});

describe("apply, link and undo", () => {
  it("retires without deleting and links", async () => {
    const { data, links, deps } = fakeDeps({ [OLD]: { content: "Postgres 16" }, [NEW]: { content: "Postgres 17" } });
    const plan = (await planSupersession(deps, OLD, "observed", NEW))!;
    const r = await applySupersession(deps, NEW, plan);
    expect(r.retired).toEqual([OLD]);
    expect(data.get(OLD)).toMatchObject({ content: "Postgres 16", status: "superseded", superseded_by: NEW });
    expect(links).toEqual([[NEW, OLD]]);
  });

  it("a failed link does not undo the retirement", async () => {
    const { data, deps } = fakeDeps({ [OLD]: { content: "x" } });
    deps.writeLink = async () => { throw new Error("embedding down"); };
    const plan = (await planSupersession(deps, OLD, "observed", NEW))!;
    expect((await applySupersession(deps, NEW, plan)).link_failures).toBe(1);
    expect(data.get(OLD)!.status).toBe("superseded");
  });

  it("link by a user-confirmed memory clears a pending entry", async () => {
    const { data, deps } = fakeDeps({
      [RULE]: { content: "old rule", can_use_as_instruction: true },
      [NEW]: { content: "new rule", provenance_status: "user_confirmed", supersession_pending: [RULE] },
    });
    const r = await linkExisting(deps, NEW, RULE);
    expect(r.retired).toEqual([RULE]);
    expect(r.pending).toEqual([]);
    expect(data.get(NEW)!.supersession_pending).toBeUndefined();
    expect(data.get(NEW)!.supersedes).toEqual([RULE]);
    expect(data.get(RULE)!.status).toBe("superseded");
  });

  it("link refuses a successor that is itself superseded", async () => {
    const { deps } = fakeDeps({ [NEW]: { content: "x", status: "superseded" }, [OLD]: { content: "y" } });
    await expect(linkExisting(deps, NEW, OLD)).rejects.toThrow(/itself superseded/);
  });

  it("undo restores the old memory and removes it from the successor", async () => {
    const { data, deps } = fakeDeps({ [OLD]: { content: "a" }, [NEW]: { content: "b" } });
    await linkExisting(deps, NEW, OLD);
    const r = await undoSupersession(deps, OLD);
    expect(r.successor).toBe(NEW);
    expect(data.get(OLD)!.status).toBeUndefined();
    expect(data.get(OLD)!.restored_at).toBe("2026-11-23T12:00:00.000Z");
    expect(data.get(NEW)!.supersedes).toBeUndefined();
    expect(data.get(NEW)!.previously).toBeUndefined();
    await expect(undoSupersession(deps, OLD)).rejects.toThrow(/not superseded/);
  });
});

describe("recall filter", () => {
  it("drops superseded results unless asked", () => {
    const rs = [{ payload: { status: "superseded" } }, { payload: {} }, {}];
    expect(filterSuperseded(rs, false)).toHaveLength(2);
    expect(filterSuperseded(rs, true)).toHaveLength(3);
  });
});
