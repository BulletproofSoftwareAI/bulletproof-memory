// self-test governance key: the bridge compares x-api-key with GOVERNANCE_API_KEY
// only (src/index.ts), so the self-test must not fall back to QDRANT_API_KEY.
// A fallback made the G category report against a key the server never accepts.

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { resolveGovKey } from "../scripts/self-test.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

describe("self-test governance key resolution", () => {
  it("uses GOVERNANCE_API_KEY when set", () => {
    expect(resolveGovKey({ GOVERNANCE_API_KEY: "gov-placeholder", QDRANT_API_KEY: "qdrant-placeholder" })).toBe("gov-placeholder");
  });

  it("does not fall back to QDRANT_API_KEY", () => {
    expect(resolveGovKey({ QDRANT_API_KEY: "qdrant-placeholder" })).toBe("");
  });

  it("the self-test has no estate-specific launchd category", () => {
    const src = readFileSync(join(__dirname, "..", "scripts", "self-test.ts"), "utf8");
    expect(src).not.toMatch(/com\.claude\.|LaunchAgents|launchctl/);
    expect(src).not.toMatch(/America\/New_York/);
  });
});
