/**
 * Stage-20 / REQ-S20-001: the telemetry schema can hold no free text. OFFLINE:
 * no database, always runs. Spec §3.3, §3.4, §3.7, §3.16; TODO/ST-01-stage20-migration.md AC-1/AC-2.
 *
 * Everything here is read from the exported `SQL` (and, for source agreement,
 * from scripts/lifecycle/telemetry_extract.py as text). The parser in
 * _sql-model.ts throws on any construct it does not recognise, so an edit that
 * introduces one fails this suite rather than slipping past it. The "negative
 * controls" block mutates `SQL` and proves that every rule is able to fail: a
 * checker that cannot fail proves nothing.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  SQL, SCHEMA, TABLES, VIEWS, TABLE_SHAPES,
} from "../../../scripts/migrations/stage-20/migrate-telemetry-schema.js";
import {
  parseSchema, forbiddenTypeFindings, textCoverageFindings, viewFindings, isNullable,
  inList, patterns, anchoredBounded, caseArms, errorClassCase, evalCase, ecCombinations,
  ecReference, stripComments, type SchemaModel,
} from "./_sql-model.js";

const REPO = process.cwd();
const PY = readFileSync(join(REPO, "scripts/lifecycle/telemetry_extract.py"), "utf8");
const MIGRATION_SRC = readFileSync(
  join(REPO, "scripts/migrations/stage-20/migrate-telemetry-schema.ts"), "utf8");

const schema: SchemaModel = parseSchema(SQL);

function check(name: string): string {
  for (const t of schema.tables.values()) {
    const b = t.checks.get(name);
    if (b !== undefined) return b;
  }
  throw new Error(`constraint ${name} not found`);
}

function pyTuple(name: string): string[] {
  const m = new RegExp(`^${name}\\s*=\\s*\\(([^)]*)\\)`, "m").exec(PY);
  if (!m) throw new Error(`${name} not found in telemetry_extract.py`);
  expect(m[1].replace(/'[^']*'/g, "").replace(/[\s,]/g, ""), `${name} holds only single-quoted literals`).toBe("");
  return [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]);
}

function pyPattern(name: string): string {
  const m = new RegExp(`^${name}\\s*=\\s*re\\.compile\\(\\s*r"([^"]*)"\\s*\\)`, "m").exec(PY);
  if (!m) throw new Error(`${name} not found in telemetry_extract.py as re.compile(r"...")`);
  return m[1];
}

/** The spec §3.7 table as the SQL spells it, arm by arm, in order. */
const EXPECTED_ARMS: [string, string][] = [
  ["hook_blocked", "hook_denied"],
  ["denial_kind = 'permission_rule'", "permission_denied"],
  ["denial_kind = 'user_rejected'", "user_rejected"],
  ["denial_kind IS NOT NULL", "other"],
  ["interrupted IS TRUE", "interrupted"],
  ["NOT has_result", "no_result"],
  ["is_error IS TRUE", "tool_error"],
  ["is_error IS FALSE", "none"],
];

/** Every text output column of every view, and nothing else (A-5; req-s20-002 checks the catalog agrees). */
const EXPECTED_VIEW_TEXT_COLUMNS = [
  "hook_weekly.hook_event", "hook_weekly.iso_week", "hook_weekly.project_slug",
  "hook_weekly.signal", "hook_weekly.tool_name",
  "path_guessing_weekly.iso_week", "path_guessing_weekly.project_slug",
  "session_weekly.iso_week", "session_weekly.project_slug",
  "tool_call_retries.file_key", "tool_call_retries.tool_name", "tool_call_retries.tool_use_id",
  "tool_weekly.iso_week", "tool_weekly.project_slug", "tool_weekly.tool_name",
];

