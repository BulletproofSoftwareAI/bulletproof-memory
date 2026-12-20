// docker-compose.yml: each service gets its own credential (AMG P2 items 7-8), falling back to
// the shared one when it is not set, and the journal cycle runs as a service.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const lines = readFileSync(join(root, "docker-compose.yml"), "utf8").split("\n").filter((l) => !l.trimStart().startsWith("#"));

/** A service block's lines (under services:), comments dropped. */
function service(name: string): string {
  const out: string[] = [];
  let inServices = false;
  let current: string | null = null;
  for (const line of lines) {
    const top = /^([A-Za-z0-9_-]+):/.exec(line);
    if (top) { inServices = top[1] === "services"; current = null; continue; }
    const head = /^ {2}([a-z0-9-]+):$/.exec(line);
    if (head) { current = inServices ? head[1]! : null; continue; }
    if (current === name) out.push(line);
  }
  return out.join("\n");
}
const env = (svc: string, key: string) => new RegExp(`^ {6}${key}: (.+)$`, "m").exec(service(svc))?.[1];
const PW = "${MEMPG_PASSWORD:?MEMPG_PASSWORD is empty - run bash init/ensure-secrets.sh or set a random value in .env}";
const QK = "${QDRANT_API_KEY:?QDRANT_API_KEY is empty - run bash init/ensure-secrets.sh or set a random value in .env}";

describe("docker-compose.yml: separate credentials", () => {
  it("mcp-server and dashboard use the app role, else the superuser", () => {
    expect(env("mcp-server", "CLAUDE_MEMORY_PG_USER")).toBe("${MEMPG_APP_USER:-${MEMPG_USER:-memory}}");
    expect(env("mcp-server", "CLAUDE_MEMORY_PG_PASSWORD")).toBe(`\${MEMPG_APP_PASSWORD:-${PW}}`);
    expect(env("dashboard", "MEMPG_USER")).toBe("${MEMPG_APP_USER:-${MEMPG_USER:-memory}}");
  });

  it("n8n uses its own Postgres role and its own Qdrant token, else the shared ones", () => {
    expect(env("n8n", "DB_POSTGRESDB_USER")).toBe("${MEMPG_N8N_USER:-${MEMPG_USER:-memory}}");
    expect(env("n8n", "DB_POSTGRESDB_PASSWORD")).toBe(`\${MEMPG_N8N_PASSWORD:-${PW}}`);
    expect(env("n8n", "QDRANT_API_KEY")).toBe(`\${N8N_QDRANT_API_KEY:-${QK}}`);
  });

  it("qdrant accepts scoped JWTs; the API key keeps full access", () => {
    expect(env("qdrant", "QDRANT__SERVICE__JWT_RBAC")).toBe('"true"');
    expect(env("qdrant", "QDRANT__SERVICE__API_KEY")).toBe(QK);
  });

  it("memory-journal runs the cycle on a loop as the journal role with the read-only token, on the mcp-server image", () => {
    const s = service("memory-journal");
    expect(s).toMatch(/^ {4}<<: \*mcp-server-image$/m);
    expect(service("mcp-server")).toMatch(/^ {4}<<: \*mcp-server-image$/m);
    expect(s).toMatch(/node dist\/memory-journal-cli\.js cycle/);
    expect(env("memory-journal", "CLAUDE_MEMORY_PG_USER")).toBe("${MEMPG_JOURNAL_USER:-${MEMPG_USER:-memory}}");
    expect(env("memory-journal", "CLAUDE_MEMORY_PG_PASSWORD")).toBe(`\${MEMPG_JOURNAL_PASSWORD:-${PW}}`);
    expect(env("memory-journal", "QDRANT_API_KEY")).toBe(`\${MEMORY_JOURNAL_QDRANT_API_KEY:-${QK}}`);
    expect(s).toMatch(/^ {6}- memory_journal_state:\/home\/node$/m);
    expect(s).toMatch(/healthcheck:/);
    expect(s).not.toMatch(/ports:/);
  });
});
