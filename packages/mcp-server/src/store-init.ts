#!/usr/bin/env node
// bulletproof-memory-init: create the stores the MCP server expects, with nothing but
// Node. It replaces init/run-init.sh where bash, curl, jq and openssl are not available
// (a hardened container), and it never puts a credential in argv: the Qdrant key and the
// Postgres password come from the environment or from <NAME>_FILE (src/secret-env.ts),
// travel only in an HTTP header or the Postgres wire protocol, and are never printed.
//
//   bulletproof-memory-init [all|postgres|qdrant] [--check]
//
// qdrant    The collections and payload indexes init/run-init.sh creates
//           (init-qdrant.sh, init-collections-v3.sh, init-session-transcripts.sh,
//           init-evo-indexes.sh): 768-dim Cosine collections, keyword/integer/bool
//           indexes. Existing collections and indexes are left alone; one with another
//           vector size, distance or index type is an error, never recreated.
// postgres  Applies db/init/NNN_*.sql, in order, each in its own transaction, under an
//           advisory lock, as the role it connects as (CLAUDE_MEMORY_PG_USER). It needs
//           the database to exist and the four extensions 000_init.sql names to be
//           installed already: a superuser prerequisite, see docs/ADMINISTRATOR.md
//           "Initialising the stores without bash". Every file is idempotent.
// --check   Changes nothing (catalog SELECTs only); exits 0 only when everything the run
//           would create exists as what it should be: a table is a table (relkind r/p),
//           an index an index (i/I) on the table its file names, a function a function
//           (prokind f) with the declared input argument types and names, a view a view
//           (relkind v), a column added by ALTER TABLE ... ADD COLUMN IF NOT EXISTS a live
//           column of that table, a trigger an enabled trigger of that name on its table
//           executing the function its file names. Qdrant: each collection's vector size
//           and distance, each payload index's type.
//
// Exit status: 0 done (or, with --check, everything present); 1 --check found something
// missing; 2 usage or configuration error; 3 a store refused, failed or is unreachable.
//
// Settings: QDRANT_URL (default http://localhost:6333), QDRANT_API_KEY[_FILE];
// CLAUDE_MEMORY_PG_HOST (127.0.0.1), CLAUDE_MEMORY_PG_PORT (5432),
// CLAUDE_MEMORY_PG_USER[_FILE], CLAUDE_MEMORY_PG_DB[_FILE],
// CLAUDE_MEMORY_PG_PASSWORD[_FILE]; BPM_REQUIRED_VARS as for the server;
// BPM_INIT_ALLOWED_HOSTS (default localhost,127.0.0.1,::1): the only hosts a credential
// is sent to, checked before any credential is read. A superuser connection is refused.

import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "pg";
import { SERVER_FILE_SETTINGS, SecretConfigError, resolveServerSettings } from "./secret-env.js";

export class StoreInitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreInitError";
  }
}

/** A refusal on configuration grounds (exit 2): a host not allowed, a superuser role. */
export class InitRefusedError extends StoreInitError {
  constructor(message: string) {
    super(message);
    this.name = "InitRefusedError";
  }
}

// ---------------------------------------------------------------------------
// Where credentials may go. BPM_INIT_ALLOWED_HOSTS (comma- or whitespace-separated host
// names or IP literals, compared case-insensitively and exactly; a Unix-socket directory
// for CLAUDE_MEMORY_PG_HOST is compared as written) lists the only hosts the
// initialiser will send the Qdrant key or the Postgres password to. Unset or empty:
// loopback only. The host must be listed whatever the scheme; QDRANT_URL must be http://
// or https:// with no user name or password in it. Checked before any credential is read.
// ---------------------------------------------------------------------------
export const ALLOWED_HOSTS_SETTING = "BPM_INIT_ALLOWED_HOSTS";
export const DEFAULT_ALLOWED_HOSTS: readonly string[] = Object.freeze(["localhost", "127.0.0.1", "::1"]);

function normaliseHost(h: string): string {
  const t = h.trim();
  if (t.startsWith("/")) return t; // a Unix-socket directory: as written
  return t.replace(/^\[(.*)\]$/, "$1").toLowerCase();
}

export function initAllowedHosts(env: Record<string, string | undefined>): string[] {
  const raw = env[ALLOWED_HOSTS_SETTING];
  if (raw === undefined || raw.trim() === "") return [...DEFAULT_ALLOWED_HOSTS];
  return raw.split(/[\s,]+/).filter((h) => h !== "").map(normaliseHost);
}

const NOT_ALLOWED = `is not in ${ALLOWED_HOSTS_SETTING} (default: ${DEFAULT_ALLOWED_HOSTS.join(", ")}); nothing was sent`;

