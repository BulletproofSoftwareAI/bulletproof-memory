/**
 * bulletproof-memory-memgraph-import (src/memgraph-link-import.ts), hermetic: Memgraph, Qdrant
 * and the embedder are fakes. The live round trip is
 * tests/memory-migration/memgraph-link-import/memgraph-link-import.integration.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import neo4j from 'neo4j-driver';
import {
  MEMGRAPH_LINK_NAMESPACE, EXIT_BACKEND, EXIT_CONFIG, EXIT_MISSING, EXIT_OK,
  ImportBackendError, ImportConfigError, boltGraphSource, buildPayload, derivePointId, edgeKey,
  importDestinationRefusal, linkEmbeddingText, mapRelationship, parseArgs, plainValue, runCli, runImport,
  uuid5, uuid5Id, canonicalMemoryId, httpLinkStore, quoteUnsafeIntegers, SERVER_DATA_COLLECTIONS,
  type Embedder, type ExistingLink, type GraphEdge, type GraphNodeInfo, type GraphSource, type ImportOptions,
  type LinkPoint, type LinkStore,
} from '../src/memgraph-link-import.js';
import { DERIVATION_EDGE_TYPES, ERASURE_COLLECTIONS, isImportedLink, isNonDerivationLink, linkFlow } from '../src/erasure.js';
import { MEMORY_COLLECTIONS } from '../src/memory-journal.js';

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
  function fakeDriver(edges: Array<Record<string, unknown>>, nodes: Array<Record<string, unknown>>, outside = 0) {
    const queries: Array<{ q: string; after: number }> = [];
    return {
      queries,
      session: () => ({
        async run(q: string, p: { after: ReturnType<typeof neo4j.int>; limit: ReturnType<typeof neo4j.int> }) {
          if (q.includes('count(r)')) { queries.push({ q, after: NaN }); return { records: [{ get: () => neo4j.int(outside) }] }; }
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

// ── review follow-ups ───────────────────────────────────────────────────────

describe('imported links and the erasure cascade', () => {
  const derivedFromEdge = () => buildPayload({ type: 'DERIVED_FROM', props: {} }, B, A, NOW);

  it('every imported link carries the import marker; an edge\'s own inferred_from is kept', () => {
    expect(derivedFromEdge()).toMatchObject({ inferred_from: 'memgraph-import', imported_from: 'memgraph', edge_type: 'derived_from' });
    expect(buildPayload({ type: 'INFORMED', props: { inferred_from: 'similarity', auto_generated: true, evidence: 'ab12' } }, A, B, NOW))
      .toMatchObject({ inferred_from: 'similarity', auto_generated: true, evidence: 'ab12', imported_from: 'memgraph' });
  });

  it('the cascade predicate never follows an imported derived_from link, but still follows a native one', () => {
    const imported = derivedFromEdge();
    expect(isImportedLink(imported)).toBe(true);
    expect(isNonDerivationLink(imported)).toBe(true);
    // either marker alone is enough (an admin who strips one still gets the safe answer)
    expect(isNonDerivationLink({ ...imported, inferred_from: undefined })).toBe(true);
    expect(isNonDerivationLink({ ...imported, imported_from: undefined })).toBe(true);
    // a consolidation derived_from link (auto_generated, no evidence, no marker) is followed
    expect(isNonDerivationLink({ source_id: B, target_id: A, edge_type: 'derived_from', auto_generated: true })).toBe(false);
    // and the predicate sees the type cascading_delete would otherwise follow
    expect(linkFlow(imported)).toEqual({ from: A, to: B, type: 'derived_from' });
    expect(DERIVATION_EDGE_TYPES.has(linkFlow(imported)!.type)).toBe(true);
  });
});

describe('memory ids are stored the way the server stores link ends', () => {
  it('canonicalMemoryId: a UUID in any accepted spelling becomes lower-case hyphenated; other ids stay', () => {
    expect(canonicalMemoryId(A.toUpperCase())).toBe(A);
    expect(canonicalMemoryId(`{${B}}`)).toBe(B);
    expect(canonicalMemoryId(C.replace(/-/g, ''))).toBe(C);
    expect(canonicalMemoryId('mem-Alpha_1')).toBe('mem-Alpha_1');
  });

  it('apply writes canonical source_id/target_id and derives the uuid5 from them', async () => {
    const store = new FakeStore();
    store.memories = new Set([A, B]);
    const r = await runImport(fakeGraph([edge('1', 'RELATED', A.toUpperCase(), `{${B}}`), edge('2', 'RELATED', 'Named-Node', A)]), store, fakeEmbedder(), opts('apply'));
    expect(r.exitCode).toBe(EXIT_OK);
    expect(store.points.get(uuid5Id(A, 'related', B))!.payload).toMatchObject({ source_id: A, target_id: B });
    expect(store.points.get(uuid5Id('Named-Node', 'related', A))!.payload).toMatchObject({ source_id: 'Named-Node', target_id: A });
    expect(r.mapping[0]).toMatchObject({ source_id: A, target_id: B });
  });
});

describe('MEMGRAPH_URI routing schemes', () => {
  it('refuses neo4j://, neo4j+s:// and neo4j+ssc:// (with or without credentials); accepts the direct Bolt schemes', () => {
    for (const scheme of ['neo4j', 'neo4j+s', 'neo4j+ssc']) {
      expect(importDestinationRefusal({ MEMGRAPH_URI: `${scheme}://127.0.0.1:7687` })).toMatch(/routing URIs are refused/);
      expect(importDestinationRefusal({ MEMGRAPH_URI: `${scheme}://memgraph:7687`, MEMGRAPH_PASSWORD_FILE: '/x' })).toMatch(/MEMGRAPH_URI must be/);
    }
    for (const scheme of ['bolt', 'bolt+s', 'bolt+ssc']) expect(importDestinationRefusal({ MEMGRAPH_URI: `${scheme}://memgraph:7687`, MEMGRAPH_PASSWORD_FILE: '/x' })).toBeNull();
  });

  it('runCli refuses a routing URI before connecting', async () => {
    let connected = false;
    const err: string[] = [];
    const code = await runCli(['verify'], { MEMGRAPH_URI: 'neo4j://127.0.0.1:7687' }, { out: () => {}, err: (s) => err.push(s) }, { connect: () => { connected = true; throw new Error('no'); } });
    expect(code).toBe(EXIT_CONFIG);
    expect(connected).toBe(false);
  });
});

describe('--links-collection', () => {
  it('refuses a memory or server data collection, and one listed in --memory-collections', () => {
    for (const c of ['claude_memories', 'memories_hot', 'memories_warm', 'memories_cold', 'short_term_memory', 'working_memory', 'episodes', 'learnings', 'procedures', 'trajectories', 'heuristics', 'audit_log']) {
      expect(() => parseArgs(['verify', '--links-collection', c]), c).toThrow(/memory or server data collection/);
    }
    expect(() => parseArgs(['verify', '--links-collection', 'my_mems', '--memory-collections', 'my_mems'])).toThrow(ImportConfigError);
    expect(parseArgs(['verify', '--links-collection', 'links_copy'])).toMatchObject({ linksCollection: 'links_copy' });
  });

  it('the reserved list covers every collection index.ts names apart from memory_links', () => {
    const src = readFileSync(fileURLToPath(new URL('../src/index.ts', import.meta.url)), 'utf8');
    const block = /const COLLECTIONS = \{([\s\S]*?)\n\};/.exec(src)![1]!;
    const names = [...block.matchAll(/:\s*"([A-Za-z0-9_.-]+)"/g)].map((m) => m[1]!).filter((n) => n !== 'memory_links');
    expect(names.length).toBeGreaterThan(5);
    for (const n of names) expect(SERVER_DATA_COLLECTIONS, n).toContain(n);
  });

  it('--report and --mapping must differ', () => {
    expect(() => parseArgs(['apply', '--mapping', 'm', '--report', 'm'])).toThrow(/different files/);
  });

  it('docs/CONFIGURATION.md names exactly the collections --links-collection refuses', () => {
    const doc = readFileSync(fileURLToPath(new URL('../docs/CONFIGURATION.md', import.meta.url)), 'utf8').replace(/\s+/g, ' ');
    const span = /`--links-collection NAME` \(default `memory_links`; refused: (.*?) \(the server's core collections/.exec(doc)![1]!;
    const documented = [...span.matchAll(/`([A-Za-z0-9_.-]+)`/g)].map((m) => m[1]!).sort();
    const reserved = [...new Set([...SERVER_DATA_COLLECTIONS, ...MEMORY_COLLECTIONS, ...Object.values(ERASURE_COLLECTIONS)])].sort();
    expect(documented).toEqual(reserved);
    for (const c of documented) expect(() => parseArgs(['verify', '--links-collection', c]), c).toThrow(/memory or server data collection/);
    // the doc says the advanced-feature collections are not on the list: keep that true
    expect(parseArgs(['verify', '--links-collection', 'sovereignty_zones'])).toMatchObject({ linksCollection: 'sovereignty_zones' });
  });

  it('--report and --mapping are compared as resolved paths, not strings', () => {
    expect(() => parseArgs(['apply', '--mapping', './m', '--report', 'm'])).toThrow(/different files/);
    expect(() => parseArgs(['apply', '--mapping', 'm', '--report', join(process.cwd(), 'm')])).toThrow(/different files/);
    expect(() => parseArgs(['apply', '--mapping', 'd/../m', '--report', 'm'])).toThrow(/different files/);
    expect(parseArgs(['apply', '--mapping', './m', '--report', 'm2'])).toMatchObject({ mapping: './m', report: 'm2' });
  });
});

describe('--node-label warning', () => {
  it('boltGraphSource counts the edges a label leaves out (no query without a label)', async () => {
    const withLabel = boltGraphSource((function () {
      const queries: string[] = [];
      return { queries, session: () => ({ async run(q: string) { queries.push(q); return { records: [{ get: () => neo4j.int(7) }] }; }, async close() {} }) };
    })() as never, { idProperty: 'node_id', nodeLabel: 'Memory' });
    expect(await withLabel.edgesOutsideLabel!()).toBe(7);
    const without = boltGraphSource({ session: () => { throw new Error('must not query'); } } as never, { idProperty: 'node_id', nodeLabel: null });
    expect(await without.edgesOutsideLabel!()).toBe(0);
  });

  it('runCli warns with the count of excluded edges, and records it in the report', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mg-import-label-'));
    try {
      const graph: GraphSource = { ...fakeGraph([edge('1', 'RELATED', A, B)]), edgesOutsideLabel: async () => 3 };
      const out: string[] = [];
      const err: string[] = [];
      const mapping = join(dir, 'm.jsonl');
      const code = await runCli(['--dry-run', '--node-label', 'Memory', '--mapping', mapping], {}, { out: (s) => out.push(s), err: (s) => err.push(s) }, {
        connect: () => ({ graph, store: new FakeStore(), embed: null, close: async () => {} }),
      });
      expect(code).toBe(EXIT_OK);
      expect(err).toContain('bulletproof-memory-memgraph-import: warning: --node-label Memory left out 3 Memgraph edge(s) with an endpoint without that label; they were not read, imported or checked');
      expect(JSON.parse(readFileSync(`${mapping}.report.json`, 'utf8')).counts.edges_excluded_by_label).toBe(3);

      const err2: string[] = [];
      await runCli(['--dry-run'], {}, { out: () => {}, err: (s) => err2.push(s) }, {
        connect: () => ({ graph, store: new FakeStore(), embed: null, close: async () => {} }),
      });
      expect(err2.join('\n')).not.toContain('warning');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('mapping and report files', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'mg-import-files-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('a bad --mapping or --report path is exit 2 before anything is written (or even connected)', async () => {
    for (const args of [
      ['apply', '--mapping', join(dir, 'no-such-dir', 'm.jsonl')],
      ['apply', '--mapping', join(dir, 'ok.jsonl'), '--report', join(dir, 'no-such-dir', 'r.json')],
    ]) {
      const store = new FakeStore();
      store.memories = new Set([A, B]);
      let connected = false;
      const err: string[] = [];
      const code = await runCli(args, {}, { out: () => {}, err: (s) => err.push(s) }, {
        connect: () => { connected = true; return { graph: fakeGraph([edge('1', 'RELATED', A, B)]), store, embed: fakeEmbedder(), close: async () => {} }; },
      });
      expect(code).toBe(EXIT_CONFIG);
      expect(connected).toBe(false);
      expect(store.upserts).toBe(0);
      expect(err.join('\n')).toMatch(/cannot open the mapping or report file \(ENOENT\); nothing was written/);
    }
  });

  it('refuses a symbolic link as the last path component', async () => {
    const target = join(dir, 'target');
    writeFileSync(target, 'keep');
    symlinkSync(target, join(dir, 'link.jsonl'));
    const code = await runCli(['--dry-run', '--mapping', join(dir, 'link.jsonl')], {}, { out: () => {}, err: () => {} }, {
      connect: () => ({ graph: fakeGraph([]), store: new FakeStore(), embed: null, close: async () => {} }),
    });
    expect(code).toBe(EXIT_CONFIG);
    expect(readFileSync(target, 'utf8')).toBe('keep');
  });

  it('a failure mid-apply (exit 3) leaves a mapping line for every point written, and a failure report', async () => {
    const store = new FakeStore();
    store.memories = new Set([A, B, C]);
    const realUpsert = store.upsert.bind(store);
    store.upsert = async (points) => {
      if (store.upserts >= 1) { store.upserts += 1; throw new ImportBackendError('Qdrant answered HTTP 503 to write points to memory_links'); }
      return realUpsert(points);
    };
    const graph = fakeGraph([edge('1', 'R', A, B), edge('2', 'R', B, A), edge('3', 'R', A, C), edge('4', 'R', C, A), edge('5', 'R', A, null)]);
    const mapping = join(dir, 'm.jsonl');
    const err: string[] = [];
    const code = await runCli(['apply', '--mapping', mapping, '--batch', '2'], {}, { out: () => {}, err: (s) => err.push(s) }, {
      connect: () => ({ graph, store, embed: fakeEmbedder(), close: async () => {} }), now: () => NOW,
    });
    expect(code).toBe(EXIT_BACKEND);
    expect(store.points.size).toBe(2);
    const lines = readFileSync(mapping, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => [l.memgraph_edge_id, l.action, l.point_id])).toEqual([
      ['1', 'written', uuid5Id(A, 'r', B)],
      ['2', 'written', uuid5Id(B, 'r', A)],
    ]);
    expect([...store.points.keys()].sort()).toEqual(lines.map((l) => l.point_id).sort());
    const report = JSON.parse(readFileSync(`${mapping}.report.json`, 'utf8'));
    expect(report).toMatchObject({ failed: true, exit_status: EXIT_BACKEND, written: 2, error: 'Qdrant answered HTTP 503 to write points to memory_links' });
    expect(err.join('\n')).toContain('2 point(s) were written before the failure');
  });

  /** In-memory mapping/report files; the mapping file throws EIO from its `failAt`-th write on. */
  function memFiles(failAt: number) {
    const files = new Map<string, string>();
    let mappingWrites = 0;
    const openOutput = (path: string) => {
      files.set(path, '');
      return {
        write(text: string) {
          if (path.endsWith('.jsonl') && ++mappingWrites >= failAt) throw Object.assign(new Error('io'), { code: 'EIO' });
          files.set(path, files.get(path)! + text);
        },
        close() {},
      };
    };
    const lines = (p: string) => files.get(p)!.trim().split('\n').filter((l) => l !== '').map((l) => JSON.parse(l));
    return { files, openOutput, lines };
  }

  it('a failed mapping write mid-apply: the report counts every point upserted and says mapping_complete false', async () => {
    const store = new FakeStore();
    store.memories = new Set([A, B, C]);
    const graph = fakeGraph([edge('1', 'R', A, B), edge('2', 'R', B, A), edge('3', 'R', A, C)]);
    const mem = memFiles(2); // batch 1 is recorded; batch 2 is upserted, then its mapping write fails
    const err: string[] = [];
    const code = await runCli(['apply', '--mapping', 'm.jsonl', '--batch', '1'], {}, { out: () => {}, err: (s) => err.push(s) }, {
      connect: () => ({ graph, store, embed: fakeEmbedder(), close: async () => {} }), now: () => NOW, openOutput: mem.openOutput,
    });
    expect(code).toBe(EXIT_BACKEND);
    expect(store.points.size).toBe(2); // the run stopped at the failure: batch 3 was never written
    expect(mem.lines('m.jsonl').map((l) => l.memgraph_edge_id)).toEqual(['1']);
    const report = JSON.parse(mem.files.get('m.jsonl.report.json')!);
    expect(report).toMatchObject({ failed: true, exit_status: EXIT_BACKEND, written: 2, mapping_complete: false, error: 'cannot write the mapping file (EIO)' });
    const msg = err.join('\n');
    expect(msg).toContain('2 point(s) were written before the failure; the mapping file may be incomplete (1 of them recorded)');
    expect(msg).toContain('imported_from "memgraph"');
    expect(msg).not.toContain('each has a line in the mapping file');
    // the point the mapping misses is found by its marker
    const recorded = new Set(mem.lines('m.jsonl').map((l) => l.point_id));
    const unrecorded = [...store.points].filter(([id]) => !recorded.has(id));
    expect(unrecorded).toHaveLength(1);
    expect(unrecorded[0]![1].payload).toMatchObject({ imported_from: 'memgraph' });
  });

  it('a failed mapping write after the last batch: a failure report with the full counts and mapping_complete false', async () => {
    const store = new FakeStore();
    store.memories = new Set([A, B]);
    const graph = fakeGraph([edge('1', 'R', A, B), edge('2', 'R', A, null)]);
    const mem = memFiles(2); // the written line lands; the closing lines (the dangling edge) fail
    const code = await runCli(['apply', '--mapping', 'm.jsonl'], {}, { out: () => {}, err: () => {} }, {
      connect: () => ({ graph, store, embed: fakeEmbedder(), close: async () => {} }), now: () => NOW, openOutput: mem.openOutput,
    });
    expect(code).toBe(EXIT_BACKEND);
    const report = JSON.parse(mem.files.get('m.jsonl.report.json')!);
    expect(report).toMatchObject({ failed: true, written: 1, mapping_complete: false, counts: { written: 1, dangling: 1 } });
  });

  it('control: a mapping file that never fails gives mapping_complete true', async () => {
    const store = new FakeStore();
    store.memories = new Set([A, B]);
    const mem = memFiles(Number.POSITIVE_INFINITY);
    expect(await runCli(['apply', '--mapping', 'm.jsonl', '--batch', '1'], {}, { out: () => {}, err: () => {} }, {
      connect: () => ({ graph: fakeGraph([edge('1', 'R', A, B), edge('2', 'R', B, A)]), store, embed: fakeEmbedder(), close: async () => {} }),
      openOutput: mem.openOutput,
    })).toBe(EXIT_OK);
    const report = JSON.parse(mem.files.get('m.jsonl.report.json')!);
    expect(report).toMatchObject({ mapping_complete: true, counts: { written: 2 } });
    expect(report.failed).toBeUndefined();
  });

  it('a successful apply writes the written lines first, then every other edge', async () => {
    const store = new FakeStore();
    store.memories = new Set([A, B]);
    store.points.set(Q1, { vector: [0, 0, 0, 0], payload: { source_id: A, target_id: B, relationship: 'present' } });
    const graph = fakeGraph([edge('1', 'PRESENT', A, B), edge('2', 'R', A, null), edge('3', 'R', A, B)]);
    const mapping = join(dir, 'm.jsonl');
    expect(await runCli(['apply', '--mapping', mapping], {}, { out: () => {}, err: () => {} }, {
      connect: () => ({ graph, store, embed: fakeEmbedder(), close: async () => {} }),
    })).toBe(EXIT_OK);
    const lines = readFileSync(mapping, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => [l.memgraph_edge_id, l.action])).toEqual([['3', 'written'], ['1', 'present'], ['2', 'dangling']]);
  });

  it('an existing file is truncated and keeps its mode; a new one is 0600', async () => {
    const mapping = join(dir, 'm.jsonl');
    writeFileSync(mapping, 'x'.repeat(10_000));
    chmodSync(mapping, 0o640);
    await runCli(['--dry-run', '--mapping', mapping], {}, { out: () => {}, err: () => {} }, {
      connect: () => ({ graph: fakeGraph([edge('1', 'R', A, B)]), store: new FakeStore(), embed: null, close: async () => {} }),
    });
    expect(readFileSync(mapping, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(statSync(mapping).mode & 0o777).toBe(0o640);
    expect(statSync(`${mapping}.report.json`).mode & 0o777).toBe(0o600);
  });
});

