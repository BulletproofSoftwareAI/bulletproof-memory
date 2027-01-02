// The operator's command that removes one memory by its id (src/forget-by-id-cli.ts), also one with a credential of the
// server in it, which every other way refuses to read. Hermetic: an in-memory Qdrant and an in-memory Postgres.
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakePostgres, PG_SETTINGS, type FakePostgres } from "./helpers/fake-postgres.js";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const A = id(1), COPY = id(2), OTHER = id(3), T = "2026-12-01T10:00:00.000Z";
const HELD = randomBytes(24).toString("hex"), WORDS = "the lantern hangs behind the blue door", TEXT = `${WORDS}, and it is ${HELD}`;
let q: QdrantStub, pg: FakePostgres, episodes: Set<string>, logged: string[];

beforeEach(() => {
  pg = fakePostgres();
  episodes = new Set([A, OTHER]);
  pg.other = (sql, params) => {
    if (!/FROM memory\.episodes WHERE qdrant_id = ANY/.test(sql)) return [];
    const hit = [...episodes].filter((x) => params[0].includes(x));
    if (sql.startsWith("DELETE")) for (const x of hit) episodes.delete(x);
    return hit.map((qdrant_id) => ({ qdrant_id }));
  };
  for (const k of ["STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE"]) vi.stubEnv(k, undefined);
  for (const [k, v] of Object.entries(PG_SETTINGS)) vi.stubEnv(k, v);
  vi.stubEnv("QDRANT_URL", QDRANT_URL);
  vi.stubEnv("OLLAMA_URL", OLLAMA_URL);
  vi.stubEnv("QDRANT_API_KEY", HELD);
  logged = [];
  vi.spyOn(console, "error").mockImplementation((...a) => { logged.push(a.join(" ")); });
  q = createQdrantStub();
  q.install();
  const memory = (content: string, more: Json = {}): Json => ({ content, project: "p", type: "fact", created_at: T, ...more });
  q.col("claude_memories").set(A, memory(TEXT));
  q.col("memories_hot").set(A, memory(TEXT));
  q.col("memories_warm").set(COPY, memory(TEXT, { original_id: A }));
  q.col("claude_memories").set(OTHER, memory("an ordinary note about the garden"));
  pg.rows.set(A, { content: TEXT, payload: memory(TEXT) });
});
afterEach(() => { q.restore(); vi.doUnmock("pg"); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function load() {
  vi.resetModules();
  vi.doMock("pg", () => pg.module);
  const cli = await import("../src/forget-by-id-cli.js");
  const index = await import("../src/index.js");
  return { cli, index };
}
async function run(...argv: string[]): Promise<{ code: number; text: string }> {
  const { cli } = await load();
  const said: string[] = [];
  const code = await cli.runCli(argv, cli.defaultDeps, (l) => said.push(l), (l) => said.push(l));
  const text = said.join("\n");
  for (const hidden of [HELD, WORDS, "lantern", "garden"]) expect((text + logged.join("\n")).includes(hidden), "no stored text is shown").toBe(false);
  return { code, text };
}
const everywhere = (): string => JSON.stringify([Object.entries(q.store).filter(([, m]) => m.size > 0).map(([c, m]) => [c, [...m]]), [...pg.rows]]);

describe("forget-by-id", () => {
  it("the other ways refuse such a memory: that is what the command is for", async () => {
    const { index } = await load();
    await expect(index.getPoint("claude_memories", A)).rejects.toThrow("credential in answer");
    await callTool("memory_forget", { mode: "delete", memory_ids: [A], confirm: true });
    expect(q.col("claude_memories").has(A)).toBe(true);
  });

  it("shows where it is without --confirm, and changes nothing", async () => {
    const before = everywhere();
    const r = await run(A);
    expect(r.code, r.text).toBe(0);
    for (const place of ["long_term, contains one of the server's own credentials", "  hot,", `  warm (copy ${COPY})`, "cold tier (Postgres),", "mirrored episodes (Postgres)", "Nothing was changed."]) expect(r.text).toContain(place);
    expect(everywhere() === before).toBe(true);
    expect(episodes.has(A)).toBe(true);
  });

  it("with --confirm it is gone from every store that holds a copy, and other memories stay", async () => {
    const r = await run(A.toUpperCase(), "--confirm");
    expect(r.code, r.text).toBe(0);
    expect(r.text).toContain(`Deleted: ${A}`);
    expect(r.text).toContain(`copy ${COPY} from warm`);
    expect(r.text).toContain("from the mirrored episodes in Postgres: 1");
    expect(r.text).toContain("replace that credential");
    expect([everywhere().includes(HELD), everywhere().includes(WORDS)]).toEqual([false, false]);
    expect([q.col("claude_memories").has(OTHER), episodes.has(OTHER), episodes.has(A), pg.rows.has(A)]).toEqual([true, true, false, false]);
  });

  it("--find names the ids that contain a credential of the server, and only those", async () => {
    pg.rows.set(id(9), { content: TEXT, payload: { type: "fact", status: "superseded", created_at: T } });
    const before = everywhere();
    const r = await run("--find");
    expect(r.code, r.text).toBe(0);
    expect(r.text).toContain("credentials: 3");
    for (const x of [A, COPY, id(9)]) expect(r.text).toContain(x);
    expect(r.text).not.toContain(OTHER);
    expect(r.text).toContain("Not looked at: the mirrored episodes in Postgres (memory.episodes)");
    expect(everywhere() === before).toBe(true);
  });

  it("says so when a store does not answer: that is not a finished delete", async () => {
    pg.before = (sql) => { if (/memory\.episodes/.test(sql)) throw Object.assign(new Error(`no: ${HELD}`), { code: "42501" }); };
    const r = await run(A, "--confirm");
    expect(r.code).toBe(1);
    expect(r.text).toContain("INCOMPLETE");
    expect(r.text).toContain("SQLSTATE 42501");
  });

  it("answers an unknown id and wrong use without repeating what was typed", async () => {
    for (const argv of [[id(99)], [id(99), "--confirm"]]) expect(await run(...argv)).toMatchObject({ code: 1, text: expect.stringContaining("No memory with the id") });
    for (const argv of [[], [WORDS], [A, OTHER], ["--find", "--confirm"], [`--${HELD}`, A]]) expect((await run(...argv)).code).toBe(2);
  });

  it("the rule is off inside this command only, and only for the stores", async () => {
    const { readingHeldCredentials, readJsonAnswer } = await import("../src/backend-error.js");
    const answer = () => ({ status: 200, text: async () => JSON.stringify({ a: HELD }) });
    expect(await readingHeldCredentials(() => readJsonAnswer("Qdrant", "op", answer())).then(() => "read")).toBe("read");
    await expect(readingHeldCredentials(() => readJsonAnswer("Ollama", "op", answer()))).rejects.toThrow("credential in answer");
    await expect(readJsonAnswer("Qdrant", "op", answer())).rejects.toThrow("credential in answer");
    const src = new URL("../src/", import.meta.url);
    const users = readdirSync(src).filter((f) => f.endsWith(".ts") && /\breadingHeldCredentials\b/.test(readFileSync(new URL(f, src), "utf8")));
    expect(users.sort()).toEqual(["backend-error.ts", "forget-by-id-cli.ts"]);
  });

  const mirrorDown = (sql: string) => { if (/memory\.episodes/.test(sql)) throw Object.assign(new Error("down"), { code: "57P03" }); };

  it("a mirror that was down: the first run names the copy and its command, and the repeat does not call it done", async () => {
    episodes.add(COPY);
    pg.before = mirrorDown;
    const first = await run(A, "--confirm");
    expect(first.code).toBe(1);
    for (const x of [A, COPY]) expect(first.text).toContain(`  ${x} --confirm`);
    pg.before = undefined;
    const second = await run(A, "--confirm");
    expect(second.text).not.toContain(`Deleted: ${A}`);
    expect(second.text).toContain(`  ${COPY} --confirm`);
    expect([second.code, episodes.has(A), episodes.has(COPY)]).toEqual([1, false, true]);
    for (const r of [first, second]) expect(r.text).toContain("First look with --find, or with the id without --confirm: the id may belong to another memory by now.");
    const third = await run(COPY, "--confirm"); // no copy of its text was there to look for: the delete warns of that
    expect(third.code).toBe(1);
    expect(third.text).toContain(`DELETED, WITH SOMETHING TO CHECK: ${COPY}`);
    expect(third.text).toContain((await import("../src/erasure.js")).MAY_STILL_QUOTE);
    expect([...episodes]).toEqual([OTHER]);
  });

  it("a mirrored row whose delete is not on record is no full success: copies cannot be known", async () => {
    episodes.add(id(7));
    const r = await run(id(7), "--confirm");
    expect(r.code).toBe(1);
    expect(r.text).toContain("Not known: whether it had copies under other ids");
  });

  it("the mirrored row stays when a newer memory has the id, and when that is not known", async () => {
    const { cli } = await load();
    const answer = async (more: Json) => {
      const said: string[] = [], removed: string[] = [];
      const postgres = { coldPoint: async () => null, coldPoints: async () => [], episodeRows: async (of: readonly string[], remove = false) => { if (remove) removed.push(...of); return of.length; } };
      const deps = { getPoint: async () => null, scrollPoints: async () => [], postgres, forgetById: async () => ({ success: true, deleted: [A], copies_deleted: { [A]: [{ collection: "warm", id: COPY }] }, ...more }) };
      const code = await cli.runCli([A, "--confirm"], async () => deps, (l) => said.push(l), (l) => said.push(l));
      return { code, removed, text: said.join("\n") };
    };
    expect(await answer({})).toMatchObject({ code: 0, removed: [A, COPY] });
    const kept = await answer({ newer_left: [A] });
    expect(kept).toMatchObject({ code: 1, removed: [COPY] });
    expect(kept.text).toContain(`Kept: the row of ${A} among the mirrored episodes`);
    expect((await answer({ newer_left: [COPY] })).removed).toEqual([A]);
    for (const unknown of [{ newer_left: A }, { newer_left: [{ id: A }] }, { newer_left: null }, { success: false }]) {
      const r = await answer(unknown);
      expect(r, JSON.stringify(unknown)).toMatchObject({ code: 1, removed: [] });
      expect(r.text).toContain("No row was deleted from the mirrored episodes");
    }
  });

  it("shows the handler's message when it says more than a success, without stored text in place of an id", async () => {
    const { cli } = await load();
    const said: string[] = [];
    const deps = { getPoint: async () => null, scrollPoints: async () => [], postgres: null, forgetById: async () => ({ success: true, deleted: [A], sources_not_deleted: { [A]: [WORDS] }, message: `Deleted 1 memories. 0 not found. Something new about ${WORDS}.` }) };
    expect(await cli.runCli([A, "--confirm"], async () => deps, (l) => said.push(l), (l) => said.push(l))).toBe(1);
    expect(said.join("\n")).toContain("Something new about ?.");
    expect(said.join("\n")).not.toContain(WORDS);
  });

  it("every field of the handler's answer is known to the command", async () => {
    const src = (f: string) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
    const part = (s: string, from: string, to: string) => { const a = s.indexOf(from), b = s.indexOf(to, a); expect(a >= 0 && b > a, from).toBe(true); return s.slice(a, b); };
    const notes = src("erasure.ts"), index = src("index.ts");
    const answers = part(index, "success: complete,\n              mode: \"delete\"", "covers: args.collection") + part(notes.slice(notes.indexOf("export function deleteNotes(")), "fields: {", "\n    text:").slice("fields: ".length);
    const names = new Set([...answers.replace(/"(?:[^"\\]|\\.)*"/g, '""').matchAll(/(?:[{,]\s*|^\s*)([a-z]+(?:_[a-z]+)*)(?=:|,$| \})/gm)].map((m) => m[1]));
    for (const known of ["deleted", "failed", "finished", "still_present", "audit_entries_missing", "self_assessments_to_check", "other_text_removed", "newer_left", "kept_for_unfinished", "earlier_wording_not_checked"]) expect([...names]).toContain(known);
    const { cli } = await load();
    expect([...names].filter((n) => !Object.hasOwn(cli.ANSWER_FIELDS, n))).toEqual([]);
  });

  it("says in words what was left, unchecked or taken along, and that is not a plain success", async () => {
    const { cli } = await load();
    const answer = async (more: Json) => {
      const said: string[] = [];
      const deps = { getPoint: async () => null, scrollPoints: async () => [], postgres: null, forgetById: async () => ({ success: true, deleted: [A], deleted_from: { [A]: ["long_term"] }, ...more }) };
      const code = await cli.runCli([A, "--confirm"], async () => deps, (l) => said.push(l), (l) => said.push(l));
      return { code, text: said.join("\n") };
    };
    expect(await answer({})).toMatchObject({ code: 0, text: expect.stringContaining(`Deleted: ${A}`) });
    const B = id(5), at = { memory_id: A, collection: "long_term", id: B };
    for (const [more, words] of [
      [{ other_text_removed: [{ ...at, of: [OTHER] }] }, `What it had of ${OTHER} is gone`],
      [{ kept_for_unfinished: [B] }, `unfinished delete of ${B}`],
      [{ earlier_wording_not_checked: [B] }, `what ${B} said before an edit`],
      [{ newer_left: [B] }, `another memory has the id ${B} now`],
      [{ self_assessments_to_check: [B] }, `self_assess record ${B}`],
      [{ audit_entries_missing: 2 }, "2 audit entries"],
      [{ parts_left: [{ ...at, part_of: OTHER }] }, `has a part of ${OTHER}`],
      [{ merged_to_check: [at] }, `the merged memory ${B}`],
      [{ sources_not_deleted: { [A]: [B] } }, `Not deleted: ${B}`],
      [{ may_quote: [{ collection: "long_term", memory_id: B, field: "notes" }], may_quote_count: 3 }, "May quote it: 2 more"],
      [{ a_new_field: [WORDS] }, "a_new_field, which this command does not know"],
    ] as Array<[Json, string]>) {
      const r = await answer(more);
      expect(r.text).toContain(words);
      expect(r.text).not.toContain(`Deleted: ${A}`);
      expect(r.text).not.toContain(WORDS);
      expect(r.code, words).toBe(1);
    }
  });

  it("names the cause of a failed delete, without what the store said", async () => {
    vi.doMock("../src/erasure.js", async (original) => ({ ...await original<object>(), finishErasure: async () => { throw Object.assign(new Error(`no: ${HELD} ${WORDS}`), { code: "ECONNREFUSED" }); } }));
    try {
      const r = await run(A, "--confirm");
      expect(r.code).toBe(1);
      expect(r.text).toContain("The delete failed: ECONNREFUSED");
    } finally { vi.doUnmock("../src/erasure.js"); }
    const { cli } = await load();
    const deps = await cli.defaultDeps(), said: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(`no: ${HELD} ${WORDS}`, { status: 503 }));
    expect(await cli.runCli([A, "--confirm"], async () => deps, (l) => said.push(l), (l) => said.push(l))).toBe(1);
    expect(said.join("\n")).toContain("Not finished in long_term (" + A + "): HTTP 503");
    for (const hidden of [HELD, WORDS]) expect(said.join("\n").includes(hidden)).toBe(false);
  });

  it.each(["forget-by-id-cli", "audit-clean-cli"])("%s also runs through a symbolic link", async (name) => {
    const dir = mkdtempSync(join(tmpdir(), "link-")), link = join(dir, "command"), argv = process.argv;
    symlinkSync(fileURLToPath(new URL(`../src/${name}.ts`, import.meta.url)), link);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never), out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      process.argv = [argv[0], link, "--help"];
      vi.resetModules();
      await import(`../src/${name}.ts`);
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
      expect(out.mock.calls.join("")).toContain("Usage: node dist/");
    } finally { process.argv = argv; out.mockRestore(); rmSync(dir, { recursive: true }); }
  });
});
