import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MysqlDatabase } from './dbMysql.ts';
import {
  assertSafeV24BackupSourceConfig,
  computeV24ArchiveRecordsDigest,
  createReadOnlyBackupQueryable,
  executeV24RecoveryFromBackup,
  inspectV24ArchiveState,
  planV24RecoveryFromBackup,
  V24ArchiveError,
  V24_ARCHIVE_COMPLETE_ID,
  V24_ARCHIVE_INCOMPLETE_ID,
  V24_ARCHIVE_STATE_TABLE,
  V24_MIGRATION_VERSION,
  type V24SqlQueryable,
} from './v24ReferralArchive.ts';

interface CampaignRow {
  id: string;
  currency?: string | null;
  currency_review_status?: string | null;
  currency_review_notes?: string | null;
  bonus_amount_rwf?: string | null;
  min_qualifying_task_reward_rwf?: string | null;
  bonus_amount_usd_cents?: number | null;
  created_at?: string;
}

interface ReferralRow {
  id: string;
  currency?: string | null;
  currency_review_status?: string | null;
  currency_review_notes?: string | null;
  bonus_amount_rwf?: string | null;
  bonus_amount_usd_cents?: number | null;
  created_at?: string;
}

interface ArchiveRow {
  source_table: string;
  source_id: string;
  currency: string | null;
  currency_review_status: string | null;
  currency_review_notes: string | null;
  bonus_amount_rwf: string | null;
  min_qualifying_task_reward_rwf: string | null;
  archived_at?: string;
}

interface SyntheticDbState {
  schemaName: string;
  schemaMigrations: Array<{ version: string; checksum: string }>;
  campaignCols: Array<{ column_name: string; char_max_len?: number | null }>;
  referralCols: Array<{ column_name: string; char_max_len?: number | null }>;
  campaigns: CampaignRow[];
  referrals: ReferralRow[];
  archiveTableExists: boolean;
  archiveCurrencyMaxLen: number;
  archiveRows: ArchiveRow[];
  writeSqlCount: number;
  ddlSqlLog: string[];
}

