// Loads the memory env file for the Stage #8 migration scripts.
// Path: $BPM_ENV_FILE, else ${XDG_CONFIG_HOME:-~/.config}/bulletproof-memory/memory.env.
// When neither exists, values come from the process environment instead.
// CISO C-S8-C: explicit error if any required key missing; no silent fallback.
//
// This is a separate path from src/postgres-mirror.ts which reads
// process.env directly. Migration scripts run outside the MCP runtime
// so they must load the canonical .env themselves.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ENV_PATH =
  process.env.BPM_ENV_FILE ||
  join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "bulletproof-memory", "memory.env");

let cached: Record<string, string> | null = null;

function load(): Record<string, string> {
  if (cached !== null) return cached;
  let text: string;
  if (!process.env.BPM_ENV_FILE && !existsSync(ENV_PATH)) {
    // No env file configured or present: use the process environment as-is.
    const fromProcess: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (typeof v === "string") fromProcess[k] = v;
    cached = fromProcess;
    return fromProcess;
  }
  try {
    text = readFileSync(ENV_PATH, "utf8");
  } catch (e) {
    throw new Error(
      `migration-env: cannot read ${ENV_PATH}: ${(e as Error).message}`
    );
  }
  const out: Record<string, string> = {};
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key !== "") out[key] = value;
  }
  cached = out;
  return out;
}

export function require_(name: string): string {
  const env = load();
  const v = env[name];
  if (!v || v.length === 0) {
    throw new Error(
      `migration-env: required key ${name} not set in ${ENV_PATH}`
    );
  }
  return v;
}

export function get(name: string): string | null {
  const env = load();
  return env[name] ?? null;
}

export interface PgConn {
  user: string;
  database: string;
  password: string;
  host: string;
  port: number;
}

export function pgConn(): PgConn {
  const portStr = get("CLAUDE_MEMORY_PG_PORT") ?? "5432";
  const port = Number.parseInt(portStr, 10);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    throw new Error(`migration-env: invalid CLAUDE_MEMORY_PG_PORT ${portStr}`);
  }
  return {
    user: require_("CLAUDE_MEMORY_PG_USER"),
    database: require_("CLAUDE_MEMORY_PG_DB"),
    password: require_("CLAUDE_MEMORY_PG_PASSWORD"),
    host: get("CLAUDE_MEMORY_PG_HOST") ?? "127.0.0.1",
    port,
  };
}

export function qdrantConfig(): { url: string; apiKey: string } {
  return {
    url: get("QDRANT_URL") ?? "http://localhost:6333",
    apiKey: require_("QDRANT_API_KEY"),
  };
}
