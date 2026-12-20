// scripts/render-release-compose.sh: renders the docker-compose.yml the release workflow
// attaches as bulletproof-memory-docker-compose.yml (job "compose" in
// .github/workflows/release.yml). It rewrites the mcp-server and dashboard image lines to
// ghcr.io/<owner, lower case>/bulletproof-memory-<image>:<version>@<digest>, and must fail,
// writing nothing, when either line is missing or duplicated or a digest record is malformed.
// Hermetic: a fixture compose file and digest files in a temp directory, no network.

import { describe, it, expect, afterEach } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const run = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, "..", "..", "..");
const SCRIPT = join(REPO, "scripts", "render-release-compose.sh");
const FIXTURE = readFileSync(join(__dirname, "fixtures", "release-compose", "docker-compose.yml"), "utf8");

const MCP_DIGEST = "sha256:" + "a".repeat(64);
const DASH_DIGEST = "sha256:" + "b".repeat(64);
const MCP_REF = `ghcr.io/bulletproofsoftwareai/bulletproof-memory-mcp-server:3.0.2@${MCP_DIGEST}`;
const DASH_REF = `ghcr.io/bulletproofsoftwareai/bulletproof-memory-dashboard:3.0.2@${DASH_DIGEST}`;
const MCP_IMAGE_LINE = FIXTURE.split("\n").find((l) => /^\s+image: ghcr\.io\/.*mcp-server:/.test(l))!;
const DASH_IMAGE_LINE = FIXTURE.split("\n").find((l) => /^\s+image: ghcr\.io\/.*dashboard:/.test(l))!;

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Opts {
  compose?: string;
  mcpRecord?: string;
  dashRecord?: string;
  owner?: string;
  version?: string;
  input?: string;
}

async function render(o: Opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bpm-render-"));
  temps.push(dir);
  const input = o.input ?? join(dir, "in.yml");
  if (!o.input) writeFileSync(input, o.compose ?? FIXTURE);
  writeFileSync(join(dir, "mcp.txt"), o.mcpRecord ?? `ghcr.io/bulletproofsoftwareai/bulletproof-memory-mcp-server@${MCP_DIGEST}\n`);
  writeFileSync(join(dir, "dash.txt"), o.dashRecord ?? `ghcr.io/bulletproofsoftwareai/bulletproof-memory-dashboard@${DASH_DIGEST}\n`);
  const out = join(dir, "out.yml");
  const args = [SCRIPT, "--in", input, "--out", out, "--owner", o.owner ?? "BulletproofSoftwareAI",
    "--version", o.version ?? "3.0.2", "--mcp-server-digest-file", join(dir, "mcp.txt"),
    "--dashboard-digest-file", join(dir, "dash.txt")];
  const r = await run("bash", args, { env: { PATH: process.env.PATH } })
    .then((x) => ({ code: 0, stdout: x.stdout, stderr: x.stderr }), (e) => ({ code: e.code as number, stdout: e.stdout as string, stderr: e.stderr as string }));
  return { ...r, out, written: existsSync(out) ? readFileSync(out, "utf8") : null, dir };
}

describe("scripts/render-release-compose.sh", () => {
  it("rewrites both image lines to <version>@<digest> under the lower-cased owner, nothing else", async () => {
    const r = await render();
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe(`mcp_server_ref=${MCP_REF}\ndashboard_ref=${DASH_REF}\n`);
    const expected = FIXTURE
      .replace(MCP_IMAGE_LINE, `    image: ${MCP_REF}`)
      .replace(DASH_IMAGE_LINE, `    image: ${DASH_REF}`);
    expect(r.written).toBe(expected);
    // The commented image line is left alone.
    expect(r.written).toContain("# image: ghcr.io/bulletproofsoftwareai/bulletproof-memory-mcp-server:0.0.1");
  });

  it("renders the repo's own docker-compose.yml, changing only its two image lines", async () => {
    const compose = join(REPO, "docker-compose.yml");
    const r = await render({ input: compose });
    expect(r.code, r.stderr).toBe(0);
    const before = readFileSync(compose, "utf8").split("\n");
    const after = r.written!.split("\n");
    expect(after.length).toBe(before.length);
    const changed = after.map((l, i) => (l === before[i] ? null : l)).filter((l) => l !== null);
    // The mcp-server image line sits in the x-mcp-server-image block (shared with
    // memory-journal), so it is indented two spaces.
    expect(changed).toEqual([`  image: ${MCP_REF}`, `    image: ${DASH_REF}`]);
  });

  it("fails, writing nothing, when the mcp-server image line is missing", async () => {
    const r = await render({ compose: FIXTURE.replace(MCP_IMAGE_LINE + "\n", "") });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/exactly one .*bulletproof-memory-mcp-server.* found 0/);
    expect(r.written).toBeNull();
  });

  it("fails, writing nothing, when the dashboard image line is missing", async () => {
    const r = await render({ compose: FIXTURE.replace(DASH_IMAGE_LINE + "\n", "") });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/exactly one .*bulletproof-memory-dashboard.* found 0/);
    expect(r.written).toBeNull();
  });

  it("fails, writing nothing, when an image line appears twice", async () => {
    const r = await render({ compose: FIXTURE + "  mcp-server-copy:\n" + MCP_IMAGE_LINE + "\n" });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/exactly one .*bulletproof-memory-mcp-server.* found 2/);
    expect(r.written).toBeNull();
  });

  it("fails when a second, differently written image line names the image", async () => {
    const r = await render({ compose: FIXTURE + "  other:\n    image: \"ghcr.io/bulletproofsoftwareai/bulletproof-memory-dashboard:1.0.0\"\n" });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/bulletproof-memory-dashboard on 2 uncommented image lines/);
    expect(r.written).toBeNull();
  });

  it.each([
    ["a short digest", `ghcr.io/bulletproofsoftwareai/bulletproof-memory-mcp-server@sha256:${"a".repeat(63)}\n`],
    ["an upper-case digest", `ghcr.io/bulletproofsoftwareai/bulletproof-memory-mcp-server@sha256:${"A".repeat(64)}\n`],
    ["another algorithm", `ghcr.io/bulletproofsoftwareai/bulletproof-memory-mcp-server@sha512:${"a".repeat(64)}\n`],
    ["the other image's record", `ghcr.io/bulletproofsoftwareai/bulletproof-memory-dashboard@${MCP_DIGEST}\n`],
    ["another owner", `ghcr.io/someone-else/bulletproof-memory-mcp-server@${MCP_DIGEST}\n`],
    ["a dry-run record", "ghcr.io/bulletproofsoftwareai/bulletproof-memory-mcp-server (dry run, not pushed)\n"],
    ["two lines", `ghcr.io/bulletproofsoftwareai/bulletproof-memory-mcp-server@${MCP_DIGEST}\nextra\n`],
    ["an empty file", ""],
  ])("fails, writing nothing, on a malformed digest record: %s", async (_label, mcpRecord) => {
    const r = await render({ mcpRecord });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/digest file .* is malformed/);
    expect(r.written).toBeNull();
  });

  it.each([["v3.0.2"], ["3.0"], ["3.0.2 "], ["latest"]])("refuses the version %j", async (version) => {
    const r = await render({ version });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/version .* is not X\.Y\.Z/);
    expect(r.written).toBeNull();
  });
});
