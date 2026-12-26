// The audit log without memory text (audit-text.ts) together with team memory: what a person says about a memory is on
// record without a word or a plain digest of it, the labels stay readable, and nobody but the owner gets an earlier wording.
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanEntry } from "../src/audit-clean.js";
import { auditDetails, contentFree } from "../src/audit-text.js";
import { handOver } from "../src/memory-handover.js";
import { INTERNAL_COLLECTIONS } from "../src/open-delete.js";
import { answerWorkflow } from "../src/workflow-groups.js";
import { DASHBOARD, MAIN, owned, personBridge, type Reply } from "./helpers/person-bridge.js";
import { PROJECT, put, uuid } from "./helpers/two-people.js";

type Json = Record<string, any>;
const EW = "earlier_wordings", AUDIT = "audit_log", HOT = "memories_hot", OLD = "the greenhouse key hangs behind the blue door", NOW = "the key has moved somewhere else entirely";
const KEY = "k".repeat(32), DIGEST = /^hmac-sha256:[0-9a-f]{64}$/;
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const b = personBridge({
  "alice-dashboard": { grants: DASHBOARD, person: "alice", sign_in: true },
  "bob-dashboard": { grants: DASHBOARD, person: "bob", sign_in: true },
  "dora-dashboard": { grants: [...DASHBOARD, "quarantine"], person: "dora", sign_in: true },
});
beforeEach(() => { vi.stubEnv("BPM_AUDIT_KEY", KEY); });
afterEach(() => { vi.unstubAllEnvs(); });
const change = (as: string, body: Json): Promise<Reply> => b.ask(as, "/memory/change", body);
const audits = (action: string): Json[] => [...b.store.col(AUDIT).values()].filter((e: any) => e.action === action) as Json[];
const wordings = (): Json[] => [...b.store.col(EW).values()] as Json[];
const everything = (): string => JSON.stringify(b.store.dump());
const edit = async (as = "bob-dashboard"): Promise<void> => {
  const a = await change(as, { action: "edit", id: uuid(1), content_sha256: sha(OLD), fields: { content: NOW } });
  expect(a.status, a.text).toBe(200);
};

describe("an earlier wording in team mode", () => {
  beforeEach(() => b.start(true));

  it("is private to the owner of the memory, also when that is shared and a teammate edited it", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project", { content: OLD }));
    await edit();
    expect(wordings()).toHaveLength(1);
    expect(wordings()[0]).toMatchObject({ owner: "alice", visibility: "private", project: PROJECT, details: { memory_id: uuid(1), changes: { content: { from: OLD } } } });
    expect(JSON.stringify(b.store.col(AUDIT) && [...b.store.col(AUDIT).values()])).not.toContain("greenhouse");
  });

  it.each(INTERNAL_COLLECTIONS)("no route for people knows the collection %s", async (collection) => {
    b.store.missing.delete(collection);
    put(b.store, collection, uuid(9), owned("alice", "project", { content: OLD, details: { memory_id: uuid(1), changes: { content: { from: OLD } } } }));
    for (const as of ["alice-dashboard", "bob-dashboard"]) {
      for (const more of [{ read: "collection" }, { read: "scroll" }, { read: "count" }, { read: "point", id: uuid(9) }, { read: "points", ids: [uuid(9)] }, { read: "search", vector: [1, 0, 0, 0] }]) {
        const r = await b.ask(as, "/person/read", { collection, ...more });
        expect([r.status, r.text.includes("greenhouse")], JSON.stringify(more)).toEqual([404, false]);
      }
      expect((await b.ask(as, "/person/rights", { collection, ids: [uuid(9)] })).status).toBe(404);
      expect((await b.ask(as, "/person/read", { read: "collections" })).text).not.toContain(collection);
    }
  });

  it.each(["alice-dashboard", "bob-dashboard"])("is found and removed by a delete of %s", async (as) => {
    put(b.store, MAIN, uuid(1), owned("alice", "project", { content: OLD }));
    put(b.store, MAIN, uuid(2), owned("alice", "project", { content: "a memory of its own", release_note: `because ${OLD}` }));
    await edit();
    const gone = await change(as, { action: "forget", id: uuid(1) });
    expect(gone.status, gone.text).toBe(200);
    expect(gone.json.earlier_wording_not_checked).toBeUndefined();
    expect(b.store.col(MAIN).get(uuid(2))).toBeDefined();
    expect(everything()).not.toContain("greenhouse");
    expect(b.store.col(EW).size).toBe(0);
  });

  it("stays when somebody else deletes a memory of their own under the same id", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "private", { content: OLD }));
    await edit("alice-dashboard");
    put(b.store, HOT, uuid(1), owned("bob", "private"));
    expect((await change("bob-dashboard", { action: "forget", id: uuid(1) })).status).toBe(200);
    expect(b.store.col(HOT).has(uuid(1))).toBe(false);
    expect(wordings()).toHaveLength(1);
  });

  it("is still found by a delete of the person who got the memory in a hand-over", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project", { content: OLD }));
    await edit();
    (b.store.col(MAIN).get(uuid(1)) as Json).owner = "bob";
    const gone = await change("bob-dashboard", { action: "forget", id: uuid(1) });
    expect(gone.status, gone.text).toBe(200);
    expect(everything()).not.toContain("greenhouse");
  });
});

