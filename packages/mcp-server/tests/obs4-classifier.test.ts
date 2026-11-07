/**
 * OBS-4 — classifier model repoint.
 *
 * The bug this locks down: `ollamaGenerate` hardcoded `llama3.3:70b`, which is not
 * installed by default. Every classification 404'd and degraded to the `default`
 * tier — i.e. `internal`, which never expires — with nothing on the record saying a
 * classifier had never run. Three things are asserted:
 *
 *   1. model resolution — env override wins, ratified default otherwise, and the two
 *      literals (index.ts / constitutional-monitor.ts) have not drifted apart.
 *   2. `think: false` is on the wire. gemma4:26b-32k is a thinking model: without it,
 *      /api/generate spends num_predict on hidden reasoning and returns an empty
 *      `response`, which is the SAME silent degrade in a new costume.
 *   3. label parsing survives a chattier model, without guessing on ambiguous prose.
 *
 * Live-model evidence (raw responses from the real Ollama) is recorded in the OBS-4
 * entry of BRD-tracker.claude-p-transport.json, not here — these are pure unit tests.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { CLASSIFIER_MODEL, classifyMemory, parseSensitivityLabel } from '../src/index.js';
import {
  DEFAULT_CLASSIFIER_MODEL,
  resolveAssessModel,
} from '../src/constitutional-monitor.js';

const RATIFIED_MODEL = 'gemma4:26b-32k';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

describe('OBS-4 — classifier model resolution', () => {
  it('defaults to the ratified gemma4:26b-32k, not the uninstalled llama3.3:70b', () => {
    // The suite runs without CLAUDE_MEMORY_CLASSIFIER_MODEL set, so the module-level
    // constant is the default path.
    expect(process.env.CLAUDE_MEMORY_CLASSIFIER_MODEL).toBeUndefined();
    expect(CLASSIFIER_MODEL).toBe(RATIFIED_MODEL);
    expect(DEFAULT_CLASSIFIER_MODEL).toBe(RATIFIED_MODEL);
  });

  it('the two default literals have not drifted apart', () => {
    // index.ts cannot import from constitutional-monitor's side of the cycle, so the
    // literal is written twice. This is the guard that keeps them equal.
    expect(CLASSIFIER_MODEL).toBe(DEFAULT_CLASSIFIER_MODEL);
  });

  it('an injected model wins over both the env var and the default', () => {
    expect(resolveAssessModel('example-injected:7b')).toBe('example-injected:7b');
  });

  it('the env var overrides the default when nothing is injected', () => {
    vi.stubEnv('CLAUDE_MEMORY_CLASSIFIER_MODEL', 'example-env:3b');
    expect(resolveAssessModel()).toBe('example-env:3b');
    expect(resolveAssessModel(undefined)).toBe('example-env:3b');
    vi.unstubAllEnvs();
    expect(resolveAssessModel()).toBe(RATIFIED_MODEL);
  });

  it('an empty env value falls back to the default rather than sending model ""', () => {
    vi.stubEnv('CLAUDE_MEMORY_CLASSIFIER_MODEL', '');
    expect(resolveAssessModel()).toBe(RATIFIED_MODEL);
    vi.unstubAllEnvs();
  });

  it('no source file still points at the uninstalled llama3.3:70b', () => {
    for (const file of ['../src/index.ts', '../src/constitutional-monitor.ts']) {
      const text = readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
      // The prose in the OBS-4 comments names the old model as history; only a live
      // `model:` field pointing at it is a defect.
      expect(text).not.toMatch(/model:\s*["']llama3\.3:70b["']/);
    }
  });
});

describe('OBS-4 — the request disables thinking', () => {
  it('sends think:false with the resolved model on the classifier call', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ response: 'public' }),
    })) as unknown as typeof fetch;
    globalThis.fetch = fetchMock;

    await classifyMemory('editor theme preference');

    const [, init] = (fetchMock as unknown as { mock: { calls: [string, RequestInit][] } })
      .mock.calls[0];
    const body = JSON.parse(init.body as string);

    expect(body.model).toBe(CLASSIFIER_MODEL);
    // Without this, a thinking model returns response:"" and every classification
    // silently lands back on `default`.
    expect(body.think).toBe(false);
    expect(body.stream).toBe(false);
    expect(body.options).toMatchObject({ temperature: 0 });
    // OD-33: same runner shape as the completion gates and polarity, so no reloads.
    expect(body.options.num_ctx).toBe(8192);
  });

  it('an empty response (thinking-model symptom) degrades to default, never throws', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ response: '' }),
    })) as unknown as typeof fetch;

    // Fail-open on the hot path is a repo non-negotiable.
    await expect(classifyMemory('anything')).resolves.toEqual({
      level: 'internal',
      classifier: 'default',
    });
  });
});

describe('OBS-4 — label parsing is robust to a chattier model', () => {
  it('accepts the bare labels gemma4:26b-32k actually returns', () => {
    for (const level of ['public', 'internal', 'sensitive', 'restricted'] as const) {
      expect(parseSensitivityLabel(level)).toBe(level);
      expect(parseSensitivityLabel(` ${level.toUpperCase()}\n`)).toBe(level);
    }
  });

  it('strips punctuation and markdown around an otherwise bare label', () => {
    expect(parseSensitivityLabel('**sensitive**')).toBe('sensitive');
    expect(parseSensitivityLabel('"restricted".')).toBe('restricted');
  });

  it('extracts a label wrapped in leading or trailing prose', () => {
    expect(parseSensitivityLabel('Classification: sensitive')).toBe('sensitive');
    expect(parseSensitivityLabel('The answer is public.')).toBe('public');
    expect(parseSensitivityLabel('restricted — it contains an API key')).toBe('restricted');
    expect(parseSensitivityLabel('Sure! Here is my answer:\n\ninternal\n')).toBe('internal');
  });

  it('refuses to guess when the reply names more than one label', () => {
    // Picking the first would answer "public" here, which is the worst possible
    // failure direction. Returning null degrades to default + review flag instead.
    expect(parseSensitivityLabel('not public, this is sensitive')).toBeNull();
    expect(parseSensitivityLabel('either internal or sensitive')).toBeNull();
  });

  it('rejects hedges, empties, and non-answers', () => {
    expect(parseSensitivityLabel('maybe kind of internal-ish?')).toBeNull();
    expect(parseSensitivityLabel('unsure')).toBeNull();
    expect(parseSensitivityLabel('')).toBeNull();
    expect(parseSensitivityLabel(null)).toBeNull();
    expect(parseSensitivityLabel(undefined)).toBeNull();
  });

  it('does not match a label glued inside a larger word', () => {
    expect(parseSensitivityLabel('publications')).toBeNull();
    expect(parseSensitivityLabel('unrestricted')).toBeNull();
  });
});
