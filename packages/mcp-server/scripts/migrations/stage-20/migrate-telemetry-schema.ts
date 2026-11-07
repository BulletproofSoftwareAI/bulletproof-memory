/**
 * Stage-20: the `telemetry` schema (session telemetry, Phase A).
 *
 * Spec: docs/specs/2026-09-26-session-telemetry-big-thinker-spec.md §3.2-§3.4,
 * §3.16. BRD: REQ-TEL-001, REQ-TEL-010, REQ-TEL-013, REQ-TEL-014.
 *
 * WHAT THIS CREATES. One new schema, `telemetry`, owned by the
 * CLAUDE_MEMORY_PG_USER role (no grants to anyone else), holding five tables
 * (`ingest_files`, `sessions`, `turns`, `tool_calls`, `hook_events`) and six
 * views (`tool_call_retries`, `path_guessing_weekly`, `tool_weekly`,
 * `hook_weekly`, `session_weekly`, `ingest_freshness`). It touches nothing
 * outside that schema: no `memory.*` or `audit.*` object is read or altered.
 *
 * THE INVARIANT THIS SCHEMA EXISTS TO CARRY: NO COLUMN CAN HOLD FREE TEXT.
 * Every `text` column of every base table carries a named CHECK that restricts
 * it to a fixed `IN` list or an anchored, length-bounded identifier pattern. A
 * foreign key does not count, which is why the three child `file_key` columns
 * repeat `ingest_files_file_key_check` verbatim. There is no json, jsonb, bytea,
 * varchar, char or unconstrained text column anywhere. View output columns
 * cannot carry constraints, so every `text` output column of a view is one of
 * the five expression shapes of spec §3.3. req-s20-001 proves both halves
 * offline from `SQL`; parity-check.ts re-proves the column half from the
 * catalog after apply.
 *
 * WHY `SQL` IS A String.raw TEMPLATE (A-2). In a plain template literal `\.`
 * is an escape that yields `.`, which would silently widen `'\.jsonl$'` into
 * `'.jsonl$'` and the cli_version pattern into one that accepts any separator.
 * String.raw keeps every backslash; req-s20-001 asserts the backslashes
 * survived. String.raw cannot contain a bare backtick, so the one backtick in
 * the spec's SQL comments is interpolated as ${BT}; the resulting string is
 * byte-identical to the spec text.
 *
 * NOTES THE SPEC MARKS AS LOAD-BEARING (§3.3, kept here so they survive edits):
 *  - `hook_events_blocking_check` uses COALESCE on both nullable arms because a
 *    CHECK that evaluates to NULL PASSES. The stop_hook_summary arm makes a
 *    Stop-hook "prevented continuation" count as blocking; it is NOT a tool
 *    denial (no tool is involved) and §3.10 reports it separately.
 *  - `ON DELETE CASCADE` from `ingest_files` is what makes the per-file reset
 *    (§3.11.4) a single DELETE.
 *  - Both generated expressions (`tool_calls.duration_ms`, `.error_class`) use
 *    only immutable operators: timestamptz - timestamptz, EXTRACT(EPOCH FROM
 *    interval), and CASE over booleans and text. Postgres rejects the DDL if
 *    they are not immutable; the apply is the proof, and parity-check.ts re-reads
 *    pg_attribute.attgenerated afterwards.
 *  - The error_class CASE arms are the spec §3.7 precedence table, in order. No
 *    substring, prefix or regex of any tool output participates (REQ-TEL-004).
 *
 * CISO C-ST-09 (control statement). Postgres server-side error logging
 * (`log_min_error_statement`, `log_parameter_max_length_on_error`, and the
 * DETAIL line "Failing row contains (...)" on a CHECK violation) can write a
 * statement's bound parameters and the offending row into the server log. The
 * control for that is that every value the ingester binds is PRE-VALIDATED
 * structural data: each is matched against the same pattern or enum as the
 * CHECK it lands in (telemetry_extract.py; equality with this SQL is test
 * T-A-SRC-1), so a CHECK violation, and with it a logged row, is unreachable
 * short of drift between the two, which the tests and parity catch. Nothing a
 * transcript says can reach a bound parameter. The evidence is the canary run 1
 * parameter corpus (T-A-CAN-1): zero markers in any bound parameter.
 *
 * CISO C-ST-10. No hashing of tool input and no classification of error text
 * exists anywhere in this schema: `SQL` calls no digest, md5 or hmac function
 * (asserted by req-s20-001).
 *
 * GUARDS (spec §3.16), all read-only SELECTs, all run in BOTH modes:
 *  G1 server_version_num >= 120000 (generated columns). Fatal in both modes.
 *  G2 shape gate. If `telemetry` exists, every present table is compared with
 *     TABLE_SHAPES (column, type, nullability), and any relation in the schema
 *     that is not in TABLES or VIEWS is a mismatch. CREATE TABLE IF NOT EXISTS
 *     is a SILENT NO-OP over a same-named table of any shape, so a mismatch is
 *     FATAL in commit mode; the dry run prints WOULD FAIL.
 *  G3 reports the existing constraints and views.
 *  G4 reports the row count of each existing table.
 *
 * COMMIT MODE runs the whole SQL in ONE transaction on an explicit client with
 * SET LOCAL lock_timeout='3s' and statement_timeout='60s' (the stage-19 shape).
 * Any failure rolls the lot back; the schema is either fully present or absent.
 *
 * !! DO NOT RUN IN COMMIT MODE UNSUPERVISED against the live database. The
 * !! operator's supervised apply is spec §3.19 step 2.
 */
