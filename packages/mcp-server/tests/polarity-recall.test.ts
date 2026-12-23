// memory-polarity spec rev 3.6 §4 (T5): the recall boost end to end through handleMemoryRecall.
//   §4.1 first stage (REQ-POL-006/007, C-POL-1/2) · §4.2 rerank, exactly once on every branch ·
//   §4.3 D-1 over-fetch (recallFetchLimit) and the C-POL-2 extension · §4.4 surfaced fields ·
//   §4.5 RecallDeps seams for the D1 probe (QA-3, QA-19).
//
// Hermetic. Qdrant, Ollama and the reranker are a global fetch stub that RECORDS every request
// (the stub honours the search `limit`, as Qdrant does, so the fetch limit is observable).
// COLD is postgres-cold's setPoolForTests seam, recall-trace gets its own recording pool, and
// every CLAUDE_MEMORY_PG_* variable is cleared, so no test can build a pool to the live Postgres.
// Each case loads a fresh module registry (module-load constants and module state).
//
// Date.now is pinned and every payload's last_accessed_at equals it, so decay_score is exactly 1
// and a combined_score ratio is the polarity factor alone (toBeCloseTo 12 digits).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { Pool } from 'pg';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BOOST_FIXTURE = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'polarity-boost.json'), 'utf8')) as {
  boost_constant: number;
  boost_cases: Array<{ name: string; payload: Record<string, unknown> | null; expected_boost: number; expected_reason: string }>;
};

const PG_ENV_KEYS = [
  'CLAUDE_MEMORY_PG_USER', 'CLAUDE_MEMORY_PG_DB', 'CLAUDE_MEMORY_PG_PASSWORD',
  'CLAUDE_MEMORY_PG_HOST', 'CLAUDE_MEMORY_PG_PORT',
] as const;
const OTHER_ENV_KEYS = ['QDRANT_URL', 'RERANK_URL', 'OLLAMA_URL', 'RERANK_ENABLED', 'RERANK_WEIGHT', 'RERANK_OVERFETCH'] as const;

const QDRANT_URL = 'http://127.0.0.1:59989';   // never dialed: the stub intercepts
const RERANK_URL = 'http://127.0.0.1:59988';
const OLLAMA_URL = 'http://127.0.0.1:59987';

const LONG = 'claude_memories';
const WARM = 'memories_warm';
const HOT = 'memories_hot';
const SHORT = 'short_term_memory';
const LINKS = 'memory_links';
const VECTOR_COLLECTIONS = [HOT, WARM, LONG, SHORT];

const FIXED_MS = Date.parse('2026-10-01T00:00:00.000Z');
const FIXED_ISO = new Date(FIXED_MS).toISOString();
const OLD_ISO = new Date(FIXED_MS - 30 * 86_400_000).toISOString();   // halflife 30 ⇒ decay 0.5

const realFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};

const uid = (n: number): string => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

type Payload = Record<string, unknown>;
type Hit = { id: string; score: number; payload: Payload | null };

/** A payload whose only ranking-relevant difference from its peers is what `extra` sets. */
const base = (content: string, extra: Payload = {}): Payload => ({
  content, project: 'global', created_at: FIXED_ISO, last_accessed_at: FIXED_ISO,
  decay_halflife_days: 30, ...extra,
});
const hit = (n: number, score: number, content: string, extra: Payload = {}): Hit =>
  ({ id: uid(n), score, payload: base(content, extra) });

type Call = { method: string; url: string; path: string; body: any };

interface StubOptions {
  hits?: Record<string, Hit[]>;
  links?: Array<{ source_id: string; target_id: string }>;
  retrieve?: Record<string, Array<{ id: string; vector?: number[]; payload: Payload }>>;
  rerankScore?: number;
}

let calls: Call[] = [];

