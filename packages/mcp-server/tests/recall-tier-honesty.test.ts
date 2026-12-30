// Recall degradation honesty — collections_searched must name only what genuinely ran,
// and a tier/component that degraded must be VISIBLE to the caller rather than inferred
// from an empty result set.
//
// Two layers are covered here, because the audit trail is the STATED PURPOSE of this change
// and a response-only assertion leaves it free to be deleted:
//   1. the recall RESPONSE's `degraded[]` (what the caller sees), and
//   2. the audit-log upsert's `details.degraded` (what an auditor reads back later).
//
// Hermetic: no live Qdrant, Ollama, reranker or Postgres. Qdrant/Ollama/reranker are driven
// through a global fetch stub (every call in the recall path goes through global fetch);
// the COLD tier is driven through postgres-cold's `setPoolForTests` seam, exactly as
// tests/memory-migration/stage-11/req-s5-003.search-cold-postgres.test.ts does.
//
// Each case loads a FRESH module registry (vi.resetModules) because the things under test
// are read at module load (RERANK_ENABLED/RERANK_WEIGHT) or are module-scoped process state
// (the cold pool, the collection-size cache, the once-per-process unconfigured warning,
// the session recall history that warms coactivation).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import {
  DEGRADATION_DETAILS,
  DETAIL_MAX_CHARS,
  classifyFailure,
  sanitizeDetail,
  rawErrorMessage,
} from '../src/degradation-detail.js';

const PG_ENV_KEYS = [
  'CLAUDE_MEMORY_PG_USER',
  'CLAUDE_MEMORY_PG_DB',
  'CLAUDE_MEMORY_PG_PASSWORD',
  'CLAUDE_MEMORY_PG_HOST',
  'CLAUDE_MEMORY_PG_PORT',
] as const;

const QDRANT_URL = 'http://127.0.0.1:59999';   // never dialed — the stub intercepts
const RERANK_URL = 'http://127.0.0.1:59998';
const OLLAMA_URL = 'http://127.0.0.1:59997';

const COLLECTION_HOT = 'memories_hot';
const COLLECTION_WARM = 'memories_warm';
const COLLECTION_LONG_TERM = 'claude_memories';
const COLLECTION_SHORT_TERM = 'short_term_memory';
const COLLECTION_LINKS = 'memory_links';

const DETAIL_SET: ReadonlySet<string> = new Set<string>(DEGRADATION_DETAILS);

const realFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};

type Hit = { id: string; score: number; payload: Record<string, unknown> };

const hit = (id: string, content: string, score = 0.8): Hit =>
  ({ id, score, payload: { content, project: 'global' } });

interface StubOptions {
  /** Per-collection search results, keyed by Qdrant collection name. */
  hits?: Record<string, Hit[]>;
  /** Collections whose /points/search must fail for EVERY call (simulates a tier outage). */
  failSearch?: string[];
  /** Collections whose /points/search must fail only for the first N calls. */
  failSearchOnce?: Record<string, number>;
  /** Collections whose /points/scroll must fail (drives link-store / graph outages). */
  failScroll?: string[];
  /** Per-collection points_count, driving the empty-collection skip guard. */
  counts?: Record<string, number>;
}

function installFetchStub(opts: StubOptions = {}): void {
  const hits = opts.hits ?? {};
  const failSearch = new Set(opts.failSearch ?? []);
  const failSearchOnce = new Map(Object.entries(opts.failSearchOnce ?? {}));
  const failScroll = new Set(opts.failScroll ?? []);
  const counts = opts.counts ?? {};

  const json = (body: unknown): Response =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input);

    if (url.startsWith(`${OLLAMA_URL}/api/embeddings`)) {
      return json({ embedding: new Array(768).fill(0.01) });
    }
    if (url.startsWith(`${RERANK_URL}/rerank`)) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const docs: string[] = Array.isArray(body.documents) ? body.documents : [];
      return json({ results: docs.map((_d, index) => ({ index, score: 0.9 })) });
    }

    const search = url.match(/\/collections\/([^/?]+)\/points\/search/);
    if (search) {
      const collection = search[1];
      const remaining = failSearchOnce.get(collection) ?? 0;
      if (remaining > 0) {
        failSearchOnce.set(collection, remaining - 1);
        return new Response('tier down', { status: 503 });
      }
      if (failSearch.has(collection)) return new Response('tier down', { status: 503 });
      return json({ result: hits[collection] ?? [] });
    }

    const scroll = url.match(/\/collections\/([^/?]+)\/points\/scroll/);
    if (scroll) {
      if (failScroll.has(scroll[1])) return new Response('link store down', { status: 503 });
      return json({ result: { points: [] } });
    }

    const count = url.match(/\/collections\/([^/?]+)$/);
    if (count) return json({ result: { points_count: counts[count[1]] ?? 25 } });

    // Retrieve-by-id, upserts (audit log), payload updates — all answered benignly so the
    // fire-and-forget tails of recall cannot influence the assertions.
    return json({ result: [] });
  }) as typeof fetch;
}

/** A pool that answers every query with zero rows: the COLD tier is present and healthy. */
function healthyPool(rows: Array<{ id: string; score: number; payload: Record<string, unknown> }>): Pool {
  const client = {
    query: async (sql: string) => (/FROM memory\.memories_cold/.test(sql) ? { rows, rowCount: rows.length } : { rows: [], rowCount: 0 }),
    release: () => { /* no-op */ },
  };
  return {
    connect: async () => client,
    on() { return this; },
    end: async () => { /* no-op */ },
  } as unknown as Pool;
}

/**
 * A pool whose connect always throws: the COLD tier is configured but unreachable.
 * `code` is what a real pg/libuv failure carries and is the ONLY signal the classifier is
 * allowed to read, so the fixture must carry it too or the test is not testing production.
 */
function poisonedPool(thrown: unknown): Pool {
  return {
    connect: async () => { throw thrown; },
    on() { return this; },
    end: async () => { /* no-op */ },
  } as unknown as Pool;
}

