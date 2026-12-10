import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// docker-compose.sessions.yml: the opt-in overlay that gives the past-session tools the
// Claude Code session folder. The contract the docs promise, checked on the file itself.
const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..");
const overlay = readFileSync(join(root, "docker-compose.sessions.yml"), "utf8");
const base = readFileSync(join(root, "docker-compose.yml"), "utf8");
const body = overlay.split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");

describe("docker-compose.sessions.yml", () => {
  it("points SESSIONS_JSONL_DIR at the mount target", () => {
    expect(body).toMatch(/^\s+SESSIONS_JSONL_DIR: \/sessions$/m);
    expect(body).toMatch(/^\s+target: \/sessions$/m);
  });

  it("mounts the folder read-only, as a bind of SESSIONS_HOST_DIR with no default", () => {
    expect(body).toMatch(/^\s+read_only: true$/m);
    expect(body).toMatch(/^\s+- type: bind$/m);
    // `:?` makes compose refuse to start without the variable; a `:-` default would mount
    // some folder the operator never named.
    expect(body).toMatch(/source: \$\{SESSIONS_HOST_DIR:\?[^}]+\}/);
    expect(body).not.toMatch(/SESSIONS_HOST_DIR:-/);
  });

  it("touches only the mcp-server service", () => {
    const services = [...body.matchAll(/^ {2}([a-z0-9-]+):$/gm)].map((m) => m[1]);
    expect(services).toEqual(["mcp-server"]);
  });

  it("is opt-in: the base stack mounts no session folder", () => {
    expect(base).not.toMatch(/SESSIONS_JSONL_DIR|\/sessions/);
  });
});