import type { Pool } from "pg";

export const SCHEMA = "telemetry";

export const TABLES = [
  "ingest_files", "sessions", "turns", "tool_calls", "hook_events",
] as const;

export const VIEWS = [
  "tool_call_retries", "path_guessing_weekly", "tool_weekly",
  "hook_weekly", "session_weekly", "ingest_freshness",
] as const;

/** One expected column: name, DDL type spelling, nullable. */
export type ColumnShape = readonly [name: string, ddlType: string, nullable: boolean];

/**
 * The expected shape of every table, in declaration order, used by G2. Written
 * by hand on purpose so it is an independent statement of intent;
 * req-s20-001 asserts it equals the columns parsed out of `SQL`.
 */
export const TABLE_SHAPES: Readonly<Record<(typeof TABLES)[number], readonly ColumnShape[]>> = {
  ingest_files: [
    ["file_key", "text", false],
    ["project_slug", "text", false],
    ["transcript_kind", "text", false],
    ["session_id", "uuid", true],
    ["first_record_uuid", "uuid", true],
    ["device_id", "bigint", false],
    ["inode", "bigint", false],
    ["byte_offset", "bigint", false],
    ["lines_consumed", "bigint", false],
    ["records_rejected", "bigint", false],
    ["first_ingested_at", "timestamptz", false],
    ["last_ingested_at", "timestamptz", false],
    ["vanished_at", "timestamptz", true],
  ],
  sessions: [
    ["session_id", "uuid", false],
    ["project_slug", "text", false],
    ["first_ts", "timestamptz", true],
    ["last_ts", "timestamptz", true],
    ["cli_version", "text", true],
    ["first_ingested_at", "timestamptz", false],
    ["updated_at", "timestamptz", false],
  ],
  turns: [
    ["message_id", "text", false],
    ["session_id", "uuid", false],
    ["file_key", "text", false],
    ["is_sidechain", "boolean", true],
    ["started_at", "timestamptz", true],
    ["ended_at", "timestamptz", true],
    ["model", "text", false],
    ["stop_reason", "text", true],
    ["has_thinking", "boolean", false],
    ["input_tokens", "bigint", true],
    ["output_tokens", "bigint", true],
    ["cache_read_input_tokens", "bigint", true],
    ["cache_creation_input_tokens", "bigint", true],
  ],
  tool_calls: [
    ["tool_use_id", "text", false],
    ["session_id", "uuid", false],
    ["file_key", "text", false],
    ["message_id", "text", true],
    ["line_no", "bigint", false],
    ["block_index", "smallint", false],
    ["tool_name", "text", false],
    ["started_at", "timestamptz", true],
    ["finished_at", "timestamptz", true],
    ["has_result", "boolean", false],
    ["is_error", "boolean", true],
    ["interrupted", "boolean", true],
    ["hook_blocked", "boolean", false],
    ["denial_kind", "text", true],
    ["path_existed", "boolean", true],
    ["result_file_count", "integer", true],
    ["duration_ms", "bigint", true],
    ["error_class", "text", true],
  ],
  hook_events: [
    ["record_uuid", "uuid", false],
    ["signal", "text", false],
    ["session_id", "uuid", false],
    ["file_key", "text", false],
    ["line_no", "bigint", false],
    ["occurred_at", "timestamptz", true],
    ["hook_event", "text", true],
    ["tool_name", "text", true],
    ["tool_use_id", "text", true],
    ["attachment_type", "text", true],
    ["is_blocking", "boolean", false],
    ["denial_kind", "text", true],
    ["hook_exit_code", "integer", true],
    ["duration_ms", "bigint", true],
    ["hook_count", "integer", true],
    ["hook_error_count", "integer", true],
    ["prevented_continuation", "boolean", true],
  ],
};

