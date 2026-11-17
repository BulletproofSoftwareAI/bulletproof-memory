// The launcher contract (stack integration, item 6; docs/ADMINISTRATOR.md "Launching the
// server without secrets in the environment"). A wrapper starts the server in one of
// two ways, with every credential supplied as <NAME>_FILE:
//   exec:   node dist/index.js, or the `bulletproof-memory` bin npm links to it;
//   import: set process.env first, `await import(".../dist/index.js")`, `await start()`.
// Both run the same main(). The bin case failed before: through npm's symlink,
// process.argv[1] is the link, not dist/index.js, so the server exited 0 at once.

import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { realpathSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, "..", "dist", "index.js");
const dir = realpathSync(mkdtempSync(join(tmpdir(), "bpm-launch-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// REKOR_ENABLED=maybe makes main() refuse at once (exit 1), so "main() ran" is observable
// without a Qdrant: a server that never ran main() exits 0 with no refusal line.
const BAD_SWITCH = { REKOR_ENABLED: "maybe", QDRANT_URL: "http://127.0.0.1:1" };
const baseEnv = () => ({ PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" });

function node(args: string[], env: Record<string, string>) {
  return spawnSync(process.execPath, args, { env: { ...baseEnv(), ...env }, input: "", encoding: "utf8", timeout: 30_000 });
}

describe("exec contract", () => {
  it("node dist/index.js runs main()", () => {
    const r = node([entry], BAD_SWITCH);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("refusing to start: REKOR_ENABLED");
  });

  it("the bin through a symlink (npm's node_modules/.bin layout) runs main() too", () => {
    chmodSync(entry, 0o755);
    const link = join(dir, "bulletproof-memory");
    symlinkSync(entry, link);
    const r = spawnSync(link, [], { env: { ...baseEnv(), ...BAD_SWITCH }, input: "", encoding: "utf8", timeout: 30_000 });
    expect(r.stderr).toContain("refusing to start: REKOR_ENABLED");
    expect(r.status).toBe(1);
  });

  it("bulletproof-memory-init through its bin symlink runs too", () => {
    const initEntry = join(here, "..", "dist", "store-init.js");
    chmodSync(initEntry, 0o755);
    const link = join(dir, "bulletproof-memory-init");
    symlinkSync(initEntry, link);
    const r = spawnSync(link, ["--help"], { env: baseEnv(), encoding: "utf8", timeout: 30_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("usage: bulletproof-memory-init");
  });

  it("importing the module does not start the server (tests and tooling stay side-effect free)", () => {
    const script = join(dir, "import-only.mjs");
    writeFileSync(script, `await import(${JSON.stringify(pathToFileURL(entry).href)}); console.error("imported");\n`);
    const r = node([script], BAD_SWITCH);
    expect(r.stderr).toContain("imported");
    expect(r.stderr).not.toContain("refusing to start");
    expect(r.status).toBe(0);
  });
});

describe("import contract", () => {
  it("start() is exported and runs main()", () => {
    const script = join(dir, "start.mjs");
    writeFileSync(
      script,
      `const m = await import(${JSON.stringify(pathToFileURL(entry).href)});\n` +
        `if (typeof m.start !== "function") { console.error("no start export"); process.exit(9); }\n` +
        `await m.start();\n`,
    );
    const r = node([script], BAD_SWITCH);
    expect(r.stderr).not.toContain("no start export");
    expect(r.stderr).toContain("refusing to start: REKOR_ENABLED");
    expect(r.status).toBe(1);
  });

  it("<NAME>_FILE set in process.env before the import is honoured, and errors name the variable", () => {
    const script = join(dir, "file-before-import.mjs");
    writeFileSync(
      script,
      `process.env.GOVERNANCE_API_KEY_FILE = ${JSON.stringify(join(dir, "absent"))};\n` +
        `try { await import(${JSON.stringify(pathToFileURL(entry).href)}); console.error("no error"); }\n` +
        `catch (e) { console.error("import failed: " + e.message); process.exit(4); }\n`,
    );
    const r = node([script], {});
    expect(r.status).toBe(4);
    expect(r.stderr).toContain("import failed: GOVERNANCE_API_KEY_FILE");
  });
});
