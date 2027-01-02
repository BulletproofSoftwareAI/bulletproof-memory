// src/access-control.ts — per-principal access control (OWASP Agent Memory Guard P2 item 16;
// spec docs/specs/2026-12-21-amg-access-control-spec.md).
//
// Every tool call and every governance-bridge route runs as a principal:
//
//   stdio   the process that launched this server. Its principal is named by
//           BPM_PRINCIPAL (or the policy file's `stdio_principal`, else "local").
//           The name comes from the launch configuration, never from a tool argument.
//   bridge  the governance HTTP bridge. GOVERNANCE_API_KEY is the principal
//           "operator" (every grant). A policy file can give other principals their
//           own bridge credential (`key_env`), so n8n, the gateway or another agent
//           each act under their own name and grants.
//
// A principal holds grants, one per operation:
//
//   read          recall and every read-only tool
//   write         memory_store and every tool that adds or changes memories one at a time
//   forget        memory_forget (delete), data_sovereignty cascading_delete
//   bulk          bulk edits: memory_organize merge and prune, memory_prune execute,
//                 memory_consolidate, hippocampal_consolidation cycles and tier
//                 transfers, stigmergy_decay
//   rollback      POST /memory/rollback retire and undo
//   quarantine    POST /memory/quarantine release and reject
//   verify        memory_verify: stamp a memory verified (item 9: no self-verification)
//   global_write  anything that can change the "global" project, which every project
//                 recalls: a write into it, and any forget or bulk edit that is not
//                 confined to one other project
//   all_projects  include_all_projects: true
//   admin         identity and federation tools (agent_identity, nhi_lifecycle,
//                 federation, agent_dev_env), sending a task to another agent
//                 (a2a_protocol delegate), installing or publishing agents
//                 (agent_marketplace), and any tool this table does not know
//
// and the projects it may touch (`projects`, default every project).
//
// Without BPM_ACCESS_POLICY the stdio principal may read and write (since 4.0.0;
// BPM_ACCESS_DEFAULT=admin gives it every grant, as before) and the bridge knows only the
// operator. A policy file that cannot be read or does not validate fails closed: the stdio
// principal is refused everything and only the operator key authenticates on the bridge.

import { createHash, timingSafeEqual } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { Group } from "./visibility.js";

export const OPERATIONS = [
  "read", "write", "verify", "forget", "bulk", "rollback", "quarantine", "global_write", "all_projects", "admin",
] as const;
export type Operation = (typeof OPERATIONS)[number];

/** Operations an external grant source (the authz broker) is asked about. read and write never are. */
export const CONSEQUENTIAL_OPERATIONS: ReadonlySet<Operation> = new Set([
  "verify", "forget", "bulk", "rollback", "quarantine", "global_write", "all_projects", "admin",
]);

/** Shorthands accepted in `grants`. */
export const ROLES: Readonly<Record<string, readonly Operation[]>> = {
  admin: OPERATIONS,
  agent: ["read", "write"],
  reader: ["read"],
};

export const OPERATOR_PRINCIPAL = "operator";
export const DEFAULT_STDIO_PRINCIPAL = "local";
/** The project of a stdio session that nobody gave one and that may not write into "global" (stdioProject). */
export const UNNAMED_PROJECT = "no-project";
/** Said at start and in a refusal when neither BPM_ACCESS_POLICY nor BPM_ACCESS_DEFAULT is set. */
export const UNSET_DEFAULT_HINT = "BPM_ACCESS_DEFAULT is not set, and since 4.0.0 that means read and write only; whoever runs this server can set BPM_ACCESS_DEFAULT=admin for every grant, as before";
/** In a refusal when BPM_ACCESS_DEFAULT=agent is what decides. */
export const AGENT_DEFAULT_HINT = "BPM_ACCESS_DEFAULT=agent decides this: read and write only; whoever runs this server can set BPM_ACCESS_DEFAULT=admin for every grant";
/** In a refusal when the grants come from a policy file. */
export const POLICY_HINT = "The access policy file decides this (BPM_ACCESS_POLICY); whoever runs this server can change it";
const PRINCIPAL_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
/** A person's id, as the core event format writes it. */
export const PERSON_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,127}$/;
const PROJECT_PATTERN = /^(\*|[^\s*]{1,200}\*?)$/;
/** A bridge credential shorter than this is refused: it would be guessable. */
export const MIN_PRINCIPAL_KEY_CHARS = 32;
const MAX_POLICY_BYTES = 64 * 1024;
/** The setting with the workflows' own key (workflow-groups.ts). */
export const WORKFLOW_KEY_ENV = "BPM_WORKFLOW_KEY";

