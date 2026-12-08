# AURUM Platform — cPanel CloudLinux Node.js 20.20.2 Deployment & Controlled Migration Guide (Through Migration 025)

## 1. Release Packages & Contents

### A. Main Production Application Bundle (`aurum-cpanel-release-v<VERSION>.zip`)

Every file listed below is included inside `aurum-cpanel-release-v<VERSION>.zip` (zero `src/`, `server.ts`, tests, devDependencies, `.env`, `backups/`, `releases/`, SQLite `.db` files, or `node_modules/`):

| Path in ZIP | Purpose |
| --- | --- |
| `app.js` | CommonJS Phusion Passenger / CloudLinux HTTP entry point (`Node.js 20.20.2+`). Registers local `node_modules` and CloudLinux `nodevenv` paths, defaults `NODE_ENV=production`, and loads `dist-server/server.cjs`. |
| `migrate.js` | Dedicated controlled database migration CLI (`--status`, `--dry-run`, `--apply`, `--resume-partial`). Executes schema verification and migrations independently from web server startup. |
| `dist/` | Prebuilt Vite + React 19 production frontend bundle (`dist/index.html`, `dist/assets/*.js`, `dist/assets/*.css`, images). |
| `dist-server/server.cjs` | Bundled Express API + controlled migration CLI server compiled for Node 20 CommonJS (`MySQL/MariaDB` in production; zero static `vite`, `tsx`, `node:sqlite`, or native `argon2` C++ dependencies). |
| `db/mysql_migration.sql` | Stage 1 — Baseline InnoDB core schema DDL (`2026.03.01_v1`). |
| `db/migrations/002_phase1_external_clients_funding.sql` | Stage 2 — Phase 1 additive migration (`2026.03.15_v2_phase1_external_clients`). |
| `db/migrations/003_phase2_client_tasks_approval.sql` | Stage 3 — Phase 2 additive migration (`2026.03.22_v3_phase2_client_tasks`) targeting MariaDB 11.4.13+ / InnoDB. |
| `db/migrations/004_phase3_referral_programme.sql` | Stage 4 — Phase 3 additive migration (`2026.04.01_v4_phase3_referral_programme`). |
| `db/migrations/005_phase3_referral_completion.sql` | Stage 5 — Phase 3 completion additive migration (`2026.04.10_v5_phase3_referral_completion`). |
| `db/migrations/006_phase3_google_oauth.sql` | Stage 6 — Google OAuth 2.0 / OpenID Connect additive migration (`2026.04.20_v6_google_oauth`). |
| `db/migrations/007_wallet_financial_control.sql` | Stage 7 — Wallet & Financial Control additive migration (`2026.05.01_v7_wallet_financial_control`). |
| `db/migrations/008_wallet_withdrawal_settlement_control.sql` | Stage 8 — Withdrawal Settlement & Separation-of-Duties additive migration (`2026.05.10_v8_wallet_withdrawal_settlement`). |
| `db/migrations/009_fraud_status_compatibility.sql` | Stage 9 — Fraud Flag Status ENUM Compatibility additive migration (`2026.05.20_v9_fraud_status_compatibility`). |
| `db/migrations/010_purchase_referral_commissions.sql` | Stage 10 — 10% Immediate Purchase-Based Referral Commissions & `REVERSAL_PENDING` Ledger (`2026.06.01_v10_purchase_referral_commissions`). |
| `db/migrations/011_company_funding_workflow.sql` | Stage 11 — Company Funding Allocation & Authorization Workflow (`2026.06.15_v11_company_funding_workflow`). |
| `db/migrations/012_drc_localization_demo_marketplace.sql` | Stage 12 — DRC Kinshasa Localization & Isolated Demo Marketplace (`2026.06.20_v12_drc_localization_demo_marketplace`). |
| `db/migrations/013_drc_launch_demo_directory_ledger.sql` | Stage 13 — DRC Launch Demo Marketplace, Kinshasa Directory & Isolated Demo Ledger (`2026.06.25_v13_launch_demo_directory_ledger`). |
| `db/migrations/014_v122_security_rbac_directory_reconciliation.sql` | Stage 14 — Security Hardening, `ROLE_DEMO_ADMIN`, Password Rotation & Directory Evidence (`2026.07.05_v14_security_rbac_directory_reconciliation`). |
| `db/migrations/015_wallet_membership_checkout.sql` | Stage 15 — Currency-Safe `price_cdf` & Wallet-Funded Membership Checkout (`2026.07.15_v15_wallet_membership_checkout`). |
| `db/migrations/016_database_driven_rbac_and_audit.sql` | Stage 16 — Database-Driven RBAC, `user_permissions` Overrides & `admin_audit_logs` (`2026.07.25_v16_database_driven_rbac_and_audit`). |
| `db/migrations/017_user_language_and_bilingual_content.sql` | Stage 17 — Persistent `preferred_language` (`fr`/`en`/`ln`) & Bilingual Task/Plan/Notification Columns (`2026.11.19_v17_user_language_and_bilingual_content`). |
| `db/migrations/018_departments_and_departmental_rbac.sql` | Stage 18 — Organizational Departments (`departments`) & Departmental RBAC (`2026.11.20_v18_departments_and_departmental_rbac`). |
| `db/migrations/019_department_history_and_campaign_bilingual.sql` | Stage 19 — `department_assignment_history` Audit Trail & Bilingual Referral Campaigns (`2026.11.21_v19_department_history_and_campaign_bilingual`). |
| `db/migrations/020_user_management_password_reset_rbac_delegation.sql` | Stage 20 — User Management, Password Reset & Scoped Delegation (`2026.11.22_v20_user_management_password_reset_rbac_delegation`). |
| `db/migrations/021_usd_only_and_remove_demo.sql` | Stage 21 — USD-Only Operational Enforcement & Demo Removal (`2026.11.23_v21_usd_only_and_remove_demo`). |
| `db/migrations/022_usd_referral_accounting_and_hardening.sql` | Stage 22 — Currency-Safe USD Referral Accounting & Hardening (`2026.11.24_v22_usd_referral_accounting_and_hardening`). |
| `db/migrations/023_member_deposits_and_wallet_reconciliation.sql` | Stage 23 — Member Manual USD Deposits (`wallet_deposit_events` `ON DELETE RESTRICT`) & Payout Reversal Tracking (`2026.11.24_v23_member_deposits_and_wallet_reconciliation`). |
| `db/migrations/024_clean_usd_referral_schema.sql` | Stage 24 — Clean USD Referral Schema & Legacy RWF Column Retirement (`2026.11.24_v24_clean_usd_referral_schema`). |
| `db/migrations/025_wallet_hardening_idempotency_and_reversal_proof.sql` | Stage 25 — Central `financial_idempotency_keys`, Payload Hashes, `VARCHAR(48)` Withdrawal Status/Events & Reversal Evidence Proof (`2026.11.25_v25_wallet_hardening_idempotency_and_reversal_proof`). |
| `db/MIGRATION_CHECKSUMS.sha256` | Authoritative SHA-256 checksum manifest for `001`–`025` (`V1–V25`). |
| `db/MIGRATION_README.txt` | Controlled migration guide & SQL checksum verification notes. |
| `db/verify_migrations_006_009_phpmyadmin.sql` | Read-only SQL verification helper for phpMyAdmin / MariaDB CLI. |
| `package.json` | CommonJS (`"type": "commonjs"`), Node `>=20.19.0`, production `start` (`NODE_ENV=production node app.js`), controlled migration scripts (`migrate:status`, `migrate:dry-run`, `migrate:up`), and production-only runtime `dependencies`. |
| `package-lock.json` | Synchronized npm lockfile (`lockfileVersion: 3`) matching `package.json` (`npm ci --omit=dev` compatible with Node.js `20.20.2`). |
| `release-metadata.json`, `RELEASE_MANIFEST.md`, `CHANGELOG.md` | Authoritative semantic version metadata, release manifest, and changelog. |
| `.env.example` | Reference template for required environment variables including `AUTO_MIGRATE_ON_STARTUP="false"` and `AURUM_ENV="production"` (never overwrite an existing production `.env`). |
| `DEPLOYMENT_CPANEL.md` | This deployment, controlled migration, Mode A/Mode B MariaDB 11.4.13 verification, partial-DDL recovery, and rollback guide. |

