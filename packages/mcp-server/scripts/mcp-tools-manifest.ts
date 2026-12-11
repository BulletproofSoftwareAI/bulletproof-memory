#!/usr/bin/env node
// scripts/mcp-tools-manifest.ts — the memory MCP surface contract (contracts/mcp-tools-v<N>.json).
//
// Consumers (agent tool grants, hooks, plugins) hard-code tool names as
// mcp__<server>__<tool>. This script builds the manifest those consumers pin and test
// against from the server's REAL tool registry: it imports src/index.ts, connects an MCP
// client over an in-memory transport and reads tools/list. Nothing is listed by hand.
//
//   npm run contract:write                     regenerate; bump the version as the rule says
//   npm run contract:write -- --bump major     a removal, rename or breaking schema change
//   npm run contract:write -- --base-ref origin/main   plan the bump from the base branch, so a
//                                              branch with several changes gets exactly one bump
//   npm run contract:check                     exit 1 when the registry and the manifest differ
//   npm run contract:check -- --base-ref HEAD^1  also enforce the version rule against a base commit
//
// The versioning rule (contracts/README.md):
//   - removing or renaming a tool, or renaming the server   -> MAJOR: a new file mcp-tools-v<N+1>.json
//   - adding a tool                                          -> MINOR: same file, version N.(m+1).0
//   - changing an existing tool's input schema               -> MINOR or MAJOR, chosen with --bump:
//       MAJOR when an old call can now be rejected (an argument removed or renamed, a new required
//       argument, a narrower type or enum); MINOR otherwise (a new optional argument, a description).
//
// Hermetic: every environment variable except the process basics is cleared, so the manifest
// is the default configuration's surface whatever the caller's settings. Qdrant and Ollama
// point at dead loopback ports behind a fetch stub, so no backend is needed and nothing is dialed.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PACKAGE_DIR = join(__dirname, "..");
export const REPO_ROOT = join(PACKAGE_DIR, "..", "..");
export const CONTRACTS_DIR = join(REPO_ROOT, "contracts");
export const CONTRACT_ID = "bulletproof-memory/mcp-tools";
export const GENERATOR = "packages/mcp-server/scripts/mcp-tools-manifest.ts";
export const HASH_RULE =
  "sha256 of the tool's tools/list inputSchema as canonical JSON: object keys sorted, no whitespace, " +
  "the top-level $schema key dropped, and every \"required\" array sorted";
const FILE_RE = /^mcp-tools-v([1-9][0-9]*)\.json$/;
const VERSION_RE = /^([1-9][0-9]*)\.(0|[1-9][0-9]*)\.0$/;

export interface ManifestTool { name: string; input_schema_sha256: string }
export interface Manifest {
  contract: string;
  version: string;
  server: string;
  generated_by: string;
  input_schema_hash: string;
  tools: ManifestTool[];
}
export interface RegistryTool { name: string; inputSchema: unknown }
export interface Registry { server: string; tools: RegistryTool[] }
export type Level = "none" | "minor" | "major";
export interface SurfaceDiff {
  added: string[];
  removed: string[];
  changed: string[];
  serverRenamed: { from: string; to: string } | null;
}

// ---------------------------------------------------------------------------------------------
// Canonical hashing

function canonicalValue(value: unknown, key?: string): unknown {
  if (Array.isArray(value)) {
    const items = value.map((v) => canonicalValue(v));
    // JSON Schema treats "required" as a set: a reordered zod shape is not a contract change.
    if (key === "required" && items.every((v) => typeof v === "string")) return [...(items as string[])].sort();
    return items;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonicalValue((value as Record<string, unknown>)[k], k);
    }
    return out;
  }
  return value;
}

/** Canonical JSON of an input schema, as hashed. */
export function canonicalSchemaJson(schema: unknown): string {
  let s = schema;
  if (s && typeof s === "object" && !Array.isArray(s) && "$schema" in (s as object)) {
    const { $schema: _dialect, ...rest } = s as Record<string, unknown>;
    s = rest;
  }
  return JSON.stringify(canonicalValue(s ?? {}));
}

export function schemaHash(schema: unknown): string {
  return createHash("sha256").update(canonicalSchemaJson(schema), "utf8").digest("hex");
}

