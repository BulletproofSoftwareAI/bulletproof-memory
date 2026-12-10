/**
 * bulletproof-memory-memgraph-import against a live Memgraph (Bolt) and a live Qdrant.
 *
 * The plan's done check, on a fixture: after `apply` the edge-set check passes; deleting one
 * converted point makes `verify` fail naming that edge (negative control); re-applying is
 * idempotent (the point count does not change). Driven through runCli, so the real Bolt
 * driver, Qdrant HTTP client and Ollama-protocol embedder are what runs.
 *
 * Runs only when MEMGRAPH_URI and BPM_IMPORT_IT_QDRANT_URL are both set (CI's
 * graph-integration job sets them; locally, point them at THROWAWAY containers). It never
 * touches memory_links or a memory collection: the fixture lives under a per-run node label
 * (the importer's --node-label) and two per-run collections, all removed afterwards.
 * BPM_IMPORT_IT_QDRANT_API_KEY is sent when set. Embeddings come from
 * BPM_IMPORT_IT_OLLAMA_URL (nomic-embed-text) when set, else from an in-process server that
 * speaks Ollama's /api/embeddings and returns deterministic 768-dimension vectors.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeMigrationDriver, cypher } from '../../../scripts/migrations/stage-12/lib/memgraph-driver.js';
import { runCli, uuid5Id } from '../../../src/memgraph-link-import.js';

const QDRANT_URL = (process.env.BPM_IMPORT_IT_QDRANT_URL ?? '').replace(/\/+$/, '');
const QDRANT_KEY = process.env.BPM_IMPORT_IT_QDRANT_API_KEY ?? '';
const LIVE = Boolean(process.env.MEMGRAPH_URI && QDRANT_URL);

const RUN = randomUUID().replace(/-/g, '');
const LABEL = `ImportIt_${RUN}`;
const OTHER = `ImportItOther_${RUN}`; // a node outside --node-label
const LINKS = `it_links_${RUN}`;
const MEMS = `it_mem_${RUN}`;
const DIM = 768;

const M1 = randomUUID();
const M2 = randomUUID();
const M3 = randomUUID();
const M4 = randomUUID(); // a node id with no memory behind it
const Q1 = randomUUID(); // e1's qdrant_id
const P0 = randomUUID(); // the link already in memory_links (e3)

async function q(method: string, path: string, body?: unknown): Promise<any> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (QDRANT_KEY) headers['api-key'] = QDRANT_KEY;
  const res = await fetch(`${QDRANT_URL}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok && !(method === 'DELETE' && res.status === 404)) throw new Error(`qdrant ${method} ${path}: HTTP ${res.status}`);
  return text ? JSON.parse(text) : null;
}

const count = async (c: string): Promise<number> => (await q('POST', `/collections/${c}/points/count`, { exact: true })).result.count;

function fakeVector(text: string): number[] {
  const out: number[] = [];
  for (let i = 0; out.length < DIM; i++) {
    for (const b of createHash('sha256').update(`${i}:${text}`).digest()) out.push(b / 255 - 0.5);
  }
  return out.slice(0, DIM);
}

let embedServer: Server | null = null;
let ollamaUrl = process.env.BPM_IMPORT_IT_OLLAMA_URL ?? '';
let dir = '';

function env(): Record<string, string> {
  const e: Record<string, string> = {
    MEMGRAPH_URI: process.env.MEMGRAPH_URI!,
    QDRANT_URL,
    OLLAMA_URL: ollamaUrl,
    EMBED_MODEL: 'nomic-embed-text',
  };
  if (QDRANT_KEY) e.QDRANT_API_KEY = QDRANT_KEY;
  if (process.env.MEMGRAPH_USER) e.MEMGRAPH_USER = process.env.MEMGRAPH_USER;
  if (process.env.MEMGRAPH_PASSWORD) e.MEMGRAPH_PASSWORD = process.env.MEMGRAPH_PASSWORD;
  return e;
}

async function cli(...args: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(
    [...args, '--node-label', LABEL, '--links-collection', LINKS, '--memory-collections', MEMS],
    env(),
    { out: (s) => out.push(s), err: (s) => err.push(s) },
  );
  const text = [...out, ...err].join('\n');
  if (QDRANT_KEY) expect(text).not.toContain(QDRANT_KEY);
  return { code, out, err };
}

const mappingLines = (f: string) => readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

describe.skipIf(!LIVE)('bulletproof-memory-memgraph-import: Memgraph edges -> memory_links, live', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mg-import-it-'));
    if (!ollamaUrl) {
      embedServer = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          if (req.method !== 'POST' || req.url !== '/api/embeddings') { res.writeHead(404).end(); return; }
          const { prompt } = JSON.parse(body) as { prompt: string };
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ embedding: fakeVector(prompt) }));
        });
      });
      await new Promise<void>((r) => embedServer!.listen(0, '127.0.0.1', () => r()));
      const addr = embedServer.address();
      ollamaUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    }

    // Qdrant: a links collection holding the one link that is already there (e3), and a
    // memory collection holding M1..M3 (M4 has no memory).
    for (const c of [LINKS, MEMS]) await q('PUT', `/collections/${c}`, { vectors: { size: DIM, distance: 'Cosine' } });
    await q('PUT', `/collections/${MEMS}/points?wait=true`, {
      points: [M1, M2, M3].map((id) => ({ id, vector: fakeVector(id), payload: { content: `memory ${id}` } })),
    });
    await q('PUT', `/collections/${LINKS}/points?wait=true`, {
      points: [{ id: P0, vector: fakeVector('p0'), payload: { source_id: M3, target_id: M1, relationship: 'supersedes', edge_type: 'supersedes', strength: 1 } }],
    });

    // Memgraph: five nodes (one without node_id), five edges.
    await cypher(
      `CREATE (n1:${LABEL} {node_id: $m1}), (n2:${LABEL} {node_id: $m2}), (n3:${LABEL} {node_id: $m3}),
              (n4:${LABEL} {node_id: $m4}), (x:${LABEL} {name: 'an entity, not a memory'})
       CREATE (n1)-[:RELATED {qdrant_id: $q1, strength: 0.8, created_at: '2025-06-01T00:00:00Z', source_preview: 'first', target_preview: 'second'}]->(n2)
       CREATE (n2)-[:DERIVED_FROM]->(n3)
       CREATE (n3)-[:SUPERSEDES {strength: 1}]->(n1)
       CREATE (n1)-[:MENTIONS]->(x)
       CREATE (n4)-[:RELATED]->(n1)
       CREATE (n1)-[:RELATED]->(:${OTHER} {node_id: $m2})`,
      { m1: M1, m2: M2, m3: M3, m4: M4, q1: Q1 },
    );
  }, 60_000);

  afterAll(async () => {
    try {
      if (process.env.MEMGRAPH_URI) for (const l of [LABEL, OTHER]) await cypher(`MATCH (n:${l}) DETACH DELETE n`);
    } finally {
      await closeMigrationDriver();
      if (QDRANT_URL) for (const c of [LINKS, MEMS]) await q('DELETE', `/collections/${c}`).catch(() => {});
      if (embedServer) await new Promise<void>((r) => embedServer!.close(() => r()));
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('dry-run reports what it would write and writes nothing', async () => {
    const mapping = join(dir, 'dry.jsonl');
    const r = await cli('--dry-run', '--mapping', mapping);
    expect(r.code).toBe(0);
    expect(r.out[0]).toMatch(/memgraph_edges=5 convertible=4 present=1 to_write=3 written=0 duplicates=0 dangling=1 conflicts=0 nodes_without_memory_id=1 memory_ids_without_memory=1/);
    expect(await count(LINKS)).toBe(1);
    expect(mappingLines(mapping).map((m) => m.action).sort()).toEqual(['dangling', 'present', 'would_write', 'would_write', 'would_write']);
    // the edge to the node outside the label is left out, counted and warned about
    const excluded = JSON.parse(readFileSync(`${mapping}.report.json`, 'utf8')).counts.edges_excluded_by_label;
    expect(excluded).toBeGreaterThanOrEqual(1);
    expect(r.err.join('\n')).toContain(`warning: --node-label ${LABEL} left out ${excluded} Memgraph edge(s)`);
  }, 60_000);

  it('verify fails before apply, naming the three missing edges', async () => {
    const r = await cli('verify');
    expect(r.code).toBe(1);
    const missing = r.out.filter((l) => l.startsWith('missing ')).map((l) => l.replace(/ \(memgraph edge \d+\)$/, '')).sort();
    expect(missing).toEqual([
      `missing ${M1} -[related]-> ${M2}`,
      `missing ${M2} -[derived_from]-> ${M3}`,
      `missing ${M4} -[related]-> ${M1}`,
    ].sort());
    expect(r.out.at(-1)).toMatch(/edge-set check FAILED: 3 of 4/);
  }, 60_000);

  it('apply writes the missing edges and the edge-set check passes', async () => {
    const mapping = join(dir, 'apply.jsonl');
    const r = await cli('apply', '--mapping', mapping);
    expect(r.code, r.err.join('\n')).toBe(0);
    expect(r.out.at(-1)).toMatch(/edge-set check passed: 4 of 4 convertible Memgraph edges .*1 dangling edge/);
    expect(await count(LINKS)).toBe(4);

    // e1 kept its qdrant_id and its properties; e2 got the uuid5; e3 was not rewritten.
    const got = await q('POST', `/collections/${LINKS}/points`, { ids: [Q1, uuid5Id(M2, 'derived_from', M3), P0], with_payload: true, with_vector: true });
    const byId = new Map<string, any>(got.result.map((p: any) => [p.id, p]));
    expect(byId.get(Q1).payload).toMatchObject({
      source_id: M1, target_id: M2, relationship: 'related', edge_type: 'related', strength: 0.8,
      created_at: '2025-06-01T00:00:00Z', source_preview: 'first', target_preview: 'second',
      imported_from: 'memgraph', memgraph_relationship_type: 'RELATED', inferred_from: 'memgraph-import',
    });
    expect(byId.get(Q1).vector).toHaveLength(DIM);
    expect(byId.get(uuid5Id(M2, 'derived_from', M3)).payload).toMatchObject({ source_id: M2, target_id: M3, relationship: 'derived_from', strength: 1 });
    expect(byId.get(P0).payload.imported_from).toBeUndefined();

    const lines = mappingLines(mapping);
    expect(lines.filter((m) => m.action === 'written')).toHaveLength(3);
    expect(lines.find((m) => m.action === 'present')).toMatchObject({ source_id: M3, target_id: M1, relationship: 'supersedes', point_id: P0 });
    expect(lines.find((m) => m.action === 'dangling')).toMatchObject({ source_id: M1, target_id: null, memgraph_type: 'MENTIONS' });

    const report = JSON.parse(readFileSync(`${mapping}.report.json`, 'utf8'));
    expect(report.counts).toMatchObject({ written: 3, present: 1, dangling: 1, nodes_without_memory_id: 1, memory_ids_without_memory: 1, missing: 0 });
    expect(report.nodes_without_memory_id[0]).toMatchObject({ labels: [LABEL], propertyKeys: ['name'], reason: 'has no node_id' });
    expect(report.memory_ids_without_memory).toEqual([{ memory_id: M4, edges: 1 }]);
  }, 60_000);

  it('verify passes after apply', async () => {
    const r = await cli('verify');
    expect(r.code).toBe(0);
    expect(r.out.at(-1)).toMatch(/edge-set check passed: 4 of 4/);
  }, 60_000);

  it('re-applying is idempotent: nothing written, point count unchanged', async () => {
    const before = await count(LINKS);
    const r = await cli('apply', '--mapping', join(dir, 'again.jsonl'));
    expect(r.code).toBe(0);
    expect(r.out[0]).toMatch(/present=4 to_write=0 written=0/);
    expect(await count(LINKS)).toBe(before);
  }, 60_000);

  it('negative control: with one converted point deleted, verify fails naming that edge', async () => {
    const gone = uuid5Id(M2, 'derived_from', M3);
    await q('POST', `/collections/${LINKS}/points/delete?wait=true`, { points: [gone] });
    expect(await count(LINKS)).toBe(3);
    const r = await cli('verify');
    expect(r.code).toBe(1);
    const missing = r.out.filter((l) => l.startsWith('missing '));
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatch(new RegExp(`^missing ${M2} -\\[derived_from\\]-> ${M3} \\(memgraph edge \\d+\\)$`));
    expect(r.out.at(-1)).toMatch(/edge-set check FAILED: 1 of 4/);

    // and apply puts it back
    const again = await cli('apply', '--mapping', join(dir, 'restore.jsonl'));
    expect(again.code).toBe(0);
    expect(again.out[0]).toMatch(/to_write=1 written=1/);
    expect(await count(LINKS)).toBe(4);
  }, 60_000);
});
