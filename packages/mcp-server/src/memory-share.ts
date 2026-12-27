// src/memory-share.ts: memory_share, the switch of a stored memory between private and shared (docs/TEAM-MEMORY.md).
//
// Only the owner can switch. Everybody else, a teammate who sees the shared memory included, gets the answer for an
// id that does not exist, and nothing is written.
//
// A memory is more than one record: copies in other tiers, rows in Postgres, texts made from it, and the preview in
// a memory that replaced it. Sharing covers the copies that say the same. Taking back covers everything that is the
// owner's, whatever its text, and the answer names or counts what belongs to teammates.
//
// Every record is read here (index.ts calls this inside asSystem), so nothing about a record that `viewer` does not
// see may leave this module but a number.

import { ALL_ERASURE_COLLECTIONS, COPY_LINK_FIELDS, DERIVED_LINK_FIELDS, NOTE_FIELDS, SOURCE_LINEAGE, anyFieldSet, isPointId, namedIds, normalizePointId, ownEarlierIds, qdrantPointId, replacedBy, withoutPreview } from "./erasure.js";
import { NOTE_COLLECTION, everyPoint, isBeingDeleted } from "./deletion-note.js";
import { auditKeyConfigured, fingerprintOfDigest, textFingerprint } from "./audit-text.js";
import { BackendError, safeBackendError } from "./backend-error.js";
import { contentSha256, isQuarantined, shownSha256 } from "./memory-guard.js";
import { asRead, isUnfinished } from "./stored-text.js";
import { dropWorkflowResults } from "./workflow-results.js";
import { PRIVATE_MEANS, canSee, isOwner, type Viewer } from "./visibility.js";

type Payload = Record<string, unknown>;
export type Visibility = "private" | "project";
type Ref = { collection: string; id: string };
interface Rec extends Ref { payload: Payload }

export interface ShareDeps {
  /** Throws when the store does not answer: the notes of deletes are read with it. */
  getPoint: (collection: string, id: string | number) => Promise<unknown>;
  scrollPoints: (collection: string, filter?: Payload, limit?: number, offset?: string | number, withPayload?: boolean | string[]) => Promise<unknown[]>;
  /** Changes fields of one point while it matches `only`. */
  changePayload: (collection: string, id: string | number, fields: Payload, only: Payload) => Promise<void>;
  deletePoints: (collection: string, ids: Array<string | number>, only?: Payload) => Promise<void>;
  /** The rows of the cold tier in Postgres; null without one. Both throw when it does not answer. */
  cold: { linked: (ids: string[], fields: readonly string[]) => Promise<Array<{ id: string; payload: Payload }>>; change: (id: string, owner: string | null, fields: Payload, read?: Payload) => Promise<void> } | null;
  /** Whether the caller's grants allow a write in this project. */
  mayWrite: (project: string) => Promise<boolean>;
}

export interface ShareResult {
  success: boolean;
  /** Set instead of the rest when nothing was done. */
  error?: string;
  memory_id: string;
  visibility?: Visibility;
  project?: string;
  from?: Visibility;
  changed?: Ref[];
  /** Copies of the owner's that say something else, or are held back: not shared. */
  stays_private?: Ref[];
  /** Fields with notes that teammates now see with the memory. */
  also_visible?: string[];
  /** Teammates' shared records that hold the memory's text, or part of it. */
  still_shared?: Ref[];
  /** How many results that the scheduled workflows made from it were deleted. */
  workflow_results_deleted?: number;
  incomplete?: Array<{ collection: string; id?: string; error: string }>;
  note?: string;
}

