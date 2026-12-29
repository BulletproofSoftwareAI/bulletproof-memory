// src/workflow-groups.ts: how the scheduled workflows work in team mode (docs/TEAM-MEMORY.md).
//
// A workflow is nobody's: it has no memories to see. With BPM_WORKFLOW_KEY it may ask this
// server for the closed list of calls below, and nothing else. Except for the group list and
// the numbers about the whole store, every call names one group of records (`Group` in
// visibility.ts), and for that call the server sees and writes this group's records only. Who
// owns a result and who sees it is decided here, never by the caller.
//
// The key can work with every group, one after the other. So whoever holds it (anyone
// who can edit an n8n workflow can use it) could read or change any person's memories: guard it
// like the operator's key. A list of groups and a page of records are put in the audit log first, and are not shown
// without that entry. A write, a move, a derived text and a tool call are logged when they ran: a tool's answer is
// withheld without the entry, the others say `audit_entry_missing`. A write that found its result there ("unchanged")
// changed nothing and has no entry.

import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { MIN_PRINCIPAL_KEY_CHARS, PERSON_ID, WORKFLOW_KEY_ENV, type Operation, type Principal } from "./access-control.js";
import { asSystem, groupKey, groupOf, withoutOwner, WORKFLOWS_OWNER, type Group, type TeamSettings } from "./visibility.js";
import { asRead, entryDigest, isUnfinished, UNFINISHED } from "./stored-text.js";
import { CONTENT_FREE, contentDigest, isMissingCollection, normalizePointId } from "./erasure.js";
import { beingDeleted } from "./deletion-note.js";
import { isRetired } from "./rollback.js";
import { WORKFLOW_SOURCES } from "./workflow-results.js";
import type { Reply } from "./person-routes.js";

type Payload = Record<string, unknown>;
type Point = { id: string | number; payload?: Payload };
const DAY = 86_400_000;

// ── The key ─────────────────────────────────────────────────────────────────

export interface WorkflowKey { matches: (presented: unknown) => boolean; problem?: string }

/** The workflows' key. One that is missing, short or also used for something else works for nothing. */
export function workflowKey(value: string | undefined, others: ReadonlyArray<{ name: string; value: string | Buffer | undefined }>): WorkflowKey {
  const none = (problem?: string): WorkflowKey => ({ matches: () => false, ...(problem ? { problem } : {}) });
  if (!value) return none();
  if (value.length < MIN_PRINCIPAL_KEY_CHARS) return none(`${WORKFLOW_KEY_ENV} is shorter than ${MIN_PRINCIPAL_KEY_CHARS} characters; the workflows cannot use it`);
  const key = Buffer.from(value, "utf8");
  const same = others.find((o) => o.value !== undefined && o.value.length > 0 && Buffer.from(o.value as string).equals(key));
  if (same) return none(`${WORKFLOW_KEY_ENV} equals ${same.name}; the workflows cannot use it`);
  return {
    matches: (presented) => {
      const given = Buffer.from(typeof presented === "string" ? presented : "", "utf8"), long = given.length === key.length;
      return timingSafeEqual(long ? given : key, key) && long;
    },
  };
}

// ── What it opens ───────────────────────────────────────────────────────────

export const WORKFLOW_PATHS: readonly string[] = Object.freeze([
  "/workflow/groups", "/workflow/read", "/workflow/write", "/workflow/system", "/memory/move", "/memory/derive", "/tools/call",
]);
/** What a workflow may do to the records of its group. Not: quarantine, rollback, administration. */
const ACTING: ReadonlySet<Operation> = new Set<Operation>(["read", "write", "verify", "forget", "bulk", "global_write", "all_projects"]);
/** The caller before it names a group: it sees nothing. */
export const WORKFLOWS: Principal = Object.freeze({ id: WORKFLOWS_OWNER, via: "bridge" as const, grants: new Set<Operation>(), projects: [] });
const actingFor = (group: Group): Principal => ({ id: WORKFLOWS_OWNER, via: "bridge", grants: ACTING, projects: ["*"], group });

/** Collections a workflow may read. */
export const READABLE = [
  "claude_memories", "memories_warm", "memories_cold", "learnings", "episodes", "audit_log", "benchmark_runs",
  "agent_identities", "nhi_lifecycle", "trajectories", "session_recordings", "discovered_skills",
] as const;

