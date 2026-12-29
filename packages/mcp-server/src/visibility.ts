// src/visibility.ts: whose memories a caller sees (docs/TEAM-MEMORY.md).
//
// A memory has an owner (a person) and a visibility:
//
//   private   hidden from teammates. The default, and what an unknown value means.
//   project   the people of its project see it.
//
// The rule is `canSee`. It is applied in one place, `guardedQdrant`, which every Qdrant
// request of the server goes through, so a new tool cannot forget it: reads return only
// what the caller sees, and a write reaches only that. In team mode a request this module
// does not know is refused. The cold tier in Postgres applies the same rule to its rows.
//
// Outside team mode (no person is configured) requests are sent as they are. Only a
// private memory that has an owner is left out of the answers: nobody is known to be them.

import { AsyncLocalStorage } from "node:async_hooks";
import { OPERATOR_PRINCIPAL, PERSON_ID, projectMatches, type Principal } from "./access-control.js";

/** What "private" promises, said where people decide (tests/private-wording.test.ts). */
export const PRIVATE_MEANS = "Private means hidden from teammates, not encrypted: whoever runs the memory server, and anyone with the store's keys or a backup, can read it.";

/** The words of the core event format: "verified" where a server signed the person in. */
export type Assurance = "self-declared" | "verified";
export interface Person { id: string; assurance: Assurance }

export interface Viewer {
  team: boolean;
  person: Person | null;
  /** Project patterns of the caller (access-control.ts). */
  projects: readonly string[];
  /** Who sees the memories that have no owner. Nobody when unset. */
  unownedOwner?: string;
  /** Upkeep that has to see every record, and shows none of them (asSystem). */
  system?: true;
  /** A workflow at work on one group: it sees the records of exactly this group, and nothing else. */
  group?: Group;
  /** The server keeps memories that are shared with a project, and no others (shared-only.ts). */
  sharedOnly?: true;
}
type Payload = Record<string, unknown>;

/**
 * The records a workflow may handle together (workflow-groups.ts).
 *
 *   owner     same owner, assurance, visibility and project. For work that writes, moves or
 *             replaces: its result belongs to the same person and is seen by the same people.
 *   readers   the same people see them: one person's private memories, or everything that is
 *             shared with one project, whoever wrote it. Only for finding and marking conflicts.
 *
 * Fields that a kind does not look at have a fixed value, so equal groups have equal fields.
 */
export interface Group {
  kind: "owner" | "readers";
  /** null: the memories without an owner, and in a readers group what is shared with a project. */
  owner: string | null;
  assurance: Assurance;
  visibility: "private" | "project";
  project: string | null;
}
/** Owner of what a workflow notes for everyone in a project. Not a valid person id: nobody can be it. */
export const WORKFLOWS_OWNER = "_workflows";

export interface TeamSettings { team: boolean; person: Person | null; unownedOwner?: string; sharedOnly?: true; problem?: string }

/**
 * BPM_PERSON, BPM_TEAM, BPM_UNOWNED_OWNER and BPM_SHARED_ONLY. A value that cannot be used turns
 * team mode on with no person: such a caller sees project memories only. An unknown value of
 * BPM_SHARED_ONLY counts as "on", and with it every problem stops the server at its start.
 */
export function loadTeamSettings(env: NodeJS.ProcessEnv, policyNamesPeople: boolean): TeamSettings {
  const of = (name: string): string => (env[name] ?? "").trim();
  const person = of("BPM_PERSON"), mode = of("BPM_TEAM").toLowerCase(), unowned = of("BPM_UNOWNED_OWNER"), only = of("BPM_SHARED_ONLY").toLowerCase();
  const sharedOnly = ["", "off"].includes(only) ? {} : { sharedOnly: true as const };
  const failed = (problem: string): TeamSettings => ({ team: true, person: null, problem, ...sharedOnly });
  if (!["", "on", "off"].includes(only)) return failed('BPM_SHARED_ONLY must be "on" or "off"');
  if (!["", "on", "off"].includes(mode)) return failed('BPM_TEAM must be "on" or "off"');
  if (person !== "" && !PERSON_ID.test(person)) return failed("BPM_PERSON is not a valid person id");
  if (unowned !== "" && !PERSON_ID.test(unowned)) return failed("BPM_UNOWNED_OWNER is not a valid person id");
  if (mode === "off" && (person !== "" || policyNamesPeople)) return failed("BPM_TEAM is off, but a person is configured");
  if (only === "on" && person !== "") return failed("BPM_SHARED_ONLY is on, so BPM_PERSON must be empty: everybody uses this server with a key of their own");
  const team = mode === "on" || person !== "" || policyNamesPeople;
  if (only === "on" && !team) return failed("BPM_SHARED_ONLY is on, but team mode is off: set BPM_TEAM=on");
  return {
    team,
    person: person === "" ? null : { id: person, assurance: "self-declared" },
    ...(team && unowned !== "" ? { unownedOwner: unowned } : {}),
    ...sharedOnly,
  };
}

