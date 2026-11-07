/**
 * Shared helpers for Stage #8 vitest suites.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createConnection } from 'node:net';

export function tcpProbe(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection({ host, port });
    const t = setTimeout(() => {
      sock.destroy();
      resolve(false);
    }, timeoutMs);
    sock.once('connect', () => {
      clearTimeout(t);
      sock.end();
      resolve(true);
    });
    sock.once('error', () => {
      clearTimeout(t);
      resolve(false);
    });
  });
}

interface Dotenv {
  [k: string]: string;
}

let cached: Dotenv | null = null;

function loadDotenv(): Dotenv {
  if (cached) return cached;
  const path = join(process.cwd(), '..', '..', '.env');
  const text = readFileSync(path, 'utf8');
  const out: Dotenv = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim().replace(/^"|"$/g, '');
    if (k) out[k] = v;
  }
  cached = out;
  return out;
}

export function pgEnv(): { user: string; database: string; password: string; host: string; port: number } {
  const env = loadDotenv();
  if (!env.CLAUDE_MEMORY_PG_PASSWORD)
    throw new Error('CLAUDE_MEMORY_PG_PASSWORD missing from the repo-root .env');
  return {
    user: env.CLAUDE_MEMORY_PG_USER || 'claude_memory',
    database: env.CLAUDE_MEMORY_PG_DB || 'claude_memory',
    password: env.CLAUDE_MEMORY_PG_PASSWORD,
    host: env.CLAUDE_MEMORY_PG_HOST || '127.0.0.1',
    port: Number.parseInt(env.CLAUDE_MEMORY_PG_PORT || '5438', 10),
  };
}

export const PG_ENV_KEYS = [
  'CLAUDE_MEMORY_PG_USER',
  'CLAUDE_MEMORY_PG_DB',
  'CLAUDE_MEMORY_PG_PASSWORD',
  'CLAUDE_MEMORY_PG_HOST',
  'CLAUDE_MEMORY_PG_PORT',
] as const;

/**
 * Publish the file-sourced Postgres credentials into process.env for suites
 * that shell out with `env: { ...process.env }`.
 *
 * PRECEDENCE (Phase 7 T2, INC-P2-1 failure shape): an already-set
 * CLAUDE_MEMORY_PG_* value WINS. The previous implementation overwrote
 * process.env unconditionally with the repo-root .env values, so a
 * deliberately container-pointed run would be redirected to the .env database.
 * Honouring pre-set values is what makes such a run actually container-pointed.
 *
 * Any key skipped because it was pre-set is named on stderr. Values are never
 * logged (the password is among them); only key names and the non-secret host:port.
 *
 * Default path (nothing pre-set) is byte-identical to the previous behaviour.
 */
export function exportPgEnvToProcess(): void {
  const c = pgEnv();
  const values: Record<(typeof PG_ENV_KEYS)[number], string> = {
    CLAUDE_MEMORY_PG_USER: c.user,
    CLAUDE_MEMORY_PG_DB: c.database,
    CLAUDE_MEMORY_PG_PASSWORD: c.password,
    CLAUDE_MEMORY_PG_HOST: c.host,
    CLAUDE_MEMORY_PG_PORT: String(c.port),
  };
  const skipped: string[] = [];
  for (const k of PG_ENV_KEYS) {
    const current = process.env[k];
    if (current !== undefined && current !== '') {
      skipped.push(k);
      continue;
    }
    process.env[k] = values[k];
  }
  if (skipped.length > 0) {
    console.error(
      '\n' + '!'.repeat(72) +
      '\n!! PG ENV OVERRIDE IN EFFECT: pre-set value(s) kept, NOT overwritten by' +
      '\n!!   the repo-root .env: ' + skipped.join(', ') +
      '\n!! Effective target: ' + process.env.CLAUDE_MEMORY_PG_HOST + ':' +
      process.env.CLAUDE_MEMORY_PG_PORT +
      '\n!! This run is NOT pointed at the default live target unless that matches.' +
      '\n' + '!'.repeat(72) + '\n');
  }
}

/**
 * Probe whether a Qdrant collection exists. Used as a post-drop skip-gate
 * for migration/parity tests that require source collections to be present.
 * Returns false on network failure (treat as absent — safe default).
 */
export async function qdrantCollectionExists(collection: string): Promise<boolean> {
  try {
    const env = loadDotenv();
    const url = env.QDRANT_URL || 'http://localhost:6334';
    const key = env.QDRANT_API_KEY;
    if (!key) return false;
    const res = await fetch(`${url}/collections/${encodeURIComponent(collection)}`, {
      method: 'GET',
      headers: { 'api-key': key },
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Return the subset of `collections` that Qdrant does NOT currently serve.
 *
 * Phase 7 T2: the previous skip-gate probed ONE representative collection
 * (`consolidation_cycles`) and then iterated all twelve, so a gap in any other
 * collection sailed past the gate and surfaced as a raw 404 mid-assertion
 * (`forensic_events` did exactly that). A precondition probe must cover every
 * collection the suite is about to touch, and the caller must name the missing
 * ones in the skip reason — a skip that does not say what is absent is the same
 * false green the gate exists to prevent.
 *
 * Read-only: GETs collection metadata. Never creates or mutates a collection.
 */
export async function qdrantMissingCollections(
  collections: readonly string[]
): Promise<string[]> {
  const missing: string[] = [];
  for (const c of collections) {
    if (!(await qdrantCollectionExists(c))) missing.push(c);
  }
  return missing;
}

export const STAGE_8_TABLES = [
  'audit_log',
  'forensic_events',
  'guardian_audit_log',
  'benchmark_runs',
  'benchmarks',
  'consolidation_cycles',
  'agent_identity_sessions',
  'delegation_tokens',
  'nhi_lifecycle',
  'nhi_transitions',
  'compliance_dashboard',
  'compliance_trends',
] as const;
