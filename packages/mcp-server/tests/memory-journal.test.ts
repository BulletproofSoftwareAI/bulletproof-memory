import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  GENESIS_HASH, canonicalJson, canonicalRecord, computeEntryHash, contentHash, diffAgainstHeads,
  journalEnabled, journalGuardSql, journalSchemaSql, journalTablesSql, sweep, syncJournal, touchesCanonicalField, verifyChain, verifyJournal,
  type JournalEntry, type JournalOrigin, type PendingEvent, type PgJournal, type StoreReader,
} from "../src/memory-journal.js";

// ---------------------------------------------------------------------------
// In-memory fakes with the same append semantics as PgJournal (skip unchanged heads).
// ---------------------------------------------------------------------------
class FakeJournal {
  table = "memory.journal";
  anchorTable = "memory.journal_anchor";
  rows: JournalEntry[] = [];
  anchors: Array<{ seq: number; entry_hash: string }> = [];
  private clock = Date.parse("2026-11-23T10:00:00.000Z");

  async heads(ids?: string[]) {
    const out = new Map<string, string | null>();
    for (const r of this.rows) if (!ids || ids.includes(r.memory_id)) out.set(r.memory_id, r.content_hash);
    return out;
  }
  async append(events: PendingEvent[], origin: JournalOrigin, actor: string) {
    const current = await this.heads();
    let written = 0;
    for (const ev of events) {
      const h = current.has(ev.memory_id) ? current.get(ev.memory_id) : undefined;
      if (ev.op === "put" && h === ev.content_hash) continue;
      if (ev.op === "gone" && (h === undefined || h === null)) continue;
      const seq = this.rows.length + 1;
      const prev_hash = seq === 1 ? GENESIS_HASH : this.rows[seq - 2].entry_hash;
      const base = { seq, ts: new Date(this.clock += 1).toISOString(), memory_id: ev.memory_id, op: ev.op, content_hash: ev.op === "put" ? ev.content_hash : null, origin, actor, prev_hash };
      this.rows.push({ ...base, entry_hash: computeEntryHash(base) });
      current.set(ev.memory_id, base.content_hash);
      written += 1;
    }
    return written;
  }
  async *entries() { for (const r of this.rows) yield { ...r }; }
  async anchorRows() { return this.anchors; }
  async entriesFor(id: string) { return this.rows.filter((r) => r.memory_id === id); }
}

class FakeStore implements StoreReader {
  constructor(public data = new Map<string, Record<string, unknown>>()) {}
  async readCurrent(ids: string[]) {
    return new Map(ids.map((id) => [id, this.data.get(id) ?? null] as const));
  }
  async scanAll() {
    return new Map([...this.data].map(([id, p]) => [id, contentHash(p)] as const));
  }
}

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const C = "00000000-0000-4000-8000-00000000000c";

function setup() {
  const journal = new FakeJournal();
  const store = new FakeStore(new Map([
    [A, { content: "Postgres 16", type: "fact", project: "p", tags: ["db", "infra"], access_count: 3 }],
    [B, { content: "Acme is the vendor", type: "fact", project: "p" }],
  ]));
  const deps = { journal: journal as unknown as PgJournal, reader: store };
  const dir = mkdtempSync(join(tmpdir(), "mj-"));
  return { journal, store, deps, anchorFile: join(dir, "anchors.jsonl") };
}