/**
 * The viewer behind a principal. A bridge principal is the person its own key belongs to. The
 * stdio principal and the operator's key are the person of the settings; a stdio principal
 * whose policy entry names somebody else has no person.
 */
export function viewerOf(principal: Principal, settings: TeamSettings): Viewer {
  const g = principal.group;
  if (g) {
    const id = g.owner ?? (g.visibility === "private" ? settings.unownedOwner : undefined);
    return {
      team: true, person: id === undefined ? null : { id, assurance: g.assurance }, projects: [], group: g,
      ...(settings.unownedOwner ? { unownedOwner: settings.unownedOwner } : {}),
      ...(settings.sharedOnly ? { sharedOnly: true } : {}),
    };
  }
  const own = principal.person ?? null, set = settings.person;
  const person = principal.projects.length === 0 || (settings.problem && principal.via === "stdio") ? null
    : principal.via === "bridge" && own ? own
    : principal.via === "bridge" ? (principal.id === OPERATOR_PRINCIPAL ? set : null)
    : own && set && own.id !== set.id ? null : own ?? set;
  return {
    team: settings.team, person, projects: settings.team ? principal.projects : ["*"],
    ...(settings.unownedOwner ? { unownedOwner: settings.unownedOwner } : {}),
    ...(settings.sharedOnly ? { sharedOnly: true } : {}),
  };
}

const NOBODY: Viewer = { team: true, person: null, projects: [] };
let viewerSource: () => Viewer = () => ({ team: false, person: null, projects: ["*"] });
const scoped = new AsyncLocalStorage<() => Viewer>();
/** The server says here who is calling. */
export function setViewerSource(source: () => Viewer): void { viewerSource = source; }
/** Run fn with another source of the viewer. */
export function withViewerSource<T>(source: () => Viewer, fn: () => T): T { return scoped.run(source, fn); }
export function currentViewer(): Viewer { return (scoped.getStore() ?? viewerSource)(); }
/**
 * Upkeep that must see every record to be right (is this memory being deleted, the journal's
 * digests, unfinished copies) and returns no memory to the caller. The places that use it
 * are pinned by tests/visibility-coverage.test.ts.
 */
export function asSystem<T>(fn: () => T): T {
  const outer = currentViewer();
  return scoped.run(() => ({ ...outer, system: true }), fn);
}

const isUnowned = (p: Payload): boolean => p.owner === undefined || p.owner === null;
const projectOf = (p: Payload): string | null => (typeof p.project === "string" && p.project !== "" ? p.project : null);
/** Whether the people of a project see the record. Any other one is private, also one that lacks a field. */
export const isShared = (p: Payload): boolean => p.visibility === "project" && projectOf(p) !== null && !isUnowned(p);
/** The caller's project patterns. "global" is the shared project: whoever may read any project reads it. */
const patternsOf = (v: Viewer): readonly string[] => (v.projects.length === 0 ? [] : [...new Set([...v.projects, "global"])]);

/** The group a record belongs to. null: its owner is not a person's id, no workflow works on it. */
export function groupOf(kind: Group["kind"], payload: unknown): Group | null {
  const p = (payload ?? {}) as Payload, readers = kind === "readers", project = projectOf(p);
  if (isUnowned(p)) return { kind, owner: null, assurance: "self-declared", visibility: "private", project: readers ? null : project };
  const visibility = isShared(p) ? "project" : "private";
  if (readers && visibility === "project") return { kind, owner: null, assurance: "self-declared", visibility, project };
  if (typeof p.owner !== "string" || !PERSON_ID.test(p.owner)) return null;
  return { kind, owner: p.owner, assurance: p.owner_assurance === "verified" ? "verified" : "self-declared", visibility, project: readers ? null : project };
}
/** A group as a value to compare. */
export const groupKey = (g: Group): string => JSON.stringify([g.kind, g.owner, g.assurance, g.visibility, g.project]);
const inGroup = (g: Group, payload: unknown): boolean => {
  const its = groupOf(g.kind, payload);
  return its !== null && groupKey(its) === groupKey(g);
};