function installFetchStub(opts: StubOptions = {}): void {
  calls = [];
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
    if (url.startsWith(`${RERANK_URL}/rerank`)) {
      const docs: string[] = Array.isArray(body?.documents) ? body.documents : [];
      return json({ results: docs.map((_d, index) => ({ index, score: opts.rerankScore ?? 0.9 })) });
    }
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
      const pts = [...(opts.retrieve?.[c] ?? []), ...(opts.hits?.[c] ?? [])].filter((p, i, all) => body.ids.includes(p.id) && all.findIndex((x) => x.id === p.id) === i);
      return json({ result: pts });
    }
    if (method === 'GET' && /^\/collections\/[^/]+$/.test(path)) return json({ result: { points_count: 25 } });
    if (method === 'GET' && path === '/') return json({ version: '1.20.0' });
    // Writes (upserts, payload updates, deletes): answered benignly and RECORDED.
    return json({ result: { status: 'acknowledged' } });
  }) as typeof fetch;
}

/** Read requests the recall path may make. Everything else counts as a write. */
function isRead(c: Call): boolean {
  if (c.url.startsWith(`${OLLAMA_URL}/api/embeddings`)) return true;
  if (c.url.startsWith(`${RERANK_URL}/rerank`)) return true;
  if (c.method === 'POST' && /\/points\/(search|scroll)$/.test(c.path)) return true;
  if (c.method === 'GET' && c.path === '/') return true;                                       // the store's version
  if (c.method === 'GET' && /^\/collections\/[^/]+$/.test(c.path)) return true;            // points_count
  if (c.method === 'POST' && /^\/collections\/[^/]+\/points$/.test(c.path) && Array.isArray(c.body?.ids)
    && !('payload' in (c.body ?? {})) && !('points' in (c.body ?? {}))) return true;          // retrieve by id
  return false;
}
const PG_WRITE = /\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE)\b/i;
const writesSeen = (): Call[] => calls.filter((c) => !isRead(c));
const searchLimits = (collection: string): number[] =>
  calls.filter((c) => c.path === `/collections/${collection}/points/search`).map((c) => c.body?.limit);

/** A pg Pool fake that records every SQL text; COLD SELECTs return `rows`. */
function recordingPool(rows: Array<{ id: string; score: number; payload: Payload }> = []): { pool: Pool; sql: string[] } {
  const sql: string[] = [];
  const client = {
    query: async (text: string) => {
      sql.push(String(text));
      return /FROM memory\.memories_cold/.test(text) && /^\s*SELECT/i.test(text)
        ? { rows, rowCount: rows.length } : { rows: [], rowCount: 0 };
    },
    release: () => { /* no-op */ },
  };
  const pool = {
    connect: async () => client,
    query: client.query,
    on() { return this; },
    end: async () => { /* no-op */ },
  } as unknown as Pool;
  return { pool, sql };
}

type Index = typeof import('../src/index.js');
interface Loaded { index: Index; coldSql: string[]; traceSql: string[] }

async function load(env: Record<string, string | undefined> = {}, coldRows: Array<{ id: string; score: number; payload: Payload }> | null = null): Promise<Loaded> {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.resetModules();
  const pgCold = await import('../src/postgres-cold.js');
  const trace = await import('../src/recall-trace.js');
  const index = await import('../src/index.js');
  const cold = recordingPool(coldRows ?? []);
  // No CLAUDE_MEMORY_PG_* is set, so without a pool COLD is `unconfigured`; with one it answers.
  if (coldRows !== null) pgCold.setPoolForTests(cold.pool);
  const tr = recordingPool();
  trace.setPoolForTests(tr.pool);
  index._resetRerankRecalibrationForTests(true);
  return { index, coldSql: cold.sql, traceSql: tr.sql };
}

/** Reranker off for the whole module (RERANK_ENABLED=false is read at load). */
const loadOff = (coldRows: Array<{ id: string; score: number; payload: Payload }> | null = null) =>
  load({ RERANK_ENABLED: 'false' }, coldRows);

/** Reranker on, gate ready, a cost model that funds the whole pool. */
async function loadReady(coldRows: Array<{ id: string; score: number; payload: Payload }> | null = null): Promise<Loaded> {
  const l = await load({ RERANK_ENABLED: undefined, RERANK_WEIGHT: undefined, RERANK_OVERFETCH: undefined }, coldRows);
  l.index._setRerankGateForTests('ready');
  l.index._setRerankCostModelForTests({ fixedMs: 0, marginalMs: 1, measuredDocs: 200 });
  return l;
}