// ── Qdrant over HTTP, with a fake fetch ─────────────────────────────────────

describe('httpLinkStore', () => {
  const URL0 = 'http://qdrant.test:6333';
  const KEY = 'qk-1d2c3b4a5f6e7d8c9b0a1f2e3d4c5b6a';
  type Call = { url: string; method: string; body: string; headers: Record<string, string> };
  let calls: Call[];

  function stubFetch(answer: (c: Call, n: number) => { status: number; text: string }) {
    calls = [];
    vi.stubGlobal('fetch', async (url: string, init: { method: string; body?: string; headers: Record<string, string> }) => {
      const c: Call = { url, method: init.method, body: init.body ?? '', headers: init.headers };
      calls.push(c);
      const a = answer(c, calls.length);
      return new Response(a.text, { status: a.status });
    });
  }
  afterEach(() => { vi.unstubAllGlobals(); });

  const store = (memoryCollections: string[] = ['claude_memories']) =>
    httpLinkStore({ url: `${URL0}/`, apiKey: KEY, linksCollection: 'memory_links', memoryCollections });

  async function all<T>(it: AsyncIterable<T>): Promise<T[]> { const out: T[] = []; for await (const x of it) out.push(x); return out; }

  it('scrolls every page by next_page_offset, keeping integer ids and offsets beyond 2^53 exact', async () => {
    stubFetch((c, n) => {
      if (n === 1) return { status: 200, text: `{"result":{"points":[{"id":"${Q1}","payload":{"source_id":"${A}","target_id":"${B}","relationship":"related"}}],"next_page_offset":9007199254740993},"status":"ok"}` };
      if (n === 2) return { status: 200, text: `{"result":{"points":[{"id":9007199254740993,"payload":{"source_id":18446744073709551615,"target_id":"${A}","edge_type":"informed"}}],"next_page_offset":"${C}"}}` };
      return { status: 200, text: '{"result":{"points":[],"next_page_offset":null}}' };
    });
    const got = await all(store().scrollLinks());
    expect(got).toEqual([
      { pointId: Q1, sourceId: A, targetId: B, relationship: 'related', edgeType: undefined },
      { pointId: '9007199254740993', sourceId: '18446744073709551615', targetId: A, relationship: undefined, edgeType: 'informed' },
    ]);
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ['POST', `${URL0}/collections/memory_links/points/scroll`],
      ['POST', `${URL0}/collections/memory_links/points/scroll`],
      ['POST', `${URL0}/collections/memory_links/points/scroll`],
    ]);
    expect(calls[0]!.body).not.toContain('offset');
    expect(calls[1]!.body).toContain('"offset":9007199254740993}');
    expect(calls[2]!.body).toContain(`"offset":"${C}"}`);
    expect(JSON.parse(calls[1]!.body)).toMatchObject({ limit: 1000, with_vector: false });
    expect(calls[0]!.headers['api-key']).toBe(KEY);
  });

  it('a missing links collection (404) is no links, and collectionInfo says it does not exist', async () => {
    stubFetch(() => ({ status: 404, text: '{"status":{"error":"Not found: Collection `memory_links` doesn\'t exist!"}}' }));
    expect(await all(store().scrollLinks())).toEqual([]);
    expect(await store().collectionInfo()).toEqual({ exists: false, vectorSize: null });
  });

  it('existingMemoryIds reads in chunks of 256, skips an absent collection (404), and sends large integer ids exactly', async () => {
    const uuids = Array.from({ length: 600 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const big = '18446744073709551615'; // u64::MAX
    const tooBig = '18446744073709551616';
    stubFetch((c) => {
      if (c.url.includes('/collections/absent/')) return { status: 404, text: '{}' };
      // finds the first id of each chunk and the big integer
      const ids = (JSON.parse(quoteUnsafeIntegers(c.body)) as { ids: string[] }).ids.map(String);
      const hits = [ids[0]!, ...ids.filter((x) => x === big)];
      return { status: 200, text: `{"result":[${hits.map((h) => (/^\d+$/.test(h) ? `{"id":${h}}` : `{"id":"${h}"}`)).join(',')}]}` };
    });
    const found = await store(['absent', 'claude_memories']).existingMemoryIds([...uuids.map((u) => u.toUpperCase()), big, tooBig, 'not-an-id']);
    const toMems = calls.filter((c) => c.url.endsWith('/collections/claude_memories/points'));
    expect(calls.filter((c) => c.url.includes('/absent/'))).toHaveLength(1); // the 404 ends that collection at once
    expect(toMems.map((c) => (JSON.parse(quoteUnsafeIntegers(c.body)) as { ids: unknown[] }).ids.length)).toEqual([256, 256, 89]);
    expect(toMems[2]!.body).toContain(`,${big}]`); // a bare JSON number with every digit
    expect(calls.some((c) => c.body.includes(tooBig))).toBe(false); // above u64: never a point id
    expect(found).toEqual(new Set([uuids[0], uuids[256], uuids[512], big]));
  });

  it('never echoes an error body or a fetch error message, only the status or an errno', async () => {
    const hostile = `api-key ${KEY} rejected: internal details`;
    stubFetch(() => ({ status: 500, text: JSON.stringify({ status: { error: hostile } }) }));
    const msgs: string[] = [];
    for (const f of [() => store().collectionInfo(), () => all(store().scrollLinks()), () => store().upsert([{ id: Q1, vector: [1], payload: {} }]), () => store().existingMemoryIds([A])]) {
      try { await f(); expect.unreachable(); } catch (e) { expect(e).toBeInstanceOf(ImportBackendError); msgs.push((e as Error).message); }
    }
    expect(msgs.every((m) => /HTTP 500/.test(m))).toBe(true);
    for (const m of msgs) { expect(m).not.toContain(KEY); expect(m).not.toContain('internal details'); }

    vi.stubGlobal('fetch', async () => { throw Object.assign(new TypeError(`fetch failed ${KEY}`), { cause: { code: 'ECONNREFUSED', message: KEY } }); });
    try { await store().collectionInfo(); expect.unreachable(); } catch (e) {
      expect((e as Error).message).toBe('Qdrant is unreachable (ECONNREFUSED) during GET collection memory_links');
    }
  });

  it('quoteUnsafeIntegers leaves strings, safe numbers, negatives, fractions and exponents alone', () => {
    const text = '{"a":"x 9007199254740993 \\" 9007199254740993","b":9007199254740993,"c":-9007199254740993,"d":1.5,"e":9007199254740993e2,"f":42}';
    expect(JSON.parse(quoteUnsafeIntegers(text))).toEqual({ a: 'x 9007199254740993 " 9007199254740993', b: '9007199254740993', c: -9007199254740992, d: 1.5, e: 9007199254740993e2, f: 42 });
  });
});
