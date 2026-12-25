/**
 * The copies of a memory: a memory that was moved has a new id and names the one it had, and a copy whose source
 * lives on (a preload, a federation sync) names that source. Whatever hides a memory has to hide these too.
 *
 * Downward only: hiding a copy does not hide the memory it was made from.
 */
import { COPY_LINK_FIELDS, anyFieldSet, namedIds, normalizePointId, ownEarlierIds } from "./erasure.js";

/** Read only when a copy is looked for: a broad predicate does not select scratch notes. */
export const COPY_COLLECTIONS: readonly string[] = ["working_memory"];

export interface CopyRecord { where: string; id: string; payload: Record<string, unknown> }
export interface CopyReader {
  collections: readonly string[];
  /** Every point of the collection that matches. Throws when it cannot read them all. */
  every(collection: string, filter: Record<string, unknown>): Promise<Array<{ id: unknown; payload?: Record<string, unknown> }>>;
  /** The Postgres rows with these ids, and those with one of COPY_LINK_FIELDS. */
  cold: ((ids: string[]) => Promise<Array<{ id: unknown; payload?: Record<string, unknown> }>>) | null;
}
export const COLD_ROWS = "postgres_cold";

const pointId = (id: string): string | number => (/^\d+$/.test(id) ? Number(id) : id);

/** The records with one of these ids, or that came from them, in every store. */
export async function copiesOf(reader: CopyReader, ids: Iterable<string>): Promise<CopyRecord[]> {
  const names = new Set([...ids].map(normalizePointId));
  if (names.size === 0) return [];
  const known = new Map<string, CopyRecord>();
  const add = (where: string, found: Array<{ id: unknown; payload?: Record<string, unknown> }>) => {
    for (const p of found) { const id = normalizePointId(p.id); known.set(`${where}/${id}`, { where, id, payload: p.payload ?? {} }); }
  };
  for (const c of reader.collections) add(c, await reader.every(c, anyFieldSet(COPY_LINK_FIELDS)));
  if (reader.cold) add(COLD_ROWS, await reader.cold([...names]));

  const family = new Map<string, CopyRecord>();
  for (let unread = [...names]; unread.length > 0;) {
    for (const c of reader.collections) add(c, await reader.every(c, { must: [{ has_id: unread.map(pointId) }] }));
    if (reader.cold) add(COLD_ROWS, await reader.cold(unread));
    const before = new Set(names);
    for (let size = -1; size !== names.size;) {
      size = names.size;
      for (const [key, r] of known) {
        if (family.has(key) || !(names.has(r.id) || namedIds(r.payload, COPY_LINK_FIELDS).some((id) => names.has(id)))) continue;
        family.set(key, r);
        for (const id of [r.id, ...ownEarlierIds(r.payload)]) names.add(id);
      }
    }
    unread = [...names].filter((id) => !before.has(id));
  }
  return [...family.values()];
}
