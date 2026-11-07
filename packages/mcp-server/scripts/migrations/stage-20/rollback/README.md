# stage-20 rollback

Stage-20 creates one schema, `telemetry`: five tables (`ingest_files`,
`sessions`, `turns`, `tool_calls`, `hook_events`) and six views
(`tool_call_retries`, `path_guessing_weekly`, `tool_weekly`, `hook_weekly`,
`session_weekly`, `ingest_freshness`). It reads and alters nothing outside that
schema. The rollback is `telemetry-down.sql` in this directory:

```sql
DROP SCHEMA IF EXISTS telemetry CASCADE;
```

## Rollback is safe at any time

The schema holds **metadata only**: identifiers, enum values, counters,
booleans and timestamps. Every `text` column carries a CHECK restricting it to a
fixed set or an anchored identifier pattern, and there is no json, jsonb, bytea,
varchar or char column (`npm run parity:stage-20` re-proves this from the
catalog). Dropping it destroys no transcript text, because none was ever stored,
and no other schema depends on it.

## What is lost

Rows derived from JSONL transcripts that have **already been pruned** from
Claude Code's transcript directory cannot be rebuilt: the source is gone, so that history
(tool-call outcomes, durations, hook events, weekly trends) is lost for good.
Everything derived from JSONL still on disk is re-derivable: re-apply stage-20
and run the backfill again (spec §3.19 step 4).

## Order: stop the ingester first

If you run a scheduled job that ingests into this schema, stop or unload it
**before** dropping the schema, or its next run will fail against a missing schema.
This repository ships no such job; if you never installed one, skip this step.

## Running it

```bash
source scripts/lifecycle-env.sh
PGPASSWORD="$CLAUDE_MEMORY_PG_PASSWORD" psql \
  -h "$CLAUDE_MEMORY_PG_HOST" -p "$CLAUDE_MEMORY_PG_PORT" \
  -U "$CLAUDE_MEMORY_PG_USER" -d "$CLAUDE_MEMORY_PG_DB" \
  -v ON_ERROR_STOP=1 \
  -f scripts/migrations/stage-20/rollback/telemetry-down.sql
```

It prints `DROP SCHEMA` on success, or a NOTICE that the schema does not exist
if it was never applied.

Then `npm run parity:stage-20` exits 1: check 1 (source agreement) still
passes, and every database check reports the tables or views as absent. **That
is the correct post-rollback reading**, not a new problem.

## Server log control (CISO C-ST-09)

Postgres server-side error logging (`log_min_error_statement`,
`log_parameter_max_length_on_error`, and the DETAIL line "Failing row
contains") can write a failing statement's bound parameters and row into the
server log. The control is that every value the ingester binds is pre-validated
against the same pattern or enum as the CHECK it lands in, so a CHECK violation
is unreachable short of drift, which the tests and parity check catch. Rollback
changes nothing about this: after the drop there are no telemetry statements to
log.

## What rollback does NOT touch

| Not touched | Why |
|---|---|
| `memory.*`, `audit.*` | stage-20 never reads or alters them |
| Any JSONL transcript | the schema is derived from them; dropping it deletes no file |
| `dist/` | stage-20 has no `src/` involvement |
