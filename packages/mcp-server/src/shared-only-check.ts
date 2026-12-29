#!/usr/bin/env node
/**
 * shared-only-check: whether the stores of a server that keeps shared memories only hold nothing else. The server asks
 * the same at its start; init/backup.sh runs this in the server's container before and after it copies the stores.
 *
 *   node dist/shared-only-check.js
 *
 * Environment: BPM_SHARED_ONLY and BPM_TEAM on, QDRANT_URL, QDRANT_API_KEY, CLAUDE_MEMORY_PG_*. Prints places and counts, never a text.
 * The backup always copies Postgres, so without its settings there is no "nothing else".
 * Exit: 0 nothing else is there, 1 something is, or it could not be read.
 */
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { HOLDS_PRIVATE, notSharedIn } from "./shared-only.js";
import { postgresSettings, tablesNotShared } from "./shared-only-tables.js";
import { loadTeamSettings } from "./visibility.js";

async function store(method: string, path: string, body?: unknown): Promise<unknown> {
  const key = process.env.QDRANT_API_KEY || "";
  const res = await fetch(`${process.env.QDRANT_URL || "http://localhost:6334"}${path}`, {
    method, redirect: "error", signal: AbortSignal.timeout(120_000),
    headers: { "Content-Type": "application/json", ...(key ? { "api-key": key } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Qdrant error: ${res.status} `);
  return res.json();
}

export async function check(out: (line: string) => void): Promise<number> {
  const settings = loadTeamSettings(process.env, false);
  if (!settings.sharedOnly || settings.problem) { out(settings.problem ?? "BPM_SHARED_ONLY is not on: there is nothing to check"); return 1; }
  const postgres = postgresSettings();
  if (!postgres.used || postgres.problem) { out(postgres.problem ?? "Postgres is not set up here (CLAUDE_MEMORY_PG_*), so it is not known what it holds"); return 1; }
  try {
    const found = await notSharedIn({ store, tables: tablesNotShared });
    out(found.length === 0 ? "Shared memories only: nothing else was found." : `${HOLDS_PRIVATE} ${found.map((f) => `${f.count} in ${f.place}`).join(", ")}.`);
    return found.length === 0 ? 0 : 1;
  } catch { out("the stores could not be read, so it is not known what they hold"); return 1; }
}

const invoked = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : "";
if (import.meta.url === invoked) process.exitCode = await check((line) => console.log(line));
