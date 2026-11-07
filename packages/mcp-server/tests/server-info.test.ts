// serverInfo must report the package command name and package.json's version.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { SERVER_NAME, SERVER_VERSION } from "../src/server-info.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

describe("MCP serverInfo", () => {
  it("name and version come from package.json", () => {
    expect(Object.keys(pkg.bin)).toContain(SERVER_NAME); // the command users run
    expect(SERVER_VERSION).toBe(pkg.version);
  });

  it("index.ts registers them and logs the same version at startup", () => {
    const src = readFileSync(join(ROOT, "src", "index.ts"), "utf8");
    expect(src).toMatch(/new McpServer\(\{\s*name: SERVER_NAME,\s*version: SERVER_VERSION,\s*\}\)/);
    expect(src).not.toMatch(/v6\.0|version: "2\.0\.0"|name: "claude-memory"/);
  });
});
