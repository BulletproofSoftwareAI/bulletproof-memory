/**
 * Changes to a stored memory that apply only to the text that was read.
 *
 * Several processes write to one store: a server per client session, the dashboard, the
 * workflows. A read followed by a write by id loses whatever somebody saved in between. Here
 * the store itself checks, as it applies the write, that the point is still as it was read.
 */
import { createHash, randomUUID } from "node:crypto";
import { canonicalizeIdFields, isMissingCollection, leaveTexts, normalizePointId, replacedBy, withoutPreview } from "./erasure.js";
import { isBeingDeleted } from "./deletion-note.js";
import { DeleteRunning, deleteIsRunning } from "./open-delete.js";
import { applyWriteGuard, isQuarantined, type GuardedPayload } from "./memory-guard.js";
import { isRetired } from "./rollback.js";
import { asSystem, currentViewer, ownerOf, sharedAudience, staysWithin, withinFilter, withoutOwner } from "./visibility.js";

type Payload = Record<string, unknown>;
type PointId = string | number;

export interface StoreDeps {
  getPoint: (collection: string, id: any) => Promise<unknown>;
  storePoint: (collection: string, id: any, vector: number[], payload: Payload) => Promise<unknown>;
  /** Stores a point only if there is none with this id. False when the store cannot make sure of that; then nothing was written. */
  createPoint?: (collection: string, id: any, vector: number[], payload: Payload) => Promise<boolean>;
  /** With `only`, a point is deleted only while it matches that condition, checked by the store as it deletes. */
  deletePoints: (collection: string, ids: any[], only?: Payload) => Promise<void>;
  /** Sets payload fields (null removes one) while the point matches `only`, checked by the store as it writes. Never makes a point. */
  changePayload?: (collection: string, id: any, fields: Payload, only: Payload) => Promise<void>;
  /** Replaces the vector while the point matches `only`. Needs Qdrant 1.16. */
  changeVector?: (collection: string, id: any, vector: number[], only: Payload) => Promise<void>;
  generateEmbedding?: (text: string) => Promise<number[] | null>;
  /** Every record with one of these ids, in whatever tier and in `alsoIn`. The caller runs it as the system. */
  readAll?: (ids: string[], alsoIn?: readonly string[]) => Promise<Array<{ collection?: string; id: string; payload: Payload }>>;
  /** For the record of a delete (open-delete.ts), which a store may not have yet. */
  createCollection?: (name: string, size: number, distance: string) => Promise<void>;
  /** To see whether a delete is at work: then no copy is started. */
  scrollPoints?: (collection: string, filter?: any, limit?: number, offset?: any) => Promise<unknown[]>;
  /** What follows from the write screen (index.ts storeDeps). Without it a text that is held back is an error, and nothing is written. */
  guard?: {
    /** Puts a text the screen holds back into quarantine and removes the point, as it was `read` and while `also` holds; false when that changed meanwhile, and then nothing is held. */
    hold: (collection: string, id: any, vector: number[], payload: Payload, read: Payload, also?: Payload[]) => Promise<boolean>;
    /** Reports the decision on a text that was stored. */
    report: (collection: string, id: any, screened: GuardedPayload) => void;
  };
}

const QUARANTINED = "memory_quarantine";
/** Only a quarantine that does not exist holds nothing. One that cannot be read may hold the copy: that is an error. */
const noQuarantine = (collection: string) => (err: unknown): null => { if (collection === QUARANTINED && isMissingCollection(err)) return null; throw err; };

/** On a copy: a random value of the mover that made it or last wrote it, so that a mover knows its own. */
export const COPIED_BY = "copied_by";
/**
 * On a copy that its mover has not settled yet: until when it has time for that. Readers do not show such a copy and
 * other movers do not take it for a source. It can always be dropped, because its source goes only after this field.
 */
export const UNFINISHED = "unfinished_until";
const UNFINISHED_MS = 10 * 60_000;
export const unfinishedUntil = (): string => new Date(Date.now() + UNFINISHED_MS).toISOString();
export const isUnfinished = (payload: unknown): boolean => typeof (payload as Payload | undefined)?.[UNFINISHED] === "string";
/** The mark on a point that was there and that the mover with `mark` has written over. */
const overMark = (mark: string) => `${mark}+`;

/** An update_filter that no point matches: an upsert with it makes a missing point and leaves one that is there (Qdrant 1.16). */
export const ONLY_IF_ABSENT: Payload = { must: [{ is_empty: { key: COPIED_BY } }, { key: COPIED_BY, match: { value: "nobody" } }] };

/** On a point without a content field: a random value that every change of its text sets, so that two changes in one millisecond differ. */
export const REV_FIELD = "rev";
/** Hide a memory (rollback.ts, memory-guard.ts): a copy made without one would show it again. */
const HIDING_MARKS = ["retired_by_rollback", "quarantine_status"];
export const isOrLacks = (payload: Payload, key: string): Payload => (typeof payload[key] === "string" ? { key, match: { value: payload[key] } } : { is_empty: { key } });
/** Set together with a counter or by a move, which is no change of the text. */
const COUNTED_AT = ["last_used", "last_recalled", "last_accessed_at", "copied_by", "unfinished_until"];

