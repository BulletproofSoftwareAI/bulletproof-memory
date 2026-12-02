/**
 * REQ-EVO-013: Proof-of-Guardrail Attestation
 *
 * Cryptographic proof chain for guardrail enforcement.
 * Produces Ed25519-signed attestation records with Merkle batching
 * and optional Rekor transparency log publication.
 */

import crypto from "node:crypto";
import {
  closeSync, constants as fsc, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  renameSync, rmSync, writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { UnsafePathError, mkdirsNoFollow, openNoFollow, openNoFollowChecked, type OpenedNoFollow } from "./no-follow-path.js";
import { httpError, readJsonAnswer } from "./backend-error.js";

/** Rekor's answer to POST /api/v1/log/entries: { <hex uuid>: { logIndex: <integer>, ... } }. */
export function isRekorEntryAnswer(v: unknown): boolean {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length === 0) return false;
  const [uuid, entry] = entries[0];
  const logIndex = (entry as { logIndex?: unknown } | null)?.logIndex;
  return /^[0-9a-f]{64}(?:[0-9a-f]{16})?$/.test(uuid) && Number.isSafeInteger(logIndex) && (logIndex as number) >= 0;
}
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import type { Database as DatabaseType, Statement } from "better-sqlite3";

// Statement type aliases for clarity
type ParamlessStatement<R = unknown> = Statement<[], R>;
type BindStatement<R = unknown> = Statement<unknown[], R>;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface OperationDescriptor {
  tool_name: string;
  args_hash: string;
  session_id: string;
  timestamp: string;
}

export interface HookExecutionLog {
  pre_hook_ran: boolean;
  post_hook_ran: boolean;
  policy_checks: string[];
  duration_ms: number;
}

export type PolicyDecision = "ALLOW" | "DENY" | "WARN";

export interface ProofRecord {
  id: string;
  operation_id: string;
  h1: string;
  h2: string;
  signature: string;
  policy_version: string;
  operation_request: string;
  hook_log: string;
  policy_decision: PolicyDecision;
  timestamp: string;
  merkle_batch_id: string | null;
  merkle_leaf_index: number | null;
  rekor_entry_uuid: string | null;
  prev_hash: string | null;
}

export interface MerkleProof {
  leaf_hash: string;
  path: Array<{ hash: string; position: "left" | "right" }>;
  root: string;
  leaf_index: number;
  batch_id: string;
}

export interface VerificationResult {
  valid: boolean;
  signature_valid: boolean;
  chain_valid: boolean;
  merkle_path_valid: boolean;
  rekor_published: boolean;
  rekor_uuid?: string;
  error?: string;
}