export interface Principal {
  id: string;
  via: "stdio" | "bridge";
  grants: ReadonlySet<Operation>;
  /** Project patterns: "*" (any), an exact name, or a prefix ending in "*". */
  projects: readonly string[];
  /** memory_store calls per minute for this principal (undefined: the server default). */
  writeRatePerMin?: number;
  /** Set when the principal must be refused everything (policy error, unknown principal). */
  denyAll?: string;
  /** Names the setting that decides, in the reason when a grant is missing. Without it: POLICY_HINT. */
  hint?: string;
  /** The person this principal acts for (src/visibility.ts): verified by its own bridge key, else self-declared. */
  person?: { id: string; assurance: "self-declared" | "verified" };
  /** Its key is made for signing in (the dashboard): only such a key confirms or releases a memory (person-routes.ts). */
  signIn?: true;
  /** The bridge request's X-AAB-Principal header, for the broker grant source. */
  aabHeader?: string;
  /** A workflow at work on the records of one group (workflow-groups.ts). It sees nothing else. */
  group?: Group;
}

const PrincipalEntrySchema = z.strictObject({
  grants: z.array(z.string().min(1)).max(32),
  projects: z.array(z.string()).min(1).max(256).optional(),
  key_env: z.string().regex(ENV_NAME).optional(),
  write_rate_per_min: z.number().int().min(1).max(100_000).optional(),
  description: z.string().max(500).optional(),
  /** The person it acts for: turns team mode on (docs/TEAM-MEMORY.md). */
  person: z.string().regex(PERSON_ID).optional(),
  /** The person signs in to the dashboard with this key. Default: no. */
  sign_in: z.boolean().optional(),
});

const AccessPolicyFileSchema = z.strictObject({
  version: z.literal(1),
  name: z.string().min(1).max(100).optional(),
  stdio_principal: z.string().regex(PRINCIPAL_ID).optional(),
  principals: z.record(z.string(), PrincipalEntrySchema),
});

export interface PolicyPrincipal {
  id: string;
  grants: ReadonlySet<Operation>;
  projects: readonly string[];
  keyEnv?: string;
  writeRatePerMin?: number;
  person?: string;
  signIn?: true;
}

export interface AccessPolicy {
  /** "default", "default-agent", or the file's name. */
  name: string;
  /** Where it came from: "default" or the file path. */
  source: string;
  /** sha256 of the file's bytes ("" for a built-in default). */
  sha256: string;
  stdioPrincipal: string;
  principals: ReadonlyMap<string, PolicyPrincipal>;
  /** Set when the file could not be used: everything but the operator is refused. */
  error?: string;
  /** Neither a file nor BPM_ACCESS_DEFAULT: the built-in default decides, and the server says so. */
  defaultUnset?: true;
  /** The file names a person, or holds the word in a form that could not be used: team mode is on. */
  namesPeople?: true;
}

export class AccessPolicyError extends Error {}

function expandGrants(list: readonly string[], where: string): Set<Operation> {
  const out = new Set<Operation>();
  for (const g of list) {
    if (g === "*") { for (const op of OPERATIONS) out.add(op); continue; }
    if (Object.hasOwn(ROLES, g)) { for (const op of ROLES[g]) out.add(op); continue; }
    if ((OPERATIONS as readonly string[]).includes(g)) { out.add(g as Operation); continue; }
    throw new AccessPolicyError(`${where}: unknown grant "${g}" (operations: ${OPERATIONS.join(", ")}; roles: ${Object.keys(ROLES).join(", ")}; or "*")`);
  }
  return out;
}