/** Whether `viewer` sees the record with this payload. */
export function canSee(viewer: Viewer, payload: unknown): boolean {
  if (viewer.system) return true;
  if (!payload || typeof payload !== "object") return !viewer.team;
  if (viewer.group) return inGroup(viewer.group, payload);
  const p = payload as Payload;
  if (isUnowned(p) && !viewer.team) return true;
  if (isShared(p) && patternsOf(viewer).some((pattern) => projectMatches(pattern, projectOf(p)!))) return true;
  return isOwner(viewer, p);
}

/** Whether the record with this payload is the viewer's own: as in canSee, without what is shared with them. */
export function isOwner(viewer: Viewer, payload: unknown): boolean {
  const p = (payload ?? {}) as Payload, me = viewer.person;
  if (me === null) return false;
  if (viewer.group) return inGroup(viewer.group, p);
  return isUnowned(p) ? viewer.unownedOwner === me.id : p.owner === me.id && (me.assurance === "verified" || p.owner_assurance !== "verified");
}

/** A verified person's own records are hidden from somebody who only declares that name (isOwner): another audience. */
const personAudience = (id: string, assurance: unknown): string => `person:${id}${assurance === "verified" ? " (verified)" : ""}`;
/** Who sees a memory, as a value to compare: two memories with the same audience may become one. */
export function audienceOf(payload: unknown): string {
  const p = (payload ?? {}) as Payload;
  if (isUnowned(p)) return `person:${currentViewer().unownedOwner ?? ""}`;
  return isShared(p) ? `project:${projectOf(p)}` : personAudience(String(p.owner), p.owner_assurance);
}
/** The audience of a memory the current viewer is about to store. */
export function newAudience(visibility: unknown, project: string): string {
  return visibility === "project" ? `project:${project}` : personAudience(currentViewer().person?.id ?? "", currentViewer().person?.assurance);
}
/**
 * Whether a new memory with the audience `next` may replace this one: the same people see both. A person with a key may
 * also replace their own memories without an owner and those they stored without the key, by one stored with it. They see
 * both, nobody sees more than before, and a session without the key no longer gets the old one.
 */
export function mayBeReplaced(payload: unknown, next: string): boolean {
  const viewer = currentViewer(), me = viewer.person, p = (payload ?? {}) as Payload;
  return audienceOf(p) === next || (me?.assurance === "verified" && next === personAudience(me.id, me.assurance) && !isShared(p) && isOwner(viewer, p));
}
/** Whether the same people see all of these. Memories that are replaced by one must be. */
export const oneAudience = (payloads: ReadonlyArray<unknown>): boolean => !currentViewer().team || new Set(payloads.map(audienceOf)).size <= 1;
/** The project a text made from `sources` may be shared with: only if all of them are shared with it. */
export function sharedAudience(sources: ReadonlyArray<unknown>): string | null {
  const first = sources[0] as Payload | undefined;
  if (!first || isUnowned(first) || !isShared(first)) return null;
  return sources.every((s) => audienceOf(s) === audienceOf(first)) ? projectOf(first) : null;
}

/**
 * Whether nobody sees `copy` who does not see `memory`: only such a copy may get a text of the memory. It has the same
 * owner, is not open to more of the owner's sessions, and is private or shared with the same project. The two
 * after it say the same as a condition of a write in Qdrant and in Postgres, so that the store looks as it writes.
 */