const id = z.string().max(64).regex(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{1,19})$/i);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const count = z.number().int().min(0);
const amount = z.number().finite();
const time = z.string().max(40).regex(/^(\d{4}-\d{2}-\d{2}([T ][0-9:.]+(Z|[+-]\d{2}:?\d{2})?)?)?$/);
const words = (max: number) => z.string().min(1).max(max);
const run = { workflow: words(120), version: z.string().min(1).max(20).regex(/^[0-9A-Za-z.+-]+$/) };

/** Only a group written the way groupOf writes it: two names for one group would get around the comparison. */
export const GroupSchema = z.strictObject({
  kind: z.enum(["owner", "readers"]), owner: z.string().regex(PERSON_ID).nullable(), assurance: z.enum(["self-declared", "verified"]),
  visibility: z.enum(["private", "project"]), project: z.string().min(1).max(256).nullable(),
}).refine((g) => {
  const its = groupOf(g.kind, { owner: g.owner ?? (g.visibility === "project" ? WORKFLOWS_OWNER : null), owner_assurance: g.assurance, visibility: g.visibility, project: g.project });
  return its !== null && groupKey(its) === groupKey(g);
});
const GroupsSchema = z.strictObject({ kind: z.enum(["owner", "readers"]), collections: z.array(z.enum(READABLE)).min(1).max(READABLE.length) });
const ReadSchema = z.strictObject({ ...run, group: GroupSchema, collection: z.enum(READABLE), limit: z.number().int().min(1).max(500), offset: z.union([id, z.number().int().min(0)]).optional() });

// ── What it may write ───────────────────────────────────────────────────────

interface Source { id: string; payload: Payload }
interface Write {
  /** Where the record goes, and the collection its sources come from. */
  to: string; from: string; sources: [min: number, max: number];
  fields: z.ZodType;
  /** What makes two records the same one within a group; a later one replaces it, or the first one stays. */
  key: (f: any, sources: Source[], now: Date) => unknown[]; repeat: "replace" | "keep";
  text: (f: any, sources: Source[], group: Group) => string;
  record: (f: any, sources: Source[], group: Group, now: string) => Payload;
}
const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const said = (v: unknown, otherwise = ""): string => (typeof v === "string" && v !== "" ? v : otherwise);
/** What a trajectory says: the server writes a trace, a task_description and an outcome; older records have a list, a task and a status. */
const chainOf = (p: Payload): string[] => [p.tools_used, (Array.isArray(p.execution_trace) ? p.execution_trace : []).map((s: any) => s?.tool)]
  .map((v) => list(v).filter((x) => x !== "")).find((l) => l.length > 0) ?? [];
const taskOf = (p: Payload): string => said(p.task, said(p.task_description)).slice(0, 200);
const succeeded = (p: Payload): boolean => (p.status ? p.status === "completed" : (p.outcome as any)?.success === true);
const day = (now: Date): string => now.toISOString().slice(0, 10);

/** The reports of the workflows about one group. Numbers, dates and ids: a text has no place in them. */
export const REPORTS = [
  "CONTRADICTION_CHECK_CYCLE", "MEMORY_ORGANIZE", "MEMORY_VERIFY_SWEEP", "CONFLICT_RESOLUTION_CYCLE", "MEMORY_PRUNED_BATCH",
  "PERMISSION_REVIEW", "SELF_ASSESSMENT_WEEKLY", "HOT_REHYDRATION", "TIER_TRANSFER",
] as const;
const figure = z.union([amount, z.boolean(), z.null(), id, z.array(id).max(200)]);
const name = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
const figures = z.record(name, z.union([figure, z.record(name, amount)])).refine((d) => Object.keys(d).length <= 30);
/** The dimensions of a benchmark run; the last two are the names that older copies of the workflow send. */
const METRICS = [
  "completion_rate", "steps_to_completion", "cost_per_task", "error_rate", "governance_compliance", "memory_utilization", "time_to_completion_ms",
  "avg_steps", "avg_cost",
] as const;
const auditEntry = (action: string, details: Payload, now: string): Payload => ({ action, timestamp: now, session_id: "n8n-workflow", sensitivity: "internal", details, [CONTENT_FREE]: true });

