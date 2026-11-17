// Proof engine settings for a hardened container (stack integration, item 5):
//   REKOR_ENABLED=false   no Merkle root is ever sent to a transparency log;
//   PROOF_STATE_DIR=/abs  the proof database and the Ed25519 keys live there (a mounted
//                         volume), and the server generates the key pair itself when
//                         both halves are absent (no openssl).
// Unset, both behave exactly as before: Rekor at https://rekor.sigstore.dev (or
// REKOR_URL), files under the package, no key generation.

import { describe, it, expect, afterAll, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, statSync, readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";

import { ProofConfigError, proofConfigFromEnv } from "../src/proof-config.js";
import { initGuardrailProofs, type GuardrailProofEngine } from "../src/guardrail-proofs.js";

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = mkdtempSync(join(tmpdir(), "bpm-proof-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());

let n = 0;
const freshDir = () => join(root, `state-${++n}`);

function addProof(engine: GuardrailProofEngine): void {
  const req = { tool_name: "memory_store", args_hash: "ab".repeat(32), session_id: "s1", timestamp: new Date().toISOString() };
  const h1 = engine.preProof(req);
  engine.postProof({
    h1,
    operation_id: crypto.randomUUID(),
    hook_log: { pre_hook_ran: true, post_hook_ran: true, policy_checks: [], duration_ms: 1 },
    policy_decision: "ALLOW",
    req,
  });
}

describe("proofConfigFromEnv", () => {
  it("unset: the paths and Rekor URL the server always used", () => {
    const c = proofConfigFromEnv({}, pkgDir);
    expect(c.rekorUrl).toBe("https://rekor.sigstore.dev");
    expect(c.dbPath).toBe(join(pkgDir, "data", "guardrail-proofs.db"));
    expect(c.keysDir).toBe(join(pkgDir, "keys"));
    expect(c.privateKeyPath).toBe(join(pkgDir, "keys", "ed25519-private.pem"));
    expect(c.publicKeyPath).toBe(join(pkgDir, "keys", "ed25519-public.pem"));
    expect(c.generateKeysIfAbsent).toBe(false);
  });

  it("REKOR_URL still overrides the log when publication is on", () => {
    expect(proofConfigFromEnv({ REKOR_URL: "https://rekor.example" }, pkgDir).rekorUrl).toBe("https://rekor.example");
  });

  it.each(["false", "FALSE", "0", "off", "no"])("REKOR_ENABLED=%s turns publication off", (v) => {
    expect(proofConfigFromEnv({ REKOR_ENABLED: v, REKOR_URL: "https://rekor.example" }, pkgDir).rekorUrl).toBeNull();
  });

  it.each(["true", "1", "on", "yes", ""])("REKOR_ENABLED=%j leaves it on", (v) => {
    expect(proofConfigFromEnv({ REKOR_ENABLED: v }, pkgDir).rekorUrl).toBe("https://rekor.sigstore.dev");
  });

  it("an unrecognised REKOR_ENABLED is an error, not a guess", () => {
    expect(() => proofConfigFromEnv({ REKOR_ENABLED: "disabled-ish" }, pkgDir)).toThrow(ProofConfigError);
    expect(() => proofConfigFromEnv({ REKOR_ENABLED: "disabled-ish" }, pkgDir)).toThrow(/REKOR_ENABLED/);
  });

  it("PROOF_STATE_DIR moves the database and the keys, and turns on key generation", () => {
    const c = proofConfigFromEnv({ PROOF_STATE_DIR: "/var/lib/memory/proofs" }, pkgDir);
    expect(c.dbPath).toBe("/var/lib/memory/proofs/guardrail-proofs.db");
    expect(c.keysDir).toBe("/var/lib/memory/proofs/keys");
    expect(c.privateKeyPath).toBe("/var/lib/memory/proofs/keys/ed25519-private.pem");
    expect(c.publicKeyPath).toBe("/var/lib/memory/proofs/keys/ed25519-public.pem");
    expect(c.generateKeysIfAbsent).toBe(true);
  });

  it("PROOF_DB_PATH still overrides the database path", () => {
    expect(proofConfigFromEnv({ PROOF_STATE_DIR: "/s", PROOF_DB_PATH: "/other/p.db" }, pkgDir).dbPath).toBe("/other/p.db");
  });

  it("a relative PROOF_STATE_DIR is an error (its meaning would depend on the working directory)", () => {
    expect(() => proofConfigFromEnv({ PROOF_STATE_DIR: "state/proofs" }, pkgDir)).toThrow(/PROOF_STATE_DIR/);
  });
});

describe("the proof engine on a state directory", () => {
  it("generates the key pair itself (0600 private, 0644 public), and reuses it on the next start", async () => {
    const dir = freshDir();
    const cfg = proofConfigFromEnv({ PROOF_STATE_DIR: dir, REKOR_ENABLED: "false" }, pkgDir);
    const e1 = await initGuardrailProofs({ ...cfg, policyVersion: "1.0.0" });
    expect(statSync(cfg.privateKeyPath).mode & 0o777).toBe(0o600);
    expect(statSync(cfg.publicKeyPath).mode & 0o777).toBe(0o644);
    expect(statSync(cfg.keysDir).mode & 0o777).toBe(0o700);
    expect(existsSync(cfg.dbPath)).toBe(true);
    const priv = crypto.createPrivateKey(readFileSync(cfg.privateKeyPath, "utf8"));
    const pub = crypto.createPublicKey(readFileSync(cfg.publicKeyPath, "utf8"));
    expect(priv.asymmetricKeyType).toBe("ed25519");
    const sig = crypto.sign(null, Buffer.from("x"), priv);
    expect(crypto.verify(null, Buffer.from("x"), pub, sig)).toBe(true);

    const pemBefore = readFileSync(cfg.publicKeyPath, "utf8");
    addProof(e1);
    const e2 = await initGuardrailProofs({ ...cfg, policyVersion: "1.0.0" });
    expect(readFileSync(cfg.publicKeyPath, "utf8")).toBe(pemBefore);
    expect(e2.getStats().total_proofs).toBe(1);
  });

  it("only the public half present, no proofs recorded: a new pair, and the orphan kept aside unchanged", async () => {
    // Once proofs exist this is refused instead (tests/proof-keys-hardening.test.ts).
    const dir = freshDir();
    const cfg = proofConfigFromEnv({ PROOF_STATE_DIR: dir }, pkgDir);
    mkdirSync(cfg.keysDir, { recursive: true });
    writeFileSync(cfg.publicKeyPath, "not touched\n");
    await initGuardrailProofs({ ...cfg, policyVersion: "1.0.0" });
    const aside = readdirSync(cfg.keysDir).filter((f) => f.startsWith("ed25519-public.pem.orphaned-"));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(cfg.keysDir, aside[0]), "utf8")).toBe("not touched\n");
    expect(existsSync(cfg.privateKeyPath)).toBe(true);
  });

  it("without PROOF_STATE_DIR nothing is generated: missing keys still fail as before", async () => {
    const dir = freshDir();
    mkdirSync(dir, { recursive: true });
    const keysDir = join(dir, "keys");
    await expect(
      initGuardrailProofs({
        dbPath: join(dir, "p.db"),
        keysDir,
        privateKeyPath: join(keysDir, "ed25519-private.pem"),
        publicKeyPath: join(keysDir, "ed25519-public.pem"),
        policyVersion: "1.0.0",
        generateKeysIfAbsent: false,
      }),
    ).rejects.toThrow();
    expect(existsSync(keysDir)).toBe(false);
  });

  it("a key path outside the keys directory is still refused", async () => {
    const dir = freshDir();
    const cfg = proofConfigFromEnv({ PROOF_STATE_DIR: dir }, pkgDir);
    await expect(
      initGuardrailProofs({ ...cfg, privateKeyPath: join(root, "elsewhere.pem"), policyVersion: "1.0.0" }),
    ).rejects.toThrow(/within/);
  });
});

describe("REKOR_ENABLED=false: no outbound request is attempted", () => {
  it("batchAndPublish batches locally and never calls fetch", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (input: unknown) => {
      calls.push(String(input));
      throw new Error("network is off in this test");
    });
    const cfg = proofConfigFromEnv({ PROOF_STATE_DIR: freshDir(), REKOR_ENABLED: "false" }, pkgDir);
    const engine = await initGuardrailProofs({ ...cfg, policyVersion: "1.0.0" });
    addProof(engine);
    addProof(engine);
    const batch = await engine.batchAndPublish();
    expect(batch?.proof_count).toBe(2);
    expect(batch?.rekor_uuid).toBeUndefined();
    expect(calls).toEqual([]);
    const v = await engine.verifyProof(await firstProofId(cfg.dbPath));
    expect(v.valid).toBe(true);
    expect(v.rekor_published).toBe(false);
    expect(calls).toEqual([]);
  });

  it("control: with publication on, the same batch is sent to the configured log", async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("test log");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const cfg = proofConfigFromEnv({ PROOF_STATE_DIR: freshDir(), REKOR_URL: url }, pkgDir);
      const engine = await initGuardrailProofs({ ...cfg, policyVersion: "1.0.0" });
      addProof(engine);
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      await engine.batchAndPublish();
      spy.mockRestore();
      expect(seen).toEqual(["POST /api/v1/log/entries"]);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

async function firstProofId(dbPath: string): Promise<string> {
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(dbPath, { readonly: true });
  try {
    return (db.prepare("SELECT id FROM guardrail_proofs LIMIT 1").get() as { id: string }).id;
  } finally {
    db.close();
  }
}
