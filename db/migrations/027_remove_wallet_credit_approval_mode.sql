-- ============================================================================
-- AURUM Migration 027: Remove Obsolete Manual Wallet Credit Approval Mode (USD)
-- Target Engine: MariaDB 11.4+ / InnoDB (utf8mb4_unicode_ci)
--
-- Scope & Invariants:
-- 1. Safely deletes ONLY the obsolete `WALLET_CREDIT_APPROVAL_MODE` row from
--    `system_settings` (originally seeded by Migration 026).
-- 2. Permanent policy enforced in runtime code: every `MANUAL_CREDIT`,
--    regardless of amount, queues and may only be approved or rejected by
--    an active, non-demo, non-deleted Super Administrator (`ROLE_SUPER_ADMIN`).
-- 3. Preserves all existing financial records, pending
--    `wallet_adjustment_requests` (from historical SINGLE or DUAL mode),
--    `audit_logs`, `admin_audit_logs`, `wallet_transactions`, `wallets`,
--    `WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL`, and
--    `WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS`.
-- 4. Safe and idempotent on both fresh installations and existing databases.
-- ============================================================================

DELETE FROM system_settings
WHERE setting_key = 'WALLET_CREDIT_APPROVAL_MODE';

INSERT INTO schema_migrations (version, name)
VALUES (
  '2026.12.08_v27_remove_wallet_credit_approval_mode',
  'v27_remove_wallet_credit_approval_mode'
)
ON DUPLICATE KEY UPDATE
  name = VALUES(name);