function codedError(message: string, code: string): Error {
  const e = new Error(message) as Error & { code: string };
  e.code = code;
  return e;
}

type Loaded = {
  index: typeof import('../src/index.js');
  pgCold: typeof import('../src/postgres-cold.js');
};

async function load(env: Record<string, string | undefined> = {}): Promise<Loaded> {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.resetModules();
  const pgCold = await import('../src/postgres-cold.js');
  const index = await import('../src/index.js');
  return { index, pgCold };
}

interface DegradedEntry { component: string; kind: string; status: string; detail: string }
interface RecallResponse {
  success: boolean;
  strategy: string;
  memories: unknown[];
  degraded?: DegradedEntry[];
}

async function recall(index: Loaded['index'], overrides: Record<string, unknown> = {}): Promise<RecallResponse> {
  const res: any = await index.handleMemoryRecall({
    query: 'elephants',
    limit: 5,
    include_short_term: true,
    include_all_projects: false,
    verify_top: false,
    ...overrides,
  } as any);
  expect(res.isError).toBeFalsy();
  return JSON.parse(res.content[0].text) as RecallResponse;
}

function componentsOf(r: RecallResponse): string[] {
  return (r.degraded ?? []).map((d) => d.component);
}

function entryFor(r: RecallResponse, component: string): DegradedEntry {
  const e = (r.degraded ?? []).find((d) => d.component === component);
  expect(e, `expected a degraded entry for "${component}", got ${JSON.stringify(r.degraded)}`).toBeDefined();
  return e!;
}

beforeEach(() => {
  for (const k of PG_ENV_KEYS) savedEnv[k] = process.env[k];
  savedEnv.RERANK_ENABLED = process.env.RERANK_ENABLED;
  savedEnv.RERANK_WEIGHT = process.env.RERANK_WEIGHT;
  savedEnv.RERANK_TIMEOUT_MS = process.env.RERANK_TIMEOUT_MS;
  savedEnv.QDRANT_URL = process.env.QDRANT_URL;
  savedEnv.RERANK_URL = process.env.RERANK_URL;
  savedEnv.OLLAMA_URL = process.env.OLLAMA_URL;
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.RERANK_URL = RERANK_URL;
  process.env.OLLAMA_URL = OLLAMA_URL;
  installFetchStub();
});

