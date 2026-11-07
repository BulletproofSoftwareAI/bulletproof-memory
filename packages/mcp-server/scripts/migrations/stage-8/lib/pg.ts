// Pool factory for Stage #8 migration scripts. Loads creds via ./env.ts.
// CISO C-S8-B: never logs the connection string.

import { Pool, type PoolConfig } from "pg";
import { pgConn } from "./env.js";

export function makePool(): Pool {
  const c = pgConn();
  const cfg: PoolConfig = {
    user: c.user,
    database: c.database,
    password: c.password,
    host: c.host,
    port: c.port,
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    application_name: "claude-memory-mcp.stage8-migration",
  };
  const p = new Pool(cfg);
  p.on("error", (err) => {
    process.stderr.write(`[migration-pg][pool-error] ${err.message}\n`);
  });
  return p;
}