/** Throws InitRefusedError unless QDRANT_URL is http(s), carries no userinfo and names an allowed host. */
export function checkQdrantEndpoint(rawUrl: string, allowed: string[]): void {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new InitRefusedError("QDRANT_URL is not a URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new InitRefusedError("QDRANT_URL must be http:// or https://");
  if (u.username !== "" || u.password !== "") {
    throw new InitRefusedError("QDRANT_URL must not carry a user name or password; use QDRANT_API_KEY_FILE");
  }
  if (!allowed.includes(normaliseHost(u.hostname))) throw new InitRefusedError(`the host of QDRANT_URL ${NOT_ALLOWED}`);
}

/** Throws InitRefusedError unless CLAUDE_MEMORY_PG_HOST names an allowed host. */
export function checkPostgresEndpoint(host: string, allowed: string[]): void {
  if (!allowed.includes(normaliseHost(host))) throw new InitRefusedError(`CLAUDE_MEMORY_PG_HOST ${NOT_ALLOWED}`);
}

export type Mode = "apply" | "check";
export interface StepReport {
  ok: boolean;
  /** Objects this run created (apply). */
  created: string[];
  /** Objects that do not exist (check), or still do not exist after an apply. */
  missing: string[];
}

// ---------------------------------------------------------------------------
// Qdrant
// ---------------------------------------------------------------------------
export const QDRANT_VECTOR_SIZE = 768; // nomic-embed-text; the server's ensureCollection default
const QDRANT_DISTANCE = "Cosine";

export const QDRANT_COLLECTIONS: readonly string[] = Object.freeze([
  // init-collections-v3.sh (claude_memories also by init-qdrant.sh)
  "claude_memories", "short_term_memory", "working_memory",
  "memories_hot", "memories_warm", "memories_cold",
  "episodes", "learnings", "benchmarks",
  "procedures", "trajectories", "memory_links",
  "memory_quarantine",
  // init-session-transcripts.sh
  "session_transcripts",
]);

export type IndexSchema = "keyword" | "integer" | "bool";
export interface QdrantIndex { collection: string; field: string; schema: IndexSchema }

const MEMORY_INDEXED = ["claude_memories", "short_term_memory", "memories_hot", "memories_warm", "memories_cold"];
export const QDRANT_INDEXES: readonly QdrantIndex[] = Object.freeze([
  // init-collections-v3.sh: the five memory collections
  ...MEMORY_INDEXED.flatMap((collection) => [
    { collection, field: "type", schema: "keyword" as const },
    { collection, field: "project", schema: "keyword" as const },
    { collection, field: "tier", schema: "keyword" as const },
    { collection, field: "created_at", schema: "keyword" as const },
    { collection, field: "access_count", schema: "integer" as const },
  ]),
  { collection: "procedures", field: "task_type", schema: "keyword" },
  { collection: "procedures", field: "domain", schema: "keyword" },
  { collection: "procedures", field: "status", schema: "keyword" },
  { collection: "memory_links", field: "source_id", schema: "keyword" },
  { collection: "memory_links", field: "target_id", schema: "keyword" },
  { collection: "memory_links", field: "relationship", schema: "keyword" },
  // init-evo-indexes.sh
  { collection: "memory_links", field: "edge_type", schema: "keyword" },
  { collection: "memory_links", field: "auto_generated", schema: "bool" },
  { collection: "claude_memories", field: "temporal_class", schema: "keyword" },
  { collection: "claude_memories", field: "last_verified_date", schema: "keyword" },
  { collection: "claude_memories", field: "deadline_date", schema: "keyword" },
  // init-session-transcripts.sh
  { collection: "session_transcripts", field: "processed", schema: "bool" },
  { collection: "session_transcripts", field: "expires_at", schema: "keyword" },
  // init-evo-indexes.sh: whose a record is (team memory)
  ...QDRANT_COLLECTIONS.map((collection) => ({ collection, field: "owner", schema: "keyword" as const })),
]);

// init-collections-v3.sh's body; the other scripts create with defaults for the rest.
const COLLECTION_BODY = {
  vectors: { size: QDRANT_VECTOR_SIZE, distance: QDRANT_DISTANCE },
  optimizers_config: { indexing_threshold: 10000 },
  on_disk_payload: true,
};

export type QdrantTransport = (method: "GET" | "PUT", path: string, body?: unknown) => Promise<{ status: number; body: any }>;

export function httpQdrant(baseUrl: string, apiKey: string, timeoutMs = 15_000): QdrantTransport {
  const base = baseUrl.replace(/\/+$/, "");
  return async (method, path, body) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (apiKey) headers["api-key"] = apiKey;
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
      });
    } catch (err) {
      const cause = failureCode((err as { cause?: unknown }).cause);
      const name = (err as Error | null)?.name;
      throw new StoreInitError(`Qdrant is unreachable (${cause !== "error" ? cause : name === "TimeoutError" ? "timeout" : "error"})`);
    }
    const text = await res.text();
    let parsed: any = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
    return { status: res.status, body: parsed };
  };
}

