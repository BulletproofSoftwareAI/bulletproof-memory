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
//   - `timeout` (an abort or timeout), else `error`.
//
// A response body is never read on an error path: it is cancelled unread.
//
// This module imports nothing, so every module (degradation-detail.ts included) can use it.

/** The failure class of anything thrown or returned by a remote: fixed vocabulary only. */
export function failureClass(err: unknown): string {
  if (err instanceof BackendError) return err.failure;
  const e = err as { code?: unknown; status?: unknown; statusCode?: unknown; name?: unknown; cause?: unknown } | null;
  if (e === null || typeof e !== "object") return "error";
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
