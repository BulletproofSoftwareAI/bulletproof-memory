// Re-review finding 4: proof keys on a PROOF_STATE_DIR shared by concurrent starts.
//
// Contract: only the PRIVATE key is ever published, by a no-replace link(2) from an
// unpredictable 0600 temporary file; a start that loses (EEXIST) adopts the key already
// published. The public key is always derived from the private key, written if absent,
// and must match if present. So there is no lock to steal or wait on, a paused generator
// cannot overwrite another's key, and every state a crash can leave (a temporary file, a
// private key without its public half) is repaired by the next start. With PROOF_STATE_DIR
// set, a proof-engine failure stops the server.

import { describe, it, expect, afterAll } from "vitest";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, utimesSync, readdirSync, statSync, chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import crypto from "node:crypto";

import { initGuardrailProofs, type GuardrailProofEngine } from "../src/guardrail-proofs.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = mkdtempSync(join(tmpdir(), "bpm-keyrace-"));
afterAll(() => {
  for (const d of readdirSync(root)) chmodSync(join(root, d), 0o700);
  rmSync(root, { recursive: true, force: true });
});
let n = 0;
function stateDir() {
  const dir = join(root, `s${++n}`);
  const keysDir = join(dir, "keys");
  return {
    dir,
    keysDir,
    priv: join(keysDir, "ed25519-private.pem"),
    pub: join(keysDir, "ed25519-public.pem"),
    opts: (db: string) => ({
      dbPath: join(dir, db),
      keysDir,
      privateKeyPath: join(keysDir, "ed25519-private.pem"),
      publicKeyPath: join(keysDir, "ed25519-public.pem"),
      policyVersion: "1.0.0",
      rekorUrl: null,
      generateKeysIfAbsent: true,
    }),
  };
}
const newPair = () =>
  crypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
const derivedPublic = (privPem: string) =>
  crypto.createPublicKey(crypto.createPrivateKey(privPem)).export({ type: "spki", format: "pem" }).toString();
function sign(engine: GuardrailProofEngine): string {
  const req = { tool_name: "t", args_hash: "00", session_id: "s", timestamp: new Date().toISOString() };
  return engine.postProof({
    h1: engine.preProof(req), operation_id: crypto.randomUUID(),
    hook_log: { pre_hook_ran: true, post_hook_ran: true, policy_checks: [], duration_ms: 1 }, policy_decision: "ALLOW", req,
  });
}
async function verifiesWithDiskKeys(s: ReturnType<typeof stateDir>, db: string, id: string): Promise<boolean> {
  const v = await initGuardrailProofs({ ...s.opts(db), generateKeysIfAbsent: false });
  return (await v.verifyProof(id)).signature_valid;
}
const onlyThePair = (s: ReturnType<typeof stateDir>) =>
  expect(readdirSync(s.keysDir).sort()).toEqual(["ed25519-private.pem", "ed25519-public.pem"]);

describe("a paused generator cannot overwrite another start's key", () => {
  it("A pauses just before publishing; B generates and publishes; A resumes and adopts B's key", async () => {
    const s = stateDir();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let paused = false;
    const a = initGuardrailProofs({ ...s.opts("a.db"), __beforePublishForTests: async () => { paused = true; await gate; } });
    for (let i = 0; i < 100 && !paused; i++) await new Promise((r) => setTimeout(r, 20));
    expect(paused, "generator A reached its publish point").toBe(true);
    const b = await initGuardrailProofs(s.opts("b.db"));
    const published = readFileSync(s.priv, "utf8");
    release();
    const engineA = await a;
    expect(readFileSync(s.priv, "utf8")).toBe(published); // A did not replace it
    expect(readFileSync(s.pub, "utf8")).toBe(derivedPublic(published));
    expect(await verifiesWithDiskKeys(s, "a.db", sign(engineA))).toBe(true);
    expect(await verifiesWithDiskKeys(s, "b.db", sign(b))).toBe(true);
    onlyThePair(s);
  });
});

