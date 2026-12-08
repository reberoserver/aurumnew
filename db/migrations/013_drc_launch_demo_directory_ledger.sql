-- ============================================================================
-- AURUM Platform — Controlled Database Migration V13
-- DRC / Kinshasa Launch Data Population System, Business Directory & Isolated Demo Financial Ledger
-- Version: 2026.06.25_v13_launch_demo_directory_ledger
-- Target Engine: MariaDB 11.4+ / InnoDB (utf8mb4_unicode_ci)
-- ============================================================================

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 1. Environment separation markers on users, user_profiles & external_clients
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS is_demo TINYINT(1) NOT NULL DEFAULT 0 AFTER status;

ALTER TABLE users
  ADD INDEX IF NOT EXISTS idx_users_is_demo (is_demo, status);

ALTER TABLE user_profiles
  ADD COLUMN IF NOT EXISTS is_demo TINYINT(1) NOT NULL DEFAULT 0 AFTER momo_account_name,
  ADD COLUMN IF NOT EXISTS skills_json TEXT NULL AFTER is_demo,
  ADD COLUMN IF NOT EXISTS languages_json TEXT NULL AFTER skills_json,
  ADD COLUMN IF NOT EXISTS experience_level VARCHAR(40) NULL AFTER languages_json,
  ADD COLUMN IF NOT EXISTS experience_summary TEXT NULL AFTER experience_level,
  ADD COLUMN IF NOT EXISTS task_interests_json TEXT NULL AFTER experience_summary,
  ADD COLUMN IF NOT EXISTS membership_tier_label VARCHAR(80) NULL AFTER task_interests_json;

ALTER TABLE external_clients
  ADD COLUMN IF NOT EXISTS is_demo TINYINT(1) NOT NULL DEFAULT 0 AFTER country,
  ADD COLUMN IF NOT EXISTS location_city VARCHAR(120) NULL DEFAULT 'Kinshasa' AFTER is_demo;

ALTER TABLE external_clients
  ADD INDEX IF NOT EXISTS idx_ext_clients_demo (is_demo, account_status, verification_status);

