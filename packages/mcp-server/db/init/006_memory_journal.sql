-- Memory journal (1.2.0): append-only, hash-chained record of memory changes.
-- Generated from journalTablesSql() in src/memory-journal.ts; tests/memory-journal-schema-file.test.ts
-- fails if the two drift. Idempotent. The append-only guard (function and triggers) is applied by
-- memory-journal-cli migrate / sweep / cycle, not here: db/init holds only checkable CREATEs.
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
