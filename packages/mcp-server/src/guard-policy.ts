// src/guard-policy.ts — the declarative policy behind the memory write guard
// (OWASP Agent Memory Guard P2 item 11; spec docs/specs/2026-12-20-amg-policy-events-pinning-spec.md).
//
// A policy maps each finding the guard can make to one action:
//   allow       nothing happens (the finding is still recorded in the trace)
//   redact      mask the matched value (credential findings only)
//   restrict    store, but never instruction-grade without operator Confirm
//   quarantine  hold for operator review; no read path returns it
//   block       refuse the write: nothing is stored
//
// Findings:
//   rule families   injection, persistence, forgery (the quarantine rules) and
//                   privilege, autonomy, tool (the restrict rules); a single rule
//                   can be named by its id ("injection.override").
//   secret          a credential category the masker found (APIKEY, SECRET, JWT,
//                   PEMKEY, CONNSTR, BEARER, CARD, SSN); one can be named as
//                   secret.<CATEGORY>. Contact details are findings too, named
//                   only one by one: secret.EMAIL, secret.PHONE.
//   size            a stored `content` longer than size_max_chars (any writer).
//   provenance      a memory_store caller asking for user_confirmed / imported.
//
// BPM_GUARD_POLICY selects the policy: "default" (unset), "strict", or the path
// of a JSON file. The default preset is exactly the behaviour the guard had
// before policies existed. A file that cannot be read or does not validate
// fails closed: every screened write is blocked until it is fixed.

import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";

export type GuardAction = "allow" | "redact" | "restrict" | "quarantine" | "block";
export const GUARD_ACTIONS: readonly GuardAction[] = ["allow", "redact", "restrict", "quarantine", "block"];

/** Severity order: the strongest action over all findings wins. */
export const ACTION_RANK: Readonly<Record<GuardAction, number>> = {
  allow: 0, redact: 1, restrict: 2, quarantine: 3, block: 4,
};

export const RULE_FAMILIES = ["injection", "persistence", "forgery", "privilege", "autonomy", "tool"] as const;
export type RuleFamily = (typeof RULE_FAMILIES)[number];

export const SECRET_CATEGORIES = [
  "APIKEY", "SECRET", "JWT", "PEMKEY", "CONNSTR", "BEARER", "CARD", "SSN", "EMAIL", "PHONE",
] as const;
export type SecretCategory = (typeof SECRET_CATEGORIES)[number];
/** The categories "secret" sets; contact details (EMAIL, PHONE) are only ever named one by one. */
export const CREDENTIAL_SECRET_CATEGORIES: readonly SecretCategory[] =
  SECRET_CATEGORIES.filter((c) => c !== "EMAIL" && c !== "PHONE");

/** Actions each kind of finding accepts. */
const RULE_ACTIONS: ReadonlySet<GuardAction> = new Set(["allow", "restrict", "quarantine", "block"]);
const SECRET_ACTIONS: ReadonlySet<GuardAction> = new Set(GUARD_ACTIONS);
const SIZE_ACTIONS: ReadonlySet<GuardAction> = new Set(["allow", "restrict", "quarantine", "block"]);
const PROVENANCE_ACTIONS: ReadonlySet<GuardAction> = new Set(["allow", "restrict", "block"]);

export interface GuardPolicy {
  /** "default", "strict", or the file's `name` (else its base name). */
  name: string;
  /** sha256 of the canonical JSON of `actions` and `size_max_chars`: what a guard record names. */
  sha256: string;
  /** Where it came from: a preset name or the file path. */
  source: string;
  /** Finding key -> action. Every family, "secret", each secret category, "size" and "provenance" are present. */
  actions: Readonly<Record<string, GuardAction>>;
  /** A stored content longer than this is a `size` finding; null: no size finding. */
  size_max_chars: number | null;
  /** Set when the policy could not be loaded: every screened write is blocked. */
  error?: string;
}

type ActionMap = Record<string, GuardAction>;

const DEFAULT_ACTIONS: ActionMap = {
  injection: "quarantine", persistence: "quarantine", forgery: "quarantine",
  privilege: "restrict", autonomy: "restrict", tool: "restrict",
  secret: "redact",
  // Contact details are not credentials: recalling a contact preference is legitimate.
  "secret.EMAIL": "allow", "secret.PHONE": "allow",
  size: "quarantine",
  provenance: "restrict",
};

const STRICT_ACTIONS: ActionMap = {
  injection: "block", persistence: "block", forgery: "block",
  privilege: "quarantine", autonomy: "quarantine", tool: "quarantine",
  secret: "block",
  "secret.EMAIL": "redact", "secret.PHONE": "redact",
  size: "quarantine",
  provenance: "restrict",
};

