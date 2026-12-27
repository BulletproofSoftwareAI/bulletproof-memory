/**
 * POST /memory/change: one change to a stored memory by a signed-in person (docs/TEAM-MEMORY.md).
 *
 * The order is the same for every action. The memory is looked up as this person sees it: one that is
 * hidden is answered like one that does not exist. Its own project then decides about the rights
 * (person-routes.ts ACTION_RULES), and the text has to be the one the person had on screen. Only then
 * something is written, on the condition that nobody changed the memory meanwhile, and it is audited.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AccessRequest } from "./access-control.js";
import { textFingerprint } from "./audit-text.js";
import { BackendError } from "./backend-error.js";
import { COLD_ROWS, copiesOf as familyOf, type CopyRecord } from "./copies.js";
import { everyPoint } from "./deletion-note.js";
import { ALL_ERASURE_COLLECTIONS, COPY_LINK_FIELDS, DERIVED_LINK_FIELDS, anyFieldSet, isMissingCollection, namedIds, normalizePointId, qdrantPointId } from "./erasure.js";
import { applyWriteGuard, contentSha256, isQuarantined, shownSha256 } from "./memory-guard.js";
import { ANOTHER_TEXT, type ShareResult, type Visibility } from "./memory-share.js";
import { ACTION_RULES, NEEDS_SIGN_IN, NO_PERSON, actionRequests, personOf, pointId, type Action, type Caller, type Reply } from "./person-routes.js";
import { QUARANTINE_COLLECTION } from "./quarantine.js";
import { isRetired, notRetiredFilter } from "./rollback.js";
import { asRead, isUnfinished } from "./stored-text.js";
import { canSee, staysWithin, withinFilter } from "./visibility.js";

type Payload = Record<string, unknown>;
interface Copy { collection: string; payload: Payload }

const LONG_TERM = "claude_memories";
const TRUST_GRANTS: readonly unknown[] = ["user_confirmed", "imported"];

const label = z.string().trim().min(1).max(200);
const seen = z.string().regex(/^[0-9a-f]+$/i).length(64).transform((s) => s.toLowerCase());
const FieldsSchema = z.strictObject({
  content: z.string().optional(), type: label.optional(), project: label.optional(), tags: z.array(z.string().max(200)).max(100).optional(),
  sensitivity: label.optional(), temporal_class: label.optional(), status: label.optional(),
}).refine((f) => Object.keys(f).length > 0);
export const ChangeSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("edit"), id: pointId, content_sha256: seen, fields: FieldsSchema }),
  z.strictObject({ action: z.literal("confirm"), id: pointId, content_sha256: seen }),
  z.strictObject({ action: z.literal("release"), id: pointId, content_sha256: seen }),
  z.strictObject({ action: z.literal("share"), id: pointId, content_sha256: seen }),
  z.strictObject({ action: z.literal("take_back"), id: pointId }),
  z.strictObject({ action: z.literal("forget"), id: pointId, content_sha256: seen.optional() }),
]);
type Change = z.infer<typeof ChangeSchema>;

export interface ChangeDeps {
  /** The store as the current viewer sees it. */
  getPoint: (collection: string, id: string | number) => Promise<unknown>;
  scrollPoints: (collection: string, filter?: Payload, limit?: number, offset?: string | number, withPayload?: boolean | string[]) => Promise<unknown[]>;
  changePayload: (collection: string, id: string | number, fields: Payload, only: Payload) => Promise<void>;
  changeVector: (collection: string, id: string | number, vector: number[], only: Payload) => Promise<void>;
  generateEmbedding: (text: string) => Promise<number[] | null>;
  /** The rows of the cold tier with these ids or with one of these fields, whoever owns them; null without one. */
  cold: ((ids: string[], fields: readonly string[]) => Promise<Array<{ id: string; payload: Payload }>>) | null;
  /** Gives a row of the cold tier the new text of `memory` while it has the one that was read, is not retired, and nobody else sees it; false when it did not. */
  changeColdText: (id: string, was: unknown, content: string, fields: Payload, memory: Payload) => Promise<boolean>;
  /** checkAccess for the caller. */
  allowed: (request: AccessRequest) => Promise<boolean>;
  audit: (action: string, details: Payload, project: string) => Promise<string | null>;
  /** The entry of an edit holds the earlier wording, so it belongs to the memory's owner. Null when it could not be written. */
  openEdit: (details: Payload, read: { id: string; payload: Payload }) => Promise<string | null>;
  closeEdit: (entry: string, stored: boolean) => Promise<void>;
  /** With `seen`, only the text with this digest is shared. */
  share: (id: string, to: Visibility, seen?: string) => Promise<ShareResult & { audit?: string }>;
  /** Whether the caller has a delete of this id on record. */
  known: (id: string) => Promise<boolean>;
  /** memory_forget for one id: its answer. */
  forget: (id: string) => Promise<Payload>;
  maxChars: number;
  /** The expiry date that a new memory of this sensitivity gets. */
  expiresAt: (sensitivity: (typeof LEVELS)[number]) => string | null;
  log: (err: unknown) => void;
}

