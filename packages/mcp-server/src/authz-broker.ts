// src/authz-broker.ts — the Bulletproof authz broker (bulletproof-authz-broker, "AAB") as an
// optional grant source for consequential memory operations (OWASP Agent Memory Guard P2
// item 16; spec docs/specs/2026-12-21-amg-access-control-spec.md, "Grant source").
//
// Off unless BPM_AUTHZ=broker. Then every consequential operation (forget, bulk, rollback,
// quarantine, global_write, all_projects, admin) needs, on top of the native grant, a signed
// "allow" from the broker's POST /v1/decide for the calling agent's AAB principal:
//
//   bridge  the request's X-AAB-Principal header (contract aab-principal-v1)
//   stdio   this process's own signed principal (AAB_AGENT_KEY_FILE, src/aab-principal.ts)
//
// This is a port of the broker's PEP contract (aab/pep/client.py, v0.5.0): the decision
// counts only when its Ed25519 signature verifies against the pinned node key
// (AAB_NODE_ID, a did:key), its request_digest is the digest of this exact request, it is
// unexpired, and it asks for no obligation (this PEP fulfils none). Anything else, an
// unreachable broker, a timeout, a non-200 answer or a missing principal, is a deny.

import { createHash, createPublicKey, verify as edVerify } from "node:crypto";
import type { Operation } from "./access-control.js";

export const AAB_PRINCIPAL_HEADER_MAX_BYTES = 48_000;
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const ED25519_MULTICODEC = [0xed, 0x01];
const SIG_PREFIX = "ed25519:";
const CLASS_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/;
const INSTANCE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const VERSION_RE = /^sha256:[0-9a-f]{64}$/;
// The broker's reach host grammar (aab/grant.py _HOST_RE), without the wildcard.
const REACH_HOST_RE = /^[a-z0-9_]([a-z0-9_-]{0,62})?(\.[a-z0-9_]([a-z0-9_-]{0,62})?)*$/;

export interface BrokerConfig {
  url: string;
  token: string;
  nodeId: string;
  timeoutMs: number;
  /** resource.classification sent with every request (the grant's ceiling is checked against it). */
  classification: string;
}

/** null = broker off; {error} = BPM_AUTHZ=broker but unusable (every consequential call is refused). */
export type BrokerConfigState = BrokerConfig | { error: string } | null;

export function isBrokerConfig(s: BrokerConfigState): s is BrokerConfig {
  return s !== null && !("error" in s);
}

/** Read BPM_AUTHZ, AAB_URL, AAB_PEP_TOKEN (via `readToken`), AAB_NODE_ID, BPM_AUTHZ_TIMEOUT_MS, BPM_AUTHZ_CLASSIFICATION. */
export function loadBrokerConfig(env: NodeJS.ProcessEnv, readToken: () => string | undefined): BrokerConfigState {
  const mode = (env.BPM_AUTHZ ?? "").trim().toLowerCase();
  if (mode === "" || mode === "native") return null;
  if (mode !== "broker") return { error: `BPM_AUTHZ must be "native" or "broker", not "${mode}"` };
  const url = (env.AAB_URL ?? "").trim();
  let parsed: URL;
  try { parsed = new URL(url); } catch { return { error: "BPM_AUTHZ=broker needs AAB_URL (the broker's base URL)" }; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return { error: "AAB_URL must be http(s)" };
  if (parsed.username || parsed.password) return { error: "AAB_URL must not carry credentials" };
  // The PEP token is sent to `${url}/v1/decide` and nowhere else: a query or fragment would
  // turn that path into part of something else. (The includes() checks catch a bare `?` or `#`,
  // which leave search and hash empty.)
  if (parsed.search || parsed.hash || url.includes("?") || url.includes("#")) return { error: "AAB_URL must not carry a query or fragment" };
  if (parsed.protocol === "http:" && !/^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/.test(parsed.hostname)) {
    return { error: "AAB_URL must be https unless the broker is on loopback (the PEP token would travel unencrypted)" };
  }
  let token: string | undefined;
  try { token = readToken(); } catch (err) { return { error: err instanceof Error ? err.message : "AAB_PEP_TOKEN cannot be read" }; }
  if (!token) return { error: "BPM_AUTHZ=broker needs AAB_PEP_TOKEN (a broker token with the pep role)" };
  const nodeId = (env.AAB_NODE_ID ?? "").trim();
  try { publicKeyFromDidKey(nodeId); } catch { return { error: "AAB_NODE_ID must be the broker node's Ed25519 did:key (GET /v1/node)" }; }
  const t = Number((env.BPM_AUTHZ_TIMEOUT_MS ?? "").trim() || "1000");
  if (!Number.isInteger(t) || t < 50 || t > 30_000) return { error: "BPM_AUTHZ_TIMEOUT_MS must be an integer from 50 to 30000" };
  const classification = (env.BPM_AUTHZ_CLASSIFICATION ?? "").trim() || "internal";
  if (classification.length > 64) return { error: "BPM_AUTHZ_CLASSIFICATION is longer than 64 characters" };
  // Frozen: the operator's AAB_URL, read once at startup, is the only place the token goes.
  return Object.freeze({ url: url.replace(/\/+$/, ""), token, nodeId, timeoutMs: t, classification });
}

export function base58Decode(s: string): Buffer {
  let n = 0n;
  for (const ch of s) {
    const v = B58.indexOf(ch);
    if (v < 0) throw new Error("invalid base58");
    n = n * 58n + BigInt(v);
  }
  let hex = n === 0n ? "" : n.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  let zeros = 0;
  for (const ch of s) { if (ch !== "1") break; zeros++; }
  return Buffer.concat([Buffer.alloc(zeros), Buffer.from(hex, "hex")]);
}

export function publicKeyFromDidKey(did: string) {
  if (typeof did !== "string" || !did.startsWith("did:key:z") || did.length > 200) throw new Error("not a base58btc did:key");
  const raw = base58Decode(did.slice("did:key:z".length));
  if (raw.length !== 34 || raw[0] !== ED25519_MULTICODEC[0] || raw[1] !== ED25519_MULTICODEC[1]) throw new Error("not an Ed25519 did:key");
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.subarray(2).toString("base64url") }, format: "jwk" });
}

