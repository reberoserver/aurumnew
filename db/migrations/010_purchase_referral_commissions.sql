-- ============================================================================
-- AURUM PLATFORM — 10% IMMEDIATE PURCHASE-BASED REFERRAL COMMISSIONS MIGRATION
-- Version: 2026.06.01_v10_purchase_referral_commissions
-- Target Engine: MariaDB 11.4.13-cll-lve / InnoDB (utf8mb4_unicode_ci)
-- Safety: Strictly additive & idempotent. Never drops, alters, or resets
--         existing tables, historical referral rewards, or balances.
--         Protects financial commission audit records via ON DELETE RESTRICT.
-- ============================================================================

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS referral_purchase_commissions (
  id VARCHAR(64) PRIMARY KEY,
  payment_id VARCHAR(64) NOT NULL,
  subscription_id VARCHAR(64) NOT NULL,
  referral_id VARCHAR(64) NOT NULL,
  referrer_user_id VARCHAR(64) NOT NULL,
  referred_user_id VARCHAR(64) NOT NULL,
  package_id VARCHAR(64) NOT NULL,
  package_name VARCHAR(150) NOT NULL,
  payment_amount BIGINT NOT NULL,
  payment_currency VARCHAR(10) NOT NULL DEFAULT 'RWF',
  commission_rate_bps INT NOT NULL DEFAULT 1000,
  commission_amount BIGINT NOT NULL,
  commission_currency VARCHAR(10) NOT NULL DEFAULT 'RWF',
  status VARCHAR(32) NOT NULL DEFAULT 'CREDITED',
  wallet_id VARCHAR(64) NULL,
  wallet_transaction_id VARCHAR(64) NULL,
  reversal_wallet_transaction_id VARCHAR(64) NULL,
  provider_reference VARCHAR(150) NULL,
  external_transaction_id VARCHAR(150) NULL,
  idempotency_key VARCHAR(120) NOT NULL,
  notes TEXT NULL,
  reversal_reason TEXT NULL,
  metadata_json LONGTEXT NULL,
  payment_confirmed_at DATETIME NOT NULL,
  credited_at DATETIME NULL,
  reversed_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_rpc_payment_id (payment_id),
  UNIQUE KEY uq_rpc_idempotency_key (idempotency_key),
  INDEX idx_rpc_referrer_created (referrer_user_id, created_at),
  INDEX idx_rpc_referred_created (referred_user_id, created_at),
  INDEX idx_rpc_status_created (status, created_at),
  INDEX idx_rpc_referral_id (referral_id),
  CONSTRAINT fk_rpc_payment FOREIGN KEY (payment_id) REFERENCES membership_payments(id) ON DELETE RESTRICT,
  CONSTRAINT fk_rpc_subscription FOREIGN KEY (subscription_id) REFERENCES subscriptions(id) ON DELETE RESTRICT,
  CONSTRAINT fk_rpc_referral FOREIGN KEY (referral_id) REFERENCES referrals(id) ON DELETE RESTRICT,
  CONSTRAINT fk_rpc_referrer_user FOREIGN KEY (referrer_user_id) REFERENCES users(id) ON DELETE RESTRICT,
  CONSTRAINT fk_rpc_referred_user FOREIGN KEY (referred_user_id) REFERENCES users(id) ON DELETE RESTRICT,
  CONSTRAINT fk_rpc_wallet FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE RESTRICT,
  CONSTRAINT fk_rpc_wallet_tx FOREIGN KEY (wallet_transaction_id) REFERENCES wallet_transactions(id) ON DELETE RESTRICT,
  CONSTRAINT fk_rpc_reversal_wallet_tx FOREIGN KEY (reversal_wallet_transaction_id) REFERENCES wallet_transactions(id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
