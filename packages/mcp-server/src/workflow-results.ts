// src/workflow-results.ts: what the scheduled workflows made from a memory (docs/TEAM-MEMORY.md).
//
// A result (a trail, a session recording, a pattern) repeats words of the records it was made from. When one of them
// is taken back from the team or deleted, the result goes: nobody can tell which of its words came from which source,
// and the next run makes it again from what is left. Results do not become private instead, because the shared group's
// next run would then find its own record out of reach.

import { isMissingCollection, normalizePointId } from "./erasure.js";
import { everyPoint } from "./deletion-note.js";
import { safeBackendError } from "./backend-error.js";
import { asSystem } from "./visibility.js";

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

/**
 * Deletes every result made from one of `ids`, and what was made from those. Call it when the sources are already
 * changed or gone: a workflow that stores a result later looks at its sources again and takes it back itself.
 * It works as the system and returns a number only, because a result may belong to somebody the caller does not see.
 */
export async function dropWorkflowResults(deps: ResultDeps, ids: Iterable<string>): Promise<DroppedResults> {
  const out: DroppedResults = { deleted: 0, errors: [] }, seen = new Set([...ids].map(normalizePointId));
  await asSystem(async () => {
    for (let next = [...seen]; next.length > 0;) {
      const found: string[] = [];
      for (const collection of RESULT_COLLECTIONS) {
        for (let i = 0; i < next.length; i += AT_ONCE) {
          const made = { must: [{ key: WORKFLOW_SOURCES, match: { any: next.slice(i, i + AT_ONCE) } }] };
          try {
            const results = (await everyPoint(deps, collection, made)).map((p) => p.id);
            if (results.length === 0) continue;
            await deps.deletePoints(collection, results, made);
            const left = (await everyPoint(deps, collection, made)).length;
            if (left > 0) out.errors.push({ collection, id: "*", error: `${left} result(s) of a workflow could not be removed` });
            out.deleted += Math.max(0, results.length - left);
            found.push(...results.map(normalizePointId));
          } catch (err) {
            if (isMissingCollection(err)) break;
            out.errors.push({ collection, id: "*", error: `what the workflows made from it: ${safeBackendError(err)}`.slice(0, 300) });
            break;
          }
        }
      }
      next = found.filter((id) => !seen.has(id));
      for (const id of next) seen.add(id);
    }
  });
  return out;
}
