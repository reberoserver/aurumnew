-- ============================================================================
-- AURUM Migration 021: Enforce USD-Only Operational Currency & Remove Demo
-- Target: MariaDB 11.4+ / MySQL 8.0+ (InnoDB, utf8mb4_unicode_ci)
-- Safety Rules:
--   1. Strictly additive & idempotent.
--   2. Preserves ALL historical CDF and RWF wallets, transactions, deposits,
--      company funds, payouts, and audit records intact without deletion or
--      implicit conversion.
--   3. Deactivates demo identities, demo sessions, demo tasks, synthetic
--      directory records, and ROLE_DEMO_ADMIN without destroying audit trails.
-- ============================================================================

SET NAMES utf8mb4;
SET time_zone = '+00:00';

-- 1. Enforce USD as the sole operational currency default for all new records
ALTER TABLE user_profiles ALTER COLUMN preferred_currency SET DEFAULT 'USD';
ALTER TABLE wallets ALTER COLUMN currency SET DEFAULT 'USD';
ALTER TABLE wallet_transactions ALTER COLUMN currency SET DEFAULT 'USD';
ALTER TABLE wallet_adjustment_requests ALTER COLUMN currency SET DEFAULT 'USD';
ALTER TABLE wallet_withdrawal_requests ALTER COLUMN currency SET DEFAULT 'USD';
ALTER TABLE membership_payments ALTER COLUMN currency SET DEFAULT 'USD';
ALTER TABLE company_funds ALTER COLUMN currency SET DEFAULT 'USD';
ALTER TABLE company_fund_transactions ALTER COLUMN currency SET DEFAULT 'USD';
ALTER TABLE tasks ALTER COLUMN currency SET DEFAULT 'USD';
ALTER TABLE reward_approvals ALTER COLUMN currency SET DEFAULT 'USD';
ALTER TABLE payout_batches ALTER COLUMN currency SET DEFAULT 'USD';
ALTER TABLE payout_items ALTER COLUMN currency SET DEFAULT 'USD';
ALTER TABLE client_funding_accounts ALTER COLUMN currency SET DEFAULT 'USD';
ALTER TABLE client_deposits ALTER COLUMN currency SET DEFAULT 'USD';
ALTER TABLE client_funding_transactions ALTER COLUMN currency SET DEFAULT 'USD';
ALTER TABLE referral_marketing_accounts ALTER COLUMN currency SET DEFAULT 'USD';
ALTER TABLE referral_marketing_transactions ALTER COLUMN currency SET DEFAULT 'USD';
ALTER TABLE referral_rewards ALTER COLUMN currency SET DEFAULT 'USD';
ALTER TABLE referral_purchase_commissions
  ALTER COLUMN payment_currency SET DEFAULT 'USD',
  ALTER COLUMN commission_currency SET DEFAULT 'USD';

-- 2. Enforce authoritative USD-only & zero-demo platform settings (never auto-claim Pesapal live verified)
INSERT INTO system_settings (setting_key, setting_value, value_type, category, description)
VALUES
  ('DEFAULT_CURRENCY', 'USD', 'STRING', 'FINANCE', 'Sole operational platform currency (USD; stored as integer cents)'),
  ('DEMO_MARKETPLACE_ENABLED', 'false', 'BOOLEAN', 'MARKETPLACE', 'Demo marketplace permanently disabled'),
  ('ENABLE_DEMO_SWITCHER', 'false', 'BOOLEAN', 'SECURITY', 'Demo persona switcher permanently disabled'),
  ('PESAPAL_LIVE_USD_VERIFIED', 'false', 'BOOLEAN', 'PAYMENTS', 'Explicit verification flag set true only after live USD Pesapal production transactions and settlements are verified'),
  ('MINIMUM_PAYOUT_USD_CENTS', '1000', 'INT', 'FINANCE', 'Minimum audited USD withdrawal threshold in cents ($10.00 USD)'),
  ('WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS', '5000', 'INT', 'FINANCE', 'Dual-approval threshold for USD wallet adjustments in cents ($50.00 USD)')