/** The condition that a point is as it was read: the same entry and the same text. An episode, a procedure or a trajectory has its text in other fields: then every plain text field counts, and REV_FIELD for the lists. */
export function asRead(payload: Payload): Payload {
  // Every entry written under one scratch key has the same point id: created_at tells them apart.
  const entry = typeof payload.key !== "string" ? null : typeof payload.created_at === "string" ? { key: "created_at", match: { value: payload.created_at } } : { is_empty: { key: "created_at" } };
  return { must: [
    ...(typeof payload.content === "string" ? [{ key: "content", match: { value: payload.content } }]
      : [{ is_empty: { key: "content" } }, ...(typeof payload[REV_FIELD] === "string" ? [] : [{ is_empty: { key: REV_FIELD } }]),
        ...Object.keys(payload).filter((k) => typeof payload[k] === "string" && ![...COUNTED_AT, ...HIDING_MARKS].includes(k)).sort().map((key) => ({ key, match: { value: payload[key] } }))]),
    ...HIDING_MARKS.map((k) => isOrLacks(payload, k)),
    ...(entry ? [entry] : []),
  ] };
}

/**
 * What may differ between two reads of one entry that is still the same: counters and their times, where it sits, and
 * who copied it. `pinned` is looked at on its own. A field that is not named here counts as a change: then a move
 * leaves the memory where it is until the next run, which loses nothing.
 */
const MAY_DIFFER = new Set([...COUNTED_AT, "access_count", "recall_count", "recall_score", "times_used", "use_count", "usage_count", "tier", "pinned", "pinned_at"]);
const compared = (p: Payload): Array<[string, unknown]> => Object.entries(p)
  .filter(([k, v]) => !MAY_DIFFER.has(k) && v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0)).sort(([a], [b]) => (a < b ? -1 : 1));
/** Keys in one order at every depth: another writer may have stored them in another. */
const inOrder = (v: unknown): unknown => (Array.isArray(v) ? v.map(inOrder)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, inOrder(x)])) : v);
/** The same comparison as a value: a caller that hands it back later names what it read. */
export const entryDigest = (p: Payload): string => createHash("sha256").update(JSON.stringify(inOrder(compared(p)))).digest("hex");
/** Whether two reads show the same entry: every field, its notes and lists too, except MAY_DIFFER. */
export const sameEntry = (a: Payload, b: Payload): boolean => JSON.stringify(inOrder(compared(a))) === JSON.stringify(inOrder(compared(b)));

/**
 * asRead for the whole entry: every value that was read, as far as the store can compare it. It cannot say "and no
 * other field", so a caller that removes the entry reads it once more right before (removeAsRead).
 */
function wholeAsRead(payload: Payload): Payload {
  const exact = (v: unknown) => typeof v === "string" || typeof v === "boolean" || Number.isSafeInteger(v);
  const conditions = compared(payload).flatMap(([key, v]): Payload[] => {
    if (exact(v)) return [{ key, match: { value: v } }];
    if (!Array.isArray(v)) return [];
    return [{ key, values_count: { gte: v.length, lte: v.length } }, ...v.flatMap((e): Payload[] => {
      if (exact(e)) return [{ key, match: { value: e } }];
      const must = e && typeof e === "object" && !Array.isArray(e) ? Object.entries(e).filter(([, x]) => exact(x)).map(([k, x]) => ({ key: k, match: { value: x } })) : [];
      return must.length > 0 ? [{ nested: { key, filter: { must } } }] : [];
    })];
  });
  return { must: [asRead(payload), ...conditions] };
}

const isHidden = (p: Payload, key: string): boolean => (key === "quarantine_status" ? p[key] === "quarantined" : Boolean(p[key]));
/** What a stored copy keeps when it gets its source's payload. */
const pinOf = (copy: Payload): Payload => (copy.pinned === true ? { pinned: true, pinned_at: copy.pinned_at } : {});
/** When the text was last changed, or made; NaN when the payload does not say. */
const changedAt = (p: Payload): number => Date.parse(String(p.updated_at ?? p.created_at));

/** In team mode: whether `copy` may get what `memory` says, because nobody sees the copy who does not see the memory. */
const mayGet = (copy: Payload, memory: Payload): boolean => !currentViewer().team || staysWithin(copy, memory);
/** The same as a condition of the write: the copy may be shared after it was read. */
const stillWithin = (memory: Payload): Payload[] => (currentViewer().team ? [withinFilter(memory)] : []);

/**
 * `next`, which an automatic step writes over the record `there`: the later of the two expiry dates stays, and none is
 * later than any, so a copy never makes a record go before its own time. A date that cannot be read counts as none on
 * the record, and says nothing in `next`. Only a new record, or a person's change of the level, sets a date.
 */