afterEach(async () => {
  const pgCold = await import('../src/postgres-cold.js');
  pgCold.setPoolForTests(null);
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// The sanitiser: the ONE thing standing between a driver's error text and a
// remote MCP client. Tested directly, with input that actually carries secrets —
// a fixture with nothing to redact passes on an identity function.
// ---------------------------------------------------------------------------

describe('degradation detail sanitiser — allowlist, not denylist', () => {
  it('collapses a DSN with embedded credentials to a classifier', () => {
    const out = sanitizeDetail('connect failed: postgres://claude:s3cr3t-pw@10.8.0.4:5438/memory');
    expect(out).toBe('upstream_error');
    expect(out).not.toMatch(/s3cr3t|claude|10\.8\.0\.4|postgres:\/\//);
  });

  it('collapses pg auth/schema disclosure text to a classifier', () => {
    for (const leak of [
      'password authentication failed for user "claude"',
      'database "claude_memory" does not exist',
      'relation "memory.memories_cold" does not exist',
      'no pg_hba.conf entry for host "10.8.0.5", user "claude", database "memory"',
      'Qdrant error: 503 - {"status":{"error":"no space left on device /qdrant/storage"}}',
    ]) {
      const out = sanitizeDetail(leak);
      expect(out).toBe('upstream_error');
      expect(DETAIL_SET.has(out)).toBe(true);
    }
  });

  it('bounds an over-long input', () => {
    const out = sanitizeDetail('x'.repeat(10_000));
    expect(out).toBe('upstream_error');
    expect(out.length).toBeLessThanOrEqual(DETAIL_MAX_CHARS);
  });

  it('strips control characters before matching (CISO-F6 log injection)', () => {
    // With the strip in place these normalise to a real classifier; without it they do not.
    expect(sanitizeDetail('connection\u0000_refused')).toBe('connection_refused');
    expect(sanitizeDetail('auth_failed\r\n[recall] tier unavailable: FORGED')).toBe('upstream_error');
    expect(sanitizeDetail('timeout\u007f')).toBe('timeout');
  });

  it('passes through every member of the closed set unchanged, and nothing else', () => {
    for (const d of DEGRADATION_DETAILS) expect(sanitizeDetail(d)).toBe(d);
    expect(sanitizeDetail('some_new_reason')).toBe('upstream_error');
    expect(sanitizeDetail(undefined)).toBe('upstream_error');
    expect(sanitizeDetail(42)).toBe('upstream_error');
  });
});

describe('degradation detail classifier — structured signals only', () => {
  it('maps libuv syscall codes', () => {
    expect(classifyFailure(codedError('connect ECONNREFUSED 127.0.0.1:5438', 'ECONNREFUSED'))).toBe('connection_refused');
    expect(classifyFailure(codedError('timeout expired', 'ETIMEDOUT'))).toBe('timeout');
    expect(classifyFailure(codedError('getaddrinfo ENOTFOUND db.internal', 'ENOTFOUND'))).toBe('host_unreachable');
    expect(classifyFailure(codedError('connect EHOSTUNREACH 10.8.0.5', 'EHOSTUNREACH'))).toBe('host_unreachable');
  });

  it('maps pg SQLSTATE class 28 to auth_failed and leaves other classes generic', () => {
    expect(classifyFailure(codedError('password authentication failed for user "claude"', '28P01'))).toBe('auth_failed');
    expect(classifyFailure(codedError('no pg_hba.conf entry for host "10.8.0.4"', '28000'))).toBe('auth_failed');
    // 3D000 = invalid_catalog_name. Generic on purpose: the DB NAME must not reach the caller.
    expect(classifyFailure(codedError('database "claude_memory" does not exist', '3D000'))).toBe('upstream_error');
  });

  it('maps abort/timeout error names and HTTP status', () => {
    const abort = new Error('The operation was aborted due to timeout');
    abort.name = 'TimeoutError';
    expect(classifyFailure(abort)).toBe('timeout');
    expect(classifyFailure(Object.assign(new Error('nope'), { status: 401 }))).toBe('auth_failed');
    expect(classifyFailure(Object.assign(new Error('nope'), { statusCode: 504 }))).toBe('timeout');
    expect(classifyFailure(Object.assign(new Error('nope'), { status: 503 }))).toBe('upstream_error');
  });

  it('NEVER derives a classifier from the message text', () => {
    // Same disclosive strings as above, but with no structured signal attached: the
    // classifier must refuse to guess rather than echo, and must not fall back to the message.
    const e = new Error('password authentication failed for user "claude"');
    expect(classifyFailure(e)).toBe('upstream_error');
    expect(classifyFailure(new Error('connect ECONNREFUSED 127.0.0.1:5438'))).toBe('upstream_error');
    expect(classifyFailure('postgres://u:p@h:5438/db')).toBe('upstream_error');
    expect(classifyFailure(null)).toBe('upstream_error');
    expect(classifyFailure(undefined)).toBe('upstream_error');
  });

  // Final-review round 2: a server that received the password can put it in its error
  // text, so stderr gets a code, never the driver's message.
  it('rawErrorMessage gives the operator a code, never the message text', () => {
    expect(rawErrorMessage(Object.assign(new Error('password authentication failed for user "claude"'), { code: '28P01' })))
      .toBe('SQLSTATE 28P01');
    expect(rawErrorMessage(new Error('password authentication failed for user "claude"'))).toBe('error');
    expect(rawErrorMessage('plain string throw')).toBe('error');
    expect(rawErrorMessage(undefined)).toBe('error');
  });
});

// ---------------------------------------------------------------------------
// postgres-cold: C-S11-F must hold against non-Error throws, and a blank query
// must not be reported as an answer.
// ---------------------------------------------------------------------------

describe('postgres-cold — C-S11-F holds for any thrown value', () => {
  it('a non-Error throw degrades the tier instead of escaping as a TypeError', async () => {
    const { pgCold } = await load();
    pgCold.setPoolForTests(poisonedPool('pg blew up as a bare string'));
    const outcome = await pgCold.searchColdPostgresOutcome('elephants', {});
    expect(outcome.status).toBe('unavailable');
    expect((outcome as any).reason).toBe('upstream_error');
  });

  it('a non-Error throw leaves the [] contract intact through the delegate', async () => {
    const { pgCold } = await load();
    pgCold.setPoolForTests(poisonedPool({ nope: true }));
    await expect(pgCold.searchColdPostgres('elephants', {})).resolves.toEqual([]);
  });

  it('searchColdPostgres returns [] even if the outcome function itself throws', async () => {
    const { pgCold } = await load();
    pgCold.setPoolForTests(healthyPool([]));
    // `options.limit` is read OUTSIDE the outcome function's try blocks, so this throws from a
    // place no inner catch covers — the delegate's own guard is what upholds C-S11-F here.
    const hostile = { get limit(): number { throw new Error('hostile options'); } } as any;
    await expect(pgCold.searchColdPostgres('elephants', hostile)).resolves.toEqual([]);
  });

  it('a blank/whitespace query is not_attempted — neither an answer nor a fault', async () => {
    const { pgCold } = await load();
    pgCold.setPoolForTests(healthyPool([{ id: 'x', score: 1, payload: {} }]));
    expect((await pgCold.searchColdPostgresOutcome('   ', {})).status).toBe('not_attempted');
    expect((await pgCold.searchColdPostgresOutcome('', {})).status).toBe('not_attempted');
    expect((await pgCold.searchColdPostgresOutcome('elephants', {})).status).toBe('ok');
  });

  it('CISO-F5: the unconfigured reason does not ship config variable names', async () => {
    const { pgCold } = await load(Object.fromEntries(PG_ENV_KEYS.map((k) => [k, undefined])));
    const outcome = await pgCold.searchColdPostgresOutcome('elephants', {});
    expect(outcome.status).toBe('unconfigured');
    expect((outcome as any).reason).toBe('not_configured');
    expect((outcome as any).reason).not.toMatch(/CLAUDE_MEMORY_PG/);
  });
});

// ---------------------------------------------------------------------------
// The recall audit trail + response.
// ---------------------------------------------------------------------------

describe('memory_recall — collections_searched states only what genuinely ran', () => {
  it('COLD present: cold is claimed as searched and nothing is reported degraded', async () => {
    const { index, pgCold } = await load();
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([
      { id: '00000000-0000-0000-0000-0000000000c1', score: 0.7, payload: { content: 'cold elephants', project: 'global' } },
    ]));
    const audit = spyAudit();

    const r = await recall(index);

    expect(audit.collections()).toContain('cold');
    expect(r.memories.length).toBeGreaterThan(0);
    expect(r).not.toHaveProperty('degraded');
    expect(audit.degraded()).toBe('');
  });

  it('COLD rows left out because the notes of the deletes cannot be read: cold is NOT claimed', async () => {
    const { index, pgCold } = await load();
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([
      { id: '00000000-0000-0000-0000-0000000000c1', score: 0.7, payload: { content: 'cold elephants', project: 'global' } },
    ]));
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
      (/\/collections\/audit_log\/points$/.test(String(input)) && init?.method === 'POST' ? new Response('down', { status: 503 }) : inner(input, init))) as typeof fetch;
    const audit = spyAudit();

    const r = await recall(index);

    expect(entryFor(r, 'cold').status).toBe('unavailable');
    expect(audit.collections()).toContain('long_term');
    expect(audit.collections()).not.toContain('cold');
  });

  it('COLD unconfigured: cold is NOT claimed, and degraded names it as unconfigured', async () => {
    const { index } = await load(Object.fromEntries(PG_ENV_KEYS.map((k) => [k, undefined])));
    index._setRerankGateForTests('ready');
    const audit = spyAudit();

    const r = await recall(index);

    expect(audit.collections()).not.toContain('cold');
    expect(audit.collections()).toContain('long_term');
    const entry = entryFor(r, 'cold');
    expect(entry.kind).toBe('tier');
    expect(entry.status).toBe('unconfigured');
    expect(entry.detail).toBe('not_configured');
    // The audit trail must record what did NOT answer, not only what did.
    expect(audit.degraded()).toBe('cold:unconfigured');
  });

  it('COLD unreachable (poisoned pool): cold is NOT claimed, degraded names it unavailable', async () => {
    const { index, pgCold } = await load();
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(poisonedPool(codedError('connect ECONNREFUSED 127.0.0.1:5438', 'ECONNREFUSED')));
    const audit = spyAudit();

    const r = await recall(index);

    expect(audit.collections()).not.toContain('cold');
    const entry = entryFor(r, 'cold');
    expect(entry.status).toBe('unavailable');
    expect(entry.detail).toBe('connection_refused');
    // C-S11-B: the detail is a classifier, so it can carry neither credentials nor topology.
    expect(entry.detail).not.toMatch(/password|127\.0\.0\.1|5438|:\/\//);
    expect(audit.degraded()).toBe('cold:unavailable');
  });

  it('COLD auth rejection reports auth_failed and never the username', async () => {
    const { index, pgCold } = await load();
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(poisonedPool(codedError('password authentication failed for user "claude"', '28P01')));

    const r = await recall(index);

    const entry = entryFor(r, 'cold');
    expect(entry.detail).toBe('auth_failed');
    expect(entry.detail).not.toMatch(/claude|password/);
  });

  it('WARM rejects: warm is NOT claimed, degraded names it unavailable', async () => {
    const { index, pgCold } = await load();
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ failSearch: [COLLECTION_WARM] });
    const audit = spyAudit();

    const r = await recall(index);

    expect(audit.collections()).not.toContain('warm');
    expect(audit.collections()).toContain('cold');
    expect(audit.collections()).toContain('long_term');
    const entry = entryFor(r, 'warm');
    expect(entry.kind).toBe('tier');
    expect(entry.status).toBe('unavailable');
    expect(entry.detail).toBe('upstream_error');   // Qdrant 503 carries no structured code
    expect(audit.degraded()).toBe('warm:unavailable');
  });

  it('HOT rejects: hot is NOT claimed, degraded names it unavailable', async () => {
    const { index, pgCold } = await load();
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ failSearch: [COLLECTION_HOT] });
    const audit = spyAudit();

    const r = await recall(index);

    expect(audit.collections()).not.toContain('hot');
    expect(audit.collections()).toContain('warm');
    const entry = entryFor(r, 'hot');
    expect(entry.kind).toBe('tier');
    expect(entry.status).toBe('unavailable');
    expect(audit.degraded()).toBe('hot:unavailable');
  });

  it('HOT skipped by the empty-collection guard: neither claimed NOR degraded', async () => {
    const { index, pgCold } = await load();
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ counts: { [COLLECTION_HOT]: 0 } });
    const audit = spyAudit();

    const r = await recall(index);

    expect(audit.collections()).not.toContain('hot');
    expect(componentsOf(r)).not.toContain('hot');
    expect(audit.degraded()).toBe('');
  });

  it('SHORT_TERM skipped by include_short_term=false: neither claimed NOR degraded', async () => {
    const { index, pgCold } = await load();
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    const audit = spyAudit();

    const r = await recall(index, { include_short_term: false });

    expect(audit.collections()).not.toContain('short_term');
    expect(audit.collections()).toEqual(['hot', 'warm', 'cold', 'long_term']);
    expect(componentsOf(r)).not.toContain('short_term');
  });

  it('SHORT_TERM skipped by the empty-collection guard: neither claimed NOR degraded', async () => {
    const { index, pgCold } = await load();
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ counts: { [COLLECTION_SHORT_TERM]: 0 } });
    const audit = spyAudit();

    const r = await recall(index);

    expect(audit.collections()).not.toContain('short_term');
    expect(componentsOf(r)).not.toContain('short_term');
  });

  it('a whitespace-only query does not let COLD claim it was searched', async () => {
    const { index, pgCold } = await load();
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    const audit = spyAudit();

    const r = await recall(index, { query: '   ' });

    // The tier was not attempted: it must be neither claimed as searched nor called degraded.
    expect(audit.collections()).not.toContain('cold');
    expect(audit.collections()).toContain('long_term');
    expect(componentsOf(r)).not.toContain('cold');
    expect(audit.degraded()).toBe('');
  });
});

