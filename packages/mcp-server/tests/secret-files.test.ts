// `*_FILE` secrets (stack integration, item 1). Every credential the MCP / governance
// server reads from the environment can instead be read from a file named by
// `<NAME>_FILE`: the value is the file's content with trailing CR/LF removed. Setting
// both `<NAME>` and `<NAME>_FILE` is an error, and so is a file that cannot be read; each
// error names the variable and never the value. A value read from a file never enters
// process.env, so child processes do not inherit it.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { realpathSync, mkdtempSync, writeFileSync, rmSync, chmodSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";

import {
  SERVER_FILE_SETTINGS,
  SecretConfigError,
  resolveFileSettings,
} from "../src/secret-env.js";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "bpm-secret-files-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function file(name: string, content: string): string {
  const p = join(dir, name);
  writeFileSync(p, content, { mode: 0o600 });
  return p;
}

const VALUE = `s3cr3t-${randomBytes(16).toString("hex")}`;

describe("resolveFileSettings: the pure resolver", () => {
  it("covers every credential the server reads", () => {
    for (const name of [
      "QDRANT_API_KEY",
      "GOVERNANCE_API_KEY",
      "CLAUDE_MEMORY_PG_PASSWORD",
      "CLAUDE_MEMORY_PG_USER",
      "CLAUDE_MEMORY_PG_DB",
      "A2A_GATEWAY_API_KEY",
    ]) {
      expect(SERVER_FILE_SETTINGS.map((s) => s.name)).toContain(name);
    }
  });

  it("reads <NAME>_FILE and strips the trailing newline", () => {
    const p = file("qdrant-lf", `${VALUE}\n`);
    const got = resolveFileSettings({ QDRANT_API_KEY_FILE: p }, SERVER_FILE_SETTINGS);
    expect(got.get("QDRANT_API_KEY")).toBe(VALUE);
  });

  it("strips a trailing CRLF too, and keeps inner whitespace", () => {
    const p = file("qdrant-crlf", `${VALUE} tail\r\n`);
    const got = resolveFileSettings({ QDRANT_API_KEY_FILE: p }, SERVER_FILE_SETTINGS);
    expect(got.get("QDRANT_API_KEY")).toBe(`${VALUE} tail`);
  });

  it("an empty <NAME>_FILE is the same as unset", () => {
    const got = resolveFileSettings({ QDRANT_API_KEY_FILE: "" }, SERVER_FILE_SETTINGS);
    expect(got.has("QDRANT_API_KEY")).toBe(false);
  });

  it("no _FILE variables: nothing is resolved (default behaviour unchanged)", () => {
    const got = resolveFileSettings({ QDRANT_API_KEY: "from-env" }, SERVER_FILE_SETTINGS);
    expect(got.size).toBe(0);
  });

  it("setting both <NAME> and <NAME>_FILE is an error naming the variable, not the value", () => {
    const p = file("both", VALUE);
    let err: unknown;
    try {
      resolveFileSettings({ GOVERNANCE_API_KEY: "other-value-xyz", GOVERNANCE_API_KEY_FILE: p }, SERVER_FILE_SETTINGS);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SecretConfigError);
    const msg = (err as Error).message;
    expect(msg).toContain("GOVERNANCE_API_KEY");
    expect(msg).toContain("GOVERNANCE_API_KEY_FILE");
    expect(msg).not.toContain(VALUE);
    expect(msg).not.toContain("other-value-xyz");
  });

  it("an empty <NAME> next to <NAME>_FILE is not 'both' (compose ${X:-} passes X empty)", () => {
    const p = file("empty-env", VALUE);
    const got = resolveFileSettings({ GOVERNANCE_API_KEY: "", GOVERNANCE_API_KEY_FILE: p }, SERVER_FILE_SETTINGS);
    expect(got.get("GOVERNANCE_API_KEY")).toBe(VALUE);
  });

  it("a missing file is an error naming the variable, never the path's content", () => {
    expect(() =>
      resolveFileSettings({ QDRANT_API_KEY_FILE: join(dir, "does-not-exist") }, SERVER_FILE_SETTINGS),
    ).toThrow(/QDRANT_API_KEY_FILE/);
  });

  it.skipIf(process.getuid?.() === 0)("an unreadable file is an error naming the variable", () => {
    const p = file("unreadable", VALUE);
    chmodSync(p, 0o000);
    try {
      let err: unknown;
      try {
        resolveFileSettings({ CLAUDE_MEMORY_PG_PASSWORD_FILE: p }, SERVER_FILE_SETTINGS);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(SecretConfigError);
      expect((err as Error).message).toContain("CLAUDE_MEMORY_PG_PASSWORD_FILE");
    } finally {
      chmodSync(p, 0o600);
    }
  });

  it("a directory is not a readable secret file", () => {
    const d = join(dir, "a-dir");
    mkdirSync(d, { recursive: true });
    expect(() => resolveFileSettings({ QDRANT_API_KEY_FILE: d }, SERVER_FILE_SETTINGS)).toThrow(/QDRANT_API_KEY_FILE/);
  });

  it("a file larger than 64 KiB is refused (no /dev/zero-style reads)", () => {
    const p = file("huge", "a".repeat(64 * 1024 + 1));
    expect(() => resolveFileSettings({ QDRANT_API_KEY_FILE: p }, SERVER_FILE_SETTINGS)).toThrow(/QDRANT_API_KEY_FILE/);
  });
});

describe("the server reads its credentials through *_FILE", () => {
  const saved: Record<string, string | undefined> = {};
  const KEYS = [
    "GOVERNANCE_API_KEY", "GOVERNANCE_API_KEY_FILE", "QDRANT_URL", "OLLAMA_URL",
    "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD",
    "CLAUDE_MEMORY_PG_USER_FILE", "CLAUDE_MEMORY_PG_DB_FILE", "CLAUDE_MEMORY_PG_PASSWORD_FILE",
    "QDRANT_API_KEY", "QDRANT_API_KEY_FILE", "BPM_REQUIRED_VARS",
  ];
  beforeAll(() => { for (const k of KEYS) saved[k] = process.env[k]; });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
    vi.resetModules();
  });

  it("GOVERNANCE_API_KEY_FILE: the governance bridge accepts the file's key, and the key is not put in process.env", async () => {
    const key = `gov-${randomBytes(16).toString("hex")}`;
    delete process.env.GOVERNANCE_API_KEY;
    process.env.GOVERNANCE_API_KEY_FILE = file("gov", `${key}\n`);
    process.env.QDRANT_URL = "http://127.0.0.1:59999";
    process.env.OLLAMA_URL = "http://127.0.0.1:59997";
    vi.resetModules();
    const idx = await import("../src/index.js");
    expect(process.env.GOVERNANCE_API_KEY).toBeUndefined();
    const server: Server = createServer((req, res) => { void idx.governanceRequestHandler(req, res); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      // The file holds `${key}\n`; only the stripped value can match the bare key.
      const ok = await fetch(`${base}/governance/health`, { headers: { "x-api-key": key } });
      expect(ok.status).not.toBe(401);
      // Control: a wrong key is still refused, so the bridge is enabled and checking.
      const bad = await fetch(`${base}/governance/health`, { headers: { "x-api-key": `${key}x` } });
      expect(bad.status).toBe(401);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("CLAUDE_MEMORY_PG_*_FILE: the Postgres pools are configured from the files", async () => {
    for (const k of ["CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD"]) delete process.env[k];
    process.env.CLAUDE_MEMORY_PG_USER_FILE = file("pg-user", "memuser\n");
    process.env.CLAUDE_MEMORY_PG_DB_FILE = file("pg-db", "memdb\n");
    process.env.CLAUDE_MEMORY_PG_PASSWORD_FILE = file("pg-pass", `${VALUE}\n`);
    vi.resetModules();
    const env = await import("../src/secret-env.js");
    expect(env.configValue("CLAUDE_MEMORY_PG_USER")).toBe("memuser");
    expect(env.configValue("CLAUDE_MEMORY_PG_DB")).toBe("memdb");
    expect(env.configValue("CLAUDE_MEMORY_PG_PASSWORD")).toBe(VALUE);
    const mirror = await import("../src/postgres-mirror.js");
    const cold = await import("../src/postgres-cold.js");
    const trace = await import("../src/recall-trace.js");
    for (const cfg of [mirror.__buildPoolConfigForTests(), cold.__buildPoolConfigForTests(), trace.__buildPoolConfigForTests()]) {
      expect(cfg.user).toBe("memuser");
      expect(cfg.database).toBe("memdb");
      expect(cfg.password).toBe(VALUE);
    }
  });

  it("a server whose *_FILE is unreadable refuses to start, naming the variable only", async () => {
    delete process.env.QDRANT_API_KEY;
    process.env.QDRANT_API_KEY_FILE = join(dir, "missing-qdrant-key");
    vi.resetModules();
    await expect(import("../src/index.js")).rejects.toThrow(/QDRANT_API_KEY_FILE/);
  });
});
