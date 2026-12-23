// Summaries of summaries during a delete. Hermetic: tests/helpers/qdrant-erasure-stub.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, createQdrantStub, OLLAMA_URL, QDRANT_URL, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [A, B, C] = [1, 2, 3].map((n) => id(900 + n));
const TEXT = "the text that was read", OTHER = "another memory", LT = "claude_memories";
let q: QdrantStub;

beforeEach(() => {
  for (const k of ["USER", "DB", "PASSWORD", "HOST", "PORT"]) vi.stubEnv(`CLAUDE_MEMORY_PG_${k}`, undefined);
  vi.stubEnv("QDRANT_URL", QDRANT_URL);
  vi.stubEnv("OLLAMA_URL", OLLAMA_URL);
  vi.spyOn(console, "error").mockImplementation(() => {});
  q = createQdrantStub();
  q.install();
});
afterEach(() => { q.restore(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("a summary of a summary when a delete is disturbed", () => {
  const S = id(955), T = id(956);
  const one = (ids: string[], texts: string[]) => ({ is_summary: true, summarized_from: ids, content: `[SUMMARIZED from ${ids.length} memories]\n\n${texts.map((x, i) => `[${i + 1}] ${x}`).join("\n\n---\n\n")}` });
  const forget = () => callTool("memory_forget", { mode: "delete", memory_ids: [A], confirm: true });
  const holds = () => [...q.col(LT)].filter(([, p]) => JSON.stringify(p).includes(TEXT)).map(([x]) => (x === S ? "S" : x === T ? "T" : x));
  const writes = (init: any, x: string) => init?.method !== "GET" && String(init?.body).includes(x);
  /** `at` answers a request instead of the store (undefined: the store answers); `after` runs once it has answered. */
  const disturbed = async (at: (url: string, init: any) => Response | undefined, after: (url: string, init: any) => void = () => {}) => {
    const inner = globalThis.fetch;
    globalThis.fetch = (async (u: any, i?: any) => { const r = at(String(u), i) ?? await inner(u, i); after(String(u), i); return r; }) as typeof fetch;
    try { return await forget(); } finally { globalThis.fetch = inner; }
  };
  const down = () => new Response("down", { status: 503 });
  describe.each([["is rewritten", [A, B]], ["is removed", [A]]])("the first summary %s", (_how, ids) => {
    beforeEach(() => {
      q.col(LT).set(A, { content: TEXT }).set(B, { content: OTHER });
      const s = one(ids as string[], (ids as string[]).map((x) => (x === A ? TEXT : OTHER)));
      q.col(LT).set(S, s).set(T, one([S, C], [s.content, "a third"]));
    });
    const changesS = (url: string, init: any) => writes(init, S) && /\/claude_memories\/points\/(payload|delete)\?/.test(url);
    it("and somebody edits it right after", async () => {
      let done = false;
      await disturbed(() => undefined, (url, init) => { if (!done && changesS(url, init)) { done = true; if (q.col(LT).has(S)) q.col(LT).set(S, { ...q.col(LT).get(S)!, content: "edited since" }); } });
      expect([done, holds()]).toEqual([true, []]);
    });
    it("and cannot be read back: nothing is left, or the delete says so and a repeat finds it", async () => {
      let wrote = false, failed = false;
      const r = await disturbed((url, init) => {
        if (changesS(url, init)) wrote = true;
        else if (wrote && !failed && /\/claude_memories\/points$/.test(url) && String(init?.body).includes(S)) { failed = true; return down(); }
        return undefined;
      });
      expect([failed, r.json?.success]).toEqual([true, false]);
      await forget();
      expect(holds()).toEqual([]);
    });
    it("and the second one cannot be changed at first: the repeat finds it", async () => {
      let failed = false;
      const r = await disturbed((url, init) => { if (!failed && writes(init, T) && /\/claude_memories\/points(\/payload)?\?/.test(url)) { failed = true; return down(); } return undefined; });
      expect([failed, r.json?.success]).toEqual([true, false]);
      expect((await forget()).json?.success).toBe(true);
      expect(holds()).toEqual([]);
      expect(q.col(LT).get(T)?.content).toContain("a third");
    });
  });
});