interface Mem {
  id: string; score: number; combined_score: number; tier: string; payload: Payload | null;
  polarity: string | null; polarity_boost: number; polarity_boost_reason: string;
  rerank_score?: number | null; exact_token_boost: number; coactivation_boost: number;
}
interface RecallResponse { success: boolean; strategy: string; memories: Mem[] }

async function recall(index: Index, overrides: Record<string, unknown> = {}, deps?: Parameters<Index['handleMemoryRecall']>[1]): Promise<RecallResponse> {
  const res: any = await index.handleMemoryRecall({
    query: 'elephants', limit: 5, include_short_term: true, include_all_projects: false, verify_top: false,
    ...overrides,
  } as any, deps);
  expect(res.isError, res.content?.[0]?.text).toBeFalsy();
  return JSON.parse(res.content[0].text) as RecallResponse;
}
const byId = (r: RecallResponse): Record<string, Mem> => Object.fromEntries(r.memories.map((m) => [m.id, m]));

/** Lets the fire-and-forget write tail run before asserting on it. */
const settle = () => new Promise((r) => setTimeout(r, 25));

/** Recorder `writes`: every member records its arguments and writes nothing. */
function recorders() {
  const log: Record<string, unknown[][]> = {};
  const rec = (name: string) => async (...a: unknown[]) => { (log[name] ??= []).push(a); };
  return {
    log,
    writes: {
      updatePayload: rec('updatePayload'), upsertHot: rec('upsertHot'), copyColdToWarm: rec('copyColdToWarm'),
      touchColdAccess: rec('touchColdAccess'), recordCoactivation: rec('recordCoactivation'),
      writeTrace: rec('writeTrace'), logAudit: rec('logAudit'), deleteExpired: rec('deleteExpired'),
    },
  };
}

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

const B = BOOST_FIXTURE.boost_constant;

