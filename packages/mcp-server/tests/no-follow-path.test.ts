// The shared no-symbolic-link walk (src/no-follow-path.ts), used by the *_FILE reader
// (finding 1) and the PROOF_STATE_DIR keys (finding 2). Node has no openat(2), so after
// the open the path is checked again: these tests swap a checked directory for a link at
// the moment the file is opened (node:fs mocked) and prove the check refuses both a swap
// left in place and a swap undone straight after the open. The residual window (a writer
// swapping again between the check's own lstat calls) is described in the module header.

import { describe, it, expect, afterAll, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { constants as fsc } from "node:fs";

const top = realpathSync(mkdtempSync(join(tmpdir(), "bpm-nofollow-")));
afterAll(() => rmSync(top, { recursive: true, force: true }));
afterEach(() => {
  vi.doUnmock("node:fs");
  vi.resetModules();
});
let n = 0;

function layout() {
  const root = join(top, `r${++n}`);
  mkdirSync(join(root, "a"), { recursive: true, mode: 0o700 });
  mkdirSync(join(root, "evil"), { mode: 0o700 });
  writeFileSync(join(root, "a", "secret"), "good\n", { mode: 0o600 });
  writeFileSync(join(root, "evil", "secret"), "attacker\n", { mode: 0o600 });
  return root;
}

async function withSwap(root: string, restoreAfterOpen: boolean) {
  const target = join(root, "a", "secret");
  vi.resetModules();
  vi.doMock("node:fs", async (importOriginal) => {
    const real = await importOriginal<typeof import("node:fs")>();
    const openSync = (p: string, ...rest: unknown[]) => {
      if (String(p) !== target) return (real.openSync as (...a: unknown[]) => number)(p, ...rest);
      real.renameSync(join(root, "a"), join(root, "a.orig"));
      real.symlinkSync(join(root, "evil"), join(root, "a"));
      const fd = (real.openSync as (...a: unknown[]) => number)(p, ...rest);
      if (restoreAfterOpen) {
        real.unlinkSync(join(root, "a"));
        real.renameSync(join(root, "a.orig"), join(root, "a"));
      }
      return fd;
    };
    const wrapped = { ...real, openSync };
    return { ...wrapped, default: wrapped };
  });
  const m = await import("../src/no-follow-path.js");
  return { m, target };
}

describe("openNoFollowChecked: a directory swapped while the file is opened", () => {
  it("swapped for a link and left in place: refused, naming the directory (ESYMLINKPATH)", async () => {
    const root = layout();
    const { m, target } = await withSwap(root, false);
    let err: unknown;
    try {
      m.openNoFollowChecked(target, fsc.O_RDONLY);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(m.UnsafePathError);
    expect((err as InstanceType<typeof m.UnsafePathError>).code).toBe("ESYMLINKPATH");
    expect((err as InstanceType<typeof m.UnsafePathError>).component).toBe(join(root, "a"));
  });

  it("swapped and swapped back around the open: refused (EPATHCHANGED), the attacker's file not returned", async () => {
    const root = layout();
    const { m, target } = await withSwap(root, true);
    let err: unknown;
    try {
      m.openNoFollowChecked(target, fsc.O_RDONLY);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(m.UnsafePathError);
    expect((err as InstanceType<typeof m.UnsafePathError>).code).toBe("EPATHCHANGED");
  });

  it("control: nothing swapped, the file is opened and read", async () => {
    const root = layout();
    const m = await import("../src/no-follow-path.js");
    const o = m.openNoFollowChecked(join(root, "a", "secret"), fsc.O_RDONLY);
    try {
      expect(readFileSync(o.fd, "utf8")).toBe("good\n");
      o.verify();
    } finally {
      (await import("node:fs")).closeSync(o.fd);
    }
  });

  it("verify() after the open notices a later swap of a directory", async () => {
    const root = layout();
    const m = await import("../src/no-follow-path.js");
    const o = m.openNoFollowChecked(join(root, "a", "secret"), fsc.O_RDONLY);
    try {
      renameSync(join(root, "a"), join(root, "a.orig"));
      symlinkSync(join(root, "evil"), join(root, "a"));
      expect(() => o.verify()).toThrow(m.UnsafePathError);
      unlinkSync(join(root, "a"));
      renameSync(join(root, "a.orig"), join(root, "a"));
      o.verify(); // restored: the same file through the same directories again
    } finally {
      (await import("node:fs")).closeSync(o.fd);
    }
  });
});

describe("the anchor", () => {
  it("components of `under` are trusted as written; only those below it are walked", async () => {
    const root = layout();
    symlinkSync(root, join(top, `alias${n}`));
    const m = await import("../src/no-follow-path.js");
    const viaAlias = join(top, `alias${n}`, "a", "secret");
    expect(() => m.openNoFollow(viaAlias, fsc.O_RDONLY)).toThrow(/is a symbolic link/);
    const fd = m.openNoFollow(viaAlias, fsc.O_RDONLY, { under: join(top, `alias${n}`) });
    (await import("node:fs")).closeSync(fd);
  });
  it("a path not below `under` is refused (EOUTSIDE), lexically and before any open", async () => {
    const root = layout();
    const m = await import("../src/no-follow-path.js");
    expect(() => m.openNoFollow(join(root, "evil", "secret"), fsc.O_RDONLY, { under: join(root, "a") })).toThrow(
      expect.objectContaining({ code: "EOUTSIDE" }),
    );
    expect(() => m.openNoFollow(join(root, "ab"), fsc.O_RDONLY, { under: join(root, "a") })).toThrow(
      expect.objectContaining({ code: "EOUTSIDE" }),
    );
  });
});
