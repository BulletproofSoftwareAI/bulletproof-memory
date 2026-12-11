// contracts/mcp-tools-v<N>.json is the memory MCP surface consumers pin: the server name,
// every tool name and a hash of each tool's input schema. It is generated from the live
// registry by scripts/mcp-tools-manifest.ts; CI also runs `npm run contract:check`.
//
// This file proves three things:
//   1. the committed manifest is exactly what the registry generates (byte for byte);
//   2. the hash ignores what is not contract (key order, "required" order, the $schema
//      dialect) and changes with what is;
//   3. the version rule (contracts/README.md) holds: removals and renames are MAJOR,
//      additions MINOR, schema changes at least MINOR, and each violation is reported.
//
// Hermetic: collectRegistry() points Qdrant/Ollama at dead loopback ports behind a fetch stub.
import { beforeAll, describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CONTRACTS_DIR,
  buildManifest,
  checkFileVersion,
  checkFrozenFiles,
  checkVersionRule,
  collectRegistry,
  diffSurface,
  latestManifestFile,
  parseManifest,
  planWrite,
  renderManifest,
  requiredLevel,
  schemaHash,
  type Manifest,
  type Registry,
} from "../scripts/mcp-tools-manifest.js";

let registry: Registry;
let envAfter: { maxChars?: string; marker?: string } = {};

beforeAll(async () => {
  // A setting that reaches a schema (memory_store.content's max length). The manifest is the
  // default surface, so collectRegistry must ignore it, and must put the environment back.
  process.env.BPM_MAX_MEMORY_CHARS = "5000";
  process.env.MCP_TOOLS_MANIFEST_TEST_MARKER = "kept";
  try {
    registry = await collectRegistry();
    envAfter = { maxChars: process.env.BPM_MAX_MEMORY_CHARS, marker: process.env.MCP_TOOLS_MANIFEST_TEST_MARKER };
  } finally {
    delete process.env.BPM_MAX_MEMORY_CHARS;
    delete process.env.MCP_TOOLS_MANIFEST_TEST_MARKER;
  }
}, 60_000);

function reg(server: string, tools: Array<[string, unknown]>): Registry {
  return { server, tools: tools.map(([name, inputSchema]) => ({ name, inputSchema })) };
}
const S1 = { type: "object", properties: { query: { type: "string" } }, required: ["query"] };
const S2 = { type: "object", properties: { query: { type: "string" }, limit: { type: "number" } }, required: ["query"] };
const base = (version = "1.0.0"): Manifest => buildManifest(reg("bulletproof-memory", [["memory_recall", S1], ["memory_store", S1]]), version);

describe("the committed manifest", () => {
  it("is exactly what the registry generates", () => {
    const latest = latestManifestFile(readdirSync(CONTRACTS_DIR));
    expect(latest).not.toBeNull();
    const text = readFileSync(join(CONTRACTS_DIR, latest!.file), "utf8");
    const committed = parseManifest(text, latest!.file);
    expect(checkFileVersion(latest!.file, committed)).toEqual([]);
    const expected = buildManifest(registry, committed.version);
    expect(diffSurface(committed, expected)).toEqual({ added: [], removed: [], changed: [], serverRenamed: null });
    expect(text).toBe(renderManifest(expected));
  });

  it("is the default surface: a caller's setting does not reach it, and the environment is restored", () => {
    const store = registry.tools.find((t) => t.name === "memory_store")!.inputSchema as {
      properties: { content: { maxLength?: number } };
    };
    expect(store.properties.content.maxLength).toBe(20000);
    expect(envAfter).toEqual({ maxChars: "5000", marker: "kept" });
  });

  it("names the server and lists the tools consumers grant", () => {
    expect(registry.server).toBe("bulletproof-memory");
    const names = registry.tools.map((t) => t.name);
    expect(names.length).toBe(79); // same count tests/mcp-tools-doc-parity.test.ts pins
    for (const n of ["memory_recall", "memory_store", "memory_forget", "rag_search", "procedure", "trajectory"]) {
      expect(names).toContain(n);
    }
  });

  it("negative control: a registry missing a tool does not match", () => {
    const latest = latestManifestFile(readdirSync(CONTRACTS_DIR))!;
    const committed = parseManifest(readFileSync(join(CONTRACTS_DIR, latest.file), "utf8"), latest.file);
    const shrunk = { ...registry, tools: registry.tools.filter((t) => t.name !== "memory_recall") };
    const d = diffSurface(committed, buildManifest(shrunk, committed.version));
    expect(d.removed).toEqual(["memory_recall"]);
    expect(requiredLevel(d)).toBe("major");
  });
});

