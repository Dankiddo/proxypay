-- Migration: 20261219_invoice_transaction_uniqueness
-- Description: Allow invoices for a single transaction and guarantee at most one
--              per (transaction_id, invoice_type).
--
-- transaction_id has no foreign key: transactions is partitioned by created_at
-- and has no unique constraint on id alone for a key to reference.

ALTER TABLE invoices
    ADD COLUMN IF NOT EXISTS transaction_id UUID,
    ADD COLUMN IF NOT EXISTS invoice_type VARCHAR(30) NOT NULL DEFAULT 'monthly';

CREATE UNIQUE INDEX IF NOT EXISTS uq_invoices_transaction_type
    ON invoices (transaction_id, invoice_type)
    WHERE transaction_id IS NOT NULL;

-- Period uniqueness applies only to billing-period invoices. Otherwise a user
-- could not have both a monthly invoice and transaction invoices in one month.
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS uq_invoices_user_period;

CREATE UNIQUE INDEX IF NOT EXISTS uq_invoices_user_period
    ON invoices (user_id, billing_month, billing_year)
    WHERE transaction_id IS NULL;
