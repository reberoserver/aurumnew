-- ============================================================================
-- AURUM PLATFORM — PHPMYADMIN READ-ONLY VERIFICATION SCRIPT (MIGRATIONS 006–009)
-- Target Database: newsycpt_paid (or currently selected MariaDB schema)
-- Target Engine:   MariaDB 11.4.13-cll-lve / InnoDB (utf8mb4_unicode_ci)
-- Safety:          100% READ-ONLY SELECT / INFORMATION_SCHEMA QUERIES.
--                  Does NOT create, alter, insert, update, delete, or drop anything.
-- ============================================================================

-- 1. Ordered schema_migrations history check (expects V1 through V9)
SELECT
  version,
  name,
  applied_at,
  checksum
FROM schema_migrations
ORDER BY applied_at ASC, version ASC;

-- 2. Expected Migration Presence Matrix (V1–V9)
SELECT
  expected.version,
  CASE WHEN sm.version IS NOT NULL THEN 'APPLIED' ELSE 'MISSING' END AS migration_status,
  sm.applied_at,
  sm.checksum
FROM (
  SELECT '2026.03.01_v1' AS version UNION ALL
  SELECT '2026.03.15_v2_phase1_external_clients' UNION ALL
  SELECT '2026.03.22_v3_phase2_client_tasks' UNION ALL
  SELECT '2026.04.01_v4_phase3_referral_programme' UNION ALL
  SELECT '2026.04.10_v5_phase3_referral_completion' UNION ALL
  SELECT '2026.04.20_v6_google_oauth' UNION ALL
  SELECT '2026.05.01_v7_wallet_financial_control' UNION ALL
  SELECT '2026.05.10_v8_wallet_withdrawal_settlement' UNION ALL
  SELECT '2026.05.20_v9_fraud_status_compatibility'
) AS expected
LEFT JOIN schema_migrations sm ON sm.version = expected.version;

-- 3. Engine & Collation Verification for Core & New Financial/Auth Tables
SELECT
  TABLE_NAME,
  ENGINE,
  TABLE_COLLATION,
  TABLE_ROWS
FROM INFORMATION_SCHEMA.TABLES
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME IN (
    'users',
    'wallets',
    'wallet_transactions',
    'wallet_freeze_history',
    'wallet_adjustment_requests',
    'wallet_withdrawal_requests',
    'wallet_withdrawal_events',
    'wallet_statements',
    'fraud_flags',
    'schema_migrations'
  )
ORDER BY TABLE_NAME;

-- 4. Migration 006 Verification — Google OAuth / OIDC columns & unique index on users
SELECT
  COLUMN_NAME,
  COLUMN_TYPE,
  IS_NULLABLE,
  COLUMN_DEFAULT
FROM INFORMATION_SCHEMA.COLUMNS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'users'
  AND COLUMN_NAME IN ('google_sub', 'auth_provider')
ORDER BY ORDINAL_POSITION;

SELECT
  INDEX_NAME,
  NON_UNIQUE,
  COLUMN_NAME
FROM INFORMATION_SCHEMA.STATISTICS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'users'
  AND INDEX_NAME = 'uq_users_google_sub';

-- 5. Migration 007 Verification — Wallets governance columns & non-destructive balance preservation
SELECT
  COLUMN_NAME,
  COLUMN_TYPE,
  IS_NULLABLE,
  COLUMN_DEFAULT
FROM INFORMATION_SCHEMA.COLUMNS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'wallets'
  AND COLUMN_NAME IN (
    'status',
    'promotional_balance',
    'freeze_reason',
    'frozen_by',
    'frozen_at',
    'unfrozen_by',
    'unfrozen_at',
    'updated_by'
  )
ORDER BY ORDINAL_POSITION;

SELECT
  COUNT(*) AS total_wallets,
  COALESCE(SUM(pending_balance), 0) AS sum_pending_rwf,
  COALESCE(SUM(approved_balance), 0) AS sum_approved_rwf,
  COALESCE(SUM(available_balance), 0) AS sum_available_rwf,
  COALESCE(SUM(reserved_payout_balance), 0) AS sum_reserved_rwf,
  COALESCE(SUM(total_paid_earnings), 0) AS sum_total_paid_rwf,
  COALESCE(SUM(promotional_balance), 0) AS sum_promotional_rwf
FROM wallets;

-- Confirm wallet_transactions.transaction_type widened from ENUM to VARCHAR(64) and canonical columns added
SELECT
  COLUMN_NAME,
  COLUMN_TYPE,
  IS_NULLABLE,
  COLUMN_DEFAULT
FROM INFORMATION_SCHEMA.COLUMNS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'wallet_transactions'
  AND COLUMN_NAME IN (
    'transaction_reference',
    'transaction_type',
    'transaction_category',
    'direction',
    'status',
    'funding_source_type',
    'funding_classification',
    'is_withdrawable',
    'actor_id',
    'reason',
    'external_reference',
    'reversed_transaction_id',
    'metadata_json'
  )
ORDER BY ORDINAL_POSITION;

