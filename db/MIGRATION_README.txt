AURUM Platform — Controlled Database Migration Guide (V1–V27)
Target Engine: MariaDB 11.4.13-cll-lve / InnoDB (utf8mb4_unicode_ci)

1. Included Migration Chain (Ordered V1 -> V27)
   - V1  (2026.03.01_v1):                                                      db/mysql_migration.sql
   - V2  (2026.03.15_v2_phase1_external_clients):                              db/migrations/002_phase1_external_clients_funding.sql
   - V3  (2026.03.22_v3_phase2_client_tasks):                                  db/migrations/003_phase2_client_tasks_approval.sql
   - V4  (2026.04.01_v4_phase3_referral_programme):                            db/migrations/004_phase3_referral_programme.sql
   - V5  (2026.04.10_v5_phase3_referral_completion):                           db/migrations/005_phase3_referral_completion.sql
   - V6  (2026.04.20_v6_google_oauth):                                         db/migrations/006_phase3_google_oauth.sql
   - V7  (2026.05.01_v7_wallet_financial_control):                             db/migrations/007_wallet_financial_control.sql
   - V8  (2026.05.10_v8_wallet_withdrawal_settlement):                         db/migrations/008_wallet_withdrawal_settlement_control.sql
   - V9  (2026.05.20_v9_fraud_status_compatibility):                           db/migrations/009_fraud_status_compatibility.sql
   - V10 (2026.06.01_v10_purchase_referral_commissions):                       db/migrations/010_purchase_referral_commissions.sql
   - V11 (2026.06.15_v11_company_funding_workflow):                            db/migrations/011_company_funding_workflow.sql
   - V12 (2026.06.20_v12_drc_localization_demo_marketplace):                   db/migrations/012_drc_localization_demo_marketplace.sql
   - V13 (2026.06.25_v13_launch_demo_directory_ledger):                        db/migrations/013_drc_launch_demo_directory_ledger.sql
   - V14 (2026.07.05_v14_security_rbac_directory_reconciliation):              db/migrations/014_v122_security_rbac_directory_reconciliation.sql
   - V15 (2026.07.15_v15_wallet_membership_checkout):                          db/migrations/015_wallet_membership_checkout.sql
   - V16 (2026.07.25_v16_database_driven_rbac_and_audit):                      db/migrations/016_database_driven_rbac_and_audit.sql
   - V17 (2026.11.19_v17_user_language_and_bilingual_content):                 db/migrations/017_user_language_and_bilingual_content.sql
   - V18 (2026.11.20_v18_departments_and_departmental_rbac):                   db/migrations/018_departments_and_departmental_rbac.sql
   - V19 (2026.11.21_v19_department_history_and_campaign_bilingual):           db/migrations/019_department_history_and_campaign_bilingual.sql
   - V20 (2026.11.22_v20_user_management_password_reset_rbac_delegation):      db/migrations/020_user_management_password_reset_rbac_delegation.sql
   - V21 (2026.11.23_v21_usd_only_and_remove_demo):                             db/migrations/021_usd_only_and_remove_demo.sql
   - V22 (2026.11.24_v22_usd_referral_accounting_and_hardening):               db/migrations/022_usd_referral_accounting_and_hardening.sql
   - V23 (2026.11.24_v23_member_deposits_and_wallet_reconciliation):           db/migrations/023_member_deposits_and_wallet_reconciliation.sql
   - V24 (2026.11.24_v24_clean_usd_referral_schema):                            db/migrations/024_clean_usd_referral_schema.sql
   - V25 (2026.11.25_v25_wallet_hardening_idempotency_and_reversal_proof):      db/migrations/025_wallet_hardening_idempotency_and_reversal_proof.sql
   - V26 (2026.11.29_v26_wallet_credit_approval_mode):                         db/migrations/026_wallet_credit_approval_mode.sql
   - V27 (2026.12.08_v27_remove_wallet_credit_approval_mode):                  db/migrations/027_remove_wallet_credit_approval_mode.sql

2. Integrity Verification
   Run inside the extracted application/DB directory:
     sha256sum -c db/MIGRATION_CHECKSUMS.sha256

