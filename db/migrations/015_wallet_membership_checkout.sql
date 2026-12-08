-- ============================================================================
-- AURUM PLATFORM — CONTROLLED DATABASE MIGRATION V15
-- Phase 1 Financial Correction: Currency-Safe CDF Package Pricing & Wallet-Funded Membership Checkout
-- Version: 2026.07.15_v15_wallet_membership_checkout
-- Target Engine: MariaDB 11.4+ / InnoDB (utf8mb4_unicode_ci)
-- Safety: Strictly additive & idempotent. Never drops, truncates, or alters
--         existing price_rwf, price_usd, historical subscriptions, historical
--         membership_payments, or existing RWF/CDF wallet balances.
--         price_cdf defaults to NULL until explicitly approved and populated.
-- ============================================================================

SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 1. Explicit CDF package pricing column on membership_plans (NULL until approved)
ALTER TABLE membership_plans
  ADD COLUMN IF NOT EXISTS price_cdf BIGINT NULL DEFAULT NULL AFTER price_rwf;

-- 2. Extend membership_payments for BIGINT CDF/RWF amounts, WALLET payment method,
--    ledger linkage & idempotent checkout protection
ALTER TABLE membership_payments
  MODIFY COLUMN amount BIGINT NOT NULL,
  MODIFY COLUMN payment_method ENUM('MTN_MOMO', 'AIRTEL_MONEY', 'CARD', 'ADMIN_ALLOCATION', 'WALLET') DEFAULT 'MTN_MOMO',
  ADD COLUMN IF NOT EXISTS wallet_id VARCHAR(64) NULL AFTER user_id,
  ADD COLUMN IF NOT EXISTS wallet_transaction_id VARCHAR(64) NULL AFTER wallet_id,
  ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(128) NULL AFTER provider_reference;

ALTER TABLE membership_payments
  ADD UNIQUE INDEX IF NOT EXISTS uq_mp_idempotency_key (idempotency_key),
  ADD INDEX IF NOT EXISTS idx_mp_wallet_tx (wallet_transaction_id),
  ADD INDEX IF NOT EXISTS idx_mp_wallet_id (wallet_id);

-- MariaDB 11.4 does not support ADD CONSTRAINT IF NOT EXISTS.
-- Use conditional prepared DDL so a retry safely skips constraints already created.
SET @aurum_fk_mp_wallet_sql = IF(
  (SELECT COUNT(*) FROM information_schema.REFERENTIAL_CONSTRAINTS
   WHERE CONSTRAINT_SCHEMA = DATABASE()
     AND TABLE_NAME = 'membership_payments'
     AND CONSTRAINT_NAME = 'fk_mp_wallet') = 0,
  'ALTER TABLE membership_payments ADD CONSTRAINT fk_mp_wallet FOREIGN KEY (wallet_id) REFERENCES wallets(id) ON DELETE RESTRICT',
  'SELECT 1'
);
PREPARE aurum_fk_mp_wallet_stmt FROM @aurum_fk_mp_wallet_sql;
EXECUTE aurum_fk_mp_wallet_stmt;
DEALLOCATE PREPARE aurum_fk_mp_wallet_stmt;

SET @aurum_fk_mp_wallet_tx_sql = IF(
  (SELECT COUNT(*) FROM information_schema.REFERENTIAL_CONSTRAINTS
   WHERE CONSTRAINT_SCHEMA = DATABASE()
     AND TABLE_NAME = 'membership_payments'
     AND CONSTRAINT_NAME = 'fk_mp_wallet_tx') = 0,
  'ALTER TABLE membership_payments ADD CONSTRAINT fk_mp_wallet_tx FOREIGN KEY (wallet_transaction_id) REFERENCES wallet_transactions(id) ON DELETE RESTRICT',
  'SELECT 1'
);
PREPARE aurum_fk_mp_wallet_tx_stmt FROM @aurum_fk_mp_wallet_tx_sql;
EXECUTE aurum_fk_mp_wallet_tx_stmt;
DEALLOCATE PREPARE aurum_fk_mp_wallet_tx_stmt;

-- 3. Record Migration Version V15 idempotently
INSERT IGNORE INTO schema_migrations (version, name)
VALUES ('2026.07.15_v15_wallet_membership_checkout', 'v15_wallet_funded_membership_checkout_and_cdf_pricing');