/** DDL type spelling -> information_schema.columns.data_type. */
export const CATALOG_TYPE: Readonly<Record<string, string>> = {
  text: "text",
  uuid: "uuid",
  bigint: "bigint",
  integer: "integer",
  smallint: "smallint",
  boolean: "boolean",
  timestamptz: "timestamp with time zone",
};

const BT = "\x60";

/** Spec §3.3 DDL followed by spec §3.4 views, verbatim. */
export const SQL = String.raw`
CREATE SCHEMA IF NOT EXISTS telemetry;
COMMENT ON SCHEMA telemetry IS
  'Stage-20 metadata-only session telemetry. NO free-text column may exist in this schema: every text column carries a CHECK restricting it to a fixed set or an anchored identifier pattern. Spec: docs/specs/2026-09-26-session-telemetry-big-thinker-spec.md';

-- 0. Per-file watermark (AD-3, AD-8). Identifiers, integers, timestamps only.
CREATE TABLE IF NOT EXISTS telemetry.ingest_files (
  file_key          text        PRIMARY KEY,
  project_slug      text        NOT NULL,
  transcript_kind   text        NOT NULL,
  session_id        uuid,
  first_record_uuid uuid,
  device_id         bigint      NOT NULL,
  inode             bigint      NOT NULL,
  byte_offset       bigint      NOT NULL DEFAULT 0,
  lines_consumed    bigint      NOT NULL DEFAULT 0,
  records_rejected  bigint      NOT NULL DEFAULT 0,
  first_ingested_at timestamptz NOT NULL DEFAULT now(),
  last_ingested_at  timestamptz NOT NULL DEFAULT now(),
  vanished_at       timestamptz,
  CONSTRAINT ingest_files_file_key_check CHECK (
    char_length(file_key) <= 512
    AND file_key ~ '^[A-Za-z0-9._-]{1,255}(/[A-Za-z0-9._-]{1,255}){1,5}$'
    AND file_key ~ '\.jsonl$'
    AND position('..' IN file_key) = 0),
  CONSTRAINT ingest_files_project_slug_check CHECK (
    project_slug ~ '^[A-Za-z0-9._-]{1,255}$' AND position('..' IN project_slug) = 0),
  CONSTRAINT ingest_files_transcript_kind_check CHECK (transcript_kind IN ('main', 'subagent')),
  CONSTRAINT ingest_files_counters_check CHECK (
    byte_offset >= 0 AND lines_consumed >= 0 AND records_rejected >= 0
    AND device_id >= 0 AND inode >= 0)
);

-- 1. Sessions. One row per sessionId (first record's sessionId, never the filename).
CREATE TABLE IF NOT EXISTS telemetry.sessions (
  session_id        uuid        PRIMARY KEY,
  project_slug      text        NOT NULL,
  first_ts          timestamptz,
  last_ts           timestamptz,
  cli_version       text,
  first_ingested_at timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sessions_project_slug_check CHECK (
    project_slug ~ '^[A-Za-z0-9._-]{1,255}$' AND position('..' IN project_slug) = 0),
  CONSTRAINT sessions_cli_version_check CHECK (
    cli_version IS NULL OR cli_version ~ '^[0-9]{1,4}(\.[0-9]{1,4}){1,3}$'),
  CONSTRAINT sessions_ts_order_check CHECK (
    first_ts IS NULL OR last_ts IS NULL OR first_ts <= last_ts)
);

-- 2. Turns = assistant API messages (AD-4).
CREATE TABLE IF NOT EXISTS telemetry.turns (
  message_id                  text        PRIMARY KEY,
  session_id                  uuid        NOT NULL REFERENCES telemetry.sessions(session_id) ON DELETE CASCADE,
  file_key                    text        NOT NULL REFERENCES telemetry.ingest_files(file_key) ON DELETE CASCADE,
  is_sidechain                boolean,
  started_at                  timestamptz,
  ended_at                    timestamptz,
  model                       text        NOT NULL DEFAULT 'other',
  stop_reason                 text,
  has_thinking                boolean     NOT NULL DEFAULT false,
  input_tokens                bigint,
  output_tokens               bigint,
  cache_read_input_tokens     bigint,
  cache_creation_input_tokens bigint,
  CONSTRAINT turns_file_key_check CHECK (
    char_length(file_key) <= 512
    AND file_key ~ '^[A-Za-z0-9._-]{1,255}(/[A-Za-z0-9._-]{1,255}){1,5}$'
    AND file_key ~ '\.jsonl$'
    AND position('..' IN file_key) = 0),
  CONSTRAINT turns_message_id_check CHECK (message_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  CONSTRAINT turns_model_check CHECK (
    model ~ '^claude-[a-z0-9-]{1,56}$' OR model IN ('synthetic', 'other')),
  CONSTRAINT turns_stop_reason_check CHECK (
    stop_reason IS NULL OR stop_reason IN
      ('end_turn', 'tool_use', 'max_tokens', 'stop_sequence', 'pause_turn', 'refusal', 'other')),
  CONSTRAINT turns_tokens_check CHECK (
    COALESCE(input_tokens, 0) >= 0 AND COALESCE(output_tokens, 0) >= 0
    AND COALESCE(cache_read_input_tokens, 0) >= 0 AND COALESCE(cache_creation_input_tokens, 0) >= 0),
  CONSTRAINT turns_ts_order_check CHECK (
    started_at IS NULL OR ended_at IS NULL OR started_at <= ended_at)
);
CREATE INDEX IF NOT EXISTS turns_session_idx ON telemetry.turns (session_id);
CREATE INDEX IF NOT EXISTS turns_started_idx ON telemetry.turns (started_at);
CREATE INDEX IF NOT EXISTS turns_file_idx    ON telemetry.turns (file_key);

-- 3. Tool calls. One row per tool_use block; result facts merged in when the paired tool_result is seen.
CREATE TABLE IF NOT EXISTS telemetry.tool_calls (
  tool_use_id       text        PRIMARY KEY,
  session_id        uuid        NOT NULL REFERENCES telemetry.sessions(session_id) ON DELETE CASCADE,
  file_key          text        NOT NULL REFERENCES telemetry.ingest_files(file_key) ON DELETE CASCADE,
  message_id        text,
  line_no           bigint      NOT NULL,
  block_index       smallint    NOT NULL,
  tool_name         text        NOT NULL,
  started_at        timestamptz,
  finished_at       timestamptz,
  has_result        boolean     NOT NULL DEFAULT false,
  is_error          boolean,
  interrupted       boolean,
  hook_blocked      boolean     NOT NULL DEFAULT false,
  denial_kind       text,
  path_existed      boolean,
  result_file_count integer,
  duration_ms       bigint GENERATED ALWAYS AS (
    CASE WHEN finished_at >= started_at
         THEN (EXTRACT(EPOCH FROM (finished_at - started_at)) * 1000)::bigint
    END) STORED,
  error_class       text GENERATED ALWAYS AS (
    CASE
      WHEN hook_blocked                    THEN 'hook_denied'
      WHEN denial_kind = 'permission_rule' THEN 'permission_denied'
      WHEN denial_kind = 'user_rejected'   THEN 'user_rejected'
      WHEN denial_kind IS NOT NULL         THEN 'other'
      WHEN interrupted IS TRUE             THEN 'interrupted'
      WHEN NOT has_result                  THEN 'no_result'
      WHEN is_error IS TRUE                THEN 'tool_error'
      WHEN is_error IS FALSE               THEN 'none'
      ELSE 'other'
    END) STORED,
  CONSTRAINT tool_calls_file_key_check CHECK (
    char_length(file_key) <= 512
    AND file_key ~ '^[A-Za-z0-9._-]{1,255}(/[A-Za-z0-9._-]{1,255}){1,5}$'
    AND file_key ~ '\.jsonl$'
    AND position('..' IN file_key) = 0),
  CONSTRAINT tool_calls_tool_use_id_check CHECK (tool_use_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  CONSTRAINT tool_calls_message_id_check  CHECK (message_id IS NULL OR message_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  CONSTRAINT tool_calls_tool_name_check   CHECK (tool_name ~ '^[A-Za-z0-9_.:-]{1,128}$'),
  CONSTRAINT tool_calls_denial_kind_check CHECK (
    denial_kind IS NULL OR denial_kind IN ('permission_rule', 'user_rejected', 'other')),
  CONSTRAINT tool_calls_error_class_check CHECK (error_class IN
    ('none', 'tool_error', 'hook_denied', 'permission_denied', 'user_rejected',
     'interrupted', 'no_result', 'other')),
  CONSTRAINT tool_calls_path_existed_check CHECK (path_existed IS NULL OR tool_name = 'Write'),
  CONSTRAINT tool_calls_result_file_count_check CHECK (
    result_file_count IS NULL OR (result_file_count >= 0 AND tool_name IN ('Glob', 'Grep'))),
  CONSTRAINT tool_calls_position_check CHECK (line_no >= 1 AND block_index >= 0)
);
CREATE INDEX IF NOT EXISTS tool_calls_session_idx   ON telemetry.tool_calls (session_id);
CREATE INDEX IF NOT EXISTS tool_calls_started_idx   ON telemetry.tool_calls (started_at);
CREATE INDEX IF NOT EXISTS tool_calls_name_time_idx ON telemetry.tool_calls (tool_name, started_at);
CREATE INDEX IF NOT EXISTS tool_calls_file_line_idx ON telemetry.tool_calls (file_key, line_no, block_index);

-- 4. Hook events. Three structural signals; the two denial signals are 'hook_attachment'
--    with is_blocking and 'tool_denial' (brownfield §5).
CREATE TABLE IF NOT EXISTS telemetry.hook_events (
  record_uuid            uuid        NOT NULL,
  signal                 text        NOT NULL,
  session_id             uuid        NOT NULL REFERENCES telemetry.sessions(session_id) ON DELETE CASCADE,
  file_key               text        NOT NULL REFERENCES telemetry.ingest_files(file_key) ON DELETE CASCADE,
  line_no                bigint      NOT NULL,
  occurred_at            timestamptz,
  hook_event             text,
  tool_name              text,
  tool_use_id            text,
  attachment_type        text,
  is_blocking            boolean     NOT NULL DEFAULT false,
  denial_kind            text,
  hook_exit_code         integer,
  duration_ms            bigint,
  hook_count             integer,
  hook_error_count       integer,
  prevented_continuation boolean,
  PRIMARY KEY (record_uuid, signal),
  CONSTRAINT hook_events_file_key_check CHECK (
    char_length(file_key) <= 512
    AND file_key ~ '^[A-Za-z0-9._-]{1,255}(/[A-Za-z0-9._-]{1,255}){1,5}$'
    AND file_key ~ '\.jsonl$'
    AND position('..' IN file_key) = 0),
  CONSTRAINT hook_events_signal_check CHECK (
    signal IN ('hook_attachment', 'tool_denial', 'stop_hook_summary')),
  CONSTRAINT hook_events_hook_event_check CHECK (hook_event IS NULL OR hook_event IN
    ('SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SubagentStop', 'other')),
  CONSTRAINT hook_events_tool_name_check CHECK (
    tool_name IS NULL OR tool_name ~ '^[A-Za-z0-9_.:-]{1,128}$'),
  CONSTRAINT hook_events_tool_use_id_check CHECK (
    tool_use_id IS NULL OR tool_use_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  CONSTRAINT hook_events_attachment_type_check CHECK (attachment_type IS NULL OR attachment_type IN
    ('hook_success', 'hook_blocking_error', 'hook_system_message', 'hook_additional_context', 'other')),
  CONSTRAINT hook_events_denial_kind_check CHECK (
    denial_kind IS NULL OR denial_kind IN ('permission_rule', 'user_rejected', 'other')),
  CONSTRAINT hook_events_signal_shape_check CHECK (
    (signal = 'hook_attachment'   AND attachment_type IS NOT NULL AND denial_kind IS NULL)
 OR (signal = 'tool_denial'       AND denial_kind IS NOT NULL AND attachment_type IS NULL)
 OR (signal = 'stop_hook_summary' AND attachment_type IS NULL AND denial_kind IS NULL)),
  -- COALESCE is load-bearing: a CHECK that evaluates to NULL PASSES, so a bare
  -- ${BT}attachment_type = 'hook_blocking_error'${BT} on a NULL attachment_type would let
  -- any is_blocking value through on the other two signals.
  CONSTRAINT hook_events_blocking_check CHECK (
    is_blocking = (signal = 'tool_denial'
                   OR COALESCE(attachment_type = 'hook_blocking_error', false)
                   OR (signal = 'stop_hook_summary' AND COALESCE(prevented_continuation, false)))),
  CONSTRAINT hook_events_numbers_check CHECK (
    COALESCE(duration_ms, 0) >= 0 AND COALESCE(hook_count, 0) >= 0
    AND COALESCE(hook_error_count, 0) >= 0 AND line_no >= 1)
);
CREATE INDEX IF NOT EXISTS hook_events_session_idx  ON telemetry.hook_events (session_id);
CREATE INDEX IF NOT EXISTS hook_events_time_idx     ON telemetry.hook_events (occurred_at);
CREATE INDEX IF NOT EXISTS hook_events_tool_use_idx ON telemetry.hook_events (tool_use_id) WHERE tool_use_id IS NOT NULL;
-- REQ-TEL-002d. Structural retry (Q2 default). Partition = one transcript stream (file).
CREATE OR REPLACE VIEW telemetry.tool_call_retries AS
WITH ordered AS (
  SELECT tc.tool_use_id, tc.session_id, tc.file_key, tc.message_id, tc.tool_name,
         tc.started_at, tc.error_class,
         lag(tc.tool_name)   OVER w AS prev_tool_name,
         lag(tc.message_id)  OVER w AS prev_message_id,
         lag(tc.error_class) OVER w AS prev_error_class,
         lag(tc.finished_at) OVER w AS prev_finished_at
    FROM telemetry.tool_calls tc
  WINDOW w AS (PARTITION BY tc.file_key ORDER BY tc.line_no, tc.block_index)
)
SELECT tool_use_id, session_id, file_key, tool_name, started_at,
       COALESCE(prev_tool_name = tool_name
                AND prev_message_id IS DISTINCT FROM message_id
                AND prev_error_class IN ('tool_error', 'hook_denied', 'permission_denied', 'interrupted')
                AND started_at >= prev_finished_at
                AND started_at - prev_finished_at <= interval '120 seconds',
                false) AS is_retry
  FROM ordered;

-- REQ-TEL-013. Path-guessing rate (definition §3.9).
CREATE OR REPLACE VIEW telemetry.path_guessing_weekly AS
WITH base AS (
  SELECT to_char(date_trunc('week', tc.started_at AT TIME ZONE 'UTC'), 'IYYY-"W"IW') AS iso_week,
         s.project_slug, tc.tool_name, tc.has_result, tc.error_class,
         tc.result_file_count, tc.path_existed
    FROM telemetry.tool_calls tc
    JOIN telemetry.sessions s USING (session_id)
   WHERE tc.started_at IS NOT NULL
), agg AS (
  SELECT iso_week, COALESCE(project_slug, '*all*') AS project_slug,
         count(*) FILTER (WHERE tool_name = 'Read' AND has_result)                   AS read_calls,
         count(*) FILTER (WHERE tool_name = 'Read' AND error_class = 'tool_error')   AS read_misses,
         count(*) FILTER (WHERE tool_name = 'Glob' AND result_file_count IS NOT NULL) AS glob_calls,
         count(*) FILTER (WHERE tool_name = 'Glob' AND result_file_count = 0)        AS glob_zero_hits,
         count(*) FILTER (WHERE tool_name = 'Write' AND path_existed IS FALSE)       AS write_new_paths,
         count(*) FILTER (WHERE tool_name = 'Write' AND path_existed IS TRUE)        AS write_existing_paths
    FROM base
   GROUP BY GROUPING SETS ((iso_week, project_slug), (iso_week))
)
SELECT iso_week, project_slug,
       read_calls, read_misses, glob_calls, glob_zero_hits,
       write_new_paths, write_existing_paths,
       round(read_misses::numeric    / NULLIF(read_calls, 0), 4) AS path_guess_rate,
       round(glob_zero_hits::numeric / NULLIF(glob_calls, 0), 4) AS glob_zero_hit_rate
  FROM agg;

-- REQ-TEL-014. Trend aggregates. Aggregates only; no ids in any output column.
CREATE OR REPLACE VIEW telemetry.tool_weekly AS
SELECT to_char(date_trunc('week', tc.started_at AT TIME ZONE 'UTC'), 'IYYY-"W"IW') AS iso_week,
       s.project_slug, tc.tool_name,
       count(*)                                                AS calls,
       count(*) FILTER (WHERE tc.error_class = 'none')              AS ok_calls,
       count(*) FILTER (WHERE tc.error_class = 'tool_error')        AS tool_errors,
       count(*) FILTER (WHERE tc.error_class = 'hook_denied')       AS hook_denials,
       count(*) FILTER (WHERE tc.error_class = 'permission_denied') AS permission_denials,
       count(*) FILTER (WHERE tc.error_class = 'user_rejected')     AS user_rejections,
       count(*) FILTER (WHERE tc.error_class = 'interrupted')       AS interrupted,
       count(*) FILTER (WHERE tc.error_class = 'no_result')         AS no_result,
       count(*) FILTER (WHERE tc.error_class = 'other')             AS other_class,
       count(*) FILTER (WHERE r.is_retry)                           AS retries,
       percentile_cont(0.5)  WITHIN GROUP (ORDER BY tc.duration_ms) AS p50_duration_ms,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY tc.duration_ms) AS p95_duration_ms
  FROM telemetry.tool_calls tc
  JOIN telemetry.sessions s USING (session_id)
  JOIN telemetry.tool_call_retries r USING (tool_use_id)
 WHERE tc.started_at IS NOT NULL
 GROUP BY 1, 2, 3;

CREATE OR REPLACE VIEW telemetry.hook_weekly AS
SELECT to_char(date_trunc('week', he.occurred_at AT TIME ZONE 'UTC'), 'IYYY-"W"IW') AS iso_week,
       s.project_slug, he.signal, he.hook_event, he.tool_name,
       count(*)                                    AS events,
       count(*) FILTER (WHERE he.is_blocking)      AS blocking_events,
       count(*) FILTER (WHERE he.denial_kind = 'permission_rule') AS permission_rule_denials,
       count(*) FILTER (WHERE he.denial_kind = 'user_rejected')   AS user_rejected_denials,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY he.duration_ms) AS p95_hook_duration_ms
  FROM telemetry.hook_events he
  JOIN telemetry.sessions s USING (session_id)
 WHERE he.occurred_at IS NOT NULL
 GROUP BY 1, 2, 3, 4, 5;

CREATE OR REPLACE VIEW telemetry.session_weekly AS
SELECT to_char(date_trunc('week', s.first_ts AT TIME ZONE 'UTC'), 'IYYY-"W"IW') AS iso_week,
       s.project_slug,
       count(DISTINCT s.session_id)                                  AS sessions,
       count(t.message_id)                                           AS assistant_turns,
       sum(t.output_tokens)                                          AS output_tokens,
       count(t.message_id) FILTER (WHERE t.stop_reason = 'max_tokens') AS max_token_stops
  FROM telemetry.sessions s
  LEFT JOIN telemetry.turns t USING (session_id)
 WHERE s.first_ts IS NOT NULL
 GROUP BY 1, 2;

-- Phase B staleness rule (§4.14). One row, one timestamptz column, no ids.
-- Exists so that big_thinker*.py never needs a FROM on a base table (T-B-EGR-2).
CREATE OR REPLACE VIEW telemetry.ingest_freshness AS
SELECT max(last_ingested_at) AS last_ingested_at
  FROM telemetry.ingest_files;
`;

