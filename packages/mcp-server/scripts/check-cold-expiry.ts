// CI only (job postgres-schema): the real deleteColdRow on a real PostgreSQL, against the throwaway cluster of the job.
// The unit tests fake the table, so only this shows that Postgres accepts the statement and reads it as meant.
// It refuses to run without CI, on another host than 127.0.0.1, and on a table that already has rows.
import { randomUUID } from "node:crypto";
import pg from "pg";

const PAST = "2025-02-01T00:00:00.000Z";
/** Name, payload, and whether recall's expiry deletes the row. */
const CASES: Array<[string, Record<string, unknown>, boolean]> = [
  ["expired", { expires_at: PAST }, true],
  ["expired, its marks are null", { expires_at: PAST, status: null, retired_by_rollback: null, pinned: null }, true],
  ["not yet expired", { expires_at: "2999-01-01T00:00:00.000Z" }, false],
  ["pinned", { expires_at: PAST, pinned: true }, false],
  ["retired_by_rollback", { expires_at: PAST, retired_by_rollback: "rb-1" }, false],
  ["status retired", { expires_at: PAST, status: "retired" }, false],
  ["no date", {}, false],
  ["the date is null", { expires_at: null }, false],
  ["the date is a word", { expires_at: "soon" }, false],
  ["the date is a word that Postgres reads as a time", { expires_at: "yesterday" }, false],
  ["the date does not exist", { expires_at: "2025-02-31T00:00:00.000Z" }, false],
];

function refuse(why: string): never {
  console.error(`check-cold-expiry: refused: ${why}`);
  process.exit(2);
}

async function main(): Promise<void> {
  if (!process.env.CI) refuse("CI is not set; this runs only against the throwaway cluster of the CI job");
  const env = (name: string): string => process.env[name] || refuse(`${name} is not set`);
  const host = env("CLAUDE_MEMORY_PG_HOST");
  if (host !== "127.0.0.1") refuse("CLAUDE_MEMORY_PG_HOST is not 127.0.0.1");
  const client = new pg.Client({
    host, port: Number(env("CLAUDE_MEMORY_PG_PORT")), user: env("CLAUDE_MEMORY_PG_USER"),
    database: env("CLAUDE_MEMORY_PG_DB"), password: env("CLAUDE_MEMORY_PG_PASSWORD"), connectionTimeoutMillis: 5_000,
  });
  await client.connect();
  const { deleteColdRow, __closePoolForTests } = await import("../src/postgres-cold.js");

  // deleteColdRow logs an error and answers false: then a row that should stay would stay for the wrong reason.
  let logged = "";
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: any[]) => { logged += String(chunk); return write(chunk, ...rest); }) as typeof process.stderr.write;

  const wrong: string[] = [];
  let checked = 0;
  try {
    const { rows } = await client.query("SELECT count(*)::int AS n FROM memory.memories_cold");
    if (rows[0].n !== 0) refuse("memory.memories_cold already has rows, so this is not the throwaway cluster");
    for (const [name, more, goes] of CASES) {
      const id = randomUUID();
      const payload = { content: name, type: "fact", ...more };
      await client.query("INSERT INTO memory.memories_cold (id, qdrant_id, content, payload) VALUES ($1::uuid, $2, $3, $4::jsonb)", [id, id, name, JSON.stringify(payload)]);
      logged = "";
      const answer = await deleteColdRow(id);
      const left = (await client.query("SELECT 1 FROM memory.memories_cold WHERE qdrant_id = $1", [id])).rowCount;
      const ok = answer === goes && left === (goes ? 0 : 1) && logged === "";
      console.log(`${ok ? "ok" : "WRONG"}: ${name}: expected to ${goes ? "go" : "stay"}, answer ${answer}, rows left ${left}${logged ? ", an error was logged" : ""}`);
      if (!ok) wrong.push(name);
      checked++;
    }
  } finally {
    process.stderr.write = write;
    await __closePoolForTests();
    await client.end();
  }
  console.log(`cold expiry on PostgreSQL: checked=${checked} wrong=${wrong.length}`);
  if (checked === 0 || checked !== CASES.length || wrong.length > 0) process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error(`check-cold-expiry: failed: ${err instanceof Error ? `${(err as { code?: string }).code ?? ""} ${err.message}`.trim() : String(err)}`);
  process.exit(1);
});
