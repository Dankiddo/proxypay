-- Rollback migration 011: drop JWT signing keys table
DROP TABLE IF EXISTS jwt_signing_keys;
