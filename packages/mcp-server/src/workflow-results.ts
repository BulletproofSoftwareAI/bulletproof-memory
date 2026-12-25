// src/workflow-results.ts: what the scheduled workflows made from a memory (docs/TEAM-MEMORY.md).
//
// A result (a trail, a session recording, a pattern) repeats words of the records it was made from. When one of them
// is taken back from the team or deleted, the result goes: nobody can tell which of its words came from which source.
// A later run makes one again only from records it still looks at, and most workflows look at the last days only.
// Results do not become private instead, because the shared group's next run would then find its own record out of reach.

import { normalizePointId } from "./erasure.js";
import { everyPoint } from "./deletion-note.js";
import { safeBackendError } from "./backend-error.js";
import { asSystem, currentViewer } from "./visibility.js";

/** On every result: the ids of the records it was made from. */
export const WORKFLOW_SOURCES = "workflow_sources";

/** The collections with results; a test compares them with what workflow-groups.ts writes. Held results are in the quarantine. */
export const RESULT_COLLECTIONS: readonly string[] = Object.freeze([
  "causal_analysis", "predictive_patterns", "world_model", "nhi_lifecycle", "agent_identities", "discovered_skills",
  "session_recordings", "pheromone_trails", "memory_quarantine",
]);

export interface ResultDeps {
  scrollPoints: (collection: string, filter?: any, limit?: number, offset?: any) => Promise<unknown[]>;
  deletePoints: (collection: string, ids: any[], only?: Record<string, unknown>) => Promise<unknown>;
}
export interface DroppedResults { deleted: number; errors: Array<{ collection: string; id: string; error: string }> }

const AT_ONCE = 100;
interface Found { collection: string; id: string | number; sources: string[] }

/**
 * Deletes every result made from one of `ids`, and what was made from those. Call it when the sources are already
 * changed or gone: a workflow that stores a result later looks at its sources again and takes it back itself.
 * It works as the system and returns a number only, because a result may belong to somebody the caller does not see.
 *
 * First everything is found, then what was made last goes first. A result names what it was made from, so one that
 * could not be removed keeps what it names in place, and the same call finds it again. For the same reason nothing is
 * removed when a collection cannot be looked at. Only workflows in team mode make results, so without it nothing is asked.
 */
export async function dropWorkflowResults(deps: ResultDeps, ids: Iterable<string>): Promise<DroppedResults> {
  const out: DroppedResults = { deleted: 0, errors: [] }, gone = new Set([...ids].map(normalizePointId));
  if (!currentViewer().team) return out;
  const failed = (collection: string, err: unknown): void => { out.errors.push({ collection, id: "*", error: `what the workflows made from it: ${safeBackendError(err)}`.slice(0, 300) }); };
  await asSystem(async () => {
    const waiting = new Map<string, Found>();
    for (let next = [...gone]; next.length > 0;) {
      const found = new Set<string>();
      for (const collection of RESULT_COLLECTIONS) {
        try {
          for (let i = 0; i < next.length; i += AT_ONCE) {
            for (const p of await everyPoint(deps, collection, madeFrom(next.slice(i, i + AT_ONCE)))) {
              const id = normalizePointId(p.id), names = p.payload?.[WORKFLOW_SOURCES];
              waiting.set(`${collection} ${id}`, { collection, id: p.id, sources: (Array.isArray(names) ? names : [names]).map(normalizePointId) });
              if (!gone.has(id)) found.add(id);
            }
          }
        } catch (err) { failed(collection, err); }
      }
      next = [...found];
      for (const id of next) gone.add(id);
    }
    if (out.errors.length > 0) return;

    const stuck = new Set<string>();
    while (waiting.size > 0) {
      const namedBy = new Map<string, Set<string>>();
      for (const [key, r] of waiting) for (const s of r.sources) namedBy.set(s, (namedBy.get(s) ?? new Set()).add(key));
      const isNamed = (key: string, r: Found): boolean => [...(namedBy.get(normalizePointId(r.id)) ?? [])].some((k) => k !== key);
      let ready = [...waiting].filter(([key, r]) => !stuck.has(key) && !isNamed(key, r));
      if (ready.length === 0) {
        if (stuck.size > 0) return;
        ready = [...waiting]; // they name each other
      }
      for (const collection of new Set(ready.map(([, r]) => r.collection))) {
        const all = ready.filter(([, r]) => r.collection === collection);
        for (let i = 0; i < all.length; i += AT_ONCE) {
          const batch = all.slice(i, i + AT_ONCE), points = batch.map(([, r]) => r.id);
          // One that was made anew from other sources meanwhile stays.
          const made = madeFrom([...new Set(batch.flatMap(([, r]) => r.sources))].filter((s) => gone.has(s)));
          try {
            await deps.deletePoints(collection, points, made);
            const left = new Set((await everyPoint(deps, collection, { must: [{ has_id: points }, ...made.must] })).map((p) => normalizePointId(p.id)));
            if (left.size > 0) out.errors.push({ collection, id: "*", error: `${left.size} result(s) of a workflow could not be removed` });
            for (const [key, r] of batch) { if (left.has(normalizePointId(r.id))) stuck.add(key); else { waiting.delete(key); out.deleted++; } }
          } catch (err) {
            failed(collection, err);
            for (const [key] of batch) stuck.add(key);
          }
        }
      }
    }
  });
  return out;
}
const madeFrom = (ids: string[]) => ({ must: [{ key: WORKFLOW_SOURCES, match: { any: ids } }] });
