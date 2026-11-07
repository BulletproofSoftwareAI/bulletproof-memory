// Qdrant scroll/count helpers for Stage #8 migration scripts.
// Read-only — no PUT/POST to /points (CISO C-S8-D).

import { qdrantConfig } from "./env.js";

export interface QdrantPoint {
  id: string | number;
  payload: Record<string, unknown> | null;
}

async function qReq(path: string, body?: unknown): Promise<unknown> {
  const { url, apiKey } = qdrantConfig();
  const init: RequestInit = {
    method: body === undefined ? "GET" : "POST",
    headers: {
      "api-key": apiKey,
      "Content-Type": "application/json",
    },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await fetch(`${url}${path}`, init);
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`qdrant ${path}: ${res.status} ${res.statusText}: ${text.slice(0, 200)}`);
  }
  return res.json();
}

export async function qdrantCount(collection: string): Promise<number> {
  const r = (await qReq(`/collections/${encodeURIComponent(collection)}`)) as {
    result?: { points_count?: number };
  };
  return r.result?.points_count ?? 0;
}

/**
 * Scroll a Qdrant collection. Returns one batch per call; caller threads
 * `nextOffset` to paginate. Returns `nextOffset = null` when done.
 */
export async function qdrantScroll(
  collection: string,
  batch: number,
  offset: string | number | null
): Promise<{ points: QdrantPoint[]; nextOffset: string | number | null }> {
  const body: Record<string, unknown> = {
    limit: batch,
    with_payload: true,
    with_vector: false,
  };
  if (offset !== null && offset !== undefined) body.offset = offset;
  const r = (await qReq(
    `/collections/${encodeURIComponent(collection)}/points/scroll`,
    body
  )) as {
    result?: {
      points?: Array<{ id: string | number; payload?: Record<string, unknown> | null }>;
      next_page_offset?: string | number | null;
    };
  };
  const rawPoints = r.result?.points ?? [];
  const points: QdrantPoint[] = rawPoints.map((p) => ({
    id: p.id,
    payload: p.payload ?? null,
  }));
  const nextOffset = r.result?.next_page_offset ?? null;
  return { points, nextOffset };
}