interface MerkleBatchRow {
  batch_id: string;
  created_at: string;
  proof_count: number;
  merkle_root: string;
  rekor_uuid: string | null;
  rekor_log_index: number | null;
  published_at: string | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sha256(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function nextPowerOfTwo(n: number): number {
  if (n <= 1) return 1;
  // Clamp to 2^20 (1M leaves) to avoid excessive iteration
  const MAX_POWER = 1 << 20;
  if (n > MAX_POWER) return MAX_POWER;
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/**
 * Build a full binary Merkle tree from leaf hashes.
 * Returns array of layers where layers[0] = leaves (padded to power-of-2),
 * layers[last] = [root].
 */
function buildMerkleTree(leafHashes: string[]): string[][] {
  if (leafHashes.length === 0) return [[]];

  const padded = [...leafHashes];
  const target = nextPowerOfTwo(padded.length);
  while (padded.length < target) {
    padded.push(padded[padded.length - 1]);
  }

  const layers: string[][] = [padded];
  let current = padded;

  while (current.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < current.length; i += 2) {
      next.push(sha256(current[i] + current[i + 1]));
    }
    layers.push(next);
    current = next;
  }

  return layers;
}

/**
 * Extract Merkle proof path for a given leaf index from pre-built layers.
 */
function extractMerklePath(
  layers: string[][],
  leafIndex: number
): Array<{ hash: string; position: "left" | "right" }> {
  const path: Array<{ hash: string; position: "left" | "right" }> = [];
  let idx = leafIndex;

  for (let layer = 0; layer < layers.length - 1; layer++) {
    const isLeft = idx % 2 === 0;
    const siblingIdx = isLeft ? idx + 1 : idx - 1;
    path.push({
      hash: layers[layer][siblingIdx],
      position: isLeft ? "right" : "left",
    });
    idx = Math.floor(idx / 2);
  }

  return path;
}

/**
 * Verify a Merkle proof path leads to the expected root.
 */
function verifyMerklePath(
  leafHash: string,
  path: Array<{ hash: string; position: "left" | "right" }>,
  root: string
): boolean {
  let current = leafHash;
  for (const step of path) {
    if (step.position === "left") {
      current = sha256(step.hash + current);
    } else {
      current = sha256(current + step.hash);
    }
  }
  return current === root;
}

// ---------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS guardrail_proofs (
  id                TEXT PRIMARY KEY,
  operation_id      TEXT NOT NULL,
  h1                TEXT NOT NULL,
  h2                TEXT NOT NULL,
  signature         TEXT NOT NULL,
  policy_version    TEXT NOT NULL,
  operation_request TEXT NOT NULL,
  hook_log          TEXT NOT NULL,
  policy_decision   TEXT NOT NULL CHECK(policy_decision IN ('ALLOW','DENY','WARN')),
  timestamp         TEXT NOT NULL,
  merkle_batch_id   TEXT,
  merkle_leaf_index INTEGER,
  rekor_entry_uuid  TEXT,
  prev_hash         TEXT
);

CREATE INDEX IF NOT EXISTS idx_proofs_timestamp ON guardrail_proofs(timestamp);
CREATE INDEX IF NOT EXISTS idx_proofs_batch ON guardrail_proofs(merkle_batch_id);
CREATE INDEX IF NOT EXISTS idx_proofs_operation ON guardrail_proofs(operation_id);

CREATE TABLE IF NOT EXISTS merkle_batches (
  batch_id        TEXT PRIMARY KEY,
  created_at      TEXT NOT NULL,
  proof_count     INTEGER NOT NULL,
  merkle_root     TEXT NOT NULL,
  rekor_uuid      TEXT,
  rekor_log_index INTEGER,
  published_at    TEXT
);
`;

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

export class GuardrailProofEngine {
  private db: DatabaseType;
  private privateKey: crypto.KeyObject;
  private publicKey: crypto.KeyObject;
  private publicKeyPem: string;
  private policyVersion: string;
  /** null: Rekor publication is off (REKOR_ENABLED=false); no request is ever made. */
  private rekorUrl: string | null;

  // Prepared statements — parameterless vs parameterized
  private stmtInsertProof!: BindStatement;
  private stmtGetLastH2!: ParamlessStatement<{ h2: string }>;
  private stmtGetProof!: BindStatement;
  private stmtGetUnbatched!: ParamlessStatement<ProofRecord>;
  private stmtUpdateBatch!: BindStatement;
  private stmtInsertBatch!: BindStatement;
  private stmtGetBatch!: BindStatement;
  private stmtGetBatchProofs!: BindStatement;
  private stmtUpdateBatchRekor!: BindStatement;
  private stmtCountProofs!: ParamlessStatement<{ cnt: number }>;
  private stmtCountBatches!: ParamlessStatement<{ cnt: number }>;
  private stmtCountPending!: ParamlessStatement<{ cnt: number }>;
  private stmtLastBatch!: ParamlessStatement<{ created_at: string }>;

  constructor(
    db: DatabaseType,
    privateKey: crypto.KeyObject,
    publicKey: crypto.KeyObject,
    publicKeyPem: string,
    policyVersion: string,
    rekorUrl: string | null
  ) {
    this.db = db;
    this.privateKey = privateKey;
    this.publicKey = publicKey;
    this.publicKeyPem = publicKeyPem;
    this.policyVersion = policyVersion;
    this.rekorUrl = rekorUrl;

    this.prepareStatements();
  }

  private prepareStatements(): void {
    this.stmtInsertProof = this.db.prepare(`
      INSERT INTO guardrail_proofs
        (id, operation_id, h1, h2, signature, policy_version,
         operation_request, hook_log, policy_decision, timestamp,
         merkle_batch_id, merkle_leaf_index, rekor_entry_uuid, prev_hash)
      VALUES
        (@id, @operation_id, @h1, @h2, @signature, @policy_version,
         @operation_request, @hook_log, @policy_decision, @timestamp,
         @merkle_batch_id, @merkle_leaf_index, @rekor_entry_uuid, @prev_hash)
    `);

    this.stmtGetLastH2 = this.db.prepare<[], { h2: string }>(
      `SELECT h2 FROM guardrail_proofs ORDER BY rowid DESC LIMIT 1`
    );

    this.stmtGetProof = this.db.prepare(
      `SELECT * FROM guardrail_proofs WHERE id = ?`
    );

    this.stmtGetUnbatched = this.db.prepare<[], ProofRecord>(
      `SELECT * FROM guardrail_proofs WHERE merkle_batch_id IS NULL ORDER BY rowid ASC`
    );

    this.stmtUpdateBatch = this.db.prepare(
      `UPDATE guardrail_proofs SET merkle_batch_id = @batch_id, merkle_leaf_index = @leaf_index WHERE id = @id`
    );

    this.stmtInsertBatch = this.db.prepare(`
      INSERT INTO merkle_batches
        (batch_id, created_at, proof_count, merkle_root, rekor_uuid, rekor_log_index, published_at)
      VALUES
        (@batch_id, @created_at, @proof_count, @merkle_root, @rekor_uuid, @rekor_log_index, @published_at)
    `);

    this.stmtGetBatch = this.db.prepare(
      `SELECT * FROM merkle_batches WHERE batch_id = ?`
    );

    this.stmtGetBatchProofs = this.db.prepare(
      `SELECT * FROM guardrail_proofs WHERE merkle_batch_id = ? ORDER BY merkle_leaf_index ASC`
    );

    this.stmtUpdateBatchRekor = this.db.prepare(
      `UPDATE merkle_batches SET rekor_uuid = @rekor_uuid, rekor_log_index = @rekor_log_index, published_at = @published_at WHERE batch_id = @batch_id`
    );

    this.stmtCountProofs = this.db.prepare<[], { cnt: number }>(
      `SELECT COUNT(*) as cnt FROM guardrail_proofs`
    );

    this.stmtCountBatches = this.db.prepare<[], { cnt: number }>(
      `SELECT COUNT(*) as cnt FROM merkle_batches`
    );

    this.stmtCountPending = this.db.prepare<[], { cnt: number }>(
      `SELECT COUNT(*) as cnt FROM guardrail_proofs WHERE merkle_batch_id IS NULL`
    );

    this.stmtLastBatch = this.db.prepare<[], { created_at: string }>(
      `SELECT created_at FROM merkle_batches ORDER BY rowid DESC LIMIT 1`
    );
  }

  // -------------------------------------------------------------------------
  // Pre-proof: compute H1 synchronously
  // -------------------------------------------------------------------------

  preProof(req: OperationDescriptor): string {
    const input = this.policyVersion + ":" + JSON.stringify(req);
    return sha256(input);
  }

  // -------------------------------------------------------------------------
  // Post-proof: compute H2, sign, chain, store synchronously
  // -------------------------------------------------------------------------

  postProof(opts: {
    h1: string;
    operation_id: string;
    hook_log: HookExecutionLog;
    policy_decision: PolicyDecision;
    req: OperationDescriptor;
  }): string {
    const ts = new Date().toISOString();
    const hookLogJson = JSON.stringify(opts.hook_log);

    // H2 = SHA256(H1 + ":" + hookLog + ":" + decision + ":" + timestamp)
    const h2Input =
      opts.h1 + ":" + hookLogJson + ":" + opts.policy_decision + ":" + ts;
    const h2 = sha256(h2Input);

    // Ed25519 signature of H2 (raw binary digest, not hex string)
    const sig = crypto.sign(null, Buffer.from(h2, "hex"), this.privateKey);
    const sigBase64 = sig.toString("base64");

    // Chain hash: SHA256 of previous proof's H2
    const lastRow = this.stmtGetLastH2.get();
    const prevHash = lastRow ? sha256(lastRow.h2) : null;

    const id = crypto.randomUUID();
    const operationRequestJson = JSON.stringify(opts.req);

    this.stmtInsertProof.run({
      id,
      operation_id: opts.operation_id,
      h1: opts.h1,
      h2,
      signature: sigBase64,
      policy_version: this.policyVersion,
      operation_request: operationRequestJson,
      hook_log: hookLogJson,
      policy_decision: opts.policy_decision,
      timestamp: ts,
      merkle_batch_id: null,
      merkle_leaf_index: null,
      rekor_entry_uuid: null,
      prev_hash: prevHash,
    });

    return id;
  }

  // -------------------------------------------------------------------------
  // Batch & Publish: collect unbatched proofs, Merkle tree, optional Rekor
  // -------------------------------------------------------------------------

  async batchAndPublish(): Promise<{
    batch_id: string;
    root: string;
    proof_count: number;
    rekor_uuid?: string;
  } | null> {
    const unbatched = this.stmtGetUnbatched.all();
    if (unbatched.length === 0) return null;

    // Build Merkle tree from H2 hashes
    const leafHashes = unbatched.map((p) => sha256(p.h2));
    const layers = buildMerkleTree(leafHashes);
    const root = layers[layers.length - 1][0];
    const batchId = crypto.randomUUID();
    const now = new Date().toISOString();

    // Update each proof with batch assignment (transactional)
    const assignBatch = this.db.transaction(() => {
      for (let i = 0; i < unbatched.length; i++) {
        this.stmtUpdateBatch.run({
          batch_id: batchId,
          leaf_index: i,
          id: unbatched[i].id,
        });
      }

      this.stmtInsertBatch.run({
        batch_id: batchId,
        created_at: now,
        proof_count: unbatched.length,
        merkle_root: root,
        rekor_uuid: null,
        rekor_log_index: null,
        published_at: null,
      });
    });
    assignBatch();

    // Attempt Rekor publication (non-fatal)
    let rekorUuid: string | undefined;
    try {
      const result = await this.publishToRekor(root);
      if (result) {
        rekorUuid = result.uuid;
        this.stmtUpdateBatchRekor.run({
          batch_id: batchId,
          rekor_uuid: result.uuid,
          rekor_log_index: result.logIndex,
          published_at: new Date().toISOString(),
        });
      }
    } catch (err) {
      console.error(
        `[guardrail-proofs] Rekor publication failed for batch ${batchId}:`,
        err instanceof Error ? err.message : String(err)
      );
    }

    return {
      batch_id: batchId,
      root,
      proof_count: unbatched.length,
      rekor_uuid: rekorUuid,
    };
  }

  // -------------------------------------------------------------------------
  // Rekor publication
  // -------------------------------------------------------------------------

  private async publishToRekor(
    merkleRoot: string
  ): Promise<{ uuid: string; logIndex: number } | null> {
    // Publication off (REKOR_ENABLED=false, src/proof-config.ts): nothing leaves the host.
    if (this.rekorUrl === null) return null;
    // Use 'rekord' type which sends raw data + signature. Rekor computes
    // the hash itself and verifies the Ed25519 signature against the raw data.
    // This avoids the hashedrekord incompatibility with Node.js Ed25519.
    const dataBytes = Buffer.from(merkleRoot, "utf-8");
    const rootSig = crypto.sign(null, dataBytes, this.privateKey);

    // rekord v0.0.1: publicKey and data content must be base64 of the raw bytes.
    // PEM is already text, so base64-encode the PEM string directly.
    // Signature content is already base64.
    // Data content is base64 of the raw merkle root string.
    const pubKeyB64 = Buffer.from(this.publicKeyPem).toString("base64");
    const dataB64 = Buffer.from(merkleRoot).toString("base64");
    const sigB64 = rootSig.toString("base64");

    const body = {
      apiVersion: "0.0.1",
      kind: "rekord",
      spec: {
        signature: {
          format: "x509",
          content: sigB64,
          publicKey: {
            content: pubKeyB64,
          },
        },
        data: {
          content: dataB64,
        },
      },
    };

    const url = `${this.rekorUrl}/api/v1/log/entries`;

    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      // The body is discarded unread: the log's own text is never echoed (src/backend-error.ts).
      throw await httpError("Rekor", "POST /api/v1/log/entries", response, `Rekor responded ${response.status}`);
    }

    // Through the boundary (src/backend-error.ts): the answer is one entry keyed by its
    // uuid (hex; 64, or 80 with the tree id) with an integer logIndex. Anything else is a
    // fixed-vocabulary error, so the log's own text is never stored, returned or printed.
    const data = await readJsonAnswer<Record<string, { logIndex: number }>>(
      "Rekor", "POST /api/v1/log/entries", response, isRekorEntryAnswer,
      (failure) => `Rekor answer unusable (${failure})`,
    );
    const [uuid, entry] = Object.entries(data)[0];
    return { uuid, logIndex: entry.logIndex };
  }

  // -------------------------------------------------------------------------
  // Verification
  // -------------------------------------------------------------------------

  async verifyProof(proofId: string): Promise<VerificationResult> {
    const proof = this.stmtGetProof.get(proofId) as ProofRecord | undefined;
    if (!proof) {
      return {
        valid: false,
        signature_valid: false,
        chain_valid: false,
        merkle_path_valid: false,
        rekor_published: false,
        error: `Proof ${proofId} not found`,
      };
    }

    // 1. Verify Ed25519 signature of H2
    let signatureValid = false;
    try {
      signatureValid = crypto.verify(
        null,
        Buffer.from(proof.h2, "hex"),
        this.publicKey,
        Buffer.from(proof.signature, "base64")
      );
    } catch {
      signatureValid = false;
    }

    // 2. Verify chain hash
    let chainValid = false;
    if (proof.prev_hash === null) {
      // First proof in chain -- verify no earlier proof exists
      const earlier = this.db
        .prepare(
          `SELECT h2 FROM guardrail_proofs WHERE rowid < (SELECT rowid FROM guardrail_proofs WHERE id = ?) ORDER BY rowid DESC LIMIT 1`
        )
        .get(proofId) as { h2: string } | undefined;
      chainValid = earlier === undefined;
    } else {
      // prev_hash should equal SHA256(previous proof's H2)
      const prevProof = this.db
        .prepare(
          `SELECT h2 FROM guardrail_proofs WHERE rowid = (SELECT rowid FROM guardrail_proofs WHERE id = ?) - 1`
        )
        .get(proofId) as { h2: string } | undefined;
      if (prevProof) {
        chainValid = proof.prev_hash === sha256(prevProof.h2);
      }
    }

    // 3. Verify Merkle path (if batched)
    let merklePathValid = false;
    if (proof.merkle_batch_id !== null) {
      const mp = this.getMerkleProof(proofId);
      if (mp) {
        merklePathValid = verifyMerklePath(mp.leaf_hash, mp.path, mp.root);
      }
    }

    // 4. Check Rekor publication status
    let rekorPublished = false;
    let rekorUuid: string | undefined;
    if (proof.merkle_batch_id) {
      const batch = this.stmtGetBatch.get(proof.merkle_batch_id) as
        | MerkleBatchRow
        | undefined;
      if (batch && batch.rekor_uuid) {
        rekorPublished = true;
        rekorUuid = batch.rekor_uuid;
      }
    }

    const valid =
      signatureValid &&
      chainValid &&
      (proof.merkle_batch_id === null || merklePathValid);

    return {
      valid,
      signature_valid: signatureValid,
      chain_valid: chainValid,
      merkle_path_valid: merklePathValid,
      rekor_published: rekorPublished,
      rekor_uuid: rekorUuid,
    };
  }

  // -------------------------------------------------------------------------
  // Merkle proof extraction
  // -------------------------------------------------------------------------

  getMerkleProof(proofId: string): MerkleProof | null {
    const proof = this.stmtGetProof.get(proofId) as ProofRecord | undefined;
    if (
      !proof ||
      proof.merkle_batch_id === null ||
      proof.merkle_leaf_index === null
    ) {
      return null;
    }

    const batch = this.stmtGetBatch.get(proof.merkle_batch_id) as
      | MerkleBatchRow
      | undefined;
    if (!batch) return null;

    // Rebuild the tree from batch proofs to extract path
    const batchProofs = this.stmtGetBatchProofs.all(
      proof.merkle_batch_id
    ) as ProofRecord[];

    const leafHashes = batchProofs.map((p) => sha256(p.h2));
    const layers = buildMerkleTree(leafHashes);
    const root = layers[layers.length - 1][0];

    // Sanity: rebuilt root must match stored root
    if (root !== batch.merkle_root) return null;

    const path = extractMerklePath(layers, proof.merkle_leaf_index);

    return {
      leaf_hash: leafHashes[proof.merkle_leaf_index],
      path,
      root,
      leaf_index: proof.merkle_leaf_index,
      batch_id: proof.merkle_batch_id,
    };
  }

  // -------------------------------------------------------------------------
  // Stats
  // -------------------------------------------------------------------------

  getStats(): {
    total_proofs: number;
    total_batches: number;
    pending_batch: number;
    last_batch_at: string | null;
  } {
    const totalProofs = this.stmtCountProofs.get()!.cnt;
    const totalBatches = this.stmtCountBatches.get()!.cnt;
    const pendingBatch = this.stmtCountPending.get()!.cnt;
    const lastBatchRow = this.stmtLastBatch.get();

    return {
      total_proofs: totalProofs,
      total_batches: totalBatches,
      pending_batch: pendingBatch,
      last_batch_at: lastBatchRow?.created_at ?? null,
    };
  }
}

// ---------------------------------------------------------------------------
// Factory function
// ---------------------------------------------------------------------------

/** A temporary key file older than this belongs to a start that died; the next start removes it. */
const KEY_TEMP_STALE_MS = 10 * 60_000;
const TEMP_SUFFIX = /^\.[A-Za-z0-9._-]+\.[0-9a-f]{24}\.tmp$/;

const errno = (err: unknown) => (err as NodeJS.ErrnoException | undefined)?.code;

export type ProofKeyErrorCode =
  | "KEY_MODE" | "KEY_NOT_REGULAR" | "KEY_MISMATCH" | "KEY_ORPHAN_PUBLIC" | "KEY_NO_HARD_LINKS" | "KEY_PUBLISH"
  | "KEY_PATH_OUTSIDE" | "KEY_UNSAFE_PLATFORM" | "KEY_SYMLINK" | "KEY_PATH_CHANGED";

/** A proof-key failure with a stable code; `file` is a base name, never a path. */
export class ProofKeyError extends Error {
  constructor(readonly code: ProofKeyErrorCode, message: string, readonly file?: string) {
    super(message);
    this.name = "ProofKeyError";
  }
}

const KEY_PHRASES: Record<ProofKeyErrorCode, (file: string) => string> = {
  KEY_MODE: (f) => `${f} is readable or writable by group or others; it must be 0600 or stricter`,
  KEY_NOT_REGULAR: (f) => `${f} is not a regular file`,
  KEY_MISMATCH: (f) => `${f} does not match the private key`,
  KEY_ORPHAN_PUBLIC: (f) => `${f} exists without its private key and proofs are recorded; restore the private key`,
  KEY_NO_HARD_LINKS: () => "the key directory does not support hard links",
  KEY_PUBLISH: (f) => `${f} could not be published`,
  KEY_PATH_OUTSIDE: () => "a key path lies outside the keys directory",
  KEY_UNSAFE_PLATFORM: () => "this platform has no O_NOFOLLOW or O_DIRECTORY, so key files cannot be opened safely",
  KEY_SYMLINK: (f) => `${f} is a symbolic link; nothing at or below the keys directory may be one`,
  KEY_PATH_CHANGED: (f) => `${f} changed while it was being opened; check what else writes to the keys directory`,
};
const ERRNO_PHRASES: Record<string, string> = {
  EACCES: "permission denied", EPERM: "operation not permitted", EROFS: "read-only file system",
  ENOSPC: "no space left on the device", EDQUOT: "disk quota exceeded", EIO: "input/output error",
  ENOENT: "a file or directory does not exist", ENOTDIR: "a path component is not a directory",
  EISDIR: "a key path is a directory", ELOOP: "a key file is a symbolic link", EEXIST: "a file already exists",
  EMFILE: "too many open files", ENAMETOOLONG: "a path is too long",
};
const SAFE_FILE = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * One line for an operator, from a proof-engine initialisation error: a fixed phrase and
 * a code. Never a path (beyond a key file's base name), never message text, never key bytes.
 */
export function describeProofInitFailure(err: unknown): string {
  if (err instanceof ProofKeyError) {
    const file = err.file && SAFE_FILE.test(basename(err.file)) ? basename(err.file) : "a key file";
    return `${KEY_PHRASES[err.code](file)} (${err.code})`;
  }
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)) {
    if (Object.hasOwn(ERRNO_PHRASES, code)) return `${ERRNO_PHRASES[code]} (${code})`;
    if (code.startsWith("SQLITE_")) return `the proof database could not be opened or written (${code})`;
    if (code.startsWith("ERR_OSSL") || code.startsWith("ERR_CRYPTO")) return `a key file is not a valid Ed25519 PEM key (${code})`;
    return `initialisation failed (${code})`;
  }
  return "initialisation failed (UNKNOWN)";
}

/** lstat-based: a dangling symbolic link counts as present (and is then refused on open). */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    if (errno(err) === "ENOENT") return false;
    throw err;
  }
}

// Under PROOF_STATE_DIR every key operation goes through src/no-follow-path.ts with the
// state directory as the anchor (`under`): the directory PROOF_STATE_DIR names is trusted
// as written, and every component at or below <PROOF_STATE_DIR>/keys must be a real
// directory or file, never a symbolic link. Directories are opened and checked (dev, ino)
// before anything in them is read, created, linked or renamed, and checked again after;
// the descriptor is the one fsynced. The residual race of that module's header applies:
// only to a process that can already write in the keys directory.

/** Make a directory entry change durable, through a checked descriptor of that directory. A filesystem that cannot fsync a directory is tolerated. */
function fsyncDirFd(fd: number): void {
  try {
    fsyncSync(fd);
  } catch (err) {
    if (errno(err) !== "EINVAL" && errno(err) !== "ENOTSUP") throw err;
    console.error(`[guardrail-proofs] the key directory cannot be fsynced on this filesystem (${errno(err)})`);
  }
}

/** Run `fn` with `dir` opened and checked (no symbolic link below `under`); the descriptor is closed after. */
function inKeyDir<T>(dir: string, under: string, fn: (d: OpenedNoFollow) => T): T {
  const d = openNoFollowChecked(dir, fsc.O_RDONLY | fsc.O_DIRECTORY, { under });
  try {
    return fn(d);
  } finally {
    closeSync(d.fd);
  }
}

/** A path refused by src/no-follow-path.ts, as a ProofKeyError naming a base name only. */
function keyPathError(err: unknown): unknown {
  if (!(err instanceof UnsafePathError)) return err;
  const file = err.component === undefined ? undefined : basename(err.component);
  switch (err.code) {
    case "ESYMLINKPATH":
      return new ProofKeyError("KEY_SYMLINK", `Ed25519 keys: ${file} is a symbolic link; nothing at or below the keys directory may be one`, file);
    case "EPATHCHANGED":
      return new ProofKeyError("KEY_PATH_CHANGED", `Ed25519 keys: ${file} changed while it was being opened`, file);
    case "ENOFLAGS":
      return new ProofKeyError("KEY_UNSAFE_PLATFORM", `Ed25519 keys: ${err.message}`);
    default:
      return new ProofKeyError("KEY_PATH_OUTSIDE", "Ed25519 keys: a key path lies outside the keys directory");
  }
}

/**
 * Read a key file through one descriptor, with no symbolic link in its path below
 * `under`: it must be a regular file, and a private key must not be readable or
 * writable by group or others.
 */
function readKeyFile(path: string, isPrivate: boolean, under: string): string {
  if (!Number.isInteger(fsc.O_NOFOLLOW) || !Number.isInteger(fsc.O_DIRECTORY)) {
    throw new ProofKeyError("KEY_UNSAFE_PLATFORM", "Ed25519 keys: this platform has no O_NOFOLLOW or O_DIRECTORY", basename(path));
  }
  const fd = openNoFollow(path, fsc.O_RDONLY, { under });
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new ProofKeyError("KEY_NOT_REGULAR", `Ed25519 keys: ${basename(path)} is not a regular file`, basename(path));
    if (isPrivate && st.mode & 0o077) {
      throw new ProofKeyError(
        "KEY_MODE",
        `Ed25519 keys: ${basename(path)} is readable or writable by group or others (mode 0${(st.mode & 0o777).toString(8)}); it must be 0600 or stricter`,
        basename(path),
      );
    }
    return readFileSync(fd, "utf-8");
  } finally {
    closeSync(fd);
  }
}

interface TempFile { path: string; dev: bigint; ino: bigint }

/** Write `data` to a new, unpredictably named file next to `target` (exclusive, no symbolic link below `under`, fsynced). */
function writeTemp(target: string, data: string, mode: number, under: string): TempFile {
  const tmp = join(dirname(target), `.${basename(target)}.${crypto.randomBytes(12).toString("hex")}.tmp`);
  const fd = openNoFollow(tmp, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL, { under, mode: 0o600 });
  try {
    writeSync(fd, data);
    fchmodSync(fd, mode); // on the descriptor: chmod(2) on the path would follow a link
    fsyncSync(fd);
    const st = fstatSync(fd, { bigint: true });
    return { path: tmp, dev: st.dev, ino: st.ino };
  } finally {
    closeSync(fd);
  }
}

/**
 * Publish `tmp` as `target` only if `target` does not exist: link(2) never replaces. The
 * target's directory is opened and checked first (no symbolic link below `under`) and
 * checked again after the link, the published name must be the temporary's inode, and
 * that directory descriptor is fsynced. Returns false when another start published first
 * (EEXIST). The temporary is always removed.
 */
function publishNoReplace(tmp: TempFile, target: string, under: string): boolean {
  return inKeyDir(dirname(target), under, (d) => {
    try {
      linkSync(tmp.path, target);
    } catch (err) {
      if (errno(err) === "EEXIST") return false;
      if (errno(err) === "EPERM" || errno(err) === "ENOTSUP" || errno(err) === "EOPNOTSUPP") {
        throw new ProofKeyError("KEY_NO_HARD_LINKS", `Ed25519 keys: the key directory does not support hard links (${errno(err)})`, basename(target));
      }
      throw err;
    } finally {
      rmSync(tmp.path, { force: true });
    }
    d.verify();
    const st = lstatSync(target, { bigint: true });
    if (st.dev !== tmp.dev || st.ino !== tmp.ino) throw new UnsafePathError("EPATHCHANGED", `${target} is not the file written`, target);
    fsyncDirFd(d.fd);
    return true;
  });
}

/** Remove, from `dir`, temporaries for the key files that a start which died left behind. */
function removeStaleTemps(dir: string, targets: string[], under: string): void {
  const prefixes = targets.map((t) => `.${basename(t)}.`);
  const names = inKeyDir(dir, under, (d) => {
    const list = readdirSync(dir);
    d.verify();
    return list;
  });
  for (const name of names) {
    if (!TEMP_SUFFIX.test(name) || !prefixes.some((p) => name.startsWith(p))) continue;
    const path = join(dir, name);
    try {
      const st = lstatSync(path);
      if (st.isFile() && Date.now() - st.mtimeMs > KEY_TEMP_STALE_MS) {
        rmSync(path, { force: true });
        console.error(`[guardrail-proofs] removed a key temporary left by an earlier start: ${name}`);
      }
    } catch (err) {
      if (errno(err) !== "ENOENT") throw err; // removed by its owner meanwhile
    }
  }
}

const spkiPem = (key: crypto.KeyObject) => key.export({ type: "spki", format: "pem" }).toString();

/**
 * Make sure the Ed25519 pair exists (PROOF_STATE_DIR), safe for concurrent first starts
 * and for a crash at any point, with no lock to steal, wait on or expire:
 *   - only the PRIVATE key is ever published by generation: written to an unpredictable
 *     0600 temporary (exclusive, fsynced) and linked into place with link(2), which never
 *     replaces an existing file; the directory is then fsynced. A start that loses
 *     (EEXIST) adopts the published key, so a paused generator never overwrites another's;
 *   - the private key, adopted or not, is read through O_NOFOLLOW and refused when group
 *     or others may read or write it;
 *   - no component at or below keys/ may be a symbolic link (KEY_SYMLINK): every
 *     directory is created, opened and checked without following one, before anything in
 *     it is read, linked or renamed (src/no-follow-path.ts, anchored at the state
 *     directory, which is trusted as written);
 *   - the public key is always DERIVED from the private key. Absent, it is written the
 *     same way (0644, no replace); present, it must match, or start-up fails;
 *   - a crash can leave only a temporary (removed by the next start once it is older than
 *     10 minutes, and never seen as a key) or a private key without its public half (the
 *     next start writes the derived public key). Neither is waited on;
 *   - a public key without its private key is not a state this protocol leaves. While the
 *     proof database holds no proofs nothing can need it: it is renamed aside
 *     (`<name>.orphaned-<ms>-<hex>`, kept) and a new pair generated. Once proofs exist it
 *     may be the only way to verify them: refused, nothing generated or moved.
 * Parent directories of the key paths are created 0700; temporaries are swept where the
 * keys live. The PEM formats are the ones init/init-governance.sh writes with openssl.
 */
async function ensureKeyPair(
  keysDir: string,
  privatePath: string,
  publicPath: string,
  hasProofs: () => boolean,
  beforePublish?: () => Promise<void> | void,
): Promise<{ privatePem: string; publicPem: string }> {
  try {
    return await ensureKeyPairBelow(dirname(keysDir), keysDir, privatePath, publicPath, hasProofs, beforePublish);
  } catch (err) {
    throw keyPathError(err);
  }
}

/** ensureKeyPair, with `under` (the state directory) as the anchor of every no-follow walk. */
async function ensureKeyPairBelow(
  under: string,
  keysDir: string,
  privatePath: string,
  publicPath: string,
  hasProofs: () => boolean,
  beforePublish?: () => Promise<void> | void,
): Promise<{ privatePem: string; publicPem: string }> {
  // The state directory is the operator's (followed as written); below it nothing is.
  mkdirSync(under, { recursive: true, mode: 0o700 });
  for (const d of new Set([keysDir, dirname(privatePath), dirname(publicPath)])) mkdirsNoFollow(d, under, 0o700);
  for (const d of new Set([dirname(privatePath), dirname(publicPath)])) removeStaleTemps(d, [privatePath, publicPath], under);

  for (let attempt = 0; !present(privatePath); attempt++) {
    if (attempt >= 3) throw new ProofKeyError("KEY_PUBLISH", `Ed25519 keys: could not publish ${basename(privatePath)}`, basename(privatePath));
    if (present(publicPath)) {
      if (hasProofs()) {
        throw new ProofKeyError(
          "KEY_ORPHAN_PUBLIC",
          `Ed25519 keys: ${basename(privatePath)} is missing, ${basename(publicPath)} exists and the proof database holds proofs; restore the private key (nothing was generated)`,
          basename(publicPath),
        );
      }
      const aside = `${publicPath}.orphaned-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
      try {
        inKeyDir(dirname(publicPath), under, (d) => {
          renameSync(publicPath, aside);
          d.verify();
          fsyncDirFd(d.fd);
        });
        console.error(`[guardrail-proofs] ${basename(publicPath)} had no private key and no proofs are recorded: kept as ${basename(aside)}, generating a new pair`);
      } catch (err) {
        if (errno(err) !== "ENOENT") throw err; // moved by a concurrent start
      }
    }
    const { privateKey } = crypto.generateKeyPairSync("ed25519", {
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const tmp = writeTemp(privatePath, privateKey, 0o600, under);
    try {
      await beforePublish?.();
    } catch (err) {
      rmSync(tmp.path, { force: true });
      throw err;
    }
    try {
      if (publishNoReplace(tmp, privatePath, under)) {
        console.error(`[guardrail-proofs] generated a new Ed25519 private key`);
      } else {
        console.error(`[guardrail-proofs] another start published the Ed25519 private key first; using it`);
      }
    } catch (err) {
      if (errno(err) === "ENOENT") continue; // our temporary was removed (paused past the stale limit): try again
      throw err;
    }
  }

  const privatePem = readKeyFile(privatePath, true, under);
  const derived = spkiPem(crypto.createPublicKey(crypto.createPrivateKey(privatePem)));
  const mismatch = () =>
    new ProofKeyError("KEY_MISMATCH", `Ed25519 keys: ${basename(publicPath)} does not match ${basename(privatePath)}; refusing to start`, basename(publicPath));
  for (let attempt = 0; attempt < 3; attempt++) {
    let existing: string | null = null;
    try {
      existing = readKeyFile(publicPath, false, under);
    } catch (err) {
      if (errno(err) !== "ENOENT") throw err;
    }
    if (existing !== null) {
      if (spkiPem(crypto.createPublicKey(existing)) !== derived) throw mismatch();
      return { privatePem, publicPem: existing };
    }
    if (publishNoReplace(writeTemp(publicPath, derived, 0o644, under), publicPath, under)) {
      console.error(`[guardrail-proofs] wrote ${basename(publicPath)}, derived from the private key`);
      return { privatePem, publicPem: derived };
    }
    // EEXIST: another start wrote it first; compare on the next pass.
  }
  throw new ProofKeyError("KEY_PUBLISH", `Ed25519 keys: could not publish ${basename(publicPath)}`, basename(publicPath));
}

