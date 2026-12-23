// What a delete leaves out of a memory's text because the program wrote it (src/program-text.ts), checked three ways:
// 1. the lists are the ones on record, which the dashboard is checked against too (fixtures/program-values.json);
// 2. against the rule of 3.0.2, written out here: for memories with anything in any field, the only values that no
//    longer count are the ones on that record, so nothing that somebody wrote is left out, whatever it looks like;
// 3. no tool lets a caller put a text into a field that counts as the program's.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isErasedTextMetaKey, MAIN_TEXT_FIELDS, payloadText } from "../src/erasure.js";
import { ID_FIELDS, PROGRAM_FIELDS, PROGRAM_TEXTS, TIME_FIELDS } from "../src/program-text.js";
import { createQdrantStub, MEMORY_COLLECTIONS, OLLAMA_URL, QDRANT_URL, type Json, type QdrantStub } from "./helpers/qdrant-erasure-stub.js";

const RECORD = JSON.parse(readFileSync(new URL("./fixtures/program-values.json", import.meta.url), "utf8")) as { program_fields: string[]; id_fields: string[]; time_fields: string[]; program_texts: Record<string, string[]> };

it("the lists are the ones on record", () => {
  expect({ program_fields: [...PROGRAM_FIELDS].sort(), id_fields: [...ID_FIELDS].sort(), time_fields: [...TIME_FIELDS].sort(), program_texts: Object.fromEntries(Object.entries(PROGRAM_TEXTS).map(([k, v]) => [k, [...v].sort()])) })
    .toEqual({ program_fields: RECORD.program_fields, id_fields: RECORD.id_fields, time_fields: RECORD.time_fields, program_texts: RECORD.program_texts });
});

describe("against the rule of 3.0.2", () => {
  let seed = 20261222;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  const pick = <T>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)];
  const hex = (n: number) => Array.from({ length: n }, () => "0123456789abcdef"[Math.floor(rnd() * 16)]).join("");
  const word = () => Array.from({ length: 4 }, () => pick([..."bdfgklmnprstvz"]) + pick([..."aeiou"])).join("");
  const PHRASES = [...Object.values(RECORD.program_texts).flat(), "12 recalls in 30h", "Consolidated, age 8 days", "4929123456781234 recalls in 0926h", "Consolidated, age 007 days", "soft_deleted", "user_confirmed", "governance-bridge", "[SUMMARIZED from 2 memories]", "injection.override"];
  /** Everything a secret or a remark can look like. */
  const FORMS: Array<() => string> = [
    () => `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`, () => `2026-0${1 + Math.floor(rnd() * 9)}-1${Math.floor(rnd() * 9)}T0${Math.floor(rnd() * 9)}:15:00${pick(["Z", ".000Z", "+00:00", ".123456+00:00", ""])}`,
    () => "2026-12-24", () => hex(64), () => `sha256:${hex(64)}`, () => hex(32), () => `${word()} ${word()} ${word()}`, () => String(Math.floor(rnd() * 1e12)), () => pick(PHRASES), () => `${pick(PHRASES)} ${word()}`, () => `${word()}: ${pick(PHRASES)}`,
  ];
  const NAMES = [...RECORD.program_fields, ...RECORD.id_fields, ...RECORD.time_fields.map((p) => p.split(".")[0]), ...Object.keys(RECORD.program_texts).map((p) => p.split(".")[0]),
    "content", "notes", "source", "tags", "domain", "verification_test", "steps", "release_note", "released_by", "retired_by", "restored_by", "date", "created_by", "anything", "sha256", "last_verified", "guard_note"];
  const value = (depth: number): unknown => {
    const r = rnd();
    if (depth < 3 && r < 0.15) return [value(depth + 1), value(depth + 1)];
    if (depth < 3 && r < 0.3) return Object.fromEntries([pick(NAMES), pick(NAMES)].map((k) => [k, value(depth + 1)]));
    return pick(FORMS)();
  };
  /** payloadText of 3.0.2: every string, at any depth, except under a metadata key. With the path of each. */
  const strings302 = (v: unknown, path = "", out: Array<[string, string]> = []): Array<[string, string]> => {
    if (typeof v === "string") out.push([path, v]);
    else if (Array.isArray(v)) for (const e of v) strings302(e, path, out);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (!isErasedTextMetaKey(k)) strings302(x, path ? `${path}.${k}` : k, out);
    return out;
  };
  const IS_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, IS_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)?$/;
  /** The only reasons on record for a value not to count. */
  const onRecord = (path: string, v: string): boolean =>
    RECORD.program_fields.some((f) => path === f || path.startsWith(`${f}.`)) || (RECORD.id_fields.includes(path) && IS_ID.test(v)) || (RECORD.time_fields.includes(path) && IS_TIME.test(v))
    || (RECORD.program_texts[path] ?? []).includes(v.replace(/(?<!\d)(?:0|[1-9]\d{0,5})(?!\d)/g, "0")); // a number of the program has up to six digits

  it("nothing else that 3.0.2 counted is left out, and nothing more counts than then", () => {
    let dropped = 0, kept = 0;
    for (let run = 0; run < 4000; run++) {
      const payload = Object.fromEntries(Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => [pick(NAMES), value(0)])) as Json;
      const main = MAIN_TEXT_FIELDS.find((f) => typeof payload[f] === "string");
      const before = strings302(Object.fromEntries(Object.entries(payload).filter(([k]) => k !== main)));
      const now = payloadText("x", payload), counts = before.filter(([path, v]) => !onRecord(path, v)).map(([, v]) => v);
      expect([now.content, now.head], JSON.stringify(payload)).toEqual([main ? payload[main] : undefined, undefined]); // no mark of a summary: the main text counts whole
      expect([...(now.texts ?? [])].sort(), JSON.stringify(payload)).toEqual(counts.sort());
      dropped += before.length - counts.length; kept += counts.length;
    }
    expect([dropped > 300, kept > 3000], `${dropped} ${kept}`).toEqual([true, true]); // the test has seen both kinds
  });
});