// ---------------------------------------------------------------------------------------------
// The registry

// The contract is the surface a default install advertises. Settings can reach a schema
// (BPM_MAX_MEMORY_CHARS is the max length of memory_store.content), so the server is imported
// with every variable cleared except these process basics, plus two dead backend URLs.
const KEPT_ENV = new Set(["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "NODE_ENV", "SystemRoot", "USERPROFILE"]);
const HERMETIC_ENV: Record<string, string> = {
  QDRANT_URL: "http://127.0.0.1:59989",
  OLLAMA_URL: "http://127.0.0.1:59987",
};

/**
 * The server name and every tool the server registers, read through a real MCP client
 * (tools/list) with the default configuration. Call it in a process (or vitest file) that
 * has not imported src/index.ts yet: settings are read once, at the module's first import.
 * Restores the environment and fetch afterwards.
 */
export async function collectRegistry(): Promise<Registry> {
  const savedEnv = { ...process.env };
  for (const k of Object.keys(process.env)) if (!KEPT_ENV.has(k)) delete process.env[k];
  Object.assign(process.env, HERMETIC_ENV);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ result: [] }), { status: 200 })) as typeof fetch;
  try {
    const idx = await import("../src/index.js");
    const { SERVER_NAME } = await import("../src/server-info.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await idx._connectServerForTests(serverSide);
    const client = new Client({ name: "mcp-tools-manifest", version: "0.0.0" });
    await client.connect(clientSide);
    try {
      const advertised = client.getServerVersion()?.name;
      if (advertised !== SERVER_NAME) {
        throw new Error(`serverInfo.name is ${JSON.stringify(advertised)}, expected ${JSON.stringify(SERVER_NAME)}`);
      }
      const tools: RegistryTool[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : {});
        for (const t of page.tools) tools.push({ name: t.name, inputSchema: t.inputSchema });
        cursor = page.nextCursor;
      } while (cursor);
      return { server: advertised, tools };
    } finally {
      await client.close();
    }
  } finally {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }
}

// ---------------------------------------------------------------------------------------------
// Building, rendering and comparing manifests

