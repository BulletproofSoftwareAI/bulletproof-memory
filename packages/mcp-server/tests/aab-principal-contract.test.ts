/**
 * Contract aab-principal-v1: this package's X-AAB-Principal signer
 * (src/aab-principal.ts) against the vectors bulletproof-authz-broker
 * publishes in contracts/aab-principal-v1/.
 *
 * tests/fixtures/aab-principal-v1/vectors.json is a verbatim copy, pinned
 * below by the sha256 in the broker's SHA256SUMS. To update: copy the
 * broker's new vectors.json and change VECTORS_SHA256 in the same commit.
 *
 * This package only signs; it never verifies. So, for every vector with
 * `signer` inputs, the header it builds from those inputs alone must decode
 * to the vector's principal with a byte-identical proof, and inputs the
 * broker would reject (an over-long lifetime) must be refused at the source.
 * The broker's own suite proves each vector's expected outcome.
 */

import { describe, it, expect } from "vitest";
import { createHash, createPrivateKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";

import { AAB_PRINCIPAL_HEADER, createAabSigner, didKeyFromPrivate } from "../src/aab-principal.js";

const VECTORS_SHA256 = "4ad8796b6f0e88c0c83b2a5faa100412225d688d0ee2f9258263806f60f2dcc8";

interface Signer {
  key: string;
  agent_class: string;
  agent_version: string;
  agent_instance: string;
  audience: string;
  iat: number;
  ttl_s: number;
  request_digest?: string;
}
interface Vector {
  id: string;
  header: string | null;
  principal: Record<string, unknown> | null;
  now: number;
  signer?: Signer;
  expect: { valid: boolean; error?: string };
}
interface Vectors {
  contract: string;
  header: string;
  test_keys: Record<string, { seed_hex: string; did: string; warning: string }>;
  verifier: { proof_max_age_s: number };
  vectors: Vector[];
}

const raw = readFileSync(new URL("./fixtures/aab-principal-v1/vectors.json", import.meta.url));
const doc = JSON.parse(raw.toString("utf8")) as Vectors;

// PKCS#8 DER prefix for an Ed25519 private key, followed by the 32-byte seed.
function keyFromSeed(seedHex: string): KeyObject {
  return createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seedHex, "hex")]),
    format: "der",
    type: "pkcs8",
  });
}

function decode(header: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
}

function signerFor(s: Signer) {
  return createAabSigner({
    key: keyFromSeed(doc.test_keys[s.key].seed_hex),
    agentClass: s.agent_class,
    agentInstance: s.agent_instance,
    agentVersion: s.agent_version,
    audience: s.audience,
    proofTtlS: s.ttl_s,
  });
}

const signed = doc.vectors.filter((v) => v.signer !== undefined);
// This signer does not bind proofs to a request (no request_digest claim); those vectors are for signers that do.
const unbound = signed.filter((v) => v.signer!.request_digest === undefined);
const reproducible = unbound.filter((v) => v.signer!.ttl_s <= doc.verifier.proof_max_age_s);
const overLong = unbound.filter((v) => v.signer!.ttl_s > doc.verifier.proof_max_age_s);

describe("aab-principal-v1 vectors (vendored from bulletproof-authz-broker)", () => {
  it("is the pinned copy", () => {
    expect(createHash("sha256").update(raw).digest("hex")).toBe(VECTORS_SHA256);
    expect(doc.contract).toBe("aab-principal-v1");
    expect(doc.header).toBe(AAB_PRINCIPAL_HEADER);
  });

  it("covers what this signer must reproduce", () => {
    // Exact sets, so an updated vendored file that adds, drops or newly skips a
    // signer vector fails here and is reviewed along with the new pin.
    expect(reproducible.map((v) => v.id).sort()).toEqual(
      ["expired-at-exp", "expired-long-ago", "skew-at-limit", "skew-past-limit", "valid", "valid-last-second", "wrong-audience"]
    );
    expect(overLong.map((v) => v.id)).toEqual(["lifetime-exceeded"]);
    expect(signed.filter((v) => !unbound.includes(v)).map((v) => v.id).sort()).toEqual(["request-bound", "tampered-request-body"]);
  });

  it.each(Object.entries(doc.test_keys))("derives the broker's did:key for test key %s", (_name, k) => {
    expect(k.warning).toMatch(/TEST ONLY/);
    expect(didKeyFromPrivate(keyFromSeed(k.seed_hex))).toBe(k.did);
  });
});

describe("aab-principal-v1: signer reproduces every unbound vector", () => {
  it.each(reproducible.map((v) => [v.id, v] as const))("%s", (_id, v) => {
    const s = v.signer!;
    const header = signerFor(s).principalHeader(s.iat);
    const got = decode(header) as { identity: { proof: string } };
    const want = v.principal as { identity: { proof: string } };
    expect(got).toEqual(want);
    // The signed bytes are the contract; compare them exactly, not just structurally.
    expect(got.identity.proof).toBe(want.identity.proof);
    expect(decode(got.identity.proof.split(".")[1])).not.toHaveProperty("request_digest");
  });
});

describe("aab-principal-v1: signer refuses what the broker rejects", () => {
  it.each(overLong.map((v) => [v.id, v] as const))("%s", (_id, v) => {
    expect(v.expect).toMatchObject({ valid: false, error: "lifetime_exceeded" });
    expect(() => signerFor(v.signer!)).toThrow(/AAB_PROOF_TTL_S/);
  });
});
