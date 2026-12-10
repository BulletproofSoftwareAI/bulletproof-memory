import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { expectedSchemaObjects, readSchemaFiles } from "../src/store-init.js";

const here = dirname(fileURLToPath(import.meta.url));
const FILE = "007_memory_beliefs.sql";
const sql = readFileSync(join(here, "..", "db", "init", FILE), "utf8");

/** The column definitions of `CREATE TABLE ... memory.beliefs (...)`, one per line, comments stripped. */
function columns(text: string): string[] {
  const body = text.replace(/--[^\n]*/g, "");
  const m = /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+memory\.beliefs\s*\(([\s\S]*)\);/i.exec(body);
  if (!m) return [];
  return m[1].split("\n").map((l) => l.trim().replace(/,$/, "").replace(/\s+/g, " ")).filter((l) => l !== "");
}

describe(`db/init/${FILE}`, () => {
  it("creates memory.beliefs with exactly the five documented columns", () => {
    // Order and types matter: a row-for-row copy between installs relies on them.
    expect(columns(sql)).toEqual([
      "id text PRIMARY KEY",
      "content text",
      "confidence numeric NOT NULL CHECK (confidence >= 0 AND confidence <= 1)",
      "provenance jsonb NOT NULL DEFAULT '{}'::jsonb",
      "freshness_ts timestamptz NOT NULL DEFAULT now()",
    ]);
  });

  it("is a shape bulletproof-memory-init --check can verify (one schema-qualified table, nothing else)", () => {
    const objs = expectedSchemaObjects([{ name: FILE, sql }]);
    expect(objs.map((o) => `${o.kind}:${o.name}`)).toEqual(["table:memory.beliefs"]);
  });

  it("is picked up by the initialiser after the journal file", () => {
    const names = readSchemaFiles().map((f) => f.name);
    expect(names).toContain(FILE);
    const journal = names.indexOf("006_memory_journal.sql");
    expect(journal).toBeGreaterThan(-1);
    expect(names.indexOf(FILE)).toBeGreaterThan(journal);
  });
});
