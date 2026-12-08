-- ============================================================================
-- AURUM PLATFORM — WALLET & FINANCIAL CONTROL SYSTEM MIGRATION
-- Version: 2026.05.01_v7_wallet_financial_control
-- Target Engine: MariaDB 11.4.13-cll-lve / InnoDB (utf8mb4_unicode_ci)
-- Safety: Strictly additive & idempotent. Never drops, truncates, or modifies
--         existing balances, users, tasks, or payment records.
-- ============================================================================

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 1. Extend wallets table with freeze status, promotional bucket & governance metadata
ALTER TABLE wallets
  ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' AFTER currency,
  ADD COLUMN IF NOT EXISTS promotional_balance BIGINT NOT NULL DEFAULT 0 AFTER available_balance,
  ADD COLUMN IF NOT EXISTS freeze_reason TEXT NULL AFTER total_paid_earnings,
  ADD COLUMN IF NOT EXISTS frozen_by VARCHAR(64) NULL AFTER freeze_reason,
  ADD COLUMN IF NOT EXISTS frozen_at DATETIME NULL AFTER frozen_by,
  ADD COLUMN IF NOT EXISTS unfrozen_by VARCHAR(64) NULL AFTER frozen_at,
  ADD COLUMN IF NOT EXISTS unfrozen_at DATETIME NULL AFTER unfrozen_by,
  ADD COLUMN IF NOT EXISTS updated_by VARCHAR(64) NULL AFTER unfrozen_at;

ALTER TABLE wallets
  ADD INDEX IF NOT EXISTS idx_wallets_status (status);

-- 2. Extend wallet_transactions with canonical classification, references, direction, status & reversal lineage
ALTER TABLE wallet_transactions
  MODIFY COLUMN transaction_type VARCHAR(64) NOT NULL;

ALTER TABLE wallet_transactions
  ADD COLUMN IF NOT EXISTS transaction_reference VARCHAR(64) NULL AFTER id,
  ADD COLUMN IF NOT EXISTS transaction_category VARCHAR(64) NULL AFTER transaction_type,
  ADD COLUMN IF NOT EXISTS direction VARCHAR(16) NOT NULL DEFAULT 'CREDIT' AFTER transaction_category,
  ADD COLUMN IF NOT EXISTS status VARCHAR(24) NOT NULL DEFAULT 'COMPLETED' AFTER currency,
  ADD COLUMN IF NOT EXISTS funding_source_type VARCHAR(64) NULL AFTER reference_id,
  ADD COLUMN IF NOT EXISTS funding_classification VARCHAR(64) NULL AFTER funding_source_type,
  ADD COLUMN IF NOT EXISTS is_withdrawable TINYINT(1) NOT NULL DEFAULT 1 AFTER funding_classification,
  ADD COLUMN IF NOT EXISTS actor_id VARCHAR(64) NULL AFTER is_withdrawable,
  ADD COLUMN IF NOT EXISTS reason TEXT NULL AFTER description,
  ADD COLUMN IF NOT EXISTS external_reference VARCHAR(128) NULL AFTER reason,
  ADD COLUMN IF NOT EXISTS reversed_transaction_id VARCHAR(64) NULL AFTER external_reference,
  ADD COLUMN IF NOT EXISTS metadata_json LONGTEXT NULL AFTER reversed_transaction_id;

ALTER TABLE wallet_transactions
  ADD UNIQUE INDEX IF NOT EXISTS uq_wallet_tx_reference (transaction_reference),
  ADD INDEX IF NOT EXISTS idx_wallet_tx_type_status (user_id, transaction_type, status, created_at),
  ADD INDEX IF NOT EXISTS idx_wallet_tx_reversed (reversed_transaction_id);

-- Backfill canonical fields on legacy wallet_transactions safely
UPDATE wallet_transactions
SET
  transaction_reference = COALESCE(transaction_reference, CONCAT('WTX-', UPPER(SUBSTRING(REPLACE(id, '_', ''), 1, 20)))),
  transaction_category = COALESCE(
    transaction_category,
    CASE
      WHEN transaction_type IN ('TASK_EARNING_PENDING', 'TASK_EARNING_APPROVED', 'TASK_EARNING_REJECTED') THEN 'TASK_REWARD'
      WHEN transaction_type IN ('PAYOUT_RESERVED', 'PAYOUT_DISBURSED', 'PAYOUT_FAILED_RELEASE') THEN 'WITHDRAWAL_PAYOUT'
      WHEN transaction_type = 'CORRECTION_ADJUSTMENT' THEN 'ADMIN_ADJUSTMENT'
      ELSE 'OTHER'
    END
  ),
  direction = CASE
    WHEN balance_after > balance_before THEN 'CREDIT'
    WHEN balance_after < balance_before THEN 'DEBIT'
    ELSE 'NEUTRAL'
  END,
  status = CASE
    WHEN transaction_type = 'TASK_EARNING_PENDING' THEN 'PENDING'
    WHEN transaction_type = 'TASK_EARNING_REJECTED' THEN 'FAILED'
    ELSE 'COMPLETED'
  END,
  funding_source_type = COALESCE(
    funding_source_type,
    CASE
      WHEN transaction_type LIKE 'TASK_EARNING%' THEN 'COMPANY_TASK_BUDGET'
      WHEN transaction_type LIKE 'PAYOUT%' THEN 'WALLET_SETTLEMENT'
      ELSE 'ADMIN_CONTROL'
    END
  )