const reply = (status: number, json: Payload): Reply => ({ status, json });
const NOT_FOUND = reply(404, { error: "Memory not found" });
const OTHER_TEXT = reply(409, { error: "This memory has another text than the one on your screen. Load it again, look, then decide. Nothing was changed." });
const UNREAD = reply(502, { error: "The memory could not be read; try again. Nothing was changed." });
const projectOf = (p: Payload): string => (typeof p.project === "string" ? p.project : "");
const missing = (err: unknown): boolean => isMissingCollection(err) || (err instanceof BackendError && err.status === 404);

async function read(deps: ChangeDeps, collection: string, id: string): Promise<Payload | null> {
  try {
    const point = await deps.getPoint(collection, qdrantPointId(id)) as { payload?: Payload } | null;
    return point ? point.payload ?? {} : null;
  } catch (err) {
    if (missing(err)) return null;
    throw err;
  }
}
/** Every copy under this id that the person sees. Texts held in quarantine have their own review. */
async function copiesOf(deps: ChangeDeps, id: string): Promise<Copy[]> {
  const out: Copy[] = [];
  for (const { name } of ALL_ERASURE_COLLECTIONS) {
    if (name === QUARANTINE_COLLECTION) continue;
    const payload = await read(deps, name, id);
    if (payload && !isUnfinished(payload)) out.push({ collection: name, payload });
  }
  return out;
}

/** The refusal of an action on these records, or null when the person may do it on all of them. */
async function refusal(deps: ChangeDeps, caller: Caller, action: Action, payloads: readonly Payload[]): Promise<Reply | null> {
  if (ACTION_RULES[action].signIn && caller.principal.signIn !== true) {
    return reply(403, { error: NEEDS_SIGN_IN });
  }
  const asked = new Set<string>();
  for (const p of payloads) {
    const project = projectOf(p);
    if (asked.has(project)) continue;
    asked.add(project);
    for (const request of actionRequests(action, p, caller.activeProject)) {
      if (!(await deps.allowed(request))) return reply(403, { error: `Your access does not allow this ${project ? `in project ${project}` : "for a memory without a project"}. Nothing was changed.` });
    }
  }
  return null;
}

/**
 * The other copies of an edited memory that the person sees get the new text where they had the same one as the memory;
 * the others are named. A copy that is hidden from the person is not mentioned: whoever sees it is its owner.
 *
 * `memory` is the memory after the edit. A copy that somebody sees who does not see the memory never gets its text, and a
 * retired copy keeps its own, which an undo brings back. The store checks both as it writes. A pin is no obstacle.
 */
