// Final-review round 2, finding 3: a credential read from <NAME>_FILE (new on this branch)
// is sent only to an allowed host, checked BEFORE the secret file is read; a credential
// from the old plain variable keeps today's behaviour unless <NAME>_ALLOWED_HOSTS is set.
// The rule table and its cases are shared with the dashboard
// (packages/dashboard/tests/test_credential_hosts.py) through
// tests/fixtures/credential-hosts.json.

import { describe, it, expect, afterEach, afterAll } from "vitest";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

import { CREDENTIAL_HOST_RULES, destinationVerdict } from "../src/credential-hosts.js";
import { SecretConfigError, __resetFileSettingsForTests, loadServerFileSettings } from "../src/secret-env.js";

type Case = [source: "file" | "env", allowed: string | null, destination: string, expect: "allow" | "refuse" | "unchecked"];
interface Rule { destination: string; kind: "url" | "host"; defaults: string[]; cases: Case[] }

const here = dirname(fileURLToPath(import.meta.url));
const { rules } = JSON.parse(readFileSync(join(here, "fixtures", "credential-hosts.json"), "utf8")) as { rules: Record<string, Rule> };
// Generated per run: no credential-looking literal in the source.
const KEY = randomBytes(16).toString("hex");

describe("the rule table (shared fixture)", () => {
  it("the server's table is the fixture's, for every credential it sends", () => {
    expect(Object.keys(CREDENTIAL_HOST_RULES).sort()).toEqual(["A2A_GATEWAY_API_KEY", "CLAUDE_MEMORY_PG_PASSWORD", "QDRANT_API_KEY"]);
    for (const [name, r] of Object.entries(CREDENTIAL_HOST_RULES)) {
      const f = rules[name];
      expect({ destination: r.destination, kind: r.kind, defaults: [...r.defaults] }, name).toEqual({
        destination: f.destination, kind: f.kind, defaults: f.defaults,
      });
    }
  });
  for (const [name, rule] of Object.entries(rules)) {
    for (const [source, allowed, destination, want] of rule.cases) {
      it(`${name} from ${source}, allowed=${JSON.stringify(allowed)}, to ${destination}: ${want}`, () => {
        expect(destinationVerdict(rule, source, allowed ?? undefined, destination)).toBe(want);
      });
    }
  }
});

// ---------------------------------------------------------------------------
// At start: refused before the file is read; the plain variable unchanged
// ---------------------------------------------------------------------------
const dir = realpathSync(mkdtempSync(join(tmpdir(), "bpm-hosts-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const keyFile = join(dir, "qdrant-key");
writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });

const NAMES = [
  "QDRANT_URL", "QDRANT_API_KEY", "QDRANT_API_KEY_FILE", "QDRANT_API_KEY_ALLOWED_HOSTS",
  "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PASSWORD", "CLAUDE_MEMORY_PG_PASSWORD_FILE", "CLAUDE_MEMORY_PG_PASSWORD_ALLOWED_HOSTS",
  "A2A_GATEWAY_URL", "A2A_GATEWAY_API_KEY", "A2A_GATEWAY_API_KEY_FILE", "A2A_GATEWAY_API_KEY_ALLOWED_HOSTS",
];
const saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));
function withEnv(vars: Record<string, string>): void {
  for (const n of NAMES) delete process.env[n];
  Object.assign(process.env, vars);
  __resetFileSettingsForTests();
}
afterEach(() => {
  for (const n of NAMES) {
    if (saved[n] === undefined) delete process.env[n];
    else process.env[n] = saved[n];
  }
  __resetFileSettingsForTests();
});
function refusal(): string {
  try {
    loadServerFileSettings();
  } catch (err) {
    expect(err).toBeInstanceOf(SecretConfigError);
    return (err as Error).message;
  }
  return "loaded";
}

describe("loadServerFileSettings checks destinations before reading any secret file", () => {
  it("a key file bound for a host not allowed: refused, and the file is never opened", () => {
    withEnv({ QDRANT_API_KEY_FILE: join(dir, "absent"), QDRANT_URL: "https://qdrant.example.com" });
    const msg = refusal();
    expect(msg).toMatch(/QDRANT_API_KEY_FILE.*QDRANT_URL.*QDRANT_API_KEY_ALLOWED_HOSTS/);
    expect(msg).not.toMatch(/ENOENT|cannot be opened/); // refused before the open
    expect(msg).not.toContain("qdrant.example.com");
  });
  it("a Postgres password file bound for another host: refused before the read", () => {
    withEnv({ CLAUDE_MEMORY_PG_PASSWORD_FILE: join(dir, "absent"), CLAUDE_MEMORY_PG_HOST: "db.example.com" });
    expect(refusal()).toMatch(/CLAUDE_MEMORY_PG_PASSWORD_FILE.*CLAUDE_MEMORY_PG_HOST.*CLAUDE_MEMORY_PG_PASSWORD_ALLOWED_HOSTS/);
  });
  it("an A2A gateway key file bound for a non-loopback gateway: refused", () => {
    withEnv({ A2A_GATEWAY_API_KEY_FILE: join(dir, "absent"), A2A_GATEWAY_URL: "http://gateway:8420" });
    expect(refusal()).toMatch(/A2A_GATEWAY_API_KEY_FILE.*A2A_GATEWAY_URL/);
  });
  it("the same key file toward a default destination is read (QDRANT_URL unset: http://localhost:6333)", () => {
    withEnv({ QDRANT_API_KEY_FILE: keyFile });
    expect(refusal()).toBe("loaded");
  });
  it("the host listed in QDRANT_API_KEY_ALLOWED_HOSTS is accepted", () => {
    withEnv({ QDRANT_API_KEY_FILE: keyFile, QDRANT_URL: "https://qdrant.example.com", QDRANT_API_KEY_ALLOWED_HOSTS: "qdrant.example.com" });
    expect(refusal()).toBe("loaded");
  });
  it("the old plain QDRANT_API_KEY toward any host: unchanged, not checked", () => {
    withEnv({ QDRANT_API_KEY: KEY, QDRANT_URL: "https://qdrant.example.com" });
    expect(refusal()).toBe("loaded");
  });
  it("the plain QDRANT_API_KEY once QDRANT_API_KEY_ALLOWED_HOSTS is set: bound like a file", () => {
    withEnv({ QDRANT_API_KEY: KEY, QDRANT_URL: "https://qdrant.example.com", QDRANT_API_KEY_ALLOWED_HOSTS: "qdrant" });
    expect(refusal()).toMatch(/QDRANT_API_KEY .*QDRANT_URL/);
  });
});