/** Parse and validate a policy document. Throws AccessPolicyError naming the first problem. */
export function parseAccessPolicy(doc: unknown, source: string, sha256: string): AccessPolicy {
  const parsed = AccessPolicyFileSchema.safeParse(doc);
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    throw new AccessPolicyError(`${i.path.join(".") || "policy"}: ${i.message}`);
  }
  const principals = new Map<string, PolicyPrincipal>();
  const keyEnvs = new Set<string>();
  for (const [id, entry] of Object.entries(parsed.data.principals)) {
    if (!PRINCIPAL_ID.test(id)) throw new AccessPolicyError(`principals.${id}: a principal name is 1-128 of A-Z a-z 0-9 _ . : - and starts with a letter or digit`);
    if (id === OPERATOR_PRINCIPAL) throw new AccessPolicyError(`principals.${id}: "${OPERATOR_PRINCIPAL}" is reserved for GOVERNANCE_API_KEY`);
    const projects = entry.projects ?? ["*"];
    for (const p of projects) {
      if (!PROJECT_PATTERN.test(p)) throw new AccessPolicyError(`principals.${id}.projects: "${p}" is not "*", a project name or a prefix ending in "*"`);
    }
    if (entry.key_env !== undefined) {
      if (entry.key_env === "GOVERNANCE_API_KEY") throw new AccessPolicyError(`principals.${id}.key_env: GOVERNANCE_API_KEY is the operator's credential`);
      if (entry.key_env === WORKFLOW_KEY_ENV) throw new AccessPolicyError(`principals.${id}.key_env: ${WORKFLOW_KEY_ENV} belongs to the workflows and is not a principal's credential`);
      if (keyEnvs.has(entry.key_env)) throw new AccessPolicyError(`principals.${id}.key_env: ${entry.key_env} is already another principal's credential`);
      keyEnvs.add(entry.key_env);
    }
    if (entry.sign_in && (entry.person === undefined || entry.key_env === undefined)) throw new AccessPolicyError(`principals.${id}.sign_in: signing in needs "person" and "key_env"`);
    principals.set(id, {
      id,
      grants: expandGrants(entry.grants, `principals.${id}.grants`),
      projects,
      ...(entry.key_env ? { keyEnv: entry.key_env } : {}),
      ...(entry.write_rate_per_min ? { writeRatePerMin: entry.write_rate_per_min } : {}),
      ...(entry.person !== undefined ? { person: entry.person } : {}),
      ...(entry.sign_in ? { signIn: true as const } : {}),
    });
  }
  return {
    name: parsed.data.name ?? source.split("/").pop() ?? "file",
    source,
    sha256,
    stdioPrincipal: parsed.data.stdio_principal ?? DEFAULT_STDIO_PRINCIPAL,
    principals,
    ...([...principals.values()].some((p) => p.person !== undefined) ? { namesPeople: true as const } : {}),
  };
}

/** The built-in policy when BPM_ACCESS_POLICY is unset: read and write, every grant with BPM_ACCESS_DEFAULT=admin. */
export function defaultAccessPolicy(env: NodeJS.ProcessEnv): AccessPolicy {
  const mode = (env.BPM_ACCESS_DEFAULT ?? "").trim().toLowerCase();
  const agent = mode !== "admin";
  const stdio = stdioPrincipalName(env, DEFAULT_STDIO_PRINCIPAL);
  return {
    name: agent ? "default-agent" : "default",
    source: "default",
    sha256: "",
    stdioPrincipal: stdio,
    principals: new Map([[stdio, { id: stdio, grants: new Set(agent ? ROLES.agent : OPERATIONS), projects: ["*"] }]]),
    ...(mode === "" ? { defaultUnset: true as const } : {}),
    ...(mode !== "" && mode !== "admin" && mode !== "agent" ? { error: `BPM_ACCESS_DEFAULT must be "admin" or "agent", not "${mode}"` } : {}),
  };
}

function stdioPrincipalName(env: NodeJS.ProcessEnv, fallback: string): string {
  const v = (env.BPM_PRINCIPAL ?? "").trim();
  return v === "" ? fallback : v;
}

/**
 * Load the access policy: BPM_ACCESS_POLICY names a JSON file (read through one
 * descriptor, at most 64 KiB, not writable by group or others). Never throws: a
 * problem comes back as `error`, which fails closed.
 */
export function loadAccessPolicy(env: NodeJS.ProcessEnv = process.env): AccessPolicy {
  const path = (env.BPM_ACCESS_POLICY ?? "").trim();
  if (path === "") return defaultAccessPolicy(env);
  const failed = (error: string): AccessPolicy => ({
    name: "invalid", source: path, sha256: "", stdioPrincipal: stdioPrincipalName(env, DEFAULT_STDIO_PRINCIPAL),
    principals: new Map(), error,
  });
  let bytes: Buffer;
  try {
    const fd = openSync(path, "r");
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) return failed("BPM_ACCESS_POLICY is not a regular file");
      if ((st.mode & 0o022) !== 0) return failed("BPM_ACCESS_POLICY is writable by group or others; chmod 600 it");
      if (st.size > MAX_POLICY_BYTES) return failed(`BPM_ACCESS_POLICY is larger than ${MAX_POLICY_BYTES} bytes`);
      bytes = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return failed(`BPM_ACCESS_POLICY cannot be read (${typeof code === "string" ? code : "error"})`);
  }
  if (bytes.length > MAX_POLICY_BYTES) return failed(`BPM_ACCESS_POLICY is larger than ${MAX_POLICY_BYTES} bytes`);
  let doc: unknown;
  const unusable = (error: string): AccessPolicy => ({ ...failed(error), ...(bytes.includes('"person"') ? { namesPeople: true as const } : {}) });
  try { doc = JSON.parse(bytes.toString("utf8")); } catch { return unusable("BPM_ACCESS_POLICY is not valid JSON"); }
  try {
    const policy = parseAccessPolicy(doc, path, createHash("sha256").update(bytes).digest("hex"));
    return { ...policy, stdioPrincipal: stdioPrincipalName(env, policy.stdioPrincipal) };
  } catch (err) {
    return unusable(err instanceof AccessPolicyError ? err.message : "BPM_ACCESS_POLICY is invalid");
  }
}

