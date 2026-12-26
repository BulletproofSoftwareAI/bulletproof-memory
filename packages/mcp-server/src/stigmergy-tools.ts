import { randomUUID } from 'node:crypto';
import { configValue } from './secret-env.js';
import { checkOllamaPin } from './model-pin.js';
import { guardedQdrant } from './visibility.js';
import { httpError, pathTemplate, readJsonAnswer, readQdrantAnswer } from './backend-error.js';

const QDRANT_URL = process.env.QDRANT_URL || 'http://localhost:6333';
const COLLECTION = 'pheromone_trails';
// Upper bound on one Qdrant request: a Qdrant that accepts and never answers fails like an unreachable one.
const QDRANT_TIMEOUT_MS = 30_000;
// Upper bound on one Ollama embeddings request; a stalled Ollama fails like an unreachable one.
const OLLAMA_EMBED_TIMEOUT_MS = 60_000;

/** Every Qdrant request of this module: as the caller sees the store (src/visibility.ts). */
async function qdrantFetch(path: string, opts: RequestInit = {}): Promise<Record<string, unknown>> {
  const body = typeof opts.body === 'string' ? JSON.parse(opts.body) as unknown : undefined;
  return await guardedQdrant(opts.method ?? 'GET', path, body, (method, to, b) =>
    sendQdrant(to, { ...opts, method, ...(b === undefined ? {} : { body: JSON.stringify(b) }) })) as Record<string, unknown>;
}

async function sendQdrant(path: string, opts: RequestInit): Promise<Record<string, unknown>> {
  const headers = new Headers(opts.headers || {});
  // Read per call (QDRANT_API_KEY or QDRANT_API_KEY_FILE, src/secret-env.ts): this module
  // loads before index.ts validates the *_FILE settings, so it must not read them at import.
  const qdrantKey = configValue('QDRANT_API_KEY') || '';
  if (qdrantKey) headers.set('api-key', qdrantKey);
  if (opts.body) headers.set('content-type', 'application/json');
  // A request carrying the key never follows a redirect; an error answer's body is
  // discarded unread (src/backend-error.ts): it can hold the key the server received.
  // The caller's own signal, if any, still applies: whichever aborts first ends the request.
  // AbortSignal.any is Node 20.3+ (engines allows 20.0): without it the caller's signal alone
  // applies (no caller passes one today).
  const timeout = AbortSignal.timeout(QDRANT_TIMEOUT_MS);
  const signal = !opts.signal ? timeout
    : typeof AbortSignal.any === 'function' ? AbortSignal.any([opts.signal, timeout]) : opts.signal;
  const resp = await fetch(`${QDRANT_URL}${path}`, { ...opts, headers, redirect: 'error', signal });
  if (!resp.ok) {
    const op = `${opts.method ?? 'GET'} ${pathTemplate(path)}`;
    throw await httpError('Qdrant', op, resp, `Qdrant error: ${resp.status} (${op})`);
  }
  // A 2xx body goes through the same boundary as the server's: not JSON, or not the
  // shape of this operation's answer, is "Qdrant error: 200 malformed answer (<op>)".
  return readQdrantAnswer<Record<string, unknown>>(opts.method ?? 'GET', path, resp);
}

