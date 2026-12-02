import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { journalTablesSql } from "../src/memory-journal.js";

const here = dirname(fileURLToPath(import.meta.url));

describe("db/init/006_memory_journal.sql", () => {
  it("is exactly journalTablesSql() after its header comment", () => {
    const file = readFileSync(join(here, "..", "db", "init", "006_memory_journal.sql"), "utf8");
    const body = file.split("\n").filter((l) => !l.startsWith("-- ")).join("\n");
    expect(body.trim()).toBe(journalTablesSql("memory.journal").trim());
  });
});
