-- ============================================================================
-- AURUM PLATFORM — PHASE 1 ADDITIVE MIGRATION (EXTERNAL CLIENTS & PREPAID FUNDING)
-- Version: 2026.03.15_v2_phase1_external_clients
-- Target Engine: MariaDB 11.4.13 / MySQL 8.0+ (InnoDB, utf8mb4_unicode_ci)
-- Safety: Strictly additive (CREATE TABLE IF NOT EXISTS). Never drops, alters,
--         truncates, or modifies existing users, memberships, wallets, or tasks.
-- ============================================================================

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;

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

INSERT IGNORE INTO roles (id, name, description)
VALUES ('ROLE_CLIENT', 'External Client', 'Business client account with prepaid task funding ledger access');
