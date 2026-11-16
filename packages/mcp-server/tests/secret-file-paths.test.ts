// Final-review finding 1: O_NOFOLLOW protects only the last component of a path, so a
// *_FILE path through a symbolically linked DIRECTORY was followed. Every component must
// be refused when it is a symbolic link, and the refusal names that component (its path,
// never the file's content). The cases are shared with the dashboard
// (packages/dashboard/tests/test_secret_file_paths.py) through
// tests/fixtures/secret-file-paths.json, so the two readers cannot drift.

import { describe, it, expect, afterAll, afterEach } from "vitest";
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { SERVER_FILE_SETTINGS, SecretConfigError, resolveFileSettings } from "../src/secret-env.js";

interface PathCase {
  name: string;
  make: string[][];
  path: string;
  cwd?: string;
  expect: "accept" | "symlink" | "dotdot" | "errno" | "notfile";
  component?: string;
  errno?: string;
  skip_if_root?: boolean;
}

const here = dirname(fileURLToPath(import.meta.url));
const { cases } = JSON.parse(readFileSync(join(here, "fixtures", "secret-file-paths.json"), "utf8")) as { cases: PathCase[] };
const VALUE = "3f9a1c0e8b7d6a5f4e3d2c1b0a998877";
// The test root's own path must hold no symbolic link (macOS: tmpdir() is under /var, a
// link to /private/var), or every case would be refused at the root.
const top = realpathSync(mkdtempSync(join(tmpdir(), "bpm-paths-")));
const restore: string[] = [];
const startCwd = process.cwd();
afterEach(() => {
  process.chdir(startCwd);
  for (const p of restore.splice(0)) chmodSync(p, 0o700);
});
afterAll(() => rmSync(top, { recursive: true, force: true }));

let n = 0;
function build(c: PathCase): string {
  const root = join(top, `c${++n}`);
  mkdirSync(root, { mode: 0o700 });
  for (const [op, p, arg] of c.make) {
    const at = join(root, p);
    if (op === "dir") mkdirSync(at, { mode: 0o700 });
    else if (op === "file") writeFileSync(at, `${VALUE}\n`, { mode: 0o600 });
    else if (op === "link") symlinkSync(arg, at);
    else if (op === "chmod") { chmodSync(at, Number.parseInt(arg, 8)); restore.push(at); }
    else throw new Error(`unknown make step ${op}`);
  }
  return root;
}

function read(c: PathCase, root: string): { value?: string; err?: unknown } {
  // As written: join() would normalise '..' and '//' away.
  let path = `${root}/${c.path}`;
  if (c.cwd !== undefined) {
    process.chdir(join(root, c.cwd));
    path = c.path;
  }
  try {
    return { value: resolveFileSettings({ QDRANT_API_KEY_FILE: path }, SERVER_FILE_SETTINGS).get("QDRANT_API_KEY") };
  } catch (err) {
    return { err };
  }
}

const isRoot = process.getuid?.() === 0;

describe("secret file paths (shared fixture)", () => {
  for (const c of cases) {
    it.skipIf(c.skip_if_root === true && isRoot)(c.name, () => {
      const root = build(c);
      const got = read(c, root);
      if (c.expect === "accept") {
        expect(got.err).toBeUndefined();
        expect(got.value).toBe(VALUE);
        return;
      }
      expect(got.err).toBeInstanceOf(SecretConfigError);
      const msg = (got.err as Error).message;
      expect(msg).toContain("QDRANT_API_KEY_FILE");
      expect(msg).not.toContain(VALUE);
      if (c.expect === "symlink") {
        expect(msg).toContain(`${join(root, c.component!)} is a symbolic link`);
      } else if (c.expect === "dotdot") {
        expect(msg).toContain("'..'");
      } else if (c.expect === "errno") {
        expect(msg).toContain(`cannot be opened (${c.errno})`);
      } else {
        expect(msg).toContain("not a regular file");
      }
    });
  }
});

// The consequence the documentation states: on macOS /tmp, /var and /etc are symbolic
// links to /private/..., so a path through them is refused, naming that link, and the
// real path is read.
const platformLink = ["/tmp", "/var", "/etc"].find((p) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
});
describe.runIf(platformLink === "/tmp")("a platform symbolic link at the top of the path (macOS /tmp)", () => {
  it("/tmp/... is refused naming /tmp; the same file through /private/tmp is read", () => {
    const real = mkdtempSync(join(realpathSync("/tmp"), "bpm-platform-"));
    try {
      const name = real.slice(real.lastIndexOf("/") + 1);
      writeFileSync(join(real, "secret"), `${VALUE}\n`, { mode: 0o600 });
      expect(() => resolveFileSettings({ QDRANT_API_KEY_FILE: `/tmp/${name}/secret` }, SERVER_FILE_SETTINGS)).toThrow(
        "QDRANT_API_KEY_FILE: /tmp is a symbolic link",
      );
      expect(resolveFileSettings({ QDRANT_API_KEY_FILE: join(real, "secret") }, SERVER_FILE_SETTINGS).get("QDRANT_API_KEY")).toBe(VALUE);
    } finally {
      rmSync(real, { recursive: true, force: true });
    }
  });
});
