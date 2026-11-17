// Degradation detail classifier — the ONE place a failure is turned into text that
// leaves this process.
//
// Why a module of its own: every producer of a DegradedComponent.detail (the COLD-tier
// pool in postgres-cold.ts, and the HOT/WARM/graph-first/coactivation/rerank paths in
// index.ts) must use the SAME sanitiser, and those two modules cannot import each other
// without a cycle. This module imports only src/backend-error.ts, which imports nothing.
//
// Threat model (CISO-F1/F2/F5/F6): `degraded[]` is returned to the caller verbatim by the
// MCP gateway ("upstream results are NOT rewritten"), so a `detail` reaches remote clients
// over the internet. Raw driver text is hostile for that purpose — pg alone will volunteer
// `password authentication failed for user "X"`, `database "X" does not exist`,
// `relation "memory.memories_cold" does not exist` and `no pg_hba.conf entry for host
// "<internal-ip>"`, and Qdrant embeds its raw response body in the thrown message.
//
// A denylist that strips known-bad shapes fails OPEN on everything it has not seen. So the
// remote-visible detail is an ALLOWLIST: a closed set of classifiers derived from structured
// signals (Node error codes, pg SQLSTATE, HTTP status), never from the message text.
//
// Since final-review round 2 the operator's stderr line is classified too (rawErrorMessage
// below delegates to src/backend-error.ts, which imports nothing): a remote that received a
// credential can echo it in its own text, so no message text is printed anywhere.

import { failureClass } from "./backend-error.js";

/**
 * The complete set of values a DegradedComponent.detail may ever take.
 *
 * Error-derived classifiers:
 *   connection_refused — the endpoint actively refused the connection
 *   auth_failed        — credentials/permissions rejected
 *   timeout            — the call exceeded its budget or the peer never answered
 *   not_configured     — this host has no such dependency (missing required config)
 *   host_unreachable   — DNS/route failure: the endpoint could not be addressed
 *   upstream_error     — anything else. The catch-all; NEVER the raw message.
 *
 * Rerank gate states — already a closed set produced by applyRerank, passed through
 * sanitizeDetail so that every detail in the response comes from this one list:
 *   gate_unknown · gate_tripped · scorer_unavailable · scorer_empty · partial_budget ·
 *   budget_exhausted · scorer_busy
 *
 * The two budget classifiers describe a reranker that is UP and answering correctly but
 * cannot score the whole candidate pool inside RERANK_TIMEOUT_MS at this host's measured
 * throughput: `partial_budget` = only the top-N that fit were reranked, `budget_exhausted`
 * = not even one document fits, so no request was sent at all. Both are a real loss of
 * ranking quality and must be visible; neither is a failure of the service.
 *
 * `scorer_busy` is the same KIND of fact about capacity rather than health: a rerank was
 * already in flight, and on a CPU cross-encoder a second concurrent request does not run
 * in parallel — it interleaves until both miss the budget and both strand a job on the
 * CPU. So the arriving recall is answered from first-stage ranking instead. Nothing failed.
 *
 * `scorer_empty` is a genuine scorer FAILURE that the transport cannot see: HTTP 200 with a
 * body that scores no document at all. It returns an array (so it is not the null that
 * `scorer_unavailable` classifies) yet nothing in it can rank anything, and calling that a
 * budget problem would blame this host's capacity for the service's broken answer.
 */
export const DEGRADATION_DETAILS = [
  "connection_refused",
  "auth_failed",
  "timeout",
  "not_configured",
  "host_unreachable",
  "upstream_error",
  "gate_unknown",
  "gate_tripped",
  "scorer_unavailable",
  "scorer_empty",
  "scorer_busy",
  "partial_budget",
  "budget_exhausted",
] as const;

export type DegradationDetail = (typeof DEGRADATION_DETAILS)[number];

const DETAIL_SET: ReadonlySet<string> = new Set<string>(DEGRADATION_DETAILS);