describe('memory_recall — reranker degradation is reported only when genuine', () => {
  it('gate tripped (reranker unreachable) is reported as a fault', async () => {
    const { index, pgCold } = await load({ RERANK_ENABLED: 'true' });
    index._setRerankGateForTests('tripped');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ hits: { [COLLECTION_LONG_TERM]: [hit('00000000-0000-0000-0000-0000000000a1', 'elephants live long')] } });
    const audit = spyAudit();

    const r = await recall(index);

    const entry = entryFor(r, 'rerank');
    expect(entry.kind).toBe('ranking');
    expect(entry.status).toBe('unavailable');
    expect(entry.detail).toBe('gate_tripped');
    expect(audit.degraded()).toBe('rerank:unavailable');
  });

  it('gate UNKNOWN (startup probe unresolved) is reported as unconfigured, not a fault', async () => {
    // PINNED DELIBERATELY (CISO-F8 / ADV-2). Health-not-yet-known is not a fault: every recall
    // in the startup window, and the whole model-loading window, would otherwise be branded
    // unavailable on a perfectly healthy host. It stays IN degraded because the reranker
    // genuinely did not apply. If this classification is ever changed, change it HERE, on
    // purpose — it must never flip silently.
    const { index, pgCold } = await load({ RERANK_ENABLED: 'true' });
    index._setRerankGateForTests('unknown');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ hits: { [COLLECTION_LONG_TERM]: [hit('00000000-0000-0000-0000-0000000000a1', 'elephants live long')] } });
    const audit = spyAudit();

    const r = await recall(index);

    const entry = entryFor(r, 'rerank');
    expect(entry.kind).toBe('ranking');
    expect(entry.status).toBe('unconfigured');
    expect(entry.detail).toBe('gate_unknown');
    expect(audit.degraded()).toBe('rerank:unconfigured');
  });

  // The full exclusion set: every applyRerank skip reason that is configuration or a benign
  // query-shape no-op. A false alarm is its own dishonesty, so each of these is pinned.
  it('deliberately disabled is NOT reported', async () => {
    const { index, pgCold } = await load({ RERANK_ENABLED: 'false' });
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ hits: { [COLLECTION_LONG_TERM]: [hit('00000000-0000-0000-0000-0000000000a1', 'elephants live long')] } });

    const r = await recall(index);

    expect(componentsOf(r)).not.toContain('rerank');
    expect(r).not.toHaveProperty('degraded');
  });

  it('weight_zero (blend is a configured no-op) is NOT reported', async () => {
    const { index, pgCold } = await load({ RERANK_ENABLED: 'true', RERANK_WEIGHT: '0' });
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ hits: { [COLLECTION_LONG_TERM]: [hit('00000000-0000-0000-0000-0000000000a1', 'elephants live long')] } });

    const r = await recall(index);

    expect(componentsOf(r)).not.toContain('rerank');
    expect(r).not.toHaveProperty('degraded');
  });

  it('no_candidates (nothing matched anywhere) is NOT reported', async () => {
    const { index, pgCold } = await load({ RERANK_ENABLED: 'true' });
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ hits: {} });   // every collection answers with zero hits

    const r = await recall(index);

    expect(r.memories).toEqual([]);
    expect(componentsOf(r)).not.toContain('rerank');
    expect(r).not.toHaveProperty('degraded');
  });

  it('no_content (candidates carry empty content) is NOT reported', async () => {
    const { index, pgCold } = await load({ RERANK_ENABLED: 'true' });
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ hits: { [COLLECTION_LONG_TERM]: [hit('00000000-0000-0000-0000-0000000000a1', '   ')] } });

    const r = await recall(index);

    expect(componentsOf(r)).not.toContain('rerank');
    expect(r).not.toHaveProperty('degraded');
  });

  it('limit_exceeds_cap (query shape exceeds the service cap) is NOT reported', async () => {
    const { index, pgCold } = await load({ RERANK_ENABLED: 'true' });
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ hits: { [COLLECTION_LONG_TERM]: [hit('00000000-0000-0000-0000-0000000000a1', 'elephants live long')] } });

    const r = await recall(index, { limit: index.RERANK_MAX_DOCS + 1 });

    expect(componentsOf(r)).not.toContain('rerank');
    expect(r).not.toHaveProperty('degraded');
  });
});