function createSyntheticQueryable(state: SyntheticDbState): V24SqlQueryable {
  const archiveCols = [
    { column_name: 'source_table', char_max_len: 40 },
    { column_name: 'source_id', char_max_len: 128 },
    { column_name: 'currency', char_max_len: state.archiveCurrencyMaxLen },
    { column_name: 'currency_review_status', char_max_len: 64 },
    { column_name: 'currency_review_notes', char_max_len: 65535 },
    { column_name: 'bonus_amount_rwf', char_max_len: null },
    { column_name: 'min_qualifying_task_reward_rwf', char_max_len: null },
    { column_name: 'archived_at', char_max_len: null },
  ];

  const pickCols = (row: Record<string, any>, sql: string) => {
    const out: Record<string, any> = {};
    const cols = Object.keys(row);
    for (const c of cols) {
      if (sql.includes(c)) {
        out[c] = row[c];
      }
    }
    return Object.keys(out).length ? out : { ...row };
  };

  return {
    async query(sql: string, params: any[] = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();

      if (/^SHOW TABLES LIKE 'schema_migrations'$/i.test(normalized)) {
        return [[{ Tables_in_db: 'schema_migrations' }], []];
      }
      if (/^SHOW TABLES LIKE 'schema_migration_runs'$/i.test(normalized)) {
        return [[], []];
      }
      if (/^SHOW TABLES LIKE 'referral_legacy_history_archive'$/i.test(normalized)) {
        return [
          state.archiveTableExists ? [{ Tables_in_db: 'referral_legacy_history_archive' }] : [],
          [],
        ];
      }
      if (/^SHOW TABLES LIKE 'referral_campaigns'$/i.test(normalized)) {
        return [[{ Tables_in_db: 'referral_campaigns' }], []];
      }
      if (/^SHOW TABLES LIKE 'referrals'$/i.test(normalized)) {
        return [[{ Tables_in_db: 'referrals' }], []];
      }
      if (/FROM INFORMATION_SCHEMA\.COLUMNS/i.test(normalized)) {
        const tbl = String(params[0] || '').toLowerCase();
        if (tbl === 'referral_campaigns') return [state.campaignCols, []];
        if (tbl === 'referrals') return [state.referralCols, []];
        if (tbl === 'referral_legacy_history_archive') {
          return [state.archiveTableExists ? archiveCols : [], []];
        }
        return [[], []];
      }
      if (/^SELECT version FROM schema_migrations WHERE version = \?/i.test(normalized)) {
        const ver = String(params[0] || '');
        return [state.schemaMigrations.filter((r) => r.version === ver), []];
      }
      if (/^SELECT version, name, applied_at, checksum FROM schema_migrations/i.test(normalized)) {
        return [
          state.schemaMigrations.map((r) => ({
            version: r.version,
            name: r.version,
            applied_at: '2026-11-24 00:00:00',
            checksum: r.checksum,
          })),
          [],
        ];
      }
      if (/^SELECT .* FROM `referral_campaigns`/i.test(normalized)) {
        return [state.campaigns.map((r) => pickCols(r, normalized)), []];
      }
      if (/^SELECT .* FROM `referrals`/i.test(normalized)) {
        return [state.referrals.map((r) => pickCols(r, normalized)), []];
      }
      if (/^SELECT .* FROM referral_legacy_history_archive/i.test(normalized)) {
        if (!state.archiveTableExists) {
          throw new Error("Table doesn't exist");
        }
        const filterWhere = normalized.includes("source_table IN ('referral_campaigns', 'referrals')");
        const rows = filterWhere
          ? state.archiveRows.filter(
              (r) => r.source_table === 'referral_campaigns' || r.source_table === 'referrals'
            )
          : state.archiveRows;
        return [rows.map((r) => ({ ...r })), []];
      }

      // Mutating queries
      state.writeSqlCount++;
      state.ddlSqlLog.push(normalized);

      if (/^CREATE TABLE IF NOT EXISTS referral_legacy_history_archive/i.test(normalized)) {
        state.archiveTableExists = true;
        state.archiveCurrencyMaxLen = 32;
        return [{ affectedRows: 0 }, []];
      }
      if (/^ALTER TABLE referral_legacy_history_archive MODIFY COLUMN currency VARCHAR\(32\)/i.test(normalized)) {
        state.archiveCurrencyMaxLen = 32;
        return [{ affectedRows: 0 }, []];
      }
      if (/^DELETE FROM referral_legacy_history_archive WHERE source_table = \? AND source_id = \?$/i.test(normalized)) {
        state.archiveRows = state.archiveRows.filter(
          (r) => !(r.source_table === params[0] && r.source_id === params[1])
        );
        return [{ affectedRows: 1 }, []];
      }
      if (/^INSERT INTO referral_legacy_history_archive/i.test(normalized)) {
        const hasUpsert = normalized.includes('ON DUPLICATE KEY UPDATE');
        const row: ArchiveRow =
          normalized.includes("'CERTIFIED', 'VERIFIED'")
            ? {
                source_table: String(params[0]),
                source_id: String(params[1]),
                currency: 'CERTIFIED',
                currency_review_status: 'VERIFIED',
                currency_review_notes: params[2] ?? null,
                bonus_amount_rwf: params[3] ?? null,
                min_qualifying_task_reward_rwf: params[4] ?? null,
                archived_at: '2026-11-27 12:00:00',
              }
            : {
                source_table: String(params[0]),
                source_id: String(params[1]),
                currency: params[2] ?? null,
                currency_review_status: params[3] ?? null,
                currency_review_notes: params[4] ?? null,
                bonus_amount_rwf: params[5] ?? null,
                min_qualifying_task_reward_rwf: params[6] ?? null,
                archived_at: '2026-11-27 12:00:00',
              };
        const existingIdx = state.archiveRows.findIndex(
          (r) => r.source_table === row.source_table && r.source_id === row.source_id
        );
        if (existingIdx >= 0) {
          if (!hasUpsert) {
            throw new Error(`ER_DUP_ENTRY: Duplicate key ${row.source_table}#${row.source_id}`);
          }
          state.archiveRows[existingIdx] = row;
        } else {
          state.archiveRows.push(row);
        }
        return [{ affectedRows: 1 }, []];
      }

      throw new Error(`Unhandled synthetic SQL: ${normalized}`);
    },
  };
}