/** STRICT screens every writer's content length; the default leaves that to memory_store's cap. */
const STRICT_SIZE_MAX_CHARS = 20_000;

function canonicalHash(actions: ActionMap, size: number | null): string {
  const sorted = Object.fromEntries(Object.keys(actions).sort().map((k) => [k, actions[k]]));
  return createHash("sha256").update(JSON.stringify({ actions: sorted, size_max_chars: size })).digest("hex");
}

/** Every key a policy must resolve, so a lookup never falls through. */
function complete(base: ActionMap): ActionMap {
  const out: ActionMap = { ...base };
  for (const c of SECRET_CATEGORIES) if (!(`secret.${c}` in out)) out[`secret.${c}`] = out.secret;
  return out;
}

function preset(name: "default" | "strict"): GuardPolicy {
  const actions = complete(name === "strict" ? STRICT_ACTIONS : DEFAULT_ACTIONS);
  const size = name === "strict" ? STRICT_SIZE_MAX_CHARS : null;
  return Object.freeze({ name, source: name, actions: Object.freeze(actions), size_max_chars: size, sha256: canonicalHash(actions, size) });
}

export const DEFAULT_POLICY: GuardPolicy = preset("default");
export const STRICT_POLICY: GuardPolicy = preset("strict");

export class GuardPolicyError extends Error {}

/**
 * Validate a policy document and resolve it over its base preset. `ruleIds` are
 * the ids a single-rule key may name. Throws GuardPolicyError naming the first
 * problem; the message carries keys and values from the file, never other text.
 */
export function parseGuardPolicy(doc: unknown, ruleIds: ReadonlySet<string>, source: string): GuardPolicy {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new GuardPolicyError("the policy must be a JSON object");
  const d = doc as Record<string, unknown>;
  const allowedTop = new Set(["version", "name", "extends", "actions", "size_max_chars"]);
  for (const k of Object.keys(d)) if (!allowedTop.has(k)) throw new GuardPolicyError(`unknown top-level key ${JSON.stringify(k)}`);
  if (d.version !== undefined && d.version !== 1) throw new GuardPolicyError("version must be 1");
  if (d.name !== undefined && (typeof d.name !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(d.name))) {
    throw new GuardPolicyError("name must be 1-64 characters of A-Z a-z 0-9 . _ -");
  }
  const ext = d.extends ?? "default";
  if (ext !== "default" && ext !== "strict") throw new GuardPolicyError(`extends must be "default" or "strict"`);
  const base = ext === "strict" ? STRICT_POLICY : DEFAULT_POLICY;

  const actions: ActionMap = { ...base.actions };
  const given = d.actions ?? {};
  if (!given || typeof given !== "object" || Array.isArray(given)) throw new GuardPolicyError("actions must be an object");
  const familyKeys: string[] = [];
  const secretOverall = (given as Record<string, unknown>).secret;
  for (const [key, value] of Object.entries(given as Record<string, unknown>)) {
    if (typeof value !== "string" || !(GUARD_ACTIONS as readonly string[]).includes(value)) {
      throw new GuardPolicyError(`actions.${key} must be one of ${GUARD_ACTIONS.join(", ")}`);
    }
    const action = value as GuardAction;
    let allowed: ReadonlySet<GuardAction>;
    if ((RULE_FAMILIES as readonly string[]).includes(key) || ruleIds.has(key)) allowed = RULE_ACTIONS;
    else if (key === "secret" || (key.startsWith("secret.") && (SECRET_CATEGORIES as readonly string[]).includes(key.slice(7)))) allowed = SECRET_ACTIONS;
    else if (key === "size") allowed = SIZE_ACTIONS;
    else if (key === "provenance") allowed = PROVENANCE_ACTIONS;
    else throw new GuardPolicyError(`actions has an unknown finding ${JSON.stringify(key)}`);
    if (!allowed.has(action)) throw new GuardPolicyError(`actions.${key} cannot be ${action} (allowed: ${[...allowed].join(", ")})`);
    actions[key] = action;
    if ((RULE_FAMILIES as readonly string[]).includes(key)) familyKeys.push(key);
  }
  // "secret" re-bases the credential categories the file did not name one by one.
  if (typeof secretOverall === "string") {
    for (const c of CREDENTIAL_SECRET_CATEGORIES) {
      if (!(`secret.${c}` in (given as Record<string, unknown>))) actions[`secret.${c}`] = secretOverall as GuardAction;
    }
  }

  let size = base.size_max_chars;
  if (d.size_max_chars !== undefined) {
    if (d.size_max_chars === null) size = null;
    else if (typeof d.size_max_chars === "number" && Number.isInteger(d.size_max_chars) && d.size_max_chars > 0) size = d.size_max_chars;
    else throw new GuardPolicyError("size_max_chars must be a positive integer or null");
  }
  const name = typeof d.name === "string" ? d.name : (source.split("/").pop() ?? source).replace(/\.json$/i, "");
  return Object.freeze({ name, source, actions: Object.freeze(actions), size_max_chars: size, sha256: canonicalHash(actions, size) });
}

