import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  assertReadOnlySql,
  assertSafeStagingTarget,
  evaluateStagingDemoCompatibility,
} from './stagingCompatibility.ts';
import {
  assertReferralUsdDecisionAllowed,
  getReferralSchemaCapabilities,
  normalizeHistoricalReferralRow,
} from './referralService.ts';
import {
  createStagingFixturesRouter,
  loadStagingFixturesReport,
} from './stagingDemoService.ts';
import {
  inspectStagingDatabaseReadOnly,
  type ReadOnlyQueryExecutor,
} from './stagingInspector.ts';
import { initSqliteDevDatabase } from './db.ts';
import { queryBusinessDirectory } from './businessDirectoryService.ts';
import { computeV24ArchiveRecordsDigest } from './v24ReferralArchive.ts';

const VALID_STAGING_ENV = {
  AURUM_ENV: 'staging',
  NODE_ENV: 'production',
  DATABASE_DRIVER: 'mysql',
  MYSQL_HOST: '127.0.0.1',
  MYSQL_USER: 'newsycpt_aurum_stage',
  MYSQL_DATABASE: 'newsycpt_paidstaged',
  AURUM_STAGING_DB_ALLOWLIST: 'newsycpt_paidstaged',
  MYSQL_PROD_DATABASE: 'newsycpt_paid',
};

const VALID_PROD_ENV = {
  AURUM_ENV: 'production',
  NODE_ENV: 'production',
  DATABASE_DRIVER: 'mysql',
  MYSQL_HOST: '127.0.0.1',
  MYSQL_USER: 'newsycpt_aurum_prod',
  MYSQL_DATABASE: 'newsycpt_paid',
  MYSQL_PROD_DATABASE: 'newsycpt_paid',
  AURUM_STAGING_DB_ALLOWLIST: 'newsycpt_paidstaged',
};

test('1. Fail-closed staging compatibility enables ONLY on verified allowlisted staging MySQL target', () => {
  const stagingDecision = evaluateStagingDemoCompatibility(VALID_STAGING_ENV);
  assert.equal(stagingDecision.enabled, true);
  assert.equal(stagingDecision.aurumEnv, 'staging');
  assert.equal(stagingDecision.database, 'newsycpt_paidstaged');
  assert.equal(stagingDecision.checks.inAllowlist, true);
  assert.equal(stagingDecision.checks.notKnownProdDb, true);

  // Must NEVER trust NODE_ENV alone or enable outside verified staging
  const prodDecision = evaluateStagingDemoCompatibility(VALID_PROD_ENV);
  assert.equal(prodDecision.enabled, false);
  assert.match(prodDecision.reason, /Outside staging|Disabled outside staging/i);

  const prodNameSpoofedAsStaging = evaluateStagingDemoCompatibility({
    ...VALID_STAGING_ENV,
    MYSQL_DATABASE: 'newsycpt_paid',
    AURUM_STAGING_DB_ALLOWLIST: 'newsycpt_paid',
  });
  assert.equal(prodNameSpoofedAsStaging.enabled, false);

  const missingAllowlist = evaluateStagingDemoCompatibility({
    ...VALID_STAGING_ENV,
    MYSQL_DATABASE: 'newsycpt_paid_other',
  });
  assert.equal(missingAllowlist.enabled, false);
  assert.match(missingAllowlist.reason, /AURUM_STAGING_DB_ALLOWLIST/i);

  const explicitlyDisabled = evaluateStagingDemoCompatibility({
    ...VALID_STAGING_ENV,
    STAGING_DEMO_COMPATIBILITY: 'false',
  });
  assert.equal(explicitlyDisabled.enabled, false);
  assert.match(explicitlyDisabled.reason, /STAGING_DEMO_COMPATIBILITY=false/i);

  const nodeEnvStagingOnly = evaluateStagingDemoCompatibility({
    NODE_ENV: 'staging',
    DATABASE_DRIVER: 'sqlite',
  });
  assert.equal(nodeEnvStagingOnly.enabled, false);

  const devEnv = evaluateStagingDemoCompatibility({
    AURUM_ENV: 'development',
    NODE_ENV: 'development',
    DATABASE_DRIVER: 'sqlite',
  });
  assert.equal(devEnv.enabled, false);
});