// ── §4.1 / §4.2 / §4.4: the factor on each branch ──────────────────────────
describe('first stage and rerank: constraint vs equal-base preference', () => {
  const pair = () => ({
    [LONG]: [
      hit(1, 0.8, 'pref rule alpha', { polarity: 'preference' }),
      hit(2, 0.8, 'never rule beta', { polarity: 'constraint' }),
    ],
  });

  it('reranker off: constraint first, ratio 1.5, fields surfaced', async () => {
    installFetchStub({ hits: pair() });
    const { index } = await loadOff();
    const r = await recall(index);
    const m = byId(r);
    expect(r.memories[0].id).toBe(uid(2));
    expect(m[uid(2)].combined_score / m[uid(1)].combined_score).toBeCloseTo(1.5, 12);
    expect(m[uid(2)].combined_score).toBeCloseTo(0.8 * B, 12);
    expect(m[uid(2)]).toMatchObject({ polarity: 'constraint', polarity_boost: 1.5, polarity_boost_reason: 'constraint' });
    expect(m[uid(1)]).toMatchObject({ polarity: 'preference', polarity_boost: 1, polarity_boost_reason: 'neutral' });
    // §4.4: alongside the existing explainability fields
    expect(m[uid(2)]).toHaveProperty('exact_token_boost');
    expect(m[uid(2)]).toHaveProperty('coactivation_boost');
    expect(m[uid(2)].rerank_score).toBeUndefined();   // reranker-off branch: input returned as is
  });

  it('reranker on (equal cross-encoder scores): ratio 1.5, applied once, not 2.25', async () => {
    installFetchStub({ hits: pair(), rerankScore: 0.9 });
    const { index } = await loadReady();
    const r = await recall(index);
    const m = byId(r);
    expect(m[uid(2)].rerank_score).toBeCloseTo(0.9, 12);       // the rerank branch ran
    expect(r.memories[0].id).toBe(uid(2));
    expect(m[uid(2)].combined_score / m[uid(1)].combined_score).toBeCloseTo(1.5, 12);
    expect(m[uid(2)].combined_score).toBeCloseTo(0.9 * B, 12);  // RERANK_WEIGHT 1 ⇒ base = rr
  });

  it('graph-first: hop-1 neighbours, ratio 1.5', async () => {
    const anchor = { id: uid(10), score: 0.9, payload: base('anchor elephants note', { polarity: 'preference' }) };
    const nPref = { id: uid(11), payload: base('neighbour pref one', { polarity: 'preference' }) };
    const nCons = { id: uid(12), payload: base('neighbour never two', { polarity: 'constraint' }) };
    installFetchStub({
      hits: { [LONG]: [anchor] },
      links: [{ source_id: uid(10), target_id: uid(11) }, { source_id: uid(10), target_id: uid(12) }],
      retrieve: { [HOT]: [{ id: anchor.id, payload: anchor.payload }, nPref, nCons] },
    });
    const { index } = await loadOff();
    const r = await recall(index, { query: 'what is related to elephants' });
    expect(r.strategy).toBe('graph-first');
    const m = byId(r);
    expect(m[uid(12)].combined_score / m[uid(11)].combined_score).toBeCloseTo(1.5, 12);
    expect(m[uid(12)].combined_score).toBeCloseTo(1.0 * 0.85 * B, 12);   // graph score 1 × hop-1 factor
    expect(m[uid(12)].polarity_boost_reason).toBe('constraint');
  });

  it('COLD row is boosted like any other tier', async () => {
    const rows = [
      { id: uid(21), score: 0.6, payload: base('cold pref row', { polarity: 'preference' }) },
      { id: uid(22), score: 0.6, payload: base('cold never row', { polarity: 'constraint' }) },
    ];
    const { index } = await loadOff(rows);
    const r = await recall(index);
    const m = byId(r);
    expect(m[uid(22)].tier).toBe('cold');
    expect(m[uid(22)].combined_score / m[uid(21)].combined_score).toBeCloseTo(1.5, 12);
    expect(m[uid(22)].polarity_boost).toBe(1.5);
  });
});

