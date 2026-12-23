-- Rollback: 20261201_add_provider_balances_reserved_amount

DROP INDEX IF EXISTS idx_provider_balances_provider;

ALTER TABLE provider_balances
  DROP COLUMN IF EXISTS updated_at,
  DROP COLUMN IF EXISTS reserved_amount;
