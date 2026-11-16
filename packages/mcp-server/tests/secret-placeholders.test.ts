// Placeholder refusal (stack integration, item 2). Opt-in, so no default changes:
//   * a value supplied through <NAME>_FILE is always checked: empty, whitespace-only or
//     a known placeholder is refused;
//   * BPM_REQUIRED_VARS lists settings that must be present, non-empty and (for a
//     credential) not a placeholder, whether they come from the environment or a file.
// A refusal names the variable only. Without either, an env value such as "changeme"
// is accepted exactly as before.

import { describe, it, expect, afterAll } from "vitest";
import { realpathSync, mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import {
  SERVER_FILE_SETTINGS,
  SecretConfigError,
  isPlaceholderSecret,
  resolveServerSettings,
} from "../src/secret-env.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(here, "fixtures", "secret-placeholders.json"), "utf8")) as {
  placeholders: string[];
  accepted: string[];
};
const dir = realpathSync(mkdtempSync(join(tmpdir(), "bpm-placeholders-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
function file(name: string, content: string): string {
  const p = join(dir, name);
  writeFileSync(p, content, { mode: 0o600 });
  return p;
}
const GOOD = "3f9a1c0e8b7d6a5f4e3d2c1b0a998877665544332211ffeeddccbbaa00112233";

function refusal(env: Record<string, string>): string {
  try {
    resolveServerSettings(env, SERVER_FILE_SETTINGS);
  } catch (e) {
    expect(e).toBeInstanceOf(SecretConfigError);
    return (e as Error).message;
  }
  throw new Error("expected a refusal");
}

describe("isPlaceholderSecret: the shared fixture", () => {
  it.each(fixture.placeholders)("refuses %j", (v) => {
    expect(isPlaceholderSecret(v)).toBe(true);
  });
  it.each(fixture.accepted)("accepts %j", (v) => {
    expect(isPlaceholderSecret(v)).toBe(false);
  });
  it("this repo's .env.example files hold no accepted secret value", () => {
    // Every secret in the three .env.example files is empty or a template; if one ever
    // ships a value, it must be one this rule refuses.
    const root = join(here, "..", "..", "..");
    for (const rel of [".env.example", "packages/mcp-server/.env.example", "packages/dashboard/.env.example"]) {
      for (const line of readFileSync(join(root, rel), "utf8").split("\n")) {
        const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
        if (!m || !/(KEY|PASSWORD|SECRET|HASH|TOKEN)$/.test(m[1])) continue;
        if (m[2] !== "") expect(isPlaceholderSecret(m[2]), `${rel} ${m[1]}`).toBe(true);
      }
    }
  });
});

describe("values from *_FILE are always checked", () => {
  it("a placeholder in a file is refused, naming the variable and not the value", () => {
    const msg = refusal({ GOVERNANCE_API_KEY_FILE: file("gov-ph", "changeme-governance-key\n") });
    expect(msg).toContain("GOVERNANCE_API_KEY");
    expect(msg).not.toContain("changeme-governance-key");
  });
  it("an empty file is refused", () => {
    expect(refusal({ QDRANT_API_KEY_FILE: file("empty", "\n") })).toContain("QDRANT_API_KEY");
  });
  it("a whitespace-only file is refused", () => {
    expect(refusal({ CLAUDE_MEMORY_PG_PASSWORD_FILE: file("ws", "   \t\n") })).toContain("CLAUDE_MEMORY_PG_PASSWORD");
  });
  it("an empty connection part (user name) from a file is refused too", () => {
    expect(refusal({ CLAUDE_MEMORY_PG_USER_FILE: file("user-empty", "") })).toContain("CLAUDE_MEMORY_PG_USER");
  });
  it("a user name that looks like a placeholder is fine: only credentials are placeholder-checked", () => {
    const got = resolveServerSettings({ CLAUDE_MEMORY_PG_USER_FILE: file("user-memory", "memory\n") }, SERVER_FILE_SETTINGS);
    expect(got.get("CLAUDE_MEMORY_PG_USER")).toBe("memory");
  });
  it("a real value in a file is accepted", () => {
    const got = resolveServerSettings({ GOVERNANCE_API_KEY_FILE: file("gov-ok", `${GOOD}\n`) }, SERVER_FILE_SETTINGS);
    expect(got.get("GOVERNANCE_API_KEY")).toBe(GOOD);
  });
});

describe("BPM_REQUIRED_VARS", () => {
  it("default unchanged: an env placeholder is accepted when nothing asks for checks", () => {
    expect(() => resolveServerSettings({ GOVERNANCE_API_KEY: "changeme" }, SERVER_FILE_SETTINGS)).not.toThrow();
  });
  it("a listed variable that is unset is refused", () => {
    expect(refusal({ BPM_REQUIRED_VARS: "GOVERNANCE_API_KEY" })).toContain("GOVERNANCE_API_KEY");
  });
  it("a listed variable that is empty is refused", () => {
    expect(refusal({ BPM_REQUIRED_VARS: "QDRANT_API_KEY", QDRANT_API_KEY: "" })).toContain("QDRANT_API_KEY");
  });
  it("a listed variable holding a placeholder in the environment is refused, value not echoed", () => {
    const msg = refusal({ BPM_REQUIRED_VARS: "CLAUDE_MEMORY_PG_PASSWORD", CLAUDE_MEMORY_PG_PASSWORD: "memory" });
    expect(msg).toContain("CLAUDE_MEMORY_PG_PASSWORD");
    expect(msg).not.toMatch(/\bmemory\b(?!_)/i);
  });
  it("comma and whitespace separated lists both work; every listed name is checked", () => {
    const msg = refusal({
      BPM_REQUIRED_VARS: "QDRANT_API_KEY, GOVERNANCE_API_KEY\tCLAUDE_MEMORY_PG_PASSWORD",
      QDRANT_API_KEY: GOOD,
      GOVERNANCE_API_KEY: GOOD,
    });
    expect(msg).toContain("CLAUDE_MEMORY_PG_PASSWORD");
  });
  it("an unknown name is refused (a typo must not silently disable a check)", () => {
    expect(refusal({ BPM_REQUIRED_VARS: "GOVERNANCE_APIKEY" })).toContain("GOVERNANCE_APIKEY");
  });
  it("all listed and real: accepted", () => {
    expect(() =>
      resolveServerSettings(
        { BPM_REQUIRED_VARS: "QDRANT_API_KEY,GOVERNANCE_API_KEY", QDRANT_API_KEY: GOOD, GOVERNANCE_API_KEY_FILE: file("g2", GOOD) },
        SERVER_FILE_SETTINGS,
      ),
    ).not.toThrow();
  });
});

describe("the built server refuses to start (dist/index.js)", () => {
  const entry = join(here, "..", "dist", "index.js");
  function run(env: Record<string, string>) {
    return spawnSync(process.execPath, [entry], {
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", QDRANT_URL: "http://127.0.0.1:1", ...env },
      input: "",
      encoding: "utf8",
      timeout: 20_000,
    });
  }
  it("BPM_REQUIRED_VARS=GOVERNANCE_API_KEY with a placeholder: exit 1, one line naming the variable", () => {
    const r = run({ BPM_REQUIRED_VARS: "GOVERNANCE_API_KEY", GOVERNANCE_API_KEY: "changeme-governance-key" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("refusing to start");
    expect(r.stderr).toContain("GOVERNANCE_API_KEY");
    expect(r.stderr).not.toContain("changeme-governance-key");
  });
});
