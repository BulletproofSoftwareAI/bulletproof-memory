// Re-review finding 3: where fs.constants.O_NOFOLLOW (or O_NONBLOCK, or O_DIRECTORY, which
// final-review finding 1 opens every directory of the path with) is not an integer,
// `flags | undefined` silently becomes `flags | 0` and a symbolic link would be followed.
// The reader must fail closed instead: every *_FILE is refused with an error naming the
// variable and the missing constant. Tested by loading src/secret-env.ts with node:fs
// mocked so the constant is absent.

import { describe, it, expect, afterEach, afterAll, vi } from "vitest";
import { realpathSync, mkdtempSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "bpm-flags-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  vi.doUnmock("node:fs");
  vi.resetModules();
});

const target = join(dir, "real");
writeFileSync(target, "3f9a1c0e8b7d6a5f4e3d2c1b0a998877\n", { mode: 0o600 });
const link = join(dir, "link");
symlinkSync(target, link);

async function loadWithout(constant: "O_NOFOLLOW" | "O_NONBLOCK" | "O_DIRECTORY") {
  vi.resetModules();
  vi.doMock("node:fs", async (importOriginal) => {
    const real = await importOriginal<typeof import("node:fs")>();
    const constants = { ...real.constants, [constant]: undefined };
    return { ...real, default: { ...real, constants }, constants };
  });
  return import("../src/secret-env.js");
}

describe.each(["O_NOFOLLOW", "O_NONBLOCK", "O_DIRECTORY"] as const)("fs.constants.%s missing", (constant) => {
  it("a symbolic link is not followed: every *_FILE is refused, naming the variable and the constant", async () => {
    const m = await loadWithout(constant);
    expect(() => m.resolveFileSettings({ QDRANT_API_KEY_FILE: link }, m.SERVER_FILE_SETTINGS)).toThrow(
      new RegExp(`QDRANT_API_KEY_FILE.*${constant}`),
    );
  });
  it("a regular file is refused too (fail closed, not best effort)", async () => {
    const m = await loadWithout(constant);
    expect(() => m.resolveFileSettings({ QDRANT_API_KEY_FILE: target }, m.SERVER_FILE_SETTINGS)).toThrow(m.SecretConfigError);
  });
  it("without any *_FILE nothing is read, so nothing changes", async () => {
    const m = await loadWithout(constant);
    expect(m.resolveFileSettings({ QDRANT_API_KEY: "x" }, m.SERVER_FILE_SETTINGS).size).toBe(0);
  });
});
