// tests/feature-self-test.test.ts writes into claude_memories and deletes from it. Without
// SELF_TEST_LIVE=1 it must not send a single request, also when a Qdrant would answer.
import { afterEach, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let server: Server | undefined;
afterEach(() => { server?.close(); server = undefined; });

/** Run the file in a vitest of its own against a stand-in Qdrant; the requests it got. */
async function requests(env: Record<string, string>): Promise<{ seen: string[]; code: number | null }> {
  const seen: string[] = [];
  server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ result: {} }));
  });
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  const { SELF_TEST_LIVE: _asked, ...rest } = process.env;
  const child = spawn(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "tests/feature-self-test.test.ts"], {
    cwd: ROOT, stdio: "ignore",
    env: { ...rest, QDRANT_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, QDRANT_API_KEY: "", ...env },
  });
  const code = await new Promise<number | null>((done, fail) => { child.on("error", fail); child.on("close", done); });
  return { seen, code };
}

it("sends nothing unless SELF_TEST_LIVE=1 asks for it", async () => {
  expect(await requests({})).toEqual({ seen: [], code: 0 });
}, 120_000);

it("with SELF_TEST_LIVE=1 it does reach the store it was given", async () => {
  expect((await requests({ SELF_TEST_LIVE: "1" })).seen[0]).toBe("GET /collections");
}, 120_000);
