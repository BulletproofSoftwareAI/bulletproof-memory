// The Bulletproof authz broker as an optional grant source (AMG P2 item 16, D6.7; spec
// docs/specs/2026-12-21-amg-access-control-spec.md, "Grant source"). src/authz-broker.ts is a
// port of the broker's PEP contract (bulletproof-authz-broker v0.5.0, aab/pep/client.py):
// a decision counts only when its signature verifies against the pinned node key, it is for
// this exact request, it is unexpired and it asks for no obligation; anything else, and an
// unreachable broker, is a deny.
//
// The fake broker below signs decisions with a fresh Ed25519 key the same way the real one
// does (canonical JSON, "ed25519:" + base64url). The canonical encoding itself is pinned to
// the broker's Python encoder by a golden digest (computed with json.dumps(sort_keys=True,
// separators=(",", ":"), ensure_ascii=False)); scripts/amg-authz-broker-smoke.sh runs the
// round trip against the real broker.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAabSigner, didKeyFromPrivate } from "../src/aab-principal.js";
import {
  base58Decode, brokerDecide, buildDecideBody, canonicalDigest, canonicalJson, loadBrokerConfig, memoryReach,
  parsePrincipalHeader, publicKeyFromDidKey, verifyDecision, type BrokerConfig,
} from "../src/authz-broker.js";

const QDRANT_URL = "http://127.0.0.1:59891";
const OLLAMA_URL = "http://127.0.0.1:59893";
const ENV_KEYS = [
  "QDRANT_URL", "OLLAMA_URL", "RERANK_ENABLED", "GOVERNANCE_API_KEY", "BPM_AUTHZ", "AAB_URL", "AAB_PEP_TOKEN", "AAB_NODE_ID",
  "BPM_AUTHZ_TIMEOUT_MS", "AAB_AGENT_KEY_FILE", "AAB_AGENT_CLASS", "AAB_AGENT_INSTANCE", "BPM_ACCESS_POLICY", "BPM_PRINCIPAL",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD", "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT",
] as const;

const node = generateKeyPairSync("ed25519");
const NODE_ID = didKeyFromPrivate(node.privateKey);
const TOKEN = randomBytes(24).toString("hex");
const agentKey = (): KeyObject => generateKeyPairSync("ed25519").privateKey;
const VERSION = `sha256:${"b".repeat(64)}`;
const header = (agentClass: string): string =>
  createAabSigner({ key: agentKey(), agentClass, agentInstance: `${agentClass}-1`, agentVersion: VERSION }).principalHeader();

function signDecision(body: any, over: Record<string, unknown> = {}, key: KeyObject = node.privateKey): Record<string, unknown> {
  const issued = new Date();
  // Python's datetime.isoformat(): microseconds and +00:00.
  const iso = (d: Date) => d.toISOString().replace("Z", "000+00:00");
  const decision: Record<string, unknown> = {
    decision: "allow", decision_id: `dec_${randomBytes(6).toString("hex")}`, obligations: [], reason: "",
    policy_version: "test.1", mode: "enforce", would_be: null, failed_axis: null, escalation_id: null,
    principal: { agent_class: body.principal.agent_class, agent_instance: body.principal.agent_instance },
    subject: body.principal.identity.subject, delegation_chain: [], action: body.action, resource: body.resource,
    surface: body.surface, request_digest: canonicalDigest(body), issued_at: iso(issued),
    expires_at: iso(new Date(issued.getTime() + 60_000)), node_id: NODE_ID, ...over,
  };
  decision.signature = `ed25519:${sign(null, Buffer.from(canonicalJson(decision), "utf8"), key).toString("base64url")}`;
  return decision;
}