export function buildManifest(registry: Registry, version: string): Manifest {
  const names = registry.tools.map((t) => t.name);
  const dupes = names.filter((n, i) => names.indexOf(n) !== i);
  if (dupes.length) throw new Error(`duplicate tool names in the registry: ${[...new Set(dupes)].join(", ")}`);
  return {
    contract: CONTRACT_ID,
    version,
    server: registry.server,
    generated_by: GENERATOR,
    input_schema_hash: HASH_RULE,
    tools: registry.tools
      .map((t) => ({ name: t.name, input_schema_sha256: schemaHash(t.inputSchema) }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
  };
}

export function renderManifest(m: Manifest): string {
  return JSON.stringify(m, null, 2) + "\n";
}

export function parseVersion(v: string): { major: number; minor: number } {
  const m = VERSION_RE.exec(v);
  if (!m) throw new Error(`version ${JSON.stringify(v)} is not <major>.<minor>.0`);
  return { major: Number(m[1]), minor: Number(m[2]) };
}

export function parseManifest(text: string, origin: string): Manifest {
  let m: Manifest;
  try {
    m = JSON.parse(text);
  } catch (err) {
    throw new Error(`${origin}: not JSON (${(err as Error).message})`);
  }
  if (!m || typeof m !== "object" || m.contract !== CONTRACT_ID) throw new Error(`${origin}: contract is not ${CONTRACT_ID}`);
  if (typeof m.server !== "string" || !m.server) throw new Error(`${origin}: no server name`);
  if (!Array.isArray(m.tools)) throw new Error(`${origin}: no tools array`);
  parseVersion(m.version);
  return m;
}

export function diffSurface(from: Pick<Manifest, "server" | "tools">, to: Pick<Manifest, "server" | "tools">): SurfaceDiff {
  const a = new Map(from.tools.map((t) => [t.name, t.input_schema_sha256]));
  const b = new Map(to.tools.map((t) => [t.name, t.input_schema_sha256]));
  return {
    added: [...b.keys()].filter((n) => !a.has(n)).sort(),
    removed: [...a.keys()].filter((n) => !b.has(n)).sort(),
    changed: [...b.keys()].filter((n) => a.has(n) && a.get(n) !== b.get(n)).sort(),
    serverRenamed: from.server === to.server ? null : { from: from.server, to: to.server },
  };
}

export function isEmptyDiff(d: SurfaceDiff): boolean {
  return !d.added.length && !d.removed.length && !d.changed.length && !d.serverRenamed;
}

/**
 * The smallest bump the rule allows for a diff. A schema change is at least minor; whether
 * it is major is a judgement about old calls (see the header), so it is "minor" here and the
 * author raises it with --bump major.
 */
export function requiredLevel(d: SurfaceDiff): Level {
  if (d.removed.length || d.serverRenamed) return "major";
  if (d.added.length || d.changed.length) return "minor";
  return "none";
}

export function describeDiff(d: SurfaceDiff): string[] {
  const out: string[] = [];
  if (d.serverRenamed) out.push(`server renamed: ${d.serverRenamed.from} -> ${d.serverRenamed.to}`);
  for (const n of d.removed) out.push(`removed (or renamed away): ${n}`);
  for (const n of d.added) out.push(`added: ${n}`);
  for (const n of d.changed) out.push(`input schema changed: ${n}`);
  return out;
}

/**
 * The version rule between a base manifest and the current one. Returns the violations;
 * an empty list means the change follows the rule.
 */
export function checkVersionRule(base: Manifest, current: Manifest): string[] {
  const b = parseVersion(base.version);
  const c = parseVersion(current.version);
  const d = diffSurface(base, current);
  const need = requiredLevel(d);
  const errs: string[] = [];
  if (c.major < b.major || (c.major === b.major && c.minor < b.minor)) {
    errs.push(`version went backwards: ${base.version} -> ${current.version}`);
  } else if (c.major > b.major) {
    if (c.major !== b.major + 1 || c.minor !== 0) errs.push(`a major bump from ${base.version} must be ${b.major + 1}.0.0, not ${current.version}`);
    if (need === "none") errs.push(`major bump ${base.version} -> ${current.version} with no change to the surface`);
  } else if (need === "major") {
    errs.push(`${describeDiff(d).join("; ")}: needs a MAJOR bump (a new contracts/mcp-tools-v${b.major + 1}.json at ${b.major + 1}.0.0), but the version is ${current.version}`);
  } else if (need === "minor") {
    // At least one minor step: a branch that ran contract:write after each of two additions
    // reaches N.(m+2).0, which is still a correct minor release.
    if (c.minor <= b.minor) errs.push(`${describeDiff(d).join("; ")}: needs a MINOR bump to at least ${b.major}.${b.minor + 1}.0, but the version is ${current.version}`);
  } else if (c.minor !== b.minor) {
    errs.push(`version changed ${base.version} -> ${current.version} with no change to the surface`);
  }
  return errs;
}

/**
 * Manifest files other than the newest are frozen: consumers pin them. Between a base and the
 * current tree, no file may disappear, every base file that is not the current newest must be
 * byte-identical, and at most one new file (the new newest, one major bump) may appear.
 */
export function checkFrozenFiles(baseFiles: Map<string, string>, currentFiles: Map<string, string>): string[] {
  const errs: string[] = [];
  const newest = latestManifestFile([...currentFiles.keys()])?.file ?? null;
  for (const [file, text] of baseFiles) {
    if (!currentFiles.has(file)) errs.push(`${file} was deleted; published manifest files stay for the consumers that pin them`);
    else if (file !== newest && currentFiles.get(file) !== text) errs.push(`${file} changed; only the newest manifest file may change`);
  }
  for (const file of currentFiles.keys()) {
    if (!baseFiles.has(file) && file !== newest) {
      errs.push(`${file} is new but not the newest file: one change makes at most one major bump; delete it and keep ${newest}`);
    }
  }
  return errs;
}

/** The latest manifest file in a directory listing: the highest major. */
export function latestManifestFile(fileNames: string[]): { file: string; major: number } | null {
  let best: { file: string; major: number } | null = null;
  for (const f of fileNames) {
    const m = FILE_RE.exec(f);
    if (m && (!best || Number(m[1]) > best.major)) best = { file: f, major: Number(m[1]) };
  }
  return best;
}

/** The manifest's file major must match its version major. */
export function checkFileVersion(file: string, m: Manifest): string[] {
  const fm = FILE_RE.exec(file);
  if (!fm) return [`${file} is not named mcp-tools-v<major>.json`];
  return parseVersion(m.version).major === Number(fm[1])
    ? []
    : [`${file} carries version ${m.version}; its major must be ${fm[1]}`];
}

/**
 * What --write produces from the committed latest manifest (or none) and the live registry.
 * Throws when the requested bump breaks the rule.
 */
export function planWrite(
  committed: { file: string; manifest: Manifest } | null,
  registry: Registry,
  bump: Level | null,
): { file: string; manifest: Manifest; level: Level; diff: SurfaceDiff | null } {
  if (!committed) {
    if (bump && bump !== "major") throw new Error(`no manifest exists yet: the first one is mcp-tools-v1.json at 1.0.0; drop --bump ${bump}`);
    return { file: "mcp-tools-v1.json", manifest: buildManifest(registry, "1.0.0"), level: "major", diff: null };
  }
  const { major, minor } = parseVersion(committed.manifest.version);
  const probe = buildManifest(registry, committed.manifest.version);
  const diff = diffSurface(committed.manifest, probe);
  const need = requiredLevel(diff);
  if (need === "none") {
    if (bump) throw new Error(`the registry matches ${committed.file}; nothing to bump`);
    return { file: committed.file, manifest: probe, level: "none", diff };
  }
  const level: Level = bump ?? need;
  // A major bump is never implied: the author asks for it.
  if (need === "major" && bump !== "major") {
    throw new Error(`${describeDiff(diff).join("; ")}: a removal, rename or server rename is MAJOR; rerun with --bump major`);
  }
  if (diff.changed.length && !bump) {
    throw new Error(
      `${describeDiff(diff).join("; ")}: choose --bump minor (old calls still accepted) or --bump major ` +
        `(an argument removed or renamed, a new required argument, a narrower type)`,
    );
  }
  if (level === "major") {
    const next = major + 1;
    return { file: `mcp-tools-v${next}.json`, manifest: buildManifest(registry, `${next}.0.0`), level, diff };
  }
  return { file: committed.file, manifest: buildManifest(registry, `${major}.${minor + 1}.0`), level, diff };
}

// ---------------------------------------------------------------------------------------------
// CLI

const isManifestFile = (f: string) => FILE_RE.test(f);

function readCommitted(dir: string): { file: string; manifest: Manifest; text: string; all: Map<string, string> } | null {
  if (!existsSync(dir)) return null;
  const names = readdirSync(dir).filter(isManifestFile);
  const latest = latestManifestFile(names);
  if (!latest) return null;
  const all = new Map(names.map((f) => [f, readFileSync(join(dir, f), "utf8")]));
  const text = all.get(latest.file)!;
  return { file: latest.file, manifest: parseManifest(text, latest.file), text, all };
}

function readAtRef(ref: string): { file: string; manifest: Manifest; all: Map<string, string> } | null {
  const rel = relative(REPO_ROOT, CONTRACTS_DIR);
  // An unresolvable base (a depth-1 clone, a typo) is an error, never "no manifest there".
  try {
    execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { stdio: "ignore" });
  } catch {
    throw new Error(`--base-ref ${ref} does not resolve to a commit (in CI, check out with fetch-depth: 2)`);
  }
  let listing: string;
  try {
    listing = execFileSync("git", ["-C", REPO_ROOT, "ls-tree", "--name-only", `${ref}:${rel}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null; // no contracts/ at the base: the manifest is being introduced
  }
  const names = listing.split("\n").filter(isManifestFile);
  const latest = latestManifestFile(names);
  if (!latest) return null;
  const all = new Map(
    names.map((f) => [f, execFileSync("git", ["-C", REPO_ROOT, "show", `${ref}:${rel}/${f}`], { encoding: "utf8" })]),
  );
  return { file: latest.file, manifest: parseManifest(all.get(latest.file)!, `${ref}:${rel}/${latest.file}`), all };
}

function parseArgs(argv: string[]): { mode: "check" | "write"; bump: Level | null; baseRef: string | null } {
  let mode: "check" | "write" | null = null;
  let bump: Level | null = null;
  let baseRef: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--check" || a === "--write") {
      if (mode) throw new Error("give exactly one of --check or --write");
      mode = a === "--check" ? "check" : "write";
    } else if (a === "--bump") {
      const v = argv[++i];
      if (v !== "minor" && v !== "major") throw new Error("--bump takes minor or major");
      bump = v;
    } else if (a === "--base-ref") {
      const v = argv[++i];
      if (!v || v.startsWith("-")) throw new Error("--base-ref takes a git revision");
      baseRef = v;
    } else {
      throw new Error(`unknown argument ${JSON.stringify(a)}`);
    }
  }
  if (!mode) throw new Error("give --check or --write");
  if (bump && mode !== "write") throw new Error("--bump applies to --write only");
  return { mode, bump, baseRef };
}

async function runCli(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const registry = await collectRegistry();
  const committed = readCommitted(CONTRACTS_DIR);
  const shown = (f: string) => relative(REPO_ROOT, join(CONTRACTS_DIR, f));

  if (args.mode === "write") {
    // With --base-ref the bump is planned from the base branch's manifest, not the working
    // copy, so a branch with several changes still lands exactly one bump above its base.
    const from = args.baseRef ? readAtRef(args.baseRef) : committed;
    const plan = planWrite(from, registry, args.bump);
    mkdirSync(CONTRACTS_DIR, { recursive: true });
    writeFileSync(join(CONTRACTS_DIR, plan.file), renderManifest(plan.manifest));
    const changes = plan.diff ? describeDiff(plan.diff) : ["first manifest"];
    console.log(`wrote ${shown(plan.file)}: ${plan.manifest.server}, ${plan.manifest.tools.length} tools, version ${plan.manifest.version}`);
    for (const c of changes) console.log(`  ${c}`);
    if (args.baseRef) {
      const baseFiles = from?.all ?? new Map<string, string>();
      const stray = [...(committed?.all.keys() ?? [])].filter((f) => !baseFiles.has(f) && f !== plan.file);
      if (stray.length) {
        console.error(`FAIL: ${stray.map(shown).join(", ")} not in ${args.baseRef} and not this change's file; delete it`);
        return 1;
      }
    }
    return 0;
  }

  const errs: string[] = [];
  if (!committed) {
    console.error(`FAIL: no contracts/mcp-tools-v<N>.json; run npm run contract:write`);
    return 1;
  }
  for (const [file, text] of committed.all) errs.push(...checkFileVersion(file, parseManifest(text, file)));
  const expected = buildManifest(registry, committed.manifest.version);
  const diff = diffSurface(committed.manifest, expected);
  if (!isEmptyDiff(diff)) {
    errs.push(`the server's registry differs from ${shown(committed.file)}:`);
    for (const c of describeDiff(diff)) errs.push(`  ${c}`);
    errs.push(`  run: npm run contract:write   (the rule is in contracts/README.md; at least ${requiredLevel(diff).toUpperCase()})`);
  } else if (renderManifest(expected) !== committed.text) {
    errs.push(`${shown(committed.file)} is not in the generated form (hand-edited?); run npm run contract:write`);
  }
  if (args.baseRef) {
    const base = readAtRef(args.baseRef);
    if (!base) {
      console.log(`base ${args.baseRef} has no manifest: the version rule starts with this one`);
    } else {
      for (const e of checkVersionRule(base.manifest, committed.manifest)) errs.push(`version rule vs ${args.baseRef}: ${e}`);
      for (const e of checkFrozenFiles(base.all, committed.all)) errs.push(`version rule vs ${args.baseRef}: ${e}`);
    }
  }
  if (errs.length) {
    for (const e of errs) console.error(`FAIL: ${e}`);
    return 1;
  }
  console.log(
    `OK: ${shown(committed.file)} matches the registry: server ${expected.server}, ${expected.tools.length} tools, version ${expected.version}` +
      (args.baseRef ? `; version rule holds against ${args.baseRef}` : ""),
  );
  return 0;
}

const isDirectRun = (() => {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  runCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`FAIL: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(2);
    },
  );
}
