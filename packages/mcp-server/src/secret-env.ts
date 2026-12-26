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
//   * A path with a symbolic link in ANY component (the file or a directory above it) or
//     a ".." component: an error naming the variable and the component that is a link.
//     The path is made absolute against the working directory but not resolved, so a
//     platform link counts too (macOS: /tmp, /var and /etc link to /private/...); give
//     the real path. Every directory in the path must be one the process can open.
//   * A file that is missing, unreadable, not a regular file, larger than 64 KiB, or
//     whose mode gives others any permission or group/others write (mode & 0o027): an
//     error. Group read is allowed.
//   * Every error names the variable and never the value. The file's path appears only
//     in the symbolic-link refusal, which names the offending component.
//   * A value read from a file is kept in this module only; it is NOT written
//     into process.env, so child processes never inherit it.
//
// Without any `*_FILE` variable nothing changes: configValue() returns
// process.env[name], read live, exactly as the call sites did before.
//
// Files are read once, on first use (index.ts forces that first use when it
// loads, before any configuration constant is computed).

import { closeSync, constants as fsc, fstatSync, readSync } from "node:fs";
import { UnsafePathError, openNoFollow } from "./no-follow-path.js";
import { credentialDestinationRefusal } from "./credential-hosts.js";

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
  // Makes the audit log's fingerprints (audit-text.ts); the same key as the dashboard's.
  { name: "BPM_AUDIT_KEY", secret: true },
  { name: "CLAUDE_MEMORY_PG_PASSWORD", secret: true },
  { name: "A2A_GATEWAY_API_KEY", secret: true },
  { name: "CLAUDE_MEMORY_PG_USER", secret: false },
  { name: "CLAUDE_MEMORY_PG_DB", secret: false },
]);

/**
 * A secret file is refused when any of these mode bits is set: every permission for
 * others (0o007) and group write (0o020). Group read is allowed, so a secret shared with
 * a service through its group (0440 in a 0750 directory) is accepted.
 */
export const SECRET_FILE_FORBIDDEN_BITS = 0o007 | 0o022;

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

// The open flags, checked once at load. `flags | undefined` would silently become
// `flags | 0` (a symbolic link followed, a FIFO able to block), so a platform without an
// integer O_NOFOLLOW, O_NONBLOCK or O_DIRECTORY (every directory of the path is opened
// with it) reads no *_FILE at all: fail closed.
const OPEN_FLAGS: { flags: number } | { missing: string } = (() => {
  for (const name of ["O_RDONLY", "O_NOFOLLOW", "O_NONBLOCK", "O_DIRECTORY"] as const) {
    if (!Number.isInteger(fsc[name])) return { missing: name };
  }
  return { flags: fsc.O_RDONLY | fsc.O_NONBLOCK };
})();