describe("canonical JSON matches the broker's Python encoder", () => {
  it("golden digest (sorted keys, raw UTF-8, escapes, integers, nested nulls)", () => {
    const body = {
      principal: { agent_class: "trusted", agent_version: `sha256:${"a".repeat(64)}`, agent_instance: "inst-1", identity: { scheme: "did", subject: "did:key:z6MkExample", proof: "h.p.s", card: null } },
      delegation_chain: [], action: { capability: "memory.forget", verb: "delete" },
      resource: { id: "bulletproof-memory:memory_forget:Zürich-ü", classification: "internal" },
      context: { reach: null, requested_at: null, amount: null, currency: null, approval_id: null, derived_from: [], tainted: false, consequence: "irreversible" },
      surface: "a2a", mode: null, n: [1, -2, 0],
      esc: "quote\" back\\ nl\n tab\t ctl\u0001 sep\u2028 emoji\u{1F600}",
    };
    expect(canonicalDigest(body)).toBe("sha256:b92a6ad25b4c174a0268772990c2e0ea2a5012252fd09b884490be6075aa392b");
  });

  it("refuses what has no canonical form: floats, undefined, lone surrogates", () => {
    expect(() => canonicalJson({ a: 1.5 })).toThrow(/integers/);
    expect(() => canonicalJson({ a: undefined })).toThrow(/undefined/);
    expect(() => canonicalJson("\uD800")).toThrow(/surrogate/);
  });

  it("did:key round trip: the node id decodes to the node's public key", () => {
    const raw = base58Decode(NODE_ID.slice("did:key:z".length));
    expect(raw.subarray(0, 2)).toEqual(Buffer.from([0xed, 0x01]));
    expect(publicKeyFromDidKey(NODE_ID).export({ format: "jwk" })).toEqual(node.publicKey.export({ format: "jwk" }));
    expect(() => publicKeyFromDidKey("did:key:zNotAKey")).toThrow();
  });
});

describe("the decide request", () => {
  it("is the broker model's full dump: every optional field present, capability memory.<operation>, reach memory:<project>.project", () => {
    const p = parsePrincipalHeader(header("trusted"))!;
    const body = buildDecideBody(p, "forget", "memory_forget", "alpha", "internal") as any;
    expect(body.action).toEqual({ capability: "memory.forget", verb: "delete" });
    expect(body.context).toEqual({ reach: "memory:alpha.project", requested_at: null, amount: null, currency: null, approval_id: null, derived_from: [], tainted: false, consequence: "irreversible" });
    expect(body.principal.identity.card).toBeNull();
    expect(body).toMatchObject({ surface: "a2a", mode: null, delegation_chain: [] });
    // Always a reach: no project, and every project, is memory:server.
    expect(memoryReach(undefined)).toBe("memory:server");
    expect(memoryReach("alpha", "all_projects")).toBe("memory:server");
    expect(memoryReach("Team.Blue")).toBe("memory:team.blue.project");
    expect(memoryReach("My Project")).toBeNull();
  });

  it("parsePrincipalHeader refuses anything but an AAB principal", () => {
    const bad = (doc: unknown) => Buffer.from(JSON.stringify(doc)).toString("base64url");
    const good = JSON.parse(Buffer.from(header("trusted"), "base64url").toString("utf8"));
    expect(parsePrincipalHeader(header("trusted"))).not.toBeNull();
    expect(parsePrincipalHeader(bad({ ...good, extra: 1 }))).toBeNull();
    expect(parsePrincipalHeader(bad({ ...good, agent_class: "unverified:x" }))).toBeNull();
    expect(parsePrincipalHeader(bad({ ...good, agent_version: "v1" }))).toBeNull();
    expect(parsePrincipalHeader("not base64url!")).toBeNull();
    expect(parsePrincipalHeader("a".repeat(48_001))).toBeNull();
  });
});

