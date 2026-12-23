-- Migration: 20261220_notes_search_tokens_stale_trigger
-- Description: Keep the notes search index from silently going stale.
--
-- metadata_tsv is a GENERATED ... STORED column, so Postgres already keeps
-- the metadata full-text index current on every INSERT/UPDATE.
--
-- notes / admin_notes are different: they are encrypted application-side and
-- searched through keyed (HMAC) digests in notes_search_tokens /
-- admin_notes_search_tokens. The HMAC key never reaches the database, so a
-- trigger cannot compute the tokens itself. Any write path that sets notes
-- without also setting the tokens (raw SQL, scripts, a new code path) leaves
-- the row invisible to TransactionModel.searchByNotes().
--
-- This migration closes that gap:
--   * a BEFORE INSERT/UPDATE trigger flags any row whose notes were written
--     without matching tokens (notes_search_tokens_stale = true);
--   * the notes-search-reindex background job (src/jobs/notesSearchReindexJob.ts)
--     recomputes tokens for flagged rows and clears the flag.

ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS notes_search_tokens_stale BOOLEAN NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION transactions_flag_stale_notes_search_tokens()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Tokens left at their default while notes are present: the writer did
    -- not index them. (Notes made only of words too short to index also land
    -- here; the job recomputes them once and clears the flag.)
    NEW.notes_search_tokens_stale :=
         NEW.notes_search_tokens_stale
      OR (NEW.notes IS NOT NULL AND NEW.notes <> ''
          AND COALESCE(cardinality(NEW.notes_search_tokens), 0) = 0)
      OR (NEW.admin_notes IS NOT NULL AND NEW.admin_notes <> ''
          AND COALESCE(cardinality(NEW.admin_notes_search_tokens), 0) = 0);
  ELSE
    -- Notes changed but their tokens did not change in the same statement.
    -- NEW.notes_search_tokens_stale carries OLD's value unless the writer set
    -- it, so the reindex job can clear the flag by writing false.
    NEW.notes_search_tokens_stale :=
         NEW.notes_search_tokens_stale
      OR (NEW.notes IS DISTINCT FROM OLD.notes
          AND NEW.notes_search_tokens IS NOT DISTINCT FROM OLD.notes_search_tokens)
      OR (NEW.admin_notes IS DISTINCT FROM OLD.admin_notes
          AND NEW.admin_notes_search_tokens IS NOT DISTINCT FROM OLD.admin_notes_search_tokens);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_transactions_flag_stale_notes_search_tokens ON transactions;
CREATE TRIGGER trg_transactions_flag_stale_notes_search_tokens
  BEFORE INSERT OR UPDATE OF notes, admin_notes ON transactions
  FOR EACH ROW
  EXECUTE FUNCTION transactions_flag_stale_notes_search_tokens();

-- Small partial index: only rows waiting for the reindex job.
CREATE INDEX IF NOT EXISTS idx_transactions_notes_search_tokens_stale
  ON transactions (id)
  WHERE notes_search_tokens_stale;

-- Flag existing rows that have notes but were never indexed.
UPDATE transactions
   SET notes_search_tokens_stale = true
 WHERE (notes IS NOT NULL AND notes <> '' AND cardinality(notes_search_tokens) = 0)
    OR (admin_notes IS NOT NULL AND admin_notes <> '' AND cardinality(admin_notes_search_tokens) = 0);
