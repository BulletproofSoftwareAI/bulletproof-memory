/**
 * bulletproof-memory-memgraph-import (src/memgraph-link-import.ts), hermetic: Memgraph, Qdrant
 * and the embedder are fakes. The live round trip is
 * tests/memory-migration/memgraph-link-import/memgraph-link-import.integration.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import neo4j from 'neo4j-driver';
import {
  MEMGRAPH_LINK_NAMESPACE, EXIT_BACKEND, EXIT_CONFIG, EXIT_MISSING, EXIT_OK,
  ImportBackendError, ImportConfigError, boltGraphSource, buildPayload, derivePointId, edgeKey,
  importDestinationRefusal, linkEmbeddingText, mapRelationship, parseArgs, plainValue, runCli, runImport,
  uuid5, uuid5Id,
  type Embedder, type ExistingLink, type GraphEdge, type GraphNodeInfo, type GraphSource, type ImportOptions,
  type LinkPoint, type LinkStore,
} from '../src/memgraph-link-import.js';

// ── fakes ───────────────────────────────────────────────────────────────────

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const Q1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function edge(id: string, type: string, s: string | null, t: string | null, props: Record<string, unknown> = {}): GraphEdge {
  const e: GraphEdge = { edgeId: id, type, props, sourceNode: `n-${s}`, targetNode: `n-${t}`, sourceMemoryId: s, targetMemoryId: t };
  if (s === null) e.sourceIdProblem = 'has no node_id';
  if (t === null) e.targetIdProblem = 'has no node_id';
  return e;
}

function fakeGraph(edges: GraphEdge[], nodes: GraphNodeInfo[] = []): GraphSource {
  return {
    async *edges() { yield* edges; },
    async *nodesWithoutMemoryId() { yield* nodes; },
  };
}

class FakeStore implements LinkStore {
  points = new Map<string, { vector: number[]; payload: Record<string, unknown> }>();
  memories = new Set<string>();
  exists = true;
  vectorSize: number | null = 4;
  upserts = 0;
  async collectionInfo() { return { exists: this.exists, vectorSize: this.vectorSize }; }
  async *scrollLinks(): AsyncIterable<ExistingLink> {
    for (const [id, p] of this.points) {
      yield { pointId: id, sourceId: p.payload.source_id, targetId: p.payload.target_id, relationship: p.payload.relationship, edgeType: p.payload.edge_type };
    }
  }
  async upsert(points: LinkPoint[]) {
    this.upserts += 1;
    for (const p of points) this.points.set(p.id, { vector: p.vector, payload: p.payload });
  }
  async existingMemoryIds(ids: string[]) {
    return new Set(ids.map((i) => i.toLowerCase()).filter((i) => this.memories.has(i)));
  }
}

function fakeEmbedder(dim = 4): Embedder & { calls: string[] } {
  const calls: string[] = [];
  const f = (async (text: string) => { calls.push(text); return Array.from({ length: dim }, (_, i) => (text.length + i) / 100); }) as Embedder & { calls: string[] };
  f.calls = calls;
  return f;
}

const NOW = '2026-12-10T00:00:00.000Z';
function opts(mode: ImportOptions['mode'], extra: Partial<ImportOptions> = {}): ImportOptions {
  return { mode, linksCollection: 'memory_links', idProperty: 'node_id', nodeLabel: null, memoryCheck: true, batch: 2, now: () => NOW, ...extra };
}

// ── ids ─────────────────────────────────────────────────────────────────────

describe('point ids', () => {
  it('uuid5 matches the RFC 4122 reference value', () => {
    expect(uuid5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8')).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2');
  });

  it('the namespace is uuid5(NAMESPACE_URL, the documented URL)', () => {
    expect(uuid5('https://github.com/BulletproofSoftwareAI/bulletproof-memory/memgraph-link-import', '6ba7b811-9dad-11d1-80b4-00c04fd430c8'))
      .toBe(MEMGRAPH_LINK_NAMESPACE);
  });

  it('uuid5 ids are deterministic and depend on every part of the identity', () => {
    // python3: uuid.uuid5(uuid.UUID(MEMGRAPH_LINK_NAMESPACE), 'a|related|b')
    expect(uuid5Id('a', 'related', 'b')).toBe('73838619-5324-549c-b796-04ec51af06f1');
    expect(uuid5Id('a', 'related', 'b')).toBe(uuid5Id('a', 'related', 'b'));
    expect(new Set([uuid5Id('a', 'related', 'b'), uuid5Id('b', 'related', 'a'), uuid5Id('a', 'derived_from', 'b')]).size).toBe(3);
  });

  it('qdrant_id wins when it is a UUID, in canonical lower case', () => {
    expect(derivePointId(Q1.toUpperCase(), A, 'related', B)).toEqual({ id: Q1, idSource: 'qdrant_id' });
  });

  it('falls back to the uuid5 when qdrant_id is absent or not a UUID', () => {
    const u = { id: uuid5Id(A, 'related', B), idSource: 'uuid5' };
    expect(derivePointId(undefined, A, 'related', B)).toEqual(u);
    expect(derivePointId('not-a-uuid', A, 'related', B)).toEqual(u);
    expect(derivePointId(42, A, 'related', B)).toEqual(u);
  });
});

describe('relationship mapping and payload', () => {
  it('maps Memgraph relationship types to lower case', () => {
    expect(mapRelationship('RELATED')).toBe('related');
    expect(mapRelationship('DERIVED_FROM')).toBe('derived_from');
    expect(mapRelationship('Supersedes')).toBe('supersedes');
  });

  it('embeds the text the server embeds for a link', () => {
    expect(linkEmbeddingText(A, 'related', B)).toBe(`${A} related ${B}`);
  });

  it('builds the server payload shape, carrying the edge properties except qdrant_id', () => {
    const p = buildPayload(
      { type: 'RELATED', props: { qdrant_id: Q1, strength: 0.4, created_at: '2025-01-01T00:00:00Z', source_preview: 'pa', target_preview: 'pb', relationship: 'WRONG', inferred_from: 'similarity' } },
      A, B, NOW,
    );
    expect(p).toEqual({
      source_preview: 'pa', target_preview: 'pb', inferred_from: 'similarity',
      source_id: A, target_id: B, relationship: 'related', edge_type: 'related', strength: 0.4,
      created_at: '2025-01-01T00:00:00Z', imported_from: 'memgraph', memgraph_relationship_type: 'RELATED', imported_at: NOW,
    });
  });

  it('defaults strength to 1.0 and created_at to the import time', () => {
    const p = buildPayload({ type: 'DERIVED_FROM', props: { strength: 'high' } }, A, B, NOW);
    expect(p.strength).toBe(1.0);
    expect(p.created_at).toBe(NOW);
    expect(p.relationship).toBe('derived_from');
  });

  it('converts Bolt values to plain JSON values', () => {
    expect(plainValue(neo4j.int(7))).toBe(7);
    expect(plainValue(neo4j.int('9007199254740993'))).toBe('9007199254740993');
    expect(plainValue(new neo4j.types.Date(2026, 12, 10))).toBe('2026-12-10');
    expect(plainValue({ a: [neo4j.int(1), 'x', null], b: Number.NaN })).toEqual({ a: [1, 'x'] });
    expect(plainValue(null)).toBeUndefined();
  });
});

// ── plan / apply / verify ───────────────────────────────────────────────────

describe('runImport', () => {
  let store: FakeStore;
  beforeEach(() => { store = new FakeStore(); store.memories = new Set([A, B]); });

  it('writes missing edges with the derived ids, vectors and payloads', async () => {
    const graph = fakeGraph([edge('1', 'RELATED', A, B, { qdrant_id: Q1 }), edge('2', 'DERIVED_FROM', B, A)]);
    const embed = fakeEmbedder();
    const r = await runImport(graph, store, embed, opts('apply'));
    expect(r.exitCode).toBe(EXIT_OK);
    expect([...store.points.keys()].sort()).toEqual([Q1, uuid5Id(B, 'derived_from', A)].sort());
    expect(store.points.get(Q1)!.payload).toMatchObject({ source_id: A, target_id: B, relationship: 'related', edge_type: 'related' });
    expect(embed.calls).toEqual([`${A} related ${B}`, `${B} derived_from ${A}`]);
    expect(r.report.counts).toMatchObject({ memgraph_edges: 2, convertible_edges: 2, to_write: 2, written: 2, present: 0, missing: 0 });
    expect(r.mapping.map((m) => [m.memgraph_edge_id, m.action, m.id_source])).toEqual([['1', 'written', 'qdrant_id'], ['2', 'written', 'uuid5']]);
  });

  it('skips an edge already in memory_links (relationship compared after mapping, ids in canonical form)', async () => {
    store.points.set('99999999-9999-4999-8999-999999999999', { vector: [0, 0, 0, 0], payload: { source_id: A.toUpperCase(), target_id: B, relationship: 'RELATED' } });
    store.points.set('88888888-8888-4888-8888-888888888888', { vector: [0, 0, 0, 0], payload: { source_id: B, target_id: A, edge_type: 'supersedes' } });
    const graph = fakeGraph([edge('1', 'RELATED', A, B), edge('2', 'SUPERSEDES', B, A)]);
    const embed = fakeEmbedder();
    const r = await runImport(graph, store, embed, opts('apply'));
    expect(r.exitCode).toBe(EXIT_OK);
    expect(store.points.size).toBe(2);
    expect(store.upserts).toBe(0);
    expect(embed.calls).toEqual([]);
    expect(r.mapping.map((m) => [m.action, m.point_id])).toEqual([
      ['present', '99999999-9999-4999-8999-999999999999'],
      ['present', '88888888-8888-4888-8888-888888888888'],
    ]);
  });

  it('is idempotent: a second apply writes nothing', async () => {
    const graph = fakeGraph([edge('1', 'RELATED', A, B), edge('2', 'RELATED', B, A, { qdrant_id: Q1 })]);
    await runImport(graph, store, fakeEmbedder(), opts('apply'));
    const before = new Map(store.points);
    const upserts = store.upserts;
    const r2 = await runImport(graph, store, fakeEmbedder(), opts('apply'));
    expect(r2.exitCode).toBe(EXIT_OK);
    expect(store.upserts).toBe(upserts);
    expect(store.points).toEqual(before);
    expect(r2.report.counts).toMatchObject({ present: 2, to_write: 0, written: 0 });
  });

  it('writes one point for two Memgraph edges that are the same link', async () => {
    const graph = fakeGraph([edge('1', 'RELATED', A, B), edge('2', 'related', A, B)]);
    const r = await runImport(graph, store, fakeEmbedder(), opts('apply'));
    expect(store.points.size).toBe(1);
    expect(r.report.counts.duplicates).toBe(1);
    expect(r.mapping[1]).toMatchObject({ action: 'duplicate', point_id: r.mapping[0]!.point_id });
  });

  it('reports dangling edges and nodes without a memory id, and never writes them', async () => {
    const lonely: GraphNodeInfo = { nodeId: '77', labels: ['Entity'], propertyKeys: ['name'], reason: 'has no node_id' };
    const graph = fakeGraph([edge('1', 'RELATED', A, B), edge('2', 'MENTIONS', A, null)], [lonely]);
    const r = await runImport(graph, store, fakeEmbedder(), opts('apply'));
    expect(r.exitCode).toBe(EXIT_OK); // a dangling edge cannot be a link: reported, not a missing link
    expect(store.points.size).toBe(1);
    expect(r.report.dangling_edges).toEqual([
      { memgraph_edge_id: '2', memgraph_type: 'MENTIONS', source_node: `n-${A}`, target_node: 'n-null', source_id: A, target_id: null, reason: 'target has no node_id' },
    ]);
    expect(r.report.nodes_without_memory_id).toEqual([lonely]);
    expect(r.mapping[1]).toMatchObject({ action: 'dangling', point_id: null, reason: 'target has no node_id' });
    expect(r.report.counts).toMatchObject({ dangling: 1, nodes_without_memory_id: 1, convertible_edges: 1 });
  });

  it('reports memory ids that match no memory, and still converts their edges', async () => {
    const graph = fakeGraph([edge('1', 'RELATED', A, C), edge('2', 'RELATED', C, B)]);
    const r = await runImport(graph, store, fakeEmbedder(), opts('apply'));
    expect(store.points.size).toBe(2);
    expect(r.report.memory_ids_without_memory).toEqual([{ memory_id: C, edges: 2 }]);
    const r2 = await runImport(graph, store, null, opts('verify', { memoryCheck: false }));
    expect(r2.report.memory_ids_without_memory).toEqual([]);
  });

  it('never overwrites a point that holds a different link: qdrant_id taken -> uuid5; both taken -> conflict', async () => {
    store.points.set(Q1, { vector: [0, 0, 0, 0], payload: { source_id: C, target_id: C, relationship: 'related' } });
    const r = await runImport(fakeGraph([edge('1', 'RELATED', A, B, { qdrant_id: Q1 })]), store, fakeEmbedder(), opts('apply'));
    expect(r.mapping[0]).toMatchObject({ action: 'written', id_source: 'uuid5', point_id: uuid5Id(A, 'related', B) });
    expect(store.points.get(Q1)!.payload.source_id).toBe(C);

    const s2 = new FakeStore();
    s2.points.set(Q1, { vector: [0, 0, 0, 0], payload: { source_id: C, target_id: C, relationship: 'related' } });
    s2.points.set(uuid5Id(A, 'related', B), { vector: [0, 0, 0, 0], payload: { source_id: C, target_id: B, relationship: 'x' } });
    const r2 = await runImport(fakeGraph([edge('1', 'RELATED', A, B, { qdrant_id: Q1 })]), s2, fakeEmbedder(), opts('apply'));
    expect(r2.exitCode).toBe(EXIT_MISSING);
    expect(r2.report.conflicts).toHaveLength(1);
    expect(r2.report.missing).toEqual([{ memgraph_edge_id: '1', source_id: A, relationship: 'related', target_id: B, point_id: null }]);
  });

  it('verify passes when every edge is present and fails naming a missing one', async () => {
    const graph = fakeGraph([edge('1', 'RELATED', A, B), edge('2', 'DERIVED_FROM', B, A)]);
    await runImport(graph, store, fakeEmbedder(), opts('apply'));
    expect((await runImport(graph, store, null, opts('verify'))).exitCode).toBe(EXIT_OK);
    store.points.delete(uuid5Id(B, 'derived_from', A));
    const v = await runImport(graph, store, null, opts('verify'));
    expect(v.exitCode).toBe(EXIT_MISSING);
    expect(v.report.missing).toEqual([{ memgraph_edge_id: '2', source_id: B, relationship: 'derived_from', target_id: A, point_id: uuid5Id(B, 'derived_from', A) }]);
  });

  it('dry-run writes nothing and embeds nothing', async () => {
    const embed = fakeEmbedder();
    const r = await runImport(fakeGraph([edge('1', 'RELATED', A, B)]), store, embed, opts('dry-run'));
    expect(r.exitCode).toBe(EXIT_OK);
    expect(store.upserts).toBe(0);
    expect(embed.calls).toEqual([]);
    expect(r.mapping[0]).toMatchObject({ action: 'would_write', point_id: uuid5Id(A, 'related', B) });
  });

  it('apply refuses a missing collection and an embedding of the wrong size', async () => {
    store.exists = false;
    await expect(runImport(fakeGraph([edge('1', 'RELATED', A, B)]), store, fakeEmbedder(), opts('apply'))).rejects.toBeInstanceOf(ImportConfigError);
    store.exists = true;
    await expect(runImport(fakeGraph([edge('1', 'RELATED', A, B)]), store, fakeEmbedder(3), opts('apply'))).rejects.toThrow(/3 dimensions/);
    expect(store.points.size).toBe(0);
  });

  it('writes in batches of --batch', async () => {
    const graph = fakeGraph([edge('1', 'R', A, B), edge('2', 'R', B, A), edge('3', 'R', A, C), edge('4', 'R', C, A), edge('5', 'R', B, C)]);
    await runImport(graph, store, fakeEmbedder(), opts('apply', { batch: 2 }));
    expect(store.upserts).toBe(3);
    expect(store.points.size).toBe(5);
  });

  it('edgeKey compares ids in canonical form', () => {
    expect(edgeKey(A.toUpperCase(), 'related', `{${B}}`)).toBe(edgeKey(A, 'related', B));
  });
});

// ── Bolt source paging, with a fake driver ───────────────────────────────────

describe('boltGraphSource', () => {
  function fakeDriver(edges: Array<Record<string, unknown>>, nodes: Array<Record<string, unknown>>) {
    const queries: Array<{ q: string; after: number }> = [];
    return {
      queries,
      session: () => ({
        async run(q: string, p: { after: ReturnType<typeof neo4j.int>; limit: ReturnType<typeof neo4j.int> }) {
          const after = p.after.toNumber();
          const limit = p.limit.toNumber();
          queries.push({ q, after });
          const rows = (q.includes('-[r]->') ? edges.filter((e) => (e.rid as number) > after) : nodes.filter((n) => (n.nid as number) > after)).slice(0, limit);
          return { records: rows.map((r) => ({ get: (k: string) => { const v = r[k]; return typeof v === 'number' ? neo4j.int(v) : v; } })) };
        },
        async close() {},
      }),
    };
  }

  it('pages by id, reports endpoints without a usable memory id, and lists such nodes', async () => {
    const edges = [
      { rid: 1, type: 'RELATED', props: { strength: 0.5, qdrant_id: Q1 }, aid: 10, bid: 11, amid: A, bmid: B },
      { rid: 2, type: 'RELATED', props: {}, aid: 10, bid: 12, amid: A, bmid: null },
      { rid: 5, type: 'RELATED', props: {}, aid: 12, bid: 10, amid: 7, bmid: A },
    ];
    const nodes = [{ nid: 10, labels: ['Memory'], keys: ['node_id'], mid: A }, { nid: 12, labels: ['Entity'], keys: ['name'], mid: null }];
    const d = fakeDriver(edges, nodes);
    const src = boltGraphSource(d as never, { idProperty: 'node_id', nodeLabel: 'Memory', pageSize: 2 });
    const got: GraphEdge[] = [];
    for await (const e of src.edges()) got.push(e);
    expect(got.map((e) => [e.edgeId, e.sourceMemoryId, e.targetMemoryId, e.sourceIdProblem, e.targetIdProblem])).toEqual([
      ['1', A, B, undefined, undefined],
      ['2', A, null, undefined, 'has no node_id'],
      ['5', null, A, 'node_id is not a non-empty string', undefined],
    ]);
    expect(got[0]!.props).toEqual({ strength: 0.5, qdrant_id: Q1 });
    expect(d.queries.filter((q) => q.q.includes('-[r]->')).map((q) => q.after)).toEqual([-1, 2]);
    expect(d.queries[0]!.q).toContain('(a:`Memory`)-[r]->(b:`Memory`)');
    expect(d.queries[0]!.q).toContain('a.`node_id`');
    const lonely: GraphNodeInfo[] = [];
    for await (const n of src.nodesWithoutMemoryId()) lonely.push(n);
    expect(lonely).toEqual([{ nodeId: '12', labels: ['Entity'], propertyKeys: ['name'], reason: 'has no node_id' }]);
  });

  it('refuses a property or label that is not a plain identifier', () => {
    expect(() => boltGraphSource({} as never, { idProperty: 'x` OR 1=1', nodeLabel: null })).toThrow(ImportConfigError);
    expect(() => boltGraphSource({} as never, { idProperty: 'node_id', nodeLabel: 'Memory)-[' })).toThrow(ImportConfigError);
  });
});

// ── where credentials go ─────────────────────────────────────────────────────

describe('importDestinationRefusal', () => {
  it('accepts the defaults and a plain environment credential (unchecked, as the server does)', () => {
    expect(importDestinationRefusal({})).toBeNull();
    expect(importDestinationRefusal({ MEMGRAPH_URI: 'bolt://graph.example.net:7687', MEMGRAPH_PASSWORD: 'x' })).toBeNull();
  });

  it('refuses a MEMGRAPH_URI that is not Bolt or carries user info', () => {
    expect(importDestinationRefusal({ MEMGRAPH_URI: 'http://127.0.0.1:7687' })).toMatch(/MEMGRAPH_URI must be/);
    expect(importDestinationRefusal({ MEMGRAPH_URI: 'bolt://u:p@127.0.0.1:7687' })).toMatch(/MEMGRAPH_URI must be/);
  });

  it('sends a password from a file only to loopback or memgraph unless MEMGRAPH_PASSWORD_ALLOWED_HOSTS lists the host', () => {
    expect(importDestinationRefusal({ MEMGRAPH_URI: 'bolt://memgraph:7687', MEMGRAPH_PASSWORD_FILE: '/x' })).toBeNull();
    const r = importDestinationRefusal({ MEMGRAPH_URI: 'bolt://graph.example.net:7687', MEMGRAPH_PASSWORD_FILE: '/x' });
    expect(r).toMatch(/MEMGRAPH_PASSWORD_FILE is bound for a host not allowed/);
    expect(r).not.toContain('graph.example.net');
    expect(importDestinationRefusal({ MEMGRAPH_URI: 'bolt://graph.example.net:7687', MEMGRAPH_PASSWORD_FILE: '/x', MEMGRAPH_PASSWORD_ALLOWED_HOSTS: 'graph.example.net' })).toBeNull();
    expect(importDestinationRefusal({ MEMGRAPH_URI: 'bolt://graph.example.net:7687', MEMGRAPH_PASSWORD: 'x', MEMGRAPH_PASSWORD_ALLOWED_HOSTS: 'other' })).toMatch(/MEMGRAPH_PASSWORD is bound/);
  });

  it('applies the server rule to the Qdrant key', () => {
    expect(importDestinationRefusal({ QDRANT_URL: 'https://q.example.net', QDRANT_API_KEY_FILE: '/x' })).toMatch(/QDRANT_API_KEY_FILE is bound for a host not allowed/);
  });
});

// ── CLI ─────────────────────────────────────────────────────────────────────

describe('parseArgs', () => {
  it('takes exactly one mode', () => {
    expect((parseArgs(['--dry-run']) as { mode: string }).mode).toBe('dry-run');
    expect((parseArgs(['verify']) as { mode: string }).mode).toBe('verify');
    expect(() => parseArgs([])).toThrow(ImportConfigError);
    expect(() => parseArgs(['verify', 'apply'])).toThrow(ImportConfigError);
  });

  it('apply needs --mapping; values are validated', () => {
    expect(() => parseArgs(['apply'])).toThrow(/--mapping/);
    expect(parseArgs(['apply', '--mapping', 'm.jsonl', '--batch', '5', '--node-label', 'Memory', '--memory-collections', 'a,b'])).toMatchObject({
      mode: 'apply', mapping: 'm.jsonl', batch: 5, nodeLabel: 'Memory', memoryCollections: ['a', 'b'],
    });
    expect(() => parseArgs(['verify', '--batch', '0'])).toThrow(ImportConfigError);
    expect(() => parseArgs(['verify', '--links-collection', '../x'])).toThrow(ImportConfigError);
  });

  it('never echoes an unknown argument', () => {
    try { parseArgs(['verify', 's3cr3t-typed-by-mistake']); expect.unreachable(); } catch (e) {
      expect((e as Error).message).toContain('unknown argument #2');
      expect((e as Error).message).not.toContain('s3cr3t');
    }
  });
});

describe('runCli', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'mg-import-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const KEY = 'qk-7f3e9c1d2b4a6e8f0a1b2c3d4e5f6a7b';
  const PASS = 'mp-0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d';
  function capture() {
    const out: string[] = [];
    const err: string[] = [];
    return { io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) }, out, err };
  }

  it('apply writes the mapping (one line per edge) and the report, mode 0600, and prints no credential', async () => {
    const store = new FakeStore();
    store.memories = new Set([A, B]);
    const graph = fakeGraph([edge('1', 'RELATED', A, B), edge('2', 'RELATED', A, null)], [{ nodeId: '9', labels: [], propertyKeys: [], reason: 'has no node_id' }]);
    const c = capture();
    const mapping = join(dir, 'map.jsonl');
    let seen: { key?: string; pass?: string } = {};
    const code = await runCli(['apply', '--mapping', mapping], { QDRANT_API_KEY: KEY, MEMGRAPH_PASSWORD: PASS }, c.io, {
      connect: (_a, cfg) => {
        seen = { key: cfg.env.QDRANT_API_KEY, pass: cfg.env.MEMGRAPH_PASSWORD };
        return { graph, store, embed: fakeEmbedder(), close: async () => {} };
      },
      now: () => NOW,
    });
    expect(code).toBe(EXIT_OK);
    expect(seen).toEqual({ key: KEY, pass: PASS });
    const lines = readFileSync(mapping, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.action)).toEqual(['written', 'dangling']);
    expect(lines[0]).toMatchObject({ source_id: A, relationship: 'related', target_id: B, point_id: uuid5Id(A, 'related', B), id_source: 'uuid5' });
    const report = JSON.parse(readFileSync(`${mapping}.report.json`, 'utf8'));
    expect(report.counts).toMatchObject({ written: 1, dangling: 1, nodes_without_memory_id: 1, missing: 0 });
    expect(statSync(mapping).mode & 0o777).toBe(0o600);
    const all = [...c.out, ...c.err].join('\n');
    expect(all).toContain('edge-set check passed: 1 of 1');
    expect(all).toContain('dangling memgraph edge 2');
    expect(all).not.toContain(KEY);
    expect(all).not.toContain(PASS);
  });

  it('verify exits 1 and names each missing edge', async () => {
    const c = capture();
    const code = await runCli(['verify'], {}, c.io, {
      connect: () => ({ graph: fakeGraph([edge('4', 'DERIVED_FROM', A, B)]), store: new FakeStore(), embed: null, close: async () => {} }),
    });
    expect(code).toBe(EXIT_MISSING);
    expect(c.out).toContain(`missing ${A} -[derived_from]-> ${B} (memgraph edge 4)`);
    expect(c.out.at(-1)).toMatch(/edge-set check FAILED: 1 of 1/);
  });

  it('exit 3 on a backend failure, exit 2 on a refused destination before connecting', async () => {
    const c = capture();
    const failing: LinkStore = { ...new FakeStore(), collectionInfo: async () => { throw new ImportBackendError('Qdrant answered HTTP 503 to GET collection memory_links'); } } as LinkStore;
    expect(await runCli(['verify'], {}, c.io, { connect: () => ({ graph: fakeGraph([]), store: failing, embed: null, close: async () => {} }) })).toBe(EXIT_BACKEND);
    let connected = false;
    const c2 = capture();
    expect(await runCli(['verify'], { MEMGRAPH_URI: 'http://x' }, c2.io, { connect: () => { connected = true; throw new Error('no'); } })).toBe(EXIT_CONFIG);
    expect(connected).toBe(false);
  });
});
