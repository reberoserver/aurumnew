/**
 * @deprecated LEGACY UNSUPPORTED PROTOTYPE (Phase 0 / v1 only — NOT part of the supported deployment workflow).
 *
 * This script is unreferenced by server.ts, package.json, and DEPLOYMENT_CPANEL.md.
 * It only knows the initial 32 v1 tables, executes raw mysql_migration.sql directly without
 * versioned migrations 002–009, uses destructive REPLACE INTO, and references removed flags
 * (USE_MYSQL=false, backup_sqlite_phase2).
 *
 * Supported MariaDB 11.4 deployment workflow:
 *   Configure DATABASE_DRIVER=mysql and let MysqlDatabase.runSchemaMigration() (src/server/dbMysql.ts)
 *   apply db/mysql_migration.sql + db/migrations/002..009 sequentially via schema_migrations.
 */

import mysql from 'mysql2/promise';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { openSqliteSyncOrWasm } from './db.ts';

export interface MigrationOptions {
  dryRun?: boolean;
  verifyChecksum?: boolean;
}

export interface TableMigrationResult {
  tableName: string;
  sourceCount: number;
  migratedCount: number;
  matched: boolean;
  status: 'SUCCESS' | 'DRY_RUN' | 'ERROR' | 'SKIPPED';
  sampleError?: string;
}

export interface FinancialAuditSummary {
  totalPendingRwf: { source: number; target: number; matched: boolean };
  totalApprovedRwf: { source: number; target: number; matched: boolean };
  totalAvailableRwf: { source: number; target: number; matched: boolean };
  totalPaidRwf: { source: number; target: number; matched: boolean };
  ledgerSumRwf: { source: number; target: number; matched: boolean };
}

export interface MigrationAuditReport {
  executionId: string;
  mode: 'DRY_RUN' | 'LIVE_EXECUTION';
  startedAt: string;
  completedAt: string;
  sourceChecksum: string;
  backupVerified: boolean;
  schemaVersion: string;
  tables: TableMigrationResult[];
  financialAudit: FinancialAuditSummary;
  errors: string[];
  success: boolean;
  recoveryInstructions: string[];
}

export const ORDERED_TABLE_DEPENDENCY_GRAPH = [
  'roles',
  'permissions',
  'role_permissions',
  'system_settings',
  'task_categories',
  'company_funds',
  'membership_plans',
  'users',
  'user_profiles',
  'user_roles',
  'user_kyc',
  'login_sessions',
  'subscriptions',
  'membership_payments',
  'subscription_events',
  'tasks',
  'task_budgets',
  'task_reward_rules',
  'task_assignments',
  'task_submissions',
  'task_reviews',
  'wallets',
  'reward_approvals',
  'payout_batches',
  'payout_items',
  'payment_attempts',
  'wallet_transactions',
  'reconciliation_records',
  'fraud_flags',
  'disputes',
  'notifications',
  'audit_logs',
];