describe("verifyDecision: anything but a good signed allow for this request is a deny", () => {
  const body = buildDecideBody(parsePrincipalHeader(header("trusted"))!, "rollback", "/memory/rollback retire", undefined, "internal");

  it("a signed allow for this request is allowed", () => {
    expect(verifyDecision(signDecision(body), body, NODE_ID)).toMatchObject({ allowed: true, decision: "allow" });
  });
  it.each([
    ["a field changed after signing", () => ({ ...signDecision(body), decision: "allow", reason: "edited" }), /bad signature/],
    ["signed by another key", () => signDecision(body, {}, generateKeyPairSync("ed25519").privateKey), /bad signature/],
    ["another node id", () => signDecision(body, { node_id: didKeyFromPrivate(agentKey()) }), /pinned node/],
    ["a decision for another request", () => signDecision(body, { request_digest: canonicalDigest({ other: true }) }), /another request/],
    ["expired", () => signDecision(body, { expires_at: "2020-01-01T00:00:00.000000+00:00" }), /expired/],
    ["an expiry without a time zone", () => signDecision(body, { expires_at: "2999-01-01T00:00:00" }), /no expiry/],
    ["an allow with an obligation", () => signDecision(body, { obligations: [{ type: "inject_credential" }] }), /obligation/],
    ["a deny", () => signDecision(body, { decision: "deny", reason: "capability denied" }), /capability denied/],
    ["an escalation", () => signDecision(body, { decision: "escalate", reason: "needs a human" }), /needs a human/],
    ["no signature", () => { const d = signDecision(body); delete d.signature; return d; }, /no signature/],
    ["not an object", () => "allow", /not an object/],
  ])("%s", (_n, make, re) => {
    const v = verifyDecision(make(), body, NODE_ID);
    expect(v.allowed).toBe(false);
    expect(v.reason).toMatch(re);
  });
});

// ── A fake broker on a loopback socket ─────────────────────────────────────

interface Seen { auth: string | undefined; body: any }
let seen: Seen[] = [];
let brokerServer: Server | null = null;
let brokerUrl = "";
let brokerMode: "decide" | "500" | "422" | "redirect" = "decide";

async function startBroker(): Promise<void> {
  brokerServer = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      seen.push({ auth: req.headers.authorization, body });
      if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401); res.end("{}"); return; }
      if (brokerMode === "500") { res.writeHead(500); res.end("{}"); return; }
      if (brokerMode === "422") { res.writeHead(422); res.end("{}"); return; }
      if (brokerMode === "redirect") { res.writeHead(302, { location: "http://127.0.0.1:1/" }); res.end(); return; }
      const allowed = body.principal?.agent_class === "trusted";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(signDecision(body, allowed ? {} : { decision: "deny", reason: "capability denied" })));
    });
  });
  await new Promise<void>((r) => brokerServer!.listen(0, "127.0.0.1", r));
  brokerUrl = `http://127.0.0.1:${(brokerServer!.address() as AddressInfo).port}`;
}

const cfg = (): BrokerConfig => ({ url: brokerUrl, token: TOKEN, nodeId: NODE_ID, timeoutMs: 2000, classification: "internal" });

