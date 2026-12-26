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
import type { CopyReader } from "./copies.js";
import { everyPoint, unfinishedDeletes } from "./deletion-note.js";
import { COPY_LINK_FIELDS, DERIVED_LINK_FIELDS, SOURCE_LINEAGE, anyFieldSet, isMissingCollection, isPointId, lineageOf, namedIds, normalizePointId, qdrantPointId } from "./erasure.js";
import { EARLIER_WORDINGS, type OpenDeleteDeps } from "./open-delete.js";

type Payload = Record<string, unknown>;
const SIZE = 4;
/** It belongs to the owner of the memory, and stays private to them when that is shared. */
const OWNER_FIELDS = ["owner", "owner_assurance", "project", "sensitivity"] as const;

/** What an audit entry would lose of the text from before an edit, or null. */
export function wordingOf(action: string, details: Payload, timestamp: string, memory: Payload = {}): Payload | null {
  const changes = details.changes, free = auditDetails(action, details).changes as Record<string, { from?: unknown }> | undefined;
  if (!changes || typeof changes !== "object" || Array.isArray(changes) || details.memory_id === undefined) return null;
  const kept = Object.entries(changes as Record<string, { from?: unknown } | null>)
    .flatMap(([field, change]) => (!field.endsWith("content_sha256") && change?.from !== undefined && JSON.stringify(change.from) !== JSON.stringify(free?.[field]?.from) ? [[field, { from: change.from }]] : []));
  if (kept.length === 0) return null;
  return { action, timestamp, details: { memory_id: normalizePointId(details.memory_id), changes: Object.fromEntries(kept) }, ...Object.fromEntries(OWNER_FIELDS.filter((k) => memory[k] !== undefined).map((k) => [k, memory[k]])), ...(memory.owner !== undefined ? { visibility: "private" } : {}) };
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

/** A memory that names another one in these fields is a copy of it, or has its text as a part. */
export const KEEPS_WORDING: readonly string[] = [...COPY_LINK_FIELDS, ...DERIVED_LINK_FIELDS, SOURCE_LINEAGE];
const textsIn = (payload: Payload | undefined): string[] =>
  [...namedIds(payload, [...COPY_LINK_FIELDS, ...DERIVED_LINK_FIELDS]), ...lineageOf(payload).flatMap((r) => [r.id, ...r.original_ids])];
/** How many ids go into one request. */
const AT_ONCE = 500;
const batches = <T>(all: T[]): T[][] => Array.from({ length: Math.ceil(all.length / AT_ONCE) }, (_, i) => all.slice(i * AT_ONCE, (i + 1) * AT_ONCE));

/**
 * Remove the wordings of memories that exist nowhere any more: under their id, as a copy, or as a part of a merged text.
 * A memory whose delete is not finished keeps its own. It looks twice, because a move may store the copy behind the
 * first look. Throws when a store cannot be read: then nothing is removed.
 */
export async function tidyWordings(deps: Pick<OpenDeleteDeps, "getPoint" | "scrollPoints" | "deletePoints">, collections: readonly string[], cold: CopyReader["cold"]): Promise<void> {
  const of = new Map<string, Array<string | number>>();
  for (const { id, payload } of await everyPoint(deps, EARLIER_WORDINGS)) for (const x of namedIds(payload?.details as Payload | undefined, ["memory_id"])) of.set(x, [...(of.get(x) ?? []), id]);
  for (let look = 0; look < 2 && of.size > 0; look++) {
    const there = (id: unknown, payload?: Payload) => { for (const x of [normalizePointId(id), ...textsIn(payload)]) of.delete(x); };
    for (const c of collections) {
      for (const p of await everyPoint(deps, c, anyFieldSet(KEEPS_WORDING))) there(p.id, p.payload);
      for (const ids of batches([...of.keys()].filter(isPointId))) for (const p of await everyPoint(deps, c, { must: [{ has_id: ids.map(qdrantPointId) }] })) there(p.id);
    }
    if (of.size > 0) for (const p of await cold?.([...of.keys()]) ?? []) there(p.id, p.payload);
    if (of.size > 0) for (const { id } of await unfinishedDeletes(deps)) there(id);
  }
  for (const some of batches([...of])) await deps.deletePoints(EARLIER_WORDINGS, some.flatMap(([, ids]) => ids), { must: [{ key: "details.memory_id", match: { any: some.map(([memory]) => memory) } }] });
}