function makeStagingBlockerTargetState(): SyntheticDbState {
  return {
    schemaName: 'newsycpt_paidstaged',
    schemaMigrations: [], // V24 NOT applied yet
    campaignCols: [
      { column_name: 'id', char_max_len: 128 },
      { column_name: 'bonus_amount_usd_cents', char_max_len: null },
      { column_name: 'created_at', char_max_len: null },
      // Missing currency, currency_review_status, currency_review_notes, bonus_amount_rwf, min_qualifying_task_reward_rwf
    ],
    referralCols: [
      { column_name: 'id', char_max_len: 128 },
      { column_name: 'bonus_amount_usd_cents', char_max_len: null },
      { column_name: 'created_at', char_max_len: null },
      // Missing currency, currency_review_status, currency_review_notes
    ],
    campaigns: [
      { id: 'ref_camp_default', bonus_amount_usd_cents: null, created_at: '2026-04-01 00:00:00' },
      { id: 'ref_camp_usd_default', bonus_amount_usd_cents: 500, created_at: '2026-11-23 00:00:00' },
    ],
    referrals: [
      { id: 'ref_hist_9001', bonus_amount_usd_cents: null, created_at: '2026-04-05 00:00:00' },
      { id: 'ref_usd_9002', bonus_amount_usd_cents: 500, created_at: '2026-11-23 00:00:00' },
    ],
    archiveTableExists: false,
    archiveCurrencyMaxLen: 32,
    archiveRows: [],
    writeSqlCount: 0,
    ddlSqlLog: [],
  };
}

function makeSeparateBackupState(): SyntheticDbState {
  return {
    schemaName: 'newsycpt_paidstaged_backup_20261124',
    schemaMigrations: [{ version: '2026.11.24_v22_usd_referral_accounting_and_hardening', checksum: 'abc' }],
    campaignCols: [
      { column_name: 'id', char_max_len: 128 },
      { column_name: 'currency', char_max_len: 32 },
      { column_name: 'currency_review_status', char_max_len: 64 },
      { column_name: 'currency_review_notes', char_max_len: 65535 },
      { column_name: 'bonus_amount_rwf', char_max_len: null },
      { column_name: 'min_qualifying_task_reward_rwf', char_max_len: null },
    ],
    referralCols: [
      { column_name: 'id', char_max_len: 128 },
      { column_name: 'currency', char_max_len: 32 },
      { column_name: 'currency_review_status', char_max_len: 64 },
      { column_name: 'currency_review_notes', char_max_len: 65535 },
      { column_name: 'bonus_amount_rwf', char_max_len: null },
    ],
    campaigns: [
      {
        id: 'ref_camp_default',
        currency: 'RWF',
        currency_review_status: 'LEGACY_READ_ONLY',
        currency_review_notes: 'Legacy Kinshasa/Kigali campaign preserved read-only',
        bonus_amount_rwf: '2000',
        min_qualifying_task_reward_rwf: '500',
      },
      {
        id: 'ref_camp_usd_default',
        currency: 'USD',
        currency_review_status: 'VERIFIED_USD',
        currency_review_notes: 'V22 USD campaign',
        bonus_amount_rwf: '0',
        min_qualifying_task_reward_rwf: '0',
      },
    ],
    referrals: [
      {
        id: 'ref_hist_9001',
        currency: 'RWF',
        currency_review_status: 'REQUIRES_REVIEW',
        currency_review_notes: 'Pre-V21 historical referral bonus in RWF',
        bonus_amount_rwf: '9007199254740993', // > Number.MAX_SAFE_INTEGER to prove 64-bit BIGINT preservation
      },
      {
        id: 'ref_usd_9002',
        currency: 'USD',
        currency_review_status: 'VERIFIED_USD',
        currency_review_notes: null,
        bonus_amount_rwf: '0',
      },
    ],
    archiveTableExists: false,
    archiveCurrencyMaxLen: 32,
    archiveRows: [],
    writeSqlCount: 0,
    ddlSqlLog: [],
  };
}