async function editCopies(deps: ChangeDeps, caller: Caller, id: string, old: Payload, memory: Payload, fields: Payload, vector: number[] | null): Promise<{ answer: Payload; notes: string[] }> {
  const notes: string[] = [], changed: Array<{ collection: string; id: string }> = [], left: typeof changed = [];
  const reader = {
    collections: ALL_ERASURE_COLLECTIONS.map((c) => c.name).filter((name) => name !== QUARANTINE_COLLECTION),
    every: (collection: string, filter: Payload) => everyPoint(deps, collection, filter).catch((err: unknown) => { if (missing(err)) return []; throw err; }),
    cold: deps.cold ? async (ids: string[]) => (await deps.cold!(ids, COPY_LINK_FIELDS)).filter((r) => canSee(caller.viewer, r.payload)) : null,
  };
  let found: CopyRecord[];
  try { found = await familyOf(reader, [id]); } catch (err) {
    deps.log(err);
    try {
      found = await familyOf({ ...reader, cold: null }, [id]);
      notes.push("Postgres could not be read: a copy there may still have the earlier text.");
    } catch (again) {
      deps.log(again);
      return { answer: {}, notes: ["The copies in other tiers could not be read: one may still have the earlier text."] };
    }
  }
  const open = (read: Payload): Payload => notRetiredFilter({ must: [asRead(read), withinFilter(memory)] }) as Payload;
  const places = (list: typeof left): string => `${list.length} ${list.length === 1 ? "copy" : "copies"} of this memory (${[...new Set(list.map((c) => c.collection))].join(", ")})`;
  const retired: typeof left = [], wider: typeof left = [], keyless: typeof left = [], other: typeof left = [];
  for (const { where, id: copy, payload } of found) {
    if ((where === LONG_TERM && copy === id) || payload.content === fields.content || (payload.content === undefined && payload.text === undefined)) continue;
    const ref = { collection: where, id: copy }, stamp = randomUUID();
    const update: Payload = { ...fields, last_change: stamp, ...(TRUST_GRANTS.includes(payload.provenance_status) ? { requested_provenance_status: payload.provenance_status } : {}) };
    let done = false;
    try {
      if (payload.content === old.content && !isRetired(payload) && staysWithin(payload, memory) && (await refusal(deps, caller, "edit", [payload])) === null) {
        if (where === COLD_ROWS) done = await deps.changeColdText(copy, payload.content, String(fields.content), update, memory);
        else {
          await deps.changePayload(where, qdrantPointId(copy), update, open(payload)).catch(deps.log);
          const now = await read(deps, where, copy);
          done = now?.last_change === stamp;
          if (now && done && vector) {
            await deps.changeVector(where, qdrantPointId(copy), vector, open(now)).catch((err: unknown) => {
              deps.log(err);
              notes.push(`Search still ranks the copy in ${where} by the old text.`);
            });
          }
        }
      }
    } catch (err) { deps.log(err); }
    (done ? changed : left).push(ref);
    if (done) continue;
    if (isRetired(payload)) retired.push(ref);
    else if ((payload.owner ?? null) !== (memory.owner ?? null) || staysWithin(payload, memory)) other.push(ref);
    else (staysWithin({ ...payload, owner_assurance: memory.owner_assurance }, memory) ? keyless : wider).push(ref); // keyless: only the key is missing
  }
  if (other.length > 0) notes.push(`Not changed, with another text than the new one: ${places(other)}. Whoever sees them can still read that text.`);
  if (wider.length > 0) {
    notes.push(`Not changed, because more can see them than this memory: ${places(wider)}. They keep their text. Its owner makes them private with memory_share and visibility private${memory.visibility === "project" ? ". That makes this memory private too; share it again afterwards if teammates should see it" : ", also when this memory is private already"}.`);
  }
  if (keyless.length > 0) {
    notes.push(`Not changed, because they were stored without the owner's key: ${places(keyless)}. They keep their text, which sessions that only state the owner's name can also read. memory_share does not change that; a delete of this memory removes them with it.`);
  }
  if (retired.length > 0) notes.push(`Not changed, because they are retired: ${places(retired)}. They keep their text, which an undo of the rollback brings back.`);
  return { answer: { ...(changed.length > 0 ? { copies_changed: changed } : {}), ...(left.length > 0 ? { copies_unchanged: left } : {}) }, notes };
}