const WRITES: Readonly<Record<string, Write>> = Object.freeze({
  error_pattern: {
    to: "causal_analysis", from: "audit_log", sources: [2, 500], repeat: "replace",
    fields: z.strictObject({ action: words(200), error_pattern: words(200), occurrences: count, first_seen: time, last_seen: time }),
    key: (f) => [f.action, f.error_pattern], text: (f) => `error pattern: ${f.action} ${f.error_pattern}`,
    record: (f, _s, group, now) => ({
      analysis_type: "error_pattern", ...f, affected_projects: group.project ? [group.project] : [],
      severity: f.occurrences >= 10 ? "high" : f.occurrences >= 5 ? "medium" : "low", created_at: now, source: "auto_audit_extraction",
    }),
  },
  predictive_pattern: {
    to: "predictive_patterns", from: "trajectories", sources: [1, 500], repeat: "replace",
    fields: z.strictObject({
      trigger_context: words(200), occurrence_count: count, success_rate: amount.min(0).max(1),
      top_tools: z.array(z.strictObject({ tool: words(200), frequency: count })).max(5),
      top_decisions: z.array(z.strictObject({ decision: words(80), frequency: count })).max(3),
    }),
    key: (f) => [f.trigger_context], text: (f) => `predictive pattern: ${f.trigger_context}`,
    record: (f, _s, _g, now) => ({ ...f, updated_at: now }),
  },
  world_model: {
    to: "world_model", from: "audit_log", sources: [1, 500], repeat: "replace",
    fields: z.strictObject({ last_activity: time, activity_count: count, recent_actions: z.array(words(200)).max(5) }),
    key: () => [], text: (f, _s, group) => `project ${group.project ?? "unknown"} ${f.recent_actions.join(", ")}`,
    record: (f, _s, group, now) => ({ entity_type: "project", entity_id: group.project ?? "unknown", name: group.project ?? "unknown", ...f, updated_at: now, source: "auto_audit_sync" }),
  },
  lifecycle: {
    to: "nhi_lifecycle", from: "agent_identities", sources: [1, 1], repeat: "replace",
    fields: z.strictObject({ lifecycle_status: z.enum(["active", "inactive", "dormant"]), weekly_actions: count, monthly_actions: count, last_action: z.string().max(200).nullable(), last_active: time.nullable() }),
    key: (_f, [s]) => [s.id], text: (f, [s]) => `NHI lifecycle: ${said(s.payload.name, "unknown")} status=${f.lifecycle_status} weekly=${f.weekly_actions}`,
    record: (f, [s], _g, now) => ({ identity_id: s.id, name: said(s.payload.name, "unknown"), ...f, assessed_at: now, source: "auto_lifecycle_tracker" }),
  },
  identity: {
    to: "agent_identities", from: "audit_log", sources: [1, 500], repeat: "keep",
    fields: z.strictObject({ name: words(200), first_seen: time, last_seen: time, action_count: count }),
    key: (f) => [f.name], text: (f, _s, group) => `agent identity: ${f.name} projects=${group.project ?? ""}`,
    record: (f, _s, group, now) => ({ ...f, agent_type: "discovered", projects: group.project ? [group.project] : [], registered_at: now, source: "auto_audit_discovery" }),
  },
  skill: {
    to: "discovered_skills", from: "trajectories", sources: [3, 500], repeat: "keep",
    fields: z.strictObject({ pattern: words(1200), tool_sequence: z.array(words(200)).min(1).max(5), occurrence_count: count }),
    key: (f) => [f.pattern], text: (f) => f.pattern,
    record: (f, sources, _g, now) => ({ ...f, example_trajectories: sources.slice(0, 5).map((s) => s.id), proposed_at: now, status: "proposed", source: "auto-discovered" }),
  },
  // Copies of the source's own fields: the caller only says which one.
  recording: {
    to: "session_recordings", from: "episodes", sources: [1, 1], repeat: "keep", fields: z.strictObject({}),
    key: (_f, [s]) => [s.id],
    text: (_f, [s], group) => `session recording: ${said(s.payload.task)} project=${group.project ?? "unknown"} tools=${list(s.payload.tools_used).join(",")}`,
    record: (_f, [s], _g, now) => ({
      source_episode_id: s.id, task: said(s.payload.task), status: said(s.payload.status, "unknown"), started_at: said(s.payload.started_at),
      tools_used: list(s.payload.tools_used), files_modified: list(s.payload.files_modified), agents_invoked: list(s.payload.agents_invoked),
      recorded_at: now, source: "auto_episode_sync",
    }),
  },
  trail: {
    to: "pheromone_trails", from: "trajectories", sources: [1, 1], repeat: "keep", fields: z.strictObject({}),
    key: (_f, [s]) => [s.id], text: (_f, [s]) => `${chainOf(s.payload).join(" -> ")} for ${taskOf(s.payload)}`,
    record: (_f, [s], _g, now) => ({
      tool_chain: chainOf(s.payload), task_context: taskOf(s.payload), pheromone_strength: succeeded(s.payload) ? 1 : 0.3,
      reinforcement_count: 1, created_at: now, last_reinforced: now, source: "auto_trajectory",
    }),
  },
  benchmark_regression: {
    to: "audit_log", from: "benchmark_runs", sources: [2, 2], repeat: "keep",
    fields: z.strictObject({ regressions: z.array(z.strictObject({ metric: z.enum(METRICS), current: amount, previous: amount, change_pct: amount })).min(1).max(METRICS.length) }),
    key: (_f, sources) => sources.map((s) => s.id), text: () => "benchmark regression",
    record: (f, [latest, previous], _g, now) => auditEntry("BENCHMARK_REGRESSION", { ...f, latest_run: latest.id, previous_run: previous.id }, now),
  },
  consolidation_cycle: {
    to: "consolidation_cycles", from: "episodes", sources: [0, 0], repeat: "replace",
    fields: z.strictObject({ episodes_reviewed: count, transferred_to_warm: count, pruned: count, failed: count }),
    key: (_f, _s, now) => [day(now)], text: () => "consolidation cycle",
    record: (f, _s, _g, now) => ({ timestamp: now, ...f, status: f.failed > 0 ? "completed_with_failures" : "completed" }),
  },
  report: {
    to: "audit_log", from: "audit_log", sources: [0, 0], repeat: "replace",
    fields: z.strictObject({ action: z.enum(REPORTS), details: figures }),
    key: (f, _s, now) => [f.action, day(now)], text: (f) => f.action,
    record: (f, _s, _g, now) => auditEntry(f.action, f.details, now),
  },
});
/** The one change to a memory in place: a mark that it may conflict with another one. */
const TagSchema = z.strictObject({ action: z.enum(["tag_outdated", "tag_duplicate", "tag_conflict"]), confidence: z.enum(["medium", "high"]) });
const FOR_READERS: readonly string[] = ["tag_conflict", "report"];
/** Where the kinds above are stored. */
export const WRITE_TARGETS: readonly string[] = [...new Set(Object.values(WRITES).map((w) => w.to))];
export const WRITE_KINDS: readonly string[] = [...Object.keys(WRITES), "tag_conflict"];
const WriteSchema = z.strictObject({
  ...run, group: GroupSchema, kind: z.string().refine((k) => WRITE_KINDS.includes(k)), fields: z.unknown(),
  sources: z.array(z.strictObject({ id, digest })).max(500).refine((all) => new Set(all.map((s) => normalizePointId(s.id))).size === all.length),
});