export function staysWithin(copy: unknown, memory: unknown): boolean {
  const c = (copy ?? {}) as Payload, m = (memory ?? {}) as Payload;
  return (c.owner ?? null) === (m.owner ?? null) && (m.owner_assurance !== "verified" || c.owner_assurance === "verified")
    && (c.visibility !== "project" || (isShared(m) && c.project === m.project));
}
export function withinFilter(memory: Payload): Payload {
  const is = (key: string, value: unknown): Payload => ({ key, match: { value } });
  return { must: [
    isUnowned(memory) ? { is_empty: { key: "owner" } } : is("owner", memory.owner),
    ...(memory.owner_assurance === "verified" ? [is("owner_assurance", "verified")] : []),
    { should: [{ must_not: [is("visibility", "project")] }, ...(isShared(memory) ? [is("project", memory.project)] : [])] },
  ] };
}
export function withinSql(column: string, first: number, memory: Payload): { sql: string; params: unknown[] } {
  return {
    sql: ` AND ${column}->>'owner' IS NOT DISTINCT FROM $${first}::text${memory.owner_assurance === "verified" ? ` AND ${column}->>'owner_assurance' = 'verified'` : ""}`
      + ` AND (${column}->>'visibility' IS DISTINCT FROM 'project'${isShared(memory) ? ` OR ${column}->>'project' = $${first + 1}::text` : ""})`,
    params: [memory.owner ?? null, ...(isShared(memory) ? [memory.project] : [])],
  };
}

// ── The guard ───────────────────────────────────────────────────────────────

export const OWNER_FIELDS = ["owner", "owner_assurance", "visibility"] as const;
export const isOwnerField = (k: string): boolean => (OWNER_FIELDS as readonly string[]).includes(k);
const DECIDING_FIELDS = [...OWNER_FIELDS, "project"];
/** A payload without the fields that say whose it is: the store fills them in for a new record. */
export const withoutOwner = (p: Payload): Payload =>
  Object.fromEntries(Object.entries(p).filter(([k]) => !(OWNER_FIELDS as readonly string[]).includes(k)));
/** Those fields of a payload, for a record that is written anew with other contents. */
export const ownerOf = (p: Payload): Payload => Object.fromEntries(OWNER_FIELDS.filter((k) => p[k] !== undefined).map((k) => [k, p[k]]));
type Send = (method: string, path: string, body?: unknown) => Promise<unknown>;
/** Thrown for a point that is hidden: the caller answers as for a point that does not exist. */
export const NOT_THERE = new Error("not there");
const refused = (what: string): Error => new Error(`refused: ${what}`);
const DONE = { result: { status: "completed" }, status: "ok" };
const equals = (key: string, value: string) => ({ key, match: { value } });

const NO_PROJECT = { should: [{ is_empty: { key: "project" } }, equals("project", "")] };
/** `inGroup` as a Qdrant filter. */
function groupFilter(g: Group): Payload {
  const shared = equals("visibility", "project"), verified = equals("owner_assurance", "verified");
  if (g.kind === "readers" && g.visibility === "project") {
    return { must: [shared, equals("project", g.project ?? "")], must_not: [{ is_empty: { key: "owner" } }] };
  }
  const must: Payload[] = [], mustNot: Payload[] = [];
  if (g.owner === null) must.push({ is_empty: { key: "owner" } });
  else {
    must.push(equals("owner", g.owner));
    (g.assurance === "verified" ? must : mustNot).push(verified);
    if (g.kind === "readers") must.push({ should: [{ must_not: [shared] }, ...NO_PROJECT.should] });
    else if (g.visibility === "project") must.push(shared);
    else if (g.project !== null) mustNot.push(shared);
  }
  if (g.kind === "owner") must.push(g.project === null ? NO_PROJECT : equals("project", g.project));
  return { must, must_not: mustNot };
}

/** `canSee` as a Qdrant filter. `exact` is false when it lets more through than canSee does. */
export function visibilityFilter(v: Viewer): { filter: Payload; exact: boolean } {
  if (v.group) return { filter: groupFilter(v.group), exact: true };
  const patterns = patternsOf(v), names = patterns.filter((p) => !p.endsWith("*"));
  const every = patterns.includes("*"), exact = every || names.length === patterns.length;
  const should: Payload[] = [];
  if (patterns.length > 0) {
    // is_empty holds for a missing field, not for an empty text.
    should.push({
      must: [equals("visibility", "project"), ...(exact && !every ? [{ key: "project", match: { any: names } }] : [])],
      must_not: [{ is_empty: { key: "project" } }, equals("project", ""), { is_empty: { key: "owner" } }],
    });
  }
  if (v.person) {
    should.push({ must: [equals("owner", v.person.id)], ...(v.person.assurance === "verified" ? {} : { must_not: [equals("owner_assurance", "verified")] }) });
    if (v.unownedOwner === v.person.id) should.push({ is_empty: { key: "owner" } });
  }
  // Nothing at all: a condition that no record meets.
  if (should.length === 0) should.push({ must: [{ is_empty: { key: "owner" } }], must_not: [{ is_empty: { key: "owner" } }] });
  return { filter: { should }, exact };
}