### B. Standalone SQL Migration Package (`aurum-db-migrations-v<VERSION>.zip`)

A separate SQL-only archive is also packaged for DBA review and phpMyAdmin / staging execution containing:
- `db/mysql_migration.sql`
- `db/migrations/002_*.sql` through `025_*.sql`
- `db/verify_migrations_006_009_phpmyadmin.sql`
- `db/MIGRATION_CHECKSUMS.sha256` (authoritative SHA-256 manifest for `001`–`025`)
- `db/MIGRATION_README.txt`
- `RELEASE_MANIFEST.md` & `release-metadata.json`

Production runtime dependencies installed by `npm ci --omit=dev` (pure JS / WASM, zero C++ compilation):
- `cookie-parser` (`^1.4.7`)
- `dotenv` (`^17.2.3`)
- `express` (`^4.21.2`)
- `hash-wasm` (`^4.13.0`)
- `mysql2` (`^3.24.6`)

---

## 2. cPanel Setup Node.js App Startup Configuration

Configure the application in cPanel **Setup Node.js App** (CloudLinux Phusion Passenger) with these exact settings:

- **Node.js version:** `20.20.2`
- **npm version:** `10.8.2`
- **Application mode:** `Production`
- **Application root:** `paid-newsplus-aurum` (resolving to `/home/<cpanel_user>/paid-newsplus-aurum`)
- **Application URL:** `https://paid.newsplus.ink`
- **Application startup file:** `app.js`
- **Environment variables:** Provided via `.env` in `/home/<cpanel_user>/paid-newsplus-aurum/.env` (and/or cPanel environment variables)

