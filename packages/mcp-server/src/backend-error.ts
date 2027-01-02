// The ONE place an error from a store or gateway is turned into text.
//
// Why: a remote that received a credential can send it back in its own text: a Qdrant
// 500 body, an A2A gateway error body, a PostgreSQL ErrorResponse after it asked for the
// password in cleartext, a driver message quoting the server. Any of that text reaching
// a thrown error, an MCP tool result, an HTTP response, stdout or stderr is a leak. So the
// text that leaves this module is built from a FIXED vocabulary only:
//
//   - the operation and transport, chosen by our own code (string literals at the call
//     site, and a path template whose segments are reduced to `[a-z0-9_]` names or `:x`);
//   - an HTTP status (100-599);
//   - a SQLSTATE (five characters of [0-9A-Z]);
//   - an errno-style code (`E` + [A-Z0-9_]);
//   - `malformed answer` (a 2xx body that could not be read, is not JSON, or is not the
//     shape the operation answers);
//   - `credential in answer` (a well-formed answer that carries, as data, a credential
//     this process holds: see echoesCredential below);
//   - `timeout` (an abort or timeout), else `error`.
//
// A response body is never read on an error path: it is cancelled unread. A SUCCESSFUL
// body is read and parsed only by readJsonAnswer (and, for Qdrant, readQdrantAnswer), the
// one guarded boundary: a parse error's text quotes the body (`Unexpected token 'S',
// "Sk-0123"...`), and a body of the wrong shape puts the remote's text where the caller
// expects an id, a count or a status. Both become a BackendError of class
// `malformed answer`; nothing of the body is kept.
//
// Besides node:async_hooks this module imports only src/secret-env.ts (the credentials this process holds), which
// imports no module that imports this one, so every module (degradation-detail.ts
// included) can use it.

import { AsyncLocalStorage } from "node:async_hooks";

import { heldSecretValues } from "./secret-env.js";

const MALFORMED = Symbol.for("bulletproof-memory.backend-error.malformed");
const ECHOED = Symbol.for("bulletproof-memory.backend-error.echoed");

/** The errors of pg and pg-pool for a limit of their own; they have no code. */
const PG_TIMEOUTS: ReadonlySet<unknown> = new Set(["Query read timeout", "timeout exceeded when trying to connect", "Connection terminated due to connection timeout"]);

/** The failure class of anything thrown or returned by a remote: fixed vocabulary only. */
export function failureClass(err: unknown): string {
  if (err instanceof BackendError) return err.failure;
  const e = err as { code?: unknown; status?: unknown; statusCode?: unknown; name?: unknown; cause?: unknown; [MALFORMED]?: unknown; [ECHOED]?: unknown } | null;
  if (e === null || typeof e !== "object") return "error";
  if (e[ECHOED] === true) return "credential in answer";
  if (e[MALFORMED] === true) return "malformed answer";
  if (e instanceof SyntaxError) return "malformed answer"; // JSON.parse / res.json(): its text quotes the body
  for (const s of [e.status, e.statusCode]) {
    if (typeof s === "number" && Number.isInteger(s) && s >= 100 && s <= 599) return `HTTP ${s}`;
  }
  const code = codeOf(e.code) ?? codeOf((e.cause as { code?: unknown } | null | undefined)?.code);
  if (code !== null) return code;
  if (e.name === "AbortError" || e.name === "TimeoutError") return "timeout";
  if (PG_TIMEOUTS.has((e as { message?: unknown }).message)) return "timeout";
  const causeName = (e.cause as { name?: unknown } | null | undefined)?.name;
  if (causeName === "AbortError" || causeName === "TimeoutError" || causeName === "ConnectTimeoutError") return "timeout";
  return "error";
}

function codeOf(code: unknown): string | null {
  if (typeof code === "string") {
    if (/^E[A-Z0-9_]{1,30}$/.test(code)) return code; // errno (no SQLSTATE class starts with E)
    if (/^[0-9A-Z]{5}$/.test(code)) return `SQLSTATE ${code}`;
    if (/^UND_ERR_[A-Z_]{1,40}$/.test(code)) return code === "UND_ERR_CONNECT_TIMEOUT" || code === "UND_ERR_HEADERS_TIMEOUT" ? "timeout" : code;
  }
  return null;
}

