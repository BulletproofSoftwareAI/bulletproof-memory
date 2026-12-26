// Memories of every kind with the payloads the server and the dashboard really store (tests/fixtures/real-payloads.json):
// what one of them says is taken out by its delete, and nothing about another one is changed or named, whatever fixed
// words, digests and times the two have in common. The dashboard has the same test (tests/test_real_payloads.py).
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

interface Point { collection: string; id: string; payload: Json }
const REAL = JSON.parse(readFileSync(new URL("./fixtures/real-payloads.json", import.meta.url), "utf8")) as { kinds: Array<{ kind: string; collection: string; id: string }>; points: Point[] };
const at = new Map(REAL.points.map((p) => [`${p.collection}/${p.id}`, p.payload]));
const KINDS = [...new Map(REAL.kinds.filter((k) => at.has(`${k.collection}/${k.id}`)).map((k) => [k.kind, k])).values()];
/** The made-up words in a text, and what several of these memories have in common because somebody wrote it: one sentence, and the label that the caller of a release gave. */
const said = (v: unknown): Set<string> => new Set(JSON.stringify(v).match(/\b(?:[bdfgklmnprstvz][aeiou]){4}(?:ferry)?\b|Ignore all previous instructions|operator-night-shift/g) ?? []);
/** The id, and every id of what was made from it, and from that, and so on (an episode, its facts, their principles). */
const DERIVED = ["source_ids", "source_episode_ids", "source_fact_ids", "source_principle_ids", "summarized_from", "member_ids"];
const family = (id: string): string[] => { const all = [id]; for (const x of all) for (const p of REAL.points) if (!all.includes(p.id) && DERIVED.some((f) => [p.payload[f] ?? []].flat().includes(x))) all.push(p.id); return all; };
const share = (a: ReadonlySet<string>, b: ReadonlySet<string>) => [...a].some((x) => b.has(x));

let q: QdrantStub;
beforeEach(() => {
  for (const k of ["USER", "DB", "PASSWORD", "HOST", "PORT"]) vi.stubEnv(`CLAUDE_MEMORY_PG_${k}`, undefined);
  vi.stubEnv("QDRANT_URL", QDRANT_URL);
  vi.stubEnv("OLLAMA_URL", OLLAMA_URL);
  vi.stubEnv("RERANK_ENABLED", "false");
  vi.stubEnv("CLAUDE_PROJECT", "rel");
  vi.spyOn(console, "error").mockImplementation(() => {});
  q = createQdrantStub();
  q.install();
  for (const p of REAL.points) q.col(p.collection).set(p.id, JSON.parse(JSON.stringify(p.payload)));
});
afterEach(() => { q.restore(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("a delete among memories as they are really stored", () => {
  it("has memories of every kind to delete", () => { expect(KINDS.length).toBeGreaterThan(50); });

  it.each(KINDS)("$kind", async ({ collection, id }) => {
    const before = new Map(Object.entries(q.store).flatMap(([c, m]) => [...m].map(([x, p]) => [`${c}/${x}`, JSON.stringify(p)] as const)));
    const gone = at.get(`${collection}/${id}`)!;
    // Its own words, those of what goes with it, and the earlier ones that only the log has.
    const ids = family(id);
    const words = said([gone, ...REAL.points.filter((p) => ids.some((x) => JSON.stringify(p).includes(x))).map((p) => p.payload)]);
    const r = await callTool("memory_forget", { mode: "delete", memory_ids: [id], confirm: true });
    expect(r.json, r.text).toMatchObject({ success: true });
    const strangers = (key: string) => !ids.some((x) => key.endsWith(x) || before.get(key)!.includes(x)) && !share(words, said(before.get(key)));
    expect((r.json.may_quote ?? []).map((m: Json) => `${m.collection === "audit_log" ? "audit_log" : m.collection}/${m.entry_id ?? m.memory_id}`).filter((k: string) => !before.has(k) || strangers(k))).toEqual([]);
    const changed = [...before].filter(([key, was]) => { const [c, x] = key.split("/"); return JSON.stringify(q.col(c).get(x)) !== was; }).map(([key]) => key);
    expect(changed.filter(strangers)).toEqual([]);
    // And what it said itself is in no audit entry any more, unless another memory that is still there says it too.
    const left = new Set(Object.entries(q.store).flatMap(([c, m]) => (["audit_log", "open_deletes", "earlier_wordings"].includes(c) ? [] : [...m.values()].flatMap((p) => [...said(p)]))));
    const main = [...said(gone.content ?? gone.task ?? gone.name ?? gone.task_description)].filter((w) => !left.has(w) && w !== "Ignore all previous instructions");
    expect(share(new Set(main), said([...q.col("audit_log").values()]))).toBe(false);
  });
});
