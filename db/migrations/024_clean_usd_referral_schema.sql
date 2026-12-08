-- AURUM v1.3.6 clean USD-only referral schema.
-- Migration 022 establishes the USD platform policy and performs only its
-- explicitly verified cents migration. This migration retires obsolete
-- mixed-currency review metadata and legacy RWF amount columns.
-- It intentionally does not rewrite currency labels or monetary values.
--
-- SAFETY NOTICE — CONTROLLED EXECUTION REQUIRED:
--   Direct manual execution of this SQL file is PROHIBITED. Always execute via
--   `node migrate.js --apply` (MysqlDatabase.runSchemaMigration), which runs full
--   record-level conflict detection, exact 64-bit BIGINT preservation, idempotent
--   archival, and cryptographic SHA-256 digest certification in
--   `recoverAndCertifyV24Archive()` bound to the migration connection before any
--   destructive DROP COLUMN executes.
--
-- SECONDARY SQL GUARD LIMITATIONS (HONESTY NOTICE):
--   The inline SQL preflight guard below is ONLY a secondary marker,
--   certification-metadata shape/count, and source-row coverage guard. It verifies
--   that `referral_legacy_history_archive` exists, contains a `V24_ARCHIVE_COMPLETE`
--   marker (`currency='CERTIFIED'`, `currency_review_status='VERIFIED'`, valid JSON
--   `version=2` metadata with a 64-hex `recordsDigest` and matching campaign/referral
--   row counts), lacks `V24_ARCHIVE_INCOMPLETE`, and covers every source row ID in
--   `referral_campaigns` and `referrals`. SQL alone CANNOT independently recompute
--   or cryptographically verify the row-level SHA-256 `recordsDigest`, and manual
--   execution of statements 2-8 individually or with `mysql --force` would bypass
--   statement 1. Therefore this SQL guard does NOT provide cryptographic verification
--   and does NOT authorize direct manual SQL execution.