export async function initGuardrailProofs(opts: {
  dbPath: string;
  privateKeyPath: string;
  publicKeyPath: string;
  policyVersion: string;
  /** Rekor log URL; null turns publication off (no request is ever made). Default https://rekor.sigstore.dev. */
  rekorUrl?: string | null;
  /** Key paths must lie inside this directory. Default: the package's keys/ (src/proof-config.ts, PROOF_STATE_DIR). */
  keysDir?: string;
  /**
   * PROOF_STATE_DIR set: generate the private key when absent, derive and write a missing
   * public key, repair a crashed start's leftovers (see ensureKeyPair). Default false.
   */
  generateKeysIfAbsent?: boolean;
  /** Test seam: awaited after the private key is written to its temporary, before it is published. */
  __beforePublishForTests?: () => Promise<void> | void;
}): Promise<GuardrailProofEngine> {
  // On a state directory (a fresh volume) the database's directory may not exist yet.
  if (opts.generateKeysIfAbsent) mkdirSync(dirname(resolve(opts.dbPath)), { recursive: true, mode: 0o700 });
  const db = new Database(opts.dbPath);
  try {
    db.pragma("journal_mode = WAL");
    db.exec(SCHEMA_SQL);

    // Validate key paths are within the allowed keys directory
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = dirname(__filename);
    const allowedKeysDir = resolve(opts.keysDir ?? join(__dirname, "..", "keys"));
    const resolvedPrivateKeyPath = resolve(opts.privateKeyPath);
    const resolvedPublicKeyPath = resolve(opts.publicKeyPath);

    if (!resolvedPrivateKeyPath.startsWith(allowedKeysDir + "/") && resolvedPrivateKeyPath !== allowedKeysDir) {
      throw new ProofKeyError("KEY_PATH_OUTSIDE", `Private key path must be within ${allowedKeysDir}, got: ${resolvedPrivateKeyPath}`);
    }
    if (!resolvedPublicKeyPath.startsWith(allowedKeysDir + "/") && resolvedPublicKeyPath !== allowedKeysDir) {
      throw new ProofKeyError("KEY_PATH_OUTSIDE", `Public key path must be within ${allowedKeysDir}, got: ${resolvedPublicKeyPath}`);
    }

    let privatePem: string;
    let publicPem: string;
    if (opts.generateKeysIfAbsent) {
      const hasProofs = () =>
        (db.prepare("SELECT (EXISTS (SELECT 1 FROM guardrail_proofs) OR EXISTS (SELECT 1 FROM merkle_batches)) AS n").get() as { n: number }).n === 1;
      ({ privatePem, publicPem } = await ensureKeyPair(
        allowedKeysDir, resolvedPrivateKeyPath, resolvedPublicKeyPath, hasProofs, opts.__beforePublishForTests,
      ));
    } else {
      privatePem = readFileSync(resolvedPrivateKeyPath, "utf-8");
      publicPem = readFileSync(resolvedPublicKeyPath, "utf-8");
    }

    const privateKey = crypto.createPrivateKey(privatePem);
    const publicKey = crypto.createPublicKey(publicPem);

    const rekorUrl = opts.rekorUrl === undefined ? "https://rekor.sigstore.dev" : opts.rekorUrl;

    // What is published to Rekor is the SPKI encoding of the parsed public key, never the
    // key file's own bytes: createPublicKey() also accepts a PRIVATE key PEM (it derives
    // the public half), so a public-key path that holds the private key would otherwise
    // put the private key into a public transparency log.
    return new GuardrailProofEngine(
      db,
      privateKey,
      publicKey,
      spkiPem(publicKey),
      opts.policyVersion,
      rekorUrl
    );
  } catch (err) {
    db.close(); // no engine owns the handle: close it, also on the non-fatal path
    throw err;
  }
}