SELECT COUNT(*) AS total_wallet_transactions FROM wallet_transactions;

-- 6. Migration 008 Verification — Withdrawal settlement proof columns, unique external_reference & ON DELETE RESTRICT audit events
SELECT
  COLUMN_NAME,
  COLUMN_TYPE,
  IS_NULLABLE,
  COLUMN_DEFAULT
FROM INFORMATION_SCHEMA.COLUMNS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'wallet_withdrawal_requests'
  AND COLUMN_NAME IN (
    'payout_channel',
    'external_reference',
    'evidence_reference',
    'evidence_notes',
    'approved_by',
    'approved_at',
    'processed_by',
    'processed_at',
    'verified_by',
    'verified_at',
    'verification_notes',
    'reconciled_by',
    'reconciled_at',
    'reconciliation_notes',
    'rejected_by',
    'rejected_at',
    'failed_by',
    'failed_at'
  )
ORDER BY ORDINAL_POSITION;

SELECT
  INDEX_NAME,
  NON_UNIQUE,
  COLUMN_NAME
FROM INFORMATION_SCHEMA.STATISTICS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'wallet_withdrawal_requests'
  AND INDEX_NAME IN ('uq_wwr_external_ref', 'idx_wwr_status_updated')
ORDER BY INDEX_NAME, SEQ_IN_INDEX;

-- Confirm wallet_withdrawal_events FKs enforce ON DELETE RESTRICT (immutable audit trail)
SELECT
  rc.CONSTRAINT_NAME,
  kcu.TABLE_NAME,
  kcu.COLUMN_NAME,
  kcu.REFERENCED_TABLE_NAME,
  kcu.REFERENCED_COLUMN_NAME,
  rc.DELETE_RULE,
  rc.UPDATE_RULE
FROM INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS rc
JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
  ON rc.CONSTRAINT_SCHEMA = kcu.CONSTRAINT_SCHEMA
 AND rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
 AND rc.TABLE_NAME = kcu.TABLE_NAME
WHERE rc.CONSTRAINT_SCHEMA = DATABASE()
  AND rc.TABLE_NAME = 'wallet_withdrawal_events'
ORDER BY rc.CONSTRAINT_NAME;

-- 7. Permissions & Dual-Control Governance Settings (Migrations 007 & 008)
SELECT id, code, module
FROM permissions
WHERE id IN ('perm_wallet_manage', 'perm_wallet_approve', 'perm_wallet_settle_verify')
ORDER BY id;

SELECT rp.role_id, rp.permission_id
FROM role_permissions rp
WHERE rp.permission_id IN ('perm_wallet_manage', 'perm_wallet_approve', 'perm_wallet_settle_verify')
ORDER BY rp.role_id, rp.permission_id;

SELECT setting_key, setting_value, value_type
FROM system_settings
WHERE setting_key IN (
  'WALLET_DUAL_APPROVAL_THRESHOLD_RWF',
  'WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL',
  'WALLET_WITHDRAWAL_REQUIRES_DUAL_CONTROL'
)
ORDER BY setting_key;

-- 8. Migration 009 Verification — fraud_flags.status ENUM compatibility (CLEARED + CONFIRMED_ABUSE + legacy values)
SELECT
  COLUMN_NAME,
  COLUMN_TYPE,
  IS_NULLABLE,
  COLUMN_DEFAULT
FROM INFORMATION_SCHEMA.COLUMNS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'fraud_flags'
  AND COLUMN_NAME = 'status';

SELECT
  COALESCE(status, '<NULL>') AS fraud_status,
  COUNT(*) AS row_count
FROM fraud_flags
GROUP BY status;

-- 9. Single-Row Readiness Gate Summary
SELECT
  (SELECT COUNT(*) FROM schema_migrations WHERE version IN (
    '2026.03.01_v1',
    '2026.03.15_v2_phase1_external_clients',
    '2026.03.22_v3_phase2_client_tasks',
    '2026.04.01_v4_phase3_referral_programme',
    '2026.04.10_v5_phase3_referral_completion',
    '2026.04.20_v6_google_oauth',
    '2026.05.01_v7_wallet_financial_control',
    '2026.05.10_v8_wallet_withdrawal_settlement',
    '2026.05.20_v9_fraud_status_compatibility'
  )) AS applied_versions_count_expected_9,
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (
    'wallet_freeze_history',
    'wallet_adjustment_requests',
    'wallet_withdrawal_requests',
    'wallet_withdrawal_events',
    'wallet_statements'
  )) AS new_wallet_tables_count_expected_5,
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME IN ('google_sub', 'auth_provider')) AS users_oauth_cols_expected_2,
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fraud_flags' AND COLUMN_NAME = 'status' AND COLUMN_TYPE LIKE '%CLEARED%' AND COLUMN_TYPE LIKE '%CONFIRMED_ABUSE%') AS fraud_enum_compat_expected_1,
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'wallet_withdrawal_events' AND DELETE_RULE = 'RESTRICT') AS immutable_withdrawal_event_fks_expected_2;
