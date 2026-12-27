// Who may decide about a held memory over the bridge in team mode, and what the workflows' key may do while the server
// cannot read who is in the team.
import { mkdtempSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { contentSha256 } from "../src/memory-guard.js";
import { owned, personBridge } from "./helpers/person-bridge.js";
import { put, uuid } from "./helpers/two-people.js";

type Json = Record<string, any>;
const HELD = "memory_quarantine", ID = uuid(1), TEXT = "a text that waits for its review";
const grants = ["read", "write", "quarantine"];
const b = personBridge({
  alice: { grants, person: "alice" },
  "alice-dashboard": { grants, person: "alice", sign_in: true },
});
const held = (more: Json = {}): void => put(b.store, HELD, ID, {
  ...owned("alice", "private", { content: TEXT, quarantine_status: "quarantined", quarantined_from: "claude_memories", quarantined_at: "2026-01-02T03:04:05.000Z" }), ...more,
});
const DECISIONS: Array<[string, Json]> = [
  ["release", { operation: "release", id: ID, actor: "somebody else", content_sha256: contentSha256(TEXT) }],
  ["reject", { operation: "reject", id: ID, actor: "somebody else", reason: "not needed" }],
];
const audits = (): Json[] => [...b.store.col("audit_log").values()].filter((p) => String((p as Json).action).startsWith("quarantine_re")) as Json[];

describe.each(DECISIONS)("quarantine %s over the bridge", (name, body) => {
  it("in team mode: refused for a key that is not made for signing in, and nothing changes", async () => {
    await b.start(true);
    held();
    const before = structuredClone([...b.store.col(HELD)]), r = await b.ask("alice", "/memory/quarantine", body);
    expect(r.status).toBe(403);
    expect(r.json.error).toContain("sign_in");
    expect([...b.store.col(HELD)]).toEqual(before);
    expect(audits()).toEqual([]);
  });

  it("in team mode: a person who signs in decides, and the record names that person", async () => {
    await b.start(true);
    held();
    const r = await b.ask("alice-dashboard", "/memory/quarantine", body);
    expect(r.status, r.text).toBe(200);
    expect(b.store.col(HELD).size).toBe(0);
    expect([...new Set(audits().map((a) => a.details.actor))]).toEqual(["alice"]);
  });

  it.each([["team mode", true], ["one-person use", false]])("in %s: the operator decides, and names the actor", async (_mode, team) => {
    await b.start(team, team ? { BPM_PERSON: "alice" } : {});
    held(team ? { owner_assurance: "self-declared" } : { owner: undefined, owner_assurance: undefined, visibility: undefined });
    const r = await b.ask("operator", "/memory/quarantine", body);
    expect(r.status, r.text).toBe(200);
    expect(b.store.col(HELD).size).toBe(0);
    expect([...new Set(audits().map((a) => a.details.actor))]).toEqual(["somebody else"]);
    expect(audits()[0].action).toBe(`quarantine_${name}`);
  });
});

it("a key that is not made for signing in still lists what is held", async () => {
  await b.start(true);
  held();
  const r = await b.ask("alice", "/memory/quarantine", { operation: "list" });
  expect(r.status).toBe(200);
  expect(r.json.count).toBe(1);
});

describe("the workflows' key", () => {
  const key = randomBytes(24).toString("hex");
  const groups = async (): Promise<{ status: number; json: Json }> => b.ask(key, "/workflow/groups", { kind: "owner", collections: ["claude_memories"] });
  const policy = (text: string): string => {
    const file = join(mkdtempSync(join(tmpdir(), "review-key-")), "policy.json");
    writeFileSync(file, text, { mode: 0o600 });
    return file;
  };

  it.each([["is no JSON", "{"], ["names an unknown right", JSON.stringify({ version: 1, principals: { zoe: { grants: ["everything"], person: "zoe" } } })]])("does nothing while the access policy %s", async (_what, text) => {
    await b.start(false, { BPM_TEAM: "on", BPM_WORKFLOW_KEY: key, BPM_ACCESS_POLICY: policy(text) });
    put(b.store, "claude_memories", ID, owned("zoe", "private"));
    const listed = await groups();
    expect(listed.status, JSON.stringify(listed.json)).toBe(403);
    expect(listed.json.error).toMatch(/access policy/i);
    const read = await b.ask(key, "/workflow/read", { workflow: "test", version: "1", limit: 10, group: { kind: "owner", owner: "zoe", assurance: "verified", visibility: "private", project: "alpha" }, collection: "claude_memories" });
    expect(read.status).toBe(403);
    expect(JSON.stringify(read.json)).not.toContain("text of zoe");
  });

  it("works with a policy that can be read", async () => {
    await b.start(true, { BPM_WORKFLOW_KEY: key });
    put(b.store, "claude_memories", ID, owned("alice", "private"));
    const listed = await groups();
    expect(listed.status, JSON.stringify(listed.json)).toBe(200);
    expect(JSON.stringify(listed.json)).toContain("alice");
  });
});