/** Belt-and-braces bound. The closed set is far shorter; this survives someone widening it. */
export const DETAIL_MAX_CHARS = 64;

/** CISO-F6: CR/LF/NUL/DEL cannot be allowed to forge a line in any log that records a detail. */
const CONTROL_CHARS_RE = /[\r\n\u0000-\u001f\u007f]/g;

/**
 * Final guard on any value about to be published as a `detail`.
 *
 * Strips control characters, bounds the length, then enforces membership of
 * DEGRADATION_DETAILS. Anything not in the set collapses to `upstream_error`, so no
 * caller — present or future — can leak free text through this field even by mistake.
 */
export function sanitizeDetail(value: unknown): DegradationDetail {
  if (typeof value !== "string") return "upstream_error";
  const cleaned = value.replace(CONTROL_CHARS_RE, "").slice(0, DETAIL_MAX_CHARS);
  return DETAIL_SET.has(cleaned) ? (cleaned as DegradationDetail) : "upstream_error";
}

/** Node/libuv syscall codes → classifier. */
const CODE_MAP: Readonly<Record<string, DegradationDetail>> = {
  ECONNREFUSED: "connection_refused",
  ECONNRESET: "upstream_error",
  ETIMEDOUT: "timeout",
  ETIME: "timeout",
  ESOCKETTIMEDOUT: "timeout",
  ENOTFOUND: "host_unreachable",
  EAI_AGAIN: "host_unreachable",
  EHOSTUNREACH: "host_unreachable",
  ENETUNREACH: "host_unreachable",
  EHOSTDOWN: "host_unreachable",
  EACCES: "auth_failed",
};

/** AbortSignal.timeout() and fetch produce these instead of a syscall code. */
const NAME_MAP: Readonly<Record<string, DegradationDetail>> = {
  TimeoutError: "timeout",
  AbortError: "timeout",
};

function fromHttpStatus(status: number): DegradationDetail {
  if (status === 401 || status === 403 || status === 407) return "auth_failed";
  if (status === 408 || status === 504) return "timeout";
  return "upstream_error";
}

function readString(obj: Record<string, unknown>, key: string): string | null {
  const v = obj[key];
  return typeof v === "string" && v.length > 0 ? v : null;
}

function readNumber(obj: Record<string, unknown>, key: string): number | null {
  const v = obj[key];
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/**
 * Classify a thrown value into a remote-safe detail.
 *
 * Structured signals ONLY, in order: Node/libuv `code`, DOMException `name`, pg SQLSTATE
 * (class 28 = invalid authorization specification), HTTP `status`/`statusCode`. The
 * message is never inspected and never returned — an unrecognised failure is
 * `upstream_error`, and the operator reads the real message on stderr.
 */
export function classifyFailure(err: unknown): DegradationDetail {
  if (err === null || typeof err !== "object") return "upstream_error";
  const e = err as Record<string, unknown>;

  const code = readString(e, "code");
  if (code !== null) {
    // pg surfaces SQLSTATE in the same `code` field as libuv surfaces syscall codes.
    // Class 28 (28000 invalid_authorization_specification, 28P01 invalid_password).
    if (/^28[0-9A-Z]{3}$/.test(code)) return "auth_failed";
    const mapped = CODE_MAP[code];
    if (mapped !== undefined) return mapped;
  }

  const name = readString(e, "name");
  if (name !== null && NAME_MAP[name] !== undefined) return NAME_MAP[name];

  const status = readNumber(e, "status") ?? readNumber(e, "statusCode");
  if (status !== null) return fromHttpStatus(status);

  return "upstream_error";
}

/**
 * The operator's stderr text for a failure: since final-review round 2 a fixed class
 * (src/backend-error.ts: HTTP status, SQLSTATE, errno code, timeout, error), never the
 * message, which a remote that received a credential can fill with it.
 */
export function rawErrorMessage(err: unknown): string {
  return failureClass(err);
}
