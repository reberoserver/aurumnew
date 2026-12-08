-- ============================================================================
-- AURUM PLATFORM — COMPANY FUNDING ALLOCATION & AUTHORIZATION WORKFLOW
-- Version: 2026.06.15_v11_company_funding_workflow
-- Target Engine: MariaDB 11.4.13-cll-lve / InnoDB (utf8mb4_unicode_ci)
-- Safety: Strictly additive & idempotent. Never drops, truncates, or auto-activates
--         unverified allocations, member wallets, client deposits, or referral ledgers.
--         Protects immutable funding ledger & workflow events via ON DELETE RESTRICT.
-- ============================================================================

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 1. Extend company_funds with lifecycle status, bucket accounting, evidence & governance actors
ALTER TABLE company_funds
  MODIFY COLUMN allocated_amount BIGINT NOT NULL,
  MODIFY COLUMN remaining_amount BIGINT NOT NULL;

ALTER TABLE company_funds
  ADD COLUMN IF NOT EXISTS fund_reference VARCHAR(64) NULL AFTER id,
  ADD COLUMN IF NOT EXISTS reserved_amount BIGINT NOT NULL DEFAULT 0 AFTER remaining_amount,
  ADD COLUMN IF NOT EXISTS spent_amount BIGINT NOT NULL DEFAULT 0 AFTER reserved_amount,
  ADD COLUMN IF NOT EXISTS released_amount BIGINT NOT NULL DEFAULT 0 AFTER spent_amount,
  ADD COLUMN IF NOT EXISTS adjusted_amount BIGINT NOT NULL DEFAULT 0 AFTER released_amount,
  ADD COLUMN IF NOT EXISTS status VARCHAR(32) NOT NULL DEFAULT 'DRAFT' AFTER currency,
  ADD COLUMN IF NOT EXISTS funding_purpose VARCHAR(255) NULL AFTER status,
  ADD COLUMN IF NOT EXISTS actual_funding_date DATE NULL AFTER contract_reference,
  ADD COLUMN IF NOT EXISTS evidence_reference VARCHAR(255) NULL AFTER actual_funding_date,
  ADD COLUMN IF NOT EXISTS evidence_notes TEXT NULL AFTER evidence_reference,
  ADD COLUMN IF NOT EXISTS created_by VARCHAR(64) NULL AFTER notes,
  ADD COLUMN IF NOT EXISTS submitted_by VARCHAR(64) NULL AFTER created_by,
  ADD COLUMN IF NOT EXISTS submitted_at DATETIME NULL AFTER submitted_by,
  ADD COLUMN IF NOT EXISTS verified_by VARCHAR(64) NULL AFTER submitted_at,
  ADD COLUMN IF NOT EXISTS verified_at DATETIME NULL AFTER verified_by,
  ADD COLUMN IF NOT EXISTS verification_notes TEXT NULL AFTER verified_at,
  ADD COLUMN IF NOT EXISTS approved_by VARCHAR(64) NULL AFTER verification_notes,
  ADD COLUMN IF NOT EXISTS approved_at DATETIME NULL AFTER approved_by,
  ADD COLUMN IF NOT EXISTS approval_notes TEXT NULL AFTER approved_at,
  ADD COLUMN IF NOT EXISTS rejected_by VARCHAR(64) NULL AFTER approval_notes,
  ADD COLUMN IF NOT EXISTS rejected_at DATETIME NULL AFTER rejected_by,
  ADD COLUMN IF NOT EXISTS rejection_reason TEXT NULL AFTER rejected_at,
  ADD COLUMN IF NOT EXISTS suspended_by VARCHAR(64) NULL AFTER rejection_reason,
  ADD COLUMN IF NOT EXISTS suspended_at DATETIME NULL AFTER suspended_by,
  ADD COLUMN IF NOT EXISTS suspension_reason TEXT NULL AFTER suspended_at,
  ADD COLUMN IF NOT EXISTS closed_by VARCHAR(64) NULL AFTER suspension_reason,
  ADD COLUMN IF NOT EXISTS closed_at DATETIME NULL AFTER closed_by,
  ADD COLUMN IF NOT EXISTS closure_reason TEXT NULL AFTER closed_at,
  ADD COLUMN IF NOT EXISTS updated_by VARCHAR(64) NULL AFTER closure_reason;

ALTER TABLE company_funds
  ADD UNIQUE INDEX IF NOT EXISTS uq_cf_fund_reference (fund_reference),
  ADD INDEX IF NOT EXISTS idx_cf_status_remaining (status, remaining_amount),
  ADD INDEX IF NOT EXISTS idx_cf_created_at (created_at);

-- Backfill missing references without ever activating unverified allocations
UPDATE company_funds
SET fund_reference = CONCAT('CF-', UPPER(SUBSTRING(REPLACE(id, '_', ''), 1, 16)))
WHERE fund_reference IS NULL;

-- 2. Immutable Company Funding Financial Ledger
CREATE TABLE IF NOT EXISTS company_fund_transactions (
  id VARCHAR(64) PRIMARY KEY,
  fund_id VARCHAR(64) NOT NULL,
  transaction_reference VARCHAR(64) NOT NULL,
  transaction_type VARCHAR(48) NOT NULL,
  amount BIGINT NOT NULL,
  currency VARCHAR(10) NOT NULL DEFAULT 'RWF',
  available_before BIGINT NOT NULL,
  available_after BIGINT NOT NULL,
  reserved_before BIGINT NOT NULL,
  reserved_after BIGINT NOT NULL,
  spent_before BIGINT NOT NULL,
  spent_after BIGINT NOT NULL,
  released_before BIGINT NOT NULL DEFAULT 0,
  released_after BIGINT NOT NULL DEFAULT 0,
  task_id VARCHAR(64) NULL,
  submission_id VARCHAR(64) NULL,
  actor_id VARCHAR(64) NOT NULL,
  notes TEXT NULL,
  evidence_reference VARCHAR(255) NULL,
  metadata_json LONGTEXT NULL,
  idempotency_key VARCHAR(120) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_cft_reference (transaction_reference),
  UNIQUE KEY uq_cft_idempotency (idempotency_key),
  INDEX idx_cft_fund_created (fund_id, created_at),
  INDEX idx_cft_task (task_id),
  INDEX idx_cft_type_created (transaction_type, created_at),
  CONSTRAINT fk_cft_fund FOREIGN KEY (fund_id) REFERENCES company_funds(id) ON DELETE RESTRICT,
  CONSTRAINT fk_cft_task FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE RESTRICT,
  CONSTRAINT fk_cft_actor FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Immutable Company Funding Workflow & Governance Events
CREATE TABLE IF NOT EXISTS company_fund_events (
  id VARCHAR(64) PRIMARY KEY,
  fund_id VARCHAR(64) NOT NULL,
  event_type VARCHAR(48) NOT NULL,
  from_status VARCHAR(32) NULL,
  to_status VARCHAR(32) NOT NULL,
  actor_id VARCHAR(64) NOT NULL,
  actor_role VARCHAR(64) NULL,
  notes TEXT NULL,
  evidence_reference VARCHAR(255) NULL,
  metadata_json LONGTEXT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_cfe_fund_created (fund_id, created_at),
  CONSTRAINT fk_cfe_fund FOREIGN KEY (fund_id) REFERENCES company_funds(id) ON DELETE RESTRICT,
  CONSTRAINT fk_cfe_actor FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
