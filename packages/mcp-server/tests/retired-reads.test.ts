// A memory a rollback retired must not be returned, compared, copied or deleted by anything but
// its erasure. The shared reads (searchPoints, scrollPoints) give it out, because an erasure and
// the undo need it; so whoever reads memories leaves it out. Every search and scroll of a memory
// collection is listed here, and every read by id in the files of the jobs: with the check that
// follows it, or with the reason why it needs none. A new read fails this test until it is
// listed, and so does an entry whose read or check is gone.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "src");
const READ = /\b(searchPoints|scrollPoints)\(/, BY_ID = /\bgetPoint\(/;
const JOBS = ["advanced-memory.ts", "frontier-capabilities.ts", "memory-enhancements.ts"];
/** A memory collection by name, or one that the caller names. */
const MEMORIES = /^\w+\((COLLECTIONS\.(LONG_TERM|SHORT_TERM|HOT|WARM|COLD)\b|"(claude_memories|short_term_memory|memories_\w+)"|(collection|c|col\.name|fromCollection),)/;
/** Files whose reads all have one purpose. */
const WHOLE_FILES = [
  "erasure.ts", "open-delete.ts", "deletion-note.ts", // an erasure removes a retired memory too, with every copy
  "stored-text.ts", "memory-state.ts", // the conditional writes: they compare the point with what was read and keep its marks
];

interface Entry { file: string; read: string; check?: string; why?: string }
const HANDED = "hands an erasure or a conditional write its read";
const PLACES: Entry[] = [
  // Checked after the read.
  { file: "index.ts", read: "searchPoints(COLLECTIONS.LONG_TERM, embedding, 50,", check: "!isRetired(c.payload)" },
  { file: "index.ts", read: "scrollPoints(COLLECTIONS.LONG_TERM, notRetiredFilter(filterObj), 1000)", check: "!isRetired(m.payload)" },
  { file: "index.ts", read: "searchPoints(collection, embedding, limit, 0.5, notRetiredFilter())", check: "!isRetired(m.payload)" },
  ...["HOT", "WARM", "LONG_TERM", "SHORT_TERM"].map((c) => ({ file: "index.ts", read: `searchPoints(COLLECTIONS.${c}, embedding, fetchLimit, 0.5, combinedFilter)`, check: "!isRetired(r.payload)" })),
  { file: "memory-enhancements.ts", read: "scrollPoints(collection, supersededFilter, limit)", check: "isRetired(payload)" },
  { file: "memory-enhancements.ts", read: "scrollPoints(collection, undefined, remainingLimit)", check: "isRetired(payload)" },
  { file: "memory-enhancements.ts", read: "getPoint(collection, candidateId, true)", check: "isRetired(original.payload)" },
  { file: "frontier-capabilities.ts", read: 'scrollPoints("memories_hot", undefined, 200)', check: "isRetired(payload)" },
  { file: "frontier-capabilities.ts", read: "getPoint(fromCollection, memoryId, true)", check: "isRetired(payload)" },
  { file: "advanced-memory.ts", read: 'getPoint("claude_memories", String(memId))', check: "!isRetired(memPoint.payload)" },
  { file: "advanced-memory.ts", read: 'searchPoints("claude_memories", qEmb, 2, 0.6)', check: "isRetired(rPayload)" },
  { file: "advanced-memory.ts", read: "scrollPoints(collection, { should: scopeConditions },", check: "isRetired(memPayload)" },
  { file: "advanced-memory.ts", read: "searchPoints(collection, existingEmb,", check: "!isRetired(e.payload)" },
  { file: "advanced-memory.ts", read: "searchPoints(collection, embedding,", check: "!isRetired(m.payload)" },
  ...["scrollPoints(collection, filter, 1)", "searchPoints(collection, embedding, limit + excludeIds.length", 'scrollPoints("claude_memories", memFilter, 1)']
    .map((read) => ({ file: "dx-tooling.ts", read, check: "this.deps.mayShow(" })),

  // No check needed.
  { file: "index.ts", read: "searchPoints(col.name, embedding, 5, 0.3)", why: "memory_forget: the search before an erasure, which removes a retired memory too" },
  { file: "index.ts", read: 'scrollPoints(collection, { must: [{ key: "quarantine_status"', why: "the operator's quarantine review" },
  { file: "index.ts", read: 'scrollPoints(c, { should: ["original_id", "original_ids"]', why: "finds a moved memory; mayShow decides what is shown" },
  { file: "index.ts", read: "searchPoints(COLLECTIONS.LONG_TERM, embedding, 3, 0.82", why: "causal links: ids and a hash, no text" },
  { file: "index.ts", read: "searchPoints(COLLECTIONS.LONG_TERM, vec, limit, threshold, filter)", why: "the anchor of a recall: recall's own check drops it" },
  { file: "index.ts", read: "searchPoints(COLLECTIONS.LONG_TERM, embedding, 5, SELF_REINFORCEMENT_SIMILARITY", why: "an id and a score, no text" },
  { file: "index.ts", read: "scrollPoints(c, f", why: HANDED },
  { file: "digital-twin.ts", read: 'scrollPoints("claude_memories", undefined, 50)', why: "known gap: the snapshot of a sandbox, held in the process and not stored, still includes a retired memory" },
  { file: "advanced-memory.ts", read: "scrollPoints(collection, { must: [{ has_id: [id] }] }", why: "one record of a job, asked for by its id; no memory" },
  { file: "frontier-capabilities.ts", read: 'searchPoints("claude_memories", embedding, 3, 0.4', why: "only the number of results" },
  { file: "frontier-capabilities.ts", read: 'scrollPoints("memories_warm", undefined, 100)', why: "only counts a recall on a similar memory" },
  { file: "frontier-capabilities.ts", read: 'searchPoints("claude_memories", emb, 1, 0.85)', why: "only counts a recall on it" },
  ...["memories_hot", "memories_warm", "claude_memories", "memories_cold"].map((c) => ({ file: "frontier-capabilities.ts", read: `scrollPoints("${c}", undefined, 1)`, why: "only the number of points" })),
  { file: "frontier-capabilities.ts", read: 'getPoint("claude_memories", ltId)', why: "only the pin of the copy about to be replaced; the write is conditional" },
  { file: "frontier-capabilities.ts", read: "getPoint(fromCollection, memoryId)", why: "only whether it is still there after the move" },
  { file: "memory-enhancements.ts", read: "getPoint(collection, candidateId))", why: "only whether it is still there after the move" },
  { file: "memory-enhancements.ts", read: 'getPoint("claude_memories", current.id)', why: "the preview is left to the tool, which looks up what may be shown" },
  { file: "memory-enhancements.ts", read: 'getPoint("claude_memories", memoryId)', why: "only the provenance hash of the memory asked for" },
  { file: "advanced-memory.ts", read: "getPoint(collection, memoryId)", why: "sets bookkeeping fields on the memory where it is; its text is not given out" },
  ...["getPoint(c, id", "scrollPoints(c, f, l, o)", "scrollPoints(collection, filter, pageSize, offset)"].map((read) => ({ file: "advanced-memory.ts", read, why: HANDED })),
];

function reads() {
  return (readdirSync(SRC, { recursive: true }) as string[]).map(String).filter((f) => f.endsWith(".ts") && !WHOLE_FILES.includes(f)).sort().flatMap((file) => {
    const lines = readFileSync(join(SRC, file), "utf8").split("\n");
    return lines.flatMap((raw, i) => {
      if (/^\s*(\*|\/\/|\/\*)/.test(raw)) return [];
      const by = READ.exec(raw) ?? (JOBS.includes(file) ? BY_ID.exec(raw) : null);
      if (!by) return [];
      const text = [raw.slice(by.index), ...lines.slice(i + 1, i + 5).map((l) => l.trim())].join(" ").replace(/\(\s+/g, "(");
      return MEMORIES.test(text) ? [{ file, line: i + 1, text, after: lines.slice(i, i + 160).join("\n") }] : [];
    });
  });
}

describe("retired memories and the reads of memories", () => {
  const places = reads();
  const covers = (e: Entry, p: { file: string; text: string }) => e.file === p.file && p.text.startsWith(e.read);

  it("every read is listed, and every entry has its read", () => {
    expect(places.length).toBeGreaterThan(30);
    expect(places.filter((p) => !PLACES.some((e) => covers(e, p))).map((p) => `${p.file}:${p.line} ${p.text.slice(0, 120)}`)).toEqual([]);
    expect(PLACES.filter((e) => !places.some((p) => covers(e, p))).map((e) => `${e.file} ${e.read}`)).toEqual([]);
    expect(PLACES.filter((e) => !e.check === !e.why)).toEqual([]);
  });

  it("the check an entry names follows the read", () => {
    const missing = PLACES.flatMap((e) => (e.check ? places.filter((p) => covers(e, p) && !p.after.includes(e.check!)).map((p) => `${p.file}:${p.line} ${e.check}`) : []));
    expect(missing).toEqual([]);
  });
});
