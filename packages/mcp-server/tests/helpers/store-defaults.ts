// What a test's own store has to answer because the real one always does. A test that wants an older store, or one
// without a conditional create, says so itself.
type Fields = Record<string, unknown>;
interface Deps { getPoint: (collection: string, id: any) => Promise<unknown>; storePoint: (...a: any[]) => Promise<unknown>; createPoint?: (...a: any[]) => Promise<boolean> }

/** The answer to the version request (`GET /`); undefined for any other. */
export const versionAnswer = (method: string | undefined, url: string): Fields | undefined =>
  (method ?? "GET").toUpperCase() === "GET" && url.replace(/^https?:\/\/[^/]+/, "").split("?")[0] === "/" ? { version: "1.20.0" } : undefined;

/** Adds the create that writes only when there is no point with the id, unless the test gives its own (`undefined` counts). */
export function withCreate<T>(deps: T): T {
  const d = deps as T & Deps;
  if (!("createPoint" in d)) d.createPoint = async (collection, id, vector, payload) => { if (!(await d.getPoint(collection, id))) await d.storePoint(collection, id, vector, payload); return true; };
  return deps;
}
