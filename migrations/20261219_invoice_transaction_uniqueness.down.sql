-- Rollback: 20261219_invoice_transaction_uniqueness
-- Refuses to run while transaction invoices exist: the previous schema cannot
-- represent them, and deleting issued invoices must be an explicit decision.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM invoices WHERE transaction_id IS NOT NULL) THEN
        RAISE EXCEPTION 'invoices contains transaction invoices; archive them before rolling back';
    END IF;
END $$;

DROP INDEX IF EXISTS uq_invoices_user_period;
DROP INDEX IF EXISTS uq_invoices_transaction_type;

ALTER TABLE invoices
    DROP COLUMN IF EXISTS transaction_id,
    DROP COLUMN IF EXISTS invoice_type;

ALTER TABLE invoices
    ADD CONSTRAINT uq_invoices_user_period UNIQUE (user_id, billing_month, billing_year);
