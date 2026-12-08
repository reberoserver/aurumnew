-- ============================================================================
-- AURUM PLATFORM — PHASE 3 ADDITIVE MIGRATION (ONE-LEVEL REFERRAL PROGRAMME)
-- Version: 2026.04.01_v4_phase3_referral_programme
-- Target Engine: MariaDB 11.4.13-cll-lve / InnoDB (utf8mb4_unicode_ci)
-- Safety: Strictly additive & idempotent. Never drops, truncates, or modifies
--         existing users, passwords, wallets, payments, or client funding data.
-- ============================================================================

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 1. Support Business vs Individual classification on external_clients
ALTER TABLE external_clients
  ADD COLUMN IF NOT EXISTS client_type ENUM('BUSINESS', 'INDIVIDUAL') NOT NULL DEFAULT 'BUSINESS' AFTER business_name;

-- 2. Unique Referral Profiles (1 per eligible Member or Verified External Client)
CREATE TABLE IF NOT EXISTS referral_profiles (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL UNIQUE,
  owner_type ENUM('MEMBER', 'CLIENT') NOT NULL,
  client_id VARCHAR(64) NULL,
  referral_code VARCHAR(32) NOT NULL UNIQUE,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_rp_code_active (referral_code, is_active),
  INDEX idx_rp_client (client_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Admin-Controlled Referral Campaign Rules
CREATE TABLE IF NOT EXISTS referral_campaigns (
  id VARCHAR(64) PRIMARY KEY,
  code VARCHAR(64) NOT NULL UNIQUE,
  name VARCHAR(150) NOT NULL,
  description TEXT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  bonus_amount_rwf BIGINT NOT NULL DEFAULT 2000,
  min_qualifying_task_reward_rwf BIGINT NOT NULL DEFAULT 1000,
  min_qualifying_tasks INT NOT NULL DEFAULT 1,
  max_total_bonuses INT NULL,
  max_bonuses_per_referrer INT NULL,
  require_verified_referrer TINYINT(1) NOT NULL DEFAULT 1,
  require_referred_verified TINYINT(1) NOT NULL DEFAULT 0,
  starts_at TIMESTAMP NULL DEFAULT NULL,
  ends_at TIMESTAMP NULL DEFAULT NULL,
  updated_by VARCHAR(64) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. Dedicated Isolated AURUM Marketing Budget Ledger (never mixed with client/member/subscription funds)
CREATE TABLE IF NOT EXISTS referral_marketing_accounts (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(150) NOT NULL,
  currency VARCHAR(10) NOT NULL DEFAULT 'RWF',
  total_allocated BIGINT NOT NULL DEFAULT 0,
  available_balance BIGINT NOT NULL DEFAULT 0,
  reserved_balance BIGINT NOT NULL DEFAULT 0,
  disbursed_balance BIGINT NOT NULL DEFAULT 0,
  updated_by VARCHAR(64) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS referral_marketing_transactions (
  id VARCHAR(64) PRIMARY KEY,
  account_id VARCHAR(64) NOT NULL,
  transaction_reference VARCHAR(120) NOT NULL UNIQUE,
  transaction_type ENUM(
    'BUDGET_ALLOCATION',
    'BUDGET_RECLAIM',
    'BONUS_RESERVATION',
    'BONUS_RELEASE',
    'BONUS_DISBURSEMENT',
    'ADMIN_ADJUSTMENT'
  ) NOT NULL,
  amount BIGINT NOT NULL,
  currency VARCHAR(10) NOT NULL DEFAULT 'RWF',
  balance_before BIGINT NOT NULL,
  balance_after BIGINT NOT NULL,
  referral_id VARCHAR(64) NULL,
  reward_id VARCHAR(64) NULL,
  idempotency_key VARCHAR(150) NOT NULL UNIQUE,
  actor_id VARCHAR(64) NULL,
  reason TEXT NULL,
  metadata_json JSON NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (account_id) REFERENCES referral_marketing_accounts(id),
  INDEX idx_rmt_acc_created (account_id, created_at),
  INDEX idx_rmt_referral (referral_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. One-Level Immutable Referral Attribution & Qualification Tracking
CREATE TABLE IF NOT EXISTS referrals (
  id VARCHAR(64) PRIMARY KEY,
  campaign_id VARCHAR(64) NOT NULL,
  referrer_user_id VARCHAR(64) NOT NULL,
  referrer_type ENUM('MEMBER', 'CLIENT') NOT NULL,
  referrer_client_id VARCHAR(64) NULL,
  referred_user_id VARCHAR(64) NOT NULL UNIQUE,
  referred_type ENUM('MEMBER', 'CLIENT') NOT NULL,
  referred_client_id VARCHAR(64) NULL,
  referral_code_used VARCHAR(32) NOT NULL,
  status ENUM(
    'REGISTERED',
    'QUALIFYING_TASK_COMPLETED',
    'PENDING_BUDGET',
    'PENDING_ADMIN_REVIEW',
    'APPROVED',
    'PAID',
    'REJECTED',
    'FLAGGED'
  ) NOT NULL DEFAULT 'REGISTERED',
  qualifying_tasks_completed INT NOT NULL DEFAULT 0,
  qualifying_task_id VARCHAR(64) NULL,
  qualifying_submission_id VARCHAR(64) NULL,
  qualifying_reward_approval_id VARCHAR(64) NULL,
  qualified_at TIMESTAMP NULL DEFAULT NULL,
  bonus_amount_rwf BIGINT NOT NULL DEFAULT 0,
  is_suspicious TINYINT(1) NOT NULL DEFAULT 0,
  suspicion_reason TEXT NULL,
  fraud_flag_id VARCHAR(64) NULL,
  ip_address VARCHAR(45) NULL,
  user_agent TEXT NULL,
  device_fingerprint VARCHAR(128) NULL,
  normalized_email VARCHAR(255) NULL,
  normalized_phone VARCHAR(32) NULL,
  reviewed_by VARCHAR(64) NULL,
  reviewed_at TIMESTAMP NULL DEFAULT NULL,
  review_notes TEXT NULL,
  paid_by VARCHAR(64) NULL,
  paid_at TIMESTAMP NULL DEFAULT NULL,
  payout_reference VARCHAR(120) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (campaign_id) REFERENCES referral_campaigns(id),
  FOREIGN KEY (referrer_user_id) REFERENCES users(id),
  FOREIGN KEY (referred_user_id) REFERENCES users(id),
  INDEX idx_ref_referrer_status (referrer_user_id, status),
  INDEX idx_ref_status_suspicious (status, is_suspicious),
  INDEX idx_ref_ip_created (ip_address, created_at),
  INDEX idx_ref_device (device_fingerprint)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 6. Isolated Referral Bonus Rewards (strictly separate from member task wallets & client deposits)
CREATE TABLE IF NOT EXISTS referral_rewards (
  id VARCHAR(64) PRIMARY KEY,
  referral_id VARCHAR(64) NOT NULL UNIQUE,
  campaign_id VARCHAR(64) NOT NULL,
  marketing_account_id VARCHAR(64) NOT NULL,
  referrer_user_id VARCHAR(64) NOT NULL,
  referrer_type ENUM('MEMBER', 'CLIENT') NOT NULL,
  referrer_client_id VARCHAR(64) NULL,
  referred_user_id VARCHAR(64) NOT NULL,
  qualifying_submission_id VARCHAR(64) NULL,
  amount BIGINT NOT NULL,
  currency VARCHAR(10) NOT NULL DEFAULT 'RWF',
  status ENUM(
    'PENDING_BUDGET',
    'PENDING_APPROVAL',
    'APPROVED',
    'PAID',
    'REJECTED'
  ) NOT NULL DEFAULT 'PENDING_APPROVAL',
  reserve_tx_id VARCHAR(64) NULL,
  disburse_tx_id VARCHAR(64) NULL,
  idempotency_key VARCHAR(150) NOT NULL UNIQUE,
  approved_by VARCHAR(64) NULL,
  approved_at TIMESTAMP NULL DEFAULT NULL,
  paid_by VARCHAR(64) NULL,
  paid_at TIMESTAMP NULL DEFAULT NULL,
  payout_reference VARCHAR(120) NULL,
  rejection_reason TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (referral_id) REFERENCES referrals(id) ON DELETE CASCADE,
  FOREIGN KEY (marketing_account_id) REFERENCES referral_marketing_accounts(id),
  INDEX idx_rr_referrer_status (referrer_user_id, status),
  INDEX idx_rr_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 7. Auditable Referral History Log
CREATE TABLE IF NOT EXISTS referral_events (
  id VARCHAR(64) PRIMARY KEY,
  referral_id VARCHAR(64) NULL,
  actor_id VARCHAR(64) NULL,
  actor_role VARCHAR(50) NULL,
  event_type VARCHAR(60) NOT NULL,
  previous_status VARCHAR(40) NULL,
  new_status VARCHAR(40) NULL,
  notes TEXT NULL,
  metadata_json JSON NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_re_referral_created (referral_id, created_at),
  INDEX idx_re_event_type (event_type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 8. Baseline Marketing Budget Singleton (0 RWF until admin allocates), Default Campaign, and Permissions
INSERT IGNORE INTO referral_marketing_accounts (id, name, currency, total_allocated, available_balance, reserved_balance, disbursed_balance)
VALUES ('mkt_ref_main', 'AURUM Marketing Referral Budget', 'RWF', 0, 0, 0, 0);

INSERT IGNORE INTO referral_campaigns (
  id, code, name, description, is_active, bonus_amount_rwf, min_qualifying_task_reward_rwf,
  min_qualifying_tasks, max_total_bonuses, max_bonuses_per_referrer, require_verified_referrer, require_referred_verified
)
VALUES (
  'ref_camp_default',
  'AURUM_ONE_LEVEL',
  'AURUM One-Level Referral Programme',
  'Fixed promotional marketing bonus awarded once after a referred member completes a qualifying QA-approved task.',
  1,
  2000,
  1000,
  1,
  NULL,
  25,
  1,
  0
);

INSERT IGNORE INTO permissions (id, code, module, description)
VALUES
  ('perm_referrals_view', 'referrals:view', 'referrals', 'View personal referral code, referral link, and one-level referral bonus history'),
  ('perm_admin_referrals', 'admin:referrals', 'referrals', 'Configure referral programme rules, allocate marketing budget, and approve or reject referral bonuses');

INSERT IGNORE INTO role_permissions (role_id, permission_id)
VALUES
  ('ROLE_MEMBER', 'perm_referrals_view'),
  ('ROLE_CLIENT', 'perm_referrals_view'),
  ('ROLE_SUPER_ADMIN', 'perm_referrals_view'),
  ('ROLE_SUPER_ADMIN', 'perm_admin_referrals'),
  ('ROLE_FINANCE_ADMIN', 'perm_referrals_view'),
  ('ROLE_FINANCE_ADMIN', 'perm_admin_referrals');