export function lastingDate(there: Payload, next: Payload): Payload {
  if (isUnfinished(there) || (there.expires_at ?? null) === (next.expires_at ?? null)) return next; // an unfinished copy is still being made
  const ends = (v: unknown, unreadable: number): number => (!v ? Infinity : typeof v !== "string" || Number.isNaN(Date.parse(v)) ? unreadable : Date.parse(v));
  const kept = ends(next.expires_at, -Infinity) > ends(there.expires_at, Infinity) ? next : there;
  return { ...next, expires_at: kept.expires_at ?? null }; // null removes the field
}
/** For a write that changes the expiry date: the condition that it is still the one that was read. */
export const dateAsRead = (read: Payload, fields: Payload): Payload[] => ("expires_at" in fields && (!read.expires_at || typeof read.expires_at === "string") ? [isOrLacks(read, "expires_at")] : []);
/** Whether the date that was written is there. */
export const hasDate = (now: Payload, fields: Payload): boolean => !("expires_at" in fields) || (now.expires_at ?? null) === (fields.expires_at ?? null);

/** How often a point that keeps changing is read again before it is left as it is and reported. */
export const MAX_TRIES = 10;

/**
 * Change a stored point only while it is still as it was `read`: false when somebody changed or
 * removed it meanwhile. The store checks the condition as it applies the write, but answers the
 * same either way, so the point is read back. The text goes first and the vector second: an
 * embedder outage leaves a point that is harder to find, not its old text.
 *
 * `next` passes the write screen as in a store: credentials are masked, and a text it holds back
 * goes to quarantine instead (true: the point no longer has its old text). `vector` is the one of `next`.
 */
export async function changeStored(deps: StoreDeps, collection: string, id: PointId, read: Payload, next: Payload, vector?: number[], also: Payload[] = []): Promise<boolean> {
  if (!deps.changePayload) throw new Error("this store cannot make a conditional change");
  next = lastingDate(read, next);
  const screened = applyWriteGuard(collection, next);
  if (!isQuarantined(next) && (screened.blocked || isQuarantined(screened.payload))) { // one that is held already stays where it is
    const held = vector ?? await deps.generateEmbedding?.(String(next.content ?? ""));
    if (!deps.guard || !held) throw new Error("a text the write screen holds back could not be put into quarantine");
    return deps.guard.hold(collection, id, held, next, read, also);
  }
  const text = canonicalizeIdFields(collection, screened.payload);
  const vectors = read.content !== text.content; // the same text keeps its own
  const fields: Payload = {};
  for (const k of new Set([...Object.keys(read), ...Object.keys(text)])) {
    if (JSON.stringify(read[k]) !== JSON.stringify(text[k])) fields[k] = text[k] ?? null; // null removes the field
  }
  // Another text goes only to those who saw the point when it was read: `fields` leaves out what is the same.
  if (vectors) also = [...also, ...["visibility", "owner", "owner_assurance", "project"].map((k) => isOrLacks(read, k))];
  also = [...also, ...dateAsRead(read, fields)];
  await deps.changePayload(collection, id, fields, also.length ? { must: [asRead(read), ...also] } : asRead(read));
  const after = (await deps.getPoint(collection, id) as { payload?: Payload } | null)?.payload;
  if (!after || JSON.stringify(asRead(after)) !== JSON.stringify(asRead(text)) || !hasDate(after, fields)) return false;
  if (screened.guard) deps.guard?.report(collection, id, screened);
  if (!vectors) return true;
  const fresh = vector && text.content === next.content ? vector : deps.generateEmbedding ? await deps.generateEmbedding(String(text.content ?? "")).catch(() => null) : null;
  if (fresh && deps.changeVector) await deps.changeVector(collection, id, fresh, asRead(text));
  else console.error(`[stored-text] ${collection}/${normalizePointId(id)}: its new text could not be embedded, so search may miss it`);
  return true;
}

/**
 * Remove a point only while it is exactly as it was `read`: the whole entry, the marks that hide it, and COPIED_BY, so
 * that nobody has written over it since; and not pinned since. True when it is gone. Every write of a copy leaves a new
 * COPIED_BY, so two movers never remove each other's work: what one relies on is no longer what the other read.
 * `mark`: the COPIED_BY it has by now, when this caller put it there after the read. `also`: more that must still hold.
 *
 * Text in it of a memory whose own delete is not finished is first put on the record of that delete (leaveTexts).
 *
 * Not seen: a field the entry did not have, added in the moment between the read here and the removal.
 */
export async function removeAsRead(deps: Pick<StoreDeps, "getPoint" | "deletePoints"> & Partial<Pick<StoreDeps, "storePoint" | "createCollection">>, collection: string, id: PointId, read: Payload | undefined, mark?: string, also: Payload[] = []): Promise<boolean> {
  await leaveTexts(deps, normalizePointId(id), read ?? {});
  const now = await deps.getPoint(collection, id) as { payload?: Payload } | null;
  if (!now) return true;
  if (!sameEntry(now.payload ?? {}, read ?? {})) return false;
  const { must } = wholeAsRead(read ?? {}) as { must: Payload[] };
  const by = mark ?? read?.[COPIED_BY];
  await deps.deletePoints(collection, [id], { must: [
    ...must,
    typeof by === "string" ? { key: COPIED_BY, match: { value: by } } : { is_empty: { key: COPIED_BY } },
    ...(read?.pinned === true ? [] : [{ must_not: [{ key: "pinned", match: { value: true } }] }]),
    ...also,
  ] });
  return (await deps.getPoint(collection, id)) === null;
}