// ── The tools it may call for a group ───────────────────────────────────────

/** Tool arguments, word for word what the workflows need. `prune` only proposes: dry_run cannot be turned off. */
const TOOLS: Readonly<Record<string, z.ZodType>> = Object.freeze({
  contradiction_check: z.strictObject({ operation: z.literal("detect"), content: words(20_000) }),
  memory_verify: z.strictObject({ memory_id: id, collection: z.literal("memories_warm").optional() }),
  memory_organize: z.union([
    z.strictObject({ operation: z.literal("cluster"), query: words(500) }),
    z.strictObject({ operation: z.literal("prune"), criteria: z.strictObject({ older_than_days: amount.min(1), score_below: amount.optional(), access_count_below: amount.optional() }) }),
  ]),
  self_assess: z.strictObject({ operation: z.literal("assess"), task_type: words(100) }),
});
const ToolSchema = z.strictObject({ ...run, group: GroupSchema, tool: z.string().refine((t) => Object.hasOwn(TOOLS, t)), args: z.unknown() });

// ── Numbers about the whole store ───────────────────────────────────────────

export const SYSTEM_JOBS = ["red_team", "compliance", "formal_verify", "run_failed"] as const;
const SystemSchema = z.discriminatedUnion("job", [
  z.strictObject({ ...run, job: z.literal("red_team") }), z.strictObject({ ...run, job: z.literal("compliance") }), z.strictObject({ ...run, job: z.literal("formal_verify") }),
  z.strictObject({ ...run, job: z.literal("run_failed"), step: words(120).regex(/^[\w .:()-]+$/), failed_groups: count, groups: count }),
]);

// ── The calls ───────────────────────────────────────────────────────────────

