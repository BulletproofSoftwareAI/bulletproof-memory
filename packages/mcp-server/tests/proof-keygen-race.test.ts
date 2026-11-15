// Review finding 4: concurrent first starts on one PROOF_STATE_DIR must all end up using
// the same complete key pair. Generation runs under keys/.ed25519.generate.lock (created
// exclusively); the pair is written to unpredictable temporary names (0600) and renamed
// into place, private key last; a start that finds the lock waits for the complete pair
// and reuses it. A lock older than 60 s with the pair still incomplete is stale.

import { describe, it, expect, afterAll } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, utimesSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import crypto from "node:crypto";

import { initGuardrailProofs } from "../src/guardrail-proofs.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = mkdtempSync(join(tmpdir(), "bpm-keyrace-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
function stateDir() {
  const dir = join(root, `s${++n}`);
  const keysDir = join(dir, "keys");
  return {
    dir,
    keysDir,
    lock: join(keysDir, ".ed25519.generate.lock"),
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

describe("a start that finds a generation in progress waits for it", () => {
  it("lock held, only the public half published yet: waits, then reuses the completed pair", async () => {
    const s = stateDir();
    mkdirSync(s.keysDir, { recursive: true, mode: 0o700 });
    const pair = crypto.generateKeyPairSync("ed25519", {
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    writeFileSync(s.lock, "", { mode: 0o600 });
    writeFileSync(s.pub, pair.publicKey, { mode: 0o644 });
    setTimeout(() => {
      writeFileSync(s.priv, pair.privateKey, { mode: 0o600 });
      rmSync(s.lock);
    }, 200);
    const engine = await initGuardrailProofs(s.opts("a.db"));
    expect(engine).toBeTruthy();
    expect(readFileSync(s.pub, "utf8")).toBe(pair.publicKey);
    expect(readFileSync(s.priv, "utf8")).toBe(pair.privateKey);
  });

  it("a lock that never completes: a clear error after the wait, nothing generated over it", async () => {
    const s = stateDir();
    mkdirSync(s.keysDir, { recursive: true, mode: 0o700 });
    writeFileSync(s.lock, "", { mode: 0o600 });
    await expect(initGuardrailProofs({ ...s.opts("b.db"), keyGenerationWaitMs: 300 })).rejects.toThrow(/\.ed25519\.generate\.lock/);
    expect(existsSync(s.priv) || existsSync(s.pub)).toBe(false);
  });

  it("a stale lock (older than 60 s, pair incomplete) is broken and the pair generated", async () => {
    const s = stateDir();
    mkdirSync(s.keysDir, { recursive: true, mode: 0o700 });
    writeFileSync(s.lock, "", { mode: 0o600 });
    const old = new Date(Date.now() - 120_000);
    utimesSync(s.lock, old, old);
    await initGuardrailProofs(s.opts("c.db"));
    expect(existsSync(s.priv) && existsSync(s.pub)).toBe(true);
    expect(existsSync(s.lock)).toBe(false);
    expect(statSync(s.priv).mode & 0o777).toBe(0o600);
    expect(statSync(s.pub).mode & 0o777).toBe(0o644);
    expect(readdirSync(s.keysDir).sort()).toEqual(["ed25519-private.pem", "ed25519-public.pem"]); // no temporaries left
  });
});

describe("concurrent first starts (separate processes)", () => {
  it("six processes started together all initialise, and all sign with the one published pair", async () => {
    const s = stateDir();
    const entry = pathToFileURL(join(here, "..", "dist", "guardrail-proofs.js")).href;
    const script = join(root, "racer.mjs");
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
        new Promise<{ code: number | null; out: string; db: string }>((resolve) => {
          const db = join(s.dir, `racer-${i}.db`);
          const c = spawn(process.execPath, [script, db, String(go)], { stdio: ["ignore", "pipe", "pipe"] });
          let out = "";
          c.stdout.on("data", (d) => (out += d));
          c.stderr.on("data", () => {});
          c.on("close", (code) => resolve({ code, out: out.trim(), db }));
        }),
      ),
    );
    for (const r of runs) expect(r.out, r.out).toMatch(/^ok /);
    // Every racer's proof verifies against the public key now on disk.
    for (const r of runs) {
      const verifier = await initGuardrailProofs({ ...s.opts("x.db"), dbPath: r.db, generateKeysIfAbsent: false });
      const v = await verifier.verifyProof(r.out.slice(3));
      expect(v.signature_valid, r.db).toBe(true);
    }
    expect(readdirSync(s.keysDir).sort()).toEqual(["ed25519-private.pem", "ed25519-public.pem"]);
  }, 30_000);
});