const COLD = "postgres_cold";
const said = (err: unknown): string => (err instanceof BackendError ? err.message : safeBackendError(err)).slice(0, 300);
const MAX_PASSES = 3;
const LINKS = [...COPY_LINK_FIELDS, ...DERIVED_LINK_FIELDS, SOURCE_LINEAGE, "previously"];
const refOf = ({ collection, id }: Rec): Ref => ({ collection, id });
const keyOf = (r: Ref): string => `${r.collection}\u0000${r.id}`;
const visibilityOf = (p: Payload): Visibility => (p.visibility === "project" ? "project" : "private");
const projectOf = (p: Payload): string => (typeof p.project === "string" ? p.project : "");
/** The ids of the memories a text was made from, the ones they had before included. */
const madeFrom = (p: Payload): string[] => [
  ...namedIds(p, DERIVED_LINK_FIELDS),
  ...(Array.isArray(p[SOURCE_LINEAGE]) ? p[SOURCE_LINEAGE] as Payload[] : []).flatMap((e) => namedIds(e, ["id", "original_ids"])),
];
const quotes = (p: Payload, ids: ReadonlySet<string>): boolean => replacedBy(p).some((e) => e.preview !== undefined && ids.has(normalizePointId(e.id)));

/** The memory of `viewer` with this id, and what came from it: its copies, the texts made from it, and the records that quote it. */
interface Family { root: Rec | null; copies: Rec[]; derived: Rec[]; quoting: Rec[] }

async function familyOf(deps: ShareDeps, viewer: Viewer, id: string): Promise<{ family: Family; errors: NonNullable<ShareResult["incomplete"]> }> {
  const errors = new Map<string, { collection: string; error: string }>();
  const read = async (filter: (collection: string) => Payload, rowsOf: string[] | null): Promise<Rec[]> => {
    const out: Rec[] = [];
    const failed = (collection: string, err: unknown) => errors.set(collection, { collection, error: said(err) });
    for (const { name } of ALL_ERASURE_COLLECTIONS) {
      try { for (const p of await everyPoint(deps, name, filter(name))) out.push({ collection: name, id: normalizePointId(p.id), payload: p.payload ?? {} }); } catch (err) { failed(name, err); }
    }
    if (deps.cold && rowsOf) {
      try { for (const r of await deps.cold.linked(rowsOf, LINKS)) out.push({ collection: COLD, id: normalizePointId(r.id), payload: r.payload }); } catch (err) { failed(COLD, err); }
    }
    return out;
  };
  const byIds = (ids: string[]): Promise<Rec[]> => { const points = ids.filter(isPointId).map(qdrantPointId); return read(() => ({ must: [{ has_id: points }] }), ids); };

  const linked = await read(() => anyFieldSet(LINKS), null);
  const records = new Map([...linked, ...await byIds([id])].map((r) => [keyOf(r), r]));
  const mine = (r: Rec): boolean => isOwner(viewer, r.payload);
  const roots = [...records.values()].filter((r) => mine(r) && (r.id === id || ownEarlierIds(r.payload).includes(id)));
  // The copy that the others are compared with: one under the id itself, and one that is in use, first.
  const rank = (r: Rec): number => (isQuarantined(r.payload) || isUnfinished(r.payload) ? 4 : 0) + (r.collection === "working_memory" ? 2 : 0) + (r.id === id ? 0 : 1);
  const root = roots.sort((a, b) => rank(a) - rank(b))[0] ?? null;
  if (!root) return { family: { root, copies: [], derived: [], quoting: [] }, errors: [...errors.values()] };

  const copies = new Map(roots.map((r) => [keyOf(r), r])), derived = new Map<string, Rec>();
  const copyIds = new Set([id, ...roots.flatMap((r) => [r.id, ...ownEarlierIds(r.payload)])]), ids = new Set(copyIds);
  for (const looked = new Set([id]); ;) {
    const before = copies.size + derived.size;
    for (const r of records.values()) {
      const k = keyOf(r);
      if (copies.has(k)) continue;
      const own = mine(r);
      if ((own && copyIds.has(r.id)) || namedIds(r.payload, COPY_LINK_FIELDS).some((x) => copyIds.has(x))) {
        copies.set(k, r); derived.delete(k); copyIds.add(r.id); ids.add(r.id);
      } else if (!derived.has(k) && ((own && ids.has(r.id)) || [...madeFrom(r.payload), ...namedIds(r.payload, COPY_LINK_FIELDS)].some((x) => ids.has(x)))) {
        derived.set(k, r); ids.add(r.id);
      }
    }
    // The same id may be in another tier, in a record that names nothing.
    const next = [...ids].filter((x) => !looked.has(x));
    if (next.length > 0) for (const r of await byIds(next)) if (!records.has(keyOf(r))) records.set(keyOf(r), r);
    for (const x of next) looked.add(x);
    if (next.length === 0 && copies.size + derived.size === before) break;
  }
  const quoting = [...records.values()].filter((r) => !copies.has(keyOf(r)) && !derived.has(keyOf(r)) && quotes(r.payload, ids));
  return { family: { root, copies: [...copies.values()], derived: [...derived.values()], quoting }, errors: [...errors.values()] };
}

