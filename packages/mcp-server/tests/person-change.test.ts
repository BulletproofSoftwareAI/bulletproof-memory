// POST /memory/change (src/person-change.ts), over HTTP against the bridge's own handler.
import { beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { DASHBOARD, MAIN, owned, personBridge, type Reply } from "./helpers/person-bridge.js";
import { PROJECT, put, uuid } from "./helpers/two-people.js";

type Json = Record<string, any>;
const HOT = "memories_hot", AUDIT = "audit_log";
const b = personBridge({
  alice: { grants: ["read", "write", "verify", "quarantine"], person: "alice" },
  "alice-dashboard": { grants: DASHBOARD, person: "alice", sign_in: true },
  "bob-dashboard": { grants: DASHBOARD, person: "bob", sign_in: true },
  "beta-dashboard": { grants: DASHBOARD, person: "bella", sign_in: true, projects: ["beta"] },
  "carol-dashboard": { grants: ["read"], person: "carol", sign_in: true },
  "dora-dashboard": { grants: [...DASHBOARD, "quarantine"], person: "dora", sign_in: true },
  bot: { grants: ["*"] },
});
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const change = (as: string, body: Json): Promise<Reply> => b.ask(as, "/memory/change", body);
const main = (n: number): Json => b.store.col(MAIN).get(uuid(n)) as Json;
const audits = (action: string): Json[] => [...b.store.col(AUDIT).values()].filter((e: any) => e.action === action) as Json[];
/** Everything but the audit log, which also names what was refused. */
const memories = (): Json => { const { [AUDIT]: _audit, ...rest } = b.store.dump(); return rest; };
/** Every action on this memory, with the text it has. */
const every = (id: string, text: string): Json[] => [
  { action: "edit", id, content_sha256: sha(text), fields: { content: "another text of the memory" } },
  { action: "confirm", id, content_sha256: sha(text) }, { action: "release", id, content_sha256: sha(text) },
  { action: "share", id, content_sha256: sha(text) }, { action: "take_back", id }, { action: "forget", id, content_sha256: sha(text) },
];

describe("one-person use", () => {
  it("does not have this route for the operator's key", async () => {
    await b.start(false);
    put(b.store, MAIN, uuid(1), { content: "a text", project: PROJECT });
    const before = b.store.dump();
    for (const body of every(uuid(1), "a text")) expect((await change("operator", body)).status, body.action).toBe(403);
    expect(b.store.dump()).toEqual(before);
  });
});

describe("a team", () => {
  beforeEach(() => b.start(true));

  it("refuses the operator, a key without a person and an unknown key", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    const before = b.store.dump();
    for (const body of every(uuid(1), "text of alice, project")) {
      expect((await change("operator", body)).status).toBe(403);
      expect((await change("bot", body)).status).toBe(403);
      expect((await change("nobody", body)).status).toBe(401);
    }
    expect(b.store.dump()).toEqual(before);
  });

  it("answers a hidden memory like one that does not exist, and changes nothing", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "private"));
    put(b.store, HOT, uuid(1), owned("alice", "private"));
    put(b.store, MAIN, uuid(2), { content: "text of nobody", project: PROJECT });
    const before = b.store.dump();
    for (const [n, text] of [[1, "text of alice, private"], [2, "text of nobody"]] as const) {
      const hidden = every(uuid(n), text), missing = every(uuid(99), text);
      for (let i = 0; i < hidden.length; i++) {
        const [h, m] = [await change("dora-dashboard", hidden[i]), await change("dora-dashboard", missing[i])];
        expect(h.status, hidden[i].action).toBe(404);
        expect(h, hidden[i].action).toEqual(m);
      }
    }
    expect(b.store.dump()).toEqual(before);
  });

  it("the list of changes is closed: nobody sets an owner, a visibility or a trust field", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "private"));
    const before = b.store.dump(), at = { id: uuid(1), content_sha256: sha("text of alice, private") };
    for (const body of [
      null, {}, { action: "edit", ...at }, { action: "edit", ...at, fields: {} }, { action: "move", ...at }, { action: "edit", id: uuid(1), fields: { content: "x" } },
      ...["owner", "visibility", "provenance_status", "quarantine_status", "updated_by"].map((f) => ({ action: "edit", ...at, fields: { [f]: "bob" } })),
      { action: "share", ...at, visibility: "private" }, { action: "confirm", ...at, by: "bob" }, { action: "forget", id: "../x" },
    ]) expect((await change("alice-dashboard", body as Json)).status, JSON.stringify(body)).toBe(400);
    expect(b.store.dump()).toEqual(before);
  });

  it("a person edits a private memory, which stays theirs and private", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "private", { provenance_status: "user_confirmed", can_use_as_instruction: true }));
    const a = await change("alice-dashboard", { action: "edit", id: uuid(1), content_sha256: sha("text of alice, private"), fields: { content: "the new wording", tags: ["one"] } });
    expect(a.status, a.text).toBe(200);
    expect(main(1)).toMatchObject({
      content: "the new wording", content_sha256: sha("the new wording"), tags: ["one"], owner: "alice", owner_assurance: "verified", visibility: "private", updated_by: "alice",
      provenance_status: "observed", can_use_as_instruction: false, requested_provenance_status: "user_confirmed",
    });
    expect(a.json.content_sha256).toBe(sha("the new wording"));
  });

  it.each<[string, string, string | undefined, string]>([
    ["restricted", "internal", "old", "none"], ["sensitive", "public", "old", "none"], ["restricted", "sensitive", "old", "90 days"],
    ["internal", "public", "old", "none"], ["sensitive", "restricted", "old", "old"], ["internal", "sensitive", undefined, "none"], ["sensitive", "secret", "old", "old"],
  ])("sensitivity from %s to %s, with the expiry date %s: %s", async (from, to, date, then) => {
    const old = date && "2999-01-01T00:00:00.000Z";
    put(b.store, MAIN, uuid(1), owned("alice", "private", { sensitivity: from, ...(old ? { expires_at: old } : {}) }));
    const a = await change("alice-dashboard", { action: "edit", id: uuid(1), content_sha256: sha("text of alice, private"), fields: { sensitivity: to } });
    expect(a.status, a.text).toBe(200);
    const now = main(1), days = (Date.parse(now.expires_at) - Date.now()) / 86_400_000;
    expect(now.sensitivity).toBe(to);
    if (then === "90 days") expect(Math.abs(days - 90)).toBeLessThan(0.01); else expect(now.expires_at ?? null).toBe(then === "old" ? old : null);
  });

  it("a teammate edits a shared memory; its earlier wording stays with the owner", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    const a = await change("bob-dashboard", { action: "edit", id: uuid(1), content_sha256: sha("text of alice, project"), fields: { content: "wording by bob" } });
    expect(a.status, a.text).toBe(200);
    expect(main(1)).toMatchObject({ content: "wording by bob", owner: "alice", visibility: "project", updated_by: "bob" });
    const entries = audits("dashboard_edit");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ owner: "alice", visibility: "private", outcome: "stored", project: PROJECT, details: { memory_id: uuid(1), by: "bob" } });
    expect(entries[0].details.changes.content).toEqual({ from: expect.stringMatching(/^hmac-sha256:/), to: expect.stringMatching(/^hmac-sha256:/) });
    expect([...b.store.col("earlier_wordings").values()]).toMatchObject([{ owner: "alice", visibility: "private", details: { changes: { content: { from: "text of alice, project" } } } }]);
    const seen = await b.ask("bob-dashboard", "/person/read", { read: "scroll", collection: AUDIT, limit: 100, with_payload: true });
    expect(seen.text).not.toContain("text of alice, project");
  });

  it("an edit is not saved without its audit entry, over a newer text, or when nothing is different", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "private"));
    const now = sha("text of alice, private"), before = structuredClone(main(1));
    expect((await change("alice-dashboard", { action: "edit", id: uuid(1), content_sha256: sha("older"), fields: { content: "x y z" } })).status).toBe(409);
    expect((await change("alice-dashboard", { action: "edit", id: uuid(1), content_sha256: now, fields: { content: "text of alice, private" } })).json.updated_fields).toEqual([]);
    b.store.failing.add(AUDIT);
    expect((await change("alice-dashboard", { action: "edit", id: uuid(1), content_sha256: now, fields: { content: "x y z" } })).status).toBe(503);
    expect(main(1)).toEqual(before);
  });

  it("an edit does not write over a change made meanwhile", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    const inner = globalThis.fetch;
    let once = true;
    globalThis.fetch = (async (input: any, init?: any) => {
      if (once && String(input).includes(`/collections/${MAIN}/points/payload`)) { once = false; Object.assign(main(1), { content: "by somebody else", content_sha256: sha("by somebody else") }); }
      return inner(input, init);
    }) as typeof fetch;
    const a = await change("bob-dashboard", { action: "edit", id: uuid(1), content_sha256: sha("text of alice, project"), fields: { content: "wording by bob" } });
    expect(once).toBe(false);
    expect(a.status, a.text).toBe(409);
    expect(main(1).content).toBe("by somebody else");
  });

  it("rights are those in the memory's own project", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project", { project: "beta" }));
    put(b.store, MAIN, uuid(2), owned("bella", "private", { project: "gamma" }));
    const text = "text of alice, project", before = memories();
    for (const body of every(uuid(1), text).filter((x) => !["share", "take_back"].includes(x.action))) expect((await change("carol-dashboard", body)).status, body.action).toBe(403);
    for (const body of every(uuid(2), "text of bella, private").filter((x) => x.action !== "take_back")) expect((await change("beta-dashboard", body)).status, body.action).toBe(403);
    expect((await change("beta-dashboard", { action: "edit", id: uuid(1), content_sha256: sha(text), fields: { project: "gamma" } })).status).toBe(403);
    expect(memories()).toEqual(before);
    expect((await change("beta-dashboard", { action: "edit", id: uuid(1), content_sha256: sha(text), fields: { tags: ["b"] } })).status).toBe(200);
  });

  it("a shared memory keeps its project; a private one can move", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    put(b.store, MAIN, uuid(2), owned("alice", "private"));
    const move = (n: number, v: string) => change("alice-dashboard", { action: "edit", id: uuid(n), content_sha256: sha(`text of alice, ${v}`), fields: { project: "beta" } });
    expect((await move(1, "project")).status).toBe(409);
    expect(main(1).project).toBe(PROJECT);
    expect((await move(2, "private")).status).toBe(200);
    expect(main(2).project).toBe("beta");
  });

  it("only a key for signing in confirms, with the name of its person, on every copy that is seen", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    put(b.store, HOT, uuid(1), owned("alice", "project"));
    const body = { action: "confirm", id: uuid(1), content_sha256: sha("text of alice, project") };
    expect((await change("alice", body)).status).toBe(403);
    expect((await change("bob-dashboard", { ...body, content_sha256: sha("older") })).status).toBe(409);
    expect(main(1).confirmed_by).toBeUndefined();
    const a = await change("bob-dashboard", body);
    expect(a.status, a.text).toBe(200);
    for (const p of [main(1), b.store.col(HOT).get(uuid(1)) as Json]) expect(p).toMatchObject({ provenance_status: "user_confirmed", can_use_as_instruction: true, confirmed_by: "bob", owner: "alice" });
    expect(audits("confirm")[0]).toMatchObject({ owner: "bob", details: { by: "bob", copies: 2 } });
    expect(JSON.stringify(audits("confirm"))).not.toContain("text of alice");
  });

  it("a quarantined memory is released by somebody with that right, and only then confirmed", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project", { quarantine_status: "quarantined" }));
    const at = { id: uuid(1), content_sha256: sha("text of alice, project") };
    expect((await change("dora-dashboard", { action: "confirm", ...at })).status).toBe(409);
    expect((await change("bob-dashboard", { action: "release", ...at })).status).toBe(403);
    expect((await change("alice", { action: "release", ...at })).status).toBe(403);
    expect(main(1).quarantine_status).toBe("quarantined");
    expect((await change("dora-dashboard", { action: "release", ...at })).status).toBe(200);
    expect(main(1)).toMatchObject({ quarantine_status: "released", released_by: "dora" });
    expect(main(1).can_use_as_instruction).toBeUndefined();
    expect((await change("dora-dashboard", { action: "confirm", ...at })).status).toBe(200);
  });

  it("forget removes every copy, and says nothing about what is hidden", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "project"));
    put(b.store, HOT, uuid(1), owned("alice", "project"));
    put(b.store, MAIN, uuid(7), owned("alice", "private", { content: "a private note of alice", original_id: uuid(1) }));
    expect((await change("alice", { action: "forget", id: uuid(1) })).status).toBe(403);
    expect((await change("bob-dashboard", { action: "forget", id: uuid(1), content_sha256: sha("older") })).status).toBe(409);
    expect(main(1)).toBeDefined();
    const a = await change("bob-dashboard", { action: "forget", id: uuid(1), content_sha256: sha("text of alice, project") });
    expect(a.status, a.text).toBe(200);
    expect(main(1)).toBeUndefined();
    expect(b.store.col(HOT).get(uuid(1))).toBeUndefined();
    expect(main(7)).toBeDefined();
    expect(a.text).not.toContain(uuid(7));
    expect((await change("bob-dashboard", { action: "forget", id: uuid(1) })).status).toBe(404);
  });

  it.each(["alice-dashboard", "bob-dashboard"])("a delete by %s also takes the earlier wording out of the audit log", async (who) => {
    put(b.store, MAIN, uuid(1), owned("alice", "project", { content: "the greenhouse key hangs behind the blue door" }));
    const edit = await change("bob-dashboard", { action: "edit", id: uuid(1), content_sha256: sha("the greenhouse key hangs behind the blue door"), fields: { content: "the key has moved somewhere else entirely" } });
    expect(edit.status, edit.text).toBe(200);
    expect(JSON.stringify(b.store.dump())).toContain("greenhouse key");
    const gone = await change(who, { action: "forget", id: uuid(1) });
    expect(gone.status, gone.text).toBe(200);
    expect(JSON.stringify(b.store.dump())).not.toContain("greenhouse key");
    expect(JSON.stringify(b.store.dump())).not.toContain("moved somewhere else");
  });

  it("a delete leaves the log of a memory alone that somebody else has under the same id", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "private"));
    put(b.store, HOT, uuid(1), owned("bob", "private"));
    put(b.store, AUDIT, uuid(50), owned("alice", "private", { content: undefined, action: "dashboard_edit", details: { memory_id: uuid(1), by: "alice", changes: { content: { from: "her earlier wording of it", to: "x" } } } }));
    expect((await change("bob-dashboard", { action: "forget", id: uuid(1) })).status).toBe(200);
    expect(b.store.col(HOT).get(uuid(1))).toBeUndefined();
    expect(main(1).content).toBe("text of alice, private");
    expect(JSON.stringify(b.store.col(AUDIT).get(uuid(50)))).toContain("her earlier wording");
  });

  it("forget refuses while a copy or a text made from it is where the person may not delete", async () => {
    put(b.store, MAIN, uuid(1), owned("bella", "project", { project: "beta" }));
    put(b.store, HOT, uuid(8), owned("bella", "project", { project: "gamma", original_id: uuid(1) }));
    put(b.store, MAIN, uuid(8), owned("bella", "private", { project: "gamma", original_id: uuid(1) }));
    const before = memories();
    const a = await change("beta-dashboard", { action: "forget", id: uuid(1) });
    expect(a.status, a.text).toBe(403);
    expect(memories()).toEqual(before);
  });

  it("only the owner shares and takes back; for a teammate a shared memory is not theirs to find", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "private"));
    const text = sha("text of alice, private");
    expect((await change("alice-dashboard", { action: "share", id: uuid(1), content_sha256: sha("older") })).status).toBe(409);
    expect((await change("alice-dashboard", { action: "share", id: uuid(1), content_sha256: text })).status).toBe(200);
    expect(main(1).visibility).toBe("project");
    expect((await change("bob-dashboard", { action: "take_back", id: uuid(1) })).status).toBe(404);
    expect(main(1).visibility).toBe("project");
    expect((await change("alice-dashboard", { action: "take_back", id: uuid(1) })).status).toBe(200);
    expect(main(1).visibility).toBe("private");
    expect(audits("visibility_change")).toHaveLength(2);
  });

  it("shares the text that was looked at, and no other text the memory has in another tier", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "private", { content: "the text of the main tier" }));
    put(b.store, HOT, uuid(1), owned("alice", "private", { content: "the text of the hot tier" }));
    const before = memories(), a = await change("alice-dashboard", { action: "share", id: uuid(1), content_sha256: sha("the text of the hot tier") });
    expect(memories()).toEqual(before);
    expect([a.status, a.json.error]).toEqual([409, expect.stringContaining("another text")]);
    expect((await change("alice-dashboard", { action: "share", id: uuid(1), content_sha256: sha("the text of the main tier") })).status).toBe(200);
    expect([main(1).visibility, b.store.col(HOT).get(uuid(1))!.visibility]).toEqual(["project", "private"]);
  });

  it("does not share a text that the memory gets while it is being shared", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "private", { content: "the text on the screen" }));
    let done = false;
    b.store.onChange = (c, op) => { if (!done && c === MAIN && op === "payload") { done = true; b.store.col(MAIN).set(uuid(1), owned("alice", "private", { content: "a text of a moment later" })); } };
    const a = await change("alice-dashboard", { action: "share", id: uuid(1), content_sha256: sha("the text on the screen") });
    expect(done).toBe(true);
    expect(main(1)).toMatchObject({ content: "a text of a moment later", visibility: "private" });
    expect(a.status, a.text).toBe(409);
  });

  it("does not share another copy that gets the same new text as the memory while it is being shared", async () => {
    for (const c of [MAIN, HOT]) put(b.store, c, uuid(1), owned("alice", "private", { content: "the text on the screen" }));
    let done = false;
    b.store.onChange = (c, op) => {
      if (done || c !== HOT || op !== "payload") return;
      done = true;
      for (const x of [MAIN, HOT]) b.store.col(x).set(uuid(1), { ...b.store.col(x).get(uuid(1))!, content: "a text of a moment later" });
    };
    const a = await change("alice-dashboard", { action: "share", id: uuid(1), content_sha256: sha("the text on the screen") });
    expect(done).toBe(true);
    expect(main(1).visibility).toBe("project"); // it was shared with the text that was on the screen
    expect(b.store.col(HOT).get(uuid(1)), a.text).toMatchObject({ content: "a text of a moment later", visibility: "private" });
  });

  it("a store that fails changes nothing and is a fixed text", async () => {
    put(b.store, MAIN, uuid(1), owned("alice", "private"));
    b.store.failing.add(MAIN);
    for (const body of every(uuid(1), "text of alice, private").filter((x) => x.action !== "take_back")) {
      const a = await change("dora-dashboard", body);
      expect(a.status, `${body.action} ${a.text}`).toBe(502);
      expect(a.text).not.toContain("alice");
    }
  });
});