// A backend's own text (a Qdrant error body, a Postgres or driver message) is never
// printed: a hostile or broken server can put the credential it received there. Only
// the HTTP status, the SQLSTATE or the errno code is.
function qdrantError(what: string, r: { status: number; body: any }): StoreInitError {
  return new StoreInitError(`Qdrant answered HTTP ${r.status} to ${what}`);
}

/** "SQLSTATE 28P01", "ECONNREFUSED", or "error": a code, never a message. */
export function failureCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string") {
    if (/^E[A-Z0-9_]{1,30}$/.test(code)) return code; // errno (no SQLSTATE class starts with E)
    if (/^[0-9A-Z]{5}$/.test(code)) return `SQLSTATE ${code}`;
  }
  return "error";
}

interface CollectionState { size: unknown; distance: unknown; schema: Record<string, string | undefined> }

async function readCollection(q: QdrantTransport, name: string): Promise<CollectionState | null> {
  const r = await q("GET", `/collections/${encodeURIComponent(name)}`);
  if (r.status === 404) return null;
  if (r.status !== 200) throw qdrantError(`GET collection ${name}`, r);
  const vectors = r.body?.result?.config?.params?.vectors ?? {};
  const schema: Record<string, string | undefined> = {};
  for (const [field, info] of Object.entries(r.body?.result?.payload_schema ?? {})) {
    schema[field] = (info as { data_type?: string })?.data_type;
  }
  return { size: vectors.size, distance: vectors.distance, schema };
}

// Values Qdrant reports are printed only when they are one of these words (or a number):
// anything else is server-controlled text and could carry the credential.
const KNOWN_DISTANCES = new Set(["Cosine", "Dot", "Euclid", "Manhattan"]);
const KNOWN_INDEX_TYPES = new Set(["keyword", "integer", "float", "bool", "geo", "text", "datetime", "uuid"]);
const shown = (v: unknown, known: Set<string>, other: string) => (typeof v === "string" && known.has(v) ? v : other);

function vectorsMismatch(name: string, s: CollectionState): string | null {
  if (s.size === QDRANT_VECTOR_SIZE && s.distance === QDRANT_DISTANCE) return null;
  const shape = Number.isInteger(s.size)
    ? `${s.size}-dim ${shown(s.distance, KNOWN_DISTANCES, "another distance")}`
    : "named or unknown vectors";
  return `collection ${name} exists with ${shape}, not ${QDRANT_VECTOR_SIZE}-dim ${QDRANT_DISTANCE}; it is left as it is`;
}

export async function initQdrant(q: QdrantTransport, mode: Mode): Promise<StepReport> {
  const report: StepReport = { ok: true, created: [], missing: [] };
  for (const name of QDRANT_COLLECTIONS) {
    let state = await readCollection(q, name);
    if (state === null) {
      if (mode === "check") {
        report.missing.push(`collection ${name}`);
        report.missing.push(...QDRANT_INDEXES.filter((i) => i.collection === name).map((i) => `index ${name}.${i.field}`));
        continue;
      }
      const r = await q("PUT", `/collections/${encodeURIComponent(name)}`, COLLECTION_BODY);
      // 409: created by someone else since our GET; verified just below.
      if (r.status !== 200 && r.status !== 409) throw qdrantError(`create collection ${name}`, r);
      if (r.status === 200) report.created.push(`collection ${name}`);
      state = await readCollection(q, name);
      if (state === null) throw new StoreInitError(`collection ${name} does not exist after it was created`);
    }
    const bad = vectorsMismatch(name, state);
    if (bad) throw new StoreInitError(bad);
    for (const idx of QDRANT_INDEXES.filter((i) => i.collection === name)) {
      const have = state.schema[idx.field];
      if (have === idx.schema) continue;
      if (have !== undefined) {
        throw new StoreInitError(
          `index ${name}.${idx.field} exists as ${shown(have, KNOWN_INDEX_TYPES, "another type")}, not ${idx.schema}; it is left as it is`,
        );
      }
      if (mode === "check") { report.missing.push(`index ${name}.${idx.field}`); continue; }
      const r = await q("PUT", `/collections/${encodeURIComponent(name)}/index?wait=true`, { field_name: idx.field, field_schema: idx.schema });
      if (r.status !== 200) throw qdrantError(`create index ${name}.${idx.field}`, r);
      report.created.push(`index ${name}.${idx.field}`);
    }
  }
  if (mode === "apply") {
    // Prove it: everything must now be there.
    report.missing = (await initQdrant(q, "check")).missing;
  }
  report.ok = report.missing.length === 0;
  return report;
}

