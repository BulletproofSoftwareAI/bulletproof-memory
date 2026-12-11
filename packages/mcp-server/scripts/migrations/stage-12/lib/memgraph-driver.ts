// Stage #12 Memgraph driver wrapper for migration scripts.
// Used by the migration scripts only (the runtime graph_* tools run on the Qdrant
// memory_links collection), so the migration's driver lifecycle is explicit and easy to close.

import neo4j, { type Driver, type Session } from "neo4j-driver";

const MEMGRAPH_URI = process.env.MEMGRAPH_URI || "bolt://localhost:7687";

let driver: Driver | null = null;

function readCreds(): { user: string; password: string } {
  // Single env source via the stack .env (CISO C-S12-C).
  // Default to claude_memory / empty for unconfigured local dev.
  return {
    user: process.env.MEMGRAPH_USER || "claude_memory",
    password: process.env.MEMGRAPH_PASSWORD || "",
  };
}

export function getMigrationDriver(): Driver {
  if (driver === null) {
    const c = readCreds();
    driver = neo4j.driver(MEMGRAPH_URI, neo4j.auth.basic(c.user, c.password));
  }
  return driver;
}

export async function closeMigrationDriver(): Promise<void> {
  if (driver !== null) {
    try { await driver.close(); } catch { /* ignore */ }
    driver = null;
  }
}

export async function cypher(query: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>[]> {
  const session: Session = getMigrationDriver().session();
  try {
    const result = await session.run(query, params);
    return result.records.map((r) => {
      const obj: Record<string, unknown> = {};
      for (const key of r.keys) {
        const val = r.get(key);
        if (val && typeof val === "object" && "toNumber" in val && typeof (val as { toNumber: () => number }).toNumber === "function") {
          obj[key as string] = (val as { toNumber: () => number }).toNumber();
        } else {
          obj[key as string] = val;
        }
      }
      return obj;
    });
  } finally {
    await session.close();
  }
}