// ── C-POL-1: polarityBoost is the only source, over every fixture case ──────
describe('every polarity-boost.json case through handleMemoryRecall', () => {
  it.each(['off', 'ready'] as const)('reranker %s: boost, reason and combined_score match the fixture', async (mode) => {
    const cases = BOOST_FIXTURE.boost_cases;
    const hits: Hit[] = cases.map((c, i) => ({
      id: uid(100 + i), score: 0.5,
      payload: c.payload === null ? null : { ...base(`fixture row ${i}`), ...c.payload },
    }));
    installFetchStub({ hits: { [LONG]: hits }, rerankScore: 0.5 });
    const { index } = mode === 'off' ? await loadOff() : await loadReady();
    const r = await recall(index, { limit: cases.length });
    const m = byId(r);
    cases.forEach((c, i) => {
      const got = m[uid(100 + i)];
      expect(got, c.name).toBeDefined();
      expect(got.polarity_boost, c.name).toBe(c.expected_boost);
      expect(got.polarity_boost_reason, c.name).toBe(c.expected_reason);
      // Every other factor is exactly 1 here, so combined = base × boost (rr = score = 0.5).
      // On the rerank branch a content-less row (the null payload) sinks to the floor by design.
      const baseScore = mode === 'ready' && c.payload === null ? index.RERANK_SCORE_FLOOR : 0.5;
      expect(got.combined_score, c.name).toBeCloseTo(baseScore * c.expected_boost, 12);
    });
  });

  it('generated constraint: 1.0 with its reason; a numeric boost field is ignored; legacy is 1.5; source:42 does not throw', async () => {
    installFetchStub({
      hits: {
        [LONG]: [
          hit(31, 0.7, 'gen never', { polarity: 'constraint', source: 'session-analyzer-auto' }),
          hit(32, 0.7, 'bogus boost field', { polarity: 'preference', polarity_boost: 100 }),
          hit(33, 0.7, 'legacy never', { polarity: 'constraint' }),
          hit(34, 0.7, 'numeric source never', { polarity: 'constraint', source: 42 }),
        ],
      },
    });
    const { index } = await loadOff();
    const m = byId(await recall(index));
    expect(m[uid(31)]).toMatchObject({ polarity_boost: 1, polarity_boost_reason: 'ineligible:generated' });
    expect(m[uid(31)].combined_score).toBeCloseTo(0.7, 12);
    expect(m[uid(32)].polarity_boost).toBe(1);
    expect(m[uid(32)].combined_score).toBeCloseTo(0.7, 12);
    expect(m[uid(33)]).toMatchObject({ polarity_boost: 1.5, polarity_boost_reason: 'constraint' });
    expect(m[uid(34)]).toMatchObject({ polarity_boost: 1.5, polarity_boost_reason: 'constraint' });
  });

  // OD-34 ("Replicas store unlabelled"): a replica point has neither
  // polarity nor polarity_source until propagation labels it. It ranks exactly like a preference.
  it('an unlabelled (OD-34 off-mode) point gets boost 1.0 and polarity null on both branches', async () => {
    for (const mode of ['off', 'ready'] as const) {
      installFetchStub({
        hits: { [LONG]: [hit(51, 0.7, 'unlabelled replica rule', { source: 'cli' }), hit(52, 0.7, 'plain pref', { polarity: 'preference' })] },
        rerankScore: 0.7,
      });
      const { index } = mode === 'off' ? await loadOff() : await loadReady();
      const m = byId(await recall(index));
      expect(m[uid(51)], mode).toMatchObject({ polarity: null, polarity_boost: 1, polarity_boost_reason: 'neutral' });
      expect(m[uid(51)].combined_score, mode).toBeCloseTo(m[uid(52)].combined_score, 12);
    }
  });

  it('a candidate-level polarity_boost:100 on the Qdrant hit is overwritten and ignored on both branches', async () => {
    const rigged = { ...hit(41, 0.7, 'rigged pref', { polarity: 'preference' }), polarity_boost: 100 };
    for (const mode of ['off', 'ready'] as const) {
      installFetchStub({ hits: { [LONG]: [rigged, hit(42, 0.7, 'plain pref', { polarity: 'preference' })] }, rerankScore: 0.7 });
      const { index } = mode === 'off' ? await loadOff() : await loadReady();
      const m = byId(await recall(index));
      expect(m[uid(41)].polarity_boost, mode).toBe(1);
      expect(m[uid(41)].combined_score, mode).toBeCloseTo(m[uid(42)].combined_score, 12);
    }
  });
});