describe("every state a crash can leave is repaired by the next start, without waiting", () => {
  it("a leftover private-key temporary file (crash before publishing): generated afresh, temp removed", async () => {
    const s = stateDir();
    mkdirSync(s.keysDir, { recursive: true, mode: 0o700 });
    const tmp = join(s.keysDir, ".ed25519-private.pem.0123456789abcdef01234567.tmp");
    writeFileSync(tmp, newPair().privateKey, { mode: 0o600 });
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(tmp, old, old);
    await initGuardrailProofs(s.opts("a.db"));
    expect(readFileSync(s.pub, "utf8")).toBe(derivedPublic(readFileSync(s.priv, "utf8")));
    onlyThePair(s);
  });

  it("the private key published, the public one missing (crash between the two): public derived and written", async () => {
    const s = stateDir();
    mkdirSync(s.keysDir, { recursive: true, mode: 0o700 });
    const pair = newPair();
    writeFileSync(s.priv, pair.privateKey, { mode: 0o600 });
    await initGuardrailProofs(s.opts("a.db"));
    expect(readFileSync(s.priv, "utf8")).toBe(pair.privateKey);
    expect(readFileSync(s.pub, "utf8")).toBe(pair.publicKey);
    expect(statSync(s.pub).mode & 0o777).toBe(0o644);
    onlyThePair(s);
  });

  it("the private key published and a public-key temporary left behind: repaired, temp removed", async () => {
    const s = stateDir();
    mkdirSync(s.keysDir, { recursive: true, mode: 0o700 });
    const pair = newPair();
    writeFileSync(s.priv, pair.privateKey, { mode: 0o600 });
    const tmp = join(s.keysDir, ".ed25519-public.pem.0123456789abcdef01234567.tmp");
    writeFileSync(tmp, "partial", { mode: 0o600 });
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(tmp, old, old);
    await initGuardrailProofs(s.opts("a.db"));
    expect(readFileSync(s.pub, "utf8")).toBe(pair.publicKey);
    onlyThePair(s);
  });

  it("a lock file left by the previous protocol: ignored, no waiting", async () => {
    const s = stateDir();
    mkdirSync(s.keysDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(s.keysDir, ".ed25519.generate.lock"), "", { mode: 0o600 });
    const t0 = Date.now();
    await initGuardrailProofs(s.opts("a.db"));
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(existsSync(s.priv) && existsSync(s.pub)).toBe(true);
  }, 10_000);

  it("a public key that does not match the private key: refused, nothing overwritten", async () => {
    const s = stateDir();
    mkdirSync(s.keysDir, { recursive: true, mode: 0o700 });
    const a = newPair();
    const b = newPair();
    writeFileSync(s.priv, a.privateKey, { mode: 0o600 });
    writeFileSync(s.pub, b.publicKey, { mode: 0o644 });
    await expect(initGuardrailProofs(s.opts("a.db"))).rejects.toThrow(/does not match/);
    expect(readFileSync(s.pub, "utf8")).toBe(b.publicKey);
    expect(readFileSync(s.priv, "utf8")).toBe(a.privateKey);
  });

  it("a public key with no private key and no proofs recorded: a new pair (the orphan kept aside; refusal once proofs exist is in proof-keys-hardening)", async () => {
    const s = stateDir();
    mkdirSync(s.keysDir, { recursive: true, mode: 0o700 });
    writeFileSync(s.pub, newPair().publicKey, { mode: 0o644 });
    await initGuardrailProofs(s.opts("a.db"));
    expect(readFileSync(s.pub, "utf8")).toBe(derivedPublic(readFileSync(s.priv, "utf8")));
  });
});

