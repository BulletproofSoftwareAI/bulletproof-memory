// memory_recall deleted pinned memories once they passed `expires_at`: the recall filter
// dropped every expired hit, deleted it (writes.deleteExpired: COLD → Postgres row, else the
// tier's Qdrant collection) and wrote an "expire" audit entry, with no `pinned` check.
// Sensitive memories get a 90-day `expires_at` and pin_memory does not clear it, so a pinned
// sensitive memory was lost on the first recall after 90 days. pin_memory: "Pinned memories
// persist in their tier until unpinned"; the TTL sweep already skips them (pinned-retention).
// Recall now agrees: a pinned memory past `expires_at` is returned, not deleted and not
// audited as expired. An unpinned expired memory is still dropped, deleted and audited.
//
// Hermetic, the same harness as polarity-recall: handleMemoryRecall with Qdrant, Ollama and
// the reranker behind a global fetch stub that RECORDS every request, COLD on
// postgres-cold's setPoolForTests seam (recording SQL text AND parameters), recall-trace on
// its own recording pool, and every CLAUDE_MEMORY_PG_* variable cleared.
import { deletedIds } from "./helpers/deleted-ids.js";
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';

const PG_ENV_KEYS = [
  'CLAUDE_MEMORY_PG_USER', 'CLAUDE_MEMORY_PG_DB', 'CLAUDE_MEMORY_PG_PASSWORD',
  'CLAUDE_MEMORY_PG_HOST', 'CLAUDE_MEMORY_PG_PORT',
] as const;
const OTHER_ENV_KEYS = ['QDRANT_URL', 'RERANK_URL', 'OLLAMA_URL', 'RERANK_ENABLED'] as const;

const QDRANT_URL = 'http://127.0.0.1:59959';   // never dialed: the stub intercepts
const RERANK_URL = 'http://127.0.0.1:59958';
const OLLAMA_URL = 'http://127.0.0.1:59957';

const LONG = 'claude_memories';
const WARM = 'memories_warm';
const HOT = 'memories_hot';
const LINKS = 'memory_links';
const AUDIT = 'audit_log';

const FIXED_MS = Date.parse('2026-10-01T00:00:00.000Z');
const FIXED_ISO = new Date(FIXED_MS).toISOString();
const EXPIRED = '2020-01-01T00:00:00.000Z';

const realFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};

const uid = (n: number): string => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

type Payload = Record<string, unknown>;
type Hit = { id: string; score: number; payload: Payload };

const base = (content: string, extra: Payload = {}): Payload => ({
  content, project: 'global', created_at: FIXED_ISO, last_accessed_at: FIXED_ISO,
  decay_halflife_days: 30, ...extra,
});
const PINNED_EXPIRED: Payload = { sensitivity: 'sensitive', expires_at: EXPIRED, pinned: true, pinned_at: FIXED_ISO };
const UNPINNED_EXPIRED: Payload = { sensitivity: 'sensitive', expires_at: EXPIRED };
const hit = (n: number, score: number, content: string, extra: Payload = {}): Hit =>
  ({ id: uid(n), score, payload: base(content, extra) });

type Call = { method: string; url: string; path: string; body: any };

interface StubOptions {
  hits?: Record<string, Hit[]>;
  links?: Array<{ source_id: string; target_id: string }>;
  retrieve?: Record<string, Array<{ id: string; payload: Payload }>>;
}

let calls: Call[] = [];

function installFetchStub(opts: StubOptions = {}): void {
  calls = [];
  const gone = new Set<string>(); // a deleted point is not read back, as in Qdrant
  const json = (body: unknown): Response =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: any = null;
    try { body = init?.body ? JSON.parse(String(init.body)) : null; } catch { body = null; }
    const path = url.replace(/^https?:\/\/[^/]+/, '').split('?')[0];
    calls.push({ method, url, path, body });

    if (url.startsWith(`${OLLAMA_URL}/api/embeddings`)) return json({ embedding: new Array(768).fill(0.01) });
    const search = path.match(/^\/collections\/([^/]+)\/points\/search$/);
    if (search) {
      const all = opts.hits?.[decodeURIComponent(search[1])] ?? [];
      return json({ result: all.slice(0, Number(body?.limit ?? all.length)) });
    }
    const scroll = path.match(/^\/collections\/([^/]+)\/points\/scroll$/);
    if (scroll) {
      if (decodeURIComponent(scroll[1]) !== LINKS) return json({ result: { points: [] } });
      const clause = body?.filter?.must?.[0];
      const ids: string[] = clause?.match?.any ?? [];
      const key: 'source_id' | 'target_id' = clause?.key;
      const points = (opts.links ?? []).filter((l) => ids.includes(l[key])).map((l) => ({ payload: l }));
      return json({ result: { points } });
    }
    const retrieve = path.match(/^\/collections\/([^/]+)\/points$/);
    if (retrieve && method === 'POST' && Array.isArray(body?.ids)) {
      const c = decodeURIComponent(retrieve[1]);   // a hit can be read back, as in Qdrant
      const pts = (opts.retrieve?.[c] ?? opts.hits?.[c] ?? []).filter((p) => body.ids.includes(p.id) && !gone.has(`${c}/${p.id}`));
      return json({ result: pts });
    }
    if (method === 'GET' && /^\/collections\/[^/]+$/.test(path)) return json({ result: { points_count: 25 } });
    if (/\/points\/delete$/.test(path)) for (const id of deletedIds(body)) gone.add(`${decodeURIComponent(path.split('/')[2])}/${id}`);
    // Writes (upserts, payload updates, deletes): answered benignly and RECORDED.
    return json({ result: { status: 'acknowledged' } });
  }) as typeof fetch;
}