/** The payload's `previously` without the texts of the memories in `ids`, or of all. */
const withoutQuotes = (p: Payload, ids?: ReadonlySet<string>): Payload => ({ previously: replacedBy(p).map((e) => (!ids || ids.has(normalizePointId(e.id)) ? withoutPreview(e) : e)) });

/**
 * Whether the digest in the entry of a delete is that of `content`: plain in an older entry, else a fingerprint, or one
 * over the plain digest (audit-clean.ts). Without a configured key a fingerprint of another run cannot be compared: "unknown".
 */
function isDigestOf(digest: unknown, content: unknown): boolean | "unknown" {
  if (typeof digest !== "string") return false;
  const plain = contentSha256(content);
  if (digest === plain) return true;
  if (!digest.startsWith("hmac-")) return false;
  return digest === textFingerprint(content) || digest === fingerprintOfDigest(`sha256:${plain}`) || (!auditKeyConfigured() && "unknown");
}
const NOT_CHECKED = "a delete is recorded for this id, and without BPM_AUDIT_KEY it cannot be checked whether it was about this text, so the memory stays private. "
  + "Set BPM_AUDIT_KEY (bash init/ensure-secrets.sh) and restart the server, or store the text as a new memory";

/**
 * The records among `mine` that a delete was meant for and did not reach. Its note says so, except for a delete by
 * somebody who did not see all of the memory: that one leaves no note (erasure.ts mayNote). Its entries in the audit
 * log then count when they are later than the record, and either for the same text or from while the memory was shared.
 * "unknown": there is only an entry that cannot be compared.
 */
async function deletedAmong(deps: ShareDeps, viewer: Viewer, mine: Rec[]): Promise<Map<Rec, true | "unknown">> {
  const out = new Map<Rec, true | "unknown">(), namesOf = (r: Rec): string[] => [r.id, ...namedIds(r.payload, COPY_LINK_FIELDS)];
  const about = [...new Set(mine.flatMap(namesOf))];
  if (about.length === 0) return out;
  const entries = (await everyPoint(deps, NOTE_COLLECTION, { must: [{ key: "action", match: { any: ["forget", "visibility_change"] } }, { key: "details.memory_id", match: { any: about } }] }))
    .map(({ payload: p = {} }) => ({ p, at: Date.parse(String(p.timestamp)), d: (p.details ?? {}) as Payload }));
  const switches = entries.filter(({ p }) => p.action === "visibility_change" && isOwner(viewer, p)).sort((a, b) => a.at - b.at);
  for (const r of mine) {
    const names = namesOf(r), made = Date.parse(String(r.payload.created_at));
    const reached = entries.filter(({ p, at, d }) => p.action === "forget" && d.summary !== "rewritten" && names.includes(String(d.memory_id)) && !(made > at))
      .map(({ at, d }) => switches.filter((s) => s.at <= at && names.includes(String(s.d.memory_id))).at(-1)?.d.to === "project" || isDigestOf(d.content_sha256, r.payload.content));
    if (reached.includes(true) || await isBeingDeleted(deps, r.id, r.payload)) out.set(r, true);
    else if (reached.includes("unknown")) out.set(r, "unknown");
  }
  return out;
}

