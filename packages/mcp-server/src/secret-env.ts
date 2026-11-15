// Credentials read from files (`<NAME>_FILE`) instead of the environment.
//
// A process manager that keeps secrets out of the environment (and so out of
// `docker inspect`, /proc/<pid>/environ and every child process) points
// `<NAME>_FILE` at a file holding the value. The rules, shared with the dashboard
// (packages/dashboard/app/secret_files.py):
//
//   * `<NAME>_FILE` set and non-empty: the value is the file's content with
//     trailing CR/LF removed. An empty `<NAME>_FILE` is the same as unset.
//   * `<NAME>` non-empty AND `<NAME>_FILE` non-empty: an error. An empty `<NAME>`
//     next to `<NAME>_FILE` is not (compose's `${X:-}` passes X as "").
//   * A file that is missing, unreadable, not a regular file or larger than
//     64 KiB: an error.
//   * Every error names the variable and never the value (nor the file's path).
//   * A value read from a file is kept in this module only; it is NOT written
//     into process.env, so child processes never inherit it.
//
// Without any `*_FILE` variable nothing changes: configValue() returns
// process.env[name], read live, exactly as the call sites did before.
//
// Files are read once, on first use (index.ts forces that first use when it
// loads, before any configuration constant is computed).

import { closeSync, constants as fsc, fstatSync, openSync, readSync } from "node:fs";

export interface FileSetting {
  /** The environment variable the value replaces. `<name>_FILE` names the file. */
  name: string;
  /** True for a credential (password, key, token). False for a connection part such as a user name. */
  secret: boolean;
}

/** Every credential (and connection part) the MCP / governance server reads. */
export const SERVER_FILE_SETTINGS: readonly FileSetting[] = Object.freeze([
  { name: "QDRANT_API_KEY", secret: true },
  { name: "GOVERNANCE_API_KEY", secret: true },
  { name: "CLAUDE_MEMORY_PG_PASSWORD", secret: true },
  { name: "A2A_GATEWAY_API_KEY", secret: true },
  { name: "CLAUDE_MEMORY_PG_USER", secret: false },
  { name: "CLAUDE_MEMORY_PG_DB", secret: false },
]);

/** Largest secret file accepted. A credential is tens of bytes; this bounds a mistaken path such as /dev/zero. */
export const MAX_SECRET_FILE_BYTES = 64 * 1024;

/** A configuration error. The message names variables only, never a value. */
export class SecretConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretConfigError";
  }
}

type Env = Record<string, string | undefined>;

function readSecretFile(variable: string, path: string): string {
  let fd: number;
  try {
    // O_NONBLOCK: opening a FIFO must not hang startup waiting for a writer.
    fd = openSync(path, fsc.O_RDONLY | fsc.O_NONBLOCK);
  } catch (err) {
    throw new SecretConfigError(`${variable}: the file cannot be opened (${errCode(err)})`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new SecretConfigError(`${variable}: not a regular file`);
    if (st.size > MAX_SECRET_FILE_BYTES) {
      throw new SecretConfigError(`${variable}: the file is larger than ${MAX_SECRET_FILE_BYTES} bytes`);
    }
    // Read at most MAX+1 bytes whatever fstat said, so a file growing under us is still bounded.
    const buf = Buffer.alloc(MAX_SECRET_FILE_BYTES + 1);
    let total = 0;
    for (;;) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_SECRET_FILE_BYTES) {
        throw new SecretConfigError(`${variable}: the file is larger than ${MAX_SECRET_FILE_BYTES} bytes`);
      }
    }
    return buf.subarray(0, total).toString("utf8").replace(/[\r\n]+$/, "");
  } catch (err) {
    if (err instanceof SecretConfigError) throw err;
    throw new SecretConfigError(`${variable}: the file cannot be read (${errCode(err)})`);
  } finally {
    closeSync(fd);
  }
}

function errCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : "error";
}

/**
 * Resolve every `<NAME>_FILE` in `env` for the given settings. Pure apart from the
 * file reads; throws SecretConfigError. Returns only the names that came from a file.
 */
export function resolveFileSettings(env: Env, settings: readonly FileSetting[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const { name } of settings) {
    const fileVar = `${name}_FILE`;
    const path = env[fileVar];
    if (path === undefined || path === "") continue;
    const direct = env[name];
    if (direct !== undefined && direct !== "") {
      throw new SecretConfigError(`${name} and ${fileVar} are both set; set only one`);
    }
    out.set(name, readSecretFile(fileVar, path));
  }
  return out;
}

let loaded: Map<string, string> | null = null;

/**
 * Read the server's `*_FILE` settings from process.env (once). Throws
 * SecretConfigError; a later call after a failure retries.
 */
export function loadServerFileSettings(): Map<string, string> {
  if (loaded === null) loaded = resolveFileSettings(process.env, SERVER_FILE_SETTINGS);
  return loaded;
}

/**
 * The value of a server setting: the file's content when `<name>_FILE` supplied it,
 * otherwise process.env[name] (read live, as before). Throws SecretConfigError when
 * the `*_FILE` settings are invalid.
 */
export function configValue(name: string): string | undefined {
  const fromFile = loadServerFileSettings().get(name);
  return fromFile !== undefined ? fromFile : process.env[name];
}

/** Test-only: forget what was read, so the next call reads the files again. */
export function __resetFileSettingsForTests(): void {
  loaded = null;
}