// ── Edit ────────────────────────────────────────────────────────────────────

const LEVELS = ["public", "internal", "sensitive", "restricted"] as const;

async function edit(deps: ChangeDeps, caller: Caller, change: Extract<Change, { action: "edit" }>, id: string): Promise<Reply> {
  const old = await read(deps, LONG_TERM, id);
  if (!old || isUnfinished(old)) return NOT_FOUND;
  const no = await refusal(deps, caller, "edit", [old, ...(change.fields.project !== undefined ? [{ project: change.fields.project }] : [])]);
  if (no) return no;
  if (shownSha256(old) !== change.content_sha256) return OTHER_TEXT;
  const update: Payload = Object.fromEntries(Object.entries(change.fields).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(old[k])));
  if (update.project !== undefined && old.visibility === "project") {
    // Its copies in other tiers would stay with the people of the earlier project.
    return reply(409, { error: "A shared memory keeps its project. Its owner can take it back, change the project and share it again. Nothing was changed." });
  }
  const text = update.content as string | undefined;
  const notes: string[] = [];
  if (text !== undefined) {
    if (text.trim() === "") return reply(400, { error: "content must be non-empty text" });
    if (text.length > deps.maxChars) return reply(400, { error: `content is longer than ${deps.maxChars} characters` });
  }
  if (text !== undefined || update.tags !== undefined) {
    const tags = update.tags ?? old.tags;
    const { payload: out, guard, blocked } = applyWriteGuard(LONG_TERM, { content: text ?? old.content, ...(Array.isArray(tags) ? { tags } : {}) });
    if (blocked) return reply(422, { error: "The guard policy blocks this content (BPM_GUARD_POLICY). Nothing was changed." });
    if (update.tags !== undefined) update.tags = out.tags;
    if (guard) update.guard = guard;
    const held = isQuarantined(out);
    if (held) {
      update.quarantine_status = "quarantined";
      notes.push("The write screen quarantined the new text. Recall does not return it until it is released.");
    }
    if (text !== undefined) {
      update.content = out.content;
      update.content_sha256 = contentSha256(out.content);
      if (!held && isQuarantined(old)) update.quarantine_status = null; // the quarantine was on the old text
    }
    if (text !== undefined || held || guard?.outcome === "restrict") {
      // It is a different memory now: trust granted to the old one does not carry over.
      Object.assign(update, { provenance_status: "observed", can_use_as_instruction: false, requires_user_confirmation: true });
      if (TRUST_GRANTS.includes(old.provenance_status)) update.requested_provenance_status = old.provenance_status;
      if (!held) notes.push("Edited text is evidence only until somebody who may do so confirms it as guidance.");
    }
  }
  if (Object.keys(update).length === 0) return reply(200, { status: "ok", updated_fields: [], note: "Nothing is different, so nothing was saved." });
  // The date came from the earlier level. One that is lowered would still be deleted on it. A raised one gets no new date.
  const [was, is] = [old.sensitivity, update.sensitivity].map((v) => LEVELS.indexOf(v as (typeof LEVELS)[number])) as [number, number];
  if (old.expires_at && is >= 0 && is < was) update.expires_at = deps.expiresAt(LEVELS[is]!);
  const changes = Object.fromEntries(Object.entries(update).filter(([k]) => k !== "content_sha256").map(([k, v]) => [k, { from: old[k] ?? null, to: v }]));
  const stamp = { updated_at: new Date().toISOString(), updated_by: caller.viewer.person!.id, last_change: randomUUID() };

  // The log has the earlier wording before the memory loses it: a delete looks there for what other records may quote.
  const entry = await deps.openEdit({
    memory_id: id, collection: LONG_TERM, by: stamp.updated_by, content_preview: String(old.content ?? "").slice(0, 200), changes,
  }, { id, payload: old });
  if (entry === null) return reply(503, { error: "Nothing was saved: the edit's audit entry could not be written, and an edit is only saved with one. Try again in a moment." });
  let now: Payload | null, failed = false;
  try {
    // An error does not say that nothing was written: the memory itself says it.
    await deps.changePayload(LONG_TERM, qdrantPointId(id), { ...update, ...stamp }, asRead(old)).catch((err: unknown) => { failed = true; deps.log(err); });
    now = await read(deps, LONG_TERM, id);
  } catch (err) {
    deps.log(err);
    return reply(503, { error: "It could not be read back whether the edit was stored. Load the memory again." });
  }
  if (now?.last_change !== stamp.last_change) {
    if (!now) return reply(404, { error: "The memory was removed, moved or taken back while you edited it. If it was merged, look for your edit in the merged memory." });
    if (failed) { await deps.closeEdit(entry, false); return reply(502, { error: "The edit was not stored; try again." }); }
    return reply(409, { error: "The memory was changed while you edited it, so your edit is probably not saved: load it again, look, and repeat the edit if it is missing." });
  }
  await deps.closeEdit(entry, true);
  let copies: Payload = {};
  if (text !== undefined) {
    let vector: number[] | null = null;
    try {
      vector = await deps.generateEmbedding(String(update.content));
      if (!vector) throw new Error("no embedding");
      await deps.changeVector(LONG_TERM, qdrantPointId(id), vector, asRead(now));
    } catch (err) {
      deps.log(err);
      notes.push("The text was saved, but search still ranks it by the old text.");
    }
    if (update.content !== old.content) {
      // What belongs to the text goes along; a copy keeps its own project, type, tags and trust that was asked for.
      const fields = Object.fromEntries(["content", "content_sha256", "guard", "quarantine_status", "provenance_status", "can_use_as_instruction", "requires_user_confirmation"].filter((k) => k in update).map((k) => [k, update[k]]));
      const { answer, notes: said } = await editCopies(deps, caller, id, old, now, { ...fields, updated_at: stamp.updated_at, updated_by: stamp.updated_by }, vector);
      copies = answer;
      notes.push(...said);
    }
  }
  return reply(200, {
    status: "ok", updated_fields: Object.keys(update), quarantined: isQuarantined(now), content_sha256: shownSha256(now), ...copies, ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
  });
}

