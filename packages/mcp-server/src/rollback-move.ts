/**
 * Moving or copying a memory between stores without losing a rollback (spec
 * docs/specs/2026-12-19-amg-rollback-spec.md, "Copies that move").
 *
 * A mover reads a memory, embeds it (seconds), writes a whole payload somewhere else
 * and usually deletes the source. A retire or an undo can run at any point of that, so
 * carrying the state read just before the write is not enough. After the write the two
 * copies are read again and the target is repaired, and the source is deleted only while
 * its rollback state is still the one the target was given: the delete itself checks it.
 */

import {
  CARRIES_ROLLBACK, RESTORE_KEYS, RETIRE_KEYS, RETIRED_STATUS, carryRetirement, rollbackState,
  type QdrantFilter,
} from "./rollback.js";

type Payload = Record<string, unknown>;

/** One stored copy of a memory. `read` replaces the Qdrant read (the Postgres cold row). */
export interface CopyRef { collection: string; id: string; read?: () => Promise<Payload | null> }

export interface MoveDeps {
  getPoint: (collection: string, id: string, withVector?: boolean) => Promise<unknown>;
  storePoint: (collection: string, id: string, vector: number[], payload: Payload) => Promise<void>;
  /** `where`: delete only the points that also match it, checked by the store as it deletes. */
  deletePoints: (collection: string, ids: string[], where?: QdrantFilter) => Promise<void>;
  qdrantRequest: (method: string, path: string, body?: unknown) => Promise<unknown>;
}

/** Re-reads before giving up: each extra pass means another retire or undo landed in between. */
const PASSES = 5;

async function read(deps: MoveDeps, ref: CopyRef): Promise<Payload | null> {
  if (ref.read) return ref.read();
  const point = await deps.getPoint(ref.collection, ref.id) as { payload?: Payload } | null;
  return point ? point.payload ?? {} : null;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** Conditions that hold only while a copy's rollback state is the one in `p`. */
function sameState(p: Payload): QdrantFilter {
  const must = (["retired_by_rollback", "restored_from_rollback"] as const).map((key) => {
    const value = str(p[key]);
    return value === null ? { is_empty: { key } } : { key, match: { value } };
  });
  return { must };
}

/**
 * Bring the target's rollback state up to the source's. Every write is conditional, so
 * one that arrives after a newer retire or undo changes nothing. Returns the source as
 * last read once the two agree (null when it is gone), or undefined if they never did.
 */
async function settle(deps: MoveDeps, source: CopyRef, target: CopyRef): Promise<Payload | null | undefined> {
  const at = `/collections/${target.collection}/points/payload`;
  const only = (...must: unknown[]): QdrantFilter => ({ must: [{ has_id: [target.id] }, ...must] });
  for (let pass = 0; pass < PASSES; pass++) {
    const s = await read(deps, source);
    const t = await read(deps, target);
    if (!s || !t) return s; // source gone, or the write screen held the copy in quarantine
    const want = rollbackState([s, t]);
    const held = str(t.retired_by_rollback);
    let changed = false;
    if (want.mark && RESTORE_KEYS.some((k) => t[k] !== want.mark![k])) {
      await deps.qdrantRequest("POST", `${at}?wait=true`, { payload: want.mark, filter: only() });
      changed = true;
    }
    if (held !== null && want.undone.has(held)) {
      const mine = { key: "retired_by_rollback", match: { value: held } };
      await deps.qdrantRequest("POST", `${at}/delete?wait=true`, { keys: ["status"], filter: only(mine, { key: "status", match: { value: RETIRED_STATUS } }) });
      await deps.qdrantRequest("POST", `${at}/delete?wait=true`, { keys: RETIRE_KEYS.filter((k) => k !== "status"), filter: only(mine) });
      changed = true;
    } else if (held === null && want.held) {
      const undone = { key: "restored_from_rollback", match: { value: want.held.retired_by_rollback } };
      await deps.qdrantRequest("POST", `${at}?wait=true`, { payload: want.held, filter: { ...only(), must_not: [CARRIES_ROLLBACK, undone] } });
      changed = true;
    }
    if (!changed) return s;
  }
  return undefined;
}

/**
 * Write a copy of a memory at `target` and, for a move, delete the source. `payload` was
 * built from an earlier read; its rollback state is replaced by the current one. False
 * when the source is gone (nothing is written) or kept (its state kept changing).
 */
export async function copyMemory(
  deps: MoveDeps,
  args: { source: CopyRef; target: CopyRef; vector: number[]; payload: Payload; move: boolean },
): Promise<boolean> {
  const { source, target } = args;
  const s = await read(deps, source);
  if (!s) return false; // erased or moved since the caller read it
  await deps.storePoint(target.collection, target.id, args.vector, carryRetirement(args.payload, [s, await read(deps, target)]));
  for (let pass = 0; pass < PASSES; pass++) {
    const last = await settle(deps, source, target);
    if (last === undefined) return false;
    if (last === null || !args.move) return true;
    await deps.deletePoints(source.collection, [source.id], sameState(last));
    if (!(await read(deps, source))) return true;
  }
  return false;
}