-- 2. Kinshasa Business Directory & Prospective Clients (Verification Governance + CSV Staging)
CREATE TABLE IF NOT EXISTS business_directory (
  id VARCHAR(64) PRIMARY KEY,
  business_name VARCHAR(255) NOT NULL,
  category_code VARCHAR(64) NOT NULL,
  record_type VARCHAR(40) NOT NULL DEFAULT 'UNVERIFIED_PROSPECT',
  verification_status VARCHAR(40) NOT NULL DEFAULT 'PENDING_REVIEW',
  location_city VARCHAR(120) NOT NULL DEFAULT 'Kinshasa',
  location_commune VARCHAR(120) NULL,
  public_address VARCHAR(255) NULL,
  website_url VARCHAR(500) NULL,
  public_phone VARCHAR(64) NULL,
  public_email VARCHAR(255) NULL,
  description TEXT NULL,
  source_url VARCHAR(500) NULL,
  last_checked_at DATETIME NULL,
  notes TEXT NULL,
  import_batch_id VARCHAR(64) NULL,
  reviewed_by VARCHAR(64) NULL,
  reviewed_at DATETIME NULL,
  is_demo TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_bd_category_status (category_code, verification_status),
  INDEX idx_bd_type_status (record_type, verification_status, is_demo),
  INDEX idx_bd_commune (location_commune),
  INDEX idx_bd_name (business_name(120))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS business_directory_import_batches (
  id VARCHAR(64) PRIMARY KEY,
  imported_by VARCHAR(64) NOT NULL,
  source_label VARCHAR(255) NOT NULL,
  total_rows INT NOT NULL DEFAULT 0,
  queued_rows INT NOT NULL DEFAULT 0,
  rejected_rows INT NOT NULL DEFAULT 0,
  duplicate_rows INT NOT NULL DEFAULT 0,
  status VARCHAR(40) NOT NULL DEFAULT 'COMPLETED',
  validation_report_json LONGTEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_bdib_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS business_directory_events (
  id VARCHAR(64) PRIMARY KEY,
  business_id VARCHAR(64) NOT NULL,
  actor_id VARCHAR(64) NULL,
  event_type VARCHAR(60) NOT NULL,
  previous_status VARCHAR(40) NULL,
  new_status VARCHAR(40) NOT NULL,
  notes TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_bde_business_created (business_id, created_at),
  CONSTRAINT fk_bde_business FOREIGN KEY (business_id) REFERENCES business_directory(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Strictly Isolated Demo Financial Ledger (NEVER mixed with real wallets, company_funds, or payout_batches)
CREATE TABLE IF NOT EXISTS demo_wallets (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL UNIQUE,
  currency VARCHAR(10) NOT NULL DEFAULT 'CDF',
  simulated_available_balance BIGINT NOT NULL DEFAULT 0,
  simulated_pending_balance BIGINT NOT NULL DEFAULT 0,
  simulated_approved_balance BIGINT NOT NULL DEFAULT 0,
  simulated_reserved_withdrawal BIGINT NOT NULL DEFAULT 0,
  simulated_total_paid BIGINT NOT NULL DEFAULT 0,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_dw_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS demo_company_funds (
  id VARCHAR(64) PRIMARY KEY,
  fund_reference VARCHAR(64) NOT NULL UNIQUE,
  source_name VARCHAR(255) NOT NULL,
  allocated_amount BIGINT NOT NULL DEFAULT 0,
  remaining_amount BIGINT NOT NULL DEFAULT 0,
  reserved_amount BIGINT NOT NULL DEFAULT 0,
  spent_amount BIGINT NOT NULL DEFAULT 0,
  currency VARCHAR(10) NOT NULL DEFAULT 'CDF',
  status VARCHAR(40) NOT NULL DEFAULT 'ACTIVE_DEMO',
  notes TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS demo_client_funding_accounts (
  id VARCHAR(64) PRIMARY KEY,
  client_id VARCHAR(64) NOT NULL UNIQUE,
  business_name VARCHAR(255) NOT NULL,
  currency VARCHAR(10) NOT NULL DEFAULT 'CDF',
  simulated_deposits BIGINT NOT NULL DEFAULT 0,
  available_balance BIGINT NOT NULL DEFAULT 0,
  reserved_budget BIGINT NOT NULL DEFAULT 0,
  spent_budget BIGINT NOT NULL DEFAULT 0,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_dcfa_client FOREIGN KEY (client_id) REFERENCES external_clients(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS demo_withdrawals (
  id VARCHAR(64) PRIMARY KEY,
  reference VARCHAR(80) NOT NULL UNIQUE,
  user_id VARCHAR(64) NOT NULL,
  amount BIGINT NOT NULL,
  currency VARCHAR(10) NOT NULL DEFAULT 'CDF',
  channel VARCHAR(80) NOT NULL DEFAULT 'DEMO_MOBILE_MONEY_SIMULATOR',
  destination_label VARCHAR(160) NULL,
  status VARCHAR(40) NOT NULL DEFAULT 'SIMULATED_NON_PAYABLE',
  note TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_dwdr_user_created (user_id, created_at),
  CONSTRAINT fk_dwdr_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS demo_referrals (
  id VARCHAR(64) PRIMARY KEY,
  referrer_user_id VARCHAR(64) NOT NULL,
  referred_user_id VARCHAR(64) NOT NULL UNIQUE,
  referral_code VARCHAR(64) NOT NULL,
  status VARCHAR(40) NOT NULL DEFAULT 'DEMO_CREDITED',
  simulated_bonus_cdf BIGINT NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_dref_referrer (referrer_user_id, status),
  CONSTRAINT fk_dref_referrer FOREIGN KEY (referrer_user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_dref_referred FOREIGN KEY (referred_user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS demo_ledger_transactions (
  id VARCHAR(64) PRIMARY KEY,
  reference VARCHAR(80) NOT NULL UNIQUE,
  account_scope VARCHAR(40) NOT NULL,
  user_id VARCHAR(64) NULL,
  client_id VARCHAR(64) NULL,
  fund_id VARCHAR(64) NULL,
  tx_type VARCHAR(60) NOT NULL,
  direction VARCHAR(16) NOT NULL DEFAULT 'CREDIT',
  amount BIGINT NOT NULL,
  balance_before BIGINT NOT NULL DEFAULT 0,
  balance_after BIGINT NOT NULL DEFAULT 0,
  currency VARCHAR(10) NOT NULL DEFAULT 'CDF',
  description TEXT NOT NULL,
  reference_id VARCHAR(120) NULL,
  is_demo TINYINT(1) NOT NULL DEFAULT 1,
  idempotency_key VARCHAR(120) NOT NULL UNIQUE,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_dlt_scope_created (account_scope, created_at),
  INDEX idx_dlt_user_created (user_id, created_at),
  INDEX idx_dlt_client_created (client_id, created_at),
  INDEX idx_dlt_fund_created (fund_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS demo_seed_runs (
  id VARCHAR(64) PRIMARY KEY,
  seed_version VARCHAR(32) NOT NULL,
  action VARCHAR(24) NOT NULL,
  summary_json LONGTEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. Additional Marketplace Search & Directory Performance Indexes
ALTER TABLE tasks
  ADD INDEX IF NOT EXISTS idx_tasks_cat_demo_status (category_id, is_demo, is_demo_enabled, status);

-- 5. Record Migration Version V13
INSERT IGNORE INTO schema_migrations (version, name)
VALUES ('2026.06.25_v13_launch_demo_directory_ledger', 'drc_launch_population_directory_and_demo_ledger');