/**
 * The broker's canonical JSON (aab/canonical.py): keys sorted, no whitespace, UTF-8,
 * integers only (a float has no canonical form there). Throws on anything else.
 */
function byCodePoint(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

export function canonicalJson(v: unknown, depth = 0): string {
  if (depth > 64) throw new Error("value nested too deeply");
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) throw new Error("only integers have a canonical form");
    return String(v);
  }
  if (typeof v === "string") {
    if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(v)) throw new Error("lone surrogate");
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map((x) => canonicalJson(x, depth + 1)).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    // By code point, as Python's sort_keys does (UTF-16 order differs past U+FFFF).
    const keys = Object.keys(o).sort(byCodePoint);
    return `{${keys.map((k) => {
      if (o[k] === undefined) throw new Error("undefined has no canonical form");
      return `${JSON.stringify(k)}:${canonicalJson(o[k], depth + 1)}`;
    }).join(",")}}`;
  }
  throw new Error(`${typeof v} has no canonical form`);
}

export function canonicalDigest(v: unknown): string {
  return "sha256:" + createHash("sha256").update(canonicalJson(v), "utf8").digest("hex");
}

export interface AabPrincipal {
  agent_class: string;
  agent_version: string;
  agent_instance: string;
  identity: { scheme: "spiffe" | "did" | "agent-card"; subject: string; proof: string; card: Record<string, unknown> | null };
}

/** Decode an X-AAB-Principal header into the broker's Principal shape; null when it is not one. */
export function parsePrincipalHeader(header: string | undefined): AabPrincipal | null {
  if (typeof header !== "string" || header === "" || Buffer.byteLength(header) > AAB_PRINCIPAL_HEADER_MAX_BYTES) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(header)) return null;
  let doc: any;
  try { doc = JSON.parse(Buffer.from(header, "base64url").toString("utf8")); } catch { return null; }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  const keys = Object.keys(doc);
  if (keys.some((k) => !["agent_class", "agent_version", "agent_instance", "identity"].includes(k))) return null;
  const { agent_class: c, agent_version: v, agent_instance: i, identity: id } = doc;
  if (typeof c !== "string" || c.length < 1 || c.length > 128 || !CLASS_RE.test(c) || c.startsWith("unverified:")) return null;
  if (typeof v !== "string" || !VERSION_RE.test(v)) return null;
  if (typeof i !== "string" || i.length < 1 || i.length > 200 || !INSTANCE_RE.test(i) || i.startsWith("unverified:")) return null;
  if (!id || typeof id !== "object" || Array.isArray(id)) return null;
  if (Object.keys(id).some((k) => !["scheme", "subject", "proof", "card"].includes(k))) return null;
  if (!["spiffe", "did", "agent-card"].includes(id.scheme)) return null;
  if (typeof id.subject !== "string" || id.subject.length < 1 || id.subject.length > 512) return null;
  if (typeof id.proof !== "string" || id.proof.length < 1 || id.proof.length > 32_000) return null;
  const card = id.card ?? null;
  if (card !== null && (typeof card !== "object" || Array.isArray(card))) return null;
  return { agent_class: c, agent_version: v, agent_instance: i, identity: { scheme: id.scheme, subject: id.subject, proof: id.proof, card } };
}