// ---------------------------------------------------------------------------
// Postgres
// ---------------------------------------------------------------------------
export interface SchemaFile { name: string; sql: string }
export type SchemaKind = "extension" | "schema" | "table" | "index" | "function" | "view" | "column" | "trigger";
export interface FunctionArg {
  /** The argument's name, lower-case; "" when unnamed. */
  name: string;
  /** The type as written, lower-case, whitespace collapsed (to_regprocedure resolves it). */
  type: string;
}
export interface SchemaObject {
  kind: SchemaKind;
  name: string;
  file: string;
  /** index, column, trigger: the table it is on (or of), schema-qualified. */
  table?: string;
  /** function: its input arguments (IN, INOUT, VARIADIC; OUT ones are not part of the signature). */
  args?: FunctionArg[];
  /** trigger: the function it executes, schema-qualified. */
  executes?: string;
}

const SCHEMA_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "init");

/** db/init/NNN_*.sql in name order: the files apply-schema.sh and the Postgres image apply. */
export function readSchemaFiles(dir: string = SCHEMA_DIR): SchemaFile[] {
  return readdirSync(dir)
    .filter((f) => /^\d{3}_[A-Za-z0-9_.-]+\.sql$/.test(f))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") }));
}

const ID = "([a-z_][a-z0-9_]*)";
const OBJECT_PATTERNS: Array<[SchemaKind, RegExp]> = [
  ["extension", new RegExp(`\\bCREATE\\s+EXTENSION\\s+IF\\s+NOT\\s+EXISTS\\s+${ID}`, "gi")],
  ["schema", new RegExp(`\\bCREATE\\s+SCHEMA\\s+IF\\s+NOT\\s+EXISTS\\s+${ID}`, "gi")],
  ["table", new RegExp(`\\bCREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+${ID}\\.${ID}`, "gi")],
  ["index", new RegExp(`\\bCREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+IF\\s+NOT\\s+EXISTS\\s+${ID}\\s+ON\\s+${ID}\\.${ID}`, "gi")],
  ["function", new RegExp(`\\bCREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+${ID}\\.${ID}\\s*\\(`, "gi")],
  ["view", new RegExp(`\\bCREATE\\s+OR\\s+REPLACE\\s+VIEW\\s+${ID}\\.${ID}\\b`, "gi")],
  // name, table schema, table, function schema, function; [^;] keeps it inside one statement.
  // A plain CREATE TRIGGER (no OR REPLACE before PostgreSQL 14) is accepted only after a
  // DROP TRIGGER IF EXISTS of the same trigger in the same file: see expectedSchemaObjects.
  [
    "trigger",
    new RegExp(
      `\\bCREATE\\s+(OR\\s+REPLACE\\s+)?TRIGGER\\s+${ID}\\s+(?:BEFORE|AFTER|INSTEAD\\s+OF)\\s[^;]*?\\bON\\s+${ID}\\.${ID}\\s[^;]*?\\bEXECUTE\\s+(?:FUNCTION|PROCEDURE)\\s+${ID}\\.${ID}\\s*\\(`,
      "gi",
    ),
  ],
];

// ALTER TABLE schema.table ...; the statement runs to its first top-level ";".
const ALTER_TABLE = new RegExp(`\\bALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?${ID}\\.${ID}\\b`, "gi");
const ADD_COLUMN = new RegExp(`\\bADD\\s+COLUMN\\s+IF\\s+NOT\\s+EXISTS\\s+${ID}`, "gi");

const UNREADABLE_ARGS = "a CREATE FUNCTION argument list --check cannot read";

/**
 * Walk `s` outside quotes and parentheses: `at(i)` is called at every top-level index and
 * returns true to stop there. Returns the stop index, or s.length. Throws on an
 * unterminated quote or unbalanced parentheses.
 */
function scanTopLevel(s: string, at: (i: number) => boolean): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote !== null) {
      if (ch === quote) {
        if (s[i + 1] === quote) i++; // '' or "" inside a literal or identifier
        else quote = null;
      }
      continue;
    }
    if (depth === 0 && at(i)) return i;
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth < 0) throw new StoreInitError(UNREADABLE_ARGS);
  }
  if (quote !== null || depth !== 0) throw new StoreInitError(UNREADABLE_ARGS);
  return s.length;
}

// A type written in more than one word, which a leading argument name must not be taken from.
// Written so no two parts can match the same characters, which backtracked exponentially
// on input such as "interval ![ ][ ][..." or "bit varying[ ][ ][...": the array suffix is
// attached to the fixed-word types only (`interval\s+\S.*` already takes any suffix
// itself), and a bracket holds `\s*(?:\d+\s*)?`, not the ambiguous `\s*\d*\s*`.
export const MULTI_WORD_TYPE =
  /^(?:(double\s+precision|(character|char|national\s+character)\s+varying(\s*\([^)]*\))?|bit\s+varying(\s*\([^)]*\))?|(timestamp|time)(\s*\(\d+\))?\s+with(out)?\s+time\s+zone)(\s*\[\s*(?:\d+\s*)?\])*|interval\s+\S.*)$/i;