const LOG = "[stage-20]";

interface CatalogColumn {
  table_name: string;
  column_name: string;
  data_type: string;
  is_nullable: string;
}

/**
 * G2: compare what exists in `telemetry` with what this migration declares.
 * Returns the list of mismatches (empty when every present relation matches).
 * Missing tables are not a mismatch: `CREATE TABLE IF NOT EXISTS` creates them.
 */
async function shapeMismatches(pool: Pool): Promise<{ mismatches: string[]; presentTables: string[] }> {
  const mismatches: string[] = [];

  const rels = await pool.query(
    `SELECT c.relname, c.relkind::text AS relkind
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind = ANY($2::"char"[])
      ORDER BY c.relname`,
    [SCHEMA, ["r", "v", "m", "p", "f"]]);
  const tables = new Set<string>(TABLES);
  const views = new Set<string>(VIEWS);
  const presentTables: string[] = [];
  for (const row of rels.rows as { relname: string; relkind: string }[]) {
    if (tables.has(row.relname)) {
      if (row.relkind !== "r") {
        mismatches.push(`${row.relname}: relkind=${row.relkind} (want r)`);
      } else {
        presentTables.push(row.relname);
      }
    } else if (views.has(row.relname)) {
      if (row.relkind !== "v") mismatches.push(`${row.relname}: relkind=${row.relkind} (want v)`);
    } else {
      mismatches.push(`${row.relname}: unexpected relation (relkind=${row.relkind}) in schema ${SCHEMA}`);
    }
  }

  if (presentTables.length > 0) {
    const cols = await pool.query(
      `SELECT table_name, column_name, data_type, is_nullable
         FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = ANY($2::text[])
        ORDER BY table_name, ordinal_position`,
      [SCHEMA, presentTables]);
    const byTable = new Map<string, CatalogColumn[]>();
    for (const c of cols.rows as CatalogColumn[]) {
      const list = byTable.get(c.table_name) ?? [];
      list.push(c);
      byTable.set(c.table_name, list);
    }
    for (const t of presentTables) {
      const want = TABLE_SHAPES[t as (typeof TABLES)[number]];
      const have = byTable.get(t) ?? [];
      const haveByName = new Map(have.map((c) => [c.column_name, c]));
      for (const [name, ddlType, nullable] of want) {
        const c = haveByName.get(name);
        if (c === undefined) {
          mismatches.push(`${t}.${name}: column absent`);
          continue;
        }
        if (c.data_type !== CATALOG_TYPE[ddlType]) {
          mismatches.push(`${t}.${name}: data_type=${c.data_type} (want ${CATALOG_TYPE[ddlType]})`);
        }
        const wantNullable = nullable ? "YES" : "NO";
        if (c.is_nullable !== wantNullable) {
          mismatches.push(`${t}.${name}: is_nullable=${c.is_nullable} (want ${wantNullable})`);
        }
      }
      const wantNames = new Set(want.map(([n]) => n));
      for (const c of have) {
        if (!wantNames.has(c.column_name)) mismatches.push(`${t}.${c.column_name}: unexpected column`);
      }
    }
  }
  return { mismatches, presentTables };
}

