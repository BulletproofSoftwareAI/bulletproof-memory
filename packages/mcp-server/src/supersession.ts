/**
 * Structured supersession: a memory can retire the memories it corrects.
 *
 * Spec: docs/specs/2026-11-23-memory-journal-supersession-spec.md (section 4).
 *
 * Retiring never deletes. Every copy of the old memory (each Qdrant tier holding the id,
 * and the Postgres cold row) gets status "superseded", superseded_by and superseded_at;
 * the new memory carries supersedes and a short "previously" preview. Recall drops
 * superseded memories by default.
 *
 * The copies of the old memory under another id (copies.ts) are superseded with it and come back with it.
 *
 * Trust rule (G4): a memory that is not user_confirmed or imported cannot retire a memory
 * that is instruction-grade (can_use_as_instruction: true). It is stored, and the link is
 * recorded as supersession_pending until a trusted write confirms it.
 *
 * A memory retired by a rollback (rollback.ts) is neither a target nor a successor,
 * and its supersession is not undone here: its rollback's undo restores it. Otherwise
 * superseding it would overwrite its status and a supersession undo would revive it.
 */

import { normalizePointId, withoutPreview } from "./erasure.js";
import { isRetired } from "./rollback.js";
import { audienceOf, currentViewer, mayBeReplaced } from "./visibility.js";

export const MAX_SUPERSEDES = 10;
export const PREVIEW_CHARS = 200;
const TRUSTED_PROVENANCE = new Set(["user_confirmed", "imported"]);
const QDRANT_ID = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+)$/i;

/** `preview` is not stored any more: recall looks it up (index.ts previewsOf). One from an earlier version stays until its memory is deleted. */
export interface PreviouslyEntry { id: string; preview?: string; superseded_at: string }

export interface SupersessionDeps {
  /** Current payload per id from the highest-priority store (null = not found anywhere). */
  readCurrent(ids: string[]): Promise<Map<string, Record<string, unknown> | null>>;
  /** Merge these fields into every copy of the memory (all Qdrant tiers + cold row). Returns copies updated. */
  updateEverywhere(id: string, fields: Record<string, unknown>): Promise<number>;
  /** Remove these payload keys from every copy. */
  deleteKeysEverywhere(id: string, keys: string[]): Promise<number>;
  /**
   * Supersede the copies of `id` that have another id, with `fields`; or restore those that were superseded with it by
   * `successor` (null). Returns how many of the caller's own view changed.
   */
  updateCopies?(id: string, successor: string, fields: Record<string, unknown> | null): Promise<number>;
  /** Write a memory_links edge. Must not throw for a link failure that leaves the retirement valid. */
  writeLink(sourceId: string, targetId: string, edgeType: "supersedes"): Promise<void>;
  /** Which of these memories are being deleted or were (deletion-note.ts). */
  deleted?(ids: string[]): Promise<ReadonlySet<string>>;
  now(): string;
}

/** The entries as they may be stored: without the preview of a memory that is deleted. */
async function mayKeep(deps: SupersessionDeps, entries: PreviouslyEntry[]): Promise<PreviouslyEntry[]> {
  const ids = entries.filter((e) => e.preview !== undefined).map((e) => e.id);
  const gone = ids.length > 0 && deps.deleted ? await deps.deleted(ids) : new Set<string>();
  return entries.map((e) => (gone.has(normalizePointId(e.id)) ? withoutPreview(e) : e));
}
/** Store the list, and once more when one of its memories was deleted meanwhile. */
async function storePreviously(deps: SupersessionDeps, id: string, fields: Record<string, unknown>, list: PreviouslyEntry[]): Promise<number> {
  const first = await mayKeep(deps, list);
  const copies = await deps.updateEverywhere(id, { ...fields, previously: first });
  const then = await mayKeep(deps, first);
  if (JSON.stringify(then) !== JSON.stringify(first)) await deps.updateEverywhere(id, { previously: then });
  return copies;
}

export function normalizeSupersedes(value: string | string[] | undefined | null): string[] {
  if (value === undefined || value === null) return [];
  const list = (Array.isArray(value) ? value : [value]).map((s) => String(s).trim()).filter(Boolean);
  return [...new Set(list)];
}

export class SupersessionError extends Error {
  constructor(readonly code: "SupersedesInvalid" | "SupersedesNotFound" | "SupersedesSelf" | "SupersedesTooMany", message: string) {
    super(`${code}: ${message}`);
  }
}

/** A store failed after the first change. What was changed stays, and the same call finishes the rest. */
export class SupersessionIncomplete extends Error {
  constructor(what: string, repeat: string, cause: unknown) {
    super(`SupersessionIncomplete: ${what} is not finished (${cause instanceof Error ? cause.message : "store error"}). Some copies may be changed and others not, and a change that was already sent may still be made. ${repeat}`);
  }
}
async function orIncomplete<T>(what: string, repeat: string, work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (err) { throw err instanceof SupersessionIncomplete ? err : new SupersessionIncomplete(what, repeat, err); }
}
const linkOpen = (newId: string, targets: string[]): [string, string] =>
  [`superseding ${targets.join(", ")} by ${newId}`, `To finish it, call memory_supersede with operation link, new_id ${newId} and old_ids ${targets.join(", ")}.`];