SELECT (
  SELECT 'AURUM_V24_PREFLIGHT_OK'
  FROM DUAL
  WHERE EXISTS (
    SELECT 1
    FROM referral_legacy_history_archive m
    WHERE m.source_table = '__ARCHIVE_STATE__'
      AND m.source_id = 'V24_ARCHIVE_COMPLETE'
      AND m.currency = 'CERTIFIED'
      AND m.currency_review_status = 'VERIFIED'
      AND m.currency_review_notes IS NOT NULL
      AND JSON_VALID(m.currency_review_notes) = 1
      AND CAST(JSON_VALUE(m.currency_review_notes, '$.version') AS UNSIGNED) = 2
      AND JSON_VALUE(m.currency_review_notes, '$.recordsDigest') REGEXP '^[0-9a-fA-F]{64}$'
      AND m.bonus_amount_rwf = (
        SELECT COUNT(*)
        FROM referral_legacy_history_archive ac
        WHERE ac.source_table = 'referral_campaigns'
      )
      AND m.min_qualifying_task_reward_rwf = (
        SELECT COUNT(*)
        FROM referral_legacy_history_archive ar
        WHERE ar.source_table = 'referrals'
      )
      AND CAST(JSON_VALUE(m.currency_review_notes, '$.campaignsCount') AS UNSIGNED) = m.bonus_amount_rwf
      AND CAST(JSON_VALUE(m.currency_review_notes, '$.referralsCount') AS UNSIGNED) = m.min_qualifying_task_reward_rwf
  )
  AND NOT EXISTS (
    SELECT 1
    FROM referral_legacy_history_archive inc
    WHERE inc.source_table = '__ARCHIVE_STATE__'
      AND inc.source_id = 'V24_ARCHIVE_INCOMPLETE'
  )
  AND NOT EXISTS (
    SELECT 1
    FROM referral_campaigns rc
    WHERE NOT EXISTS (
      SELECT 1
      FROM referral_legacy_history_archive a
      WHERE a.source_table = 'referral_campaigns'
        AND a.source_id = CAST(rc.id AS CHAR)
    )
  )
  AND NOT EXISTS (
    SELECT 1
    FROM referrals r
    WHERE NOT EXISTS (
      SELECT 1
      FROM referral_legacy_history_archive a
      WHERE a.source_table = 'referrals'
        AND a.source_id = CAST(r.id AS CHAR)
    )
  )
  UNION ALL
  SELECT 'AURUM_V24_PREFLIGHT_BLOCKED_RUN_NODE_MIGRATE_APPLY_1'
  FROM DUAL
  WHERE NOT EXISTS (
    SELECT 1
    FROM referral_legacy_history_archive m
    WHERE m.source_table = '__ARCHIVE_STATE__'
      AND m.source_id = 'V24_ARCHIVE_COMPLETE'
      AND m.currency = 'CERTIFIED'
      AND m.currency_review_status = 'VERIFIED'
      AND m.currency_review_notes IS NOT NULL
      AND JSON_VALID(m.currency_review_notes) = 1
      AND CAST(JSON_VALUE(m.currency_review_notes, '$.version') AS UNSIGNED) = 2
      AND JSON_VALUE(m.currency_review_notes, '$.recordsDigest') REGEXP '^[0-9a-fA-F]{64}$'
      AND m.bonus_amount_rwf = (
        SELECT COUNT(*)
        FROM referral_legacy_history_archive ac
        WHERE ac.source_table = 'referral_campaigns'
      )
      AND m.min_qualifying_task_reward_rwf = (
        SELECT COUNT(*)
        FROM referral_legacy_history_archive ar
        WHERE ar.source_table = 'referrals'
      )
      AND CAST(JSON_VALUE(m.currency_review_notes, '$.campaignsCount') AS UNSIGNED) = m.bonus_amount_rwf
      AND CAST(JSON_VALUE(m.currency_review_notes, '$.referralsCount') AS UNSIGNED) = m.min_qualifying_task_reward_rwf
  )
  OR EXISTS (
    SELECT 1
    FROM referral_legacy_history_archive inc
    WHERE inc.source_table = '__ARCHIVE_STATE__'
      AND inc.source_id = 'V24_ARCHIVE_INCOMPLETE'
  )
  OR EXISTS (
    SELECT 1
    FROM referral_campaigns rc
    WHERE NOT EXISTS (
      SELECT 1
      FROM referral_legacy_history_archive a
      WHERE a.source_table = 'referral_campaigns'
        AND a.source_id = CAST(rc.id AS CHAR)
    )
  )
  OR EXISTS (
    SELECT 1
    FROM referrals r
    WHERE NOT EXISTS (
      SELECT 1
      FROM referral_legacy_history_archive a
      WHERE a.source_table = 'referrals'
        AND a.source_id = CAST(r.id AS CHAR)
    )
  )
  UNION ALL
  SELECT 'AURUM_V24_PREFLIGHT_BLOCKED_RUN_NODE_MIGRATE_APPLY_2'
  FROM DUAL
  WHERE NOT EXISTS (
    SELECT 1
    FROM referral_legacy_history_archive m
    WHERE m.source_table = '__ARCHIVE_STATE__'
      AND m.source_id = 'V24_ARCHIVE_COMPLETE'
      AND m.currency = 'CERTIFIED'
      AND m.currency_review_status = 'VERIFIED'
      AND m.currency_review_notes IS NOT NULL
      AND JSON_VALID(m.currency_review_notes) = 1
      AND CAST(JSON_VALUE(m.currency_review_notes, '$.version') AS UNSIGNED) = 2
      AND JSON_VALUE(m.currency_review_notes, '$.recordsDigest') REGEXP '^[0-9a-fA-F]{64}$'
      AND m.bonus_amount_rwf = (
        SELECT COUNT(*)
        FROM referral_legacy_history_archive ac
        WHERE ac.source_table = 'referral_campaigns'
      )
      AND m.min_qualifying_task_reward_rwf = (
        SELECT COUNT(*)
        FROM referral_legacy_history_archive ar
        WHERE ar.source_table = 'referrals'
      )
      AND CAST(JSON_VALUE(m.currency_review_notes, '$.campaignsCount') AS UNSIGNED) = m.bonus_amount_rwf
      AND CAST(JSON_VALUE(m.currency_review_notes, '$.referralsCount') AS UNSIGNED) = m.min_qualifying_task_reward_rwf
  )
  OR EXISTS (
    SELECT 1
    FROM referral_legacy_history_archive inc
    WHERE inc.source_table = '__ARCHIVE_STATE__'
      AND inc.source_id = 'V24_ARCHIVE_INCOMPLETE'
  )
  OR EXISTS (
    SELECT 1
    FROM referral_campaigns rc
    WHERE NOT EXISTS (
      SELECT 1
      FROM referral_legacy_history_archive a
      WHERE a.source_table = 'referral_campaigns'
        AND a.source_id = CAST(rc.id AS CHAR)
    )
  )
  OR EXISTS (
    SELECT 1
    FROM referrals r
    WHERE NOT EXISTS (
      SELECT 1
      FROM referral_legacy_history_archive a
      WHERE a.source_table = 'referrals'
        AND a.source_id = CAST(r.id AS CHAR)
    )
  )
) AS v24_archive_preflight_guard;

ALTER TABLE referral_campaigns
  DROP COLUMN IF EXISTS currency_review_status;

ALTER TABLE referral_campaigns
  DROP COLUMN IF EXISTS currency_review_notes;

ALTER TABLE referral_campaigns
  DROP COLUMN IF EXISTS bonus_amount_rwf;

ALTER TABLE referral_campaigns
  DROP COLUMN IF EXISTS min_qualifying_task_reward_rwf;

ALTER TABLE referrals
  DROP COLUMN IF EXISTS currency_review_status;

ALTER TABLE referrals
  DROP COLUMN IF EXISTS currency_review_notes;

ALTER TABLE referrals
  DROP COLUMN IF EXISTS bonus_amount_rwf;