/** The stdio principal under `policy`. An unknown name or a policy error refuses everything. */
export function stdioPrincipal(policy: AccessPolicy): Principal {
  const base = { id: policy.stdioPrincipal, via: "stdio" as const, projects: [] as string[], grants: new Set<Operation>() };
  if (policy.error) return { ...base, denyAll: `access policy unusable: ${policy.error}` };
  const p = policy.principals.get(policy.stdioPrincipal);
  if (!p) return { ...base, denyAll: `principal "${policy.stdioPrincipal}" is not in the access policy (${policy.name})` };
  return {
    id: p.id, via: "stdio", grants: p.grants, projects: p.projects, ...(p.writeRatePerMin ? { writeRatePerMin: p.writeRatePerMin } : {}),
    // Nobody signed in: the launch configuration says who this is.
    ...(p.person !== undefined ? { person: { id: p.person, assurance: "self-declared" as const } } : {}),
    ...(policy.defaultUnset ? { hint: UNSET_DEFAULT_HINT } : policy.name === "default-agent" && policy.source === "default" ? { hint: AGENT_DEFAULT_HINT } : {}),
  };
}

/**
 * The project a stdio session uses when a call names none. `active` is the server's: "global"
 * when nobody named one (`named`: CLAUDE_PROJECT is set) and the working directory has no name.
 * A session that may write, but not into "global", then works in UNNAMED_PROJECT: it can store,
 * and recalls that project and "global". It gets no grant for that, and a CLAUDE_PROJECT=global
 * somebody chose stays what it is (a write into it is refused, not moved elsewhere).
 */
export function stdioProject(active: string, named: boolean, principal: Principal): string {
  const moves = active === "global" && !named && principal.grants.has("write") && !principal.grants.has("global_write") && principal.projects.includes("*");
  return moves ? UNNAMED_PROJECT : active;
}

export function operatorPrincipal(): Principal {
  return { id: OPERATOR_PRINCIPAL, via: "bridge", grants: new Set(OPERATIONS), projects: ["*"] };
}

export interface BridgeKey { principal: PolicyPrincipal; key: Buffer }

/**
 * The bridge credentials of the policy's principals, read from each `key_env`
 * (or `<key_env>_FILE`, through `readKey`). A missing or short key leaves that
 * principal unable to authenticate (reported in `problems`, never with the value).
 * Two principals with the same key, or a key equal to GOVERNANCE_API_KEY, make
 * attribution ambiguous: both are dropped.
 */
export function bridgeKeys(
  policy: AccessPolicy,
  readKey: (envName: string) => string | undefined,
  governanceKey: string,
): { keys: BridgeKey[]; problems: string[] } {
  const problems: string[] = [];
  if (policy.error) return { keys: [], problems };
  const found: BridgeKey[] = [];
  for (const p of policy.principals.values()) {
    if (!p.keyEnv) continue;
    let value: string | undefined;
    try { value = readKey(p.keyEnv); } catch (err) {
      problems.push(`principal ${p.id}: ${err instanceof Error ? err.message : "its key cannot be read"}`);
      continue;
    }
    if (!value) { problems.push(`principal ${p.id}: ${p.keyEnv} is not set; it cannot use the bridge`); continue; }
    if (value.length < MIN_PRINCIPAL_KEY_CHARS) {
      problems.push(`principal ${p.id}: ${p.keyEnv} is shorter than ${MIN_PRINCIPAL_KEY_CHARS} characters; it cannot use the bridge`);
      continue;
    }
    if (governanceKey && value === governanceKey) {
      problems.push(`principal ${p.id}: ${p.keyEnv} equals GOVERNANCE_API_KEY; it cannot use the bridge`);
      continue;
    }
    found.push({ principal: p, key: Buffer.from(value, "utf8") });
  }
  const keys: BridgeKey[] = [];
  for (const k of found) {
    const dup = found.filter((o) => o !== k && o.key.equals(k.key));
    if (dup.length > 0) { problems.push(`principal ${k.principal.id}: its key is shared with ${dup.map((d) => d.principal.id).join(", ")}; it cannot use the bridge`); continue; }
    keys.push(k);
  }
  return { keys, problems };
}

