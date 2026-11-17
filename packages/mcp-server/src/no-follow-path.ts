// Opening a file through a path with no symbolic link in it.
//
// Used by src/secret-env.ts (every *_FILE: no component of the path may be a symbolic
// link) and src/guardrail-proofs.ts (PROOF_STATE_DIR keys: no component at or below
// <PROOF_STATE_DIR>/keys may be one). The dashboard's reader
// (packages/dashboard/app/secret_files.py) applies the same rule with openat(2).
//
// How a path is walked:
//   1. It is made absolute against process.cwd() (getcwd(3): already a physical path)
//      but NOT resolved or normalised: empty and "." components are dropped, and a ".."
//      component is refused, because what it names depends on the links before it.
//   2. `under` (default "/") is the anchor: its own components are trusted as written
//      (the operator chose that directory) and the path must lie lexically below it.
//      Every directory below the anchor, in order, is opened with
//      O_RDONLY | O_DIRECTORY | O_NOFOLLOW and its (dev, ino) taken from the descriptor;
//      a component that is a symbolic link is refused, by its path.
//   3. The file is opened with O_NOFOLLOW, so the last component cannot be a link.
//   4. After the open, the path must still lead to the opened file (lstat(path) has the
//      descriptor's dev and ino), and every directory of step 2, lstat'ed again, must
//      still be the directory recorded there.
//
// Residual race. Node has no openat(2), so steps 2 and 3 resolve the path again from the
// root; they cannot hold the directories they checked. A process that may write in one of
// those directories can swap a checked directory for a symbolic link just before step 3
// and swap it back just after. Step 4 catches a swap still in place, and a swap undone
// before step 4, because the path then leads to a different file than the one opened.
// It cannot catch a writer that swaps again between the lstat calls of step 4. Only a
// process with write permission on a directory in the path can attempt this, and that
// process can already put a file of its own at the path with rename(2). The race adds
// only one thing: pointing the read at a file that process could not read itself. The
// dashboard's Python reader walks one descriptor at a time with openat(2) and has no
// such window.

import { closeSync, constants as fsc, fstatSync, lstatSync, mkdirSync, openSync, type BigIntStats } from "node:fs";
import { isAbsolute } from "node:path";

export type UnsafePathCode =
  /** A component is a symbolic link; `component` is its path. */
  | "ESYMLINKPATH"
  /** The path has a ".." component. */
  | "EDOTDOT"
  /** The path is not below the anchor directory. */
  | "EOUTSIDE"
  /** A component changed while the path was being opened; `component` is its path. */
  | "EPATHCHANGED"
  /** This platform has no integer O_NOFOLLOW or O_DIRECTORY. */
  | "ENOFLAGS";

/** A path refused by this module. `component` is a path (never file content). */
export class UnsafePathError extends Error {
  constructor(readonly code: UnsafePathCode, message: string, readonly component?: string) {
    super(message);
    this.name = "UnsafePathError";
  }
}

const errnoOf = (err: unknown) => (err as NodeJS.ErrnoException | undefined)?.code;

/** `path` made absolute against the working directory, not resolved or normalised. */
export function absolutePath(path: string): string {
  return isAbsolute(path) ? path : `${process.cwd()}/${path}`;
}

/** The components of an absolute path; "" and "." dropped, ".." refused. */
export function pathComponents(abs: string): string[] {
  const parts = abs.split("/").filter((c) => c !== "" && c !== ".");
  if (parts.includes("..")) throw new UnsafePathError("EDOTDOT", "the path has a '..' component");
  return parts;
}

const prefix = (parts: string[], n: number) => `/${parts.slice(0, n).join("/")}`;