/**
 * The input arguments of a CREATE FUNCTION argument list (the text between its
 * parentheses): `[mode] [name] type [DEFAULT expr | = expr]`, OUT arguments dropped, as
 * PostgreSQL's identity signature does. Throws StoreInitError on a list it cannot read.
 */
export function functionInputArgs(list: string): FunctionArg[] {
  if (list.trim() === "") return [];
  const parts: string[] = [];
  let rest = list;
  for (;;) {
    const cut = scanTopLevel(rest, (i) => rest[i] === ",");
    parts.push(rest.slice(0, cut));
    if (cut === rest.length) break;
    rest = rest.slice(cut + 1);
  }
  const out: FunctionArg[] = [];
  for (const raw of parts) {
    const end = scanTopLevel(raw, (i) => raw[i] === "=" || (/^default\b/i.test(raw.slice(i)) && (i === 0 || /\s/.test(raw[i - 1]))));
    let words = raw.slice(0, end).trim().split(/\s+/).filter((w) => w !== "");
    if (words.length === 0) throw new StoreInitError(UNREADABLE_ARGS);
    let mode = "IN";
    if (words.length > 1 && /^(IN|OUT|INOUT|VARIADIC)$/i.test(words[0])) {
      mode = words[0].toUpperCase();
      words = words.slice(1);
    }
    const all = words.join(" ");
    const named = words.length > 1 && !MULTI_WORD_TYPE.test(all);
    if (mode === "OUT") continue;
    out.push({ name: named ? words[0].toLowerCase() : "", type: (named ? words.slice(1).join(" ") : all).toLowerCase() });
  }
  return out;
}

/** The text between the parenthesis at `open` and its match. */
function parenthesised(sql: string, open: number): string {
  const body = sql.slice(open + 1);
  // at() sees top-level positions only, so the first ")" it sees closes `open`.
  const close = scanTopLevel(body, (i) => body[i] === ")");
  if (close === body.length) throw new StoreInitError(UNREADABLE_ARGS);
  return body.slice(0, close);
}

/** `schema.fn(type, ...)`: what to_regprocedure() resolves. */
const regprocedureText = (o: SchemaObject) => `${o.name}(${(o.args ?? []).map((a) => a.type).join(", ")})`;

/** How a missing object is reported: `table audit.x`, `function audit.f(days integer)`. */
export function schemaObjectLabel(o: SchemaObject): string {
  if (o.kind === "trigger") return `trigger ${o.name.slice((o.table ?? "").length + 1)} on ${o.table} executing ${o.executes}()`;
  if (o.kind !== "function") return `${o.kind} ${o.name}`;
  return `function ${o.name}(${(o.args ?? []).map((a) => (a.name ? `${a.name} ${a.type}` : a.type)).join(", ")})`;
}

const objectKey = (o: SchemaObject) => (o.kind === "function" ? `function:${regprocedureText(o)}` : `${o.kind}:${o.name}`);

/**
 * The objects --check looks for, read from the files themselves so a new migration is
 * checked without editing this list. Every CREATE statement must be one of the shapes
 * above with a schema-qualified name; anything else is refused, so a new kind cannot go
 * unchecked silently (tests/store-init.test.ts counts them). An index carries its table,
 * a function its input arguments, a trigger its table and function: --check verifies
 * them, not the name alone. A column added by ALTER TABLE ... ADD COLUMN IF NOT EXISTS is
 * an object too; an ADD COLUMN without IF NOT EXISTS (not re-runnable) is refused.
 */