/** Constant-time match of a presented key against the principals' keys (every key is compared). */
export function matchBridgeKey(provided: string, keys: readonly BridgeKey[]): PolicyPrincipal | null {
  const candidate = Buffer.from(provided, "utf8");
  let hit: PolicyPrincipal | null = null;
  for (const k of keys) {
    const same = candidate.length === k.key.length;
    const equal = timingSafeEqual(same ? candidate : k.key, k.key);
    if (same && equal) hit = k.principal;
  }
  return hit;
}

export function bridgePrincipal(p: PolicyPrincipal): Principal {
  return {
    id: p.id, via: "bridge", grants: p.grants, projects: p.projects, ...(p.writeRatePerMin ? { writeRatePerMin: p.writeRatePerMin } : {}),
    // The request carried this principal's own key.
    ...(p.person !== undefined ? { person: { id: p.person, assurance: "verified" as const } } : {}),
    ...(p.signIn ? { signIn: true as const } : {}),
  };
}

// ── What each tool needs ────────────────────────────────────────────────────

/**
 * How a tool chooses its project:
 *   active   `project`, else the server's active project (memory_store, memory_recall)
 *   explicit `project` when given, else no project scope at all (graph tools, memory_organize
 *            cluster). Only for handlers that really confine themselves to `project`.
 *   none     the tool (or this operation of it) has no project scope
 * A principal limited to some projects can use only `active` and `explicit` tools, and an
 * `explicit` tool only with `project` given. A scope may depend on the arguments: a tool
 * whose operations differ (memory_organize) is `explicit` only where the handler filters.
 */
export type ProjectScope = "active" | "explicit" | "none";

type Args = Record<string, any>;
interface ToolRule {
  op: Operation | ((a: Args) => Operation);
  scope: ProjectScope | ((a: Args) => ProjectScope);
  /** The call may reach memories in any project, "global" included, whatever `project` says. */
  unconfined?: (a: Args) => boolean;
  /** The call writes into this project (its `project`, else the active one): "global" needs global_write. */
  writesInto?: (a: Args, activeProject: string) => string;
  /** With these arguments the call reads every project, although it names one. */
  everyProject?: (a: Args) => boolean;
  /** It names one memory, and its handler checks the owner and the grants in that memory's own project. */
  ownRecord?: true;
}
const rule = (op: ToolRule["op"], scope: ToolRule["scope"] = "none", unconfined?: ToolRule["unconfined"]): ToolRule =>
  ({ op, scope, ...(unconfined ? { unconfined } : {}) });
/** `project` when given, else the active project: where episode, learning, procedure and trajectory write. */
const argOrActive = (a: Args, activeProject: string): string =>
  (typeof a.project === "string" && a.project !== "" ? a.project : activeProject);
/** episode: no project scope, stamps its records with argOrActive. */
const WA: ToolRule = { op: "write", scope: "none", writesInto: argOrActive };
/** learning, procedure, trajectory: no project argument, they stamp the active project. */
const WACTIVE: ToolRule = { op: "write", scope: "none", writesInto: (_a, activeProject) => activeProject };
/** memory_organize cluster searches every project unless `project` is given and include_all_projects is not. */
const clusterUnscoped = (a: Args): boolean =>
  a.operation === "cluster" && (a.include_all_projects === true || typeof a.project !== "string" || a.project === "");
const W = rule("write");
const R = rule("read");
/** sessions_search and sessions_list: every folder is below "/", so that `project` is every project. */
const SESSIONS: ToolRule = { ...R, everyProject: (a) => typeof a.project === "string" && /^[\s./\\]+$/.test(a.project) };

/**
 * Every registered tool is listed (tests/access-control.test.ts checks the server's
 * tools/list against this table). A tool missing here needs `admin`.
 * A tool whose operations mix reads and writes needs `write`, unless the split is below.
 */
