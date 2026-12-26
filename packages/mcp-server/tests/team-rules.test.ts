// Team mode: who a caller is, what a tool may do, and the cold tier (docs/TEAM-MEMORY.md).
// The cold tier is tested with a recording pool: which statements are sent, and that a row
// the caller does not see is left out even if the database returned it.
import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import {
  OPERATIONS, bridgePrincipal, loadAccessPolicy, operatorPrincipal, parseAccessPolicy, stdioPrincipal, teamRefusal, toolAccessRequest,
  type Principal,
} from "../src/access-control.js";
import { loadTeamSettings, viewerOf, withViewerSource, type Viewer } from "../src/visibility.js";
import { createJournalReader, createStoreReader, syncJournal, sweep, type JournalDeps, type PendingEvent } from "../src/memory-journal.js";
import { deleteColdRow, getColdRow, searchColdPostgresOutcome, setPoolForTests } from "../src/postgres-cold.js";

const policyOf = (people: Record<string, string | undefined>) => ({
  version: 1, name: "team",
  principals: Object.fromEntries(Object.entries(people).map(([id, person]) => [id, { grants: ["read"], projects: ["alpha"], ...(person ? { person } : {}) }])),
});
const principal = (over: Partial<Principal> = {}): Principal => ({ id: "local", via: "stdio", grants: new Set(OPERATIONS), projects: ["*"], ...over });
const settings = (env: Record<string, string>, named = false) => loadTeamSettings(env, named);

describe("the person of a policy entry", () => {
  const policy = parseAccessPolicy(policyOf({ local: "alice", ci: undefined }), "test", "");
  it("is verified behind its own bridge key and self-declared over stdio", () => {
    expect(policy.namesPeople).toBe(true);
    expect(bridgePrincipal(policy.principals.get("local")!).person).toEqual({ id: "alice", assurance: "verified" });
    expect(stdioPrincipal({ ...policy, stdioPrincipal: "local" }).person).toEqual({ id: "alice", assurance: "self-declared" });
    expect(bridgePrincipal(policy.principals.get("ci")!).person).toBeUndefined();
  });
  it("must be a valid id, and no entry means no team mode", () => {
    expect(() => parseAccessPolicy(policyOf({ local: "al ice" }), "test", "")).toThrow(/person/);
    expect(parseAccessPolicy(policyOf({ local: undefined }), "test", "").namesPeople).toBeUndefined();
  });
  it("keeps team mode on when the file that names people cannot be used", () => {
    const file = join(mkdtempSync(join(tmpdir(), "team-policy-")), "policy.json");
    writeFileSync(file, `{"principals": {"local": {"person": "alice"}`);
    chmodSync(file, 0o600);
    const policy = loadAccessPolicy({ BPM_ACCESS_POLICY: file });
    expect(policy.error).toBeTruthy();
    expect(policy.namesPeople).toBe(true);
  });
});

describe("viewerOf", () => {
  const alice = { id: "alice", assurance: "self-declared" as const }, verified = { id: "alice", assurance: "verified" as const };
  it("takes the person of the settings over stdio and for the operator's key, as self-declared", () => {
    const set = settings({ BPM_PERSON: "alice" });
    expect(viewerOf(principal(), set).person).toEqual(alice);
    expect(viewerOf(operatorPrincipal(), set).person).toEqual(alice);
  });
  it("takes a bridge key's own person, and never lends the server's person to another key", () => {
    const set = settings({ BPM_PERSON: "bob" });
    expect(viewerOf(principal({ id: "a", via: "bridge", person: verified }), set).person).toEqual(verified);
    expect(viewerOf(principal({ id: "ci", via: "bridge" }), set).person).toBeNull();
  });
  it("has no person when the settings and the policy name two, when a setting is unusable, or without a principal", () => {
    expect(viewerOf(principal({ person: alice }), settings({ BPM_PERSON: "bob" }, true)).person).toBeNull();
    expect(viewerOf(principal({ person: alice }), settings({ BPM_PERSON: "bob smith" }, true)).person).toBeNull();
    expect(viewerOf(principal({ projects: [] }), settings({ BPM_PERSON: "alice" }))).toMatchObject({ team: true, person: null, projects: [] });
  });
  it("sees by project only in team mode", () => {
    expect(viewerOf(principal({ projects: ["alpha"] }), settings({}))).toEqual({ team: false, person: null, projects: ["*"] });
    expect(viewerOf(principal({ projects: ["alpha"] }), settings({ BPM_TEAM: "on" })).projects).toEqual(["alpha"]);
  });
});

describe("teamRefusal", () => {
  const ask = (tool: string, args: unknown = {}) => toolAccessRequest(tool, args, "alpha");
  const bridge = principal({ id: "a", via: "bridge" });
  it("lets a caller without a person read, and refuses it every other operation", () => {
    expect(teamRefusal(principal(), false, ask("memory_recall", { query: "x" }))).toBeNull();
    expect(teamRefusal(principal(), false, ask("memory_store", { content: "x" }))).toContain("no person is known");
    expect(teamRefusal(principal(), true, ask("memory_store", { content: "x" }))).toBeNull();
  });
  it("keeps tools with state in the process, and past sessions, to the one person of a stdio server", () => {
    for (const tool of ["sessions_search", "sessions_read", "semantic_diff", "world_model"]) {
      expect(teamRefusal(principal(), true, ask(tool)), tool).toBeNull();
      expect(teamRefusal(principal(), false, ask(tool)), tool).toContain("needs a person");
      expect(teamRefusal(bridge, true, ask(tool)), tool).toContain("not available on the bridge");
    }
  });
  it("refuses the journal, rollback and a tool that has no rule", () => {
    expect(teamRefusal(principal(), true, ask("memory_journal", { operation: "history" }))).toContain("not available in team mode");
    const read = { operation: "read" as const, project: "alpha" };
    expect(teamRefusal(bridge, true, { ...read, target: "/memory/rollback" })).toContain("not available in team mode");
    expect(teamRefusal(principal(), true, { ...read, target: "a_new_tool" })).toContain("not available in team mode");
  });
});

