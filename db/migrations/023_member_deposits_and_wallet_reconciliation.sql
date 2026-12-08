-- ============================================================================
-- AURUM Migration 023: Member Manual Deposits & Full Wallet Reconciliation
-- Target: MariaDB 11.4+ / MySQL 8.0+ (InnoDB, utf8mb4_unicode_ci)
-- Safety Rules:
--   1. Strictly additive & idempotent (safe for re-runs on production schemas).
--   2. Adds member manual USD deposit workflow tables (`wallet_deposit_requests`,
--      `wallet_deposit_events`) with duplicate payment reference protection
--      and private evidence SHA-256 verification metadata.
--   3. Extends `wallet_withdrawal_requests` with completed-payout reversal
--      tracking (`reversed_payout_tx_id`, `reversal_reason`, `reversed_by`,
--      `reversed_at`, `reversal_external_reference`).
-- ============================================================================

SET NAMES utf8mb4;
SET time_zone = '+00:00';

-- 1. Member manual USD deposit requests (never credits wallet until Finance approves)
CREATE TABLE IF NOT EXISTS wallet_deposit_requests (
  id VARCHAR(64) PRIMARY KEY,
  request_reference VARCHAR(100) NOT NULL UNIQUE,
  wallet_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  amount BIGINT NOT NULL,
  currency VARCHAR(32) NOT NULL DEFAULT 'USD',
  payment_method VARCHAR(64) NOT NULL,
  external_reference VARCHAR(128) NOT NULL,
  external_reference_normalized VARCHAR(128) NULL UNIQUE,
  evidence_required TINYINT(1) NOT NULL DEFAULT 1,
  evidence_file_path VARCHAR(512) NULL,
  evidence_original_name VARCHAR(255) NULL,
  evidence_mime_type VARCHAR(128) NULL,
  evidence_size_bytes BIGINT NULL,
  evidence_sha256 VARCHAR(64) NULL,
  notes TEXT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'PENDING_REVIEW',
  review_reason TEXT NULL,
  reviewed_by VARCHAR(64) NULL,
  reviewed_at DATETIME NULL,
  posted_transaction_id VARCHAR(64) NULL,
  idempotency_key VARCHAR(128) NOT NULL UNIQUE,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_wdep_user_created (user_id, created_at),
  INDEX idx_wdep_status_created (status, created_at),
  INDEX idx_wdep_wallet (wallet_id),
  INDEX idx_wdep_posted_tx (posted_transaction_id),
  CONSTRAINT fk_wdep_wallet FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE RESTRICT,
  CONSTRAINT fk_wdep_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT,
  CONSTRAINT fk_wdep_reviewer FOREIGN KEY (reviewed_by) REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT fk_wdep_posted_tx FOREIGN KEY (posted_transaction_id) REFERENCES wallet_transactions(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Immutable deposit lifecycle audit events
CREATE TABLE IF NOT EXISTS wallet_deposit_events (
  id VARCHAR(64) PRIMARY KEY,
  deposit_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  action VARCHAR(64) NOT NULL,
  from_status VARCHAR(32) NULL,
  to_status VARCHAR(32) NOT NULL,
  actor_id VARCHAR(64) NOT NULL,
  notes TEXT NULL,
  metadata_json LONGTEXT NULL,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_wdepe_deposit_created (deposit_id, created_at),
  INDEX idx_wdepe_user_created (user_id, created_at),
  CONSTRAINT fk_wdepe_deposit FOREIGN KEY (deposit_id) REFERENCES wallet_deposit_requests(id) ON DELETE RESTRICT,
  CONSTRAINT fk_wdepe_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT,
  CONSTRAINT fk_wdepe_actor FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Completed-payout reversal columns on wallet_withdrawal_requests
ALTER TABLE wallet_withdrawal_requests
  ADD COLUMN IF NOT EXISTS reversed_payout_tx_id VARCHAR(64) NULL AFTER disburse_tx_id,
  ADD COLUMN IF NOT EXISTS reversal_reason TEXT NULL AFTER reversed_payout_tx_id,
  ADD COLUMN IF NOT EXISTS reversed_by VARCHAR(64) NULL AFTER reversal_reason,
  ADD COLUMN IF NOT EXISTS reversed_at DATETIME NULL AFTER reversed_by,
  ADD COLUMN IF NOT EXISTS reversal_external_reference VARCHAR(128) NULL AFTER reversed_at;

CREATE INDEX IF NOT EXISTS idx_wwdr_reversed_payout_tx ON wallet_withdrawal_requests(reversed_payout_tx_id);

-- 4. Register Migration 023
INSERT INTO schema_migrations (version, name)
VALUES (
  '2026.11.24_v23_member_deposits_and_wallet_reconciliation',
  'v23_member_deposits_and_wallet_reconciliation'
)
ON DUPLICATE KEY UPDATE
  name = VALUES(name);
