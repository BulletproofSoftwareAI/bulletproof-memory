// n8n's own Qdrant token (AMG P2 item 7): init/n8n-qdrant-collections.txt must cover every
// collection a workflow uses (or the workflow would get 403), must not grant the quarantine,
// and init/ensure-qdrant-tokens.sh must mint HS256 tokens Qdrant verifies with QDRANT_API_KEY.
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { ERASURE_COLLECTIONS } from "../src/erasure.js";
import { QDRANT_COLLECTIONS } from "../src/store-init.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const listed = readFileSync(join(root, "init", "n8n-qdrant-collections.txt"), "utf8")
  .split("\n").map((l) => l.split("#")[0]!.trim()).filter(Boolean);

/** The workflow text with JSON string escapes undone, so code nodes read as code. */
function workflows(): Array<{ name: string; text: string }> {
  const dir = join(root, "workflows");
  return readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => {
    const raw = readFileSync(join(dir, f), "utf8");
    return { name: f, text: raw.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\'/g, "'") };
  });
}

/** Collections a workflow names: literal paths, and the first argument of its qdrant* helpers. */
function namedCollections(text: string): { literal: Set<string>; dynamic: boolean } {
  const literal = new Set<string>();
  for (const m of text.matchAll(/collections\/([A-Za-z0-9_-]+)\//g)) literal.add(m[1]!);
  for (const m of text.matchAll(/\bqdrant\w*\(\s*['"`]([A-Za-z0-9_-]+)['"`]/gi)) literal.add(m[1]!);
  const dynamic = /collections\/(?:\$\{|\{\{)/.test(text);
  return { literal, dynamic };
}

describe("init/n8n-qdrant-collections.txt", () => {
  const all = workflows();
  const universe = new Set<string>([...QDRANT_COLLECTIONS, ...Object.values(ERASURE_COLLECTIONS), ...listed, "memory_quarantine"]);
  for (const w of all) for (const c of namedCollections(w.text).literal) universe.add(c);

  it("lists every collection a workflow names by path or helper call", () => {
    const missing: string[] = [];
    for (const w of all) {
      for (const c of namedCollections(w.text).literal) if (!listed.includes(c)) missing.push(`${w.name}: ${c}`);
    }
    expect(missing).toEqual([]);
  });

  it("lists every known collection a workflow with a computed collection path mentions", () => {
    // A path like collections/${collection}/ or collections/{{ $json.collection }}/ takes its
    // name from a quoted literal elsewhere in the same workflow (a list, a ternary, a helper).
    const missing: string[] = [];
    let dynamicFiles = 0;
    for (const w of all) {
      if (!namedCollections(w.text).dynamic) continue;
      dynamicFiles++;
      for (const m of w.text.matchAll(/['"`]([a-z][a-z0-9_]*)['"`]/g)) {
        const c = m[1]!;
        if (universe.has(c) && c !== "memory_quarantine" && !listed.includes(c)) missing.push(`${w.name}: ${c}`);
      }
    }
    expect(dynamicFiles).toBeGreaterThan(0);
    expect([...new Set(missing)]).toEqual([]);
  });

  it("never grants memory_quarantine, and no workflow touches it", () => {
    expect(listed).not.toContain("memory_quarantine");
    for (const w of all) expect(w.text.includes("memory_quarantine"), w.name).toBe(false);
  });

  it("has no duplicates and only valid names", () => {
    expect(new Set(listed).size).toBe(listed.length);
    for (const c of listed) expect(c).toMatch(/^[A-Za-z0-9_-]{1,255}$/);
  });
});

describe("init/ensure-qdrant-tokens.sh", () => {
  const dir = mkdtempSync(join(tmpdir(), "qtok-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  // Fixture signing keys for the test only (not secrets): 64 repeated characters.
  const SIGNING_FIXTURE = "k".repeat(64);
  const ROTATED_FIXTURE = "r".repeat(64);
  const run = (envFile: string) => execFileSync("bash", [join(root, "init", "ensure-qdrant-tokens.sh"), envFile],
    { env: { PATH: process.env.PATH ?? "" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const read = (envFile: string, name: string) =>
    (readFileSync(envFile, "utf8").split("\n").filter((l) => l.startsWith(`${name}=`)).at(-1) ?? "").slice(name.length + 1);
  const b64 = (s: string) => JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
  const verify = (token: string, key: string) => {
    const [h, p, s] = token.split(".");
    return createHmac("sha256", key).update(`${h}.${p}`).digest("base64url") === s;
  };
  const envWith = (lines: Record<string, string>) => Object.entries(lines).map(([k, v]) => `${k}=${v}`).join("\n") + "\n";

  it("mints an n8n token scoped to the listed collections (rw) and a read-only journal token, printing neither", () => {
    const env = join(dir, "a.env");
    writeFileSync(env, envWith({ QDRANT_API_KEY: SIGNING_FIXTURE, OTHER: "1" }));
    const out = run(env);
    const n8n = read(env, "N8N_QDRANT_API_KEY");
    const journal = read(env, "MEMORY_JOURNAL_QDRANT_API_KEY");
    expect(out).not.toContain(n8n);
    expect(out).not.toContain(SIGNING_FIXTURE);
    expect(verify(n8n, SIGNING_FIXTURE)).toBe(true);
    expect(verify(journal, SIGNING_FIXTURE)).toBe(true);
    expect(b64(n8n.split(".")[0]!)).toEqual({ alg: "HS256", typ: "JWT" });
    expect(b64(n8n.split(".")[1]!)).toEqual({ access: [...listed].sort().map((collection) => ({ collection, access: "rw" })) });
    expect(b64(journal.split(".")[1]!)).toEqual({ access: "r" });
    expect(read(env, "OTHER")).toBe("1");
  });

  it("is idempotent, re-mints after QDRANT_API_KEY rotates, and leaves a foreign value alone", () => {
    const env = join(dir, "b.env");
    writeFileSync(env, envWith({ QDRANT_API_KEY: SIGNING_FIXTURE }));
    run(env);
    const first = readFileSync(env, "utf8");
    expect(run(env)).toMatch(/already set .*\(current\)/);
    expect(readFileSync(env, "utf8")).toBe(first);
    writeFileSync(env, first.replace(SIGNING_FIXTURE, ROTATED_FIXTURE));
    expect(run(env)).toMatch(/Replaced the stale N8N_QDRANT_API_KEY/);
    expect(verify(read(env, "N8N_QDRANT_API_KEY"), ROTATED_FIXTURE)).toBe(true);
    writeFileSync(env, envWith({ QDRANT_API_KEY: SIGNING_FIXTURE, N8N_QDRANT_API_KEY: "changeme-operator-token" }));
    expect(run(env)).toMatch(/N8N_QDRANT_API_KEY .* not a token this script mints; left unchanged/);
    expect(read(env, "N8N_QDRANT_API_KEY")).toBe("changeme-operator-token");
  });

  it("replaces a token it minted from an older collection list, keeping the file's mode", () => {
    const env = join(dir, "d.env");
    const older = (claims: unknown) => {
      const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
      const p = Buffer.from(JSON.stringify(claims)).toString("base64url");
      return `${h}.${p}.${createHmac("sha256", SIGNING_FIXTURE).update(`${h}.${p}`).digest("base64url")}`;
    };
    const stale = older({ access: [{ collection: "claude_memories", access: "rw" }] });
    writeFileSync(env, envWith({ QDRANT_API_KEY: SIGNING_FIXTURE, N8N_QDRANT_API_KEY: stale }), { mode: 0o640 });
    expect(run(env)).toMatch(/Replaced the stale N8N_QDRANT_API_KEY/);
    expect(b64(read(env, "N8N_QDRANT_API_KEY").split(".")[1]!).access).toHaveLength(listed.length);
    expect(statSync(env).mode & 0o777).toBe(0o640);
    // A token granting more than rw on collections (here: the quarantine) is not one of ours.
    const foreign = older({ access: [{ collection: "memory_quarantine", access: "rw" }] });
    writeFileSync(env, envWith({ QDRANT_API_KEY: SIGNING_FIXTURE, N8N_QDRANT_API_KEY: foreign }));
    expect(run(env)).toMatch(/not a token this script mints; left unchanged/);
  });

  it("refuses an empty QDRANT_API_KEY", () => {
    const env = join(dir, "c.env");
    writeFileSync(env, envWith({ QDRANT_API_KEY: "" }));
    expect(() => run(env)).toThrow(/QDRANT_API_KEY is empty/);
  });
});