// ── Confirm and release ─────────────────────────────────────────────────────

async function decide(deps: ChangeDeps, caller: Caller, change: { action: "confirm" | "release"; content_sha256: string }, id: string): Promise<Reply> {
  const { action } = change, copies = await copiesOf(deps, id);
  if (copies.length === 0) return NOT_FOUND;
  const no = await refusal(deps, caller, action, copies.map((c) => c.payload));
  if (no) return no;
  const open = action === "release" ? copies.filter((c) => isQuarantined(c.payload)) : copies;
  if (open.length === 0) return reply(409, { error: "This memory is not quarantined." });
  const todo = open.filter((c) => shownSha256(c.payload) === change.content_sha256);
  if (todo.length === 0) return OTHER_TEXT;
  if (action === "confirm" && todo.some((c) => isQuarantined(c.payload))) return reply(409, { error: "This memory is quarantined. It has to be reviewed and released before it can be confirmed." });
  const first = todo[0].payload, by = caller.viewer.person!.id, at = new Date().toISOString(), digest = contentSha256(first.content);
  const requested = first.requested_provenance_status, grant = TRUST_GRANTS.includes(requested) ? requested : "user_confirmed";
  const fields: Payload = action === "confirm"
    ? { provenance_status: grant, can_use_as_instruction: true, requires_user_confirmation: false, confirmed_by: by, confirmed_at: at, confirmed_content_sha256: digest }
    // It can be recalled again, as evidence: trust needs a confirmation of its own.
    : { quarantine_status: "released", released_by: by, released_at: at, released_content_sha256: digest };
  let done = 0, outcome: "complete" | "partial" | "unknown" = "complete";
  for (const { collection, payload } of todo) {
    let now: Payload | null;
    try {
      await deps.changePayload(collection, qdrantPointId(id), fields, asRead(payload)).catch(deps.log);
      now = await read(deps, collection, id);
    } catch (err) { deps.log(err); outcome = "unknown"; break; }
    if (!now || Object.entries(fields).some(([k, v]) => now[k] !== v)) { outcome = "partial"; break; }
    done++;
  }
  const count = { outcome, copies: done, copies_total: todo.length };
  // With no copy done nothing is on record, unless that is not known.
  const written = (outcome === "partial" && done === 0) || await deps.audit(action, { memory_id: id, collection: todo[0].collection, by, content_sha256: textFingerprint(first.content), ...count }, projectOf(first)) !== null;
  const unwritten = written ? "" : " The decision may be stored, but its audit entry could not be written.";
  if (outcome === "partial") return reply(written ? 409 : 502, { error: `This memory was changed meanwhile, or the store refused the decision; ${done} of ${todo.length} copies have it. Read it again, then decide.${unwritten}`, ...count });
  if (outcome === "unknown") return reply(502, { error: `It could not be read back whether the decision was stored. Look at the memory again.${unwritten}`, ...count });
  if (!written) return reply(502, { error: unwritten.trim(), ...count });
  const other = copies.filter((c) => shownSha256(c.payload) !== change.content_sha256).map((c) => c.collection);
  return reply(200, {
    status: "ok", copies: done, ...(action === "confirm" ? { provenance_status: grant } : {}),
    ...(other.length > 0 ? { note: `The copies in ${other.join(", ")} have another text. This decision does not cover them.` } : {}),
  });
}