export const TOOL_RULES: Readonly<Record<string, ToolRule>> = {
  // Memories: reads.
  memory_recall: rule("read", "active"),
  rag_search: R, sessions_search: SESSIONS, sessions_list: SESSIONS, sessions_read: R, session_recalled: R,
  memory_trace: R, memory_impact: R, memory_journal: R,
  governance_report: R, governance_gap_analysis: R, compliance_dashboard: R,
  graph_traverse: rule("read", "explicit"), graph_neighbors: rule("read", "explicit"), graph_path: rule("read", "explicit"),
  graph_query: R, graph_time_travel: R,
  stigmergy_sense: R, process_query: R, process_lookup: R, process_validate: R,
  // Memories: writes, one at a time.
  memory_store: rule("write", "active"),
  graph_store: rule("write", "explicit"),
  // clear deletes every scratch of a task, or of all tasks: a bulk edit. Unknown operations too.
  memory_scratch: rule((a) => (a.operation === "read" || a.operation === "list" ? "read"
    : a.operation === "create" || a.operation === "update" || a.operation === "delete" ? "write" : "bulk")),
  // Sharing asks for the right to write in the memory's own project (src/memory-share.ts), whatever project the
  // server was started in. Taking back only hides what is the caller's own, so no grant to write is asked for.
  memory_share: { op: (a) => (a.visibility === "private" ? "read" : "write"), scope: "none", ownRecord: true }, pin_memory: W, memory_promote: W, memory_summarize: W,
  // Both stamp last_verified_date (memory_boost also stretches the half-life).
  memory_verify: rule("verify"), memory_boost: rule("verify"),
  episode: WA, learning: WACTIVE, procedure: WACTIVE, trajectory: WACTIVE, memory_trace_feedback: W, benchmark: W,
  // decay is stigmergy_decay's bulk operation; guidance only reads.
  stigmergy: rule((a) => (a.operation === "guidance" ? "read" : a.operation === "reinforce" ? "write" : "bulk")),
  stigmergy_deposit: W, world_model: W, predictive_preload: W, self_assess: W,
  // Split by operation. The read (and plain write) modes are listed; any other mode, an
  // unknown one included, needs the destructive grant.
  memory_forget: rule((a) => (a.mode === "search" ? "read" : "forget")),
  data_sovereignty: rule((a) => (a.operation === "filter" ? "read" : a.operation === "tag" ? "write" : "forget")),
  memory_quarantine: rule((a) => (a.operation === "list" ? "read" : "quarantine")),
  // link and undo retire or restore memories by id, in any project.
  // history and candidates show memories: the same scope as recall.
  memory_supersede: rule((a) => (a.operation === "history" || a.operation === "candidates" ? "read" : "write"), (a) => (a.operation === "history" || a.operation === "candidates" ? "active" : "none"),
    (a) => a.operation !== "history" && a.operation !== "candidates"),
  memory_provenance: rule((a) => (a.operation === "trace" ? "read" : "write")),
  // resolve retires the losing memory by id, in any project.
  contradiction_check: rule((a) => (a.operation === "detect" ? "read" : "write"), "none", (a) => a.operation !== "detect"),
  memory_prune: rule((a) => (a.operation === "identify" || a.operation === "explain" ? "read"
    : a.operation === "execute" && a.dry_run !== false ? "read" : "bulk")),
  memory_consolidate: rule((a) => (a.operation === "weight" ? "read" : "bulk")),
  hippocampal_consolidation: rule((a) => (a.operation === "status" ? "read" : "bulk")),
  memory_organize: rule((a) => {
    if (a.operation === "traverse") return "read";
    if (a.operation === "link" || a.operation === "unlink") return "write";
    if (a.operation === "prune") return a.dry_run !== false ? "read" : "bulk";
    if (a.operation === "cluster") return a.action === "identify" || a.action === undefined ? "read" : a.action === "summarize" ? "write" : "bulk";
    return "admin";
  // Only cluster filters its search by `project`. traverse walks memory_links, link and
  // unlink take raw ids, and prune scrolls all of long_term, whatever `project` says, so
  // they have no project scope: a project-limited principal is refused them (graph_store
  // and graph_traverse are the project-scoped way to link and walk).
  }, (a: Args) => (a.operation === "cluster" ? "explicit" : "none"), clusterUnscoped),
  stigmergy_decay: rule("bulk"),
  // Identity and federation: who an agent is and which instances share memory.
  agent_identity: rule("admin"), nhi_lifecycle: rule("admin"), federation: rule("admin"), agent_dev_env: rule("admin"),
  // Agent tooling that records its own state (no memory text of its own).
  guardrail_proof: W, constitutional_monitor: W, constitutional_contract: W, time_travel: W, formal_verify: W,
  digital_twin: W, context_budget: W, red_team: W, task_specialization: W, cost_router: W, parl_coordinator: W,
  bft_consensus: W,
  agent_marketplace: rule((a) => (a.operation === "search" || a.operation === "list_installed" ? "read" : "admin")), micro_swarm: W, causal_debug: W, flow_debug: W, workflow_author: W,
  skill_discovery: W, multimodal_input: W, benchmark_suite: W, semantic_diff: W, workflow_optimizer: W,
  temporal_planner: W, meta_agent: W,
  // Sending a task (and the data in it) to another agent, or installing agents, is admin.
  a2a_protocol: rule((a) => (a.operation === "discover" ? "read" : a.operation === "delegate" ? "admin" : "write")),
};