describe("the fields of the program", () => {
  let q: QdrantStub;
  beforeEach(() => {
    for (const k of ["USER", "DB", "PASSWORD", "HOST", "PORT"]) vi.stubEnv(`CLAUDE_MEMORY_PG_${k}`, undefined);
    for (const [k, v] of Object.entries({ QDRANT_URL, OLLAMA_URL, RERANK_ENABLED: "false", CLAUDE_PROJECT: "p" })) vi.stubEnv(k, v);
    vi.spyOn(console, "error").mockImplementation(() => {});
    q = createQdrantStub();
    q.install();
  });
  afterEach(() => { q.restore(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it("get no text from the arguments of any tool", async () => {
    const MARK = "zqmark", ids = [1, 2, 3].map((n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);
    const seedStore = () => { for (const c of MEMORY_COLLECTIONS) for (const x of ids) q.col(c).set(x, { content: `a memory to work on, number ${x.slice(-1)}`, type: "fact", project: "p", created_at: "2026-01-01T00:00:00.000Z", tags: ["one"] }); };
    vi.resetModules();
    const index: any = await import("../src/index.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js"), { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const [a, b] = InMemoryTransport.createLinkedPair();
    await index._connectServerForTests(b);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(a);
    const { tools } = await client.listTools();
    let n = 0;
    /** An argument of this shape with the mark in every text; `variant` picks among the allowed words, and an id where one is asked for. */
    const fill = (schema: Json | undefined, name: string, variant: number): unknown => {
      if (!schema || typeof schema !== "object") return `${MARK}${n++} free text`;
      const s = schema.anyOf?.[variant % schema.anyOf.length] ?? schema.oneOf?.[0] ?? schema;
      if (s.enum) return s.enum[variant % s.enum.length];
      if (s.const !== undefined) return s.const;
      const type = Array.isArray(s.type) ? s.type.find((t: string) => t !== "null") : s.type;
      if (type === "string") return /(^|_)ids?$/.test(name) || s.format === "uuid" || s.pattern ? ids[variant % ids.length] : s.format === "date-time" ? "2026-01-01T00:00:00.000Z" : `${MARK}${n++} free text`;
      if (type === "number" || type === "integer") return s.minimum ?? 1;
      if (type === "boolean") return variant % 2 === 0;
      if (type === "array") return [fill(s.items, name, variant)];
      if (type === "object" || s.properties) return Object.fromEntries(Object.entries(s.properties ?? { [`${MARK}key`]: {} }).map(([k, x]) => [k, fill(x as Json, k, variant)]));
      return `${MARK}${n++} free text`;
    };
    let landed = 0;
    const found: string[] = [];
    for (const tool of tools) for (let variant = 0; variant < 6; variant++) {
      for (const m of Object.values(q.store)) m.clear();
      seedStore();
      await client.callTool({ name: tool.name, arguments: fill(tool.inputSchema as Json, "", variant) as Json }).catch(() => null);
      for (const [c, points] of Object.entries(q.store)) for (const [x, p] of points) {
        if (c === "audit_log") continue;
        if (JSON.stringify(p).includes(MARK)) landed++;
        for (const f of PROGRAM_FIELDS) if (JSON.stringify(p[f] ?? null).includes(MARK)) found.push(`${tool.name}: ${c}/${x}.${f}`);
        if (Object.keys(p).some((k) => k.includes(MARK))) found.push(`${tool.name}: ${c}/${x} has a field named by the caller`);
      }
    }
    await client.close();
    expect(found).toEqual([]);
    expect([tools.length > 30, landed > 20], `${tools.length} tools, ${landed} points with the mark`).toEqual([true, true]); // the calls did store what they were given
  }, 300_000);
});
