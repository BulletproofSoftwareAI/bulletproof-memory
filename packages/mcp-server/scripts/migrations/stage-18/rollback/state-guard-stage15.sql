CREATE OR REPLACE FUNCTION memory.session_transcripts_state_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  -- (0) P9-C1 archive coherence, checked on EVERY update, not only on state
  --     changes: without this a writer could set archived_at and leave the state
  --     behind, producing a half-state no predicate describes.
  IF NEW.archived_at IS NOT NULL AND OLD.archived_at IS NULL
     AND NEW.lifecycle_state <> 'archived' THEN
    RAISE EXCEPTION
      'archiving a row must also set lifecycle_state = ''archived'' (got %)',
      NEW.lifecycle_state;
  END IF;
  IF OLD.archived_at IS NOT NULL AND NEW.archived_at IS NULL THEN
    RAISE EXCEPTION 'archived_at may never be cleared: an archived row is terminal';
  END IF;

  IF NEW.lifecycle_state IS NOT DISTINCT FROM OLD.lifecycle_state THEN
    RETURN NEW;                      -- the capture write-through takes this path
  END IF;

  -- (1) forward edges of the SCR pipeline
  IF (OLD.lifecycle_state, NEW.lifecycle_state) IN
       (('captured','extracted'), ('extracted','verified')) THEN
    RETURN NEW;
  END IF;

  -- (2) archive edges. P9-C2/P9-C3. Reachable from `captured` (the shipped D24
  --     evidence-gated path) and `verified` (SCR-gated). NEVER from `extracted`.
  IF NEW.lifecycle_state = 'archived'
     AND OLD.lifecycle_state IN ('captured','verified') THEN
    IF NEW.archive_ref IS NULL OR NEW.archived_at IS NULL
       OR NEW.content IS NOT NULL THEN
      RAISE EXCEPTION
        'transition to archived requires archive_ref set, archived_at set and content NULL';
    END IF;
    RETURN NEW;
  END IF;

  -- (3) terminal destruction of the ciphertext
  IF (OLD.lifecycle_state, NEW.lifecycle_state) = ('archived','purged') THEN
    IF NEW.purged_at IS NULL THEN
      RAISE EXCEPTION 'purge must set purged_at';
    END IF;
    RETURN NEW;
  END IF;

  -- (4) the ONE audited backwards edge (D12). A resumed session reuses its
  --     sessionId, so re-capture of a consolidated row is routine, not exotic.
  --     It must be explicit and must leave no pointer to an SCR built from
  --     superseded text.
  IF NEW.lifecycle_state = 'captured'
     AND OLD.lifecycle_state IN ('extracted','verified') THEN
    IF NEW.reopen_count IS DISTINCT FROM OLD.reopen_count + 1 THEN
      RAISE EXCEPTION
        'reopen % -> captured must increment reopen_count (old=%, new=%)',
        OLD.lifecycle_state, OLD.reopen_count, NEW.reopen_count;
    END IF;
    IF NEW.scr_id IS NOT NULL THEN
      RAISE EXCEPTION 'reopen % -> captured must null scr_id', OLD.lifecycle_state;
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'illegal lifecycle_state transition % -> %',
    OLD.lifecycle_state, NEW.lifecycle_state;
END;
$function$