/** Ids sent in Qdrant point deletes, per collection. */
const qdrantDeletes = (): Array<[string, string]> =>
  calls.filter((c) => c.method === 'POST' && /\/points\/delete$/.test(c.path))
    .flatMap((c) => deletedIds(c.body).map((id: string) => [decodeURIComponent(c.path.split('/')[2]), id] as [string, string]));

/** memory_id of every default-path "expire" audit point written to the audit collection. */
const expireAuditIds = (): string[] =>
  calls.filter((c) => c.method === 'PUT' && c.path === `/collections/${AUDIT}/points`)
    .flatMap((c) => c.body?.points ?? [])
    .filter((p: any) => p.payload?.action === 'expire')
    .map((p: any) => p.payload?.details?.memory_id);

/** A pg Pool fake that records SQL text and parameters; COLD SELECTs return `rows`. */
function recordingPool(rows: Hit[] = []): { pool: Pool; queries: Array<{ text: string; params: unknown[] }> } {
  const queries: Array<{ text: string; params: unknown[] }> = [];
  const client = {
    query: async (text: string, params: unknown[] = []) => {
      queries.push({ text: String(text), params });
      return /FROM memory\.memories_cold/.test(text) && /^\s*SELECT/i.test(text)
        ? ((found) => ({ rows: found, rowCount: found.length }))(/WHERE qdrant_id = \$1/.test(text) ? rows.filter((r) => r.id === params[0]) : rows) : { rows: [], rowCount: /^\s*DELETE/i.test(text) ? rows.filter((r) => r.id === params[0]).length : 0 };
    },
    release: () => { /* no-op */ },
  };
  const pool = {
    connect: async () => client,
    query: client.query,
    on() { return this; },
    end: async () => { /* no-op */ },
  } as unknown as Pool;
  return { pool, queries };
}

type Index = typeof import('../src/index.js');

async function load(coldRows: Hit[] | null = null) {
  process.env.RERANK_ENABLED = 'false';
  vi.resetModules();
  const pgCold = await import('../src/postgres-cold.js');
  const trace = await import('../src/recall-trace.js');
  const index = await import('../src/index.js');
  const cold = recordingPool(coldRows ?? []);
  if (coldRows !== null) pgCold.setPoolForTests(cold.pool);
  trace.setPoolForTests(recordingPool().pool);
  index._resetRerankRecalibrationForTests(true);
  return { index, coldQueries: cold.queries };
}

/** Postgres COLD row deletes (the cold tier's delete), by qdrant_id. */
const coldDeletes = (q: Array<{ text: string; params: unknown[] }>): unknown[] =>
  q.filter((x) => /DELETE FROM memory\.memories_cold/.test(x.text)).flatMap((x) => x.params[0] as string[]);

interface Mem { id: string; tier: string; payload: Payload }
interface RecallResponse { success: boolean; strategy: string; memories: Mem[] }

async function recall(index: Index, overrides: Record<string, unknown> = {}, deps?: Parameters<Index['handleMemoryRecall']>[1]): Promise<RecallResponse> {
  const res: any = await index.handleMemoryRecall({
    query: 'elephants', limit: 10, include_short_term: true, include_all_projects: false, verify_top: false,
    ...overrides,
  } as any, deps);
  expect(res.isError, res.content?.[0]?.text).toBeFalsy();
  return JSON.parse(res.content[0].text) as RecallResponse;
}
const ids = (r: RecallResponse): string[] => r.memories.map((m) => m.id).sort();

/** Lets the fire-and-forget write tail run before asserting on it. */
const settle = () => new Promise((r) => setTimeout(r, 50));

/** Recorder `writes` for the delete and audit seams; every other write keeps its default. */
function recorders() {
  const log: Record<string, unknown[][]> = {};
  const rec = (name: string) => async (...a: unknown[]) => { (log[name] ??= []).push(a); };
  return {
    log,
    writes: { logAudit: rec('logAudit'), deleteExpired: rec('deleteExpired'), writeTrace: rec('writeTrace') },
  };
}
const expireAudits = (log: Record<string, unknown[][]>): unknown[] =>
  (log.logAudit ?? []).filter((a) => a[0] === 'expire').map((a) => (a[1] as Payload).memory_id);
const recallAudit = (log: Record<string, unknown[][]>): Payload =>
  (log.logAudit ?? []).find((a) => a[0] === 'recall')![1] as Payload;

beforeEach(() => {
  for (const k of [...PG_ENV_KEYS, ...OTHER_ENV_KEYS]) savedEnv[k] = process.env[k];
  for (const k of PG_ENV_KEYS) delete process.env[k];
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.RERANK_URL = RERANK_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
  vi.spyOn(Date, 'now').mockReturnValue(FIXED_MS);
  installFetchStub();
});