ON DUPLICATE KEY UPDATE
  setting_value = CASE
    WHEN setting_key IN ('DEFAULT_CURRENCY') THEN 'USD'
    WHEN setting_key IN ('DEMO_MARKETPLACE_ENABLED', 'ENABLE_DEMO_SWITCHER') THEN 'false'
    ELSE setting_value
  END,
  description = VALUES(description);

UPDATE system_settings
SET setting_value = 'USD'
WHERE setting_key = 'DEFAULT_CURRENCY' AND setting_value != 'USD';

UPDATE system_settings
SET setting_value = 'false'
WHERE setting_key IN ('DEMO_MARKETPLACE_ENABLED', 'ENABLE_DEMO_SWITCHER')
  AND setting_value != 'false';

-- 3. Provision a clean USD referral marketing reserve account and dedicated USD default campaign
--    without mutating or overwriting historical ref_camp_default (2000/1000) or CDF/RWF accounts.
INSERT IGNORE INTO referral_marketing_accounts (
  id, name, currency, total_allocated, available_balance, reserved_balance, disbursed_balance
) VALUES (
  'ref_mkt_usd', 'AURUM USD Referral Marketing Reserve', 'USD', 0, 0, 0, 0
);

INSERT IGNORE INTO referral_campaigns (
  id, code, name, name_fr, name_en, description, description_fr, description_en,
  is_active, bonus_amount_rwf, min_qualifying_task_reward_rwf,
  min_qualifying_tasks, max_total_bonuses, max_bonuses_per_referrer, require_verified_referrer, require_referred_verified
) VALUES (
  'ref_camp_usd_default',
  'AURUM_ONE_LEVEL_USD',
  'AURUM One-Level Referral Programme (USD)',
  'Programme de parrainage AURUM (1 niveau — USD)',
  'AURUM One-Level Referral Programme (USD)',
  'Fixed promotional marketing bonus ($2.00 USD) awarded once after a referred member completes a qualifying QA-approved task.',
  'Bonus marketing promotionnel fixe (2,00 $ USD) attribué après qu’un filleul a accompli une mission qualifiante approuvée par l’assurance qualité.',
  'Fixed promotional marketing bonus ($2.00 USD) awarded once after a referred member completes a qualifying QA-approved task.',
  1,
  200,
  100,
  1,
  NULL,
  25,
  1,
  0
);

-- 4. Deactivate demo RBAC roles, permissions, sessions, users, sample tasks & synthetic directory records
UPDATE roles
SET is_active = 0
WHERE id = 'ROLE_DEMO_ADMIN' AND COALESCE(is_active, 1) != 0;

UPDATE permissions
SET is_active = 0
WHERE (id = 'perm_demo_sandbox' OR code = 'demo:sandbox_manage' OR permission_code = 'demo:sandbox_manage')
  AND COALESCE(is_active, 1) != 0;

UPDATE user_roles
SET is_active = 0, reason = COALESCE(NULLIF(TRIM(reason), ''), 'Demo sandbox role permanently removed')
WHERE role_id = 'ROLE_DEMO_ADMIN' AND COALESCE(is_active, 1) != 0;

UPDATE users
SET status = 'DEACTIVATED'
WHERE COALESCE(is_demo, 0) = 1
  AND deleted_at IS NULL
  AND status != 'DEACTIVATED';

UPDATE login_sessions
SET is_revoked = 1
WHERE is_revoked = 0
  AND user_id IN (SELECT id FROM users WHERE COALESCE(is_demo, 0) = 1);

UPDATE tasks
SET status = 'CANCELLED', is_demo_enabled = 0
WHERE COALESCE(is_demo, 0) = 1
  AND (status != 'CANCELLED' OR is_demo_enabled != 0);

UPDATE business_directory
SET verification_status = 'ARCHIVED'
WHERE (COALESCE(is_demo, 0) = 1 OR record_type = 'DEMO_BUSINESS')
  AND verification_status != 'ARCHIVED';

-- 5. Register Schema Migration V21
INSERT IGNORE INTO schema_migrations (version, name)
VALUES ('2026.11.23_v21_usd_only_and_remove_demo', 'v21_usd_only_and_remove_demo');