// ── Forget ──────────────────────────────────────────────────────────────────

/** What a delete of `id` by this person removes or rewrites: every copy they see, and the texts made from one. */
async function touchedBy(deps: ChangeDeps, caller: Caller, id: string): Promise<{ root: Payload[]; all: Payload[] }> {
  const LINKS = [...COPY_LINK_FIELDS, ...DERIVED_LINK_FIELDS];
  const linked: Array<{ id: string; payload: Payload }> = [], touched = new Map<string, Payload>(), root: Payload[] = [];
  for (const { name } of ALL_ERASURE_COLLECTIONS) {
    const points = await everyPoint(deps, name, anyFieldSet(LINKS)).catch((err: unknown) => { if (missing(err)) return []; throw err; });
    for (const p of points) linked.push({ id: normalizePointId(p.id), payload: p.payload ?? {} });
  }
  const coldRows = async (ids: string[], fields: readonly string[]) => (deps.cold ? (await deps.cold(ids, fields)).filter((r) => canSee(caller.viewer, r.payload)).map((r) => ({ id: normalizePointId(r.id), payload: r.payload })) : []);
  linked.push(...await coldRows([], LINKS));
  const ids = new Set([id]), looked = new Set<string>();
  for (;;) {
    const next = [...ids].filter((x) => !looked.has(x));
    if (next.length === 0) return { root, all: [...touched.values()] };
    for (const x of next) {
      looked.add(x);
      const here: Payload[] = (await coldRows([x], [])).map((r) => r.payload);
      for (const { name } of ALL_ERASURE_COLLECTIONS) { const p = await read(deps, name, x); if (p) here.push(p); }
      here.forEach((p, i) => touched.set(`${x}/${i}`, p));
      if (x === id) root.push(...here);
    }
    for (const r of linked) if (!ids.has(r.id) && namedIds(r.payload, LINKS).some((x) => ids.has(x))) ids.add(r.id);
  }
}