/** A copy does not bring back the preview of a memory that is deleted (erasure.ts stripPreviews). */
async function withoutDeletedPreviews(deps: StoreDeps, payload: Payload): Promise<Payload> {
  const list = replacedBy(payload), gone = new Set<unknown>();
  for (const e of list) if (e.preview !== undefined && await isBeingDeleted(deps, e.id, undefined)) gone.add(e);
  return gone.size > 0 ? { ...payload, previously: list.map((e) => (gone.has(e) ? withoutPreview(e) : e)) } : payload;
}
/** Written over a copy that is there: a preview comes only from that copy. */
const previewsOf = (there: Payload, payload: Payload): Payload => {
  const list = replacedBy(payload), own = replacedBy(there);
  return list.some((e) => e.preview !== undefined)
    ? { ...payload, previously: list.map((e) => own.find((o) => normalizePointId(o.id) === normalizePointId(e.id) && o.preview === e.preview) ?? withoutPreview(e)) } : payload;
};

/** Thrown by a mover whose copy the write screen holds back: the source is where it was, and nothing counts as moved. */
export class HeldBack extends Error {
  constructor(where: string) { super(`The write screen holds the copy back: ${where}. The memory stays where it is, and nothing was moved`); }
}
const inQuarantine = (id: PointId): string => `it is in quarantine (${normalizePointId(id)}) until an operator reviews it`;
/** Whether a store of this memory would land in quarantine: the write screen holds it, or it is held where it is. */
const landsInQuarantine = (collection: string, payload: Payload): boolean => {
  const screened = applyWriteGuard(collection, payload);
  return screened.blocked || isQuarantined(screened.payload);
};

/** What the review of a copy sets on it, a time the consolidation sets on a memory that stays the same, and the date that finishMove settles. */
const REVIEWED = new Set(["guard", "quarantine_status", "released_by", "released_at", "released_content_sha256", "released_via", "release_screen", "release_note", "can_use_as_instruction", "requires_user_confirmation", "last_consolidated", "expires_at"]);
/**
 * Whether `copy`, which an operator released, is what a move of the memory with `read` would store as `payload`: complete,
 * shown, for the same people, with its text, its type and everything else the move takes along. What the mover sets may differ.
 */
function isTheCopy(collection: string, read: Payload, payload: Payload, copy: Payload): boolean {
  const next = applyWriteGuard(collection, payload).payload, value = (v: unknown) => JSON.stringify(inOrder(v ?? null));
  return copy.quarantine_status === "released" && !isRetired(copy) && copy.status !== "superseded" && !isUnfinished(copy) && mayGet(copy, read)
    && (read.pinned !== true || copy.pinned === true) && copy.content === next.content && value(copy.type) === value(next.type)
    && compared(read).every(([k, v]) => REVIEWED.has(k) || value(payload[k]) !== value(v) || value(copy[k]) === value(next[k]));
}
/**
 * The copy is there since its release. It gets the dates this move would set (`payload`), so that it is kept at least
 * as long as a new copy would be (lastingDate), and nothing else of it changes. Only when it is read back with them is the source removed, as it was read.
 */
async function finishMove(deps: StoreDeps, from: Place & { read: Payload }, to: Place & { read: Payload }, payload: Payload): Promise<void> {
  payload = lastingDate(to.read, payload);
  const dates = Object.fromEntries(["expires_at", "retention_expires"].filter((k) => (to.read[k] ?? null) !== (payload[k] ?? null)).map((k) => [k, payload[k] ?? null]));
  if (Object.keys(dates).length > 0) await deps.changePayload!(to.collection, to.id, dates, { must: [wholeAsRead(to.read), isOrLacks(to.read, COPIED_BY), { is_empty: { key: UNFINISHED } }, ...stillWithin(from.read)] });
  const copy = (await deps.getPoint(to.collection, to.id) as { payload?: Payload } | null)?.payload;
  if (!copy || isUnfinished(copy) || !sameEntry(copy, { ...to.read, ...dates })) throw new Error("the released copy was changed or removed meanwhile: the memory stays where it is");
  if (!(await removeAsRead(deps, from.collection, from.id, from.read))) throw new Error("the memory was changed, pinned or hidden while it was moved: it stays, and so does its released copy");
}
const otherCopy = (collection: string, id: PointId): string => `a copy that was reviewed is in ${collection} already (${normalizePointId(id)}), but it is hidden, or not the same as this move would store now`;

/** Before a copy is started. */
async function noDeleteAtWork(deps: StoreDeps): Promise<void> {
  if (deps.scrollPoints && await deleteIsRunning({ scrollPoints: deps.scrollPoints })) throw new DeleteRunning();
}

