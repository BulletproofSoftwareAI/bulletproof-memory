/**
 * Signed caller identity for an AAB-governed A2A gateway (src/aab-principal.ts).
 *
 * The cross-language vector in tests/fixtures/aab-principal-vector.json was
 * produced by bulletproof-authz-broker's own aab.crypto (did:key encoding and
 * jws_sign_eddsa) from a PUBLIC test seed. Ed25519 is deterministic, so this
 * implementation must reproduce that token byte for byte.
 */

import { describe, it, expect } from "vitest";
import { createPrivateKey, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AAB_PRINCIPAL_HEADER,
  base58btc,
  createAabSigner,
  didKeyFromPrivate,
  isAabSigner,
  loadAabSignerFromEnv,
  signProof,
} from "../src/aab-principal.js";
import { createGatewayRequest } from "../src/advanced-memory.js";

const vector = JSON.parse(
  readFileSync(new URL("./fixtures/aab-principal-vector.json", import.meta.url), "utf8")
) as { seed_hex: string; did: string; claims: Record<string, unknown>; jws: string };

// PKCS#8 DER prefix for an Ed25519 private key, followed by the 32-byte seed.
const seedKey = createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(vector.seed_hex, "hex")]),
  format: "der",
  type: "pkcs8",
});

const VERSION = "sha256:" + "a".repeat(64);

function decodePrincipal(header: string) {
  return JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
}

function tmpKeyFile(mode = 0o600): string {
  const dir = mkdtempSync(join(tmpdir(), "aab-key-"));
  const file = join(dir, "agent.pem");
  const { privateKey } = generateKeyPairSync("ed25519");
  writeFileSync(file, privateKey.export({ format: "pem", type: "pkcs8" }));
  chmodSync(file, mode);
  return file;
}

describe("aab-principal: interop with bulletproof-authz-broker", () => {
  it("derives the same did:key as the broker", () => {
    expect(didKeyFromPrivate(seedKey)).toBe(vector.did);
  });

  it("produces a byte-identical proof JWS to aab.crypto.jws_sign_eddsa", () => {
    expect(signProof(seedKey, vector.claims)).toBe(vector.jws);
  });

  it("base58btc keeps leading zero bytes as '1'", () => {
    expect(base58btc(Buffer.from([0, 0, 1]))).toBe("112");
  });
});

describe("aab-principal: header", () => {
  it("carries class, version, instance and a verifiable did proof", () => {
    const signer = createAabSigner({ key: seedKey, agentClass: "memory-a2a", agentInstance: "nhi_m_1", agentVersion: VERSION });
    const p = decodePrincipal(signer.principalHeader(1_765_300_000));
    expect(p).toMatchObject({ agent_class: "memory-a2a", agent_version: VERSION, agent_instance: "nhi_m_1" });
    expect(p.identity.scheme).toBe("did");
    expect(p.identity.subject).toBe(vector.did);

    const [h, c, s] = p.identity.proof.split(".");
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg: "EdDSA", typ: "JWT" });
    const claims = JSON.parse(Buffer.from(c, "base64url").toString());
    expect(claims).toEqual({
      iss: vector.did, sub: vector.did, aud: "aab", iat: 1_765_300_000, exp: 1_765_300_120, agent_instance: "nhi_m_1",
    });
    const ok = verify(null, Buffer.from(`${h}.${c}`), createPublicKey(seedKey), Buffer.from(s, "base64url"));
    expect(ok).toBe(true);
  });

  it("refuses values the broker would reject", () => {
    expect(() => createAabSigner({ key: seedKey, agentClass: "-bad", agentInstance: "i", agentVersion: VERSION })).toThrow();
    expect(() => createAabSigner({ key: seedKey, agentClass: "c", agentInstance: "has space", agentVersion: VERSION })).toThrow();
    expect(() => createAabSigner({ key: seedKey, agentClass: "c", agentInstance: "i", agentVersion: "v1" })).toThrow();
    expect(() => createAabSigner({ key: seedKey, agentClass: "c", agentInstance: "i", agentVersion: VERSION, proofTtlS: 3600 })).toThrow();
  });
});

describe("aab-principal: configuration", () => {
  it("is off when AAB_AGENT_KEY_FILE is unset", () => {
    expect(loadAabSignerFromEnv({})).toBeNull();
  });

  it("loads a 0600 key", () => {
    const s = loadAabSignerFromEnv({ AAB_AGENT_KEY_FILE: tmpKeyFile(), AAB_AGENT_CLASS: "memory-a2a", AAB_AGENT_INSTANCE: "nhi_m_2" });
    expect(isAabSigner(s)).toBe(true);
    if (isAabSigner(s)) expect(s.did.startsWith("did:key:z6Mk")).toBe(true);
  });

  it("reports an error for a group/world-readable key, a missing class, or a missing file", () => {
    for (const env of [
      { AAB_AGENT_KEY_FILE: tmpKeyFile(0o644), AAB_AGENT_CLASS: "memory-a2a" },
      { AAB_AGENT_KEY_FILE: tmpKeyFile() },
      { AAB_AGENT_KEY_FILE: "/nonexistent/aab.pem", AAB_AGENT_CLASS: "memory-a2a" },
    ]) {
      const s = loadAabSignerFromEnv(env);
      expect(s).not.toBeNull();
      expect(isAabSigner(s)).toBe(false);
    }
  });
});

describe("createGatewayRequest with AAB", () => {
  function recorder() {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ job_id: "j" }), { status: 202 });
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }

  it("signs POSTs and leaves GETs unsigned", async () => {
    const { calls, fetchImpl } = recorder();
    const signer = createAabSigner({ key: seedKey, agentClass: "memory-a2a", agentInstance: "nhi_m_3", agentVersion: VERSION });
    const req = createGatewayRequest({ baseUrl: "http://gw", apiKey: "k", fetchImpl, aab: signer });
    await req("POST", "/api/v1/agents/a/invoke", { prompt: "x" });
    await req("GET", "/api/v1/jobs/j");
    const post = calls[0].init.headers as Record<string, string>;
    const get = calls[1].init.headers as Record<string, string>;
    expect(decodePrincipal(post[AAB_PRINCIPAL_HEADER]).agent_class).toBe("memory-a2a");
    expect(get[AAB_PRINCIPAL_HEADER]).toBeUndefined();
  });

  it("fails closed without dialing when AAB is configured but unusable", async () => {
    const { calls, fetchImpl } = recorder();
    const req = createGatewayRequest({ baseUrl: "http://gw", apiKey: "k", fetchImpl, aab: { error: "AAB broken" } });
    const res = await req("POST", "/api/v1/agents/a/invoke", { prompt: "x" });
    expect(res).toMatchObject({ status: 0, ok: false, transportError: "AAB broken" });
    expect(calls).toHaveLength(0);
  });

  it("sends no principal when AAB is off (unchanged behaviour)", async () => {
    const { calls, fetchImpl } = recorder();
    const req = createGatewayRequest({ baseUrl: "http://gw", apiKey: "k", fetchImpl });
    await req("POST", "/api/v1/agents/a/invoke", { prompt: "x" });
    expect((calls[0].init.headers as Record<string, string>)[AAB_PRINCIPAL_HEADER]).toBeUndefined();
  });
});