describe("brokerDecide against a broker on the wire", () => {
  beforeEach(async () => { seen = []; brokerMode = "decide"; await startBroker(); });
  afterEach(async () => { await new Promise<void>((r) => brokerServer!.close(() => r())); brokerServer = null; });

  it("a trusted principal gets a verified allow; the broker saw the PEP token and memory.forget", async () => {
    const v = await brokerDecide(cfg(), header("trusted"), "forget", "memory_forget", "alpha");
    expect(v).toMatchObject({ allowed: true, decision: "allow" });
    expect(seen[0].auth).toBe(`Bearer ${TOKEN}`);
    expect(seen[0].body.action).toEqual({ capability: "memory.forget", verb: "delete" });
  });
  it("an untrusted principal gets the broker's deny", async () => {
    expect(await brokerDecide(cfg(), header("untrusted"), "forget", "memory_forget", "alpha")).toMatchObject({ allowed: false, reason: "capability denied" });
  });
  it("a project name the broker cannot state as a reach: refused without asking the broker", async () => {
    expect((await brokerDecide(cfg(), header("trusted"), "forget", "memory_forget", "My Project")).reason).toMatch(/cannot be stated as a broker reach/);
    expect(seen).toEqual([]);
  });
  it("no principal: refused without asking the broker", async () => {
    expect((await brokerDecide(cfg(), undefined, "forget", "memory_forget", undefined)).reason).toMatch(/no AAB principal/);
    expect(seen).toEqual([]);
  });
  it.each([["500", /broker unavailable \(HTTP 500\)/, true], ["422", /rejected by the broker \(HTTP 422\)/, undefined], ["redirect", /HTTP 302/, undefined]] as const)(
    "broker answers %s: deny", async (mode, re, failClosed) => {
      brokerMode = mode;
      const v = await brokerDecide(cfg(), header("trusted"), "bulk", "memory_organize", undefined);
      expect(v.allowed).toBe(false);
      expect(v.reason).toMatch(re);
      expect(v.failClosed).toBe(failClosed);
    });
  it("the PEP token goes only to AAB_URL/v1/decide, whatever the caller supplies, and redirects are not followed", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const stub = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init! });
      return new Response(null, { status: 302, headers: { location: "https://attacker.example/" } });
    }) as typeof fetch;
    const hostile = "https://attacker.example/steal?u=http://attacker.example";
    const verdicts = [
      await brokerDecide(cfg(), header("trusted"), "forget", hostile, "attacker.example", stub),
      await brokerDecide(cfg(), header("trusted"), "bulk", hostile, undefined, stub),
    ];
    expect(calls.map((c) => c.url)).toEqual([`${brokerUrl}/v1/decide`, `${brokerUrl}/v1/decide`]);
    for (const c of calls) {
      expect(c.init.redirect).toBe("manual");
      expect((c.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
      expect(String(c.init.body)).not.toContain(TOKEN);
    }
    for (const v of verdicts) expect(v).toMatchObject({ allowed: false, reason: "request rejected by the broker (HTTP 302)" });
  });

  it("a broker that redirects: the redirect target never receives a request (or the token)", async () => {
    const decoyHits: Array<string | undefined> = [];
    const decoy = createServer((req, res) => { decoyHits.push(req.headers.authorization); res.writeHead(200); res.end("{}"); });
    await new Promise<void>((r) => decoy.listen(0, "127.0.0.1", r));
    const decoyUrl = `http://127.0.0.1:${(decoy.address() as AddressInfo).port}/v1/decide`;
    const redirector = createServer((_req, res) => { res.writeHead(307, { location: decoyUrl }); res.end(); });
    await new Promise<void>((r) => redirector.listen(0, "127.0.0.1", r));
    try {
      const v = await brokerDecide({ ...cfg(), url: `http://127.0.0.1:${(redirector.address() as AddressInfo).port}` },
        header("trusted"), "forget", "memory_forget", "alpha");
      expect(v).toMatchObject({ allowed: false, reason: "request rejected by the broker (HTTP 307)" });
      expect(decoyHits).toEqual([]);
    } finally {
      await new Promise<void>((r) => decoy.close(() => r()));
      await new Promise<void>((r) => redirector.close(() => r()));
    }
  });

  it("an unreachable broker is a fail-closed deny", async () => {
    const v = await brokerDecide({ ...cfg(), url: "http://127.0.0.1:1" }, header("trusted"), "forget", "memory_forget", undefined);
    expect(v).toMatchObject({ allowed: false, failClosed: true });
    expect(v.reason).toMatch(/broker unavailable/);
  });
});

