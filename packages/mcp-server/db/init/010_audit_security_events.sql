-- Security events and the append-only audit mirror (OWASP Agent Memory Guard P2 item 12).
-- Spec: packages/mcp-server/docs/specs/2026-12-20-amg-policy-events-pinning-spec.md.
--
-- audit.security_events holds one row per guard decision, model pin failure and audit-write
-- failure (src/security-events.ts). Rows carry ids, digests, rule ids and actions, never memory
-- text. operational.audit_log (001) is the mirror of the server's audit log; by default it is
-- written content-free (free text as sha256 digests, src/postgres-mirror.ts contentFree).
--
-- Both tables are append-only: a trigger refuses UPDATE, DELETE and TRUNCATE for every role,
-- the superuser included, and init/pg-roles.sql grants the app role SELECT and INSERT only. A
-- retention purge therefore needs the superuser to disable the trigger for that statement, on
-- purpose. Idempotent (IF NOT EXISTS / CREATE OR REPLACE, PostgreSQL 14+).
CREATE SCHEMA IF NOT EXISTS audit;

CREATE TABLE IF NOT EXISTS audit.security_events (
  id          uuid PRIMARY KEY,
  ts          timestamptz NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('guard_decision', 'model_pin', 'audit_write_failure')),
  action      text,
  flagged     boolean NOT NULL DEFAULT false,
  payload     jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS security_events_kind_ts_idx ON audit.security_events (kind, ts DESC);
CREATE INDEX IF NOT EXISTS security_events_flagged_ts_idx ON audit.security_events (ts DESC) WHERE flagged;

CREATE OR REPLACE FUNCTION audit.append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit table is append-only: % refused on %.%', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME;
END $$;

CREATE OR REPLACE TRIGGER security_events_no_update_delete BEFORE UPDATE OR DELETE ON audit.security_events
  FOR EACH ROW EXECUTE FUNCTION audit.append_only();
CREATE OR REPLACE TRIGGER security_events_no_truncate BEFORE TRUNCATE ON audit.security_events
  FOR EACH STATEMENT EXECUTE FUNCTION audit.append_only();
CREATE OR REPLACE TRIGGER audit_log_no_update_delete BEFORE UPDATE OR DELETE ON operational.audit_log
  FOR EACH ROW EXECUTE FUNCTION audit.append_only();
CREATE OR REPLACE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON operational.audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION audit.append_only();