/** `inGroup` as SQL. */
function groupSql(g: Group, column: string, param: (value: unknown) => string): string {
  const field = (name: string): string => `COALESCE(${column}->>'${name}', '')`;
  const shared = `(${field("visibility")} = 'project' AND ${field("project")} <> '')`, owner = `${column}->>'owner'`;
  if (g.kind === "readers" && g.visibility === "project") return `${shared} AND ${owner} IS NOT NULL AND ${field("project")} = ${param(g.project)}::text`;
  const all = g.owner === null ? [`${owner} IS NULL`] : [
    `${owner} = ${param(g.owner)}::text`,
    `${field("owner_assurance")} ${g.assurance === "verified" ? "=" : "<>"} 'verified'`,
    g.visibility === "project" ? shared : `NOT ${shared}`,
  ];
  if (g.kind === "owner") all.push(`${field("project")} = ${param(g.project ?? "")}::text`);
  return all.join(" AND ");
}

/**
 * `canSee` as SQL, for a table with the payload in the jsonb column `column`: an AND clause
 * and its parameters, the first of which is $`first`. Empty outside team mode.
 */
export function visibilitySql(column: string, first: number): { sql: string; params: unknown[] } {
  const v = currentViewer();
  if (!v.team || v.system) return { sql: "", params: [] };
  const params: unknown[] = [], any: string[] = [];
  const param = (value: unknown): string => { params.push(value); return `$${first + params.length - 1}`; };
  if (v.group) return { sql: ` AND (${groupSql(v.group, column, param)})`, params };
  const patterns = patternsOf(v);
  if (patterns.length > 0) {
    const project = `${column}->>'project'`;
    const names = param(patterns.filter((p) => !p.endsWith("*"))), starts = param(patterns.filter((p) => p.endsWith("*")).map((p) => p.slice(0, -1)));
    any.push(`(${column}->>'visibility' = 'project' AND ${column}->>'owner' IS NOT NULL AND ${project} <> ''`
      + ` AND (${project} = ANY(${names}::text[]) OR EXISTS (SELECT 1 FROM unnest(${starts}::text[]) AS s(p) WHERE starts_with(${project}, s.p))))`);
  }
  if (v.person) {
    any.push(`(${column}->>'owner' = ${param(v.person.id)}::text${v.person.assurance === "verified" ? "" : ` AND ${column}->>'owner_assurance' IS DISTINCT FROM 'verified'`})`);
    if (v.unownedOwner === v.person.id) any.push(`${column}->>'owner' IS NULL`);
  }
  return { sql: ` AND (${any.length > 0 ? any.join(" OR ") : "false"})`, params };
}
/**
 * "The row is the caller's own" as an SQL condition over the two expressions that hold a row's
 * owner and its assurance: isOwner, for rows that are never shared (past sessions). Its first
 * parameter is $`first`. Empty outside team mode.
 */
export function ownRowsSql(owner: string, assurance: string, first: number): { sql: string; params: unknown[] } {
  const v = currentViewer(), me = v.person;
  if (!v.team || v.system) return { sql: "", params: [] };
  if (me === null) return { sql: "(false)", params: [] };
  const mine = `(${owner} = $${first}::text${me.assurance === "verified" ? "" : ` AND ${assurance} IS DISTINCT FROM 'verified'`})`;
  return { sql: v.unownedOwner === me.id ? `(${mine} OR ${owner} IS NULL)` : mine, params: [me.id] };
}
/** ownRowsSql, checked again on the rows that came back (with `owner` and `owner_assurance`). */
export function ownRows<T>(rows: T[]): T[] {
  const v = currentViewer();
  return !v.team || v.system ? rows : rows.filter((r) => isOwner(v, r));
}

/**
 * The payload of a Postgres row, with its owner: the one of the record it copies (`copied`), else
 * the caller. Never a guess: a row that neither names stays without an owner, which hides it.
 */