export interface SupersessionPlan {
  targets: string[];
  retire: string[];                 // targets this write may retire now
  pending: string[];                // instruction-grade targets an untrusted write may not retire
  previously: PreviouslyEntry[];    // for the retire set
  payloadFields: Record<string, unknown>; // to merge into the NEW memory's payload before it is stored
  targetProjects: Record<string, string | null>; // each target's project (null: none), for the access check
}

export function isTrustedProvenance(provenance: string | null | undefined): boolean {
  return TRUSTED_PROVENANCE.has(String(provenance ?? ""));
}

/**
 * Validate the targets and decide what this write may retire. Nothing is written.
 * `mayRetire`, when given, is asked about each existing target (with its project, null for
 * none) before anything else is checked; a refused target is reported exactly as a missing
 * one, so the answer reveals neither its existence nor its state.
 * `audience`, in team mode: who sees the new memory (visibility.ts audienceOf).
 */
export async function planSupersession(
  deps: Pick<SupersessionDeps, "readCurrent" | "now">,
  rawTargets: string | string[] | undefined | null,
  newProvenance: string,
  newId?: string,
  mayRetire?: (id: string, project: string | null) => Promise<boolean>,
  audience?: string,
): Promise<SupersessionPlan | null> {
  const targets = normalizeSupersedes(rawTargets);
  if (targets.length === 0) return null;
  if (targets.length > MAX_SUPERSEDES) throw new SupersessionError("SupersedesTooMany", `at most ${MAX_SUPERSEDES} ids`);
  const bad = targets.filter((t) => !QDRANT_ID.test(t));
  if (bad.length) throw new SupersessionError("SupersedesInvalid", `not a memory id: ${bad.join(", ")}`);
  if (newId && targets.includes(newId)) throw new SupersessionError("SupersedesSelf", "a memory cannot supersede itself");

  const current = await deps.readCurrent(targets);
  const projectOf = (t: string): string | null => {
    const pr = current.get(t)?.project;
    return typeof pr === "string" && pr !== "" ? pr : null;
  };
  const refused = new Set<string>();
  if (mayRetire) {
    for (const t of targets) if (current.get(t) && !(await mayRetire(t, projectOf(t)))) refused.add(t);
  }
  const missing = targets.filter((t) => !current.get(t) || refused.has(t));
  if (missing.length) throw new SupersessionError("SupersedesNotFound", `no memory with id ${missing.join(", ")}`);
  // The caller sees these targets. The new memory names what it replaced and the replaced one names it,
  // so with different readers one of them would point at a memory that some of its readers cannot see.
  const others = audience === undefined ? [] : targets.filter((t) => !mayBeReplaced(current.get(t), audience));
  if (others.length) throw new SupersessionError("SupersedesInvalid", `a memory can replace only one that the same people see: ${others.join(", ")}`);
  const retired = targets.filter((t) => isRetired(current.get(t)));
  if (retired.length) throw new SupersessionError("SupersedesInvalid", `retired by a rollback (undo the rollback first): ${retired.join(", ")}`);

  const trusted = isTrustedProvenance(newProvenance);
  const retire: string[] = [];
  const pending: string[] = [];
  for (const t of targets) {
    const p = current.get(t)!;
    if (p.can_use_as_instruction === true && !trusted) pending.push(t);
    else retire.push(t);
  }
  const at = deps.now();
  const previously: PreviouslyEntry[] = retire.map((t) => ({
    id: t,
    superseded_at: at,
  }));
  const payloadFields: Record<string, unknown> = {};
  if (retire.length) { payloadFields.supersedes = retire; payloadFields.previously = previously; }
  if (pending.length) payloadFields.supersession_pending = pending;
  const targetProjects: Record<string, string | null> = {};
  for (const t of targets) targetProjects[t] = projectOf(t);
  return { targets, retire, pending, previously, payloadFields, targetProjects };
}

/** Retire the plan's targets in favour of newId (call after the new memory is stored). */
export async function applySupersession(deps: SupersessionDeps, newId: string, plan: SupersessionPlan): Promise<{ retired: string[]; copies_updated: number; link_failures: number }> {
  return orIncomplete(...linkOpen(newId, plan.retire), () => supersedeTargets(deps, newId, plan));
}
async function supersedeTargets(deps: SupersessionDeps, newId: string, plan: SupersessionPlan): Promise<{ retired: string[]; copies_updated: number; link_failures: number }> {
  let copies = 0;
  let linkFailures = 0;
  for (const prev of plan.previously) {
    copies += await deps.updateEverywhere(prev.id, {
      status: "superseded",
      superseded_by: newId,
      superseded_at: prev.superseded_at,
    });
    try { await deps.writeLink(newId, prev.id, "supersedes"); } catch { linkFailures += 1; }
  }
  // After all of the targets: one of them that is a copy of another is superseded in its own right.
  for (const prev of plan.previously) {
    copies += await deps.updateCopies?.(prev.id, newId, { status: "superseded", superseded_by: newId, superseded_at: prev.superseded_at }) ?? 0;
  }
  return { retired: plan.retire, copies_updated: copies, link_failures: linkFailures };
}

