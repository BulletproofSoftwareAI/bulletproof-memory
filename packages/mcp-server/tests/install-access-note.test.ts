import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// install.sh says what the assistant's stdio session may do (init/stack-lib.sh access_note), and
// writes nothing into an existing settings file. Runs the real function on a made-up checkout folder.
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const temps: string[] = [];
afterEach(() => { for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true }); });

function note(settings: string): string {
  const dir = mkdtempSync(join(tmpdir(), "bpm-access-note-"));
  temps.push(dir);
  const file = join(dir, ".env");
  writeFileSync(file, settings);
  const out = execFileSync("bash", ["-euc", '. "$1"; access_note', "bash", join(root, "init", "stack-lib.sh")], { env: { PATH: process.env.PATH, ROOT: dir }, encoding: "utf8" });
  expect(readFileSync(file, "utf8")).toBe(settings);
  return out.trim();
}

describe("what install.sh says about the assistant's session", () => {
  it.each([
    ["BPM_ACCESS_DEFAULT=agent\n", /^read and write \(BPM_ACCESS_DEFAULT=agent\)/],
    ["BPM_ACCESS_DEFAULT=admin # mine\n", /^every grant/],
    ["BPM_ACCESS_DEFAULT=\n", /^read and write, the default since 4\.0\.0/],
    ["OTHER=1\n", /^read and write, the default since 4\.0\.0/],
    ["BPM_ACCESS_DEFAULT=everyone\n", /^nothing/],
    ["BPM_ACCESS_DEFAULT=admin\nBPM_ACCESS_POLICY_FILE=./team/access-policy.json\n", /^as the access policy file says/],
  ])("%j", (settings, says) => {
    expect(note(settings)).toMatch(says);
  });

  it("is printed at the end of the install, and a new install sets agent", () => {
    expect(readFileSync(join(root, "install.sh"), "utf8")).toContain("The assistant's session may do: $(access_note).");
    expect(readFileSync(join(root, ".env.example"), "utf8")).toMatch(/^BPM_ACCESS_DEFAULT=agent$/m);
  });
});
