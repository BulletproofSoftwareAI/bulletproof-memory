// MCP serverInfo: the published package name and the version in package.json.
// serverInfo once said "claude-memory" 2.0.0 and the startup log "v6.0" while the
// package was 1.1.0, so clients and operators saw three different versions.

import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { join, dirname } from "path";

export const SERVER_NAME = "bulletproof-memory";

function readPackageVersion(): string {
  // src/server-info.ts and dist/server-info.js both sit one level below package.json.
  const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
  try {
    const version = JSON.parse(readFileSync(pkgPath, "utf8")).version;
    return typeof version === "string" && version ? version : "0.0.0-unknown";
  } catch {
    return "0.0.0-unknown";
  }
}

export const SERVER_VERSION = readPackageVersion();
