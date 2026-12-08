/**
 * AURUM — Unified MariaDB 11.4.13 Migration 025 & Hardening Verifier
 *
 * Shared execution engine used by BOTH:
 *   - scripts/verifyMariadb025Hardening.ts
 *   - src/server/tests.ts (TEST-163)
 *
 * Supports two explicitly separated verification modes (never silently switched):
 *   - Mode A: LOCAL_DISPOSABLE (creates and drops 3 timestamped test schemas)
 *   - Mode B: PREPROVISIONED_CPANEL (uses 3 distinct, pre-created, empty dedicated test
 *             schemas; never drops databases; cleans up only verifier-created objects)
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import mysql from 'mysql2/promise';
import { MysqlDatabase, MigrationExecutionError } from './dbMysql.ts';
import {
  getDatabaseClient,
  setDatabaseClient,
  generateId,
  hashPassword,
  toSqlDateTime,
  verifyWalletLedgerInvariants,
} from './db.ts';
import { applyWalletTransactionInTrx } from './walletService.ts';
import { claimOrVerifyIdempotencyKeyInTrx } from './idempotency.ts';
import {
  assertPreProvisionedDatabaseEmpty,
  cleanupPreProvisionedDatabaseObjects,
  createModeBOwnershipTracker,
  inspectDatabaseObjects,
  isExactMariaDb11413Version,
  MariaDbDisposableConfigError,
  resolveMariaDbVerificationConfig,
  type ModeBIsolationReport,
  type ModeBObjectOwnershipInventory,
  type ModeBOwnershipTracker,
  type ResolvedMariaDbVerificationConfig,
} from './mariadbTestPolicy.ts';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`[MARIADB-025-ASSERT-FAILED] ${message}`);
  }
}

function sanitizeMessage(err: unknown, secret: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  return secret ? raw.split(secret).join('[REDACTED]') : raw;
}

function buildTestEnv(
  cfg: { host: string; port: number; user: string; password: string },
  database: string
) {
  return {
    AURUM_ENV: 'test',
    NODE_ENV: 'test',
    DATABASE_DRIVER: 'mysql',
    MYSQL_HOST: cfg.host,
    MYSQL_PORT: String(cfg.port),
    MYSQL_USER: cfg.user,
    MYSQL_PASSWORD: cfg.password,
    MYSQL_DATABASE: database,
    MYSQL_POOL_SIZE: '6',
    MYSQL_CONNECT_TIMEOUT_MS: '8000',
  };
}

function splitSqlStatements(sqlContent: string): string[] {
  const cleaned = sqlContent
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');
  return cleaned
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 5);
}

async function applyMigrationsUpToOrder(
  pool: mysql.Pool,
  runner: MysqlDatabase,
  maxOrder: number,
  ownershipTracker?: ModeBOwnershipTracker
) {
  const plan = runner.getMigrationPlan().filter((s) => s.order <= maxOrder);
  const conn = await pool.getConnection();
  let priorFkChecks: number | null = null;
  let changedFk = false;
  try {
    const createSchemaMigrationsSql = `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version VARCHAR(100) PRIMARY KEY,
        name VARCHAR(150) NOT NULL,
        applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        checksum VARCHAR(64)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `;
    await conn.query(createSchemaMigrationsSql);
    ownershipTracker?.recordExecutedDdl(createSchemaMigrationsSql, 'pre25_schema_migrations');

    const [fkRows]: any = await conn.query('SELECT @@SESSION.FOREIGN_KEY_CHECKS AS fk_checks');
    priorFkChecks = fkRows?.[0]?.fk_checks !== undefined ? (Number(fkRows[0].fk_checks) === 0 ? 0 : 1) : 1;
    if (priorFkChecks !== 0) {
      await conn.query('SET FOREIGN_KEY_CHECKS = 0');
      changedFk = true;
    }

    for (const step of plan) {
      await conn.query("SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci, time_zone = '+00:00'");
      if (step.order === 24) {
        await runner.prepareV24ReferralArchive(conn, (sql, ctx) => {
          ownershipTracker?.recordExecutedDdl(sql, `pre25_v24_${ctx.phase}`);
        });
      }
      const fullPath = path.resolve(process.cwd(), ...step.relativeParts);
      const rawSql = fs.readFileSync(fullPath, 'utf8');
      const sha = crypto.createHash('sha256').update(rawSql, 'utf8').digest('hex').toLowerCase();
      for (const stmt of splitSqlStatements(rawSql)) {
        await conn.query(stmt);
        ownershipTracker?.recordExecutedDdl(stmt, `pre25_v${step.order}_${step.version}`);
      }
      await conn.query("SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci, time_zone = '+00:00'");
      await conn.query(
        'INSERT IGNORE INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)',
        [step.version, step.name, sha]
      );
      await conn.query(
        "UPDATE schema_migrations SET checksum = ? WHERE version = ? AND (checksum IS NULL OR checksum = '')",
        [sha, step.version]
      );
    }
  } finally {
    await conn.query("SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci, time_zone = '+00:00'").catch(() => {});
    if (changedFk) {
      await conn.query(`SET FOREIGN_KEY_CHECKS = ${priorFkChecks === 0 ? 0 : 1}`).catch(() => {});
    }
    conn.release();
  }
}

async function verifyMigration025Schema(pool: mysql.Pool, dbName: string) {
  const [tblRows]: any = await pool.query(
    `SELECT TABLE_NAME FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'financial_idempotency_keys'`,
    [dbName]
  );
  assert(tblRows.length === 1, 'Missing financial_idempotency_keys table after migration 025');

  const expectedHashTables = [
    'wallet_transactions',
    'wallet_withdrawal_requests',
    'wallet_deposit_requests',
    'wallet_adjustment_requests',
    'membership_payments',
    'client_funding_transactions',
    'company_fund_transactions',
    'referral_marketing_transactions',
  ];

  const [hashCols]: any = await pool.query(
    `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND COLUMN_NAME = 'idempotency_payload_hash'`,
    [dbName]
  );
  const hashTableSet = new Set(hashCols.map((r: any) => String(r.TABLE_NAME)));
  for (const tbl of expectedHashTables) {
    assert(hashTableSet.has(tbl), `Missing idempotency_payload_hash column on ${tbl}`);
  }

  const [wdrCols]: any = await pool.query(
    `SELECT COLUMN_NAME, COLUMN_TYPE, CHARACTER_MAXIMUM_LENGTH, IS_NULLABLE, COLUMN_DEFAULT
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'wallet_withdrawal_requests'`,
    [dbName]
  );
  const wdrColMap = new Map<string, any>(wdrCols.map((c: any) => [String(c.COLUMN_NAME), c]));
  const statusCol = wdrColMap.get('status');
  const statusMaxLen = Number(statusCol?.CHARACTER_MAXIMUM_LENGTH || 0);
  assert(
    statusMaxLen >= 48,
    `wallet_withdrawal_requests.status length (${statusMaxLen}) is too narrow; expected VARCHAR(48) (>= 48)`
  );
  const expectedReversalCols = [
    'reversal_status',
    'reversal_submitted_by',
    'reversal_submitted_at',
    'reversal_verified_by',
    'reversal_verified_at',
    'reversal_verification_notes',
    'reversal_evidence_reference',
    'reversal_evidence_source',
    'reversal_evidence_file_path',
    'reversal_evidence_original_name',
    'reversal_evidence_mime_type',
    'reversal_evidence_size_bytes',
    'reversal_evidence_sha256',
    'reversal_reconciled_by',
    'reversal_reconciled_at',
    'reversal_reconciliation_notes',
  ];
  for (const col of expectedReversalCols) {
    assert(wdrColMap.has(col), `Missing migration 025 column wallet_withdrawal_requests.${col}`);
  }

  const [idxRows]: any = await pool.query(
    `SELECT DISTINCT INDEX_NAME
     FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'wallet_withdrawal_requests'`,
    [dbName]
  );
  const idxNames = new Set(idxRows.map((r: any) => String(r.INDEX_NAME)));
  assert(idxNames.has('idx_wwdr_reversal_status'), 'Missing index idx_wwdr_reversal_status');
  assert(idxNames.has('idx_wwdr_reversal_ext_ref'), 'Missing index idx_wwdr_reversal_ext_ref');

  const [wweCols]: any = await pool.query(
    `SELECT COLUMN_NAME, COLUMN_TYPE, CHARACTER_MAXIMUM_LENGTH
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'wallet_withdrawal_events'
       AND COLUMN_NAME IN ('action', 'from_status', 'to_status')`,
    [dbName]
  );
  const wweColMap = new Map<string, any>(wweCols.map((c: any) => [String(c.COLUMN_NAME), c]));
  for (const colName of ['action', 'from_status', 'to_status']) {
    const colInfo = wweColMap.get(colName);
    const colMaxLen = Number(colInfo?.CHARACTER_MAXIMUM_LENGTH || 0);
    assert(
      colMaxLen >= 48,
      `wallet_withdrawal_events.${colName} length (${colMaxLen}) is too narrow; expected >= 48`
    );
  }

  // Unified V14..V24 DDL parity, FK constraints, ROLE_DEMO_ADMIN retirement & V24 USD campaign verification
  const [coreCols]: any = await pool.query(
    `SELECT TABLE_NAME, COLUMN_NAME, IS_NULLABLE, COLUMN_TYPE, COLUMN_DEFAULT
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ?
       AND (
         (TABLE_NAME = 'users' AND COLUMN_NAME IN ('must_rotate_password', 'password_rotated_at', 'account_type', 'last_login_at', 'created_by')) OR
         (TABLE_NAME = 'user_profiles' AND COLUMN_NAME IN ('preferred_language', 'department_id', 'supervisor_user_id')) OR
         (TABLE_NAME = 'business_directory' AND COLUMN_NAME IN ('evidence_type', 'verification_notes', 'next_review_at')) OR
         (TABLE_NAME = 'business_directory_events' AND COLUMN_NAME IN ('evidence_type', 'source_url')) OR
         (TABLE_NAME = 'membership_plans' AND COLUMN_NAME = 'price_cdf') OR
         (TABLE_NAME = 'membership_payments' AND COLUMN_NAME IN ('wallet_id', 'wallet_transaction_id', 'idempotency_key', 'payment_method')) OR
         (TABLE_NAME = 'referral_campaigns' AND COLUMN_NAME IN ('currency', 'bonus_amount_usd_cents', 'min_qualifying_task_reward_usd_cents')) OR
         (TABLE_NAME = 'referrals' AND COLUMN_NAME IN ('currency', 'bonus_amount_usd_cents'))
       )`,
    [dbName]
  );
  assert(
    Array.isArray(coreCols) && coreCols.length === 23,
    `Expected 23 USD-only Migration 014..024 columns in INFORMATION_SCHEMA, got ${coreCols?.length}: ${JSON.stringify(coreCols)}`
  );
  for (const tbl of ['referral_campaigns', 'referrals']) {
    const currCol = coreCols.find((r: any) => r.TABLE_NAME === tbl && r.COLUMN_NAME === 'currency');
    assert(
      currCol &&
        String(currCol.COLUMN_TYPE || '').toLowerCase() === 'varchar(32)' &&
        currCol.IS_NULLABLE === 'NO' &&
        String(currCol.COLUMN_DEFAULT || '').replace(/^'+|'+$/g, '') === 'USD',
      `${tbl}.currency post-024 definition mismatch: ${JSON.stringify(currCol)}`
    );
  }
  const payMethodCol = coreCols.find(
    (r: any) => r.TABLE_NAME === 'membership_payments' && r.COLUMN_NAME === 'payment_method'
  );
  assert(
    payMethodCol && String(payMethodCol.COLUMN_TYPE || '').includes("'WALLET'"),
    `membership_payments.payment_method ENUM missing WALLET: ${JSON.stringify(payMethodCol)}`
  );

  const [fkRows]: any = await pool.query(
    `SELECT TABLE_NAME, CONSTRAINT_NAME, REFERENCED_TABLE_NAME
     FROM information_schema.REFERENTIAL_CONSTRAINTS
     WHERE CONSTRAINT_SCHEMA = ?`,
    [dbName]
  );
  const [fkCheckRow]: any = await pool.query('SELECT @@FOREIGN_KEY_CHECKS AS fk_enabled');
  const mpFkNames = new Set(
    (fkRows || []).filter((r: any) => r.TABLE_NAME === 'membership_payments').map((r: any) => String(r.CONSTRAINT_NAME))
  );
  assert(
    Array.isArray(fkRows) &&
      fkRows.length >= 22 &&
      mpFkNames.has('fk_mp_wallet') &&
      mpFkNames.has('fk_mp_wallet_tx') &&
      Number(fkCheckRow?.[0]?.fk_enabled) === 1,
    `Foreign-key verification failed: fkCount=${fkRows?.length}, mpFks=${JSON.stringify([...mpFkNames])}, fk_enabled=${fkCheckRow?.[0]?.fk_enabled}`
  );

  const [demoAdminRole]: any = await pool.query(
    `SELECT id, is_active FROM roles WHERE id = 'ROLE_DEMO_ADMIN'`
  );
  assert(
    Array.isArray(demoAdminRole) && demoAdminRole.length === 1 && Number(demoAdminRole[0].is_active) === 0,
    `ROLE_DEMO_ADMIN retirement check failed in MariaDB: ${JSON.stringify(demoAdminRole)}`
  );

  const [campRows]: any = await pool.query(
    `SELECT id, code, currency, bonus_amount_usd_cents, min_qualifying_task_reward_usd_cents, is_active
     FROM referral_campaigns WHERE id = 'ref_camp_usd_default'`
  );
  const usdCampRow = campRows?.[0];
  assert(
    usdCampRow &&
      usdCampRow.currency === 'USD' &&
      Number(usdCampRow.bonus_amount_usd_cents) === 200 &&
      Number(usdCampRow.min_qualifying_task_reward_usd_cents) === 100,
    `V24 USD campaign configuration check failed in MariaDB: ${JSON.stringify(campRows)}`
  );

  const [legacyReferralCols]: any = await pool.query(
    `SELECT TABLE_NAME, COLUMN_NAME
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ?
       AND TABLE_NAME IN ('referral_campaigns', 'referrals')
       AND COLUMN_NAME IN ('bonus_amount_rwf', 'min_qualifying_task_reward_rwf', 'currency_review_status', 'currency_review_notes')`,
    [dbName]
  );
  assert(
    Array.isArray(legacyReferralCols) && legacyReferralCols.length === 0,
    `V24 legacy referral columns were not removed: ${JSON.stringify(legacyReferralCols)}`
  );

  return { wdrStatusCol: statusCol, foreignKeysCount: fkRows.length };
}

function loadManifestChecksums(): Map<string, string> {
  const manifestPath = path.resolve(process.cwd(), 'db', 'MIGRATION_CHECKSUMS.sha256');
  const map = new Map<string, string>();
  for (const line of fs
    .readFileSync(manifestPath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)) {
    const m = /^([a-f0-9]{64})\s+(.+)$/i.exec(line);
    assert(m, `Malformed manifest line: ${line}`);
    map.set(m[2].trim(), m[1].toLowerCase());
  }
  return map;
}

function verifyAllMigrationChecksums(
  items: Array<{ version: string; file: string; checksumStatus: string; currentChecksum: string | null }>,
  manifest: Map<string, string>,
  contextLabel: string
) {
  assert(items.length === 25, `${contextLabel}: expected 25 migration items, got ${items.length}`);
  for (const item of items) {
    assert(
      item.checksumStatus === 'MATCH',
      `${contextLabel}: checksum status mismatch for ${item.version}: ${item.checksumStatus}`
    );
    assert(
      manifest.get(item.file) === item.currentChecksum,
      `${contextLabel}: manifest SHA-256 mismatch for ${item.file} (manifest=${manifest.get(item.file)}, actual=${item.currentChecksum})`
    );
  }
}

export async function verifyMariadb025Hardening(
  argv: string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env
): Promise<Record<string, unknown>> {
  const cfg: ResolvedMariaDbVerificationConfig = resolveMariaDbVerificationConfig(argv, env);
  const ts = Date.now();
  const isModeB = cfg.mode === 'PREPROVISIONED_CPANEL';

  const dbFresh = isModeB ? cfg.databases!.fresh : `aurum_p3_fresh_${ts}`;
  const dbUpgrade = isModeB ? cfg.databases!.upgrade : `aurum_p3_upgrade_${ts}`;
  const dbInterrupt = isModeB ? cfg.databases!.interrupt : `aurum_p3_interrupt_${ts}`;
  const targetDatabases = [dbFresh, dbUpgrade, dbInterrupt];
  const disposablePattern = /^aurum_p3_(fresh|upgrade|interrupt)_\d+$/;

  const createdDatabases: string[] = [];
  const modeBConnections: Map<string, mysql.Connection> = new Map();
  const modeBTrackers: Map<string, ModeBOwnershipTracker> = new Map();
  const modeBIsolationReports: Record<string, ModeBIsolationReport> = {};
  let adminConn: mysql.Connection | null = null;
  let preProvisionedEmptinessVerified = false;

  const prevDbClient = getDatabaseClient();
  const report: Record<string, unknown> = {
    overallStatus: 'FAILED',
    status: 'FAILED',
    synthetic: false,
    reportSource: 'LIVE_MARIADB_EXECUTION',
    verificationMode: cfg.mode,
    modeLabel: cfg.modeLabel,
    cpanelPrefixedUser: cfg.isCpanelPrefixedUser,
    targetMigration: '2026.11.25_v25_wallet_hardening_idempotency_and_reversal_proof',
    migrationOrderVerified: 25,
    isolationVerified: isModeB ? false : true,
    isolationReports: isModeB ? {} : undefined,
    ownershipTrackingComplete: isModeB ? false : undefined,
    ownershipTracking: isModeB ? {} : undefined,
    unexpectedObjectsDetected: isModeB ? false : undefined,
    cleanupVerified: false,
    startedAt: new Date().toISOString(),
    targetDatabases,
    createdDatabases: [] as string[],
    droppedDatabases: [] as string[],
    cleanedDatabases: [] as string[],
    preProvisionedDatabasesStillExist: isModeB ? null : undefined,
    droppedObjectsCount: 0,
    remainingObjectsAfterCleanup: isModeB ? {} : undefined,
    cleanupResults: isModeB ? {} : undefined,
    findings: [] as string[],
  };

  try {
    if (isModeB) {
      for (const dbName of targetDatabases) {
        const conn = await mysql.createConnection({
          host: cfg.host,
          port: cfg.port,
          user: cfg.user,
          password: cfg.password,
          database: dbName,
          connectTimeout: 8000,
        });
        modeBConnections.set(dbName, conn);
      }
      adminConn = modeBConnections.get(dbFresh)!;
    } else {
      adminConn = await mysql.createConnection({
        host: cfg.host,
        port: cfg.port,
        user: cfg.user,
        password: cfg.password,
        connectTimeout: 8000,
      });
    }

    const [verRows]: any = await adminConn.query('SELECT VERSION() AS ver');
    const serverVersion = String(verRows?.[0]?.ver || '').trim();
    assert(
      isExactMariaDb11413Version(serverVersion),
      `Expected MariaDB 11.4.13 server, got '${serverVersion}'`
    );
    report.serverVersion = serverVersion;

    const manifest = loadManifestChecksums();

    if (isModeB) {
      const allowedDatabasesObj = { fresh: dbFresh, upgrade: dbUpgrade, interrupt: dbInterrupt };
      for (const dbName of targetDatabases) {
        const { inventory, isolation } = await assertPreProvisionedDatabaseEmpty(
          modeBConnections.get(dbName)!,
          dbName,
          env,
          allowedDatabasesObj
        );
        modeBIsolationReports[dbName] = isolation;
        modeBTrackers.set(dbName, createModeBOwnershipTracker(dbName, inventory));
      }
      report.isolationVerified = true;
      report.isolationReports = modeBIsolationReports;
      preProvisionedEmptinessVerified = true;
    } else {
      for (const name of targetDatabases) {
        assert(disposablePattern.test(name), `Refusing non-disposable database name '${name}'`);
        try {
          await adminConn.query(
            `CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
          );
        } catch (createErr: any) {
          const errno = Number(createErr?.errno || 0);
          if (errno === 1044 || errno === 1045 || errno === 1227) {
            report.overallStatus = 'BLOCKED';
            report.blockedReason = 'MISSING_CREATE_DATABASE_PRIVILEGE';
            throw new Error(
              `[MARIADB-025-BLOCKED] Database user '${cfg.user}' lacks CREATE DATABASE privilege required for Mode A (${sanitizeMessage(createErr, cfg.password)}). For cPanel shared hosting without global CREATE/DROP privileges, configure Mode B (--mode=preprovisioned --confirm-preprovisioned-test-dbs) with 3 dedicated empty test databases.`
            );
          }
          throw createErr;
        }
        createdDatabases.push(name);
        (report.createdDatabases as string[]).push(name);
      }
    }

    // ------------------------------------------------------------------------
    // TEST A & D & E & F ON FRESH DATABASE
    // ------------------------------------------------------------------------
    const freshTracker = modeBTrackers.get(dbFresh);
    const freshRunner = new MysqlDatabase(undefined, { env: buildTestEnv(cfg, dbFresh) });
    try {
      await freshRunner.connect();
      const freshApply = await freshRunner.runSchemaMigration({
        dryRun: false,
        onDdlExecuted: (sql, ctx) =>
          freshTracker?.recordExecutedDdl(sql, `TestA_${ctx.phase}${ctx.version ? `_${ctx.version}` : ''}`),
      });
      assert(
        freshApply.success && freshApply.appliedVersions.length === 25,
        `Expected 25 applied migrations, got ${freshApply.appliedVersions.length}`
      );
      assert(
        freshApply.appliedVersions[24] === '2026.11.25_v25_wallet_hardening_idempotency_and_reversal_proof',
        'Migration 025 not at step 25'
      );

      verifyAllMigrationChecksums(freshApply.verification.items, manifest, 'TestA_FreshInstall');

      const freshPool = freshRunner.getPool()!;
      const freshSchemaInfo = await verifyMigration025Schema(freshPool, dbFresh);

      report.testA_freshInstall = {
        status: 'PASSED',
        appliedCount: freshApply.appliedVersions.length,
        statementsExecuted: freshApply.statementsExecuted,
        wdrStatusColumnType: freshSchemaInfo.wdrStatusCol?.COLUMN_TYPE,
        foreignKeysCount: freshSchemaInfo.foreignKeysCount,
        checksumVerified: true,
      };

      // TEST D: Repeated run & checksum mismatch halt
      const repeatRun = await freshRunner.runSchemaMigration({
        dryRun: false,
        onDdlExecuted: (sql, ctx) =>
          freshTracker?.recordExecutedDdl(sql, `TestD_Repeat_${ctx.phase}${ctx.version ? `_${ctx.version}` : ''}`),
      });
      assert(
        repeatRun.alreadyApplied && repeatRun.appliedVersions.length === 0 && repeatRun.statementsExecuted === 0,
        'Repeat migration run should be a no-op'
      );

      const v25Ver = '2026.11.25_v25_wallet_hardening_idempotency_and_reversal_proof';
      const [origRow]: any = await freshPool.query('SELECT checksum FROM schema_migrations WHERE version = ?', [v25Ver]);
      const origSha = String(origRow?.[0]?.checksum || '');
      await freshPool.query('UPDATE schema_migrations SET checksum = ? WHERE version = ?', ['0'.repeat(64), v25Ver]);

      let mismatchHalted = false;
      try {
        await freshRunner.runSchemaMigration({
          dryRun: false,
          onDdlExecuted: (sql, ctx) =>
            freshTracker?.recordExecutedDdl(sql, `TestD_Mismatch_${ctx.phase}${ctx.version ? `_${ctx.version}` : ''}`),
        });
      } catch (err: any) {
        if (String(err?.message || '').includes('AURUM-MIGRATION-HALT')) {
          mismatchHalted = true;
        } else {
          throw err;
        }
      }
      await freshPool.query('UPDATE schema_migrations SET checksum = ? WHERE version = ?', [origSha, v25Ver]);
      assert(mismatchHalted, 'Expected AURUM-MIGRATION-HALT when schema_migrations checksum differs');
      report.testD_repeatedAndChecksum = { status: 'PASSED', repeatNoOp: true, mismatchHalted: true };

      // TEST E & F: MariaDB strict-mode behavior, concurrent FOR UPDATE locking, rollback & invariants
      const adapter = freshRunner.getAdapter()!;
      setDatabaseClient(adapter);
      const pwdHash = await hashPassword('Phase3Mariadb#2026!');
      const u1 = generateId('usr_p3a');
      const w1 = generateId('wal_p3a');
      const nowSql = toSqlDateTime();

      await adapter.execute(`INSERT IGNORE INTO roles (id, name, description) VALUES ('ROLE_MEMBER', 'Member', 'Member')`);
      await adapter.execute(
        `INSERT INTO users (id, email, phone_number, password_hash, status) VALUES (?, ?, ?, ?, 'ACTIVE')`,
        [u1, `p3a_${ts}@aurum.test`, `+24381${String(ts).slice(-7)}`, pwdHash]
      );
      await adapter.execute(
        `INSERT INTO user_profiles (user_id, first_name, last_name, country_code) VALUES (?, 'Phase', 'Three', 'CD')`,
        [u1]
      );
      await adapter.execute(`INSERT INTO user_roles (user_id, role_id) VALUES (?, 'ROLE_MEMBER')`, [u1]);
      await adapter.execute(`INSERT INTO wallets (id, user_id, currency, status) VALUES (?, ?, 'USD', 'ACTIVE')`, [w1, u1]);

      await adapter.transaction((trx) =>
        applyWalletTransactionInTrx(trx, {
          userId: u1,
          transactionType: 'MANUAL_DEPOSIT_CREDIT',
          transactionCategory: 'EXTERNAL_FUNDING',
          direction: 'CREDIT',
          amount: 2000,
          currency: 'USD',
          referenceType: 'P3_SEED',
          referenceId: `seed_${ts}`,
          fundingSourceType: 'BANK_TRANSFER_USD',
          actorId: u1,
          description: 'Phase 3 MariaDB seed credit',
          idempotencyKey: `P3-SEED-${ts}`,
        })
      );

      const concurrentResults = await Promise.allSettled(
        Array.from({ length: 5 }, (_, idx) =>
          adapter.transaction((trx) =>
            applyWalletTransactionInTrx(trx, {
              userId: u1,
              transactionType: 'MANUAL_DEBIT',
              transactionCategory: 'ADMIN_ADJUSTMENT',
              direction: 'DEBIT',
              amount: 500,
              currency: 'USD',
              referenceType: 'P3_CONC',
              referenceId: `conc_${idx}_${ts}`,
              fundingSourceType: 'ADMIN_CONTROL',
              actorId: u1,
              description: `Concurrent debit ${idx}`,
              idempotencyKey: `P3-CONC-${idx}-${ts}`,
            })
          )
        )
      );
      const fulfilled = concurrentResults.filter((r) => r.status === 'fulfilled').length;
      const rejected = concurrentResults.filter((r) => r.status === 'rejected').length;
      assert(fulfilled === 4 && rejected === 1, `Expected 4 fulfilled and 1 rejected concurrent debit, got ${fulfilled}/${rejected}`);

      const dupKey = `P3-IDEM-RACE-${ts}`;
      await Promise.all([
        adapter.transaction((trx) =>
          applyWalletTransactionInTrx(trx, {
            userId: u1,
            transactionType: 'REFUND_CREDIT',
            transactionCategory: 'REFUND',
            direction: 'CREDIT',
            amount: 1500,
            currency: 'USD',
            referenceType: 'P3_RACE',
            referenceId: `race_${ts}`,
            fundingSourceType: 'AURUM_REFUND_POOL',
            actorId: u1,
            description: 'Concurrent identical credit',
            idempotencyKey: dupKey,
          })
        ),
        adapter.transaction((trx) =>
          applyWalletTransactionInTrx(trx, {
            userId: u1,
            transactionType: 'REFUND_CREDIT',
            transactionCategory: 'REFUND',
            direction: 'CREDIT',
            amount: 1500,
            currency: 'USD',
            referenceType: 'P3_RACE',
            referenceId: `race_${ts}`,
            fundingSourceType: 'AURUM_REFUND_POOL',
            actorId: u1,
            description: 'Concurrent identical credit',
            idempotencyKey: dupKey,
          })
        ),
      ]);
      const raceTxRows = await adapter.queryAll<any>('SELECT id FROM wallet_transactions WHERE idempotency_key = ?', [dupKey]);
      assert(raceTxRows.length === 1, `Expected strictly 1 ledger entry for concurrent idempotent replay, got ${raceTxRows.length}`);

      const rbKey = `P3-ROLLBACK-${ts}`;
      let rolledBack = false;
      try {
        await adapter.transaction(async (trx) => {
          await claimOrVerifyIdempotencyKeyInTrx(trx, {
            idempotencyKey: rbKey,
            ownerId: u1,
            operationType: 'MANUAL_DEBIT',
            amount: 300,
            currency: 'USD',
            referenceType: 'P3_RB',
            referenceId: 'rb_1',
            payloadHash: 'a'.repeat(64),
            createdAt: nowSql,
          });
          await trx.execute('UPDATE wallets SET available_balance = available_balance - 300 WHERE id = ?', [w1]);
          throw new Error('INTENTIONAL_PHASE3_ROLLBACK_TEST');
        });
      } catch (e: any) {
        if (String(e?.message || '').includes('INTENTIONAL_PHASE3_ROLLBACK_TEST')) {
          rolledBack = true;
        } else {
          throw e;
        }
      }
      const rbKeyRow = await adapter.queryOne<any>('SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ?', [rbKey]);
      assert(rolledBack && !rbKeyRow, 'Expected rollback to remove uncommitted financial_idempotency_keys row');

      const wdrId = generateId('wdr_p3');
      const wdrReqEventId = generateId('wwe_p3r');
      const wdrSettleEventId = generateId('wwe_p3s');
      const wdrEventId = generateId('wwe_p3');
      const wdrExternalRef = `EXT-P3-${ts}`;

      const reserveRes = await adapter.transaction((trx) =>
        applyWalletTransactionInTrx(trx, {
          userId: u1,
          transactionType: 'WITHDRAWAL_RESERVED',
          transactionCategory: 'WITHDRAWAL',
          direction: 'DEBIT',
          amount: 500,
          currency: 'USD',
          bucketTarget: 'RESERVE_HOLD',
          referenceType: 'WITHDRAWAL',
          referenceId: wdrId,
          fundingSourceType: 'WALLET_AVAILABLE',
          isWithdrawable: true,
          actorId: u1,
          description: 'Phase 3 strict-mode withdrawal reserve hold',
          idempotencyKey: `P3-WDR-RES-${ts}`,
        })
      );
      const disburseRes = await adapter.transaction((trx) =>
        applyWalletTransactionInTrx(trx, {
          userId: u1,
          transactionType: 'PAYOUT_DISBURSED',
          transactionCategory: 'WITHDRAWAL_SETTLEMENT',
          direction: 'NEUTRAL',
          amount: 500,
          currency: 'USD',
          bucketTarget: 'RESERVED_SETTLEMENT',
          status: 'COMPLETED',
          referenceType: 'WITHDRAWAL_SETTLEMENT',
          referenceId: wdrId,
          fundingSourceType: 'MANUAL_TREASURY_USD',
          isWithdrawable: true,
          actorId: u1,
          description: 'Phase 3 strict-mode withdrawal disbursement settlement',
          externalReference: wdrExternalRef,
          idempotencyKey: `P3-WDR-DISB-${ts}`,
        })
      );

      // Execute strict SQL mode VARCHAR(48) tests on a single pinned connection and restore prior sql_mode cleanly
      const strictConn = await freshPool.getConnection();
      let priorSqlMode: string | null = null;
      let changedSqlMode = false;
      let sessionSqlMode = '';
      try {
        const [sqlModeRows]: any = await strictConn.query('SELECT @@SESSION.sql_mode AS sql_mode');
        sessionSqlMode = String(sqlModeRows?.[0]?.sql_mode || '');
        priorSqlMode = sessionSqlMode;
        if (!/STRICT_(TRANS|ALL)_TABLES/i.test(sessionSqlMode)) {
          const strictMode = sessionSqlMode ? `${sessionSqlMode},STRICT_TRANS_TABLES` : 'STRICT_TRANS_TABLES';
          await strictConn.query(`SET SESSION sql_mode = ?`, [strictMode]);
          changedSqlMode = true;
          const [verifiedModeRows]: any = await strictConn.query('SELECT @@SESSION.sql_mode AS sql_mode');
          sessionSqlMode = String(verifiedModeRows?.[0]?.sql_mode || '');
        }
        assert(
          /STRICT_(TRANS|ALL)_TABLES/i.test(sessionSqlMode),
          `Expected MariaDB strict SQL mode to be active, got '${sessionSqlMode}'`
        );

        await strictConn.query(
          `INSERT INTO wallet_withdrawal_requests (
             id, request_reference, wallet_id, user_id, amount, currency, destination_phone, payout_method,
             status, reserve_tx_id, disburse_tx_id, external_reference, idempotency_key
           ) VALUES (?, ?, ?, ?, 500, 'USD', '+243810000999', 'MANUAL_TREASURY_USD', 'COMPLETED', ?, ?, ?, ?)`,
          [wdrId, `WDR-P3-${ts}`, w1, u1, reserveRes.transaction.id, disburseRes.transaction.id, wdrExternalRef, `P3-WDR-${ts}`]
        );

        await strictConn.query(
          `INSERT INTO wallet_withdrawal_events (id, withdrawal_id, user_id, action, from_status, to_status, actor_id, notes)
           VALUES (?, ?, ?, 'REQUESTED', 'NONE', 'PENDING', ?, 'Phase 3 strict-mode withdrawal request')`,
          [wdrReqEventId, wdrId, u1, u1]
        );
        await strictConn.query(
          `INSERT INTO wallet_withdrawal_events (id, withdrawal_id, user_id, action, from_status, to_status, actor_id, external_reference, notes)
           VALUES (?, ?, ?, 'CONFIRM_SETTLEMENT', 'PROCESSING', 'COMPLETED', ?, ?, 'Phase 3 strict-mode settlement event')`,
          [wdrSettleEventId, wdrId, u1, u1, wdrExternalRef]
        );

        await strictConn.query(
          `UPDATE wallet_withdrawal_requests SET status = 'REVERSAL_RECONCILIATION_REQUIRED', reversal_status = 'RECONCILIATION_REQUIRED' WHERE id = ?`,
          [wdrId]
        );
        const [updatedWdrRows]: any = await strictConn.query(
          'SELECT status, reversal_status FROM wallet_withdrawal_requests WHERE id = ?',
          [wdrId]
        );
        const updatedWdr = updatedWdrRows?.[0];
        assert(
          updatedWdr?.status === 'REVERSAL_RECONCILIATION_REQUIRED' &&
            updatedWdr?.reversal_status === 'RECONCILIATION_REQUIRED',
          `Expected exact non-truncated REVERSAL_RECONCILIATION_REQUIRED readback, got ${JSON.stringify(updatedWdr)}`
        );

        await strictConn.query(
          `INSERT INTO wallet_withdrawal_events (id, withdrawal_id, user_id, action, from_status, to_status, actor_id, notes)
           VALUES (?, ?, ?, 'FLAG_REVERSAL_RECONCILIATION', 'COMPLETED', 'REVERSAL_RECONCILIATION_REQUIRED', ?, 'Strict mode status test')`,
          [wdrEventId, wdrId, u1, u1]
        );

        await strictConn.query(
          `UPDATE wallet_withdrawal_requests SET status = 'COMPLETED', reversal_status = 'NONE' WHERE id = ?`,
          [wdrId]
        );
      } finally {
        if (changedSqlMode && priorSqlMode !== null) {
          await strictConn.query('SET SESSION sql_mode = ?', [priorSqlMode]).catch(() => {});
        }
        strictConn.release();
      }

      const recon = await verifyWalletLedgerInvariants(u1);
      assert(
        recon.isBalanced && recon.availableBalance === 1000 && recon.totalPaid === 500,
        `Ledger reconciliation failed: ${JSON.stringify(recon)}`
      );

      report.testE_mariadbBehavior = {
        status: 'PASSED',
        strictSqlMode: sessionSqlMode,
        concurrentForUpdate: '4/5 debits succeeded, 1 rejected',
        reversalReconciliationStatusSupported: true,
        wdrStatusColumnType: freshSchemaInfo.wdrStatusCol?.COLUMN_TYPE,
      };
      report.testF_dataIntegrity = {
        status: 'PASSED',
        duplicateRaceLedgerRows: raceTxRows.length,
        rollbackCleanedIdempotencyRow: !rbKeyRow,
        walletInvariantBalanced: recon.isBalanced,
        availableBalanceCents: recon.availableBalance,
        totalPaidCents: recon.totalPaid,
      };
    } finally {
      setDatabaseClient(prevDbClient);
      await freshRunner.close().catch(() => {});
    }

    // ------------------------------------------------------------------------
    // TEST B: EXISTING-SCHEMA UPGRADE (V1..V24 -> 025) WITH RECORD PRESERVATION
    // ------------------------------------------------------------------------
    const upgradeTracker = modeBTrackers.get(dbUpgrade);
    const upgradeRunner = new MysqlDatabase(undefined, { env: buildTestEnv(cfg, dbUpgrade) });
    try {
      await upgradeRunner.connect();
      const upgPool = upgradeRunner.getPool()!;
      const upgAdapter = upgradeRunner.getAdapter()!;
      await applyMigrationsUpToOrder(upgPool, upgradeRunner, 24, upgradeTracker);

      const preStatus = await upgradeRunner.verifyMigrationState();
      assert(
        preStatus.appliedCount === 24 &&
          preStatus.pendingVersions.length === 1 &&
          preStatus.pendingVersions[0] === '2026.11.25_v25_wallet_hardening_idempotency_and_reversal_proof',
        `Expected only migration 025 pending on V24 schema, got ${JSON.stringify(preStatus.pendingVersions)}`
      );

      const dryRun025 = await upgradeRunner.runSchemaMigration({ dryRun: true });
      assert(
        dryRun025.dryRun &&
          dryRun025.statementsExecuted > 0 &&
          dryRun025.verification.pendingVersions.length === 1 &&
          dryRun025.verification.pendingVersions[0] === '2026.11.25_v25_wallet_hardening_idempotency_and_reversal_proof',
        `Dry-run on V24 schema must leave 025 pending: ${JSON.stringify(dryRun025)}`
      );

      const pwdHash = await hashPassword('Phase3Upgrade#2026!');
      const u2 = generateId('usr_p3u');
      const w2 = generateId('wal_p3u');
      const tx2 = generateId('wtx_p3u');
      const tx2Debit = generateId('wtx_p3ud');
      const wdr2 = generateId('wdr_p3u');
      await upgAdapter.execute(`INSERT IGNORE INTO roles (id, name, description) VALUES ('ROLE_MEMBER', 'Member', 'Member')`);
      await upgAdapter.execute(
        `INSERT INTO users (id, email, phone_number, password_hash, status) VALUES (?, ?, ?, ?, 'ACTIVE')`,
        [u2, `p3u_${ts}@aurum.test`, `+24382${String(ts).slice(-7)}`, pwdHash]
      );
      await upgAdapter.execute(`INSERT INTO user_profiles (user_id, first_name, last_name, country_code) VALUES (?, 'Upgrade', 'Member', 'CD')`, [u2]);
      await upgAdapter.execute(`INSERT INTO user_roles (user_id, role_id) VALUES (?, 'ROLE_MEMBER')`, [u2]);
      await upgAdapter.execute(
        `INSERT INTO wallets (id, user_id, currency, available_balance, pending_balance, total_paid_earnings, status) VALUES (?, ?, 'USD', 4200, 300, 1000, 'ACTIVE')`,
        [w2, u2]
      );
      await upgAdapter.execute(
        `INSERT INTO wallet_transactions (id, transaction_reference, wallet_id, user_id, transaction_type, transaction_category, direction, amount, currency, status, balance_before, balance_after, reference_type, reference_id, funding_source_type, is_withdrawable, description, idempotency_key)
         VALUES (?, ?, ?, ?, 'TASK_EARNING_APPROVED', 'TASK_REWARD', 'CREDIT', 5200, 'USD', 'COMPLETED', 0, 5200, 'TASK_SUBMISSION', 'sub_pre25', 'COMPANY_TASK_BUDGET', 1, 'Pre-025 reward', ?)`,
        [tx2, `WTX-PRE25-${ts}`, w2, u2, `PRE25-KEY-${ts}`]
      );
      await upgAdapter.execute(
        `INSERT INTO wallet_transactions (id, transaction_reference, wallet_id, user_id, transaction_type, transaction_category, direction, amount, currency, status, balance_before, balance_after, reference_type, reference_id, funding_source_type, is_withdrawable, description, idempotency_key)
         VALUES (?, ?, ?, ?, 'PAYOUT_DISBURSED', 'WITHDRAWAL', 'DEBIT', 1000, 'USD', 'COMPLETED', 5200, 4200, 'WITHDRAWAL', ?, 'WALLET_SETTLEMENT', 1, 'Pre-025 payout', ?)`,
        [tx2Debit, `WTX-PRE25D-${ts}`, w2, u2, wdr2, `PRE25-DEB-${ts}`]
      );
      await upgAdapter.execute(
        `INSERT INTO wallet_withdrawal_requests (id, request_reference, wallet_id, user_id, amount, currency, destination_phone, payout_method, status, idempotency_key)
         VALUES (?, ?, ?, ?, 1000, 'USD', '+243820000111', 'MANUAL_TREASURY_USD', 'COMPLETED', ?)`,
        [wdr2, `WDR-PRE25-${ts}`, w2, u2, `PRE25-WDR-${ts}`]
      );

      const apply025 = await upgradeRunner.runSchemaMigration({
        dryRun: false,
        onDdlExecuted: (sql, ctx) =>
          upgradeTracker?.recordExecutedDdl(sql, `TestB_${ctx.phase}${ctx.version ? `_${ctx.version}` : ''}`),
      });
      assert(
        apply025.success &&
          apply025.appliedVersions.length === 1 &&
          apply025.appliedVersions[0] === '2026.11.25_v25_wallet_hardening_idempotency_and_reversal_proof',
        `Expected only 025 applied on V24 schema, got ${JSON.stringify(apply025.appliedVersions)}`
      );
      verifyAllMigrationChecksums(apply025.verification.items, manifest, 'TestB_UpgradeFromV24');
      await verifyMigration025Schema(upgPool, dbUpgrade);

      const walletAfter = await upgAdapter.queryOne<any>(
        'SELECT available_balance, pending_balance, total_paid_earnings FROM wallets WHERE id = ?',
        [w2]
      );
      const txRowsAfter = await upgAdapter.queryAll<any>(
        'SELECT id, direction, amount, balance_before, balance_after, idempotency_key, idempotency_payload_hash FROM wallet_transactions WHERE wallet_id = ? ORDER BY id',
        [w2]
      );
      const wdrAfter = await upgAdapter.queryOne<any>(
        'SELECT status, reversal_status, amount FROM wallet_withdrawal_requests WHERE id = ?',
        [wdr2]
      );
      assert(
        Number(walletAfter?.available_balance) === 4200 &&
          Number(walletAfter?.pending_balance) === 300 &&
          Number(walletAfter?.total_paid_earnings) === 1000,
        `Wallet balances altered by 025 upgrade: ${JSON.stringify(walletAfter)}`
      );
      assert(txRowsAfter.length === 2, `Expected 2 historical ledger rows preserved, got ${txRowsAfter.length}`);
      const crAfter = txRowsAfter.find((r) => r.id === tx2);
      const drAfter = txRowsAfter.find((r) => r.id === tx2Debit);
      assert(
        Number(crAfter?.amount) === 5200 &&
          Number(crAfter?.balance_before) === 0 &&
          Number(crAfter?.balance_after) === 5200 &&
          crAfter?.idempotency_key === `PRE25-KEY-${ts}` &&
          crAfter?.idempotency_payload_hash === null,
        `Pre-025 credit record unexpectedly modified: ${JSON.stringify(crAfter)}`
      );
      assert(
        Number(drAfter?.amount) === 1000 &&
          Number(drAfter?.balance_before) === 5200 &&
          Number(drAfter?.balance_after) === 4200 &&
          drAfter?.idempotency_key === `PRE25-DEB-${ts}` &&
          drAfter?.idempotency_payload_hash === null,
        `Pre-025 debit record unexpectedly modified: ${JSON.stringify(drAfter)}`
      );
      assert(
        wdrAfter?.status === 'COMPLETED' && wdrAfter?.reversal_status === 'NONE' && Number(wdrAfter?.amount) === 1000,
        `Unexpected post-025 withdrawal state: ${JSON.stringify(wdrAfter)}`
      );

      report.testB_existingUpgrade = {
        status: 'PASSED',
        pre025RecordsPreserved: true,
        preservedWalletCount: 1,
        preservedTransactionCount: txRowsAfter.length,
        checksumVerified: true,
      };
    } finally {
      await upgradeRunner.close().catch(() => {});
    }

    // ------------------------------------------------------------------------
    // TEST C: INTERRUPTED MIGRATION 025 & RECOVERY
    // ------------------------------------------------------------------------
    const interruptTracker = modeBTrackers.get(dbInterrupt);
    const interruptRunner = new MysqlDatabase(undefined, { env: buildTestEnv(cfg, dbInterrupt) });
    try {
      await interruptRunner.connect();
      const rawPool = interruptRunner.getPool()!;
      await applyMigrationsUpToOrder(rawPool, interruptRunner, 24, interruptTracker);

      let interruptedOnce = false;
      const wrappedPool: any = {
        query: (...args: any[]) => (rawPool as any).query(...args),
        execute: (...args: any[]) => (rawPool as any).execute(...args),
        end: () => rawPool.end(),
        getConnection: async () => {
          const realConn = await rawPool.getConnection();
          return {
            release: () => realConn.release(),
            execute: (...args: any[]) => (realConn as any).execute(...args),
            query: async (sql: string, params?: any[]) => {
              if (!interruptedOnce && sql.includes('ALTER TABLE wallet_adjustment_requests')) {
                interruptedOnce = true;
                const err: any = new Error('Simulated mid-025 connection interruption before wallet_adjustment_requests');
                err.code = 'PROTOCOL_CONNECTION_LOST';
                err.errno = 2013;
                throw err;
              }
              return (realConn as any).query(sql, params);
            },
          };
        },
      };

      const failRunner = new MysqlDatabase(undefined, { env: buildTestEnv(cfg, dbInterrupt) });
      failRunner.attachPoolForTesting(wrappedPool);

      let caughtInterruption: MigrationExecutionError | null = null;
      try {
        await failRunner.runSchemaMigration({
          dryRun: false,
          onDdlExecuted: (sql, ctx) =>
            interruptTracker?.recordExecutedDdl(sql, `TestC_Fail_${ctx.phase}${ctx.version ? `_${ctx.version}` : ''}`),
        });
      } catch (err: any) {
        if (err instanceof MigrationExecutionError) {
          caughtInterruption = err;
        } else {
          throw err;
        }
      }
      assert(
        caughtInterruption && !caughtInterruption.details.recordedInSchemaMigrations,
        'Interrupted 025 must throw MigrationExecutionError without recording in schema_migrations'
      );

      const midState = await interruptRunner.verifyMigrationState();
      assert(
        midState.partialMigrations.length === 1 && midState.partialMigrations[0].status === 'FAILED',
        'Expected FAILED partialMigrations entry after interruption'
      );
      assert(
        midState.pendingVersions.includes('2026.11.25_v25_wallet_hardening_idempotency_and_reversal_proof'),
        '025 must remain pending after interruption'
      );

      let blockedWithoutFlag = false;
      try {
        await interruptRunner.runSchemaMigration({
          dryRun: false,
          allowPartialResume: false,
          onDdlExecuted: (sql, ctx) =>
            interruptTracker?.recordExecutedDdl(sql, `TestC_Blocked_${ctx.phase}${ctx.version ? `_${ctx.version}` : ''}`),
        });
      } catch (err: any) {
        if (String(err?.message || '').includes('Partial/failed migration run detected')) {
          blockedWithoutFlag = true;
        } else {
          throw err;
        }
      }
      assert(blockedWithoutFlag, 'Runner must halt without --resume-partial when partial run exists');

      const recovered = await interruptRunner.runSchemaMigration({
        dryRun: false,
        allowPartialResume: true,
        onDdlExecuted: (sql, ctx) =>
          interruptTracker?.recordExecutedDdl(sql, `TestC_Resume_${ctx.phase}${ctx.version ? `_${ctx.version}` : ''}`),
      });
      assert(
        recovered.success &&
          recovered.verification.isUpToDate &&
          recovered.verification.partialMigrations.length === 0 &&
          recovered.appliedVersions.includes('2026.11.25_v25_wallet_hardening_idempotency_and_reversal_proof'),
        `Partial resume recovery failed: ${JSON.stringify(recovered)}`
      );
      verifyAllMigrationChecksums(recovered.verification.items, manifest, 'TestC_InterruptedRecovery');
      await verifyMigration025Schema(rawPool, dbInterrupt);

      report.testC_interruptedRecovery = {
        status: 'PASSED',
        failedAtStatement: caughtInterruption.details.statementIndex,
        haltedWithoutResumeFlag: blockedWithoutFlag,
        recoveredWithAllowPartialResume: true,
        checksumVerified: true,
      };
    } finally {
      await interruptRunner.close().catch(() => {});
    }

    assert(
      (report.findings as string[]).length === 0,
      `Critical findings detected: ${(report.findings as string[]).join('; ')}`
    );
    report.overallStatus = 'PASSED';
    report.status = 'PASSED';
    report.completedAt = new Date().toISOString();
  } catch (err: any) {
    const errCode = String(err?.code || '');
    const isUnreachable =
      !report.serverVersion &&
      ['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH'].includes(errCode);
    if (err instanceof MariaDbDisposableConfigError) {
      report.overallStatus = err.verifierStatus;
      report.status = err.verifierStatus;
    } else if (isUnreachable) {
      report.overallStatus = 'NOT_EXECUTED';
      report.status = 'NOT_EXECUTED';
      report.blockedReason = `MARIADB_UNAVAILABLE_${errCode}`;
    } else if (report.overallStatus === 'BLOCKED') {
      report.status = 'BLOCKED';
    } else {
      report.overallStatus = 'FAILED';
      report.status = 'FAILED';
    }
    report.completedAt = new Date().toISOString();
    const cleanErr = sanitizeMessage(err, cfg.password);
    const errno = Number(err?.errno || 0) || undefined;
    (report.findings as string[]).push(errno ? `${cleanErr} (errno=${errno})` : cleanErr);
    if (err instanceof MariaDbDisposableConfigError) {
      throw err;
    }
    console.error('[MARIADB-025-VERIFY-FAILED]', cleanErr);
  } finally {
    setDatabaseClient(prevDbClient);

    if (isModeB) {
      // NEVER drop pre-provisioned cPanel databases; pass positive ownership inventories
      // into cleanup so only verified verifier-created objects are removed.
      if (preProvisionedEmptinessVerified) {
        const allowedSet = new Set(targetDatabases.map((d) => d.toLowerCase()));
        const remainingMap: Record<string, number> = {};
        const ownershipSummary: Record<string, ModeBObjectOwnershipInventory> = {};
        const cleanupResultsMap: Record<string, unknown> = {};
        let totalDroppedObjects = 0;
        let allZero = true;
        let allStillExist = true;
        let allCleanPassed = true;
        let allOwnershipComplete = true;
        let anyUnexpectedObjects = false;

        for (const dbName of targetDatabases) {
          const tracker = modeBTrackers.get(dbName);
          const ownershipInv = tracker
            ? tracker.toInventory()
            : {
                database: dbName,
                initialInventoryCaptured: false,
                initialObjectCount: -1,
                ownershipComplete: false,
                incompleteReasons: [`Missing Mode B ownership tracker for '${dbName}'.`],
                tables: [],
                views: [],
                triggers: [],
                procedures: [],
                functions: [],
                events: [],
                totalTrackedObjects: 0,
                createdEvents: [],
              };
          ownershipSummary[dbName] = ownershipInv;
          if (!ownershipInv.ownershipComplete || !ownershipInv.initialInventoryCaptured) {
            allOwnershipComplete = false;
          }

          const conn = modeBConnections.get(dbName);
          if (!conn) {
            allZero = false;
            allStillExist = false;
            allCleanPassed = false;
            remainingMap[dbName] = -1;
            continue;
          }
          try {
            const cleanRes = await cleanupPreProvisionedDatabaseObjects(
              conn,
              dbName,
              allowedSet,
              ownershipInv
            );
            (report.cleanedDatabases as string[]).push(dbName);
            totalDroppedObjects += cleanRes.droppedObjectsCount;
            remainingMap[dbName] = cleanRes.remainingObjectsCount;
            cleanupResultsMap[dbName] = {
              cleanupPassed: cleanRes.cleanupPassed,
              ownershipVerified: cleanRes.ownershipVerified,
              ownershipComplete: cleanRes.ownershipComplete,
              droppedObjectsCount: cleanRes.droppedObjectsCount,
              remainingObjectsCount: cleanRes.remainingObjectsCount,
              unexpectedRemainingCount: cleanRes.unexpectedObjectsRemaining.totalObjects,
              unexpectedRemovedCount: cleanRes.unexpectedObjectsRemoved.totalObjects,
              sessionStateRestored: cleanRes.sessionStateRestored,
              databaseStillExists: cleanRes.databaseStillExists,
            };
            if (cleanRes.unexpectedObjectsBeforeCleanup.totalObjects > 0 || cleanRes.unexpectedObjectsRemaining.totalObjects > 0) {
              anyUnexpectedObjects = true;
            }
            if (!cleanRes.cleanupPassed || cleanRes.remainingObjectsCount !== 0 || !cleanRes.databaseStillExists || !cleanRes.sessionStateRestored) {
              allCleanPassed = false;
              if (cleanRes.remainingObjectsCount !== 0) allZero = false;
              if (!cleanRes.databaseStillExists) allStillExist = false;
              report.overallStatus = 'FAILED';
              report.status = 'FAILED';
              for (const errMsg of cleanRes.errors) {
                (report.findings as string[]).push(errMsg);
              }
            }
          } catch (cleanErr) {
            allZero = false;
            allStillExist = false;
            allCleanPassed = false;
            remainingMap[dbName] = -1;
            report.overallStatus = 'FAILED';
            report.status = 'FAILED';
            (report.findings as string[]).push(
              `Failed cleaning objects in pre-provisioned database '${dbName}': ${sanitizeMessage(cleanErr, cfg.password)}`
            );
          }
        }
        report.ownershipTracking = ownershipSummary;
        report.ownershipTrackingComplete = allOwnershipComplete;
        report.unexpectedObjectsDetected = anyUnexpectedObjects;
        report.cleanupResults = cleanupResultsMap;
        report.droppedObjectsCount = totalDroppedObjects;
        report.remainingObjectsAfterCleanup = remainingMap;
        report.preProvisionedDatabasesStillExist = allStillExist;
        report.cleanupVerified =
          allCleanPassed &&
          allOwnershipComplete &&
          !anyUnexpectedObjects &&
          allZero &&
          allStillExist &&
          (report.cleanedDatabases as string[]).length === targetDatabases.length;
      } else {
        report.cleanupVerified = false;
        report.ownershipTrackingComplete = false;
      }

      if (report.overallStatus === 'PASSED' && report.cleanupVerified !== true) {
        report.overallStatus = 'FAILED';
        report.status = 'FAILED';
      }

      for (const conn of modeBConnections.values()) {
        await conn.end().catch(() => {});
      }
    } else {
      for (const dbName of createdDatabases) {
        if (!disposablePattern.test(dbName)) continue;
        try {
          await adminConn?.query(`DROP DATABASE IF EXISTS \`${dbName}\``);
          (report.droppedDatabases as string[]).push(dbName);
        } catch (dropErr) {
          report.overallStatus = 'FAILED';
          (report.findings as string[]).push(
            `Failed dropping disposable database ${dbName}: ${sanitizeMessage(dropErr, cfg.password)}`
          );
          console.error(
            `[MARIADB-025-CLEANUP-FAILED] Failed dropping disposable database ${dbName}:`,
            sanitizeMessage(dropErr, cfg.password)
          );
        }
      }
      if (createdDatabases.length > 0 && adminConn) {
        try {
          const placeholders = createdDatabases.map(() => '?').join(',');
          const [remaining]: any = await adminConn.query(
            `SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME IN (${placeholders})`,
            createdDatabases
          );
          const remainingNames = (remaining || []).map((r: any) => String(r.SCHEMA_NAME));
          report.remainingDatabasesAfterCleanup = remainingNames;
          if (remainingNames.length > 0) {
            report.cleanupVerified = false;
            report.overallStatus = 'FAILED';
            (report.findings as string[]).push(`Disposable database cleanup incomplete: ${remainingNames.join(', ')}`);
          } else if ((report.droppedDatabases as string[]).length === createdDatabases.length) {
            report.cleanupVerified = true;
          }
        } catch (cleanupErr) {
          report.cleanupVerified = false;
          report.overallStatus = 'FAILED';
          (report.findings as string[]).push(
            `Cleanup verification query failed: ${sanitizeMessage(cleanupErr, cfg.password)}`
          );
        }
      }
      if (adminConn) {
        await adminConn.end().catch(() => {});
      }
    }
  }

  return report;
}