function flags(): { nofollow: number; directory: number } {
  for (const name of ["O_NOFOLLOW", "O_DIRECTORY"] as const) {
    if (!Number.isInteger(fsc[name])) throw new UnsafePathError("ENOFLAGS", `this platform has no ${name}`);
  }
  return { nofollow: fsc.O_NOFOLLOW, directory: fsc.O_DIRECTORY };
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

const symlinkAt = (path: string) => new UnsafePathError("ESYMLINKPATH", `${path} is a symbolic link`, path);
const changedAt = (path: string) => new UnsafePathError("EPATHCHANGED", `${path} changed while it was being opened`, path);

interface Held { path: string; dev: bigint; ino: bigint }

/** Open one directory with O_NOFOLLOW | O_DIRECTORY and record its identity from the descriptor. */
function holdDirectory(path: string): Held {
  const f = flags();
  let fd: number;
  try {
    fd = openSync(path, fsc.O_RDONLY | f.directory | f.nofollow);
  } catch (err) {
    // ELOOP (Linux, macOS), EMLINK (FreeBSD) or ENOTDIR (O_DIRECTORY checked first): a link
    // is named as one; anything else keeps its errno.
    if (isLink(path)) throw symlinkAt(path);
    throw err;
  }
  try {
    const st = fstatSync(fd, { bigint: true });
    return { path, dev: st.dev, ino: st.ino };
  } finally {
    closeSync(fd);
  }
}

function sameDirectory(h: Held): void {
  let st: BigIntStats;
  try {
    st = lstatSync(h.path, { bigint: true });
  } catch {
    throw changedAt(h.path);
  }
  if (st.isSymbolicLink()) throw symlinkAt(h.path);
  if (!st.isDirectory() || st.dev !== h.dev || st.ino !== h.ino) throw changedAt(h.path);
}

/** Components of `path` and the index of the first one below the anchor `under`. */
function anchored(path: string, under: string, allowEqual: boolean): { abs: string; parts: string[]; first: number } {
  const abs = absolutePath(path);
  const parts = pathComponents(abs);
  const top = pathComponents(absolutePath(under));
  const inside = top.every((c, i) => parts[i] === c) && (parts.length > top.length || (allowEqual && parts.length === top.length));
  if (!inside) throw new UnsafePathError("EOUTSIDE", "the path is not below its directory");
  return { abs, parts, first: top.length };
}

export interface NoFollowOptions {
  /** The anchor directory: trusted as written; everything below it is walked. Default "/". */
  under?: string;
  /** Creation mode, with O_CREAT. */
  mode?: number;
}

export interface OpenedNoFollow {
  fd: number;
  /** The path, absolute, as it was opened. */
  path: string;
  /** Throw UnsafePathError unless the path still leads to this descriptor through the directories checked at open. */
  verify(): void;
}

/**
 * Open `path` with `flags | O_NOFOLLOW`, refusing a symbolic link in any component below
 * `under` (see the header for the walk and its residual race). The caller closes `fd`.
 * Throws UnsafePathError, or the errno error of a failed open (ENOENT, EACCES, ENOTDIR...).
 */
export function openNoFollowChecked(path: string, openFlags: number, opts: NoFollowOptions = {}): OpenedNoFollow {
  const f = flags();
  const { abs, parts, first } = anchored(path, opts.under ?? "/", false);
  if (parts.length === 0) throw new UnsafePathError("EOUTSIDE", "the path names the root directory");
  const held: Held[] = [];
  for (let n = first + 1; n < parts.length; n++) held.push(holdDirectory(prefix(parts, n)));
  const shown = prefix(parts, parts.length);
  let fd: number;
  try {
    fd = opts.mode === undefined ? openSync(abs, openFlags | f.nofollow) : openSync(abs, openFlags | f.nofollow, opts.mode);
  } catch (err) {
    const code = errnoOf(err);
    if (code === "ELOOP" || code === "EMLINK" || (code === "ENOTDIR" && isLink(abs))) throw symlinkAt(shown);
    throw err;
  }
  const verify = () => {
    const st = fstatSync(fd, { bigint: true });
    let now: BigIntStats;
    try {
      now = lstatSync(abs, { bigint: true });
    } catch {
      throw changedAt(shown);
    }
    if (now.isSymbolicLink()) throw symlinkAt(shown);
    if (now.dev !== st.dev || now.ino !== st.ino) throw changedAt(shown);
    for (const h of held) sameDirectory(h);
  };
  try {
    verify();
  } catch (err) {
    closeSync(fd);
    throw err;
  }
  return { fd, path: abs, verify };
}

/** openNoFollowChecked, returning the descriptor only. */
export function openNoFollow(path: string, openFlags: number, opts: NoFollowOptions = {}): number {
  return openNoFollowChecked(path, openFlags, opts).fd;
}

/**
 * `mkdir -p` below `under` that follows no symbolic link: each missing directory below the
 * anchor is created with `mode`, and each one, created or found, must be a real directory.
 * The anchor itself must exist.
 */
export function mkdirsNoFollow(dir: string, under: string, mode: number): void {
  const { parts, first } = anchored(dir, under, true);
  for (let n = first + 1; n <= parts.length; n++) {
    const p = prefix(parts, n);
    try {
      mkdirSync(p, { mode });
    } catch (err) {
      if (errnoOf(err) !== "EEXIST") throw err; // EEXIST: a directory, or a link refused just below
    }
    holdDirectory(p);
  }
}
