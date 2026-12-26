// scripts/backfill-classify.ts writes its audit entries itself. Run as the operator runs it, against a stand-in store.
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MARK = "zanzibar-lantern";
const ID = "00000000-0000-4000-8000-000000000001";
const entries: any[] = [], prompts: string[] = [];
let server: Server, url = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const b = body ? JSON.parse(body) : {}, path = req.url ?? "";
      const answer = (x: unknown) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(x)); };
      if (path.startsWith("/api/embeddings")) { prompts.push(b.prompt); return answer({ embedding: [0.1, 0.2] }); }
      if (path.startsWith("/api/")) return answer({ response: "internal" });
      if (path.includes("/audit_log/points") && req.method === "PUT") { entries.push(...b.points); return answer({ result: { status: "ok" } }); }
      if (path.includes("/claude_memories/points/scroll")) return answer({ result: { points: [{ id: ID, payload: { content: `the code word is ${MARK}`, type: "fact" } }], next_page_offset: null } });
      if (path.endsWith("/scroll")) return answer({ result: { points: [], next_page_offset: null } });
      return answer({ result: { status: "ok" } });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });

it("the classification backfill logs what it did without the memory's text", async () => {
  const out = await new Promise<string>((done) => {
    let said = "";
    const p = spawn(process.execPath, ["--import", "tsx", "scripts/backfill-classify.ts", "--write"], { cwd: ROOT, env: { PATH: process.env.PATH, HOME: process.env.HOME, QDRANT_URL: url, OLLAMA_URL: url } });
    p.stdout.on("data", (d) => { said += d; }); p.stderr.on("data", (d) => { said += d; });
    p.on("close", () => done(said));
  });
  expect(entries.length, out.slice(-600)).toBe(1);
  expect(entries[0].payload).toMatchObject({ action: "backfill_classify", details: { memory_id: ID, collection: "claude_memories" } });
  expect(JSON.stringify(entries)).not.toContain(MARK);
  expect(entries[0].payload.content_free).toBe(true);
  expect(prompts).toContain("backfill_classify");
}, 60_000);