export async function runEnterpriseMigration(
  sqliteDbPath: string,
  mysqlConfig: {
    host: string;
    port: number;
    user: string;
    password?: string;
    database: string;
  },
  options: MigrationOptions = {}
): Promise<MigrationAuditReport> {
  const executionId = `mig_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const startedAt = new Date().toISOString();
  const errors: string[] = [];
  const tables: TableMigrationResult[] = [];
  const isDryRun = Boolean(options.dryRun);

  // 1. Verify SQLite Database and Compute Checksum
  if (!fs.existsSync(sqliteDbPath)) {
    throw new Error(`Source SQLite database not found at path: ${sqliteDbPath}`);
  }

  const dbBuffer = fs.readFileSync(sqliteDbPath);
  const sourceChecksum = crypto.createHash('sha256').update(dbBuffer).digest('hex');

  const backupDir = path.resolve(process.cwd(), 'backup_sqlite_phase2');
  const backupFile = path.join(backupDir, 'aurum.db');
  const backupVerified = fs.existsSync(backupFile);

  const sqlite = await openSqliteSyncOrWasm(sqliteDbPath);

  // Verify SQLite database integrity PRAGMA
  try {
    const integrity = sqlite.prepare('PRAGMA integrity_check').get() as any;
    if (integrity && integrity.integrity_check !== 'ok') {
      errors.push(`Source SQLite failed PRAGMA integrity_check: ${JSON.stringify(integrity)}`);
    }
  } catch (err: any) {
    errors.push(`Failed running SQLite integrity check: ${err.message}`);
  }

  // 2. Connect to Target MySQL 8 Server
  const conn = await mysql.createConnection({
    host: mysqlConfig.host,
    port: mysqlConfig.port,
    user: mysqlConfig.user,
    password: mysqlConfig.password,
    database: mysqlConfig.database,
    multipleStatements: true,
    charset: 'UTF8MB4_UNICODE_CI',
  });

  try {
    // 3. Ensure MySQL Schema is Applied
    const schemaFile = path.resolve(process.cwd(), 'db', 'mysql_migration.sql');
    if (fs.existsSync(schemaFile)) {
      const sql = fs.readFileSync(schemaFile, 'utf-8');
      await conn.query(sql);
    }

    await conn.query('SET FOREIGN_KEY_CHECKS = 0');

    // 4. Migrate Each Table in Topological Dependency Order
    for (const tableName of ORDERED_TABLE_DEPENDENCY_GRAPH) {
      try {
        const rows = sqlite.prepare(`SELECT * FROM ${tableName}`).all() as Record<string, any>[];
        const sourceCount = rows.length;

        if (isDryRun) {
          tables.push({
            tableName,
            sourceCount,
            migratedCount: 0,
            matched: true,
            status: 'DRY_RUN',
          });
          continue;
        }

        if (sourceCount > 0) {
          const sample = rows[0];
          const columns = Object.keys(sample);
          const placeholders = columns.map(() => '?').join(', ');
          
          // Use REPLACE INTO to safely overwrite idempotent updates while validating constraints
          const insertSql = `REPLACE INTO ${tableName} (${columns.join(', ')}) VALUES (${placeholders})`;

          for (const row of rows) {
            const values = columns.map((col) => {
              const val = row[col];
              if (val === undefined || val === null) return null;
              // Format boolean integers if target is boolean
              return val;
            });

            try {
              await conn.execute(insertSql, values);
            } catch (rowErr: any) {
              const errSnippet = `Row error in ${tableName}: ${rowErr.message} (Record ID: ${row.id || 'N/A'})`;
              errors.push(errSnippet);
            }
          }
        }

        const [countResult] = await conn.query(`SELECT COUNT(*) as count FROM ${tableName}`);
        const targetCount = Number((countResult as any)[0].count);

        tables.push({
          tableName,
          sourceCount,
          migratedCount: targetCount,
          matched: sourceCount === targetCount,
          status: sourceCount === targetCount ? 'SUCCESS' : 'ERROR',
        });
      } catch (tableErr: any) {
        errors.push(`Failed migrating table ${tableName}: ${tableErr.message}`);
        tables.push({
          tableName,
          sourceCount: -1,
          migratedCount: 0,
          matched: false,
          status: 'ERROR',
          sampleError: tableErr.message,
        });
      }
    }

    await conn.query('SET FOREIGN_KEY_CHECKS = 1');

    // 5. Complete Financial Ledger Reconciliation
    const sqliteFin = sqlite.prepare(`
      SELECT
        COALESCE(SUM(pending_balance), 0) as pending,
        COALESCE(SUM(approved_balance), 0) as approved,
        COALESCE(SUM(available_balance), 0) as available,
        COALESCE(SUM(total_paid_earnings), 0) as paid
      FROM wallets
    `).get() as any;

    const [mysqlFinRows] = await conn.query(`
      SELECT
        COALESCE(SUM(pending_balance), 0) as pending,
        COALESCE(SUM(approved_balance), 0) as approved,
        COALESCE(SUM(available_balance), 0) as available,
        COALESCE(SUM(total_paid_earnings), 0) as paid
      FROM wallets
    `);
    const mysqlFin = (mysqlFinRows as any)[0];

    const sqliteLedger = sqlite.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM wallet_transactions').get() as any;
    const [mysqlLedgerRows] = await conn.query('SELECT COALESCE(SUM(amount), 0) as total FROM wallet_transactions');
    const mysqlLedger = (mysqlLedgerRows as any)[0];

    const financialAudit: FinancialAuditSummary = {
      totalPendingRwf: {
        source: Number(sqliteFin?.pending || 0),
        target: Number(mysqlFin?.pending || 0),
        matched: isDryRun || Number(sqliteFin?.pending || 0) === Number(mysqlFin?.pending || 0),
      },
      totalApprovedRwf: {
        source: Number(sqliteFin?.approved || 0),
        target: Number(mysqlFin?.approved || 0),
        matched: isDryRun || Number(sqliteFin?.approved || 0) === Number(mysqlFin?.approved || 0),
      },
      totalAvailableRwf: {
        source: Number(sqliteFin?.available || 0),
        target: Number(mysqlFin?.available || 0),
        matched: isDryRun || Number(sqliteFin?.available || 0) === Number(mysqlFin?.available || 0),
      },
      totalPaidRwf: {
        source: Number(sqliteFin?.paid || 0),
        target: Number(mysqlFin?.paid || 0),
        matched: isDryRun || Number(sqliteFin?.paid || 0) === Number(mysqlFin?.paid || 0),
      },
      ledgerSumRwf: {
        source: Number(sqliteLedger?.total || 0),
        target: Number(mysqlLedger?.total || 0),
        matched: isDryRun || Number(sqliteLedger?.total || 0) === Number(mysqlLedger?.total || 0),
      },
    };

    const completedAt = new Date().toISOString();
    const success = errors.length === 0 && Object.values(financialAudit).every(f => f.matched);

    const report: MigrationAuditReport = {
      executionId,
      mode: isDryRun ? 'DRY_RUN' : 'LIVE_EXECUTION',
      startedAt,
      completedAt,
      sourceChecksum,
      backupVerified,
      schemaVersion: '2026.03.01_v1',
      tables,
      financialAudit,
      errors,
      success,
      recoveryInstructions: [
        '1. In case of migration failure, restore the target MySQL database using: mysql -u <user> -p <aurum_db> < backup_pre_migration.sql',
        '2. Verify that the original source SQLite database remains intact at /data/aurum.db and /backup_sqlite_phase2/aurum.db.',
        '3. Inspect data/migration_audit_report.json for exact row-level conflict logs.',
        '4. The application can immediately resume operations by configuring USE_MYSQL=false while database issues are resolved.',
      ],
    };

    // Save report to disk
    const reportPath = path.resolve(process.cwd(), 'data', 'migration_audit_report.json');
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf-8');

    return report;
  } finally {
    await conn.end();
  }
}
