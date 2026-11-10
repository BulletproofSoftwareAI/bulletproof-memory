// verifyDelegationToken must bind the token's claims to its signature.
//
// Before this test existed the verifier checked the signature against the
// token's own payload_hash and never recomputed that hash from the claims, so a
// holder of one genuine token could keep payload_hash + signed_payload and
// rewrite scope, permissions or expires_at. It also read `revoked` from the
// caller's copy and treated an unparseable expires_at as "not expired".
import { beforeEach, describe, expect, it } from "vitest";
import { AgentIdentityManager, type DelegationToken, type IdentityDeps } from "../src/agent-identity.js";

type Json = Record<string, any>;
let points: Record<string, Map<string, Json>>;
let failTokenRead: boolean;
const col = (c: string): Map<string, Json> => (points[c] ??= new Map());

function deps(): IdentityDeps {
  return {
    generateEmbedding: async () => [0.1, 0.2],
    storePoint: async (c, id, _v, payload) => { col(c).set(id, structuredClone(payload)); },
    scrollPoints: async () => [],
    searchPoints: async () => [],
    deletePoints: async () => {},
    updatePayload: async (c, ids, payload) => {
      for (const id of ids) { const p = col(c).get(id); if (p) col(c).set(id, { ...p, ...payload }); }
    },
    logAudit: async () => null,
    qdrantRequest: async (method, path, body: any) => {
      const get = path.match(/^\/collections\/([^/]+)\/points\/([^/]+)$/);
      if (method === "GET" && get) {
        const p = col(get[1]).get(get[2]);
        if (!p) throw new Error("Qdrant error: 404 - not found");
        return { result: { payload: structuredClone(p) } };
      }
      const many = path.match(/^\/collections\/([^/]+)\/points$/);
      if (method === "POST" && many && Array.isArray(body?.ids)) {
        if (failTokenRead && many[1] === "delegation_tokens") throw new Error("Qdrant error: 500 - stub failure");
        return {
          result: body.ids.filter((id: string) => col(many[1]).has(id))
            .map((id: string) => ({ id, payload: structuredClone(col(many[1]).get(id)) })),
        };
      }
      throw new Error(`unexpected qdrant call ${method} ${path}`);
    },
  };
}

let mgr: AgentIdentityManager;
let agentId: string;
let token: DelegationToken;

beforeEach(async () => {
  points = {};
  failTokenRead = false;
  mgr = new AgentIdentityManager(deps());
  agentId = (await mgr.createIdentity("verifier-test", ["read"])).id;
  token = await mgr.signDelegationToken(agentId, "read:project-a", ["read"], 3600);
});

describe("verifyDelegationToken binds claims to the signature", () => {
  it("accepts the token exactly as it was signed (not vacuous)", async () => {
    expect(await mgr.verifyDelegationToken(token)).toEqual({
      valid: true, expired: false, signature_valid: true, agent_active: true,
    });
  });

  it.each([
    ["scope", { scope: "admin:*" }],
    ["permissions", { permissions: ["read", "write", "admin"] }],
    ["expires_at", { expires_at: "2999-01-01T00:00:00.000Z" }],
    ["issued_at", { issued_at: "2000-01-01T00:00:00.000Z" }],
    ["token_id", { token_id: "00000000-0000-4000-8000-000000000000" }],
  ])("rejects a token whose %s was rewritten while payload_hash and signed_payload are kept", async (_n, change) => {
    const forged = { ...token, ...change } as DelegationToken;
    const res = await mgr.verifyDelegationToken(forged);
    expect(res.signature_valid).toBe(false);
    expect(res.valid).toBe(false);
  });

  it("ignores the token's own payload_hash: a wrong one changes nothing, and it cannot vouch for forged claims", async () => {
    expect((await mgr.verifyDelegationToken({ ...token, payload_hash: "00".repeat(32) })).valid).toBe(true);
    const other = await mgr.signDelegationToken(agentId, "admin:*", ["admin"], 3600);
    const spliced = { ...token, scope: other.scope, permissions: other.permissions, payload_hash: other.payload_hash };
    expect((await mgr.verifyDelegationToken(spliced as DelegationToken)).valid).toBe(false);
  });

  it("treats an unparseable expires_at as expired, even on a token signed that way", async () => {
    const res = await mgr.verifyDelegationToken({ ...token, expires_at: "never" });
    expect(res).toMatchObject({ valid: false, expired: true, error: "Invalid expires_at" });
  });

  it("rejects an expired token", async () => {
    const short = await mgr.signDelegationToken(agentId, "read:project-a", ["read"], -5);
    expect(await mgr.verifyDelegationToken(short)).toMatchObject({ valid: false, expired: true, signature_valid: true });
  });

  it("reads revocation from the stored record, not from the caller's copy", async () => {
    col("delegation_tokens").set(token.token_id, { ...col("delegation_tokens").get(token.token_id), revoked: true });
    const res = await mgr.verifyDelegationToken({ ...token, revoked: false });
    expect(res).toMatchObject({ valid: false, error: "Token revoked" });
  });

  it("fails closed when the stored record cannot be read", async () => {
    failTokenRead = true;
    expect(await mgr.verifyDelegationToken(token)).toMatchObject({ valid: false, error: "Revocation status unavailable" });
  });

  it("rejects a malformed token without throwing", async () => {
    for (const bad of [null, {}, { ...token, permissions: "read" }, { ...token, signed_payload: undefined }]) {
      expect(await mgr.verifyDelegationToken(bad as unknown as DelegationToken)).toMatchObject({ valid: false, error: "Malformed token" });
    }
  });
});
