-- Stage #8: Operational data offload — 12 tables in operational schema
-- Idempotent (IF NOT EXISTS). Re-runnable.
-- Applied by the stage-8 schema-integrity vitest test.
--
-- Convention:
--   id         UUID primary key. For migration rows, set to the original Qdrant point id.
--              For native dual-write rows, set to the same UUID we sent to Qdrant.
--   qdrant_id  TEXT UNIQUE NOT NULL — original Qdrant point id as TEXT (for joins/lookups
--              independent of the UUID type).
--   payload    JSONB NOT NULL — full original Qdrant payload, lossless.
--   migrated_at TIMESTAMPTZ NULL — non-null for rows landed by migrate-*.ts, null for
--              rows landed by the runtime dual-write mirror.
--   created_at TIMESTAMPTZ NOT NULL DEFAULT now() — row insertion time.
--
-- Hot-query columns are denormalized OUT of payload for index speed; payload retains
-- the full original record so nothing is lost.

SET search_path TO operational, public;

-- 1. audit_log -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS operational.audit_log (
  id           UUID PRIMARY KEY,
  qdrant_id    TEXT UNIQUE NOT NULL,
  action       TEXT,
  timestamp    TIMESTAMPTZ,
  session_id   TEXT,
  project      TEXT,
  sensitivity  TEXT,
  details      JSONB,
  payload      JSONB NOT NULL,
  migrated_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_log_action_ts_idx   ON operational.audit_log (action, timestamp DESC);
CREATE INDEX IF NOT EXISTS audit_log_project_ts_idx  ON operational.audit_log (project, timestamp DESC);
CREATE INDEX IF NOT EXISTS audit_log_payload_gin     ON operational.audit_log USING GIN (payload);

-- 2. forensic_events ------------------------------------------------------
CREATE TABLE IF NOT EXISTS operational.forensic_events (
  id           UUID PRIMARY KEY,
  qdrant_id    TEXT UNIQUE NOT NULL,
  event_type   TEXT,
  severity     TEXT,
  timestamp    TIMESTAMPTZ,
  project      TEXT,
  sensitivity  TEXT,
  payload      JSONB NOT NULL,
  migrated_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS forensic_events_type_ts_idx ON operational.forensic_events (event_type, timestamp DESC);
CREATE INDEX IF NOT EXISTS forensic_events_severity_idx ON operational.forensic_events (severity);
CREATE INDEX IF NOT EXISTS forensic_events_payload_gin  ON operational.forensic_events USING GIN (payload);

-- 3. guardian_audit_log ---------------------------------------------------
CREATE TABLE IF NOT EXISTS operational.guardian_audit_log (
  id           UUID PRIMARY KEY,
  qdrant_id    TEXT UNIQUE NOT NULL,
  action       TEXT,
  decision     TEXT,
  timestamp    TIMESTAMPTZ,
  project      TEXT,
  sensitivity  TEXT,
  payload      JSONB NOT NULL,
  migrated_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS guardian_audit_log_action_ts_idx ON operational.guardian_audit_log (action, timestamp DESC);
CREATE INDEX IF NOT EXISTS guardian_audit_log_payload_gin   ON operational.guardian_audit_log USING GIN (payload);

-- 4. benchmark_runs -------------------------------------------------------
CREATE TABLE IF NOT EXISTS operational.benchmark_runs (
  id              UUID PRIMARY KEY,
  qdrant_id       TEXT UNIQUE NOT NULL,
  benchmark_name  TEXT,
  status          TEXT,
  started_at      TIMESTAMPTZ,
  completed_at    TIMESTAMPTZ,
  project         TEXT,
  payload         JSONB NOT NULL,
  migrated_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS benchmark_runs_name_started_idx ON operational.benchmark_runs (benchmark_name, started_at DESC);
CREATE INDEX IF NOT EXISTS benchmark_runs_payload_gin      ON operational.benchmark_runs USING GIN (payload);

-- 5. benchmarks -----------------------------------------------------------
CREATE TABLE IF NOT EXISTS operational.benchmarks (
  id           UUID PRIMARY KEY,
  qdrant_id    TEXT UNIQUE NOT NULL,
  name         TEXT,
  metric       TEXT,
  value        DOUBLE PRECISION,
  timestamp    TIMESTAMPTZ,
  project      TEXT,
  payload      JSONB NOT NULL,
  migrated_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS benchmarks_name_metric_ts_idx ON operational.benchmarks (name, metric, timestamp DESC);
CREATE INDEX IF NOT EXISTS benchmarks_payload_gin        ON operational.benchmarks USING GIN (payload);

-- 6. consolidation_cycles -------------------------------------------------
CREATE TABLE IF NOT EXISTS operational.consolidation_cycles (
  id                  UUID PRIMARY KEY,
  qdrant_id           TEXT UNIQUE NOT NULL,
  cycle_id            TEXT,
  cycle_type          TEXT,
  started_at          TIMESTAMPTZ,
  completed_at        TIMESTAMPTZ,
  memories_processed  INTEGER,
  project             TEXT,
  payload             JSONB NOT NULL,
  migrated_at         TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS consolidation_cycles_type_started_idx ON operational.consolidation_cycles (cycle_type, started_at DESC);
CREATE INDEX IF NOT EXISTS consolidation_cycles_payload_gin      ON operational.consolidation_cycles USING GIN (payload);

-- 7. agent_identity_sessions ----------------------------------------------
CREATE TABLE IF NOT EXISTS operational.agent_identity_sessions (
  id           UUID PRIMARY KEY,
  qdrant_id    TEXT UNIQUE NOT NULL,
  agent_id     TEXT,
  session_id   TEXT,
  started_at   TIMESTAMPTZ,
  ended_at     TIMESTAMPTZ,
  project      TEXT,
  payload      JSONB NOT NULL,
  migrated_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_identity_sessions_agent_started_idx ON operational.agent_identity_sessions (agent_id, started_at DESC);
CREATE INDEX IF NOT EXISTS agent_identity_sessions_session_idx       ON operational.agent_identity_sessions (session_id);
CREATE INDEX IF NOT EXISTS agent_identity_sessions_payload_gin       ON operational.agent_identity_sessions USING GIN (payload);

-- 8. delegation_tokens ----------------------------------------------------
CREATE TABLE IF NOT EXISTS operational.delegation_tokens (
  id           UUID PRIMARY KEY,
  qdrant_id    TEXT UNIQUE NOT NULL,
  token_id     TEXT,
  agent_id     TEXT,
  issued_at    TIMESTAMPTZ,
  expires_at   TIMESTAMPTZ,
  status       TEXT,
  project      TEXT,
  payload      JSONB NOT NULL,
  migrated_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS delegation_tokens_token_idx        ON operational.delegation_tokens (token_id);
CREATE INDEX IF NOT EXISTS delegation_tokens_agent_issued_idx ON operational.delegation_tokens (agent_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS delegation_tokens_status_idx       ON operational.delegation_tokens (status);
CREATE INDEX IF NOT EXISTS delegation_tokens_payload_gin      ON operational.delegation_tokens USING GIN (payload);

-- 9. nhi_lifecycle --------------------------------------------------------
CREATE TABLE IF NOT EXISTS operational.nhi_lifecycle (
  id           UUID PRIMARY KEY,
  qdrant_id    TEXT UNIQUE NOT NULL,
  nhi_id       TEXT,
  nhi_type     TEXT,
  status       TEXT,
  created_ts   TIMESTAMPTZ,
  project      TEXT,
  payload      JSONB NOT NULL,
  migrated_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS nhi_lifecycle_nhi_idx      ON operational.nhi_lifecycle (nhi_id);
CREATE INDEX IF NOT EXISTS nhi_lifecycle_type_status_idx ON operational.nhi_lifecycle (nhi_type, status);
CREATE INDEX IF NOT EXISTS nhi_lifecycle_payload_gin  ON operational.nhi_lifecycle USING GIN (payload);

-- 10. nhi_transitions -----------------------------------------------------
CREATE TABLE IF NOT EXISTS operational.nhi_transitions (
  id               UUID PRIMARY KEY,
  qdrant_id        TEXT UNIQUE NOT NULL,
  nhi_id           TEXT,
  from_state       TEXT,
  to_state         TEXT,
  transitioned_at  TIMESTAMPTZ,
  project          TEXT,
  payload          JSONB NOT NULL,
  migrated_at      TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS nhi_transitions_nhi_ts_idx  ON operational.nhi_transitions (nhi_id, transitioned_at DESC);
CREATE INDEX IF NOT EXISTS nhi_transitions_payload_gin ON operational.nhi_transitions USING GIN (payload);

-- 11. compliance_dashboard ------------------------------------------------
CREATE TABLE IF NOT EXISTS operational.compliance_dashboard (
  id           UUID PRIMARY KEY,
  qdrant_id    TEXT UNIQUE NOT NULL,
  framework    TEXT,
  score        DOUBLE PRECISION,
  captured_at  TIMESTAMPTZ,
  project      TEXT,
  payload      JSONB NOT NULL,
  migrated_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS compliance_dashboard_framework_captured_idx ON operational.compliance_dashboard (framework, captured_at DESC);
CREATE INDEX IF NOT EXISTS compliance_dashboard_payload_gin             ON operational.compliance_dashboard USING GIN (payload);

-- 12. compliance_trends ---------------------------------------------------
CREATE TABLE IF NOT EXISTS operational.compliance_trends (
  id            UUID PRIMARY KEY,
  qdrant_id     TEXT UNIQUE NOT NULL,
  framework     TEXT,
  trend_window  TEXT,
  value         DOUBLE PRECISION,
  captured_at   TIMESTAMPTZ,
  project       TEXT,
  payload       JSONB NOT NULL,
  migrated_at   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS compliance_trends_framework_captured_idx ON operational.compliance_trends (framework, captured_at DESC);
CREATE INDEX IF NOT EXISTS compliance_trends_payload_gin            ON operational.compliance_trends USING GIN (payload);
