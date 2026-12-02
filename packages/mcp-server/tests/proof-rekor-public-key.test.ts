// What the Proof-of-Guardrail engine publishes to Rekor as its public key is the SPKI
// encoding of the parsed key, never the public-key file's own bytes. crypto.createPublicKey()
// also accepts a PRIVATE key PEM (it derives the public half), so a public-key path that
// holds the private key used to put the private key into a public transparency log.
// Drives initGuardrailProofs + batchAndPublish against a real loopback listener standing
// in for Rekor and reads back exactly what was POSTed.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import crypto from "node:crypto";

import { initGuardrailProofs } from "../src/guardrail-proofs.js";

const root = mkdtempSync(join(tmpdir(), "bpm-rekor-pubkey-"));
let server: Server;
let rekorUrl = "";
let posted: unknown[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      posted.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ ["ab".repeat(32)]: { logIndex: 7 } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  rekorUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(root, { recursive: true, force: true });
});

let n = 0;
/** Publish one batch with the given key files; returns the PEM text Rekor received. */
async function publishedPublicKey(privatePem: string, publicFileText: string): Promise<string> {
  const dir = join(root, `s${++n}`);
  const keysDir = join(dir, "keys");
  mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(keysDir, "private.pem"), privatePem, { mode: 0o600 });
  writeFileSync(join(keysDir, "public.pem"), publicFileText, { mode: 0o644 });
  posted = [];
  const engine = await initGuardrailProofs({
    dbPath: join(dir, "p.db"), keysDir,
    privateKeyPath: join(keysDir, "private.pem"), publicKeyPath: join(keysDir, "public.pem"),
    policyVersion: "1.0.0", rekorUrl, generateKeysIfAbsent: false,
  });
  const req = { tool_name: "memory_store", args_hash: "cd".repeat(32), session_id: "s1", timestamp: new Date().toISOString() };
  const h1 = engine.preProof(req);
  engine.postProof({ h1, operation_id: crypto.randomUUID(), hook_log: { pre_hook_ran: true, post_hook_ran: true, policy_checks: [], duration_ms: 1 }, policy_decision: "ALLOW", req });
  const batch = await engine.batchAndPublish();
  expect(batch?.rekor_uuid).toBe("ab".repeat(32));
  expect(posted).toHaveLength(1);
  const body = posted[0] as { spec: { signature: { publicKey: { content: string } } } };
  return Buffer.from(body.spec.signature.publicKey.content, "base64").toString("utf8");
}

const newPair = () =>
  crypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });

describe("Rekor publication: only the public key's SPKI encoding leaves the host", () => {
  it("a public-key file holding the PRIVATE key: the derived public key is published, the private key is not", async () => {
    const { privateKey, publicKey } = newPair();
    const sent = await publishedPublicKey(privateKey, privateKey);
    expect(sent).not.toContain("PRIVATE");
    expect(sent).not.toContain(privateKey.split("\n")[1]);
    expect(sent).toBe(publicKey);
  });

  it("extra text around the public key in its file is not published", async () => {
    const { privateKey, publicKey } = newPair();
    const sent = await publishedPublicKey(privateKey, `# operator note: rotate me\n${publicKey}\n\n`);
    expect(sent).not.toContain("operator note");
    expect(sent).toBe(publicKey);
  });

  it("a well-formed public-key file: the same SPKI PEM as before is published", async () => {
    const { privateKey, publicKey } = newPair();
    expect(await publishedPublicKey(privateKey, publicKey)).toBe(publicKey);
  });
});