export async function migrateTelemetrySchema(pool: Pool, dryRun: boolean): Promise<void> {
  // G1 (fatal in BOTH modes): generated columns need PostgreSQL 12+. A dry run
  // against an older server would describe DDL that can never apply.
  const ver = await pool.query(`SELECT current_setting('server_version_num')::int AS v`);
  const v = Number(ver.rows[0].v);
  if (!(v >= 120000)) {
    throw new Error(`stage-20: server_version_num ${v} < 120000 (generated columns need PostgreSQL 12+)`);
  }
  console.log(`${LOG} server_version_num ${v} (>= 120000)`);

  const ns = await pool.query(`SELECT to_regnamespace($1) IS NOT NULL AS present`, [SCHEMA]);
  const schemaPresent = ns.rows[0].present === true;
  console.log(`${LOG} schema ${SCHEMA} present: ${schemaPresent}`);

  // G2: the shape gate.
  let presentTables: string[] = [];
  if (!schemaPresent) {
    console.log(`${LOG} shape gate: schema absent, first apply`);
  } else {
    const g2 = await shapeMismatches(pool);
    presentTables = g2.presentTables;
    if (g2.mismatches.length > 0) {
      const msg =
        `stage-20: schema ${SCHEMA} exists with the WRONG SHAPE: ${g2.mismatches.join("; ")}. ` +
        `CREATE TABLE IF NOT EXISTS would silently no-op over it and this run would report ` +
        `success over a schema whose free-text invariant is unproven. Reconcile it by hand ` +
        `(see rollback/README.md) before applying.`;
      if (!dryRun) throw new Error(msg);
      console.log(`${LOG}[dry-run] WOULD FAIL: ${msg}`);
    } else {
      console.log(`${LOG} shape gate: ${presentTables.length} of ${TABLES.length} table(s) present, ` +
                  `all match the declared shape; a second apply, not a conflict`);
    }
  }

  // G3: existing constraints and views, reported (never asserted), so a repeat
  // apply is visibly a repeat and a partial state is visible before commit.
  if (schemaPresent) {
    const cons = await pool.query(
      `SELECT count(*)::int AS n
         FROM pg_constraint con
         JOIN pg_namespace n ON n.oid = con.connamespace
        WHERE n.nspname = $1`,
      [SCHEMA]);
    const vws = await pool.query(
      `SELECT c.relname
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relkind = 'v'
        ORDER BY c.relname`,
      [SCHEMA]);
    const names = (vws.rows as { relname: string }[]).map((r) => r.relname);
    console.log(`${LOG} existing constraints: ${cons.rows[0].n}, views: ${names.length}` +
                (names.length ? ` (${names.join(", ")})` : ""));
  } else {
    console.log(`${LOG} existing constraints: 0, views: 0`);
  }

  // G4: row counts of existing tables. The identifiers come only from the
  // constant TABLES list and are quoted server-side by format('%I'); the query
  // text is composed by Postgres, never by string concatenation here.
  if (presentTables.length === 0) {
    console.log(`${LOG} existing row counts: (${schemaPresent ? "no tables" : "schema absent"})`);
  } else {
    const parts: string[] = [];
    for (const t of presentTables) {
      const q = await pool.query(
        `SELECT format('SELECT count(*)::bigint AS n FROM %I.%I', $1::text, $2::text) AS q`,
        [SCHEMA, t]);
      const n = await pool.query(String(q.rows[0].q));
      parts.push(`${t}=${n.rows[0].n}`);
    }
    console.log(`${LOG} existing row counts: ${parts.join(", ")}`);
  }

  if (dryRun) {
    console.log(`${LOG}[dry-run] telemetry schema:\n` + SQL);
    return;
  }

  // ONE TRANSACTION on an EXPLICIT CLIENT: pool.query() may take a different
  // pooled connection per call and SET LOCAL dies with its transaction, so a
  // bare SET LOCAL would be cosmetic (stage-18/19 reasoning).
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '60s'");
    await client.query(SQL);
    await client.query("COMMIT");
  } catch (e) {
    // The rollback has its own try/catch so a dead connection cannot mask the
    // ORIGINAL DDL error with its own failure.
    try {
      await client.query("ROLLBACK");
    } catch (rb) {
      console.log(`${LOG} ROLLBACK itself failed (reporting the DDL error instead): ` +
                  `${(rb as Error).message}`);
    }
    throw new Error(`stage-20 telemetry-schema DDL failed: ${(e as Error).message}`);
  } finally {
    client.release();
  }
  console.log(`${LOG} schema ${SCHEMA} applied: ${TABLES.length} tables, ${VIEWS.length} views`);
}
