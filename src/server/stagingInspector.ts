import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import mysql from 'mysql2/promise';
import {
  assertReadOnlySql,
  assertSafeStagingTarget,
  evaluateStagingDemoCompatibility,
} from './stagingCompatibility.ts';
import { MysqlDatabase } from './dbMysql.ts';
import {
  inspectV24ArchiveState,
  type V24ArchiveInspectionReport,
  type V24SqlQueryable,
} from './v24ReferralArchive.ts';

export interface ReadOnlyQueryExecutor {
  queryAll<T = any>(sql: string, params?: any[]): Promise<T[]>;
  queryOne<T = any>(sql: string, params?: any[]): Promise<T | null>;
}

export interface StagingInspectionReport {
  readOnly: true;
  inspectedAt: string;
  target: {
    aurumEnv: string;
    host: string;
    port: number;
    database: string;
  };
  stagingDemoCompatibility: ReturnType<typeof evaluateStagingDemoCompatibility>;
  migrations: {
    schemaMigrationsExists: boolean;
    schemaMigrationRunsExists: boolean;
    plannedCount: number;
    appliedCount: number;
    pendingVersions: string[];
    checksumMismatches: Array<{ version: string; recorded: string; current: string }>;
    registryChecksumMismatches: Array<{ file: string; expected: string; actual: string }>;
    partialRuns: Array<{ version: string; status: string; lastStatementIndex: number; errorMessage: string | null }>;
  };
  schemaCapabilities: {
    referralCampaignsHasLegacyRwfColumns: boolean;
    referralsHasLegacyRwfColumns: boolean;
    referralCampaignsColumns: string[];
    referralsColumns: string[];
    referralLegacyHistoryArchiveTableExists: boolean;
    referralLegacyHistoryArchiveCertified: boolean;
    v24FreshInstallVerified: boolean;
    v24ArchiveStatus: V24ArchiveInspectionReport;
    withdrawalsHasV25ProofColumns: boolean;
    hasFinancialIdempotencyKeysTable: boolean;
  };
  demoFixtures: {
    demoTasksTotal: number;
    demoTasksByStatus: Array<{ status: string; count: number }>;
    demoBusinessesTotal: number;
    demoBusinessesByType: Array<{ recordType: string; verificationStatus: string; count: number }>;
    demoUsersTotal: number;
    demoWalletTransactionsTotal: number;
  };
  referralAudit: {
    totalReferrals: number;
    byCurrency: Array<{ currency: string; count: number }>;
    reviewStatusBreakdown: Array<{ reviewStatus: string; count: number }>;
    campaigns: Array<{ id: string; code: string; currency: string; isActive: boolean; bonusUsdCents: number | null; bonusRwf: number | null }>;
    rewardsByCurrencyAndStatus: Array<{ currency: string; status: string; count: number; totalAmount: number }>;
  };
  financialHealth: {
    walletsByCurrency: Array<{ currency: string; count: number; available: number; approved: number; pending: number; paid: number }>;
    pendingDepositsCount: number;
    pendingWithdrawalsCount: number;
    completedWithdrawalsWithoutV25Proof: number | null;
    companyFundsByCurrency: Array<{ currency: string; count: number; remaining: number }>;
  };
}

function loadChecksumsRegistry(appRoot: string): Map<string, string> {
  const manifestPath = path.resolve(appRoot, 'db', 'MIGRATION_CHECKSUMS.sha256');
  const map = new Map<string, string>();
  if (!fs.existsSync(manifestPath)) return map;
  const lines = fs.readFileSync(manifestPath, 'utf-8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = /^([a-f0-9]{64})\s+(.+)$/i.exec(trimmed);
    if (match) {
      map.set(match[2].trim(), match[1].toLowerCase());
    }
  }
  return map;
}

