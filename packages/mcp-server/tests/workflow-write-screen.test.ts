// OWASP ASI06 P1: the compaction workflow never feeds a quarantined memory into a
// summary. Both node copies n8n keeps (published activeVersion.nodes and draft nodes)
// are checked. That the summaries and the principles of the abstraction workflow go
// through the server's write screen before they are stored: workflows-on-server.test.ts.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKFLOWS = join(__dirname, "..", "..", "..", "workflows");
type Json = Record<string, any>;

const COMPACTION = "memory-compaction-workflow.json";

const wf = (file: string): Json => JSON.parse(readFileSync(join(WORKFLOWS, file), "utf8"));
const COPIES = ["published", "draft"] as const;
function nodes(file: string, copy: (typeof COPIES)[number]): Json[] {
  const w = wf(file);
  return copy === "published" ? w.activeVersion.nodes : w.nodes;
}
function node(file: string, copy: (typeof COPIES)[number], name: string): Json {
  const n = nodes(file, copy).find((x) => x.name === name);
  expect(n, `${file} ${copy} ${name}`).toBeTruthy();
  return n!;
}

async function run(code: string, opts: { input?: Json; refs?: Record<string, Json>; env?: Json; http?: (req: Json, body: any) => any } = {}) {
  const $ = (n: string) => {
    if (!opts.refs || !(n in opts.refs)) throw new Error(`no output for node ${n}`);
    return { first: () => ({ json: opts.refs![n] }), all: () => [{ json: opts.refs![n] }] };
  };
  const helpers = {
    httpRequest: async (req: Json) => {
      const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
      if (!opts.http) throw new Error("no HTTP expected");
      return opts.http(req, body);
    },
  };
  const ctx = vm.createContext({
    $input: { first: () => ({ json: opts.input ?? {} }), all: () => [{ json: opts.input ?? {} }] },
    $, $env: opts.env ?? {}, helpers, console, Date, JSON, Math, Promise,
  });
  return vm.runInContext(`(async () => {\n${code}\n})()`, ctx);
}

const mem = (id: string, content: string, extra: Json = {}) => ({
  id, payload: { content, type: "fact", project: "p", created_at: `2026-01-${String(10 + Number(id.slice(-1))).padStart(2, "0")}T00:00:00Z`, ...extra },
});

describe("compaction: quarantined memories are never compacted", () => {
  for (const copy of COPIES) {
    it(`${copy}: a quarantined memory is left out of the clusters (it is neither summarised nor archived)`, async () => {
      const memories = [
        mem("m1", "a"), mem("m2", "b"), mem("m3", "c"), mem("m4", "d", { quarantine_status: "quarantined" }),
        mem("m5", "e"), mem("m6", "f"), mem("m7", "g"), mem("m8", "h"),
        ...Array.from({ length: 52 }, (_, i) => mem(`n${i}`, `later ${i}`, { created_at: "2026-02-01T00:00:00Z" })),
      ];
      const choose = async (points: Json[]) => run(node(COMPACTION, copy, "Identify Clusters").parameters.jsCode, {
        input: await run(node(COMPACTION, copy, "Check Compaction Threshold").parameters.jsCode, { input: { result: { points } } }),
      });
      const clusters = await choose(memories);
      const ids = clusters.flatMap((c: Json) => c.memories.map((m: Json) => m.id));
      expect(ids.length).toBeGreaterThan(0); // not vacuous
      expect(ids).not.toContain("m4");
      // A released memory is compacted like any other.
      const released = memories.map((m) => (m.id === "m4" ? { ...m, payload: { ...m.payload, quarantine_status: "released" } } : m));
      const again = await choose(released);
      expect(again.flatMap((c: Json) => c.memories.map((m: Json) => m.id))).toContain("m4");
    });
  }
});