describe("canonical record and hashes", () => {
  it("sorts keys at every depth and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: undefined, b: [3, { z: 1, y: 2 }] } }))
      .toBe('{"a":{"b":[3,{"y":2,"z":1}],"d":2},"b":1}');
  });

  it("ignores bookkeeping fields and tag order", () => {
    const a = { content: "x", tags: ["b", "a"], access_count: 1, tier: "hot", last_accessed_at: "t1" };
    const b = { content: "x", tags: ["a", "b", "a"], access_count: 9, tier: "warm", last_accessed_at: "t2" };
    expect(contentHash(a)).toBe(contentHash(b));
    expect(canonicalRecord(a)).toEqual({ content: "x", tags: ["a", "b"] });
  });

  it("changes when content or a trust field changes", () => {
    const base = { content: "x", provenance_status: "observed", can_use_as_instruction: false };
    expect(contentHash(base)).not.toBe(contentHash({ ...base, content: "y" }));
    expect(contentHash(base)).not.toBe(contentHash({ ...base, can_use_as_instruction: true }));
    expect(contentHash(base)).not.toBe(contentHash({ ...base, status: "superseded" }));
  });

  it("only canonical keys count as a journaled update", () => {
    expect(touchesCanonicalField({ access_count: 2, last_accessed_at: "t" })).toBe(false);
    expect(touchesCanonicalField({ status: "superseded" })).toBe(true);
  });

  it("refuses an unsafe table name in the schema SQL", () => {
    expect(() => journalSchemaSql("memory.journal; drop table x")).toThrow(/invalid table name/);
    expect(journalSchemaSql("memory.journal_scratch")).toContain("BEFORE UPDATE OR DELETE ON memory.journal_scratch");
    expect(journalTablesSql("memory.journal")).not.toMatch(/TRIGGER|FUNCTION/);
    expect(journalGuardSql("memory.journal")).toMatch(/CREATE OR REPLACE TRIGGER journal_no_truncate/);
  });

  it("is off without Postgres settings or with MEMORY_JOURNAL=off", () => {
    const pg = { CLAUDE_MEMORY_PG_HOST: "h", CLAUDE_MEMORY_PG_USER: "u", CLAUDE_MEMORY_PG_DB: "d", CLAUDE_MEMORY_PG_PASSWORD: "p" };
    expect(journalEnabled({})).toBe(false);
    expect(journalEnabled(pg)).toBe(true);
    expect(journalEnabled({ ...pg, MEMORY_JOURNAL: "off" })).toBe(false);
  });
});

describe("chain", () => {
  async function chain() {
    const { journal, deps } = setup();
    await sweep(deps);
    await syncJournal(deps, [C], "t");
    return journal;
  }

  it("a clean chain verifies", async () => {
    const j = await chain();
    const r = verifyChain(j.rows);
    expect(r.ok).toBe(true);
    expect(r.checked).toBe(2);
    expect(j.rows[0].prev_hash).toBe(GENESIS_HASH);
  });

  it("an edited row is named by seq and memory id", async () => {
    const j = await chain();
    const rows = j.rows.map((r) => ({ ...r }));
    rows[0].content_hash = "f".repeat(64);
    expect(verifyChain(rows).broken).toEqual({ seq: 1, memory_id: rows[0].memory_id, reason: "entry_hash_mismatch" });
  });

  it("a deleted row is a seq gap", async () => {
    const { journal, deps } = setup();
    await sweep(deps);
    const rows = journal.rows.filter((r) => r.seq !== 1);
    expect(verifyChain(rows).broken?.reason).toBe("seq_gap");
  });

  it("a recomputed (forged) row breaks the next link", async () => {
    const { journal, deps } = setup();
    await sweep(deps);
    const rows = journal.rows.map((r) => ({ ...r }));
    rows[0].content_hash = "f".repeat(64);
    rows[0].entry_hash = computeEntryHash(rows[0]);
    expect(verifyChain(rows).broken).toMatchObject({ seq: 2, reason: "prev_hash_mismatch" });
  });

  it("reordered rows fail", async () => {
    const { journal, deps } = setup();
    await sweep(deps);
    expect(verifyChain([journal.rows[1], journal.rows[0]]).ok).toBe(false);
  });
});

