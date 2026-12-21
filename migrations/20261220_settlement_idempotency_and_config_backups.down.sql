-- Rollback: 20261220_settlement_idempotency_and_config_backups
DROP INDEX IF EXISTS idx_critical_config_backups_expiry;
DROP INDEX IF EXISTS idx_critical_config_backups_lookup;
DROP TABLE IF EXISTS critical_config_backups;
DROP TABLE IF EXISTS settlement_postings;
