# stage-19 rollback

Stage-19 adds one column and one CHECK to `memory.session_transcripts`:

```sql
ALTER TABLE memory.session_transcripts
  ADD COLUMN IF NOT EXISTS remediation_rounds INTEGER NOT NULL DEFAULT 0;
ALTER TABLE memory.session_transcripts
  ADD CONSTRAINT session_transcripts_remediation_rounds_check
  CHECK (remediation_rounds >= 0);
```

The rollback is `remediation-rounds-down.sql` in this directory.

## Unlike stage-18, this stage needs no pre-apply artifact

Stage-18 replaced a function, so it had to capture the live `pg_get_functiondef`
output first — the pre-existing definition was not reconstructable from source
and was also the drift gate's exact-equality reference.

Stage-19 **creates** a column that did not exist. There is no prior state to
capture, because there is no prior state: the pre-apply condition is "the column
is absent", and `DROP COLUMN` restores it exactly. That is why this directory
holds only a `.sql` file and no dump.

## THE ROLLBACK IS SAFE ONLY WHILE NO REMEDIATION ROUND HAS BEEN CHARGED

**Check before you run it.** Read-only:

```sql
SELECT count(*) FILTER (WHERE remediation_rounds <> 0) AS charged,
       COALESCE(max(remediation_rounds), 0)          AS max_rounds,
       count(*)                                       AS total
  FROM memory.session_transcripts;
```

`charged = 0` — **rollback is lossless.** Every row is still at its default. The
column carries no information that did not come from its own `DEFAULT 0`, so
dropping it destroys nothing. This is the state immediately after the migration
applies, and `npm run parity:stage-19` check 6 asserts it.

`charged > 0` — **rollback DESTROYS DATA, and specifically it destroys a
safety control.** `remediation_rounds` is the only record of which transcripts
were re-extracted and how often. Nothing else holds it:

- It is **not in `payload`.** That was the deliberate choice —
  `capture_store.UPSERT_SQL` ends `payload = EXCLUDED.payload`, so a counter kept
  there would be *erased* by the next SessionEnd write for that session. The
  column exists precisely because the payload cannot hold it.
- It is **not derivable from `verify_attempts` or `extract_attempts`.** Those
  count different events against different feeds, and the whole reason T1 needed
  a third counter is that neither of them means "a remediation round was spent
  on this row".
- It is **not in the archive.** Archived rows have their `content` destroyed; the
  archive holds transcript bytes, not lifecycle counters.

So dropping a charged column does not merely lose a statistic. It **resets every
row to zero rounds**, which re-admits rows that have already exhausted the
ceiling — including any that were exhausted *because they deterministically fail*
— to the remediation feed. Each of those re-egresses its verbatim transcript to
the extractor once per run. Restoring the column afterwards does not undo it:
the counters come back as `0` because that is the new column's default, and the
history is gone.

**If you need to roll back with rounds charged**, capture them first so the
decision is reversible:

```bash
source scripts/lifecycle-env.sh
PGPASSWORD="$CLAUDE_MEMORY_PG_PASSWORD" psql \
  -h "$CLAUDE_MEMORY_PG_HOST" -p "$CLAUDE_MEMORY_PG_PORT" \
  -U "$CLAUDE_MEMORY_PG_USER" -d "$CLAUDE_MEMORY_PG_DB" \
  -tAF, -c "SELECT id, remediation_rounds FROM memory.session_transcripts
             WHERE remediation_rounds <> 0 ORDER BY id" \
  > /tmp/stage-19-rounds-$(date -u +%Y%m%dT%H%M%SZ).csv
```

Keep that file outside the repo (it is row-level operational data, not source),
and treat re-applying it as its own supervised change.

## Running it

```bash
source scripts/lifecycle-env.sh
PGPASSWORD="$CLAUDE_MEMORY_PG_PASSWORD" psql \
  -h "$CLAUDE_MEMORY_PG_HOST" -p "$CLAUDE_MEMORY_PG_PORT" \
  -U "$CLAUDE_MEMORY_PG_USER" -d "$CLAUDE_MEMORY_PG_DB" \
  -v ON_ERROR_STOP=1 \
  -f scripts/migrations/stage-19/rollback/remediation-rounds-down.sql
```

Then `npm run parity:stage-19` should exit 1 with checks 2–5 reporting
`column absent` / `constraint absent`. **That is the correct post-rollback
reading**, not a new problem.

## What rollback does NOT touch

Nothing else. Stage-19 is additive-only, so its rollback is subtractive-only:

| Not touched | Why it is safe to say so |
|---|---|
| `verify_attempts`, `extract_attempts`, `parked_at`, `park_reason` | stage-16's columns; stage-19 never writes them, and the 153 verify-pinned rows keep their pin through both apply and rollback |
| `session_transcripts_state_guard()` | stage-19 issues no `CREATE OR REPLACE`; no statement that writes `remediation_rounds` touches `lifecycle_state` or `archived_at`, so the trigger takes its path (0) early `RETURN NEW` either way |
| Any row of any table | the migration writes none, so the rollback has none to restore |
| `dist/` | no `src/` involvement in this stage |

## After rollback, T1 is inert again — on purpose

`db.py` raises `UndefinedColumn` from every site that names the column, and
`transcript_lifecycle.py status` reports `remediate_capped: -1`. **Do not "fix"
that by making db.py tolerate the missing column.** A feed predicate that
silently drops its ceiling term is fail-OPEN on egress — an unbounded
re-extraction loop shipping third-party transcript text once per run, forever.
Failing closed is the deliberate direction (the same one stage-16 set), and the
correct repair is to re-apply stage-19, not to soften the app layer.

## App-layer rollback

If the T1 application code needs to go with it: `git revert` the commit, then
re-run `scripts/lifecycle/deploy.sh` from the reverted tree. No `dist/`
involvement — `scripts/lifecycle/` is Python and is deployed to the
operator's scripts directory, not built. That app layer (`scripts/lifecycle/`,
`transcript_lifecycle.py`, `db.py`) is not part of this repository.