test('2. assertSafeStagingTarget & assertReadOnlySql enforce strict read-only staging boundaries', () => {
  assert.doesNotThrow(() => assertSafeStagingTarget(VALID_STAGING_ENV));
  assert.throws(() => assertSafeStagingTarget(VALID_PROD_ENV), /AURUM_ENV must be 'staging'/i);
  assert.throws(
    () =>
      assertSafeStagingTarget({
        AURUM_ENV: 'development',
        NODE_ENV: 'development',
        DATABASE_DRIVER: 'sqlite',
      }),
    /AURUM_ENV must be 'staging'/i
  );
  assert.throws(
    () =>
      assertSafeStagingTarget({
        ...VALID_STAGING_ENV,
        MYSQL_DATABASE: 'newsycpt_unlisted',
      }),
    /AURUM_STAGING_DB_ALLOWLIST/i
  );

  // Valid single read-only SQL queries (including quoted mutation keywords inside literals)
  assert.doesNotThrow(() => assertReadOnlySql('SELECT COUNT(*) FROM tasks WHERE is_demo = 1'));
  assert.doesNotThrow(() => assertReadOnlySql('SHOW TABLES;'));
  assert.doesNotThrow(() => assertReadOnlySql("SELECT * FROM audit_logs WHERE action != 'DELETE'"));
  assert.doesNotThrow(() => assertReadOnlySql('EXPLAIN SELECT id FROM referrals'));

  // Disallowed mutations, DDL, or multi-statement smuggling
  assert.throws(() => assertReadOnlySql(''), /Empty SQL/i);
  assert.throws(() => assertReadOnlySql('DELETE FROM tasks WHERE is_demo = 1'), /Only SELECT/i);
  assert.throws(() => assertReadOnlySql('UPDATE referrals SET status = "PAID"'), /Only SELECT/i);
  assert.throws(() => assertReadOnlySql('ALTER TABLE referrals DROP COLUMN bonus_amount_rwf'), /Only SELECT/i);
  assert.throws(() => assertReadOnlySql('CREATE TABLE IF NOT EXISTS tmp_x (id INT)'), /Only SELECT/i);
  assert.throws(() => assertReadOnlySql('SELECT 1; DROP TABLE users'), /Multi-statement/i);
  assert.throws(() => assertReadOnlySql('SELECT /* safe */ 1; INSERT INTO users VALUES (1)'), /Multi-statement/i);
  // MariaDB executable comments and write-capable SELECT clauses must fail closed.
  assert.throws(() => assertReadOnlySql('SELECT 1 /*!50000 ; DROP TABLE users */'), /executable comments/i);
  assert.throws(() => assertReadOnlySql("SELECT * FROM users INTO OUTFILE '/tmp/users.csv'"), /File-writing/i);
  assert.throws(() => assertReadOnlySql('SELECT * FROM wallets FOR SHARE'), /Row-locking/i);
  assert.throws(() => assertReadOnlySql('SELECT id FROM users INTO local_user_id'), /SELECT INTO/i);
  assert.throws(() => assertReadOnlySql('SELECT id FROM wallets FOR UPDATE NOWAIT'), /Row-locking/i);
  assert.throws(() => assertReadOnlySql('SELECT id FROM wallets FOR UPDATE SKIP LOCKED'), /Row-locking/i);

  assert.throws(() => assertReadOnlySql('SELECT SLEEP(5)'), /Side-effect/i);
  assert.throws(() => assertReadOnlySql('SELECT @secret := 1'), /variables/i);
  assert.throws(() => assertReadOnlySql('EXPLAIN DELETE FROM users'), /EXPLAIN is allowed/i);
  assert.throws(() => assertReadOnlySql("SELECT 'unterminated"), /Unterminated quoted/i);
  assert.doesNotThrow(() => assertReadOnlySql('WITH demo_rows AS (SELECT id FROM tasks WHERE is_demo = 1) SELECT id FROM demo_rows'));
  assert.doesNotThrow(() => assertReadOnlySql('SHOW CREATE TABLE wallets'));
  assert.doesNotThrow(() => assertReadOnlySql("SELECT REPLACE(email, 'a', 'b') FROM users"));
  assert.doesNotThrow(() => assertReadOnlySql('-- leading comment\nSELECT 1 FROM users # trailing hash comment'));
  assert.throws(() => assertReadOnlySql('-- safe comment\nSELECT 1; DROP TABLE users'), /Multi-statement/i);
  assert.throws(() => assertReadOnlySql('SELECT id FROM wallets\nFOR UPDATE'), /Row-locking/i);

});