/**
 * memory_supersede link: an EXISTING memory retires existing memories. The successor's
 * own provenance decides the trust rule. Targets already pending on the successor are
 * cleared from supersession_pending when retired.
 */
export async function linkExisting(deps: SupersessionDeps, newId: string, oldIds: string | string[]): Promise<{ retired: string[]; pending: string[]; copies_updated: number }> {
  const succ = (await deps.readCurrent([newId])).get(newId);
  if (!succ) throw new SupersessionError("SupersedesNotFound", `no memory with id ${newId}`);
  if (succ.status === "superseded") throw new SupersessionError("SupersedesInvalid", `${newId} is itself superseded`);
  if (isRetired(succ)) throw new SupersessionError("SupersedesInvalid", `${newId} is retired by a rollback (undo the rollback first)`);
  const plan = await planSupersession(deps, oldIds, String(succ.provenance_status ?? ""), newId, undefined, currentViewer().team ? audienceOf(succ) : undefined);
  if (!plan) return { retired: [], pending: [], copies_updated: 0 };

  const priorSupersedes = Array.isArray(succ.supersedes) ? succ.supersedes.map(String) : [];
  const priorPreviously = Array.isArray(succ.previously) ? succ.previously as PreviouslyEntry[] : [];
  const priorPending = Array.isArray(succ.supersession_pending) ? succ.supersession_pending.map(String) : [];
  const fields: Record<string, unknown> = {};
  if (plan.retire.length) {
    fields.supersedes = [...new Set([...priorSupersedes, ...plan.retire])];
    fields.previously = [...priorPreviously.filter((p) => !plan.retire.includes(p.id)), ...plan.previously];
  }
  const pending = [...new Set([...priorPending.filter((p) => !plan.retire.includes(p)), ...plan.pending])];
  if (pending.length !== priorPending.length || pending.some((p) => !priorPending.includes(p))) {
    fields.supersession_pending = pending;
  }
  return orIncomplete(...linkOpen(newId, plan.targets), async () => {
    let copies = 0;
    if (Array.isArray(fields.previously)) copies += await storePreviously(deps, newId, fields, fields.previously as PreviouslyEntry[]);
    else if (Object.keys(fields).length) copies += await deps.updateEverywhere(newId, fields);
    if (pending.length === 0 && priorPending.length > 0) copies += await deps.deleteKeysEverywhere(newId, ["supersession_pending"]);
    const applied = await applySupersession(deps, newId, plan);
    return { retired: applied.retired, pending, copies_updated: copies + applied.copies_updated };
  });
}

/** memory_supersede undo: restore a retired memory and drop it from its successor's lists. */
export async function undoSupersession(deps: SupersessionDeps, oldId: string): Promise<{ restored: string; successor: string | null; copies_updated: number }> {
  const cur = (await deps.readCurrent([oldId])).get(oldId);
  if (!cur) throw new SupersessionError("SupersedesNotFound", `no memory with id ${oldId}`);
  if (isRetired(cur)) throw new SupersessionError("SupersedesInvalid", `${oldId} is retired by a rollback: undo that rollback instead`);
  if (cur.status !== "superseded") throw new SupersessionError("SupersedesInvalid", `${oldId} is not superseded`);
  const successor = typeof cur.superseded_by === "string" ? cur.superseded_by : null;
  return orIncomplete(`restoring ${oldId}`, `To finish it, repeat the undo; if it then says that ${oldId} is not superseded, the memory is restored.`, async () => {
    // First the copies: a repeat after a failure still finds the memory superseded.
    let copies = successor ? await deps.updateCopies?.(oldId, successor, null) ?? 0 : 0;
    copies += await deps.deleteKeysEverywhere(oldId, ["status", "superseded_by", "superseded_at"]);
    copies += await deps.updateEverywhere(oldId, { restored_at: deps.now() });
    if (successor) {
      const succ = (await deps.readCurrent([successor])).get(successor);
      if (succ) {
        const sup = (Array.isArray(succ.supersedes) ? succ.supersedes.map(String) : []).filter((x) => x !== oldId);
        const prev = (Array.isArray(succ.previously) ? succ.previously as PreviouslyEntry[] : []).filter((p) => p.id !== oldId);
        if (sup.length) copies += await storePreviously(deps, successor, { supersedes: sup }, prev);
        else copies += await deps.deleteKeysEverywhere(successor, ["supersedes", "previously"]);
      }
    }
    return { restored: oldId, successor, copies_updated: copies };
  });
}

/** Recall filter: drop superseded memories unless asked for them. */
export function filterSuperseded<T extends { payload?: Record<string, unknown> }>(results: T[], includeSuperseded: boolean): T[] {
  if (includeSuperseded) return results;
  return results.filter((r) => r.payload?.status !== "superseded");
}
