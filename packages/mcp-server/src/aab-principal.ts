/**
 * Signed caller identity for an A2A gateway governed by an Agent Authorization
 * Broker (bulletproof-authz-broker, "AAB").
 *
 * A gateway with AAB on refuses every invoke that does not carry
 * `X-AAB-Principal`: base64url(JSON) of the calling agent's principal, whose
 * identity is a did:key plus a short-lived proof-of-possession JWS signed by
 * that key. This module builds that header from an Ed25519 key file.
 *
 * Off unless AAB_AGENT_KEY_FILE is set. When it is set but unusable, the
 * signer is in an error state and every gateway call fails closed with that
 * error (the rest of the server is unaffected); it never silently sends an
 * unsigned request.
 *
 * Environment:
 *   AAB_AGENT_KEY_FILE   Ed25519 private key, PKCS#8 PEM (e.g. `aab keygen`), mode 0600
 *   AAB_AGENT_CLASS      the agent class this key is bound to in the AAB policy
 *   AAB_AGENT_INSTANCE   this process's instance id (default <class>-<pid>)
 *   AAB_AGENT_VERSION    sha256:<64 hex> digest of the agent definition (optional)
 *   AAB_AUDIENCE         the PDP audience the proof names (default "aab")
 *   AAB_PROOF_TTL_S      proof lifetime in seconds (default 120, max 300)
 */

import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";

export const AAB_PRINCIPAL_HEADER = "X-AAB-Principal";

// Same patterns as the broker's Principal model (aab/models.py).
const CLASS_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]*$/;
const INSTANCE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const VERSION_RE = /^sha256:[0-9a-f]{64}$/;
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const ED25519_MULTICODEC = Buffer.from([0xed, 0x01]);

export interface AabSigner {
  readonly did: string;
  readonly agentClass: string;
  readonly agentInstance: string;
  /** The header value for one request. `nowS` is for tests. */
  principalHeader(nowS?: number): string;
}

/** `null` = AAB signing not configured; `{error}` = configured but unusable. */
export type AabSignerState = AabSigner | { error: string } | null;

export function isAabSigner(s: AabSignerState): s is AabSigner {
  return s !== null && !("error" in s);
}

export function base58btc(data: Buffer): string {
  let n = BigInt("0x" + (data.length ? data.toString("hex") : "0"));
  let out = "";
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const byte of data) {
    if (byte !== 0) break;
    out = "1" + out;
  }
  return out;
}

function b64u(data: Buffer | string): string {
  return Buffer.from(data).toString("base64url");
}

/** JSON with sorted keys and compact separators, as the broker's signer writes it. */
function canonicalJson(value: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(value).sort()) sorted[k] = value[k];
  return JSON.stringify(sorted);
}

export function didKeyFromPrivate(key: KeyObject): string {
  const jwk = createPublicKey(key).export({ format: "jwk" }) as { kty?: string; crv?: string; x?: string };
  if (jwk.kty !== "OKP" || jwk.crv !== "Ed25519" || !jwk.x) {
    throw new Error("AAB key is not an Ed25519 key");
  }
  return "did:key:z" + base58btc(Buffer.concat([ED25519_MULTICODEC, Buffer.from(jwk.x, "base64url")]));
}

/** A compact EdDSA JWS over `claims`, byte-identical to aab.crypto.jws_sign_eddsa. */
export function signProof(key: KeyObject, claims: Record<string, unknown>): string {
  const h = b64u(canonicalJson({ alg: "EdDSA", typ: "JWT" }));
  const p = b64u(canonicalJson(claims));
  const sig = sign(null, Buffer.from(`${h}.${p}`, "ascii"), key);
  return `${h}.${p}.${b64u(sig)}`;
}

export function createAabSigner(opts: {
  key: KeyObject;
  agentClass: string;
  agentInstance: string;
  agentVersion: string;
  audience?: string;
  proofTtlS?: number;
}): AabSigner {
  if (!CLASS_RE.test(opts.agentClass) || opts.agentClass.length > 128) {
    throw new Error("AAB_AGENT_CLASS is not a valid agent class");
  }
  if (!INSTANCE_RE.test(opts.agentInstance) || opts.agentInstance.length > 200) {
    throw new Error("AAB_AGENT_INSTANCE is not a valid instance id");
  }
  if (!VERSION_RE.test(opts.agentVersion)) {
    throw new Error("AAB_AGENT_VERSION must be sha256:<64 lower-case hex>");
  }
  const ttl = opts.proofTtlS ?? 120;
  if (!Number.isInteger(ttl) || ttl < 10 || ttl > 300) {
    throw new Error("AAB_PROOF_TTL_S must be an integer from 10 to 300");
  }
  const did = didKeyFromPrivate(opts.key);
  const audience = opts.audience ?? "aab";
  return {
    did,
    agentClass: opts.agentClass,
    agentInstance: opts.agentInstance,
    principalHeader(nowS?: number): string {
      const now = nowS ?? Math.floor(Date.now() / 1000);
      const proof = signProof(opts.key, {
        iss: did,
        sub: did,
        aud: audience,
        iat: now,
        exp: now + ttl,
        agent_instance: opts.agentInstance,
      });
      const principal = {
        agent_class: opts.agentClass,
        agent_version: opts.agentVersion,
        agent_instance: opts.agentInstance,
        identity: { scheme: "did", subject: did, proof },
      };
      return b64u(JSON.stringify(principal));
    },
  };
}

/**
 * Build the signer from the environment. Never throws and never logs key
 * material: an unusable configuration comes back as `{ error }`.
 */
export function loadAabSignerFromEnv(env: NodeJS.ProcessEnv = process.env): AabSignerState {
  const keyFile = (env.AAB_AGENT_KEY_FILE ?? "").trim();
  if (!keyFile) return null;
  try {
    // Check the mode and read the key through one descriptor, so the file that
    // passed the permission check is the file that is read (no stat/read race).
    const fd = openSync(keyFile, "r");
    let pem: Buffer;
    try {
      if ((fstatSync(fd).mode & 0o077) !== 0) {
        return { error: `AAB_AGENT_KEY_FILE ${keyFile} is readable by group/others; chmod 600 it` };
      }
      pem = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
    const key = createPrivateKey(pem);
    const agentClass = (env.AAB_AGENT_CLASS ?? "").trim();
    if (!agentClass) return { error: "AAB_AGENT_KEY_FILE is set but AAB_AGENT_CLASS is not" };
    const agentInstance = (env.AAB_AGENT_INSTANCE ?? "").trim() || `${agentClass.replace(/[^A-Za-z0-9_.:-]/g, "-")}-${process.pid}`;
    const agentVersion =
      (env.AAB_AGENT_VERSION ?? "").trim() ||
      "sha256:" + createHash("sha256").update(`claude-memory-mcp a2a bridge ${agentClass}`).digest("hex");
    const ttlRaw = (env.AAB_PROOF_TTL_S ?? "").trim();
    return createAabSigner({
      key,
      agentClass,
      agentInstance,
      agentVersion,
      audience: (env.AAB_AUDIENCE ?? "").trim() || undefined,
      proofTtlS: ttlRaw ? Number(ttlRaw) : undefined,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Node's key-parse errors describe the format, never the key bytes.
    return { error: `AAB signing is configured but unusable: ${msg}` };
  }
}
