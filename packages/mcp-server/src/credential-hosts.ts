// Where a credential may be sent (the MCP / governance server).
//
// The store initialiser's rule (src/store-init.ts, BPM_INIT_ALLOWED_HOSTS) and the sibling
// bulletproof-process-knowledge-mcp's (QDRANT_API_KEY_ALLOWED_HOSTS), applied to every
// credential-bearing runtime transport:
//
//   * <NAME>_ALLOWED_HOSTS set to anything but blanks: the credential, from either source,
//     is sent only to the hosts it lists (comma- or whitespace-separated host names or IP
//     literals, case-insensitive, `[::1]` equals `::1`; a Unix-socket directory for a
//     Postgres host is compared as written). Separators alone list no host: refused.
//   * Unset or blank: a credential read from <NAME>_FILE (new on this branch) is sent only
//     to `defaults`: loopback plus the stack's service name for that store. One from the
//     old plain <NAME> is not checked, exactly as before.
//   * A URL destination must be http:// or https://, with no user name or password.
//
// Checked once at start, BEFORE any secret file is read (src/secret-env.ts,
// loadServerFileSettings). Every request that carries one of these credentials also
// refuses redirects. The table and its cases are shared with the dashboard
// (packages/dashboard/app/credential_hosts.py) through tests/fixtures/credential-hosts.json.

export const LOOPBACK_HOSTS: readonly string[] = Object.freeze(["localhost", "127.0.0.1", "::1"]);

export interface CredentialHostRule {
  /** The variable naming where the credential goes. */
  destination: string;
  kind: "url" | "host";
  /** Hosts allowed for a credential from <NAME>_FILE when <NAME>_ALLOWED_HOSTS is unset. */
  defaults: readonly string[];
}

interface ServerRule extends CredentialHostRule {
  /** The destination this process uses when the variable is unset. */
  fallback: string;
}

/** Every credential this server sends to another host. GOVERNANCE_API_KEY is received, never sent. */
export const CREDENTIAL_HOST_RULES: Readonly<Record<string, ServerRule>> = Object.freeze({
  QDRANT_API_KEY: { destination: "QDRANT_URL", kind: "url", defaults: [...LOOPBACK_HOSTS, "qdrant"], fallback: "http://localhost:6333" },
  // No gateway service in this compose stack: loopback only until one is listed.
  A2A_GATEWAY_API_KEY: { destination: "A2A_GATEWAY_URL", kind: "url", defaults: [...LOOPBACK_HOSTS], fallback: "http://127.0.0.1:8420" },
  CLAUDE_MEMORY_PG_PASSWORD: { destination: "CLAUDE_MEMORY_PG_HOST", kind: "host", defaults: [...LOOPBACK_HOSTS, "postgres"], fallback: "127.0.0.1" },
});

/** Case-folded, `[::1]` -> `::1`; a Unix-socket directory as written. */
export function normaliseHost(h: string): string {
  const t = h.trim();
  if (t.startsWith("/")) return t;
  return t.replace(/^\[(.*)\]$/, "$1").toLowerCase();
}

/** The hosts the credential may go to, or null when it is not checked. */
export function allowedHosts(rule: CredentialHostRule, source: "file" | "env", allowedRaw: string | undefined): string[] | null {
  if (allowedRaw !== undefined && allowedRaw.trim() !== "") {
    return allowedRaw.split(/[\s,]+/).filter((h) => h !== "").map(normaliseHost);
  }
  return source === "file" ? [...rule.defaults] : null;
}

/** The host a destination names, or null when it is not an acceptable destination. */
export function destinationHost(rule: CredentialHostRule, destination: string): string | null {
  if (rule.kind === "host") return destination.trim() === "" ? null : normaliseHost(destination);
  let u: URL;
  try {
    u = new URL(destination);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username !== "" || u.password !== "") return null;
  return u.hostname === "" ? null : normaliseHost(u.hostname);
}

export type DestinationVerdict = "allow" | "refuse" | "unchecked";

export function destinationVerdict(
  rule: CredentialHostRule,
  source: "file" | "env",
  allowedRaw: string | undefined,
  destination: string,
): DestinationVerdict {
  const hosts = allowedHosts(rule, source, allowedRaw);
  if (hosts === null) return "unchecked";
  const host = destinationHost(rule, destination);
  return host !== null && hosts.includes(host) ? "allow" : "refuse";
}

/**
 * The first refusal for `env`, as a message naming variables only (never a value, never
 * the destination), or null. Reads no file.
 */
export function credentialDestinationRefusal(
  env: Record<string, string | undefined>,
  rules: Readonly<Record<string, ServerRule>> = CREDENTIAL_HOST_RULES,
): string | null {
  for (const [name, rule] of Object.entries(rules)) {
    const fromFile = (env[`${name}_FILE`] ?? "") !== "";
    const fromEnv = (env[name] ?? "") !== "";
    if (!fromFile && !fromEnv) continue;
    const allowedVar = `${name}_ALLOWED_HOSTS`;
    const destination = env[rule.destination] || rule.fallback;
    if (destinationVerdict(rule, fromFile ? "file" : "env", env[allowedVar], destination) !== "refuse") continue;
    const label = fromFile ? `${name}_FILE` : name;
    const defaults = fromFile && (env[allowedVar] ?? "").trim() === "" ? ` (default for a credential read from a file: ${rule.defaults.join(", ")})` : "";
    const shape = rule.kind === "url" ? `, or ${rule.destination} is not an http(s) URL without a user name or password` : "";
    return `${label} is bound for a host not allowed: the host of ${rule.destination} is not in ${allowedVar}${defaults}${shape}; nothing was read or sent`;
  }
  return null;
}
