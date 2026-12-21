-- Rollback: 20261220_notes_search_tokens_stale_trigger
DROP TRIGGER IF EXISTS trg_transactions_flag_stale_notes_search_tokens ON transactions;
DROP FUNCTION IF EXISTS transactions_flag_stale_notes_search_tokens();
DROP INDEX IF EXISTS idx_transactions_notes_search_tokens_stale;
ALTER TABLE transactions DROP COLUMN IF EXISTS notes_search_tokens_stale;