describe("sweep, sync and drift", () => {
  it("the first sweep is the baseline and a second sweep writes nothing", async () => {
    const { journal, deps } = setup();
    const first = await sweep(deps);
    expect(first).toMatchObject({ origin: "baseline", written: 2, live: 2 });
    const second = await sweep(deps);
    expect(second).toMatchObject({ origin: "sweep", written: 0 });
    expect(journal.rows.every((r) => r.origin === "baseline")).toBe(true);
  });

  it("a bookkeeping-only change writes nothing", async () => {
    const { journal, store, deps } = setup();
    await sweep(deps);
    store.data.set(A, { ...store.data.get(A)!, access_count: 99 });
    expect(await syncJournal(deps, [A], "t")).toBe(0);
    expect(journal.rows).toHaveLength(2);
  });

  it("inline sync records put and gone", async () => {
    const { journal, store, deps } = setup();
    await sweep(deps);
    store.data.set(A, { ...store.data.get(A)!, content: "Postgres 17" });
    store.data.delete(B);
    expect(await syncJournal(deps, [A, B], "mcp:s1")).toBe(2);
    expect(journal.rows.slice(-2).map((r) => [r.memory_id, r.op, r.origin])).toEqual([[A, "put", "inline"], [B, "gone", "inline"]]);
  });

  it("diff names created, changed and gone ids", () => {
    const heads = new Map<string, string | null>([[A, "h1"], [B, "h2"], [C, null]]);
    const live = new Map([[A, "h1"], [B, "h9"], [C, "h3"], ["d", "h4"]]);
    expect(diffAgainstHeads(heads, live)).toEqual({ created: [C, "d"].sort(), changed: [B], gone: [] });
    expect(diffAgainstHeads(new Map([[A, "h1"]]), new Map()).gone).toEqual([A]);
  });
});

describe("verifyJournal", () => {
  it("exit 0 when clean, 1 for an edit made outside the journal, naming the id", async () => {
    const { store, deps, anchorFile } = setup();
    await sweep(deps);
    expect((await verifyJournal(deps, { anchorFile })).exit_code).toBe(0);
    store.data.set(A, { ...store.data.get(A)!, content: "tampered" });
    const r = await verifyJournal(deps, { anchorFile });
    expect(r.exit_code).toBe(1);
    expect(r.drift.changed).toEqual([A]);
  });

  it("exit 2 when a row was altered", async () => {
    const { journal, deps, anchorFile } = setup();
    await sweep(deps);
    journal.rows[1].actor = "someone-else";
    const r = await verifyJournal(deps, { anchorFile });
    expect(r.exit_code).toBe(2);
    expect(r.chain.broken).toMatchObject({ seq: 2, reason: "entry_hash_mismatch" });
  });

  it("exit 2 when the journal was truncated below a file anchor", async () => {
    const { journal, deps, anchorFile } = setup();
    await sweep(deps);
    writeFileSync(anchorFile, `${JSON.stringify({ table: "memory.journal", seq: 2, entry_hash: journal.rows[1].entry_hash })}\n`);
    journal.rows.pop();
    const r = await verifyJournal(deps, { anchorFile });
    expect(r.exit_code).toBe(2);
    expect(r.anchors.problems[0]).toMatch(/beyond the journal head 1/);
  });

  it("exit 2 when a consistent rewrite no longer matches the anchor", async () => {
    const { journal, deps, anchorFile } = setup();
    await sweep(deps);
    writeFileSync(anchorFile, `${JSON.stringify({ seq: 2, entry_hash: journal.rows[1].entry_hash })}\n`);
    // Rewrite the whole chain consistently with a different hash for row 1.
    const forged = journal.rows.map((r) => ({ ...r }));
    forged[0].content_hash = "e".repeat(64);
    forged[0].entry_hash = computeEntryHash(forged[0]);
    forged[1].prev_hash = forged[0].entry_hash;
    forged[1].entry_hash = computeEntryHash(forged[1]);
    journal.rows = forged;
    const r = await verifyJournal(deps, { anchorFile });
    expect(r.chain.ok).toBe(true);
    expect(r.exit_code).toBe(2);
    expect(r.anchors.problems[0]).toMatch(/does not match/);
  });
});

describe("verify report counts", () => {
  it("counts are full totals even when the id lists are clipped", async () => {
    const { store, deps, anchorFile } = setup();
    await sweep(deps);
    for (let i = 0; i < 5; i++) store.data.set(`00000000-0000-4000-8000-0000000001${String(i).padStart(2, "0")}`, { content: `n${i}` });
    const r = await verifyJournal(deps, { anchorFile, maxListed: 2 });
    expect(r.drift.created).toHaveLength(2);
    expect(r.drift.counts.created).toBe(5);
  });
});
