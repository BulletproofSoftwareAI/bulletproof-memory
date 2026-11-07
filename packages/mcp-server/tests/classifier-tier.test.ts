/**
 * Phase 4 of the `claude -p` transport migration (design rev 4.1 §8.1/§8.2,
 * plan §11 Phase 4, CISO CC3).
 *
 * Two things are asserted here:
 *
 *   P4-1/P4-2  the Anthropic classification tier is GONE from the binary — no
 *              call site, no key read, no `"anthropic"` classifier literal.
 *   P4-3       the H2 mitigation: a record classified by nothing (the
 *              Ollama-down path) carries `needs_classification_review: true`,
 *              because `internal` never expires and an unmarked guess is
 *              retained forever with nothing recording that it was a guess.
 *
 * The behavioural half stubs `fetch` to simulate Ollama being unreachable.
 * The end-to-end proof with the real daemon and Ollama genuinely stopped is
 * evidence R12 (§12), not this file.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { classifyMemory, classificationReviewFlag } from '../src/index.js';

const SRC_DIR = fileURLToPath(new URL('../src', import.meta.url));

function tsFilesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return tsFilesUnder(full);
    return full.endsWith('.ts') ? [full] : [];
  });
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

describe('P4-3 — the classifier fallback marks the record for review (§8.2 H2)', () => {
  it('returns classifier "default" when Ollama is unreachable, and does not throw', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:11434');
    }) as unknown as typeof fetch;

    const result = await classifyMemory('some memory content');

    // Fail-open on the hot path is a repo non-negotiable: a down classifier
    // degrades the label, it never fails the store.
    expect(result).toEqual({ level: 'internal', classifier: 'default' });
  });

  it('a default-classified record carries needs_classification_review: true', async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:11434');
    }) as unknown as typeof fetch;

    const { classifier } = await classifyMemory('some memory content');

    expect(classificationReviewFlag(classifier)).toEqual({
      needs_classification_review: true,
    });
  });

  it('an Ollama-classified record carries no review flag at all', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ response: 'sensitive' }),
    })) as unknown as typeof fetch;

    const result = await classifyMemory('an employer credential');

    expect(result).toEqual({ level: 'sensitive', classifier: 'ollama' });
    // ABSENT, not `false` — the flag is a marker, and spreading `{}` leaves
    // every other write path byte-identical to before Phase 4.
    expect(classificationReviewFlag(result.classifier)).toEqual({});
    expect('needs_classification_review' in classificationReviewFlag(result.classifier)).toBe(false);
  });

  it('an unparseable Ollama reply also falls through to default + flag', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ response: 'maybe kind of internal-ish?' }),
    })) as unknown as typeof fetch;

    const result = await classifyMemory('some memory content');

    expect(result.classifier).toBe('default');
    expect(classificationReviewFlag(result.classifier)).toEqual({
      needs_classification_review: true,
    });
  });

  it('the flag is metadata only — it is set for no other classifier value', () => {
    for (const classifier of ['ollama', 'manual', 'anthropic', '', 'DEFAULT']) {
      expect(classificationReviewFlag(classifier)).toEqual({});
    }
  });
});

describe('P4-1/P4-2 — the Anthropic tier is gone from src/ (HL1-b)', () => {
  it('no source file mentions Anthropic in any form', () => {
    const offenders = tsFilesUnder(SRC_DIR).filter((file) =>
      /anthropic/i.test(readFileSync(file, 'utf8'))
    );
    expect(offenders).toEqual([]);
  });

  // Two deliberate choices in this pattern:
  //
  //  * The env-var name is ASSEMBLED FROM FRAGMENTS, exactly as
  //    scripts/lifecycle/check-no-metered-key.sh assembles its own (see its
  //    "SELF-REFERENCE HAZARD (2)" header). That gate greps tracked files under
  //    tests/ for this literal; spelling it out here would make this file a
  //    permanent Layer 1 finding, and the predictable next step is an
  //    allow-list entry — i.e. a test for HL1-b that forces a hole in HL1-b.
  //  * `x-api-key` is NOT matched. The governance HTTP bridge authenticates its
  //    own callers with that header (index.ts:9299) and always has; it is
  //    unrelated to any metered LLM key.
  const METERED_KEY_RE = new RegExp(['ANTHROPIC_' + 'API_KEY', 'api\\.anthropic\\.com'].join('|'));

  it('no source file reads a metered API key or calls the Messages API', () => {
    const offenders = tsFilesUnder(SRC_DIR).filter((file) =>
      METERED_KEY_RE.test(readFileSync(file, 'utf8'))
    );
    expect(offenders).toEqual([]);
  });

  it('the classifier union is narrowed to "ollama" | "default"', () => {
    const text = readFileSync(join(SRC_DIR, 'index.ts'), 'utf8');
    expect(text).toContain('classifier: "ollama" | "default"');
  });

  it('every stored payload fed by classifyMemory spreads the review flag', () => {
    const text = readFileSync(join(SRC_DIR, 'index.ts'), 'utf8');
    const callSites = text.match(/await classifyMemory\(/g) ?? [];
    const flagSpreads = text.match(/\.\.\.classificationReviewFlag\(classifier\)/g) ?? [];
    // memory_store, episode:start, learning:store, procedure:store, trajectory:store
    expect(callSites).toHaveLength(5);
    expect(flagSpreads).toHaveLength(callSites.length);
  });
});