export function withRowOwner<T extends object>(payload: T, table: string, copied?: object): T {
  const v = currentViewer();
  if (!v.team) return payload;
  const from = (copied ?? (v.person ? { owner: v.person.id, owner_assurance: v.person.assurance } : {})) as Payload;
  const row = withoutOwner(payload as Payload) as T;
  if (isUnowned(from)) {
    process.stderr.write(`[team] a row of memory.${table} was written without an owner, because no person is known for it: it stays hidden until BPM_UNOWNED_OWNER names one\n`);
    return row;
  }
  return { ...row, owner: from.owner, ...(from.owner_assurance === undefined ? {} : { owner_assurance: from.owner_assurance }) };
}
const both = (a: unknown, b: Payload): Payload => (a ? { must: [a, b] } : b);

/** Ask for the fields the rule needs; `strip` takes out again what the caller did not ask for. */
function withDecidingFields(selector: unknown): { selector: unknown; strip: (p: Payload) => Payload | undefined } {
  if (selector === true) return { selector, strip: (p) => p };
  const only = (keep: string[]) => (p: Payload): Payload => Object.fromEntries(Object.entries(p).filter(([k]) => !DECIDING_FIELDS.includes(k) || keep.includes(k)));
  const include = Array.isArray(selector) ? selector as string[] : (selector as { include?: string[] } | undefined)?.include;
  if (Array.isArray(include)) return { selector: [...new Set([...include, ...DECIDING_FIELDS])], strip: only(include) };
  const exclude = (selector as { exclude?: string[] } | undefined)?.exclude;
  if (Array.isArray(exclude)) {
    return { selector: { exclude: exclude.filter((k) => !DECIDING_FIELDS.includes(k)) }, strip: only(DECIDING_FIELDS.filter((k) => !exclude.includes(k))) };
  }
  return { selector: DECIDING_FIELDS, strip: () => undefined };
}

type Point = { id: string | number; payload?: Payload };
const idKey = (id: unknown): string => String(id).toLowerCase();

/** The caller's view of the points with these ids: which exist and are seen, and which exist and are not. */
async function look(v: Viewer, send: Send, collection: string, ids: unknown[]): Promise<{ seen: Map<string, Payload>; hidden: boolean }> {
  const answer = await send("POST", `/collections/${collection}/points`, { ids, with_payload: DECIDING_FIELDS, with_vector: false }) as { result?: Point[] };
  const seen = new Map<string, Payload>();
  let hidden = false;
  for (const p of answer.result ?? []) if (canSee(v, p.payload ?? {})) seen.set(idKey(p.id), p.payload ?? {}); else hidden = true;
  return { seen, hidden };
}

/** How many records under `filter` the caller sees. With project prefixes the filter lets others through: they are looked at one by one. */
async function countSeen(v: Viewer, send: Send, collection: string, filter: Payload, exactFilter: boolean, body: Payload): Promise<unknown> {
  if (exactFilter) return send("POST", `/collections/${collection}/points/count`, { ...body, filter });
  for (let count = 0, offset: unknown; ;) {
    const request = { filter, limit: 1000, with_payload: DECIDING_FIELDS, with_vector: false, ...(offset === undefined ? {} : { offset }) };
    const answer = await send("POST", `/collections/${collection}/points/scroll`, request) as { result?: { points?: Point[]; next_page_offset?: unknown } };
    count += (answer.result?.points ?? []).filter((p) => canSee(v, p.payload ?? {})).length;
    offset = answer.result?.next_page_offset ?? undefined;
    if (offset === undefined) return { result: { count }, status: "ok" };
  }
}

/** The id of the first record from `offset` on that the caller sees, or null when there is none. */
async function nextSeen(v: Viewer, send: Send, path: string, filter: unknown, offset: unknown): Promise<unknown> {
  for (let limit = 1; ; limit = 1000) { // most often it is the first one
    const answer = await send("POST", path, { filter, limit, offset, with_payload: DECIDING_FIELDS, with_vector: false }) as { result?: { points?: Point[]; next_page_offset?: unknown } };
    const first = (answer.result?.points ?? []).find((p) => canSee(v, p.payload ?? {}));
    if (first) return first.id;
    offset = answer.result?.next_page_offset ?? null;
    if (offset === null) return null;
  }
}