/**
 * Store a copy under the id its source has: "made", or "changed" when one is already there. That one
 * is replaced only while it has the same text or is known to be older, keeps its pin, and is left when
 * it is hidden and its source is not, or when more people see it than its source (team mode): false when
 * it is left, and then nothing was written. False too when
 * the memory is being deleted; throws when that cannot be read, and DeleteRunning while any delete is at work.
 *
 * With `mark`, "made" says for certain that this caller made the copy, which is UNFINISHED until settleCopy.
 * Throws when the store cannot make sure of that: a copy somebody else made meanwhile would be written over. Throws
 * HeldBack, and nothing is written, when the write screen would hold the text and a copy or a held text is there already.
 * `from`, for a move: when the copy that is there was released by an operator and is the one the move would make
 * (isTheCopy), finishMove does the rest, and the answer is "finished": there is nothing to settle.
 */
export async function storeOver(deps: StoreDeps, collection: string, id: PointId, vector: number[], payload: Payload, mark?: string, from?: Place & { read: Payload }): Promise<"made" | "changed" | "finished" | false> {
  if (await isBeingDeleted(deps, id, payload)) return false;
  await noDeleteAtWork(deps);
  payload = { ...await withoutDeletedPreviews(deps, payload), [COPIED_BY]: mark ?? randomUUID() };
  delete payload[UNFINISHED];
  const unfinished = { ...payload, [UNFINISHED]: unfinishedUntil() };
  let there = (await deps.getPoint(collection, id) as { payload?: Payload } | null)?.payload;
  if (mark && landsInQuarantine(collection, payload)) {
    // A source that is held where it is hides the copy that is there (below), and adds nothing to the quarantine.
    const released = from && there?.quarantine_status === "released", hides = there && !released && isQuarantined(payload);
    if (!hides && await deps.getPoint(QUARANTINED, id).catch(noQuarantine(QUARANTINED))) throw new HeldBack(inQuarantine(id));
    if (released) {
      if (!isTheCopy(collection, from.read, payload, there!)) throw new HeldBack(otherCopy(collection, id));
      await finishMove(deps, from, { collection, id, read: there! }, payload);
      return "finished";
    }
    if (there && !hides && !isUnfinished(there)) throw new HeldBack(`the one that is in ${collection} already is left as it is`);
  }
  if (!there && mark) {
    if (!(await deps.createPoint?.(collection, id, vector, unfinished))) throw new Error("copying a memory needs Qdrant 1.16 or later, or its version could not be read; nothing was copied");
    there = (await deps.getPoint(collection, id) as { payload?: Payload } | null)?.payload;
    if (!there || there[COPIED_BY] === mark) return "made"; // gone again, or held back by the write screen: settleCopy looks
  }
  if (there && isUnfinished(there)) {
    // Another mover's copy that it has not settled, and may never: taken over, unless it was settled meanwhile.
    if (!mark || !mayGet(there, payload)) return false;
    const as = [...[COPIED_BY, UNFINISHED].map((k) => isOrLacks(there!, k)), ...stillWithin(payload)];
    if (!(await changeStored(deps, collection, id, there, unfinished, vector, as))) return false;
    const now = (await deps.getPoint(collection, id) as { payload?: Payload } | null)?.payload;
    return !now || now[COPIED_BY] === mark ? "made" : false;
  }
  if (there) {
    payload = { ...previewsOf(there, payload), [COPIED_BY]: mark ? overMark(mark) : randomUUID() }; // never the same value twice: it says that nobody has written since
    const replace = typeof payload.content === "string" && (there.content === payload.content || changedAt(there) < changedAt(payload))
      && !HIDING_MARKS.some((k) => isHidden(there, k) && !isHidden(payload, k)) && mayGet(there, payload);
    return replace && await changeStored(deps, collection, id, there, { ...payload, ...pinOf(there) }, vector, stillWithin(payload)) && "changed";
  }
  await deps.storePoint(collection, id, vector, payload);
  return "made";
}

/**
 * Store a copy under a new id, UNFINISHED until settleCopy, and return that id. False, and nothing is written, when the memory is being deleted; throws DeleteRunning while another one is.
 * `from.collection`, for a move: HeldBack when a copy of the same text of this memory waits in quarantine already. When an
 * operator released one into `to.collection` and it is the one the move would make (isTheCopy), finishMove does the rest and
 * the id of that copy is returned: another id than `to.id` says that there is nothing to settle. HeldBack too when it is not, and another would be held.
 */
