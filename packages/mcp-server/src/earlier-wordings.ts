/**
 * What a memory said before an edit. The audit log has only a fingerprint of it (audit-text.ts), but a delete has to
 * find the quotes of it in other records. So each edit keeps the old text here, under the id of its audit entry, before
 * that entry is written. Only the delete code of the server and the dashboard (main.py) reads it: the collection is in
 * INTERNAL_COLLECTIONS, and has a size that no search can reach.
 *
 * A finished delete removes what it used (erasure.ts finishErasure). For every other way a memory goes away (expiry, a
 * purge, a merge, a rejected write, a workflow) the tidy at the start and once an hour removes what is left of it.
 */
import { auditDetails } from "./audit-text.js";
import { copiesOf, type CopyReader } from "./copies.js";
import { everyPoint, unfinishedDelete } from "./deletion-note.js";
import { DERIVED_LINK_FIELDS, anyFieldSet, isMissingCollection, namedIds, normalizePointId } from "./erasure.js";
import { EARLIER_WORDINGS, type OpenDeleteDeps } from "./open-delete.js";

type Payload = Record<string, unknown>;
const SIZE = 4;
/** Who may see the memory: the wording has the same rules. */
const OWNER_FIELDS = ["owner", "owner_assurance", "visibility", "project", "sensitivity"] as const;

/** What an audit entry would lose of the text from before an edit, or null. */
export function wordingOf(action: string, details: Payload, timestamp: string, memory: Payload = {}): Payload | null {
  const changes = details.changes, free = auditDetails(action, details).changes as Record<string, { from?: unknown }> | undefined;
  if (!changes || typeof changes !== "object" || Array.isArray(changes) || details.memory_id === undefined) return null;
  const kept = Object.entries(changes as Record<string, { from?: unknown } | null>)
    .flatMap(([field, change]) => (change?.from !== undefined && JSON.stringify(change.from) !== JSON.stringify(free?.[field]?.from) ? [[field, { from: change.from }]] : []));
  if (kept.length === 0) return null;
  return { action, timestamp, details: { memory_id: details.memory_id, changes: Object.fromEntries(kept) }, ...Object.fromEntries(OWNER_FIELDS.filter((k) => memory[k] !== undefined).map((k) => [k, memory[k]])) };
}

/** The first one makes the collection; another program may be doing the same. */
export async function keepWording(deps: Pick<OpenDeleteDeps, "storePoint" | "createCollection">, id: string | number, wording: Payload): Promise<void> {
  const store = () => deps.storePoint!(EARLIER_WORDINGS, id, Array.from({ length: SIZE }, (_, i) => (i === 0 ? 1 : 0)), wording);
  await store().catch(async (err: unknown) => {
    if (!isMissingCollection(err) || !deps.createCollection) throw err;
    await deps.createCollection(EARLIER_WORDINGS, SIZE, "Dot").catch(() => {}); // another run may just have made it
    await store();
  });
}

/**
 * Remove the wordings of memories that exist nowhere any more: under their id, as a copy, or as a part of a merged text.
 * A memory whose delete is not finished keeps its own. It looks twice, because a move may store the copy behind the
 * first look. Throws when a store cannot be read: then nothing is removed.
 */
export async function tidyWordings(deps: Pick<OpenDeleteDeps, "getPoint" | "scrollPoints" | "deletePoints">, collections: readonly string[], cold: CopyReader["cold"]): Promise<void> {
  const of = new Map<string, Array<string | number>>();
  for (const { id, payload } of await everyPoint(deps, EARLIER_WORDINGS)) for (const x of namedIds(payload?.details as Payload | undefined, ["memory_id"])) of.set(x, [...(of.get(x) ?? []), id]);
  const reader: CopyReader = { collections, every: (c, filter) => everyPoint(deps, c, filter), cold };
  for (let look = 0; look < 2 && of.size > 0; look++) {
    const parts = new Set<string>();
    for (const c of collections) for (const { payload } of await everyPoint(deps, c, anyFieldSet(DERIVED_LINK_FIELDS))) for (const x of namedIds(payload, DERIVED_LINK_FIELDS)) parts.add(x);
    for (const { payload } of await cold?.([...of.keys()]) ?? []) for (const x of namedIds(payload, DERIVED_LINK_FIELDS)) parts.add(x);
    for (const id of [...of.keys()]) if (parts.has(id) || (await copiesOf(reader, [id])).length > 0 || await unfinishedDelete(deps, id)) of.delete(id);
  }
  for (const [memory, ids] of of) await deps.deletePoints(EARLIER_WORDINGS, ids, { must: [{ key: "details.memory_id", match: { value: memory } }] });
}
