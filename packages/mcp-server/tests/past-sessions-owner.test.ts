// Whose a stored past session is. In team mode a person reads the rows of
// memory.session_transcripts and memory.session_concepts that name them as the owner, and
// nobody else's; a row without an owner stays hidden until BPM_UNOWNED_OWNER names one.
// The writers put the owner in, and never guess one. Hermetic: a recording pool, no Postgres.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { setPoolForTests } from "../src/postgres-cold.js";
import { listSummarySessions, searchSummaries } from "../src/past-sessions/summaries.js";
import { listTranscriptSessions, readTranscriptTurns, resetSchemaCacheForTests, searchTranscripts } from "../src/past-sessions/transcripts.js";
import { ownRowsSql, withRowOwner, withViewerSource, type Viewer } from "../src/visibility.js";

type Row = Record<string, unknown>;
const ALL = { include_all_projects: true } as const;
const AT = new Date("2026-11-20T10:00:00.000Z");
const viewer = (id: string | null, more: Partial<Viewer> = {}): Viewer =>
  ({ team: true, person: id === null ? null : { id, assurance: "verified" }, projects: ["*"], ...more });
const SOLO: Viewer = { team: false, person: null, projects: ["*"] };
const as = <T>(v: Viewer, fn: () => T): T => withViewerSource(() => v, fn);

/** One row per case. The pool gives all of them back whatever was asked: the code must check them again. */
const OWNERS: Array<[string, string | null, string | null]> = [
  ["S-alex", "alex", "verified"], ["S-alex-declared", "alex", "self-declared"], ["S-sam", "sam", "verified"], ["S-none", null, null],
];
const rows = (): Row[] => OWNERS.map(([session_id, owner, owner_assurance]) => ({
  session_id, owner, owner_assurance, project: "/work", created_at: AT, started_at: AT,
  scr: { decided: `zebra ${session_id}` }, content: `[USER]\nzebra ${session_id}`, score: 1, turns: 1,
}));

let asked: Array<{ sql: string; params: unknown[] }>;
let fail: (Error & { code?: string }) | null;
beforeEach(() => {
  asked = []; fail = null; resetSchemaCacheForTests();
  const query = async (sql: string, params: unknown[] = []) => {
    if (/^(BEGIN|SET LOCAL|COMMIT|ROLLBACK)/.test(sql)) return { rows: [] };
    if (sql.includes("information_schema")) return { rows: [{ column_name: "content" }] };
    asked.push({ sql, params });
    if (fail) throw fail;
    const id = /session_id = \$1/.test(sql) ? params[0] : undefined;
    return { rows: rows().filter((r) => id === undefined || r.session_id === id) };
  };
  setPoolForTests({ connect: async () => ({ query, release: () => {} }) } as unknown as Pool);
});
afterEach(() => { setPoolForTests(null); vi.restoreAllMocks(); });

const LISTS: Array<[string, () => Promise<string[]>]> = [
  ["summary search", async () => (await searchSummaries("zebra", ALL, 10)).hits.map((h) => h.session_id)],
  ["summary list", async () => (await listSummarySessions(ALL, 10)).rows.map((r) => r.session_id)],
  ["transcript search", async () => (await searchTranscripts("zebra", ALL, 10)).hits.map((h) => h.session_id)],
  ["transcript list", async () => (await listTranscriptSessions(ALL, 10)).rows.map((r) => r.session_id)],
];

describe.each(LISTS)("%s", (_name, ids) => {
  it("shows a person their own sessions only", async () => {
    expect(await as(viewer("alex"), ids)).toEqual(["S-alex", "S-alex-declared"]);
    expect(await as(viewer("sam"), ids)).toEqual(["S-sam"]);
  });

  it("does not show a self-declared person what a verified one owns", async () => {
    expect(await as(viewer(null, { person: { id: "alex", assurance: "self-declared" } }), ids)).toEqual(["S-alex-declared"]);
  });

  it("shows a row without an owner only to the person the operator named", async () => {
    expect(await as(viewer("sam", { unownedOwner: "sam" }), ids)).toEqual(["S-sam", "S-none"]);
    expect(await as(viewer("alex", { unownedOwner: "sam" }), ids)).not.toContain("S-none");
  });

  it("shows nothing to a caller without a person", async () => {
    expect(await as(viewer(null), ids)).toEqual([]);
  });

  it("asks Postgres for the person's rows, the name bound as a parameter", async () => {
    await as(viewer("alex"), ids);
    expect(asked).toHaveLength(1);
    expect(asked[0].sql).not.toContain("alex");
    const n = asked[0].params.indexOf("alex") + 1;
    expect(n).toBeGreaterThan(0);
    expect(asked[0].sql).toMatch(new RegExp(`owner'? = \\$${n}::text`));
  });

  it("outside team mode asks as before and shows every row", async () => {
    expect(await as(SOLO, ids)).toEqual(OWNERS.map(([id]) => id));
    expect(asked[0].sql).not.toContain("owner");
  });
});

describe("one stored transcript", () => {
  it("is read by its owner; for anybody else it is like one that does not exist", async () => {
    const read = (v: Viewer, id: string) => as(v, () => readTranscriptTurns(id));
    expect((await read(viewer("alex"), "S-alex")).turns?.[0].text).toContain("zebra");
    const absent = await read(viewer("alex"), "S-gone");
    expect(await read(viewer("alex"), "S-sam")).toEqual(absent);
    expect(await read(viewer("alex"), "S-none")).toEqual(absent);
    expect((await read(SOLO, "S-none")).turns).toHaveLength(1);
  });
});

describe("a store from before the owner columns", () => {
  it("says what to run, and shows nothing", async () => {
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    fail = Object.assign(new Error('column "owner" does not exist'), { code: "42703" });
    const out = await as(viewer("alex"), () => listSummarySessions(ALL, 10));
    expect(out.rows).toEqual([]);
    expect(out.status.status).toBe("unavailable");
    expect(out.status.reason).toContain("bulletproof-memory-init");
  });
});

describe("ownRowsSql", () => {
  it("is empty outside team mode and never true for nobody", () => {
    expect(as(SOLO, () => ownRowsSql("owner", "owner_assurance", 3))).toEqual({ sql: "", params: [] });
    expect(as(viewer(null), () => ownRowsSql("owner", "owner_assurance", 3))).toEqual({ sql: "(false)", params: [] });
  });
});

describe("the owner a writer gives a row", () => {
  it("is the caller's, whatever the payload claims", () => {
    expect(as(viewer("alex"), () => withRowOwner({ task: "t", owner: "sam", visibility: "project" }, "episodes")))
      .toEqual({ task: "t", owner: "alex", owner_assurance: "verified" });
  });

  it("is left out when there is no person, and the log says so", () => {
    const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    expect(as(viewer(null), () => withRowOwner({ task: "t", owner: "sam" }, "episodes"))).toEqual({ task: "t" });
    expect(log.mock.calls.join("")).toMatch(/episodes.*without an owner.*hidden/s);
  });

  it("changes nothing outside team mode", () => {
    const payload = { task: "t" };
    expect(as(SOLO, () => withRowOwner(payload, "episodes"))).toBe(payload);
  });
});
