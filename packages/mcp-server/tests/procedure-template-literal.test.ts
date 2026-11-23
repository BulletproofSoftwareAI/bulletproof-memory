// procedure apply: `context` variables are substituted into a step's command_template as
// plain text.
//
// The substitution used to build `new RegExp(`\\$${key}`, "g")` from each caller-supplied
// key and pass the caller's value as a replacement string. A key holding regex syntax
// ("a.b(") threw "Invalid regular expression", so the tool answered an error, or (".")
// matched text it should not; a value holding "$&" or "$1" was expanded by
// String.prototype.replace instead of being inserted. It is now split/join on the literal
// "$<key>", so neither the key nor the value is interpreted.
//
// Driven through the registered `procedure` tool over an in-memory MCP transport, with
// fetch stubbed: getPoint answers with one stored procedure, Ollama answers the
// usage-count re-embedding, and every Qdrant write is accepted.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const PROC_ID = "11111111-2222-4333-8444-555555555555";
const ENV_KEYS = [
  "QDRANT_URL", "OLLAMA_URL",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD",
  "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT",
  "STAGE_8_DUAL_WRITE", "STAGE_11_DUAL_WRITE", "STAGE_13_DUAL_WRITE",
] as const;
const QDRANT_URL = "http://127.0.0.1:59971"; // never dialed: the stub intercepts
const OLLAMA_URL = "http://127.0.0.1:59972";

const realFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};

function installFetchStub(commandTemplate: string): void {
  const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json" } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input);
    if (url.startsWith(`${OLLAMA_URL}/`)) return json({ embedding: new Array(768).fill(0.01) });
    let body: any = null;
    try { body = init?.body ? JSON.parse(String(init.body)) : null; } catch { body = null; }
    if ((init?.method ?? "GET") === "POST" && Array.isArray(body?.ids)) {
      return json({
        result: [{
          id: PROC_ID,
          payload: {
            name: "deploy",
            task_type: "devops",
            times_used: 0,
            success_count: 0,
            steps: [{ step: 1, action: "run it", command_template: commandTemplate }],
          },
        }],
      });
    }
    return json({ status: "ok", time: 0, result: { operation_id: 1, status: "completed" } });
  }) as typeof fetch;
}

async function applyProcedure(context: Record<string, string>): Promise<{ text: string; isError: boolean }> {
  vi.resetModules();
  const idx = await import("../src/index.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await idx._connectServerForTests(serverT);
  const client = new Client({ name: "procedure-template-literal-test", version: "0.0.0" });
  await client.connect(clientT);
  try {
    const res: any = await client.callTool({ name: "procedure", arguments: { operation: "apply", procedure_id: PROC_ID, context } });
    return { text: res.content?.[0]?.text ?? "", isError: res.isError === true };
  } finally {
    await client.close();
  }
}

/** The "- Command: `...`" line of the formatted procedure. */
function commandLine(text: string): string {
  const formatted: string = JSON.parse(text).formatted_procedure;
  const m = formatted.match(/- Command: `([^\n]*)`\n/);
  expect(m, formatted).toBeTruthy();
  return m![1];
}

beforeEach(() => {
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  vi.restoreAllMocks();
});

describe("procedure apply substitutes context variables literally", () => {
  it("a key holding regex syntax is matched as text and does not throw", async () => {
    installFetchStub("deploy $a.b( to $axb(");
    const r = await applyProcedure({ "a.b(": "prod" });
    expect(r.isError, r.text).toBe(false);
    // "$a.b(" is replaced; "$axb(" (which the unescaped "." would have matched) is not.
    expect(commandLine(r.text)).toBe("deploy prod to $axb(");
  });

  it("a value holding $& or $1 is inserted as-is, not expanded", async () => {
    installFetchStub("echo $msg and $msg");
    const r = await applyProcedure({ msg: "cost $& $1 $$ $`" });
    expect(r.isError, r.text).toBe(false);
    expect(commandLine(r.text)).toBe("echo cost $& $1 $$ $` and cost $& $1 $$ $`");
  });
});