/** What each operation is called at the broker: capability memory.<operation> and a verb. */
export const BROKER_ACTIONS: Readonly<Record<Operation, { verb: string; consequence: "read_only" | "reversible" | "irreversible" }>> = {
  read: { verb: "read", consequence: "read_only" },
  write: { verb: "create", consequence: "reversible" },
  verify: { verb: "update", consequence: "reversible" },
  forget: { verb: "delete", consequence: "irreversible" },
  bulk: { verb: "update", consequence: "irreversible" },
  rollback: { verb: "retire", consequence: "reversible" },
  quarantine: { verb: "review", consequence: "irreversible" },
  global_write: { verb: "create", consequence: "reversible" },
  all_projects: { verb: "read", consequence: "read_only" },
  admin: { verb: "invoke", consequence: "irreversible" },
};

/** The reach an operation that is not about one project states (rollback, quarantine review, admin tools, all projects). */
export const SERVER_REACH = "memory:server";

/**
 * The reach every decide request states, so one broker grant can cover both kinds of
 * operation. The broker denies a request without a reach when the grant lists any, and a
 * request with one when the grant lists none, so a reach is always sent:
 *   - one project: `memory:<project>.project` (lower case). The broker's only wildcard is a
 *     host suffix, so `memory:*.project` in a grant covers every project and
 *     `memory:alpha.project` one;
 *   - no single project, or every project (all_projects): `memory:server`.
 * null when the project name does not fit the broker's host grammar; the caller denies.
 */
export function memoryReach(project: string | undefined, operation?: Operation): string | null {
  if (!project || operation === "all_projects") return SERVER_REACH;
  const host = `${project.toLowerCase()}.project`;
  return host.length <= 290 && REACH_HOST_RE.test(host) ? `memory:${host}` : null;
}

/**
 * The /v1/decide body, exactly as the broker's model dumps it (aab/models.py
 * request_digest_body): every optional field present, null when unset. The digest
 * the broker signs is over this value, so the PEP sends it as is.
 */
export function buildDecideBody(principal: AabPrincipal, operation: Operation, target: string, project: string | undefined, classification: string): Record<string, unknown> {
  const act = BROKER_ACTIONS[operation];
  return {
    principal: {
      agent_class: principal.agent_class,
      agent_version: principal.agent_version,
      agent_instance: principal.agent_instance,
      identity: { scheme: principal.identity.scheme, subject: principal.identity.subject, proof: principal.identity.proof, card: principal.identity.card },
    },
    delegation_chain: [],
    action: { capability: `memory.${operation}`, verb: act.verb },
    resource: { id: `bulletproof-memory:${target}${project ? `:${project}` : ""}`.slice(0, 2048), classification },
    context: {
      reach: memoryReach(project, operation),
      requested_at: null,
      amount: null,
      currency: null,
      approval_id: null,
      derived_from: [],
      tainted: false,
      consequence: act.consequence,
    },
    surface: "a2a",
    mode: null,
  };
}

export interface BrokerVerdict {
  allowed: boolean;
  reason: string;
  decision_id?: string;
  /** "allow" | "deny" | "escalate" when the broker answered with a verified decision. */
  decision?: string;
  failClosed?: boolean;
}

const EXPIRY_TZ = /(Z|[+-]\d{2}:\d{2})$/;