describe("stage-20 SQL parses completely", () => {
  it("declares exactly TABLES and VIEWS, in order, in schema telemetry", () => {
    expect(SCHEMA).toBe("telemetry");
    expect(schema.tableOrder).toEqual([...TABLES]);
    expect(schema.viewOrder).toEqual([...VIEWS]);
    expect(schema.statements[0]).toBe("CREATE SCHEMA IF NOT EXISTS telemetry");
  });

  it("TABLE_SHAPES equals the parsed CREATE TABLE columns (G2's reference is honest)", () => {
    for (const t of TABLES) {
      const parsed = schema.tables.get(t)!;
      const got = parsed.columns.map((c) => [c.name, c.type, isNullable(parsed, c)]);
      expect(got, t).toEqual(TABLE_SHAPES[t].map(([n, ty, nl]) => [n, ty, nl]));
    }
  });

  it("kept its backslashes: String.raw preserved '\\.jsonl$' and (\\.[0-9]{1,4}) (A-2)", () => {
    expect(SQL).toContain(String.raw`'\.jsonl$'`);
    expect(SQL).toContain(String.raw`(\.[0-9]{1,4})`);
    expect(SQL).not.toContain("'.jsonl$'");
  });
});

describe("AC-1: no column can hold free text", () => {
  it("has no json/jsonb/bytea/varchar/char column, cast or array anywhere", () => {
    expect(forbiddenTypeFindings(SQL, schema)).toEqual([]);
  });

  it("restricts every base-table text column with a named CHECK (IN list or anchored bounded pattern)", () => {
    const { findings, covered } = textCoverageFindings(schema);
    expect(findings).toEqual([]);
    expect(covered.size).toBe(22);
  });

  it("covers the three child file_key columns with their own CHECK (an FK does not count)", () => {
    for (const t of ["turns", "tool_calls", "hook_events"]) {
      expect(patterns(check(`${t}_file_key_check`), "file_key").length, t).toBeGreaterThan(0);
    }
  });

  it("the four *_file_key_check bodies are identical and carry FILE_KEY_RE", () => {
    const bodies = ["ingest_files", "turns", "tool_calls", "hook_events"]
      .map((t) => check(`${t}_file_key_check`).replace(/\s+/g, " ").trim());
    expect(new Set(bodies).size).toBe(1);
    expect(patterns(check("ingest_files_file_key_check"), "file_key")[0]).toBe(pyPattern("FILE_KEY_RE"));
    expect(bodies[0]).toContain("char_length(file_key) <= 512");
    expect(bodies[0]).toContain("position('..' IN file_key) = 0");
    expect(bodies[0]).toContain(String.raw`file_key ~ '\.jsonl$'`);
  });

  it("every restricting pattern is anchored and bounded", () => {
    for (const t of schema.tables.values()) {
      for (const [name, body] of t.checks) {
        for (const p of [...body.matchAll(/~\s*'((?:[^']|'')*)'/g)].map((m) => m[1])) {
          if (p === String.raw`\.jsonl$`) continue; // a suffix test ANDed with the anchored file_key pattern
          expect(anchoredBounded(p), `${name}: ${p}`).toBe(true);
        }
      }
    }
  });

  it("the error_class CHECK list is exactly the eight classes", () => {
    expect(inList(check("tool_calls_error_class_check"), "error_class")).toEqual(
      ["none", "tool_error", "hook_denied", "permission_denied", "user_rejected",
       "interrupted", "no_result", "other"]);
  });

  it("generated expressions reference only columns of their own table", () => {
    const t = schema.tables.get("tool_calls")!;
    const names = new Set(t.columns.map((c) => c.name));
    const generated = t.columns.filter((c) => c.generated !== null);
    expect(generated.map((c) => c.name)).toEqual(["duration_ms", "error_class"]);
    const KEYWORDS = new Set(["CASE", "WHEN", "THEN", "ELSE", "END", "IS", "NOT", "NULL", "TRUE",
      "FALSE", "AND", "OR", "EXTRACT", "EPOCH", "FROM", "bigint"]);
    for (const c of generated) {
      const idents = [...c.generated!.replace(/'(?:[^']|'')*'/g, "").matchAll(/\b[A-Za-z_]\w*\b/g)]
        .map((m) => m[0]).filter((w) => !KEYWORDS.has(w));
      for (const w of idents) {
        expect(names.has(w), `${c.name} references ${w}`).toBe(true);
        expect(generated.some((g) => g.name === w), `${c.name} references generated ${w}`).toBe(false);
      }
    }
  });
});