WHERE transaction_category IS NULL
   OR transaction_reference IS NULL;

-- 3. Immutable Wallet Freeze / Unfreeze History
CREATE TABLE IF NOT EXISTS wallet_freeze_history (
  id VARCHAR(64) PRIMARY KEY,
  wallet_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  action VARCHAR(20) NOT NULL,
  reason TEXT NOT NULL,
  actor_id VARCHAR(64) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_wfh_wallet_created (wallet_id, created_at),
  INDEX idx_wfh_user_created (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. Dual-Approval Queue for High-Risk Manual Adjustments & Reversals
CREATE TABLE IF NOT EXISTS wallet_adjustment_requests (
  id VARCHAR(64) PRIMARY KEY,
  request_reference VARCHAR(64) NOT NULL UNIQUE,
  wallet_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  action_type VARCHAR(32) NOT NULL,
  transaction_type VARCHAR(64) NOT NULL,
  funding_classification VARCHAR(64) NULL,
  funding_source_type VARCHAR(64) NOT NULL,
  amount BIGINT NOT NULL,
  currency VARCHAR(10) NOT NULL DEFAULT 'RWF',
  is_withdrawable TINYINT(1) NOT NULL DEFAULT 1,
  reason TEXT NOT NULL,
  external_reference VARCHAR(128) NULL,
  target_transaction_id VARCHAR(64) NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'PENDING_APPROVAL',
  requires_dual_approval TINYINT(1) NOT NULL DEFAULT 1,
  threshold_rwf BIGINT NOT NULL DEFAULT 50000,
  requested_by VARCHAR(64) NOT NULL,
  approved_by VARCHAR(64) NULL,
  rejected_by VARCHAR(64) NULL,
  decision_notes TEXT NULL,
  posted_transaction_id VARCHAR(64) NULL,
  idempotency_key VARCHAR(128) NOT NULL UNIQUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  decided_at DATETIME NULL,
  FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_war_status_created (status, created_at),
  INDEX idx_war_user_status (user_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. Member Withdrawal Requests & Friday Payout Integration
CREATE TABLE IF NOT EXISTS wallet_withdrawal_requests (
  id VARCHAR(64) PRIMARY KEY,
  request_reference VARCHAR(64) NOT NULL UNIQUE,
  wallet_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  amount BIGINT NOT NULL,
  currency VARCHAR(10) NOT NULL DEFAULT 'RWF',
  destination_phone VARCHAR(40) NOT NULL,
  destination_name VARCHAR(150) NULL,
  payout_method VARCHAR(40) NOT NULL DEFAULT 'PESAPAL_MOMO',
  status VARCHAR(24) NOT NULL DEFAULT 'PENDING',
  payout_batch_id VARCHAR(64) NULL,
  payout_item_id VARCHAR(64) NULL,
  reserve_tx_id VARCHAR(64) NULL,
  disburse_tx_id VARCHAR(64) NULL,
  reversal_tx_id VARCHAR(64) NULL,
  failure_reason TEXT NULL,
  review_notes TEXT NULL,
  reviewed_by VARCHAR(64) NULL,
  reviewed_at DATETIME NULL,
  idempotency_key VARCHAR(128) NOT NULL UNIQUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_wwr_user_status (user_id, status, created_at),
  INDEX idx_wwr_status_created (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 6. Auditable Member Statement Generation Archive
CREATE TABLE IF NOT EXISTS wallet_statements (
  id VARCHAR(64) PRIMARY KEY,
  statement_reference VARCHAR(64) NOT NULL UNIQUE,
  wallet_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  period_type VARCHAR(32) NOT NULL,
  period_start DATETIME NOT NULL,
  period_end DATETIME NOT NULL,
  opening_balance BIGINT NOT NULL DEFAULT 0,
  total_credits BIGINT NOT NULL DEFAULT 0,
  total_debits BIGINT NOT NULL DEFAULT 0,
  closing_balance BIGINT NOT NULL DEFAULT 0,
  transaction_count INT NOT NULL DEFAULT 0,
  format VARCHAR(16) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_ws_user_created (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 7. Additive Governance Permissions & Settings
INSERT IGNORE INTO permissions (id, code, module, description) VALUES
  ('perm_wallet_manage', 'wallet:manage', 'finance', 'Manage member wallets, freeze/unfreeze accounts, and initiate adjustments or reversals'),
  ('perm_wallet_approve', 'wallet:approve', 'finance', 'Approve or reject dual-control wallet adjustments, reversals, and withdrawal requests');

INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES
  ('ROLE_SUPER_ADMIN', 'perm_wallet_manage'),
  ('ROLE_SUPER_ADMIN', 'perm_wallet_approve'),
  ('ROLE_FINANCE_ADMIN', 'perm_wallet_manage'),
  ('ROLE_FINANCE_ADMIN', 'perm_wallet_approve');

INSERT IGNORE INTO system_settings (setting_key, setting_value, value_type, category, description) VALUES
  ('WALLET_DUAL_APPROVAL_THRESHOLD_RWF', '50000', 'INT', 'FINANCE', 'Manual wallet credits/debits strictly above this RWF threshold require secondary admin approval'),
  ('WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL', 'true', 'BOOLEAN', 'FINANCE', 'Require dual-admin approval for compensating reversal transactions');