export function expectedSchemaObjects(files: SchemaFile[]): SchemaObject[] {
  const out: SchemaObject[] = [];
  const seen = new Set<string>();
  const add = (obj: SchemaObject) => {
    const key = objectKey(obj);
    if (!seen.has(key)) { seen.add(key); out.push(obj); }
  };
  for (const f of files) {
    const sql = f.sql.replace(/--[^\n]*/g, "");
    let matched = 0;
    for (const [kind, re] of OBJECT_PATTERNS) {
      for (const m of sql.matchAll(re)) {
        if (kind === "trigger") {
          // [or replace], name, table schema, table, function schema, function
          const [orReplace, tg, ts, tt, fs, fn] = m.slice(1).map((s) => s?.toLowerCase());
          const dropped = new RegExp(`\\bDROP\\s+TRIGGER\\s+IF\\s+EXISTS\\s+${tg}\\s+ON\\s+${ts}\\.${tt}\\s*;`, "i");
          if (!orReplace && !dropped.test(sql.slice(0, m.index))) {
            throw new StoreInitError(
              `${f.name}: CREATE TRIGGER ${tg} is not preceded by DROP TRIGGER IF EXISTS ${tg} ON ${ts}.${tt}; a second apply would fail`,
            );
          }
          matched++;
          add({ kind, name: `${ts}.${tt}.${tg}`, file: f.name, table: `${ts}.${tt}`, executes: `${fs}.${fn}` });
          continue;
        }
        matched++;
        const g = m.slice(1).map((s) => s.toLowerCase());
        // index: name, then the table's schema (an index lives in its table's schema)
        const name = kind === "index" ? `${g[1]}.${g[0]}` : kind === "table" || kind === "function" || kind === "view" ? `${g[0]}.${g[1]}` : g[0];
        const obj: SchemaObject = { kind, name, file: f.name };
        if (kind === "index") obj.table = `${g[1]}.${g[2]}`;
        if (kind === "function") obj.args = functionInputArgs(parenthesised(sql, m.index! + m[0].length - 1));
        add(obj);
      }
    }
    const creates = (sql.match(/\bCREATE\s/gi) ?? []).length;
    if (matched !== creates) {
      throw new StoreInitError(
        `${f.name}: ${creates - matched} CREATE statement(s) are not IF NOT EXISTS / OR REPLACE with a schema-qualified name; --check cannot verify them`,
      );
    }
    let columns = 0;
    for (const m of sql.matchAll(ALTER_TABLE)) {
      const table = `${m[1].toLowerCase()}.${m[2].toLowerCase()}`;
      const start = m.index! + m[0].length;
      const body = sql.slice(start, scanTopLevel(sql.slice(start), (i) => sql[start + i] === ";") + start);
      for (const c of body.matchAll(ADD_COLUMN)) {
        columns++;
        add({ kind: "column", name: `${table}.${c[1].toLowerCase()}`, file: f.name, table });
      }
    }
    const adds = (sql.match(/\bADD\s+COLUMN\s/gi) ?? []).length;
    if (columns !== adds) {
      throw new StoreInitError(
        `${f.name}: ${adds - columns} ADD COLUMN clause(s) are not IF NOT EXISTS in an ALTER TABLE with a schema-qualified name; --check cannot verify them`,
      );
    }
  }
  return out;
}

export interface PgLike { query(text: string, values?: unknown[]): Promise<{ rows: any[] }> }

// Any fixed 64-bit key, the same in every copy: two initialisers never interleave.
const ADVISORY_LOCK_KEY = "7231994406114370561"; // "bpm-init"

/** True when PostgreSQL's identity arguments (`retain_days integer`) carry the expected names, in order. */
function identityNamesMatch(identity: unknown, args: FunctionArg[]): boolean {
  if (typeof identity !== "string") return false;
  const pieces = identity.trim() === "" ? [] : identity.split(", ").map((p) => p.replace(/^(INOUT|VARIADIC|IN)\s+/i, ""));
  if (pieces.length !== args.length) return false;
  return args.every((a, i) => a.name === "" || pieces[i].toLowerCase().startsWith(`${a.name} `));
}