export async function storeNew(deps: StoreDeps, from: { collection?: string; id: PointId; read: Payload }, to: { collection: string; id: PointId; mine: string }, vector: number[], payload: Payload): Promise<PointId | false> {
  if (await isBeingDeleted(deps, from.id, from.read)) return false;
  await noDeleteAtWork(deps);
  if (from.collection && deps.scrollPoints) {
    const lands = landsInQuarantine(to.collection, payload);
    const copies = async (collection: string, ...must: Payload[]) => await deps.scrollPoints!(collection, { must: [{ key: "original_id", match: { value: normalizePointId(from.id) } }, ...must] }, 100)
      .catch((err: unknown) => { if (isMissingCollection(err)) return []; throw err; }) as Array<{ id: PointId; payload?: Payload }>;
    const [waits] = lands ? await copies(QUARANTINED, { key: "quarantined_from", match: { value: to.collection } },
      { key: "content", match: { value: applyWriteGuard(to.collection, payload).payload.content } }, { is_empty: { key: UNFINISHED } }) : [];
    if (waits) throw new HeldBack(inQuarantine(waits.id));
    const reviewed = await copies(to.collection, { key: "quarantine_status", match: { any: ["released", "quarantined"] } });
    const done = reviewed.find((c) => isTheCopy(to.collection, from.read, payload, c.payload ?? {}));
    if (done) {
      await finishMove(deps, { collection: from.collection, id: from.id, read: from.read }, { collection: to.collection, id: done.id, read: done.payload ?? {} }, payload);
      return done.id;
    }
    if (lands && reviewed.length > 0) throw new HeldBack(otherCopy(to.collection, reviewed[0].id));
  }
  // A copy is for the same people as its source.
  if (currentViewer().team) payload = { ...withoutOwner(payload), ...(from.read.project === undefined ? {} : { project: from.read.project }), ...ownerOf(from.read) };
  await deps.storePoint(to.collection, to.id, vector, { ...await withoutDeletedPreviews(deps, payload), [COPIED_BY]: to.mine, [UNFINISHED]: unfinishedUntil() });
  return to.id;
}

/**
 * Store a text built from memories (a summary, a merge, an extracted fact) under a new id. Every such text goes through
 * here. It is UNFINISHED, so shown to nobody, until the notes of all its sources have been looked at again: a delete
 * that began before has its note there, and one that begins later finds this point. The sources themselves are read
 * again too: one that is not found, or was retired or put into quarantine meanwhile, counts as deleted, and when one is no longer shared
 * the text is not either. Found means in the `collection` it was read from, or, when it was moved, elsewhere with the same
 * creation date: another memory can have the same id.
 *
 * Returns the ids of the sources that are gone, retired, held in quarantine or being deleted: then nothing is kept, and the
 * caller builds it from the others or says that it was held back. [] when it is stored. Throws when a note, a source or
 * the point cannot be read; then nothing is kept either.
 */
export async function storeDerived(deps: StoreDeps, to: { collection: string; id: PointId }, vector: number[], payload: Payload, sources: ReadonlyArray<{ collection?: string; id: PointId; read: Payload | undefined }>): Promise<string[]> {
  // In team mode a text made from memories is shared only when all of them are shared with the same
  // project. In every other case it belongs to the caller alone, whatever `payload` copied.
  const project = currentViewer().team ? sharedAudience(sources.map((s) => s.read)) : null;
  if (currentViewer().team) {
    payload = { ...withoutOwner(payload), ...(project === null ? {} : { project, visibility: "project" }) };
  }
  const isSource = (s: (typeof sources)[number], r: { collection?: string; payload: Payload }) => {
    const [read, now] = [s.read, r.payload].map((p) => Date.parse(String(p?.created_at)));
    return read === now || (r.collection === s.collection && (Number.isNaN(read) || Number.isNaN(now)));
  };
  const deleted = async (now?: ReadonlyArray<{ collection?: string; id: string; payload: Payload }>) => {
    const out: string[] = [], hidden = (p: Payload | undefined) => isRetired(p) || isQuarantined(p);
    const gone = (s: (typeof sources)[number]) => { const rows = now?.filter((r) => r.id === normalizePointId(s.id)); return rows !== undefined && (!rows.some((r) => isSource(s, r)) || rows.some((r) => hidden(r.payload))); };
    for (const s of sources) if (hidden(s.read) || gone(s) || await isBeingDeleted(deps, s.id, s.read, true)) out.push(normalizePointId(s.id));
    return out;
  };
  const before = await deleted();
  if (before.length > 0) return before;
  const mine = { key: COPIED_BY, match: { value: randomUUID() } };
  await deps.storePoint(to.collection, to.id, vector, { ...payload, [COPIED_BY]: mine.match.value, [UNFINISHED]: unfinishedUntil() });
  const places = [to.collection, QUARANTINED]; // the write screen may have held it
  try {
    const ids = [...new Set(sources.map((s) => normalizePointId(s.id)))];
    const now = deps.readAll && ids.length > 0 ? await asSystem(() => deps.readAll!(ids, sources.flatMap((s) => s.collection ?? []))) : undefined;
    const after = await deleted(now);
    // Who takes a source back after this read finds the text, and takes it back too (memory-share.ts).
    const shared = project !== null && now !== undefined && sharedAudience(now.map((r) => r.payload)) === project;
    const release = (at: string) => { const change = () => deps.changePayload!(at, to.id, { [UNFINISHED]: null, ...(project !== null && !shared ? { visibility: "private" } : {}) }, { must: [mine] }); return project !== null && !shared ? asSystem(change) : change(); };
    for (const collection of places) {
      const at = async () => (await deps.getPoint(collection, to.id).catch(noQuarantine(collection)) as { payload?: Payload } | null)?.payload;
      if ((await at())?.[COPIED_BY] !== mine.match.value) continue;
      if (after.length > 0) {
        await deps.deletePoints(collection, [to.id], { must: [mine] });
        if ((await at())?.[COPIED_BY] === mine.match.value) throw new Error(`${collection}/${normalizePointId(to.id)} could not be removed: it may have the text of a deleted memory`);
        return after;
      }
      await release(collection);
      const stored = await at();
      if (stored && !isUnfinished(stored)) return [];
    }
    if (after.length > 0) return after;
    throw new Error(`${to.collection}/${normalizePointId(to.id)} was removed by another job while it was stored`);
  } catch (err) { // nobody has been told of it: it goes at once if the store lets it, else dropUnfinished removes it
    for (const collection of places) await deps.deletePoints(collection, [to.id], { must: [mine] }).catch(() => {});
    throw err;
  }
}

