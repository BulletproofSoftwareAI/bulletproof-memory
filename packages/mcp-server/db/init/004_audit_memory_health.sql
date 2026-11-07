-- Stage #10: DRM false-recall canary support.
-- audit.memory_health stores weekly canary-run results.
-- Idempotent.

CREATE SCHEMA IF NOT EXISTS audit;

SET search_path TO audit, public;

CREATE TABLE IF NOT EXISTS audit.memory_health (
  id                BIGSERIAL PRIMARY KEY,
  canary_run_id     TEXT NOT NULL,
  query             TEXT NOT NULL,
  expected_top_id   TEXT,
  actual_top_id     TEXT,
  lure_id           TEXT,
  lure_returned     BOOLEAN,
  unrelated_returned BOOLEAN,
  run_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  hit_rate          REAL,
  lure_fa_rate      REAL,
  unrelated_fa_rate REAL,
  case_count        INTEGER,
  notes             TEXT
);

CREATE INDEX IF NOT EXISTS memory_health_run_idx ON audit.memory_health (canary_run_id, run_at DESC);
CREATE INDEX IF NOT EXISTS memory_health_query_idx ON audit.memory_health (query);