3. Controlled Execution Commands (Staging / Production Maintenance Window)
   Always inspect state before applying:
     node migrate.js --status
     node migrate.js --dry-run

   Only after staging validation and a verified database backup:
     mysqldump --single-transaction --routines --triggers -u <user> -p <db> > pre_migrate_backup.sql
     node migrate.js --apply
     node migrate.js --status

   If a prior migration interrupted mid-execution and left an IN_PROGRESS / FAILED row in `schema_migration_runs`:
     - Both `node migrate.js --apply` and production server startup halt immediately (`[AURUM-MIGRATION-HALT]`).
     - Recommended recovery: restore the pre-migration `mysqldump` snapshot cleanly, resolve the SQL blocker, and re-run `node migrate.js --apply`.
     - Idempotent continuation (only after DBA verification of partial DDL): run `node migrate.js --apply --resume-partial`.

4. Compatibility & Safety Notes
   - Never rewrite or modify previously applied V1-V21 SQL files.
   - Migrations 012 through 022 are strictly additive (ADD COLUMN IF NOT EXISTS, CREATE TABLE IF NOT EXISTS,
     ADD INDEX IF NOT EXISTS, INSERT IGNORE) and preserve all existing balances, legacy RWF ledgers, and prior records.
   - Migration 014 seeds historical ROLE_DEMO_ADMIN (perm_demo_sandbox), strips elevated roles from is_demo = 1 users,
     adds password rotation tracking (must_rotate_password, password_rotated_at), adds business directory
     verification evidence fields, and reclassifies verified public institutions (VERIFIED_PUBLIC_INSTITUTION).
   - Migration 015 adds currency-safe price_cdf pricing and WALLET-funded membership checkout ledger linkage.
   - Migration 016 introduces database-driven RBAC (roles/permissions extensions, user_permissions ALLOW/DENY
     overrides, and admin_audit_logs) with least-privilege default mappings.
   - Migrations 017-019 add persistent user preferred_language (fr/en/ln), bilingual FR/EN task & campaign
     content columns, 7 canonical departments, and department_assignment_history audit tracking.
   - Migration 020 adds account_type, last_login_at, created_by, password_reset_tokens (SHA-256 hashed),
     and granular account creation & scoped role-delegation permissions.
   - Migration 021 enforces USD (integer cents) as the sole operational currency across all active wallets,
     tasks, company funds, client accounts, withdrawals, provisions `ref_camp_usd_default`, disables legacy demo flags,
     and preserves historical CDF/RWF audit records and `ref_camp_default` read-only without deletion or conversion.
   - Migration 022 introduces explicit currency-safe USD referral accounting columns (`currency`,
     `bonus_amount_usd_cents`, `min_qualifying_task_reward_usd_cents` on `referral_campaigns`; `currency` and
     `bonus_amount_usd_cents` on `referrals`), leaves historical `ref_camp_default` (`2000`/`1000` RWF) and
     RWF/CDF referral rows strictly unchanged without FX conversion, migrates `ref_camp_usd_default` onto
     `bonus_amount_usd_cents = 200` / `min_qualifying_task_reward_usd_cents = 100` (zeroing legacy RWF columns),
     and re-applies idempotent demo role/account deactivation.
   - Migration 023 adds `wallet_deposit_requests`, immutable `wallet_deposit_events` (`ON DELETE RESTRICT` on all foreign keys),
     and post-settlement payout reversal tracking (`reversed_payout_tx_id`, `reversal_reason`, `reversed_by`, `reversed_at`,
     `reversal_external_reference`) on `wallet_withdrawal_requests`.
   - Migration 024 removes obsolete RWF referral columns (`currency_review_status`, `currency_review_notes`,
     `bonus_amount_rwf`, `min_qualifying_task_reward_rwf`) while preserving `bonus_amount_usd_cents` and `min_qualifying_task_reward_usd_cents`.
     CRITICAL: Migration 024 MUST be executed ONLY via `node migrate.js --apply` (`MysqlDatabase.runSchemaMigration`).
     Direct manual SQL execution is PROHIBITED. The inline SQL preflight guard inside `024_clean_usd_referral_schema.sql`
     is ONLY a secondary marker (`V24_ARCHIVE_COMPLETE` with `currency='CERTIFIED'` / `currency_review_status='VERIFIED'`),
     certification-metadata JSON shape/row-count guard (`version=2`, 64-hex `recordsDigest`, matching counts),
     incomplete-marker absence check, and source-row ID coverage check; SQL alone CANNOT independently verify the
     row-level SHA-256 digest and could be bypassed if individual `DROP COLUMN` statements were run manually.
     Before any V24 DDL executes (including `--resume-partial` retries), `recoverAndCertifyV24Archive()` verifies
     surviving columns against `referral_legacy_history_archive` using exact 64-bit integer strings (`CAST(... AS CHAR)`),
     halts on any conflict without overwriting preserved records, recovers missing rows idempotently only if required
     legacy columns remain intact, certifies a canonical SHA-256 record digest bound to the active migration connection,
     and refuses destructive DDL (requiring pre-V24 backup restoration) whenever columns were dropped or certification fails.
   - Migration 025 adds the central `financial_idempotency_keys` binding registry, canonical `idempotency_payload_hash`
     columns across all financial ledger/request tables, and completed-payout reversal evidence & dual-control proof columns.
   - Migration 026 (historical) seeded `WALLET_CREDIT_APPROVAL_MODE = 'DUAL'` via `INSERT IGNORE` (preserved unchanged
     in migration history and checksums).
   - Migration 027 removes ONLY the obsolete `WALLET_CREDIT_APPROVAL_MODE` row from `system_settings` while preserving
     all `audit_logs`, `admin_audit_logs`, `wallet_adjustment_requests` (including legacy pending requests),
     `wallet_transactions`, `wallets`, `WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL`, and
     `WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS`. Permanent runtime policy enforces queueing and Super Admin-only
     (`ROLE_SUPER_ADMIN`) approval/rejection for every `MANUAL_CREDIT` regardless of amount.
   - Requires MariaDB 11.4+ ONLY (`ADD COLUMN IF NOT EXISTS`, `DROP COLUMN IF EXISTS`, and `CREATE INDEX IF NOT EXISTS` use MariaDB dialect).

