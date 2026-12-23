// Store deps for fakes that only record what is stored: a stored point can be read back, changed and removed, as in Qdrant.
type Json = Record<string, any>;

/** `deps` with a storePoint that keeps the points too. The payload that `deps.storePoint` got is the stored one: a change of it is seen there. */
export function keepingPoints<T extends { storePoint: (...a: any[]) => Promise<any>; getPoint?: (...a: any[]) => Promise<any> }>(deps: T): T {
  const kept = new Map<string, Json>(), key = (c: string, id: unknown) => `${c}/${String(id)}`;
  return {
    ...deps,
    storePoint: async (c: string, id: string, v: number[], payload: Json) => { const own = { ...payload }; kept.set(key(c, id), own); await deps.storePoint(c, id, v, own); },
    getPoint: async (c: string, id: string, ...more: unknown[]) => (kept.has(key(c, id)) ? { id, payload: kept.get(key(c, id)) } : await deps.getPoint?.(c, id, ...more) ?? null),
    deletePoints: async (c: string, ids: string[]) => { for (const id of ids) kept.delete(key(c, id)); },
    changePayload: async (c: string, id: string, fields: Json) => {
      const p = kept.get(key(c, id));
      for (const [k, v] of Object.entries(p ? fields : {})) if (v === null) delete p![k]; else p![k] = v;
    },
  };
}