/** A path reduced to a template: `/collections/memories_hot/points/<uuid>?wait=true` -> `/collections/memories_hot/points/:x`. */
export function pathTemplate(path: string): string {
  const bare = path.split(/[?#]/, 1)[0];
  return bare
    .split("/")
    .map((seg) => (seg === "" || /^[a-z][a-z0-9_]{0,63}$/.test(seg) ? seg : ":x"))
    .join("/");
}

/**
 * An error from a store or gateway whose message is built from the fixed vocabulary only.
 * `status` (HTTP) and `code` (SQLSTATE or errno) are kept for callers that classify.
 */
export class BackendError extends Error {
  readonly failure: string;
  readonly status?: number;
  readonly code?: string;
  constructor(readonly transport: string, readonly operation: string, source: unknown, message?: string) {
    const failure = failureClass(source);
    super(message ?? `${transport} ${operation} failed (${failure})`);
    this.name = "BackendError";
    this.failure = failure;
    const s = source as { status?: unknown; code?: unknown; cause?: { code?: unknown } } | null;
    if (typeof s?.status === "number") this.status = s.status;
    const code = typeof s?.code === "string" ? s.code : typeof s?.cause?.code === "string" ? s.cause.code : undefined;
    if (code !== undefined && codeOf(code) !== null) this.code = code;
  }
}

/** The one-line, fixed-vocabulary description of a remote failure, for logs and results. */
export function safeBackendError(err: unknown, transport?: string, operation?: string): string {
  if (err instanceof BackendError) return err.message;
  const failure = failureClass(err);
  if (transport === undefined) return failure;
  return `${transport}${operation ? ` ${operation}` : ""} failed (${failure})`;
}

/** Throw-ready error for an HTTP answer that is not ok; its body is cancelled unread. */
export async function httpError(
  transport: string,
  operation: string,
  response: { status: number; body?: { cancel?: () => Promise<void> } | null },
  message?: string,
): Promise<BackendError> {
  try {
    await response.body?.cancel?.();
  } catch {
    // nothing to discard
  }
  return new BackendError(transport, operation, { status: response.status }, message);
}

/** The source of a `malformed answer` BackendError; the HTTP status is kept when known. */
function malformedSource(status?: number): object {
  return typeof status === "number" ? { [MALFORMED]: true, status } : { [MALFORMED]: true };
}

/** Throw-ready error for an answer that came back but cannot be used: class `malformed answer`. */
export function malformedAnswer(transport: string, operation: string, status?: number, message?: string): BackendError {
  return new BackendError(transport, operation, malformedSource(status), message);
}

// ---------------------------------------------------------------------------
// A credential carried as DATA in a well-formed answer
// ---------------------------------------------------------------------------
// A shape check cannot stop this: an agent card's `name`, a memory's `content`, a job's
// output and a row's text cell are strings of the right type, and a remote that was sent
// a credential can put it there. So one more rule sits at every place a successful answer
// leaves a backend (readJsonAnswer, the A2A gateway transport, the PostgreSQL pool): an
// answer that contains a credential this process holds is refused WHOLE, with the fixed
// class `credential in answer`. Nothing of it is returned, logged or quoted.
//
// "Holds" is every credential of src/secret-env.ts (from the environment or a file, read
// live) plus any value a caller registered with holdCredential (a key handed to a
// transport in its configuration, a pool's password). Every held credential is looked for
// in every answer, whichever backend it was sent to: Qdrant must not hand back the A2A key
// either.
//
// A credential is looked for raw (any letter case), URL-encoded (percent form, and `+` for
// a space), as hexadecimal, as the text of a JSON string, and as base64 or base64url at any
// byte alignment inside a longer value. A number is compared as its digits, and a body is
// compared as text too, before parsing. Strings are compared after JSON parsing, so `\u`
// escapes in the body make no difference. NOT covered, by design: a credential shorter
// than 8 characters (it would match ordinary text), one split across fields, and any other
// transformation (reversed, compressed, encrypted, encoded twice).

/** Credentials shorter than this are not looked for: they would match ordinary text. */
export const MIN_ECHO_CREDENTIAL_LENGTH = 8;

const registered = new Set<string>();

/**
 * Add a credential that is not one of src/secret-env.ts's settings to the held set: a key
 * a transport was constructed with, a pool's password. Idempotent; ignores anything that
 * is not a string of at least MIN_ECHO_CREDENTIAL_LENGTH characters.
 */
export function holdCredential(value: unknown): void {
  if (typeof value === "string" && value.length >= MIN_ECHO_CREDENTIAL_LENGTH) registered.add(value);
}

interface Needles {
  /** Compared against the lower-cased string. */
  folded: string[];
  /** Compared as they are (base64 is case-sensitive). */
  exact: string[];
}

const needleCache = new Map<string, Needles>();

function needlesOf(credential: string): Needles {
  const cached = needleCache.get(credential);
  if (cached !== undefined) return cached;
  const bytes = Buffer.from(credential, "utf8");
  const percent = encodeURIComponent(credential);
  const strict = percent.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`);
  const folded = new Set<string>();
  for (const form of [
    credential,
    percent,
    strict,
    percent.replace(/%20/g, "+"),
    strict.replace(/%20/g, "+"),
    bytes.toString("hex"),
    JSON.stringify(credential).slice(1, -1),
  ]) folded.add(form.toLowerCase());
  const exact = new Set<string>();
  for (let offset = 0; offset < 3; offset++) {
    // The characters of the base64 text that depend on the credential's bytes alone,
    // when it starts `offset` bytes into a 3-byte group of a longer value.
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64");
    const core = encoded.slice(Math.ceil((offset * 8) / 6), Math.floor(((offset + bytes.length) * 8) / 6));
    if (core.length < MIN_ECHO_CREDENTIAL_LENGTH) continue;
    exact.add(core);
    exact.add(core.replace(/\+/g, "-").replace(/\//g, "_"));
  }
  const needles = { folded: [...folded], exact: [...exact] };
  needleCache.set(credential, needles);
  return needles;
}

function heldNeedles(sent: readonly unknown[]): Needles[] {
  const held = new Set<string>(registered);
  for (const v of heldSecretValues()) held.add(v);
  for (const v of sent) if (typeof v === "string") held.add(v);
  const out: Needles[] = [];
  for (const credential of held) {
    if (credential.length >= MIN_ECHO_CREDENTIAL_LENGTH) out.push(needlesOf(credential));
  }
  return out;
}

function textEchoes(text: string, needles: readonly Needles[]): boolean {
  if (text.length < MIN_ECHO_CREDENTIAL_LENGTH) return false;
  const folded = text.toLowerCase();
  for (const n of needles) {
    for (const f of n.folded) if (folded.includes(f)) return true;
    for (const e of n.exact) if (text.includes(e)) return true;
  }
  return false;
}

/** Nesting deeper than this is refused unread: no answer the stores give is that deep. */
const MAX_ANSWER_DEPTH = 64;

function valueEchoes(value: unknown, needles: readonly Needles[], depth: number): boolean {
  if (typeof value === "string") return textEchoes(value, needles);
  // A credential that is all digits can come back as a number (a score, a count): a
  // number is compared as the digits it is written with.
  if (typeof value === "number" || typeof value === "bigint") return textEchoes(String(value), needles);
  if (value === null || typeof value !== "object") return false;
  if (depth > MAX_ANSWER_DEPTH) return true;
  if (value instanceof Uint8Array) {
    const b = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    return textEchoes(b.toString("utf8"), needles) || textEchoes(b.toString("latin1"), needles);
  }
  if (value instanceof Date) return false;
  if (Array.isArray(value)) return value.some((v) => valueEchoes(v, needles, depth + 1));
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (textEchoes(k, needles) || valueEchoes(v, needles, depth + 1)) return true;
  }
  return false;
}

/**
 * True when `value` (a parsed answer: any nesting of objects, arrays, strings and bytes)
 * contains a credential this process holds, or one of `sent` (the credentials that went
 * out with this request), raw or in one of the covered encodings. Object keys are read too.
 */
export function echoesCredential(value: unknown, sent: readonly unknown[] = []): boolean {
  const needles = heldNeedles(sent);
  return needles.length > 0 && valueEchoes(value, needles, 0);
}

/**
 * The same question of a body's own text, before parsing. It is asked as well as
 * echoesCredential, not instead of it: the text holds what parsing changes (a number of
 * more digits than a double keeps is rounded by JSON.parse), the parsed value holds what
 * the text hides (`\u` escapes).
 */
export function bodyTextEchoesCredential(text: string, sent: readonly unknown[] = []): boolean {
  const needles = heldNeedles(sent);
  return needles.length > 0 && textEchoes(text, needles);
}

/** The source of a `credential in answer` BackendError; the HTTP status is kept when known. */
function echoedSource(status?: number): object {
  return typeof status === "number" ? { [ECHOED]: true, status } : { [ECHOED]: true };
}

/** Throw-ready error for a well-formed answer that carries a held credential. */
export function credentialInAnswer(transport: string, operation: string, status?: number, message?: string): BackendError {
  return new BackendError(transport, operation, echoedSource(status), message);
}

const reading = new AsyncLocalStorage<true>();

/**
 * Run `fn` with the rule off for what the stores answer (Qdrant and PostgreSQL): a memory that holds a credential can only be
 * removed by somebody who may read it. For the operator's command forget-by-id-cli.ts alone, which prints no stored text.
 * The answers of Ollama, a gateway or any other service are refused as always.
 */
export function readingHeldCredentials<T>(fn: () => Promise<T>): Promise<T> {
  return reading.run(true, fn);
}

/** Anything with a Response's body readers (a fetch Response, or a test's stand-in). */
export interface AnswerLike {
  status?: number;
  text?: () => Promise<string>;
  json?: () => Promise<unknown>;
}

/**
 * THE boundary for a successful answer's body: read, parse and (with `accept`) check its
 * shape, or throw a BackendError. Nothing of the body survives a failure:
 *   - a read that fails on the transport (reset, timeout) keeps that class;
 *   - a body that does not parse (its SyntaxError quotes the body), a checker that
 *     returns anything but true, or a checker that throws, is `malformed answer`;
 *   - a well-formed body that carries a held credential as data is `credential in answer`.
 * `message` builds the error text from the failure class (fixed vocabulary only).
 */
export async function readJsonAnswer<T = unknown>(
  transport: string,
  operation: string,
  response: AnswerLike,
  accept?: (value: unknown) => boolean,
  message?: (failure: string) => string,
): Promise<T> {
  const status = typeof response.status === "number" ? response.status : undefined;
  const fail = (source: unknown): BackendError => {
    const e = new BackendError(transport, operation, source);
    return message ? new BackendError(transport, operation, source, message(e.failure)) : e;
  };
  let value: unknown;
  let bodyText: string | undefined;
  try {
    if (typeof response.text === "function") {
      bodyText = await response.text();
      value = JSON.parse(bodyText);
    } else if (typeof response.json === "function") value = await response.json();
    else throw new TypeError("no body reader");
  } catch (e) {
    const cls = failureClass(e);
    // Only the class is carried over (failureClass reads code, name and cause.code).
    throw fail(cls === "error" ? malformedSource(status) : e);
  }
  if (accept !== undefined) {
    let ok = false;
    try {
      ok = accept(value) === true;
    } catch {
      ok = false;
    }
    if (!ok) throw fail(malformedSource(status));
  }
  const lifted = transport === "Qdrant" && reading.getStore() === true;
  if (!lifted && (echoesCredential(value) || (bodyText !== undefined && bodyTextEchoesCredential(bodyText)))) {
    throw fail(echoedSource(status));
  }
  return value as T;
}

// ---------------------------------------------------------------------------
// Qdrant: the shape of each answer the stores' callers rely on
// ---------------------------------------------------------------------------
// A field a caller reads as an id, a score, a count, a status or a list must be exactly
// that, so the remote's text cannot travel in it. A point's payload is stored data and is
// returned as data (any JSON object); only its container type is checked.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLLECTION_STATUSES = new Set(["green", "yellow", "grey", "red"]);
const UPDATE_STATUSES = new Set(["acknowledged", "completed", "wait_timeout"]);
const ENVELOPE_STATUSES = new Set(["ok", "accepted", "acknowledged"]);

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isCount = (v: unknown): boolean => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isOptCount = (v: unknown): boolean => v === undefined || v === null || isCount(v);
const isNumberArray = (v: unknown): boolean => Array.isArray(v) && v.every((n) => typeof n === "number");

/** A Qdrant point id: a UUID or an unsigned integer. */
export function isQdrantPointId(v: unknown): boolean {
  return (typeof v === "string" && UUID.test(v)) || isCount(v);
}

function isVector(v: unknown): boolean {
  if (v === undefined || v === null || isNumberArray(v)) return true;
  // Named vectors: name -> dense array, multi-vector, or sparse {indices, values}.
  return isObject(v) && Object.values(v).every((x) =>
    isNumberArray(x) || (Array.isArray(x) && x.every(isNumberArray)) ||
    (isObject(x) && isNumberArray(x.indices) && isNumberArray(x.values)));
}

function isPoint(p: unknown, scored: boolean): boolean {
  // An absent id carries no text; a present one must be an id.
  if (!isObject(p) || !(p.id === undefined || isQdrantPointId(p.id))) return false;
  if (!(p.payload === undefined || p.payload === null || isObject(p.payload))) return false;
  if (!isVector(p.vector)) return false;
  if (scored ? !(typeof p.score === "number" && Number.isFinite(p.score)) : !(p.score === undefined || typeof p.score === "number")) return false;
  return p.version === undefined || isCount(p.version);
}

function isOperation(r: unknown): boolean {
  return isObject(r) && isOptCount(r.operation_id) && (r.status === undefined || (typeof r.status === "string" && UPDATE_STATUSES.has(r.status)));
}

function qdrantResultOk(method: string, segs: string[], r: unknown): boolean {
  if (segs[0] !== "collections") return true; // not an endpoint the stores call: envelope only
  const m = method.toUpperCase();
  if (segs.length === 1) {
    return isObject(r) && Array.isArray(r.collections) && r.collections.every((c) => isObject(c) && typeof c.name === "string");
  }
  if (segs.length === 2) {
    if (m !== "GET") return typeof r === "boolean";
    return isObject(r) &&
      isOptCount(r.points_count) && isOptCount(r.vectors_count) && isOptCount(r.indexed_vectors_count) && isOptCount(r.segments_count) &&
      (r.status === undefined || (typeof r.status === "string" && COLLECTION_STATUSES.has(r.status))) &&
      (r.config === undefined || isObject(r.config)) && (r.payload_schema === undefined || isObject(r.payload_schema));
  }
  if (segs[2] === "index") return isOperation(r);
  if (segs[2] !== "points") return true;
  if (segs.length === 3) {
    if (m === "POST") return Array.isArray(r) && r.every((p) => isPoint(p, false)); // retrieve by ids
    return isOperation(r); // upsert
  }
  const op = segs[3];
  if (segs.length === 4) {
    switch (op) {
      case "search":
      case "recommend":
      case "discover":
        return Array.isArray(r) && r.every((p) => isPoint(p, true));
      case "scroll":
        return isObject(r) && Array.isArray(r.points) && r.points.every((p) => isPoint(p, false)) &&
          (r.next_page_offset === undefined || r.next_page_offset === null || isQdrantPointId(r.next_page_offset));
      case "query":
        return isObject(r) && Array.isArray(r.points) && r.points.every((p) => isPoint(p, false));
      case "count":
        return isObject(r) && isCount(r.count);
      case "delete":
      case "payload":
      case "vectors":
        return isOperation(r);
      default:
        // GET /collections/{c}/points/{id}: the point, or null when absent.
        return m === "GET" ? r === null || isPoint(r, false) : isOperation(r);
    }
  }
  if (op === "payload" || op === "vectors") return isOperation(r); // .../payload/delete, .../payload/clear
  return Array.isArray(r); // batch endpoints
}

/**
 * True when `body` is a well-formed 2xx answer of Qdrant to `method path`: the envelope
 * (`status`, `time`) and, when present, the `result` of that operation's shape.
 */
export function qdrantAnswerOk(method: string, path: string, body: unknown): boolean {
  if (!isObject(body)) return false;
  if (!(body.status === undefined || (typeof body.status === "string" && ENVELOPE_STATUSES.has(body.status)))) return false;
  if (!(body.time === undefined || typeof body.time === "number")) return false;
  if (body.result === undefined) return true; // callers default an absent result
  const segs = path.split(/[?#]/, 1)[0].split("/").filter((s) => s !== "");
  return qdrantResultOk(method, segs, body.result);
}

/**
 * A successful Qdrant answer, read through the boundary and checked against the shape of
 * `method path`. The error keeps the prefix `Qdrant error: <status> ` callers test for:
 * `Qdrant error: 200 malformed answer (POST /collections/:x/points/search)`.
 */
export function readQdrantAnswer<T = unknown>(method: string, path: string, response: AnswerLike): Promise<T> {
  const op = `${method} ${pathTemplate(path)}`;
  return readJsonAnswer<T>("Qdrant", op, response, (v) => qdrantAnswerOk(method, path, v),
    (failure) => `Qdrant error: ${response.status ?? 0} ${failure} (${op})`);
}

const GUARDED = Symbol.for("bulletproof-memory.backend-error.guarded");

type Queryable = { query: (...args: any[]) => any; [GUARDED]?: true };

/**
 * True when a pg result carries a held credential in any part a caller can read: a cell
 * (`rows`), the command tag (`command`, and `rowCount`, the number that ends it), `oid`,
 * or a column name (`fields`). Several statements in one query answer an array of results.
 */
function pgAnswerEchoes(answer: unknown): boolean {
  if (Array.isArray(answer)) return answer.some(pgAnswerEchoes);
  if (answer === null || typeof answer !== "object") return echoesCredential(answer);
  const a = answer as { rows?: unknown; rowCount?: unknown; command?: unknown; oid?: unknown; fields?: unknown };
  const names = Array.isArray(a.fields) ? a.fields.map((f) => (f as { name?: unknown } | null)?.name) : a.fields;
  return echoesCredential([a.rows, a.rowCount, a.command, a.oid, names]);
}

function guardQuery(target: Queryable, transport: string): void {
  if (target[GUARDED]) return;
  const original = target.query.bind(target);
  target.query = (...args: any[]) => {
    const r = original(...args);
    return r && typeof r.then === "function"
      ? r.then(
          (answer: unknown) => {
            // Rows are stored data, and a server that was sent the password can answer
            // with it in a cell, or in the command tag a caller reads as rowCount.
            if (reading.getStore() !== true && pgAnswerEchoes(answer)) throw credentialInAnswer(transport, "query");
            return answer;
          },
          (e: unknown) => { throw new BackendError(transport, "query", e); },
        )
      : r;
  };
  target[GUARDED] = true;
}

/**
 * Make every promise rejection of a pg Pool (pool.query, pool.connect, and the query of
 * each client it hands out) a BackendError: the driver's message, which can quote the
 * server and so the password it received, is dropped at the driver boundary. The code
 * (SQLSTATE or errno) is kept. A result that carries a held credential in its rows, its
 * command tag, its row count, its oid or a column name (the pool's
 * own password included) is refused the same way, class `credential in answer`.
 * Idempotent; accepts a fake with the same shape.
 */
export function guardPgPool<P>(pool: P, transport = "postgres"): P {
  const p = pool as unknown as Queryable & { connect?: (...a: any[]) => any };
  if (p === null || typeof p !== "object" || p[GUARDED]) return pool;
  holdCredential((p as { options?: { password?: unknown } }).options?.password);
  if (typeof p.query === "function") guardQuery(p, transport);
  if (typeof p.connect === "function") {
    const connect = p.connect.bind(p);
    p.connect = (...args: any[]) => {
      if (args.length > 0) return connect(...args); // callback style: not used here
      return Promise.resolve(connect()).then(
        (client: Queryable) => {
          if (client && typeof client.query === "function") guardQuery(client, transport);
          return client;
        },
        (e: unknown) => { throw new BackendError(transport, "connect", e); },
      );
    };
  }
  p[GUARDED] = true;
  return pool;
}

/** The part of a pg client that a caller uses. */
interface PgClient { query: (...args: any[]) => Promise<any>; release: (broken?: Error | boolean) => void }
/** A client of the pool. Once it got no answer in time nothing more is sent on it, a ROLLBACK included, and the pool drops it. */
export async function pgClient<C extends PgClient>(pool: { connect(): Promise<C> }): Promise<Pick<C, "query" | "release">> {
  const client = await pool.connect();
  let silent: Error | undefined;
  const query = async (...args: any[]): Promise<any> => {
    if (silent) throw silent;
    try { return await client.query(...args); }
    catch (err) { if (failureClass(err) === "timeout") silent = err as Error; throw err; }
  };
  return { query: query as C["query"], release: ((broken?: Error | boolean) => client.release(broken ?? silent)) as C["release"] };
}
