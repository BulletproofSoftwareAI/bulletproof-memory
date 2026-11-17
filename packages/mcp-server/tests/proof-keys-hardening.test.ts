// Interim-review LOW notes on proof keys under PROOF_STATE_DIR:
//   1. a private key readable or writable by group or others is refused (code KEY_MODE);
//   2. the key directory is fsynced after every publish; a public key without its private
//      key is regenerated only while the proof database holds no proofs (the orphan is
//      kept, renamed aside), and refused once proofs exist (code KEY_ORPHAN_PUBLIC);
//   3. describeProofInitFailure() gives a fixed phrase and a code, never a path or key bytes;
//   4. key paths in subdirectories of keys/: parents created 0700, temporaries swept there;
//   5. the SQLite handle is closed when key checks fail.

import { describe, it, expect, afterAll, afterEach, vi } from "vitest";
import {
  mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync, chmodSync, utimesSync, unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import crypto from "node:crypto";

import { initGuardrailProofs, describeProofInitFailure, ProofKeyError } from "../src/guardrail-proofs.js";

const root = mkdtempSync(join(tmpdir(), "bpm-keyhard-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  vi.doUnmock("node:fs");
  vi.resetModules();
});
let n = 0;
function stateDir(priv = "ed25519-private.pem", pub = "ed25519-public.pem") {
  const dir = join(root, `s${++n}`);
  const keysDir = join(dir, "keys");
  const p = { priv: join(keysDir, priv), pub: join(keysDir, pub) };
  return {
    dir, keysDir, ...p,
    opts: (db = "p.db", generate = true) => ({
      dbPath: join(dir, db), keysDir, privateKeyPath: p.priv, publicKeyPath: p.pub,
      policyVersion: "1.0.0", rekorUrl: null, generateKeysIfAbsent: generate,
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
async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (err) {
    return (err as { code?: string }).code;
  }
  return "resolved";
}

describe("1. the private key's mode is checked under PROOF_STATE_DIR", () => {
  for (const mode of [0o640, 0o604, 0o620, 0o644]) {
    it(`mode 0${mode.toString(8)}: refused, KEY_MODE, the file named, no key bytes`, async () => {
      const s = stateDir();
      mkdirSync(s.keysDir, { recursive: true, mode: 0o700 });
      const pair = newPair();
      writeFileSync(s.priv, pair.privateKey);
      chmodSync(s.priv, mode);
      const p = initGuardrailProofs(s.opts());
      await expect(p).rejects.toThrow(/ed25519-private\.pem.*group or others/);
      expect(await codeOf(initGuardrailProofs(s.opts()))).toBe("KEY_MODE");
      try { await initGuardrailProofs(s.opts()); } catch (err) {
        expect(String((err as Error).message)).not.toMatch(/BEGIN|PRIVATE KEY-/);
        expect(describeProofInitFailure(err)).not.toContain(root);
      }
      expect(existsSync(s.pub)).toBe(false); // nothing derived from a key that was refused
    });
  }
  it("mode 0600 and 0400 are accepted", async () => {
    for (const mode of [0o600, 0o400]) {
      const s = stateDir();
      mkdirSync(s.keysDir, { recursive: true, mode: 0o700 });
      writeFileSync(s.priv, newPair().privateKey);
      chmodSync(s.priv, mode);
      await initGuardrailProofs(s.opts());
    }
  });
  it("a symbolic link as the private key is refused", async () => {
    const s = stateDir();
    mkdirSync(s.keysDir, { recursive: true, mode: 0o700 });
    const real = join(s.dir, "real.pem");
    writeFileSync(real, newPair().privateKey, { mode: 0o600 });
    (await import("node:fs")).symlinkSync(real, s.priv);
    await expect(initGuardrailProofs(s.opts())).rejects.toThrow();
    expect(existsSync(s.pub)).toBe(false);
  });
  it("without PROOF_STATE_DIR (no generation) an existing 0644 key still loads, as before", async () => {
    const s = stateDir();
    mkdirSync(s.keysDir, { recursive: true, mode: 0o700 });
    const pair = newPair();
    writeFileSync(s.priv, pair.privateKey);
    chmodSync(s.priv, 0o644);
    writeFileSync(s.pub, pair.publicKey, { mode: 0o644 });
    mkdirSync(s.dir, { recursive: true });
    await initGuardrailProofs(s.opts("p.db", false));
  });
});

describe("2a. the key directory is fsynced after each publish", () => {
  it("every link(2) into a directory is followed by an fsync of that directory", async () => {
    const events: [string, string][] = [];
    const fdPaths = new Map<number, string>();
    vi.resetModules();
    vi.doMock("node:fs", async (importOriginal) => {
      const real = await importOriginal<typeof import("node:fs")>();
      const wrapped = {
        ...real,
        openSync: (p: string, ...rest: unknown[]) => {
          const fd = (real.openSync as (...a: unknown[]) => number)(p, ...rest);
          fdPaths.set(fd, String(p));
          return fd;
        },
        fsyncSync: (fd: number) => {
          real.fsyncSync(fd);
          events.push(["fsync", fdPaths.get(fd) ?? "?"]);
        },
        linkSync: (a: string, b: string) => {
          real.linkSync(a, b);
          events.push(["link", String(b)]);
        },
      };
      return { ...wrapped, default: wrapped };
    });
    const m = await import("../src/guardrail-proofs.js");
    const s = stateDir();
    await m.initGuardrailProofs(s.opts());
    const links = events.map((e, i) => [e, i] as const).filter(([e]) => e[0] === "link");
    expect(links.map(([e]) => e[1]).sort()).toEqual([s.priv, s.pub].sort());
    for (const [[, target], i] of links) {
      expect(events.slice(i + 1).some(([k, p]) => k === "fsync" && p === dirname(target)), `fsync of ${dirname(target)} after linking ${target}`).toBe(true);
    }
  });
});

describe("2b. a public key without its private key", () => {
  it("no proofs recorded yet: a new pair is generated, the orphan kept aside, nothing lost", async () => {
    const s = stateDir();
    mkdirSync(s.keysDir, { recursive: true, mode: 0o700 });
    const orphan = newPair().publicKey;
    writeFileSync(s.pub, orphan, { mode: 0o644 });
    await initGuardrailProofs(s.opts());
    const priv = readFileSync(s.priv, "utf8");
    expect(readFileSync(s.pub, "utf8")).toBe(derivedPublic(priv));
    const aside = readdirSync(s.keysDir).filter((f) => f.startsWith("ed25519-public.pem.orphaned-"));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(s.keysDir, aside[0]), "utf8")).toBe(orphan);
  });

  it("proofs already recorded: refused (KEY_ORPHAN_PUBLIC), nothing generated or moved", async () => {
    const s = stateDir();
    const engine = await initGuardrailProofs(s.opts());
    const req = { tool_name: "t", args_hash: "00", session_id: "s", timestamp: new Date().toISOString() };
    engine.postProof({
      h1: engine.preProof(req), operation_id: crypto.randomUUID(),
      hook_log: { pre_hook_ran: true, post_hook_ran: true, policy_checks: [], duration_ms: 1 }, policy_decision: "ALLOW", req,
    });
    const pub = readFileSync(s.pub, "utf8");
    unlinkSync(s.priv);
    expect(await codeOf(initGuardrailProofs(s.opts()))).toBe("KEY_ORPHAN_PUBLIC");
    expect(existsSync(s.priv)).toBe(false);
    expect(readFileSync(s.pub, "utf8")).toBe(pub);
    expect(readdirSync(s.keysDir).sort()).toEqual(["ed25519-public.pem"]);
  });
});

describe("3. describeProofInitFailure: a fixed phrase and a code only", () => {
  const secretish = "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEI";
  const cases: [string, () => unknown, RegExp][] = [
    ["errno with a path", () => Object.assign(new Error(`EACCES: permission denied, mkdir '${root}/x/proofs'`), { code: "EACCES" }), /^permission denied \(EACCES\)$/],
    ["read-only file system", () => Object.assign(new Error(`EROFS: '${root}/k'`), { code: "EROFS" }), /^read-only file system \(EROFS\)$/],
    ["SQLite", () => Object.assign(new Error(`unable to open database file ${root}/p.db`), { code: "SQLITE_CANTOPEN" }), /^the proof database could not be opened or written \(SQLITE_CANTOPEN\)$/],
    ["OpenSSL decoder", () => Object.assign(new Error(`bad key ${secretish}`), { code: "ERR_OSSL_UNSUPPORTED" }), /^a key file is not a valid Ed25519 PEM key \(ERR_OSSL_UNSUPPORTED\)$/],
    ["key mismatch", () => new ProofKeyError("KEY_MISMATCH", `x in ${root}`, "ed25519-public.pem"), /^ed25519-public\.pem does not match the private key \(KEY_MISMATCH\)$/],
    ["no code, path and key bytes in the message", () => new Error(`${root}/k ${secretish}`), /^initialisation failed \(UNKNOWN\)$/],
    ["a code that is not a code", () => Object.assign(new Error("x"), { code: `${root}/evil` }), /^initialisation failed \(UNKNOWN\)$/],
    ["not an Error", () => `${root} ${secretish}`, /^initialisation failed \(UNKNOWN\)$/],
  ];
  for (const [name, make, want] of cases) {
    it(name, () => {
      const d = describeProofInitFailure(make());
      expect(d).toMatch(want);
      expect(d).not.toContain(root);
      expect(d).not.toContain("BEGIN");
    });
  }
});

describe("4. key paths in subdirectories of keys/", () => {
  it("absent parents are created 0700 and the pair is generated there", async () => {
    const s = stateDir("signing/a/ed25519-private.pem", "verify/ed25519-public.pem");
    await initGuardrailProofs(s.opts());
    expect(readFileSync(s.pub, "utf8")).toBe(derivedPublic(readFileSync(s.priv, "utf8")));
    expect(statSync(dirname(s.priv)).mode & 0o777).toBe(0o700);
    expect(statSync(dirname(s.pub)).mode & 0o777).toBe(0o700);
  });
  it("a stale temporary in the subdirectory the key lives in is swept", async () => {
    const s = stateDir("signing/ed25519-private.pem", "signing/ed25519-public.pem");
    mkdirSync(dirname(s.priv), { recursive: true, mode: 0o700 });
    const tmp = join(dirname(s.priv), ".ed25519-private.pem.0123456789abcdef01234567.tmp");
    writeFileSync(tmp, "partial", { mode: 0o600 });
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(tmp, old, old);
    await initGuardrailProofs(s.opts());
    expect(readdirSync(dirname(s.priv)).sort()).toEqual(["ed25519-private.pem", "ed25519-public.pem"]);
  });
});

describe("5. the SQLite handle is closed when key checks fail", () => {
  it("non-fatal path (no PROOF_STATE_DIR), keys missing: rejected, and the database is closed (WAL files gone)", async () => {
    const s = stateDir();
    mkdirSync(s.dir, { recursive: true });
    await expect(initGuardrailProofs(s.opts("p.db", false))).rejects.toThrow();
    const db = join(s.dir, "p.db");
    expect(existsSync(db)).toBe(true);
    expect(existsSync(`${db}-wal`), "a WAL file means the connection is still open").toBe(false);
  });
  it("PROOF_STATE_DIR path, a mismatched public key: rejected, database closed", async () => {
    const s = stateDir();
    mkdirSync(s.keysDir, { recursive: true, mode: 0o700 });
    writeFileSync(s.priv, newPair().privateKey, { mode: 0o600 });
    writeFileSync(s.pub, newPair().publicKey, { mode: 0o644 });
    expect(await codeOf(initGuardrailProofs(s.opts()))).toBe("KEY_MISMATCH");
    expect(existsSync(join(s.dir, "p.db-wal"))).toBe(false);
  });
});