/**
 * Drop copies whose mover has had its time and did not settle them: it died, or it is slow and will find its copy gone
 * and keep the source. One conditional delete each. Returns how many it asked for.
 */
export async function dropUnfinished(deps: Pick<StoreDeps, "deletePoints"> & { scrollPoints: (collection: string, filter?: any, limit?: number) => Promise<unknown[]> }, collections: readonly string[], now = Date.now()): Promise<number> {
  let dropped = 0;
  for (const collection of collections) {
    const found = await deps.scrollPoints(collection, { must_not: [{ is_empty: { key: UNFINISHED } }] }, 1000).catch(() => []) as Array<{ id: PointId; payload?: Payload }>;
    for (const { id, payload } of found) {
      if (!payload || !isUnfinished(payload) || Date.parse(String(payload[UNFINISHED])) > now) continue;
      await deps.deletePoints(collection, [id], { must: [COPIED_BY, UNFINISHED].map((k) => isOrLacks(payload, k)) });
      dropped++;
    }
  }
  return dropped;
}

type Place = { collection: string; id: PointId };
/**
 * After a copy was stored. "Remove only what is exactly as I read it, and take back only what nobody relies on."
 *
 * The memory is being deleted: what this caller wrote goes, the source is left to the delete (false).
 * `to.mine`, the mark storeOver answered "made" for, or of a new id: the copy is UNFINISHED. When its source is no
 * longer as it was `read`, it is dropped (false). Else the field is taken off, the copy is read back, and only then
 * does a "move" remove the source. A copy that is not this caller's any more is left, and so is the source. A "move"
 * whose copy the write screen has put into quarantine leaves it there, and the source where it is, and throws HeldBack.
 * Without `to.mine` the copy was there before and is never taken back for a source that is gone: it may be the last one.
 *
 * A source that was changed after that stays (false). A copy under the same id becomes what the source is now; one that
 * has another text which is not known to be older gets only the source's pin and marks. A copy that has to stay ("over"
 * a point that was there, or pinned) gets the marks that hide the source. Throws when the copy could not be settled.
 */
