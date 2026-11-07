-- Stage #13: Episodic & transcripts offload — 3 tables in memory schema
-- Idempotent (IF NOT EXISTS). Re-runnable.
-- Applied by the stage-13 schema-integrity vitest test.
--
-- Schema split rationale: content-bearing tables go under memory.*;
-- audit/operational rows stay under operational.* (Stage #8).
--
-- Convention (matches Stage #8):
--   id          UUID primary key. Migrated rows: original Qdrant point UUID.
--               Dual-write rows: same UUID we sent to Qdrant.
--   qdrant_id   TEXT UNIQUE NOT NULL — original Qdrant point id as TEXT.
--   payload     JSONB NOT NULL — full original Qdrant payload, lossless.
--   migrated_at TIMESTAMPTZ NULL — non-null for migrate-*.ts rows, null for dual-write rows.
--   created_at  TIMESTAMPTZ NOT NULL DEFAULT now() — row insertion time.

CREATE SCHEMA IF NOT EXISTS memory;

SET search_path TO memory, public;

-- 1. memory.episodes ------------------------------------------------------
-- Rich first-class columns for queryability (per operator brief).
-- Array columns (agents_invoked, tools_used, files_modified, learnings)
-- enable GIN-indexed array containment queries.
CREATE TABLE IF NOT EXISTS memory.episodes (
  id                UUID PRIMARY KEY,
  qdrant_id         TEXT UNIQUE NOT NULL,
  task              TEXT,
  project           TEXT,
  status            TEXT,
  outcome           TEXT,
  agents_invoked    TEXT[] NOT NULL DEFAULT '{}',
  tools_used        TEXT[] NOT NULL DEFAULT '{}',
  files_modified    TEXT[] NOT NULL DEFAULT '{}',
  learnings         TEXT[] NOT NULL DEFAULT '{}',
  full_transcript   TEXT,
  started_at        TIMESTAMPTZ,
  completed_at      TIMESTAMPTZ,
  duration_ms       BIGINT,
  sensitivity       TEXT,
  metadata          JSONB NOT NULL DEFAULT '{}'::jsonb,
  payload           JSONB NOT NULL,
  migrated_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS episodes_project_completed_idx ON memory.episodes (project, completed_at DESC);
CREATE INDEX IF NOT EXISTS episodes_project_started_idx   ON memory.episodes (project, started_at DESC);
CREATE INDEX IF NOT EXISTS episodes_status_idx            ON memory.episodes (status);
CREATE INDEX IF NOT EXISTS episodes_agents_gin            ON memory.episodes USING GIN (agents_invoked);
CREATE INDEX IF NOT EXISTS episodes_tools_gin             ON memory.episodes USING GIN (tools_used);
CREATE INDEX IF NOT EXISTS episodes_files_gin             ON memory.episodes USING GIN (files_modified);
CREATE INDEX IF NOT EXISTS episodes_learnings_gin         ON memory.episodes USING GIN (learnings);
CREATE INDEX IF NOT EXISTS episodes_payload_gin           ON memory.episodes USING GIN (payload);

-- 2. memory.session_transcripts ------------------------------------------
-- Full-text searchable conversation transcripts. content_tsv is a STORED
-- generated column — sub-millisecond GIN lookup at any scale, no triggers.
CREATE TABLE IF NOT EXISTS memory.session_transcripts (
  id                    UUID PRIMARY KEY,
  qdrant_id             TEXT UNIQUE NOT NULL,
  session_id            TEXT,
  project               TEXT,
  content               TEXT,
  content_tsv           tsvector GENERATED ALWAYS AS (
                          to_tsvector('english', coalesce(content, ''))
                        ) STORED,
  message_count         INTEGER,
  user_message_count    INTEGER,
  has_corrections       BOOLEAN,
  has_decisions         BOOLEAN,
  extraction_tier       TEXT,
  recorded_at           TIMESTAMPTZ,
  expires_at            TIMESTAMPTZ,
  payload               JSONB NOT NULL,
  migrated_at           TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS session_transcripts_content_tsv_gin     ON memory.session_transcripts USING GIN (content_tsv);
CREATE INDEX IF NOT EXISTS session_transcripts_session_idx         ON memory.session_transcripts (session_id);
CREATE INDEX IF NOT EXISTS session_transcripts_project_recorded_idx ON memory.session_transcripts (project, recorded_at DESC);
CREATE INDEX IF NOT EXISTS session_transcripts_payload_gin         ON memory.session_transcripts USING GIN (payload);

-- 3. memory.migration_tracker --------------------------------------------
-- Cross-session migration audit. Logged by each migration run for diagnostics.
-- NOT a security audit (CISO C-S13-H) — operational diagnostics only.
CREATE TABLE IF NOT EXISTS memory.migration_tracker (
  id            BIGSERIAL PRIMARY KEY,
  stage         TEXT NOT NULL,
  collection    TEXT NOT NULL,
  run_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  q_count       INTEGER NOT NULL,
  p_count       INTEGER NOT NULL,
  scrolled      INTEGER NOT NULL,
  inserted      INTEGER NOT NULL,
  skipped       INTEGER NOT NULL,
  errored       INTEGER NOT NULL,
  dry_run       BOOLEAN NOT NULL DEFAULT false,
  notes         TEXT
);
CREATE INDEX IF NOT EXISTS migration_tracker_stage_run_idx ON memory.migration_tracker (stage, run_at DESC);