// The reranker can also be UP, answering, and simply unable to score the whole candidate
// pool inside RERANK_TIMEOUT_MS at this host's measured throughput. The ranking the caller
// received is then partly (or wholly) first-stage — a real quality loss that is invisible
// in the result set, which is exactly the class of silence `degraded[]` exists to break.
describe('memory_recall — a reranker that could not afford the whole pool is reported', () => {
  const FIVE_HITS = Array.from({ length: 5 }, (_, i) =>
    hit(`00000000-0000-0000-0000-00000000000${i}`, `elephants fact number ${i} — they live a very long time`, 0.9 - i * 0.01));

  /** Counts requests that reached the reranker, to prove a request was (or was not) sent. */
  function spyRerankCalls(): () => number {
    let n = 0;
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input);
      if (url.includes('/rerank')) n += 1;
      return inner(input as any, init);
    }) as typeof fetch;
    return () => n;
  }

  /** As above, but holds the rerank open long enough for a second recall to arrive. */
  function slowRerank(ms: number): () => number {
    let n = 0;
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input);
      if (url.includes('/rerank')) {
        n += 1;
        await new Promise((r) => setTimeout(r, ms));
      }
      return inner(input as any, init);
    }) as typeof fetch;
    return () => n;
  }

  /** A reranker that answers 200 with a `results` array that scores no document at all. */
  function emptyRerankBody(): void {
    const inner = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input);
      if (url.includes('/rerank')) {
        return new Response(JSON.stringify({ results: [] }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }
      return inner(input as any, init);
    }) as typeof fetch;
  }

  it('partial reranking is REPORTED, with the results still returned', async () => {
    // (1000ms × 0.8 − 150ms fixed) ÷ the conservative 250 ms/doc default marginal cost
    // ⇒ 2 of the 5 candidates fit.
    const { index, pgCold } = await load({ RERANK_ENABLED: 'true', RERANK_TIMEOUT_MS: '1000' });
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ hits: { [COLLECTION_LONG_TERM]: FIVE_HITS } });
    const rerankCalls = spyRerankCalls();
    const audit = spyAudit();

    const r = await recall(index);

    const entry = entryFor(r, 'rerank');
    expect(entry.kind).toBe('ranking');
    expect(entry.detail).toBe('partial_budget');
    expect(DETAIL_SET.has(entry.detail)).toBe(true);
    expect(audit.degraded()).toBe('rerank:unconfigured');
    expect(rerankCalls()).toBe(1);                 // it DID rerank — partially
    expect(r.memories.length).toBeGreaterThan(0);  // and fail-open still returned results
  });

  it('partial reranking is `unconfigured`, not `unavailable` — nothing failed', async () => {
    // PINNED DELIBERATELY. The service answered correctly and on time for what it was asked;
    // the mismatch is between this host's throughput and the configured RERANK_TIMEOUT_MS.
    // On a CPU host that is the permanent steady state, and branding every recall
    // "unavailable" would cry wolf until the fault signal meant nothing. If this
    // classification is ever changed, change it HERE, on purpose.
    const { index, pgCold } = await load({ RERANK_ENABLED: 'true', RERANK_TIMEOUT_MS: '1000' });
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ hits: { [COLLECTION_LONG_TERM]: FIVE_HITS } });

    const r = await recall(index);

    expect(entryFor(r, 'rerank').status).toBe('unconfigured');
  });

  it('a budget too small for even ONE document sends NOTHING and says so', async () => {
    // An abandoned request is not cancelled server-side — it keeps burning CPU and returns
    // nothing. So the only correct action is not to send it, and to report that.
    const { index, pgCold } = await load({ RERANK_ENABLED: 'true', RERANK_TIMEOUT_MS: '1' });
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ hits: { [COLLECTION_LONG_TERM]: FIVE_HITS } });
    const rerankCalls = spyRerankCalls();
    const audit = spyAudit();

    const r = await recall(index);

    const entry = entryFor(r, 'rerank');
    expect(entry.kind).toBe('ranking');
    expect(entry.status).toBe('unconfigured');
    expect(entry.detail).toBe('budget_exhausted');
    expect(DETAIL_SET.has(entry.detail)).toBe(true);
    expect(audit.degraded()).toBe('rerank:unconfigured');
    expect(rerankCalls()).toBe(0);
    expect(r.memories.length).toBeGreaterThan(0);
  });

  it('a budget that funds the whole pool reports NOTHING', async () => {
    const { index, pgCold } = await load({ RERANK_ENABLED: 'true', RERANK_TIMEOUT_MS: '60000' });
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ hits: { [COLLECTION_LONG_TERM]: FIVE_HITS } });

    const r = await recall(index);

    expect(componentsOf(r)).not.toContain('rerank');
    expect(r).not.toHaveProperty('degraded');
  });

  // Concurrency reintroduced the exact defect the budget sizing removed: measured on this
  // host, two concurrent recalls each CORRECTLY sized to 9 documents both missed the
  // 1500 ms budget and both stranded a job on the CPU. The MCP server handles concurrent
  // tools/call requests, so this is the normal case rather than an edge case.
  it('a recall arriving while another is reranking is answered from first-stage order, and SAYS so', async () => {
    const { index, pgCold } = await load({ RERANK_ENABLED: 'true', RERANK_TIMEOUT_MS: '60000' });
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ hits: { [COLLECTION_LONG_TERM]: FIVE_HITS } });
    const rerankCalls = slowRerank(200);

    const both = await Promise.all([recall(index), recall(index)]);

    // Exactly ONE request reached the scorer. The other recall did not queue behind it and
    // did not send a second batch — it skipped, which is strictly better than two batches
    // that both miss the budget and both orphan.
    expect(rerankCalls()).toBe(1);
    const skipped = both.filter((r) => (r.degraded ?? []).some((d) => d.detail === 'scorer_busy'));
    expect(skipped).toHaveLength(1);
    const entry = entryFor(skipped[0], 'rerank');
    expect(entry.kind).toBe('ranking');
    // Nothing FAILED: the service is healthy and skipping is the designed response to
    // concurrency on a single-threaded CPU scorer. Branding it `unavailable` would cry wolf.
    expect(entry.status).toBe('unconfigured');
    expect(DETAIL_SET.has(entry.detail)).toBe(true);
    // Fail-open above all: the skipped recall still returned its results, in first-stage order.
    expect(skipped[0].memories.length).toBeGreaterThan(0);
    expect(both.every((r) => r.memories.length > 0)).toBe(true);
  });

  // HTTP 200 carrying a body that scores nothing. The transport realigns rows BY INDEX and
  // leaves the rest null, so this returns an ARRAY — not the null that `scorer_unavailable`
  // classifies — and it used to be reported as `partial_budget`, i.e. blamed on this host's
  // capacity, while every candidate sank to the score floor.
  it('a scorer that answers 200 with nothing usable is reported as a FAILURE, not as capacity', async () => {
    const { index, pgCold } = await load({ RERANK_ENABLED: 'true', RERANK_TIMEOUT_MS: '60000' });
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ hits: { [COLLECTION_LONG_TERM]: FIVE_HITS } });
    emptyRerankBody();
    const audit = spyAudit();

    const r = await recall(index);

    const entry = entryFor(r, 'rerank');
    expect(entry.kind).toBe('ranking');
    expect(entry.detail).toBe('scorer_empty');
    expect(entry.status).toBe('unavailable');      // the service answered WRONGLY — that is a fault
    expect(DETAIL_SET.has(entry.detail)).toBe(true);
    expect(audit.degraded()).toBe('rerank:unavailable');
    expect(r.memories.length).toBeGreaterThan(0);  // fail-open: results still returned
  });
});