describe("schema hash", () => {
  it("ignores key order, required order and the $schema dialect", () => {
    const a = { type: "object", properties: { b: { type: "string" }, a: { type: "number" } }, required: ["b", "a"], additionalProperties: false };
    const b = { $schema: "http://json-schema.org/draft-07/schema#", additionalProperties: false, required: ["a", "b"], properties: { a: { type: "number" }, b: { type: "string" } }, type: "object" };
    expect(schemaHash(a)).toBe(schemaHash(b));
  });

  it("changes when an argument, a type, an enum or optionality changes", () => {
    const h = schemaHash(S1);
    expect(schemaHash(S2)).not.toBe(h);
    expect(schemaHash({ ...S1, properties: { query: { type: "number" } } })).not.toBe(h);
    expect(schemaHash({ ...S1, required: [] })).not.toBe(h);
    expect(schemaHash({ ...S1, properties: { query: { type: "string", enum: ["a"] } } })).not.toBe(h);
    expect(schemaHash({ ...S1, properties: { query: { type: "string", enum: ["a", "b"] } } }))
      .not.toBe(schemaHash({ ...S1, properties: { query: { type: "string", enum: ["a"] } } }));
  });

  it("rejects a registry with a duplicate tool name", () => {
    expect(() => buildManifest(reg("s", [["x", S1], ["x", S2]]), "1.0.0")).toThrow(/duplicate tool names/);
  });
});

describe("version rule", () => {
  it("an added tool needs exactly a minor bump", () => {
    const added = buildManifest(reg("bulletproof-memory", [["memory_recall", S1], ["memory_store", S1], ["memory_new", S1]]), "1.1.0");
    expect(checkVersionRule(base(), added)).toEqual([]);
    expect(checkVersionRule(base(), { ...added, version: "1.0.0" }).join()).toMatch(/needs a MINOR bump to at least 1\.1\.0/);
    // contract:write run after each of two additions on one branch: still a minor release.
    expect(checkVersionRule(base(), { ...added, version: "1.2.0" })).toEqual([]);
  });

  it("a removed or renamed tool needs a major bump", () => {
    const renamed = buildManifest(reg("bulletproof-memory", [["memory_recall", S1], ["memory_save", S1]]), "1.1.0");
    expect(diffSurface(base(), renamed)).toMatchObject({ added: ["memory_save"], removed: ["memory_store"] });
    expect(checkVersionRule(base(), renamed).join()).toMatch(/needs a MAJOR bump \(a new contracts\/mcp-tools-v2\.json at 2\.0\.0\)/);
    expect(checkVersionRule(base(), { ...renamed, version: "2.0.0" })).toEqual([]);
    expect(checkVersionRule(base(), { ...renamed, version: "3.0.0" }).join()).toMatch(/must be 2\.0\.0/);
  });

  it("a renamed server needs a major bump", () => {
    const moved = buildManifest(reg("memory-server", [["memory_recall", S1], ["memory_store", S1]]), "1.1.0");
    expect(requiredLevel(diffSurface(base(), moved))).toBe("major");
    expect(checkVersionRule(base(), moved).join()).toMatch(/server renamed: bulletproof-memory -> memory-server/);
  });

  it("a changed schema needs at least a minor bump; major is allowed", () => {
    const changed = buildManifest(reg("bulletproof-memory", [["memory_recall", S2], ["memory_store", S1]]), "1.0.0");
    expect(checkVersionRule(base(), changed).join()).toMatch(/input schema changed: memory_recall: needs a MINOR bump/);
    expect(checkVersionRule(base(), { ...changed, version: "1.1.0" })).toEqual([]);
    expect(checkVersionRule(base(), { ...changed, version: "2.0.0" })).toEqual([]);
  });

  it("no surface change means no version change, and versions never go backwards", () => {
    expect(checkVersionRule(base("1.3.0"), base("1.3.0"))).toEqual([]);
    expect(checkVersionRule(base("1.3.0"), base("1.4.0")).join()).toMatch(/with no change to the surface/);
    expect(checkVersionRule(base("1.3.0"), base("2.0.0")).join()).toMatch(/major bump .* with no change to the surface/);
    expect(checkVersionRule(base("1.3.0"), base("1.2.0")).join()).toMatch(/went backwards/);
  });

  it("older manifest files are frozen, and one change adds at most one major", () => {
    const m = (pairs: Array<[string, string]>) => new Map(pairs);
    // A minor change edits the newest file in place.
    expect(checkFrozenFiles(m([["mcp-tools-v1.json", "a"]]), m([["mcp-tools-v1.json", "b"]]))).toEqual([]);
    // A major bump adds v2 and leaves v1 byte-identical.
    expect(checkFrozenFiles(m([["mcp-tools-v1.json", "a"]]), m([["mcp-tools-v1.json", "a"], ["mcp-tools-v2.json", "c"]]))).toEqual([]);
    expect(checkFrozenFiles(m([["mcp-tools-v1.json", "a"]]), m([["mcp-tools-v1.json", "b"], ["mcp-tools-v2.json", "c"]])).join())
      .toMatch(/mcp-tools-v1\.json changed; only the newest/);
    expect(checkFrozenFiles(m([["mcp-tools-v1.json", "a"], ["mcp-tools-v2.json", "c"]]), m([["mcp-tools-v2.json", "c"]])).join())
      .toMatch(/mcp-tools-v1\.json was deleted/);
    expect(checkFrozenFiles(m([["mcp-tools-v1.json", "a"]]), m([["mcp-tools-v1.json", "a"], ["mcp-tools-v2.json", "c"], ["mcp-tools-v3.json", "d"]])).join())
      .toMatch(/mcp-tools-v2\.json is new but not the newest file/);
  });

  it("the file name carries the major version", () => {
    expect(checkFileVersion("mcp-tools-v1.json", base("1.4.0"))).toEqual([]);
    expect(checkFileVersion("mcp-tools-v1.json", base("2.0.0")).join()).toMatch(/major must be 1/);
    expect(latestManifestFile(["README.md", "mcp-tools-v1.json", "mcp-tools-v10.json", "mcp-tools-v2.json"])).toEqual({ file: "mcp-tools-v10.json", major: 10 });
    expect(() => parseManifest(JSON.stringify({ ...base(), version: "1.0.1" }), "x")).toThrow(/not <major>\.<minor>\.0/);
  });
});