describe("concurrent first starts (separate processes)", () => {
  it("six processes started together all initialise, and all sign with the one published pair", async () => {
    const s = stateDir();
    const entry = pathToFileURL(join(here, "..", "dist", "guardrail-proofs.js")).href;
    const script = join(root, `racer-${n}.mjs`);
    writeFileSync(
      script,
      `const { initGuardrailProofs } = await import(${JSON.stringify(entry)});\n` +
        `const [db, go] = [process.argv[2], Number(process.argv[3])];\n` +
        `while (Date.now() < go) {}\n` +
        `try {\n` +
        `  const e = await initGuardrailProofs({ ...${JSON.stringify(s.opts("DB"))}, dbPath: db });\n` +
        `  const req = { tool_name: "t", args_hash: "00", session_id: "s", timestamp: new Date().toISOString() };\n` +
        `  const id = e.postProof({ h1: e.preProof(req), operation_id: crypto.randomUUID(), hook_log: { pre_hook_ran: true, post_hook_ran: true, policy_checks: [], duration_ms: 1 }, policy_decision: "ALLOW", req });\n` +
        `  console.log("ok " + id);\n` +
        `} catch (err) { console.log("fail " + (err && err.message)); process.exit(1); }\n`,
    );
    mkdirSync(s.dir, { recursive: true });
    const go = Date.now() + 1500;
    const runs = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        new Promise<{ out: string; db: string }>((resolve) => {
          const db = `racer-${i}.db`;
          const c = spawn(process.execPath, [script, join(s.dir, db), String(go)], { stdio: ["ignore", "pipe", "ignore"] });
          let out = "";
          c.stdout.on("data", (d) => (out += d));
          c.on("close", () => resolve({ out: out.trim(), db }));
        }),
      ),
    );
    for (const r of runs) expect(r.out, r.out).toMatch(/^ok /);
    for (const r of runs) expect(await verifiesWithDiskKeys(s, r.db, r.out.slice(3)), r.db).toBe(true);
    onlyThePair(s);
  }, 30_000);
});

describe("with PROOF_STATE_DIR set, a proof-engine failure stops the server", () => {
  // The built server is started against an in-process Qdrant stub that answers every
  // request with 200, so main() gets past waitForQdrant and the audit collection to the
  // proof engine without a real Qdrant. Ollama points at a closed port (fails fast).
  async function startServer(extraEnv: Record<string, string>): Promise<{ code: number | null; stderr: string }> {
    const stub = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", time: 0, result: { collections: [], points: [], count: 0, points_count: 0 } }));
    });
    await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    try {
      return await new Promise((resolve) => {
        const c = spawn(process.execPath, [join(here, "..", "dist", "index.js")], {
          env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", QDRANT_URL: url, OLLAMA_URL: "http://127.0.0.1:1", RERANK_ENABLED: "false", REKOR_ENABLED: "false", ...extraEnv },
          stdio: ["pipe", "ignore", "pipe"],
        });
        let stderr = "";
        c.stderr.on("data", (d) => (stderr += d));
        c.stdin.end(); // a closed client pipe: the server exits 0 once main() has finished
        const kill = setTimeout(() => c.kill("SIGKILL"), 60_000);
        c.on("close", (code) => { clearTimeout(kill); resolve({ code, stderr }); });
      });
    } finally {
      await new Promise<void>((r) => stub.close(() => r()));
    }
  }

  it.skipIf(process.getuid?.() === 0)("PROOF_STATE_DIR under an unwritable directory: exit 1, one clear line, no key material", async () => {
    const ro = join(root, "read-only");
    mkdirSync(ro, { mode: 0o500 });
    chmodSync(ro, 0o500);
    const r = await startServer({ PROOF_STATE_DIR: join(ro, "proofs") });
    expect(r.code).toBe(1);
    const line = r.stderr.split("\n").find((l) => l.includes("refusing to start"));
    expect(line).toBe(
      "bulletproof-memory: refusing to start: the proof engine could not initialise its state in PROOF_STATE_DIR: permission denied (EACCES)",
    );
    expect(r.stderr).not.toMatch(/BEGIN [A-Z ]*KEY/);
  }, 90_000);

  it("control: without PROOF_STATE_DIR a missing key stays non-fatal (the server runs on)", async () => {
    const r = await startServer({ PROOF_DB_PATH: join(root, "control.db") });
    expect(r.stderr).toMatch(/Proof engine init skipped/);
    expect(r.code).toBe(0);
  }, 90_000);
});
