/**
 * The note a delete writes before it looks for copies: which id, and when. No text and no hash.
 *
 * A move and a delete can run at the same time, in different processes. A delete that only searches can miss a copy
 * that is stored behind it. So it says first what it deletes, and every move looks here before it stores a copy and
 * again before it removes the source. One entry per id in the audit log, at a place computed from the id. It is
 * permanent: no move is slow enough to outlive it. Without `finished_at` the delete did not finish; repeat it.
 */
import { createHash } from "node:crypto";
import { COPY_LINK_FIELDS, DERIVED_LINK_FIELDS, isMissingCollection, lineageOf, namedIds, normalizePointId } from "./erasure.js";
import { asSystem } from "./visibility.js";

type Payload = Record<string, unknown>;
type Reader = { getPoint: (collection: string, id: any) => Promise<unknown> };
export const NOTE_COLLECTION = "audit_log";
export const NOTE_ACTION = "delete_started";

/** The point id of the note for `id`: the dashboard computes the same (main.py _note_id). */
export function noteId(id: string): string {
  const x = createHash("sha256").update(`delete:${normalizePointId(id)}`).digest("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-5${x.slice(13, 16)}-8${x.slice(17, 20)}-${x.slice(20, 32)}`;
}

/** `ids`: every id this delete covers. A move may take away the only link between them, so a repeat starts with all of them. */
export function noteEntry(id: string, ids: readonly string[], startedAt: string, finishedAt?: string, textRead?: boolean): Payload {
  return { action: NOTE_ACTION, timestamp: startedAt, details: { memory_id: normalizePointId(id), memory_ids: [...ids] }, started_at: startedAt, ...(textRead ? { text_read: true } : {}), ...(finishedAt ? { finished_at: finishedAt } : {}) };
}

/**
 * The ids of a delete of `id` that was started and did not finish, and when it was started. `textRead`: it got as far
 * as putting on record what it has to look for (or found that there was nothing).
 */
export async function unfinishedDelete(deps: Reader, id: string): Promise<{ ids: string[]; startedAt: number; textRead: boolean } | null> {
  const p = await readNote(deps, id);
  if (p?.action !== NOTE_ACTION || p.finished_at) return null;
  return { ids: namedIds(p.details as Payload | undefined, ["memory_ids"]), startedAt: Date.parse(String(p.started_at)), textRead: p.text_read === true };
}

/** A note holds ids and times only. Whoever deletes a memory, everybody who has a copy of it must find the note. */
const readNote = async (deps: Reader, id: string): Promise<Payload | undefined> =>
  (await asSystem(() => deps.getPoint(NOTE_COLLECTION, noteId(id))) as { payload?: Payload } | null)?.payload;

type Scroller = { scrollPoints: (collection: string, filter?: any, limit?: number, offset?: any) => Promise<unknown[]> };
/** Every point that matches, page by page. A collection that does not exist has none; any other error is thrown. */
export async function everyPoint(deps: Scroller, collection: string, filter?: Payload, page = 256): Promise<Array<{ id: string | number; payload?: Payload }>> {
  const out = new Map<string, { id: string | number; payload?: Payload }>();
  for (let offset: string | number | undefined; ;) {
    const points = await deps.scrollPoints(collection, filter, page, offset).catch((err: unknown) => { if (isMissingCollection(err)) return []; throw err; }) as Array<{ id: string | number; payload?: Payload }>;
    const before = out.size;
    for (const p of points) out.set(String(p.id), p);
    if (points.length < page || out.size === before) return [...out.values()];
    offset = points[points.length - 1].id;
  }
}

/**
 * Whether the part of `id` in a text made at `madeAt` goes with a delete of `id`: that delete began after the text was
 * made (an id can be used again) and got as far as having its own text on record.
 */
export async function partIsGoing(deps: Reader, id: string, madeAt: unknown): Promise<boolean> {
  const n = await readNote(deps, id);
  return n?.action === NOTE_ACTION && Boolean(n.finished_at || n.text_read) && !(Date.parse(String(madeAt)) > Date.parse(String(n.started_at)));
}

/** Deletes that were started and did not finish, for the user: the memory may still be there, and deleting it again finishes it. */
export async function unfinishedDeletes(deps: Scroller): Promise<Array<{ id: string; started_at: string }>> {
  const found = await everyPoint(deps, NOTE_COLLECTION, { must: [{ key: "action", match: { value: NOTE_ACTION } }, { is_empty: { key: "finished_at" } }] });
  return found.map(({ payload }) => ({ id: String((payload?.details as Payload | undefined)?.memory_id), started_at: String(payload?.started_at) }));
}

/**
 * Whether a delete has been started for this memory, under its id or any id it names as its source. It counts for a
 * memory made before the delete, or that does not say when it was made: a scratch entry written again under its name
 * is a new one. Throws when a note cannot be read: then a mover must not go on.
 * With `builtFrom`, the ids it was built from count too: a summary has the text of its sources.
 */
export async function isBeingDeleted(deps: Reader, id: unknown, payload: Payload | undefined, builtFrom = false): Promise<boolean> {
  return isAnnounced(payload, await Promise.all(idsAbout(id, payload, builtFrom).map((x) => readNote(deps, x))));
}
const idsAbout = (id: unknown, payload: Payload | undefined, builtFrom: boolean): string[] =>
  [...new Set([normalizePointId(id), ...namedIds(payload, builtFrom ? [...COPY_LINK_FIELDS, ...DERIVED_LINK_FIELDS] : COPY_LINK_FIELDS),
    ...(builtFrom ? lineageOf(payload).flatMap((r) => [r.id, ...r.original_ids]) : [])])];
const isAnnounced = (payload: Payload | undefined, notes: ReadonlyArray<Payload | undefined>): boolean => {
  const made = Date.parse(String(payload?.created_at));
  return notes.some((n) => n?.action === NOTE_ACTION && !(made > Date.parse(String(n.started_at))));
};

/**
 * isBeingDeleted with `builtFrom`, for a whole page of a listing: the ones a delete has been started for. `getPoints`
 * reads many points at once and throws when the store cannot be read; a collection that does not exist has no notes.
 */
export async function beingDeleted<T extends { id: unknown; payload?: Payload }>(
  getPoints: (collection: string, ids: string[]) => Promise<Array<{ id: unknown; payload?: Payload }>>, page: readonly T[],
): Promise<Set<T>> {
  const about = new Map(page.map((p) => [p, idsAbout(p.id, p.payload, true).map(noteId)]));
  const ids = [...new Set([...about.values()].flat())], notes = new Map<string, Payload | undefined>();
  for (let i = 0; i < ids.length; i += 500) {
    for (const n of await asSystem(() => getPoints(NOTE_COLLECTION, ids.slice(i, i + 500)))) notes.set(normalizePointId(n.id), n.payload);
  }
  return new Set(page.filter((p) => isAnnounced(p.payload, about.get(p)!.map((n) => notes.get(normalizePointId(n))))));
}

/** When each delete ran, for what a job at the same time wrote about its memory; `to` is missing while it is not finished. */
export async function deleteTimes(deps: Scroller): Promise<Array<{ ids: string[]; from: string; to?: string }>> {
  const found = await everyPoint(deps, NOTE_COLLECTION, { must: [{ key: "action", match: { value: NOTE_ACTION } }] });
  return found.map(({ payload }) => ({ ids: namedIds(payload?.details as Payload | undefined, ["memory_id", "memory_ids"]), from: String(payload?.started_at), ...(payload?.finished_at ? { to: String(payload.finished_at) } : {}) }));
}