async function forget(deps: ChangeDeps, caller: Caller, change: Extract<Change, { action: "forget" }>, id: string): Promise<Reply> {
  const { root, all } = await touchedBy(deps, caller, id);
  if (all.length === 0) {
    // Nothing is left of it: only the person's own delete that did not finish can be finished.
    if (!(await deps.known(id))) return NOT_FOUND;
    if (!caller.principal.grants.has("forget")) return reply(403, { error: "Your access does not allow a delete. Nothing was changed." });
  } else {
    // First the memory itself: what is said about the others is said to somebody who may delete it.
    const no = await refusal(deps, caller, "forget", root);
    if (no) return no;
    const other = await refusal(deps, caller, "forget", all);
    if (other) return reply(403, { error: `A copy of this memory, or a text that was made from it, is where you may not delete. ${(other.json as { error: string }).error}` });
    if (change.content_sha256 !== undefined && root.length > 0 && !root.some((p) => shownSha256(p) === change.content_sha256)) return OTHER_TEXT;
  }
  const answer = await deps.forget(id);
  if (answer.success !== true) return reply(500, { ...answer, status: "incomplete", error: String(answer.message ?? "The delete is incomplete. Repeat it.") });
  const some = (list: unknown): boolean => Array.isArray(list) && list.length > 0;
  return some(answer.deleted) || some(answer.finished) ? reply(200, { ...answer, status: "ok" }) : NOT_FOUND;
}

// ── Share and take back ─────────────────────────────────────────────────────

async function share(deps: ChangeDeps, change: Extract<Change, { action: "share" | "take_back" }>, id: string): Promise<Reply> {
  if (change.action === "share") {
    const copies = await copiesOf(deps, id);
    if (copies.length === 0) return NOT_FOUND;
    if (!copies.some((c) => shownSha256(c.payload) === change.content_sha256)) return OTHER_TEXT;
  }
  const result = change.action === "share" ? await deps.share(id, "project", change.content_sha256) : await deps.share(id, "private");
  if (result.error === ANOTHER_TEXT) return OTHER_TEXT;
  // Only the owner gets another answer than for a memory that does not exist.
  if (result.error?.startsWith("no memory with id")) return NOT_FOUND;
  if (result.error !== undefined) return reply(/does not allow/.test(result.error) ? 403 : 409, { error: `${result.error[0].toUpperCase()}${result.error.slice(1)}. Nothing was changed.` });
  return result.success ? reply(200, { status: "ok", ...result }) : reply(502, { status: "incomplete", ...result, error: result.note ?? "Not finished: repeat it." });
}

export async function changeMemory(deps: ChangeDeps, caller: Caller, raw: unknown): Promise<Reply> {
  if (personOf(caller) === null) return reply(403, { error: NO_PERSON });
  const parsed = ChangeSchema.safeParse(raw);
  if (!parsed.success) return reply(400, { error: `Invalid request: ${parsed.error.issues.map((i) => i.path.join(".") || i.code).slice(0, 5).join(", ")}` });
  const change = parsed.data, id = normalizePointId(change.id);
  let writing = false;
  const watched: ChangeDeps = { ...deps, forget: (x) => { writing = true; return deps.forget(x); }, share: (...a) => { writing = true; return deps.share(...a); } };
  try {
    switch (change.action) {
      case "edit": return await edit(watched, caller, change, id);
      case "confirm": case "release": return await decide(watched, caller, change, id);
      case "forget": return await forget(watched, caller, change, id);
      default: return await share(watched, change, id);
    }
  } catch (err) {
    deps.log(err);
    return writing ? reply(502, { error: "The change did not finish. Load the memory again and repeat it." }) : UNREAD;
  }
}