describe("the cleaning command on the store of a team", () => {
  it("counts and cleans the entries that belong to somebody, and keeps their wording for its owner", async () => {
    await b.start(true);
    put(b.store, MAIN, uuid(1), owned("alice", "project", { content: NOW }));
    put(b.store, AUDIT, uuid(30), { ...owned("alice", "private", {}), content: undefined, content_sha256: undefined, action: "dashboard_edit", timestamp: "2026-02-01T00:00:00.000Z", session_id: "s", sensitivity: "internal", details: { memory_id: uuid(1), by: "bob", changes: { content: { from: OLD, to: NOW } } } });
    const { runCli } = await import("../src/audit-clean-cli.js"), said: string[] = [];
    const run = (...args: string[]) => runCli([...args, "--json"], async () => ({ ...b.server.idx.settleDeps, readableTraces: () => null, replaceTraceQuery: async () => false }) as any, (l) => said.push(l), (l) => said.push(l));
    expect(await run(), said.join()).toBe(0);
    expect(JSON.parse(said.pop()!)).toMatchObject({ entries_read: 1, with_text: 1 });
    expect(await run("--apply", "--backup", join(mkdtempSync(join(tmpdir(), "team-clean-")), "backup.jsonl")), said.join()).toBe(0);
    expect(b.store.col(AUDIT).get(uuid(30))).toMatchObject({ owner: "alice", visibility: "private", content_free: true, details: { by: "bob", changes: { content: { from: expect.stringMatching(DIGEST) } } } });
    expect(wordings()).toMatchObject([{ owner: "alice", visibility: "private", details: { memory_id: uuid(1), changes: { content: { from: OLD } } } }]);
    expect((await b.ask("bob-dashboard", "/person/read", { read: "scroll", collection: AUDIT, limit: 100, with_payload: true })).text).not.toContain("greenhouse");
  });
});

describe("one-person use after team mode", () => {
  it("a delete still finds the wording that has an owner", async () => {
    await b.start(false);
    put(b.store, MAIN, uuid(1), { content: NOW, project: PROJECT, created_at: "2026-01-02T03:04:05.000Z" });
    put(b.store, MAIN, uuid(2), { content: "a memory of its own", project: PROJECT, release_note: `because ${OLD}` });
    b.store.missing.delete(EW);
    put(b.store, EW, uuid(3), { content: undefined, action: "dashboard_edit", timestamp: "2026-01-03T00:00:00.000Z", owner: "alice", owner_assurance: "verified", visibility: "private", details: { memory_id: uuid(1), changes: { content: { from: OLD } } } });
    const r = await b.server.call("memory_forget", { mode: "delete", memory_ids: [uuid(1)], confirm: true });
    expect(r.isError, r.text).toBe(false);
    expect(everything()).not.toContain("greenhouse");
    expect(b.store.col(EW).size).toBe(0);
  });
});