// ── §4.3 D-1 over-fetch ─────────────────────────────────────────────────────
describe('D-1: recallFetchLimit on the recall path', () => {
  /** 10 hits; the constraint sits at vector rank 7 and 0.74 × 1.5 = 1.11 beats rank 1 (0.80). */
  const rank7 = (constraintExtra: Payload = { polarity: 'constraint' }): Hit[] =>
    Array.from({ length: 10 }, (_, i) => i === 6
      ? hit(207, 0.74, 'rank seven never', constraintExtra)
      : hit(200 + i + 1, 0.80 - i * 0.005, `pref row ${i + 1}`, { polarity: 'preference' }));

  it('reranker off: a constraint at vector rank 7 is fetched (limit 10) and lands in the top 5', async () => {
    installFetchStub({ hits: { [LONG]: rank7() } });
    const { index } = await loadOff();
    const r = await recall(index);
    for (const c of VECTOR_COLLECTIONS) expect(searchLimits(c), c).toEqual([10]);
    expect(r.memories).toHaveLength(5);
    expect(r.memories[0].id).toBe(uid(207));
    expect(r.memories[0].combined_score).toBeCloseTo(0.74 * B, 12);
  });

  it('reranker ready: the search limit is 15 (max(3x, 2x))', async () => {
    installFetchStub({ hits: { [LONG]: rank7() } });
    const { index } = await loadReady();
    await recall(index);
    for (const c of VECTOR_COLLECTIONS) expect(searchLimits(c), c).toEqual([15]);
  });

  it('control: a generated constraint at the same rank does not rise', async () => {
    installFetchStub({ hits: { [LONG]: rank7({ polarity: 'constraint', provenance_status: 'generated' }) } });
    const { index } = await loadOff();
    const r = await recall(index);
    expect(r.memories.map((m) => m.id)).not.toContain(uid(207));
    expect(r.memories.map((m) => m.id)).toEqual([201, 202, 203, 204, 205].map(uid));
  });

  // C-POL-2 extended (rev 3, §4.3). Ranks 1-5 are stale (decay 0.5); ranks 6 and 7 are fresh and
  // tie on base score. Only the over-fetch puts ranks 6-10 in the pool at all.
  const extended = (rank6Extra: Payload): Hit[] => [
    ...Array.from({ length: 5 }, (_, i) => hit(300 + i + 1, 0.9 - i * 0.01, `stale pref ${i + 1}`,
      { polarity: 'preference', last_accessed_at: OLD_ISO })),
    hit(306, 0.6, 'rank six never', rank6Extra),
    hit(307, 0.6, 'rank seven pref', { polarity: 'preference' }),
    ...Array.from({ length: 3 }, (_, i) => hit(308 + i, 0.3, `low pref ${i}`, { polarity: 'preference', last_accessed_at: OLD_ISO })),
  ];

  it('C-POL-2 ext: a constraint only at rank 6-10 enters the pool and keeps the 1.5 ratio after the cut', async () => {
    installFetchStub({ hits: { [LONG]: extended({ polarity: 'constraint' }) } });
    const { index } = await loadOff();
    const r = await recall(index);
    const m = byId(r);
    expect(r.memories).toHaveLength(5);
    expect(r.memories[0].id).toBe(uid(306));
    expect(m[uid(307)]).toBeDefined();                                   // the equal-base preference survives the cut too
    expect(m[uid(306)].combined_score / m[uid(307)].combined_score).toBeCloseTo(1.5, 12);
  });

  it('C-POL-2 ext control: a generated constraint at rank 6 ties the preference instead of rising', async () => {
    installFetchStub({ hits: { [LONG]: extended({ polarity: 'constraint', source: 'consolidation_extraction' }) } });
    const { index } = await loadOff();
    const m = byId(await recall(index));
    expect(m[uid(306)].polarity_boost_reason).toBe('ineligible:generated');
    expect(m[uid(306)].combined_score / m[uid(307)].combined_score).toBeCloseTo(1, 12);
  });

  it('without the over-fetch (scoring.polarityOverfetch:false) ranks 6-10 never reach the pool', async () => {
    installFetchStub({ hits: { [LONG]: extended({ polarity: 'constraint' }) } });
    const { index } = await loadOff();
    const r = await recall(index, {}, { scoring: { polarityOverfetch: false } });
    for (const c of VECTOR_COLLECTIONS) expect(searchLimits(c), c).toEqual([5]);
    expect(r.memories.map((m) => m.id)).not.toContain(uid(306));
  });
});