/** The payload a workflow stores: always in its own group, whatever the payload says. */
function ownedByGroup(g: Group, payload: Payload, there: Payload | undefined): Payload {
  if (!there && inGroup(g, payload)) return payload; // a copy of one of the group's records
  if (!isUnowned(payload) && !inGroup(g, payload)) throw refused("this record cannot be written");
  const { owner: _o, owner_assurance: _a, visibility: _v, project, ...rest } = payload;
  if (g.kind === "readers" && g.visibility === "project") {
    return { ...rest, project: g.project, ...(there ? ownerOf(there) : { owner: WORKFLOWS_OWNER, owner_assurance: "self-declared", visibility: "project" }) };
  }
  const place = g.kind === "readers" ? project : g.project;
  return {
    ...rest, ...(place === undefined || place === null ? {} : { project: place }),
    ...(g.owner === null ? {} : { owner: g.owner, owner_assurance: g.assurance, visibility: g.visibility }),
  };
}

/** The payload to store for a point: whose it is comes from what is there, else from a copied record, else from the caller. */
function owned(v: Viewer, payload: Payload, there: Payload | undefined): Payload {
  if (v.group) return ownedByGroup(v.group, payload, there);
  const { owner, owner_assurance, visibility, ...rest } = payload;
  const from = there && !isUnowned(there) ? there : !isUnowned(payload) ? payload : null;
  if (from) {
    if (!canSee(v, from)) throw refused("this record cannot be written");
    return { ...rest, ...ownerOf(from) };
  }
  if (!v.person) return rest; // the server's own record: seen by whoever sees records without an owner
  return { ...rest, owner: v.person.id, owner_assurance: v.person.assurance, visibility: visibility === "project" ? "project" : "private" };
}

/**
 * Send one Qdrant request as the current viewer. `send` makes the request and returns the
 * checked answer.
 */