/**
 * What a tool may do in team mode (docs/TEAM-MEMORY.md):
 *   guarded  every record it reads or writes goes through the one guard (src/visibility.ts)
 *   stdio    it also keeps state in the server's process or reads local files, so it serves
 *            only the one person of a stdio server, never callers of the bridge
 *   refused  it reads a record of everybody's changes
 * Every tool is listed (tests/visibility-coverage.test.ts); a tool missing here is refused.
 */
export type TeamUse = "guarded" | "stdio" | "refused";
const teamUse = (use: TeamUse, names: string): Array<[string, TeamUse]> => names.trim().split(/\s+/).map((n) => [n, use]);
export const TEAM_RULES: Readonly<Record<string, TeamUse>> = Object.fromEntries([
  ...teamUse("guarded", `
    memory_recall rag_search memory_trace memory_impact governance_report governance_gap_analysis compliance_dashboard
    graph_traverse graph_neighbors graph_path graph_query graph_time_travel stigmergy_sense process_query process_lookup process_validate
    memory_store memory_share graph_store memory_scratch pin_memory memory_promote memory_summarize memory_verify memory_boost
    episode learning procedure trajectory memory_trace_feedback benchmark stigmergy stigmergy_deposit self_assess
    memory_forget data_sovereignty memory_quarantine memory_supersede memory_provenance contradiction_check memory_prune memory_consolidate
    memory_organize stigmergy_decay red_team`),
  ...teamUse("stdio", `
    sessions_search sessions_list sessions_read session_recalled world_model predictive_preload hippocampal_consolidation
    agent_identity nhi_lifecycle federation agent_dev_env guardrail_proof constitutional_monitor constitutional_contract time_travel
    formal_verify digital_twin context_budget task_specialization cost_router parl_coordinator bft_consensus agent_marketplace micro_swarm
    causal_debug flow_debug workflow_author skill_discovery multimodal_input benchmark_suite semantic_diff workflow_optimizer
    temporal_planner meta_agent a2a_protocol`),
  ...teamUse("refused", "memory_journal"),
]);
/** Bridge routes that work on everybody's records at once. */
const TEAM_REFUSED_ROUTES: ReadonlySet<string> = new Set(["/memory/rollback"]);

/**
 * What a server that keeps shared memories only (BPM_SHARED_ONLY, src/shared-only.ts) still does,
 * for every caller: a person's key, the operator and the server's own session. Everything else
 * could bring in a text that nobody confirmed, so a new tool or route is closed until it is
 * listed here:
 *   memory_store         for a project only, checked before the text is used
 *   memory_share         sharing only
 *   memory_recall, rag_search, /person/read   reads: the words of a search, never kept as text
 *   /memory/change       what a person does with a shared memory, which stays shared
 *   /memory/quarantine   held shared memories, decided by a person who signed in (shared-only.ts typedText)
 * The others take no text. The scheduled workflows are closed as a whole (workflow-groups.ts):
 * they write new texts and notes with nobody there to confirm them.
 */
export const SHARED_ONLY_OPEN: ReadonlySet<string> = new Set([
  "memory_store", "memory_share", "memory_recall", "rag_search", "compliance_dashboard",
  "/person", "/person/read", "/person/rights", "/memory/change", "/memory/quarantine", "/metrics", "/governance/report",
]);

/** Why team mode refuses this request, or null. */
export function teamRefusal(principal: Principal, hasPerson: boolean, req: AccessRequest, sharedOnly = false): string | null {
  // A target is a tool or a route, with what it does behind a space.
  const [name] = req.target.split(" ");
  const use = name.startsWith("/") ? (TEAM_REFUSED_ROUTES.has(name) ? "refused" : "guarded") : Object.hasOwn(TEAM_RULES, name) ? TEAM_RULES[name] : "refused";
  if (use === "refused") return `${req.target} is not available in team mode`;
  if (sharedOnly && !SHARED_ONLY_OPEN.has(name)) return `${req.target} is not available on a server that keeps shared memories only`;
  if (use === "stdio" && principal.via !== "stdio") return `${req.target} is not available on the bridge in team mode`;
  if (use === "stdio" && !hasPerson) return `${req.target} needs a person in team mode`;
  // A workflow writes for its group, which can be everybody in a project.
  if (req.operation !== "read" && !hasPerson && !principal.group) return "no person is known for this caller: in team mode it can only read";
  return null;
}

