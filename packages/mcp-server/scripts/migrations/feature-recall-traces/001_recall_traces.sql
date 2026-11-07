-- Feature 2: Recall Traces. Lives in the COLD-tier Postgres (the CLAUDE_MEMORY_PG_* database).
-- Non-fatal: the MCP server never blocks recall on these writes (see src/recall-trace.ts).
-- Idempotent: every statement is IF NOT EXISTS / OR REPLACE, safe to re-run.
--
-- CISO Condition D — data exposure / access / retention (see docs/self-test.md and the
-- spec §2.2). audit.recall_trace.query persists full recall query text (a SECOND sink
-- for query text beyond the existing Qdrant AUDIT_LOG + its Postgres mirror). Access to
-- the `audit` schema MUST NOT be broader than the sensitivity of the underlying memories.
-- A retention prune is provided below (audit.prune_recall_traces) — default 90 days.

CREATE SCHEMA IF NOT EXISTS audit;

CREATE TABLE IF NOT EXISTS audit.recall_trace (
    trace_id        uuid        PRIMARY KEY,
    query           text        NOT NULL,
    project         text,
    strategy        text,                      -- 'graph-first' | 'vector-first'
    result_count    integer     NOT NULL DEFAULT 0,
    created_at      timestamptz NOT NULL DEFAULT now(),
    session_id      text,                      -- best-effort; may be null
    agent_id        text                       -- best-effort; may be null
);

CREATE INDEX IF NOT EXISTS idx_recall_trace_created_at
    ON audit.recall_trace (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_recall_trace_project
    ON audit.recall_trace (project);

CREATE TABLE IF NOT EXISTS audit.recall_trace_result (
    id              bigserial   PRIMARY KEY,
    trace_id        uuid        NOT NULL
                        REFERENCES audit.recall_trace(trace_id) ON DELETE CASCADE,
    memory_id       text        NOT NULL,      -- Qdrant point id (uuid-as-text) or cold qdrant_id
    rank            integer     NOT NULL,       -- 1-based position in the returned list
    score           double precision,           -- combined_score at recall time
    tier            text,                        -- hot|warm|cold|long_term|short_term|graph
    -- feedback columns, filled later by memory_trace_feedback (nullable until then):
    was_used        boolean,
    ignore_reason   text,
    feedback_at     timestamptz
);

CREATE INDEX IF NOT EXISTS idx_recall_trace_result_trace
    ON audit.recall_trace_result (trace_id);
CREATE INDEX IF NOT EXISTS idx_recall_trace_result_memory
    ON audit.recall_trace_result (memory_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_recall_trace_result_trace_memory
    ON audit.recall_trace_result (trace_id, memory_id);

-- CISO Condition D #2 — retention/prune. No TTL exists by default, so query text
-- would accumulate indefinitely. Chosen retention: 90 days (matches the codebase's
-- DEFAULT_HALFLIFE_DAYS fallback and the longest-lived non-sticky memory horizon).
-- Call periodically (e.g. from the decay-sweep n8n workflow or a cron):
--   SELECT audit.prune_recall_traces(90);
-- CASCADE removes the child recall_trace_result rows automatically.
CREATE OR REPLACE FUNCTION audit.prune_recall_traces(retain_days integer DEFAULT 90)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
    deleted integer;
BEGIN
    DELETE FROM audit.recall_trace
    WHERE created_at < now() - make_interval(days => retain_days);
    GET DIAGNOSTICS deleted = ROW_COUNT;
    RETURN deleted;
END;
$$;

-- CISO Condition D #3 — forgotten-memory gap (documented, acceptable for v1):
-- memory_forget deleting a memory from Qdrant does NOT cascade-delete its
-- audit.recall_trace_result.memory_id references (the ON DELETE CASCADE only fires
-- from recall_trace -> recall_trace_result, not from memory deletion). A forgotten
-- memory's ID can still appear in old trace rows. Trace rows are analytics, not a
-- live index, so this is by design; the retention prune eventually clears them.
