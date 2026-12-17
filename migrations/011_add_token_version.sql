-- Migration 011: Add JWT signing keys table for automatic key rotation
-- Stores active and previous signing keys so tokens can be verified
-- during the rotation grace period.

CREATE TABLE IF NOT EXISTS jwt_signing_keys (
    key_id TEXT PRIMARY KEY,
    secret TEXT NOT NULL,
    active_since TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_jwt_signing_keys_is_active
    ON jwt_signing_keys (is_active);