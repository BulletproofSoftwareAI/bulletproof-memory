/**
 * The `restricted` tier: contains-vs-discusses.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * `restricted` is the only sensitivity level whose TTL is punitive:
 * computeExpiresAt() gives it TTL.RESTRICTED = ONE HOUR, the same lifetime as
 * ephemeral WORKING memory, while public/internal never expire and sensitive
 * gets 90 days. A memory misclassified as restricted is therefore destroyed
 * within the hour, and memory_store reports success either way — the caller is
 * told nothing beyond an `expires_at` it has no reason to read.
 *
 * That combination has been seen in practice. A write-up auditing which credential
 * VARIABLES were missing from various compose files (three names of the shape
 * CHAT_API_KEY, APP_ADMIN_PASSWORD, SCANNER_URL — with no values anywhere in the text)
 * was classified `restricted` on three consecutive attempts and expired each
 * time. The old prompt defined the tier as "Passwords, API keys, secrets,
 * tokens, one-time credentials", which describes SUBJECT MATTER, so a note
 * ABOUT credentials matched it as well as a note CONTAINING one.
 *
 * Measured against the real gemma4:26b-32k the effect is credential-token
 * DENSITY, not any single keyword: a note naming one variable of the shape
 * PORTAL_ADMIN_PASSWORD_HASH classified `internal` correctly, while the
 * three-variable inventory did not. (The fixture names below are neutral
 * stand-ins; re-measured with the same labels as the originals.)
 * So the fix is a prompt rule, and the regression guard is the prompt contract
 * asserted below. The live-model behaviour is covered by the opt-in block at
 * the bottom, which needs a 26b model and so must never gate CI.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { classifyMemory } from '../src/index.js';

const SRC_DIR = fileURLToPath(new URL('../src', import.meta.url));
const sourceText = () => readFileSync(join(SRC_DIR, 'index.ts'), 'utf8');

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

/** Capture the prompt classifyMemory sends, without reaching Ollama. */
async function capturePrompt(content: string): Promise<string> {
  let seen = '';
  globalThis.fetch = vi.fn(async (_url: unknown, init: unknown) => {
    const body = JSON.parse((init as { body: string }).body);
    seen = body.prompt;
    return {
      ok: true,
      json: async () => ({ response: 'internal' }),
    } as unknown as Response;
  }) as unknown as typeof fetch;

  await classifyMemory(content);
  return seen;
}

describe('the restricted tier is defined by CONTENT, not by topic', () => {
  it('defines restricted as the text itself carrying a usable secret value', async () => {
    const prompt = await capturePrompt('anything');
    // The tier must be anchored on the memory CONTAINING secret material.
    expect(prompt).toMatch(/restricted:.*contains live secret material/i);
    expect(prompt).toMatch(/credential VALUE/i);
  });

  it('states the contains-vs-about rule explicitly', async () => {
    const prompt = await capturePrompt('anything');
    expect(prompt).toMatch(/what the memory CONTAINS, not by what it is ABOUT/i);
  });

  it('names auditing/discussing credential variables as NOT restricted', async () => {
    const prompt = await capturePrompt('anything');
    expect(prompt).toMatch(/names, discusses, audits/i);
    expect(prompt).toMatch(/is NOT restricted/i);
  });

  it('no longer defines the tier as a bare list of credential nouns', async () => {
    const prompt = await capturePrompt('anything');
    // The exact old wording. Its return would silently reinstate the 1h-TTL bug.
    expect(prompt).not.toContain(
      '- restricted: Passwords, API keys, secrets, tokens, one-time credentials.'
    );
  });

  it('the memory under classification is still passed through', async () => {
    const prompt = await capturePrompt('a distinctive marker string');
    expect(prompt).toContain('a distinctive marker string');
  });
});

describe('the punitive TTL that makes misclassification destructive', () => {
  it('restricted still maps to a one-hour TTL, so the prompt is the only guard', () => {
    const text = sourceText();
    // Not a policy assertion — a tripwire. If this constant is ever relaxed,
    // the urgency of the prompt rule above changes and this file should be
    // re-read rather than silently continuing to pass.
    expect(text).toMatch(/RESTRICTED:\s*60\s*\*\s*60\s*\*\s*1000/);
    expect(text).toMatch(/case "restricted":\s*\n\s*return new Date\(Date\.now\(\) \+ TTL\.RESTRICTED\)/);
  });

  it('public and internal remain non-expiring', () => {
    const text = sourceText();
    expect(text).toMatch(/default:\s*\n\s*return null;/);
  });
});

// Opt-in: needs the real gemma4:26b-32k and takes ~10s/case. Never gates CI.
//   CLASSIFIER_LIVE=1 npx vitest run tests/classifier-restricted.test.ts
const live = process.env.CLASSIFIER_LIVE === '1' ? describe : describe.skip;

live('live model behaviour (opt-in)', () => {
  const ABOUT_CREDENTIALS = [
    'app-server ORPHANED .env KEYS characterized. bot-app CHAT_API_KEY is dead config: ' +
      'appears only in .env, no code references it, /api/bot returns 404. webapp ' +
      'APP_ADMIN_PASSWORD is referenced only in .env and nothing reads it. ' +
      'scanner SCANNER_URL names an integration that was designed but never built.',
    'Compose $$ escaping is a phantom-drift trap. docker compose config reports ' +
      'PORTAL_ADMIN_PASSWORD_HASH still escaped while the container receives it ' +
      'unescaped, so comparing the two reports permanent false drift.',
  ];

  it.each(ABOUT_CREDENTIALS)(
    'does not mark an audit of credential variables as restricted',
    async (content) => {
      const { level } = await classifyMemory(content);
      expect(level).not.toBe('restricted');
    },
    120_000
  );

  it(
    'still marks text carrying an actual key and password as restricted',
    async () => {
      const { level } = await classifyMemory(
        'The API key for the service is sk-live-a93kfj20dkqpwoeirut84jfhslq ' +
          'and the admin password is hunter2-correct-horse-battery.'
      );
      expect(level).toBe('restricted');
    },
    120_000
  );
});