export async function inspectStagingDatabaseReadOnly(
  executor: ReadOnlyQueryExecutor,
  env: Record<string, string | undefined> = process.env,
  appRoot: string = process.cwd()
): Promise<StagingInspectionReport> {
  const cfg = assertSafeStagingTarget(env);
  const compat = evaluateStagingDemoCompatibility(env);

  const safeQueryAll = async <T = any>(sql: string, params: any[] = []): Promise<T[]> => {
    assertReadOnlySql(sql);
    return executor.queryAll<T>(sql, params);
  };
  const safeQueryOne = async <T = any>(sql: string, params: any[] = []): Promise<T | null> => {
    assertReadOnlySql(sql);
    return executor.queryOne<T>(sql, params);
  };

  // 1. Existing tables (read-only)
  const tableRows = await safeQueryAll<any>('SHOW TABLES');
  const existingTables = new Set(
    tableRows
      .map((r) => String(Object.values(r)[0] || '').trim().toLowerCase())
      .filter(Boolean)
  );

  const schemaMigrationsExists = existingTables.has('schema_migrations');
  const schemaMigrationRunsExists = existingTables.has('schema_migration_runs');
  const hasFinancialIdempotencyKeysTable = existingTables.has('financial_idempotency_keys');
  const referralLegacyHistoryArchiveTableExists = existingTables.has('referral_legacy_history_archive');

  // 2. Migration & checksum verification (strictly read-only, never creates tables)
  const plan = new MysqlDatabase(undefined, { env }).getMigrationPlan();
  const registry = loadChecksumsRegistry(appRoot);
  const registryChecksumMismatches: Array<{ file: string; expected: string; actual: string }> = [];

  const fileChecksums = new Map<string, string>();
  for (const step of plan) {
    const relPath = step.relativeParts.join('/');
    const absPath = path.resolve(appRoot, ...step.relativeParts);
    if (!fs.existsSync(absPath)) continue;
    const actualHash = crypto.createHash('sha256').update(fs.readFileSync(absPath, 'utf-8')).digest('hex');
    fileChecksums.set(step.version, actualHash);
    const expectedHash = registry.get(relPath);
    if (expectedHash && expectedHash !== actualHash) {
      registryChecksumMismatches.push({ file: relPath, expected: expectedHash, actual: actualHash });
    }
  }

  let appliedRows: Array<{ version: string; checksum: string | null }> = [];
  if (schemaMigrationsExists) {
    appliedRows = await safeQueryAll('SELECT version, checksum FROM schema_migrations');
  }
  const appliedMap = new Map(appliedRows.map((r) => [String(r.version), r.checksum ? String(r.checksum).trim() : null]));

  const pendingVersions: string[] = [];
  const checksumMismatches: Array<{ version: string; recorded: string; current: string }> = [];
  for (const step of plan) {
    const currentHash = fileChecksums.get(step.version);
    if (!appliedMap.has(step.version)) {
      pendingVersions.push(step.version);
    } else {
      const recorded = appliedMap.get(step.version);
      if (recorded && currentHash && recorded !== currentHash) {
        checksumMismatches.push({ version: step.version, recorded, current: currentHash });
      }
    }
  }

  let partialRuns: Array<{ version: string; status: string; lastStatementIndex: number; errorMessage: string | null }> = [];
  if (schemaMigrationRunsExists) {
    const runs = await safeQueryAll<any>(
      "SELECT version, status, last_statement_index, error_message FROM schema_migration_runs WHERE status != 'COMPLETED'"
    );
    partialRuns = runs.map((r) => ({
      version: String(r.version),
      status: String(r.status),
      lastStatementIndex: Number(r.last_statement_index || 0),
      errorMessage: r.error_message ? String(r.error_message) : null,
    }));
  }

  // 3. Column introspection
  const readCols = async (tableName: string): Promise<string[]> => {
    if (!existingTables.has(tableName)) return [];
    const cols = await safeQueryAll<any>(
      `SELECT COLUMN_NAME AS col FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
       ORDER BY ORDINAL_POSITION ASC`,
      [tableName]
    );
    return cols.map((c) => String(c.col || c.COL || '').toLowerCase()).filter(Boolean);
  };

  const [referralCampaignsColumns, referralsColumns, withdrawalCols] = await Promise.all([
    readCols('referral_campaigns'),
    readCols('referrals'),
    readCols('wallet_withdrawal_requests'),
  ]);

  const refCampColSet = new Set(referralCampaignsColumns);
  const refColSet = new Set(referralsColumns);
  const wdColSet = new Set(withdrawalCols);

  const referralCampaignsHasLegacyRwfColumns =
    refCampColSet.has('bonus_amount_rwf') && refCampColSet.has('currency_review_status');
  const referralsHasLegacyRwfColumns =
    refColSet.has('bonus_amount_rwf') && refColSet.has('currency_review_status');
  const readOnlyQueryable: V24SqlQueryable = {
    async query(sql: string, params: any[] = []) {
      const rows = await safeQueryAll(sql, params);
      return [rows, []];
    },
  };
  const v24ArchiveStatus = await inspectV24ArchiveState(readOnlyQueryable);
  const referralLegacyHistoryArchiveCertified =
    v24ArchiveStatus.classification === 'ARCHIVE_COMPLETE_VERIFIED' ||
    v24ArchiveStatus.classification === 'V24_APPLIED_ARCHIVE_VERIFIED';
  const v24FreshInstallVerified =
    (v24ArchiveStatus.classification === 'FRESH_INSTALL_NO_HISTORICAL_RECORDS' ||
      v24ArchiveStatus.classification === 'V24_APPLIED_FRESH_INSTALL_VERIFIED') &&
    v24ArchiveStatus.freshInstallVerification.verified === true;

  const requiredV25ProofColumns = [
    'reversal_status',
    'reversal_submitted_by',
    'reversal_submitted_at',
    'reversal_verified_by',
    'reversal_verified_at',
    'reversal_verification_notes',
    'reversal_evidence_source',
    'reversal_evidence_reference',
    'reversal_evidence_file_path',
    'reversal_evidence_original_name',
    'reversal_evidence_mime_type',
    'reversal_evidence_size_bytes',
    'reversal_evidence_sha256',
    'reversal_reconciled_by',
    'reversal_reconciled_at',
    'reversal_reconciliation_notes',
    'reversed_at',
    'reversed_payout_tx_id',
  ];
  const withdrawalsHasV25ProofColumns = requiredV25ProofColumns.every((column) => wdColSet.has(column));

  // 4. Demo fixtures inventory
  const taskCols = new Set(await readCols('tasks'));
  const dirCols = new Set(await readCols('business_directory'));

  let demoTasksTotal = 0;
  let demoTasksByStatus: Array<{ status: string; count: number }> = [];
  if (taskCols.has('is_demo')) {
    const pred = taskCols.has('is_demo_enabled')
      ? 'COALESCE(is_demo, 0) = 1 OR COALESCE(is_demo_enabled, 0) = 1'
      : 'COALESCE(is_demo, 0) = 1';
    const row = await safeQueryOne<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM tasks WHERE ${pred}`);
    demoTasksTotal = Number(row?.cnt || 0);
    const statusRows = await safeQueryAll<any>(
      `SELECT COALESCE(status, 'UNKNOWN') AS status, COUNT(*) AS cnt FROM tasks WHERE ${pred} GROUP BY COALESCE(status, 'UNKNOWN')`
    );
    demoTasksByStatus = statusRows.map((r) => ({ status: String(r.status), count: Number(r.cnt || 0) }));
  }

  let demoBusinessesTotal = 0;
  let demoBusinessesByType: Array<{ recordType: string; verificationStatus: string; count: number }> = [];
  if (dirCols.size > 0 && (dirCols.has('is_demo') || dirCols.has('record_type'))) {
    const pred = dirCols.has('is_demo') && dirCols.has('record_type')
      ? "COALESCE(is_demo, 0) = 1 OR record_type = 'DEMO_BUSINESS'"
      : dirCols.has('is_demo')
      ? 'COALESCE(is_demo, 0) = 1'
      : "record_type = 'DEMO_BUSINESS'";
    const row = await safeQueryOne<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM business_directory WHERE ${pred}`);
    demoBusinessesTotal = Number(row?.cnt || 0);
    const byType = await safeQueryAll<any>(
      `SELECT ${dirCols.has('record_type') ? "COALESCE(record_type, 'DEMO_BUSINESS')" : "'DEMO_BUSINESS'"} AS record_type,
              COALESCE(verification_status, 'UNKNOWN') AS verification_status,
              COUNT(*) AS cnt
       FROM business_directory WHERE ${pred}
       GROUP BY record_type, COALESCE(verification_status, 'UNKNOWN')`
    );
    demoBusinessesByType = byType.map((r) => ({
      recordType: String(r.record_type),
      verificationStatus: String(r.verification_status),
      count: Number(r.cnt || 0),
    }));
  }

  const demoUsersRow = existingTables.has('users')
    ? await safeQueryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM users WHERE COALESCE(is_demo, 0) = 1')
    : { cnt: 0 };
  const demoWalletTxRow = existingTables.has('wallet_transactions') && existingTables.has('users')
    ? await safeQueryOne<{ cnt: number }>(
        'SELECT COUNT(*) AS cnt FROM wallet_transactions wt JOIN users u ON wt.user_id = u.id WHERE COALESCE(u.is_demo, 0) = 1'
      )
    : { cnt: 0 };

  // 5. Historical referral & currency breakdown
  const refTotalRow = existingTables.has('referrals')
    ? await safeQueryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM referrals')
    : { cnt: 0 };
  const refCurrRows = existingTables.has('referrals')
    ? await safeQueryAll<any>(
        `SELECT ${refColSet.has('currency') ? "UPPER(COALESCE(NULLIF(TRIM(currency), ''), 'UNSET'))" : "'PRE_022'"} AS curr,
                COUNT(*) AS cnt
         FROM referrals
         GROUP BY curr`
      )
    : [];
  const reviewRows = existingTables.has('referrals') && refColSet.has('currency_review_status')
    ? await safeQueryAll<any>(
        `SELECT COALESCE(NULLIF(TRIM(currency_review_status), ''), 'NULL') AS rev_status, COUNT(*) AS cnt
         FROM referrals GROUP BY rev_status`
      )
    : [];

  const campaignRows = existingTables.has('referral_campaigns')
    ? await safeQueryAll<any>('SELECT * FROM referral_campaigns ORDER BY id ASC')
    : [];
  const rewardsRows = existingTables.has('referral_rewards')
    ? await safeQueryAll<any>(
        `SELECT UPPER(COALESCE(currency, 'UNSET')) AS curr, status, COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total_amount
         FROM referral_rewards GROUP BY curr, status`
      )
    : [];

  // 6. Financial health summary (read-only)
  const walletRows = existingTables.has('wallets')
    ? await safeQueryAll<any>(
        `SELECT UPPER(COALESCE(currency, 'USD')) AS curr, COUNT(*) AS cnt,
                COALESCE(SUM(available_balance), 0) AS avail,
                COALESCE(SUM(approved_balance), 0) AS appr,
                COALESCE(SUM(pending_balance), 0) AS pend,
                COALESCE(SUM(total_paid_earnings), 0) AS paid
         FROM wallets GROUP BY curr`
      )
    : [];
  const pendingDepositsRow = existingTables.has('wallet_deposit_requests')
    ? await safeQueryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM wallet_deposit_requests WHERE status = 'PENDING_REVIEW'")
    : { cnt: 0 };
  const pendingWithdrawalsRow = existingTables.has('wallet_withdrawal_requests')
    ? await safeQueryOne<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM wallet_withdrawal_requests WHERE status IN ('PENDING_REVIEW', 'APPROVED')")
    : { cnt: 0 };
  const missingProofRow = existingTables.has('wallet_withdrawal_requests') && withdrawalsHasV25ProofColumns
    ? await safeQueryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM wallet_withdrawal_requests
         WHERE status = 'REVERSED'
           AND (
             reversal_verified_by IS NULL
             OR COALESCE(reversal_evidence_source, '') != 'MANUALLY_VERIFIED_EVIDENCE'
             OR COALESCE(TRIM(reversal_evidence_reference), '') = ''
             OR COALESCE(TRIM(reversal_evidence_file_path), '') = ''
             OR COALESCE(TRIM(reversal_evidence_sha256), '') = ''
             OR reversed_at IS NULL
             OR reversed_payout_tx_id IS NULL
           )`
      )
    : null;
  const companyFundsRows = existingTables.has('company_funds')
    ? await safeQueryAll<any>(
        `SELECT UPPER(COALESCE(currency, 'USD')) AS curr, COUNT(*) AS cnt, COALESCE(SUM(remaining_amount), 0) AS rem
         FROM company_funds GROUP BY curr`
      )
    : [];

  return {
    readOnly: true,
    inspectedAt: new Date().toISOString(),
    target: {
      aurumEnv: cfg.aurumEnv,
      host: cfg.mysql.host,
      port: cfg.mysql.port,
      database: cfg.mysql.database,
    },
    stagingDemoCompatibility: compat,
    migrations: {
      schemaMigrationsExists,
      schemaMigrationRunsExists,
      plannedCount: plan.length,
      appliedCount: appliedMap.size,
      pendingVersions,
      checksumMismatches,
      registryChecksumMismatches,
      partialRuns,
    },
    schemaCapabilities: {
      referralCampaignsHasLegacyRwfColumns,
      referralsHasLegacyRwfColumns,
      referralCampaignsColumns,
      referralsColumns,
      referralLegacyHistoryArchiveTableExists,
      referralLegacyHistoryArchiveCertified,
      v24FreshInstallVerified,
      v24ArchiveStatus,
      withdrawalsHasV25ProofColumns,
      hasFinancialIdempotencyKeysTable,
    },
    demoFixtures: {
      demoTasksTotal,
      demoTasksByStatus,
      demoBusinessesTotal,
      demoBusinessesByType,
      demoUsersTotal: Number(demoUsersRow?.cnt || 0),
      demoWalletTransactionsTotal: Number(demoWalletTxRow?.cnt || 0),
    },
    referralAudit: {
      totalReferrals: Number(refTotalRow?.cnt || 0),
      byCurrency: refCurrRows.map((r) => ({ currency: String(r.curr), count: Number(r.cnt || 0) })),
      reviewStatusBreakdown: reviewRows.map((r) => ({ reviewStatus: String(r.rev_status), count: Number(r.cnt || 0) })),
      campaigns: campaignRows.map((c) => ({
        id: String(c.id),
        code: String(c.code || ''),
        currency: String(c.currency || 'UNSET'),
        isActive: Number(c.is_active || 0) === 1,
        bonusUsdCents: c.bonus_amount_usd_cents !== undefined && c.bonus_amount_usd_cents !== null ? Number(c.bonus_amount_usd_cents) : null,
        bonusRwf: c.bonus_amount_rwf !== undefined && c.bonus_amount_rwf !== null ? Number(c.bonus_amount_rwf) : null,
      })),
      rewardsByCurrencyAndStatus: rewardsRows.map((r) => ({
        currency: String(r.curr),
        status: String(r.status),
        count: Number(r.cnt || 0),
        totalAmount: Number(r.total_amount || 0),
      })),
    },
    financialHealth: {
      walletsByCurrency: walletRows.map((w) => ({
        currency: String(w.curr),
        count: Number(w.cnt || 0),
        available: Number(w.avail || 0),
        approved: Number(w.appr || 0),
        pending: Number(w.pend || 0),
        paid: Number(w.paid || 0),
      })),
      pendingDepositsCount: Number(pendingDepositsRow?.cnt || 0),
      pendingWithdrawalsCount: Number(pendingWithdrawalsRow?.cnt || 0),
      completedWithdrawalsWithoutV25Proof: missingProofRow ? Number(missingProofRow.cnt || 0) : null,
      companyFundsByCurrency: companyFundsRows.map((cf) => ({
        currency: String(cf.curr),
        count: Number(cf.cnt || 0),
        remaining: Number(cf.rem || 0),
      })),
    },
  };
}

export async function runLiveMysqlReadOnlyStagingInspection(
  env: Record<string, string | undefined> = process.env,
  appRoot: string = process.cwd()
): Promise<StagingInspectionReport> {
  const cfg = assertSafeStagingTarget(env);
  const pool = mysql.createPool({
    host: cfg.mysql.host,
    port: cfg.mysql.port,
    user: cfg.mysql.user,
    password: cfg.mysql.password,
    database: cfg.mysql.database,
    connectionLimit: 2,
    connectTimeout: cfg.mysql.connectTimeoutMs,
    dateStrings: true,
  });

  const connection = await pool.getConnection();
  let transactionStarted = false;
  try {
    // The inspector uses one pinned connection inside a server-enforced read-only transaction.
    await connection.query('SET SESSION TRANSACTION READ ONLY');
    await connection.query('START TRANSACTION READ ONLY');
    transactionStarted = true;
    const executor: ReadOnlyQueryExecutor = {
      async queryAll<T = any>(sql: string, params: any[] = []): Promise<T[]> {
        assertReadOnlySql(sql);
        const [rows] = await connection.query({ sql, timeout: cfg.mysql.connectTimeoutMs }, params);
        return (Array.isArray(rows) ? rows : []) as T[];
      },
      async queryOne<T = any>(sql: string, params: any[] = []): Promise<T | null> {
        assertReadOnlySql(sql);
        const [rows] = await connection.query({ sql, timeout: cfg.mysql.connectTimeoutMs }, params);
        const arr = Array.isArray(rows) ? rows : [];
        return (arr[0] ?? null) as T | null;
      },
    };
    return await inspectStagingDatabaseReadOnly(executor, env, appRoot);
  } finally {
    if (transactionStarted) await connection.rollback().catch(() => {});
    connection.release();
    await pool.end().catch(() => {});
  }
}