How Passenger boots AURUM safely:
1. CloudLinux Phusion Passenger loads `app.js` using CommonJS (`"type": "commonjs"` in `package.json`).
2. `app.js` ensures `NODE_ENV=production` (if unset), prepends existing `<app_root>/node_modules` and CloudLinux `/home/<cpanel_user>/nodevenv/<app_root>/20/lib/node_modules` directories to `NODE_PATH` (`Module._initPaths()`), and executes `require('./dist-server/server.cjs')`.
3. `dist-server/server.cjs` loads `.env`, enforces fail-closed MySQL/MariaDB startup (`DATABASE_DRIVER=mysql` never falls back to SQLite in production), and executes **read-only schema verification (`verifyMigrationState()`)** by default (`AUTO_MIGRATE_ON_STARTUP` defaults to `false`).
4. **Unexpected migrations NEVER run automatically on production HTTP startup.** If migrations `001–025` are pending or a checksum mismatch exists, production startup refuses to boot and logs the exact pending versions until an operator runs `node migrate.js --apply`.
5. Production security middleware in `dist-server/server.cjs` blocks HTTP access (`404 Not Found`) to `/.env`, `/app.js`, `/migrate.js`, `/package.json`, `/package-lock.json`, `/DEPLOYMENT_CPANEL.md`, `/db/*`, `/dist-server/*`, `/node_modules/*`, and `*.zip` / `*.sql`.

---

## 2B. Fresh Installation & Replacing Existing Apart Hotel Deployment (`paid.newsplus.ink`)

Use this procedure to deploy `aurum-cpanel-release-v<VERSION>.zip` onto a fresh MariaDB 11.4.13 database in `/home/<cpanel_user>/paid-newsplus-aurum` without root access:

1. **Back up the existing Apart Hotel directory and database first** (if replacing an older installation on `paid.newsplus.ink`).
2. **Create a fresh MariaDB 11.4.13 database and user** in cPanel **MySQL Databases** (for example `<cpanel_user>_aurum_paid` and `<cpanel_user>_aurum_usr` with `ALL PRIVILEGES` on that database only). Ensure database collation is `utf8mb4_unicode_ci`.
3. **Upload and extract** `aurum-cpanel-release-v<VERSION>.zip` into `/home/<cpanel_user>/paid-newsplus-aurum`.
4. **Create `/home/<cpanel_user>/paid-newsplus-aurum/.env`** from `.env.example` (chmod `600`) with exact fail-closed production settings:
   ```ini
   AURUM_ENV=production
   NODE_ENV=production
   DATABASE_DRIVER=mysql
   AUTO_MIGRATE_ON_STARTUP=false
   APP_URL=https://paid.newsplus.ink
   ALLOWED_HOSTS=paid.newsplus.ink
   MYSQL_HOST=localhost
   MYSQL_PORT=3306
   MYSQL_DATABASE=<cpanel_user>_aurum_paid
   MYSQL_PROD_DATABASE=<cpanel_user>_aurum_paid
   MYSQL_USER=<cpanel_user>_aurum_usr
   MYSQL_PASSWORD=<strong_db_password>
   MYSQL_POOL_SIZE=10
   MYSQL_CONNECT_TIMEOUT_MS=8000
   PESAPAL_ENV=sandbox
   PESAPAL_CALLBACK_URL=https://paid.newsplus.ink/api/payments/pesapal/callback
   PESAPAL_CONSUMER_KEY=<pesapal_key>
   PESAPAL_CONSUMER_SECRET=<pesapal_secret>
   PESAPAL_IPN_ID=<pesapal_ipn_id>
   PESAPAL_LIVE_USD_VERIFIED=false
   ADMIN_INITIAL_EMAIL=<admin_email>
   ADMIN_INITIAL_PASSWORD=<strong_12plus_char_password>
   ```
5. **Create/Update the cPanel Node.js Application** in **Setup Node.js App**:
   - Node.js version: `20.20.2`, Mode: `Production`, Root: `paid-newsplus-aurum`, URL: `paid.newsplus.ink`, Startup file: `app.js`.
6. **Install production-only dependencies** inside the CloudLinux Node 20 virtualenv:
   ```bash
   source /home/<cpanel_user>/nodevenv/paid-newsplus-aurum/20/bin/activate
   cd /home/<cpanel_user>/paid-newsplus-aurum
   npm ci --omit=dev
   ```
7. **Inspect and run the ordered fresh-install migrations (`V1–V25`)**:
   ```bash
   node migrate.js --status
   node migrate.js --dry-run
   node migrate.js --apply
   node migrate.js --status
   ```
   Confirm `appliedCount: 25`, `pendingVersions: []`, and `isUpToDate: true`.
8. **Start the application** in cPanel **Setup Node.js App** and verify:
   ```bash
   curl -s https://paid.newsplus.ink/api/health
   ```
   Expected response: HTTP `200` with `"status":"HEALTHY"` and `"databaseEngine":"mysql"`.

### Troubleshooting Common cPanel / Passenger Issues
- **`[AURUM-ENV-FATAL] Missing required AURUM_ENV` or `MYSQL_DATABASE does not match MYSQL_PROD_DATABASE`**: Verify `.env` sets `AURUM_ENV=production`, `NODE_ENV=production`, `DATABASE_DRIVER=mysql`, and identical `MYSQL_DATABASE` and `MYSQL_PROD_DATABASE` values.
- **`STARTUP REFUSED: Pending migrations`**: `app.js` never auto-migrates on boot. Run `node migrate.js --apply` via SSH inside the Node 20 virtualenv, then restart in cPanel.
- **`Cannot find module 'express'` / `'mysql2'`**: Re-activate `/home/<cpanel_user>/nodevenv/paid-newsplus-aurum/20/bin/activate` and run `npm ci --omit=dev`; verify `nodevenv` symlinks in `app.js` logs.
- **Initial Admin Login**: If `ADMIN_INITIAL_PASSWORD` was omitted on an empty DB, the server writes one-time bootstrap credentials (`0600`) to `data/initial_admin_setup.json`. Rotate immediately after first login.