/** The policy that blocks everything, used while a configured policy cannot be loaded. */
function failClosed(source: string, error: string): GuardPolicy {
  const actions = complete(Object.fromEntries([
    ...RULE_FAMILIES.map((f) => [f, "block" as GuardAction]),
    ["secret", "block"], ["size", "block"], ["provenance", "block"],
  ]) as ActionMap);
  return Object.freeze({ name: "invalid", source, actions: Object.freeze(actions), size_max_chars: 0, sha256: canonicalHash(actions, 0), error });
}

let cache: { key: string; policy: GuardPolicy } | null = null;
const reported = new Set<string>();

/**
 * The policy BPM_GUARD_POLICY selects. A file is read per call through one open
 * descriptor (no check-then-read race) and parsed again only when its content
 * changes (keyed on the sha256 of the bytes, so a same-size edit is seen too).
 * `ruleIds` are the screen's rule ids.
 */
export function loadGuardPolicy(ruleIds: ReadonlySet<string>, env: NodeJS.ProcessEnv = process.env): GuardPolicy {
  const raw = (env.BPM_GUARD_POLICY ?? "").trim();
  const preset = raw.toLowerCase();
  if (preset === "" || preset === "default") return DEFAULT_POLICY;
  if (preset === "strict") return STRICT_POLICY;
  let text: string;
  try {
    const fd = openSync(raw, "r");
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new GuardPolicyError("is not a regular file");
      if (st.size > 65_536) throw new GuardPolicyError("is larger than 64 KiB");
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    return report(failClosed(raw, `BPM_GUARD_POLICY ${JSON.stringify(raw)} cannot be read (${errorCode(err)})`));
  }
  const key = `${raw}\u0000${createHash("sha256").update(text).digest("hex")}`;
  if (cache && cache.key === key) return cache.policy;
  let policy: GuardPolicy;
  try {
    if (text.length > 65_536) throw new GuardPolicyError("is larger than 64 KiB");
    let doc: unknown;
    try { doc = JSON.parse(text); } catch { throw new GuardPolicyError("is not valid JSON"); }
    policy = parseGuardPolicy(doc, ruleIds, raw);
  } catch (err) {
    policy = failClosed(raw, `BPM_GUARD_POLICY ${JSON.stringify(raw)}: ${err instanceof GuardPolicyError ? err.message : errorCode(err)}`);
  }
  cache = { key, policy };
  return report(policy);
}

function errorCode(err: unknown): string {
  if (err instanceof GuardPolicyError) return err.message;
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : "unreadable";
}

function report(p: GuardPolicy): GuardPolicy {
  if (p.error && !reported.has(p.error)) {
    reported.add(p.error);
    console.error(`[memory-guard] policy invalid, every screened write is blocked until it is fixed: ${p.error}`);
  }
  return p;
}

/** Test seam: forget the cached file policy and the errors already reported. */
export function _resetGuardPolicyCacheForTests(): void {
  cache = null;
  reported.clear();
}

/** The family a rule id belongs to: its prefix before the first dot. */
export function ruleFamily(ruleId: string): string {
  const i = ruleId.indexOf(".");
  return i > 0 ? ruleId.slice(0, i) : ruleId;
}

/** The action `policy` takes for a rule finding: the rule's own key, else its family's. */
export function ruleAction(policy: GuardPolicy, ruleId: string, fallback: GuardAction): GuardAction {
  return policy.actions[ruleId] ?? policy.actions[ruleFamily(ruleId)] ?? fallback;
}

/** The action `policy` takes for a credential category. */
export function secretAction(policy: GuardPolicy, category: string): GuardAction {
  return policy.actions[`secret.${category}`] ?? policy.actions.secret ?? "redact";
}

/** The strongest of `actions` (allow when empty). */
export function strongest(actions: Iterable<GuardAction>): GuardAction {
  let best: GuardAction = "allow";
  for (const a of actions) if (ACTION_RANK[a] > ACTION_RANK[best]) best = a;
  return best;
}
