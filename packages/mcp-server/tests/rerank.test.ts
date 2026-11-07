import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as R from '../src/index.ts';

// Symbols that exist on BOTH sides of this change — safe to destructure at module scope.
const {
  applyRerank,
  blendRerankScore,
  rerankDocuments,
  rerankFetchLimit,
  probeRerankHealth,
  _setRerankGateForTests,
  RERANK_SCORE_FLOOR,
  RERANK_MAX_DOCS,
  RERANK_MAX_CONTENT_CHARS,
} = R;

// ---------------------------------------------------------------------------------------
// Seams and constants introduced BY the budget-calibration change, reached through the
// namespace and called DEFENSIVELY (`?.`).
//
// This is deliberate methodology, not timidity. The previous revision of this file imported
// the new seams by name and called one of them from `beforeEach`; run against the pre-fix
// source, all 34 tests — including the 20 that predate the change entirely — failed with
// `_setRerankMsPerDocForTests is not a function`, and not a single failure named a
// behaviour. A test file that cannot tell "the fix was reverted" from "the fix is broken"
// proves nothing about either. Through the namespace, a missing export is `undefined`
// rather than a module-load error, so every assertion below fails on its own ASSERTION,
// naming the behaviour that regressed.
// ---------------------------------------------------------------------------------------
const M = R as unknown as Record<string, any>;

type CostModel = { fixedMs: number; marginalMs: number; measuredDocs: number };

const setCost = (m: Partial<CostModel>): void => { M._setRerankCostModelForTests?.(m); };
const getCost = (): Partial<CostModel> => M.getRerankCostModel?.() ?? {};
const inFlight = (): unknown => M._isRerankInFlightForTests?.();
const affordable = (budgetMs: number, model: unknown): unknown => M.rerankAffordableDocs?.(budgetMs, model);
const calibrate = (opts: unknown): Promise<any> => M.calibrateRerankThroughput?.(opts);
const observe = (docs: number, elapsedMs: number): void => { M.observeRerankCost?.(docs, elapsedMs); };
const parseTimeout = (raw: string | undefined): unknown => M.parseRerankTimeoutMs?.(raw);

/** A cost model with no fixed overhead and no extrapolation ceiling in the way. */
const flat = (marginalMs: number, measuredDocs = RERANK_MAX_DOCS): CostModel =>
  ({ fixedMs: 0, marginalMs, measuredDocs });

const cand = (id: string, content: string, over: Record<string, any> = {}) => ({
  id,
  score: 0.8,
  combined_score: 0.8,
  temporal_score: 1,
  decay_score: 1,
  exact_token_boost: 1,
  coactivation_boost: 1,
  payload: { content, project: 'proj-a' },
  ...over,
});

const ready = { gate: 'ready' as const, enabled: true };

/** n candidates, strictly descending first-stage score, distinct content. */
const poolOf = (n: number) => Array.from({ length: n }, (_, i) =>
  cand(`d${i}`, `doc-${i}`, { score: 1 - i * 0.01, combined_score: 1 - i * 0.01 }));

const byIdOf = (out: { results: any[] }) => Object.fromEntries(out.results.map((r: any) => [r.id, r]));

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  _setRerankGateForTests('ready');
  // The cost model and the in-flight guard are module state: restore the documented
  // default so one test's measurement cannot silently size another test's batch.
  setCost({});
  // budget_exhausted schedules a REAL re-calibration against the live service by default;
  // block it here so no unit test reaches the network or holds the in-flight slot. T15
  // re-enables it with a stubbed `recalibrate`.
  M._resetRerankRecalibrationForTests?.(true);
});

// ---------------------------------------------------------------- T1 happy path
describe('T1 reranker up — happy path', () => {
  it('reorders by cross-encoder score and blends the modifiers', async () => {
    const scorer = vi.fn(async () => [1.6e-5, 0.999]);
    const out = await applyRerank('q', [cand('c1', 'banana'), cand('c2', 'vpn mesh ip')],
      { ...ready, scorer, weight: 1 });

    expect(out.reranked).toBe(true);
    expect(out.candidateCount).toBe(2);
    expect(scorer).toHaveBeenCalledWith('q', ['banana', 'vpn mesh ip']);

    const byId = byIdOf(out);
    expect(byId.c2.combined_score).toBeCloseTo(0.999, 6);   // γ=1 ⇒ base is exactly rr
    expect(byId.c1.combined_score).toBeCloseTo(1.6e-5, 9);
    expect(byId.c2.combined_score).toBeGreaterThan(byId.c1.combined_score);
    expect(byId.c2.rerank_score).toBeCloseTo(0.999, 6);     // explainability surfaced
  });

  it('modifiers survive the rerank — decay still bites at equal relevance', async () => {
    const scorer = async () => [0.999, 0.999];
    const out = await applyRerank('q',
      [cand('old', 'x', { decay_score: 0.001 }), cand('new', 'x')],
      { ...ready, scorer, weight: 1 });
    const byId = byIdOf(out);
    expect(byId.old.combined_score).toBeCloseTo(0.999 * 0.001, 9);
    expect(byId.new.combined_score).toBeGreaterThan(byId.old.combined_score);
  });

  it('weight=0 is an exact pre-E5 revert and issues NO network call', async () => {
    const scorer = vi.fn(async () => [0.999]);
    const out = await applyRerank('q', [cand('c1', 'x')], { ...ready, scorer, weight: 0 });
    expect(scorer).not.toHaveBeenCalled();
    expect(out.reranked).toBe(false);
    expect(out.reason).toBe('weight_zero');
    expect(out.results[0].combined_score).toBe(0.8);
  });

  it('blendRerankScore is pure and matches the specified formula', () => {
    expect(blendRerankScore(0.999, 0.8, 1, 1)).toBeCloseTo(0.999, 9);
    expect(blendRerankScore(0.999, 0.8, 1, 0)).toBeCloseTo(0.8, 9);        // exact revert
    expect(blendRerankScore(0.25, 0.64, 1, 0.5)).toBeCloseTo(0.4, 9);      // √0.25·√0.64
    expect(blendRerankScore(-5, 0.8, 1, 1)).toBeCloseTo(RERANK_SCORE_FLOOR, 12);
    expect(blendRerankScore(7.09, 0.8, 1, 1)).toBeCloseTo(1, 12);          // logit-regression guard
    expect(blendRerankScore(NaN, 0.8, 1, 1)).toBeCloseTo(RERANK_SCORE_FLOOR, 12);
    expect(blendRerankScore(0.5, NaN, 1, 1)).toBeCloseTo(0.5, 9);
  });
});

// ------------------------------------------------------------- T2 reranker down
describe('T2 reranker down — fail-open', () => {
  it('scorer returns null ⇒ original scores preserved, no throw', async () => {
    const scorer = vi.fn(async () => null);
    const out = await applyRerank('q', [cand('c1', 'a'), cand('c2', 'b')], { ...ready, scorer, weight: 1 });
    expect(out.reranked).toBe(false);
    expect(out.reason).toBe('scorer_unavailable');
    expect(out.results.map((r: any) => r.combined_score)).toEqual([0.8, 0.8]);
    expect(out.results.map((r: any) => r.id)).toEqual(['c1', 'c2']);
  });

  it('scorer THROWS ⇒ still fail-open, never propagates', async () => {
    const scorer = async () => { throw new Error('ECONNREFUSED'); };
    const out = await applyRerank('q', [cand('c1', 'a')], { ...ready, scorer, weight: 1 });
    expect(out.reranked).toBe(false);
    expect(out.results[0].combined_score).toBe(0.8);
  });

  it('transport maps a non-2xx to null rather than throwing', async () => {
    const fetchImpl = (async () => new Response('down', { status: 503 })) as any;
    await expect(rerankDocuments('q', ['a'], { fetchImpl })).resolves.toBeNull();
  });

  it('transport maps malformed JSON body to null', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ nope: 1 }), { status: 200 })) as any;
    await expect(rerankDocuments('q', ['a'], { fetchImpl })).resolves.toBeNull();
  });

  it('gate not ready ⇒ skip with zero calls', async () => {
    const scorer = vi.fn(async () => [0.9]);
    const out = await applyRerank('q', [cand('c1', 'a')], { gate: 'unknown', enabled: true, scorer });
    expect(scorer).not.toHaveBeenCalled();
    expect(out.reason).toBe('gate_unknown');
    expect(out.results[0].combined_score).toBe(0.8);
  });

  it('health probe failure trips the gate rather than throwing', async () => {
    const fetchImpl = (async () => { throw new Error('ECONNREFUSED'); }) as any;
    await expect(probeRerankHealth({ fetchImpl })).resolves.toBe('tripped');
  });
});