---

## 3. Required Environment Variable Names (Do Not Delete or Overwrite `.env` on Upgrade)

For a brand-new installation, copy `.env.example` to `.env` inside `<your_app_root>` and populate your environment-specific values. **For an existing AURUM installation, preserve your existing `.env` untouched.**

Required variable names:
- Runtime & URL: `AURUM_ENV`, `NODE_ENV`, `PORT`, `APP_URL`, `ALLOWED_HOSTS`, `AUTO_MIGRATE_ON_STARTUP` (`"false"` required in production)
- Database (MariaDB / MySQL): `DATABASE_DRIVER`, `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_DATABASE`, `MYSQL_PROD_DATABASE`, `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_POOL_SIZE`, `MYSQL_CONNECT_TIMEOUT_MS`
- Payment Gateway (PesaPal v3): `PESAPAL_ENV`, `PESAPAL_CONSUMER_KEY`, `PESAPAL_CONSUMER_SECRET`, `PESAPAL_IPN_ID`, `PESAPAL_CALLBACK_URL`, `PESAPAL_LIVE_USD_VERIFIED`
- Google OAuth 2.0 / OpenID Connect (Optional until enabled): `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`
- Optional First-Run Empty Database Bootstrap Only: `ADMIN_INITIAL_EMAIL`, `ADMIN_INITIAL_PASSWORD`

---

## 4. Safe Controlled Upgrade Procedure (`V1`–`025`)

> **CRITICAL SAFETY RULES**
> - **DO NOT** click **Destroy** or delete your existing cPanel Node.js application.
> - **DO NOT** delete your existing `.env` file, overwrite PesaPal configuration, or delete `uploads/deposit-evidence/`.
> - **DO NOT** drop tables, truncate tables, or reset the database.
> - **DO NOT** run unverified DDL directly against live `newsycpt_paid` without validating `001–025` on MariaDB 11.4.13 first (`Mode A: LOCAL_DISPOSABLE` or `Mode B: PREPROVISIONED_CPANEL` against dedicated empty `<cpanel>_test_*` schemas).

### Step 1: Mandatory Backups First

1. **Back up the MariaDB database (with schema, triggers, routines, and consistent snapshot)** via SSH or phpMyAdmin Export:
   ```bash
   mysqldump --single-transaction --routines --triggers -u <db_user> -p <db_name> > ~/aurum_pre_release_$(date +%F_%H%M).sql
   ls -lh ~/aurum_pre_release_*.sql
   ```
   Verify the dump file is non-empty and ends cleanly before continuing.
2. **Back up the current application directory, `.env`, and `uploads/`** outside `<app_root>`:
   ```bash
   cp -a ~/aurum/.env ~/aurum_env_backup_$(date +%F_%H%M)
   tar -czf ~/aurum_app_backup_$(date +%F_%H%M).tar.gz -C ~ aurum
   ```

### Step 2: Stop the Application (Without Destroying It)

- Open cPanel **Setup Node.js App** and click **Stop** on the existing AURUM application.

### Step 3: Deploy Updated Release Files While Preserving `.env` and `uploads/`

```bash
mkdir -p ~/aurum_release_stage ~/aurum/uploads/deposit-evidence
chmod 750 ~/aurum/uploads ~/aurum/uploads/deposit-evidence
unzip -q ~/aurum-cpanel-release.zip -d ~/aurum_release_stage

rm -rf ~/aurum/dist ~/aurum/dist-server
cp -a ~/aurum_release_stage/dist ~/aurum/dist
cp -a ~/aurum_release_stage/dist-server ~/aurum/dist-server

mkdir -p ~/aurum/db
cp -a ~/aurum_release_stage/db/. ~/aurum/db/
cp -a ~/aurum_release_stage/app.js ~/aurum/app.js
cp -a ~/aurum_release_stage/migrate.js ~/aurum/migrate.js
cp -a ~/aurum_release_stage/package.json ~/aurum/package.json
cp -a ~/aurum_release_stage/package-lock.json ~/aurum/package-lock.json
cp -a ~/aurum_release_stage/.env.example ~/aurum/.env.example
cp -a ~/aurum_release_stage/DEPLOYMENT_CPANEL.md ~/aurum/DEPLOYMENT_CPANEL.md
cp -a ~/aurum_release_stage/RELEASE_MANIFEST.md ~/aurum/RELEASE_MANIFEST.md
cp -a ~/aurum_release_stage/release-metadata.json ~/aurum/release-metadata.json
cp -a ~/aurum_release_stage/CHANGELOG.md ~/aurum/CHANGELOG.md

rm -rf ~/aurum_release_stage
ls -la ~/aurum/.env ~/aurum/uploads/deposit-evidence
```

### Step 4: Install Production Dependencies on Node.js 20.20.2

```bash
source /home/<cpanel_user>/nodevenv/<app_root>/20/bin/activate
cd /home/<cpanel_user>/<app_root>
npm ci --omit=dev
node -v
node -e "console.log(require.resolve('express'), require.resolve('mysql2/promise'), require.resolve('hash-wasm'), require.resolve('cookie-parser'), require.resolve('dotenv'))"
```

### Step 5: Inspect & Execute Controlled Schema Migrations (`node migrate.js`)

