-- Whose a session summary is (team mode, docs/TEAM-MEMORY.md). memory.session_transcripts,
-- memory.episodes and memory.memories_cold name the owner in their payload; a summary has no
-- payload, so it gets two columns.
--
-- Additive: both columns may be null, and a server without team mode never reads them. A null
-- owner means that nobody is named: in team mode the row is hidden until BPM_UNOWNED_OWNER names
-- a person. No owner is filled in here, because none can be known. Whatever program writes the
-- summaries copies owner and owner_assurance from the transcript that it summarises.
ALTER TABLE memory.session_concepts
  ADD COLUMN IF NOT EXISTS owner TEXT,
  ADD COLUMN IF NOT EXISTS owner_assurance TEXT;

CREATE INDEX IF NOT EXISTS session_concepts_owner_idx ON memory.session_concepts (owner, created_at DESC);