// Read-only: every query here is a SELECT on the catalogs (tests/store-init.test.ts).
async function missingObjects(client: PgLike, objs: SchemaObject[]): Promise<string[]> {
  const of = (k: SchemaKind) => objs.filter((o) => o.kind === k);
  const names = (k: SchemaKind) => of(k).map((o) => o.name);
  const present = new Set<string>();
  const ext = await client.query("SELECT extname FROM pg_extension WHERE extname = ANY($1::text[])", [names("extension")]);
  for (const r of ext.rows) present.add(`extension:${r.extname}`);
  const sch = await client.query("SELECT nspname FROM pg_namespace WHERE nspname = ANY($1::text[])", [names("schema")]);
  for (const r of sch.rows) present.add(`schema:${r.nspname}`);
  // A table is an ordinary or partitioned table: a view, sequence or index of that name is not.
  const tab = await client.query(
    "SELECT n.nspname || '.' || c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace " +
      "WHERE c.relkind IN ('r', 'p') AND n.nspname || '.' || c.relname = ANY($1::text[])",
    [names("table")],
  );
  for (const r of tab.rows) present.add(`table:${r.name}`);
  // An index is an index (or partitioned index), on the table its CREATE INDEX names.
  const idx = await client.query(
    "SELECT n.nspname || '.' || ic.relname AS name, tn.nspname || '.' || tc.relname AS table_name FROM pg_index x " +
      "JOIN pg_class ic ON ic.oid = x.indexrelid JOIN pg_namespace n ON n.oid = ic.relnamespace " +
      "JOIN pg_class tc ON tc.oid = x.indrelid JOIN pg_namespace tn ON tn.oid = tc.relnamespace " +
      "WHERE ic.relkind IN ('i', 'I') AND n.nspname || '.' || ic.relname = ANY($1::text[])",
    [names("index")],
  );
  const onTable = new Map(of("index").map((o) => [o.name, o.table]));
  for (const r of idx.rows) if (onTable.get(r.name) === r.table_name) present.add(`index:${r.name}`);
  // A function is a plain function (prokind 'f') with exactly the input argument types
  // (to_regprocedure resolves the signature) and the argument names the file declares.
  const fns = of("function");
  const fn = await client.query(
    "SELECT e.sig AS sig, p.prokind AS prokind, pg_get_function_identity_arguments(p.oid) AS args " +
      "FROM pg_proc p JOIN unnest($1::text[]) AS e(sig) ON p.oid = to_regprocedure(e.sig)",
    [fns.map(regprocedureText)],
  );
  for (const r of fn.rows) {
    const o = fns.find((f) => regprocedureText(f) === r.sig);
    if (o && r.prokind === "f" && identityNamesMatch(r.args, o.args ?? [])) present.add(`function:${r.sig}`);
  }
  // A view is a view: a table or materialized view of that name is not.
  const vw = await client.query(
    "SELECT n.nspname || '.' || c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace " +
      "WHERE c.relkind = 'v' AND n.nspname || '.' || c.relname = ANY($1::text[])",
    [names("view")],
  );
  for (const r of vw.rows) present.add(`view:${r.name}`);
  // A column is a live (not dropped) user column of the table, ordinary or partitioned.
  const col = await client.query(
    "SELECT n.nspname || '.' || c.relname || '.' || a.attname AS name FROM pg_attribute a " +
      "JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace " +
      "WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p') " +
      "AND n.nspname || '.' || c.relname || '.' || a.attname = ANY($1::text[])",
    [names("column")],
  );
  for (const r of col.rows) present.add(`column:${r.name}`);
  // A trigger is a user trigger of that name on its table, not disabled, executing the
  // function its file names (a trigger name is unique per table, not per schema).
  const tg = await client.query(
    "SELECT n.nspname || '.' || c.relname || '.' || t.tgname AS name, fn.nspname || '.' || p.proname AS executes " +
      "FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace " +
      "JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_namespace fn ON fn.oid = p.pronamespace " +
      "WHERE NOT t.tgisinternal AND t.tgenabled IN ('O', 'A') AND n.nspname || '.' || c.relname || '.' || t.tgname = ANY($1::text[])",
    [names("trigger")],
  );
  const executes = new Map(of("trigger").map((o) => [o.name, o.executes]));
  for (const r of tg.rows) if (executes.get(r.name) === r.executes) present.add(`trigger:${r.name}`);
  return objs.filter((o) => !present.has(objectKey(o))).map(schemaObjectLabel);
}

