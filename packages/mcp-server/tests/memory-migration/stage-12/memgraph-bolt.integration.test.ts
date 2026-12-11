/**
 * Bolt round trip through neo4j-driver against a live Memgraph.
 *
 * Outside the tests, neo4j-driver is imported by three files only: scripts/self-test.ts,
 * scripts/migrations/stage-12/lib/memgraph-driver.ts and the operator command
 * src/memgraph-link-import.ts (its own live test is
 * tests/memory-migration/memgraph-link-import/). The runtime graph_* tools
 * (src/graph-tools.ts) run on the Qdrant memory_links collection and only borrow the
 * importer's pure id helpers, never a Bolt connection, so this suite goes through the
 * migration wrapper's cypher(): connect,
 * write two nodes and a relationship, read them back, delete them.
 *
 * Runs only when MEMGRAPH_URI is set (the variable memgraph-driver.ts reads), so
 * a plain `npm test` never writes to whatever happens to listen on
 * bolt://localhost:7687. With MEMGRAPH_URI set nothing is skipped: an unreachable
 * or rejecting server is a failure. The CI job `graph-integration` sets it and
 * fails if these tests did not execute.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { closeMigrationDriver, cypher } from '../../../scripts/migrations/stage-12/lib/memgraph-driver.js';

const LABEL = 'CiBoltRoundTrip';
const RUN = randomUUID();
const NODE_A = `${RUN}-a`;
const NODE_B = `${RUN}-b`;

async function deleteRunNodes(): Promise<void> {
  await cypher(`MATCH (n:${LABEL}) WHERE n.run = $run DETACH DELETE n`, { run: RUN });
}

describe.skipIf(!process.env.MEMGRAPH_URI)('Stage #12 — neo4j-driver Bolt round trip against Memgraph', () => {
  beforeAll(async () => {
    await deleteRunNodes();
  });

  afterAll(async () => {
    try {
      await deleteRunNodes();
    } finally {
      await closeMigrationDriver();
    }
  });

  it('connects over Bolt and converts a driver Integer', async () => {
    const rows = await cypher('RETURN 1 AS x');
    expect(rows).toEqual([{ x: 1 }]);
  });

  it('writes two nodes and a relationship with query parameters', async () => {
    const rows = await cypher(
      `CREATE (a:${LABEL} {node_id: $a, run: $run, name: $name})
       CREATE (b:${LABEL} {node_id: $b, run: $run})
       CREATE (a)-[r:RELATED {strength: $strength}]->(b)
       RETURN a.node_id AS a, b.node_id AS b, type(r) AS t`,
      { a: NODE_A, b: NODE_B, run: RUN, name: 'bolt "round" trip', strength: 0.75 },
    );
    expect(rows).toEqual([{ a: NODE_A, b: NODE_B, t: 'RELATED' }]);
  });

  it('reads the nodes and the relationship back in a new session', async () => {
    const nodes = await cypher(`MATCH (n:${LABEL}) WHERE n.run = $run RETURN count(n) AS c`, { run: RUN });
    expect(nodes).toEqual([{ c: 2 }]);

    const edges = await cypher(
      `MATCH (a:${LABEL} {node_id: $a})-[r:RELATED]->(b:${LABEL})
       RETURN a.name AS name, b.node_id AS b, r.strength AS strength`,
      { a: NODE_A },
    );
    expect(edges).toEqual([{ name: 'bolt "round" trip', b: NODE_B, strength: 0.75 }]);
  });

  it('deletes what it wrote', async () => {
    await deleteRunNodes();
    const left = await cypher(`MATCH (n:${LABEL}) WHERE n.run = $run RETURN count(n) AS c`, { run: RUN });
    expect(left).toEqual([{ c: 0 }]);
  });
});
