-- Stage #11: Cold tier offload — memory.memories_cold
-- Idempotent (IF NOT EXISTS).
--
-- pg_trgm and pgvector + pgcrypto + btree_gin already installed by Stage #7 init.sql.

SET search_path TO memory, public;

CREATE TABLE IF NOT EXISTS memory.memories_cold (
  id                UUID PRIMARY KEY,
  qdrant_id         TEXT UNIQUE NOT NULL,
  content           TEXT,
  content_tsv       tsvector GENERATED ALWAYS AS (
                      to_tsvector('english', coalesce(content, ''))
                    ) STORED,
  type              TEXT,
  tags              TEXT[] NOT NULL DEFAULT '{}',
  project           TEXT,
  sensitivity       TEXT,
  created_at        TIMESTAMPTZ,
  last_accessed_at  TIMESTAMPTZ,
  access_count      INTEGER NOT NULL DEFAULT 0,
  expires_at        TIMESTAMPTZ,
  source            TEXT,
  payload           JSONB NOT NULL,
  migrated_at       TIMESTAMPTZ,
  created_row_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- GIN index on tsvector for full-text search.
CREATE INDEX IF NOT EXISTS memories_cold_content_tsv_gin
  ON memory.memories_cold USING GIN (content_tsv);

-- GIN index on content for trigram fuzzy match (pg_trgm).
CREATE INDEX IF NOT EXISTS memories_cold_content_trgm_gin
  ON memory.memories_cold USING GIN (content gin_trgm_ops);

-- GIN index on tags array for containment queries.
CREATE INDEX IF NOT EXISTS memories_cold_tags_gin
  ON memory.memories_cold USING GIN (tags);

-- btree composite for project-scoped recency queries.
CREATE INDEX IF NOT EXISTS memories_cold_project_last_accessed_idx
  ON memory.memories_cold (project, last_accessed_at DESC);

-- btree on created_at for time-range filters.
CREATE INDEX IF NOT EXISTS memories_cold_created_idx
  ON memory.memories_cold (created_at DESC);

-- GIN on payload for arbitrary jsonb queries.
CREATE INDEX IF NOT EXISTS memories_cold_payload_gin
  ON memory.memories_cold USING GIN (payload);
