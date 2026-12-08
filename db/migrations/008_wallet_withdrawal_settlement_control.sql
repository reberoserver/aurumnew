-- ============================================================================
-- AURUM PLATFORM — WALLET WITHDRAWAL LIFECYCLE & SETTLEMENT CONTROL MIGRATION
-- Version: 2026.05.10_v8_wallet_withdrawal_settlement
-- Target Engine: MariaDB 11.4.13-cll-lve / InnoDB (utf8mb4_unicode_ci)
-- Safety: Strictly additive & idempotent. Never drops, truncates, or modifies
--         existing wallet balances, ledger entries, or withdrawal records.
-- ============================================================================

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 1. Extend wallet_withdrawal_requests with authentic external settlement proof,
--    independent verification, reconciliation audit metadata, and actor segregation
ALTER TABLE wallet_withdrawal_requests
  ADD COLUMN IF NOT EXISTS payout_channel VARCHAR(64) NULL AFTER payout_method,
  ADD COLUMN IF NOT EXISTS external_reference VARCHAR(128) NULL AFTER payout_channel,
  ADD COLUMN IF NOT EXISTS evidence_reference VARCHAR(128) NULL AFTER external_reference,
  ADD COLUMN IF NOT EXISTS evidence_notes TEXT NULL AFTER evidence_reference,
  ADD COLUMN IF NOT EXISTS approved_by VARCHAR(64) NULL AFTER reviewed_at,
  ADD COLUMN IF NOT EXISTS approved_at DATETIME NULL AFTER approved_by,
  ADD COLUMN IF NOT EXISTS processed_by VARCHAR(64) NULL AFTER approved_at,
  ADD COLUMN IF NOT EXISTS processed_at DATETIME NULL AFTER processed_by,
  ADD COLUMN IF NOT EXISTS verified_by VARCHAR(64) NULL AFTER processed_at,
  ADD COLUMN IF NOT EXISTS verified_at DATETIME NULL AFTER verified_by,
  ADD COLUMN IF NOT EXISTS verification_notes TEXT NULL AFTER verified_at,
  ADD COLUMN IF NOT EXISTS reconciled_by VARCHAR(64) NULL AFTER verification_notes,
  ADD COLUMN IF NOT EXISTS reconciled_at DATETIME NULL AFTER reconciled_by,
  ADD COLUMN IF NOT EXISTS reconciliation_notes TEXT NULL AFTER reconciled_at,
  ADD COLUMN IF NOT EXISTS rejected_by VARCHAR(64) NULL AFTER reconciliation_notes,
  ADD COLUMN IF NOT EXISTS rejected_at DATETIME NULL AFTER rejected_by,
  ADD COLUMN IF NOT EXISTS failed_by VARCHAR(64) NULL AFTER rejected_at,
  ADD COLUMN IF NOT EXISTS failed_at DATETIME NULL AFTER failed_by;

ALTER TABLE wallet_withdrawal_requests
  ADD UNIQUE INDEX IF NOT EXISTS uq_wwr_external_ref (external_reference),
  ADD INDEX IF NOT EXISTS idx_wwr_status_updated (status, updated_at);

-- 2. Immutable chronological audit trail for every withdrawal state transition
CREATE TABLE IF NOT EXISTS wallet_withdrawal_events (
  id VARCHAR(64) PRIMARY KEY,
  withdrawal_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  action VARCHAR(40) NOT NULL,
  from_status VARCHAR(32) NOT NULL,
  to_status VARCHAR(32) NOT NULL,
  actor_id VARCHAR(64) NOT NULL,
  payout_channel VARCHAR(64) NULL,
  external_reference VARCHAR(128) NULL,
  evidence_reference VARCHAR(128) NULL,
  notes TEXT NULL,
  metadata_json LONGTEXT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_wwe_withdrawal FOREIGN KEY (withdrawal_id) REFERENCES wallet_withdrawal_requests(id) ON DELETE RESTRICT,
  CONSTRAINT fk_wwe_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT,
  INDEX idx_wwe_withdrawal_created (withdrawal_id, created_at),
  INDEX idx_wwe_user_created (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Additive separation-of-duties permission & system governance setting
INSERT IGNORE INTO permissions (id, code, module, description) VALUES
  ('perm_wallet_settle_verify', 'wallet:settle_verify', 'finance', 'Independently verify external withdrawal evidence and confirm final ledger settlement');

INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES
  ('ROLE_SUPER_ADMIN', 'perm_wallet_settle_verify'),
  ('ROLE_FINANCE_ADMIN', 'perm_wallet_settle_verify');

INSERT IGNORE INTO system_settings (setting_key, setting_value, value_type, category, description) VALUES
  ('WALLET_WITHDRAWAL_REQUIRES_DUAL_CONTROL', 'true', 'BOOLEAN', 'FINANCE', 'Require an independent secondary finance administrator to verify external settlement proof before completing withdrawals');
