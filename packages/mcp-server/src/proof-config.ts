// Where the Proof-of-Guardrail engine (REQ-EVO-013, src/guardrail-proofs.ts) keeps its
// state, and whether it publishes Merkle roots to a Rekor transparency log.
//
//   REKOR_ENABLED     true (default) | false. Also 1/0, on/off, yes/no, any case; empty
//                     is the default. Anything else is an error. false: no Merkle root
//                     is ever sent anywhere; proofs and batches stay local.
//   REKOR_URL         the log, when publication is on (default https://rekor.sigstore.dev).
//   PROOF_STATE_DIR   an absolute directory (a mounted volume). When set, the database
//                     defaults to <dir>/guardrail-proofs.db, the keys to
//                     <dir>/keys/ed25519-{private,public}.pem, key paths must lie inside
//                     <dir>/keys, and the server generates the key pair itself when both
//                     halves are absent. Unset: the package's data/ and keys/ as before,
//                     and nothing is generated (run init/init-governance.sh).
//   PROOF_DB_PATH, ED25519_PRIVATE_KEY_PATH, ED25519_PUBLIC_KEY_PATH  override one path each.
//
// No name here contains the words a secret's name does, so a stack that requires every
// secret-looking variable to be a *_FILE path can pass these directly.

import { isAbsolute, join, resolve } from "node:path";

export class ProofConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProofConfigError";
  }
}

export interface ProofEngineConfig {
  dbPath: string;
  keysDir: string;
  privateKeyPath: string;
  publicKeyPath: string;
  /** null: publication is off and no request is ever made. */
  rekorUrl: string | null;
  generateKeysIfAbsent: boolean;
}

export const DEFAULT_REKOR_URL = "https://rekor.sigstore.dev";

/** Parse an on/off switch; `undefined`/"" is `fallback`; an unrecognised value throws, naming the variable. */
export function parseSwitch(name: string, raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "on" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "off" || v === "no") return false;
  throw new ProofConfigError(`${name} must be true or false`);
}

type Env = Record<string, string | undefined>;

/** The engine's configuration from the environment. `packageDir` is packages/mcp-server (dist/..). */
export function proofConfigFromEnv(env: Env, packageDir: string): ProofEngineConfig {
  const rekorOn = parseSwitch("REKOR_ENABLED", env.REKOR_ENABLED, true);
  const stateDir = env.PROOF_STATE_DIR;
  let base: { db: string; keys: string; generate: boolean };
  if (stateDir !== undefined && stateDir !== "") {
    if (!isAbsolute(stateDir)) throw new ProofConfigError("PROOF_STATE_DIR must be an absolute path");
    const dir = resolve(stateDir);
    base = { db: join(dir, "guardrail-proofs.db"), keys: join(dir, "keys"), generate: true };
  } else {
    base = { db: join(packageDir, "data", "guardrail-proofs.db"), keys: join(packageDir, "keys"), generate: false };
  }
  return {
    dbPath: env.PROOF_DB_PATH || base.db,
    keysDir: base.keys,
    privateKeyPath: env.ED25519_PRIVATE_KEY_PATH || join(base.keys, "ed25519-private.pem"),
    publicKeyPath: env.ED25519_PUBLIC_KEY_PATH || join(base.keys, "ed25519-public.pem"),
    rekorUrl: rekorOn ? env.REKOR_URL || DEFAULT_REKOR_URL : null,
    generateKeysIfAbsent: base.generate,
  };
}
