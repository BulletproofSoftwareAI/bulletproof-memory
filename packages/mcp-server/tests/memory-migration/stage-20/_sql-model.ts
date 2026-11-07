/**
 * Stage-20 test helper: an offline model of the exported `SQL`, shared by
 * req-s20-001 (offline) and req-s20-002 (live). Not a test file itself: vitest
 * collects only `*.test.ts`.
 *
 * This is a purpose-built parser for exactly the constructs the stage-20 SQL
 * uses: CREATE SCHEMA / COMMENT ON SCHEMA / CREATE TABLE (columns, named CHECK
 * constraints, PRIMARY KEY, REFERENCES, DEFAULT, GENERATED ... STORED) / CREATE
 * INDEX / CREATE OR REPLACE VIEW over WITH-CTEs, WINDOW, FILTER, WITHIN GROUP,
 * GROUPING SETS and JOIN ... USING. ANY CONSTRUCT IT DOES NOT RECOGNISE THROWS,
 * so an edit that introduces one fails the suite instead of being skipped by it.
 *
 * The rule checkers return findings (strings) instead of asserting, so the
 * negative controls in req-s20-001 can prove that every rule is able to fail.
 */

// ------------------------------------------------------------------ lexing

/** Remove `--` comments outside string literals. */
export function stripComments(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'") {
      const j = stringEnd(sql, i);
      out += sql.slice(i, j + 1);
      i = j + 1;
    } else if (ch === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      i = nl === -1 ? sql.length : nl;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

/** Index of the closing quote of the string literal opening at `i` ('' escapes). */
function stringEnd(s: string, i: number): number {
  let j = i + 1;
  for (;;) {
    const k = s.indexOf("'", j);
    if (k === -1) throw new Error("unterminated string literal");
    if (s[k + 1] === "'") { j = k + 2; continue; }
    return k;
  }
}

/**
 * Same-length copy of `s` in which every character inside a string literal or
 * inside parentheses is replaced by a space. Depth-0 parens and quotes are kept,
 * so a regex over the mask finds only top-level tokens, at the same indexes.
 */
export function mask(s: string): string {
  let out = "";
  let depth = 0;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === "'") {
      const j = stringEnd(s, i);
      out += depth === 0 ? "'" + " ".repeat(j - i - 1) + "'" : " ".repeat(j - i + 1);
      i = j + 1;
      continue;
    }
    if (ch === '"') throw new Error("unrecognised construct: quoted identifier");
    if (ch === "(") {
      out += depth === 0 ? "(" : " ";
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth < 0) throw new Error("unbalanced parentheses");
      out += depth === 0 ? ")" : " ";
    } else {
      out += depth === 0 ? ch : " ";
    }
    i += 1;
  }
  if (depth !== 0) throw new Error("unbalanced parentheses");
  return out;
}