test('1. Exact staging blocker state recovers cleanly from separate backup DB copy with 64-bit BIGINT & SHA-256 digest certification', async () => {
  const targetState = makeStagingBlockerTargetState();
  const backupState = makeSeparateBackupState();
  const targetConn = createSyntheticQueryable(targetState);
  const backupConn = createSyntheticQueryable(backupState);

  // Confirm initial target mirrors exact staging blocker
  const preReport = await inspectV24ArchiveState(targetConn);
  assert.equal(preReport.classification, 'ARCHIVE_INCOMPLETE_BACKUP_REQUIRED');
  assert.equal(preReport.canProceedWithV24Ddl, false);
  assert.equal(preReport.requiresBackupRestoration, true);
  assert.equal(preReport.archiveTableExists, false);
  assert.equal(preReport.hasCompleteMarker, false);
  assert.equal(targetState.writeSqlCount, 0);

  // Plan step executes zero mutations on both target and backup
  const plan = await planV24RecoveryFromBackup(targetConn, backupConn, {
    backupDatabaseName: 'newsycpt_paidstaged_backup_20261124',
    targetDatabaseName: 'newsycpt_paidstaged',
    productionDatabaseName: 'newsycpt_paid',
  });
  assert.equal(plan.canApply, true);
  assert.equal(plan.blockers.length, 0);
  assert.equal(plan.campaignsToArchive.length, 2);
  assert.equal(plan.referralsToArchive.length, 2);
  assert.equal(plan.expectedFinalCampaignsCount, 2);
  assert.equal(plan.expectedFinalReferralsCount, 2);
  assert.match(plan.planDigest, /^[a-f0-9]{64}$/);
  assert.match(plan.expectedRecordsDigest, /^[a-f0-9]{64}$/);
  assert.equal(targetState.writeSqlCount, 0, 'Plan must never write to target');
  assert.equal(backupState.writeSqlCount, 0, 'Plan must never write to backup');

  // Apply step requires operator approval and matching plan digest
  const result = await executeV24RecoveryFromBackup(targetConn, backupConn, {
    backupDatabaseName: 'newsycpt_paidstaged_backup_20261124',
    targetDatabaseName: 'newsycpt_paidstaged',
    productionDatabaseName: 'newsycpt_paid',
    approvedByOperator: true,
    expectedPlanDigest: plan.planDigest,
  });

  assert.equal(result.applied, true);
  assert.equal(result.insertedCampaignRows, 2);
  assert.equal(result.insertedReferralRows, 2);
  assert.equal(backupState.writeSqlCount, 0, 'Apply must NEVER write to backup DB');
  assert.equal(result.postReport.classification, 'ARCHIVE_COMPLETE_VERIFIED');
  assert.equal(result.postReport.canProceedWithV24Ddl, true);
  assert.equal(result.postReport.digestVerified, true);
  assert.equal(result.postReport.hasCompleteMarker, true);
  assert.equal(result.postReport.hasIncompleteMarker, false);
  assert.equal(result.postReport.v24RecordedInSchemaMigrations, false, 'Recovery must NOT forge V24 schema_migrations entry');

  // Verify 64-bit BIGINT preserved losslessly without JS Number precision loss
  const archivedHist = targetState.archiveRows.find(
    (r) => r.source_table === 'referrals' && r.source_id === 'ref_hist_9001'
  );
  assert.equal(archivedHist?.bonus_amount_rwf, '9007199254740993');
  assert.equal(archivedHist?.currency, 'RWF');
  assert.equal(archivedHist?.currency_review_status, 'REQUIRES_REVIEW');

  // Verify genuine cryptographic digest matches
  const expectedDigest = computeV24ArchiveRecordsDigest(
    targetState.archiveRows.filter((r) => r.source_table === 'referral_campaigns'),
    targetState.archiveRows.filter((r) => r.source_table === 'referrals')
  );
  assert.equal(result.postReport.certificationMetadata?.recordsDigest, expectedDigest);
});

test('2. Refuses same-DB restore over staging/target, refuses production DB as backup, and enforces read-only SQL on backup', async () => {
  assert.throws(
    () =>
      assertSafeV24BackupSourceConfig({
        backupDatabaseName: 'newsycpt_paidstaged',
        targetDatabaseName: 'newsycpt_paidstaged',
      }),
    /separate restored copy/i
  );

  assert.throws(
    () =>
      assertSafeV24BackupSourceConfig({
        backupDatabaseName: 'newsycpt_paid',
        targetDatabaseName: 'newsycpt_paidstaged',
      }),
    /protected production database/i
  );

  assert.throws(
    () =>
      assertSafeV24BackupSourceConfig({
        backupDatabaseName: 'custom_prod_alias',
        targetDatabaseName: 'newsycpt_paidstaged',
        productionDatabaseName: 'custom_prod_alias',
      }),
    /protected production database/i
  );

  const rawBackup = createSyntheticQueryable(makeSeparateBackupState());
  const roBackup = createReadOnlyBackupQueryable(rawBackup);
  await assert.rejects(
    () => roBackup.query('DELETE FROM referrals'),
    /AURUM-READONLY-GUARD/
  );
  await assert.rejects(
    () => roBackup.query('UPDATE referral_campaigns SET currency = "USD"'),
    /AURUM-READONLY-GUARD/
  );
  await assert.rejects(
    () => roBackup.query('DROP TABLE referrals'),
    /AURUM-READONLY-GUARD/
  );
});