describe("--write plans", () => {
  const committed = () => ({ file: "mcp-tools-v1.json", manifest: base("1.2.0") });

  it("the first manifest is v1 at 1.0.0", () => {
    const p = planWrite(null, reg("bulletproof-memory", [["memory_recall", S1]]), null);
    expect([p.file, p.manifest.version]).toEqual(["mcp-tools-v1.json", "1.0.0"]);
  });

  it("an unchanged registry keeps the version", () => {
    const p = planWrite(committed(), reg("bulletproof-memory", [["memory_store", S1], ["memory_recall", S1]]), null);
    expect([p.file, p.manifest.version, p.level]).toEqual(["mcp-tools-v1.json", "1.2.0", "none"]);
    expect(() => planWrite(committed(), reg("bulletproof-memory", [["memory_store", S1], ["memory_recall", S1]]), "minor")).toThrow(/nothing to bump/);
  });

  it("an addition bumps the minor version in the same file", () => {
    const p = planWrite(committed(), reg("bulletproof-memory", [["memory_recall", S1], ["memory_store", S1], ["memory_new", S1]]), null);
    expect([p.file, p.manifest.version]).toEqual(["mcp-tools-v1.json", "1.3.0"]);
  });

  it("a removal refuses anything but --bump major, which starts v2", () => {
    const r = reg("bulletproof-memory", [["memory_recall", S1]]);
    expect(() => planWrite(committed(), r, null)).toThrow(/rerun with --bump major/);
    expect(() => planWrite(committed(), r, "minor")).toThrow(/rerun with --bump major/);
    const p = planWrite(committed(), r, "major");
    expect([p.file, p.manifest.version]).toEqual(["mcp-tools-v2.json", "2.0.0"]);
  });

  it("a schema change makes the author choose", () => {
    const r = reg("bulletproof-memory", [["memory_recall", S2], ["memory_store", S1]]);
    expect(() => planWrite(committed(), r, null)).toThrow(/choose --bump minor .* or --bump major/);
    expect(planWrite(committed(), r, "minor").manifest.version).toBe("1.3.0");
    expect(planWrite(committed(), r, "major").file).toBe("mcp-tools-v2.json");
  });
});