describe("the audit entries of a person's changes", () => {
  beforeEach(() => b.start(true));

  it("have no plain digest of a memory", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project", { content: OLD }));
    await edit();
    expect((await change("bob-dashboard", { action: "confirm", id: uuid(1), content_sha256: sha(NOW) })).status).toBe(200);
    put(b.store, MAIN, uuid(2), owned("alice", "project", { content: OLD, quarantine_status: "quarantined" }));
    expect((await change("dora-dashboard", { action: "release", id: uuid(2), content_sha256: sha(OLD) })).status).toBe(200);
    const log = JSON.stringify([...audits("dashboard_edit"), ...audits("confirm"), ...audits("release")]);
    for (const text of [OLD, NOW]) { expect(log).not.toContain(text); expect(log).not.toContain(sha(text)); }
    expect(audits("confirm")[0].details).toMatchObject({ memory_id: uuid(1), by: "bob", content_sha256: expect.stringMatching(DIGEST) });
    expect(audits("release")[0].details).toMatchObject({ by: "dora", content_sha256: expect.stringMatching(DIGEST) });
    expect(audits("dashboard_edit")[0].details.changes).not.toHaveProperty("content_sha256");
  });

  it("keep who did what readable", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "private", { content: OLD }));
    expect((await change("alice-dashboard", { action: "share", id: uuid(1), content_sha256: sha(OLD) })).status).toBe(200);
    expect((await change("alice-dashboard", { action: "take_back", id: uuid(1) })).status).toBe(200);
    expect(audits("visibility_change").map((e) => [e.details.from, e.details.to])).toEqual([["private", "project"], ["project", "private"]]);
  });

  it("a text that was deleted while it was shared is not shared again, whatever form its digest has in the log", async () => {
    const plain = sha(OLD), keyed = (auditDetails("x", { t: OLD }) as Json).t;
    const forms = [plain, keyed, (cleanEntry({ action: "forget", timestamp: "t", details: { content_sha256: plain } }) as Json).details.content_sha256];
    for (const [i, content_sha256] of forms.entries()) {
      put(b.store, MAIN, uuid(10 + i), owned("alice", "private", { content: OLD }));
      put(b.store, AUDIT, uuid(20 + i), { content: undefined, action: "forget", timestamp: "2026-02-01T00:00:00.000Z", details: { memory_id: uuid(10 + i), content_sha256 } });
    }
    for (const i of forms.keys()) expect((await change("alice-dashboard", { action: "share", id: uuid(10 + i), content_sha256: sha(OLD) })).text).toContain("was deleted while it was shared");
    // A delete of another text under this id says nothing about this one; without a configured key nobody can tell, and it stays private.
    put(b.store, MAIN, uuid(13), owned("alice", "private", { content: NOW }));
    put(b.store, AUDIT, uuid(23), { content: undefined, action: "forget", timestamp: "2026-02-01T00:00:00.000Z", details: { memory_id: uuid(13), content_sha256: keyed } });
    const share = (): Promise<Reply> => change("alice-dashboard", { action: "share", id: uuid(13), content_sha256: sha(NOW) });
    vi.stubEnv("BPM_AUDIT_KEY", "");
    const no = await share();
    expect(no.text).toMatch(/cannot be checked.*BPM_AUDIT_KEY.*store the text as a new memory/s);
    expect(no.text).not.toContain("was deleted while it was shared");
    // The plain digest in an older entry needs no key: this one was deleted.
    expect((await change("alice-dashboard", { action: "share", id: uuid(10), content_sha256: sha(OLD) })).text).toContain("was deleted while it was shared");
    vi.stubEnv("BPM_AUDIT_KEY", KEY);
    expect((await share()).status).toBe(200);
  });
});