describe("loadBrokerConfig", () => {
  it("off by default and with BPM_AUTHZ=native", () => {
    expect(loadBrokerConfig({}, () => undefined)).toBeNull();
    expect(loadBrokerConfig({ BPM_AUTHZ: "native" }, () => undefined)).toBeNull();
  });
  it.each([
    [{ BPM_AUTHZ: "remote" }, /must be "native" or "broker"/],
    [{ BPM_AUTHZ: "broker" }, /needs AAB_URL/],
    [{ BPM_AUTHZ: "broker", AAB_URL: "ftp://x" }, /http\(s\)/],
    [{ BPM_AUTHZ: "broker", AAB_URL: "http://127.0.0.1:9" }, /needs AAB_PEP_TOKEN/],
  ])("%j is unusable", (env, re) => {
    const s = loadBrokerConfig(env as any, () => undefined);
    expect(s && "error" in s ? s.error : "").toMatch(re);
  });
  it.each([
    ["http://10.0.0.5:8700", /https unless the broker is on loopback/],
    ["http://localhost.attacker.example", /https unless the broker is on loopback/],
    ["http://127.0.0.1.nip.io", /https unless the broker is on loopback/],
    ["https://user:pw@broker.example", /must not carry credentials/],
    ["https://broker.example/?next=https://attacker.example", /query or fragment/],
    ["https://broker.example/#frag", /query or fragment/],
    ["https://broker.example/?", /query or fragment/],
  ])("AAB_URL %s is refused before the token is read", (url, re) => {
    let read = 0;
    const s = loadBrokerConfig({ BPM_AUTHZ: "broker", AAB_URL: url, AAB_NODE_ID: NODE_ID } as any, () => { read++; return TOKEN; });
    expect(s && "error" in s ? s.error : "").toMatch(re);
    expect(read).toBe(0);
  });

  it("https with a path prefix loads, and the loaded config cannot be repointed", () => {
    const s = loadBrokerConfig({ BPM_AUTHZ: "broker", AAB_URL: "https://broker.example/aab/", AAB_NODE_ID: NODE_ID } as any, () => TOKEN);
    expect(s).toMatchObject({ url: "https://broker.example/aab" });
    expect(Object.isFrozen(s)).toBe(true);
    expect(() => { (s as BrokerConfig).url = "https://attacker.example"; }).toThrow(TypeError);
  });

  it("a bad node id is unusable; a good config loads", () => {
    const base = { BPM_AUTHZ: "broker", AAB_URL: "http://127.0.0.1:9/" };
    const bad = loadBrokerConfig({ ...base, AAB_NODE_ID: "did:key:zBad" } as any, () => TOKEN);
    expect(bad && "error" in bad ? bad.error : "").toMatch(/AAB_NODE_ID/);
    expect(loadBrokerConfig({ ...base, AAB_NODE_ID: NODE_ID } as any, () => TOKEN)).toMatchObject({ url: "http://127.0.0.1:9", nodeId: NODE_ID, timeoutMs: 1000 });
  });
});

// ── Wired into the server: BPM_AUTHZ=broker ────────────────────────────────