describe("AC-1: error_class derivation (spec §3.7), offline half of T-A-EC-1", () => {
  const parsed = caseArms(errorClassCase(schema));

  it("the CASE arms equal the §3.7 table, arm by arm, in order, with ELSE 'other'", () => {
    expect(parsed.arms).toEqual(EXPECTED_ARMS);
    expect(parsed.elseValue).toBe("other");
  });

  it("every CASE result is an ERROR_CLASSES member and every class is reachable", () => {
    const classes = pyTuple("ERROR_CLASSES");
    const results = new Set([...parsed.arms.map(([, v]) => v), parsed.elseValue]);
    expect([...results].sort()).toEqual([...classes].sort());
  });

  it("all 144 combinations evaluate to the independent reference table", () => {
    const rows = ecCombinations();
    expect(rows.length).toBe(144);
    const mismatches = rows.filter((r) => evalCase(parsed, r) !== ecReference(r));
    expect(mismatches).toEqual([]);
  });
});

describe("T-A-SRC-1: telemetry_extract.py constants equal the SQL CHECKs", () => {
  const ENUMS: [string, [string, string][]][] = [
    ["ERROR_CLASSES", [["tool_calls_error_class_check", "error_class"]]],
    ["DENIAL_KINDS", [["tool_calls_denial_kind_check", "denial_kind"], ["hook_events_denial_kind_check", "denial_kind"]]],
    ["HOOK_EVENTS", [["hook_events_hook_event_check", "hook_event"]]],
    ["HOOK_ATTACHMENT_TYPES", [["hook_events_attachment_type_check", "attachment_type"]]],
    ["STOP_REASONS", [["turns_stop_reason_check", "stop_reason"]]],
    ["SIGNALS", [["hook_events_signal_check", "signal"]]],
    ["TRANSCRIPT_KINDS", [["ingest_files_transcript_kind_check", "transcript_kind"]]],
  ];
  const PATTERNS: [string, [string, string][]][] = [
    ["FILE_KEY_RE", [["ingest_files_file_key_check", "file_key"], ["turns_file_key_check", "file_key"],
                     ["tool_calls_file_key_check", "file_key"], ["hook_events_file_key_check", "file_key"]]],
    ["SLUG_RE", [["ingest_files_project_slug_check", "project_slug"], ["sessions_project_slug_check", "project_slug"]]],
    ["ID_RE", [["turns_message_id_check", "message_id"], ["tool_calls_tool_use_id_check", "tool_use_id"],
               ["tool_calls_message_id_check", "message_id"], ["hook_events_tool_use_id_check", "tool_use_id"]]],
    ["TOOL_NAME_RE", [["tool_calls_tool_name_check", "tool_name"], ["hook_events_tool_name_check", "tool_name"]]],
    ["MODEL_RE", [["turns_model_check", "model"]]],
    ["CLI_VERSION_RE", [["sessions_cli_version_check", "cli_version"]]],
  ];

  for (const [constant, sites] of ENUMS) {
    it(`${constant} equals ${sites.map(([c]) => c).join(", ")}`, () => {
      const want = pyTuple(constant);
      for (const [con, col] of sites) expect(inList(check(con), col), con).toEqual(want);
    });
  }
  for (const [constant, sites] of PATTERNS) {
    it(`${constant} equals ${sites.map(([c]) => c).join(", ")}`, () => {
      const want = pyPattern(constant);
      for (const [con, col] of sites) expect(patterns(check(con), col)[0], con).toBe(want);
    });
  }

  it("turns.model admits only MODEL_RE or the literals 'synthetic' and 'other'", () => {
    expect(inList(check("turns_model_check"), "model")).toEqual(["synthetic", "other"]);
  });
});

