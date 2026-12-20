-- Memory journal (1.2.0): append-only, hash-chained record of memory changes.
-- Generated from journalSchemaSql() in src/memory-journal.ts; tests/memory-journal-schema-file.test.ts
-- fails if the two drift. Idempotent (IF NOT EXISTS / CREATE OR REPLACE, PostgreSQL 14+). The
-- append-only guard ships here with the tables, so a fresh install is guarded before its first
-- journal cycle; memory-journal-cli cycle restores any part of it that goes missing, and alerts.
CREATE TABLE IF NOT EXISTS memory.journal (
  seq          bigint PRIMARY KEY,
  ts           timestamptz NOT NULL,
  memory_id    text NOT NULL,
  op           text NOT NULL CHECK (op IN ('put','gone')),
  content_hash text,
  origin       text NOT NULL CHECK (origin IN ('baseline','inline','sweep')),
  actor        text NOT NULL,
  prev_hash    text NOT NULL,
  entry_hash   text NOT NULL UNIQUE,
  CHECK ((op = 'put') = (content_hash IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS journal_memory_seq_idx ON memory.journal (memory_id, seq DESC);
CREATE TABLE IF NOT EXISTS memory.journal_anchor (
  seq        bigint PRIMARY KEY REFERENCES memory.journal(seq),
  entry_hash text NOT NULL,
  ts         timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION memory.journal_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'memory journal is append-only: % refused on %', TG_OP, TG_TABLE_NAME;
END $$;

CREATE OR REPLACE TRIGGER journal_no_update_delete BEFORE UPDATE OR DELETE ON memory.journal
  FOR EACH ROW EXECUTE FUNCTION memory.journal_append_only();
CREATE OR REPLACE TRIGGER journal_no_truncate BEFORE TRUNCATE ON memory.journal
  FOR EACH STATEMENT EXECUTE FUNCTION memory.journal_append_only();
CREATE OR REPLACE TRIGGER journal_anchor_no_update_delete BEFORE UPDATE OR DELETE ON memory.journal_anchor
  FOR EACH ROW EXECUTE FUNCTION memory.journal_append_only();