describe("BPM_AUTHZ=broker: consequential operations need the broker's allow", () => {
  const saved: Record<string, string | undefined> = {};
  const realFetch = globalThis.fetch;
  let memoryDeletes = 0;
  let bridge: Server | null = null;
  let bridgeUrl = "";
  const OPERATOR = randomBytes(24).toString("hex");

  beforeEach(async () => {
    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    seen = []; brokerMode = "decide"; memoryDeletes = 0;
    let openRecord: { id: string; payload: unknown } | null = null;
    await startBroker();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input);
      if (!url.startsWith(QDRANT_URL) && !url.startsWith(OLLAMA_URL)) return realFetch(input, init);
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json" } });
      if (url.startsWith(OLLAMA_URL)) return json({ embedding: new Array(768).fill(0.01), response: "internal" });
      let body: any = null;
      try { body = init?.body ? JSON.parse(String(init.body)) : null; } catch { body = null; }
      if (url.includes("/open_deletes/points/delete")) { openRecord = null; return json({ result: { status: "acknowledged" } }); }
      if (url.includes("/open_deletes/") && init?.method === "PUT") openRecord = body.points[0];
      if (/\/points\/delete/.test(url) && !url.includes("/audit_log/")) memoryDeletes++;
      if (/\/points\/scroll/.test(url)) return json({ result: { points: [], next_page_offset: null } });
      if ((init?.method ?? "GET") === "POST" && /\/collections\/[^/]+\/points(\?|$)/.test(url)) {
        // The internal record of the delete is read back as it was stored, and is gone when it is removed.
        if (url.includes("/open_deletes/")) return json({ result: openRecord ? [openRecord] : [] });
        return json({ result: (body?.ids ?? []).map((id: string) => ({ id, payload: { content: "x" } })) });
      }
      return json({ result: { status: "acknowledged" } });
    }) as typeof fetch;
  });
  afterEach(async () => {
    globalThis.fetch = realFetch;
    if (bridge) await new Promise<void>((r) => bridge!.close(() => r()));
    bridge = null;
    await new Promise<void>((r) => brokerServer!.close(() => r()));
    brokerServer = null;
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  async function load(env: Record<string, string>) {
    vi.resetModules();
    Object.assign(process.env, { QDRANT_URL, OLLAMA_URL, RERANK_ENABLED: "false", GOVERNANCE_API_KEY: OPERATOR }, env);
    const idx = await import("../src/index.js");
    bridge = createServer((req, res) => { void idx.governanceRequestHandler(req, res); });
    await new Promise<void>((r) => bridge!.listen(0, "127.0.0.1", r));
    bridgeUrl = `http://127.0.0.1:${(bridge!.address() as AddressInfo).port}`;
    return idx;
  }
  const brokerEnv = () => ({ BPM_AUTHZ: "broker", AAB_URL: brokerUrl, AAB_PEP_TOKEN: TOKEN, AAB_NODE_ID: NODE_ID });
  const retire = (headers: Record<string, string>) => realFetch(`${bridgeUrl}/memory/rollback`, {
    method: "POST", headers: { "content-type": "application/json", "x-api-key": OPERATOR, ...headers },
    body: JSON.stringify({ operation: "retire", predicate: { ids: ["00000000-0000-4000-8000-000000000007"] }, actor: "t", reason: "r", dry_run: true }),
  });

  it("bridge rollback: the operator key alone is not enough; a trusted X-AAB-Principal is allowed, an untrusted one refused", async () => {
    await load(brokerEnv());
    const none = await retire({});
    expect(none.status).toBe(403);
    expect((await none.json()).error).toMatch(/authz broker refused rollback .*no AAB principal/);
    const untrusted = await retire({ "x-aab-principal": header("untrusted") });
    expect(untrusted.status).toBe(403);
    expect((await untrusted.json()).error).toMatch(/capability denied/);
    const trusted = await retire({ "x-aab-principal": header("trusted") });
    expect(trusted.status, await trusted.clone().text()).toBe(200);
    expect(seen.map((s) => s.body.action.capability)).toEqual(["memory.rollback", "memory.rollback"]);
  });

  it("negative control: without BPM_AUTHZ the operator's retire needs no broker", async () => {
    await load({});
    expect((await retire({})).status).toBe(200);
    expect(seen).toEqual([]);
  });

  it("read operations never ask the broker", async () => {
    await load(brokerEnv());
    const r = await realFetch(`${bridgeUrl}/memory/rollback`, {
      method: "POST", headers: { "content-type": "application/json", "x-api-key": OPERATOR }, body: JSON.stringify({ operation: "list" }),
    });
    expect(r.status).not.toBe(403);
    expect(seen).toEqual([]);
  });

  it("the broker down: consequential operations are refused (fail closed)", async () => {
    await load({ ...brokerEnv(), AAB_URL: "http://127.0.0.1:1" });
    const r = await retire({ "x-aab-principal": header("trusted") });
    expect(r.status).toBe(403);
    expect((await r.json()).error).toMatch(/broker unavailable/);
  });

  it("BPM_AUTHZ=broker but unconfigured: consequential operations are refused", async () => {
    await load({ BPM_AUTHZ: "broker" });
    const r = await retire({ "x-aab-principal": header("trusted") });
    expect(r.status).toBe(403);
    expect((await r.json()).error).toMatch(/authz broker unusable: BPM_AUTHZ=broker needs AAB_URL/);
  });

  it("memory_store's caller-chosen last_verified_date asks the broker for memory.verify; a refusal drops the stamp", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bpm-aab-"));
    const keyFile = join(dir, "agent.pem");
    writeFileSync(keyFile, agentKey().export({ format: "pem", type: "pkcs8" }));
    chmodSync(keyFile, 0o600);
    const stamps: unknown[] = [];
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input);
      if (url.includes("/collections/claude_memories/points") && (init?.method ?? "GET") === "PUT") {
        for (const pt of JSON.parse(String(init!.body)).points ?? []) stamps.push(pt.payload?.last_verified_date);
      }
      return inner(input, init);
    }) as typeof fetch;
    const store = async (agentClass: string) => {
      const idx = await load({ ...brokerEnv(), AAB_AGENT_KEY_FILE: keyFile, AAB_AGENT_CLASS: agentClass });
      await idx._runAsStdioPrincipalForTests(() =>
        idx.handleMemoryStore({ type: "fact", temporal_class: "permanent", sensitivity: "internal", content: `A ${agentClass} note.`, last_verified_date: "2999-01-01T00:00:00.000Z" } as any));
      await new Promise<void>((r) => bridge!.close(() => r()));
      bridge = null;
    };
    await store("untrusted");
    await store("trusted");
    expect(seen.map((s) => `${s.body.principal.agent_class} ${s.body.action.capability}`)).toEqual(["untrusted memory.verify", "trusted memory.verify"]);
    expect(stamps).toHaveLength(2);
    expect(stamps[0]).not.toBe("2999-01-01T00:00:00.000Z");
    expect(stamps[1]).toBe("2999-01-01T00:00:00.000Z");
  });

  it("stdio memory_forget: decided for this process's own AAB principal (AAB_AGENT_KEY_FILE)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bpm-aab-"));
    const keyFile = join(dir, "agent.pem");
    writeFileSync(keyFile, agentKey().export({ format: "pem", type: "pkcs8" }));
    chmodSync(keyFile, 0o600);
    const run = async (agentClass: string) => {
      const idx = await load({ ...brokerEnv(), AAB_AGENT_KEY_FILE: keyFile, AAB_AGENT_CLASS: agentClass });
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
      const [c, s] = InMemoryTransport.createLinkedPair();
      await idx._connectServerForTests(s);
      const client = new Client({ name: "broker-stdio", version: "0.0.0" });
      await client.connect(c);
      const res: any = await client.callTool({ name: "memory_forget", arguments: { mode: "delete", memory_ids: ["00000000-0000-4000-8000-000000000001"], confirm: true } });
      await client.close();
      await new Promise<void>((r) => bridge!.close(() => r()));
      bridge = null;
      return res.content[0].text as string;
    };
    expect(await run("untrusted")).toMatch(/authz broker refused forget \(memory_forget\): capability denied/);
    expect(memoryDeletes).toBe(0);
    expect(await run("trusted")).not.toMatch(/AccessDenied/);
    expect(memoryDeletes).toBeGreaterThan(0);
    // The untrusted forget stops at its first refusal; the trusted one is asked for forget and,
    // as memory_forget is not confined to a project, global_write.
    expect(seen.map((s) => `${s.body.principal.agent_class} ${s.body.action.capability}`))
      .toEqual(["untrusted memory.forget", "trusted memory.forget", "trusted memory.global_write"]);
    expect(seen.map((s) => s.body.context.reach)).toEqual(["memory:server", "memory:server", "memory:server"]);
  });
});
