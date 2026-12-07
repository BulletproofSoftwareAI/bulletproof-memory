// tests/recall-eval-exclude.test.ts — recall test set (keeping the
// test from finding itself).
//
// Drives tests/recall-eval/lib/exclude.ts. Every fixture is SYNTHETIC
// (EXAMPLE ids). Never paste real memory or transcript text into this file.

import { describe, it, expect } from "vitest";
import { loadExclusions, filterItems, postDraftingMemoryIds, postDraftingSessionIds } from "./recall-eval/lib/exclude.js";
import type { Item } from "./recall-eval/lib/types.js";

function recall(n: number, rank: number, memory_id: string, extra: Partial<Item> = {}): Item {
  return { n, kind: "recall", rank, text: `EXAMPLE recall text ${n}`, memory_id, ...extra };
}

function session(n: number, kind: "snippet" | "read", rank: number, session_id: string): Item {
  return { n, kind, rank, text: `EXAMPLE session text ${n}`, session_id };
}

const NONE = loadExclusions(null, null);

describe("filterItems", () => {
  it("drops recall items tagged recall-eval or with an excluded memory id, and counts them", () => {
    const items = [
      recall(1, 1, "EXAMPLE-m1"),
      recall(2, 2, "EXAMPLE-m2", { tags: ["decision", "recall-eval"] }),
      recall(3, 3, "EXAMPLE-m3"),
      recall(4, 4, "EXAMPLE-m4", { tags: ["decision"] }),
    ];
    const ex = loadExclusions(JSON.stringify(["EXAMPLE-m3"]), null);
    const { kept, dropped } = filterItems(items, ex);
    expect(kept.map((i) => i.memory_id)).toEqual(["EXAMPLE-m1", "EXAMPLE-m4"]);
    expect(dropped).toEqual({ memory: 2, session: 0 });
  });

  it("drops session items from excluded sessions", () => {
    const items = [
      recall(1, 1, "EXAMPLE-m1"),
      session(2, "snippet", 1, "EXAMPLE-s1"),
      session(3, "snippet", 2, "EXAMPLE-s2"),
      session(4, "read", 1, "EXAMPLE-s1"),
      session(5, "read", 2, "EXAMPLE-s2"),
    ];
    const ex = loadExclusions(null, JSON.stringify(["EXAMPLE-s1"]));
    const { kept, dropped } = filterItems(items, ex);
    expect(kept.map((i) => i.session_id ?? i.memory_id)).toEqual(["EXAMPLE-m1", "EXAMPLE-s2", "EXAMPLE-s2"]);
    expect(dropped).toEqual({ memory: 0, session: 2 });
  });

  it("does not drop a session item because of the recall-eval tag or a memory id", () => {
    const items: Item[] = [{ ...session(1, "snippet", 1, "EXAMPLE-s1"), tags: ["recall-eval"], memory_id: "EXAMPLE-m1" }];
    const { kept, dropped } = filterItems(items, loadExclusions(JSON.stringify(["EXAMPLE-m1"]), null));
    expect(kept.length).toBe(1);
    expect(dropped).toEqual({ memory: 0, session: 0 });
  });

  it("does not drop a session item whose memory_id is excluded; only its session_id drops it", () => {
    const item: Item = { ...session(1, "read", 1, "EXAMPLE-s1"), memory_id: "EXAMPLE-m1" };
    const byMemory = filterItems([item], loadExclusions(JSON.stringify(["EXAMPLE-m1"]), null));
    expect(byMemory.kept.length).toBe(1);
    expect(byMemory.dropped).toEqual({ memory: 0, session: 0 });
    const bySession = filterItems([item], loadExclusions(JSON.stringify(["EXAMPLE-m1"]), JSON.stringify(["EXAMPLE-s1"])));
    expect(bySession.kept.length).toBe(0);
    expect(bySession.dropped).toEqual({ memory: 0, session: 1 });
  });

  it("renumbers n and rank after dropping", () => {
    const items = [
      recall(1, 1, "EXAMPLE-m1"),
      recall(2, 2, "EXAMPLE-m2"),
      recall(3, 3, "EXAMPLE-m3"),
      session(4, "snippet", 1, "EXAMPLE-s1"),
    ];
    const { kept } = filterItems(items, loadExclusions(JSON.stringify(["EXAMPLE-m2"]), null));
    expect(kept.map((i) => i.n)).toEqual([1, 2, 3]);
    expect(kept.filter((i) => i.kind === "recall").map((i) => i.rank)).toEqual([1, 2]);
    expect(kept.filter((i) => i.kind === "snippet").map((i) => i.rank)).toEqual([1]);
    expect(kept.map((i) => i.memory_id ?? i.session_id)).toEqual(["EXAMPLE-m1", "EXAMPLE-m3", "EXAMPLE-s1"]);
  });

  it("does not mutate the input items", () => {
    const items = [recall(1, 1, "EXAMPLE-m1"), recall(2, 2, "EXAMPLE-m2")];
    filterItems(items, loadExclusions(JSON.stringify(["EXAMPLE-m1"]), null));
    expect(items[1]).toMatchObject({ n: 2, rank: 2 });
  });

  it("keeps everything with empty exclusions", () => {
    const items = [recall(1, 1, "EXAMPLE-m1"), session(2, "read", 1, "EXAMPLE-s1")];
    const { kept, dropped } = filterItems(items, NONE);
    expect(kept).toEqual(items);
    expect(dropped).toEqual({ memory: 0, session: 0 });
  });
});