describe("AC-2: views expose no identifiers and no free text", () => {
  const v = viewFindings(schema);

  it("no view has SELECT * or <alias>.* in any select list, no non-internal view outputs an id, and every text column has an allowed shape", () => {
    expect(v.findings).toEqual([]);
  });

  it("classifies exactly the expected view text columns, each resolved to shapes 1-5", () => {
    expect(v.textColumns).toEqual([...EXPECTED_VIEW_TEXT_COLUMNS].sort());
    expect(v.shapes.get("path_guessing_weekly.project_slug")).toBe(
      "shape 5: path_guessing_weekly/agg.project_slug -> shape 3: COALESCE(shape 5: " +
      "path_guessing_weekly/base.project_slug -> shape 1: sessions.project_slug, literal)");
    expect(v.shapes.get("tool_call_retries.file_key")).toBe(
      "shape 5: tool_call_retries/ordered.file_key -> shape 1: tool_calls.file_key");
    expect(v.shapes.get("tool_weekly.iso_week")).toBe("shape 4: ISO week of tc.started_at");
  });

  it("only the internal tool_call_retries view outputs identifiers", () => {
    const ids = ["tool_use_id", "session_id", "file_key"];
    expect(schema.views.get("tool_call_retries")!.items.map((i) => i.name)).toEqual(
      [...ids.slice(0, 3), "tool_name", "started_at", "is_retry"]);
    for (const [name, q] of schema.views) {
      if (name === "tool_call_retries") continue;
      for (const item of q.items) {
        expect(/_id$|^file_key$|^record_uuid$/.test(item.name), `${name}.${item.name}`).toBe(false);
      }
    }
  });

  it("ingest_freshness is one timestamptz column and nothing else", () => {
    expect(schema.views.get("ingest_freshness")!.items.map((i) => i.name)).toEqual(["last_ingested_at"]);
    expect(v.shapes.get("ingest_freshness.last_ingested_at")).toBe(
      "max(ingest_files.last_ingested_at (timestamptz))");
  });
});

