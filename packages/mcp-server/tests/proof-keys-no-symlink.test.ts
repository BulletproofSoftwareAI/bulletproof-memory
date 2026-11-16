// Final-review finding 2: proof-key containment was lexical (startsWith on resolved
// paths) while mkdir, the key reads and link(2) publication followed symbolic links in
// the parent components, so a link below <PROOF_STATE_DIR>/keys could redirect a private
// key read, or a publication, outside the keys directory. Under PROOF_STATE_DIR every
// component at or below keys/ must be a real directory or file (no symbolic link), and
// nothing may be read from or written to the place a link points at.

import { describe, it, expect, afterAll } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import crypto from "node:crypto";

import { initGuardrailProofs, describeProofInitFailure } from "../src/guardrail-proofs.js";

// Deliberately NOT realpath'd: the directory PROOF_STATE_DIR names is trusted as written
// (macOS: tmpdir() lies under /var, a symbolic link), only what lies below it is walked.
const root = mkdtempSync(join(tmpdir(), "bpm-keylink-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

function setup(priv: string, pub: string) {
  const dir = join(root, `s${++n}`);
  const keysDir = join(dir, "keys");
  const outside = join(root, `outside${n}`);
  mkdirSync(outside, { recursive: true, mode: 0o700 });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return {
    dir, keysDir, outside,
    opts: (generate = true) => ({
      dbPath: join(dir, "p.db"), keysDir, privateKeyPath: join(keysDir, priv), publicKeyPath: join(keysDir, pub),
      policyVersion: "1.0.0", rekorUrl: null, generateKeysIfAbsent: generate,
    }),
  };
}
const newPair = () =>
  crypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
async function failure(p: Promise<unknown>): Promise<{ code?: string; line: string }> {
  try {
    await p;
  } catch (err) {
    return { code: (err as { code?: string }).code, line: describeProofInitFailure(err) };
  }
  return { code: "resolved", line: "" };
}

describe("PROOF_STATE_DIR: no symbolic link at or below keys/", () => {
  it("a linked subdirectory holding a valid pair elsewhere: refused (KEY_SYMLINK), the key there is not used", async () => {
    const s = setup("sub/ed25519-private.pem", "sub/ed25519-public.pem");
    const pair = newPair();
    writeFileSync(join(s.outside, "ed25519-private.pem"), pair.privateKey, { mode: 0o600 });
    writeFileSync(join(s.outside, "ed25519-public.pem"), pair.publicKey, { mode: 0o644 });
    mkdirSync(s.keysDir, { mode: 0o700 });
    symlinkSync(s.outside, join(s.keysDir, "sub"));
    const f = await failure(initGuardrailProofs(s.opts()));
    expect(f.code).toBe("KEY_SYMLINK");
    expect(f.line).toBe("sub is a symbolic link; nothing at or below the keys directory may be one (KEY_SYMLINK)");
    expect(f.line).not.toContain(root);
  });

  it("a linked subdirectory pointing at an empty directory: nothing is generated or published there", async () => {
    const s = setup("sub/ed25519-private.pem", "sub/ed25519-public.pem");
    mkdirSync(s.keysDir, { mode: 0o700 });
    symlinkSync(s.outside, join(s.keysDir, "sub"));
    expect((await failure(initGuardrailProofs(s.opts()))).code).toBe("KEY_SYMLINK");
    expect(readdirSync(s.outside)).toEqual([]);
  });

  it("keys/ itself a symbolic link: refused, nothing written where it points", async () => {
    const s = setup("ed25519-private.pem", "ed25519-public.pem");
    symlinkSync(s.outside, s.keysDir);
    expect((await failure(initGuardrailProofs(s.opts()))).code).toBe("KEY_SYMLINK");
    expect(readdirSync(s.outside)).toEqual([]);
  });

  it("only the public key's directory is a link: refused before the public key is written there", async () => {
    const s = setup("ed25519-private.pem", "pub/ed25519-public.pem");
    mkdirSync(s.keysDir, { mode: 0o700 });
    symlinkSync(s.outside, join(s.keysDir, "pub"));
    expect((await failure(initGuardrailProofs(s.opts()))).code).toBe("KEY_SYMLINK");
    expect(readdirSync(s.outside)).toEqual([]);
  });

  it("a link deeper down (keys/a/b -> elsewhere): refused, naming b", async () => {
    const s = setup("a/b/ed25519-private.pem", "a/b/ed25519-public.pem");
    mkdirSync(join(s.keysDir, "a"), { recursive: true, mode: 0o700 });
    symlinkSync(s.outside, join(s.keysDir, "a", "b"));
    const f = await failure(initGuardrailProofs(s.opts()));
    expect(f.code).toBe("KEY_SYMLINK");
    expect(f.line).toMatch(/^b is a symbolic link/);
    expect(readdirSync(s.outside)).toEqual([]);
  });

  it("a dangling link where a key subdirectory should be: refused, nothing created through it", async () => {
    const s = setup("sub/ed25519-private.pem", "sub/ed25519-public.pem");
    mkdirSync(s.keysDir, { mode: 0o700 });
    const target = join(s.outside, "created-through-link");
    symlinkSync(target, join(s.keysDir, "sub"));
    expect((await failure(initGuardrailProofs(s.opts()))).code).toBe("KEY_SYMLINK");
    expect(existsSync(target)).toBe(false);
  });

  it("control: real subdirectories are created and used", async () => {
    const s = setup("a/b/ed25519-private.pem", "c/ed25519-public.pem");
    await initGuardrailProofs(s.opts());
    expect(readdirSync(join(s.keysDir, "a", "b"))).toEqual(["ed25519-private.pem"]);
    expect(readdirSync(join(s.keysDir, "c"))).toEqual(["ed25519-public.pem"]);
  });
});

describe("without PROOF_STATE_DIR (default unchanged)", () => {
  it("the package keys directory is read as before, even through a linked subdirectory", async () => {
    // init/init-governance.sh writes real files; a deployment that linked a subdirectory
    // before this release keeps working. Only the new PROOF_STATE_DIR mode is strict.
    const s = setup("sub/ed25519-private.pem", "sub/ed25519-public.pem");
    const pair = newPair();
    writeFileSync(join(s.outside, "ed25519-private.pem"), pair.privateKey, { mode: 0o600 });
    writeFileSync(join(s.outside, "ed25519-public.pem"), pair.publicKey, { mode: 0o644 });
    mkdirSync(s.keysDir, { mode: 0o700 });
    symlinkSync(s.outside, join(s.keysDir, "sub"));
    await initGuardrailProofs(s.opts(false));
  });
});
