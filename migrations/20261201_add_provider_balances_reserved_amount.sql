-- Migration: 20261201_add_provider_balances_reserved_amount
-- Description: Issue #1054 — provider balance reserves were computed as
--              read-then-write sequences, letting concurrent payout flows
--              over-reserve the float. Atomic reserve accounting needs a
--              durable reserved_total column the conditional UPDATE can
--              increment and decrement in a single statement.
--
-- The provider_balances table itself is owned by the balance worker schema;
-- this migration only adds the reserve bookkeeping column on top of it.

ALTER TABLE provider_balances
  ADD COLUMN IF NOT EXISTS reserved_amount NUMERIC(20, 4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- Reservations are always looked up by provider, and the atomic reserve
-- predicate reads available_balance and reserved_amount for that row.
CREATE INDEX IF NOT EXISTS idx_provider_balances_provider
  ON provider_balances (provider, recorded_at DESC);