/** Index of the paren closing the one at `open`. */
export function matchParen(s: string, open: number): number {
  if (s[open] !== "(") throw new Error(`matchParen: no '(' at ${open}`);
  let depth = 0;
  let i = open;
  while (i < s.length) {
    const ch = s[i];
    if (ch === "'") { i = stringEnd(s, i) + 1; continue; }
    if (ch === "(") depth += 1;
    if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  throw new Error("unbalanced parentheses");
}

/** Split on a top-level separator character. */
export function splitTopLevel(s: string, sep: string): string[] {
  const m = mask(s);
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < m.length; i += 1) {
    if (m[i] === sep) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out;
}

const norm = (s: string): string => s.replace(/\s+/g, " ").trim();

// ------------------------------------------------------------------ tables

export interface ColumnModel {
  name: string;
  type: string;
  notNull: boolean;
  primaryKey: boolean;
  generated: string | null;
}

export interface TableModel {
  name: string;
  columns: ColumnModel[];
  checks: Map<string, string>;
  pk: string[];
}

function parseTable(name: string, body: string): TableModel {
  const t: TableModel = { name, columns: [], checks: new Map(), pk: [] };
  for (const rawItem of splitTopLevel(body, ",")) {
    const item = rawItem.trim();
    const con = /^CONSTRAINT\s+(\w+)\s+CHECK\s*\(/.exec(item);
    if (con) {
      const open = con[0].length - 1;
      const close = matchParen(item, open);
      if (item.slice(close + 1).trim() !== "") throw new Error(`${name}: trailing text after CHECK ${con[1]}`);
      if (t.checks.has(con[1])) throw new Error(`${name}: duplicate constraint ${con[1]}`);
      t.checks.set(con[1], item.slice(open + 1, close));
      continue;
    }
    const pk = /^PRIMARY\s+KEY\s*\(([^()]*)\)$/.exec(item);
    if (pk) {
      t.pk = pk[1].split(",").map((c) => c.trim());
      continue;
    }
    const col = /^(\w+)\s+(\w+)\b([\s\S]*)$/.exec(item);
    if (!col || /^(CONSTRAINT|UNIQUE|FOREIGN|CHECK|EXCLUDE|PRIMARY)$/i.test(col[1])) {
      throw new Error(`${name}: unrecognised table element: ${norm(item).slice(0, 60)}`);
    }
    const rest = col[3];
    const restMask = mask(rest);
    let generated: string | null = null;
    const gen = /\bGENERATED\s+ALWAYS\s+AS\s*\(/.exec(restMask);
    if (gen) {
      const open = gen.index + gen[0].length - 1;
      const close = matchParen(rest, open);
      if (!/^\s*STORED\s*$/.test(rest.slice(close + 1))) throw new Error(`${name}.${col[1]}: GENERATED without STORED`);
      generated = rest.slice(open + 1, close).trim();
    }
    if (/\bCHECK\b/i.test(restMask)) throw new Error(`${name}.${col[1]}: inline CHECK is not recognised`);
    const leftover = restMask
      .replace(/\bGENERATED\s+ALWAYS\s+AS\s*\(\s*\)\s*STORED\b/, "")
      .replace(/\bPRIMARY\s+KEY\b/, "")
      .replace(/\bNOT\s+NULL\b/, "")
      .replace(/\bDEFAULT\s+(?:'\s*'|now\(\s*\)|\d+|true|false)/, "")
      .replace(/\bREFERENCES\s+telemetry\.\w+\(\s*\)(?:\s+ON\s+DELETE\s+CASCADE)?/, "");
    if (leftover.trim() !== "") {
      throw new Error(`${name}.${col[1]}: unrecognised column clause: ${norm(leftover)}`);
    }
    t.columns.push({
      name: col[1],
      type: col[2].toLowerCase(),
      notNull: /\bNOT\s+NULL\b/.test(restMask),
      primaryKey: /\bPRIMARY\s+KEY\b/.test(restMask),
      generated,
    });
  }
  for (const c of t.pk) {
    if (!t.columns.some((x) => x.name === c)) throw new Error(`${name}: PRIMARY KEY names unknown column ${c}`);
  }
  return t;
}

/** Postgres nullability: NOT NULL, a column PRIMARY KEY, or membership in the table PK. */
export function isNullable(t: TableModel, c: ColumnModel): boolean {
  return !(c.notNull || c.primaryKey || t.pk.includes(c.name));
}

// ------------------------------------------------------------------ queries

export type Source =
  | { alias: string; kind: "table"; name: string; using: string[] }
  | { alias: string; kind: "view" | "cte"; name: string; model: QueryModel; using: string[] };

export interface SelectItem { name: string; expr: string; raw: string }

export interface QueryModel {
  id: string;
  ctes: Map<string, QueryModel>;
  items: SelectItem[];
  sources: Source[];
  stars: string[];
}

const CLAUSE_RE =
  /\b(WHERE|GROUP\s+BY|WINDOW|HAVING|ORDER\s+BY|LIMIT|OFFSET|UNION|EXCEPT|INTERSECT|FETCH|RETURNING)\b/gi;
const ALLOWED_CLAUSES = new Set(["WHERE", "GROUP BY", "WINDOW"]);

function parseQuery(text: string, id: string, env: Map<string, QueryModel>,
                    schema: SchemaModel): QueryModel {
  let s = text.trim();
  const ctes = new Map(env);
  if (/^WITH\s/i.test(s)) {
    if (/^WITH\s+RECURSIVE\b/i.test(s)) throw new Error(`${id}: WITH RECURSIVE is not recognised`);
    let pos = 4;
    for (;;) {
      const m = /^\s*(\w+)\s+AS\s*\(/i.exec(s.slice(pos));
      if (!m) throw new Error(`${id}: unrecognised CTE syntax`);
      const open = pos + m[0].length - 1;
      const close = matchParen(s, open);
      ctes.set(m[1], parseQuery(s.slice(open + 1, close), `${id}/${m[1]}`, ctes, schema));
      pos = close + 1;
      const comma = /^\s*,/.exec(s.slice(pos));
      if (!comma) break;
      pos += comma[0].length;
    }
    s = s.slice(pos).trim();
  }
  if (!/^SELECT\s/i.test(s)) throw new Error(`${id}: expected SELECT`);
  if (/^SELECT\s+(DISTINCT|ALL)\b/i.test(s)) throw new Error(`${id}: SELECT DISTINCT/ALL is not recognised`);
  const body = s.slice(6);
  const from = /\bFROM\b/i.exec(mask(body));
  if (!from) throw new Error(`${id}: SELECT without FROM is not recognised`);
  const selectList = body.slice(0, from.index);
  const after = body.slice(from.index + 4);

  let fromEnd = after.length;
  for (const m of mask(after).matchAll(CLAUSE_RE)) {
    const kw = norm(m[1]).toUpperCase();
    if (!ALLOWED_CLAUSES.has(kw)) throw new Error(`${id}: clause ${kw} is not recognised`);
    fromEnd = Math.min(fromEnd, m.index!);
  }
  const fromText = after.slice(0, fromEnd);

  // FROM: a relation, then any number of [LEFT|INNER] JOIN relation USING (...).
  const fm = mask(fromText);
  const cuts = [...fm.matchAll(/\b(?:LEFT\s+(?:OUTER\s+)?|INNER\s+)?JOIN\b/gi)];
  const pieces: string[] = [];
  let start = 0;
  for (const c of cuts) {
    pieces.push(fromText.slice(start, c.index));
    start = c.index! + c[0].length;
  }
  pieces.push(fromText.slice(start));
  const sources: Source[] = [];
  pieces.forEach((piece, i) => {
    const m = /^(telemetry\.)?(\w+)(?:\s+(?:AS\s+)?(\w+))?(?:\s+USING\s*\(([^()]*)\))?$/i.exec(norm(piece));
    if (!m) throw new Error(`${id}: unrecognised FROM element: ${norm(piece)}`);
    if (i === 0 && m[4] !== undefined) throw new Error(`${id}: USING on the first FROM element`);
    if (i > 0 && m[4] === undefined) throw new Error(`${id}: JOIN without USING is not recognised`);
    const alias = m[3] ?? m[2];
    const using = m[4] ? m[4].split(",").map((x) => x.trim()) : [];
    if (m[1]) {
      if (schema.tables.has(m[2])) sources.push({ alias, kind: "table", name: m[2], using });
      else if (schema.views.has(m[2])) sources.push({ alias, kind: "view", name: m[2], model: schema.views.get(m[2])!, using });
      else throw new Error(`${id}: unknown relation telemetry.${m[2]}`);
    } else {
      const cte = ctes.get(m[2]);
      if (!cte) throw new Error(`${id}: unknown CTE ${m[2]}`);
      sources.push({ alias, kind: "cte", name: m[2], model: cte, using });
    }
  });

  const items: SelectItem[] = [];
  const stars: string[] = [];
  for (const rawItem of splitTopLevel(selectList, ",")) {
    const raw = rawItem.trim();
    if (raw === "*" || /^\w+\.\*$/.test(raw)) {
      stars.push(`${id}: ${raw}`);
      continue;
    }
    const alias = /\s+AS\s+(\w+)\s*$/i.exec(mask(raw));
    if (alias) {
      items.push({ name: alias[1], expr: raw.slice(0, alias.index).trim(), raw });
      continue;
    }
    const ref = /^(?:(\w+)\.)?(\w+)$/.exec(raw);
    if (!ref) throw new Error(`${id}: select-list expression without an alias: ${norm(raw)}`);
    items.push({ name: ref[2], expr: raw, raw });
  }
  return { id, ctes, items, sources, stars };
}

// ------------------------------------------------------------------ schema

export interface SchemaModel {
  statements: string[];
  tables: Map<string, TableModel>;
  views: Map<string, QueryModel>;
  tableOrder: string[];
  viewOrder: string[];
  indexes: string[];
}

export function parseSchema(sql: string): SchemaModel {
  const stripped = stripComments(sql);
  const schema: SchemaModel = {
    statements: [], tables: new Map(), views: new Map(), tableOrder: [], viewOrder: [], indexes: [],
  };
  for (const raw of splitTopLevel(stripped, ";")) {
    const st = raw.trim();
    if (st === "") continue;
    schema.statements.push(st);
    if (/^CREATE\s+SCHEMA\s+IF\s+NOT\s+EXISTS\s+telemetry$/.test(st)) continue;
    if (/^COMMENT\s+ON\s+SCHEMA\s+telemetry\s+IS\s+'(?:[^']|'')*'$/.test(st)) continue;
    const tbl = /^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+telemetry\.(\w+)\s*\(/.exec(st);
    if (tbl) {
      const open = tbl[0].length - 1;
      const close = matchParen(st, open);
      if (st.slice(close + 1).trim() !== "") throw new Error(`table ${tbl[1]}: trailing text`);
      schema.tables.set(tbl[1], parseTable(tbl[1], st.slice(open + 1, close)));
      schema.tableOrder.push(tbl[1]);
      continue;
    }
    const idx = /^CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+(\w+)\s+ON\s+telemetry\.(\w+)\s*\(([^()]*)\)(?:\s+WHERE\s+(\w+)\s+IS\s+NOT\s+NULL)?$/.exec(st);
    if (idx) {
      if (!schema.tables.has(idx[2])) throw new Error(`index ${idx[1]}: unknown table ${idx[2]}`);
      schema.indexes.push(idx[1]);
      continue;
    }
    const view = /^CREATE\s+OR\s+REPLACE\s+VIEW\s+telemetry\.(\w+)\s+AS\s+([\s\S]*)$/.exec(st);
    if (view) {
      schema.views.set(view[1], parseQuery(view[2], view[1], new Map(), schema));
      schema.viewOrder.push(view[1]);
      continue;
    }
    throw new Error(`unrecognised statement: ${norm(st).slice(0, 60)}`);
  }
  return schema;
}

// ------------------------------------------------------------------ rules

export const ALLOWED_COLUMN_TYPES = new Set(["text", "uuid", "bigint", "integer", "smallint", "boolean", "timestamptz"]);
export const FORBIDDEN_TYPE_WORDS = ["json", "jsonb", "bytea", "varchar", "char", "character"];

/** No column type outside the allow-list; no cast to a forbidden type anywhere. */
export function forbiddenTypeFindings(sql: string, schema: SchemaModel): string[] {
  const out: string[] = [];
  for (const t of schema.tables.values()) {
    for (const c of t.columns) {
      if (!ALLOWED_COLUMN_TYPES.has(c.type)) out.push(`${t.name}.${c.name}: type ${c.type}`);
    }
  }
  const code = stripComments(sql);
  for (const w of FORBIDDEN_TYPE_WORDS) {
    if (new RegExp(`::\\s*${w}\\b`, "i").test(code)) out.push(`cast to ${w}`);
    if (new RegExp(`\\b${w}\\s*\\[`, "i").test(code)) out.push(`array of ${w}`);
  }
  if (/\[\s*\]/.test(code)) out.push("array type");
  return out;
}

/** Anchored (^...$) and every quantifier bounded (no *, +, or {n,}). */
export function anchoredBounded(p: string): boolean {
  if (!p.startsWith("^") || !p.endsWith("$") || p.endsWith("\\$")) return false;
  const outsideBrackets = p.replace(/\[(?:\\.|[^\]\\])*\]/g, "X");
  return !/[*+]/.test(outsideBrackets) && !/\{\d*,\}/.test(outsideBrackets);
}

/** The `IN (...)` list for `column` in a CHECK body, or null. */
export function inList(body: string, column: string): string[] | null {
  const m = new RegExp(`\\b${column}\\s+IN\\s*\\(([^()]*)\\)`).exec(body);
  if (!m) return null;
  const items = [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]);
  return /^[\s,]*$/.test(m[1].replace(/'[^']*'/g, "")) ? items : null;
}

/** Every `column ~ '<pattern>'` in a CHECK body, in order. */
export function patterns(body: string, column: string): string[] {
  return [...body.matchAll(new RegExp(`\\b${column}\\s*~\\s*'((?:[^']|'')*)'`, "g"))]
    .map((m) => m[1].replace(/''/g, "'"));
}

/** A CHECK restricts `column` if it has an IN list for it or an anchored, bounded pattern. */
export function restricts(body: string, column: string): boolean {
  return inList(body, column) !== null || patterns(body, column).some(anchoredBounded);
}

/** Every text column of every base table must be restricted by some named CHECK. */
export function textCoverageFindings(schema: SchemaModel): { findings: string[]; covered: Set<string> } {
  const findings: string[] = [];
  const covered = new Set<string>();
  for (const t of schema.tables.values()) {
    for (const c of t.columns) {
      if (c.type !== "text") continue;
      const ok = [...t.checks.values()].some((b) => restricts(b, c.name));
      if (ok) covered.add(`${t.name}.${c.name}`);
      else findings.push(`${t.name}.${c.name}: no CHECK restricts it to an IN list or an anchored bounded pattern`);
    }
  }
  return { findings, covered };
}

// ------------------------------------------------------------------ view shapes

export interface Cls {
  text: boolean;
  ok: boolean;
  why: string;
  type?: string;
}

const fail = (why: string): Cls => ({ text: true, ok: false, why });
const NONTEXT_CASTS = new Set(["numeric", "bigint", "integer", "int", "smallint", "boolean", "double", "real", "float8"]);
const ISO_WEEK_RE = /^to_char\(date_trunc\('week', ((?:\w+\.)?\w+) AT TIME ZONE 'UTC'\), 'IYYY-"W"IW'\)$/;

interface Ctx { schema: SchemaModel; covered: Set<string>; stack: string[] }

function sourceColumns(s: Source, schema: SchemaModel): string[] {
  if (s.kind === "table") return schema.tables.get(s.name)!.columns.map((c) => c.name);
  return s.model.items.map((i) => i.name);
}

function resolveRef(qual: string | undefined, col: string, q: QueryModel, ctx: Ctx): Cls {
  let cands: Source[];
  if (qual !== undefined) {
    cands = q.sources.filter((s) => s.alias === qual);
    if (cands.length !== 1) return fail(`${q.id}: unknown alias ${qual}`);
  } else {
    cands = q.sources.filter((s) => sourceColumns(s, ctx.schema).includes(col));
    if (cands.length === 0) return fail(`${q.id}: unresolvable column ${col}`);
    if (cands.length > 1 && !q.sources.some((s) => s.using.includes(col))) {
      return fail(`${q.id}: ambiguous column ${col}`);
    }
  }
  const s = cands[0];
  if (s.kind === "table") {
    const c = ctx.schema.tables.get(s.name)!.columns.find((x) => x.name === col);
    if (!c) return fail(`${q.id}: ${s.name} has no column ${col}`);
    if (c.type !== "text") return { text: false, ok: true, why: `${s.name}.${col} (${c.type})`, type: c.type };
    const key = `${s.name}.${col}`;
    return ctx.covered.has(key)
      ? { text: true, ok: true, why: `shape 1: ${key}`, type: "text" }
      : fail(`${key} is text without a restricting CHECK`);
  }
  const item = s.model.items.find((i) => i.name === col);
  if (!item) return fail(`${q.id}: ${s.name} has no output column ${col}`);
  const key = `${s.model.id}.${col}`;
  if (ctx.stack.includes(key) || ctx.stack.length > 32) return fail(`cycle or runaway resolving ${key}`);
  ctx.stack.push(key);
  const r = classifyExpr(item.expr, s.model, ctx);
  ctx.stack.pop();
  return { ...r, why: `shape 5: ${key} -> ${r.why}` };
}

/** Classify one select-list expression: non-text, or text matching shapes 1-5, or a failure. */
export function classifyExpr(expr: string, q: QueryModel, ctx: Ctx): Cls {
  const e = norm(expr);
  if (e.startsWith("(") && matchParen(e, 0) === e.length - 1) return classifyExpr(e.slice(1, -1), q, ctx);
  if (/^'(?:[^']|'')*'$/.test(e)) return { text: true, ok: true, why: "shape 2: literal", type: "text" };
  if (/^(?:\d+(?:\.\d+)?|true|false)$/i.test(e)) return { text: false, ok: true, why: "literal", type: "literal" };
  const ref = /^(?:(\w+)\.)?(\w+)$/.exec(e);
  if (ref) return resolveRef(ref[1], ref[2], q, ctx);

  const cast = /::\s*(\w+)\s*$/.exec(mask(e));
  if (cast) {
    return NONTEXT_CASTS.has(cast[1].toLowerCase())
      ? { text: false, ok: true, why: `cast ::${cast[1]}`, type: cast[1] }
      : fail(`cast ::${cast[1]} is not an allowed shape`);
  }

  const iso = ISO_WEEK_RE.exec(e);
  if (iso) {
    const [q1, c1] = iso[1].includes(".") ? iso[1].split(".") : [undefined, iso[1]];
    const r = resolveRef(q1, c1, q, ctx);
    return r.ok && r.type === "timestamptz"
      ? { text: true, ok: true, why: `shape 4: ISO week of ${iso[1]}`, type: "text" }
      : fail(`ISO-week expression over a non-timestamptz column (${r.why})`);
  }

  const fn = /^(\w+)\s*\(/.exec(e);
  if (!fn) return fail(`unclassifiable expression: ${e}`);
  const open = fn[0].length - 1;
  const close = matchParen(e, open);
  const args = e.slice(open + 1, close);
  const tail = e.slice(close + 1).trim();
  if (!/^(?:|FILTER \(.*\)|WITHIN GROUP \(.*\)|OVER \w+|OVER \(.*\))$/i.test(tail)) {
    return fail(`unrecognised text after ${fn[1]}(...): ${tail}`);
  }
  const name = fn[1].toLowerCase();
  switch (name) {
    case "count":
      return { text: false, ok: true, why: "count", type: "bigint" };
    case "round":
    case "percentile_cont":
      return { text: false, ok: true, why: name, type: "numeric" };
    case "sum":
    case "max":
    case "min":
    case "lag":
    case "lead": {
      const parts = splitTopLevel(args, ",");
      const inner = classifyExpr(parts[0], q, ctx);
      if (inner.text) return fail(`${name}() over a text value is not an allowed shape (${inner.why})`);
      if (!inner.ok) return inner;
      return { text: false, ok: true, why: `${name}(${inner.why})`, type: inner.type };
    }
    case "coalesce": {
      const parts = splitTopLevel(args, ",").map(norm);
      if (parts.length !== 2) return fail("COALESCE with other than two arguments");
      if (/^'(?:[^']|'')*'$/.test(parts[1])) {
        const inner = classifyExpr(parts[0], q, ctx);
        return inner.text && inner.ok && /shape (1|5)/.test(inner.why)
          ? { text: true, ok: true, why: `shape 3: COALESCE(${inner.why}, literal)`, type: "text" }
          : fail(`COALESCE(<not a constrained column>, literal): ${inner.why}`);
      }
      if (/^(true|false)$/i.test(parts[1])) return { text: false, ok: true, why: "COALESCE(..., boolean)", type: "boolean" };
      return fail(`COALESCE with a non-literal fallback: ${parts[1]}`);
    }
    default:
      return fail(`function ${name}() is not an allowed text shape`);
  }
}

/** Output names that identify a single row and so must not leave the internal view. */
export const ID_COLUMNS = new Set(["tool_use_id", "message_id", "record_uuid", "file_key", "session_id"]);
export const INTERNAL_VIEWS = new Set(["tool_call_retries"]);

function allStars(q: QueryModel, seen = new Set<string>()): string[] {
  if (seen.has(q.id)) return [];
  seen.add(q.id);
  const out = [...q.stars];
  for (const c of q.ctes.values()) out.push(...allStars(c, seen));
  return out;
}

export function viewFindings(schema: SchemaModel): { findings: string[]; textColumns: string[]; shapes: Map<string, string> } {
  const { covered } = textCoverageFindings(schema);
  const findings: string[] = [];
  const textColumns: string[] = [];
  const shapes = new Map<string, string>();
  for (const [name, q] of schema.views) {
    findings.push(...allStars(q).map((s) => `star in select list: ${s}`));
    for (const item of q.items) {
      if (!INTERNAL_VIEWS.has(name) && (ID_COLUMNS.has(item.name) || item.name.endsWith("_id"))) {
        findings.push(`${name}.${item.name}: identifier column in a non-internal view`);
      }
      const cls = classifyExpr(item.expr, q, { schema, covered, stack: [] });
      shapes.set(`${name}.${item.name}`, cls.why);
      if (cls.text) {
        textColumns.push(`${name}.${item.name}`);
        if (!cls.ok) findings.push(`${name}.${item.name}: ${cls.why}`);
      }
    }
  }
  return { findings, textColumns: textColumns.sort(), shapes };
}

// ------------------------------------------------------------------ error_class

export interface EcRow {
  hook_blocked: boolean;
  has_result: boolean;
  denial_kind: string | null;
  is_error: boolean | null;
  interrupted: boolean | null;
}

/** All 2x2x4x3x3 = 144 combinations of spec §3.7. */
export function ecCombinations(): EcRow[] {
  const out: EcRow[] = [];
  for (const hook_blocked of [true, false]) {
    for (const has_result of [true, false]) {
      for (const denial_kind of [null, "permission_rule", "user_rejected", "other"]) {
        for (const is_error of [true, false, null]) {
          for (const interrupted of [true, false, null]) {
            out.push({ hook_blocked, has_result, denial_kind, is_error, interrupted });
          }
        }
      }
    }
  }
  return out;
}

/** The spec §3.7 precedence table, written independently of the SQL. */
export function ecReference(r: EcRow): string {
  if (r.hook_blocked) return "hook_denied";
  if (r.denial_kind === "permission_rule") return "permission_denied";
  if (r.denial_kind === "user_rejected") return "user_rejected";
  if (r.denial_kind === "other") return "other";
  if (r.interrupted === true) return "interrupted";
  if (!r.has_result) return "no_result";
  if (r.is_error === true) return "tool_error";
  if (r.is_error === false) return "none";
  return "other";
}

/** The generated error_class expression (`CASE ... END`) from the parsed SQL. */
export function errorClassCase(schema: SchemaModel): string {
  const c = schema.tables.get("tool_calls")?.columns.find((x) => x.name === "error_class");
  if (!c || c.generated === null) throw new Error("tool_calls.error_class is not a generated column");
  return c.generated;
}

/** Parse `CASE WHEN c THEN 'v' ... ELSE 'v' END` into ordered arms. */
export function caseArms(caseText: string): { arms: [string, string][]; elseValue: string } {
  const m = /^CASE\s+([\s\S]*)\s+END$/.exec(caseText.trim());
  if (!m) throw new Error("error_class is not a searched CASE ... END");
  const body = m[1];
  const toks = [...mask(body).matchAll(/\b(WHEN|THEN|ELSE)\b/g)];
  const parts: [string, string][] = toks.map((t, i) => [
    t[1], body.slice(t.index! + t[1].length, i + 1 < toks.length ? toks[i + 1].index : body.length).trim(),
  ]);
  const arms: [string, string][] = [];
  let elseValue: string | null = null;
  for (let i = 0; i < parts.length; i += 1) {
    const [kw, text] = parts[i];
    if (kw === "WHEN") {
      const next = parts[i + 1];
      if (!next || next[0] !== "THEN") throw new Error("WHEN without THEN");
      const v = /^'([^']*)'$/.exec(next[1]);
      if (!v) throw new Error(`THEN value is not a literal: ${next[1]}`);
      arms.push([norm(text), v[1]]);
      i += 1;
    } else if (kw === "ELSE") {
      const v = /^'([^']*)'$/.exec(text);
      if (!v || i !== parts.length - 1) throw new Error("ELSE is not a final literal");
      elseValue = v[1];
    } else {
      throw new Error("THEN without WHEN");
    }
  }
  if (elseValue === null) throw new Error("CASE without ELSE");
  return { arms, elseValue };
}

