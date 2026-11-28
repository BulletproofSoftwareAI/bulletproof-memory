# stage-18 rollback artifacts

## `state-guard-stage15.sql` — captured at apply time and committed at that point

This directory contains:

```
scripts/migrations/stage-18/rollback/state-guard-stage15.sql
```

It was **captured at apply time, from the target database, as step 3
of the plan's supervised sequence** — not generated when the migration was
written. Two reasons, and the second is the load-bearing one:

1. It must be the definition that is *actually live on the target Postgres immediately before
   the apply*, not the one this repo believes should be live. A file written from
   the source tree would assert the very thing it exists to check.
2. It is **G2's exact-equality reference** (C-S18-2). The drift gate in
   `migrate-scr-id-guard.ts` SHA-256s the live `pg_get_functiondef` output and
   compares it byte-for-byte against this file. If someone replaced the state
   guard outside the stage-15 → stage-18 migration line, re-declaring the
   stage-15 body would silently discard their change, and a dump reconstructed
   from source could never notice.

It is also the **trigger rollback** itself (plan §5): replayed as a
`CREATE OR REPLACE`, it restores the stage-15 guard. The `CREATE TRIGGER` binding
is never dropped by stage-18, so there is no unguarded window in either
direction.

**It is not reconstructable from memory.** `pg_get_functiondef` output is
normalised by the server — whitespace, quoting and the `$function$` delimiter are
the server's choices, not the migration author's — so only the server can produce
the bytes the gate compares.

### Re-capturing it (read-only; for a future stage that repeats this pattern)

```bash
source scripts/lifecycle-env.sh
printf '%s' "$(PGPASSWORD="$CLAUDE_MEMORY_PG_PASSWORD" psql \
  -h "$CLAUDE_MEMORY_PG_HOST" -p "$CLAUDE_MEMORY_PG_PORT" \
  -U "$CLAUDE_MEMORY_PG_USER" -d "$CLAUDE_MEMORY_PG_DB" \
  -tA -c "SELECT pg_get_functiondef('memory.session_transcripts_state_guard()'::regprocedure)")" \
  > scripts/migrations/stage-18/rollback/state-guard-stage15.sql
git add scripts/migrations/stage-18/rollback/state-guard-stage15.sql
```

**The `printf '%s' "$(...)"` wrapper is not optional.** psql appends a trailing
newline to its output, so a bare `psql ... > file` capture is NOT byte-exact
against `pg_get_functiondef` — it differs by exactly one `\n`, which is enough
to fail a byte-for-byte SHA-256 gate. This trap fired on a first
capture. (`$(...)` strips trailing newlines; `printf '%s'` adds none back. The
drift gate in `migrate-scr-id-guard.ts` also normalises trailing newlines on
both sides before hashing, as a second layer.)

Then commit it **before** running the stage's `migrate:*` commit mode.

### What happens if you skip this

`migrate-scr-id-guard.ts` **fails closed in commit mode** when the file is
absent: an absent reference cannot be an exact match, and treating "nothing to
compare against" as "no drift" is exactly how a drift gate becomes decorative.
`--dry-run` reports the same condition and continues, so the dry run still shows
you the SQL and every other guard.

## The other three rollbacks need no artifact

Per the plan's §5, and independent of each other:

| Piece | Rollback |
|---|---|
| G-34 CHECK | `ALTER TABLE memory.session_concepts DROP CONSTRAINT IF EXISTS session_concepts_promoted_is_approved_check;` |
| G-20 index rider | `DROP INDEX IF EXISTS memory.session_concepts_promotable_idx;` then re-create the stage-15 form: `CREATE INDEX session_concepts_promotable_idx ON memory.session_concepts (created_at) WHERE valid_until IS NULL AND promoted_at IS NULL;` — the pre-change `indexdef` is also printed by guard G4 into the run log |
| App layer (`transcript_lifecycle.py`, `db.py`) | `git revert` the commit, then re-run `scripts/lifecycle/deploy.sh` from the reverted tree. No `dist/` involvement. That app layer is not part of this repository |

**Break-glass is not rollback** (C-S18-7). Re-grading one promoted record without
reverting anything means `DROP CONSTRAINT` → raw `UPDATE` → re-`ADD CONSTRAINT`
as a DB owner. **The re-`ADD` step FAILS while the re-graded row exists**:
`ADD CONSTRAINT ... CHECK` re-validates every row, and the emergency UPDATE has
just created a row with `promoted_at` set and `review_state <> 'approved'`. The
responder must either **also clear `promoted_at` in the emergency UPDATE**:

```sql
UPDATE memory.session_concepts
   SET review_state = '<new state>', promoted_at = NULL
 WHERE id = '<scr_id>'::uuid;
```

(accepting that the row no longer records it was ever promoted), or **accept
that the constraint stays dropped** until the row is corrected. Either way the
break-glass does **not** retract the Qdrant point, so the record's label and
its outcome disagree until a `demote` verb exists — deferred until after the
C17/OQ-2 freeze lifts. See the header of
`migrate-promotion-integrity.ts`.