export async function guardedQdrant(method: string, path: string, body: unknown, send: Send): Promise<unknown> {
  const v = currentViewer();
  if (v.system) return send(method, path, body);
  const [pathOnly] = path.split("?");
  const m = /^\/collections\/([^/]+)(?:\/(.*))?$/.exec(pathOnly);
  if (!m) return send(method, path, body);
  const collection = m[1], op = `${method} ${m[2] ?? ""}`, b = (body ?? {}) as Payload;
  const rule = v.team ? visibilityFilter(v) : null;
  const sees = (p: Point): boolean => canSee(v, p.payload);

  if (op === "POST points/search" || op === "POST points/scroll" || op === "POST points") {
    // Without with_payload a search returns none, a scroll and a read by id return it.
    const wanted = b.with_payload ?? op !== "POST points/search", asked = withDecidingFields(wanted), same = asked.selector === wanted;
    const request: Payload = { ...b, ...(same ? {} : { with_payload: asked.selector }) };
    if (rule && op !== "POST points") request.filter = both(b.filter, rule.filter);
    const shown = (list: Point[]): Point[] => list.filter(sees).map((p) => {
      if (same) return p;
      const { payload, ...rest } = p, kept = asked.strip(payload ?? {});
      return kept === undefined ? rest : { ...rest, payload: kept };
    });
    if (op === "POST points") {
      const answer = await send(method, path, request) as { result?: Point[] } | null;
      return Array.isArray(answer?.result) ? { ...answer, result: shown(answer.result) } : answer;
    }
    const limit = typeof b.limit === "number" ? b.limit : 10;
    if (op === "POST points/search" || b.order_by) {
      // The best or first `limit` that the caller sees. There is no offset to read on from: when hidden ones took a place, more is asked for.
      for (let ask = limit; ; ask *= 4) {
        const answer = await send(method, path, ask === limit ? request : { ...request, limit: ask }) as { result?: Point[] | { points?: Point[] } } | null;
        const result = answer?.result, list = Array.isArray(result) ? result : result?.points;
        if (!Array.isArray(list)) return answer;
        const left = shown(list);
        if (left.length < limit && left.length < list.length && list.length >= ask) continue;
        const kept = left.slice(0, limit);
        return { ...answer, result: Array.isArray(result) ? kept : { ...result, points: kept } };
      }
    }
    // A page is read on until it is full: a caller takes a short page for the last one.
    const out: Point[] = [];
    for (let offset = b.offset; ;) {
      const answer = await send(method, path, { ...request, ...(out.length === 0 ? {} : { limit: limit - out.length }), ...(offset === undefined ? {} : { offset }) }) as { result?: { points?: Point[]; next_page_offset?: unknown } } | null;
      if (!Array.isArray(answer?.result?.points)) return answer;
      const list = answer.result.points, left = shown(list);
      out.push(...left);
      const next = answer.result.next_page_offset;
      if (left.length === list.length || out.length >= limit || next === undefined || next === null) {
        // The offset is the id of a record: with an inexact filter it can be one that the caller does not see.
        const start = !rule || rule.exact || next === undefined || next === null ? next : await nextSeen(v, send, path, request.filter, next);
        return { ...answer, result: { ...answer.result, points: out, next_page_offset: start } };
      }
      offset = next;
    }
  }
  if (method === "GET" && /^points\/[^/]+$/.test(m[2] ?? "")) {
    const answer = await send(method, path, body) as { result?: Point };
    if (!answer.result || !sees(answer.result)) throw NOT_THERE;
    return answer;
  }
  if (!rule) return send(method, path, body);

  if (op === "POST points/count") return countSeen(v, send, collection, both(b.filter, rule.filter), rule.exact, b);
  if (op === "GET ") {
    // The store's own numbers cover everybody's records: the count is taken again.
    const answer = await send(method, path, body) as { result?: Payload };
    const counted = await countSeen(v, send, collection, rule.filter, rule.exact, { exact: true }) as { result?: { count?: number } };
    const { vectors_count: _v, indexed_vectors_count: _i, segments_count: _s, ...rest } = answer.result ?? {};
    return { ...answer, result: { ...rest, points_count: counted.result?.count ?? 0 } };
  }
  if (op === "PUT " || op === "PUT index") return send(method, path, body); // makes a collection or an index
  if (op === "PUT points") {
    const list = (b.points ?? []) as Point[];
    const { seen, hidden } = await look(v, send, collection, list.map((p) => p.id)).catch((err: unknown) => {
      if ((err as { status?: unknown } | null)?.status === 404) return { seen: new Map<string, Payload>(), hidden: false }; // no such collection: the write says so
      throw err;
    });
    if (hidden) throw refused("this record cannot be written");
    return send(method, path, { ...b, points: list.map((p) => ({ ...p, payload: owned(v, p.payload ?? {}, seen.get(idKey(p.id))) })) });
  }
  const changes = op === "POST points/payload" || op === "POST points/payload/delete" || op === "POST points/delete";
  if (changes || op === "PUT points/vectors") {
    const request: Payload = { ...b };
    const fixed: readonly string[] = v.group ? DECIDING_FIELDS : OWNER_FIELDS; // the project is part of a group
    if (request.payload && typeof request.payload === "object") {
      request.payload = Object.fromEntries(Object.entries(request.payload).filter(([k]) => !fixed.includes(k)));
    }
    if (Array.isArray(request.keys)) request.keys = request.keys.filter((k) => !fixed.includes(k as string));
    if (Array.isArray(b.points)) {
      const idOf = (p: unknown): unknown => (op === "PUT points/vectors" ? (p as Point).id : p);
      const { seen } = await look(v, send, collection, b.points.map(idOf));
      const mine = b.points.filter((p) => seen.has(idKey(idOf(p))));
      if (mine.length === 0) return DONE;
      return send(method, path, { ...request, points: mine });
    }
    if (op === "PUT points/vectors") throw refused("a vector write names its points");
    const named = ((b.filter as { must?: Array<{ has_id?: unknown[] }> } | undefined)?.must ?? []).find((c) => Array.isArray(c?.has_id))?.has_id;
    if (!rule.exact) {
      if (!named) throw refused("a write by filter needs exact project names in the access policy");
      const { seen } = await look(v, send, collection, named);
      if (named.some((id) => !seen.has(idKey(id)))) return DONE;
    }
    return send(method, path, { ...request, filter: both(b.filter, rule.filter) });
  }
  throw refused(`${method} on this Qdrant endpoint is not available in team mode`);
}

/** The same rule for a call that has a payload in hand (cold rows, records read with SQL). */
export const seesPayload = (payload: unknown): boolean => canSee(currentViewer(), payload);
export { NOBODY };