describe('memory_recall — coactivation fail-open is reported, per call', () => {
  it('a dead link store is REPORTED instead of silently flattening every boost to 1.0', async () => {
    const { index, pgCold } = await load();
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ hits: { [COLLECTION_LONG_TERM]: [hit('00000000-0000-0000-0000-0000000000a1', 'elephants live long')] } });

    // Recall #1 warms the session history, so recall #2 actually reaches the link store.
    const first = await recall(index);
    expect(first.memories.length).toBeGreaterThan(0);
    expect(componentsOf(first)).not.toContain('coactivation');   // cold session → zero link queries

    installFetchStub({
      hits: { [COLLECTION_LONG_TERM]: [hit('00000000-0000-0000-0000-0000000000a1', 'elephants live long')] },
      failScroll: [COLLECTION_LINKS],
    });
    const audit = spyAudit();
    const second = await recall(index);

    const entry = entryFor(second, 'coactivation');
    expect(entry.kind).toBe('ranking');
    expect(entry.status).toBe('unavailable');
    expect(entry.detail).toBe('upstream_error');
    expect(audit.degraded()).toBe('coactivation:unavailable');
    // Fail-open is preserved: the recall still answers.
    expect(second.memories.length).toBeGreaterThan(0);
  });

  it('a healthy link store reports no coactivation degradation', async () => {
    const { index, pgCold } = await load();
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ hits: { [COLLECTION_LONG_TERM]: [hit('00000000-0000-0000-0000-0000000000a1', 'elephants live long')] } });

    await recall(index);
    const second = await recall(index);

    expect(componentsOf(second)).not.toContain('coactivation');
    expect(second).not.toHaveProperty('degraded');
  });

  it('the failure signal belongs to the CALL, not the process (no cross-recall bleed)', async () => {
    const { index } = await load();
    const history = new Map([['n1', { lastRecalledAt: Date.now() }]]);
    const candidates = [{ id: 'c1', score: 0.9 }];

    const failingSink = vi.fn();
    const healthySink = vi.fn();

    // Two overlapping callers: one whose link fetch fails, one whose succeeds. With a
    // module-scoped counter the healthy caller reads the other's failure and reports it as
    // its own; with a per-call sink it cannot.
    const failing = index.computeCoactivationBoosts(candidates, 5, {
      recentHistory: new Map(history),
      linkFetcher: async () => { await new Promise((r) => setTimeout(r, 5)); throw new Error('links down'); },
      onFailure: failingSink,
    });
    const healthy = index.computeCoactivationBoosts(candidates, 5, {
      recentHistory: new Map(history),
      linkFetcher: async () => { await new Promise((r) => setTimeout(r, 15)); return []; },
      onFailure: healthySink,
    });
    await Promise.all([failing, healthy]);

    expect(failingSink).toHaveBeenCalledTimes(1);
    expect(failingSink).toHaveBeenCalledWith('upstream_error');
    expect(healthySink).not.toHaveBeenCalled();
  });

  it('the sink receives a classifier, never the driver message', async () => {
    const { index } = await load();
    const sink = vi.fn();
    await index.computeCoactivationBoosts([{ id: 'c1', score: 0.9 }], 5, {
      recentHistory: new Map([['n1', { lastRecalledAt: Date.now() }]]),
      linkFetcher: async () => { throw codedError('connect ECONNREFUSED 10.8.0.4:6334', 'ECONNREFUSED'); },
      onFailure: sink,
    });
    expect(sink).toHaveBeenCalledWith('connection_refused');
    expect(sink).not.toHaveBeenCalledWith(expect.stringContaining('10.8.0.4'));
  });
});