AURUM separates schema migrations from HTTP boot using `migrate.js`:

1. **Inspect current `schema_migrations` state and SHA-256 checksums (read-only):**
   ```bash
   node migrate.js --status
   ```
   - Inspects `schema_migrations` (`V1–V5` vs `006–009`) without executing DDL.
   - Compares every recorded `checksum` in `schema_migrations` against the current `.sql` file's SHA-256 digest.
   - If **any** previously applied migration (`V1–V5`) has a checksum mismatch (exit code `2`), deployment **halts immediately** — investigate why `schema_migrations.checksum` differs on the live database before proceeding.

2. **Run dry-run preflight (read-only):**
   ```bash
   node migrate.js --dry-run
   ```
   - Validates all checksums and reports exact pending versions and SQL statement counts without altering the database.

3. **Apply pending migrations (`006–025`) inside your maintenance window:**
   ```bash
   node migrate.js --apply
   ```
   - Applies only unapplied migrations in strict order up through `025`.
   - Wraps each file with `SET FOREIGN_KEY_CHECKS = 0` and guarantees `SET FOREIGN_KEY_CHECKS = 1` in a `finally` block.
   - Records progress inside `schema_migration_runs` (`IN_PROGRESS`, `COMPLETED`, `FAILED`) and inserts the version + SHA-256 checksum into `schema_migrations` **ONLY after every statement in that migration file succeeds**.
   - On any SQL error or pre-existing partial/failed run (`[AURUM-MIGRATION-HALT]`), halts immediately with a structured JSON `MigrationExecutionError` report and **never** records the failed version in `schema_migrations`.
   - For Migration `024_clean_usd_referral_schema.sql` (including `--resume-partial` retries), `MysqlDatabase.runSchemaMigration` runs `recoverAndCertifyV24Archive()` with exact 64-bit `BIGINT` string preservation (`CAST(... AS CHAR)`) and cryptographic SHA-256 digest certification, and binds V24 destructive `DROP COLUMN` execution to connection-scoped certification.

> **PROHIBITION ON DIRECT MANUAL EXECUTION OF MIGRATION 024:** Direct manual execution of `db/migrations/024_clean_usd_referral_schema.sql` (via phpMyAdmin or `mysql` CLI) is **PROHIBITED**. Always apply via `node migrate.js --apply`. The inline SQL `v24_archive_preflight_guard` check inside `024_clean_usd_referral_schema.sql` is **only a secondary marker, metadata-shape/count, and source-row coverage guard**—SQL cannot independently recompute or cryptographically verify the row-level SHA-256 digest, and executing individual statements manually or with `--force` would bypass statement 1. For other earlier additive migrations without SSH, apply only on a verified staging clone first, record exact SHA-256 checksums from `db/MIGRATION_CHECKSUMS.sha256`, and run `db/verify_migrations_006_009_phpmyadmin.sql`.