// -------------------------------------------------------------------- T3 timeout
describe('T3 timeout — fail-open', () => {
  it('a request exceeding the timeout resolves null, not a rejection', async () => {
    const fetchImpl = ((_u: any, init: any) => new Promise((_res, rej) => {
      init.signal.addEventListener('abort', () => rej(new DOMException('aborted', 'TimeoutError')));
    })) as any;
    const t0 = Date.now();
    await expect(rerankDocuments('q', ['a'], { fetchImpl, timeoutMs: 50 })).resolves.toBeNull();
    expect(Date.now() - t0).toBeLessThan(2000);   // actually aborted, did not hang
  });

  it('a timed-out transport still yields untouched recall results', async () => {
    const scorer = async () => rerankDocuments('q', ['a'], {
      timeoutMs: 10,
      fetchImpl: ((_u: any, init: any) => new Promise((_r, rej) =>
        init.signal.addEventListener('abort', () => rej(new Error('TimeoutError'))))) as any,
    });
    const out = await applyRerank('q', [cand('c1', 'a')], { ...ready, scorer, weight: 1 });
    expect(out.reranked).toBe(false);
    expect(out.results[0].combined_score).toBe(0.8);
  });
});

// -------------------------------------------------------------- T4 empty inputs
describe('T4 empty candidate set and empty content', () => {
  it('zero candidates ⇒ NO service call (service 422s on an empty document list)', async () => {
    const scorer = vi.fn(async () => []);
    const out = await applyRerank('q', [], { ...ready, scorer, weight: 1 });
    expect(scorer).not.toHaveBeenCalled();
    expect(out.results).toEqual([]);
    expect(out.reranked).toBe(false);
    expect(out.reason).toBe('no_candidates');
  });

  it('transport itself refuses an empty document list', async () => {
    const fetchImpl = vi.fn();
    await expect(rerankDocuments('q', [], { fetchImpl: fetchImpl as any })).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('>200 documents is refused client-side (service 413s)', async () => {
    const fetchImpl = vi.fn();
    await expect(rerankDocuments('q', new Array(RERANK_MAX_DOCS + 1).fill('a'),
      { fetchImpl: fetchImpl as any })).resolves.toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('empty/whitespace content is excluded from the request and sunk to the floor', async () => {
    const scorer = vi.fn(async () => [0.9]);
    const out = await applyRerank('q',
      [cand('empty', ''), cand('blank', '   '), cand('real', 'vpn')],
      { ...ready, scorer, weight: 1 });
    expect(scorer).toHaveBeenCalledWith('q', ['vpn']);   // only the real doc is sent
    const byId = byIdOf(out);
    expect(byId.empty.combined_score).toBeCloseTo(RERANK_SCORE_FLOOR, 12);
    expect(byId.real.combined_score).toBeGreaterThan(byId.empty.combined_score);
  });

  it('missing payload does not throw', async () => {
    const scorer = async () => [0.9];
    const out = await applyRerank('q',
      [cand('c1', 'x', { payload: undefined }), cand('c2', 'real')], { ...ready, scorer });
    expect(out.results).toHaveLength(2);
  });
});

// ------------------------------------------------------- T5 project-scope safety
describe('T5 project-scope preservation', () => {
  it('introduces NO id absent from the input — cannot widen project scope', async () => {
    const input = [cand('a1', 'alpha'), cand('a2', 'beta'), cand('a3', 'gamma')];
    const scorer = async () => [0.1, 0.9, 0.5];
    const out = await applyRerank('q', input, { ...ready, scorer, weight: 1 });
    const inIds = new Set(input.map(r => r.id));
    expect(out.results.every((r: any) => inIds.has(r.id))).toBe(true);
    expect(out.results).toHaveLength(3);
    expect(out.results.every((r: any) => r.payload.project === 'proj-a')).toBe(true);
  });

  it('performs NO I/O beyond the injected scorer', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    try {
      const scorer = async () => [0.9, 0.1];
      await applyRerank('q', [cand('a1', 'x'), cand('a2', 'y')], { ...ready, scorer, weight: 1 });
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  it('the scorer receives ONLY content derived from the supplied candidates', async () => {
    const scorer = vi.fn(async () => [0.9, 0.1]);
    await applyRerank('q', [cand('a1', 'alpha'), cand('a2', 'beta')], { ...ready, scorer, weight: 1 });
    expect(scorer.mock.calls[0][1]).toEqual(['alpha', 'beta']);
  });
});

// ------------------------------------------------- T7 latency budget / batch sizing
//
// The defect these pin: RERANK_CANDIDATES=50 at 2000 chars measures 12.6s against a
// 1500ms budget on this CPU host, so every recall sent a request it then abandoned —
// and an abandoned request is NOT cancelled server-side (measured: 20.3s of residual
// slowdown afterwards). The batch must be sized to the budget BEFORE it is sent.
describe('T7 the batch is sized to the latency budget', () => {
  it('sends only the documents that fit the budget — the top N by first-stage score', async () => {
    const scorer = vi.fn(async (_q: string, docs: string[]) => docs.map(() => 0.5));
    // floor(1000ms * 0.8 / 100ms marginal) = 8 of the 20 candidates.
    const out = await applyRerank('q', poolOf(20).reverse(),   // reversed: sizing must follow SCORE, not input order
      { ...ready, scorer, weight: 1, budgetMs: 1000, costModel: flat(100) });

    expect(scorer).toHaveBeenCalledTimes(1);
    expect(scorer.mock.calls[0][1]).toEqual(
      ['doc-0', 'doc-1', 'doc-2', 'doc-3', 'doc-4', 'doc-5', 'doc-6', 'doc-7']);
    expect(out.reranked).toBe(true);
    expect(out.candidateCount).toBe(8);          // docs actually scored, not pool size
    expect(out.results).toHaveLength(20);        // nothing is dropped from the response
  });

  it('reads the CALIBRATED cost, so the same pool adapts to the host', async () => {
    const sizes: number[] = [];
    const scorer = async (_q: string, docs: string[]) => { sizes.push(docs.length); return docs.map(() => 0.5); };

    setCost(flat(300));                                     // slow host (CPU)
    await applyRerank('q', poolOf(20), { ...ready, scorer, weight: 1, budgetMs: 1500 });
    setCost(flat(10));                                      // fast host (e.g. GPU)
    await applyRerank('q', poolOf(20), { ...ready, scorer, weight: 1, budgetMs: 1500 });

    expect(sizes).toEqual([4, 20]);   // floor(1200/300)=4 ; floor(1200/10)=120 ⇒ whole pool
  });

  it('leaves a safety margin rather than planning to land exactly on the budget', () => {
    expect(M.RERANK_BUDGET_SAFETY).toBeLessThan(1);
    expect(affordable(1000, flat(100))).toBe(8);        // 10 would be the un-reserved answer
    expect(affordable(1500, flat(250))).toBe(4);
    expect(affordable(1500, flat(2000))).toBe(0);       // not even one fits
    expect(affordable(0, flat(250))).toBe(0);
    expect(affordable(-5, flat(250))).toBe(0);
    expect(affordable(10_000_000, flat(1))).toBe(RERANK_MAX_DOCS);   // service 413 cap still wins
    // Fixed request overhead comes OFF THE TOP, because it is paid once whether the request
    // carries one document or twenty. floor((1500·0.8 − 300)/250) = 3, not 4.
    expect(affordable(1500, { fixedMs: 300, marginalMs: 250, measuredDocs: 200 })).toBe(3);
    expect(affordable(1500, { fixedMs: 0, marginalMs: 250, measuredDocs: 200 })).toBe(4);
    // A partial document is not a document: rounding up is how a batch lands one forward
    // pass over the budget it was sized against.
    expect(affordable(1500, { fixedMs: 150, marginalMs: 250, measuredDocs: 200 })).toBe(4);   // 4.2 ⇒ 4
  });

  it('the UNCALIBRATED default would never have authorised the batch that caused this', () => {
    // 50 documents at 2000 chars is what shipped; against a 1500 ms budget the default
    // model must fund single digits, not fifty.
    const dflt = {
      fixedMs: M.RERANK_DEFAULT_FIXED_MS,
      marginalMs: M.RERANK_DEFAULT_MARGINAL_MS,
      measuredDocs: M.RERANK_CALIBRATION_DOCS_LARGE,
    };
    expect(affordable(1500, dflt)).toBe(4);
  });

  it('when not even ONE document fits, NO request is sent at all', async () => {
    const scorer = vi.fn(async () => [0.9]);
    const out = await applyRerank('q', poolOf(3), { ...ready, scorer, weight: 1, budgetMs: 1500, costModel: flat(2000) });

    expect(scorer).not.toHaveBeenCalled();       // an abandoned request keeps burning CPU: never send it
    expect(out.reranked).toBe(false);
    expect(out.reason).toBe('budget_exhausted');
    expect(out.results.map((r: any) => r.combined_score)).toEqual([1, 0.99, 0.98]);
  });

  it('a budget that funds EXACTLY ONE document sends exactly one — the boundary is not off by one', async () => {
    // floor((400 * 0.8) / 300) = 1. `affordable < 1` and `affordable <= 1` differ only here,
    // and the second silently discards the last usable document on every slow host.
    const scorer = vi.fn(async (_q: string, docs: string[]) => docs.map(() => 0.5));
    const out = await applyRerank('q', poolOf(5), { ...ready, scorer, weight: 1, budgetMs: 400, costModel: flat(300) });

    expect(scorer).toHaveBeenCalledTimes(1);
    expect(scorer.mock.calls[0][1]).toEqual(['doc-0']);
    expect(out.reranked).toBe(true);
    expect(out.candidateCount).toBe(1);
    expect(out.reason).toBe('partial_budget');
  });

  it('reports partial reranking, and stays silent when the whole pool fitted', async () => {
    const scorer = async (_q: string, docs: string[]) => docs.map(() => 0.5);
    const partial = await applyRerank('q', poolOf(20), { ...ready, scorer, weight: 1, budgetMs: 1000, costModel: flat(100) });
    expect(partial.reranked).toBe(true);
    expect(partial.reason).toBe('partial_budget');

    const whole = await applyRerank('q', poolOf(5), { ...ready, scorer, weight: 1, budgetMs: 1000, costModel: flat(100) });
    expect(whole.reranked).toBe(true);
    expect(whole.reason).toBeUndefined();        // a false alarm is its own dishonesty
  });

  it('still fails open when the scorer dies on a budget-limited batch', async () => {
    const scorer = async () => null;
    const out = await applyRerank('q', poolOf(20), { ...ready, scorer, weight: 1, budgetMs: 1000, costModel: flat(100) });
    expect(out.reranked).toBe(false);
    expect(out.reason).toBe('scorer_unavailable');
    expect(out.results.map((r: any) => r.id)).toEqual(poolOf(20).map(r => r.id));
    expect(out.results.every((r: any, i: number) => r.combined_score === 1 - i * 0.01)).toBe(true);
  });
});

// ------------------------------------------- T8 candidates the budget could not fund
//
// These are NOT the empty-content case. Sinking them to RERANK_SCORE_FLOOR would flatten
// every un-funded candidate onto one value — destroying the first-stage ordering among
// them and tying them with content-less memories.
describe('T8 un-sent candidates keep their first-stage ordering', () => {
  const run = async (scores: number[]) => {
    const scorer = async () => scores;
    const out = await applyRerank('q', poolOf(20), { ...ready, scorer, weight: 1, budgetMs: 1000, costModel: flat(100) });
    return { out, byId: byIdOf(out), sentIds: poolOf(8).map(r => r.id), unsentIds: poolOf(20).slice(8).map(r => r.id) };
  };

  it('are neither floored nor flattened — each keeps a distinct, correctly-ordered score', async () => {
    const { byId, unsentIds } = await run(new Array(8).fill(0.5));
    const scores = unsentIds.map(id => byId[id].combined_score);

    expect(new Set(scores).size).toBe(scores.length);                 // NOT collapsed onto one value
    expect(scores.every(s => s !== RERANK_SCORE_FLOOR)).toBe(true);   // NOT the empty-content sink
    for (let i = 1; i < scores.length; i++) expect(scores[i]).toBeLessThan(scores[i - 1]);
    // ONE shared positive multiplier ⇒ every ratio inside the block survives exactly.
    expect(scores[1] / scores[0]).toBeCloseTo(0.91 / 0.92, 9);
    expect(byId.d19.rerank_score).toBeNull();                         // explicitly "nobody scored this"
  });

  it('sit BELOW the reranked block even when the reranker scored a sent doc badly', async () => {
    // d7 is the last doc that fitted, and the cross-encoder says it is nearly irrelevant.
    const { byId, sentIds, unsentIds } = await run([0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 2e-5]);
    const worstSent = Math.min(...sentIds.map(id => byId[id].combined_score));
    const bestUnsent = Math.max(...unsentIds.map(id => byId[id].combined_score));

    expect(byId.d7.combined_score).toBeCloseTo(2e-5, 9);   // the reranker's verdict stands
    expect(bestUnsent).toBeLessThan(worstSent);            // an unscored candidate cannot displace it
  });

  it('outrank content-less memories, which DO stay at the floor', async () => {
    // Pool order by first-stage score: c0 .9 · empty .85 · c1 .8 · c2 .7 · blank .65 · c3 .6
    const scorer = vi.fn(async () => [0.9, 0.8]);
    const out = await applyRerank('q', [
      cand('c0', 'alpha', { score: 0.9, combined_score: 0.9 }),
      cand('empty', '', { score: 0.85, combined_score: 0.85 }),
      cand('c1', 'beta', { score: 0.8, combined_score: 0.8 }),
      cand('c2', 'gamma', { score: 0.7, combined_score: 0.7 }),
      cand('blank', '   ', { score: 0.65, combined_score: 0.65 }),
      cand('c3', 'delta', { score: 0.6, combined_score: 0.6 }),
    ], { ...ready, scorer, weight: 1, budgetMs: 1000, costModel: flat(400) });   // floor(800/400) = 2

    expect(scorer).toHaveBeenCalledWith('q', ['alpha', 'beta']);
    const byId = byIdOf(out);
    expect(byId.empty.combined_score).toBeCloseTo(RERANK_SCORE_FLOOR, 12);   // unchanged behaviour
    expect(byId.blank.combined_score).toBeCloseTo(RERANK_SCORE_FLOOR, 12);
    expect(byId.c2.combined_score).toBeGreaterThan(byId.empty.combined_score);
    expect(byId.c3.combined_score).toBeGreaterThan(byId.blank.combined_score);
    expect(byId.c2.combined_score).toBeGreaterThan(byId.c3.combined_score);
    expect(byId.c1.combined_score).toBeGreaterThan(byId.c2.combined_score);
  });
});

// --------------------------- T9 the un-sent band when there is nothing to anchor to
//
// `Math.max(0, lowestScored)` turned any non-positive reranked score into 0, so the shared
// multiplier became 0 and EVERY un-sent candidate tied at exactly 0 — destroying the
// first-stage ordering the block exists to preserve, and sinking un-sent real content
// BELOW content-less memories at ~1e-6. Both reviewers reproduced it by execution.
describe('T9 a degenerate reranked block does not flatten the un-sent block', () => {
  /** budgetMs 1000 + marginal 800 ⇒ exactly one document is funded. */
  const oneFunded = { weight: 1, budgetMs: 1000, costModel: flat(800) } as const;

  it('a decay_score of 0 on the only reranked candidate does not zero the rest', async () => {
    const out = await applyRerank('q', [
      cand('sent', 'alpha', { score: 0.9, combined_score: 0.9, decay_score: 0 }),
      cand('u1', 'beta', { score: 0.8, combined_score: 0.8 }),
      cand('u2', 'gamma', { score: 0.7, combined_score: 0.7 }),
      cand('u3', 'delta', { score: 0.6, combined_score: 0.6 }),
    ], { ...ready, ...oneFunded, scorer: async () => [0.95] });

    const byId = byIdOf(out);
    expect(byId.sent.combined_score).toBe(0);                 // the modifier's verdict stands
    const unsent = [byId.u1, byId.u2, byId.u3].map((r: any) => r.combined_score);
    expect(unsent.every((s: number) => Number.isFinite(s))).toBe(true);
    expect(new Set(unsent).size).toBe(3);                     // NOT tied at one value
    expect(unsent[0]).toBeGreaterThan(unsent[1]);
    expect(unsent[1]).toBeGreaterThan(unsent[2]);
    expect(unsent.every((s: number) => s > 0)).toBe(true);
    // No positive anchor exists, so the block is placed beneath the floor sinks instead.
    expect(unsent[0]).toBeLessThan(RERANK_SCORE_FLOOR);
  });

  it('a negative temporal_score is the same degenerate case, handled the same way', async () => {
    const out = await applyRerank('q', [
      cand('sent', 'alpha', { score: 0.9, combined_score: 0.9, temporal_score: -2 }),
      cand('u1', 'beta', { score: 0.8, combined_score: 0.8 }),
      cand('u2', 'gamma', { score: 0.7, combined_score: 0.7 }),
    ], { ...ready, ...oneFunded, scorer: async () => [0.95] });

    const byId = byIdOf(out);
    expect(byId.sent.combined_score).toBeLessThan(0);
    expect(byId.u1.combined_score).toBeGreaterThan(byId.u2.combined_score);
    expect(byId.u2.combined_score).toBeGreaterThan(0);
    expect(byId.u1.combined_score).toBeLessThan(RERANK_SCORE_FLOOR);
  });

  it('un-sent scores that are ALL zero produce an ordered band, never NaN or Infinity', async () => {
    // Pins the divide-by-zero guard: the `highestUnsent > 0` test must stay strict.
    const out = await applyRerank('q', [
      cand('sent', 'alpha', { score: 0.9, combined_score: 0.9 }),
      cand('u1', 'beta', { score: 0, combined_score: 0 }),
      cand('u2', 'gamma', { score: 0, combined_score: 0 }),
    ], { ...ready, ...oneFunded, scorer: async () => [0.95] });

    const byId = byIdOf(out);
    expect(Number.isFinite(byId.u1.combined_score)).toBe(true);
    expect(Number.isFinite(byId.u2.combined_score)).toBe(true);
    expect(byId.u1.combined_score).toBeGreaterThan(0);
    expect(byId.u1.combined_score).toBeGreaterThan(byId.u2.combined_score);
    expect(byId.u1.combined_score).toBeLessThan(RERANK_SCORE_FLOOR);
    expect(byId.sent.combined_score).toBeCloseTo(0.95, 9);    // the reranked block is untouched
  });

  it('a NEGATIVE un-sent score is clamped to zero, not carried below the whole scale', async () => {
    const out = await applyRerank('q', [
      cand('sent', 'alpha', { score: 0.9, combined_score: 0.9 }),
      cand('u1', 'beta', { score: 0.8, combined_score: 0.8 }),
      cand('neg', 'gamma', { score: 0.1, combined_score: -5 }),
    ], { ...ready, ...oneFunded, scorer: async () => [0.5] });

    const byId = byIdOf(out);
    expect(byId.neg.combined_score).toBe(0);
    expect(byId.u1.combined_score).toBeGreaterThan(0);
    expect(byId.u1.combined_score).toBeLessThan(0.5);         // still beneath the reranked block
  });

  it('an upstream combined_score of Infinity neither buys a slot nor flattens the block', async () => {
    // Since the budget sizer landed, the first-stage sort decides WHO GETS RERANKED, not
    // merely who is listed first — so a poisoned score is no longer only a display bug.
    const scorer = vi.fn(async (_q: string, docs: string[]) => docs.map(() => 0.5));
    const out = await applyRerank('q', [
      cand('sent', 'alpha', { score: 0.9, combined_score: 0.9 }),
      cand('u1', 'beta', { score: 0.8, combined_score: 0.8 }),
      cand('poison', 'gamma', { score: 1, combined_score: Infinity }),
      cand('u2', 'delta', { score: 0.7, combined_score: 0.7 }),
    ], { ...ready, ...oneFunded, scorer });

    expect(scorer.mock.calls[0][1]).toEqual(['alpha']);        // Infinity did NOT sort to the head
    const byId = byIdOf(out);
    expect(byId.u1.combined_score).toBeGreaterThan(byId.u2.combined_score);   // block not flattened
    expect(byId.u1.combined_score).toBeGreaterThan(0);
    expect(Number.isFinite(byId.poison.combined_score)).toBe(true);
  });
});

// ------------------------------------------------------ T10 concurrency: SERIALISE
//
// Measured on a CPU-only machine: two concurrent recalls, each CORRECTLY sized to 9 documents, both
// missed the 1500 ms budget and both stranded a job on the CPU — the exact defect the batch
// sizing exists to remove, reintroduced by concurrency. Calibration measures single-flight
// throughput; N concurrent requests on a CPU cross-encoder interleave rather than parallelise.
describe('T10 one rerank in flight per process', () => {
  it('a SECOND concurrent rerank is skipped — not queued, and above all not SENT', async () => {
    const d = deferred<Array<number | null>>();
    const first = vi.fn(() => d.promise);
    const second = vi.fn(async () => [0.9]);

    const p1 = applyRerank('q', [cand('a', 'alpha'), cand('b', 'beta')],
      { ...ready, scorer: first as any, weight: 1, budgetMs: 1500, costModel: flat(100) });
    const out2 = await applyRerank('q', [cand('c', 'gamma')],
      { ...ready, scorer: second as any, weight: 1, budgetMs: 1500, costModel: flat(100) });

    expect(second).not.toHaveBeenCalled();          // two concurrent batches would BOTH orphan
    expect(out2.reranked).toBe(false);
    expect(out2.reason).toBe('scorer_busy');
    expect(out2.results[0].combined_score).toBe(0.8);   // untouched, first-stage order

    d.resolve([0.9, 0.1]);
    const out1 = await p1;
    expect(out1.reranked).toBe(true);               // the one that DID fit still succeeds
  });

  it('does NOT wait: the skipped recall returns before the in-flight one does', async () => {
    // Queueing would make the reranker able to slow memory_recall, which the fail-open
    // rule forbids without exception. Skipping has to be free.
    const d = deferred<Array<number | null>>();
    let firstSettled = false;
    const p1 = applyRerank('q', [cand('a', 'alpha')],
      { ...ready, scorer: (() => d.promise) as any, weight: 1, budgetMs: 1500, costModel: flat(100) })
      .then(r => { firstSettled = true; return r; });

    const out2 = await applyRerank('q', [cand('c', 'gamma')],
      { ...ready, scorer: (async () => [0.9]) as any, weight: 1, budgetMs: 1500, costModel: flat(100) });

    expect(firstSettled).toBe(false);               // the blocker is still in flight
    expect(out2.reason).toBe('scorer_busy');
    d.resolve([0.9]);
    await p1;
  });

  it('with THREE concurrent recalls exactly one sends; the other two fall back cleanly', async () => {
    const d = deferred<Array<number | null>>();
    const sent: string[][] = [];
    const blocking = (_q: string, docs: string[]) => { sent.push(docs); return d.promise; };
    const other = vi.fn(async (_q: string, docs: string[]) => { sent.push(docs); return docs.map(() => 0.5); });

    const p1 = applyRerank('q', [cand('a', 'alpha')], { ...ready, scorer: blocking as any, weight: 1, budgetMs: 1500, costModel: flat(100) });
    const r2 = await applyRerank('q', [cand('b', 'beta')], { ...ready, scorer: other as any, weight: 1, budgetMs: 1500, costModel: flat(100) });
    const r3 = await applyRerank('q', [cand('c', 'gamma')], { ...ready, scorer: other as any, weight: 1, budgetMs: 1500, costModel: flat(100) });

    expect(other).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect([r2.reason, r3.reason]).toEqual(['scorer_busy', 'scorer_busy']);
    expect([r2.results[0].combined_score, r3.results[0].combined_score]).toEqual([0.8, 0.8]);

    d.resolve([0.9]);
    await p1;
  });

  it('the guard is released after SUCCESS', async () => {
    const ok = await applyRerank('q', [cand('a', 'alpha')], { ...ready, scorer: async () => [0.9], weight: 1 });
    expect(ok.reranked).toBe(true);
    expect(inFlight()).toBe(false);
  });

  it('the guard is released when the scorer THROWS — a stuck guard disables reranking process-wide', async () => {
    const boom = async () => { throw new Error('ECONNREFUSED'); };
    const bad = await applyRerank('q', [cand('a', 'alpha')], { ...ready, scorer: boom, weight: 1 });
    expect(bad.reranked).toBe(false);
    expect(inFlight()).toBe(false);

    // The observable consequence, which is the thing that actually matters: the NEXT recall
    // must still be able to rerank. A leaked guard produces no error and no log line — it
    // just silently returns first-stage ranking for the life of the process.
    const good = await applyRerank('q', [cand('a', 'alpha')], { ...ready, scorer: async () => [0.9], weight: 1 });
    expect(good.reranked).toBe(true);
    expect(good.reason).toBeUndefined();
  });

  it('the guard is released when the scorer REJECTS asynchronously', async () => {
    const rejectLater = () => new Promise<Array<number | null>>((_r, rej) =>
      setTimeout(() => rej(new Error('socket hang up')), 5));
    const bad = await applyRerank('q', [cand('a', 'alpha')], { ...ready, scorer: rejectLater as any, weight: 1 });
    expect(bad.reason).toBe('scorer_unavailable');
    expect(inFlight()).toBe(false);

    const good = await applyRerank('q', [cand('a', 'alpha')], { ...ready, scorer: async () => [0.9], weight: 1 });
    expect(good.reranked).toBe(true);
  });

  it('the guard is released when the scorer returns null', async () => {
    await applyRerank('q', [cand('a', 'alpha')], { ...ready, scorer: async () => null, weight: 1 });
    expect(inFlight()).toBe(false);
  });

  it('a skipped recall costs the breaker NOTHING — sustained concurrency must not flap it', async () => {
    // Two concurrent recalls used to produce two breaker FAILURES, so a third tripped it
    // and steady concurrency flapped the gate on its 60 s cooldown.
    await applyRerank('q', [cand('a', 'alpha')], { ...ready, scorer: async () => [0.9], weight: 1 });  // counter := 0
    const d = deferred<Array<number | null>>();
    const p1 = applyRerank('q', [cand('a', 'alpha')], { ...ready, scorer: (() => d.promise) as any, weight: 1 });
    for (let i = 0; i < 5; i++) {
      const skipped = await applyRerank('q', [cand('b', 'beta')], { ...ready, scorer: async () => [0.9], weight: 1 });
      expect(skipped.reason).toBe('scorer_busy');
    }
    d.resolve([0.9]);
    await p1;

    // Gate read from MODULE state, not from opts: five skips must not have tripped it.
    const after = await applyRerank('q', [cand('a', 'alpha')], { enabled: true, scorer: async () => [0.9], weight: 1 });
    expect(after.reason).toBeUndefined();
    expect(after.reranked).toBe(true);
  });
});

// ------------------------------------- T11 a 200 that ranks nothing is a FAILURE
describe('T11 an all-null score array is a scorer failure, not a budget problem', () => {
  it('is named `scorer_empty` and leaves every candidate untouched', async () => {
    const scorer = async (_q: string, docs: string[]) => docs.map(() => null);
    const out = await applyRerank('q', poolOf(20),
      { ...ready, scorer, weight: 1, budgetMs: 1000, costModel: flat(100) });

    expect(out.reranked).toBe(false);
    expect(out.reason).toBe('scorer_empty');            // NOT partial_budget: nothing about capacity
    // Nothing floored, nothing zeroed: the un-sent block must never be rescaled against a
    // reranked block that does not exist.
    expect(out.results.map((r: any) => r.combined_score)).toEqual(poolOf(20).map(r => r.combined_score));
  });

  it('counts toward the breaker — three in a row and the gate trips', async () => {
    const opts = { ...ready, weight: 1, budgetMs: 1000, costModel: flat(100) };
    await applyRerank('q', poolOf(3), { ...opts, scorer: async () => [0.9, 0.9, 0.9] });   // counter := 0
    const empty = async (_q: string, docs: string[]) => docs.map(() => null);
    for (let i = 0; i < 3; i++) await applyRerank('q', poolOf(3), { ...opts, scorer: empty });

    // Gate read from MODULE state — the breaker really moved, it was not just reported.
    const after = await applyRerank('q', poolOf(3), { enabled: true, weight: 1, scorer: async () => [0.9, 0.9, 0.9] });
    expect(after.reason).toBe('gate_tripped');
  });

  it('a PARTIALLY null array is still a real rerank — only ALL-null is a failure', async () => {
    const scorer = async () => [0.9, null, 0.4];
    const out = await applyRerank('q', poolOf(3), { ...ready, scorer: scorer as any, weight: 1, budgetMs: 1000, costModel: flat(100) });
    expect(out.reranked).toBe(true);
    expect(out.reason).toBeUndefined();
    const byId = byIdOf(out);
    expect(byId.d0.combined_score).toBeCloseTo(0.9, 9);
    expect(byId.d1.combined_score).toBeCloseTo(RERANK_SCORE_FLOOR, 12);   // omitted ⇒ sink
  });

  it('releases the in-flight guard', async () => {
    const scorer = async (_q: string, docs: string[]) => docs.map(() => null);
    await applyRerank('q', poolOf(3), { ...ready, scorer, weight: 1, budgetMs: 1000, costModel: flat(100) });
    expect(inFlight()).toBe(false);
  });
});

// ------------------------------------------------------------ T12 calibration probe
describe('T12 throughput is measured at two batch sizes, not assumed', () => {
  /** A stub whose cost really is fixedMs + marginalMs·n, so a fit can be checked. */
  const timedRerank = (fixedMs: number, marginalMs: number) => (async (_u: any, init: any) => {
    const docs = JSON.parse(String(init.body)).documents as string[];
    await new Promise(r => setTimeout(r, fixedMs + marginalMs * docs.length));
    return new Response(JSON.stringify({ results: docs.map((_d, index) => ({ index, score: 0.5 })) }), { status: 200 });
  }) as any;

  it('SEPARATES fixed request overhead from marginal per-document cost', async () => {
    // A host that is 400 ms of overhead + 25 ms/doc. Every way of collapsing that onto a
    // single ms/doc figure is wrong, and wrong by a different amount at every batch size:
    //   average at n=2  = 450/2 = 225 ms/doc  ⇒ prices a 20-doc batch at 4.5 s
    //   average at n=8  = 600/8 =  75 ms/doc  ⇒ prices a 20-doc batch at 1.5 s
    // The truth is 400 + 20·25 = 900 ms. Neither average is close, and they err in
    // opposite directions.
    // The fit must recover 400 and 25, not any average of them.
    const model = await calibrate({ fetchImpl: timedRerank(400, 25), url: 'http://stub' });

    expect(model?.marginalMs).toBeGreaterThan(15);
    expect(model?.marginalMs).toBeLessThan(40);
    expect(model?.fixedMs).toBeGreaterThan(330);
    expect(model?.fixedMs).toBeLessThan(470);
    expect(model?.measuredDocs).toBe(M.RERANK_CALIBRATION_DOCS_LARGE);
    expect(getCost().marginalMs).toBe(model?.marginalMs);
  });

  it('sends TWO probes of DIFFERENT sizes, both at full document length', async () => {
    const fetchImpl = vi.fn(timedRerank(1, 0));
    await calibrate({ fetchImpl: fetchImpl as any, url: 'http://stub' });

    const bodies = fetchImpl.mock.calls.map((c: any) => JSON.parse(String(c[1].body)));
    expect(bodies.map((b: any) => b.documents.length))
      .toEqual([M.RERANK_CALIBRATION_DOCS_SMALL, M.RERANK_CALIBRATION_DOCS_LARGE]);
    // Cost tracks TOKENS, so a probe of repeated characters would tokenise far cheaper than
    // the prose it is pricing and flatter the measurement.
    expect(bodies[0].documents[0]).toHaveLength(RERANK_MAX_CONTENT_CHARS);
    expect(bodies[0].documents[0]).toMatch(/[a-z]{3,} [a-z]{3,}/);
  });

  it('a calibration TIMEOUT is a MEASUREMENT of slowness, not "unmeasured"', async () => {
    // A timeout proves this host needs at least the whole calibration budget for
    // RERANK_CALIBRATION_DOCS_SMALL documents. The old code installed the optimistic
    // 250 ms/doc default here, which funded a four-document batch on a host proven to need
    // seconds per document — manufacturing the exact abandoned request this change removes.
    setCost(flat(1));                                      // pretend a very fast host was measured
    const hang = ((_u: any, init: any) => new Promise((_res, rej) => {
      init.signal.addEventListener('abort', () => rej(new DOMException('aborted', 'TimeoutError')));
    })) as any;

    const model = await calibrate({ fetchImpl: hang, url: 'http://stub' });

    // Uses RERANK_CALIBRATION_TIMEOUT_MS, not RERANK_TIMEOUT_MS: the calibration call has
    // its own, far more generous budget, and conflating them understates the evidence.
    expect(model?.marginalMs).toBe(M.RERANK_CALIBRATION_TIMEOUT_MS / M.RERANK_CALIBRATION_DOCS_SMALL);
    expect(affordable(1500, model)).toBe(0);               // ⇒ budget_exhausted, nothing sent
  }, 20_000);

  it('a calibration that fails FAST keeps the default — a refused socket proves nothing about speed', async () => {
    setCost(flat(1));
    const refused = (async () => {
      throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    }) as any;

    const model = await calibrate({ fetchImpl: refused, url: 'http://stub', timeoutMs: 5000 });

    expect(model?.marginalMs).toBe(M.RERANK_DEFAULT_MARGINAL_MS);
    expect(model?.fixedMs).toBe(M.RERANK_DEFAULT_FIXED_MS);
    expect(affordable(1500, model)).toBe(4);               // the documented conservative default
  });

  it('never installs an optimistic model, whichever way it fails', async () => {
    for (const impl of [
      (async () => new Response('nope', { status: 503 })) as any,
      (async () => new Response(JSON.stringify({ nope: 1 }), { status: 200 })) as any,
    ]) {
      setCost(flat(1));
      const model = await calibrate({ fetchImpl: impl, url: 'http://stub', timeoutMs: 5000 });
      expect(model?.marginalMs).toBeGreaterThanOrEqual(M.RERANK_DEFAULT_MARGINAL_MS);
    }
  });

  it('the health probe calibrates too — liveness alone is what failed', async () => {
    setCost(flat(1));
    const calls: string[] = [];
    const fetchImpl = (async (u: any, init: any) => {
      calls.push(String(u));
      if (String(u).endsWith('/health')) {
        return new Response(JSON.stringify({ status: 'ok', model_loaded: true, device: 'cpu' }), { status: 200 });
      }
      return timedRerank(20, 10)(u, init);
    }) as any;

    await expect(probeRerankHealth({ fetchImpl, url: 'http://stub' })).resolves.toBe('ready');
    expect(calls.filter(u => u.endsWith('/rerank'))).toHaveLength(2);   // it did real work, twice
    expect(getCost().marginalMs).toBeGreaterThan(1);                    // and it learned the cost
  });

  it('the COLD-START path calibrates too — `model_loaded:false` is the real path on this host', async () => {
    setCost(flat(1));
    const docCounts: number[] = [];
    const fetchImpl = (async (u: any, init: any) => {
      if (String(u).endsWith('/health')) {
        return new Response(JSON.stringify({ status: 'loading', model_loaded: false }), { status: 200 });
      }
      docCounts.push(JSON.parse(String(init.body)).documents.length);
      return timedRerank(20, 10)(u, init);
    }) as any;

    await expect(probeRerankHealth({ fetchImpl, url: 'http://stub' })).resolves.toBe('ready');
    // The one-document warm-up, THEN both calibration probes. Dropping calibration from
    // this branch leaves the warm-up alone, and a cold-started host runs on the default
    // forever — which on this estate is every single restart.
    expect(docCounts).toEqual([1, M.RERANK_CALIBRATION_DOCS_SMALL, M.RERANK_CALIBRATION_DOCS_LARGE]);
    expect(getCost().marginalMs).toBeGreaterThan(1);
  });
});

// --------------------------------- T13 the model tracks the host between calibrations
//
// Re-calibration fires only from maybeHalfOpenRerankBreaker, gated on the breaker having
// TRIPPED, which needs three consecutive scorer FAILURES. A host that merely gets slower
// keeps succeeding on its small batch, so the breaker never trips and the stale figure
// keeps authorising batches the host can no longer afford. Every completed rerank is a
// free measurement; these pin that it is used.
describe('T13 every completed rerank re-prices the host', () => {
  it('a slow rerank raises the marginal cost without the breaker ever tripping', async () => {
    setCost(flat(5, 50));
    const slow = async (_q: string, docs: string[]) => {
      await new Promise(r => setTimeout(r, 300));
      return docs.map(() => 0.5);
    };
    const out = await applyRerank('q', [cand('a', 'alpha'), cand('b', 'beta')],
      { ...ready, scorer: slow, weight: 1, budgetMs: 100_000 });

    expect(out.reranked).toBe(true);                      // it SUCCEEDED — no failure, no breaker
    expect(getCost().marginalMs).toBeGreaterThan(50);     // ~150 ms/doc observed, from 5
  });

  it('fewer documents are authorised after the host is observed to be slower', () => {
    setCost(flat(20, 50));
    const before = affordable(1500, getCost()) as number;
    for (let i = 0; i < 5; i++) observe(10, 3000);        // this host now needs ~300 ms/doc
    const after = affordable(1500, getCost()) as number;

    expect(before).toBeGreaterThan(10);
    expect(after).toBeLessThan(before);
    expect(after).toBeLessThanOrEqual(4);
  });

  it('bad news is applied faster than good news', () => {
    setCost(flat(100, 50));
    observe(10, 2000);                                     // implied 200 ms/doc — worse
    const worse = getCost().marginalMs as number;
    setCost(flat(100, 50));
    observe(10, 0);                                        // implied 0 ms/doc — better
    const better = getCost().marginalMs as number;

    expect(worse).toBeGreaterThan(100);
    expect(better).toBeLessThan(100);
    // Over-estimating cost reranks a few documents fewer; under-estimating strands a job.
    expect(worse - 100).toBeGreaterThan(100 - better);
  });

  it('ignores observations that carry no information', () => {
    setCost(flat(100, 50));
    observe(0, 500);
    observe(-1, 500);
    observe(2.5, 500);
    observe(4, NaN);
    observe(4, -1);
    expect(getCost().marginalMs).toBe(100);
    expect(getCost().measuredDocs).toBe(50);
  });

  it('never lets the model reach zero, which would authorise an unbounded batch', () => {
    setCost(flat(100, 50));
    for (let i = 0; i < 100; i++) observe(10, 0);
    expect(getCost().marginalMs).toBeGreaterThanOrEqual(M.RERANK_MIN_MARGINAL_MS);
    expect(getCost().marginalMs).toBeGreaterThan(0);
  });

  it('widens the extrapolation ceiling only with EVIDENCE', () => {
    // The two measurement runs agree inside the calibrated range and diverge by 2.2x at
    // n=50 (run B's fit predicts 5.6 s; run A measured 12.3 s). That gap is unresolved, so
    // the sizer refuses to extrapolate far past a batch it has actually timed.
    const uncalibrated = flat(1, M.RERANK_CALIBRATION_DOCS_LARGE);
    expect(affordable(1_000_000, uncalibrated))
      .toBe(M.RERANK_CALIBRATION_DOCS_LARGE * M.RERANK_EXTRAPOLATION_FACTOR);
    expect(affordable(1_000_000, flat(1, 20))).toBe(20 * M.RERANK_EXTRAPOLATION_FACTOR);

    setCost(flat(1, M.RERANK_CALIBRATION_DOCS_LARGE));
    observe(30, 60);                                       // a 30-doc batch has now been timed
    expect(getCost().measuredDocs).toBe(30);
    expect(affordable(1_000_000, getCost())).toBeGreaterThan(
      M.RERANK_CALIBRATION_DOCS_LARGE * M.RERANK_EXTRAPOLATION_FACTOR);
  });
});

// ------------------------------------------------------------- T14 input validation
describe('T14 configuration and upstream values are validated, not trusted', () => {
  it("a typo'd RERANK_TIMEOUT_MS falls back instead of disabling reranking forever", () => {
    // parseInt("1,500") is 1 and parseInt("abc") is NaN; NaN made every recall report
    // `budget_exhausted` for the life of the process, classified `unconfigured` — which
    // reads as benign host topology rather than as the configuration error it is.
    expect(parseTimeout('2500')).toBe(2500);
    expect(parseTimeout('1')).toBe(1);
    expect(parseTimeout(undefined)).toBe(M.RERANK_DEFAULT_TIMEOUT_MS);
    expect(parseTimeout('')).toBe(M.RERANK_DEFAULT_TIMEOUT_MS);
    expect(parseTimeout('   ')).toBe(M.RERANK_DEFAULT_TIMEOUT_MS);
    expect(parseTimeout('abc')).toBe(M.RERANK_DEFAULT_TIMEOUT_MS);
    expect(parseTimeout('1,500')).toBe(M.RERANK_DEFAULT_TIMEOUT_MS);
    expect(parseTimeout('1500ms')).toBe(M.RERANK_DEFAULT_TIMEOUT_MS);
    expect(parseTimeout('0')).toBe(M.RERANK_DEFAULT_TIMEOUT_MS);
    expect(parseTimeout('-5')).toBe(M.RERANK_DEFAULT_TIMEOUT_MS);
    expect(parseTimeout('NaN')).toBe(M.RERANK_DEFAULT_TIMEOUT_MS);
    expect(parseTimeout('Infinity')).toBe(M.RERANK_DEFAULT_TIMEOUT_MS);
  });

  it('an infinitely SLOW service authorises NOTHING', () => {
    // The old guard fell back to the default cost for any non-finite value, so
    // aff(1500, Infinity) was 4: an unbounded per-document cost funded a four-document batch.
    expect(affordable(1500, flat(Infinity))).toBe(0);
    expect(affordable(1500, flat(NaN))).toBe(0);
    expect(affordable(1500, flat(0))).toBe(0);
    expect(affordable(1500, flat(-1))).toBe(0);
    expect(affordable(1500, { fixedMs: NaN, marginalMs: 10, measuredDocs: 200 })).toBe(0);
    expect(affordable(1500, { fixedMs: Infinity, marginalMs: 10, measuredDocs: 200 })).toBe(0);
    expect(affordable(1500, { fixedMs: -10, marginalMs: 10, measuredDocs: 200 })).toBe(0);
    expect(affordable(1500, undefined)).toBe(0);
  });

  it('an UNBOUNDED budget authorises the service cap, not nothing', () => {
    // The mirror-image inversion: aff(Infinity, 100) used to be 0. An unbounded budget means
    // we are willing to wait for whatever it takes, so the orphan rule does not bite.
    expect(affordable(Infinity, flat(100))).toBe(RERANK_MAX_DOCS);
    expect(affordable(NaN, flat(100))).toBe(0);
    expect(affordable(-Infinity, flat(100))).toBe(0);
    expect(affordable(0, flat(100))).toBe(0);
  });

  it('a poisoned upstream combined_score cannot buy a rerank slot', async () => {
    const scorer = vi.fn(async (_q: string, docs: string[]) => docs.map(() => 0.5));
    await applyRerank('q', [
      cand('real', 'alpha', { score: 0.9, combined_score: 0.9 }),
      cand('nan', 'beta', { score: 0.9, combined_score: NaN }),
      cand('inf', 'gamma', { score: 0.9, combined_score: Infinity }),
      cand('str', 'delta', { score: 0.9, combined_score: 'lots' as any }),
    ], { ...ready, scorer, weight: 1, budgetMs: 1000, costModel: flat(800) });   // exactly 1 fits

    expect(scorer.mock.calls[0][1]).toEqual(['alpha']);
  });
});

// --------------------------------------------------------------- T6 over-fetch
describe('T6 over-fetch', () => {
  it('triples when reranking can run, and is inert when it cannot', () => {
    expect(rerankFetchLimit(5, { enabled: true, gate: 'ready', overfetch: 3, weight: 1 })).toBe(15);
    expect(rerankFetchLimit(5, { enabled: false, gate: 'ready', overfetch: 3, weight: 1 })).toBe(5);
    expect(rerankFetchLimit(5, { enabled: true, gate: 'tripped', overfetch: 3, weight: 1 })).toBe(5);
    expect(rerankFetchLimit(5, { enabled: true, gate: 'ready', overfetch: 3, weight: 0 })).toBe(5);
    expect(rerankFetchLimit(100, { enabled: true, gate: 'ready', overfetch: 3, weight: 1 })).toBe(RERANK_MAX_DOCS);
  });
});

// ------------------------------------- T15: calibration that can recover
// Measured on a CPU-only machine, bge-reranker-v2-m3, varied text: 20×2000 chars 12.4 s,
// 20×512 2.45 s, 50×512 5.8 s. Two live server starts calibrated against IDENTICAL probe
// documents and got 1386 ms fixed (⇒ 0 affordable ⇒ `budget_exhausted` for the life of the
// process) and 117 ms + 132 ms/doc (⇒ 8 sent ⇒ timed out, and the model never learned).
// 512 chars per document, calibration that can recover.
describe('T15 truncation, distinct probes, and recovery from a wrong calibration', () => {
  const resetRecal = (): void => { M._resetRerankRecalibrationForTests?.(); };
  beforeEach(resetRecal);

  const okScorer = (n: number) => vi.fn(async (_q: string, d: string[]) => d.map(() => 0.5).slice(0, n || d.length));

  it('sends each document truncated to 512 characters', async () => {
    expect(RERANK_MAX_CONTENT_CHARS).toBe(512);
    const scorer = vi.fn(async (_q: string, d: string[]) => d.map(() => 0.5));
    await applyRerank('q', [cand('a', 'x'.repeat(5000))],
      { ...ready, scorer: scorer as any, weight: 1, budgetMs: 1500, costModel: flat(1) });
    expect(scorer.mock.calls[0][1][0]).toHaveLength(512);
  });

  it('calibration probes are pairwise DISTINCT documents, not one string repeated', async () => {
    const bodies: any[] = [];
    const fetchImpl = (async (_u: any, init: any) => {
      const b = JSON.parse(String(init.body)); bodies.push(b);
      return new Response(JSON.stringify({ results: b.documents.map((_d: string, index: number) => ({ index, score: 0.5 })) }), { status: 200 });
    }) as any;
    await calibrate({ fetchImpl, url: 'http://stub' });
    expect(bodies).toHaveLength(2);
    for (const b of bodies) expect(new Set(b.documents).size).toBe(b.documents.length);
  });

  it('calibration holds the in-flight slot: a recall arriving mid-calibration is skipped, not sent', async () => {
    const d = deferred<Response>();
    const fetchImpl = vi.fn((_u: any, _init: any) => d.promise) as any;
    const pCal = calibrate({ fetchImpl, url: 'http://stub' });
    expect(inFlight()).toBe(true);

    const scorer = okScorer(0);
    const out = await applyRerank('q', [cand('a', 'alpha')],
      { ...ready, scorer: scorer as any, weight: 1, budgetMs: 1500, costModel: flat(1) });
    expect(out.reason).toBe('scorer_busy');
    expect(scorer).not.toHaveBeenCalled();

    d.resolve(new Response(JSON.stringify({ results: [] }), { status: 503 }));
    await pCal;
    expect(inFlight()).toBe(false);
  });

  it('calibration does not run while a rerank is in flight — two jobs on one CPU both miss', async () => {
    const d = deferred<Array<number | null>>();
    const p1 = applyRerank('q', [cand('a', 'alpha')],
      { ...ready, scorer: (() => d.promise) as any, weight: 1, budgetMs: 1500, costModel: flat(1) });
    const fetchImpl = vi.fn() as any;
    setCost(flat(77, 8));
    const model = await calibrate({ fetchImpl, url: 'http://stub' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(model?.marginalMs).toBe(77);                     // unchanged, nothing measured
    d.resolve([0.9]);
    await p1;
  });

  it('a rerank that consumed its WHOLE budget re-prices the host upward (a timeout is a measurement)', async () => {
    setCost(flat(10));                                      // wrongly cheap ⇒ over-sized batch
    const scorer = async () => { await new Promise(r => setTimeout(r, 300)); return null; };
    const out = await applyRerank('q', poolOf(3), { ...ready, scorer: scorer as any, weight: 1, budgetMs: 300 });
    expect(out.reranked).toBe(false);
    // 3 docs took ≥ 300 ms and still did not finish ⇒ ≥ 100 ms/doc is a lower bound.
    expect(getCost().marginalMs).toBeGreaterThanOrEqual(90);
  });

  it('a FAST failure does not re-price the host — a refused socket says nothing about speed', async () => {
    setCost(flat(10));
    const out = await applyRerank('q', poolOf(3), { ...ready, scorer: (async () => null) as any, weight: 1, budgetMs: 1500 });
    expect(out.reranked).toBe(false);
    expect(getCost().marginalMs).toBe(10);
  });

  it('budget_exhausted schedules an out-of-band re-calibration, WITHOUT waiting for it', async () => {
    const recalibrate = vi.fn(() => new Promise(() => {}));   // never settles
    const out = await applyRerank('q', poolOf(3),
      { ...ready, scorer: okScorer(0) as any, weight: 1, budgetMs: 1500,
        costModel: { fixedMs: 5000, marginalMs: 100, measuredDocs: 8 }, recalibrate, now: 1_000_000 } as any);
    expect(out.reason).toBe('budget_exhausted');
    expect(recalibrate).toHaveBeenCalledTimes(1);
  });

  it('re-calibration is rate-limited, then allowed again after the interval', async () => {
    const recalibrate = vi.fn(async () => undefined);
    const base = { ...ready, scorer: okScorer(0) as any, weight: 1, budgetMs: 1500,
      costModel: { fixedMs: 5000, marginalMs: 100, measuredDocs: 8 }, recalibrate };
    const interval = M.RERANK_RECALIBRATE_MIN_INTERVAL_MS as number;
    expect(interval).toBeGreaterThan(0);
    await applyRerank('q', poolOf(2), { ...base, now: 1_000_000 } as any);
    await applyRerank('q', poolOf(2), { ...base, now: 1_000_000 + interval - 1 } as any);
    expect(recalibrate).toHaveBeenCalledTimes(1);
    await applyRerank('q', poolOf(2), { ...base, now: 1_000_000 + interval } as any);
    expect(recalibrate).toHaveBeenCalledTimes(2);
  });

  it('does NOT re-calibrate when the configured budget itself cannot fund one document', async () => {
    // RERANK_TIMEOUT_MS=1: the configuration is the limit, not the measurement, so probing
    // the service every minute would burn its CPU to learn nothing.
    const recalibrate = vi.fn(async () => undefined);
    const out = await applyRerank('q', poolOf(2),
      { ...ready, scorer: okScorer(0) as any, weight: 1, budgetMs: 1,
        costModel: { fixedMs: 5000, marginalMs: 100, measuredDocs: 8 }, recalibrate, now: 9_000_000 } as any);
    expect(out.reason).toBe('budget_exhausted');
    expect(recalibrate).not.toHaveBeenCalled();
  });

  it('does NOT spend the re-calibration window while the slot is taken', async () => {
    const d = deferred<Array<number | null>>();
    const p1 = applyRerank('q', [cand('a', 'alpha')],
      { ...ready, scorer: (() => d.promise) as any, weight: 1, budgetMs: 1500, costModel: flat(1) });
    const recalibrate = vi.fn(async () => undefined);
    const base = { ...ready, scorer: okScorer(0) as any, weight: 1, budgetMs: 1500,
      costModel: { fixedMs: 5000, marginalMs: 100, measuredDocs: 8 }, recalibrate };
    await applyRerank('q', poolOf(2), { ...base, now: 7_000_000 } as any);
    expect(recalibrate).not.toHaveBeenCalled();               // slot busy ⇒ not scheduled
    d.resolve([0.9]); await p1;
    await applyRerank('q', poolOf(2), { ...base, now: 7_000_001 } as any);
    expect(recalibrate).toHaveBeenCalledTimes(1);             // window was not consumed
  });

  it('a re-calibration that throws never reaches the recall', async () => {
    const recalibrate = vi.fn(async () => { throw new Error('boom'); });
    const out = await applyRerank('q', poolOf(2),
      { ...ready, scorer: okScorer(0) as any, weight: 1, budgetMs: 1500,
        costModel: { fixedMs: 5000, marginalMs: 100, measuredDocs: 8 }, recalibrate, now: 5_000_000 } as any);
    expect(out.reason).toBe('budget_exhausted');
    expect(recalibrate).toHaveBeenCalledTimes(1);             // it ran, and its rejection was contained
    await new Promise(r => setTimeout(r, 0));                 // let the rejection surface, if unhandled
  });
});

// ------------------------------- T16 memory-polarity §4.2 / §4.3 (C-POL-2, D-1)
// The polarity factor is the sixth modifier. It is recomputed from the PAYLOAD (polarityBoost),
// never read off the candidate (CISO T-8), and applies exactly once on every branch.
describe('T16 polarity: the sixth modifier, exactly once on every branch', () => {
  const recallFetchLimit = (limit: number, opts?: unknown): unknown => M.recallFetchLimit?.(limit, opts);
  const withPolarity = (id: string, content: string, polarity: string | undefined, over: Record<string, any> = {}) =>
    cand(id, content, { payload: { content, project: 'proj-a', ...(polarity ? { polarity } : {}) }, ...over });

  it('constraint vs preference at equal rr → 1.5', async () => {
    const scorer = vi.fn(async () => [0.7, 0.7]);
    const out = await applyRerank('q',
      [withPolarity('pref', 'alpha', 'preference'), withPolarity('cons', 'beta', 'constraint')],
      { ...ready, scorer, weight: 1 });
    const byId = byIdOf(out);
    expect(out.reranked).toBe(true);
    expect(byId.cons.combined_score / byId.pref.combined_score).toBeCloseTo(1.5, 12);
    expect(byId.cons.combined_score).toBeCloseTo(0.7 * 1.5, 12);
  });

  it('a candidate-level polarity_boost:100 is ignored; only the payload counts', async () => {
    const scorer = async () => [0.7, 0.7];
    const out = await applyRerank('q', [
      withPolarity('rigged', 'alpha', 'preference', { polarity_boost: 100, polarity_boost_reason: 'constraint' }),
      withPolarity('plain', 'beta', 'preference'),
    ], { ...ready, scorer, weight: 1 });
    const byId = byIdOf(out);
    expect(byId.rigged.combined_score).toBeCloseTo(0.7, 12);
    expect(byId.rigged.combined_score).toBeCloseTo(byId.plain.combined_score, 12);
  });

  it('an ineligible (generated) constraint gets no boost on the rerank branch', async () => {
    const scorer = async () => [0.7, 0.7];
    const out = await applyRerank('q', [
      cand('gen', 'alpha', { payload: { content: 'alpha', polarity: 'constraint', provenance_status: 'generated' } }),
      withPolarity('pref', 'beta', 'preference'),
    ], { ...ready, scorer, weight: 1 });
    const byId = byIdOf(out);
    expect(byId.gen.combined_score / byId.pref.combined_score).toBeCloseTo(1, 12);
  });

  it('budget-skipped, ANCHORED branch: the first-stage factor survives the rescale → 1.5, not 2.25', async () => {
    // First-stage scores as the recall map produces them: the constraint's already carries 1.5.
    const scorer = vi.fn(async () => [0.9, 0.8]);
    const out = await applyRerank('q', [
      withPolarity('s0', 'alpha', 'preference', { score: 0.9, combined_score: 0.9 }),
      withPolarity('s1', 'beta', 'preference', { score: 0.85, combined_score: 0.85 }),
      withPolarity('uCons', 'gamma', 'constraint', { score: 0.4, combined_score: 0.4 * 1.5 }),
      withPolarity('uPref', 'delta', 'preference', { score: 0.4, combined_score: 0.4 }),
    ], { ...ready, scorer, weight: 1, budgetMs: 1000, costModel: flat(400) });   // floor(800/400) = 2 sent
    expect(scorer).toHaveBeenCalledWith('q', ['alpha', 'beta']);
    expect(out.reason).toBe('partial_budget');
    const byId = byIdOf(out);
    expect(byId.uCons.rerank_score).toBeNull();
    expect(byId.uPref.rerank_score).toBeNull();
    expect(byId.uCons.combined_score / byId.uPref.combined_score).toBeCloseTo(1.5, 12);
    expect(byId.uCons.combined_score).toBeLessThan(Math.min(byId.s0.combined_score, byId.s1.combined_score));
  });

  it('opts.polarityBoost:false makes the modifier 1 (D1 probe run C)', async () => {
    const scorer = async () => [0.7, 0.7];
    const out = await applyRerank('q',
      [withPolarity('pref', 'alpha', 'preference'), withPolarity('cons', 'beta', 'constraint')],
      { ...ready, scorer, weight: 1, polarityBoost: false } as any);
    const byId = byIdOf(out);
    expect(byId.cons.combined_score / byId.pref.combined_score).toBeCloseTo(1, 12);
  });

  it('recallFetchLimit (§4.3): 2x when reranking is off, max(3x, 2x) when it can run, capped at 200', () => {
    expect(M.POLARITY_OVERFETCH).toBe(2);
    expect(recallFetchLimit(5, { enabled: false, gate: 'ready', overfetch: 3, weight: 1 })).toBe(10);
    expect(recallFetchLimit(5, { enabled: true, gate: 'tripped', overfetch: 3, weight: 1 })).toBe(10);
    expect(recallFetchLimit(5, { enabled: true, gate: 'ready', overfetch: 3, weight: 1 })).toBe(15);
    expect(recallFetchLimit(150, { enabled: true, gate: 'ready', overfetch: 3, weight: 1 })).toBe(RERANK_MAX_DOCS);
    expect(recallFetchLimit(5, { enabled: true, gate: 'ready', overfetch: 3, weight: 0 })).toBe(10);
    expect(recallFetchLimit(150, { enabled: false, gate: 'ready', overfetch: 3, weight: 1 })).toBe(RERANK_MAX_DOCS);
    // The T6 rerankFetchLimit expectations are untouched by D-1.
    expect(rerankFetchLimit(5, { enabled: false, gate: 'ready', overfetch: 3, weight: 1 })).toBe(5);
  });
});