describe('memory_recall — a graph-first demotion is never silent', () => {
  it('a graph traversal failure is reported as routing degradation', async () => {
    const { index, pgCold } = await load();
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({
      hits: { [COLLECTION_LONG_TERM]: [hit('00000000-0000-0000-0000-0000000000a1', 'the auth decision')] },
      failScroll: [COLLECTION_LINKS],
    });
    const audit = spyAudit();

    const r = await recall(index, { query: "what's connected to the auth decision" });

    const entry = entryFor(r, 'graph_first');
    expect(entry.kind).toBe('routing');
    expect(entry.status).toBe('unavailable');
    expect(entry.detail).toBe('upstream_error');
    expect(audit.degraded()).toContain('graph_first:unavailable');
    // AC3: the fallback stays transparent to the RESULTS.
    expect(r.strategy).toBe('vector-first');
    expect(r.memories.length).toBeGreaterThan(0);
  });

  it('a FAILED anchor probe is reported, while routing still fails open to vector-first', async () => {
    const { index, pgCold } = await load();
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    // Only the FIRST long_term search (the anchor probe) fails; the vector-first path's own
    // long_term search succeeds, so this isolates the anchor probe exactly.
    installFetchStub({
      hits: { [COLLECTION_LONG_TERM]: [hit('00000000-0000-0000-0000-0000000000a1', 'the auth decision')] },
      failSearchOnce: { [COLLECTION_LONG_TERM]: 1 },
    });
    const audit = spyAudit();

    const r = await recall(index, { query: "what's connected to the auth decision" });

    const entry = entryFor(r, 'graph_first');
    expect(entry.kind).toBe('routing');
    expect(entry.status).toBe('unavailable');
    expect(entry.detail).toBe('upstream_error');
    expect(audit.degraded()).toContain('graph_first:unavailable');
    expect(r.strategy).toBe('vector-first');
    expect(r.memories.length).toBeGreaterThan(0);
  });

  it('an UNMATCHED anchor is not degradation — nothing cleared the floor is an answer', async () => {
    const { index, pgCold } = await load();
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ hits: { [COLLECTION_LONG_TERM]: [] } });

    const r = await recall(index, { query: "what's connected to the auth decision" });

    expect(componentsOf(r)).not.toContain('graph_first');
    expect(r.strategy).toBe('vector-first');
  });

  it('resolveAnchor: a throwing searcher notifies onFailure; an empty result does not', async () => {
    const { index } = await load();
    const onFailure = vi.fn();

    const thrown = await index.resolveAnchor([0.1], undefined, {
      searcher: async () => { throw codedError('connect ECONNREFUSED 127.0.0.1:6334', 'ECONNREFUSED'); },
      onFailure,
    });
    expect(thrown).toBeNull();                                   // routing behaviour unchanged
    expect(onFailure).toHaveBeenCalledWith('connection_refused');

    onFailure.mockClear();
    const unmatched = await index.resolveAnchor([0.1], undefined, { searcher: async () => [], onFailure });
    expect(unmatched).toBeNull();
    expect(onFailure).not.toHaveBeenCalled();
  });

  // The catch block does real work now (stringify + property reads), so it can itself
  // throw on a hostile error shape. That would convert a documented fail-OPEN path into a
  // fail-CLOSED one and break the hot-path guarantee (recall fails open). Unreachable through
  // searchPoints today; pinned so it stays unreachable.
  it('resolveAnchor stays fail-open even when the thrown value resists inspection', async () => {
    const { index } = await load();

    const hostile: Array<[string, unknown]> = [
      ['throwing toString', { toString() { throw new Error('nope'); } }],
      ['throwing message getter', Object.create(Error.prototype, {
        message: { get() { throw new Error('nope'); } },
      })],
      ['throwing code getter', { get code(): string { throw new Error('nope'); } }],
      ['null-prototype object', Object.assign(Object.create(null), { code: 'ECONNREFUSED' })],
    ];

    for (const [label, value] of hostile) {
      const onFailure = vi.fn();
      const result = await index.resolveAnchor([0.1], undefined, {
        searcher: async () => { throw value; },
        onFailure,
      });
      expect(result, label).toBeNull();                       // fail-open preserved
      expect(onFailure, label).toHaveBeenCalledTimes(1);       // and the failure is still REPORTED
      expect(DEGRADATION_DETAILS, label).toContain(onFailure.mock.calls[0][0]);
    }
  });

  it('classifyAndResolve threads the anchor failure out to its caller', async () => {
    const { index } = await load();
    const onAnchorFailure = vi.fn();

    const route = await index.classifyAndResolve("what's connected to X", [0.1], undefined, {
      resolver: async (_v, _f, opts) => { opts?.onFailure?.('timeout'); return null; },
      onAnchorFailure,
    });

    expect(route).toEqual({ strategy: 'vector-first' });         // AC3 fail-open unchanged
    expect(onAnchorFailure).toHaveBeenCalledWith('timeout');
  });
});