| Order | Version in `schema_migrations` | SQL File | Scope |
| --- | --- | --- | --- |
| 1 | `2026.03.01_v1` | `db/mysql_migration.sql` | Baseline InnoDB core schema |
| 2 | `2026.03.15_v2_phase1_external_clients` | `db/migrations/002_phase1_external_clients_funding.sql` | Phase 1 client accounts & prepaid funding |
| 3 | `2026.03.22_v3_phase2_client_tasks` | `db/migrations/003_phase2_client_tasks_approval.sql` | Phase 2 client tasks & admin governance |
| 4 | `2026.04.01_v4_phase3_referral_programme` | `db/migrations/004_phase3_referral_programme.sql` | Phase 3 referral attribution & marketing budgets |
| 5 | `2026.04.10_v5_phase3_referral_completion` | `db/migrations/005_phase3_referral_completion.sql` | Referral completion & payout reference constraints |
| 6 | `2026.04.20_v6_google_oauth` | `db/migrations/006_phase3_google_oauth.sql` | Google OAuth (`google_sub`, `auth_provider`, `uq_users_google_sub`) |
| 7 | `2026.05.01_v7_wallet_financial_control` | `db/migrations/007_wallet_financial_control.sql` | Wallet freeze/promotional buckets, `wallet_transactions` widening, governance tables & permissions |
| 8 | `2026.05.10_v8_wallet_withdrawal_settlement` | `db/migrations/008_wallet_withdrawal_settlement_control.sql` | Withdrawal settlement proof, actor segregation, immutable `wallet_withdrawal_events` (`ON DELETE RESTRICT`), `perm_wallet_settle_verify` |
| 9 | `2026.05.20_v9_fraud_status_compatibility` | `db/migrations/009_fraud_status_compatibility.sql` | Extends `fraud_flags.status` ENUM with `'CLEARED'` & `'CONFIRMED_ABUSE'` |
| 10 | `2026.06.01_v10_purchase_referral_commissions` | `db/migrations/010_purchase_referral_commissions.sql` | 10% immediate purchase referral commissions & `REVERSAL_PENDING` resolution workflow |
| 11 | `2026.06.15_v11_company_funding_workflow` | `db/migrations/011_company_funding_workflow.sql` | Company Funding & Reserve Management lifecycle, RWF accounting buckets, `company_fund_transactions`, and `company_fund_events` |
| 12 | `2026.06.20_v12_drc_localization_demo_marketplace` | `db/migrations/012_drc_localization_demo_marketplace.sql` | DRC Kinshasa marketplace metadata (`location_city`, `work_mode`, `difficulty`, `is_demo`, `is_demo_enabled`), isolated demo tracking, and `DEMO_MARKETPLACE_ENABLED` system setting |
| 13 | `2026.06.25_v13_launch_demo_directory_ledger` | `db/migrations/013_drc_launch_demo_directory_ledger.sql` | DRC Launch population, Kinshasa business directory, and strictly isolated `demo_*` ledger tables |
| 14 | `2026.07.05_v14_security_rbac_directory_reconciliation` | `db/migrations/014_v122_security_rbac_directory_reconciliation.sql` | `ROLE_DEMO_ADMIN`, forced password rotation tracking, directory evidence governance, and `schema_migrations` width upgrade |
| 15 | `2026.07.15_v15_wallet_membership_checkout` | `db/migrations/015_wallet_membership_checkout.sql` | Explicit `price_cdf` package pricing, `WALLET` membership checkout method, and idempotency keys |
| 16 | `2026.07.25_v16_database_driven_rbac_and_audit` | `db/migrations/016_database_driven_rbac_and_audit.sql` | Database-driven RBAC roles/permissions, `user_permissions` ALLOW/DENY overrides, and `admin_audit_logs` |
| 17 | `2026.11.19_v17_user_language_and_bilingual_content` | `db/migrations/017_user_language_and_bilingual_content.sql` | User `preferred_language` (`fr`/`en`/`ln`) and bilingual FR/EN columns on tasks, categories, plans, and notifications |
| 18 | `2026.11.20_v18_departments_and_departmental_rbac` | `db/migrations/018_departments_and_departmental_rbac.sql` | 7 canonical organizational departments, `department_id`/`supervisor_user_id`, and departmental RBAC permissions |
| 19 | `2026.11.21_v19_department_history_and_campaign_bilingual` | `db/migrations/019_department_history_and_campaign_bilingual.sql` | `department_assignment_history` audit trail and bilingual referral campaigns |
| 20 | `2026.11.22_v20_user_management_password_reset_rbac_delegation` | `db/migrations/020_user_management_password_reset_rbac_delegation.sql` | `account_type`, `last_login_at`, `created_by`, `password_reset_tokens`, and granular RBAC delegation permissions |
| 21 | `2026.11.23_v21_usd_only_and_remove_demo` | `db/migrations/021_usd_only_and_remove_demo.sql` | USD-only operational currency enforcement (`DEFAULT_CURRENCY='USD'`, `ref_camp_usd_default`), permanent demo disablement, and read-only preservation of historical CDF/RWF & `ref_camp_default` records |
| 22 | `2026.11.24_v22_usd_referral_accounting_and_hardening` | `db/migrations/022_usd_referral_accounting_and_hardening.sql` | Explicit currency-safe USD referral accounting (`currency`, `bonus_amount_usd_cents`, `min_qualifying_task_reward_usd_cents`), clean backfill of `ref_camp_usd_default`, read-only preservation of `ref_camp_default`, and idempotent demo deactivation |
| 23 | `2026.11.24_v23_member_deposits_and_wallet_reconciliation` | `db/migrations/023_member_deposits_and_wallet_reconciliation.sql` | Member manual USD deposits (`wallet_deposit_requests`, `wallet_deposit_events`), duplicate normalized payment reference constraint, and post-settlement withdrawal reversal columns (`REVERSED`, `reversed_payout_tx_id`, `reversal_reason`, `reversed_by`, `reversed_at`, `reversal_external_reference`) |
| 24 | `2026.11.24_v24_clean_usd_referral_schema` | `db/migrations/024_clean_usd_referral_schema.sql` | Retires legacy RWF/review columns (`bonus_amount_rwf`, `min_qualifying_task_reward_rwf`, `currency_review_status`, `currency_review_notes`) from `referral_campaigns` & `referrals` after canonical USD hardening |
| 25 | `2026.11.25_v25_wallet_hardening_idempotency_and_reversal_proof` | `db/migrations/025_wallet_hardening_idempotency_and_reversal_proof.sql` | Central `financial_idempotency_keys` table, `idempotency_payload_hash` on 8 financial tables, `VARCHAR(48)` widening on `wallet_withdrawal_requests.status` & `wallet_withdrawal_events` for `REVERSAL_RECONCILIATION_REQUIRED`, and full administrator reversal evidence/audit columns |

### Step 6: Start the Application & Verify

Click **Start** (or **Restart**) in cPanel **Setup Node.js App** and inspect the startup log for:
```text
[AURUM] Starting Platform Server (Environment: PRODUCTION)...
[AURUM] Configured Database Driver: MYSQL
[AURUM-MYSQL] Connected successfully to MySQL/MariaDB on ...
[AURUM] Verifying MySQL/MariaDB Schema State (Read-Only Production Guard)...
[AURUM] Schema Verification Passed: 25/25 migrations verified (Version: 2026.11.25_v25_wallet_hardening_idempotency_and_reversal_proof)
```

---

## 4B. Executing MariaDB 11.4.13 Migration 025 Verification on cPanel (`Mode B`)

