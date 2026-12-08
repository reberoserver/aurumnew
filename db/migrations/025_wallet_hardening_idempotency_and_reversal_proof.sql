-- ============================================================================
-- AURUM Migration 025: Wallet Security Hardening (Idempotency Ownership &
-- Completed Payout Reversal Proof / Dual Control)
-- Target: MariaDB 11.4+ ONLY (InnoDB, utf8mb4_unicode_ci; uses ADD COLUMN IF NOT EXISTS & CREATE INDEX IF NOT EXISTS)
-- Safety Rules:
--   1. Strictly additive & idempotent on MariaDB 11.4+ (if interrupted mid-DDL, inspect with
--      `node migrate.js --status` and recover via snapshot restore or `--apply --resume-partial`).
--   2. Never drops, truncates, or mutates existing balances, transactions,
--      withdrawals, or historical CDF/RWF records.
--   3. Adds `financial_idempotency_keys` registry and canonical payload hashes
--      plus completed-payout reversal evidence & dual-control verification fields.
-- ============================================================================

SET NAMES utf8mb4;
SET time_zone = '+00:00';

-- 1. Central transactional idempotency binding registry
CREATE TABLE IF NOT EXISTS financial_idempotency_keys (
  idempotency_key VARCHAR(140) PRIMARY KEY,
  owner_id VARCHAR(64) NOT NULL,
  operation_type VARCHAR(64) NOT NULL,
  amount BIGINT NOT NULL,
  currency VARCHAR(16) NOT NULL,
  reference_type VARCHAR(64) NULL,
  reference_id VARCHAR(128) NULL,
  payload_hash VARCHAR(64) NOT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_fik_owner_op (owner_id, operation_type, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Canonical idempotency payload hash columns across financial ledgers/requests
ALTER TABLE wallet_transactions
  ADD COLUMN IF NOT EXISTS idempotency_payload_hash VARCHAR(64) NULL AFTER idempotency_key;

ALTER TABLE wallet_withdrawal_requests
  MODIFY COLUMN status VARCHAR(48) NOT NULL DEFAULT 'PENDING',
  ADD COLUMN IF NOT EXISTS idempotency_payload_hash VARCHAR(64) NULL AFTER idempotency_key,
  ADD COLUMN IF NOT EXISTS reversal_status VARCHAR(40) NOT NULL DEFAULT 'NONE' AFTER reversal_external_reference,
  ADD COLUMN IF NOT EXISTS reversal_submitted_by VARCHAR(64) NULL AFTER reversal_status,
  ADD COLUMN IF NOT EXISTS reversal_submitted_at DATETIME NULL AFTER reversal_submitted_by,
  ADD COLUMN IF NOT EXISTS reversal_verified_by VARCHAR(64) NULL AFTER reversal_submitted_at,
  ADD COLUMN IF NOT EXISTS reversal_verified_at DATETIME NULL AFTER reversal_verified_by,
  ADD COLUMN IF NOT EXISTS reversal_verification_notes TEXT NULL AFTER reversal_verified_at,
  ADD COLUMN IF NOT EXISTS reversal_evidence_reference VARCHAR(128) NULL AFTER reversal_verification_notes,
  ADD COLUMN IF NOT EXISTS reversal_evidence_source VARCHAR(48) NULL AFTER reversal_evidence_reference,
  ADD COLUMN IF NOT EXISTS reversal_evidence_file_path VARCHAR(512) NULL AFTER reversal_evidence_source,
  ADD COLUMN IF NOT EXISTS reversal_evidence_original_name VARCHAR(255) NULL AFTER reversal_evidence_file_path,
  ADD COLUMN IF NOT EXISTS reversal_evidence_mime_type VARCHAR(128) NULL AFTER reversal_evidence_original_name,
  ADD COLUMN IF NOT EXISTS reversal_evidence_size_bytes BIGINT NULL AFTER reversal_evidence_mime_type,
  ADD COLUMN IF NOT EXISTS reversal_evidence_sha256 VARCHAR(64) NULL AFTER reversal_evidence_size_bytes,
  ADD COLUMN IF NOT EXISTS reversal_reconciled_by VARCHAR(64) NULL AFTER reversal_evidence_sha256,
  ADD COLUMN IF NOT EXISTS reversal_reconciled_at DATETIME NULL AFTER reversal_reconciled_by,
  ADD COLUMN IF NOT EXISTS reversal_reconciliation_notes TEXT NULL AFTER reversal_reconciled_at;

CREATE INDEX IF NOT EXISTS idx_wwdr_reversal_status ON wallet_withdrawal_requests(reversal_status, status);
CREATE INDEX IF NOT EXISTS idx_wwdr_reversal_ext_ref ON wallet_withdrawal_requests(reversal_external_reference);

ALTER TABLE wallet_withdrawal_events
  MODIFY COLUMN action VARCHAR(48) NOT NULL,
  MODIFY COLUMN from_status VARCHAR(48) NOT NULL,
  MODIFY COLUMN to_status VARCHAR(48) NOT NULL;

ALTER TABLE wallet_deposit_requests
  ADD COLUMN IF NOT EXISTS idempotency_payload_hash VARCHAR(64) NULL AFTER idempotency_key;

ALTER TABLE wallet_adjustment_requests
  ADD COLUMN IF NOT EXISTS idempotency_payload_hash VARCHAR(64) NULL AFTER idempotency_key;

ALTER TABLE membership_payments
  ADD COLUMN IF NOT EXISTS idempotency_payload_hash VARCHAR(64) NULL AFTER idempotency_key;

ALTER TABLE client_funding_transactions
  ADD COLUMN IF NOT EXISTS idempotency_payload_hash VARCHAR(64) NULL AFTER idempotency_key;

ALTER TABLE company_fund_transactions
  ADD COLUMN IF NOT EXISTS idempotency_payload_hash VARCHAR(64) NULL AFTER idempotency_key;

ALTER TABLE referral_marketing_transactions
  ADD COLUMN IF NOT EXISTS idempotency_payload_hash VARCHAR(64) NULL AFTER idempotency_key;

-- 3. Register Migration 025
INSERT INTO schema_migrations (version, name)
VALUES (
  '2026.11.25_v25_wallet_hardening_idempotency_and_reversal_proof',
  'v25_wallet_hardening_idempotency_and_reversal_proof'
)
ON DUPLICATE KEY UPDATE
  name = VALUES(name);
