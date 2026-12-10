-- memory.beliefs: a typed beliefs table on the relational tier. One row per belief, with
-- a bounded confidence (0 to 1), the provenance it was derived from (jsonb, for example
-- {"derived_from": ["<memory id>", ...]}) and when a writer last refreshed it.
-- For external writers: the server neither reads nor changes it. Additive; nothing else
-- depends on it.
-- Idempotent (IF NOT EXISTS).
CREATE TABLE IF NOT EXISTS memory.beliefs (
  id           text PRIMARY KEY,
  content      text,
  confidence   numeric NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  provenance   jsonb NOT NULL DEFAULT '{}'::jsonb,
  freshness_ts timestamptz NOT NULL DEFAULT now()
);