cPanel shared hosting database users typically do **not** have global `CREATE DATABASE` or `DROP DATABASE` privileges and require cPanel-prefixed usernames/databases (`<cpanel_user>_*`). Use explicit **Mode B (`PREPROVISIONED_CPANEL`)** rather than Mode A (`LOCAL_DISPOSABLE`):

1. In cPanel **MySQL Databases**, create:
   - One dedicated least-privilege test database user matching an approved test-only suffix, e.g. `newsycpt_test`, with privileges **strictly restricted** to the exact 3 dedicated test databases below:
     - Allowed: global `USAGE ON *.*` (no `WITH GRANT OPTION`) plus database-level grants strictly on `newsycpt_test_fresh`, `newsycpt_test_upgrade`, and `newsycpt_test_interrupt`.
     - Forbidden (fail-closed `BLOCKED`/`FAILED`): **any** grant on `newsycpt_paid`, `newsycpt_paidstaged`, or any 4th/unrelated schema; global privileges other than `USAGE`; wildcard database grants (`%`, `*`, `?`, `<cpanel>\_%`); standalone table/column/routine grants (`TABLE_PRIVILEGES`, `COLUMN_PRIVILEGES`, `EXECUTE ON PROCEDURE/FUNCTION`); inherited/active roles granting outside-allowlist privileges; or uninspectable cPanel grant metadata (`SHOW GRANTS` / `information_schema` inspection denial).
   - Three separate, **empty** dedicated test databases matching the strict test naming convention (`0` tables, `0` views, `0` triggers, `0` stored procedures, `0` functions, `0` events):
     - `newsycpt_test_fresh` (fresh V1–V25 install, strict-mode `VARCHAR(48)`, concurrency, idempotency, rollback)
     - `newsycpt_test_upgrade` (V24 -> V25 upgrade with wallet & ledger record preservation)
     - `newsycpt_test_interrupt` (interrupted V25 DDL + `--resume-partial` recovery)
2. Run the unified verifier (never against `AURUM_ENV=production` or `NODE_ENV=production`):
   ```bash
   AURUM_ENV=test NODE_ENV=test \
   AURUM_MARIADB_TEST_HOST=127.0.0.1 AURUM_MARIADB_TEST_PORT=3306 \
   AURUM_MARIADB_TEST_USER=newsycpt_test AURUM_MARIADB_TEST_PASSWORD='<test_only_password>' \
   AURUM_MARIADB_TEST_MODE=preprovisioned \
   AURUM_MARIADB_TEST_CONFIRM_DEDICATED=true \
   AURUM_MARIADB_TEST_DB_FRESH=newsycpt_test_fresh \
   AURUM_MARIADB_TEST_DB_UPGRADE=newsycpt_test_upgrade \
   AURUM_MARIADB_TEST_DB_INTERRUPT=newsycpt_test_interrupt \
   npm run verify:mariadb025:cpanel
   ```
   Mode B guarantees:
   - Proves exact 3-database grant isolation via `SHOW GRANTS` + `information_schema` privilege/role inspection before running DDL.
   - Captures the empty baseline inventory for all 6 object types (`tables`, `views`, `triggers`, `procedures`, `functions`, `events`) and positively tracks every object created during each verification phase (`Test A`, `Test B`, `Test C`).
   - Never runs `DROP DATABASE`, drops **only** objects with verified positive verifier ownership (refusing cleanup if ownership metadata is missing or incomplete), preserves any unexpected object untouched while failing cleanup (`cleanupVerified=false`), safely saves and restores `@@SESSION.FOREIGN_KEY_CHECKS` in `finally`, and verifies all 3 databases still exist afterward with `0` owned objects remaining.

---

## 5. Verification Checklist After Upgrade

1. Run `db/verify_migrations_006_009_phpmyadmin.sql` inside phpMyAdmin SQL tab (read-only) and confirm the final readiness gate row reports:
   - `applied_versions_count_expected_9 = 9`
   - `new_wallet_tables_count_expected_5 = 5`
   - `users_oauth_cols_expected_2 = 2`
   - `fraud_enum_compat_expected_1 = 1`
   - `immutable_withdrawal_event_fks_expected_2 = 2`
2. Verify HTTP endpoints and static blocklist:
   ```bash
   curl -i https://yourdomain.com/api/health
   curl -I https://yourdomain.com/
   curl -I https://yourdomain.com/.env
   curl -I https://yourdomain.com/app.js
   curl -I https://yourdomain.com/migrate.js
   curl -I https://yourdomain.com/package.json
   curl -I https://yourdomain.com/db/mysql_migration.sql
   ```
   Expected: `/api/health` -> `200 OK` (`"databaseEngine":"mysql"`), `/` -> `200 OK`, all internal files -> `404 Not Found`.

---

## 6. Partial-Application Failure Recovery & Rollback Procedures

### A. Partial DDL Failure Recovery (CRITICAL MariaDB Behavior)

In MariaDB / MySQL, DDL statements (`CREATE TABLE`, `ALTER TABLE`, `CREATE INDEX`) trigger **implicit commits** and **cannot be rolled back** with `ROLLBACK`.

If `node migrate.js --apply` fails mid-migration (e.g., statement 3 of `008_wallet_withdrawal_settlement_control.sql`):
1. **Examine the JSON `MigrationExecutionError` stderr output**, which identifies:
   - `failedVersion`, `migrationFile`, `statementIndex` / `totalStatements`, `statementPreview`
   - `committedPriorStatementsCount` (statements `1..N-1` that implicitly committed)
   - `recordedInSchemaMigrations: false` (guaranteed NOT recorded)
   - `sqlError`, `sqlCode`, `sqlErrno`
