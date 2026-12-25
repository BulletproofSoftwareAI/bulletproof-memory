// The driver itself (pg) against a server on this computer that lets a client in and then never answers a statement, as a
// paused Postgres does. The reads and writes of the cold tier end within their limit; a client that got no answer goes.
import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it } from "vitest";
import { __closePoolForTests, coldMemories, coldPoint, inColdReadOnlyTransaction, retiredColdTexts } from "../src/postgres-cold.js";
import { pgClient } from "../src/backend-error.js";
import { closeJournalPool, getColdRowsPool } from "../src/memory-journal.js";

const NAMES = ["HOST", "PORT", "USER", "DB", "PASSWORD"].map((n) => `CLAUDE_MEMORY_PG_${n}`);
let server: Server, sockets: Socket[], logins: number, saved: Array<string | undefined>;

beforeEach(async () => {
  sockets = []; logins = 0; saved = NAMES.map((n) => process.env[n]);
  server = createServer((socket) => {
    sockets.push(socket); socket.on("error", () => {});
    socket.once("data", () => { logins++; socket.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49])); }); // AuthenticationOk, ReadyForQuery
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  ["127.0.0.1", String((server.address() as AddressInfo).port), "made-up", "made-up", "made-up-value"].forEach((v, i) => { process.env[NAMES[i]] = v; });
});
afterEach(async () => {
  for (const s of sockets) s.destroy();
  await Promise.all([__closePoolForTests(), closeJournalPool()]); await new Promise((ok) => server.close(ok));
  NAMES.forEach((n, i) => { if (saved[i] === undefined) delete process.env[n]; else process.env[n] = saved[i]; });
});

it("every read ends within its limit, and its client is not used again", async () => {
  const began = Date.now();
  const asked = [retiredColdTexts, () => inColdReadOnlyTransaction(2000, (q) => q("SELECT 1", [])), () => getColdRowsPool().query("SELECT 1")];
  const ended = await Promise.all(asked.map((f) => f().then(() => "answered", (e: Error) => e.message)));
  for (const e of ended) expect(e).toMatch(/timeout/);
  expect(Date.now() - began).toBeLessThan(8000); // one limit of 6 s: no ROLLBACK is waited for
  const before = logins;
  const next = [coldMemories(), coldPoint("x")].map((p) => p.catch(() => null));
  await new Promise((ok) => setTimeout(ok, 300));
  expect(logins).toBe(before + 2); // both on new clients
  for (const s of sockets) s.destroy();
  await Promise.all(next);
}, 20_000);

it("a client goes back to its pool as broken only when it got no answer", async () => {
  const run = async (message: string) => {
    let given: unknown = "not released";
    const client = await pgClient({ connect: async () => ({ query: async () => { throw new Error(message); }, release: (broken?: unknown) => { given = broken; } }) });
    await client.query("SELECT 1").catch(() => null); client.release();
    return given;
  };
  expect(await run("Query read timeout")).toBeInstanceOf(Error);
  expect(await run("syntax error")).toBeUndefined();
});