export interface WorkflowDeps {
  team: TeamSettings;
  /** The people the access policy names. */
  people: ReadonlySet<string>;
  /** Run as this principal: the store then shows and takes only what it sees. */
  as: <T>(principal: Principal, fn: () => Promise<T>) => Promise<T>;
  /** Why this principal may not do it, or null (the broker is asked too). */
  refusal: (principal: Principal, operation: Operation, target: string) => Promise<string | null>;
  /** One request to the store, as the current principal. */
  store: (method: string, path: string, body?: unknown) => Promise<unknown>;
  getPoint: (collection: string, id: string) => Promise<unknown>;
  storePoint: (collection: string, id: string, vector: number[], payload: Payload) => Promise<unknown>;
  changePayload: (collection: string, id: string, fields: Payload, only: Payload) => Promise<unknown>;
  generateEmbedding: (text: string) => Promise<number[] | null>;
  audit: (action: string, details: Payload, project?: string) => Promise<unknown>;
  log: (err: unknown) => void;
  /** The bodies of /memory/move, /memory/derive and /tools/call, shared with the other keys. */
  move: (principal: Principal, body: unknown, note: Payload) => Promise<Reply>;
  derive: (principal: Principal, body: unknown, note: Payload, fixedId: (kind: string, sources: ReadonlyArray<{ id: string; content_sha256: string }>) => string) => Promise<Reply>;
  tool: (name: string, args: unknown) => Promise<Reply>;
  system: Readonly<Record<"red_team" | "compliance" | "formal_verify", () => Promise<{ action: string; details: Payload }>>>;
}

const invalid = (error: z.ZodError): Reply => ({ status: 400, json: { error: `Invalid request: ${error.issues.map((i) => i.path.join(".") || i.code).slice(0, 5).join(", ")}` } });
const refused = (error: string, status = 403): Reply => ({ status, json: { error } });

