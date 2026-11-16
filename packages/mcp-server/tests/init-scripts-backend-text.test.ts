// Independent review 3 (sweep): the bash initialisers print no text from Qdrant.
//
// init/run-init.sh runs init-qdrant.sh, init-collections-v3.sh, init-session-transcripts.sh
// and init-evo-indexes.sh against the live Qdrant with the api-key header. They used to
// print Qdrant's answers (`| jq .`, raw curl output, `jq -r '.status // .result'`), so a
// server that received the key could have it printed on the operator's terminal and in
// CI logs. Now each request prints the HTTP status only, and the summaries print a
// number only where a number is expected.
//
// A fake Qdrant on 127.0.0.1 answers every request 200 with the key it received: once as
// a body that is not JSON, once as well-formed JSON with the key in every string and
// number field. The scripts are copied to a temporary directory first, so no .env of a
// real stack can be sourced.

import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, mkdirSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";

const run = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, "..", "..", "..");
const SECRET = `Sk-${randomBytes(16).toString("hex")}`;
const SCRIPTS = ["init-qdrant.sh", "init-collections-v3.sh", "init-session-transcripts.sh", "init-evo-indexes.sh"];

let server: Server | null = null;
const temps: string[] = [];
afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = null;
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function expectNoLeak(text: string): void {
  const t = text.toLowerCase();
  const s = SECRET.toLowerCase();
  expect(t.includes(s), "the secret").toBe(false);
  expect(t.includes(s.slice(0, 6)), "the secret's first 6 characters").toBe(false);
  expect(t.includes(s.slice(-6)), "the secret's last 6 characters").toBe(false);
}

type Kind = "not JSON" | "well-formed, key in every field";

async function echoingQdrant(kind: Kind): Promise<{ url: string; seen: string[] }> {
  const seen: string[] = [];
  server = createServer((req, res) => {
    const got = String(req.headers["api-key"] ?? "");
    seen.push(`${req.method} ${req.url} key=${got === SECRET}`);
    req.resume();
    const body = kind === "not JSON"
      ? `${got} ${got.toUpperCase()} "collections" {`
      : JSON.stringify({
        status: got,
        detail: got,
        result: {
          status: got,
          operation_id: got,
          collections: [{ name: "claude_memories", points_count: got, vectors_count: got }],
          config: { params: { vectors: { size: got, distance: got } } },
          points_count: got,
        },
      });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  return { url: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, seen };
}

function copiedInitDir(): string {
  const root = mkdtempSync(join(tmpdir(), "bpm-init-text-"));
  temps.push(root);
  const dir = join(root, "init");
  mkdirSync(dir);
  for (const s of SCRIPTS) copyFileSync(join(REPO, "init", s), join(dir, s));
  return dir;
}

describe("the bash initialisers print no Qdrant text", () => {
  for (const kind of ["not JSON", "well-formed, key in every field"] as const) {
    it.each(SCRIPTS)(`%s, answer ${kind}`, async (script) => {
      const { url, seen } = await echoingQdrant(kind);
      const dir = copiedInitDir();
      const r = await run("bash", [join(dir, script)], {
        cwd: dir,
        env: { PATH: process.env.PATH, HOME: dir, QDRANT_URL: url, QDRANT_API_KEY: SECRET },
        timeout: 30_000,
      }).then((x) => ({ code: 0, ...x }), (e) => ({ code: e.code as number, stdout: String(e.stdout), stderr: String(e.stderr) }));
      expect(seen.length, "Qdrant was really asked").toBeGreaterThan(0);
      expect(seen.every((s) => s.endsWith("key=true"))).toBe(true);
      expectNoLeak(r.stdout);
      expectNoLeak(r.stderr);
      expect(r.stdout).toMatch(/HTTP 200/);
    }, 40_000);
  }
});