describe("labels of the team's entries", () => {
  const group = { kind: "owner", owner: "alice@example.org", assurance: "verified", visibility: "private", project: PROJECT };
  it.each<[string, Json]>([
    ["workflow_groups", { principal: "_workflows", kind: "owner", collections: ["claude_memories", "episodes"] }],
    ["workflow_read", { principal: "_workflows", group, collection: "claude_memories", workflow: "Memory: tier transfer (daily)", version: "3.3.0" }],
    ["workflow_write", { principal: "_workflows", group: { ...group, owner: null }, kind: "report", result: "stored", source_count: 0, workflow: "Memory report", version: "3.3.0" }],
    ["workflow_tool", { principal: "_workflows", group, tool: "memory_recall", result: "done", workflow: "Memory report", version: "3.3.0" }],
    ["WORKFLOW_RUN_FAILED", { principal: "_workflows", step: "read", failed_groups: 1, groups: 2, workflow: "Memory report", version: "3.3.0" }],
    ["RED_TEAM_SCAN", { principal: "_workflows", total_tests: 3, overall_risk: "high", workflow: "Memory report", version: "3.3.0" }],
    ["COMPLIANCE_DASHBOARD", { principal: "_workflows", gaps: [{ framework: "EU AI Act", control_id: "A.9.2", priority: "high" }], workflow: "Memory report", version: "3.3.0" }],
    ["visibility_change", { memory_id: uuid(1), from: "private", to: "project", complete: true }],
    ["ownership_handover", { from: "alice@example.org", to: "bob", include_private: false, phase: "started", records: { claude_memories: { shared: 1, private: 0 } } }],
    ["confirm", { memory_id: uuid(1), by: "bob@example.org", outcome: "complete" }],
    ["access", { principal: "bob-dashboard", via: "bridge", target: "/memory/change edit", operations: "write", allowed: true }],
    ["access", { principal: "_workflows", via: "bridge", target: "/workflow/write tag_conflict", operations: "write", allowed: true }],
  ])("%s stays as it is", (action, details) => {
    expect(auditDetails(action, details)).toEqual(details);
  });

  it("and leave no way in for a text", () => {
    const text = "the pager code is zebrafish-nine and nobody else may know about it";
    for (const [action, details] of [
      ["workflow_read", { group: { ...group, owner: text, project: text, kind: text }, workflow: `${text}, ${text}; ${text}`, principal: text, collections: [text] }],
      ["COMPLIANCE_DASHBOARD", { gaps: [{ framework: text, control_id: text, extra: text }] }],
      ["visibility_change", { from: text, to: text }], ["ownership_handover", { from: text, to: text }],
      ["confirm", { by: text }], ["access", { target: `/memory/change ${text}` }], ["access", { target: `/${text}` }],
    ] as Array<[string, Json]>) expect(JSON.stringify(auditDetails(action, details)), action).not.toContain("zebrafish");
    expect(contentFree({ changes: { content_sha256: { from: sha(text) } }, content_sha256: sha(text) })).toEqual({ changes: { content_sha256: { from: expect.stringMatching(DIGEST) } }, content_sha256: expect.stringMatching(DIGEST) });
  });
});

describe("entries that are written without the server's log function", () => {
  it("of a hand-over have the mark, so the cleaning leaves them alone", async () => {
    const entries: Json[] = [];
    let owner = "alice";
    const qdrant = async (method: string, path: string, body?: any): Promise<any> => {
      if (method === "GET") return { config: { params: { vectors: { size: 4 } } } };
      if (path.includes("/audit_log/points")) { entries.push(body.points[0].payload); return {}; }
      if (path.endsWith("/points/count")) return { count: path.includes("/claude_memories/") && JSON.stringify(body).includes(`"${owner}"`) ? 1 : 0 };
      if (path.endsWith("/points/scroll")) return { points: [{ id: uuid(1) }], next_page_offset: null };
      owner = "bob"; return {};
    };
    await handOver({ qdrant, sql: null, mirrorAudit: async () => true } as any, { from: "alice", to: "bob", includePrivate: false }, 1);
    expect(entries.map((e) => [e.content_free, e.details.from, e.details.to])).toEqual([[true, "alice", "bob"], [true, "alice", "bob"]]);
    expect(entries.map(cleanEntry)).toEqual([null, null]);
  });

  it("of a workflow's report too", async () => {
    const stored: Json[] = [];
    const deps: any = {
      team: { team: true, person: null, unownedOwner: "alice" }, people: new Set(["alice"]), as: (_p: unknown, fn: () => unknown) => fn(), refusal: async () => null,
      store: async () => ({ result: [] }), getPoint: async (c: string) => (c === AUDIT && stored.length > 0 ? {} : null), generateEmbedding: async () => [1], log: () => {},
      storePoint: async (_c: string, _id: string, _v: number[], p: Json) => { stored.push(p); }, changePayload: async () => {}, audit: async () => "entry",
    };
    const { REPORTS } = await import("../src/workflow-groups.js") as Json;
    const r = await answerWorkflow(deps, "/workflow/write", {
      group: { kind: "owner", owner: "alice", assurance: "verified", visibility: "private", project: PROJECT }, kind: "report", sources: [], fields: { action: (REPORTS ?? ["CONTRADICTION_CHECK_CYCLE"])[0], details: {} }, workflow: "Memory report", version: "3.3.0",
    });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(stored[0]).toMatchObject({ content_free: true });
    expect(cleanEntry(stored[0])).toBeNull();
  });
});