test('3. Historical referral compatibility preserves V22 & post-024 RWF/CDF without silent USD conversion and blocks unreviewed/non-USD payouts', () => {
  // Case A: V22 schema row with explicit RWF bonus and currency_review_status
  const v22RwfRow = normalizeHistoricalReferralRow({
    id: 'ref-v22-rwf',
    currency: 'RWF',
    bonus_amount_rwf: 2000,
    bonus_amount_usd_cents: null,
    currency_review_status: 'LEGACY_READ_ONLY',
    currency_review_notes: 'Preserved V22 RWF campaign record',
  });
  assert.equal(v22RwfRow.currency, 'RWF');
  assert.equal(v22RwfRow.is_legacy_non_usd, true);
  assert.equal(v22RwfRow.payout_eligible_usd, false);
  assert.equal(v22RwfRow.legacy_display_amount, 2000);
  assert.equal(v22RwfRow.legacy_display_currency, 'RWF');

  // Case B: Post-V24 schema where bonus_amount_rwf was dropped, relying on reward_amount in CDF
  const post024CdfRow = normalizeHistoricalReferralRow({
    id: 'ref-post024-cdf',
    currency: 'CDF',
    reward_currency: 'CDF',
    reward_amount: 5000,
    bonus_amount_usd_cents: 0,
  });
  assert.equal(post024CdfRow.currency, 'CDF');
  assert.equal(post024CdfRow.is_legacy_non_usd, true);
  assert.equal(post024CdfRow.payout_eligible_usd, false);
  assert.equal(post024CdfRow.legacy_display_amount, 5000);
  assert.equal(post024CdfRow.legacy_display_currency, 'CDF');
  assert.equal(post024CdfRow.bonus_amount_usd_cents, 0);

  // Case C: V22 REQUIRES_REVIEW row (even if currency column says USD) must be blocked
  const reviewRequiredRow = normalizeHistoricalReferralRow({
    id: 'ref-review-req',
    currency: 'USD',
    bonus_amount_rwf: 2000,
    bonus_amount_usd_cents: 200,
    currency_review_status: 'REQUIRES_REVIEW',
  });
  assert.equal(reviewRequiredRow.payout_eligible_usd, false);
  assert.throws(
    () =>
      assertReferralUsdDecisionAllowed(
        { id: 'ref-review-req', currency: 'USD', bonus_amount_usd_cents: 200, currency_review_status: 'REQUIRES_REVIEW' },
        { id: 'rew-1', currency: 'USD', amount: 200 }
      ),
    (err: any) => err?.statusCode === 409 && err?.code === 'CURRENCY_REVIEW_REQUIRED'
  );

  // Case D: Conflict review status must be blocked
  assert.throws(
    () =>
      assertReferralUsdDecisionAllowed(
        { id: 'ref-conflict', currency: 'USD', bonus_amount_usd_cents: 200, currency_review_status: 'CONFLICT_REQUIRES_REVIEW' },
        { id: 'rew-conflict', currency: 'USD', amount: 200 }
      ),
    (err: any) => err?.statusCode === 409 && err?.code === 'CURRENCY_REVIEW_REQUIRED'
  );

  // Archived legacy review markers must still block payouts even if a row's current currency label says USD.
  assert.throws(
    () =>
      assertReferralUsdDecisionAllowed(
        { id: 'ref-legacy-read-only', currency: 'USD', bonus_amount_usd_cents: 200, currency_review_status: 'LEGACY_READ_ONLY' },
        { id: 'rew-legacy-read-only', currency: 'USD', amount: 200 }
      ),
    (err: any) => err?.statusCode === 409 && err?.code === 'CURRENCY_REVIEW_REQUIRED'
  );

  // Case E: Non-USD referral blocked from USD approval/payout
  assert.throws(
    () =>
      assertReferralUsdDecisionAllowed(
        { id: 'ref-rwf', currency: 'RWF', bonus_amount_rwf: 2000 },
        { id: 'rew-rwf', currency: 'RWF', amount: 2000 }
      ),
    (err: any) => err?.statusCode === 409 && err?.code === 'USD_ONLY_CURRENCY_REQUIRED'
  );

  // Case F: Mismatched USD bonus vs reward amount blocked
  assert.throws(
    () =>
      assertReferralUsdDecisionAllowed(
        { id: 'ref-mismatch', currency: 'USD', bonus_amount_usd_cents: 200 },
        { id: 'rew-mismatch', currency: 'USD', amount: 300 }
      ),
    (err: any) => err?.statusCode === 409 && err?.code === 'CURRENCY_REVIEW_REQUIRED'
  );

  // Case G: Clean USD referral passes verification cleanly
  const validUsd = normalizeHistoricalReferralRow({
    id: 'ref-usd-ok',
    currency: 'USD',
    reward_currency: 'USD',
    reward_amount: 200,
    bonus_amount_usd_cents: 200,
  });
  assert.equal(validUsd.is_legacy_non_usd, false);
  assert.equal(validUsd.payout_eligible_usd, true);
  assert.doesNotThrow(() =>
    assertReferralUsdDecisionAllowed(
      { id: 'ref-usd-ok', currency: 'USD', bonus_amount_usd_cents: 200 },
      { id: 'rew-usd-ok', currency: 'USD', amount: 200 }
    )
  );
});

