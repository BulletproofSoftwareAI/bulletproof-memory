// workflows/import-workflows.sh removes what prepare-import.mjs wrote, and nothing else.
//
// prepare-import.mjs writes the import files to a new private temp directory and prints
// the directory and each file's name. After a successful import the script removes those
// files, each by name, and then the directory with rmdir, which fails unless it is empty.
// After a failed import it removes nothing and prints where the files are.
//
// A fake `docker` (a script named by DOCKER) records every call and runs the container's
// side on this machine: `node` runs the real prepare-import.mjs on the repo's exports (its
// temp dir is under TMPDIR, a directory of the test's own), `rm` and `rmdir` are the real
// commands, and `n8n import:workflow` succeeds, fails, or leaves a stray file behind as the
// case says.
import { describe, it, expect, afterEach } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const run = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKFLOWS = join(__dirname, "..", "..", "..", "workflows");
const SCRIPT = join(WORKFLOWS, "import-workflows.sh");
const PREPARE = join(WORKFLOWS, "prepare-import.mjs");
const EXPORTS = readdirSync(WORKFLOWS).filter((f) => f.endsWith(".json") && !f.startsWith("_")).sort();
const temps: string[] = [];

afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Importer = "succeeds" | "fails" | "leaves a stray file";

async function importWith(importer: Importer) {
  const dir = mkdtempSync(join(tmpdir(), "bpm-cleanup-"));
  temps.push(dir);
  const log = join(dir, "calls.log");
  const seen = join(dir, "input.txt");
  const docker = join(dir, "docker");
  writeFileSync(docker, [
    "#!/usr/bin/env bash",
    `printf '%s\\n' "$*" >> "${log}"`,
    'if [ "$1" = compose ]; then [ "$4" = n8n ] && echo n8n-id || echo pg-id; exit 0; fi',
    "shift 2",
    'case "$1" in',
    `  node) exec node "${PREPARE}" "${WORKFLOWS}" ;;`,
    "  n8n)",
    '    if [ "$2" = "import:workflow" ]; then',
    '      for a in "$@"; do case "$a" in --input=*) input="${a#--input=}" ;; esac; done',
    `      printf '%s' "$input" > "${seen}"`,
    `      case "${importer}" in`,
    '        fails) echo "import failed" >&2; exit 1 ;;',
    '        "leaves a stray file") echo note > "$input/operator-notes.txt" ;;',
    "      esac",
    "    fi",
    "    exit 0 ;;",
    '  rm|rmdir) exec "$@" ;;',
    "  psql) echo project-1 ;;",
    '  sh) case "$*" in *"list:workflow"*) echo "count 33" ;; esac ;;',
    "esac",
    "exit 0",
    "",
  ].join("\n"));
  chmodSync(docker, 0o755);
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, TMPDIR: dir, DOCKER: docker };
  let code = 0;
  let out = "";
  try {
    const r = await run("bash", [SCRIPT], { cwd: dir, env });
    out = r.stdout + r.stderr;
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    code = typeof err.code === "number" ? err.code : 1;
    out = (err.stdout ?? "") + (err.stderr ?? "");
  }
  const calls = readFileSync(log, "utf8").split("\n").filter((l) => l !== "");
  const input = existsSync(seen) ? readFileSync(seen, "utf8") : "";
  return { code, out, calls, input, dir };
}

const removals = (calls: string[]) => calls.filter((c) => /^exec n8n-id (rm|rmdir) /.test(c));

describe("workflows/import-workflows.sh cleans up only what it wrote", () => {
  it("a successful import removes each prepared file by name and then the empty folder", async () => {
    const r = await importWith("succeeds");
    expect(r.code).toBe(0);
    expect(r.input.startsWith(join(r.dir, "bpm-workflows-import-"))).toBe(true);
    expect(existsSync(r.input)).toBe(false);
    const [rm, rmdir, ...more] = removals(r.calls);
    expect(more).toEqual([]);
    expect(rm).toBe(`exec n8n-id rm -- ${EXPORTS.map((f) => join(r.input, f)).join(" ")}`);
    expect(rmdir).toBe(`exec n8n-id rmdir -- ${r.input}`);
    expect(r.out).toContain(`Removed the prepared files and ${r.input}`);
  });

  it("a file the script did not write makes rmdir fail loudly, and that file is not removed", async () => {
    const r = await importWith("leaves a stray file");
    expect(r.code).toBe(1);
    expect(r.out).toContain(`ERROR: ${r.input} (container n8n-id) holds files this script did not write`);
    expect(readdirSync(r.input)).toEqual(["operator-notes.txt"]);
    expect(readFileSync(join(r.input, "operator-notes.txt"), "utf8")).toBe("note\n");
  });

  it("a failed import removes nothing and names the folder", async () => {
    const r = await importWith("fails");
    expect(r.code).toBe(1);
    expect(removals(r.calls)).toEqual([]);
    expect(readdirSync(r.input).sort()).toEqual(EXPORTS);
    expect(r.out).toContain(`the prepared files are kept for inspection in ${r.input}`);
  });

  it("no removal uses a flag, a glob or recursion", async () => {
    const r = await importWith("succeeds");
    for (const c of removals(r.calls)) {
      expect(c).toMatch(/^exec n8n-id (rm|rmdir) -- \//);
      expect(c).not.toMatch(/ -[a-zA-Z]|\*/);
    }
  });
});