2. **Keep the application stopped (`app.js` will refuse to boot until resolved).**
3. **Never manually insert a row into `schema_migrations` to bypass a partial failure.**
4. **Choose the clean recovery path:**
   - **Recommended for production safety:** Restore the Step 1 pre-upgrade `mysqldump` snapshot cleanly onto the database, resolve the root SQL/privilege/collation blocker identified in `MigrationExecutionError`, verify on staging, and re-run `node migrate.js --apply`.
   - **Alternative (idempotent continuation only if safe):** Because migrations `006`–`025` use `ADD COLUMN IF NOT EXISTS`, `ADD INDEX IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS`, and `INSERT IGNORE`, once the blocking condition is resolved (and verified via `SHOW COLUMNS` / `SHOW TABLES` / `INFORMATION_SCHEMA`), run `node migrate.js --apply --resume-partial` to clear the partial guard and re-execute the failed file idempotently from statement 1, recording `schema_migrations` only after all statements succeed.

### B. Legacy `V1–V5` Checksum Drift Notice

If `node migrate.js --status` reports a checksum mismatch on an earlier baseline version (such as `2026.03.01_v1`) on an existing installation:
- **Do not ignore it.** Compare `SELECT version, name, applied_at, checksum FROM schema_migrations;` against `db/MIGRATION_CHECKSUMS.sha256` and inspect `INFORMATION_SCHEMA` to confirm the live schema matches the baseline before updating any checksum or applying `006–025`.

### C. Non-Destructive Application Rollback

1. **Stop** the Node.js application in cPanel **Setup Node.js App** (never run `DROP TABLE` or `ALTER TABLE ... DROP COLUMN`).
2. Restore previous app files while keeping `.env` and `uploads/`:
   ```bash
   rm -rf ~/aurum/dist ~/aurum/dist-server
   tar -xzf ~/aurum_app_backup_<timestamp>.tar.gz -C ~
   cp -a ~/aurum_env_backup_<timestamp> ~/aurum/.env
   source /home/<cpanel_user>/nodevenv/<app_root>/20/bin/activate
   cd /home/<cpanel_user>/<app_root>
   npm ci --omit=dev
   ```
3. Only restore the pre-upgrade database dump (`mysql -u <db_user> -p <db_name> < ~/aurum_pre_release_<timestamp>.sql`) if reverting schema/data to pre-upgrade state is explicitly required.

---

## 7. Known Operational & Collation Prerequisites for `newsycpt_paid`

1. **InnoDB & `utf8mb4_unicode_ci` Foreign Key Alignment:** Migrations `007`, `008`, `010`, `011`, `023`, and `025` create new `InnoDB` tables with `utf8mb4_unicode_ci` referencing `users(id)`, `wallets(id)`, `tasks(id)`, `company_funds(id)`, `wallet_transactions(id)`, and `wallet_deposit_requests(id)`. Confirm on staging that referenced PK columns are `VARCHAR(64)` `InnoDB` `utf8mb4_unicode_ci` before applying (otherwise MariaDB throws `errno 150 / 3780` incompatible FK column error).
2. **MariaDB 11.4.13 Dialect Requirement:** `ADD COLUMN IF NOT EXISTS` and `ADD INDEX IF NOT EXISTS` require MariaDB (`11.4.13-cll-lve` target), not Oracle MySQL 8.0. Migrations `012`–`025` use MariaDB 11.4.13 DDL (`MODIFY COLUMN`, `ADD COLUMN IF NOT EXISTS`, `ADD INDEX IF NOT EXISTS`), and Migration `025` must pass live verification on MariaDB `11.4.13` (Mode A `LOCAL_DISPOSABLE` or cPanel Mode B `PREPROVISIONED_CPANEL`) prior to production deployment whenever live MariaDB tests were `NOT_EXECUTED` in the build container.
3. **Dual-Control Withdrawal & 3-Way Company Funding Separation of Duties:** `008` enables dual-control withdrawals (`2+` admins), and `011` enforces 3-way separation of duties (`creator/submitter !== verifier`, `approver !== creator/submitter/verifier`). Ensure at least **three** distinct active `ROLE_FINANCE_ADMIN` / `ROLE_SUPER_ADMIN` user accounts exist in production.
4. **USD Operational Currency, Historical Segregation & Gateway Honesty:** **USD** is the sole operational currency across all new memberships, tasks, rewards, commissions, deposits, withdrawals, and treasury funding. Historical `CDF` (`FC`) and `RWF` records (as well as `ref_camp_default`) remain strictly preserved read-only without automatic currency conversion. `Pesapal v3 USD` distinguishes sandbox from live mode (`PENDING_LIVE_USD_VERIFICATION` until a real live settlement succeeds); `Vodacom M-Pesa DRC (USD)`, `Orange Money DRC (USD)`, and `Airtel Money DRC (USD)` remain `PENDING_GATEWAY_APPROVAL`, while demo marketplace accounts and `ROLE_DEMO_ADMIN` are permanently disabled (`DEMO_MARKETPLACE_ENABLED='false'`, `ENABLE_DEMO_SWITCHER='false'`).