afterEach(async () => {
  const pgCold = await import('../src/postgres-cold.js');
  const trace = await import('../src/recall-trace.js');
  pgCold.setPoolForTests(null);
  trace.setPoolForTests(null);
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.restoreAllMocks();
});

describe('memory_recall expiry keeps pinned memories', () => {
  it('vector-first: a pinned expired memory is returned, not deleted, not audited; the unpinned one is', async () => {
    installFetchStub({
      hits: {
        [LONG]: [
          hit(1, 0.80, 'pinned expired long', PINNED_EXPIRED),
          hit(2, 0.79, 'unpinned expired long', UNPINNED_EXPIRED),
          hit(3, 0.78, 'fresh long', {}),
        ],
      },
    });
    const { index } = await load();
    const { writes, log } = recorders();
    const r = await recall(index, {}, { writes });
    await settle();

    expect(r.strategy).toBe('vector-first');
    expect(ids(r)).toEqual([uid(1), uid(3)]);
    expect(log.deleteExpired).toEqual([['long_term', uid(2)]]);
    expect(expireAudits(log)).toEqual([uid(2)]);
    expect(recallAudit(log)).toMatchObject({ results_count: 2, expired_filtered: 1 });
  });

  it('graph-first: a pinned expired neighbour is returned, not deleted, not audited; the unpinned one is', async () => {
    const anchor = { id: uid(10), score: 0.9, payload: base('anchor elephants note') };
    const nPinned = { id: uid(11), payload: base('neighbour pinned expired', PINNED_EXPIRED) };
    const nPlain = { id: uid(12), payload: base('neighbour unpinned expired', UNPINNED_EXPIRED) };
    installFetchStub({
      hits: { [LONG]: [anchor] },
      links: [{ source_id: uid(10), target_id: uid(11) }, { source_id: uid(10), target_id: uid(12) }],
      retrieve: { [HOT]: [{ id: anchor.id, payload: anchor.payload }, nPinned, nPlain] },
    });
    const { index } = await load();
    const { writes, log } = recorders();
    const r = await recall(index, { query: 'what is related to elephants' }, { writes });
    await settle();

    expect(r.strategy).toBe('graph-first');
    expect(ids(r)).toContain(uid(11));
    expect(ids(r)).not.toContain(uid(12));
    expect((log.deleteExpired ?? []).map((a) => a[1])).toEqual([uid(12)]);
    expect(expireAudits(log)).toEqual([uid(12)]);
    expect(recallAudit(log)).toMatchObject({ expired_filtered: 1 });
  });

  it('default writes: no Qdrant or Postgres delete and no expire audit for pinned (WARM + COLD); unpinned still go', async () => {
    installFetchStub({
      hits: {
        [WARM]: [
          hit(21, 0.80, 'pinned expired warm', PINNED_EXPIRED),
          hit(22, 0.79, 'unpinned expired warm', UNPINNED_EXPIRED),
        ],
      },
    });
    const { index, coldQueries } = await load([
      hit(23, 0.70, 'pinned expired cold', PINNED_EXPIRED),
      hit(24, 0.69, 'unpinned expired cold', UNPINNED_EXPIRED),
    ]);
    const r = await recall(index);
    await settle();

    expect(ids(r)).toEqual([uid(21), uid(23)]);
    expect(qdrantDeletes()).toEqual([[WARM, uid(22)]]);
    expect(coldDeletes(coldQueries)).toEqual([uid(24)]);
    expect(expireAuditIds().sort()).toEqual([uid(22), uid(24)]);
  });
});

describe('memory_recall auto-promote keeps the pin on the hot copy', () => {
  it('a pinned long-term memory at its 5th access is copied to hot with pinned/pinned_at; an unpinned one without', async () => {
    const pinned = hit(31, 0.80, 'pinned often recalled', { access_count: 4, pinned: true, pinned_at: FIXED_ISO, provenance_status: 'user_confirmed' });
    const plain = hit(32, 0.79, 'plain often recalled', { access_count: 4, provenance_status: 'user_confirmed' }); // AMG P1 item 9
    installFetchStub({
      hits: { [LONG]: [pinned, plain] },
      retrieve: { [LONG]: [{ ...pinned, vector: [0.1, 0.2] } as any, { ...plain, vector: [0.1, 0.2] } as any] },
    });
    const { index } = await load();
    const upserts: Array<{ id: string; payload: Payload }> = [];
    const { writes } = recorders();
    await recall(index, {}, { writes: { ...writes, upsertHot: async (p: any) => { upserts.push(p); } } });
    await settle();

    const byId = Object.fromEntries(upserts.map((u) => [u.id, u.payload]));
    expect(Object.keys(byId).sort()).toEqual([uid(31), uid(32)]);   // both promoted: not vacuous
    expect(byId[uid(31)]).toMatchObject({ tier: 'hot', pinned: true, pinned_at: FIXED_ISO });
    expect(byId[uid(32)].pinned).toBeUndefined();
  });
});