describe("the cold tier", () => {
  const sent: Array<{ sql: string; params?: unknown[] }> = [];
  const HERS = { owner: "alice", owner_assurance: "self-declared", visibility: "private", project: "alpha", content: "hers" };
  const OURS = { ...HERS, visibility: "project", content: "ours" };
  const bob: Viewer = { team: true, person: { id: "bob", assurance: "self-declared" }, projects: ["alpha"] };
  const solo: Viewer = { team: false, person: null, projects: ["*"] };
  /** A database that ignores the clause and returns both rows. */
  const careless = (): void => {
    sent.length = 0;
    const query = async (sql: string, params?: unknown[]) => {
      sent.push({ sql, params });
      return /^\s*SELECT/i.test(sql) ? { rowCount: 2, rows: [HERS, OURS].map((payload, i) => ({ id: `id-${i}`, score: 0.9, content: payload.content, payload })) } : { rowCount: 1, rows: [] };
    };
    setPoolForTests({ connect: async () => ({ query, release: () => {} }) } as unknown as Pool);
  };
  afterEach(() => setPoolForTests(null));
  const main = () => sent.find((s) => s.sql.includes("memories_cold"))!;

  it("a search asks for what the person sees and drops any other row", async () => {
    careless();
    const found = JSON.stringify(await withViewerSource(() => bob, () => searchColdPostgresOutcome("deploy", 5)));
    expect(found).toContain("ours");
    expect(found).not.toContain("hers");
    expect(main().sql).toContain("->>'visibility' = 'project'");
    expect(main().params).toContain("bob");
  });
  it("a read and a delete by id carry the rule too", async () => {
    careless();
    expect(await withViewerSource(() => bob, () => getColdRow("id-0"))).toBeNull();
    expect(main().sql).toContain("->>'owner'");
    careless();
    await withViewerSource(() => bob, () => deleteColdRow("id-0"));
    expect(main().sql).toMatch(/^\s*DELETE[\s\S]*->>'owner'/);
  });
  it("the current copy that supersede and rollback read carries the rule too", async () => {
    const asked: string[] = [], [hers, ours] = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
    const pool = { query: async (sql: string) => { asked.push(sql); return { rows: [{ qdrant_id: hers, payload: HERS }, { qdrant_id: ours, payload: OURS }] }; } } as unknown as Pool;
    const found = await withViewerSource(() => bob, () => createStoreReader(async () => ({ result: [] }), pool).readCurrent([hers, ours]));
    expect(found.get(hers)).toBeNull();
    expect(found.get(ours)).toEqual(OURS);
    expect(asked[0]).toContain("->>'owner'");
  });
  it("the journal reads every row, whoever runs it: a private row is not journaled as gone", async () => {
    const hers = "00000000-0000-4000-8000-000000000001";
    // As the store does: with a clause, only what it lets through.
    const pool = { query: async (sql: string, params: unknown[] = []) => ({ rows: /->>'owner'/.test(sql) || String(params[0] ?? "") > hers ? [] : [{ qdrant_id: hers, payload: HERS }] }) } as unknown as Pool;
    const written: PendingEvent[] = [], heads = new Map<string, string | null>();
    const journal = { heads: async () => heads, append: async (events: PendingEvent[]) => { for (const e of events) { written.push(e); heads.set(e.memory_id, e.content_hash); } return events.length; } };
    const deps = { journal, reader: createJournalReader(async (_m: string, path: string) => ({ result: path.endsWith("/scroll") ? { points: [] } : [] }), pool) } as unknown as JournalDeps;
    for (const viewer of [solo, bob]) {
      written.length = 0; heads.clear();
      await withViewerSource(() => viewer, () => syncJournal(deps, [hers], "server"));
      const { drift } = await withViewerSource(() => viewer, () => sweep(deps));
      expect(written.map((e) => e.op), viewer.team ? "team" : "no team settings").toEqual(["put"]);
      expect(drift).toEqual({ created: [], changed: [], gone: [] });
    }
  });
  it("the journal's own command uses that reader", () => {
    const cli = readFileSync(new URL("../src/memory-journal-cli.ts", import.meta.url), "utf8");
    expect(cli).toContain("reader: createJournalReader(");
    expect(cli).not.toContain("createStoreReader");
  });
  it("outside team mode the statements have no clause, and only a private row that has an owner is left out", async () => {
    careless();
    await withViewerSource(() => solo, () => deleteColdRow("id-0"));
    expect(main().params).toEqual(["id-0"]);
    expect(main().sql).toMatch(/^DELETE FROM memory\.memories_cold WHERE qdrant_id = \$1\s+AND payload->'pinned'/);
    expect(main().sql).not.toMatch(/owner|visibility/);
    careless();
    expect(await withViewerSource(() => solo, () => getColdRow("id-0"))).toBeNull();
  });
});
