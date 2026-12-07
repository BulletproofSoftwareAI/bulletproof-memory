// tests/recall-eval/lib/fingerprint.ts — a corpus fingerprint taken around a gate run
// (see tests/recall-eval/README.md).
//
// Read-only: GET /collections/{c} on Qdrant and one SELECT on the COLD table. A 404 means
// the tier does not exist (null, no error). Any other failed read is null PLUS an entry in
// `errors`, so the gate goes VOID instead of comparing a null that hides a failure
// (score.ts fingerprintsEqual). Error strings carry collection names and statuses only.

import type { Fingerprint } from "./score.js";
import type { Harness } from "./env.js";

// memory_links: graph-first recall reads its edges.
export const RECALL_COLLECTIONS = ["claude_memories", "short_term_memory", "memories_hot", "memories_warm", "memory_links"];

export const COLD_FINGERPRINT_SQL = "SELECT count(*)::bigint AS n, max(created_at) AS latest FROM memory.memories_cold";

const READ_TIMEOUT_MS = 5000;

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function collectionCount(
  fetchImpl: typeof fetch, qdrantUrl: string, apiKey: string | undefined, c: string,
): Promise<{ count: number | null; error?: string }> {
  const headers: Record<string, string> = {};
  if (apiKey) headers["api-key"] = apiKey;
  let res: Response;
  try {
    res = await fetchImpl(`${qdrantUrl}/collections/${c}`, { method: "GET", headers, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
  } catch (e) {
    return { count: null, error: `qdrant ${c}: ${errMsg(e)}` };
  }
  if (res.status === 404) return { count: null };
  if (!res.ok) return { count: null, error: `qdrant ${c}: HTTP ${res.status}` };
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { count: null, error: `qdrant ${c}: unparseable body` };
  }
  const n = (body as { result?: { points_count?: unknown } } | null)?.result?.points_count;
  if (typeof n !== "number" || !Number.isFinite(n)) return { count: null, error: `qdrant ${c}: no points_count` };
  return { count: n };
}

function toIso(v: unknown): string | null | undefined {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : typeof v === "string" ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : undefined;
}

export async function gatherFingerprint(
  fetchImpl: typeof fetch,
  qdrantUrl: string,
  apiKey: string | undefined,
  coldQuery: Harness["coldQuery"],
): Promise<Fingerprint> {
  const errors: string[] = [];
  const collections: Record<string, number | null> = {};
  for (const c of RECALL_COLLECTIONS) {
    const r = await collectionCount(fetchImpl, qdrantUrl, apiKey, c);
    collections[c] = r.count;
    if (r.error) errors.push(r.error);
  }

  let cold_rows: number | null = null;
  let cold_latest_created_at: string | null = null;
  if (coldQuery !== null) {
    try {
      const row = (await coldQuery(COLD_FINGERPRINT_SQL, [])).rows[0] as { n?: unknown; latest?: unknown } | undefined;
      const n = row === undefined || row.n === null || row.n === undefined ? NaN : Number(row.n);
      const latest = row === undefined ? undefined : toIso(row.latest);
      if (!Number.isSafeInteger(n) || n < 0 || latest === undefined) {
        errors.push("cold: unusable fingerprint row");
      } else {
        cold_rows = n;
        cold_latest_created_at = latest;
      }
    } catch (e) {
      errors.push(`cold: ${errMsg(e)}`);
    }
  }
  return { collections, cold_rows, cold_latest_created_at, errors };
}
