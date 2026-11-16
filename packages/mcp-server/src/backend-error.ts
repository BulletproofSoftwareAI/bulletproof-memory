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
//   - `timeout` (an abort or timeout), else `error`.
//
// A response body is never read on an error path: it is cancelled unread. A SUCCESSFUL
// body is read and parsed only by readJsonAnswer (and, for Qdrant, readQdrantAnswer), the
// one guarded boundary: a parse error's text quotes the body (`Unexpected token 'S',
// "Sk-0123"...`), and a body of the wrong shape puts the remote's text where the caller
// expects an id, a count or a status. Both become a BackendError of class
// `malformed answer`; nothing of the body is kept.
//
// This module imports nothing, so every module (degradation-detail.ts included) can use it.

const MALFORMED = Symbol.for("bulletproof-memory.backend-error.malformed");

/** The failure class of anything thrown or returned by a remote: fixed vocabulary only. */
export function failureClass(err: unknown): string {
  if (err instanceof BackendError) return err.failure;
  const e = err as { code?: unknown; status?: unknown; statusCode?: unknown; name?: unknown; cause?: unknown; [MALFORMED]?: unknown } | null;
  if (e === null || typeof e !== "object") return "error";
  if (e[MALFORMED] === true) return "malformed answer";
  if (e instanceof SyntaxError) return "malformed answer"; // JSON.parse / res.json(): its text quotes the body
  for (const s of [e.status, e.statusCode]) {
    if (typeof s === "number" && Number.isInteger(s) && s >= 100 && s <= 599) return `HTTP ${s}`;
  }
  const code = codeOf(e.code) ?? codeOf((e.cause as { code?: unknown } | null | undefined)?.code);
  if (code !== null) return code;
  if (e.name === "AbortError" || e.name === "TimeoutError") return "timeout";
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
 *     returns anything but true, or a checker that throws, is `malformed answer`.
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
  try {
    if (typeof response.text === "function") value = JSON.parse(await response.text());
    else if (typeof response.json === "function") value = await response.json();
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

function guardQuery(target: Queryable, transport: string): void {
  if (target[GUARDED]) return;
  const original = target.query.bind(target);
  target.query = (...args: any[]) => {
    const r = original(...args);
    return r && typeof r.then === "function"
      ? r.then(undefined, (e: unknown) => { throw new BackendError(transport, "query", e); })
      : r;
  };
  target[GUARDED] = true;
}

/**
 * Make every promise rejection of a pg Pool (pool.query, pool.connect, and the query of
 * each client it hands out) a BackendError: the driver's message, which can quote the
 * server and so the password it received, is dropped at the driver boundary. The code
 * (SQLSTATE or errno) is kept. Idempotent; accepts a fake with the same shape.
 */
export function guardPgPool<P>(pool: P, transport = "postgres"): P {
  const p = pool as unknown as Queryable & { connect?: (...a: any[]) => any };
  if (p === null || typeof p !== "object" || p[GUARDED]) return pool;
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