/** Evaluate one arm condition with SQL three-valued logic (null = not taken). */
function evalCond(cond: string, r: EcRow): boolean | null {
  const row = r as unknown as Record<string, boolean | string | null>;
  const col = (n: string): boolean | string | null => {
    if (!(n in row)) throw new Error(`condition names unknown column ${n}`);
    return row[n];
  };
  let m: RegExpExecArray | null;
  if ((m = /^(\w+)$/.exec(cond))) { const v = col(m[1]); return v === null ? null : v === true; }
  if ((m = /^NOT (\w+)$/.exec(cond))) { const v = col(m[1]); return v === null ? null : v !== true; }
  if ((m = /^(\w+) = '([^']*)'$/.exec(cond))) { const v = col(m[1]); return v === null ? null : v === m[2]; }
  if ((m = /^(\w+) IS NOT NULL$/.exec(cond))) return col(m[1]) !== null;
  if ((m = /^(\w+) IS TRUE$/.exec(cond))) return col(m[1]) === true;
  if ((m = /^(\w+) IS FALSE$/.exec(cond))) return col(m[1]) === false;
  throw new Error(`unrecognised CASE condition: ${cond}`);
}

export function evalCase(parsed: { arms: [string, string][]; elseValue: string }, r: EcRow): string {
  for (const [cond, value] of parsed.arms) {
    if (evalCond(cond, r) === true) return value;
  }
  return parsed.elseValue;
}
