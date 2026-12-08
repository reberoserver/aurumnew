-- ============================================================================
-- AURUM Migration 026: Super Admin Manual Wallet Credit Approval Mode (USD)
-- Target Engine: MariaDB 11.4+ / InnoDB (utf8mb4_unicode_ci)
--
-- Scope & Invariants:
-- 1. Seeds persistent system setting WALLET_CREDIT_APPROVAL_MODE = 'DUAL'
--    using INSERT IGNORE so existing or customized installations are never
--    overwritten.
-- 2. Applies exclusively to future MANUAL_CREDIT requests queued above
--    WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS.
-- 3. Leaves WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL,
--    WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS, manual debits, reversals,
--    withdrawals, and existing pending wallet_adjustment_requests untouched.
-- ============================================================================

INSERT IGNORE INTO system_settings (setting_key, setting_value, value_type, category, description)
VALUES (
  'WALLET_CREDIT_APPROVAL_MODE',
  'DUAL',
  'STRING',
  'FINANCE',
  'Approval mode exclusively for queued manual wallet credits (SINGLE or DUAL). Reversals, manual debits, withdrawals, and existing pending requests remain governed independently.'
);

INSERT INTO schema_migrations (version, name)
VALUES (
  '2026.11.29_v26_wallet_credit_approval_mode',
  'v26_wallet_credit_approval_mode'
)
ON DUPLICATE KEY UPDATE
  name = VALUES(name);