describe('memory_recall — the degraded[] consumer contract', () => {
  // kind/status/detail are what a consumer branches on. Asserting them for one component
  // only would let five of the six drift.
  const expected: Record<string, { kind: string; status: string }> = {
    hot: { kind: 'tier', status: 'unavailable' },
    warm: { kind: 'tier', status: 'unavailable' },
    cold: { kind: 'tier', status: 'unavailable' },
    rerank: { kind: 'ranking', status: 'unavailable' },
    coactivation: { kind: 'ranking', status: 'unavailable' },
    graph_first: { kind: 'routing', status: 'unavailable' },
  };

  it('every component reports its documented kind/status and a closed-set detail', async () => {
    const { index, pgCold } = await load({ RERANK_ENABLED: 'true' });
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({ hits: { [COLLECTION_LONG_TERM]: [hit('00000000-0000-0000-0000-0000000000a1', 'the auth decision')] } });
    await recall(index);                                          // warm the session history

    // Now break everything at once: HOT + WARM searches, the COLD pool, the link store
    // (coactivation AND graph traversal), and the reranker gate.
    index._setRerankGateForTests('tripped');
    pgCold.setPoolForTests(poisonedPool(codedError('connect ECONNREFUSED 127.0.0.1:5438', 'ECONNREFUSED')));
    installFetchStub({
      hits: { [COLLECTION_LONG_TERM]: [hit('00000000-0000-0000-0000-0000000000a1', 'the auth decision')] },
      failSearch: [COLLECTION_HOT, COLLECTION_WARM],
      failScroll: [COLLECTION_LINKS],
    });

    const r = await recall(index, { query: "what's connected to the auth decision" });

    expect(componentsOf(r).sort()).toEqual(
      ['coactivation', 'cold', 'graph_first', 'hot', 'rerank', 'warm'],
    );
    for (const [component, want] of Object.entries(expected)) {
      const entry = entryFor(r, component);
      expect(entry.kind, `${component}.kind`).toBe(want.kind);
      expect(entry.status, `${component}.status`).toBe(want.status);
      expect(DETAIL_SET.has(entry.detail), `${component}.detail "${entry.detail}" must be in the closed set`).toBe(true);
    }
    // Fail-open across the board: the recall still answers.
    expect(r.success).toBe(true);
  });
});

describe('memory_recall — a healthy recall is byte-identical in shape to before', () => {
  it('no degraded key at all when every component answered', async () => {
    const { index, pgCold } = await load();
    index._setRerankGateForTests('ready');
    pgCold.setPoolForTests(healthyPool([]));
    installFetchStub({
      hits: {
        [COLLECTION_HOT]: [],
        [COLLECTION_WARM]: [],
        [COLLECTION_LONG_TERM]: [hit('00000000-0000-0000-0000-0000000000a1', 'elephants live long')],
        [COLLECTION_SHORT_TERM]: [],
      },
    });
    const audit = spyAudit();

    const r = await recall(index);

    expect(r.success).toBe(true);
    expect(r).not.toHaveProperty('degraded');
    expect(audit.collections()).toEqual(['hot', 'warm', 'cold', 'long_term', 'short_term']);
    expect(audit.degraded()).toBe('');
  });
});

/**
 * collections_searched and the degraded roll-up are only observable through the audit trail,
 * which is written as a Qdrant audit_log upsert. Capture it off the wire rather than
 * re-implementing the handler's bookkeeping — this asserts exactly what an auditor would
 * later read back.
 */
function spyAudit(): { collections: () => string[]; degraded: () => string } {
  const captured: string[] = [];
  let degradedField: string | null = null;
  const inner = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input);
    if (/\/collections\/audit_log\/points/.test(url) && init?.body) {
      try {
        const body = JSON.parse(String(init.body));
        for (const p of body.points ?? []) {
          const details = p?.payload?.details;
          if (p?.payload?.action === 'recall' && typeof details?.collections_searched === 'string') {
            captured.length = 0;
            for (const c of details.collections_searched.split(',').filter(Boolean)) captured.push(c);
            degradedField = typeof details.degraded === 'string' ? details.degraded : null;
          }
        }
      } catch { /* not an upsert body we care about */ }
    }
    return inner(input as any, init);
  }) as typeof fetch;
  return {
    collections: () => captured,
    degraded: () => {
      // A null here means the audit record carried no `degraded` field at all — the audit
      // trail would then be silent about what failed, which is the defect under test.
      expect(degradedField, 'the recall audit record must carry a `degraded` field').not.toBeNull();
      return degradedField as string;
    },
  };
}
