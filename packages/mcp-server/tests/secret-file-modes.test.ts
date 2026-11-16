// Review finding 3: a secret file is opened once with O_NOFOLLOW (a symbolic link is
// refused) and its mode is checked on the opened descriptor. Refused: any permission
// for others (mode & 0o007) and any group or others write (mode & 0o022). Group read is
// allowed (0440 in a 0750 directory, shared through a group). Same rule and fixture as
// the dashboard (packages/dashboard/tests/test_secret_file_modes.py).

import { describe, it, expect, afterAll } from "vitest";
import { realpathSync, mkdtempSync, writeFileSync, rmSync, chmodSync, symlinkSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { SERVER_FILE_SETTINGS, SecretConfigError, resolveFileSettings } from "../src/secret-env.js";

const here = dirname(fileURLToPath(import.meta.url));
const modes = JSON.parse(readFileSync(join(here, "fixtures", "secret-file-modes.json"), "utf8")) as {
  accepted: string[];
  rejected: string[];
};
const dir = realpathSync(mkdtempSync(join(tmpdir(), "bpm-modes-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const VALUE = "3f9a1c0e8b7d6a5f4e3d2c1b0a998877";

function fileWithMode(mode: string): string {
  const p = join(dir, `secret-${mode}`);
  writeFileSync(p, `${VALUE}\n`);
  chmodSync(p, Number.parseInt(mode, 8));
  return p;
}

describe("secret file modes (shared fixture)", () => {
  it.each(modes.accepted)("mode %s is accepted", (mode) => {
    const got = resolveFileSettings({ QDRANT_API_KEY_FILE: fileWithMode(mode) }, SERVER_FILE_SETTINGS);
    expect(got.get("QDRANT_API_KEY")).toBe(VALUE);
  });

  it.each(modes.rejected)("mode %s is refused, naming the variable and the mode", (mode) => {
    let err: unknown;
    try {
      resolveFileSettings({ QDRANT_API_KEY_FILE: fileWithMode(mode) }, SERVER_FILE_SETTINGS);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SecretConfigError);
    expect((err as Error).message).toContain("QDRANT_API_KEY_FILE");
    expect((err as Error).message).toContain(mode);
    expect((err as Error).message).not.toContain(VALUE);
  });
});

describe("symbolic links are refused", () => {
  it("a link to a valid 0600 file is refused (O_NOFOLLOW)", () => {
    const target = fileWithMode("0600");
    const link = join(dir, "link-to-secret");
    symlinkSync(target, link);
    expect(() => resolveFileSettings({ GOVERNANCE_API_KEY_FILE: link }, SERVER_FILE_SETTINGS)).toThrow(/GOVERNANCE_API_KEY_FILE.*symbolic link/);
  });
  it("control: the target itself is read", () => {
    const target = fileWithMode("0640");
    expect(resolveFileSettings({ GOVERNANCE_API_KEY_FILE: target }, SERVER_FILE_SETTINGS).get("GOVERNANCE_API_KEY")).toBe(VALUE);
  });
});
