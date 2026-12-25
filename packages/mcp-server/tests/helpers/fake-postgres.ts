// The cold tier (memory.memories_cold) in memory, for tests of the whole server: mock "pg" with `fakePostgres().module`.
//
// The conditions of a statement are read from its text and applied one by one, so a condition that is taken out of a
// statement changes what the statement does here too. A condition this file does not know is an error in a write.
type Json = Record<string, any>;
export interface Row { content: string | null; payload: Json }
export interface FakePostgres {
  rows: Map<string, Row>;
  calls: Array<{ sql: string; params: any[] }>;
  /** Called before a statement is applied, to change something in between. */
  before: ((sql: string, params: any[]) => void) | null;
  /** Answers of the statements for other tables. */
  other: ((sql: string, params: any[]) => Json[]) | null;
  /** The statements that get no answer. As in pg, one ends only by the pool's query_timeout (here at once), else never. */
  hang: ((sql: string) => boolean) | null;
  /** The settings of every pool that was made. */
  pools: Json[];
  query: (sql: string, params?: any[]) => Promise<{ rows: Json[]; rowCount: number }>;
  module: Json;
}
/** Settings with which the server asks it; the host does not exist, and nothing connects to it. */
export const PG_SETTINGS = { CLAUDE_MEMORY_PG_HOST: "postgres.invalid", CLAUDE_MEMORY_PG_USER: "u", CLAUDE_MEMORY_PG_DB: "d", CLAUDE_MEMORY_PG_PASSWORD: "p" };

const text = (r: Row): string | null => r.content ?? r.payload.content ?? null;
type Condition = (m: RegExpExecArray, id: string, r: Row, p: any[]) => boolean;
const CONDITIONS: Array<[RegExp, Condition]> = [
  [/^qdrant_id = \$(\d+)$/, (m, id, _r, p) => id === p[+m[1] - 1]],
  [/^qdrant_id = ANY\(\$(\d+)::text\[\]\)$/, (m, id, _r, p) => p[+m[1] - 1].includes(id)],
  [/^qdrant_id >= \$(\d+)$/, (m, id, _r, p) => id >= p[+m[1] - 1]],
  [/^payload \?\| \$(\d+)::text\[\]$/, (m, _id, r, p) => p[+m[1] - 1].some((k: string) => k in r.payload)],
  [/^payload->>'(\w+)' = \$(\d+)$/, (m, _id, r, p) => r.payload[m[1]] === p[+m[2] - 1]],
  [/^payload->>'(\w+)' = '(\w+)'$/, (m, _id, r) => r.payload[m[1]] === m[2]],
  [/^payload \? '(\w+)'$/, (m, _id, r) => m[1] in r.payload],
  [/^NOT \(payload \? '(\w+)'\)$/, (m, _id, r) => !(m[1] in r.payload)],
  [/^coalesce\(payload->>'status', ''\) NOT IN \('superseded', 'retired'\)$/, (_m, _id, r) => !["superseded", "retired"].includes(r.payload.status)],
  [/^coalesce\(content, payload->>'content'\) IS NOT DISTINCT FROM \$(\d+)::text$/, (m, _id, r, p) => text(r) === p[+m[1] - 1]],
];

export function fakePostgres(): FakePostgres {
  const rows = new Map<string, Row>();
  const without = (payload: Json, keys: string[]): Json => Object.fromEntries(Object.entries(payload).filter(([k]) => !keys.includes(k)));
  const pg: FakePostgres = {
    rows, calls: [], before: null, other: null, hang: null, pools: [], module: {},
    query: async (sql, params = []) => {
      pg.calls.push({ sql, params });
      pg.before?.(sql, params);
      const answer = (out: Json[]) => ({ rows: out, rowCount: out.length });
      const write = /^\s*(UPDATE|DELETE FROM) memory\.memories_cold/.exec(sql)?.[1];
      if (!write && !/^\s*SELECT [^]*FROM memory\.memories_cold/.test(sql)) return answer(pg.other?.(sql, params) ?? []);
      const where = /\bWHERE ([^]*?)(?= RETURNING| ORDER BY| LIMIT|$)/.exec(sql)?.[1].trim() ?? "";
      const known = where.split(" OR ").map((any) => any.split(" AND ").map((c) => {
        for (const [re, test] of CONDITIONS) { const m = re.exec(c.trim()); if (m) return (id: string, r: Row) => test(m, id, r, params); }
        return null;
      }));
      if (known.flat().includes(null)) { if (write) throw new Error(`fake Postgres: unknown condition in ${where}`); return answer([]); }
      const hit = [...rows].filter(([id, r]) => known.some((all) => all.every((c) => c!(id, r)))).sort(([a], [b]) => (a < b ? -1 : 1));
      if (write === "DELETE FROM") for (const [id] of hit) rows.delete(id);
      if (write === "UPDATE") {
        const removed = /SET payload = payload - \$(\d)::text\[\]/.exec(sql);
        for (const [, r] of hit) {
          if (/SET payload = payload \|\| \$2::jsonb/.test(sql)) r.payload = { ...r.payload, ...JSON.parse(params[1]) };
          else if (removed) r.payload = without(r.payload, params[+removed[1] - 1]);
          else if (/SET payload = \(\(CASE/.test(sql)) r.payload = { ...without(r.payload, [...params[1], ...(r.payload.status === "retired" ? ["status"] : [])]), ...JSON.parse(params[2]) };
          else if (/SET content = \$3, payload = \$4::jsonb/.test(sql)) { r.content = params[2]; r.payload = JSON.parse(params[3]); }
          else throw new Error(`fake Postgres: unknown update ${sql}`);
        }
      }
      return answer(hit.map(([id, r]) => ({ id, qdrant_id: id, content: r.content, stored: r.payload.content ?? null, payload: structuredClone(r.payload) })));
    },
  };
  const ask = (config: Json) => (sql: string, params?: any[]): Promise<{ rows: Json[]; rowCount: number }> => {
    if (!pg.hang?.(sql)) return pg.query(sql, params);
    pg.calls.push({ sql, params: params ?? [] });
    return new Promise((_, no) => { if (config.query_timeout > 0) setTimeout(() => no(new Error("Query read timeout")), 5); });
  };
  class Pool {
    query: ReturnType<typeof ask>;
    connect: () => Promise<Json>;
    constructor(config: Json = {}) {
      pg.pools.push(config); this.query = ask(config);
      this.connect = async () => ({ query: ask(config), release: () => {}, on: () => {} });
    }
    on() { return this; }
    end = async () => {};
  }
  pg.module = { Pool, default: { Pool } };
  return pg;
}