5. Migration 021 & 022 Safety & Rollback Strategy
   - Historical Data Guarantee: Migrations 021 and 022 MUST NOT delete, convert, overwrite, or re-interpret
     historical CDF or RWF balances, transactions, deposits, `ref_camp_default`, or payout records. All FX conversion
     remains strictly forbidden without a separate written policy.
   - Pre-Migration Backup (Mandatory before `node migrate.js --apply`):
       mysqldump --single-transaction --routines --triggers -u <user> -p <db> > pre_v22_backup.sql
   - Non-Destructive Rollback Procedure (if emergency rollback is required without data loss):
     Option A — Full Pre-Migration Snapshot Restore (during maintenance window before new live writes):
       mysql -u <user> -p <db> < pre_v22_backup.sql
     Option B — In-Place Non-Destructive Version Revert (preserves additive columns and any new USD rows):
       1. Stop application processes to prevent mixed-mode writes.
       2. Restore previous release code (`releases/v1.3.3/` or pre-release tarball) while keeping `.env` intact.
       3. Remove V22 tracking entry only if rolling back to a V21 codebase (`DROP COLUMN` is NOT required because V22 columns are nullable/defaulted):
          - DELETE FROM schema_migrations WHERE version = '2026.11.24_v22_usd_referral_accounting_and_hardening';
       4. Run `node migrate.js --status` and verify referral, marketing reserve, and wallet invariants before reopening traffic.

6. Migration 027 Safety & Rollback Implications
   - Forward Behavior: `027_remove_wallet_credit_approval_mode.sql` performs ONLY `DELETE FROM system_settings WHERE setting_key = 'WALLET_CREDIT_APPROVAL_MODE'` and records `2026.12.08_v27_remove_wallet_credit_approval_mode` in `schema_migrations`.
   - Zero Data Loss: Preserves all `audit_logs`, `admin_audit_logs`, `wallet_adjustment_requests` (including historical pending requests), `wallet_transactions`, `wallets`, `WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL`, and `WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS`.
   - Rollback Implications: Rolling back application code without dropping any tables/columns only requires removing the V27 tracking entry (`DELETE FROM schema_migrations WHERE version = '2026.12.08_v27_remove_wallet_credit_approval_mode';`) and, if reverting to pre-V27 code, optionally re-seeding `INSERT IGNORE INTO system_settings (setting_key, setting_value, value_type, category, description) VALUES ('WALLET_CREDIT_APPROVAL_MODE', 'DUAL', 'STRING', 'FINANCE', 'Rollback default');`. Running current V27+ code ignores any stale setting row and always enforces permanent queueing + active Super Admin-only approval/rejection for every `MANUAL_CREDIT`.