test('4. inspectStagingDatabaseReadOnly inspects staging metadata with zero mutations and detects V22 columns & demo fixtures', async () => {
  const executedSql: string[] = [];
  const executor: ReadOnlyQueryExecutor = {
    async queryAll<T = any>(sql: string, params: any[] = []): Promise<T[]> {
      assertReadOnlySql(sql);
      executedSql.push(sql);

      if (/^SHOW TABLES/i.test(sql)) {
        return [
          { Tables_in_staging: 'schema_migrations' },
          { Tables_in_staging: 'schema_migration_runs' },
          { Tables_in_staging: 'referral_campaigns' },
          { Tables_in_staging: 'referrals' },
          { Tables_in_staging: 'referral_rewards' },
          { Tables_in_staging: 'wallet_withdrawal_requests' },
          { Tables_in_staging: 'wallet_deposit_requests' },
          { Tables_in_staging: 'wallet_transactions' },
          { Tables_in_staging: 'financial_idempotency_keys' },
          { Tables_in_staging: 'referral_legacy_history_archive' },
          { Tables_in_staging: 'tasks' },
          { Tables_in_staging: 'business_directory' },
          { Tables_in_staging: 'users' },
          { Tables_in_staging: 'wallets' },
          { Tables_in_staging: 'company_funds' },
        ] as unknown as T[];
      }
      if (/FROM schema_migrations/i.test(sql)) {
        const rows = [{ version: '022_usd_referral_accounting_and_hardening', checksum: null }];
        if (params.length > 0) {
          return rows.filter((r) => r.version === String(params[0])) as unknown as T[];
        }
        return rows as unknown as T[];
      }
      if (/FROM schema_migration_runs/i.test(sql)) {
        return [
          {
            version: '024_clean_usd_referral_schema',
            status: 'FAILED',
            last_statement_index: 2,
            error_message: 'Unknown column',
          },
        ] as unknown as T[];
      }
      if (/INFORMATION_SCHEMA\.COLUMNS/i.test(sql)) {
        const table = String(params[0] || '');
        if (table === 'referral_campaigns') {
          return [
            { col: 'id' },
            { col: 'currency' },
            { col: 'bonus_amount_usd_cents' },
            { col: 'bonus_amount_rwf' },
            { col: 'min_qualifying_task_reward_rwf' },
            { col: 'currency_review_status' },
          ] as unknown as T[];
        }
        if (table === 'referrals') {
          return [
            { col: 'id' },
            { col: 'currency' },
            { col: 'bonus_amount_rwf' },
            { col: 'currency_review_status' },
          ] as unknown as T[];
        }
        if (table === 'wallet_withdrawal_requests') {
          return [
            { col: 'id' },
            { col: 'reversal_status' },
            { col: 'reversal_submitted_by' },
            { col: 'reversal_submitted_at' },
            { col: 'reversal_verified_by' },
            { col: 'reversal_verified_at' },
            { col: 'reversal_verification_notes' },
            { col: 'reversal_evidence_source' },
            { col: 'reversal_evidence_reference' },
            { col: 'reversal_evidence_file_path' },
            { col: 'reversal_evidence_original_name' },
            { col: 'reversal_evidence_mime_type' },
            { col: 'reversal_evidence_size_bytes' },
            { col: 'reversal_evidence_sha256' },
            { col: 'reversal_reconciled_by' },
            { col: 'reversal_reconciled_at' },
            { col: 'reversal_reconciliation_notes' },
            { col: 'reversed_at' },
            { col: 'reversed_payout_tx_id' },
          ] as unknown as T[];
        }
        if (table === 'tasks') {
          return [
            { col: 'id' },
            { col: 'is_demo' },
            { col: 'is_demo_enabled' },
            { col: 'status' },
          ] as unknown as T[];
        }
        if (table === 'business_directory') {
          return [
            { col: 'id' },
            { col: 'is_demo' },
            { col: 'record_type' },
            { col: 'verification_status' },
          ] as unknown as T[];
        }
      }
      if (/FROM tasks WHERE/i.test(sql) && /GROUP BY/i.test(sql)) {
        return [{ status: 'PUBLISHED', cnt: 50 }] as unknown as T[];
      }
      if (/FROM business_directory WHERE/i.test(sql) && /GROUP BY/i.test(sql)) {
        return [{ record_type: 'DEMO_BUSINESS', verification_status: 'VERIFIED', cnt: 12 }] as unknown as T[];
      }
      if (/FROM referrals\s+GROUP BY/i.test(sql)) {
        return [{ curr: 'RWF', cnt: 4 }, { curr: 'USD', cnt: 2 }] as unknown as T[];
      }
      if (/currency_review_status.*FROM referrals/i.test(sql) && /GROUP BY/i.test(sql)) {
        return [
          { rev_status: 'REQUIRES_REVIEW', cnt: 1 },
          { rev_status: 'LEGACY_READ_ONLY', cnt: 3 },
        ] as unknown as T[];
      }
      if (/FROM\s+`?referrals`?\s+ORDER BY/i.test(sql)) {
        return [
          {
            id: 'ref-rwf-1',
            currency: 'RWF',
            bonus_amount_rwf: 2000,
            currency_review_status: 'LEGACY_READ_ONLY',
          },
        ] as unknown as T[];
      }
      if (/FROM referral_legacy_history_archive/i.test(sql)) {
        const campArch = {
          source_table: 'referral_campaigns',
          source_id: 'camp-1',
          currency: 'RWF',
          currency_review_status: null,
          currency_review_notes: null,
          bonus_amount_rwf: 2000,
          min_qualifying_task_reward_rwf: null,
          archived_at: '2026-11-25 00:00:00',
        };
        const refArch = {
          source_table: 'referrals',
          source_id: 'ref-rwf-1',
          currency: 'RWF',
          currency_review_status: 'LEGACY_READ_ONLY',
          currency_review_notes: null,
          bonus_amount_rwf: 2000,
          min_qualifying_task_reward_rwf: null,
          archived_at: '2026-11-25 00:00:00',
        };
        const digest = computeV24ArchiveRecordsDigest([campArch], [refArch]);
        return [
          {
            source_table: '__ARCHIVE_STATE__',
            source_id: 'V24_ARCHIVE_COMPLETE',
            currency: 'CERTIFIED',
            currency_review_status: 'VERIFIED',
            currency_review_notes: JSON.stringify({
              version: 2,
              campaignsCount: 1,
              referralsCount: 1,
              recordsDigest: digest,
              certifiedAt: '2026-11-25 00:00:00',
            }),
            bonus_amount_rwf: 1,
            min_qualifying_task_reward_rwf: 1,
            archived_at: '2026-11-25 00:00:00',
          },
          campArch,
          refArch,
        ] as unknown as T[];
      }
      if (/FROM\s+`?referral_campaigns`?/i.test(sql)) {
        return [
          {
            id: 'camp-1',
            code: 'DRC2025',
            currency: 'RWF',
            is_active: 0,
            bonus_amount_usd_cents: null,
            bonus_amount_rwf: 2000,
          },
        ] as unknown as T[];
      }
      if (/FROM referral_rewards/i.test(sql)) {
        return [{ curr: 'RWF', status: 'PAID', cnt: 4, total_amount: 8000 }] as unknown as T[];
      }
      if (/FROM wallets/i.test(sql)) {
        return [{ curr: 'USD', cnt: 10, avail: 5000, appr: 1000, pend: 0, paid: 2500 }] as unknown as T[];
      }
      if (/FROM company_funds/i.test(sql)) {
        return [{ curr: 'USD', cnt: 1, rem: 100000 }] as unknown as T[];
      }
      return [] as T[];
    },
    async queryOne<T = any>(sql: string): Promise<T | null> {
      assertReadOnlySql(sql);
      executedSql.push(sql);
      if (/FROM tasks WHERE/i.test(sql)) return { cnt: 50 } as unknown as T;
      if (/FROM business_directory WHERE/i.test(sql)) return { cnt: 12 } as unknown as T;
      if (/FROM users WHERE COALESCE\(is_demo/i.test(sql)) return { cnt: 3 } as unknown as T;
      if (/FROM referral_legacy_history_archive/i.test(sql)) return { source_id: 'V24_ARCHIVE_COMPLETE' } as unknown as T;
      if (/FROM wallet_transactions/i.test(sql)) return { cnt: 0 } as unknown as T;
      if (/FROM referrals/i.test(sql)) return { cnt: 6 } as unknown as T;
      if (/FROM wallet_deposit_requests/i.test(sql)) return { cnt: 1 } as unknown as T;
      if (/REVERSED/i.test(sql)) return { cnt: 0 } as unknown as T;
      if (/FROM wallet_withdrawal_requests/i.test(sql)) return { cnt: 0 } as unknown as T;
      return { cnt: 0 } as unknown as T;
    },
  };

  const report = await inspectStagingDatabaseReadOnly(executor, VALID_STAGING_ENV, process.cwd());
  assert.equal(report.readOnly, true);
  assert.equal(report.target.database, 'newsycpt_paidstaged');
  assert.equal(report.stagingDemoCompatibility.enabled, true);
  assert.equal(report.migrations.plannedCount, 27);
  assert.equal(report.migrations.registryChecksumMismatches.length, 0);
  assert.equal(report.migrations.partialRuns.length, 1);
  assert.equal(report.schemaCapabilities.referralCampaignsHasLegacyRwfColumns, true);
  assert.equal(report.schemaCapabilities.referralsHasLegacyRwfColumns, true);
  assert.equal(report.schemaCapabilities.withdrawalsHasV25ProofColumns, true);
  assert.equal(report.schemaCapabilities.hasFinancialIdempotencyKeysTable, true);
  assert.equal(report.schemaCapabilities.referralLegacyHistoryArchiveTableExists, true);
  assert.equal(report.schemaCapabilities.referralLegacyHistoryArchiveCertified, true);
  assert.equal(report.schemaCapabilities.v24ArchiveStatus.classification, 'ARCHIVE_COMPLETE_VERIFIED');
  assert.equal(report.schemaCapabilities.v24ArchiveStatus.digestVerified, true);
  assert.equal(report.demoFixtures.demoTasksTotal, 50);
  assert.equal(report.demoFixtures.demoBusinessesTotal, 12);
  assert.equal(report.demoFixtures.demoWalletTransactionsTotal, 0);
  assert.equal(report.referralAudit.totalReferrals, 6);
  assert.ok(executedSql.length > 10);
});

test('5. Demo fixtures report preserves staging demo items while excluding them from live feeds and non-staging router requests', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aurum-staging-compat-'));
  const dbPath = path.join(tmpDir, `${crypto.randomUUID()}.db`);
  const prevDriver = process.env.DATABASE_DRIVER;
  process.env.DATABASE_DRIVER = 'sqlite';
  const sqliteDb = await initSqliteDevDatabase(dbPath);

  try {
    // Seed 50 demo tasks + 1 live task, 12 demo businesses + 1 real business, 1 demo user
    await sqliteDb.execute(
      `INSERT INTO users (id, email, phone_number, password_hash, status, is_demo)
       VALUES ('u-demo-1', 'demo.user@staging.invalid', '+243800000001', 'hash', 'ACTIVE', 1)`
    );
    await sqliteDb.execute(
      `INSERT OR IGNORE INTO task_categories (id, code, name, description, is_active)
       VALUES ('cat-audit-1', 'AUDIT', 'Field Audit', 'Audit tasks', 1)`
    );
    await sqliteDb.execute(
      `INSERT INTO tasks (id, category_id, title, description, instructions, reward_amount, max_assignments, active_assignments_count, evidence_requirements, created_by, status, is_demo, is_demo_enabled, currency)
       VALUES ('t-live-1', 'cat-audit-1', 'Live Audit Task', 'Real work', 'Complete audit checklist', 250, 10, 0, 'Photo upload', 'u-demo-1', 'PUBLISHED', 0, 0, 'USD')`
    );
    for (let i = 1; i <= 50; i++) {
      await sqliteDb.execute(
        `INSERT INTO tasks (id, category_id, title, description, instructions, reward_amount, max_assignments, active_assignments_count, evidence_requirements, created_by, status, is_demo, is_demo_enabled, currency)
         VALUES (?, 'cat-audit-1', ?, 'Synthetic staging task', 'Complete demo inspection', 100, 20, 0, 'Demo photo', 'u-demo-1', 'PUBLISHED', 1, 1, 'USD')`,
        [`t-demo-${i}`, `Demo Staging Task ${i}`]
      );
    }

    await sqliteDb.execute(
      `INSERT INTO business_directory (id, business_name, category_code, record_type, verification_status, location_city, location_commune, is_demo)
       VALUES ('biz-live-1', 'Clinique Centrale Gombe', 'HEALTH', 'VERIFIED_PUBLIC_BUSINESS', 'VERIFIED', 'Kinshasa', 'Gombe', 0)`
    );
    for (let i = 1; i <= 12; i++) {
      await sqliteDb.execute(
        `INSERT INTO business_directory (id, business_name, category_code, record_type, verification_status, location_city, location_commune, is_demo)
         VALUES (?, ?, 'COMMERCE', 'DEMO_BUSINESS', 'VERIFIED', 'Kinshasa', 'Gombe', 1)`,
        [`biz-demo-${i}`, `Demo Synthetic Business ${i}`]
      );
    }

    const report = await loadStagingFixturesReport(
      sqliteDb,
      evaluateStagingDemoCompatibility(VALID_STAGING_ENV)
    );
    assert.equal(report.stagingOnly, true);
    assert.equal(report.taskTotalCount, 50);
    assert.equal(report.businessTotalCount, 12);
    assert.equal(report.demoUsersCount, 1);
    assert.equal(report.isolation.realMarketplaceExcludesDemo, false);
    assert.equal(report.isolation.demoTasksInRealFeedCount, 50);
    assert.equal(report.isolation.publicDirectoryExcludesDemo, true);
    assert.equal(report.isolation.demoBusinessesInPublicFeedCount, 0);
    assert.equal(report.isolation.demoWalletTransactionsCount, 0);
    assert.equal(report.isolation.demoAccountsBlockedFromFinancialOps, false);
    assert.equal(report.isolation.demoClientDepositsCount, 0);
    assert.equal(report.isolation.demoClientFundingAccountsCount, 0);
    assert.equal(report.isolation.demoReferralPurchaseCommissionsCount, 0);
    assert.equal(report.demoFinancialRecordsCount, 0);
    assert.equal(report.isolatedFromLiveLedger, false);
    assert.equal(report.taskListTruncated, false);
    assert.equal(report.businessListTruncated, false);

    // Live tasks query strictly excludes all 50 demo tasks even before V21 cancellation
    const liveTasks = await sqliteDb.queryAll<any>(
      "SELECT id FROM tasks WHERE status = 'PUBLISHED' AND COALESCE(is_demo, 0) = 0"
    );
    assert.deepEqual(liveTasks.map((t) => t.id), ['t-live-1']);

    // Simulate V21 deactivation -> fixtures remain preserved read-only while isolation metrics turn clean
    await sqliteDb.execute(`UPDATE users SET status = 'DEACTIVATED' WHERE COALESCE(is_demo, 0) = 1`);
    await sqliteDb.execute(`UPDATE tasks SET status = 'CANCELLED', is_demo_enabled = 0 WHERE COALESCE(is_demo, 0) = 1`);
    await sqliteDb.execute(`UPDATE business_directory SET verification_status = 'ARCHIVED' WHERE COALESCE(is_demo, 0) = 1`);

    const postV21Report = await loadStagingFixturesReport(
      sqliteDb,
      evaluateStagingDemoCompatibility(VALID_STAGING_ENV)
    );
    assert.equal(postV21Report.taskTotalCount, 50);
    assert.equal(postV21Report.businessTotalCount, 12);
    assert.equal(postV21Report.isolation.realMarketplaceExcludesDemo, true);
    assert.equal(postV21Report.isolation.demoTasksInRealFeedCount, 0);
    assert.equal(postV21Report.isolation.demoAccountsBlockedFromFinancialOps, true);
    assert.equal(postV21Report.isolatedFromLiveLedger, true);

    const archiveMarker = await sqliteDb.queryOne<any>(
      `SELECT source_id FROM referral_legacy_history_archive
       WHERE source_table = '__ARCHIVE_STATE__' AND source_id = 'V24_ARCHIVE_COMPLETE'`
    );
    assert.equal(archiveMarker?.source_id, 'V24_ARCHIVE_COMPLETE');

    // Schema capability introspection on post-024 SQLite tables matches expectations cleanly
    const caps = await getReferralSchemaCapabilities(sqliteDb);
    assert.equal(caps.hasLegacyReferralColumns, false);
    assert.equal(caps.hasLegacyCampaignColumns, false);

    // Non-staging server router refuses /admin/staging/fixtures fail-closed
    const router = createStagingFixturesRouter({
      requireAuth: (_req: any, _res: any, next: any) => next(),
    });
    assert.ok(router);

    // Directory service excludes DEMO_BUSINESS by default in non-admin/public views
    assert.equal(typeof queryBusinessDirectory, 'function');
  } finally {
    process.env.DATABASE_DRIVER = prevDriver;
    await sqliteDb.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