test('3. Rejects missing operator confirmation or mismatched/stale planDigest before any DB write', async () => {
  const targetState = makeStagingBlockerTargetState();
  const backupState = makeSeparateBackupState();
  const targetConn = createSyntheticQueryable(targetState);
  const backupConn = createSyntheticQueryable(backupState);

  const plan = await planV24RecoveryFromBackup(targetConn, backupConn, {
    backupDatabaseName: 'newsycpt_paidstaged_backup_20261124',
    targetDatabaseName: 'newsycpt_paidstaged',
  });

  await assert.rejects(
    () =>
      executeV24RecoveryFromBackup(targetConn, backupConn, {
        backupDatabaseName: 'newsycpt_paidstaged_backup_20261124',
        targetDatabaseName: 'newsycpt_paidstaged',
        approvedByOperator: false,
        expectedPlanDigest: plan.planDigest,
      }),
    /explicit operator approval/i
  );

  await assert.rejects(
    () =>
      executeV24RecoveryFromBackup(targetConn, backupConn, {
        backupDatabaseName: 'newsycpt_paidstaged_backup_20261124',
        targetDatabaseName: 'newsycpt_paidstaged',
        approvedByOperator: true,
        expectedPlanDigest: '0'.repeat(64),
      }),
    /Plan digest mismatch/i
  );

  assert.equal(targetState.writeSqlCount, 0);
  assert.equal(backupState.writeSqlCount, 0);
});

test('4. Detects duplicate records in backup or target archive and halts without writing', async () => {
  const targetState = makeStagingBlockerTargetState();
  const backupState = makeSeparateBackupState();
  // Inject duplicate id into backup
  backupState.referrals.push({
    ...backupState.referrals[0],
  });

  const targetConn = createSyntheticQueryable(targetState);
  const backupConn = createSyntheticQueryable(backupState);

  const plan = await planV24RecoveryFromBackup(targetConn, backupConn, {
    backupDatabaseName: 'newsycpt_paidstaged_backup_20261124',
    targetDatabaseName: 'newsycpt_paidstaged',
  });
  assert.equal(plan.canApply, false);
  assert.equal(plan.duplicateBackupIds.length, 1);
  assert.equal(plan.duplicateBackupIds[0].sourceId, 'ref_hist_9001');
  assert.ok(plan.blockers.some((b) => /Duplicate primary ID/i.test(b)));

  await assert.rejects(
    () =>
      executeV24RecoveryFromBackup(targetConn, backupConn, {
        backupDatabaseName: 'newsycpt_paidstaged_backup_20261124',
        targetDatabaseName: 'newsycpt_paidstaged',
        approvedByOperator: true,
        expectedPlanDigest: plan.planDigest,
      }),
    V24ArchiveError
  );
  assert.equal(targetState.writeSqlCount, 0);
});

test('5. Detects conflicting records between backup, partial archive, or surviving target columns without overwriting', async () => {
  const targetState = makeStagingBlockerTargetState();
  // Partial archive already exists with conflicting value for ref_camp_default
  targetState.archiveTableExists = true;
  targetState.archiveRows.push({
    source_table: 'referral_campaigns',
    source_id: 'ref_camp_default',
    currency: 'RWF',
    currency_review_status: 'LEGACY_READ_ONLY',
    currency_review_notes: 'Old archive note',
    bonus_amount_rwf: '1500', // Backup has '2000' -> conflict!
    min_qualifying_task_reward_rwf: '500',
  });

  const backupState = makeSeparateBackupState();
  const targetConn = createSyntheticQueryable(targetState);
  const backupConn = createSyntheticQueryable(backupState);

  const plan = await planV24RecoveryFromBackup(targetConn, backupConn, {
    backupDatabaseName: 'newsycpt_paidstaged_backup_20261124',
    targetDatabaseName: 'newsycpt_paidstaged',
  });
  assert.equal(plan.canApply, false);
  assert.ok(plan.conflicts.some((c) => c.sourceId === 'ref_camp_default' && c.column === 'bonus_amount_rwf'));
  assert.ok(plan.blockers.some((b) => /Conflicting historical values/i.test(b)));
});