/** Whether workflows work for this group: not for somebody who left the policy, and not for memories nobody can see. */
export function isActive(g: Group, team: TeamSettings, people: ReadonlySet<string>): boolean {
  if (g.owner === null) return g.visibility === "project" || team.unownedOwner !== undefined;
  return people.size === 0 || people.has(g.owner) || g.owner === team.person?.id || g.owner === team.unownedOwner;
}
/** The same record gets the same id, so a run that is repeated writes nothing twice. */
export function recordId(kind: string, g: Group, key: readonly unknown[]): string {
  const h = createHash("sha256").update(JSON.stringify(["workflow", kind, groupKey(g), key])).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
const isLeftOut = (p: Payload): boolean => isRetired(p) || p.quarantine_status === "quarantined" || isUnfinished(p);
/** What workflows note about their own calls is not a person's activity. */
const isOwnNote = (collection: string, p: Payload): boolean => collection === "audit_log" && said(p.action).startsWith("workflow_");
const noteOf = (g: Group): Payload => ({ principal: WORKFLOWS_OWNER, group: g });

export async function answerWorkflow(deps: WorkflowDeps, path: string, body: unknown): Promise<Reply> {
  if (!WORKFLOW_PATHS.includes(path)) return refused(`AccessDenied: ${WORKFLOW_KEY_ENV} is not for this call`);
  if (!deps.team.team) return refused(`${WORKFLOW_KEY_ENV} works in team mode only`, 409);
  if (deps.team.problem) return refused(`Nothing was done: ${deps.team.problem}`, 409);
  if (deps.team.sharedOnly) return refused("AccessDenied: no workflow works on a server that keeps shared memories only");
  if (path === "/workflow/groups") return listGroups(deps, body);
  if (path === "/workflow/system") return systemJob(deps, body);
  const group = GroupSchema.safeParse((body as { group?: unknown } | null)?.group);
  if (!group.success) return refused("Invalid request: group", 400);
  if (!isActive(group.data, deps.team, deps.people)) return refused("AccessDenied: no workflow works for this group");
  const principal = actingFor(group.data);
  return deps.as(principal, () => {
    const { group: _group, ...rest } = body as Payload, note = noteOf(group.data);
    switch (path) {
      case "/workflow/read": return readGroup(deps, body);
      case "/workflow/write": return writeRecord(deps, principal, body);
      case "/tools/call": return callTool(deps, body);
      // They move and replace: that is work for one owner.
      default: if (group.data.kind !== "owner") return Promise.resolve(refused("AccessDenied: this call needs an owner group"));
        return path === "/memory/move" ? deps.move(principal, rest, note)
          // The id says which texts it was made from: a source that was corrected since needs a new text, and never goes for the old one.
          : deps.derive(principal, rest, note, (kind, sources) => recordId(kind, group.data, sources.map((s) => `${normalizePointId(s.id)} ${s.content_sha256}`).sort()));
    }
  });
}

async function listGroups(deps: WorkflowDeps, body: unknown): Promise<Reply> {
  const parsed = GroupsSchema.safeParse(body);
  if (!parsed.success) return invalid(parsed.error);
  const { kind, collections } = parsed.data, found = new Map<string, { group: Group; counts: Record<string, number> }>();
  let without = 0;
  // About nobody in particular, so the entry has no owner, like those of systemJob.
  const entry = await deps.as(WORKFLOWS, () => deps.audit("workflow_groups", { principal: WORKFLOWS_OWNER, kind, collections }));
  if (!entry) return refused(NOT_ON_RECORD, 502);
  const wanted = ["owner", "owner_assurance", "visibility", "project", "status", "retired_by_rollback", "quarantine_status", UNFINISHED, ...(collections.includes("audit_log") ? ["action"] : [])];
  for (const collection of new Set(collections)) {
    for (let offset: unknown; ;) {
      const request = { limit: 1000, with_payload: wanted, with_vector: false, ...(offset === undefined ? {} : { offset }) };
      const answer = await asSystem(() => deps.store("POST", `/collections/${collection}/points/scroll`, request))
        .catch((err: unknown) => { if (isMissingCollection(err)) return { result: { points: [] } }; throw err; }) as { result?: { points?: Point[]; next_page_offset?: unknown } };
      for (const p of answer.result?.points ?? []) {
        if (isLeftOut(p.payload ?? {}) || isOwnNote(collection, p.payload ?? {})) continue;
        const group = groupOf(kind, p.payload);
        if (!group) { without++; continue; }
        const key = groupKey(group), entry = found.get(key) ?? { group, counts: {} };
        entry.counts[collection] = (entry.counts[collection] ?? 0) + 1;
        found.set(key, entry);
      }
      offset = answer.result?.next_page_offset ?? undefined;
      if (offset === undefined) break;
    }
  }
  const all = [...found.values()], groups = all.filter((g) => isActive(g.group, deps.team, deps.people));
  // Another order every day: when a limit ends a run early, it is not always the same people who miss out.
  const today = Math.floor(Date.now() / DAY), place = (g: Group): string => createHash("sha256").update(`${today} ${groupKey(g)}`).digest("hex");
  groups.sort((a, b) => (place(a.group) < place(b.group) ? -1 : 1));
  return { status: 200, json: { groups, inactive: all.length - groups.length, without_group: without } };
}

const NOT_ON_RECORD = "Nothing is shown: the audit log did not take the entry about this call";

async function readGroup(deps: WorkflowDeps, body: unknown): Promise<Reply> {
  const parsed = ReadSchema.safeParse(body);
  if (!parsed.success) return invalid(parsed.error);
  const { group, collection, limit, offset, workflow, version } = parsed.data;
  // Every page, wherever it starts. What cannot be put on record is not read.
  const entry = await deps.audit("workflow_read", { ...noteOf(group), collection, ...(offset === undefined ? {} : { offset }), workflow, version }, group.project ?? undefined);
  if (!entry) return refused(NOT_ON_RECORD, 502);
  const answer = await deps.store("POST", `/collections/${collection}/points/scroll`, { limit, with_payload: true, with_vector: false, ...(offset === undefined ? {} : { offset }) })
    .catch((err: unknown) => { if (isMissingCollection(err)) return { result: { points: [] } }; throw err; }) as { result?: { points?: Point[]; next_page_offset?: unknown } };
  const page = (answer.result?.points ?? []).filter((p) => !isLeftOut(p.payload ?? {}) && !isOwnNote(collection, p.payload ?? {}));
  const going = await beingDeleted((c, ids) => getPoints(deps, c, ids), page);
  const records = page.filter((p) => !going.has(p)).map((p) => {
    const payload = p.payload ?? {};
    return { id: p.id, digest: entryDigest(payload), ...(typeof payload.content === "string" ? { content_sha256: contentDigest(payload) } : {}), payload: withoutOwner(payload) };
  });
  // A page can be shorter than asked for; only a missing next_offset means the end.
  return { status: 200, json: { records, next_offset: answer.result?.next_page_offset ?? null } };
}

async function getPoints(deps: WorkflowDeps, collection: string, ids: readonly string[]): Promise<Point[]> {
  if (ids.length === 0) return [];
  const answer = await deps.store("POST", `/collections/${collection}/points`, { ids, with_payload: true, with_vector: false })
    .catch((err: unknown) => { if (isMissingCollection(err)) return { result: [] }; throw err; }) as { result?: Point[] };
  return answer.result ?? [];
}

/** The sources as they are now, in the order asked for. null when one is gone, held, being deleted, changed or in another group. */
async function readSources(deps: WorkflowDeps, collection: string, asked: ReadonlyArray<{ id: string; digest: string }>): Promise<Source[] | null> {
  const found = new Map((await getPoints(deps, collection, asked.map((s) => s.id))).map((p) => [normalizePointId(p.id), p]));
  const sources: Point[] = [];
  for (const s of asked) {
    const p = found.get(normalizePointId(s.id));
    if (!p?.payload || isLeftOut(p.payload) || entryDigest(p.payload) !== s.digest) return null;
    sources.push(p);
  }
  if ((await beingDeleted((c, ids) => getPoints(deps, c, ids), sources)).size > 0) return null;
  return sources.map((p) => ({ id: normalizePointId(p.id), payload: p.payload! }));
}

async function withVector(deps: WorkflowDeps, collection: string, key: string): Promise<{ payload: Payload; vector: number[] } | null> {
  const answer = await deps.store("POST", `/collections/${collection}/points`, { ids: [key], with_payload: true, with_vector: true })
    .catch((err: unknown) => { if (isMissingCollection(err)) return {}; throw err; }) as { result?: Array<Point & { vector?: unknown }> };
  const p = answer.result?.[0];
  return p?.payload && Array.isArray(p.vector) ? { payload: p.payload, vector: p.vector as number[] } : null;
}

/** Whether every source of this record is still in the group and in use, whatever its text is now. */
async function stillThere(deps: WorkflowDeps, collection: string, record: Payload): Promise<boolean> {
  const ids = list(record[WORKFLOW_SOURCES]), found = await getPoints(deps, collection, ids);
  return ids.length > 0 && found.length === ids.length && !found.some((p) => isLeftOut(p.payload ?? {})) && (await beingDeleted((c, all) => getPoints(deps, c, all), found)).size === 0;
}

async function writeRecord(deps: WorkflowDeps, principal: Principal, body: unknown): Promise<Reply> {
  const parsed = WriteSchema.safeParse(body);
  if (!parsed.success) return invalid(parsed.error);
  const { group, kind, sources: asked, workflow, version } = parsed.data;
  if (group.kind !== "owner" && !FOR_READERS.includes(kind)) return refused("AccessDenied: this kind needs an owner group");
  const why = await deps.refusal(principal, "write", `/workflow/write ${kind}`);
  if (why) return refused(`AccessDenied: ${why}`);
  const done = async (result: string, more: Payload = {}): Promise<Reply> => {
    const entry = await deps.audit("workflow_write", { ...noteOf(group), kind, result, ...more, source_count: asked.length, workflow, version }, group.project ?? undefined);
    return { status: 200, json: { result, ...more, ...(entry ? {} : { audit_entry_missing: true }) } };
  };
  if (kind === "tag_conflict") return tagConflict(deps, parsed.data, done);

  const w = WRITES[kind], fields = w.fields.safeParse(parsed.data.fields);
  if (!fields.success) return invalid(fields.error);
  if (asked.length < w.sources[0] || asked.length > w.sources[1]) return refused("Invalid request: sources", 400);
  const before = await readSources(deps, w.from, asked);
  if (!before) return done("refused");
  const now = new Date(), key = recordId(kind, group, w.key(fields.data, before, now));
  const exists = async (collection: string): Promise<boolean> => Boolean(await deps.getPoint(collection, key));
  if (w.repeat === "keep" && await exists(w.to)) return { status: 200, json: { result: "unchanged", id: key } };
  if (await exists("memory_quarantine")) return done("held", { id: key });
  const vector = await deps.generateEmbedding(w.text(fields.data, before, group).slice(0, 6000));
  if (!vector) return refused("Nothing was stored: the embedding model gave no answer", 502);
  const earlier = w.repeat === "replace" ? await withVector(deps, w.to, key) : null;
  // The embedding took time: a source that was changed or deleted meanwhile must not come back in a result.
  const sources = await readSources(deps, w.from, asked);
  if (!sources) return done("refused");
  await deps.storePoint(w.to, key, vector, {
    ...w.record(fields.data, sources, group, now.toISOString()), ...(group.project ? { project: group.project } : {}),
    // The audit log has numbers and ids only. Everywhere else the source's words may be in it (workflow-results.ts).
    ...(sources.length > 0 && w.to !== "audit_log" ? { [WORKFLOW_SOURCES]: sources.map((s) => s.id) } : {}),
  });
  const orLog = <T>(what: Promise<T>, otherwise: T): Promise<T> => what.catch((err: unknown) => { deps.log(err); return otherwise; });
  // The write screen may have held it; an earlier record is then still in its place. null: the store did not say.
  const landed = await orLog(exists("memory_quarantine").then((held) => (held ? "memory_quarantine" : w.to)), null);
  // A delete that began after the last look does not know this record: it is taken back. So is one whose sources cannot be looked at.
  if (landed !== null && await orLog(readSources(deps, w.from, asked), null)) return done(landed === w.to ? "stored" : "held", { id: key });
  // The earlier one comes back when a source was only edited, not when one of its own is gone.
  const back = landed === w.to && earlier !== null && await orLog((async () => {
    if (!await stillThere(deps, w.from, earlier.payload)) return false;
    await deps.storePoint(w.to, key, earlier.vector, earlier.payload);
    return stillThere(deps, w.from, earlier.payload);
  })(), false);
  if (back) return done("refused");
  const left: Array<{ collection: string; id: string }> = [];
  for (const collection of landed === null ? [w.to, "memory_quarantine"] : [landed]) if (!await takeBack(deps, collection, key)) left.push({ collection, id: key });
  if (left.length === 0) return done("refused");
  const { json } = await done("left_behind", { left });
  const { result: _result, ...rest } = json as Payload;
  return { status: 502, json: { error: "A source was changed or could not be read while the record was stored, and the record could not be removed: it may repeat words of a deleted or private memory. Remove it by hand.", ...rest } };
}

const TRIES = 3, WAIT_MS = 200;
/** Removes a record and looks whether it is gone, several times: nobody comes back for it later. */
async function takeBack(deps: WorkflowDeps, collection: string, key: string): Promise<boolean> {
  for (let n = 1; ; n++) {
    try {
      await deps.store("POST", `/collections/${collection}/points/delete?wait=true`, { points: [key] });
      if (!await deps.getPoint(collection, key)) return true;
    } catch (err) {
      if (isMissingCollection(err)) return true;
      deps.log(err);
    }
    if (n === TRIES) { deps.log(new Error(`${collection}/${key} could not be removed: it may repeat words of a deleted or private memory`)); return false; }
    await new Promise((r) => setTimeout(r, n * WAIT_MS));
  }
}

async function tagConflict(deps: WorkflowDeps, req: z.infer<typeof WriteSchema>, done: (result: string, more?: Payload) => Promise<Reply>): Promise<Reply> {
  const fields = TagSchema.safeParse(req.fields);
  if (!fields.success) return invalid(fields.error);
  if (req.sources.length < 1 || req.sources.length > 2) return refused("Invalid request: sources", 400);
  const sources = await readSources(deps, "claude_memories", req.sources);
  if (!sources) return done("refused");
  const [memory, related] = sources, { action, confidence } = fields.data;
  await deps.changePayload("claude_memories", memory.id, {
    conflict_status: action, conflict_reason: related ? `${action}: compare with ${related.id}` : action, conflict_related_id: related?.id ?? null,
    conflict_detected_at: new Date().toISOString(), conflict_confidence: confidence,
  }, asRead(memory.payload));
  const after = (await getPoints(deps, "claude_memories", [memory.id]))[0]?.payload;
  return done(after?.conflict_status === action ? "tagged" : "refused", { memory_id: memory.id });
}

async function callTool(deps: WorkflowDeps, body: unknown): Promise<Reply> {
  const parsed = ToolSchema.safeParse(body);
  if (!parsed.success) return invalid(parsed.error);
  const { group, tool, workflow, version } = parsed.data, args = TOOLS[tool].safeParse(parsed.data.args);
  if (!args.success) return invalid(args.error);
  const reply = await deps.tool(tool, args.data);
  const failed = reply.status !== 200 || (reply.json as { isError?: unknown } | null)?.isError === true;
  const entry = await deps.audit("workflow_tool", { ...noteOf(group), tool, result: failed ? "failed" : "done", workflow, version }, group.project ?? undefined);
  return entry ? reply : refused(NOT_ON_RECORD, 502);
}

async function systemJob(deps: WorkflowDeps, body: unknown): Promise<Reply> {
  const parsed = SystemSchema.safeParse(body);
  if (!parsed.success) return invalid(parsed.error);
  const { job, workflow, version } = parsed.data;
  // Without a group this principal sees nothing and owns nothing: the entry has no owner.
  return deps.as(WORKFLOWS, async () => {
    const { action, details } = parsed.data.job === "run_failed"
      ? { action: "WORKFLOW_RUN_FAILED", details: { step: parsed.data.step, failed_groups: parsed.data.failed_groups, groups: parsed.data.groups } }
      : await deps.system[parsed.data.job]();
    const entry = await deps.audit(action, { ...details, principal: WORKFLOWS_OWNER, workflow, version });
    return entry ? { status: 200, json: { result: "stored", job, details } } : refused("The report could not be stored; the server's log has the reason", 502);
  });
}