export interface AccessRequest {
  operation: Operation;
  /** The tool or bridge route, for the refusal message and the audit record. */
  target: string;
  scope: ProjectScope;
  project?: string;
  includeAllProjects?: boolean;
  /** It may reach memories in any project: no project counts, and a write needs global_write. */
  unconfined?: boolean;
  /** It writes into "global" (a tool with no project scope that stamps the active project). */
  writesGlobal?: boolean;
  /** The handler checks the project: that of the one memory it is about. */
  ownRecord?: boolean;
  activeProject: string;
}

export function toolAccessRequest(tool: string, args: unknown, activeProject: string): AccessRequest {
  const a: Args = args && typeof args === "object" ? (args as Args) : {};
  const r = Object.hasOwn(TOOL_RULES, tool) ? TOOL_RULES[tool] : undefined;
  const operation: Operation = !r ? "admin" : typeof r.op === "function" ? r.op(a) : r.op;
  const unconfined = r?.unconfined?.(a) === true;
  // A tool that searches every project when no project is named (memory_organize cluster)
  // is an all-projects read, and its writes may land in "global".
  const allProjects = a.include_all_projects === true || (unconfined && r?.unconfined === clusterUnscoped) || r?.everyProject?.(a) === true;
  return {
    operation,
    target: tool,
    scope: !r ? "none" : typeof r.scope === "function" ? r.scope(a) : r.scope,
    // An empty project is the handlers' "use the active project", not a project named "".
    ...(typeof a.project === "string" && a.project !== "" && !unconfined ? { project: a.project } : {}),
    ...(allProjects ? { includeAllProjects: true } : {}),
    ...(unconfined ? { unconfined: true } : {}),
    ...(r?.writesInto && r.writesInto(a, activeProject) === "global" ? { writesGlobal: true } : {}),
    ...(r?.ownRecord ? { ownRecord: true } : {}),
    activeProject,
  };
}

export function projectMatches(pattern: string, project: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("*")) return project.startsWith(pattern.slice(0, -1));
  return pattern === project;
}

export interface AccessDecision {
  allowed: boolean;
  /** Grants the request needed (for the audit record). */
  needed: Operation[];
  reason?: string;
  /** The project the request acts in, when it has one. */
  project?: string;
}

const WRITES: ReadonlySet<Operation> = new Set(["write", "bulk", "forget"]);

/** The native grant check. Pure. */
export function authorize(principal: Principal, req: AccessRequest): AccessDecision {
  const needed: Operation[] = [req.operation];
  if (req.includeAllProjects) needed.push("all_projects");
  // A `project` argument counts only for a tool whose handler confines itself to it.
  const project = req.scope === "none" ? undefined : req.project ?? (req.scope === "active" ? req.activeProject : undefined);
  // global_write: a write into "global", or a forget or bulk edit that is not confined to
  // one other project (it can reach memories in "global").
  if (WRITES.has(req.operation) && (project === "global" || req.writesGlobal || (project === undefined && (req.operation !== "write" || req.unconfined)))) {
    needed.push("global_write");
  }
  const deny = (reason: string): AccessDecision => ({ allowed: false, needed, reason, ...(project ? { project } : {}) });
  if (principal.denyAll) return deny(principal.denyAll);
  for (const n of needed) {
    if (!principal.grants.has(n)) return deny(`principal "${principal.id}" has no "${n}" grant (${req.target}). ${principal.hint ?? POLICY_HINT}`);
  }
  const anyProject = principal.projects.includes("*");
  if (!anyProject && !req.ownRecord) {
    if (req.scope === "none") return deny(`principal "${principal.id}" is limited to projects ${principal.projects.join(", ")} and ${req.target} has no project scope`);
    if (req.includeAllProjects) return deny(`principal "${principal.id}" is limited to projects ${principal.projects.join(", ")}`);
    if (project === undefined) return deny(`principal "${principal.id}" is limited to projects ${principal.projects.join(", ")}: name one with project (${req.target})`);
    // "global" is the shared project: readable by everyone, writable with global_write (checked above).
    if (project !== "global" && !principal.projects.some((p) => projectMatches(p, project))) {
      return deny(`principal "${principal.id}" may not act in project ${JSON.stringify(project.slice(0, 80))} (${req.target})`);
    }
  }
  return { allowed: true, needed, ...(project ? { project } : {}) };
}