/** Check a decision before acting on it (aab/pep/client.py verify_decision). Any failure is a deny. */
export function verifyDecision(raw: unknown, body: Record<string, unknown>, nodeId: string, nowMs: number = Date.now()): BrokerVerdict {
  const unverified = (why: string): BrokerVerdict => ({ allowed: false, reason: `decision failed verification (${why})` });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return unverified("not an object");
  const r = raw as Record<string, unknown>;
  if (r.node_id !== nodeId) return unverified("node_id is not the pinned node");
  const sig = r.signature;
  if (typeof sig !== "string" || !sig.startsWith(SIG_PREFIX)) return unverified("no signature");
  const sigBytes = Buffer.from(sig.slice(SIG_PREFIX.length), "base64url");
  if (sigBytes.length !== 64 || !/^[A-Za-z0-9_-]+$/.test(sig.slice(SIG_PREFIX.length))) return unverified("malformed signature");
  const { signature: _omit, ...unsigned } = r;
  let ok = false;
  try {
    ok = edVerify(null, Buffer.from(canonicalJson(unsigned), "utf8"), publicKeyFromDidKey(nodeId), sigBytes);
  } catch {
    ok = false;
  }
  if (!ok) return unverified("bad signature");
  let expected: string;
  try { expected = canonicalDigest(body); } catch { return unverified("request has no canonical form"); }
  if (r.request_digest !== expected) return unverified("decision is for another request");
  const exp = typeof r.expires_at === "string" && EXPIRY_TZ.test(r.expires_at) ? Date.parse(r.expires_at) : Number.NaN;
  if (!Number.isFinite(exp)) return unverified("no expiry");
  if (nowMs >= exp) return unverified("expired");
  const decision = r.decision;
  if (decision !== "allow" && decision !== "deny" && decision !== "escalate") return unverified("unknown verdict");
  const id = typeof r.decision_id === "string" ? r.decision_id : undefined;
  const reason = typeof r.reason === "string" ? r.reason.slice(0, 300) : "";
  if (decision === "allow") {
    const obligations = Array.isArray(r.obligations) ? r.obligations : r.obligations == null ? [] : null;
    if (obligations === null || obligations.length > 0) {
      return { allowed: false, reason: "obligation cannot be fulfilled", decision: "allow", ...(id ? { decision_id: id } : {}) };
    }
    return { allowed: true, reason, decision, ...(id ? { decision_id: id } : {}) };
  }
  return { allowed: false, reason: reason || decision, decision, ...(id ? { decision_id: id } : {}) };
}

/**
 * Ask the broker. Never throws; every failure is a deny (fail closed).
 * The PEP token (read from AAB_PEP_TOKEN or AAB_PEP_TOKEN_FILE) goes only to the operator's
 * AAB_URL + "/v1/decide", validated by loadBrokerConfig (https, or http to loopback). Callers
 * supply only the principal header, target and project, which go in the body, never in the
 * URL. Redirects are not followed, so the token cannot be forwarded elsewhere.
 */
export async function brokerDecide(
  cfg: BrokerConfig,
  principalHeader: string | undefined,
  operation: Operation,
  target: string,
  project: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<BrokerVerdict> {
  const principal = parsePrincipalHeader(principalHeader);
  if (!principal) {
    return { allowed: false, reason: principalHeader ? "X-AAB-Principal is not a valid AAB principal" : "no AAB principal (X-AAB-Principal on the bridge, AAB_AGENT_KEY_FILE over stdio)" };
  }
  if (memoryReach(project, operation) === null) {
    return { allowed: false, reason: `project name ${JSON.stringify(project)} cannot be stated as a broker reach (letters, digits, _ and - in dot-separated labels)` };
  }
  const body = buildDecideBody(principal, operation, target, project, cfg.classification);
  let res: Response;
  try {
    res = await fetchImpl(`${cfg.url}/v1/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.token}` },
      body: canonicalJson(body),
      redirect: "manual",
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "error";
    return { allowed: false, reason: `broker unavailable (${name})`, failClosed: true };
  }
  if (res.status >= 500 || res.status === 401 || res.status === 403 || res.status === 429) {
    await res.body?.cancel().catch(() => {});
    return { allowed: false, reason: `broker unavailable (HTTP ${res.status})`, failClosed: true };
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    return { allowed: false, reason: `request rejected by the broker (HTTP ${res.status})` };
  }
  let raw: unknown;
  try {
    const text = await res.text();
    if (text.length > 256 * 1024) return { allowed: false, reason: "decision failed verification (answer too large)" };
    raw = JSON.parse(text);
  } catch {
    return { allowed: false, reason: "decision failed verification (not JSON)" };
  }
  return verifyDecision(raw, body, cfg.nodeId);
}