describe("postDraftingMemoryIds", () => {
  it("postDraftingMemoryIds returns only recall items created at or after the timestamp", () => {
    const items = [
      recall(1, 1, "EXAMPLE-before", { created_at: "2026-12-07T09:59:59.999Z" }),
      recall(2, 2, "EXAMPLE-at", { created_at: "2026-12-07T10:00:00.000Z" }),
      recall(3, 3, "EXAMPLE-after", { created_at: "2026-12-07T11:00:00+01:00" }),
      recall(4, 4, "EXAMPLE-later", { created_at: "2026-12-08T00:00:00Z" }),
      { ...session(5, "snippet", 1, "EXAMPLE-s1"), created_at: "2026-12-09T00:00:00Z" },
    ];
    expect(postDraftingMemoryIds(items, "2026-12-07T10:00:00Z")).toEqual([
      "EXAMPLE-at",
      "EXAMPLE-after",
      "EXAMPLE-later",
    ]);
  });

  it("flags recall items whose created_at is missing or unparseable", () => {
    const items = [
      recall(1, 1, "EXAMPLE-before", { created_at: "2026-12-01T00:00:00Z" }),
      recall(2, 2, "EXAMPLE-undated"),
      recall(3, 3, "EXAMPLE-garbled", { created_at: "not a date" }),
      recall(4, 4, "EXAMPLE-blank", { created_at: "" }),
    ];
    expect(postDraftingMemoryIds(items, "2026-12-07T10:00:00Z")).toEqual([
      "EXAMPLE-undated",
      "EXAMPLE-garbled",
      "EXAMPLE-blank",
    ]);
  });
});

describe("postDraftingSessionIds", () => {
  const dated = (n: number, kind: "snippet" | "read", id: string, date?: string): Item =>
    (date === undefined ? session(n, kind, n, id) : { ...session(n, kind, n, id), date });

  it("returns session ids whose hit date is on or after the date part of drafting_started_at, once each", () => {
    const items = [
      recall(1, 1, "EXAMPLE-m1", { created_at: "2026-12-09T00:00:00Z" }),
      dated(2, "snippet", "EXAMPLE-s-before", "2026-12-06"),
      dated(3, "snippet", "EXAMPLE-s-same-day", "2026-12-07"),
      dated(4, "snippet", "EXAMPLE-s-iso", "2026-12-08T01:00:00.000Z"),
      dated(5, "read", "EXAMPLE-s-same-day", "2026-12-07"),
      dated(6, "snippet", "EXAMPLE-s-iso-before", "2026-12-06T23:59:59.999Z"),
    ];
    // Date part of the drafting timestamp as written (2026-12-07), not its UTC instant.
    expect(postDraftingSessionIds(items, "2026-12-07T01:00:00+02:00")).toEqual(["EXAMPLE-s-same-day", "EXAMPLE-s-iso"]);
  });

  it("flags session items whose date is missing or unusable, like undated memories", () => {
    const items = [
      dated(1, "snippet", "EXAMPLE-s-old", "2026-01-01"),
      dated(2, "snippet", "EXAMPLE-s-undated"),
      dated(3, "snippet", "EXAMPLE-s-masked", "[MASKED]"),
      { n: 4, kind: "snippet", rank: 4, text: "EXAMPLE no session id", date: "2026-12-31" } as Item,
    ];
    expect(postDraftingSessionIds(items, "2026-12-07T10:00:00Z")).toEqual(["EXAMPLE-s-undated", "EXAMPLE-s-masked"]);
  });
});

describe("loadExclusions", () => {
  it("loadExclusions(null, null) is empty; a non-array file throws", () => {
    expect(NONE.memoryIds.size).toBe(0);
    expect(NONE.sessionIds.size).toBe(0);
    expect(() => loadExclusions(JSON.stringify({ ids: ["EXAMPLE-m1"] }), null)).toThrow();
    expect(() => loadExclusions(null, JSON.stringify("EXAMPLE-s1"))).toThrow();
    expect(() => loadExclusions(JSON.stringify(["EXAMPLE-m1", 7]), null)).toThrow();
    expect(() => loadExclusions("[ not json", null)).toThrow();
  });

  it("loads both lists", () => {
    const ex = loadExclusions(JSON.stringify(["EXAMPLE-m1", "EXAMPLE-m2"]), JSON.stringify(["EXAMPLE-s1"]));
    expect([...ex.memoryIds]).toEqual(["EXAMPLE-m1", "EXAMPLE-m2"]);
    expect([...ex.sessionIds]).toEqual(["EXAMPLE-s1"]);
  });
});