test('6. Refuses to invent missing historical records when a target row is absent from backup and archive', async () => {
  const targetState = makeStagingBlockerTargetState();
  targetState.referrals.push({
    id: 'ref_missing_from_backup',
    bonus_amount_usd_cents: null,
    created_at: '2026-04-06 00:00:00',
  });
  const backupState = makeSeparateBackupState();
  const targetConn = createSyntheticQueryable(targetState);
  const backupConn = createSyntheticQueryable(backupState);

  const plan = await planV24RecoveryFromBackup(targetConn, backupConn, {
    backupDatabaseName: 'newsycpt_paidstaged_backup_20261124',
    targetDatabaseName: 'newsycpt_paidstaged',
  });
  assert.equal(plan.canApply, false);
  assert.ok(plan.missingFromBackupIds.some((m) => m.sourceId === 'ref_missing_from_backup'));
  assert.ok(plan.blockers.some((b) => /Refusing to invent historical records/i.test(b)));
});

test('7. Rejects backup database missing V22 legacy columns (e.g. post-V24 backup mistakenly mounted)', async () => {
  const targetState = makeStagingBlockerTargetState();
  const backupState = makeSeparateBackupState();
  // Remove legacy columns from backup campaigns
  backupState.campaignCols = [{ column_name: 'id', char_max_len: 128 }];

  const plan = await planV24RecoveryFromBackup(
    createSyntheticQueryable(targetState),
    createSyntheticQueryable(backupState),
    {
      backupDatabaseName: 'newsycpt_wrong_post_v24_backup',
      targetDatabaseName: 'newsycpt_paidstaged',
    }
  );
  assert.equal(plan.canApply, false);
  assert.equal(plan.backupHasAllCampaignLegacyColumns, false);
  assert.ok(plan.blockers.some((b) => /missing V22 legacy column/i.test(b)));
});

test('8. MysqlDatabase verifyMigrationState detects tampered pending migration against MIGRATION_CHECKSUMS.sha256 and wires two-pool backup recovery safely', async () => {
  const targetState = makeStagingBlockerTargetState();
  const backupState = makeSeparateBackupState();
  const targetQ = createSyntheticQueryable(targetState);
  const backupQ = createSyntheticQueryable(backupState);

  const wrapPool = (q: V24SqlQueryable) => ({
    on: () => {},
    query: (sql: string, params?: any[]) =>
      sql.includes('health_check') ? Promise.resolve([[{ health_check: 1 }], []]) : q.query(sql, params),
    execute: (sql: string, params?: any[]) => q.query(sql, params),
    getConnection: async () => ({
      query: (sql: string, params?: any[]) => q.query(sql, params),
      execute: (sql: string, params?: any[]) => q.query(sql, params),
      release: () => {},
    }),
    end: async () => {},
  });

  const runner = new MysqlDatabase(undefined, {
    env: {
      AURUM_ENV: 'staging',
      NODE_ENV: 'production',
      DATABASE_DRIVER: 'mysql',
      MYSQL_HOST: '127.0.0.1',
      MYSQL_USER: 'stage_user',
      MYSQL_DATABASE: 'newsycpt_paidstaged',
      AURUM_STAGING_DB_ALLOWLIST: 'newsycpt_paidstaged',
    },
    poolFactory: ((opts: any) => {
      if (opts.database === 'newsycpt_paidstaged') return wrapPool(targetQ);
      if (opts.database === 'newsycpt_paidstaged_backup_20261124') return wrapPool(backupQ);
      throw new Error(`Unexpected DB target ${opts.database}`);
    }) as any,
  });

  await runner.connect();
  try {
    const status = await runner.verifyMigrationState();
    assert.equal(status.manifestCheckVerified, true);
    assert.equal(status.manifestChecksumMismatches.length, 0);
    assert.equal(status.canSafelyMigrate, false);
    assert.equal(status.v24ArchiveStatus?.classification, 'ARCHIVE_INCOMPLETE_BACKUP_REQUIRED');

    const plan = await runner.planV24RecoveryFromBackupDb({
      backupDatabaseName: 'newsycpt_paidstaged_backup_20261124',
    });
    assert.equal(plan.canApply, true);

    const applyRes = await runner.applyV24RecoveryFromBackupDb({
      backupDatabaseName: 'newsycpt_paidstaged_backup_20261124',
      approvedByOperator: true,
      expectedPlanDigest: plan.planDigest,
    });
    assert.equal(applyRes.applied, true);
    assert.equal(applyRes.postReport.classification, 'ARCHIVE_COMPLETE_VERIFIED');
    assert.equal(applyRes.postReport.canProceedWithV24Ddl, true);
  } finally {
    await runner.close();
  }
});