/** What `error` says when the memory does not have the text that was looked at. */
export const ANOTHER_TEXT = "this memory has another text than the one you looked at";

/**
 * Switch the memory `rawId` of `viewer`. The caller runs this as the system and records what it returns. With `seen`, the
 * digest of the text somebody looked at, only that text is shared.
 */
export async function switchVisibility(deps: ShareDeps, viewer: Viewer, rawId: string, to: Visibility, seen?: string): Promise<ShareResult> {
  const id = normalizePointId(rawId), nothing = (error: string): ShareResult => ({ success: false, error, memory_id: id });
  const changed = new Map<string, Ref>(), failures = new Map<string, { collection: string; id?: string; error: string }>();
  let from: Visibility | undefined, project = "", shown: string[] = [];

  for (let pass = 0; ; pass++) {
    const { family: { root, copies, derived, quoting }, errors } = await familyOf(deps, viewer, id);
    const mine = (r: Rec): boolean => isOwner(viewer, r.payload);
    // What a delete did not reach, because it was private then, is not shown again by a share.
    let deleted = new Map<Rec, true | "unknown">(), known = true;
    if (to === "project") {
      try { deleted = await deletedAmong(deps, viewer, copies.filter(mine)); } catch (err) {
        if (!from) throw err;
        known = false;
        errors.push({ collection: NOTE_COLLECTION, error: said(err) });
      }
    }
    if (!root) {
      if (errors.length > 0 && !from) throw new Error(`the memory could not be looked up: ${errors[0].error}`);
      if (!from) return nothing(`no memory with id ${id}`);
    }
    const other = root !== null && seen !== undefined && shownSha256(root.payload) !== seen;
    if (other) {
      // The write found another text and was left out.
      for (const r of copies) if (visibilityOf(r.payload) === "private") changed.delete(keyOf(r));
      if (changed.size === 0) return nothing(ANOTHER_TEXT);
    }
    if (root && !from) {
      from = visibilityOf(root.payload);
      project = projectOf(root.payload);
      if (to === "project") {
        if (project === "") return nothing("this memory has no project, so there is nobody to share it with");
        if (isQuarantined(root.payload) || isUnfinished(root.payload)) return nothing("this memory is held for review or still being stored, and cannot be shared yet");
        if (deleted.get(root) === "unknown") return nothing(NOT_CHECKED);
        if (deleted.has(root)) return nothing("this memory was deleted while it was shared; what is left of it is private to you, and you can delete it too");
        if (!(await deps.mayWrite(project))) return nothing(`your access does not allow writing in project ${project}`);
      }
    }
    const eligible = (r: Rec): boolean => root !== null && !other && known && !deleted.has(r) && r.payload.content === root.payload.content && projectOf(r.payload) === project && !isQuarantined(r.payload) && !isUnfinished(r.payload);
    const todo: Array<{ rec: Rec; fields: Payload }> = [];
    if (to === "project") {
      for (const rec of copies) if (mine(rec) && eligible(rec) && visibilityOf(rec.payload) === "private") {
        const unowned = rec.payload.owner === undefined || rec.payload.owner === null;
        todo.push({ rec, fields: {
          visibility: "project", ...(unowned ? { owner: viewer.person!.id, owner_assurance: viewer.person!.assurance } : {}),
          ...(replacedBy(rec.payload).some((e) => e.preview !== undefined) ? withoutQuotes(rec.payload) : {}),
        } });
      }
      // The delete began after this call had looked: it did not see what the call then showed.
      for (const rec of deleted.keys()) if (changed.has(keyOf(rec)) && visibilityOf(rec.payload) === "project") todo.push({ rec, fields: { visibility: "private" } });
    } else {
      const ids = new Set([id, ...[...copies, ...derived].map((r) => r.id), ...(root ? ownEarlierIds(root.payload) : [])]);
      for (const rec of [...copies, ...derived]) if (mine(rec) && visibilityOf(rec.payload) === "project") todo.push({ rec, fields: { visibility: "private" } });
      for (const rec of quoting) if (mine(rec) && visibilityOf(rec.payload) === "project") todo.push({ rec, fields: withoutQuotes(rec.payload, ids) });
    }

    for (const { rec } of todo) changed.delete(keyOf(rec)); // written in an earlier pass, and not there now
    if (todo.length === 0 || pass === MAX_PASSES) {
      const incomplete = [...errors, ...todo.map(({ rec }) => failures.get(keyOf(rec)) ?? { ...refOf(rec), error: "it was changed at the same time" })];
      if (root && deleted.has(root)) incomplete.push({ ...refOf(root), error: deleted.get(root) === "unknown" ? NOT_CHECKED : "it was deleted at the same time; what is left of it is private" });
      if (root && other && !deleted.has(root) && visibilityOf(root.payload) === "private") incomplete.push({ ...refOf(root), error: "it got another text at the same time, which was not shared" });
      // Last, when the sources are private: a workflow that stores a result now sees that itself, and takes it back.
      const results = to === "private" ? await dropWorkflowResults(deps, new Set([id, ...[...copies, ...derived].filter(mine).map((r) => r.id), ...(root ? ownEarlierIds(root.payload) : [])])) : { deleted: 0, errors: [] };
      incomplete.push(...results.errors);
      const theirs = to === "private" ? [...copies, ...derived, ...quoting].filter((r) => !mine(r)) : [];
      const still = theirs.filter((r) => canSee(viewer, r.payload));
      const left = to === "project" ? copies.filter((r) => mine(r) && visibilityOf(r.payload) === "private") : [];
      if (to === "project" && root) shown = [...NOTE_FIELDS, "verification_history"].filter((k) => { const v = root.payload[k]; return Array.isArray(v) ? v.length > 0 : typeof v === "string" && v !== ""; });
      return {
        success: incomplete.length === 0, memory_id: id, visibility: to, ...(project ? { project } : {}), from, changed: [...changed.values()],
        ...(left.length > 0 ? { stays_private: left.map(refOf) } : {}),
        ...(shown.length > 0 ? { also_visible: shown } : {}),
        ...(still.length > 0 ? { still_shared: still.map(refOf) } : {}),
        ...(results.deleted > 0 ? { workflow_results_deleted: results.deleted } : {}),
        ...(incomplete.length > 0 ? { incomplete } : {}),
        note: [
          ...(incomplete.length > 0 && !(root && deleted.has(root)) ? ["Not finished: repeat the call to finish it."] : []),
          root && deleted.get(root) === "unknown" ? "This memory is private again: a delete was recorded for its id at the same time."
            : root && deleted.has(root) ? "This memory was deleted while it was being shared. You can delete what is left of it."
            : to === "project"
            ? `Everyone who may read project ${project} sees this memory, and may change or delete it if their grants allow. Summaries and other texts made from it stay as they are.`
            : `${PRIVATE_MEANS} Teammates may have read it. Copies that teammates made of it stay with them.`,
          ...(still.length > 0 ? ["still_shared names those that you can see."] : []),
        ].join(" "),
      };
    }
    for (const { rec, fields } of todo) {
      const owner = typeof rec.payload.owner === "string" ? rec.payload.owner : null;
      try {
        // What becomes readable is what was looked at; to hide it, its owner is enough.
        const asLooked = fields.visibility === "project" || fields.previously !== undefined;
        if (rec.collection === COLD) await deps.cold!.change(rec.id, owner, fields, asLooked ? rec.payload : undefined);
        else {
          const still = owner === null ? { is_empty: { key: "owner" } } : { key: "owner", match: { value: owner } };
          await deps.changePayload(rec.collection, qdrantPointId(rec.id), fields, { must: [still, ...(asLooked ? [asRead(rec.payload)] : [])] });
        }
        if (!deleted.has(rec)) changed.set(keyOf(rec), refOf(rec));
        failures.delete(keyOf(rec));
      } catch (err) {
        failures.set(keyOf(rec), { ...refOf(rec), error: said(err) });
      }
    }
  }
}
