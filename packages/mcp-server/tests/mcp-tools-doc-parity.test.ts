// docs/MCP-TOOLS.md must match what the server advertises.
//
// With strict tool input a client built from a wrong signature gets
// "Unrecognized key"; 13 documented signatures were wrong and one documented tool
// (memory_recall_trace_cleanup) did not exist. For every `### <tool>` section this
// compares the argument keys (and which are optional) in its `<tool>(args: {...})`
// blocks with the inputSchema from tools/list.
//
// Hermetic: Qdrant/Ollama go through a fetch stub on dead loopback ports.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DOC = readFileSync(join(__dirname, "..", "docs", "MCP-TOOLS.md"), "utf8");
const ENV_KEYS = ["QDRANT_URL", "OLLAMA_URL", "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD"] as const;

type Schema = { properties?: Record<string, unknown>; required?: string[] };
const realFetch = globalThis.fetch;
const saved: Record<string, string | undefined> = {};
let tools: Array<{ name: string; inputSchema: Schema }> = [];
let close: (() => Promise<void>) | null = null;

beforeAll(async () => {
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.QDRANT_URL = "http://127.0.0.1:59989";
  process.env.OLLAMA_URL = "http://127.0.0.1:59987";
  globalThis.fetch = (async () => new Response(JSON.stringify({ result: [] }), { status: 200 })) as typeof fetch;
  vi.resetModules();
  const idx = await import("../src/index.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [c, s] = InMemoryTransport.createLinkedPair();
  await idx._connectServerForTests(s);
  const client = new Client({ name: "doc-parity", version: "0.0.0" });
  await client.connect(c);
  tools = (await client.listTools()).tools as typeof tools;
  close = () => client.close();
}, 60_000);

afterAll(async () => {
  await close?.();
  globalThis.fetch = realFetch;
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

/** `### name` sections whose heading starts with a snake_case identifier. */
function sections(): Map<string, string> {
  const out = new Map<string, string>();
  const parts = DOC.split(/^### /m).slice(1);
  for (const part of parts) {
    const m = part.match(/^([a-z][a-z0-9_]*)\b/);
    if (m && m[1].includes("_")) out.set(m[1], part);
  }
  return out;
}

/** Top-level argument keys of every `name(args: { ... })` block in a section. */
function documentedArgs(name: string, body: string): Map<string, boolean> {
  const keys = new Map<string, boolean>(); // key -> optional
  const re = new RegExp("```typescript\\n" + name + "\\(args: \\{\\n([\\s\\S]*?)\\n\\}\\)", "g");
  for (const m of body.matchAll(re)) {
    for (const line of m[1].split("\n")) {
      const k = line.match(/^ {2}([a-z_][a-z0-9_]*)(\?)?:/);
      if (k) keys.set(k[1], Boolean(k[2]));
    }
  }
  return keys;
}

describe("MCP-TOOLS.md matches tools/list", () => {
  it("documents only tools the server registers", () => {
    const names = new Set(tools.map((t) => t.name));
    expect(tools.length).toBe(79);
    const phantom = [...sections().keys()].filter((n) => !names.has(n));
    expect(phantom).toEqual([]);
  });

  it("every documented signature has exactly the advertised keys and optionality", () => {
    const byName = new Map(tools.map((t) => [t.name, t.inputSchema]));
    const diffs: string[] = [];
    let checked = 0;
    for (const [name, body] of sections()) {
      const schema = byName.get(name);
      if (!schema) continue;
      const doc = documentedArgs(name, body);
      if (doc.size === 0) { diffs.push(`${name}: no "${name}(args: {" block`); continue; }
      checked++;
      const props = Object.keys(schema.properties ?? {});
      const required = new Set(schema.required ?? []);
      const missing = props.filter((k) => !doc.has(k));
      const extra = [...doc.keys()].filter((k) => !props.includes(k));
      const optionality = props.filter((k) => doc.has(k) && doc.get(k) === required.has(k));
      if (missing.length) diffs.push(`${name}: undocumented ${missing.join(",")}`);
      if (extra.length) diffs.push(`${name}: not in schema ${extra.join(",")}`);
      if (optionality.length) diffs.push(`${name}: wrong optional marker on ${optionality.join(",")}`);
    }
    expect(diffs).toEqual([]);
    expect(checked).toBeGreaterThanOrEqual(16);
  });
});