// ── §4.5 RecallDeps (QA-3, QA-19) ──────────────────────────────────────────
describe('RecallDeps: recorder writes, scoring knobs, and the MCP surface', () => {
  // 6 results: L1 reaches access_count 5 (auto-promote), L4 is expired, C1 is a COLD hit.
  const scenario = () => {
    const L1 = hit(401, 0.80, 'long one', { polarity: 'preference', access_count: 4, provenance_status: 'user_confirmed' }); // AMG P1 item 9: only operator trust promotes
    const L2 = hit(402, 0.79, 'long two', { polarity: 'constraint' });
    const L3 = hit(403, 0.78, 'long three', { polarity: 'directive' });
    const L4 = hit(404, 0.77, 'long four expired', { expires_at: '2020-01-01T00:00:00.000Z' });
    const W1 = hit(405, 0.76, 'warm one', {});
    const cold = [{ id: uid(406), score: 0.75, payload: base('cold one', {}) }];
    installFetchStub({
      hits: { [LONG]: [L1, L2, L3, L4], [WARM]: [W1] },
      retrieve: { [LONG]: [{ id: L1.id, vector: new Array(768).fill(0.02), payload: L1.payload as Payload }] },
    });
    return { cold };
  };

  it('with recorder writes, a 5-hit recall makes zero Qdrant or Postgres writes; recorders see the would-be writes', async () => {
    const { cold } = scenario();
    const { index, coldSql, traceSql } = await loadOff(cold);
    const { writes, log } = recorders();
    const r = await recall(index, { limit: 6 }, { writes });
    await settle();

    expect(r.memories).toHaveLength(5);
    expect(writesSeen()).toEqual([]);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((c) => /\/points\/search$/.test(c.path)).length).toBeGreaterThan(0);
    expect(coldSql.some((q) => /FROM memory\.memories_cold/.test(q))).toBe(true);   // COLD was read
    for (const q of coldSql) expect(q).not.toMatch(PG_WRITE);
    expect(traceSql).toEqual([]);

    expect((log.updatePayload ?? []).map((a) => [a[0], (a[1] as string[])[0]])).toEqual(expect.arrayContaining([
      [LONG, uid(401)], [LONG, uid(402)], [LONG, uid(403)], [WARM, uid(405)],
    ]));
    expect(log.updatePayload).toHaveLength(4);
    const l1 = log.updatePayload!.find((a) => (a[1] as string[])[0] === uid(401))!;
    expect(l1[2]).toEqual({ access_count: 5, last_accessed_at: expect.any(String) });
    expect(log.upsertHot).toHaveLength(1);
    expect(log.upsertHot![0][0]).toMatchObject({ id: uid(401), payload: { tier: 'hot', promoted_from: 'long_term' } });
    expect(log.touchColdAccess).toEqual([[uid(406)]]);
    expect(log.copyColdToWarm).toEqual([[{ id: uid(406), promoted_at: expect.any(String) }]]);
    expect(log.recordCoactivation).toHaveLength(1);
    expect((log.recordCoactivation![0][0] as Array<{ id: string }>).map((h) => h.id).sort())
      .toEqual([401, 402, 403, 405, 406].map(uid).sort());
    expect(log.writeTrace).toHaveLength(1);
    expect((log.writeTrace![0][0] as any).results.map((x: any) => x.rank)).toEqual([1, 2, 3, 4, 5]);
    expect((log.logAudit ?? []).map((a) => a[0]).sort()).toEqual(['expire', 'recall']);
    expect(log.deleteExpired).toEqual([['long_term', uid(404)]]);
  });

  it('negative control: the same recall with default writes DOES write (the spy can see writes)', async () => {
    const { cold } = scenario();
    const { index, coldSql, traceSql } = await loadOff(cold);
    await recall(index, { limit: 6 });
    await settle();
    const w = writesSeen();
    expect(w.some((c) => c.path === `/collections/${LONG}/points/payload`)).toBe(true);
    expect(w.some((c) => c.path === `/collections/${LONG}/points/delete`)).toBe(true);
    expect(w.some((c) => c.method === 'PUT' && c.path === `/collections/${HOT}/points`)).toBe(true);
    expect(coldSql.some((q) => PG_WRITE.test(q))).toBe(true);          // touchColdAccess UPDATE
    expect(traceSql.length).toBeGreaterThan(0);                          // recall trace INSERTs
  });

  it('scoring.polarityBoost:false gives polarity_boost 1 for an eligible constraint on both branches', async () => {
    for (const mode of ['off', 'ready'] as const) {
      installFetchStub({
        hits: { [LONG]: [hit(501, 0.8, 'pref', { polarity: 'preference' }), hit(502, 0.8, 'never', { polarity: 'constraint' })] },
        rerankScore: 0.8,
      });
      const { index } = mode === 'off' ? await loadOff() : await loadReady();
      const m = byId(await recall(index, {}, { scoring: { polarityBoost: false } }));
      expect(m[uid(502)].polarity_boost, mode).toBe(1);
      expect(m[uid(502)].polarity_boost_reason, mode).toBe('disabled');
      expect(m[uid(502)].polarity, mode).toBe('constraint');
      expect(m[uid(502)].combined_score / m[uid(501)].combined_score, mode).toBeCloseTo(1, 12);
    }
  });

  it('both knobs false reproduce the pre-polarity ranking (D1 run C)', async () => {
    const hits = Array.from({ length: 10 }, (_, i) => i === 6
      ? hit(607, 0.74, 'rank seven never', { polarity: 'constraint' })
      : hit(600 + i + 1, 0.80 - i * 0.005, `pref ${i + 1}`, { polarity: 'preference' }));
    installFetchStub({ hits: { [LONG]: hits } });
    const { index } = await loadOff();
    const r = await recall(index, {}, { scoring: { polarityBoost: false, polarityOverfetch: false } });
    expect(searchLimits(LONG)).toEqual([5]);
    expect(r.memories.map((m) => m.id)).toEqual([601, 602, 603, 604, 605].map(uid));
  });

  it('the memory_recall registration passes exactly one argument; the schema has no deps/writes/scoring key', async () => {
    const src = readFileSync(join(__dirname, '..', 'src', 'index.ts'), 'utf8');
    const m = src.match(/server\.tool\(\s*"memory_recall",[\s\S]*?\n\);/);
    expect(m, 'memory_recall registration not found').not.toBeNull();
    const block = m![0];
    // Every mention of the handler in the registration is a call with one top-level argument.
    const mentions = [...block.matchAll(/handleMemoryRecall\b(\s*\(([^()]*)\))?/g)];
    expect(mentions.length).toBe(1);
    expect(mentions[0][1], 'handler passed by reference').toBeDefined();
    expect(mentions[0][2].trim()).toMatch(/^[A-Za-z_$][\w$]*$/);
    expect(block).toMatch(/\(\s*args\s*\)\s*=>\s*handleMemoryRecall\(\s*args\s*\)/);

    const { index } = await loadOff();
    const keys = Object.keys(index.RecallMemorySchema.shape);
    for (const k of ['deps', 'writes', 'scoring']) expect(keys).not.toContain(k);
  });

  it('over MCP, a caller-supplied scoring/writes object is rejected before the handler and the boost still applies', async () => {
    installFetchStub({ hits: { [LONG]: [hit(701, 0.8, 'pref', { polarity: 'preference' }), hit(702, 0.8, 'never', { polarity: 'constraint' })] } });
    const { index } = await loadOff();
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    await index._connectServerForTests(serverT);
    const client = new Client({ name: 'polarity-recall-test', version: '0.0.0' });
    await client.connect(clientT);
    try {
      const { tools } = await client.listTools();
      const props = Object.keys((tools.find((t) => t.name === 'memory_recall')!.inputSchema as any).properties ?? {});
      for (const k of ['deps', 'writes', 'scoring']) expect(props).not.toContain(k);
      const rejected: any = await client.callTool({
        name: 'memory_recall',
        arguments: { query: 'elephants', limit: 5, scoring: { polarityBoost: false, polarityOverfetch: false }, writes: {} },
      });
      // Strict tool input (1.1.0): the unknown keys are rejected, so the knobs never
      // reach the handler and no search runs.
      expect(rejected.isError).toBe(true);
      expect(String(rejected.content?.[0]?.text)).toMatch(/Unrecognized keys: "scoring", "writes"/);
      expect(searchLimits(LONG)).toEqual([]);
      const res: any = await client.callTool({ name: 'memory_recall', arguments: { query: 'elephants', limit: 5 } });
      expect(res.isError, String(res.content?.[0]?.text)).toBeFalsy();
      const m = byId(JSON.parse(res.content[0].text) as RecallResponse);
      expect(m[uid(702)].polarity_boost).toBe(1.5);           // polarityBoost:false did not apply
      expect(searchLimits(LONG)).toEqual([10]);               // polarityOverfetch:false did not apply
    } finally {
      await client.close();
    }
  });
});
