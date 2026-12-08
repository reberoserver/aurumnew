-- ============================================================================
-- AURUM PLATFORM — PRODUCTION MYSQL 8 / INNODB SCHEMA MIGRATION
-- Project: AURUM — Work. Complete. Earn. Every Friday.
-- Target Engine: MySQL 8.0+ / InnoDB
-- Character Set: utf8mb4 / utf8mb4_unicode_ci
-- Payout Day: Friday (Weekly Payouts)
-- Base Currency: RWF (ISO 4217, smallest unit integer amounts)
-- ============================================================================

SET FOREIGN_KEY_CHECKS = 0;

-- ----------------------------------------------------------------------------
-- 1. IDENTITY & ACCESS CONTROL
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS roles (
  id VARCHAR(64) PRIMARY KEY,
  name VARCHAR(100) NOT NULL UNIQUE,
  description TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS permissions (
  id VARCHAR(64) PRIMARY KEY,
  code VARCHAR(100) NOT NULL UNIQUE,
  module VARCHAR(50) NOT NULL,
  description TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS role_permissions (
  role_id VARCHAR(64) NOT NULL,
  permission_id VARCHAR(64) NOT NULL,
  PRIMARY KEY (role_id, permission_id),
  FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE CASCADE,
  FOREIGN KEY (permission_id) REFERENCES permissions(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS users (
  id VARCHAR(64) PRIMARY KEY,
  email VARCHAR(255) NOT NULL UNIQUE,
  phone_number VARCHAR(50) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  status ENUM('PENDING', 'ACTIVE', 'SUSPENDED', 'DEACTIVATED') DEFAULT 'ACTIVE',
  email_verified_at TIMESTAMP NULL,
  phone_verified_at TIMESTAMP NULL,
  failed_login_attempts INT DEFAULT 0,
  locked_until TIMESTAMP NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at TIMESTAMP NULL,
  INDEX idx_users_email (email),
  INDEX idx_users_phone (phone_number),
  INDEX idx_users_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS user_profiles (
  user_id VARCHAR(64) PRIMARY KEY,
  first_name VARCHAR(100) NOT NULL,
  last_name VARCHAR(100) NOT NULL,
  national_id VARCHAR(50) UNIQUE,
  country_code VARCHAR(10) DEFAULT 'RW',
  city VARCHAR(100) DEFAULT 'Kigali',
  avatar_url VARCHAR(500),
  preferred_currency VARCHAR(10) DEFAULT 'RWF',
  momo_number VARCHAR(50),
  momo_account_name VARCHAR(150),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS user_roles (
  user_id VARCHAR(64) NOT NULL,
  role_id VARCHAR(64) NOT NULL,
  assigned_by VARCHAR(64),
  assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, role_id),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (role_id) REFERENCES roles(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS user_kyc (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL UNIQUE,
  document_type ENUM('NATIONAL_ID', 'PASSPORT', 'DRIVING_LICENSE') NOT NULL,
  document_number VARCHAR(100) NOT NULL,
  document_front_url VARCHAR(500),
  document_back_url VARCHAR(500),
  status ENUM('UNSUBMITTED', 'PENDING', 'VERIFIED', 'REJECTED') DEFAULT 'UNSUBMITTED',
  rejection_reason TEXT,
  verified_by VARCHAR(64),
  verified_at TIMESTAMP NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS login_sessions (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  session_token VARCHAR(255) NOT NULL UNIQUE,
  ip_address VARCHAR(45),
  user_agent TEXT,
  expires_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  is_revoked BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_session_token (session_token),
  INDEX idx_session_expires (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 2. MEMBERSHIP & SUBSCRIPTIONS
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS membership_plans (
  id VARCHAR(64) PRIMARY KEY,
  code VARCHAR(50) NOT NULL UNIQUE,
  name VARCHAR(100) NOT NULL,
  description TEXT,
  price_rwf INT NOT NULL,
  price_usd INT NOT NULL,
  billing_period_days INT DEFAULT 30,
  max_concurrent_assignments INT DEFAULT 3,
  support_tier ENUM('STANDARD', 'PRIORITY', 'DEDICATED') DEFAULT 'STANDARD',
  features_json JSON,
  is_active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS subscriptions (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  plan_id VARCHAR(64) NOT NULL,
  status ENUM('PENDING', 'ACTIVE', 'PAST_DUE', 'CANCELLED', 'EXPIRED') DEFAULT 'PENDING',
  starts_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  auto_renew BOOLEAN DEFAULT TRUE,
  cancelled_at TIMESTAMP NULL,
  cancellation_reason TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (plan_id) REFERENCES membership_plans(id),
  INDEX idx_sub_user_status (user_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS membership_payments (
  id VARCHAR(64) PRIMARY KEY,
  subscription_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  amount INT NOT NULL,
  currency VARCHAR(10) DEFAULT 'RWF',
  payment_method ENUM('MTN_MOMO', 'AIRTEL_MONEY', 'CARD', 'ADMIN_ALLOCATION') DEFAULT 'MTN_MOMO',
  provider_reference VARCHAR(150),
  external_transaction_id VARCHAR(150),
  status ENUM('PENDING', 'SUCCESSFUL', 'FAILED', 'REFUNDED') DEFAULT 'PENDING',
  failure_reason TEXT,
  paid_at TIMESTAMP NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (subscription_id) REFERENCES subscriptions(id),
  FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS subscription_events (
  id VARCHAR(64) PRIMARY KEY,
  subscription_id VARCHAR(64) NOT NULL,
  event_type VARCHAR(50) NOT NULL,
  notes TEXT,
  metadata_json JSON,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (subscription_id) REFERENCES subscriptions(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 3. TASK MARKETPLACE ENGINE
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS task_categories (
  id VARCHAR(64) PRIMARY KEY,
  code VARCHAR(50) NOT NULL UNIQUE,
  name VARCHAR(100) NOT NULL,
  description TEXT,
  icon VARCHAR(50) DEFAULT 'CheckCircle',
  is_active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS company_funds (
  id VARCHAR(64) PRIMARY KEY,
  source_name VARCHAR(150) NOT NULL,
  allocated_amount INT NOT NULL,
  remaining_amount INT NOT NULL,
  currency VARCHAR(10) DEFAULT 'RWF',
  contract_reference VARCHAR(100),
  notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tasks (
  id VARCHAR(64) PRIMARY KEY,
  category_id VARCHAR(64) NOT NULL,
  funding_source_type ENUM('COMPANY', 'CLIENT') NOT NULL DEFAULT 'COMPANY',
  funding_source_id VARCHAR(64) NULL,
  client_id VARCHAR(64) NULL,
  funding_account_id VARCHAR(64) NULL,
  title VARCHAR(255) NOT NULL,
  description TEXT NOT NULL,
  instructions TEXT NOT NULL,
  required_qualifications TEXT,
  country_eligibility VARCHAR(150) NOT NULL DEFAULT 'Rwanda',
  reward_amount INT NOT NULL,
  currency VARCHAR(10) DEFAULT 'RWF',
  max_assignments INT NOT NULL DEFAULT 50,
  total_budget BIGINT NOT NULL DEFAULT 0,
  funding_status ENUM('UNFUNDED', 'RESERVED', 'PARTIALLY_SPENT', 'FULLY_SPENT', 'RELEASED', 'REFUNDED') NOT NULL DEFAULT 'UNFUNDED',
  approval_status ENUM('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'CHANGES_REQUESTED', 'SUSPENDED') NOT NULL DEFAULT 'DRAFT',
  active_assignments_count INT DEFAULT 0,
  completed_assignments_count INT DEFAULT 0,
  estimated_minutes INT DEFAULT 20,
  deadline_hours INT DEFAULT 48,
  submission_deadline TIMESTAMP NULL DEFAULT NULL,
  evidence_requirements TEXT NOT NULL,
  attachments_json JSON NULL,
  status ENUM(
    'DRAFT', 'FUNDED', 'PENDING_APPROVAL', 'APPROVED', 'PUBLISHED', 'IN_PROGRESS',
    'PAUSED', 'CLOSED', 'COMPLETED', 'REJECTED', 'CHANGES_REQUESTED', 'CANCELLED',
    'SUSPENDED', 'EXPIRED'
  ) DEFAULT 'DRAFT',
  submitted_for_approval_at TIMESTAMP NULL DEFAULT NULL,
  approved_by VARCHAR(64) NULL,
  approved_at TIMESTAMP NULL DEFAULT NULL,
  rejected_by VARCHAR(64) NULL,
  rejected_at TIMESTAMP NULL DEFAULT NULL,
  rejection_reason TEXT NULL,
  review_notes TEXT NULL,
  created_by VARCHAR(64) NOT NULL,
  published_at TIMESTAMP NULL,
  cancelled_at TIMESTAMP NULL DEFAULT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (category_id) REFERENCES task_categories(id),
  FOREIGN KEY (funding_source_id) REFERENCES company_funds(id),
  FOREIGN KEY (client_id) REFERENCES external_clients(id),
  FOREIGN KEY (funding_account_id) REFERENCES client_funding_accounts(id),
  FOREIGN KEY (created_by) REFERENCES users(id),
  INDEX idx_task_status (status),
  INDEX idx_tasks_source_status (funding_source_type, status),
  INDEX idx_tasks_client_status (client_id, status),
  INDEX idx_tasks_approval_status (approval_status, funding_status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS task_budgets (
  id VARCHAR(64) PRIMARY KEY,
  task_id VARCHAR(64) NOT NULL UNIQUE,
  funding_source_type ENUM('COMPANY', 'CLIENT') NOT NULL DEFAULT 'COMPANY',
  client_id VARCHAR(64) NULL,
  funding_account_id VARCHAR(64) NULL,
  total_allocated BIGINT NOT NULL,
  reserved_amount BIGINT NOT NULL DEFAULT 0,
  committed_amount BIGINT DEFAULT 0,
  disbursed_amount BIGINT DEFAULT 0,
  released_amount BIGINT NOT NULL DEFAULT 0,
  refunded_amount BIGINT NOT NULL DEFAULT 0,
  currency VARCHAR(10) DEFAULT 'RWF',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
  INDEX idx_tb_client (client_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS task_reward_rules (
  id VARCHAR(64) PRIMARY KEY,
  task_id VARCHAR(64) NOT NULL,
  rule_type VARCHAR(50) NOT NULL,
  condition_json JSON,
  multiplier DECIMAL(5,2) DEFAULT 1.00,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS task_assignments (
  id VARCHAR(64) PRIMARY KEY,
  task_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  status ENUM('ASSIGNED', 'IN_PROGRESS', 'SUBMITTED', 'COMPLETED', 'EXPIRED', 'CANCELLED') DEFAULT 'ASSIGNED',
  assigned_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  deadline_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at TIMESTAMP NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id),
  FOREIGN KEY (user_id) REFERENCES users(id),
  UNIQUE KEY uq_task_user_active (task_id, user_id, status),
  INDEX idx_assignment_user (user_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS task_submissions (
  id VARCHAR(64) PRIMARY KEY,
  assignment_id VARCHAR(64) NOT NULL UNIQUE,
  task_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  submission_text TEXT NOT NULL,
  evidence_url VARCHAR(500),
  evidence_file_name VARCHAR(255),
  metadata_json JSON,
  status ENUM('SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'REJECTED', 'REVISION_REQUESTED') DEFAULT 'SUBMITTED',
  submitted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (assignment_id) REFERENCES task_assignments(id),
  FOREIGN KEY (task_id) REFERENCES tasks(id),
  FOREIGN KEY (user_id) REFERENCES users(id),
  INDEX idx_sub_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS task_reviews (
  id VARCHAR(64) PRIMARY KEY,
  submission_id VARCHAR(64) NOT NULL,
  reviewer_id VARCHAR(64) NOT NULL,
  verdict ENUM('APPROVED', 'REJECTED', 'REVISION_REQUESTED') NOT NULL,
  feedback TEXT NOT NULL,
  rejection_reason_code VARCHAR(50),
  reviewed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (submission_id) REFERENCES task_submissions(id),
  FOREIGN KEY (reviewer_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 4. FINANCIAL WALLET, IMMUTABLE LEDGER & FRIDAY PAYOUT ENGINE
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS wallets (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL UNIQUE,
  currency VARCHAR(10) DEFAULT 'RWF',
  pending_balance INT DEFAULT 0,
  approved_balance INT DEFAULT 0,
  available_balance INT DEFAULT 0,
  reserved_payout_balance INT DEFAULT 0,
  total_paid_earnings INT DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_wallet_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS wallet_transactions (
  id VARCHAR(64) PRIMARY KEY,
  wallet_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  transaction_type ENUM(
    'TASK_EARNING_PENDING',
    'TASK_EARNING_APPROVED',
    'TASK_EARNING_REJECTED',
    'PAYOUT_RESERVED',
    'PAYOUT_DISBURSED',
    'PAYOUT_FAILED_RELEASE',
    'CORRECTION_ADJUSTMENT'
  ) NOT NULL,
  amount INT NOT NULL,
  currency VARCHAR(10) DEFAULT 'RWF',
  balance_before INT NOT NULL,
  balance_after INT NOT NULL,
  reference_type VARCHAR(50) NOT NULL,
  reference_id VARCHAR(64) NOT NULL,
  description TEXT NOT NULL,
  idempotency_key VARCHAR(120) UNIQUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (wallet_id) REFERENCES wallets(id),
  FOREIGN KEY (user_id) REFERENCES users(id),
  INDEX idx_tx_user_created (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS reward_approvals (
  id VARCHAR(64) PRIMARY KEY,
  submission_id VARCHAR(64) NOT NULL UNIQUE,
  task_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  reviewer_id VARCHAR(64) NOT NULL,
  amount INT NOT NULL,
  currency VARCHAR(10) DEFAULT 'RWF',
  funding_source_id VARCHAR(64) NULL,
  funding_source_type ENUM('COMPANY', 'CLIENT') NOT NULL DEFAULT 'COMPANY',
  client_id VARCHAR(64) NULL,
  status ENUM('RECORDED', 'RECONCILED', 'BATCHED', 'DISBURSED') DEFAULT 'RECORDED',
  approved_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (submission_id) REFERENCES task_submissions(id),
  FOREIGN KEY (task_id) REFERENCES tasks(id),
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (reviewer_id) REFERENCES users(id),
  FOREIGN KEY (funding_source_id) REFERENCES company_funds(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS payout_batches (
  id VARCHAR(64) PRIMARY KEY,
  batch_reference VARCHAR(100) NOT NULL UNIQUE,
  scheduled_payout_date DATE NOT NULL,
  payout_day VARCHAR(20) DEFAULT 'Friday',
  currency VARCHAR(10) DEFAULT 'RWF',
  total_recipients INT DEFAULT 0,
  total_amount INT DEFAULT 0,
  status ENUM('DRAFT', 'RECONCILED', 'FINANCE_APPROVED', 'PROCESSING', 'COMPLETED', 'FAILED') DEFAULT 'DRAFT',
  created_by VARCHAR(64) NOT NULL,
  approved_by VARCHAR(64),
  approved_at TIMESTAMP NULL,
  executed_at TIMESTAMP NULL,
  completed_at TIMESTAMP NULL,
  notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (created_by) REFERENCES users(id),
  FOREIGN KEY (approved_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS payout_items (
  id VARCHAR(64) PRIMARY KEY,
  batch_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  wallet_id VARCHAR(64) NOT NULL,
  amount INT NOT NULL,
  currency VARCHAR(10) DEFAULT 'RWF',
  destination_phone VARCHAR(50) NOT NULL,
  destination_name VARCHAR(150),
  provider ENUM('MTN_MOMO_RW', 'AIRTEL_MONEY_RW', 'BANK_TRANSFER') DEFAULT 'MTN_MOMO_RW',
  status ENUM('PENDING', 'PROCESSING', 'SETTLED', 'FAILED') DEFAULT 'PENDING',
  provider_reference VARCHAR(150),
  failure_message TEXT,
  settled_at TIMESTAMP NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (batch_id) REFERENCES payout_batches(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id),
  FOREIGN KEY (wallet_id) REFERENCES wallets(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS payment_attempts (
  id VARCHAR(64) PRIMARY KEY,
  payout_item_id VARCHAR(64) NOT NULL,
  attempt_number INT DEFAULT 1,
  provider_endpoint VARCHAR(255),
  request_payload_json JSON,
  response_payload_json JSON,
  status_code INT,
  is_successful BOOLEAN DEFAULT FALSE,
  attempted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (payout_item_id) REFERENCES payout_items(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS reconciliation_records (
  id VARCHAR(64) PRIMARY KEY,
  batch_id VARCHAR(64) NOT NULL,
  reconciled_by VARCHAR(64) NOT NULL,
  approved_earnings_count INT NOT NULL,
  total_calculated_amount INT NOT NULL,
  total_provider_disbursed INT NOT NULL,
  discrepancy_amount INT DEFAULT 0,
  status ENUM('BALANCED', 'DISCREPANCY_FLAGGED', 'RESOLVED') DEFAULT 'BALANCED',
  report_notes TEXT,
  reconciled_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (batch_id) REFERENCES payout_batches(id),
  FOREIGN KEY (reconciled_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 5. SECURITY, AUDIT, DISPUTES & FRAUD CONTROL
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS audit_logs (
  id VARCHAR(64) PRIMARY KEY,
  actor_id VARCHAR(64),
  action VARCHAR(100) NOT NULL,
  resource_type VARCHAR(100) NOT NULL,
  resource_id VARCHAR(100),
  ip_address VARCHAR(45),
  user_agent TEXT,
  details_json JSON,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_audit_actor (actor_id),
  INDEX idx_audit_resource (resource_type, resource_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS fraud_flags (
  id VARCHAR(64) PRIMARY KEY,
  target_user_id VARCHAR(64) NOT NULL,
  target_submission_id VARCHAR(64),
  flag_type VARCHAR(100) NOT NULL,
  severity ENUM('LOW', 'MEDIUM', 'HIGH', 'CRITICAL') DEFAULT 'MEDIUM',
  status ENUM('OPEN', 'UNDER_INVESTIGATION', 'DISMISSED', 'CONFIRMED') DEFAULT 'OPEN',
  evidence_summary TEXT,
  flagged_by VARCHAR(64),
  resolved_by VARCHAR(64),
  resolution_notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (target_user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS disputes (
  id VARCHAR(64) PRIMARY KEY,
  submission_id VARCHAR(64) NOT NULL,
  user_id VARCHAR(64) NOT NULL,
  reason TEXT NOT NULL,
  status ENUM('SUBMITTED', 'UNDER_REVIEW', 'ACCEPTED', 'DENIED') DEFAULT 'SUBMITTED',
  resolved_by VARCHAR(64),
  resolution_notes TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (submission_id) REFERENCES task_submissions(id),
  FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS notifications (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL,
  title VARCHAR(150) NOT NULL,
  message TEXT NOT NULL,
  type ENUM('INFO', 'SUCCESS', 'WARNING', 'PAYMENT', 'SECURITY') DEFAULT 'INFO',
  is_read BOOLEAN DEFAULT FALSE,
  link_url VARCHAR(255),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_notif_user (user_id, is_read)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS system_settings (
  setting_key VARCHAR(100) PRIMARY KEY,
  setting_value TEXT NOT NULL,
  value_type ENUM('STRING', 'INT', 'BOOLEAN', 'JSON') DEFAULT 'STRING',
  category VARCHAR(50) DEFAULT 'GENERAL',
  description TEXT,
  updated_by VARCHAR(64),
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ----------------------------------------------------------------------------
-- 6. EXTERNAL CLIENTS & PREPAID TASK FUNDING ARCHITECTURE (PHASE 1)
-- ----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS external_clients (
  id VARCHAR(64) PRIMARY KEY,
  user_id VARCHAR(64) NOT NULL UNIQUE,
  business_name VARCHAR(200) NOT NULL,
  contact_person VARCHAR(150) NOT NULL,
  email VARCHAR(255) NOT NULL UNIQUE,
  phone_number VARCHAR(32) NOT NULL,
  country VARCHAR(80) NOT NULL DEFAULT 'Rwanda',
  business_description TEXT NOT NULL,
  account_status ENUM('PENDING_VERIFICATION', 'ACTIVE', 'SUSPENDED', 'REJECTED') NOT NULL DEFAULT 'PENDING_VERIFICATION',
  verification_status ENUM('UNVERIFIED', 'PENDING', 'VERIFIED', 'REJECTED') NOT NULL DEFAULT 'PENDING',
  verification_notes TEXT,
  reviewed_by VARCHAR(64),
  reviewed_at TIMESTAMP NULL DEFAULT NULL,
  registered_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  INDEX idx_ext_client_status (account_status, verification_status),
  INDEX idx_ext_client_email (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS client_funding_accounts (
  id VARCHAR(64) PRIMARY KEY,
  client_id VARCHAR(64) NOT NULL UNIQUE,
  currency VARCHAR(10) NOT NULL DEFAULT 'RWF',
  total_verified_deposits BIGINT NOT NULL DEFAULT 0,
  available_balance BIGINT NOT NULL DEFAULT 0,
  reserved_task_budget BIGINT NOT NULL DEFAULT 0,
  spent_task_budget BIGINT NOT NULL DEFAULT 0,
  refunded_funds BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (client_id) REFERENCES external_clients(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS client_deposits (
  id VARCHAR(64) PRIMARY KEY,
  client_id VARCHAR(64) NOT NULL,
  funding_account_id VARCHAR(64) NOT NULL,
  transaction_reference VARCHAR(120) NOT NULL UNIQUE,
  amount BIGINT NOT NULL,
  currency VARCHAR(10) NOT NULL DEFAULT 'RWF',
  payment_method VARCHAR(50) NOT NULL DEFAULT 'PESAPAL',
  provider_reference VARCHAR(150),
  external_transaction_id VARCHAR(150),
  status ENUM('PENDING', 'SUCCESSFUL', 'FAILED', 'REFUNDED') NOT NULL DEFAULT 'PENDING',
  failure_reason TEXT,
  verified_at TIMESTAMP NULL DEFAULT NULL,
  paid_at TIMESTAMP NULL DEFAULT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  FOREIGN KEY (client_id) REFERENCES external_clients(id) ON DELETE CASCADE,
  FOREIGN KEY (funding_account_id) REFERENCES client_funding_accounts(id),
  INDEX idx_client_dep_client (client_id, created_at),
  INDEX idx_client_dep_provider_ref (provider_reference),
  INDEX idx_client_dep_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS client_funding_transactions (
  id VARCHAR(64) PRIMARY KEY,
  client_id VARCHAR(64) NOT NULL,
  funding_account_id VARCHAR(64) NOT NULL,
  transaction_reference VARCHAR(120) NOT NULL UNIQUE,
  transaction_type ENUM(
    'CLIENT_DEPOSIT',
    'TASK_BUDGET_RESERVATION',
    'TASK_BUDGET_RELEASE',
    'TASK_BUDGET_REFUND',
    'TASK_BUDGET_SPEND',
    'ADMIN_ADJUSTMENT'
  ) NOT NULL,
  amount BIGINT NOT NULL,
  currency VARCHAR(10) NOT NULL DEFAULT 'RWF',
  balance_before BIGINT NOT NULL,
  balance_after BIGINT NOT NULL,
  status ENUM('PENDING', 'COMPLETED', 'FAILED', 'REVERSED') NOT NULL DEFAULT 'COMPLETED',
  provider_reference VARCHAR(150),
  idempotency_key VARCHAR(150) NOT NULL UNIQUE,
  actor_id VARCHAR(64),
  reason TEXT,
  metadata_json JSON,
  verified_at TIMESTAMP NULL DEFAULT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (client_id) REFERENCES external_clients(id) ON DELETE CASCADE,
  FOREIGN KEY (funding_account_id) REFERENCES client_funding_accounts(id),
  INDEX idx_cft_client_created (client_id, created_at),
  INDEX idx_cft_account (funding_account_id, created_at),
  INDEX idx_cft_type_status (transaction_type, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS task_approval_events (
  id VARCHAR(64) PRIMARY KEY,
  task_id VARCHAR(64) NOT NULL,
  actor_id VARCHAR(64) NULL,
  actor_role VARCHAR(50) NULL,
  event_type VARCHAR(60) NOT NULL,
  previous_status VARCHAR(40) NULL,
  new_status VARCHAR(40) NOT NULL,
  notes TEXT NULL,
  metadata_json JSON NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE,
  INDEX idx_tae_task_created (task_id, created_at),
  INDEX idx_tae_event_type (event_type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET FOREIGN_KEY_CHECKS = 1;