export async function initPostgres(client: PgLike, files: SchemaFile[], mode: Mode): Promise<StepReport> {
  // First, before anything else: the migrations run as the memory role, never as a
  // superuser (which would own the objects and hide a missing prerequisite).
  const role = await client.query("SELECT rolsuper FROM pg_roles WHERE rolname = current_user");
  if (role.rows.length !== 1 || role.rows[0].rolsuper !== false) {
    throw new InitRefusedError(
      "the connected role is a superuser (or could not be checked); connect as the memory role, which must not be a superuser",
    );
  }
  const objs = expectedSchemaObjects(files);
  const before = await missingObjects(client, objs);
  if (mode === "check") return { ok: before.length === 0, created: [], missing: before };

  // Superuser prerequisite: CREATE EXTENSION needs privileges the memory role must not have.
  const missingExt = before.filter((m) => m.startsWith("extension ")).map((m) => m.slice("extension ".length));
  if (missingExt.length > 0) {
    throw new StoreInitError(
      `extension(s) ${missingExt.sort().join(", ")} not installed in this database; a superuser must create them first ` +
        `(docs/ADMINISTRATOR.md, "Initialising the stores without bash")`,
    );
  }
  await client.query("SELECT pg_advisory_lock($1::bigint)", [ADVISORY_LOCK_KEY]);
  try {
    for (const f of files) {
      await client.query("BEGIN");
      try {
        await client.query(f.sql);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw new StoreInitError(`${f.name} failed (${failureCode(err)})`);
      }
      // A file's SET search_path outlives its transaction; the next file starts clean.
      await client.query("RESET search_path");
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock($1::bigint)", [ADVISORY_LOCK_KEY]).catch(() => {});
  }
  const after = await missingObjects(client, objs);
  const created = before.filter((m) => !after.includes(m));
  return { ok: after.length === 0, created, missing: after };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
type Env = Record<string, string | undefined>;
export interface Io { out(line: string): void; err(line: string): void }
const stdio: Io = { out: (s) => process.stdout.write(`${s}\n`), err: (s) => process.stderr.write(`${s}\n`) };

const USAGE = "usage: bulletproof-memory-init [all|postgres|qdrant] [--check]";

function setting(env: Env, fromFile: Map<string, string>, name: string): string | undefined {
  return fromFile.has(name) ? fromFile.get(name) : env[name];
}

/** Runs the initialiser and returns the exit status; never throws, never prints a credential. */
export async function runCli(argv: string[], env: Env = process.env, io: Io = stdio): Promise<number> {
  let target: "all" | "postgres" | "qdrant" = "all";
  let mode: Mode = "apply";
  let targetSeen = false;
  for (const a of argv) {
    if (a === "--check") { mode = "check"; continue; }
    if ((a === "all" || a === "postgres" || a === "qdrant") && !targetSeen) { target = a; targetSeen = true; continue; }
    if (a === "-h" || a === "--help") { io.out(USAGE); return 0; }
    // Never echo the argument: someone may have tried to pass a credential.
    io.err(`bulletproof-memory-init: unknown argument #${argv.indexOf(a) + 1}. ${USAGE}`);
    return 2;
  }

  // Where the credentials would go, before any credential is read.
  const allowed = initAllowedHosts(env);
  const qdrantUrl = env.QDRANT_URL || "http://localhost:6333";
  const pgHost = env.CLAUDE_MEMORY_PG_HOST || "127.0.0.1";
  try {
    if (target === "all" || target === "postgres") checkPostgresEndpoint(pgHost, allowed);
    if (target === "all" || target === "qdrant") checkQdrantEndpoint(qdrantUrl, allowed);
  } catch (err) {
    if (!(err instanceof InitRefusedError)) throw err;
    io.err(`bulletproof-memory-init: ${err.message}`);
    return 2;
  }

  let fromFile: Map<string, string>;
  try {
    fromFile = resolveServerSettings(env, SERVER_FILE_SETTINGS);
  } catch (err) {
    if (err instanceof SecretConfigError) { io.err(`bulletproof-memory-init: ${err.message}`); return 2; }
    throw err;
  }

  let worst = 0;
  const report = (store: string, r: StepReport) => {
    for (const c of r.created) io.out(`${store}: created ${c}`);
    for (const m of r.missing) io.out(`${store}: missing ${m}`);
    io.out(`${store}: ${r.ok ? "ok" : mode === "check" ? "incomplete" : "incomplete after apply"}`);
    if (!r.ok) worst = Math.max(worst, mode === "check" ? 1 : 3);
  };

  if (target === "all" || target === "postgres") {
    const user = setting(env, fromFile, "CLAUDE_MEMORY_PG_USER");
    const database = setting(env, fromFile, "CLAUDE_MEMORY_PG_DB");
    const port = Number.parseInt(env.CLAUDE_MEMORY_PG_PORT || "5432", 10);
    if (!user || !database) {
      io.err("bulletproof-memory-init: postgres: CLAUDE_MEMORY_PG_USER and CLAUDE_MEMORY_PG_DB must be set");
      return 2;
    }
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      io.err("bulletproof-memory-init: postgres: CLAUDE_MEMORY_PG_PORT is not a port number");
      return 2;
    }
    const client = new Client({
      host: pgHost,
      port,
      user,
      database,
      password: setting(env, fromFile, "CLAUDE_MEMORY_PG_PASSWORD"),
      connectionTimeoutMillis: 10_000,
      statement_timeout: 120_000,
      application_name: "bulletproof-memory-init",
    });
    try {
      await client.connect();
      report("postgres", await initPostgres(client, readSchemaFiles(), mode));
    } catch (err) {
      const msg = err instanceof StoreInitError ? err.message : `connection or query failed (${failureCode(err)})`;
      io.err(`bulletproof-memory-init: postgres: ${msg}`);
      worst = Math.max(worst, err instanceof InitRefusedError ? 2 : 3);
    } finally {
      await client.end().catch(() => {});
    }
  }

  if (target === "all" || target === "qdrant") {
    const q = httpQdrant(qdrantUrl, setting(env, fromFile, "QDRANT_API_KEY") || "");
    try {
      report("qdrant", await initQdrant(q, mode));
    } catch (err) {
      if (!(err instanceof StoreInitError)) throw err;
      io.err(`bulletproof-memory-init: qdrant: ${err.message}`);
      worst = Math.max(worst, 3);
    }
  }
  return worst;
}

// argv[1] resolved through symlinks: npm installs the bin as a link to this file.
const isDirectRun = (() => {
  try {
    return process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();
if (isDirectRun) {
  runCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`bulletproof-memory-init: unexpected error: ${(err as Error)?.name ?? "error"}\n`);
      process.exit(3);
    },
  );
}