function readSecretFile(variable: string, path: string): string {
  if ("missing" in OPEN_FLAGS) {
    throw new SecretConfigError(
      `${variable}: this platform has no ${OPEN_FLAGS.missing}, so a secret file cannot be opened safely; *_FILE is not supported here`,
    );
  }
  let fd: number;
  try {
    // Opened once; everything below is checked on this descriptor, not the path.
    // No component of the path may be a symbolic link (src/no-follow-path.ts: every
    // directory opened O_NOFOLLOW | O_DIRECTORY, the file O_NOFOLLOW, then re-checked).
    // O_NONBLOCK: a FIFO cannot hang startup.
    fd = openNoFollow(path, OPEN_FLAGS.flags);
  } catch (err) {
    if (err instanceof UnsafePathError) {
      // The component's path is configuration, never content; it says what to fix.
      if (err.code === "ESYMLINKPATH") {
        throw new SecretConfigError(
          `${variable}: ${err.component} is a symbolic link; no part of a secret file's path may be one (give the real path)`,
        );
      }
      if (err.code === "EDOTDOT") throw new SecretConfigError(`${variable}: the path has a '..' component; give it without one`);
      if (err.code === "EOUTSIDE") throw new SecretConfigError(`${variable}: not a regular file`);
      if (err.code === "EPATHCHANGED") {
        throw new SecretConfigError(`${variable}: ${err.component} changed while the file was being opened`);
      }
      throw new SecretConfigError(`${variable}: a secret file cannot be opened safely on this platform`);
    }
    throw new SecretConfigError(`${variable}: the file cannot be opened (${errCode(err)})`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new SecretConfigError(`${variable}: not a regular file`);
    const perm = st.mode & 0o777;
    if ((perm & SECRET_FILE_FORBIDDEN_BITS) !== 0) {
      throw new SecretConfigError(
        `${variable}: the file's mode ${perm.toString(8).padStart(4, "0")} lets others in, or group or others write; use 0600, 0640, 0440 or 0400`,
      );
    }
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

// ---------------------------------------------------------------------------
// Placeholder refusal (opt-in). Checked:
//   * every value supplied through <NAME>_FILE (using a file is the opt-in): it must
//     not be empty or whitespace-only and, for a credential, not a placeholder;
//   * every name listed in BPM_REQUIRED_VARS (comma- or whitespace-separated): it must
//     be set (environment or file), not empty and, for a credential, not a placeholder.
// Nothing else is checked, so an install that sets neither behaves exactly as before.
// The rule is shared with packages/dashboard/app/secret_files.py; both suites read
// tests/fixtures/secret-placeholders.json.
// ---------------------------------------------------------------------------

/** Names settings that must be present and real. Its own name avoids the words a secret's name carries. */
export const REQUIRED_VARS_SETTING = "BPM_REQUIRED_VARS";

// Lower-cased, trimmed exact matches: generic placeholders, and `memory`, the Postgres
// password older releases of this repo shipped.
const PLACEHOLDER_EXACT: ReadonlySet<string> = new Set([
  "changeme", "change-me", "change_me", "changeit", "password", "passwd", "secret",
  "admin", "memory", "postgres", "example", "placeholder", "test", "default", "todo",
]);
const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /change[-_ ]?me/,   // changeme-governance-key, please-change-me, … (init/ensure-secrets.sh: changeme-*)
  /^bpm-dev-/,        // the Qdrant key older releases published (init/ensure-secrets.sh: bpm-dev-*)
  /^your[-_ ]/,       // your-api-key, your_password
  /<[^<>]*>/,         // a template slot: <salt>, <your key here> (.env.example's pass-hash example)
  /^[.x*]+$/,         // ..., xxxx, ****
];

/** True when `value` is empty, whitespace-only or a known placeholder rather than a real credential. */
export function isPlaceholderSecret(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (v === "") return true;
  if (PLACEHOLDER_EXACT.has(v)) return true;
  return PLACEHOLDER_PATTERNS.some((re) => re.test(v));
}

function parseRequired(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  const names = raw.split(/[\s,]+/).filter((n) => n !== "");
  for (const n of names) {
    // Echoed in errors, so only a plain variable name is accepted.
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(n)) {
      throw new SecretConfigError(`${REQUIRED_VARS_SETTING} holds something that is not a variable name`);
    }
  }
  return names;
}

/**
 * resolveFileSettings plus the opt-in checks above. Returns only the names read from a
 * file; throws SecretConfigError naming the variable (never the value).
 */
export function resolveServerSettings(env: Env, settings: readonly FileSetting[]): Map<string, string> {
  const fromFile = resolveFileSettings(env, settings);
  const byName = new Map(settings.map((s) => [s.name, s] as const));
  for (const [name, v] of fromFile) {
    if (v.trim() === "") throw new SecretConfigError(`${name}_FILE: the file is empty`);
    if (byName.get(name)!.secret && isPlaceholderSecret(v)) {
      throw new SecretConfigError(`${name}_FILE: the file holds a placeholder, not a real value`);
    }
  }
  for (const name of parseRequired(env[REQUIRED_VARS_SETTING])) {
    const setting = byName.get(name);
    if (!setting) {
      throw new SecretConfigError(`${REQUIRED_VARS_SETTING} names ${name}, which this process does not read`);
    }
    const v = fromFile.has(name) ? fromFile.get(name)! : env[name];
    if (v === undefined || v.trim() === "") {
      throw new SecretConfigError(`${name} is required (${REQUIRED_VARS_SETTING}) but is not set`);
    }
    if (setting.secret && isPlaceholderSecret(v)) {
      throw new SecretConfigError(`${name} holds a placeholder, not a real value`);
    }
  }
  return fromFile;
}

let loaded: Map<string, string> | null = null;

/**
 * Read and check the server's `*_FILE` settings from process.env (once). Throws
 * SecretConfigError; a later call after a failure retries.
 */
export function loadServerFileSettings(): Map<string, string> {
  if (loaded === null) {
    // Where each credential would go, before any secret file is read (src/credential-hosts.ts).
    const refusal = credentialDestinationRefusal(process.env);
    if (refusal !== null) throw new SecretConfigError(refusal);
    loaded = resolveServerSettings(process.env, SERVER_FILE_SETTINGS);
  }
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

const extraHeldSecrets = new Set<string>();

/**
 * Hold a credential read outside SERVER_FILE_SETTINGS (a principal's bridge key, the
 * authz broker's PEP token), so the answer boundary refuses to echo it too.
 */
export function registerHeldSecret(value: string): void {
  if (value !== "") extraHeldSecrets.add(value);
}

/**
 * Every credential value this process holds right now: for each `secret` setting, the
 * value read from its file (once the files were read) and the environment's value. It
 * never reads a file and never throws, so the answer boundary (src/backend-error.ts) can
 * ask on every answer.
 */
export function heldSecretValues(): string[] {
  const out: string[] = [...extraHeldSecrets];
  for (const setting of SERVER_FILE_SETTINGS) {
    if (!setting.secret) continue;
    const fromFile = loaded?.get(setting.name);
    if (fromFile !== undefined && fromFile !== "") out.push(fromFile);
    const fromEnv = process.env[setting.name];
    if (fromEnv !== undefined && fromEnv !== "") out.push(fromEnv);
  }
  return out;
}

/** Test-only: forget what was read, so the next call reads the files again. */
export function __resetFileSettingsForTests(): void {
  loaded = null;
}
