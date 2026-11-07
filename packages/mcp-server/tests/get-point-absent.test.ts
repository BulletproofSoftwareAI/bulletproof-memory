// getPoint — "absent" and "unavailable" are different facts.
//
// Found against a real Qdrant: the old getPoint issued
// GET /collections/{c}/points/{id}, and Qdrant answers that with 404 for a
// missing point and 400 for a malformed id. qdrantRequest turns every non-2xx
// into a throw, so ten call sites that test `if (!point?.payload)` and report
// "X not found" never reached that branch — a missing memory surfaced as a
// Qdrant outage instead.
//
// Live probe of the retrieve endpoint (POST /collections/{c}/points {ids}) on
// the running Qdrant, same day:
//   missing uuid        -> 200 {"result":[]}
//   malformed id        -> 400 "not a valid point ID"
//   missing collection  -> 404 "Collection ... doesn't exist"
//   existing point      -> 200 {"result":[{id,payload,vector?}]}
// getPoint now rides that endpoint, checks the id shape before dialing, and
// returns null for an absent point. Everything else still throws, because a
// throw IS "the store could not answer".

import { describe, it, expect, vi, afterEach } from 'vitest';
import { getPoint } from '../src/index.js';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

type Captured = { url: string; method: string; body: unknown };

/** Stub fetch with one canned response; capture what getPoint sent. */
function stubQdrant(status: number, payload: unknown): { calls: Captured[] } {
  const calls: Captured[] = [];
  globalThis.fetch = vi.fn(async (url: unknown, init: unknown) => {
    const i = init as { method?: string; body?: string };
    calls.push({ url: String(url), method: i.method ?? 'GET', body: i.body ? JSON.parse(i.body) : undefined });
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(payload),
      json: async () => payload,
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { calls };
}

const UUID = '0010b423-70fd-4849-8c33-ac78a7663ba0';

describe('getPoint reports an absent point as null', () => {
  it('returns null for a missing point — the retrieve endpoint answers with an empty result', async () => {
    const { calls } = stubQdrant(200, { result: [], status: 'ok' });
    const point = await getPoint('claude_memories', UUID);
    expect(point).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].url).toMatch(/\/collections\/claude_memories\/points$/);
    expect(calls[0].body).toEqual({ ids: [UUID], with_payload: true, with_vector: false });
  });

  it('returns null for a malformed id WITHOUT dialing Qdrant (Qdrant would answer 400)', async () => {
    const { calls } = stubQdrant(400, { status: { error: 'not a valid point ID' } });
    expect(await getPoint('claude_memories', 'not-a-uuid')).toBeNull();
    expect(await getPoint('claude_memories', '')).toBeNull();
    expect(await getPoint('claude_memories', 'x/../admin')).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('accepts an unsigned integer id — Qdrant allows those alongside UUIDs', async () => {
    const { calls } = stubQdrant(200, { result: [{ id: 42, payload: { content: 'n' } }] });
    const point = await getPoint('claude_memories', '42') as { id: number };
    expect(point.id).toBe(42);
    // Sent as a number: Qdrant 1.20 refuses the string "42" as a point id
    // ("not a valid point ID", checked live), and accepts the integer.
    expect(calls[0].body).toEqual({ ids: [42], with_payload: true, with_vector: false });
  });

  it('reads any spelling Qdrant accepts (braces, urn:uuid:, any case, no hyphens) as the canonical id', async () => {
    const { calls } = stubQdrant(200, { result: [{ id: UUID, payload: { content: 'u' } }] });
    const forms = [`{${UUID.toUpperCase()}}`, `urn:uuid:${UUID}`, UUID.replace(/-/g, '').toUpperCase()];
    for (const form of forms) expect(await getPoint('claude_memories', form), form).not.toBeNull();
    expect(calls.map((c) => c.body.ids)).toEqual(forms.map(() => [UUID]));
  });

  it('returns the point (id + payload) when it exists', async () => {
    stubQdrant(200, { result: [{ id: UUID, payload: { content: 'hello', tier: 'hot' } }] });
    const point = await getPoint('claude_memories', UUID) as { id: string; payload: Record<string, unknown> };
    expect(point.id).toBe(UUID);
    expect(point.payload.content).toBe('hello');
    expect(point.payload.tier).toBe('hot');
  });

  it('passes withVector through and returns the vector', async () => {
    const { calls } = stubQdrant(200, { result: [{ id: UUID, payload: {}, vector: [0.1, 0.2, 0.3] }] });
    const point = await getPoint('claude_memories', UUID, true) as { vector: number[] };
    expect(point.vector).toEqual([0.1, 0.2, 0.3]);
    expect(calls[0].body).toEqual({ ids: [UUID], with_payload: true, with_vector: true });
  });

  it('still THROWS when the store cannot answer — a 5xx is an outage, not an absence', async () => {
    stubQdrant(503, { status: { error: 'service unavailable' } });
    await expect(getPoint('claude_memories', UUID)).rejects.toThrow(/Qdrant error: 503/);
  });

  it('still THROWS for a missing collection — callers that probe tiers catch that themselves', async () => {
    stubQdrant(404, { status: { error: "Not found: Collection `ghost` doesn't exist!" } });
    await expect(getPoint('ghost', UUID)).rejects.toThrow(/Qdrant error: 404/);
  });
});