async function embed(text: string): Promise<number[]> {
  const ollamaUrl = process.env.OLLAMA_HOST || 'http://localhost:11434';
  const model = process.env.EMBED_MODEL || process.env.OLLAMA_EMBEDDING_MODEL || 'nomic-embed-text';
  // AMG P2 item 14: a pinned embedding model that does not verify gets no text.
  const pin = await checkOllamaPin(ollamaUrl, model);
  if (!pin.ok) throw new Error(`Ollama embed: ${model} does not match EMBED_MODEL_DIGEST (${pin.state})`);
  const resp = await fetch(`${ollamaUrl}/api/embeddings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, prompt: text }),
    signal: AbortSignal.timeout(OLLAMA_EMBED_TIMEOUT_MS),
  });
  if (!resp.ok) throw await httpError('Ollama', 'embeddings', resp, `Ollama embed ${resp.status}`);
  const data = await readJsonAnswer<{ embedding: number[] }>('Ollama', 'embeddings', resp, (v) => {
    const e = (v as { embedding?: unknown } | null)?.embedding;
    return Array.isArray(e) && e.length > 0 && e.every((n) => typeof n === 'number' && Number.isFinite(n));
  });
  return data.embedding;
}

export async function stigmergyDeposit(args: {
  trace_type: string;
  content: string;
  strength?: number;
  tags?: string[];
  ttl_hours?: number;
}): Promise<{ trace_id: string; deposited_at: string }> {
  const traceId = randomUUID();
  const depositedAt = new Date().toISOString();
  const ttlHours = args.ttl_hours || 24;
  const expiresAt = new Date(Date.now() + ttlHours * 3600 * 1000).toISOString();
  const vector = await embed(args.content);

  await qdrantFetch(`/collections/${COLLECTION}/points?wait=true`, {
    method: 'PUT',
    body: JSON.stringify({
      points: [{
        id: traceId,
        vector,
        payload: {
          trace_type: args.trace_type,
          content: args.content,
          strength: args.strength ?? 1.0,
          tags: args.tags || [],
          deposited_at: depositedAt,
          expires_at: expiresAt,
        },
      }],
    }),
  });

  return { trace_id: traceId, deposited_at: depositedAt };
}

export async function stigmergySense(args: {
  query: string;
  min_strength?: number;
  max_age_hours?: number;
  limit?: number;
}): Promise<Array<{ trace_id: string; content: string; trace_type: string; strength: number; score: number; deposited_at: string; tags: string[] }>> {
  const vector = await embed(args.query);
  const limit = args.limit || 10;
  const minStrength = args.min_strength || 0.1;
  const maxAgeHours = args.max_age_hours || 168;
  const minDepositedAt = new Date(Date.now() - maxAgeHours * 3600 * 1000).toISOString();

  const filter: Record<string, unknown> = {
    must: [
      { key: 'strength', range: { gte: minStrength } },
      { key: 'deposited_at', range: { gte: minDepositedAt } },
    ],
  };

  const result = await qdrantFetch(`/collections/${COLLECTION}/points/search`, {
    method: 'POST',
    body: JSON.stringify({ vector, limit, filter, with_payload: true }),
  });

  const results = (result.result as Array<{ id: string; score: number; payload: Record<string, unknown> }>) || [];
  return results.map(r => ({
    trace_id: r.id,
    content: r.payload.content as string,
    trace_type: r.payload.trace_type as string,
    strength: r.payload.strength as number,
    score: r.score,
    deposited_at: r.payload.deposited_at as string,
    tags: (r.payload.tags as string[]) || [],
  }));
}

export async function stigmergyDecay(args: { decay_rate: number }): Promise<{ traces_decayed: number; traces_removed: number }> {
  const rate = Math.max(0, Math.min(1, args.decay_rate));
  const scrollResult = await qdrantFetch(`/collections/${COLLECTION}/points/scroll`, {
    method: 'POST',
    body: JSON.stringify({ limit: 1000, with_payload: true, with_vector: false }),
  });

  const points = ((scrollResult.result as { points: Array<{ id: string; payload: Record<string, unknown> }> })?.points) || [];
  const toDelete: string[] = [];
  const toUpdate: Array<{ id: string; payload: Record<string, unknown> }> = [];

  for (const p of points) {
    const currentStrength = (p.payload.strength as number) || 1.0;
    const newStrength = currentStrength * (1 - rate);
    if (newStrength < 0.1) {
      toDelete.push(p.id);
    } else {
      toUpdate.push({ id: p.id, payload: { ...p.payload, strength: newStrength } });
    }
  }

  for (const u of toUpdate) {
    await qdrantFetch(`/collections/${COLLECTION}/points/payload?wait=true`, {
      method: 'POST',
      body: JSON.stringify({ payload: u.payload, points: [u.id] }),
    });
  }

  if (toDelete.length > 0) {
    await qdrantFetch(`/collections/${COLLECTION}/points/delete?wait=true`, {
      method: 'POST',
      body: JSON.stringify({ points: toDelete }),
    });
  }

  return { traces_decayed: toUpdate.length, traces_removed: toDelete.length };
}
