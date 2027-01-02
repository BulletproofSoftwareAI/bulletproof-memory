// The operator's command that removes one memory by its id (src/forget-by-id-cli.ts), also one with a credential of the
// server in it, which every other way refuses to read. Hermetic: an in-memory Qdrant and an in-memory Postgres.
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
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
});