export async function settleCopy(deps: StoreDeps, from: Place & { read: Payload }, to: Place & { mine?: string; /** The mark given to storeOver. */ wrote?: string }, how: "move" | "copy" | "over"): Promise<boolean> {
  const at = async (p: Place) => (await deps.getPoint(p.collection, p.id) as { payload?: Payload } | null)?.payload;
  const same = sameEntry;
  const sameText = (a: Payload, b: Payload) => JSON.stringify(asRead(a)) === JSON.stringify(asRead(b));
  const mark = to.mine, wrote = mark ? [mark] : to.wrote ? [to.wrote, overMark(to.wrote)] : [];
  /** Where this caller's copy is: the write screen may have held it. */
  const mineAt = async (): Promise<(Place & { payload: Payload }) | null> => {
    for (const collection of [to.collection, QUARANTINED]) {
      const payload = await at({ collection, id: to.id }).catch(noQuarantine(collection)) ?? undefined;
      if (payload && wrote.includes(String(payload[COPIED_BY]))) return { collection, id: to.id, payload };
    }
    return null;
  };
  /** Whatever became of it since: only the mark counts. */
  const drop = async (): Promise<void> => {
    for (let tries = 0; tries < MAX_TRIES; tries++) {
      const copy = await mineAt();
      if (!copy) return;
      await deps.deletePoints(copy.collection, [copy.id], { must: [{ key: COPIED_BY, match: { value: copy.payload[COPIED_BY] } }] });
    }
    throw new Error(`the copy ${to.collection}/${normalizePointId(to.id)} could not be removed: it may have the text of a deleted memory`);
  };
  if (await isBeingDeleted(deps, from.id, from.read)) { await drop(); return false; }
  for (let tries = 0; mark; tries++) {
    const now = await at(from), copy = await mineAt();
    if (!copy) return false;
    if (!now || !same(now, from.read) || (now.pinned === true) !== (from.read.pinned === true)) {
      // A copy whose source stays follows it; any other is dropped, and the source stays as it is.
      if (!now || how === "move" || tries >= MAX_TRIES || copy.collection !== to.collection || normalizePointId(to.id) !== normalizePointId(from.id)
        || HIDING_MARKS.some((k) => isHidden(now, k)) || !mayGet(copy.payload, now)) { await drop(); return false; }
      const next = { ...now, ...(copy.payload.tier ? { tier: copy.payload.tier } : {}), [COPIED_BY]: mark, [UNFINISHED]: copy.payload[UNFINISHED] };
      await changeStored(deps, copy.collection, copy.id, copy.payload, next, undefined, [{ key: COPIED_BY, match: { value: mark } }, ...stillWithin(now)]);
      from = { ...from, read: now };
      continue;
    }
    if (isUnfinished(copy.payload)) {
      const clean = await withoutDeletedPreviews(deps, copy.payload);
      if (clean !== copy.payload) await deps.changePayload!(copy.collection, copy.id, { previously: clean.previously }, { must: [{ key: COPIED_BY, match: { value: mark } }] });
      await deps.changePayload!(copy.collection, copy.id, { [UNFINISHED]: null }, { must: [asRead(copy.payload), { key: COPIED_BY, match: { value: mark } }] });
      const kept = await mineAt();
      if (!kept) return false;
      // A delete may have taken a quote out of its notes meanwhile: that is still this copy.
      if (isUnfinished(kept.payload) || !sameText(kept.payload, copy.payload)) { await drop(); return false; }
    }
    if (how === "move" && copy.collection !== to.collection) {
      if (await isBeingDeleted(deps, from.id, from.read)) { await drop(); return false; }
      throw new HeldBack(inQuarantine(copy.id));
    }
    break;
  }
  if (how === "move") {
    if (await removeAsRead(deps, from.collection, from.id, from.read)) return true;
  }
  for (let tries = 0; tries < MAX_TRIES; tries++) { // either point may change once more
    const now = await at(from);
    if (now ? how !== "move" && same(now, from.read) : how !== "copy" || mark) {
      if (!now && await isBeingDeleted(deps, from.id, from.read)) { await drop(); return false; }
      return true;
    }
    const copy = await at(to);
    if (!copy) return false;
    if (!now) {
      if (copy.pinned === true && from.read.pinned !== true) return true; // pinned here since; a pin that came with the copy is the source's
      if (await removeAsRead(deps, to.collection, to.id, copy)) return false;
      continue;
    }
    if (normalizePointId(to.id) === normalizePointId(from.id)) {
      const ours = mayGet(copy, now) && (copy.content === now.content || copy.content === from.read.content || changedAt(copy) < changedAt(now));
      if (!ours) {
        const marks = HIDING_MARKS.filter((k) => isHidden(now, k) && !isHidden(copy, k));
        const add: Payload = { ...(copy.pinned === true ? {} : pinOf(now)), ...Object.fromEntries(marks.map((k) => [k, now[k]])) };
        if (Object.keys(add).length === 0 || await changeStored(deps, to.collection, to.id, copy, { ...copy, ...add })) return false;
        continue;
      }
      if (await changeStored(deps, to.collection, to.id, copy, { ...Object.fromEntries(HIDING_MARKS.filter((k) => isHidden(copy, k)).map((k) => [k, copy[k]])), ...previewsOf(copy, now), [COPIED_BY]: randomUUID(), ...(copy.tier ? { tier: copy.tier } : {}), ...pinOf(copy) }, undefined, stillWithin(now))) {
        // What was written here was read before: a delete may have taken a quote out of the source since.
        const again = await at(from);
        if (!again || same(again, now)) return false;
      }
    } else if (how === "move" && now[COPIED_BY] !== from.read[COPIED_BY] && (JSON.stringify(asRead(now)) === JSON.stringify(asRead(from.read)) || (now.content !== from.read.content && changedAt(now) <= changedAt(from.read)))) {
      // Another job has written the source since, or made it again after it was removed here, and may take it away
      // again. So somebody may rely on this copy, and it stays: two copies, never none. The same when it has an older text there.
      return true;
    } else if (mark && copy[COPIED_BY] !== mark) {
      return false; // somebody has written on this copy since: it is theirs
    } else if (how !== "over" && copy.pinned !== true) {
      if (await removeAsRead(deps, to.collection, to.id, copy)) return false;
    } else {
      const marks = HIDING_MARKS.filter((k) => now[k]);
      if (marks.length > 0) await deps.changePayload!(to.collection, to.id, Object.fromEntries(marks.map((k) => [k, now[k]])), { must: [asRead(copy), isOrLacks(copy, COPIED_BY)] });
      const after = await at(to);
      if (!after || marks.every((k) => after[k] === now[k])) return false;
    }
  }
  throw new Error(`${from.collection}/${normalizePointId(from.id)} was changed while it was copied, and its copy ${to.collection}/${normalizePointId(to.id)} kept changing too: it may still have the earlier text`);
}