describe("CISO conditions and load-bearing notes", () => {
  it("C-ST-09: the migration header states the server-log control and names both GUCs", () => {
    expect(MIGRATION_SRC).toContain("C-ST-09");
    expect(MIGRATION_SRC).toContain("log_min_error_statement");
    expect(MIGRATION_SRC).toContain("log_parameter_max_length_on_error");
    expect(MIGRATION_SRC).toContain("Failing row contains");
  });

  it("C-ST-10: SQL calls no digest, md5 or hmac function", () => {
    const code = stripComments(SQL);
    expect(code).not.toMatch(/\b(digest|md5|hmac|sha\d*)\s*\(/i);
  });

  it("keeps the COALESCE note on hook_events_blocking_check", () => {
    expect(SQL).toContain("-- COALESCE is load-bearing: a CHECK that evaluates to NULL PASSES");
    expect(check("hook_events_blocking_check")).toContain("COALESCE(attachment_type = 'hook_blocking_error', false)");
    expect(check("hook_events_blocking_check")).toContain("COALESCE(prevented_continuation, false)");
  });
});

describe("negative controls: every rule above is able to fail", () => {
  function mutate(from: RegExp | string, to: string): string {
    // A replacer function, so `$'` and friends in `to` are taken literally.
    const out = SQL.replace(from, () => to);
    expect(out, `mutation ${String(from)} applied`).not.toBe(SQL);
    return out;
  }

  it("a varchar column is reported", () => {
    const sql = mutate("stop_reason                 text,", "stop_reason                 varchar,");
    expect(forbiddenTypeFindings(sql, parseSchema(sql))).toContain("turns.stop_reason: type varchar");
  });

  it("a jsonb cast in a view is reported", () => {
    const sql = mutate("SELECT max(last_ingested_at) AS last_ingested_at",
                       "SELECT max(last_ingested_at) AS last_ingested_at, NULL::jsonb AS extra");
    expect(forbiddenTypeFindings(sql, parseSchema(sql))).toContain("cast to jsonb");
  });

  it("a text column whose CHECK no longer restricts it is reported", () => {
    const sql = mutate("model ~ '^claude-[a-z0-9-]{1,56}$' OR model IN ('synthetic', 'other')", "model IS NOT NULL");
    expect(textCoverageFindings(parseSchema(sql)).findings).toEqual(
      ["turns.model: no CHECK restricts it to an IN list or an anchored bounded pattern"]);
  });

  it("an unbounded pattern does not count as a restriction", () => {
    const sql = mutate(String.raw`cli_version ~ '^[0-9]{1,4}(\.[0-9]{1,4}){1,3}$'`, "cli_version ~ '^[0-9.]+$'");
    expect(textCoverageFindings(parseSchema(sql)).findings).toEqual(
      ["sessions.cli_version: no CHECK restricts it to an IN list or an anchored bounded pattern"]);
  });

  it("SELECT * in a view is reported", () => {
    const sql = mutate("SELECT max(last_ingested_at) AS last_ingested_at", "SELECT *");
    expect(viewFindings(parseSchema(sql)).findings).toEqual(["star in select list: ingest_freshness: *"]);
  });

  it("an id column in a non-internal view is reported", () => {
    const sql = mutate("s.project_slug, he.signal,", "s.project_slug, he.tool_use_id, he.signal,");
    expect(viewFindings(parseSchema(sql)).findings).toContain(
      "hook_weekly.tool_use_id: identifier column in a non-internal view");
  });

  it("a text view column outside the five shapes is reported", () => {
    const sql = mutate("s.project_slug, he.signal,", "lower(s.project_slug) AS project_slug, he.signal,");
    expect(viewFindings(parseSchema(sql)).findings).toEqual(
      ["hook_weekly.project_slug: function lower() is not an allowed text shape"]);
  });

  it("COALESCE over a non-column with a literal fallback is reported", () => {
    const sql = mutate("COALESCE(project_slug, '*all*') AS project_slug",
                       "COALESCE(project_slug || 'x', '*all*') AS project_slug");
    expect(viewFindings(parseSchema(sql)).findings.join("\n")).toMatch(/path_guessing_weekly\.project_slug/);
  });

  it("reordering the CASE arms breaks the 144-row agreement", () => {
    const sql = mutate(
      /WHEN hook_blocked\s+THEN 'hook_denied'\s+WHEN denial_kind = 'permission_rule' THEN 'permission_denied'/,
      "WHEN denial_kind = 'permission_rule' THEN 'permission_denied' WHEN hook_blocked THEN 'hook_denied'");
    const parsed = caseArms(errorClassCase(parseSchema(sql)));
    expect(parsed.arms).not.toEqual(EXPECTED_ARMS);
    expect(ecCombinations().filter((r) => evalCase(parsed, r) !== ecReference(r)).length).toBeGreaterThan(0);
  });

  it("an unrecognised construct makes the parser throw instead of skipping", () => {
    const sql = mutate("SELECT max(last_ingested_at) AS last_ingested_at\n  FROM telemetry.ingest_files;",
      "SELECT max(last_ingested_at) AS last_ingested_at\n  FROM telemetry.ingest_files\n" +
      "UNION SELECT max(vanished_at) AS last_ingested_at FROM telemetry.ingest_files;");
    expect(() => parseSchema(sql)).toThrow(/clause UNION is not recognised/);
  });

  it("an unrecognised statement makes the parser throw", () => {
    const sql = SQL + "\nGRANT SELECT ON ALL TABLES IN SCHEMA telemetry TO PUBLIC;\n";
    expect(() => parseSchema(sql)).toThrow(/unrecognised statement/);
  });
});
