-- Migration: 20261220_settlement_idempotency_and_config_backups
-- #1128: settlement_postings claims (settlement_id, idempotency_key) so a
--        retried settlement posting returns the original result instead
--        of crediting the merchant twice.
-- #1130: critical_config_backups stores every critical config change
--        (fees, provider settings, rate limits) with 90-day retention.

CREATE TABLE IF NOT EXISTS settlement_postings (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    settlement_id   VARCHAR(255) NOT NULL,
    idempotency_key VARCHAR(255) NOT NULL,
    request_hash    VARCHAR(64) NOT NULL,
    reference_number VARCHAR(255) NOT NULL,
    result          JSONB NOT NULL,
    created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (settlement_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS critical_config_backups (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    config_type    VARCHAR(100) NOT NULL,
    config_id      VARCHAR(255) NOT NULL,
    action         VARCHAR(20) NOT NULL
                   CHECK (action IN ('CREATE','UPDATE','DELETE','ACTIVATE','ROLLBACK')),
    previous_value JSONB,
    new_value      JSONB,
    changed_by     VARCHAR(255),
    created_at     TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at     TIMESTAMP NOT NULL
                   DEFAULT (CURRENT_TIMESTAMP + INTERVAL '90 days')
);

CREATE INDEX IF NOT EXISTS idx_critical_config_backups_lookup
  ON critical_config_backups (config_type, config_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_critical_config_backups_expiry
  ON critical_config_backups (expires_at);
