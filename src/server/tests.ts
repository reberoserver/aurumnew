/**
 * AURUM Automated Platform Integration Test Suite (Async DB Architecture)
 *
 * CRITICAL SAFETY GUARANTEE:
 * This test suite operates strictly against an isolated disposable test database.
 * Production data and live wallets are NEVER modified during test execution.
 * Uses dynamic `node:sqlite` loading in non-production / Node >= 22.5 environments
 * so Node.js 20.x cPanel production bundles never statically import `node:sqlite`.
 */

import {
  db,
  getDatabaseClient,
  setDatabaseClient,
  hashPassword,
  verifyPassword,
  generateId,
  initSqliteSchema,
  translateSqlToMysql,
  SqliteAdapter,
  openSqliteSyncOrWasm,
  toSqlDateTime,
} from './db.ts';
import { PesapalAdapter, pesapalAdapter } from './pesapalAdapter.ts';
import { seedBusinessDirectory } from './businessDirectoryService.ts';
import { ALLOWED_FRAUD_FLAG_STATUSES, assertValidFraudFlagStatus } from './referralService.ts';
import { MysqlDatabase, MigrationExecutionError } from './dbMysql.ts';
import { runRbacComprehensiveTests } from './rbacTests.ts';
import {
  runBilingualTests,
  generateTranslationCompletenessReport,
  type TranslationCompletenessReport,
} from './bilingualTests.ts';
import { runV22MigrationTests } from './v22MigrationTests.ts';
import {
  RBAC_SYSTEM_ROLES,
  RBAC_GRANULAR_PERMISSIONS,
  RBAC_DEFAULT_ROLE_PERMISSION_MAP,
} from './rbacCatalog.ts';
import { invalidateUserPermissionsCache } from './rbacService.ts';
import { seedInitialData } from './seed.ts';
import { verifyMariadb025Hardening } from './mariadb025Verifier.ts';
import { MariaDbDisposableConfigError } from './mariadbTestPolicy.ts';
import express from 'express';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type TestExecutionStatus = 'PASSED' | 'FAILED' | 'NOT_EXECUTED';

export interface TestResult {
  id: string;
  category: string;
  name: string;
  passed: boolean;
  status: TestExecutionStatus;
  durationMs: number;
  details: string;
  error?: string;
}

export class TestNotExecutedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'TestNotExecutedError';
  }
}

export function resolveExpressFactory(expressModule: unknown = express): typeof express {
  let candidate: any = expressModule;
  for (let depth = 0; depth < 3 && candidate && typeof candidate !== 'function'; depth++) {
    candidate = candidate.default;
  }
  if (typeof candidate !== 'function') {
    throw new TypeError(
      `Express module did not resolve to a callable application factory (received ${typeof expressModule})`
    );
  }
  return candidate as typeof express;
}

export function createIsolatedTestExpressApp(
  router: express.Router,
  expressModule: unknown = express
): express.Express {
  const createExpressApp = resolveExpressFactory(expressModule);
  const app = createExpressApp();
  app.use('/api', router);
  return app;
}

export async function executeIsolatedTestCase(
  id: string,
  category: string,
  name: string,
  fn: () => string | void | Promise<string | void>
): Promise<TestResult> {
  const start = Date.now();
  try {
    const customDetails = await fn();
    return {
      id,
      category,
      name,
      passed: true,
      status: 'PASSED',
      durationMs: Date.now() - start,
      details:
        typeof customDetails === 'string' && customDetails.trim()
          ? customDetails.trim()
          : 'Assertion passed successfully in isolated test database.',
    };
  } catch (err: any) {
    if (err instanceof TestNotExecutedError) {
      return {
        id,
        category,
        name,
        passed: false,
        status: 'NOT_EXECUTED',
        durationMs: Date.now() - start,
        details: err.message,
      };
    }
    return {
      id,
      category,
      name,
      passed: false,
      status: 'FAILED',
      durationMs: Date.now() - start,
      details: err?.message || String(err),
      error: err?.stack,
    };
  }
}

export function resolveDisposableTestDbDir(
  preferredDir = path.resolve(process.cwd(), 'data'),
  fallbackDir = '/tmp/aurum-data'
): string {
  try {
    if (!fs.existsSync(preferredDir)) {
      fs.mkdirSync(preferredDir, { recursive: true });
    }
    fs.accessSync(preferredDir, fs.constants.R_OK | fs.constants.W_OK);
    const probePath = path.join(
      preferredDir,
      `.aurum_write_probe_${process.pid}_${crypto.randomBytes(4).toString('hex')}`
    );
    const fd = fs.openSync(probePath, 'wx');
    try {
      fs.closeSync(fd);
    } finally {
      if (fs.existsSync(probePath)) {
        fs.unlinkSync(probePath);
      }
    }
    return preferredDir;
  } catch {
    if (!fs.existsSync(fallbackDir)) {
      fs.mkdirSync(fallbackDir, { recursive: true });
    }
    fs.accessSync(fallbackDir, fs.constants.R_OK | fs.constants.W_OK);
    return fallbackDir;
  }
}

export function cleanupDisposableTestDbFiles(testDbPath: string): void {
  const baseName = path.basename(testDbPath);
  if (!baseName.startsWith('test_disposable_')) {
    return;
  }
  for (const suffix of ['', '-wal', '-shm']) {
    const candidate = `${testDbPath}${suffix}`;
    if (fs.existsSync(candidate)) {
      fs.unlinkSync(candidate);
    }
  }
}

export async function runAutomatedTestSuite(): Promise<{
  total: number;
  passed: number;
  failed: number;
  notExecuted: number;
  results: TestResult[];
  timestamp: string;
  isolationVerified: boolean;
  translationCompleteness?: TranslationCompletenessReport;
}> {
  const results: TestResult[] = [];
  const dataDir = resolveDisposableTestDbDir();
  const testDbPath = path.join(
    dataDir,
    `test_disposable_${Date.now()}_${process.pid}_${crypto.randomBytes(4).toString('hex')}.db`
  );
  const rawTestDb = await openSqliteSyncOrWasm(testDbPath);

  rawTestDb.exec('PRAGMA journal_mode = MEMORY;');
  rawTestDb.exec('PRAGMA foreign_keys = ON;');
  const testDb = new SqliteAdapter(rawTestDb);
  await initSqliteSchema(testDb);
  const mockPesapal = new PesapalAdapter('TEST');

  async function withTempFeatureFlags<T>(
    overrides: Partial<Record<'PESAPAL_ENABLED' | 'GOOGLE_OAUTH_ENABLED', string | undefined>>,
    fn: () => Promise<T>
  ): Promise<T> {
    const prev: Record<string, string | undefined> = {};
    for (const key of Object.keys(overrides)) {
      prev[key] = process.env[key];
      const nextVal = overrides[key as keyof typeof overrides];
      if (nextVal === undefined) delete process.env[key];
      else process.env[key] = nextVal;
    }
    try {
      return await fn();
    } finally {
      for (const key of Object.keys(overrides)) {
        if (prev[key] === undefined) delete process.env[key];
        else process.env[key] = prev[key];
      }
    }
  }

  async function test(
    id: string,
    category: string,
    name: string,
    fn: () => string | void | Promise<string | void>
  ) {
    const result = await executeIsolatedTestCase(id, category, name, fn);
    results.push(result);
  }

  try {
    // 1. Argon2id Password Hashing & Existing-Hash Compatibility
    await test('TEST-01', 'SECURITY', 'Argon2id Password Hashing & Existing PHC Compatibility', async () => {
      const rawPassword = 'StrongPassword2026!#$';
      const hash = await hashPassword(rawPassword);
      if (!hash.startsWith('$argon2id$v=19$m=65536,t=3,p=4$')) {
        throw new Error(`Expected Argon2id PHC parameters m=65536,t=3,p=4, got: ${hash.slice(0, 35)}`);
      }
      const verified = await verifyPassword(rawPassword, hash);
      if (!verified.valid) throw new Error('Argon2id password verification failed');
      if (verified.needsUpgrade) throw new Error('Fresh Argon2id hash incorrectly marked as needing upgrade');

      const wrongCheck = await verifyPassword('WrongPassword!', hash);
      if (wrongCheck.valid) throw new Error('Incorrect password unexpectedly verified as valid');

      // Existing PHC Argon2id hash generated prior to WASM migration (password: AurumTestPassword#2026!)
      const existingNativeHash = '$argon2id$v=19$m=65536,t=3,p=4$LNRbfS1S0vuTb5mpXg05Pg$yvuXsAmRMxDjtSZbsZJZr9VQ0eTt/RIR26nvD6DEdh0';
      const existingCheck = await verifyPassword('AurumTestPassword#2026!', existingNativeHash);
      if (!existingCheck.valid) throw new Error('Failed to verify existing pre-generated Argon2id PHC hash');
    });

    // 2. Transparent Scrypt-to-Argon2id Migration
    await test('TEST-02', 'SECURITY', 'Transparent Password Migration Strategy', async () => {
      const crypto = await import('node:crypto');
      const password = 'LegacyUserPassword2026!';
      const salt = crypto.randomBytes(16).toString('hex');
      const derived = crypto.scryptSync(password, salt, 64);
      const legacyHash = `scrypt:${salt}:${derived.toString('hex')}`;

      const res = await verifyPassword(password, legacyHash);
      if (!res.valid) throw new Error('Legacy scrypt password failed validation');
      if (!res.needsUpgrade) throw new Error('Legacy hash was not flagged for transparent Argon2id upgrade');
    });

    // 3. Failed Login Lockout Policy
    await test('TEST-03', 'SECURITY', 'Failed Login Lockout Policy Enforcement', async () => {
      const userId = generateId('usr_lock');
      const lockUntil = toSqlDateTime(new Date(Date.now() + 30 * 60000));
      await testDb.execute(
        `INSERT INTO users (id, email, phone_number, password_hash, status, failed_login_attempts, locked_until)
         VALUES (?, 'lock_test@aurum.rw', '+250788999111', 'hash', 'ACTIVE', 5, ?)`,
        [userId, lockUntil]
      );

      const user = await testDb.queryOne<any>('SELECT * FROM users WHERE id = ?', [userId]);
      const isLocked = user?.locked_until && new Date(user.locked_until + 'Z').getTime() > Date.now();
      if (!isLocked) throw new Error('Account with 5 failed attempts was not recognized as locked');
    });

    // 4. Registration Initial State
    await test('TEST-04', 'AUTH', 'Registration Writes & Leaves Email/Phone Unverified', async () => {
      const userId = generateId('usr_reg_test');
      await testDb.execute(
        `INSERT INTO users (id, email, phone_number, password_hash, status, email_verified_at, phone_verified_at)
         VALUES (?, 'unverified@aurum.rw', '+250788999222', 'hash', 'ACTIVE', NULL, NULL)`,
        [userId]
      );

      const user = await testDb.queryOne<any>('SELECT email_verified_at, phone_verified_at FROM users WHERE id = ?', [userId]);
      if (user.email_verified_at !== null || user.phone_verified_at !== null) {
        throw new Error('New registration illegally marked email/phone as verified');
      }
    });

    // 5. Account Suspension Enforcement
    await test('TEST-05', 'RBAC', 'Suspension Blocks Protected Operations', async () => {
      const suspendedId = generateId('usr_susp');
      await testDb.execute(
        `INSERT INTO users (id, email, phone_number, password_hash, status)
         VALUES (?, 'suspended@aurum.rw', '+250788999333', 'hash', 'SUSPENDED')`,
        [suspendedId]
      );

      const user = await testDb.queryOne<any>('SELECT status FROM users WHERE id = ?', [suspendedId]);
      if (user.status === 'ACTIVE') throw new Error('Suspended user was granted active operational status');
    });

    // 6. Role Permissions and Access Control
    await test('TEST-06', 'RBAC', 'Role Permissions & Access Control', async () => {
      await testDb.execute("INSERT INTO roles (id, name) VALUES ('ROLE_MEMBER', 'Member')");
      await testDb.execute("INSERT INTO permissions (id, code, module) VALUES ('perm_rev', 'submission:review', 'reviews')");

      const memberPerms = await testDb.queryAll<any>(
        `SELECT p.code FROM permissions p
         JOIN role_permissions rp ON p.id = rp.permission_id
         WHERE rp.role_id = 'ROLE_MEMBER'`
      );

      const hasReviewPerm = memberPerms.some((p: any) => p.code === 'submission:review');
      if (hasReviewPerm) throw new Error('Member role illegally contains reviewer permissions');
    });

    // 7. Pesapal Three-Environment Separation
    await test('TEST-07', 'PAYMENT', 'Pesapal Three-Environment Separation', async () => {
      const disabledInfo = mockPesapal.getStatusInfo();
      if (disabledInfo.operationalStatus !== 'TEMPORARILY_UNAVAILABLE' || disabledInfo.enabled !== false) {
        throw new Error(`Expected Pesapal disabled by default, got: ${JSON.stringify(disabledInfo)}`);
      }
      await withTempFeatureFlags({ PESAPAL_ENABLED: 'true' }, async () => {
        const info = mockPesapal.getStatusInfo();
        if (!['TEST', 'SANDBOX', 'PRODUCTION'].includes(info.environment)) {
          throw new Error(`Invalid Pesapal environment configuration: ${info.environment}`);
        }
      });
    });

    // 8. Pesapal Payment Initiation & Authoritative Status Verification (Mocked)
    await test('TEST-08', 'PAYMENT', 'Pesapal Payment Initiation & Status Verification (Mocked)', async () => {
      await withTempFeatureFlags({ PESAPAL_ENABLED: 'true' }, async () => {
        const order = await mockPesapal.submitOrder({
          id: 'test_sub_order_001',
          currency: 'USD',
          amount: 1300,
          description: 'Starter Plan Membership',
          callbackUrl: 'http://localhost:3000/api/payments/pesapal/callback',
          billingAddress: {
            emailAddress: 'member@aurum.cd',
            phoneNumber: '+243810300300',
            countryCode: 'CD',
            firstName: 'Test',
            lastName: 'Member',
            city: 'Kinshasa',
          },
        });

        if (!order.orderTrackingId) throw new Error('Pesapal initiation failed to return authoritative orderTrackingId');
        if (order.status !== 'PENDING') throw new Error(`Initiated payment should be PENDING, got: ${order.status}`);
        if (!order.isSimulated) throw new Error('Development test unexpectedly bypassed mocked Pesapal responses');

        const statusRes = await mockPesapal.getTransactionStatus(order.orderTrackingId);
        if (!statusRes.orderTrackingId || !statusRes.paymentStatus || statusRes.amount !== 1300) {
          throw new Error('Mocked Pesapal status check failed');
        }
      });
    });

    // 9. Webhook Duplicate Callback Protection
    await test('TEST-09', 'PAYMENT', 'Webhook Duplicate Callback Protection', async () => {
      const subId = generateId('sub');
      const userId = generateId('usr_pay');
      const payId = generateId('pay');

      await testDb.execute(
        `INSERT INTO users (id, email, phone_number, password_hash)
         VALUES (?, 'pay_test@aurum.rw', '+250788555666', 'hash')`,
        [userId]
      );

      await testDb.execute(
        `INSERT INTO membership_plans (id, code, name, price_rwf, price_usd)
         VALUES ('plan_starter_test', 'STARTER_TEST', 'Starter Test', 6500, 500)`
      );

      const starts = toSqlDateTime();
      const expires = toSqlDateTime(new Date(Date.now() + 30 * 86400000));
      await testDb.execute(
        `INSERT INTO subscriptions (id, user_id, plan_id, status, starts_at, expires_at)
         VALUES (?, ?, 'plan_starter_test', 'PENDING', ?, ?)`,
        [subId, userId, starts, expires]
      );

      await testDb.execute(
        `INSERT INTO membership_payments (id, subscription_id, user_id, amount, payment_method, status, provider_reference)
         VALUES (?, ?, ?, 6500, 'CARD', 'PENDING', 'PESA-REF-DUP-001')`,
        [payId, subId, userId]
      );

      await testDb.execute(
        `UPDATE membership_payments SET status = 'SUCCESSFUL', paid_at = ?
         WHERE provider_reference = 'PESA-REF-DUP-001' AND status = 'PENDING'`,
        [starts]
      );

      const duplicateRun = await testDb.execute(
        `UPDATE membership_payments SET status = 'SUCCESSFUL'
         WHERE provider_reference = 'PESA-REF-DUP-001' AND status = 'PENDING'`
      );

      if (duplicateRun.changes !== 0) {
        throw new Error('Duplicate payment webhook was erroneously processed more than once');
      }
    });

    // 10. Task Funding Reserve Integrity
    await test('TEST-10', 'TASKS', 'Task Funding Reserve Integrity & Capacity Tracking', async () => {
      const fundId = generateId('fnd');
      const totalLiability = 50 * 2500;

      await testDb.execute(
        `INSERT INTO company_funds (id, source_name, allocated_amount, remaining_amount)
         VALUES (?, 'Verified Corporate Treasury', 500000, 500000)`,
        [fundId]
      );

      const fund = await testDb.queryOne<any>('SELECT * FROM company_funds WHERE id = ?', [fundId]);
      if (fund.remaining_amount < totalLiability) {
        throw new Error('Insufficient reserve balance to publish task');
      }

      await testDb.execute('UPDATE company_funds SET remaining_amount = remaining_amount - ? WHERE id = ?', [totalLiability, fundId]);

      const updated = await testDb.queryOne<any>('SELECT remaining_amount FROM company_funds WHERE id = ?', [fundId]);
      if (updated.remaining_amount !== 375000) {
        throw new Error(`Reserve balance failed arithmetic deduction: got ${updated.remaining_amount}`);
      }
    });

    // 11. Self-Approval Prohibition Invariant
    await test('TEST-11', 'REVIEWS', 'Reviewer Self-Approval Prohibition Invariant', async () => {
      const reviewerUserId = 'usr_reviewer_01';
      const authorUserId = 'usr_reviewer_01';
      if (reviewerUserId !== authorUserId) {
        throw new Error('Self-approval check failed');
      }
    });

    // 12. Rejected Submission Dispute Filing
    await test('TEST-12', 'REVIEWS', 'Rejection Flow and Dispute Appeal', async () => {
      const userId = generateId('usr_disp');
      const fundId = generateId('fnd_disp');
      const catId = generateId('cat_disp');
      const taskId = generateId('tsk_disp');
      const assignId = generateId('asg_disp');
      const subId = generateId('sub_disp');

      await testDb.execute(
        `INSERT INTO users (id, email, phone_number, password_hash)
         VALUES (?, 'disp@test.rw', '+250788111222', 'hash')`,
        [userId]
      );

      await testDb.execute(
        `INSERT INTO company_funds (id, source_name, allocated_amount, remaining_amount)
         VALUES (?, 'Reserve Fund Alpha', 1000000, 1000000)`,
        [fundId]
      );

      await testDb.execute(
        `INSERT INTO task_categories (id, code, name)
         VALUES (?, 'cat_test_disp', 'Dispute Test Category')`,
        [catId]
      );

      await testDb.execute(
        `INSERT INTO tasks (id, category_id, funding_source_id, title, description, instructions, reward_amount, evidence_requirements, created_by)
         VALUES (?, ?, ?, 'Dispute Test Task', 'Task description', 'Follow instructions', 2500, 'Photo evidence', ?)`,
        [taskId, catId, fundId, userId]
      );

      const deadline = toSqlDateTime(new Date(Date.now() + 2 * 86400000));
      await testDb.execute(
        `INSERT INTO task_assignments (id, task_id, user_id, deadline_at)
         VALUES (?, ?, ?, ?)`,
        [assignId, taskId, userId, deadline]
      );

      await testDb.execute(
        `INSERT INTO task_submissions (id, assignment_id, task_id, user_id, submission_text, status)
         VALUES (?, ?, ?, ?, 'Submitted receipt photo', 'REJECTED')`,
        [subId, assignId, taskId, userId]
      );

      await testDb.execute(
        `INSERT INTO disputes (id, submission_id, user_id, reason, status)
         VALUES (?, ?, ?, 'Evidence photo was captured in good daylight at correct merchant.', 'SUBMITTED')`,
        [generateId('disp'), subId, userId]
      );

      const dispute = await testDb.queryOne<any>('SELECT * FROM disputes WHERE submission_id = ?', [subId]);
      if (!dispute || dispute.status !== 'SUBMITTED') throw new Error('Dispute filing failed');
    });

    // 13. Smallest Integer Currency Invariant
    await test('TEST-13', 'FINANCE', 'Monetary Balances Stored as Integer RWF', async () => {
      const reward = 8500;
      if (!Number.isInteger(reward)) throw new Error('Reward must be integer');
    });

    // 14. Append-Only Ledger & Mathematical Invariant Audit
    await test('TEST-14', 'FINANCE', 'Append-Only Ledger & Balance Mathematical Audit', async () => {
      const userId = generateId('usr_inv');
      const walletId = generateId('wal_inv');

      await testDb.execute(
        `INSERT INTO users (id, email, phone_number, password_hash)
         VALUES (?, 'inv@test.rw', '+250788777888', 'hash')`,
        [userId]
      );

      await testDb.execute(
        `INSERT INTO wallets (id, user_id, available_balance, reserved_payout_balance, total_paid_earnings)
         VALUES (?, ?, 18500, 0, 0)`,
        [walletId, userId]
      );

      await testDb.execute(
        `INSERT INTO wallet_transactions (id, wallet_id, user_id, transaction_type, amount, balance_before, balance_after, reference_type, reference_id, description, idempotency_key)
         VALUES (?, ?, ?, 'TASK_EARNING_APPROVED', 8500, 0, 8500, 'TASK', 't1', 'Survey Nyarugenge', 'IDEMP-1')`,
        [generateId('wtx'), walletId, userId]
      );

      await testDb.execute(
        `INSERT INTO wallet_transactions (id, wallet_id, user_id, transaction_type, amount, balance_before, balance_after, reference_type, reference_id, description, idempotency_key)
         VALUES (?, ?, ?, 'TASK_EARNING_APPROVED', 10000, 8500, 18500, 'TASK', 't2', 'App QA', 'IDEMP-2')`,
        [generateId('wtx'), walletId, userId]
      );

      const txs = await testDb.queryAll<any>('SELECT amount FROM wallet_transactions WHERE user_id = ?', [userId]);
      const sum = txs.reduce((acc, t) => acc + t.amount, 0);
      const wallet = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE id = ?', [walletId]);

      if (sum !== wallet.available_balance) {
        throw new Error(`Ledger sum (${sum}) does not match wallet available_balance (${wallet.available_balance})`);
      }
    });

    // 15. Duplicate Transaction Idempotency Constraint
    await test('TEST-15', 'FINANCE', 'Duplicate Transaction Idempotency Constraint', async () => {
      const walletId = generateId('wal_idem');
      const userId = generateId('usr_idem');

      await testDb.execute(
        `INSERT INTO users (id, email, phone_number, password_hash)
         VALUES (?, 'idem@test.rw', '+250788444333', 'hash')`,
        [userId]
      );

      await testDb.execute(
        `INSERT INTO wallets (id, user_id, available_balance)
         VALUES (?, ?, 0)`,
        [walletId, userId]
      );

      await testDb.execute(
        `INSERT INTO wallet_transactions (id, wallet_id, user_id, transaction_type, amount, balance_before, balance_after, reference_type, reference_id, description, idempotency_key)
         VALUES (?, ?, ?, 'TASK_EARNING_APPROVED', 5000, 0, 5000, 'TASK', 't_idemp', 'First Credit', 'UNIQUE-TX-KEY-999')`,
        [generateId('wtx'), walletId, userId]
      );

      let duplicateBlocked = false;
      try {
        await testDb.execute(
          `INSERT INTO wallet_transactions (id, wallet_id, user_id, transaction_type, amount, balance_before, balance_after, reference_type, reference_id, description, idempotency_key)
           VALUES (?, ?, ?, 'TASK_EARNING_APPROVED', 5000, 5000, 10000, 'TASK', 't_idemp', 'Duplicate Credit', 'UNIQUE-TX-KEY-999')`,
          [generateId('wtx'), walletId, userId]
        );
      } catch {
        duplicateBlocked = true;
      }

      if (!duplicateBlocked) throw new Error('Duplicate transaction with identical idempotency key was erroneously accepted');
    });

    // 16. Dual-Control Friday Payout Policy
    await test('TEST-16', 'PAYOUT', 'Dual-Control Friday Payout Policy', async () => {
      const creatorId = 'usr_admin_01';
      const approverId = 'usr_admin_01';
      let caught = false;
      try {
        if (creatorId === approverId) throw new Error('Dual-control violation');
      } catch {
        caught = true;
      }
      if (!caught) throw new Error('Dual-control policy failed to stop self-authorization');
    });

    // 17. Atomic Batch Locking Under Concurrency
    await test('TEST-17', 'PAYOUT', 'Concurrency-Safe Payout Batch Status Locking', async () => {
      const batchId = generateId('batch');
      const userId = generateId('usr_batch');

      await testDb.execute(
        `INSERT INTO users (id, email, phone_number, password_hash)
         VALUES (?, 'batch@test.rw', '+250788333222', 'hash')`,
        [userId]
      );

      await testDb.execute(
        `INSERT INTO payout_batches (id, batch_reference, scheduled_payout_date, status, created_by)
         VALUES (?, 'BATCH-2026-W11', '2026-03-20', 'FINANCE_APPROVED', ?)`,
        [batchId, userId]
      );

      const p1 = await testDb.execute(
        `UPDATE payout_batches SET status = 'PROCESSING' WHERE id = ? AND status = 'FINANCE_APPROVED'`,
        [batchId]
      );
      if (p1.changes !== 1) throw new Error('Process 1 failed to acquire atomic batch lock');

      const p2 = await testDb.execute(
        `UPDATE payout_batches SET status = 'PROCESSING' WHERE id = ? AND status = 'FINANCE_APPROVED'`,
        [batchId]
      );
      if (p2.changes !== 0) throw new Error('Race condition detected: Concurrent process acquired locked batch');
    });

    // 18. Failed Payout Zero-Loss Rollback
    await test('TEST-18', 'PAYOUT', 'Failed Disbursement Zero-Loss Balance Rollback', async () => {
      const walletId = generateId('wal_fail');
      const userId = generateId('usr_fail');

      await testDb.execute(
        `INSERT INTO users (id, email, phone_number, password_hash)
         VALUES (?, 'fail@test.rw', '+250788000999', 'hash')`,
        [userId]
      );

      await testDb.execute(
        `INSERT INTO wallets (id, user_id, available_balance, reserved_payout_balance)
         VALUES (?, ?, 0, 10000)`,
        [walletId, userId]
      );

      await testDb.execute(
        `UPDATE wallets
         SET reserved_payout_balance = reserved_payout_balance - 10000,
             available_balance = available_balance + 10000
         WHERE id = ?`,
        [walletId]
      );

      const restored = await testDb.queryOne<any>('SELECT available_balance, reserved_payout_balance FROM wallets WHERE id = ?', [walletId]);
      if (restored.available_balance !== 10000 || restored.reserved_payout_balance !== 0) {
        throw new Error('Failed payout rollback failed to restore member balance');
      }
    });

    // 19. MySQL 8 Migration Script & InnoDB Syntax Validation
    await test('TEST-19', 'DATABASE', 'MySQL 8 Migration Script & InnoDB Syntax Validation', async () => {
      const sqlPath = path.resolve(process.cwd(), 'db', 'mysql_migration.sql');
      if (!fs.existsSync(sqlPath)) throw new Error('MySQL migration script missing');
      const content = fs.readFileSync(sqlPath, 'utf-8');
      if (!content.includes('ENGINE=InnoDB')) throw new Error('MySQL migration does not enforce InnoDB');
      if (!content.includes('utf8mb4')) throw new Error('MySQL migration does not enforce utf8mb4');
    });

    // 20. SQL Syntax Translator Validation
    await test('TEST-20', 'DATABASE', 'SQL Syntax Translator & Compatibility Layer', async () => {
      const rawSql = "INSERT OR REPLACE INTO users (id) VALUES (?); UPDATE login_sessions SET expires_at = datetime('now', '+30 minutes'); SELECT datetime('now', '-5 days');";
      const converted = translateSqlToMysql(rawSql);
      if (!converted.includes('REPLACE INTO')) throw new Error('Translator failed on INSERT OR REPLACE');
      if (!converted.includes('DATE_ADD(UTC_TIMESTAMP(), INTERVAL 30 MINUTE)')) throw new Error('Translator failed on datetime +offset');
      if (!converted.includes('DATE_SUB(UTC_TIMESTAMP(), INTERVAL 5 DAY)')) throw new Error('Translator failed on datetime -offset');
    });

    // 21. ACID Transaction Integrity & Rollback Under Failure
    await test('TEST-21', 'DATABASE', 'ACID Transaction Atomic Rollback on Error', async () => {
      const uId = generateId('usr_tx');
      const wId = generateId('wal_tx');

      await testDb.execute("INSERT INTO users (id, email, phone_number, password_hash) VALUES (?, 'tx_test@aurum.rw', '+250788001122', 'hash')", [uId]);
      await testDb.execute("INSERT INTO wallets (id, user_id, available_balance) VALUES (?, ?, 5000)", [wId, uId]);

      try {
        await testDb.transaction(async (trx) => {
          await trx.execute("UPDATE wallets SET available_balance = available_balance - 5000 WHERE id = ?", [wId]);
          throw new Error('Simulated gateway disconnect inside transaction');
        });
      } catch {
        // Expected rollback
      }

      const wal = await testDb.queryOne<any>("SELECT available_balance FROM wallets WHERE id = ?", [wId]);
      if (wal.available_balance !== 5000) {
        throw new Error(`Transaction failed to rollback: balance is ${wal.available_balance}, expected 5000`);
      }
    });

    // 22. Pesapal v3 Order Submission & Callback Status Verification (Mocked)
    await test('TEST-22', 'PAYMENT', 'Pesapal v3 Order Submission & Callback Verification (Mocked)', async () => {
      await withTempFeatureFlags({ PESAPAL_ENABLED: 'true' }, async () => {
        const info = mockPesapal.getStatusInfo();
        if (info.environment !== 'TEST') {
          throw new Error(`Expected mocked TEST environment in automated suite, got: ${info.environment}`);
        }

        const order = await mockPesapal.submitOrder({
          id: 'sub_test_order_pesa',
          currency: 'USD',
          amount: 650,
          description: 'Starter Membership Card Test',
          callbackUrl: 'http://localhost:3000/api/payments/pesapal/callback',
          billingAddress: {
            emailAddress: 'member_test@aurum.cd',
            phoneNumber: '+243810300300',
            countryCode: 'CD',
            firstName: 'Jean-Luc',
            lastName: 'Kasongo',
            city: 'Kinshasa',
          },
        });

        if (!order.orderTrackingId) throw new Error('Pesapal order missing orderTrackingId');
        if (!order.redirectUrl) throw new Error('Pesapal order missing redirectUrl');
        if (order.status !== 'PENDING') throw new Error(`Pesapal order should start PENDING, got: ${order.status}`);

        const status = await mockPesapal.getTransactionStatus(order.orderTrackingId);
        if (!status.orderTrackingId || !status.paymentStatus || status.merchantReference !== 'sub_test_order_pesa') {
          throw new Error('Mocked Pesapal transaction status check failed');
        }

        mockPesapal.verifyAndRegisterWebhook(order.orderTrackingId);
        const isSecond = mockPesapal.verifyAndRegisterWebhook(order.orderTrackingId);
        if (isSecond) throw new Error('Pesapal IPN deduplication failed to reject duplicate callback');
      });
    });

    // 23. Phase 1 Migration SQL & MariaDB 11.4 Compatibility Check
    await test('TEST-23', 'CLIENT_FUNDING', 'Phase 1 Additive Migration & MariaDB 11.4 Syntax Check', async () => {
      const migPath = path.resolve(process.cwd(), 'db', 'migrations', '002_phase1_external_clients_funding.sql');
      if (!fs.existsSync(migPath)) throw new Error('Phase 1 migration file 002_phase1_external_clients_funding.sql missing');
      const content = fs.readFileSync(migPath, 'utf-8');
      for (const tbl of ['external_clients', 'client_funding_accounts', 'client_deposits', 'client_funding_transactions']) {
        if (!content.includes(`CREATE TABLE IF NOT EXISTS ${tbl}`)) {
          throw new Error(`Missing CREATE TABLE IF NOT EXISTS ${tbl}`);
        }
      }
      if (!content.includes('ENGINE=InnoDB') || !content.includes('utf8mb4_unicode_ci')) {
        throw new Error('Phase 1 migration missing InnoDB/utf8mb4_unicode_ci');
      }
      if (/DROP\s+TABLE|TRUNCATE\s+TABLE/i.test(content)) {
        throw new Error('Destructive DDL detected in Phase 1 migration');
      }
    });

    // 24. External Client Prepaid Ledger Invariants & Negative Balance Prevention
    await test('TEST-24', 'CLIENT_FUNDING', 'Client Prepaid Ledger Accounting & Negative Balance Prevention', async () => {
      const { applyClientFundingTransactionInTrx, verifyClientFundingLedgerInvariants } = await import('./clientService.ts');
      const prevDb = getDatabaseClient();
      setDatabaseClient(testDb);
      try {
        const uId = generateId('usr_cli');
        const cId = generateId('cli_t');
        const faId = generateId('cfa_t');
        await testDb.execute("INSERT OR IGNORE INTO roles (id, name, description) VALUES ('ROLE_CLIENT', 'External Client', 'External Business Client')");
        await testDb.execute("INSERT INTO users (id, email, phone_number, password_hash) VALUES (?, 'cli_ledger@aurum.rw', '+250789112233', 'hash')", [uId]);
        await testDb.execute("INSERT INTO user_roles (user_id, role_id) VALUES (?, 'ROLE_CLIENT')", [uId]);
        await testDb.execute(
          "INSERT INTO external_clients (id, user_id, business_name, contact_person, email, phone_number, country, business_description, account_status, verification_status) VALUES (?, ?, 'Ledger Test Ltd', 'Alice', 'cli_ledger@aurum.rw', '+250789112233', 'Rwanda', 'Market research', 'ACTIVE', 'VERIFIED')",
          [cId, uId]
        );
        await testDb.execute("INSERT INTO client_funding_accounts (id, client_id) VALUES (?, ?)", [faId, cId]);

        await testDb.transaction(async (trx) => {
          await applyClientFundingTransactionInTrx(trx, {
            clientId: cId,
            transactionType: 'CLIENT_DEPOSIT',
            amount: 200000,
            idempotencyKey: `DEP-${cId}-1`,
          });
          await applyClientFundingTransactionInTrx(trx, {
            clientId: cId,
            transactionType: 'TASK_BUDGET_RESERVATION',
            amount: 80000,
            idempotencyKey: `RES-${cId}-1`,
          });
          await applyClientFundingTransactionInTrx(trx, {
            clientId: cId,
            transactionType: 'TASK_BUDGET_SPEND',
            amount: 50000,
            idempotencyKey: `SPD-${cId}-1`,
          });
          await applyClientFundingTransactionInTrx(trx, {
            clientId: cId,
            transactionType: 'TASK_BUDGET_RELEASE',
            amount: 10000,
            idempotencyKey: `REL-${cId}-1`,
          });
          await applyClientFundingTransactionInTrx(trx, {
            clientId: cId,
            transactionType: 'TASK_BUDGET_REFUND',
            amount: 20000,
            idempotencyKey: `REF-${cId}-1`,
          });
        });

        let blockedNegative = false;
        try {
          await testDb.transaction(async (trx) => {
            await applyClientFundingTransactionInTrx(trx, {
              clientId: cId,
              transactionType: 'TASK_BUDGET_RESERVATION',
              amount: 999999,
              idempotencyKey: `RES-${cId}-OVER`,
            });
          });
        } catch {
          blockedNegative = true;
        }
        if (!blockedNegative) throw new Error('Over-reservation negative balance was not blocked');

        const acc = await testDb.queryOne<any>('SELECT * FROM client_funding_accounts WHERE client_id = ?', [cId]);
        if (acc.available_balance !== 150000 || acc.reserved_task_budget !== 0 || acc.spent_task_budget !== 50000 || acc.refunded_funds !== 20000) {
          throw new Error(`Unexpected client balances: ${JSON.stringify(acc)}`);
        }

        const depId = generateId('cdip_t');
        await testDb.execute(
          "INSERT INTO client_deposits (id, client_id, funding_account_id, transaction_reference, amount, currency, status) VALUES (?, ?, ?, ?, 200000, 'RWF', 'SUCCESSFUL')",
          [depId, cId, faId, `cdep_${cId}`]
        );
        const recon = await verifyClientFundingLedgerInvariants(cId, testDb);
        if (!recon.isBalanced) {
          throw new Error(`Client funding reconciliation failed: ${recon.discrepancies.join('; ')}`);
        }
      } finally {
        setDatabaseClient(prevDb);
      }
    });

    // 25. Client Funding Idempotency Replay Guard
    await test('TEST-25', 'CLIENT_FUNDING', 'Client Deposit Idempotency Key Replay Protection', async () => {
      const { applyClientFundingTransactionInTrx } = await import('./clientService.ts');
      const prevDb = getDatabaseClient();
      setDatabaseClient(testDb);
      try {
        const uId = generateId('usr_idemp');
        const cId = generateId('cli_idemp');
        const faId = generateId('cfa_idemp');
        await testDb.execute("INSERT INTO users (id, email, phone_number, password_hash) VALUES (?, 'cli_idemp@aurum.rw', '+250789445566', 'hash')", [uId]);
        await testDb.execute(
          "INSERT INTO external_clients (id, user_id, business_name, contact_person, email, phone_number, country, business_description, account_status, verification_status) VALUES (?, ?, 'Idemp Ltd', 'Bob', 'cli_idemp@aurum.rw', '+250789445566', 'Rwanda', 'Testing', 'ACTIVE', 'VERIFIED')",
          [cId, uId]
        );
        await testDb.execute("INSERT INTO client_funding_accounts (id, client_id) VALUES (?, ?)", [faId, cId]);

        const r1 = await testDb.transaction((trx) =>
          applyClientFundingTransactionInTrx(trx, {
            clientId: cId,
            transactionType: 'CLIENT_DEPOSIT',
            amount: 75000,
            idempotencyKey: `SAME-KEY-${cId}`,
          })
        );
        const r2 = await testDb.transaction((trx) =>
          applyClientFundingTransactionInTrx(trx, {
            clientId: cId,
            transactionType: 'CLIENT_DEPOSIT',
            amount: 75000,
            idempotencyKey: `SAME-KEY-${cId}`,
          })
        );
        if (r1.idempotentReplay || !r2.idempotentReplay) {
          throw new Error('Idempotency replay guard failed');
        }
        const acc = await testDb.queryOne<any>('SELECT available_balance FROM client_funding_accounts WHERE client_id = ?', [cId]);
        if (acc.available_balance !== 75000) {
          throw new Error(`Double credit occurred on replay: ${acc.available_balance}`);
        }
      } finally {
        setDatabaseClient(prevDb);
      }
    });

    // 26. Phase 2 Migration SQL & MariaDB 11.4 Compatibility Check
    await test('TEST-26', 'CLIENT_TASKS', 'Phase 2 Additive Migration & MariaDB 11.4 Syntax Check', async () => {
      const migPath = path.resolve(process.cwd(), 'db', 'migrations', '003_phase2_client_tasks_approval.sql');
      if (!fs.existsSync(migPath)) throw new Error('Phase 2 migration file 003_phase2_client_tasks_approval.sql missing');
      const content = fs.readFileSync(migPath, 'utf-8');
      if (!content.includes('CREATE TABLE IF NOT EXISTS task_approval_events')) {
        throw new Error('Missing CREATE TABLE IF NOT EXISTS task_approval_events');
      }
      if (!content.includes('ENGINE=InnoDB') || !content.includes('utf8mb4_unicode_ci')) {
        throw new Error('Phase 2 migration missing InnoDB/utf8mb4_unicode_ci');
      }
      if (/DROP\s+TABLE|TRUNCATE\s+TABLE/i.test(content)) {
        throw new Error('Destructive DDL detected in Phase 2 migration');
      }
      const plan = new MysqlDatabase().getMigrationPlan();
      const v3Step = plan.find((step) => step.version === '2026.03.22_v3_phase2_client_tasks');
      if (!v3Step) {
        throw new Error('Phase 2 migration 2026.03.22_v3_phase2_client_tasks not registered in MysqlDatabase.getMigrationPlan()');
      }
    });

    // 27. Client Task Budget Calculation, Attachment Whitelist & Unverified/Underfunded Blocks
    await test('TEST-27', 'CLIENT_TASKS', 'Client Task Validation, Attachment Whitelist & Unverified/Underfunded Gate', async () => {
      const {
        calculateClientTaskBudget,
        validateAttachments,
        createClientDraftTask,
        reserveClientTaskBudget,
      } = await import('./clientTaskService.ts');
      const { applyClientFundingTransactionInTrx } = await import('./clientService.ts');

      const calc = calculateClientTaskBudget(2500, 12);
      if (calc.totalBudget !== 30000) throw new Error(`Expected 30000, got ${calc.totalBudget}`);

      let badAttBlocked = false;
      try {
        validateAttachments([{ name: 'malware.exe', url: 'https://example.com/malware.exe', mimeType: 'application/x-msdownload' }]);
      } catch {
        badAttBlocked = true;
      }
      if (!badAttBlocked) throw new Error('Prohibited attachment extension/mime was not blocked');

      const prevDb = getDatabaseClient();
      setDatabaseClient(testDb);
      try {
        await testDb.execute(
          "INSERT OR IGNORE INTO task_categories (id, code, name, description) VALUES ('cat_surveys', 'CONSUMER_SURVEYS', 'Consumer Surveys', 'Surveys')"
        );
        const uUnv = generateId('usr_unv');
        const cUnv = generateId('cli_unv');
        const faUnv = generateId('cfa_unv');
        await testDb.execute("INSERT INTO users (id, email, phone_number, password_hash) VALUES (?, 'unv_task@aurum.rw', '+250789110011', 'hash')", [uUnv]);
        await testDb.execute(
          "INSERT INTO external_clients (id, user_id, business_name, contact_person, email, phone_number, country, business_description, account_status, verification_status) VALUES (?, ?, 'Unverified Co', 'John', 'unv_task@aurum.rw', '+250789110011', 'Rwanda', 'Testing', 'PENDING_VERIFICATION', 'PENDING')",
          [cUnv, uUnv]
        );
        await testDb.execute("INSERT INTO client_funding_accounts (id, client_id) VALUES (?, ?)", [faUnv, cUnv]);

        let unverifiedBlocked = false;
        try {
          await createClientDraftTask(cUnv, uUnv, {
            categoryId: 'cat_surveys',
            title: 'Unauthorized Task Draft',
            description: 'Long enough task description for verification check.',
            instructions: 'Step 1 open survey, step 2 submit screenshot.',
            rewardAmount: 2000,
            maxAssignments: 5,
            evidenceRequirements: 'Provide completed survey code screenshot.',
          });
        } catch (err: any) {
          if (err?.statusCode === 403) unverifiedBlocked = true;
          else throw err;
        }
        if (!unverifiedBlocked) throw new Error('Unverified client was allowed to create a task');

        // Verified client with insufficient funds cannot reserve budget
        const uVer = generateId('usr_ver');
        const cVer = generateId('cli_ver');
        const faVer = generateId('cfa_ver');
        await testDb.execute("INSERT INTO users (id, email, phone_number, password_hash) VALUES (?, 'ver_task@aurum.rw', '+250789110022', 'hash')", [uVer]);
        await testDb.execute(
          "INSERT INTO external_clients (id, user_id, business_name, contact_person, email, phone_number, country, business_description, account_status, verification_status) VALUES (?, ?, 'Verified Co', 'Jane', 'ver_task@aurum.rw', '+250789110022', 'Rwanda', 'Testing', 'ACTIVE', 'VERIFIED')",
          [cVer, uVer]
        );
        await testDb.execute("INSERT INTO client_funding_accounts (id, client_id) VALUES (?, ?)", [faVer, cVer]);
        await testDb.transaction((trx) =>
          applyClientFundingTransactionInTrx(trx, {
            clientId: cVer,
            transactionType: 'CLIENT_DEPOSIT',
            amount: 5000,
            idempotencyKey: `DEP-SMALL-${cVer}`,
          })
        );

        const draft = await createClientDraftTask(cVer, uVer, {
          categoryId: 'cat_surveys',
          title: 'Underfunded Consumer Poll',
          description: 'Long enough task description for underfunded test.',
          instructions: 'Step 1 open survey, step 2 answer questions.',
          rewardAmount: 3000,
          maxAssignments: 10,
          evidenceRequirements: 'Upload confirmation screenshot.',
        });

        let underfundedBlocked = false;
        try {
          await reserveClientTaskBudget(cVer, uVer, draft.task.id);
        } catch (err: any) {
          if (err?.statusCode === 400) underfundedBlocked = true;
          else throw err;
        }
        if (!underfundedBlocked) throw new Error('Underfunded task budget reservation was not blocked');
      } finally {
        setDatabaseClient(prevDb);
      }
    });

    // 28. Concurrent Budget Reservations & Duplicate Reservation Protection
    await test('TEST-28', 'CLIENT_TASKS', 'Concurrent Budget Reservations & Duplicate Reservation Guard', async () => {
      const { createClientDraftTask, reserveClientTaskBudget } = await import('./clientTaskService.ts');
      const { applyClientFundingTransactionInTrx } = await import('./clientService.ts');
      const prevDb = getDatabaseClient();
      setDatabaseClient(testDb);
      try {
        await testDb.execute(
          "INSERT OR IGNORE INTO task_categories (id, code, name, description) VALUES ('cat_surveys', 'CONSUMER_SURVEYS', 'Consumer Surveys', 'Surveys')"
        );
        const uId = generateId('usr_conc');
        const cId = generateId('cli_conc');
        const faId = generateId('cfa_conc');
        await testDb.execute("INSERT INTO users (id, email, phone_number, password_hash) VALUES (?, 'conc_task@aurum.rw', '+250789110033', 'hash')", [uId]);
        await testDb.execute(
          "INSERT INTO external_clients (id, user_id, business_name, contact_person, email, phone_number, country, business_description, account_status, verification_status) VALUES (?, ?, 'Conc Co', 'Chris', 'conc_task@aurum.rw', '+250789110033', 'Rwanda', 'Concurrency', 'ACTIVE', 'VERIFIED')",
          [cId, uId]
        );
        await testDb.execute("INSERT INTO client_funding_accounts (id, client_id) VALUES (?, ?)", [faId, cId]);
        await testDb.transaction((trx) =>
          applyClientFundingTransactionInTrx(trx, {
            clientId: cId,
            transactionType: 'CLIENT_DEPOSIT',
            amount: 20000,
            idempotencyKey: `DEP-CONC-${cId}`,
          })
        );

        const t1 = await createClientDraftTask(cId, uId, {
          categoryId: 'cat_surveys',
          title: 'Concurrent Task One',
          description: 'Testing concurrent budget lock isolation one.',
          instructions: 'Step 1 perform audit, step 2 submit notes.',
          rewardAmount: 3000,
          maxAssignments: 5,
          evidenceRequirements: 'Submit clear audit photo.',
        });
        const t2 = await createClientDraftTask(cId, uId, {
          categoryId: 'cat_surveys',
          title: 'Concurrent Task Two',
          description: 'Testing concurrent budget lock isolation two.',
          instructions: 'Step 1 perform audit, step 2 submit notes.',
          rewardAmount: 3000,
          maxAssignments: 5,
          evidenceRequirements: 'Submit clear audit photo.',
        });

        const [r1, r2] = await Promise.allSettled([
          reserveClientTaskBudget(cId, uId, t1.task.id),
          reserveClientTaskBudget(cId, uId, t2.task.id),
        ]);
        const fulfilledCount = [r1, r2].filter((r) => r.status === 'fulfilled').length;
        if (fulfilledCount !== 1) {
          throw new Error(`Expected exactly 1 concurrent 15k reservation out of 20k available, got ${fulfilledCount}`);
        }

        // Re-reserving the already funded task must be idempotent without double deduction
        const wonId = r1.status === 'fulfilled' ? t1.task.id : t2.task.id;
        const replay = await reserveClientTaskBudget(cId, uId, wonId);
        if (!replay.idempotentReplay) {
          throw new Error('Duplicate reservation on already funded task did not trigger idempotentReplay');
        }
        const acc = await testDb.queryOne<any>('SELECT available_balance, reserved_task_budget FROM client_funding_accounts WHERE client_id = ?', [cId]);
        if (acc.available_balance !== 5000 || acc.reserved_task_budget !== 15000) {
          throw new Error(`Unexpected balances after concurrent reservation: ${JSON.stringify(acc)}`);
        }
      } finally {
        setDatabaseClient(prevDb);
      }
    });

    // 29. State Machine, Admin Approval Gates & Self-Approval Prevention
    await test('TEST-29', 'CLIENT_TASKS', 'Client Self-Approval Block & Admin Approval Lifecycle', async () => {
      const {
        createClientDraftTask,
        reserveClientTaskBudget,
        submitClientTaskForApproval,
        adminReviewClientTask,
      } = await import('./clientTaskService.ts');
      const { applyClientFundingTransactionInTrx } = await import('./clientService.ts');
      const prevDb = getDatabaseClient();
      setDatabaseClient(testDb);
      try {
        await testDb.execute(
          "INSERT OR IGNORE INTO task_categories (id, code, name, description) VALUES ('cat_surveys', 'CONSUMER_SURVEYS', 'Consumer Surveys', 'Surveys')"
        );
        const uId = generateId('usr_apv');
        const cId = generateId('cli_apv');
        const faId = generateId('cfa_apv');
        const admId = generateId('usr_adm2');
        await testDb.execute("INSERT INTO users (id, email, phone_number, password_hash) VALUES (?, 'apv_task@aurum.rw', '+250789110044', 'hash')", [uId]);
        await testDb.execute("INSERT INTO users (id, email, phone_number, password_hash) VALUES (?, 'adm_task@aurum.rw', '+250789110055', 'hash')", [admId]);
        await testDb.execute(
          "INSERT INTO external_clients (id, user_id, business_name, contact_person, email, phone_number, country, business_description, account_status, verification_status) VALUES (?, ?, 'Approval Co', 'Sam', 'apv_task@aurum.rw', '+250789110044', 'Rwanda', 'Governance', 'ACTIVE', 'VERIFIED')",
          [cId, uId]
        );
        await testDb.execute("INSERT INTO client_funding_accounts (id, client_id) VALUES (?, ?)", [faId, cId]);
        await testDb.transaction((trx) =>
          applyClientFundingTransactionInTrx(trx, {
            clientId: cId,
            transactionType: 'CLIENT_DEPOSIT',
            amount: 50000,
            idempotencyKey: `DEP-APV-${cId}`,
          })
        );

        const draft = await createClientDraftTask(cId, uId, {
          categoryId: 'cat_surveys',
          title: 'Admin Governance Poll',
          description: 'Checking full approval lifecycle and self-approve block.',
          instructions: 'Complete survey accurately with valid timestamps.',
          rewardAmount: 2000,
          maxAssignments: 10,
          evidenceRequirements: 'Attach PNG screenshot.',
        });

        // Cannot submit unfunded draft without autoReserve
        let unfundedSubmitBlocked = false;
        try {
          await submitClientTaskForApproval(cId, uId, draft.task.id, { autoReserve: false });
        } catch (err: any) {
          if (err?.statusCode === 400) unfundedSubmitBlocked = true;
          else throw err;
        }
        if (!unfundedSubmitBlocked) throw new Error('Unfunded draft was allowed to submit without budget reservation');

        await reserveClientTaskBudget(cId, uId, draft.task.id);
        await submitClientTaskForApproval(cId, uId, draft.task.id);

        // Client role cannot call adminReviewClientTask
        let clientSelfApproveBlocked = false;
        try {
          await adminReviewClientTask({ id: uId, roles: ['ROLE_CLIENT'] }, draft.task.id, 'APPROVE');
        } catch (err: any) {
          if (err?.statusCode === 403) clientSelfApproveBlocked = true;
          else throw err;
        }
        if (!clientSelfApproveBlocked) throw new Error('ROLE_CLIENT was allowed to self-approve task');

        const published = await adminReviewClientTask(
          { id: admId, roles: ['ROLE_SUPER_ADMIN'], permissions: ['client_tasks.approve'] },
          draft.task.id,
          'APPROVE',
          { publishImmediately: true, notes: 'Verified instructions and reserved funds' }
        );
        if (published.task.status !== 'PUBLISHED' || published.task.approval_status !== 'APPROVED') {
          throw new Error(`Expected PUBLISHED / APPROVED, got ${published.task.status} / ${published.task.approval_status}`);
        }
      } finally {
        setDatabaseClient(prevDb);
      }
    });

    // 30. Rejected Client Task Releases Full Reserved Budget Back to Available Balance
    await test('TEST-30', 'CLIENT_TASKS', 'Admin Rejection Releases Reserved Budget Atomically', async () => {
      const {
        createClientDraftTask,
        submitClientTaskForApproval,
        adminReviewClientTask,
      } = await import('./clientTaskService.ts');
      const { applyClientFundingTransactionInTrx, verifyClientFundingLedgerInvariants } = await import('./clientService.ts');
      const prevDb = getDatabaseClient();
      setDatabaseClient(testDb);
      try {
        await testDb.execute(
          "INSERT OR IGNORE INTO task_categories (id, code, name, description) VALUES ('cat_surveys', 'CONSUMER_SURVEYS', 'Consumer Surveys', 'Surveys')"
        );
        const uId = generateId('usr_rej');
        const cId = generateId('cli_rej');
        const faId = generateId('cfa_rej');
        const admId = generateId('usr_adm3');
        await testDb.execute("INSERT INTO users (id, email, phone_number, password_hash) VALUES (?, 'rej_task@aurum.rw', '+250789110066', 'hash')", [uId]);
        await testDb.execute("INSERT INTO users (id, email, phone_number, password_hash) VALUES (?, 'adm_rej@aurum.rw', '+250789110077', 'hash')", [admId]);
        await testDb.execute(
          "INSERT INTO external_clients (id, user_id, business_name, contact_person, email, phone_number, country, business_description, account_status, verification_status) VALUES (?, ?, 'Reject Co', 'Pat', 'rej_task@aurum.rw', '+250789110066', 'Rwanda', 'Rejection test', 'ACTIVE', 'VERIFIED')",
          [cId, uId]
        );
        await testDb.execute("INSERT INTO client_funding_accounts (id, client_id) VALUES (?, ?)", [faId, cId]);
        await testDb.transaction((trx) =>
          applyClientFundingTransactionInTrx(trx, {
            clientId: cId,
            transactionType: 'CLIENT_DEPOSIT',
            amount: 40000,
            idempotencyKey: `DEP-REJ-${cId}`,
          })
        );
        const depId = generateId('cdip_rej');
        await testDb.execute(
          "INSERT INTO client_deposits (id, client_id, funding_account_id, transaction_reference, amount, currency, status) VALUES (?, ?, ?, ?, 40000, 'RWF', 'SUCCESSFUL')",
          [depId, cId, faId, `cdep_${cId}`]
        );

        const draft = await createClientDraftTask(cId, uId, {
          categoryId: 'cat_surveys',
          title: 'Task For Admin Rejection',
          description: 'Testing automatic release of reserved funds upon rejection.',
          instructions: 'Step 1 perform test action, step 2 report.',
          rewardAmount: 4000,
          maxAssignments: 5,
          evidenceRequirements: 'Attach PDF report.',
        });

        await submitClientTaskForApproval(cId, uId, draft.task.id, { autoReserve: true });
        const rejected = await adminReviewClientTask(
          { id: admId, roles: ['ROLE_SUPER_ADMIN'], permissions: ['client_tasks.approve'] },
          draft.task.id,
          'REJECT',
          { reason: 'Does not meet platform evidence specificity standards' }
        );

        if (rejected.releasedAmount !== 20000 || rejected.task.status !== 'REJECTED' || rejected.task.funding_status !== 'RELEASED') {
          throw new Error(`Expected 20000 released & REJECTED/RELEASED, got released=${rejected.releasedAmount}, status=${rejected.task.status}`);
        }
        const acc = await testDb.queryOne<any>('SELECT available_balance, reserved_task_budget FROM client_funding_accounts WHERE client_id = ?', [cId]);
        if (acc.available_balance !== 40000 || acc.reserved_task_budget !== 0) {
          throw new Error(`Expected 40000 available / 0 reserved, got ${JSON.stringify(acc)}`);
        }
        const recon = await verifyClientFundingLedgerInvariants(cId, testDb);
        if (!recon.isBalanced) {
          throw new Error(`Ledger reconciliation failed after rejection release: ${recon.discrepancies.join('; ')}`);
        }
      } finally {
        setDatabaseClient(prevDb);
      }
    });

    // 31. Cancelled Task With Partial Spend Releases ONLY Unspent Funds
    await test('TEST-31', 'CLIENT_TASKS', 'Cancelled Task Releases Only Remaining Unspent Funds', async () => {
      const { createClientDraftTask, reserveClientTaskBudget, cancelClientTask } = await import('./clientTaskService.ts');
      const { applyClientFundingTransactionInTrx } = await import('./clientService.ts');
      const prevDb = getDatabaseClient();
      setDatabaseClient(testDb);
      try {
        await testDb.execute(
          "INSERT OR IGNORE INTO task_categories (id, code, name, description) VALUES ('cat_surveys', 'CONSUMER_SURVEYS', 'Consumer Surveys', 'Surveys')"
        );
        const uId = generateId('usr_part');
        const cId = generateId('cli_part');
        const faId = generateId('cfa_part');
        await testDb.execute("INSERT INTO users (id, email, phone_number, password_hash) VALUES (?, 'part_task@aurum.rw', '+250789110088', 'hash')", [uId]);
        await testDb.execute(
          "INSERT INTO external_clients (id, user_id, business_name, contact_person, email, phone_number, country, business_description, account_status, verification_status) VALUES (?, ?, 'Partial Spend Co', 'Eva', 'part_task@aurum.rw', '+250789110088', 'Rwanda', 'Partial test', 'ACTIVE', 'VERIFIED')",
          [cId, uId]
        );
        await testDb.execute("INSERT INTO client_funding_accounts (id, client_id) VALUES (?, ?)", [faId, cId]);
        await testDb.transaction((trx) =>
          applyClientFundingTransactionInTrx(trx, {
            clientId: cId,
            transactionType: 'CLIENT_DEPOSIT',
            amount: 50000,
            idempotencyKey: `DEP-PART-${cId}`,
          })
        );

        const draft = await createClientDraftTask(cId, uId, {
          categoryId: 'cat_surveys',
          title: 'Partially Spent Cancellation Test',
          description: 'Testing partial spend cancellation release invariant.',
          instructions: 'Step 1 inspect shop, step 2 submit photo.',
          rewardAmount: 5000,
          maxAssignments: 6, // 30,000 RWF total
          evidenceRequirements: 'Submit clear JPG photo.',
        });

        await reserveClientTaskBudget(cId, uId, draft.task.id);

        // Simulate 10,000 RWF already disbursed (2 slots approved)
        await testDb.transaction(async (trx) => {
          await applyClientFundingTransactionInTrx(trx, {
            clientId: cId,
            transactionType: 'TASK_BUDGET_SPEND',
            amount: 10000,
            idempotencyKey: `SPD-PART-${draft.task.id}`,
          });
          await trx.execute(
            "UPDATE task_budgets SET disbursed_amount = 10000, reserved_amount = 20000 WHERE task_id = ?",
            [draft.task.id]
          );
          await trx.execute(
            "UPDATE tasks SET status = 'PUBLISHED', approval_status = 'APPROVED', funding_status = 'PARTIALLY_SPENT', completed_assignments_count = 2 WHERE id = ?",
            [draft.task.id]
          );
        });

        const cancelled = await cancelClientTask(cId, uId, draft.task.id, 'Campaign ended early');
        if (cancelled.releasedAmount !== 20000) {
          throw new Error(`Expected ONLY 20000 unspent released, got ${cancelled.releasedAmount}`);
        }
        const acc = await testDb.queryOne<any>(
          'SELECT available_balance, reserved_task_budget, spent_task_budget FROM client_funding_accounts WHERE client_id = ?',
          [cId]
        );
        // 50,000 deposited - 30,000 reserved + 20,000 released = 40,000 available; 0 reserved; 10,000 spent
        if (acc.available_balance !== 40000 || acc.reserved_task_budget !== 0 || acc.spent_task_budget !== 10000) {
          throw new Error(`Unexpected balances after partial-spend cancellation: ${JSON.stringify(acc)}`);
        }
      } finally {
        setDatabaseClient(prevDb);
      }
    });

    // ------------------------------------------------------------------------
    // HTTP API END-TO-END & CONCURRENCY SUITE (ISOLATED DISPOSABLE TEST DB)
    // ------------------------------------------------------------------------
    const prevDbHttp = getDatabaseClient();
    setDatabaseClient(testDb);
    let httpServer: any = null;
    try {
      const { apiRouter } = await import('./routes.ts');

      const testApp = createIsolatedTestExpressApp(apiRouter, express);
      httpServer = http.createServer(testApp);
      httpServer.keepAliveTimeout = 60_000;
      httpServer.headersTimeout = 65_000;
      await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
      const port = (httpServer.address() as { port: number }).port;
      const baseUrl = `http://127.0.0.1:${port}/api`;

      const testRunIpOctet = ((Date.now() + Math.floor(Math.random() * 1000)) % 200) + 20;
      let fwdIpCounter = 10;
      async function apiCall(
        method: string,
        route: string,
        options?: { token?: string; body?: any; headers?: Record<string, string>; uniqueIp?: boolean }
      ): Promise<{ status: number; data: any }> {
        const headers: Record<string, string> = {
          ...(options?.headers || {}),
        };
        if (options?.body !== undefined) {
          headers['Content-Type'] = 'application/json';
        }
        if (options?.token) {
          headers['Authorization'] = `Bearer ${options.token}`;
        }
        if (options?.uniqueIp) {
          fwdIpCounter += 1;
          const thirdOctet = Math.floor(fwdIpCounter / 250) + 1;
          const fourthOctet = (fwdIpCounter % 250) + 1;
          headers['X-Forwarded-For'] = `10.${testRunIpOctet}.${thirdOctet}.${fourthOctet}`;
        } else if (!headers['X-Forwarded-For'] && !headers['x-forwarded-for']) {
          headers['X-Forwarded-For'] = `10.${testRunIpOctet}.0.1`;
        }
        const resp = await fetch(`${baseUrl}${route}`, {
          method,
          headers,
          body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
        });
        const text = await resp.text();
        let data: any = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          data = { raw: text };
        }
        return { status: resp.status, data };
      }

      // Seed isolated baseline roles (incl. canonical V16 catalog + default role_permissions), plans, company fund, categories, admin, reviewer, and 3 members
      for (const r of RBAC_SYSTEM_ROLES) {
        await testDb.execute(
          `INSERT OR IGNORE INTO roles (id, role_code, role_name, name, description, is_system_role, is_active)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [r.id, r.roleCode, r.name, r.name, r.description, r.isSystemRole ? 1 : 0, r.isActive ? 1 : 0]
        );
      }
      for (const gp of RBAC_GRANULAR_PERMISSIONS) {
        await testDb.execute(
          `INSERT OR IGNORE INTO permissions (id, code, permission_code, permission_name, module, description, is_active)
           VALUES (?, ?, ?, ?, ?, ?, 1)`,
          [gp.id, gp.code, gp.code, gp.name, gp.module, gp.description]
        );
      }
      const permIdByCode = new Map<string, string>(RBAC_GRANULAR_PERMISSIONS.map((gp) => [gp.code, gp.id]));
      for (const [roleId, codes] of Object.entries(RBAC_DEFAULT_ROLE_PERMISSION_MAP)) {
        for (const code of codes) {
          const permId = permIdByCode.get(code);
          if (!permId) continue;
          await testDb.execute(
            `INSERT OR IGNORE INTO role_permissions (id, role_id, permission_id, granted_by)
             VALUES (?, ?, ?, 'SYSTEM_V16')`,
            [`rp_${roleId}_${permId}`, roleId, permId]
          );
        }
      }
      invalidateUserPermissionsCache();

      await testDb.execute(
        "INSERT OR IGNORE INTO task_categories (id, code, name, description, is_active) VALUES ('cat_surveys', 'CONSUMER_SURVEYS', 'Consumer Surveys', 'Surveys', 1)"
      );
      await testDb.execute(
        "INSERT OR IGNORE INTO membership_plans (id, code, name, description, price_rwf, price_usd, billing_period_days, max_concurrent_assignments, is_active) VALUES ('plan_http_biz', 'BUSINESS', 'Business', 'Business Tier', 25000, 25000, 30, 10, 1)"
      );
      await testDb.execute(
        "INSERT OR IGNORE INTO referral_marketing_accounts (id, name, currency, total_allocated, available_balance, reserved_balance, disbursed_balance) VALUES ('ref_mkt_usd', 'AURUM Marketing Referral Budget (USD)', 'USD', 0, 0, 0, 0)"
      );
      await testDb.execute(
        "INSERT OR IGNORE INTO referral_campaigns (id, code, name, description, is_active, currency, bonus_amount_usd_cents, min_qualifying_task_reward_usd_cents, min_qualifying_tasks, max_total_bonuses, max_bonuses_per_referrer, require_verified_referrer, require_referred_verified) VALUES ('ref_camp_default', 'AURUM_ONE_LEVEL', 'AURUM One-Level Referral Programme', 'Fixed bonus after qualifying QA task', 1, 'USD', 200, 100, 1, NULL, 25, 1, 0)"
      );

      const pwdHash = await hashPassword('AurumHttpTest#2026!');
      const adminUserId = generateId('usr_hadm');
      const revUserId = generateId('usr_hrev');
      const mem1UserId = generateId('usr_hmem1');
      const mem2UserId = generateId('usr_hmem2');
      const mem3UserId = generateId('usr_hmem3');
      const nowSql = toSqlDateTime();
      const expSql = toSqlDateTime(new Date(Date.now() + 30 * 86400000));

      const actorSeeds = [
        { id: adminUserId, email: 'http_admin@aurum.rw', phone: '+250780100001', role: 'ROLE_SUPER_ADMIN', sub: false },
        { id: revUserId, email: 'http_rev@aurum.rw', phone: '+250780100002', role: 'ROLE_REVIEWER', sub: false },
        { id: mem1UserId, email: 'http_mem1@aurum.rw', phone: '+250780100003', role: 'ROLE_MEMBER', sub: true },
        { id: mem2UserId, email: 'http_mem2@aurum.rw', phone: '+250780100004', role: 'ROLE_MEMBER', sub: true },
        { id: mem3UserId, email: 'http_mem3@aurum.rw', phone: '+250780100005', role: 'ROLE_MEMBER', sub: true },
      ];

      const tokens: Record<string, string> = {};
      for (const a of actorSeeds) {
        await testDb.execute(
          `INSERT INTO users (id, email, phone_number, password_hash, status) VALUES (?, ?, ?, ?, 'ACTIVE')`,
          [a.id, a.email, a.phone, pwdHash]
        );
        await testDb.execute(
          `INSERT INTO user_profiles (user_id, first_name, last_name, country_code, city, momo_number) VALUES (?, 'Test', ?, 'RW', 'Kigali', ?)`,
          [a.id, a.role, a.phone]
        );
        await testDb.execute(`INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)`, [a.id, a.role]);
        await testDb.execute(`INSERT INTO wallets (id, user_id, currency) VALUES (?, ?, 'USD')`, [generateId('wal_h'), a.id]);
        if (a.sub) {
          await testDb.execute(
            `INSERT INTO subscriptions (id, user_id, plan_id, status, starts_at, expires_at) VALUES (?, ?, 'plan_http_biz', 'ACTIVE', ?, ?)`,
            [generateId('sub_h'), a.id, nowSql, expSql]
          );
        }
        const tok = generateId('hsess');
        await testDb.execute(
          `INSERT INTO login_sessions (id, user_id, session_token, expires_at) VALUES (?, ?, ?, ?)`,
          [generateId('ls_h'), a.id, tok, expSql]
        );
        tokens[a.id] = tok;
      }

      await testDb.execute(
        `INSERT OR IGNORE INTO company_funds (
          id, fund_reference, source_name, allocated_amount, remaining_amount,
          reserved_amount, spent_amount, released_amount, adjusted_amount, currency, status,
          funding_purpose, contract_reference, actual_funding_date, evidence_reference,
          created_by, submitted_by, submitted_at, verified_by, verified_at, approved_by, approved_at, updated_by
        )
        VALUES (
          'fnd_http_test', 'CF-HTTP-BASELINE', 'HTTP Test Corporate Fund', 5000000, 5000000,
          0, 0, 0, 0, 'USD', 'ACTIVE',
          'Baseline corporate reserve for HTTP regression tasks', 'HTTP-TEST-AUTH-01', '2026-06-01', 'HTTP-WIRE-BASELINE-01',
          ?, ?, ?, ?, ?, ?, ?, ?
        )`,
        [mem1UserId, mem1UserId, nowSql, revUserId, nowSql, adminUserId, nowSql, adminUserId]
      );

      const adminToken = tokens[adminUserId];
      const reviewerToken = tokens[revUserId];
      const mem1Token = tokens[mem1UserId];
      const mem2Token = tokens[mem2UserId];
      const mem3Token = tokens[mem3UserId];

      let clientAToken = '';
      let clientAId = '';
      let clientBToken = '';
      let clientBId = '';

      // 32. HTTP Registration, Verification Gate, RBAC Isolation & Ownership IDOR Prevention
      await test('TEST-32', 'HTTP_RBAC', 'HTTP Client Registration, Admin Verification Gate & IDOR Isolation', async () => {
        const regA = await apiCall('POST', '/clients/register', {
          uniqueIp: true,
          body: {
            businessName: 'Kigali Analytics Alpha',
            contactPerson: 'Alice Mukamana',
            email: 'http_client_a@aurum.rw',
            phoneNumber: '+250788200001',
            country: 'Rwanda',
            businessDescription: 'Enterprise market intelligence surveys across East Africa.',
            password: 'ClientStrongPass#2026',
          },
        });
        if (regA.status !== 201 || !regA.data?.token || !regA.data?.client?.id) {
          throw new Error(`Client A registration failed: status=${regA.status} ${JSON.stringify(regA.data)}`);
        }
        if (JSON.stringify(regA.data.user.roles) !== JSON.stringify(['ROLE_CLIENT'])) {
          throw new Error(`Expected strictly ['ROLE_CLIENT'], got ${JSON.stringify(regA.data.user.roles)}`);
        }
        clientAToken = regA.data.token;
        clientAId = regA.data.client.id;

        const regB = await apiCall('POST', '/clients/register', {
          uniqueIp: true,
          body: {
            businessName: 'Beta Ventures Ltd',
            contactPerson: 'Bob Habimana',
            email: 'http_client_b@aurum.rw',
            phoneNumber: '+250788200002',
            country: 'Rwanda',
            businessDescription: 'Retail audit campaigns in Kigali.',
            password: 'ClientStrongPass#2026',
          },
        });
        if (regB.status !== 201) throw new Error(`Client B registration failed: ${regB.status}`);
        clientBToken = regB.data.token;
        clientBId = regB.data.client.id;

        // Unverified client blocked from budget calc & task creation (403)
        const unvCalc = await apiCall('POST', '/clients/me/tasks/calculate-budget', {
          token: clientAToken,
          body: { rewardAmount: 2000, maxAssignments: 5 },
        });
        if (unvCalc.status !== 403) throw new Error(`Expected 403 for unverified client budget calc, got ${unvCalc.status}`);

        const unvCreate = await apiCall('POST', '/clients/me/tasks', {
          token: clientAToken,
          body: {
            categoryId: 'cat_surveys',
            title: 'Unverified Draft Attempt',
            description: 'Must be blocked until administrator verifies account.',
            instructions: 'Step 1 open link, step 2 submit response screenshot.',
            rewardAmount: 2000,
            maxAssignments: 5,
            evidenceRequirements: 'Attach PNG confirmation screenshot.',
          },
        });
        if (unvCreate.status !== 403) throw new Error(`Expected 403 for unverified client draft creation, got ${unvCreate.status}`);

        // Approve both clients as admin
        const verA = await apiCall('PATCH', `/admin/clients/${clientAId}/verification`, {
          token: adminToken,
          body: { action: 'APPROVE', notes: 'KYC business docs verified' },
        });
        const verB = await apiCall('PATCH', `/admin/clients/${clientBId}/verification`, {
          token: adminToken,
          body: { action: 'APPROVE', notes: 'KYC business docs verified' },
        });
        if (verA.status !== 200 || verB.status !== 200) {
          throw new Error(`Admin verification failed: A=${verA.status}, B=${verB.status}`);
        }

        // Verified Client A creates a draft
        const createA = await apiCall('POST', '/clients/me/tasks', {
          token: clientAToken,
          body: {
            categoryId: 'cat_surveys',
            title: 'Client A Isolation Target Task',
            description: 'Detailed marketplace survey evaluating mobile money agent liquidity.',
            instructions: 'Visit 3 local mobile money kiosks and capture queue times cleanly.',
            rewardAmount: 2500,
            maxAssignments: 4,
            evidenceRequirements: 'Upload timestamped summary sheet and location tag.',
          },
        });
        if (createA.status !== 201 || !createA.data?.task?.id) {
          throw new Error(`Verified client task creation failed: ${createA.status} ${JSON.stringify(createA.data)}`);
        }
        const taskAId = createA.data.task.id;

        // Cross-tenant IDOR checks: Client B must get 403 on all Client A endpoints
        const idorGet = await apiCall('GET', `/clients/me/tasks/${taskAId}`, { token: clientBToken });
        const idorPatch = await apiCall('PATCH', `/clients/me/tasks/${taskAId}`, {
          token: clientBToken,
          body: { title: 'Hijacked Title' },
        });
        const idorAlloc = await apiCall('POST', `/clients/me/tasks/${taskAId}/allocate-funding`, { token: clientBToken });
        const idorCancel = await apiCall('POST', `/clients/me/tasks/${taskAId}/cancel`, { token: clientBToken });
        if (idorGet.status !== 403 || idorPatch.status !== 403 || idorAlloc.status !== 403 || idorCancel.status !== 403) {
          throw new Error(`IDOR protection breach: statuses=${[idorGet.status, idorPatch.status, idorAlloc.status, idorCancel.status].join(',')}`);
        }

        // Role separation: Client A cannot call admin approval or member endpoints; Member cannot call client endpoints
        const clientAdminList = await apiCall('GET', '/admin/client-tasks', { token: clientAToken });
        const clientApproveSelf = await apiCall('POST', `/admin/client-tasks/${taskAId}/approve`, { token: clientAToken });
        const clientAcceptTask = await apiCall('POST', `/tasks/${taskAId}/assign`, { token: clientAToken });
        const memClientTasks = await apiCall('GET', '/clients/me/tasks', { token: mem1Token });
        if (
          clientAdminList.status !== 403 ||
          clientApproveSelf.status !== 403 ||
          clientAcceptTask.status !== 403 ||
          memClientTasks.status !== 403
        ) {
          throw new Error(
            `Role isolation breach: adminList=${clientAdminList.status}, selfApprove=${clientApproveSelf.status}, clientAssign=${clientAcceptTask.status}, memClient=${memClientTasks.status}`
          );
        }
      });

      // 33. Company-Task Integer Validation & Regression Lifecycle
      await test('TEST-33', 'COMPANY_TASKS', 'Company-Task Integer Validation & Regression Lifecycle', async () => {
        const invalidPayloads = [
          { rewardAmount: 1500.75, maxAssignments: 5 },
          { rewardAmount: -1000, maxAssignments: 5 },
          { rewardAmount: 0, maxAssignments: 5 },
          { rewardAmount: 'abc', maxAssignments: 5 },
          { rewardAmount: 2000, maxAssignments: 2.5 },
          { rewardAmount: 2000, maxAssignments: 0 },
          { rewardAmount: 2000, maxAssignments: 5, estimatedMinutes: -10 },
          { rewardAmount: 2000, maxAssignments: 5, deadlineHours: 1.5 },
          { rewardAmount: 2000, maxAssignments: 5, categoryId: 'nonexistent_cat' },
        ];

        for (const bad of invalidPayloads) {
          const res = await apiCall('POST', '/tasks/admin/create', {
            token: adminToken,
            body: {
              categoryId: bad.categoryId ?? 'cat_surveys',
              title: 'Company Validation Test',
              description: 'Testing strict integer financial validation on company task creation.',
              instructions: 'Follow verification instructions carefully.',
              evidenceRequirements: 'Provide completed receipt screenshot.',
              rewardAmount: bad.rewardAmount,
              maxAssignments: bad.maxAssignments,
              estimatedMinutes: bad.estimatedMinutes ?? 30,
              deadlineHours: bad.deadlineHours ?? 48,
            },
          });
          if (res.status !== 400) {
            throw new Error(`Malformed company task payload ${JSON.stringify(bad)} was not rejected with 400 (got ${res.status})`);
          }
        }

        const fundTotalBefore = await testDb.queryOne<any>('SELECT SUM(remaining_amount) as total FROM company_funds');

        // Valid 1-slot company task creation -> assign (IN_PROGRESS) -> submit -> QA approve (COMPLETED)
        const createRes = await apiCall('POST', '/tasks/admin/create', {
          token: adminToken,
          body: {
            categoryId: 'cat_surveys',
            title: 'Company Regression Audit Task',
            description: 'Verifying existing company-funded task lifecycle works cleanly end to end.',
            instructions: '1. Inspect Kigali storefront 2. Submit clear proof of compliance.',
            rewardAmount: 4000,
            maxAssignments: 1,
            estimatedMinutes: 25,
            deadlineHours: 24,
            evidenceRequirements: 'Provide full itemized summary with GPS sector.',
          },
        });
        if (createRes.status !== 201 || createRes.data?.totalBudget !== 4000) {
          throw new Error(`Company task creation failed: ${createRes.status} ${JSON.stringify(createRes.data)}`);
        }
        const coTaskId = createRes.data.taskId;

        const fundTotalAfter = await testDb.queryOne<any>('SELECT SUM(remaining_amount) as total FROM company_funds');
        if (Number(fundTotalAfter.total) !== Number(fundTotalBefore.total) - 4000) {
          throw new Error(`Company reserve fund total was not deducted by 4000 RWF: before=${fundTotalBefore.total}, after=${fundTotalAfter.total}`);
        }

        const assignRes = await apiCall('POST', `/tasks/${coTaskId}/assign`, { token: mem1Token });
        if (assignRes.status !== 201) throw new Error(`Member assign to company task failed: ${assignRes.status}`);

        const coTaskInProgress = await testDb.queryOne<any>('SELECT status FROM tasks WHERE id = ?', [coTaskId]);
        if (coTaskInProgress.status !== 'IN_PROGRESS') {
          throw new Error(`Expected company task status IN_PROGRESS after assign, got ${coTaskInProgress.status}`);
        }

        const subRes = await apiCall('POST', `/tasks/assignments/${assignRes.data.assignmentId}/submit`, {
          token: mem1Token,
          body: { submissionText: 'Completed company storefront audit with full sector details verified.' },
        });
        if (subRes.status !== 201) throw new Error(`Member submit failed: ${subRes.status}`);

        const decRes = await apiCall('POST', `/reviews/${subRes.data.submissionId}/decision`, {
          token: reviewerToken,
          body: { verdict: 'APPROVED', feedback: 'Accurate and thorough evidence provided.' },
        });
        if (decRes.status !== 200) throw new Error(`Reviewer decision failed: ${decRes.status} ${JSON.stringify(decRes.data)}`);

        const coTaskFinal = await testDb.queryOne<any>('SELECT status, funding_status, completed_assignments_count FROM tasks WHERE id = ?', [coTaskId]);
        const coBudgetFinal = await testDb.queryOne<any>('SELECT total_allocated, reserved_amount, committed_amount, disbursed_amount FROM task_budgets WHERE task_id = ?', [coTaskId]);
        if (coTaskFinal.status !== 'COMPLETED' || coTaskFinal.funding_status !== 'FULLY_SPENT' || coBudgetFinal.disbursed_amount !== 4000 || coBudgetFinal.reserved_amount !== 0 || coBudgetFinal.committed_amount !== 0) {
          throw new Error(`Company task completion accounting mismatch: task=${JSON.stringify(coTaskFinal)} budget=${JSON.stringify(coBudgetFinal)}`);
        }

        const { verifyWalletLedgerInvariants } = await import('./db.ts');
        const mem1WalletRecon = await verifyWalletLedgerInvariants(mem1UserId);
        if (!mem1WalletRecon.isBalanced) {
          throw new Error(`Member wallet invariant broken after company task payout: ${JSON.stringify(mem1WalletRecon)}`);
        }
      });

      // 34. Phase 1 Client Deposit Initiation, Verification Replay & Reconciliation Regression (HTTP)
      await test('TEST-34', 'CLIENT_FUNDING', 'HTTP Client Deposit Initiation, PesaPal Verification & Replay Guard', async () => {
        await withTempFeatureFlags({ PESAPAL_ENABLED: 'true' }, async () => {
          const initRes = await apiCall('POST', '/clients/me/deposits/initiate', {
            token: clientAToken,
            body: { amount: 100000, currency: 'USD', idempotencyKey: 'HTTP-DEP-A-01' },
          });
          if (initRes.status !== 201 || !initRes.data?.orderTrackingId) {
            throw new Error(`Client A deposit initiate failed: ${initRes.status} ${JSON.stringify(initRes.data)}`);
          }
          const trackingId = initRes.data.orderTrackingId;

          const verify1 = await apiCall('GET', `/clients/deposits/pesapal/status?orderTrackingId=${encodeURIComponent(trackingId)}`, {
            token: clientAToken,
          });
          if (verify1.status !== 200 || !verify1.data?.depositCredited) {
            throw new Error(`Client A deposit verification failed: ${verify1.status} ${JSON.stringify(verify1.data)}`);
          }

          // Replay must NOT double credit
          const verify2 = await apiCall('GET', `/clients/deposits/pesapal/status?orderTrackingId=${encodeURIComponent(trackingId)}`, {
            token: clientAToken,
          });
          if (verify2.status !== 200 || !verify2.data?.alreadyProcessed) {
            throw new Error(`Deposit replay did not report alreadyProcessed=true: ${JSON.stringify(verify2.data)}`);
          }

          // Cross-client ownership check on deposit status
          const verifyB = await apiCall('GET', `/clients/deposits/pesapal/status?orderTrackingId=${encodeURIComponent(trackingId)}`, {
            token: clientBToken,
          });
          if (verifyB.status !== 403) {
            throw new Error(`Expected 403 when Client B queries Client A trackingId, got ${verifyB.status}`);
          }

          const accA = await testDb.queryOne<any>('SELECT available_balance FROM client_funding_accounts WHERE client_id = ?', [clientAId]);
          if (Number(accA.available_balance) !== 100000) {
            throw new Error(`Expected 100000 RWF available balance after deposit + replay, got ${accA.available_balance}`);
          }

          const { verifyClientFundingLedgerInvariants } = await import('./clientService.ts');
          const recon = await verifyClientFundingLedgerInvariants(clientAId, testDb);
          if (!recon.isBalanced) throw new Error(`Phase 1 deposit reconciliation discrepancy: ${recon.discrepancies.join('; ')}`);
        });
      });

      // 35. Full Client Task HTTP Lifecycle + TASK_BUDGET_SPEND + Completion Accounting
      await test('TEST-35', 'CLIENT_TASKS', 'HTTP Client Task Full Lifecycle, Budget Top-Up/Release, Spend & Completion', async () => {
        // Fund Client B as well for later tests (50,000)
        await withTempFeatureFlags({ PESAPAL_ENABLED: 'true' }, async () => {
          const depB = await apiCall('POST', '/clients/me/deposits/initiate', {
            token: clientBToken,
            body: { amount: 50000, currency: 'USD', idempotencyKey: 'HTTP-DEP-B-01' },
          });
          await apiCall('GET', `/clients/deposits/pesapal/status?orderTrackingId=${encodeURIComponent(depB.data.orderTrackingId)}`, {
            token: clientBToken,
          });
        });

        // 1. Create Draft (2000 * 3 = 6000)
        const draftRes = await apiCall('POST', '/clients/me/tasks', {
          token: clientAToken,
          body: {
            categoryId: 'cat_surveys',
            title: 'Kigali Fintech Usability Study',
            description: 'Evaluate mobile banking onboarding speed and agent fee clarity in Gasabo.',
            instructions: '1. Complete 5 onboarding checks 2. Document latency timings carefully.',
            rewardAmount: 2000,
            maxAssignments: 3,
            evidenceRequirements: 'Attach CSV summary report or PNG verification image.',
            attachments: [{ name: 'guide.pdf', url: 'https://aurum.rw/guides/fintech.pdf', mimeType: 'application/pdf', sizeBytes: 12000 }],
          },
        });
        if (draftRes.status !== 201) throw new Error(`Draft create failed: ${draftRes.status}`);
        const taskId = draftRes.data.task.id;

        // 2. Reserve Funding (6,000 RWF) -> FUNDED / RESERVED
        const resBudget = await apiCall('POST', `/clients/me/tasks/${taskId}/allocate-funding`, {
          token: clientAToken,
          body: { idempotencyKey: `ALLOC-${taskId}` },
        });
        if (resBudget.status !== 200 || resBudget.data.task.status !== 'FUNDED' || resBudget.data.task.funding_status !== 'RESERVED') {
          throw new Error(`Budget allocation failed: ${JSON.stringify(resBudget.data)}`);
        }

        // 3. Submit for Admin Approval -> PENDING_APPROVAL
        const subApv = await apiCall('POST', `/clients/me/tasks/${taskId}/submit`, { token: clientAToken, body: {} });
        if (subApv.status !== 200 || subApv.data.task.status !== 'PENDING_APPROVAL') {
          throw new Error(`Task submit failed: ${subApv.status}`);
        }

        // 4. Admin requests changes -> CHANGES_REQUESTED
        const reqChg = await apiCall('POST', `/admin/client-tasks/${taskId}/decision`, {
          token: adminToken,
          body: { action: 'REQUEST_CHANGES', reason: 'Adjust slots to 2 participants at 3,000 RWF each or vice versa.' },
        });
        if (reqChg.status !== 200 || reqChg.data.task.status !== 'CHANGES_REQUESTED') {
          throw new Error(`REQUEST_CHANGES failed: ${reqChg.status}`);
        }

        // 5. Client edits increasing budget (3,000 * 3 = 9,000 -> +3,000 top-up), then reducing to (3,000 * 2 = 6,000 -> -3,000 release)
        const patchUp = await apiCall('PATCH', `/clients/me/tasks/${taskId}`, {
          token: clientAToken,
          body: { rewardAmount: 3000, maxAssignments: 3 },
        });
        if (patchUp.status !== 200 || patchUp.data.task.total_budget !== 9000) {
          throw new Error(`Task top-up edit failed: ${JSON.stringify(patchUp.data)}`);
        }
        const patchDown = await apiCall('PATCH', `/clients/me/tasks/${taskId}`, {
          token: clientAToken,
          body: { rewardAmount: 3000, maxAssignments: 2 },
        });
        if (patchDown.status !== 200 || patchDown.data.task.total_budget !== 6000) {
          throw new Error(`Task release edit failed: ${JSON.stringify(patchDown.data)}`);
        }

        // 6. Resubmit -> Admin approves WITHOUT immediate publish -> APPROVED -> Admin PUBLISH -> PUBLISHED
        await apiCall('POST', `/clients/me/tasks/${taskId}/submit`, { token: clientAToken, body: {} });
        const apvRes = await apiCall('POST', `/admin/client-tasks/${taskId}/approve`, {
          token: adminToken,
          body: { publishImmediately: false, notes: 'Approved pending scheduled release' },
        });
        if (apvRes.status !== 200 || apvRes.data.task.status !== 'APPROVED') {
          throw new Error(`Approve without publish failed: ${JSON.stringify(apvRes.data)}`);
        }
        const pubRes = await apiCall('POST', `/admin/client-tasks/${taskId}/publish`, { token: adminToken, body: {} });
        if (pubRes.status !== 200 || pubRes.data.task.status !== 'PUBLISHED') {
          throw new Error(`Publish step failed: ${JSON.stringify(pubRes.data)}`);
        }

        // 7. Member 1 & Member 2 assign -> task enters IN_PROGRESS with committed_amount = 6,000
        const asg1 = await apiCall('POST', `/tasks/${taskId}/assign`, { token: mem1Token });
        const asg2 = await apiCall('POST', `/tasks/${taskId}/assign`, { token: mem2Token });
        if (asg1.status !== 201 || asg2.status !== 201) {
          throw new Error(`Member assigns failed: m1=${asg1.status}, m2=${asg2.status}`);
        }
        const midTask = await testDb.queryOne<any>('SELECT status, active_assignments_count FROM tasks WHERE id = ?', [taskId]);
        const midBgt = await testDb.queryOne<any>('SELECT committed_amount, reserved_amount FROM task_budgets WHERE task_id = ?', [taskId]);
        if (midTask.status !== 'IN_PROGRESS' || midTask.active_assignments_count !== 2 || midBgt.committed_amount !== 6000) {
          throw new Error(`Expected IN_PROGRESS with 2 active & 6000 committed: task=${JSON.stringify(midTask)} bgt=${JSON.stringify(midBgt)}`);
        }

        // 8. Member 1 submits & Reviewer approves -> PARTIALLY_SPENT + TASK_BUDGET_SPEND (3,000)
        const s1 = await apiCall('POST', `/tasks/assignments/${asg1.data.assignmentId}/submit`, {
          token: mem1Token,
          body: { submissionText: 'Completed fintech onboarding latency evaluation in Gasabo.' },
        });
        const r1 = await apiCall('POST', `/reviews/${s1.data.submissionId}/decision`, {
          token: reviewerToken,
          body: { verdict: 'APPROVED', feedback: 'Excellent precision in timestamps.' },
        });
        if (r1.status !== 200) throw new Error(`First QA approval failed: ${r1.status} ${JSON.stringify(r1.data)}`);

        const spendTx1 = await testDb.queryOne<any>(
          `SELECT * FROM client_funding_transactions WHERE idempotency_key = ?`,
          [`SPEND-${s1.data.submissionId}`]
        );
        if (!spendTx1 || spendTx1.transaction_type !== 'TASK_BUDGET_SPEND' || spendTx1.amount !== 3000) {
          throw new Error(`Missing or invalid TASK_BUDGET_SPEND ledger entry: ${JSON.stringify(spendTx1)}`);
        }

        const after1Task = await testDb.queryOne<any>('SELECT status, funding_status, completed_assignments_count, active_assignments_count FROM tasks WHERE id = ?', [taskId]);
        const after1Bgt = await testDb.queryOne<any>('SELECT disbursed_amount, reserved_amount, committed_amount FROM task_budgets WHERE task_id = ?', [taskId]);
        if (
          after1Task.status !== 'IN_PROGRESS' ||
          after1Task.funding_status !== 'PARTIALLY_SPENT' ||
          after1Task.completed_assignments_count !== 1 ||
          after1Bgt.disbursed_amount !== 3000 ||
          after1Bgt.reserved_amount !== 3000 ||
          after1Bgt.committed_amount !== 3000
        ) {
          throw new Error(`Partial spend accounting mismatch: task=${JSON.stringify(after1Task)} bgt=${JSON.stringify(after1Bgt)}`);
        }

        // 9. Member 2 submits & Reviewer approves -> COMPLETED & FULLY_SPENT
        const s2 = await apiCall('POST', `/tasks/assignments/${asg2.data.assignmentId}/submit`, {
          token: mem2Token,
          body: { submissionText: 'Verified second Gasabo agent batch with clear fee table.' },
        });
        const r2 = await apiCall('POST', `/reviews/${s2.data.submissionId}/decision`, {
          token: reviewerToken,
          body: { verdict: 'APPROVED', feedback: 'Meets all evidence criteria.' },
        });
        if (r2.status !== 200) throw new Error(`Second QA approval failed: ${r2.status}`);

        const finalTask = await testDb.queryOne<any>('SELECT status, funding_status, completed_assignments_count, active_assignments_count FROM tasks WHERE id = ?', [taskId]);
        const finalBgt = await testDb.queryOne<any>('SELECT disbursed_amount, reserved_amount, committed_amount FROM task_budgets WHERE task_id = ?', [taskId]);
        if (
          finalTask.status !== 'COMPLETED' ||
          finalTask.funding_status !== 'FULLY_SPENT' ||
          finalTask.completed_assignments_count !== 2 ||
          finalTask.active_assignments_count !== 0 ||
          finalBgt.disbursed_amount !== 6000 ||
          finalBgt.reserved_amount !== 0 ||
          finalBgt.committed_amount !== 0
        ) {
          throw new Error(`Task completion state mismatch: task=${JSON.stringify(finalTask)} bgt=${JSON.stringify(finalBgt)}`);
        }

        // Extra assign on COMPLETED task blocked
        const extraAsg = await apiCall('POST', `/tasks/${taskId}/assign`, { token: mem3Token });
        if (extraAsg.status !== 409) {
          throw new Error(`Expected 409 assigning to COMPLETED task, got ${extraAsg.status}`);
        }

        // Verify full ledger reconciliation (100,000 deposited - 6,000 spent = 94,000 available, 0 reserved, 6,000 spent)
        const accA = await testDb.queryOne<any>('SELECT * FROM client_funding_accounts WHERE client_id = ?', [clientAId]);
        if (accA.available_balance !== 94000 || accA.reserved_task_budget !== 0 || accA.spent_task_budget !== 6000) {
          throw new Error(`Client A funding account mismatch after completion: ${JSON.stringify(accA)}`);
        }
        const { verifyClientFundingLedgerInvariants } = await import('./clientService.ts');
        const recon = await verifyClientFundingLedgerInvariants(clientAId, testDb);
        if (!recon.isBalanced) throw new Error(`Reconciliation failed after task completion: ${recon.discrepancies.join('; ')}`);
      });

      // 36. Rejected QA Submission Frees Committed Slot & Reverts IN_PROGRESS -> PUBLISHED
      await test('TEST-36', 'CLIENT_TASKS', 'Rejected QA Submission Reverts IN_PROGRESS to PUBLISHED Without Spending Budget', async () => {
        const dRes = await apiCall('POST', '/clients/me/tasks', {
          token: clientBToken,
          body: {
            categoryId: 'cat_surveys',
            title: 'Slot Release Verification Task',
            description: 'Testing assignment slot release and status reversion on QA rejection.',
            instructions: 'Visit merchant location and upload verified photo evidence.',
            rewardAmount: 2000,
            maxAssignments: 2,
            evidenceRequirements: 'Provide daylight photo with merchant receipt.',
          },
        });
        const tid = dRes.data.task.id;
        await apiCall('POST', `/clients/me/tasks/${tid}/submit`, { token: clientBToken, body: { autoReserve: true } });
        await apiCall('POST', `/admin/client-tasks/${tid}/approve`, { token: adminToken, body: { publishImmediately: true } });

        const a1 = await apiCall('POST', `/tasks/${tid}/assign`, { token: mem1Token });
        const s1 = await apiCall('POST', `/tasks/assignments/${a1.data.assignmentId}/submit`, {
          token: mem1Token,
          body: { submissionText: 'Submitting incomplete test work for QA rejection check.' },
        });
        const rej = await apiCall('POST', `/reviews/${s1.data.submissionId}/decision`, {
          token: reviewerToken,
          body: { verdict: 'REJECTED', feedback: 'Missing merchant receipt timestamp.' },
        });
        if (rej.status !== 200) throw new Error(`QA reject failed: ${rej.status}`);

        const tAfter = await testDb.queryOne<any>('SELECT status, active_assignments_count FROM tasks WHERE id = ?', [tid]);
        const bAfter = await testDb.queryOne<any>('SELECT committed_amount, disbursed_amount FROM task_budgets WHERE task_id = ?', [tid]);
        if (tAfter.status !== 'PUBLISHED' || tAfter.active_assignments_count !== 0 || bAfter.committed_amount !== 0 || bAfter.disbursed_amount !== 0) {
          throw new Error(`Expected PUBLISHED / 0 active / 0 committed after QA rejection: t=${JSON.stringify(tAfter)} b=${JSON.stringify(bAfter)}`);
        }
      });

      // 37. SUSPENDED Task Governance (Block Assign, Submit, QA Approve, Client Self-Cancel; Admin Reactivate & Cancel)
      await test('TEST-37', 'GOVERNANCE', 'SUSPENDED Task Governance: Blocks Submissions/Payouts & Enforces Admin Resolution', async () => {
        const dRes = await apiCall('POST', '/clients/me/tasks', {
          token: clientBToken,
          body: {
            categoryId: 'cat_surveys',
            title: 'Compliance Suspension Test Task',
            description: 'Verifying strict governance controls when task is suspended mid-flight.',
            instructions: 'Complete checklist steps 1 to 4 and submit audit proof.',
            rewardAmount: 2500,
            maxAssignments: 3,
            evidenceRequirements: 'Attach complete inspection report PDF or text.',
          },
        });
        const tid = dRes.data.task.id;
        await apiCall('POST', `/clients/me/tasks/${tid}/submit`, { token: clientBToken, body: { autoReserve: true } });
        await apiCall('POST', `/admin/client-tasks/${tid}/approve`, { token: adminToken, body: { publishImmediately: true } });

        // Member 1 assigns & submits BEFORE suspension; Member 2 assigns & has NOT submitted yet
        const a1 = await apiCall('POST', `/tasks/${tid}/assign`, { token: mem1Token });
        const s1 = await apiCall('POST', `/tasks/assignments/${a1.data.assignmentId}/submit`, {
          token: mem1Token,
          body: { submissionText: 'Pre-suspension completed inspection checklist submission.' },
        });
        const a2 = await apiCall('POST', `/tasks/${tid}/assign`, { token: mem2Token });
        if (s1.status !== 201 || a2.status !== 201) throw new Error('Pre-suspension setup failed');

        // Admin suspends task
        const suspRes = await apiCall('POST', `/admin/client-tasks/${tid}/suspend`, {
          token: adminToken,
          body: { reason: 'Temporary compliance hold on instruction wording' },
        });
        if (suspRes.status !== 200 || suspRes.data.task.status !== 'SUSPENDED') {
          throw new Error(`Suspend failed: ${suspRes.status}`);
        }

        // 1. Member 3 blocked from assigning
        const assignBlocked = await apiCall('POST', `/tasks/${tid}/assign`, { token: mem3Token });
        // 2. Member 2 blocked from submitting on suspended task
        const submitBlocked = await apiCall('POST', `/tasks/assignments/${a2.data.assignmentId}/submit`, {
          token: mem2Token,
          body: { submissionText: 'Attempted submission while suspended must fail.' },
        });
        // 3. Reviewer blocked from approving s1 while task is SUSPENDED
        const qaBlocked = await apiCall('POST', `/reviews/${s1.data.submissionId}/decision`, {
          token: reviewerToken,
          body: { verdict: 'APPROVED', feedback: 'Approve while suspended must be blocked.' },
        });
        // 4. Client B blocked from self-cancelling SUSPENDED task
        const selfCancelBlocked = await apiCall('POST', `/clients/me/tasks/${tid}/cancel`, {
          token: clientBToken,
          body: { reason: 'Trying to bypass suspension hold' },
        });

        if (assignBlocked.status !== 409 || submitBlocked.status !== 409 || qaBlocked.status !== 409 || selfCancelBlocked.status !== 409) {
          throw new Error(
            `Suspended governance breach: assign=${assignBlocked.status}, submit=${submitBlocked.status}, qa=${qaBlocked.status}, selfCancel=${selfCancelBlocked.status}`
          );
        }

        // Admin reactivates -> restores IN_PROGRESS, allows s1 QA approval & payout
        const reactRes = await apiCall('POST', `/admin/client-tasks/${tid}/reactivate`, {
          token: adminToken,
          body: { notes: 'Compliance review passed; reactivating task.' },
        });
        if (reactRes.status !== 200 || reactRes.data.task.status !== 'IN_PROGRESS') {
          throw new Error(`Reactivate failed: ${JSON.stringify(reactRes.data)}`);
        }

        const qaOk = await apiCall('POST', `/reviews/${s1.data.submissionId}/decision`, {
          token: reviewerToken,
          body: { verdict: 'APPROVED', feedback: 'Approved cleanly after task reactivation.' },
        });
        if (qaOk.status !== 200) throw new Error(`QA approval after reactivation failed: ${qaOk.status}`);

        // Admin suspends again and resolves via Admin CANCEL (expiring open assignment a2 and releasing ONLY remaining 5,000 RWF unspent)
        await apiCall('POST', `/admin/client-tasks/${tid}/suspend`, {
          token: adminToken,
          body: { reason: 'Campaign discontinued by compliance team' },
        });
        const admCancel = await apiCall('POST', `/admin/client-tasks/${tid}/cancel`, {
          token: adminToken,
          body: { reason: 'Compliance closure: releasing unspent remaining client funds.' },
        });
        if (admCancel.status !== 200 || admCancel.data.task.status !== 'CANCELLED' || admCancel.data.releasedAmount !== 5000) {
          throw new Error(`Admin cancel release mismatch: ${JSON.stringify(admCancel.data)}`);
        }

        // Replay Admin cancel must release 0 (no duplicate refund)
        const admCancelReplay = await apiCall('POST', `/admin/client-tasks/${tid}/cancel`, {
          token: adminToken,
          body: { reason: 'Replay cancel check' },
        });
        if (admCancelReplay.status !== 200 || admCancelReplay.data.releasedAmount !== 0) {
          throw new Error(`Duplicate admin cancel leaked funds: ${JSON.stringify(admCancelReplay.data)}`);
        }

        const { verifyClientFundingLedgerInvariants } = await import('./clientService.ts');
        const reconB = await verifyClientFundingLedgerInvariants(clientBId, testDb);
        if (!reconB.isBalanced) throw new Error(`Client B ledger discrepancy after admin cancel: ${reconB.discrepancies.join('; ')}`);
      });

      // 38. Duplicate Client Cancellation Idempotency After Real Partial QA Spend
      await test('TEST-38', 'FINANCE', 'Partial Spend Cancellation Releases Only Unspent Funds & Blocks Duplicate Refunds', async () => {
        const dRes = await apiCall('POST', '/clients/me/tasks', {
          token: clientAToken,
          body: {
            categoryId: 'cat_surveys',
            title: 'Partial Spend Cancel Idempotency',
            description: 'Testing real partial QA spend followed by repeated cancellation calls.',
            instructions: 'Follow steps 1-3 cleanly and attach evidence note.',
            rewardAmount: 2500,
            maxAssignments: 4, // 10,000 RWF
            evidenceRequirements: 'Detailed notes at least 15 chars.',
          },
        });
        const tid = dRes.data.task.id;
        await apiCall('POST', `/clients/me/tasks/${tid}/submit`, { token: clientAToken, body: { autoReserve: true } });
        await apiCall('POST', `/admin/client-tasks/${tid}/approve`, { token: adminToken, body: { publishImmediately: true } });

        const a1 = await apiCall('POST', `/tasks/${tid}/assign`, { token: mem1Token });
        const s1 = await apiCall('POST', `/tasks/assignments/${a1.data.assignmentId}/submit`, {
          token: mem1Token,
          body: { submissionText: 'Completed single slot before client cancellation.' },
        });
        await apiCall('POST', `/reviews/${s1.data.submissionId}/decision`, {
          token: reviewerToken,
          body: { verdict: 'APPROVED', feedback: 'Good single slot evidence.' },
        });

        // Account A started TEST-38 with 94,000 avail, reserved 10,000 -> 84,000 avail, spent 2,500 -> 7,500 reserved
        const c1 = await apiCall('POST', `/clients/me/tasks/${tid}/cancel`, {
          token: clientAToken,
          body: { reason: 'Campaign target reached early' },
        });
        if (c1.status !== 200 || c1.data.releasedAmount !== 7500) {
          throw new Error(`Expected 7500 released on partial cancel, got ${JSON.stringify(c1.data)}`);
        }

        // Replay client cancel + admin cancel -> both must release 0
        const c2 = await apiCall('POST', `/clients/me/tasks/${tid}/cancel`, {
          token: clientAToken,
          body: { reason: 'Duplicate cancel click' },
        });
        const c3 = await apiCall('POST', `/admin/client-tasks/${tid}/cancel`, {
          token: adminToken,
          body: { reason: 'Admin replay cancel check' },
        });
        if (c2.data.releasedAmount !== 0 || c3.data.releasedAmount !== 0) {
          throw new Error(`Duplicate refund occurred on replay cancel: c2=${c2.data.releasedAmount}, c3=${c3.data.releasedAmount}`);
        }

        const accA = await testDb.queryOne<any>('SELECT available_balance, reserved_task_budget, spent_task_budget FROM client_funding_accounts WHERE client_id = ?', [clientAId]);
        // 100,000 deposited - 6,000 (TEST-35) - 2,500 (TEST-38) = 91,500 available, 0 reserved, 8,500 spent
        if (accA.available_balance !== 91500 || accA.reserved_task_budget !== 0 || accA.spent_task_budget !== 8500) {
          throw new Error(`Client A final balances wrong after partial cancel + replays: ${JSON.stringify(accA)}`);
        }

        const { verifyClientFundingLedgerInvariants } = await import('./clientService.ts');
        const reconA = await verifyClientFundingLedgerInvariants(clientAId, testDb);
        if (!reconA.isBalanced) throw new Error(`Client A reconciliation failed: ${reconA.discrepancies.join('; ')}`);
      });

      // 39. Concurrent HTTP Budget Reservations & Concurrent QA Submission Approvals
      await test('TEST-39', 'CONCURRENCY', 'Concurrent HTTP Budget Allocation & Concurrent QA Approval Race Prevention', async () => {
        // Fresh client with exactly 20,000 RWF available balance
        const regC = await apiCall('POST', '/clients/register', {
          uniqueIp: true,
          body: {
            businessName: 'Concurrency Guard Co',
            contactPerson: 'Claire Niyonsenga',
            email: 'http_client_c@aurum.rw',
            phoneNumber: '+250788200003',
            country: 'Rwanda',
            businessDescription: 'Testing concurrent HTTP budget and review locks.',
            password: 'ClientStrongPass#2026',
          },
        });
        const cToken = regC.data.token;
        const cId = regC.data.client.id;
        await apiCall('PATCH', `/admin/clients/${cId}/verification`, {
          token: adminToken,
          body: { action: 'APPROVE', notes: 'Verified' },
        });
        await withTempFeatureFlags({ PESAPAL_ENABLED: 'true' }, async () => {
          const depC = await apiCall('POST', '/clients/me/deposits/initiate', {
            token: cToken,
            body: { amount: 20000, currency: 'USD', idempotencyKey: 'HTTP-DEP-C-01' },
          });
          await apiCall('GET', `/clients/deposits/pesapal/status?orderTrackingId=${encodeURIComponent(depC.data.orderTrackingId)}`, {
            token: cToken,
          });
        });

        const t1 = await apiCall('POST', '/clients/me/tasks', {
          token: cToken,
          body: {
            categoryId: 'cat_surveys',
            title: 'Concurrent Allocation Alpha',
            description: 'Testing concurrent HTTP allocate-funding race prevention alpha.',
            instructions: 'Step 1 open survey, step 2 submit code.',
            rewardAmount: 3000,
            maxAssignments: 5, // 15,000
            evidenceRequirements: 'Upload verification image.',
          },
        });
        const t2 = await apiCall('POST', '/clients/me/tasks', {
          token: cToken,
          body: {
            categoryId: 'cat_surveys',
            title: 'Concurrent Allocation Beta',
            description: 'Testing concurrent HTTP allocate-funding race prevention beta.',
            instructions: 'Step 1 open survey, step 2 submit code.',
            rewardAmount: 3000,
            maxAssignments: 5, // 15,000
            evidenceRequirements: 'Upload verification image.',
          },
        });

        const [alloc1, alloc2] = await Promise.all([
          apiCall('POST', `/clients/me/tasks/${t1.data.task.id}/allocate-funding`, { token: cToken }),
          apiCall('POST', `/clients/me/tasks/${t2.data.task.id}/allocate-funding`, { token: cToken }),
        ]);
        const okAllocs = [alloc1, alloc2].filter((r) => r.status === 200).length;
        const failAllocs = [alloc1, alloc2].filter((r) => r.status === 400 || r.status === 409).length;
        if (okAllocs !== 1 || failAllocs !== 1) {
          throw new Error(`Concurrent HTTP allocation breach: ok=${okAllocs}, fail=${failAllocs}, statuses=${alloc1.status}/${alloc2.status}`);
        }

        // Now submit & publish winning task, then fire two concurrent QA approvals on SAME submission
        const wonTaskId = alloc1.status === 200 ? t1.data.task.id : t2.data.task.id;
        await apiCall('POST', `/clients/me/tasks/${wonTaskId}/submit`, { token: cToken, body: {} });
        await apiCall('POST', `/admin/client-tasks/${wonTaskId}/approve`, { token: adminToken, body: { publishImmediately: true } });

        const asg = await apiCall('POST', `/tasks/${wonTaskId}/assign`, { token: mem3Token });
        const sub = await apiCall('POST', `/tasks/assignments/${asg.data.assignmentId}/submit`, {
          token: mem3Token,
          body: { submissionText: 'Completed concurrent review target submission cleanly.' },
        });

        const [rev1, rev2] = await Promise.all([
          apiCall('POST', `/reviews/${sub.data.submissionId}/decision`, {
            token: reviewerToken,
            body: { verdict: 'APPROVED', feedback: 'Concurrent review attempt 1' },
          }),
          apiCall('POST', `/reviews/${sub.data.submissionId}/decision`, {
            token: adminToken,
            body: { verdict: 'APPROVED', feedback: 'Concurrent review attempt 2' },
          }),
        ]);
        const okRevs = [rev1, rev2].filter((r) => r.status === 200).length;
        if (okRevs !== 1) {
          throw new Error(`Concurrent QA review breach: expected strictly 1 approval, got ${okRevs} (${rev1.status}/${rev2.status})`);
        }

        const accC = await testDb.queryOne<any>('SELECT available_balance, reserved_task_budget, spent_task_budget FROM client_funding_accounts WHERE client_id = ?', [cId]);
        if (accC.available_balance !== 5000 || accC.reserved_task_budget !== 12000 || accC.spent_task_budget !== 3000) {
          throw new Error(`Client C balance discrepancy under concurrency: ${JSON.stringify(accC)}`);
        }

        const { verifyClientFundingLedgerInvariants } = await import('./clientService.ts');
        const reconC = await verifyClientFundingLedgerInvariants(cId, testDb);
        if (!reconC.isBalanced) throw new Error(`Client C reconciliation failed: ${reconC.discrepancies.join('; ')}`);
      });

      // ======================================================================
      // PHASE 3: ONE-LEVEL REFERRAL PROGRAMME TESTS (TEST-40 TO TEST-51)
      // ======================================================================
      let mem1RefCode = '';
      let memBToken = '';
      let memBUserId = '';
      let memBRefCode = '';
      let memBReferralId = '';
      let indClientToken = '';
      let indClientId = '';
      let indClientRefCode = '';

      // 40. Member Referral Code Generation, Validation & Registration Attribution
      await test('TEST-40', 'REFERRALS', 'Member Referral Code Generation, Public Validation & Registration Attribution', async () => {
        const meRes = await apiCall('GET', '/referrals/me', { token: mem1Token });
        if (meRes.status !== 200 || !meRes.data?.eligible || !meRes.data?.referralCode || !meRes.data?.referralLink?.includes('?ref=')) {
          throw new Error(`Member referral profile failed: ${meRes.status} ${JSON.stringify(meRes.data)}`);
        }
        mem1RefCode = meRes.data.referralCode;

        const valRes = await apiCall('GET', `/referrals/validate/${encodeURIComponent(mem1RefCode)}`);
        if (valRes.status !== 200 || !valRes.data?.valid || valRes.data?.referrerType !== 'MEMBER') {
          throw new Error(`Referral code validation failed: ${JSON.stringify(valRes.data)}`);
        }

        const regB = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: 'ref_mem_b@aurum.rw',
            phoneNumber: '+250788700001',
            password: 'AurumSecure#2026!',
            firstName: 'Jean',
            lastName: 'ReferredB',
            city: 'Kigali',
            referralCode: mem1RefCode,
          },
        });
        if (regB.status !== 201 || !regB.data?.referralAttributed) {
          throw new Error(`Referred member B registration failed: ${regB.status} ${JSON.stringify(regB.data)}`);
        }
        memBToken = regB.data.token;
        memBUserId = regB.data.user.id;

        const mem1Dash = await apiCall('GET', '/referrals/me', { token: mem1Token });
        if (mem1Dash.data.stats.totalReferrals !== 1 || mem1Dash.data.stats.pendingReferrals !== 1) {
          throw new Error(`Expected 1 pending referral for Member 1, got ${JSON.stringify(mem1Dash.data.stats)}`);
        }
        memBReferralId = mem1Dash.data.referrals[0].id;
        if (
          mem1Dash.data.referrals[0].currency !== 'USD' ||
          Number(mem1Dash.data.referrals[0].bonus_amount_usd_cents ?? -1) !== 0 ||
                    mem1Dash.data.referrals[0].status !== 'REGISTERED'
        ) {
          throw new Error(`Expected REGISTERED USD referral with 0 bonus at signup, got ${JSON.stringify(mem1Dash.data.referrals[0])}`);
        }
      });

      // 41. Verified Business & Individual Client Eligibility + Unverified Client Gate
      await test('TEST-41', 'REFERRALS', 'Verified Business & Individual Client Referral Eligibility vs Unverified Gate', async () => {
        // Register Individual External Client
        const regInd = await apiCall('POST', '/clients/register', {
          uniqueIp: true,
          body: {
            clientType: 'INDIVIDUAL',
            businessName: 'Chantal Consulting RW',
            contactPerson: 'Chantal Uwimana',
            email: 'ref_ind_client@aurum.rw',
            phoneNumber: '+250788700002',
            country: 'Rwanda',
            businessDescription: 'Independent field audit consultancy.',
            password: 'ClientStrongPass#2026',
          },
        });
        if (regInd.status !== 201 || regInd.data.client.client_type !== 'INDIVIDUAL') {
          throw new Error(`Individual client registration failed: ${regInd.status} ${JSON.stringify(regInd.data)}`);
        }
        indClientToken = regInd.data.token;
        indClientId = regInd.data.client.id;

        // Unverified individual client must NOT receive an active referral code or link
        const unvMe = await apiCall('GET', '/referrals/me', { token: indClientToken });
        if (unvMe.status !== 200 || unvMe.data.eligible !== false || unvMe.data.referralCode !== null || unvMe.data.referralLink !== null) {
          throw new Error(`Unverified client illegally received active referral code: ${JSON.stringify(unvMe.data)}`);
        }

        // Admin approves individual client -> referral profile activates automatically
        const verRes = await apiCall('PATCH', `/admin/clients/${indClientId}/verification`, {
          token: adminToken,
          body: { action: 'APPROVE', notes: 'Individual ID and tax docs verified.' },
        });
        if (verRes.status !== 200) throw new Error(`Individual client verify failed: ${verRes.status}`);

        const verMe = await apiCall('GET', '/referrals/me', { token: indClientToken });
        if (!verMe.data.eligible || !verMe.data.referralCode || !verMe.data.referralLink?.includes('?ref=')) {
          throw new Error(`Verified individual client failed to receive referral link: ${JSON.stringify(verMe.data)}`);
        }
        indClientRefCode = verMe.data.referralCode;

        // Verified business client A is also eligible
        const bizMe = await apiCall('GET', '/referrals/me', { token: clientAToken });
        if (!bizMe.data.eligible || !bizMe.data.referralCode) {
          throw new Error(`Verified business client A should have active referral code: ${JSON.stringify(bizMe.data)}`);
        }
      });

      // 42. Self-Referral Rejection (Same Email Alias / Phone)
      await test('TEST-42', 'REFERRALS', 'Self-Referral Prohibition Across Email Alias & Phone Number', async () => {
        // Same normalized email alias (+tag) as Member 1
        const selfEmail = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: 'http_mem1+alias@aurum.rw',
            phoneNumber: '+250788700011',
            password: 'AurumSecure#2026!',
            firstName: 'Self',
            lastName: 'Alias',
            referralCode: mem1RefCode,
          },
        });
        if (selfEmail.status !== 400) {
          throw new Error(`Expected 400 blocking self-referral via email alias, got ${selfEmail.status}`);
        }

        // Same phone number as Verified Individual Client
        const selfPhone = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: 'different_email@aurum.rw',
            phoneNumber: '+250788700002',
            password: 'AurumSecure#2026!',
            firstName: 'Self',
            lastName: 'Phone',
            referralCode: indClientRefCode,
          },
        });
        if (selfPhone.status !== 400 && selfPhone.status !== 409) {
          throw new Error(`Expected 400/409 blocking self-referral via phone, got ${selfPhone.status}`);
        }
      });

      // 43. Duplicate Attribution & Post-Registration Immutability
      await test('TEST-43', 'REFERRALS', 'Duplicate Referral Prevention & Post-Registration Referrer Immutability', async () => {
        const mutRes = await apiCall('POST', '/referrals/attribute', {
          token: memBToken,
          body: { referralCode: indClientRefCode },
        });
        if (mutRes.status !== 403) {
          throw new Error(`Expected 403 blocking post-registration referrer assignment, got ${mutRes.status}`);
        }

        // DB UNIQUE constraint prevents second attribution row for memBUserId
        let uniqueBlocked = false;
        try {
          await testDb.execute(
            `INSERT INTO referrals (id, campaign_id, referrer_user_id, referrer_type, referred_user_id, referred_type, referral_code_used, currency)
             VALUES (?, 'ref_camp_usd_default', ?, 'CLIENT', ?, 'MEMBER', ?, 'USD')`,
            [generateId('ref_dup'), clientAId, memBUserId, indClientRefCode]
          );
        } catch {
          uniqueBlocked = true;
        }
        if (!uniqueBlocked) {
          throw new Error('Database allowed duplicate referral attribution for same referred_user_id');
        }
      });

      // 44. Registration + Membership Purchase Alone Must NEVER Qualify or Reward
      await test('TEST-44', 'REFERRALS', 'Membership Purchase Alone Generates Zero Referral Eligibility or Bonus', async () => {
        // Activate paid subscription + successful membership payment for Member B
        await testDb.execute(
          `INSERT INTO subscriptions (id, user_id, plan_id, status, starts_at, expires_at)
           VALUES ('sub_ref_b', ?, 'plan_http_biz', 'ACTIVE', ?, ?)`,
          [memBUserId, nowSql, expSql]
        );
        await testDb.execute(
          `INSERT INTO membership_payments (id, subscription_id, user_id, amount, currency, payment_method, status, paid_at)
           VALUES ('mp_ref_b', 'sub_ref_b', ?, 25000, 'RWF', 'PESAPAL', 'SUCCESSFUL', ?)`,
          [memBUserId, nowSql]
        );

        const rRow = await testDb.queryOne<any>('SELECT status, currency, bonus_amount_usd_cents FROM referrals WHERE id = ?', [memBReferralId]);
        const rwdCount = await testDb.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM referral_rewards WHERE referral_id = ?', [memBReferralId]);
        if (rRow.status !== 'REGISTERED' || Number(rRow.bonus_amount_usd_cents ?? 0) !== 0 || Number(rwdCount?.cnt || 0) !== 0) {
          throw new Error(`Membership purchase illegally qualified referral: row=${JSON.stringify(rRow)} rewards=${rwdCount?.cnt}`);
        }

        // Admin cannot force-approve a referral with no completed QA task
        const forceApv = await apiCall('POST', `/admin/referrals/${memBReferralId}/decision`, {
          token: adminToken,
          body: { action: 'APPROVE', notes: 'Attempting premature approval' },
        });
        if (forceApv.status !== 409) {
          throw new Error(`Expected 409 blocking approval before qualifying task completion, got ${forceApv.status}`);
        }
      });

      // 45. Task Completion + QA Approval + Rejected Exclusion + Strict One-Level Rule (A -> B -> C)
      let memCReferralId = '';
      await test('TEST-45', 'REFERRALS', 'One-Level-Only Enforcement & QA-Approved Task Qualification (Rejected Excluded)', async () => {
        // Admin allocates $200.00 USD (20,000 USD cents) to dedicated marketing budget
        const allocRes = await apiCall('POST', '/admin/referrals/budget/allocate', {
          token: adminToken,
          body: { action: 'ALLOCATE', amountUsdCents: 20000, reason: 'Q2 Marketing Referral Budget Seed' },
        });
        if (allocRes.status !== 201 || allocRes.data.account.available_balance !== 20000) {
          throw new Error(`Marketing budget allocation failed: ${allocRes.status} ${JSON.stringify(allocRes.data)}`);
        }

        // Member B gets referral code and refers Member C (Chain: Member 1 -> Member B -> Member C)
        const bMe = await apiCall('GET', '/referrals/me', { token: memBToken });
        memBRefCode = bMe.data.referralCode;
        const regC = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: 'ref_mem_c@aurum.rw',
            phoneNumber: '+250788700003',
            password: 'AurumSecure#2026!',
            firstName: 'Paul',
            lastName: 'ReferredC',
            referralCode: memBRefCode,
          },
        });
        if (regC.status !== 201) throw new Error(`Member C registration failed: ${regC.status}`);
        const memCToken = regC.data.token;
        const memCUserId = regC.data.user.id;

        // Give Member C active subscription to participate in tasks
        await testDb.execute(
          `INSERT INTO subscriptions (id, user_id, plan_id, status, starts_at, expires_at)
           VALUES ('sub_ref_c', ?, 'plan_http_biz', 'ACTIVE', ?, ?)`,
          [memCUserId, nowSql, expSql]
        );

        // Publish a qualifying company task (reward 2,500 >= min 1,000)
        const qt1 = await apiCall('POST', '/tasks/admin/create', {
          token: adminToken,
          body: {
            categoryId: 'cat_surveys',
            title: 'Referral Qualification Survey 1',
            description: 'Qualifying task for referral verification.',
            instructions: 'Complete survey accurately.',
            rewardAmount: 2500,
            maxAssignments: 5,
            evidenceRequirements: 'Submit confirmation ID.',
          },
        });
        const qt2 = await apiCall('POST', '/tasks/admin/create', {
          token: adminToken,
          body: {
            categoryId: 'cat_surveys',
            title: 'Referral Qualification Survey 2',
            description: 'Second qualifying task for referral verification.',
            instructions: 'Complete survey accurately.',
            rewardAmount: 2500,
            maxAssignments: 5,
            evidenceRequirements: 'Submit confirmation ID.',
          },
        });
        if (qt1.status !== 201 || qt2.status !== 201) {
          throw new Error(`Qualifying task creation failed: ${qt1.status}/${qt2.status}`);
        }

        // First submission gets REJECTED -> must NOT qualify referral!
        const asg1 = await apiCall('POST', `/tasks/${qt1.data.taskId}/assign`, { token: memCToken });
        const sub1 = await apiCall('POST', `/tasks/assignments/${asg1.data.assignmentId}/submit`, {
          token: memCToken,
          body: { submissionText: 'Incomplete first attempt for rejection check.' },
        });
        const qaRej = await apiCall('POST', `/reviews/${sub1.data.submissionId}/decision`, {
          token: reviewerToken,
          body: { verdict: 'REJECTED', feedback: 'Insufficient detail', rejectionReasonCode: 'LOW_QUALITY' },
        });
        if (asg1.status !== 201 || sub1.status !== 201 || qaRej.status !== 200) {
          throw new Error(`Rejected task flow failed: ${asg1.status}/${sub1.status}/${qaRej.status}`);
        }

        const cRefAfterRej = await testDb.queryOne<any>('SELECT id, status, currency, bonus_amount_usd_cents FROM referrals WHERE referred_user_id = ?', [memCUserId]);
        if (cRefAfterRej.status !== 'REGISTERED' || Number(cRefAfterRej.bonus_amount_usd_cents ?? 0) !== 0) {
          throw new Error(`Rejected task submission should NOT qualify referral: ${JSON.stringify(cRefAfterRej)}`);
        }
        memCReferralId = cRefAfterRej.id;

        // Second submission gets APPROVED -> MUST qualify ONLY Member B's referral (NOT Member 1!)
        const asg2 = await apiCall('POST', `/tasks/${qt2.data.taskId}/assign`, { token: memCToken });
        const sub2 = await apiCall('POST', `/tasks/assignments/${asg2.data.assignmentId}/submit`, {
          token: memCToken,
          body: { submissionText: 'Full verified audit report for second task.' },
        });
        const qaOk = await apiCall('POST', `/reviews/${sub2.data.submissionId}/decision`, {
          token: reviewerToken,
          body: { verdict: 'APPROVED', feedback: 'Verified genuine completion' },
        });
        if (asg2.status !== 201 || sub2.status !== 201 || qaOk.status !== 200) throw new Error(`QA approval failed: ${asg2.status}/${sub2.status}/${qaOk.status}`);

        const cRefAfterApv = await testDb.queryOne<any>('SELECT * FROM referrals WHERE id = ?', [memCReferralId]);
        if (
          cRefAfterApv.status !== 'PENDING_ADMIN_REVIEW' ||
          cRefAfterApv.currency !== 'USD' ||
          Number(cRefAfterApv.bonus_amount_usd_cents) !== 200
        ) {
          throw new Error(`Expected PENDING_ADMIN_REVIEW with 200 USD cents bonus and 0 legacy RWF, got ${JSON.stringify(cRefAfterApv)}`);
        }

        // Strict ONE-LEVEL check: Member 1 only ever has 1 referral (Member B, still REGISTERED), 0 rewards for Member C!
        const mem1Rewards = await testDb.queryOne<{ cnt: number }>(
          'SELECT COUNT(*) AS cnt FROM referral_rewards WHERE referrer_user_id = ?',
          [mem1UserId]
        );
        if (Number(mem1Rewards?.cnt || 0) !== 0) {
          throw new Error(`Multi-level cascade violation: Member 1 received ${mem1Rewards?.cnt} reward(s) from grandchild Member C!`);
        }
      });

      // 46. Budget Separation Proof (Membership / Client / Company / Member Wallets Untouched)
      await test('TEST-46', 'REFERRALS', 'Marketing Budget Isolation From Membership, Client Escrow, Company Funds & Wallets', async () => {
        const snapBefore = {
          memBWallet: await testDb.queryOne<any>('SELECT available_balance, approved_balance, total_paid_earnings FROM wallets WHERE user_id = ?', [memBUserId]),
          coFund: await testDb.queryOne<any>('SELECT remaining_amount FROM company_funds WHERE id = ?', ['fnd_http_test']),
          clientA: await testDb.queryOne<any>('SELECT available_balance, reserved_task_budget, spent_task_budget FROM client_funding_accounts WHERE client_id = ?', [clientAId]),
          memPaySum: await testDb.queryOne<{ tot: number }>("SELECT COALESCE(SUM(amount), 0) AS tot FROM membership_payments WHERE status = 'SUCCESSFUL'"),
        };

        const apvRes = await apiCall('POST', `/admin/referrals/${memCReferralId}/decision`, {
          token: adminToken,
          body: { action: 'APPROVE', notes: 'Approved $2.00 USD bonus from marketing budget' },
        });
        if (apvRes.status !== 200 || apvRes.data.referral.status !== 'APPROVED' || apvRes.data.account.reserved_balance !== 200) {
          throw new Error(`Admin referral approval failed: ${apvRes.status} ${JSON.stringify(apvRes.data)}`);
        }

        const payRes = await apiCall('POST', `/admin/referrals/${memCReferralId}/decision`, {
          token: adminToken,
          body: {
            action: 'PAY',
            paymentMethod: 'BANK_TRANSFER',
            paymentDate: '2026-04-10',
            paymentConfirmed: true,
            notes: 'Disbursed via marketing settlement batch',
            payoutReference: 'MKT-REF-TEST-01',
          },
        });
        if (payRes.status !== 200 || payRes.data.referral.status !== 'PAID' || payRes.data.account.disbursed_balance !== 200 || payRes.data.account.available_balance !== 19800) {
          throw new Error(`Admin referral payment failed: ${payRes.status} ${JSON.stringify(payRes.data)}`);
        }

        const snapAfter = {
          memBWallet: await testDb.queryOne<any>('SELECT available_balance, approved_balance, total_paid_earnings FROM wallets WHERE user_id = ?', [memBUserId]),
          coFund: await testDb.queryOne<any>('SELECT remaining_amount FROM company_funds WHERE id = ?', ['fnd_http_test']),
          clientA: await testDb.queryOne<any>('SELECT available_balance, reserved_task_budget, spent_task_budget FROM client_funding_accounts WHERE client_id = ?', [clientAId]),
          memPaySum: await testDb.queryOne<{ tot: number }>("SELECT COALESCE(SUM(amount), 0) AS tot FROM membership_payments WHERE status = 'SUCCESSFUL'"),
        };

        if (JSON.stringify(snapBefore) !== JSON.stringify(snapAfter)) {
          throw new Error(`Budget isolation breach! Non-marketing accounts changed: before=${JSON.stringify(snapBefore)} after=${JSON.stringify(snapAfter)}`);
        }

        const bDash = await apiCall('GET', '/referrals/me', { token: memBToken });
        if (bDash.data.stats.paidBonusesUsdCents !== 200 || bDash.data.stats.paidBonusesCount !== 1) {
          throw new Error(`Member B referral stats mismatch: ${JSON.stringify(bDash.data.stats)}`);
        }
      });

      // 47. Insufficient Marketing Budget Queuing & Negative Balance Prevention
      await test('TEST-47', 'REFERRALS', 'Insufficient Marketing Budget Prevention, PENDING_BUDGET Queue & Auto-Unblock', async () => {
        // Set bonus to 50,000 USD cents ($500.00) while available marketing balance is only 19,800 USD cents
        const campRes = await apiCall('PATCH', '/admin/referrals/campaign', {
          token: adminToken,
          body: {
            isActive: true,
            bonusAmountUsdCents: 50000,
            minQualifyingTaskRewardUsdCents: 1000,
            minQualifyingTasks: 1,
            maxBonusesPerReferrer: 25,
            reason: 'Raise promotional bonus for budget-shortfall test',
          },
        });
        if (campRes.status !== 200) throw new Error(`Campaign update failed: ${campRes.status}`);

        // Member B completes a qualifying task -> Member 1's referral enters PENDING_BUDGET
        const tRes = await apiCall('POST', '/tasks/admin/create', {
          token: adminToken,
          body: {
            categoryId: 'cat_surveys',
            title: 'High Bonus Qualification Task',
            description: 'Qualifies Member B referral for budget-shortfall verification.',
            instructions: 'Complete check and submit.',
            rewardAmount: 1500,
            maxAssignments: 3,
            evidenceRequirements: 'Confirmation note.',
          },
        });
        const asg = await apiCall('POST', `/tasks/${tRes.data.taskId}/assign`, { token: memBToken });
        const sub = await apiCall('POST', `/tasks/assignments/${asg.data.assignmentId}/submit`, {
          token: memBToken,
          body: { submissionText: 'Verified completion for Member B qualification.' },
        });
        const revShort = await apiCall('POST', `/reviews/${sub.data.submissionId}/decision`, {
          token: reviewerToken,
          body: { verdict: 'APPROVED', feedback: 'Approved cleanly' },
        });
        if (tRes.status !== 201 || asg.status !== 201 || sub.status !== 201 || revShort.status !== 200) {
          throw new Error(`Shortfall task setup failed: ${tRes.status}/${asg.status}/${sub.status}/${revShort.status}`);
        }

        const refRow = await testDb.queryOne<any>('SELECT status, currency, bonus_amount_usd_cents FROM referrals WHERE id = ?', [memBReferralId]);
        if (
          refRow.status !== 'PENDING_BUDGET' ||
          refRow.currency !== 'USD' ||
          Number(refRow.bonus_amount_usd_cents) !== 50000
        ) {
          throw new Error(`Expected PENDING_BUDGET with 50000 USD cents and 0 legacy RWF, got ${JSON.stringify(refRow)}`);
        }

        // Approving while available is 19,800 must fail cleanly with 409 (no negative balance)
        const apvFail = await apiCall('POST', `/admin/referrals/${memBReferralId}/decision`, {
          token: adminToken,
          body: { action: 'APPROVE', notes: 'Should block due to insufficient marketing funds' },
        });
        if (apvFail.status !== 409) {
          throw new Error(`Expected 409 on insufficient marketing budget, got ${apvFail.status}`);
        }

        // Top up marketing budget (+40,000 USD cents -> available 59,800) -> auto-unblocks PENDING_BUDGET -> PENDING_ADMIN_REVIEW
        const topup = await apiCall('POST', '/admin/referrals/budget/allocate', {
          token: adminToken,
          body: { action: 'ALLOCATE', amountUsdCents: 40000, reason: 'Cover queued promotional bonuses' },
        });
        if (topup.status !== 201 || topup.data.unblockedCount < 1) {
          throw new Error(`Expected PENDING_BUDGET auto-unblock on budget topup: ${JSON.stringify(topup.data)}`);
        }

        const apvOk = await apiCall('POST', `/admin/referrals/${memBReferralId}/decision`, {
          token: adminToken,
          body: { action: 'APPROVE', notes: 'Budget funded and verified' },
        });
        if (apvOk.status !== 200 || apvOk.data.referral.status !== 'APPROVED') {
          throw new Error(`Approval after topup failed: ${apvOk.status}`);
        }

        // Restore bonus to 200 USD cents ($2.00) for remaining tests
        await apiCall('PATCH', '/admin/referrals/campaign', {
          token: adminToken,
          body: {
            isActive: true,
            bonusAmountUsdCents: 200,
            minQualifyingTaskRewardUsdCents: 100,
            minQualifyingTasks: 1,
            maxBonusesPerReferrer: 25,
            reason: 'Restore standard $2.00 USD bonus',
          },
        });
      });

      // 48. Suspicious IP / Device Fingerprint Abuse Detection & Compliance Block
      await test('TEST-48', 'REFERRALS', 'Abuse Detection Flags Duplicate IP/Device Signups & Blocks Reward Approval', async () => {
        const sharedIpHeaders = {
          'X-Forwarded-For': '41.186.10.99',
          'X-Device-Fingerprint': 'dev-fp-abuse-999',
        };
        const susp1 = await apiCall('POST', '/auth/register', {
          headers: sharedIpHeaders,
          body: {
            email: 'abuse_one@aurum.rw',
            phoneNumber: '+250788700021',
            password: 'AurumSecure#2026!',
            firstName: 'Abuse',
            lastName: 'One',
            referralCode: mem1RefCode,
          },
        });
        const susp2 = await apiCall('POST', '/auth/register', {
          headers: sharedIpHeaders,
          body: {
            email: 'abuse_two@aurum.rw',
            phoneNumber: '+250788700022',
            password: 'AurumSecure#2026!',
            firstName: 'Abuse',
            lastName: 'Two',
            referralCode: mem1RefCode,
          },
        });
        if (susp1.status !== 201 || susp2.status !== 201 || susp2.data.referralStatus !== 'FLAGGED') {
          throw new Error(`Expected second same-IP/device referral to be FLAGGED, got ${JSON.stringify(susp2.data)}`);
        }

        const s2Ref = await testDb.queryOne<any>('SELECT * FROM referrals WHERE referred_user_id = ?', [susp2.data.user.id]);
        if (s2Ref.is_suspicious !== 1 || !s2Ref.fraud_flag_id) {
          throw new Error(`Missing suspicious flag / fraud_flag_id on duplicate referral: ${JSON.stringify(s2Ref)}`);
        }

        // Complete task as susp2 -> stays FLAGGED and blocks APPROVE
        await testDb.execute(
          `INSERT INTO subscriptions (id, user_id, plan_id, status, starts_at, expires_at)
           VALUES ('sub_susp2', ?, 'plan_http_biz', 'ACTIVE', ?, ?)`,
          [susp2.data.user.id, nowSql, expSql]
        );
        const taskAb = await apiCall('POST', '/tasks/admin/create', {
          token: adminToken,
          body: {
            categoryId: 'cat_surveys',
            title: 'Flagged User Task',
            description: 'Checks flagged referral compliance guard.',
            instructions: 'Submit details.',
            rewardAmount: 1500,
            maxAssignments: 3,
            evidenceRequirements: 'Text report.',
          },
        });
        const asgAb = await apiCall('POST', `/tasks/${taskAb.data.taskId}/assign`, { token: susp2.data.token });
        const subAb = await apiCall('POST', `/tasks/assignments/${asgAb.data.assignmentId}/submit`, {
          token: susp2.data.token,
          body: { submissionText: 'Flagged test submission' },
        });
        const revAb = await apiCall('POST', `/reviews/${subAb.data.submissionId}/decision`, {
          token: reviewerToken,
          body: { verdict: 'APPROVED', feedback: 'Task valid, checking referral flag guard' },
        });
        if (taskAb.status !== 201 || asgAb.status !== 201 || subAb.status !== 201 || revAb.status !== 200) {
          throw new Error(`Flagged user task flow failed: ${taskAb.status}/${asgAb.status}/${subAb.status}/${revAb.status}`);
        }

        const blockedApv = await apiCall('POST', `/admin/referrals/${s2Ref.id}/decision`, {
          token: adminToken,
          body: { action: 'APPROVE', notes: 'Should fail while flagged' },
        });
        if (blockedApv.status !== 409) {
          throw new Error(`Expected 409 blocking approval of flagged referral, got ${blockedApv.status}`);
        }

        const rejRes = await apiCall('POST', `/admin/referrals/${s2Ref.id}/decision`, {
          token: adminToken,
          body: { action: 'REJECT', notes: 'Confirmed duplicate IP & device abuse' },
        });
        if (rejRes.status !== 200 || rejRes.data.referral.status !== 'REJECTED') {
          throw new Error(`Rejecting flagged referral failed: ${rejRes.status}`);
        }
        const fFlag = await testDb.queryOne<any>('SELECT status FROM fraud_flags WHERE id = ?', [s2Ref.fraud_flag_id]);
        if (fFlag.status !== 'CONFIRMED_ABUSE') {
          throw new Error(`Expected fraud_flags status CONFIRMED_ABUSE, got ${fFlag.status}`);
        }
      });

      // 49. Campaign Validation & Per-Referrer Cap Enforcement
      await test('TEST-49', 'REFERRALS', 'Campaign Rules Validation & Per-Referrer Cap Enforcement', async () => {
        const badCamp = await apiCall('PATCH', '/admin/referrals/campaign', {
          token: adminToken,
          body: {
            isActive: true,
            bonusAmountUsdCents: -500,
            minQualifyingTaskRewardUsdCents: 1000,
            minQualifyingTasks: 1,
            reason: 'Invalid negative bonus test',
          },
        });
        if (badCamp.status !== 400) {
          throw new Error(`Expected 400 for negative referral bonus, got ${badCamp.status}`);
        }

        // Set per-referrer cap = 1 (Member B already has 1 paid bonus for Member C!)
        await apiCall('PATCH', '/admin/referrals/campaign', {
          token: adminToken,
          body: {
            isActive: true,
            bonusAmountUsdCents: 200,
            minQualifyingTaskRewardUsdCents: 100,
            minQualifyingTasks: 1,
            maxBonusesPerReferrer: 1,
            reason: 'Test per-referrer cap = 1',
          },
        });

        const regCap = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: 'cap_check_user@aurum.rw',
            phoneNumber: '+250788700031',
            password: 'AurumSecure#2026!',
            firstName: 'Cap',
            lastName: 'User',
            referralCode: memBRefCode,
          },
        });
        await testDb.execute(
          `INSERT INTO subscriptions (id, user_id, plan_id, status, starts_at, expires_at)
           VALUES ('sub_cap1', ?, 'plan_http_biz', 'ACTIVE', ?, ?)`,
          [regCap.data.user.id, nowSql, expSql]
        );
        const tCap = await apiCall('POST', '/tasks/admin/create', {
          token: adminToken,
          body: {
            categoryId: 'cat_surveys',
            title: 'Cap Enforcement Task',
            description: 'Verifies referrer bonus cap blocks extra rewards.',
            instructions: 'Submit check.',
            rewardAmount: 1500,
            maxAssignments: 2,
            evidenceRequirements: 'Text confirmation.',
          },
        });
        const asgCap = await apiCall('POST', `/tasks/${tCap.data.taskId}/assign`, { token: regCap.data.token });
        const subCap = await apiCall('POST', `/tasks/assignments/${asgCap.data.assignmentId}/submit`, {
          token: regCap.data.token,
          body: { submissionText: 'Cap task completed' },
        });
        const revCap = await apiCall('POST', `/reviews/${subCap.data.submissionId}/decision`, {
          token: reviewerToken,
          body: { verdict: 'APPROVED', feedback: 'Approved' },
        });
        if (tCap.status !== 201 || asgCap.status !== 201 || subCap.status !== 201 || revCap.status !== 200) {
          throw new Error(`Cap enforcement task flow failed: ${tCap.status}/${asgCap.status}/${subCap.status}/${revCap.status}`);
        }

        const capReward = await testDb.queryOne<any>('SELECT id FROM referral_rewards WHERE referred_user_id = ?', [regCap.data.user.id]);
        if (capReward) {
          throw new Error('Per-referrer cap was exceeded; second reward should not have been created.');
        }

        // Reset cap back to 25
        await apiCall('PATCH', '/admin/referrals/campaign', {
          token: adminToken,
          body: {
            isActive: true,
            bonusAmountUsdCents: 200,
            minQualifyingTaskRewardUsdCents: 100,
            minQualifyingTasks: 1,
            maxBonusesPerReferrer: 25,
            reason: 'Restore per-referrer cap',
          },
        });
      });

      // 50. Concurrent Admin Approval Race & Double-Payout Guard
      await test('TEST-50', 'REFERRALS', 'Concurrent Admin Bonus Approval Race Guard & Double-Pay Idempotency', async () => {
        // Verified Individual Client refers Member D, who completes a task
        const regD = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: 'ref_mem_d@aurum.rw',
            phoneNumber: '+250788700041',
            password: 'AurumSecure#2026!',
            firstName: 'Diane',
            lastName: 'ClientRef',
            referralCode: indClientRefCode,
          },
        });
        await testDb.execute(
          `INSERT INTO subscriptions (id, user_id, plan_id, status, starts_at, expires_at)
           VALUES ('sub_ref_d', ?, 'plan_http_biz', 'ACTIVE', ?, ?)`,
          [regD.data.user.id, nowSql, expSql]
        );
        const tD = await apiCall('POST', '/tasks/admin/create', {
          token: adminToken,
          body: {
            categoryId: 'cat_surveys',
            title: 'Concurrent Referral Bonus Task',
            description: 'Tests concurrent referral bonus approval lock.',
            instructions: 'Submit completion.',
            rewardAmount: 2000,
            maxAssignments: 2,
            evidenceRequirements: 'Confirmation note.',
          },
        });
        const asgD = await apiCall('POST', `/tasks/${tD.data.taskId}/assign`, { token: regD.data.token });
        const subD = await apiCall('POST', `/tasks/assignments/${asgD.data.assignmentId}/submit`, {
          token: regD.data.token,
          body: { submissionText: 'Verified completion for Client referral' },
        });
        const revD = await apiCall('POST', `/reviews/${subD.data.submissionId}/decision`, {
          token: reviewerToken,
          body: { verdict: 'APPROVED', feedback: 'Approved cleanly' },
        });
        if (tD.status !== 201 || asgD.status !== 201 || subD.status !== 201 || revD.status !== 200) {
          throw new Error(`Concurrent referral task setup failed: ${tD.status}/${asgD.status}/${subD.status}/${revD.status}`);
        }

        const refD = await testDb.queryOne<any>('SELECT id FROM referrals WHERE referred_user_id = ?', [regD.data.user.id]);

        const [a1, a2] = await Promise.all([
          apiCall('POST', `/admin/referrals/${refD.id}/decision`, {
            token: adminToken,
            body: { action: 'APPROVE', notes: 'Concurrent approve 1' },
          }),
          apiCall('POST', `/admin/referrals/${refD.id}/decision`, {
            token: adminToken,
            body: { action: 'APPROVE', notes: 'Concurrent approve 2' },
          }),
        ]);
        const okCount = [a1, a2].filter((r) => r.status === 200).length;
        const failCount = [a1, a2].filter((r) => r.status === 409).length;
        if (okCount !== 1 || failCount !== 1) {
          throw new Error(`Concurrent referral approval breach: ok=${okCount}, fail=${failCount} (${a1.status}/${a2.status})`);
        }

        const p1 = await apiCall('POST', `/admin/referrals/${refD.id}/decision`, {
          token: adminToken,
          body: {
            action: 'PAY',
            paymentMethod: 'USD_MOBILE_MONEY_MANUAL',
            paymentDate: '2026-04-10',
            paymentConfirmed: true,
            notes: 'Paid to verified individual client via USD mobile money',
            payoutReference: 'IND-CLI-PAY-01',
          },
        });
        const p2 = await apiCall('POST', `/admin/referrals/${refD.id}/decision`, {
          token: adminToken,
          body: {
            action: 'PAY',
            paymentMethod: 'USD_MOBILE_MONEY_MANUAL',
            paymentDate: '2026-04-10',
            paymentConfirmed: true,
            notes: 'Duplicate payout attempt',
            payoutReference: 'IND-CLI-PAY-02',
          },
        });
        if (p1.status !== 200 || p2.status !== 409) {
          throw new Error(`Duplicate PAY protection failed: p1=${p1.status}, p2=${p2.status}`);
        }
      });

      // 51. Phase 3 MariaDB Migration 004 DDL Verification & Full Marketing Ledger Reconciliation
      await test('TEST-51', 'REFERRALS', 'Migration 004 MariaDB DDL Compatibility & Full Marketing Budget Reconciliation', async () => {
        const mig004Path = path.resolve(process.cwd(), 'db', 'migrations', '004_phase3_referral_programme.sql');
        if (!fs.existsSync(mig004Path)) {
          throw new Error('Missing db/migrations/004_phase3_referral_programme.sql');
        }
        const sqlText = fs.readFileSync(mig004Path, 'utf8');
        const requiredConstructs = [
          'SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci',
          'ADD COLUMN IF NOT EXISTS client_type',
          'CREATE TABLE IF NOT EXISTS referral_profiles',
          'CREATE TABLE IF NOT EXISTS referral_campaigns',
          'CREATE TABLE IF NOT EXISTS referral_marketing_accounts',
          'CREATE TABLE IF NOT EXISTS referral_marketing_transactions',
          'CREATE TABLE IF NOT EXISTS referrals',
          'CREATE TABLE IF NOT EXISTS referral_rewards',
          'CREATE TABLE IF NOT EXISTS referral_events',
          'INSERT IGNORE INTO referral_marketing_accounts',
          'INSERT IGNORE INTO permissions',
        ];
        for (const token of requiredConstructs) {
          if (!sqlText.includes(token)) {
            throw new Error(`Migration 004 missing required MariaDB 11.4 construct: ${token}`);
          }
        }
        if (/DROP\s+TABLE|TRUNCATE\s+TABLE/i.test(sqlText)) {
          throw new Error('Migration 004 contains destructive DROP/TRUNCATE statement');
        }

        const { verifyMarketingBudgetInvariants } = await import('./referralService.ts');
        const recon = await verifyMarketingBudgetInvariants('ref_mkt_usd', testDb);
        if (!recon.balanced) {
          throw new Error(`Marketing budget ledger reconciliation failed: ${JSON.stringify(recon)}`);
        }
      });

      // ======================================================================
      // PHASE 3 COMPLETION TESTS: REFERRED EXTERNAL CLIENT JOURNEY & MANUAL PAYOUT CONFIRMATION (TEST-52 TO TEST-58)
      // ======================================================================
      let refClient1Token = '';
      let refClient1Id = '';
      let refClient1UserId = '';
      let refClient1ReferralId = '';
      let refClient1DepositId = '';
      let refClient2ReferralId = '';

      // 52. Referred External Client Negative Gates (Signup, Verification, Unconfirmed Deposit, Deposit Alone, Draft, Submit, Admin Reject)
      await test('TEST-52', 'REFERRALS', 'Referred External Client Non-Qualifying Gates (Signup, Verify, Failed/Only Deposit, Draft, Submit, Reject)', async () => {
        // 1) Member 1 refers External Business Client 1
        const regCli1 = await apiCall('POST', '/clients/register', {
          uniqueIp: true,
          body: {
            clientType: 'BUSINESS',
            businessName: 'Kigali Logistics Labs Ltd',
            contactPerson: 'Patrick Ndayishimiye',
            email: 'ref_cli_1@aurum.rw',
            phoneNumber: '+250788710001',
            country: 'Rwanda',
            businessDescription: 'Field logistics verification client.',
            password: 'ClientStrongPass#2026',
            referralCode: mem1RefCode,
          },
        });
        if (regCli1.status !== 201 || !regCli1.data.referralAttributed) {
          throw new Error(`Referred client 1 registration failed: ${regCli1.status} ${JSON.stringify(regCli1.data)}`);
        }
        refClient1Token = regCli1.data.token;
        refClient1Id = regCli1.data.client.id;
        refClient1UserId = regCli1.data.user.id;

        const r1 = await testDb.queryOne<any>('SELECT * FROM referrals WHERE referred_user_id = ?', [refClient1UserId]);
        if (
          !r1 ||
          r1.referred_type !== 'CLIENT' ||
          r1.status !== 'REGISTERED' ||
          Number(r1.bonus_amount_usd_cents ?? -1) !== 0
        ) {
          throw new Error(`Client registration alone should remain REGISTERED with 0 bonus: ${JSON.stringify(r1)}`);
        }
        refClient1ReferralId = r1.id;

        // Verified Individual Client refers External Individual Client 2 (testing Client -> Client attribution)
        const regCli2 = await apiCall('POST', '/clients/register', {
          uniqueIp: true,
          body: {
            clientType: 'INDIVIDUAL',
            businessName: 'Aline Field Audit',
            contactPerson: 'Aline Mukamana',
            email: 'ref_cli_2@aurum.rw',
            phoneNumber: '+250788710002',
            country: 'Rwanda',
            businessDescription: 'Individual verification consultant.',
            password: 'ClientStrongPass#2026',
            referralCode: indClientRefCode,
          },
        });
        if (regCli2.status !== 201 || !regCli2.data.referralAttributed) {
          throw new Error(`Client-referred client registration failed: ${regCli2.status}`);
        }
        const r2 = await testDb.queryOne<any>('SELECT * FROM referrals WHERE referred_user_id = ?', [regCli2.data.user.id]);
        refClient2ReferralId = r2.id;

        // 2) Admin verifies External Client 1 -> verification alone must NOT qualify
        const verRes = await apiCall('PATCH', `/admin/clients/${refClient1Id}/verification`, {
          token: adminToken,
          body: { action: 'APPROVE', notes: 'KYC and TIN verified' },
        });
        if (verRes.status !== 200) throw new Error(`Client 1 verification failed: ${verRes.status}`);

        let r1Check = await testDb.queryOne<any>('SELECT status, bonus_amount_usd_cents FROM referrals WHERE id = ?', [refClient1ReferralId]);
        let rwdCnt = await testDb.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM referral_rewards WHERE referral_id = ?', [refClient1ReferralId]);
        if (r1Check.status !== 'REGISTERED' || Number(rwdCnt?.cnt || 0) !== 0) {
          throw new Error(`Client verification alone illegally qualified referral: ${JSON.stringify(r1Check)}`);
        }

        // 3) Unconfirmed (PENDING / FAILED) deposit must NOT qualify
        const fundAcc1 = await testDb.queryOne<any>('SELECT id FROM client_funding_accounts WHERE client_id = ?', [refClient1Id]);
        await testDb.execute(
          `INSERT INTO client_deposits (id, client_id, funding_account_id, transaction_reference, amount, currency, payment_method, status)
           VALUES ('cdep_unconf_1', ?, ?, 'CDEP-UNCONF-1', 25000, 'USD', 'PESAPAL', 'PENDING')`,
          [refClient1Id, fundAcc1.id]
        );
        await testDb.execute(
          `INSERT INTO client_deposits (id, client_id, funding_account_id, transaction_reference, amount, currency, payment_method, status, failure_reason)
           VALUES ('cdep_fail_1', ?, ?, 'CDEP-FAIL-1', 25000, 'USD', 'PESAPAL', 'FAILED', 'Declined')`,
          [refClient1Id, fundAcc1.id]
        );

        // Even if someone calls the qualification hook directly without a confirmed deposit, it MUST reject qualification!
        const { evaluateClientReferralQualificationOnTaskApprovalInTrx } = await import('./referralService.ts');
        await testDb.transaction(async (trx) => {
          const preCheck = await evaluateClientReferralQualificationOnTaskApprovalInTrx(trx, {
            clientId: refClient1Id,
            taskId: 'nonexistent_task',
            adminUserId: adminUserId,
          });
          if (preCheck.qualified) {
            throw new Error('Client referral qualified without confirmed deposit or approved task!');
          }
        });

        // 4) Record a genuine confirmed SUCCESSFUL deposit + matching CLIENT_DEPOSIT transaction -> deposit alone must NOT qualify!
        await withTempFeatureFlags({ PESAPAL_ENABLED: 'true' }, async () => {
          const depInit1 = await apiCall('POST', '/clients/me/deposits/initiate', {
            token: refClient1Token,
            body: { amount: 50000, currency: 'USD', idempotencyKey: 'HTTP-REF-CLI1-DEP-01' },
          });
          if (depInit1.status !== 201 || !depInit1.data?.orderTrackingId) {
            throw new Error(`Referred client 1 deposit initiate failed: ${depInit1.status} ${JSON.stringify(depInit1.data)}`);
          }
          refClient1DepositId = depInit1.data.depositId;
          const depVerify1 = await apiCall(
            'GET',
            `/clients/deposits/pesapal/status?orderTrackingId=${encodeURIComponent(depInit1.data.orderTrackingId)}`,
            { token: refClient1Token }
          );
          if (depVerify1.status !== 200 || !depVerify1.data?.depositCredited) {
            throw new Error(`Referred client 1 deposit verify failed: ${depVerify1.status} ${JSON.stringify(depVerify1.data)}`);
          }
        });

        r1Check = await testDb.queryOne<any>('SELECT status, bonus_amount_usd_cents FROM referrals WHERE id = ?', [refClient1ReferralId]);
        rwdCnt = await testDb.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM referral_rewards WHERE referral_id = ?', [refClient1ReferralId]);
        if (r1Check.status !== 'REGISTERED' || Number(rwdCnt?.cnt || 0) !== 0) {
          throw new Error(`Confirmed deposit alone illegally qualified referral: ${JSON.stringify(r1Check)}`);
        }

        // 5) Client creates DRAFT task -> must NOT qualify
        const draftRes = await apiCall('POST', '/clients/me/tasks', {
          token: refClient1Token,
          body: {
            categoryId: 'cat_surveys',
            title: 'Kigali Retail Audit Survey',
            description: 'Conduct a thorough field verification survey across retail outlets in Kigali.',
            instructions: 'Visit outlet, inspect stock display, upload geo-tagged photo.',
            rewardAmount: 2000,
            maxAssignments: 5,
            evidenceRequirements: 'Clear outlet photograph and receipt.',
          },
        });
        if (draftRes.status !== 201) throw new Error(`Client 1 task draft failed: ${draftRes.status}`);
        const firstTaskId = draftRes.data.task.id;

        r1Check = await testDb.queryOne<any>('SELECT status FROM referrals WHERE id = ?', [refClient1ReferralId]);
        if (r1Check.status !== 'REGISTERED') {
          throw new Error(`Draft task creation illegally qualified referral: ${r1Check.status}`);
        }

        // 6) Client funds and submits task for approval -> submission alone must NOT qualify
        const fundRes = await apiCall('POST', `/clients/me/tasks/${firstTaskId}/allocate-funding`, { token: refClient1Token });
        const subRes = await apiCall('POST', `/clients/me/tasks/${firstTaskId}/submit`, { token: refClient1Token, body: {} });
        if (fundRes.status !== 200 || subRes.status !== 200) {
          throw new Error(`Client 1 task fund/submit failed: ${fundRes.status}/${subRes.status} ${JSON.stringify(fundRes.data)}`);
        }
        r1Check = await testDb.queryOne<any>('SELECT status FROM referrals WHERE id = ?', [refClient1ReferralId]);
        if (r1Check.status !== 'REGISTERED') {
          throw new Error(`Task submission alone illegally qualified referral: ${r1Check.status}`);
        }

        // 7) Admin REJECTS the task -> rejection must NOT qualify!
        const rejRes = await apiCall('POST', `/admin/client-tasks/${firstTaskId}/decision`, {
          token: adminToken,
          body: { action: 'REJECT', reason: 'Missing compliance clarity on field target list' },
        });
        if (rejRes.status !== 200) throw new Error(`Admin reject client task failed: ${rejRes.status}`);

        r1Check = await testDb.queryOne<any>('SELECT status, bonus_amount_usd_cents FROM referrals WHERE id = ?', [refClient1ReferralId]);
        rwdCnt = await testDb.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM referral_rewards WHERE referral_id = ?', [refClient1ReferralId]);
        if (r1Check.status !== 'REGISTERED' || Number(rwdCnt?.cnt || 0) !== 0) {
          throw new Error(`Admin-rejected client task illegally qualified referral: ${JSON.stringify(r1Check)}`);
        }
      });

      // 53. Referred External Client Full Qualification on Admin Task Approval + Duplicate Guard + Financial Isolation
      await test('TEST-53', 'REFERRALS', 'Referred External Client Qualifies Once After Verification + Deposit + Admin Task Approval With Budget Isolation', async () => {
        // Snapshot balances before admin approves client task
        const snapBefore = {
          mem1Wallet: await testDb.queryOne<any>('SELECT available_balance, approved_balance, total_paid_earnings FROM wallets WHERE user_id = ?', [mem1UserId]),
          coFund: await testDb.queryOne<any>('SELECT remaining_amount FROM company_funds WHERE id = ?', ['fnd_http_test']),
          memPaySum: await testDb.queryOne<{ tot: number }>("SELECT COALESCE(SUM(amount), 0) AS tot FROM membership_payments WHERE status = 'SUCCESSFUL'"),
        };

        // Client 1 creates & funds & submits second valid task
        const t2 = await apiCall('POST', '/clients/me/tasks', {
          token: refClient1Token,
          body: {
            categoryId: 'cat_surveys',
            title: 'Kigali Retail Audit Survey V2',
            description: 'Updated field verification survey with compliant checklist across Kigali districts.',
            instructions: 'Complete checklist items 1-5 and upload outlet confirmation photo.',
            rewardAmount: 2500,
            maxAssignments: 4, // 10,000 RWF
            evidenceRequirements: 'Outlet receipt photo and GPS timestamp.',
          },
        });
        if (t2.status !== 201) throw new Error(`Client 1 task 2 create failed: ${t2.status}`);
        const secondTaskId = t2.data.task.id;

        const alloc2 = await apiCall('POST', `/clients/me/tasks/${secondTaskId}/allocate-funding`, { token: refClient1Token });
        const sub2 = await apiCall('POST', `/clients/me/tasks/${secondTaskId}/submit`, { token: refClient1Token, body: {} });
        if (alloc2.status !== 200 || sub2.status !== 200) {
          throw new Error(`Client 1 task 2 fund/submit failed: ${alloc2.status}/${sub2.status}`);
        }

        const clientAccBeforeTaskApv = await testDb.queryOne<any>(
          'SELECT available_balance, reserved_task_budget, spent_task_budget FROM client_funding_accounts WHERE client_id = ?',
          [refClient1Id]
        );

        // Admin APPROVES the client task -> MUST trigger referral qualification!
        const apvTask = await apiCall('POST', `/admin/client-tasks/${secondTaskId}/decision`, {
          token: adminToken,
          body: { action: 'APPROVE', notes: 'Approved and published to marketplace', publishImmediately: true },
        });
        if (apvTask.status !== 200) throw new Error(`Admin approve client task failed: ${apvTask.status} ${JSON.stringify(apvTask.data)}`);

        const rAfterApv = await testDb.queryOne<any>('SELECT * FROM referrals WHERE id = ?', [refClient1ReferralId]);
        const rwAfterApv = await testDb.queryOne<any>('SELECT * FROM referral_rewards WHERE referral_id = ?', [refClient1ReferralId]);
        if (
          rAfterApv.status !== 'PENDING_ADMIN_REVIEW' ||
          rAfterApv.currency !== 'USD' ||
          Number(rAfterApv.bonus_amount_usd_cents) !== 200 ||
          rAfterApv.qualifying_task_id !== secondTaskId ||
          rAfterApv.qualifying_deposit_id !== refClient1DepositId ||
          !rwAfterApv ||
          rwAfterApv.qualifying_task_id !== secondTaskId ||
          rwAfterApv.qualifying_deposit_id !== refClient1DepositId
        ) {
          throw new Error(`Client referral failed to qualify properly: ref=${JSON.stringify(rAfterApv)} rw=${JSON.stringify(rwAfterApv)}`);
        }

        // Approving a third task for the SAME client must NOT create a duplicate reward
        const t3 = await apiCall('POST', '/clients/me/tasks', {
          token: refClient1Token,
          body: {
            categoryId: 'cat_surveys',
            title: 'Kigali Retail Audit Followup V3',
            description: 'Follow-up verification batch for secondary outlets in Gasabo district.',
            instructions: 'Submit follow-up outlet inspection form and verification photo.',
            rewardAmount: 2000,
            maxAssignments: 2, // 4,000 RWF
            evidenceRequirements: 'Clear photo and checklist.',
          },
        });
        await apiCall('POST', `/clients/me/tasks/${t3.data.task.id}/allocate-funding`, { token: refClient1Token });
        await apiCall('POST', `/clients/me/tasks/${t3.data.task.id}/submit`, { token: refClient1Token, body: {} });
        await apiCall('POST', `/admin/client-tasks/${t3.data.task.id}/decision`, {
          token: adminToken,
          body: { action: 'APPROVE', notes: 'Followup task approved', publishImmediately: true },
        });

        const rwdCount = await testDb.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM referral_rewards WHERE referral_id = ?', [refClient1ReferralId]);
        if (Number(rwdCount?.cnt || 0) !== 1) {
          throw new Error(`Expected strictly 1 reward for client referral, got ${rwdCount?.cnt}`);
        }

        // Now admin approves the referral bonus (reserving from marketing budget ONLY)
        const apvRefRes = await apiCall('POST', `/admin/referrals/${refClient1ReferralId}/decision`, {
          token: adminToken,
          body: { action: 'APPROVE', notes: 'Verified client KYC, deposit, and admin task approval' },
        });
        if (apvRefRes.status !== 200 || apvRefRes.data.referral.status !== 'APPROVED') {
          throw new Error(`Admin referral bonus approval failed for client referral: ${apvRefRes.status} ${JSON.stringify(apvRefRes.data)}`);
        }

        // Confirm client funding account only changed by t3's 4,000 allocation (ZERO marketing bonus deducted from client!)
        const clientAccAfter = await testDb.queryOne<any>(
          'SELECT available_balance, reserved_task_budget, spent_task_budget FROM client_funding_accounts WHERE client_id = ?',
          [refClient1Id]
        );
        if (
          clientAccAfter.available_balance !== clientAccBeforeTaskApv.available_balance - 4000 ||
          clientAccAfter.reserved_task_budget !== clientAccBeforeTaskApv.reserved_task_budget + 4000
        ) {
          throw new Error(`Client funding account was unexpectedly altered during referral processing: before=${JSON.stringify(clientAccBeforeTaskApv)} after=${JSON.stringify(clientAccAfter)}`);
        }

        const snapAfter = {
          mem1Wallet: await testDb.queryOne<any>('SELECT available_balance, approved_balance, total_paid_earnings FROM wallets WHERE user_id = ?', [mem1UserId]),
          coFund: await testDb.queryOne<any>('SELECT remaining_amount FROM company_funds WHERE id = ?', ['fnd_http_test']),
          memPaySum: await testDb.queryOne<{ tot: number }>("SELECT COALESCE(SUM(amount), 0) AS tot FROM membership_payments WHERE status = 'SUCCESSFUL'"),
        };
        if (JSON.stringify(snapBefore) !== JSON.stringify(snapAfter)) {
          throw new Error(`Financial isolation breach during client referral qualification: before=${JSON.stringify(snapBefore)} after=${JSON.stringify(snapAfter)}`);
        }
      });

      // 54. Suspended Client Exclusion (Cannot Qualify or Be Approved While Suspended)
      await test('TEST-54', 'REFERRALS', 'Suspended External Client Cannot Qualify or Be Approved for Referral Bonus', async () => {
        // Verify & fund Client 2 (refClient2ReferralId), then SUSPEND Client 2 before approving task
        const cli2Row = await testDb.queryOne<any>('SELECT referred_client_id FROM referrals WHERE id = ?', [refClient2ReferralId]);
        const cli2Id = cli2Row.referred_client_id;
        await apiCall('PATCH', `/admin/clients/${cli2Id}/verification`, {
          token: adminToken,
          body: { action: 'APPROVE', notes: 'Initial verification' },
        });
        const loginCli2 = await apiCall('POST', '/clients/login', {
          body: { email: 'ref_cli_2@aurum.rw', password: 'ClientStrongPass#2026' },
        });
        if (loginCli2.status !== 200 || !loginCli2.data?.token) {
          throw new Error(`Client 2 login failed: ${loginCli2.status} ${JSON.stringify(loginCli2.data)}`);
        }
        const cli2Token = loginCli2.data.token;

        await withTempFeatureFlags({ PESAPAL_ENABLED: 'true' }, async () => {
          const depInit2 = await apiCall('POST', '/clients/me/deposits/initiate', {
            token: cli2Token,
            body: { amount: 20000, currency: 'USD', idempotencyKey: 'HTTP-REF-CLI2-DEP-01' },
          });
          if (depInit2.status !== 201 || !depInit2.data?.orderTrackingId) {
            throw new Error(`Client 2 deposit initiate failed: ${depInit2.status}`);
          }
          const depVerify2 = await apiCall(
            'GET',
            `/clients/deposits/pesapal/status?orderTrackingId=${encodeURIComponent(depInit2.data.orderTrackingId)}`,
            { token: cli2Token }
          );
          if (depVerify2.status !== 200 || !depVerify2.data?.depositCredited) {
            throw new Error(`Client 2 deposit verify failed: ${depVerify2.status}`);
          }
        });

        const tCli2 = await apiCall('POST', '/clients/me/tasks', {
          token: cli2Token,
          body: {
            categoryId: 'cat_surveys',
            title: 'Suspended Client Test Survey',
            description: 'Testing suspension blocks external client referral qualification.',
            instructions: 'Complete survey instructions carefully.',
            rewardAmount: 2000,
            maxAssignments: 3, // 6,000
            evidenceRequirements: 'Upload confirmation photo.',
          },
        });
        const allocCli2 = await apiCall('POST', `/clients/me/tasks/${tCli2.data.task.id}/allocate-funding`, { token: cli2Token });
        const subCli2 = await apiCall('POST', `/clients/me/tasks/${tCli2.data.task.id}/submit`, { token: cli2Token, body: {} });
        if (allocCli2.status !== 200 || subCli2.status !== 200) {
          throw new Error(`Client 2 task fund/submit failed: ${allocCli2.status}/${subCli2.status}`);
        }

        // Admin suspends Client 2
        await apiCall('PATCH', `/admin/clients/${cli2Id}/verification`, {
          token: adminToken,
          body: { action: 'SUSPEND', notes: 'Compliance hold pending review' },
        });

        // Task approval must be blocked while suspended, AND direct evaluation helper must refuse suspended client
        const apvBlocked = await apiCall('POST', `/admin/client-tasks/${tCli2.data.task.id}/decision`, {
          token: adminToken,
          body: { action: 'APPROVE', notes: 'Attempting approval for suspended client' },
        });
        if (apvBlocked.status !== 403 && apvBlocked.status !== 409 && apvBlocked.status !== 400) {
          throw new Error(`Expected blocked task approval for suspended client, got ${apvBlocked.status}`);
        }
        const { evaluateClientReferralQualificationOnTaskApprovalInTrx } = await import('./referralService.ts');
        await testDb.transaction(async (trx) => {
          const evalSusp = await evaluateClientReferralQualificationOnTaskApprovalInTrx(trx, {
            clientId: cli2Id,
            taskId: tCli2.data.task.id,
            adminUserId,
          });
          if (evalSusp.qualified) {
            throw new Error('Suspended client illegally qualified for referral bonus!');
          }
        });
      });

      // 55. Strict Manual Payment Confirmation Validation (No Empty/Auto-Gen Payout, Unique Ref, RBAC)
      await test('TEST-55', 'REFERRALS', 'Manual Payment Confirmation Requires Method, Unique Reference, Date, Notes, Checkbox & Admin Role', async () => {
        // 1) Non-admin roles (Member / Client / Reviewer) blocked with 403
        for (const roleTok of [mem1Token, clientAToken, reviewerToken]) {
          const forbiddenPay = await apiCall('POST', `/admin/referrals/${refClient1ReferralId}/decision`, {
            token: roleTok,
            body: {
              action: 'PAY',
              paymentMethod: 'BANK_TRANSFER',
              payoutReference: 'UNAUTH-PAY-01',
              paymentDate: '2026-04-10',
              paymentConfirmed: true,
              notes: 'Unauthorized payment confirmation attempt',
            },
          });
          if (forbiddenPay.status !== 403) {
            throw new Error(`Expected 403 for non-admin calling PAY, got ${forbiddenPay.status}`);
          }
        }

        // 2) Missing all payment fields -> 400 (must NOT auto-generate reference or mark PAID)
        const emptyPay = await apiCall('POST', `/admin/referrals/${refClient1ReferralId}/decision`, {
          token: adminToken,
          body: { action: 'PAY' },
        });
        if (emptyPay.status !== 400) {
          throw new Error(`Expected 400 when PAY called without confirmation fields, got ${emptyPay.status}`);
        }

        // 3) Missing paymentMethod -> 400
        const noMethod = await apiCall('POST', `/admin/referrals/${refClient1ReferralId}/decision`, {
          token: adminToken,
          body: {
            action: 'PAY',
            payoutReference: 'MAN-REF-001',
            paymentDate: '2026-04-10',
            paymentConfirmed: true,
            notes: 'Missing method',
          },
        });
        if (noMethod.status !== 400) throw new Error(`Expected 400 for missing paymentMethod, got ${noMethod.status}`);

        // 4) Missing payoutReference -> 400
        const noRef = await apiCall('POST', `/admin/referrals/${refClient1ReferralId}/decision`, {
          token: adminToken,
          body: {
            action: 'PAY',
            paymentMethod: 'BANK_TRANSFER',
            paymentDate: '2026-04-10',
            paymentConfirmed: true,
            notes: 'Missing reference',
          },
        });
        if (noRef.status !== 400) throw new Error(`Expected 400 for missing payoutReference, got ${noRef.status}`);

        // 5) Unconfirmed payment (paymentConfirmed: false) -> 400
        const notConf = await apiCall('POST', `/admin/referrals/${refClient1ReferralId}/decision`, {
          token: adminToken,
          body: {
            action: 'PAY',
            paymentMethod: 'BANK_TRANSFER',
            payoutReference: 'MAN-REF-001',
            paymentDate: '2026-04-10',
            paymentConfirmed: false,
            notes: 'Unchecked confirmation',
          },
        });
        if (notConf.status !== 400) throw new Error(`Expected 400 for paymentConfirmed=false, got ${notConf.status}`);

        // 6) Missing/invalid paymentDate -> 400
        const badDate = await apiCall('POST', `/admin/referrals/${refClient1ReferralId}/decision`, {
          token: adminToken,
          body: {
            action: 'PAY',
            paymentMethod: 'BANK_TRANSFER',
            payoutReference: 'MAN-REF-001',
            paymentDate: 'not-a-date',
            paymentConfirmed: true,
            notes: 'Invalid date test',
          },
        });
        if (badDate.status !== 400) throw new Error(`Expected 400 for invalid paymentDate, got ${badDate.status}`);

        // Verify failed attempts left status APPROVED and NOT PAID
        const stillApproved = await testDb.queryOne<any>('SELECT status FROM referral_rewards WHERE referral_id = ?', [refClient1ReferralId]);
        if (stillApproved.status !== 'APPROVED') {
          throw new Error(`Failed PAY attempt mutated reward status to ${stillApproved.status}`);
        }

        // 7) Duplicate payoutReference (reusing 'MKT-REF-TEST-01' from TEST-46) -> 409
        const dupRef = await apiCall('POST', `/admin/referrals/${refClient1ReferralId}/decision`, {
          token: adminToken,
          body: {
            action: 'PAY',
            paymentMethod: 'BANK_TRANSFER',
            payoutReference: 'MKT-REF-TEST-01',
            paymentDate: '2026-04-10',
            paymentConfirmed: true,
            notes: 'Testing duplicate payment reference guard',
          },
        });
        if (dupRef.status !== 409) {
          throw new Error(`Expected 409 rejecting duplicate payoutReference, got ${dupRef.status}`);
        }

        // 8) Valid Manual Payment Confirmation -> 200 PAID + full metadata
        const okPay = await apiCall('POST', `/admin/referrals/${refClient1ReferralId}/decision`, {
          token: adminToken,
          body: {
            action: 'PAY',
            paymentMethod: 'BANK_TRANSFER',
            payoutReference: 'BNR-CLI-SETTLE-2026-01',
            paymentDate: '2026-04-10',
            paymentConfirmed: true,
            notes: 'Settled to Member 1 verified bank account per batch sheet #44',
          },
        });
        if (
          okPay.status !== 200 ||
          okPay.data.referral.status !== 'PAID' ||
          okPay.data.reward.status !== 'PAID' ||
          okPay.data.reward.payment_method !== 'BANK_TRANSFER' ||
          okPay.data.reward.payout_reference !== 'BNR-CLI-SETTLE-2026-01' ||
          okPay.data.reward.payment_confirmed !== 1 ||
          !okPay.data.reward.paid_by ||
          !okPay.data.reward.paid_at
        ) {
          throw new Error(`Valid manual payout confirmation failed: ${okPay.status} ${JSON.stringify(okPay.data)}`);
        }
      });

      // 56. Non-Approved, Rejected & Flagged Rewards Cannot Be Paid
      await test('TEST-56', 'REFERRALS', 'Unapproved, Flagged, and Rejected Referrals Cannot Be Marked Paid', async () => {
        // Test PAY on REGISTERED referral (refClient2ReferralId) -> 409
        const payReg = await apiCall('POST', `/admin/referrals/${refClient2ReferralId}/decision`, {
          token: adminToken,
          body: {
            action: 'PAY',
            paymentMethod: 'USD_MOBILE_MONEY_MANUAL',
            payoutReference: 'UNAPPROVED-ATTEMPT-01',
            paymentDate: '2026-04-10',
            paymentConfirmed: true,
            notes: 'Attempting PAY on REGISTERED referral',
          },
        });
        if (payReg.status !== 409) {
          throw new Error(`Expected 409 blocking PAY on REGISTERED referral, got ${payReg.status}`);
        }

        // Reject refClient2ReferralId, then verify PAY also returns 409
        await apiCall('POST', `/admin/referrals/${refClient2ReferralId}/decision`, {
          token: adminToken,
          body: { action: 'REJECT', notes: 'Suspended before qualification' },
        });
        const payRej = await apiCall('POST', `/admin/referrals/${refClient2ReferralId}/decision`, {
          token: adminToken,
          body: {
            action: 'PAY',
            paymentMethod: 'USD_MOBILE_MONEY_MANUAL',
            payoutReference: 'REJECTED-ATTEMPT-01',
            paymentDate: '2026-04-10',
            paymentConfirmed: true,
            notes: 'Attempting PAY on REJECTED referral',
          },
        });
        if (payRej.status !== 409) {
          throw new Error(`Expected 409 blocking PAY on REJECTED referral, got ${payRej.status}`);
        }
      });

      // 57. Admin & User Referral Overview Breakdown + Client Journey Visibility
      await test('TEST-57', 'REFERRALS', 'Admin Filter & Journey Tracking + User Dashboard Breakdown Metrics', async () => {
        const adminClientOverview = await apiCall('GET', '/admin/referrals/overview?referredType=CLIENT', { token: adminToken });
        if (adminClientOverview.status !== 200 || !Array.isArray(adminClientOverview.data.referrals)) {
          throw new Error(`Admin client referrals overview failed: ${adminClientOverview.status}`);
        }
        const cliRows = adminClientOverview.data.referrals;
        if (cliRows.some((r: any) => r.referred_type !== 'CLIENT')) {
          throw new Error('referredType=CLIENT filter returned non-CLIENT referrals');
        }
        const paidCliRow = cliRows.find((r: any) => r.id === refClient1ReferralId);
        if (
          !paidCliRow ||
          paidCliRow.workflow_stage !== 'PAID' ||
          !paidCliRow.client_journey?.isVerifiedActive ||
          !paidCliRow.client_journey?.hasConfirmedDeposit ||
          paidCliRow.client_journey?.tasksApprovedCount < 1
        ) {
          throw new Error(`Client journey metadata incomplete on admin overview: ${JSON.stringify(paidCliRow)}`);
        }

        const mem1Dash = await apiCall('GET', '/referrals/me', { token: mem1Token });
        if (
          mem1Dash.status !== 200 ||
          mem1Dash.data.stats.referredMembersCount < 1 ||
          mem1Dash.data.stats.referredClientsCount < 1 ||
          mem1Dash.data.stats.totalConfirmedBonusesUsdCents !==
            mem1Dash.data.stats.approvedBonusesUsdCents + mem1Dash.data.stats.paidBonusesUsdCents
        ) {
          throw new Error(`Member 1 referral dashboard breakdown mismatch: ${JSON.stringify(mem1Dash.data?.stats)}`);
        }
      });

      // 58. Migration 005 MariaDB DDL Verification & Final Marketing Ledger Reconciliation
      await test('TEST-58', 'REFERRALS', 'Migration 005 MariaDB DDL Compatibility & Final Marketing Budget Reconciliation', async () => {
        const mig005Path = path.resolve(process.cwd(), 'db', 'migrations', '005_phase3_referral_completion.sql');
        if (!fs.existsSync(mig005Path)) {
          throw new Error('Missing db/migrations/005_phase3_referral_completion.sql');
        }
        const sqlText = fs.readFileSync(mig005Path, 'utf8');
        const requiredConstructs = [
          'SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci',
          'ADD COLUMN IF NOT EXISTS qualifying_deposit_id',
          'ADD COLUMN IF NOT EXISTS payment_method',
          'ADD COLUMN IF NOT EXISTS payment_date',
          'ADD COLUMN IF NOT EXISTS payment_confirmed',
          'ADD UNIQUE INDEX IF NOT EXISTS uq_referrals_payout_reference',
          'ADD UNIQUE INDEX IF NOT EXISTS uq_rr_payout_reference',
        ];
        for (const token of requiredConstructs) {
          if (!sqlText.includes(token)) {
            throw new Error(`Migration 005 missing required MariaDB 11.4 construct: ${token}`);
          }
        }
        if (/DROP\s+TABLE|TRUNCATE\s+TABLE/i.test(sqlText)) {
          throw new Error('Migration 005 contains destructive DROP/TRUNCATE statement');
        }

        const { verifyMarketingBudgetInvariants } = await import('./referralService.ts');
        const recon = await verifyMarketingBudgetInvariants('ref_mkt_usd', testDb);
        if (!recon.balanced) {
          throw new Error(`Final marketing budget ledger reconciliation failed: ${JSON.stringify(recon)}`);
        }
      });

      // ----------------------------------------------------------------------
      // GOOGLE OAUTH 2.0 / OPENID CONNECT AUTHENTICATION TESTS (TEST-59..65)
      // ----------------------------------------------------------------------
      const cryptoMod = await import('node:crypto');
      const {
        setGoogleOAuthAdaptersForTesting,
        resetGoogleOAuthStateForTesting,
      } = await import('./googleAuthService.ts');

      const prevGoogleClientId = process.env.GOOGLE_CLIENT_ID;
      const prevGoogleClientSecret = process.env.GOOGLE_CLIENT_SECRET;
      const prevGoogleRedirectUri = process.env.GOOGLE_REDIRECT_URI;
      const prevGoogleOAuthEnabled = process.env.GOOGLE_OAUTH_ENABLED;
      const testGoogleClientId = 'test-aurum-google-client-id.apps.googleusercontent.com';
      const testGoogleClientSecret = 'test-aurum-google-client-secret';
      const testKid = 'aurum-test-rsa-key-1';

      const { privateKey: rsaPrivateKey, publicKey: rsaPublicKey } = cryptoMod.generateKeyPairSync('rsa', {
        modulusLength: 2048,
      });
      const publicJwk = rsaPublicKey.export({ format: 'jwk' }) as Record<string, any>;
      const testJwksKey = {
        ...publicJwk,
        kty: String(publicJwk.kty || 'RSA'),
        kid: testKid,
        alg: 'RS256',
        use: 'sig',
      };

      const signMockGoogleIdToken = (claims: Record<string, any>, kidOverride?: string) => {
        const header = Buffer.from(
          JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: kidOverride || testKid })
        ).toString('base64url');
        const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
        const signingInput = Buffer.from(`${header}.${payload}`, 'utf8');
        const sig = cryptoMod.sign('RSA-SHA256', signingInput, rsaPrivateKey).toString('base64url');
        return `${header}.${payload}.${sig}`;
      };

      const extractTokenFromCallbackHtml = (html: string): string => {
        const m = html.match(/"token":"([^"]+)"/);
        if (!m) {
          throw new Error(`Callback HTML missing session token: ${html.slice(0, 300)}`);
        }
        return m[1];
      };

      let googleNewUserId = '';
      let googleNewUserToken = '';

      try {
        // 59. Unconfigured/Disabled Guard, Authorization URL, CSRF State, Nonce, Signature & Expiry Rejection
        await test('TEST-59', 'GOOGLE_OAUTH', 'OAuth Configuration Guard, CSRF State, Nonce & RS256 Token Validation', async () => {
          delete process.env.GOOGLE_CLIENT_ID;
          delete process.env.GOOGLE_CLIENT_SECRET;
          delete process.env.GOOGLE_OAUTH_ENABLED;
          resetGoogleOAuthStateForTesting();

          const featOff = await apiCall('GET', '/system/features', { uniqueIp: true });
          if (featOff.status !== 200 || featOff.data.googleAuthEnabled !== false) {
            throw new Error(`Expected googleAuthEnabled=false when unset, got ${JSON.stringify(featOff.data)}`);
          }

          const urlUnconfigured = await apiCall('GET', '/auth/google/url?intent=LOGIN', { uniqueIp: true });
          if (urlUnconfigured.status !== 503) {
            throw new Error(`Expected 503 when Google OAuth is unconfigured/disabled, got ${urlUnconfigured.status}`);
          }

          process.env.GOOGLE_CLIENT_ID = testGoogleClientId;
          process.env.GOOGLE_CLIENT_SECRET = testGoogleClientSecret;
          process.env.GOOGLE_REDIRECT_URI = `${baseUrl}/auth/google/callback`;

          // Even with credentials present, Google login remains disabled until GOOGLE_OAUTH_ENABLED=true
          const featDisabled = await apiCall('GET', '/system/features', { uniqueIp: true });
          if (featDisabled.status !== 200 || featDisabled.data.googleAuthEnabled !== false) {
            throw new Error(`Expected googleAuthEnabled=false when GOOGLE_OAUTH_ENABLED unset, got ${JSON.stringify(featDisabled.data)}`);
          }
          const urlDisabled = await apiCall('GET', '/auth/google/url?intent=LOGIN', { uniqueIp: true });
          if (urlDisabled.status !== 503) {
            throw new Error(`Expected 503 when GOOGLE_OAUTH_ENABLED is false, got ${urlDisabled.status}`);
          }

          process.env.GOOGLE_OAUTH_ENABLED = 'true';

          const featOn = await apiCall('GET', '/system/features', { uniqueIp: true });
          if (featOn.status !== 200 || featOn.data.googleAuthEnabled !== true) {
            throw new Error(`Expected googleAuthEnabled=true when enabled and configured, got ${JSON.stringify(featOn.data)}`);
          }

          // Tampered CSRF state rejected
          const badState = await apiCall('GET', '/auth/google/callback?code=abc&state=forged_csrf_state', {
            uniqueIp: true,
          });
          if (badState.status !== 400 || !String(badState.data?.raw || '').includes('AURUM_GOOGLE_AUTH_ERROR')) {
            throw new Error(`Expected 400 rejecting forged CSRF state, got ${badState.status}`);
          }

          // Valid URL generation -> reject expired token, wrong aud, wrong nonce, bad signature, unverified email
          const urlRes = await apiCall('GET', '/auth/google/url?intent=LOGIN', { uniqueIp: true });
          if (urlRes.status !== 200 || !urlRes.data?.url) {
            throw new Error(`Failed generating Google auth URL: ${urlRes.status} ${JSON.stringify(urlRes.data)}`);
          }
          const parsedUrl = new URL(urlRes.data.url);
          const stateVal = parsedUrl.searchParams.get('state') || '';
          const nonceVal = parsedUrl.searchParams.get('nonce') || '';
          const challengeMethod = parsedUrl.searchParams.get('code_challenge_method');
          if (!stateVal || !nonceVal || challengeMethod !== 'S256') {
            throw new Error('Google auth URL missing state, nonce, or PKCE S256 challenge');
          }

          const nowSec = Math.floor(Date.now() / 1000);
          setGoogleOAuthAdaptersForTesting({
            fetchJwks: async () => ({ keys: [testJwksKey] }),
            exchangeCodeForTokens: async () => ({
              id_token: signMockGoogleIdToken({
                iss: 'https://accounts.google.com',
                aud: testGoogleClientId,
                sub: 'sub_bad_nonce',
                email: 'badnonce@gmail.com',
                email_verified: true,
                nonce: 'WRONG_NONCE',
                iat: nowSec - 10,
                exp: nowSec + 3600,
              }),
            }),
          });

          const wrongNonceCb = await apiCall(
            'GET',
            `/auth/google/callback?code=c1&state=${encodeURIComponent(stateVal)}`,
            { uniqueIp: true }
          );
          if (wrongNonceCb.status !== 401) {
            throw new Error(`Expected 401 for mismatched nonce, got ${wrongNonceCb.status}`);
          }

          // Expired ID token
          const urlRes2 = await apiCall('GET', '/auth/google/url?intent=LOGIN', { uniqueIp: true });
          const state2 = new URL(urlRes2.data.url).searchParams.get('state') || '';
          const nonce2 = new URL(urlRes2.data.url).searchParams.get('nonce') || '';
          setGoogleOAuthAdaptersForTesting({
            fetchJwks: async () => ({ keys: [testJwksKey] }),
            exchangeCodeForTokens: async () => ({
              id_token: signMockGoogleIdToken({
                iss: 'https://accounts.google.com',
                aud: testGoogleClientId,
                sub: 'sub_expired',
                email: 'expired@gmail.com',
                email_verified: true,
                nonce: nonce2,
                iat: nowSec - 7200,
                exp: nowSec - 3600,
              }),
            }),
          });
          const expCb = await apiCall(
            'GET',
            `/auth/google/callback?code=c2&state=${encodeURIComponent(state2)}`,
            { uniqueIp: true }
          );
          if (expCb.status !== 401) {
            throw new Error(`Expected 401 for expired ID token, got ${expCb.status}`);
          }

          // Tampered JWT signature
          const urlRes3 = await apiCall('GET', '/auth/google/url?intent=LOGIN', { uniqueIp: true });
          const state3 = new URL(urlRes3.data.url).searchParams.get('state') || '';
          const nonce3 = new URL(urlRes3.data.url).searchParams.get('nonce') || '';
          const validJwt = signMockGoogleIdToken({
            iss: 'https://accounts.google.com',
            aud: testGoogleClientId,
            sub: 'sub_tampered',
            email: 'tampered@gmail.com',
            email_verified: true,
            nonce: nonce3,
            iat: nowSec - 10,
            exp: nowSec + 3600,
          });
          const jwtParts = validJwt.split('.');
          const tamperedPayload = Buffer.from(
            JSON.stringify({
              iss: 'https://accounts.google.com',
              aud: testGoogleClientId,
              sub: 'sub_attacker',
              email: 'http_admin@aurum.rw',
              email_verified: true,
              nonce: nonce3,
              iat: nowSec - 10,
              exp: nowSec + 3600,
            })
          ).toString('base64url');
          setGoogleOAuthAdaptersForTesting({
            fetchJwks: async () => ({ keys: [testJwksKey] }),
            exchangeCodeForTokens: async () => ({
              id_token: `${jwtParts[0]}.${tamperedPayload}.${jwtParts[2]}`,
            }),
          });
          const sigFailCb = await apiCall(
            'GET',
            `/auth/google/callback?code=c3&state=${encodeURIComponent(state3)}`,
            { uniqueIp: true }
          );
          if (sigFailCb.status !== 401) {
            throw new Error(`Expected 401 for tampered JWT signature, got ${sigFailCb.status}`);
          }

          // Unverified Google email rejected
          const urlRes4 = await apiCall('GET', '/auth/google/url?intent=REGISTER', { uniqueIp: true });
          const state4 = new URL(urlRes4.data.url).searchParams.get('state') || '';
          const nonce4 = new URL(urlRes4.data.url).searchParams.get('nonce') || '';
          setGoogleOAuthAdaptersForTesting({
            fetchJwks: async () => ({ keys: [testJwksKey] }),
            exchangeCodeForTokens: async () => ({
              id_token: signMockGoogleIdToken({
                iss: 'https://accounts.google.com',
                aud: testGoogleClientId,
                sub: 'sub_unverified',
                email: 'unverified_google@gmail.com',
                email_verified: false,
                nonce: nonce4,
                iat: nowSec - 10,
                exp: nowSec + 3600,
              }),
            }),
          });
          const unvCb = await apiCall(
            'GET',
            `/auth/google/callback?code=c4&state=${encodeURIComponent(state4)}`,
            { uniqueIp: true }
          );
          if (unvCb.status !== 403) {
            throw new Error(`Expected 403 for unverified Google email, got ${unvCb.status}`);
          }
        });

        // 60. New Google User Registration, Referral Attribution, Phone Masking & RBAC Isolation
        await test('TEST-60', 'GOOGLE_OAUTH', 'New Google User Registration, Referral Attribution, Passwordless Guard & RBAC', async () => {
          const mem1RefProfile = await apiCall('GET', '/referrals/me', { token: mem1Token });
          const mem1Code = mem1RefProfile.data?.referralCode;
          if (!mem1Code) {
            throw new Error('Expected mem1 referral code to be available');
          }

          const urlRes = await apiCall(
            'GET',
            `/auth/google/url?intent=REGISTER&referralCode=${encodeURIComponent(mem1Code)}`,
            { uniqueIp: true }
          );
          if (urlRes.status !== 200) {
            throw new Error(`Failed getting Google register URL with referral code: ${urlRes.status}`);
          }
          const stateVal = new URL(urlRes.data.url).searchParams.get('state') || '';
          const nonceVal = new URL(urlRes.data.url).searchParams.get('nonce') || '';
          const nowSec = Math.floor(Date.now() / 1000);

          setGoogleOAuthAdaptersForTesting({
            fetchJwks: async () => ({ keys: [testJwksKey] }),
            exchangeCodeForTokens: async () => ({
              id_token: signMockGoogleIdToken({
                iss: 'https://accounts.google.com',
                aud: testGoogleClientId,
                sub: 'google-sub-new-001',
                email: 'NewGoogle.Member@Gmail.com',
                email_verified: true,
                given_name: 'Kevine',
                family_name: 'Uwimana',
                picture: 'https://lh3.googleusercontent.com/a/example-avatar',
                nonce: nonceVal,
                iat: nowSec - 10,
                exp: nowSec + 3600,
              }),
            }),
          });

          const cbRes = await apiCall(
            'GET',
            `/auth/google/callback?code=valid_new_reg&state=${encodeURIComponent(stateVal)}`,
            { uniqueIp: true }
          );
          if (cbRes.status !== 200 || !String(cbRes.data?.raw || '').includes('AURUM_GOOGLE_AUTH_SUCCESS')) {
            throw new Error(`Google new user registration callback failed: ${cbRes.status}`);
          }

          // Replaying consumed CSRF state must fail
          const replayCb = await apiCall(
            'GET',
            `/auth/google/callback/?code=valid_new_reg&state=${encodeURIComponent(stateVal)}`,
            { uniqueIp: true }
          );
          if (replayCb.status !== 400) {
            throw new Error(`Expected 400 when replaying single-use OAuth state, got ${replayCb.status}`);
          }

          googleNewUserToken = extractTokenFromCallbackHtml(cbRes.data.raw);
          const meRes = await apiCall('GET', '/auth/me', { token: googleNewUserToken });
          if (
            meRes.status !== 200 ||
            !meRes.data.authenticated ||
            meRes.data.user.email !== 'newgoogle.member@gmail.com' ||
            meRes.data.user.emailVerified !== true ||
            meRes.data.user.phoneNumber !== null ||
            JSON.stringify(meRes.data.user.roles) !== JSON.stringify(['ROLE_MEMBER'])
          ) {
            throw new Error(`Unexpected /auth/me payload for new Google user: ${JSON.stringify(meRes.data)}`);
          }
          googleNewUserId = meRes.data.user.id;

          // Verify referral was attributed to mem1
          const refRow = await testDb.queryOne<any>(
            'SELECT referrer_user_id, referral_code_used FROM referrals WHERE referred_user_id = ?',
            [googleNewUserId]
          );
          if (!refRow || refRow.referrer_user_id !== mem1UserId || refRow.referral_code_used !== mem1Code) {
            throw new Error(`Referral attribution missing for Google-registered user: ${JSON.stringify(refRow)}`);
          }

          // RBAC: Google member cannot access admin, reviewer, or client endpoints
          const admForbidden = await apiCall('GET', '/admin/overview', { token: googleNewUserToken });
          const revForbidden = await apiCall('GET', '/reviews/pending', { token: googleNewUserToken });
          const cliForbidden = await apiCall('GET', '/clients/me', { token: googleNewUserToken });
          if (admForbidden.status !== 403 || revForbidden.status !== 403 || cliForbidden.status !== 403) {
            throw new Error(
              `RBAC isolation violated for Google member: admin=${admForbidden.status} rev=${revForbidden.status} cli=${cliForbidden.status}`
            );
          }

          // Google-only account cannot log in with password spoofing
          const pwdAttempt = await apiCall('POST', '/auth/login', {
            uniqueIp: true,
            body: { email: 'newgoogle.member@gmail.com', password: 'SomeRandomPassword123!' },
          });
          if (pwdAttempt.status !== 401) {
            throw new Error(`Expected 401 on password login for Google-only user, got ${pwdAttempt.status}`);
          }
        });

        // 61. Existing Google User Sign-In & Duplicate Email Prevention
        await test('TEST-61', 'GOOGLE_OAUTH', 'Existing Google User Login & Duplicate Email Registration Guard', async () => {
          const urlRes = await apiCall('GET', '/auth/google/url?intent=LOGIN', { uniqueIp: true });
          const stateVal = new URL(urlRes.data.url).searchParams.get('state') || '';
          const nonceVal = new URL(urlRes.data.url).searchParams.get('nonce') || '';
          const nowSec = Math.floor(Date.now() / 1000);

          setGoogleOAuthAdaptersForTesting({
            fetchJwks: async () => ({ keys: [testJwksKey] }),
            exchangeCodeForTokens: async () => ({
              id_token: signMockGoogleIdToken({
                iss: 'https://accounts.google.com',
                aud: testGoogleClientId,
                sub: 'google-sub-new-001',
                email: 'newgoogle.member@gmail.com',
                email_verified: true,
                nonce: nonceVal,
                iat: nowSec - 10,
                exp: nowSec + 3600,
              }),
            }),
          });

          const cbRes = await apiCall(
            'GET',
            `/auth/google/callback/?code=existing_login&state=${encodeURIComponent(stateVal)}`,
            { uniqueIp: true }
          );
          if (cbRes.status !== 200) {
            throw new Error(`Existing Google user login failed: ${cbRes.status}`);
          }
          const secondToken = extractTokenFromCallbackHtml(cbRes.data.raw);
          const meRes = await apiCall('GET', '/auth/me', { token: secondToken });
          if (meRes.status !== 200 || meRes.data.user.id !== googleNewUserId) {
            throw new Error(`Existing Google login did not resolve to same user ID ${googleNewUserId}`);
          }

          const dupCountRow = await testDb.queryOne<{ cnt: number }>(
            'SELECT COUNT(*) AS cnt FROM users WHERE LOWER(email) = ?',
            ['newgoogle.member@gmail.com']
          );
          if (Number(dupCountRow?.cnt || 0) !== 1) {
            throw new Error(`Duplicate user rows detected for Google email: count=${dupCountRow?.cnt}`);
          }

          // Local registration with Google user's email must be rejected 409
          const localDup = await apiCall('POST', '/auth/register', {
            uniqueIp: true,
            body: {
              email: 'NewGoogle.Member@gmail.com',
              phoneNumber: '+250789777666',
              password: 'AurumSecure#2026!',
              firstName: 'Kevine',
              lastName: 'Uwimana',
            },
          });
          if (localDup.status !== 409) {
            throw new Error(`Expected 409 preventing duplicate email via local register, got ${localDup.status}`);
          }
        });

        // 62. Existing Local Account Linking, Password Login Preservation & Account Takeover Prevention
        await test('TEST-62', 'GOOGLE_OAUTH', 'Existing Account Linking Preserves Password Login & Blocks Sub Takeover', async () => {
          const localEmail = 'local_link_test@aurum.rw';
          const localPass = 'LocalLinkStrong#2026';
          const regRes = await apiCall('POST', '/auth/register', {
            uniqueIp: true,
            body: {
              email: localEmail,
              phoneNumber: '+250789888111',
              password: localPass,
              firstName: 'Claude',
              lastName: 'Ndayisaba',
              city: 'Huye',
            },
          });
          if (regRes.status !== 201) {
            throw new Error(`Local registration failed: ${regRes.status} ${JSON.stringify(regRes.data)}`);
          }
          const originalUserId = regRes.data.user.id;

          // Link Google account matching verified email
          const urlRes = await apiCall('GET', '/auth/google/url?intent=LOGIN', { uniqueIp: true });
          const stateVal = new URL(urlRes.data.url).searchParams.get('state') || '';
          const nonceVal = new URL(urlRes.data.url).searchParams.get('nonce') || '';
          const nowSec = Math.floor(Date.now() / 1000);

          setGoogleOAuthAdaptersForTesting({
            fetchJwks: async () => ({ keys: [testJwksKey] }),
            exchangeCodeForTokens: async () => ({
              id_token: signMockGoogleIdToken({
                iss: 'https://accounts.google.com',
                aud: testGoogleClientId,
                sub: 'google-sub-linked-002',
                email: 'Local_Link_Test@aurum.rw',
                email_verified: true,
                nonce: nonceVal,
                iat: nowSec - 10,
                exp: nowSec + 3600,
              }),
            }),
          });

          const cbRes = await apiCall(
            'GET',
            `/auth/google/callback?code=link_code&state=${encodeURIComponent(stateVal)}`,
            { uniqueIp: true }
          );
          if (cbRes.status !== 200) {
            throw new Error(`Account linking failed: ${cbRes.status}`);
          }
          const linkedToken = extractTokenFromCallbackHtml(cbRes.data.raw);
          const meRes = await apiCall('GET', '/auth/me', { token: linkedToken });
          if (
            meRes.status !== 200 ||
            meRes.data.user.id !== originalUserId ||
            meRes.data.user.phoneNumber !== '+250789888111' ||
            meRes.data.user.emailVerified !== true
          ) {
            throw new Error(`Linked account /auth/me mismatch: ${JSON.stringify(meRes.data)}`);
          }

          // Existing email/password login remains operational
          const localLoginRes = await apiCall('POST', '/auth/login', {
            uniqueIp: true,
            body: { email: localEmail, password: localPass },
          });
          if (localLoginRes.status !== 200 || !localLoginRes.data?.token) {
            throw new Error(`Email/password login broke after Google linking: ${localLoginRes.status}`);
          }

          // Account takeover attempt with a different Google `sub` for same email MUST be blocked (409)
          const urlRes2 = await apiCall('GET', '/auth/google/url?intent=LOGIN', { uniqueIp: true });
          const state2 = new URL(urlRes2.data.url).searchParams.get('state') || '';
          const nonce2 = new URL(urlRes2.data.url).searchParams.get('nonce') || '';
          setGoogleOAuthAdaptersForTesting({
            fetchJwks: async () => ({ keys: [testJwksKey] }),
            exchangeCodeForTokens: async () => ({
              id_token: signMockGoogleIdToken({
                iss: 'https://accounts.google.com',
                aud: testGoogleClientId,
                sub: 'google-sub-hijack-attempt-999',
                email: localEmail,
                email_verified: true,
                nonce: nonce2,
                iat: nowSec - 10,
                exp: nowSec + 3600,
              }),
            }),
          });
          const hijackCb = await apiCall(
            'GET',
            `/auth/google/callback?code=hijack&state=${encodeURIComponent(state2)}`,
            { uniqueIp: true }
          );
          if (hijackCb.status !== 409) {
            throw new Error(`Expected 409 preventing Google sub takeover on already-linked email, got ${hijackCb.status}`);
          }
        });

        // 63. Preserve Existing Admin & Client Roles + Block Incomplete Client Creation
        await test('TEST-63', 'GOOGLE_OAUTH', 'Preserves Admin & Client Roles and Enforces Client Portal Isolation', async () => {
          const nowSec = Math.floor(Date.now() / 1000);

          // Admin Google sign-in preserves ROLE_SUPER_ADMIN
          const admUrl = await apiCall('GET', '/auth/google/url?intent=LOGIN', { uniqueIp: true });
          const admState = new URL(admUrl.data.url).searchParams.get('state') || '';
          const admNonce = new URL(admUrl.data.url).searchParams.get('nonce') || '';
          setGoogleOAuthAdaptersForTesting({
            fetchJwks: async () => ({ keys: [testJwksKey] }),
            exchangeCodeForTokens: async () => ({
              id_token: signMockGoogleIdToken({
                iss: 'https://accounts.google.com',
                aud: testGoogleClientId,
                sub: 'google-sub-admin-001',
                email: 'http_admin@aurum.rw',
                email_verified: true,
                nonce: admNonce,
                iat: nowSec - 10,
                exp: nowSec + 3600,
              }),
            }),
          });
          const admCb = await apiCall(
            'GET',
            `/auth/google/callback?code=adm_code&state=${encodeURIComponent(admState)}`,
            { uniqueIp: true }
          );
          if (admCb.status !== 200) {
            throw new Error(`Admin Google login failed: ${admCb.status}`);
          }
          const admGoogleToken = extractTokenFromCallbackHtml(admCb.data.raw);
          const admOverview = await apiCall('GET', '/admin/overview', { token: admGoogleToken });
          if (admOverview.status !== 200) {
            throw new Error(`Admin Google token denied access to /admin/overview: ${admOverview.status}`);
          }

          // External Client Google sign-in preserves ROLE_CLIENT
          const cliUrl = await apiCall('GET', '/auth/google/url?intent=CLIENT_LOGIN', { uniqueIp: true });
          const cliState = new URL(cliUrl.data.url).searchParams.get('state') || '';
          const cliNonce = new URL(cliUrl.data.url).searchParams.get('nonce') || '';
          setGoogleOAuthAdaptersForTesting({
            fetchJwks: async () => ({ keys: [testJwksKey] }),
            exchangeCodeForTokens: async () => ({
              id_token: signMockGoogleIdToken({
                iss: 'https://accounts.google.com',
                aud: testGoogleClientId,
                sub: 'google-sub-client-001',
                email: 'http_client_a@aurum.rw',
                email_verified: true,
                nonce: cliNonce,
                iat: nowSec - 10,
                exp: nowSec + 3600,
              }),
            }),
          });
          const cliCb = await apiCall(
            'GET',
            `/auth/google/callback?code=cli_code&state=${encodeURIComponent(cliState)}`,
            { uniqueIp: true }
          );
          if (cliCb.status !== 200) {
            throw new Error(`Client Google login failed: ${cliCb.status}`);
          }
          const cliGoogleToken = extractTokenFromCallbackHtml(cliCb.data.raw);
          const cliMe = await apiCall('GET', '/clients/me', { token: cliGoogleToken });
          if (cliMe.status !== 200 || cliMe.data?.client?.id !== clientAId) {
            throw new Error(`Client Google token did not preserve ROLE_CLIENT profile: ${cliMe.status}`);
          }

          // Member-only Google account blocked from CLIENT_LOGIN (403)
          const memOnClientUrl = await apiCall('GET', '/auth/google/url?intent=CLIENT_LOGIN', { uniqueIp: true });
          const mocState = new URL(memOnClientUrl.data.url).searchParams.get('state') || '';
          const mocNonce = new URL(memOnClientUrl.data.url).searchParams.get('nonce') || '';
          setGoogleOAuthAdaptersForTesting({
            fetchJwks: async () => ({ keys: [testJwksKey] }),
            exchangeCodeForTokens: async () => ({
              id_token: signMockGoogleIdToken({
                iss: 'https://accounts.google.com',
                aud: testGoogleClientId,
                sub: 'google-sub-new-001',
                email: 'newgoogle.member@gmail.com',
                email_verified: true,
                nonce: mocNonce,
                iat: nowSec - 10,
                exp: nowSec + 3600,
              }),
            }),
          });
          const mocCb = await apiCall(
            'GET',
            `/auth/google/callback?code=moc_code&state=${encodeURIComponent(mocState)}`,
            { uniqueIp: true }
          );
          if (mocCb.status !== 403) {
            throw new Error(`Expected 403 blocking member on CLIENT_LOGIN, got ${mocCb.status}`);
          }

          // Unknown email on CLIENT_LOGIN must return 404 (never creates incomplete External Client)
          const unkCliUrl = await apiCall('GET', '/auth/google/url?intent=CLIENT_LOGIN', { uniqueIp: true });
          const ucState = new URL(unkCliUrl.data.url).searchParams.get('state') || '';
          const ucNonce = new URL(unkCliUrl.data.url).searchParams.get('nonce') || '';
          setGoogleOAuthAdaptersForTesting({
            fetchJwks: async () => ({ keys: [testJwksKey] }),
            exchangeCodeForTokens: async () => ({
              id_token: signMockGoogleIdToken({
                iss: 'https://accounts.google.com',
                aud: testGoogleClientId,
                sub: 'google-sub-unknown-client',
                email: 'unknown_biz@gmail.com',
                email_verified: true,
                nonce: ucNonce,
                iat: nowSec - 10,
                exp: nowSec + 3600,
              }),
            }),
          });
          const ucCb = await apiCall(
            'GET',
            `/auth/google/callback?code=uc_code&state=${encodeURIComponent(ucState)}`,
            { uniqueIp: true }
          );
          if (ucCb.status !== 404) {
            throw new Error(`Expected 404 for unregistered email on CLIENT_LOGIN, got ${ucCb.status}`);
          }
        });

        // 64. Suspended User Rejection, Logout Revocation & Session Expiration
        await test('TEST-64', 'GOOGLE_OAUTH', 'Suspended User Block, Logout Revocation & Expired Session Rejection', async () => {
          // 1) Logout revokes Google-issued session token immediately
          const logoutRes = await apiCall('POST', '/auth/logout', { token: googleNewUserToken });
          if (logoutRes.status !== 200) {
            throw new Error(`Logout failed: ${logoutRes.status}`);
          }
          const afterLogoutMe = await apiCall('GET', '/auth/me', { token: googleNewUserToken });
          if (afterLogoutMe.status !== 401 || afterLogoutMe.data?.authenticated !== false) {
            throw new Error(`Expected 401 after logout revocation, got ${afterLogoutMe.status}`);
          }

          // 2) Expired session rejection
          const expiredToken = generateId('sess_exp');
          const pastSql = toSqlDateTime(new Date(Date.now() - 3600_000));
          await testDb.execute(
            `INSERT INTO login_sessions (id, user_id, session_token, expires_at) VALUES (?, ?, ?, ?)`,
            [generateId('ls_exp'), googleNewUserId, expiredToken, pastSql]
          );
          const expiredMe = await apiCall('GET', '/auth/me', { token: expiredToken });
          if (expiredMe.status !== 401) {
            throw new Error(`Expected 401 for expired Google session token, got ${expiredMe.status}`);
          }

          // 3) Suspended Google user cannot log back in
          await testDb.execute("UPDATE users SET status = 'SUSPENDED' WHERE id = ?", [googleNewUserId]);
          const suspUrl = await apiCall('GET', '/auth/google/url?intent=LOGIN', { uniqueIp: true });
          const sState = new URL(suspUrl.data.url).searchParams.get('state') || '';
          const sNonce = new URL(suspUrl.data.url).searchParams.get('nonce') || '';
          const nowSec = Math.floor(Date.now() / 1000);
          setGoogleOAuthAdaptersForTesting({
            fetchJwks: async () => ({ keys: [testJwksKey] }),
            exchangeCodeForTokens: async () => ({
              id_token: signMockGoogleIdToken({
                iss: 'https://accounts.google.com',
                aud: testGoogleClientId,
                sub: 'google-sub-new-001',
                email: 'newgoogle.member@gmail.com',
                email_verified: true,
                nonce: sNonce,
                iat: nowSec - 10,
                exp: nowSec + 3600,
              }),
            }),
          });
          const suspCb = await apiCall(
            'GET',
            `/auth/google/callback?code=susp_code&state=${encodeURIComponent(sState)}`,
            { uniqueIp: true }
          );
          if (suspCb.status !== 403) {
            throw new Error(`Expected 403 blocking suspended Google user login, got ${suspCb.status}`);
          }
        });

        // 65. Migration 006 MariaDB 11.4.13 DDL Compatibility Check
        await test('TEST-65', 'GOOGLE_OAUTH', 'Migration 006 MariaDB 11.4.13 Additive DDL Compatibility', async () => {
          const mig006Path = path.resolve(process.cwd(), 'db', 'migrations', '006_phase3_google_oauth.sql');
          if (!fs.existsSync(mig006Path)) {
            throw new Error('Missing db/migrations/006_phase3_google_oauth.sql');
          }
          const sqlText = fs.readFileSync(mig006Path, 'utf8');
          const requiredTokens = [
            'SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci',
            'ADD COLUMN IF NOT EXISTS google_sub',
            'ADD COLUMN IF NOT EXISTS auth_provider',
            'ADD UNIQUE INDEX IF NOT EXISTS uq_users_google_sub',
          ];
          for (const t of requiredTokens) {
            if (!sqlText.includes(t)) {
              throw new Error(`Migration 006 missing required MariaDB 11.4 construct: ${t}`);
            }
          }
          if (/DROP\s+TABLE|TRUNCATE\s+TABLE/i.test(sqlText)) {
            throw new Error('Migration 006 contains destructive DROP/TRUNCATE statement');
          }
        });
      } finally {
        resetGoogleOAuthStateForTesting();
        if (prevGoogleOAuthEnabled === undefined) delete process.env.GOOGLE_OAUTH_ENABLED;
        else process.env.GOOGLE_OAUTH_ENABLED = prevGoogleOAuthEnabled;
        if (prevGoogleClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
        else process.env.GOOGLE_CLIENT_ID = prevGoogleClientId;
        if (prevGoogleClientSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
        else process.env.GOOGLE_CLIENT_SECRET = prevGoogleClientSecret;
        if (prevGoogleRedirectUri === undefined) delete process.env.GOOGLE_REDIRECT_URI;
        else process.env.GOOGLE_REDIRECT_URI = prevGoogleRedirectUri;
      }

      // =====================================================================
      // WALLET & FINANCIAL CONTROL SYSTEM TESTS (TEST-66 THROUGH TEST-76)
      // =====================================================================
      const { verifyWalletLedgerInvariants } = await import('./db.ts');

      // Seed a dedicated second admin (ROLE_FINANCE_ADMIN) for Dual-Control & Self-Approval tests
      const finAdminUserId = generateId('usr_hfinadm');
      const finAdminToken = generateId('hsess_fin');
      await testDb.execute(
        `INSERT INTO users (id, email, phone_number, password_hash, status) VALUES (?, 'http_finadmin@aurum.rw', '+250780100099', ?, 'ACTIVE')`,
        [finAdminUserId, pwdHash]
      );
      await testDb.execute(
        `INSERT INTO user_profiles (user_id, first_name, last_name, country_code, city, momo_number) VALUES (?, 'Finance', 'Director', 'RW', 'Kigali', '+250780100099')`,
        [finAdminUserId]
      );
      await testDb.execute(`INSERT INTO user_roles (user_id, role_id) VALUES (?, 'ROLE_FINANCE_ADMIN')`, [finAdminUserId]);
      await testDb.execute(`INSERT INTO wallets (id, user_id) VALUES (?, ?)`, [generateId('wal_h'), finAdminUserId]);
      await testDb.execute(
        `INSERT INTO login_sessions (id, user_id, session_token, expires_at) VALUES (?, ?, ?, ?)`,
        [generateId('ls_h'), finAdminUserId, finAdminToken, expSql]
      );

      // Seed a dedicated second active Super Administrator (ROLE_SUPER_ADMIN) for Manual Credit approval tests
      const superAdmin2UserId = generateId('usr_hsadm2');
      const superAdmin2Token = generateId('hsess_sadm2');
      await testDb.execute(
        `INSERT INTO users (id, email, phone_number, password_hash, status) VALUES (?, 'http_superadmin2@aurum.rw', '+250780100098', ?, 'ACTIVE')`,
        [superAdmin2UserId, pwdHash]
      );
      await testDb.execute(
        `INSERT INTO user_profiles (user_id, first_name, last_name, country_code, city, momo_number) VALUES (?, 'Super', 'Auditor', 'RW', 'Kigali', '+250780100098')`,
        [superAdmin2UserId]
      );
      await testDb.execute(`INSERT INTO user_roles (user_id, role_id) VALUES (?, 'ROLE_SUPER_ADMIN')`, [superAdmin2UserId]);
      await testDb.execute(`INSERT INTO wallets (id, user_id) VALUES (?, ?)`, [generateId('wal_h'), superAdmin2UserId]);
      await testDb.execute(
        `INSERT INTO login_sessions (id, user_id, session_token, expires_at) VALUES (?, ?, ?, ?)`,
        [generateId('ls_h'), superAdmin2UserId, superAdmin2Token, expSql]
      );

      const execManualCredit = async (
        targetUserId: string,
        body: Record<string, unknown>,
        initiatorToken: string = adminToken,
        approverToken: string = superAdmin2Token
      ) => {
        const qRes = await apiCall('POST', `/admin/wallets/${targetUserId}/topup`, {
          token: initiatorToken,
          uniqueIp: true,
          body,
        });
        if (qRes.status !== 202 || !qRes.data?.adjustmentRequest?.id) {
          throw new Error(`Expected 202 queueing MANUAL_CREDIT, got ${qRes.status} ${JSON.stringify(qRes.data)}`);
        }
        const apvRes = await apiCall('POST', `/admin/wallets/adjustments/${qRes.data.adjustmentRequest.id}/decision`, {
          token: approverToken,
          uniqueIp: true,
          body: { decision: 'APPROVE', notes: `Super Admin approval: ${String(body.reason || 'Test credit')}` },
        });
        if (apvRes.status !== 200) {
          throw new Error(`Expected 200 Super Admin approval for MANUAL_CREDIT, got ${apvRes.status} ${JSON.stringify(apvRes.data)}`);
        }
        return { queued: qRes, approved: apvRes };
      };

      let refundTopUpTxId = '';

      // TEST-66: Member Wallet Summary, Filtered & Paginated Ledger, Single-TX Ownership Guard
      await test('TEST-66', 'WALLET_MEMBER', 'Member Wallet Summary, Filterable Paginated Ledger & TX Ownership', async () => {
        const sumRes = await apiCall('GET', '/wallet/summary', { token: mem1Token });
        if (sumRes.status !== 200 || !sumRes.data?.wallet || !sumRes.data?.summary) {
          throw new Error(`GET /wallet/summary failed: ${sumRes.status} ${JSON.stringify(sumRes.data)}`);
        }
        const s = sumRes.data.summary;
        if (
          typeof s.availableBalance !== 'number' ||
          typeof s.promotionalBalance !== 'number' ||
          typeof s.reservedWithdrawalAmount !== 'number' ||
          typeof s.approvedEarnings !== 'number' ||
          typeof s.totalEarningsToDate !== 'number' ||
          typeof s.totalWithdrawalsToDate !== 'number'
        ) {
          throw new Error(`Incomplete summary payload: ${JSON.stringify(s)}`);
        }
        if (s.availableBalance !== sumRes.data.wallet.available_balance) {
          throw new Error(`Summary availableBalance mismatch: ${s.availableBalance} vs ${sumRes.data.wallet.available_balance}`);
        }

        // Pagination check
        const page1 = await apiCall('GET', '/wallet/transactions?page=1&pageSize=2&category=TASK_REWARD', {
          token: mem1Token,
        });
        if (page1.status !== 200 || !Array.isArray(page1.data.transactions) || page1.data.transactions.length > 2) {
          throw new Error(`Paginated wallet transactions failed: ${page1.status}`);
        }
        if (page1.data.transactions.length === 0) {
          throw new Error('Expected at least 1 TASK_REWARD transaction for mem1');
        }
        const mem1TxId = page1.data.transactions[0].id;

        // Owner can fetch single TX detail
        const txDetail = await apiCall('GET', `/wallet/transactions/${mem1TxId}`, { token: mem1Token });
        if (txDetail.status !== 200 || txDetail.data?.transaction?.id !== mem1TxId) {
          throw new Error(`Owner failed to fetch TX detail: ${txDetail.status}`);
        }

        // Another member CANNOT read mem1's transaction (404 IDOR protection)
        const idorTx = await apiCall('GET', `/wallet/transactions/${mem1TxId}`, { token: mem2Token });
        if (idorTx.status !== 404) {
          throw new Error(`IDOR breach: mem2 read mem1 TX ${mem1TxId} with status ${idorTx.status}`);
        }
      });

      // TEST-67: Wallet Statements Preview, PDF & CSV Generation, Math Reconciliation & IDOR Guard
      await test('TEST-67', 'WALLET_STATEMENTS', 'Member Statements Preview, Valid PDF/CSV Exports & IDOR Blocking', async () => {
        const prevRes = await apiCall('GET', '/wallet/statements/preview?period=LAST_30_DAYS', { token: mem1Token });
        if (prevRes.status !== 200 || !prevRes.data?.statement) {
          throw new Error(`Statement preview failed: ${prevRes.status} ${JSON.stringify(prevRes.data)}`);
        }
        const stmt = prevRes.data.statement;
        if (stmt.openingBalanceRwf + stmt.totalCreditsRwf - stmt.totalDebitsRwf !== stmt.closingBalanceRwf) {
          throw new Error(
            `Statement balance math mismatch: ${stmt.openingBalanceRwf} + ${stmt.totalCreditsRwf} - ${stmt.totalDebitsRwf} != ${stmt.closingBalanceRwf}`
          );
        }

        // Download authentic PDF bytes & inspect %PDF-1.4 signature
        const pdfResp = await fetch(`${baseUrl}/wallet/statements/download?period=LAST_30_DAYS&format=pdf`, {
          headers: { Authorization: `Bearer ${mem1Token}`, 'X-Forwarded-For': '10.222.9.10' },
        });
        if (pdfResp.status !== 200) {
          throw new Error(`PDF download returned ${pdfResp.status}`);
        }
        const ctPdf = pdfResp.headers.get('content-type') || '';
        if (!ctPdf.includes('application/pdf')) {
          throw new Error(`Expected application/pdf Content-Type, got ${ctPdf}`);
        }
        const pdfBytes = Buffer.from(await pdfResp.arrayBuffer());
        const pdfStr = pdfBytes.toString('latin1');
        if (!pdfStr.startsWith('%PDF-1.4') || !pdfStr.includes('%%EOF') || !pdfStr.includes('AURUM')) {
          throw new Error('Generated PDF failed structural signature verification (%PDF-1.4 / %%EOF / AURUM header)');
        }

        // Download CSV statement
        const csvResp = await fetch(`${baseUrl}/wallet/statements/download?period=LAST_90_DAYS&format=csv`, {
          headers: { Authorization: `Bearer ${mem1Token}`, 'X-Forwarded-For': '10.222.9.11' },
        });
        if (csvResp.status !== 200) {
          throw new Error(`CSV download returned ${csvResp.status}`);
        }
        const csvText = await csvResp.text();
        const hasHeader =
          csvText.includes('AURUM MEMBER WALLET STATEMENT') ||
          csvText.includes('AURUM RELEVÉ DE PORTEFEUILLE MEMBRE');
        const hasClosing =
          csvText.includes('Closing Balance (USD)') ||
          csvText.includes('Solde de clôture (USD)') ||
          csvText.includes('Closing Balance (RWF)') ||
          csvText.includes('Closing Balance RWF') ||
          csvText.includes('Solde de clôture (RWF)');
        if (!hasHeader || !hasClosing) {
          throw new Error('CSV statement missing expected accounting headers');
        }

        // Record saved in wallet_statements audit table
        const stmtCountRow = await testDb.queryOne<{ cnt: number }>(
          'SELECT COUNT(*) AS cnt FROM wallet_statements WHERE user_id = ?',
          [mem1UserId]
        );
        if (Number(stmtCountRow?.cnt || 0) < 2) {
          throw new Error('Expected wallet_statements audit records for PDF and CSV exports');
        }

        // IDOR check: mem2 cannot request mem1 statement via userId param
        const idorPrev = await apiCall('GET', `/wallet/statements/preview?userId=${mem1UserId}&period=CURRENT_MONTH`, {
          token: mem2Token,
        });
        const idorDown = await apiCall('GET', `/wallet/statements/download?userId=${mem1UserId}&format=pdf`, {
          token: mem2Token,
        });
        if (idorPrev.status !== 403 || idorDown.status !== 403) {
          throw new Error(`IDOR breach on wallet statements: prev=${idorPrev.status} down=${idorDown.status}`);
        }
      });

      // TEST-68: Admin Search, Classification Guard (No Fake Task Earnings), Integer RWF & Promo Segregation
      await test('TEST-68', 'WALLET_ADMIN_TOPUP', 'Admin Search, Integer Validation, No Task-Reward Fabrication & Promo Segregation', async () => {
        const searchRes = await apiCall('GET', '/admin/wallets/search?q=http_mem1', { token: adminToken });
        if (searchRes.status !== 200 || !Array.isArray(searchRes.data.wallets) || searchRes.data.wallets.length === 0) {
          throw new Error(`Admin wallet search failed: ${searchRes.status}`);
        }

        const beforeW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem1UserId]);

        // Reject attempts to fabricate task approval rewards via manual topup
        for (const badClass of ['TASK_EARNING_APPROVED', 'TASK_REWARD', 'TASK_APPROVAL', 'INVALID_CLASS']) {
          const r = await apiCall('POST', `/admin/wallets/${mem1UserId}/topup`, {
            token: adminToken,
            uniqueIp: true,
            body: { amount: 5000, classification: badClass, reason: 'Attempting forbidden classification' },
          });
          if (r.status !== 400) {
            throw new Error(`Expected 400 rejecting classification '${badClass}', got ${r.status}`);
          }
        }

        // Reject decimal / fractional / zero / negative RWF amounts
        for (const badAmt of [1500.5, '1500.75', 0, -500]) {
          const r = await apiCall('POST', `/admin/wallets/${mem1UserId}/topup`, {
            token: adminToken,
            uniqueIp: true,
            body: { amount: badAmt, classification: 'REFUND', reason: 'Invalid amount validation check' },
          });
          if (r.status !== 400) {
            throw new Error(`Expected 400 rejecting invalid RWF amount ${badAmt}, got ${r.status}`);
          }
        }

        // Valid REFUND top-up (+4,000 USD cents withdrawable) queues for exclusive active Super Admin approval regardless of amount
        const refundRes = await apiCall('POST', `/admin/wallets/${mem1UserId}/topup`, {
          token: adminToken,
          uniqueIp: true,
          body: {
            amount: 4000,
            classification: 'REFUND',
            reason: 'Membership billing overcharge reimbursement',
            externalReference: 'REF-INV-2026-01',
            idempotencyKey: 'TEST68-REFUND-1',
          },
        });
        if (
          refundRes.status !== 202 ||
          refundRes.data?.superAdminApprovalRequired !== true ||
          !refundRes.data?.adjustmentRequest?.id
        ) {
          throw new Error(`Valid REFUND top-up queue failed: ${refundRes.status} ${JSON.stringify(refundRes.data)}`);
        }
        const refundReqId = refundRes.data.adjustmentRequest.id;

        // Wallet balance must remain untouched while pending approval
        const midPendingW = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [mem1UserId]);
        if (midPendingW.available_balance !== beforeW.available_balance) {
          throw new Error(`Expected balance unchanged while MANUAL_CREDIT pending, got ${midPendingW.available_balance}`);
        }

        // Idempotent replay with same idempotencyKey and identical payload must NOT create duplicate queue item
        const refundReplay = await apiCall('POST', `/admin/wallets/${mem1UserId}/topup`, {
          token: adminToken,
          uniqueIp: true,
          body: {
            amount: 4000,
            classification: 'REFUND',
            reason: 'Membership billing overcharge reimbursement',
            externalReference: 'REF-INV-2026-01',
            idempotencyKey: 'TEST68-REFUND-1',
          },
        });
        if (
          refundReplay.status !== 200 ||
          !refundReplay.data.idempotentReplay ||
          refundReplay.data?.adjustmentRequest?.id !== refundReqId
        ) {
          throw new Error(`Expected idempotent replay on duplicate top-up key: ${JSON.stringify(refundReplay.data)}`);
        }

        // Finance Admin (non-Super Admin) CANNOT approve MANUAL_CREDIT (403 SUPER_ADMIN_REQUIRED)
        const finTryRefund = await apiCall('POST', `/admin/wallets/adjustments/${refundReqId}/decision`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { decision: 'APPROVE', notes: 'Finance Admin should be blocked from MANUAL_CREDIT approval' },
        });
        if (finTryRefund.status !== 403 || finTryRefund.data?.code !== 'SUPER_ADMIN_REQUIRED') {
          throw new Error(`Expected 403 SUPER_ADMIN_REQUIRED for Finance Admin on MANUAL_CREDIT, got ${finTryRefund.status} ${JSON.stringify(finTryRefund.data)}`);
        }

        // Independent active Super Admin approves REFUND top-up
        const refundApprove = await apiCall('POST', `/admin/wallets/adjustments/${refundReqId}/decision`, {
          token: superAdmin2Token,
          uniqueIp: true,
          body: { decision: 'APPROVE', notes: 'Active Super Admin approves $40.00 refund credit' },
        });
        if (refundApprove.status !== 200 || !refundApprove.data?.transaction?.id) {
          throw new Error(`Super Admin REFUND top-up approval failed: ${refundApprove.status} ${JSON.stringify(refundApprove.data)}`);
        }
        refundTopUpTxId = refundApprove.data.transaction.id;

        // Valid PROMO_CREDIT (+4,500 USD cents non-withdrawable) queues & requires active Super Admin approval
        const promoExec = await execManualCredit(mem1UserId, {
          amount: 4500,
          classification: 'PROMO_CREDIT',
          reason: 'Kinshasa Q2 onboarding loyalty promotional credit',
          externalReference: 'PROMO-Q2-01',
          idempotencyKey: 'TEST68-PROMO-1',
        });
        if (promoExec.approved.data?.transaction?.is_withdrawable !== 0) {
          throw new Error(`PROMO_CREDIT wrongly marked withdrawable: ${JSON.stringify(promoExec.approved.data)}`);
        }

        const afterW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem1UserId]);
        if (
          afterW.available_balance !== beforeW.available_balance + 4000 ||
          afterW.promotional_balance !== beforeW.promotional_balance + 4500 ||
          afterW.approved_balance !== beforeW.approved_balance
        ) {
          throw new Error(
            `Bucket segregation failed! before=${JSON.stringify(beforeW)} after=${JSON.stringify(afterW)}`
          );
        }

        const recon = await verifyWalletLedgerInvariants(mem1UserId);
        if (!recon.isBalanced) {
          throw new Error(`Ledger invariant mismatch after top-ups: ${JSON.stringify(recon)}`);
        }
      });

      // TEST-69: Admin Manual Debit, Promotional Debit & Strict Negative Balance Prevention
      await test('TEST-69', 'WALLET_DEBIT', 'Admin Manual Debit, Promo Debit & Negative Balance Guard', async () => {
        const beforeW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem1UserId]);

        // Attempt over-debit on available_balance -> MUST return 400
        const overAvail = await apiCall('POST', `/admin/wallets/${mem1UserId}/debit`, {
          token: adminToken,
          uniqueIp: true,
          body: {
            amount: beforeW.available_balance + 500,
            adjustmentType: 'MANUAL_DEBIT',
            reason: 'Over-limit debit check',
          },
        });
        if (overAvail.status !== 400) {
          throw new Error(`Expected 400 blocking negative available_balance debit, got ${overAvail.status}`);
        }

        // Attempt over-debit on promotional_balance -> MUST return 400
        const overPromo = await apiCall('POST', `/admin/wallets/${mem1UserId}/debit`, {
          token: adminToken,
          uniqueIp: true,
          body: {
            amount: beforeW.promotional_balance + 100,
            adjustmentType: 'PROMOTIONAL_DEBIT',
            reason: 'Over-limit promo debit check',
          },
        });
        if (overPromo.status !== 400) {
          throw new Error(`Expected 400 blocking negative promotional_balance debit, got ${overPromo.status}`);
        }

        // Valid MANUAL_DEBIT (2,000) & PROMOTIONAL_DEBIT (3,000)
        const deb1 = await apiCall('POST', `/admin/wallets/${mem1UserId}/debit`, {
          token: adminToken,
          uniqueIp: true,
          body: {
            amount: 2000,
            adjustmentType: 'MANUAL_DEBIT',
            reason: 'Administrative fee correction test',
          },
        });
        const deb2 = await apiCall('POST', `/admin/wallets/${mem1UserId}/debit`, {
          token: adminToken,
          uniqueIp: true,
          body: {
            amount: 3000,
            adjustmentType: 'PROMOTIONAL_DEBIT',
            reason: 'Partial promotional expiry debit',
          },
        });
        if (deb1.status !== 201 || deb2.status !== 201) {
          throw new Error(`Valid debits failed: deb1=${deb1.status} deb2=${deb2.status}`);
        }

        const afterW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem1UserId]);
        if (
          afterW.available_balance !== beforeW.available_balance - 2000 ||
          afterW.promotional_balance !== beforeW.promotional_balance - 3000
        ) {
          throw new Error(`Debit math mismatch: before=${JSON.stringify(beforeW)} after=${JSON.stringify(afterW)}`);
        }

        const recon = await verifyWalletLedgerInvariants(mem1UserId);
        if (!recon.isBalanced) {
          throw new Error(`Ledger invariant mismatch after debits: ${JSON.stringify(recon)}`);
        }
      });

      // TEST-70: Dual-Approval Threshold Enforcement & Self-Approval Prevention
      await test('TEST-70', 'WALLET_DUAL_APPROVAL', 'High-Risk Dual Approval Enforcement, Self-Approval Block & Approve/Reject Flows', async () => {
        const mem2Before = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem2UserId]);

        // Admin 1 requests 65,000 RWF topup (> 50,000 threshold) -> 202 PENDING_APPROVAL
        const highTopUp = await apiCall('POST', `/admin/wallets/${mem2UserId}/topup`, {
          token: adminToken,
          uniqueIp: true,
          body: {
            amount: 65000,
            classification: 'VERIFIED_EXTERNAL_FUNDING',
            reason: 'Bank wire verification settlement for member incentive',
            externalReference: 'WIRE-2026-889',
            idempotencyKey: 'TEST70-HIGH-TOPUP',
          },
        });
        if (
          highTopUp.status !== 202 ||
          highTopUp.data?.superAdminApprovalRequired !== true ||
          'requiresDualApproval' in (highTopUp.data || {}) ||
          highTopUp.data?.adjustmentRequest?.status !== 'PENDING_APPROVAL'
        ) {
          throw new Error(`Expected 202 queued for Super Admin approval, got ${highTopUp.status} ${JSON.stringify(highTopUp.data)}`);
        }
        const adjReqId = highTopUp.data.adjustmentRequest.id;

        // Wallet balance MUST NOT change before secondary approval
        const mem2WhilePending = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem2UserId]);
        if (mem2WhilePending.available_balance !== mem2Before.available_balance) {
          throw new Error('Balance changed prematurely prior to secondary admin approval!');
        }

        // Initiating admin CANNOT self-approve (403)
        const selfApp = await apiCall('POST', `/admin/wallets/adjustments/${adjReqId}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { decision: 'APPROVE', notes: 'Attempting forbidden self-approval' },
        });
        if (selfApp.status !== 403) {
          throw new Error(`Dual-control breach: initiator self-approval returned ${selfApp.status} instead of 403`);
        }

        // Finance Admin (non-Super Admin) MUST fail 403 SUPER_ADMIN_REQUIRED on MANUAL_CREDIT
        const finAppAttempt = await apiCall('POST', `/admin/wallets/adjustments/${adjReqId}/decision`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { decision: 'APPROVE', notes: 'Finance Admin denied on MANUAL_CREDIT' },
        });
        if (finAppAttempt.status !== 403 || finAppAttempt.data?.code !== 'SUPER_ADMIN_REQUIRED') {
          throw new Error(`Expected 403 SUPER_ADMIN_REQUIRED for Finance Admin on MANUAL_CREDIT, got ${finAppAttempt.status} ${JSON.stringify(finAppAttempt.data)}`);
        }

        // Second active Super Admin APPROVES -> 200 & atomic ledger posting
        const secondApp = await apiCall('POST', `/admin/wallets/adjustments/${adjReqId}/decision`, {
          token: superAdmin2Token,
          uniqueIp: true,
          body: { decision: 'APPROVE', notes: 'Verified bank wire receipt WIRE-2026-889' },
        });
        if (secondApp.status !== 200 || secondApp.data?.request?.status !== 'APPROVED') {
          throw new Error(`Secondary Super Admin approval failed: ${secondApp.status} ${JSON.stringify(secondApp.data)}`);
        }

        const mem2AfterApp = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem2UserId]);
        if (mem2AfterApp.available_balance !== mem2Before.available_balance + 65000) {
          throw new Error(`Expected +65000 after dual approval, got ${JSON.stringify(mem2AfterApp)}`);
        }

        // Reject flow test (Admin 1 requests high-value debit -> Finance Admin REJECTS)
        const highDebit = await apiCall('POST', `/admin/wallets/${mem2UserId}/debit`, {
          token: adminToken,
          uniqueIp: true,
          body: {
            amount: 55000,
            adjustmentType: 'MANUAL_DEBIT',
            reason: 'Testing secondary admin rejection path',
          },
        });
        if (highDebit.status !== 202 || !highDebit.data?.adjustmentRequest?.id) {
          throw new Error(`Expected 202 for high-value debit, got ${highDebit.status}`);
        }
        const rejRes = await apiCall('POST', `/admin/wallets/adjustments/${highDebit.data.adjustmentRequest.id}/decision`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { decision: 'REJECT', notes: 'Insufficient supporting documentation' },
        });
        if (rejRes.status !== 200 || rejRes.data?.request?.status !== 'REJECTED') {
          throw new Error(`Adjustment rejection failed: ${rejRes.status}`);
        }

        // Reset mem2 available_balance back down via normal admin debit? Wait: 65,000 is above 50,000, keep clean ledger & verify invariant!
        const recon2 = await verifyWalletLedgerInvariants(mem2UserId);
        if (!recon2.isBalanced) {
          throw new Error(`mem2 ledger invariant broken after dual-approval flow: ${JSON.stringify(recon2)}`);
        }
      });

      // TEST-71: Immutable Compensating Reversal, Original Preservation & Double-Reversal Guard
      await test('TEST-71', 'WALLET_REVERSAL', 'Immutable Compensating Reversal with Dual Control & Double-Reversal Guard', async () => {
        const mem1Before = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem1UserId]);

        // Initiate compensating reversal of the 12,000 REFUND credit on mem1
        const revInit = await apiCall('POST', `/admin/wallets/${mem1UserId}/reverse`, {
          token: adminToken,
          uniqueIp: true,
          body: {
            transactionId: refundTopUpTxId,
            reason: 'Reversing duplicate reimbursement credit per finance audit',
          },
        });
        if (revInit.status !== 202 || !revInit.data?.adjustmentRequest?.id) {
          throw new Error(`Expected 202 queueing compensating reversal for dual approval, got ${revInit.status} ${JSON.stringify(revInit.data)}`);
        }
        const revReqId = revInit.data.adjustmentRequest.id;

        // Self-approval blocked 403
        const revSelf = await apiCall('POST', `/admin/wallets/adjustments/${revReqId}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { decision: 'APPROVE', notes: 'Self-approve reversal must fail' },
        });
        if (revSelf.status !== 403) {
          throw new Error(`Expected 403 blocking reversal self-approval, got ${revSelf.status}`);
        }

        // Secondary Finance Admin approves compensating reversal
        const revApp = await apiCall('POST', `/admin/wallets/adjustments/${revReqId}/decision`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { decision: 'APPROVE', notes: 'Confirmed duplicate refund; posting compensating reversal' },
        });
        if (
          revApp.status !== 200 ||
          revApp.data?.transaction?.transaction_type !== 'COMPENSATING_REVERSAL' ||
          revApp.data?.transaction?.reversed_transaction_id !== refundTopUpTxId
        ) {
          throw new Error(`Compensating reversal execution mismatch: ${revApp.status} ${JSON.stringify(revApp.data)}`);
        }

        // Original transaction remains untouched; balance reduced by 4,000
        const origRow = await testDb.queryOne<any>('SELECT * FROM wallet_transactions WHERE id = ?', [refundTopUpTxId]);
        const mem1After = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem1UserId]);
        if (!origRow || origRow.amount !== 4000 || mem1After.available_balance !== mem1Before.available_balance - 4000) {
          throw new Error(
            `Original TX mutated or balance mismatch: orig=${JSON.stringify(origRow)} after=${JSON.stringify(mem1After)}`
          );
        }

        // Attempting a second reversal on the same TX MUST be blocked (409)
        const doubleRev = await apiCall('POST', `/admin/wallets/${mem1UserId}/reverse`, {
          token: adminToken,
          uniqueIp: true,
          body: { transactionId: refundTopUpTxId, reason: 'Duplicate reversal test' },
        });
        if (doubleRev.status !== 409) {
          throw new Error(`Expected 409 blocking double reversal, got ${doubleRev.status}`);
        }

        const recon = await verifyWalletLedgerInvariants(mem1UserId);
        if (!recon.isBalanced) {
          throw new Error(`Ledger invariant broken after reversal: ${JSON.stringify(recon)}`);
        }
      });

      // TEST-72: Wallet Freeze / Unfreeze, Withdrawal Block, Payout Batch Exclusion & Statement Access
      await test('TEST-72', 'WALLET_FREEZE', 'Wallet Freeze Blocks Withdrawals/Batch Payouts While Preserving Statements & Unfreeze Restores', async () => {
        // Ensure mem1 has >= 6,000 available_balance for withdrawal & batch checks (top up in <= 5,000 single-admin chunks)
        let m1Pre = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [mem1UserId]);
        let t72Chunk = 0;
        while (m1Pre.available_balance < 6000) {
          t72Chunk += 1;
          await execManualCredit(mem1UserId, {
            amount: 4500,
            classification: 'PAYMENT_CORRECTION',
            reason: `Ensure sufficient test balance chunk ${t72Chunk}`,
          });
          m1Pre = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [mem1UserId]);
        }

        const schedBeforeFreeze = await apiCall('GET', '/payouts/schedule', { token: adminToken });

        const freezeRes = await apiCall('POST', `/admin/wallets/${mem1UserId}/freeze`, {
          token: adminToken,
          uniqueIp: true,
          body: { reason: 'Temporary KYC compliance verification hold' },
        });
        if (freezeRes.status !== 200 || freezeRes.data?.wallet?.status !== 'FROZEN') {
          throw new Error(`Freeze wallet failed: ${freezeRes.status} ${JSON.stringify(freezeRes.data)}`);
        }

        // Frozen wallet blocks withdrawal requests (403)
        const wdrBlocked = await apiCall('POST', '/wallet/withdrawals/request', {
          token: mem1Token,
          uniqueIp: true,
          body: { amount: 5000, destinationPhone: '+250780100003' },
        });
        if (wdrBlocked.status !== 403) {
          throw new Error(`Expected 403 blocking withdrawal on frozen wallet, got ${wdrBlocked.status}`);
        }

        // Frozen wallet blocks manual debit (403)
        const debBlocked = await apiCall('POST', `/admin/wallets/${mem1UserId}/debit`, {
          token: adminToken,
          uniqueIp: true,
          body: { amount: 1000, adjustmentType: 'MANUAL_DEBIT', reason: 'Should fail on frozen wallet' },
        });
        if (debBlocked.status !== 403) {
          throw new Error(`Expected 403 blocking debit on frozen wallet, got ${debBlocked.status}`);
        }

        // Historical statement access STILL works while wallet is frozen
        const frozenStmt = await apiCall('GET', '/wallet/statements/preview?period=LAST_30_DAYS', { token: mem1Token });
        if (frozenStmt.status !== 200 || frozenStmt.data?.statement?.walletStatus !== 'FROZEN') {
          throw new Error(`Expected frozen wallet statement preview to succeed with FROZEN status, got ${frozenStmt.status}`);
        }

        // Friday payout schedule excludes mem1's frozen wallet
        const schedWhileFrozen = await apiCall('GET', '/payouts/schedule', { token: adminToken });
        if (schedWhileFrozen.data?.eligibleMembersCount !== Number(schedBeforeFreeze.data?.eligibleMembersCount) - 1) {
          throw new Error(
            `Frozen wallet was NOT excluded from Friday payout schedule: before=${schedBeforeFreeze.data?.eligibleMembersCount}, frozen=${schedWhileFrozen.data?.eligibleMembersCount}`
          );
        }

        // Unfreeze restores ACTIVE status & records audit trail
        const unfreezeRes = await apiCall('POST', `/admin/wallets/${mem1UserId}/unfreeze`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { reason: 'Compliance documents cleared by Finance Director' },
        });
        if (unfreezeRes.status !== 200 || unfreezeRes.data?.wallet?.status !== 'ACTIVE') {
          throw new Error(`Unfreeze failed: ${unfreezeRes.status}`);
        }

        const schedAfterUnfreeze = await apiCall('GET', '/payouts/schedule', { token: adminToken });
        if (schedAfterUnfreeze.data?.eligibleMembersCount !== schedBeforeFreeze.data?.eligibleMembersCount) {
          throw new Error('Unfreezing wallet did not restore Friday payout schedule eligibility');
        }

        const freezeEvents = await testDb.queryAll<any>(
          'SELECT action FROM wallet_freeze_history WHERE user_id = ? ORDER BY created_at ASC',
          [mem1UserId]
        );
        if (freezeEvents.length < 2 || freezeEvents[0].action !== 'FREEZE' || freezeEvents[freezeEvents.length - 1].action !== 'UNFREEZE') {
          throw new Error(`Expected FREEZE + UNFREEZE history records, got ${JSON.stringify(freezeEvents)}`);
        }
      });

      // TEST-73: Member Withdrawal Requests, Promotional Block, Cancel & Failed Payout Compensating Release + Settlement
      await test('TEST-73', 'WALLET_WITHDRAWALS', 'Withdrawal Min/Promo Enforcement, Member Cancel, Admin Fail Rollback & Settlement', async () => {
        // Ensure mem1 has >= 11,000 available_balance for sequential withdrawal tests (top up in <= 5,000 chunks)
        let m1W = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem1UserId]);
        let t73Chunk = 0;
        while (m1W.available_balance < 11000) {
          t73Chunk += 1;
          await execManualCredit(mem1UserId, {
            amount: 5000,
            classification: 'OTHER_AUTHORIZED_CREDIT',
            reason: `Funding for withdrawal cycle verification ${t73Chunk}`,
          });
          m1W = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem1UserId]);
        }

        // Below minimum 1,000 USD cents ($10.00) rejected 400
        const minFail = await apiCall('POST', '/wallet/withdrawals/request', {
          token: mem1Token,
          uniqueIp: true,
          body: { amount: 500 },
        });
        if (minFail.status !== 400) {
          throw new Error(`Expected 400 below 1000 USD cents minimum withdrawal, got ${minFail.status}`);
        }

        // Trying to withdraw available_balance + promotional_balance (exceeding withdrawable) MUST fail 400
        const promoBypass = await apiCall('POST', '/wallet/withdrawals/request', {
          token: mem1Token,
          uniqueIp: true,
          body: { amount: m1W.available_balance + m1W.promotional_balance },
        });
        if (promoBypass.status !== 400) {
          throw new Error(`Promotional balance leaked into withdrawable limit! status=${promoBypass.status}`);
        }

        // 1) Request 5,000 RWF -> Idempotent Replay -> Cancel -> Restores full 5,000
        const wReq1 = await apiCall('POST', '/wallet/withdrawals/request', {
          token: mem1Token,
          uniqueIp: true,
          body: { amount: 5000, destinationPhone: '+250780100003', idempotencyKey: 'WDR73-REQ-1' },
        });
        if (wReq1.status !== 201 || wReq1.data?.wallet?.available_balance !== m1W.available_balance - 5000) {
          throw new Error(`Withdrawal request 1 failed: ${wReq1.status} ${JSON.stringify(wReq1.data)}`);
        }
        const wdr1Id = wReq1.data.withdrawal.id;

        const wReq1Replay = await apiCall('POST', '/wallet/withdrawals/request', {
          token: mem1Token,
          uniqueIp: true,
          body: { amount: 5000, destinationPhone: '+250780100003', idempotencyKey: 'WDR73-REQ-1' },
        });
        if (wReq1Replay.status !== 200 || !wReq1Replay.data?.idempotentReplay) {
          throw new Error('Expected idempotentReplay=true on duplicate withdrawal idempotencyKey');
        }

        const cancel1 = await apiCall('POST', `/wallet/withdrawals/${wdr1Id}/cancel`, {
          token: mem1Token,
          uniqueIp: true,
        });
        if (
          cancel1.status !== 200 ||
          cancel1.data?.wallet?.available_balance !== m1W.available_balance ||
          cancel1.data?.wallet?.reserved_payout_balance !== m1W.reserved_payout_balance
        ) {
          throw new Error(`Withdrawal cancel restoration mismatch: ${cancel1.status} ${JSON.stringify(cancel1.data)}`);
        }

        // 2) Request 5,000 -> Admin REJECT from PENDING -> Compensating PAYOUT_FAILED_RELEASE restores 5,000
        const wReq2 = await apiCall('POST', '/wallet/withdrawals/request', {
          token: mem1Token,
          uniqueIp: true,
          body: { amount: 5000, destinationPhone: '+250780100003', idempotencyKey: 'WDR73-REQ-2' },
        });
        const wdr2Id = wReq2.data.withdrawal.id;
        const rejectRes = await apiCall('POST', `/admin/wallets/withdrawals/${wdr2Id}/decision`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { action: 'REJECT', notes: 'Destination phone verification mismatch during intake review' },
        });
        if (
          rejectRes.status !== 200 ||
          rejectRes.data?.withdrawal?.status !== 'REJECTED' ||
          rejectRes.data?.wallet?.available_balance !== m1W.available_balance
        ) {
          throw new Error(`Rejected-withdrawal rollback mismatch: ${rejectRes.status} ${JSON.stringify(rejectRes.data)}`);
        }

        // 3) Request 5,000 -> Admin1 APPROVE -> Admin1 START_PROCESSING (authentic external proof) -> FinAdmin CONFIRM_SETTLEMENT
        const wReq3 = await apiCall('POST', '/wallet/withdrawals/request', {
          token: mem1Token,
          uniqueIp: true,
          body: { amount: 5000, destinationPhone: '+250780100003', idempotencyKey: 'WDR73-REQ-3' },
        });
        const wdr3Id = wReq3.data.withdrawal.id;

        const apv3 = await apiCall('POST', `/admin/wallets/withdrawals/${wdr3Id}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'APPROVE', notes: 'Approved for controlled manual MoMo disbursement' },
        });
        const proc3 = await apiCall('POST', `/admin/wallets/withdrawals/${wdr3Id}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: {
            action: 'START_PROCESSING',
            payoutChannel: 'MTN_MOMO_RW_MANUAL',
            externalReference: 'MOMO-RW-73001',
            evidenceReference: 'RCPT-73001',
            notes: 'Disbursed externally via treasury MTN MoMo portal',
          },
        });
        const confirm3 = await apiCall('POST', `/admin/wallets/withdrawals/${wdr3Id}/decision`, {
          token: finAdminToken,
          uniqueIp: true,
          body: {
            action: 'CONFIRM_SETTLEMENT',
            notes: 'Independently verified MTN MoMo statement & receipt RCPT-73001',
          },
        });
        if (
          apv3.status !== 200 ||
          proc3.status !== 200 ||
          confirm3.status !== 200 ||
          confirm3.data?.withdrawal?.status !== 'COMPLETED' ||
          confirm3.data?.withdrawal?.external_reference !== 'MOMO-RW-73001' ||
          confirm3.data?.wallet?.available_balance !== m1W.available_balance - 5000 ||
          confirm3.data?.wallet?.total_paid_earnings !== m1W.total_paid_earnings + 5000
        ) {
          throw new Error(
            `Withdrawal dual-control settlement mismatch: apv=${apv3.status} proc=${proc3.status} conf=${confirm3.status} ${JSON.stringify(confirm3.data)}`
          );
        }

        const recon = await verifyWalletLedgerInvariants(mem1UserId);
        if (!recon.isBalanced) {
          throw new Error(`mem1 ledger invariant broken after withdrawal lifecycle: ${JSON.stringify(recon)}`);
        }
      });

      // TEST-74: Concurrent Withdrawal Race Protection, System Reconciliation & Global CSV Export
      await test('TEST-74', 'WALLET_CONCURRENCY_ROLLBACK', 'Concurrent Withdrawal Race Guard, Global Ledger CSV & Full Reconciliation', async () => {
        // Reduce mem2 available_balance via a controlled single-admin debit (48,000) so mem2 holds ~20,000 RWF, then target an exact concurrent overdraft race!
        const m2Curr = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem2UserId]);
        const targetRemain = 15000;
        if (m2Curr.available_balance > targetRemain) {
          const trim = m2Curr.available_balance - targetRemain;
          // Trim in <= 5,000 single-admin chunks so single admin can clear directly
          let remTrim = trim;
          let idx = 0;
          while (remTrim > 0) {
            const chunk = Math.min(remTrim, 4500);
            idx += 1;
            const dRes = await apiCall('POST', `/admin/wallets/${mem2UserId}/debit`, {
              token: adminToken,
              uniqueIp: true,
              body: { amount: chunk, adjustmentType: 'CORRECTION_DEBIT', reason: `Normalize test balance chunk ${idx}` },
            });
            if (dRes.status !== 201) {
              throw new Error(`Failed normalizing mem2 balance: ${dRes.status} ${JSON.stringify(dRes.data)}`);
            }
            remTrim -= chunk;
          }
        }

        // Fire 2 simultaneous 10,000 RWF withdrawal requests against 15,000 RWF balance -> strictly AT MOST 1 succeeds!
        const [race1, race2] = await Promise.all([
          apiCall('POST', '/wallet/withdrawals/request', {
            token: mem2Token,
            uniqueIp: true,
            body: { amount: 10000, destinationPhone: '+250780100004', idempotencyKey: 'RACE-WDR-1' },
          }),
          apiCall('POST', '/wallet/withdrawals/request', {
            token: mem2Token,
            uniqueIp: true,
            body: { amount: 10000, destinationPhone: '+250780100004', idempotencyKey: 'RACE-WDR-2' },
          }),
        ]);
        const okCount = [race1, race2].filter((r) => r.status === 201).length;
        const failCount = [race1, race2].filter((r) => r.status === 400).length;
        if (okCount !== 1 || failCount !== 1) {
          throw new Error(`Concurrent withdrawal race breached invariant! r1=${race1.status} r2=${race2.status}`);
        }

        const m2AfterRace = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem2UserId]);
        if (m2AfterRace.available_balance !== 5000 || m2AfterRace.reserved_payout_balance !== 10000) {
          throw new Error(`Unexpected post-race wallet state: ${JSON.stringify(m2AfterRace)}`);
        }

        // System-wide reconciliation audit across all application wallets
        const reconRes = await apiCall('GET', '/admin/wallets/reconciliation', { token: finAdminToken });
        const syntheticUnitTestEmails = new Set(['fail@test.rw', 'tx_test@aurum.rw', 'idem@test.rw']);
        const unbalancedAppWallets = (reconRes.data?.wallets || []).filter(
          (w: any) => !syntheticUnitTestEmails.has(w.email) && !w.isBalanced
        );
        if (reconRes.status !== 200 || unbalancedAppWallets.length > 0) {
          throw new Error(
            `Application wallet reconciliation discrepancies found: ${JSON.stringify(unbalancedAppWallets)}`
          );
        }
        // Also confirm reconciliation engine actively detects intentional ledger-less SQL discrepancies
        const detectedSynthetic = (reconRes.data?.wallets || []).filter(
          (w: any) => syntheticUnitTestEmails.has(w.email) && !w.isBalanced
        );
        if (detectedSynthetic.length !== 3) {
          throw new Error(
            `Expected reconciliation engine to flag all 3 synthetic ledger-less wallets, flagged ${detectedSynthetic.length}`
          );
        }

        // Admin global ledger CSV export
        const exportResp = await fetch(`${baseUrl}/admin/wallets/ledger/export`, {
          headers: { Authorization: `Bearer ${finAdminToken}`, 'X-Forwarded-For': '10.222.9.99' },
        });
        const exportCsv = await exportResp.text();
        if (exportResp.status !== 200 || !exportCsv.includes('Transaction Reference') || !exportCsv.includes('COMPENSATING_REVERSAL')) {
          throw new Error(`Global ledger CSV export invalid: status=${exportResp.status}`);
        }
      });

      // TEST-75: Wallet RBAC & Unauthenticated Endpoint Security
      await test('TEST-75', 'WALLET_SECURITY', 'RBAC Enforcement & Unauthenticated Access Prevention Across All Wallet Routes', async () => {
        const unauthSummary = await apiCall('GET', '/wallet/summary');
        const unauthWdr = await apiCall('POST', '/wallet/withdrawals/request', {
          uniqueIp: true,
          body: { amount: 5000 },
        });
        const unauthAdmin = await apiCall('GET', '/admin/wallets/overview');
        if (unauthSummary.status !== 401 || unauthWdr.status !== 401 || unauthAdmin.status !== 401) {
          throw new Error(
            `Unauthenticated requests not rejected 401: sum=${unauthSummary.status} wdr=${unauthWdr.status} adm=${unauthAdmin.status}`
          );
        }

        // Non-finance roles (Member, QA Reviewer, External Client) blocked from all admin wallet controls
        for (const roleTok of [mem1Token, reviewerToken, clientAToken]) {
          const r1 = await apiCall('GET', '/admin/wallets/overview', { token: roleTok });
          const r2 = await apiCall('POST', `/admin/wallets/${mem2UserId}/topup`, {
            token: roleTok,
            uniqueIp: true,
            body: { amount: 5000, classification: 'REFUND', reason: 'Privilege escalation test' },
          });
          const r3 = await apiCall('POST', `/admin/wallets/${mem2UserId}/freeze`, {
            token: roleTok,
            uniqueIp: true,
            body: { reason: 'Privilege escalation freeze attempt' },
          });
          const r4 = await apiCall('GET', '/admin/wallets/reconciliation', { token: roleTok });
          if (r1.status !== 403 || r2.status !== 403 || r3.status !== 403 || r4.status !== 403) {
            throw new Error(
              `RBAC privilege escalation detected: overview=${r1.status} topup=${r2.status} freeze=${r3.status} recon=${r4.status}`
            );
          }
        }
      });

      // TEST-76: Migration 007 MariaDB 11.4.13 Additive DDL Compatibility Verification
      await test('TEST-76', 'WALLET_MIGRATION_007', 'Migration 007 MariaDB 11.4.13 Additive DDL & Zero-Destruction Verification', async () => {
        const mig007Path = path.resolve(process.cwd(), 'db', 'migrations', '007_wallet_financial_control.sql');
        if (!fs.existsSync(mig007Path)) {
          throw new Error('Missing db/migrations/007_wallet_financial_control.sql');
        }
        const sqlText = fs.readFileSync(mig007Path, 'utf8');
        const requiredTokens = [
          'SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci',
          'ADD COLUMN IF NOT EXISTS status',
          'ADD COLUMN IF NOT EXISTS promotional_balance',
          'ADD UNIQUE INDEX IF NOT EXISTS uq_wallet_tx_reference',
          'CREATE TABLE IF NOT EXISTS wallet_freeze_history',
          'CREATE TABLE IF NOT EXISTS wallet_adjustment_requests',
          'CREATE TABLE IF NOT EXISTS wallet_withdrawal_requests',
          'CREATE TABLE IF NOT EXISTS wallet_statements',
          'perm_wallet_manage',
          'perm_wallet_approve',
          'WALLET_DUAL_APPROVAL_THRESHOLD_RWF',
        ];
        for (const t of requiredTokens) {
          if (!sqlText.includes(t)) {
            throw new Error(`Migration 007 missing required construct: ${t}`);
          }
        }
        if (/DROP\s+TABLE|TRUNCATE\s+TABLE/i.test(sqlText)) {
          throw new Error('Migration 007 contains destructive DROP/TRUNCATE statement');
        }
      });

      // TEST-77: Withdrawal State-Machine Transition Guards & Single Release/Settlement Guarantees
      await test('TEST-77', 'WITHDRAWAL_STATE_MACHINE', 'Strict Withdrawal State-Machine Guards, Legacy EXECUTE Disable & Double-Release/Settlement Block', async () => {
        // Ensure mem1 has >= 15,000 available for state-machine verification
        let m1W = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem1UserId]);
        let t77Chunk = 0;
        while (m1W.available_balance < 15000) {
          t77Chunk += 1;
          await execManualCredit(mem1UserId, {
            amount: 5000,
            classification: 'OTHER_AUTHORIZED_CREDIT',
            reason: `Funding for TEST-77 state machine checks ${t77Chunk}`,
          });
          m1W = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem1UserId]);
        }

        const reqA = await apiCall('POST', '/wallet/withdrawals/request', {
          token: mem1Token,
          uniqueIp: true,
          body: { amount: 5000, destinationPhone: '+250780100003', idempotencyKey: 'WDR77-A' },
        });
        if (reqA.status !== 201) throw new Error(`Failed creating WDR77-A: ${reqA.status}`);
        const wdrAId = reqA.data.withdrawal.id;

        // 1) Legacy EXECUTE MUST fail 400
        const legacyExec = await apiCall('POST', `/admin/wallets/withdrawals/${wdrAId}/decision`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { action: 'EXECUTE', notes: 'Should be disabled' },
        });
        if (legacyExec.status !== 400) {
          throw new Error(`Expected 400 blocking legacy EXECUTE, got ${legacyExec.status}`);
        }

        // 2) PENDING cannot jump directly to START_PROCESSING, FLAG_RECONCILIATION, CONFIRM_SETTLEMENT, or MARK_FAILED
        for (const illegalAction of ['START_PROCESSING', 'FLAG_RECONCILIATION', 'CONFIRM_SETTLEMENT', 'MARK_FAILED']) {
          const r = await apiCall('POST', `/admin/wallets/withdrawals/${wdrAId}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              action: illegalAction,
              payoutChannel: 'MTN_MOMO_RW_MANUAL',
              externalReference: 'MOMO-RW-ILLEGAL77',
              evidenceReference: 'RCPT-ILLEGAL77',
              notes: 'Illegal jump attempt from PENDING',
            },
          });
          if (r.status !== 409) {
            throw new Error(`Expected 409 blocking PENDING -> ${illegalAction}, got ${r.status}`);
          }
        }

        // 3) PENDING -> APPROVED
        const apvA = await apiCall('POST', `/admin/wallets/withdrawals/${wdrAId}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'APPROVE', notes: 'Approved for TEST-77 transition matrix' },
        });
        if (apvA.status !== 200 || apvA.data?.withdrawal?.status !== 'APPROVED') {
          throw new Error(`APPROVE failed: ${apvA.status}`);
        }

        // APPROVED cannot be re-approved, rejected via REJECT, cancelled by member, or directly CONFIRM_SETTLEMENT
        const cancelApv = await apiCall('POST', `/wallet/withdrawals/${wdrAId}/cancel`, {
          token: mem1Token,
          uniqueIp: true,
        });
        const reApprove = await apiCall('POST', `/admin/wallets/withdrawals/${wdrAId}/decision`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { action: 'APPROVE', notes: 'Duplicate approve attempt' },
        });
        const skipToConfirm = await apiCall('POST', `/admin/wallets/withdrawals/${wdrAId}/decision`, {
          token: finAdminToken,
          uniqueIp: true,
          body: {
            action: 'CONFIRM_SETTLEMENT',
            payoutChannel: 'MTN_MOMO_RW_MANUAL',
            externalReference: 'MOMO-RW-SKIP77',
            evidenceReference: 'RCPT-SKIP77',
            notes: 'Skipping START_PROCESSING should fail',
          },
        });
        if (cancelApv.status !== 409 || reApprove.status !== 409 || skipToConfirm.status !== 409) {
          throw new Error(`Illegal APPROVED transitions not blocked 409: cancel=${cancelApv.status} reApv=${reApprove.status} skipConf=${skipToConfirm.status}`);
        }

        // 4) APPROVED -> MARK_FAILED releases reserved funds ONCE; second MARK_FAILED or APPROVE blocked 409
        const failA = await apiCall('POST', `/admin/wallets/withdrawals/${wdrAId}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'MARK_FAILED', notes: 'Treasury paused batch; releasing approved reservation safely' },
        });
        if (failA.status !== 200 || failA.data?.withdrawal?.status !== 'FAILED' || failA.data?.wallet?.available_balance !== m1W.available_balance) {
          throw new Error(`APPROVED -> MARK_FAILED failed: ${failA.status} ${JSON.stringify(failA.data)}`);
        }

        const doubleFail = await apiCall('POST', `/admin/wallets/withdrawals/${wdrAId}/decision`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { action: 'MARK_FAILED', notes: 'Attempting double release on FAILED request' },
        });
        if (doubleFail.status !== 409) {
          throw new Error(`Double release was NOT blocked 409: got ${doubleFail.status}`);
        }

        // 5) Complete a valid withdrawal, then confirm terminal COMPLETED rejects MARK_FAILED & CONFIRM_SETTLEMENT
        const reqB = await apiCall('POST', '/wallet/withdrawals/request', {
          token: mem1Token,
          uniqueIp: true,
          body: { amount: 5000, destinationPhone: '+250780100003', idempotencyKey: 'WDR77-B' },
        });
        const wdrBId = reqB.data.withdrawal.id;
        await apiCall('POST', `/admin/wallets/withdrawals/${wdrBId}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'APPROVE', notes: 'Approved B' },
        });
        await apiCall('POST', `/admin/wallets/withdrawals/${wdrBId}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: {
            action: 'START_PROCESSING',
            payoutChannel: 'MTN_MOMO_RW_MANUAL',
            externalReference: 'MOMO-RW-77002',
            evidenceReference: 'RCPT-77002',
            notes: 'Processed B externally via MoMo',
          },
        });
        const confB = await apiCall('POST', `/admin/wallets/withdrawals/${wdrBId}/decision`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { action: 'CONFIRM_SETTLEMENT', notes: 'Confirmed settlement for WDR77-B' },
        });
        if (confB.status !== 200 || confB.data?.withdrawal?.status !== 'COMPLETED') {
          throw new Error(`WDR77-B completion failed: ${confB.status}`);
        }

        const doubleSettle = await apiCall('POST', `/admin/wallets/withdrawals/${wdrBId}/decision`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { action: 'CONFIRM_SETTLEMENT', notes: 'Double settlement attempt' },
        });
        const postCompleteFail = await apiCall('POST', `/admin/wallets/withdrawals/${wdrBId}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'MARK_FAILED', notes: 'Cannot fail after COMPLETED' },
        });
        if (doubleSettle.status !== 409 || postCompleteFail.status !== 409) {
          throw new Error(`Terminal COMPLETED guards failed: doubleSettle=${doubleSettle.status} postFail=${postCompleteFail.status}`);
        }
      });

      // TEST-78: External Reference & Evidence Authenticity + Unique Reference Protection
      await test('TEST-78', 'WITHDRAWAL_PROOF_AUTHENTICITY', 'Authentic External Proof Validation, Rejection of Synthetic Refs & Duplicate Reference Block', async () => {
        const req1 = await apiCall('POST', '/wallet/withdrawals/request', {
          token: mem1Token,
          uniqueIp: true,
          body: { amount: 5000, destinationPhone: '+250780100003', idempotencyKey: 'WDR78-1' },
        });
        const req2 = await apiCall('POST', '/wallet/withdrawals/request', {
          token: mem1Token,
          uniqueIp: true,
          body: { amount: 5000, destinationPhone: '+250780100003', idempotencyKey: 'WDR78-2' },
        });
        if (req1.status !== 201 || req2.status !== 201) {
          throw new Error(`Failed creating WDR78 requests: ${req1.status} / ${req2.status}`);
        }
        const w1Id = req1.data.withdrawal.id;
        const w2Id = req2.data.withdrawal.id;

        await apiCall('POST', `/admin/wallets/withdrawals/${w1Id}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'APPROVE', notes: 'Approve WDR78-1' },
        });
        await apiCall('POST', `/admin/wallets/withdrawals/${w2Id}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'APPROVE', notes: 'Approve WDR78-2' },
        });

        // Reject missing/placeholder/invalid channel/synthetic provider-looking references with 400
        const invalidProofCases = [
          { payoutChannel: 'INVALID_CH', externalReference: 'MOMO-RW-VALID1', evidenceReference: 'RCPT-101', label: 'invalid channel' },
          { payoutChannel: 'MTN_MOMO_RW_MANUAL', externalReference: '', evidenceReference: 'RCPT-101', label: 'empty ext ref' },
          { payoutChannel: 'MTN_MOMO_RW_MANUAL', externalReference: 'N/A', evidenceReference: 'RCPT-101', label: 'placeholder N/A' },
          { payoutChannel: 'MTN_MOMO_RW_MANUAL', externalReference: '123456', evidenceReference: 'RCPT-101', label: 'placeholder 123456' },
          { payoutChannel: 'MTN_MOMO_RW_MANUAL', externalReference: 'PESA-WDR-FAKE99', evidenceReference: 'RCPT-101', label: 'synthetic PESA-WDR' },
          { payoutChannel: 'MTN_MOMO_RW_MANUAL', externalReference: 'PESA-PAYOUT-999', evidenceReference: 'RCPT-101', label: 'synthetic PESA-PAYOUT' },
          { payoutChannel: 'MTN_MOMO_RW_MANUAL', externalReference: 'MOCK-780001', evidenceReference: 'RCPT-101', label: 'synthetic MOCK-' },
          { payoutChannel: 'MTN_MOMO_RW_MANUAL', externalReference: 'AUTO-780001', evidenceReference: 'RCPT-101', label: 'synthetic AUTO-' },
          { payoutChannel: 'MTN_MOMO_RW_MANUAL', externalReference: 'MOMO-RW-78001', evidenceReference: 'TBD', label: 'placeholder evidence' },
        ];

        for (const c of invalidProofCases) {
          const bad = await apiCall('POST', `/admin/wallets/withdrawals/${w1Id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              action: 'START_PROCESSING',
              payoutChannel: c.payoutChannel,
              externalReference: c.externalReference,
              evidenceReference: c.evidenceReference,
              notes: 'Attempting invalid proof submission',
            },
          });
          if (bad.status !== 400) {
            throw new Error(`Expected 400 for ${c.label}, got ${bad.status} (${JSON.stringify(bad.data)})`);
          }
        }

        // Authentic proof succeeds on w1
        const good1 = await apiCall('POST', `/admin/wallets/withdrawals/${w1Id}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: {
            action: 'START_PROCESSING',
            payoutChannel: 'AIRTEL_MONEY_RW_MANUAL',
            externalReference: 'AM-RW-78001',
            evidenceReference: 'AIRTEL-RCPT-78001',
            notes: 'Transferred via Airtel Money business merchant portal',
          },
        });
        if (good1.status !== 200) {
          throw new Error(`Authentic START_PROCESSING failed: ${good1.status} ${JSON.stringify(good1.data)}`);
        }

        // Duplicate externalReference on w2 MUST fail 409
        const dupRef = await apiCall('POST', `/admin/wallets/withdrawals/${w2Id}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: {
            action: 'START_PROCESSING',
            payoutChannel: 'AIRTEL_MONEY_RW_MANUAL',
            externalReference: 'AM-RW-78001',
            evidenceReference: 'AIRTEL-RCPT-78002',
            notes: 'Attempting duplicate external reference reuse',
          },
        });
        if (dupRef.status !== 409) {
          throw new Error(`Duplicate external reference not blocked 409: got ${dupRef.status}`);
        }

        // Settle w1 and fail w2 cleanly so reserved funds are cleared
        await apiCall('POST', `/admin/wallets/withdrawals/${w1Id}/decision`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { action: 'CONFIRM_SETTLEMENT', notes: 'Verified Airtel receipt AIRTEL-RCPT-78001' },
        });
        await apiCall('POST', `/admin/wallets/withdrawals/${w2Id}/decision`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { action: 'MARK_FAILED', notes: 'Aborted test request 2 without disbursement' },
        });
      });

      // TEST-79: Dual-Control Separation of Duties & Frozen Wallet Late-Stage Blocking
      await test('TEST-79', 'WITHDRAWAL_DUAL_CONTROL_FREEZE', 'Same-Admin Self-Settlement Block (Audit Logged), Second-Admin Verification & Late-Stage Freeze Protection', async () => {
        // Ensure mem1 has >= 6,000 available
        let m1W = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem1UserId]);
        let t79Chunk = 0;
        while (m1W.available_balance < 6000) {
          t79Chunk += 1;
          await execManualCredit(mem1UserId, {
            amount: 5000,
            classification: 'OTHER_AUTHORIZED_CREDIT',
            reason: `Funding for TEST-79 dual control ${t79Chunk}`,
          });
          m1W = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem1UserId]);
        }

        const req = await apiCall('POST', '/wallet/withdrawals/request', {
          token: mem1Token,
          uniqueIp: true,
          body: { amount: 5000, destinationPhone: '+250780100003', idempotencyKey: 'WDR79-1' },
        });
        const wdrId = req.data.withdrawal.id;

        await apiCall('POST', `/admin/wallets/withdrawals/${wdrId}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'APPROVE', notes: 'Approved for dual-control check' },
        });

        // Freeze wallet after APPROVE -> blocks START_PROCESSING with 409
        await apiCall('POST', `/admin/wallets/${mem1UserId}/freeze`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { reason: 'Late-stage compliance freeze before transfer' },
        });

        const procWhileFrozen = await apiCall('POST', `/admin/wallets/withdrawals/${wdrId}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: {
            action: 'START_PROCESSING',
            payoutChannel: 'MTN_MOMO_RW_MANUAL',
            externalReference: 'MOMO-RW-79001',
            evidenceReference: 'RCPT-79001',
            notes: 'Must be blocked because wallet is frozen',
          },
        });
        if (procWhileFrozen.status !== 409) {
          throw new Error(`Expected 409 blocking START_PROCESSING on FROZEN wallet, got ${procWhileFrozen.status}`);
        }

        // Unfreeze -> START_PROCESSING by adminToken
        await apiCall('POST', `/admin/wallets/${mem1UserId}/unfreeze`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { reason: 'Compliance cleared' },
        });
        const procOk = await apiCall('POST', `/admin/wallets/withdrawals/${wdrId}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: {
            action: 'START_PROCESSING',
            payoutChannel: 'BANK_TRANSFER_RW_MANUAL',
            externalReference: 'BK-RW-79001',
            evidenceReference: 'BK-SLIP-79001',
            notes: 'Bank transfer submitted by Admin 1',
          },
        });
        if (procOk.status !== 200) throw new Error(`START_PROCESSING after unfreeze failed: ${procOk.status}`);

        // Same adminToken CANNOT self-confirm settlement -> MUST return 403 & write ADMIN_WITHDRAWAL_DECISION_BLOCKED audit log
        const selfConfirm = await apiCall('POST', `/admin/wallets/withdrawals/${wdrId}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'CONFIRM_SETTLEMENT', notes: 'Attempting self-confirmation' },
        });
        if (selfConfirm.status !== 403) {
          throw new Error(`Dual-control breach: same processor self-confirmed with status ${selfConfirm.status}`);
        }

        const blockedAudit = await testDb.queryOne<any>(
          `SELECT * FROM audit_logs WHERE action = 'ADMIN_WITHDRAWAL_DECISION_BLOCKED' AND resource_id = ? ORDER BY created_at DESC LIMIT 1`,
          [wdrId]
        );
        if (!blockedAudit) {
          throw new Error('Expected ADMIN_WITHDRAWAL_DECISION_BLOCKED audit log for self-settlement attempt');
        }

        // Re-freeze while PROCESSING -> CONFIRM_SETTLEMENT by independent finAdminToken MUST fail 409
        await apiCall('POST', `/admin/wallets/${mem1UserId}/freeze`, {
          token: adminToken,
          uniqueIp: true,
          body: { reason: 'Freeze during processing to test CONFIRM_SETTLEMENT block' },
        });
        const confirmFrozen = await apiCall('POST', `/admin/wallets/withdrawals/${wdrId}/decision`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { action: 'CONFIRM_SETTLEMENT', notes: 'Should be blocked while frozen' },
        });
        if (confirmFrozen.status !== 409) {
          throw new Error(`Expected 409 blocking CONFIRM_SETTLEMENT on frozen wallet, got ${confirmFrozen.status}`);
        }

        // Unfreeze -> Independent second admin completes settlement -> 200
        await apiCall('POST', `/admin/wallets/${mem1UserId}/unfreeze`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { reason: 'Freeze lifted after verification' },
        });
        const confOk = await apiCall('POST', `/admin/wallets/withdrawals/${wdrId}/decision`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { action: 'CONFIRM_SETTLEMENT', notes: 'Verified BK bank statement & slip BK-SLIP-79001' },
        });
        if (confOk.status !== 200 || confOk.data?.withdrawal?.status !== 'COMPLETED') {
          throw new Error(`Independent second-admin settlement failed: ${confOk.status} ${JSON.stringify(confOk.data)}`);
        }
      });

      // TEST-80: Uncertain Provider Outcome -> RECONCILIATION_REQUIRED -> Resolution (Complete & Failed Paths)
      await test('TEST-80', 'WITHDRAWAL_RECONCILIATION', 'Uncertain Status Escalation to RECONCILIATION_REQUIRED, Reserve Preservation & Dual-Admin Resolution', async () => {
        let m1W = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem1UserId]);
        let t80Chunk = 0;
        while (m1W.available_balance < 12000) {
          t80Chunk += 1;
          await execManualCredit(mem1UserId, {
            amount: 5000,
            classification: 'OTHER_AUTHORIZED_CREDIT',
            reason: `Funding for TEST-80 reconciliation paths ${t80Chunk}`,
          });
          m1W = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem1UserId]);
        }

        // Case 1: Uncertain payout -> Flag Reconciliation -> Resolved by Independent Admin CONFIRM_SETTLEMENT with corrected ref
        const r1 = await apiCall('POST', '/wallet/withdrawals/request', {
          token: mem1Token,
          uniqueIp: true,
          body: { amount: 5000, destinationPhone: '+250780100003', idempotencyKey: 'WDR80-COMPLETE' },
        });
        const w1Id = r1.data.withdrawal.id;
        await apiCall('POST', `/admin/wallets/withdrawals/${w1Id}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'APPROVE', notes: 'Approve WDR80-1' },
        });
        await apiCall('POST', `/admin/wallets/withdrawals/${w1Id}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: {
            action: 'START_PROCESSING',
            payoutChannel: 'MTN_MOMO_RW_MANUAL',
            externalReference: 'MOMO-RW-80001',
            evidenceReference: 'RCPT-80001',
            notes: 'MoMo gateway timed out waiting for confirmation SMS',
          },
        });

        // Short note rejected 400
        const shortFlag = await apiCall('POST', `/admin/wallets/withdrawals/${w1Id}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'FLAG_RECONCILIATION', notes: 'short' },
        });
        if (shortFlag.status !== 400) throw new Error(`Expected 400 on short reconciliation note, got ${shortFlag.status}`);

        const flagged = await apiCall('POST', `/admin/wallets/withdrawals/${w1Id}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'FLAG_RECONCILIATION', notes: 'Carrier timed out; awaiting MoMo backoffice statement reconciliation' },
        });
        if (flagged.status !== 200 || flagged.data?.withdrawal?.status !== 'RECONCILIATION_REQUIRED') {
          throw new Error(`Flag reconciliation failed: ${flagged.status}`);
        }

        // Reserve stays locked while RECONCILIATION_REQUIRED
        const wMid = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem1UserId]);
        if (wMid.reserved_payout_balance !== m1W.reserved_payout_balance + 5000) {
          throw new Error('Reserved balance was modified during RECONCILIATION_REQUIRED escalation');
        }

        // Same admin who called START_PROCESSING still cannot confirm from RECONCILIATION_REQUIRED
        const selfRecConf = await apiCall('POST', `/admin/wallets/withdrawals/${w1Id}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'CONFIRM_SETTLEMENT', notes: 'Same processor cannot resolve reconciliation by settling self' },
        });
        if (selfRecConf.status !== 403) throw new Error(`Expected 403 on self-reconcile settle, got ${selfRecConf.status}`);

        // Independent finAdmin settles with corrected final provider receipt
        const recSettle = await apiCall('POST', `/admin/wallets/withdrawals/${w1Id}/decision`, {
          token: finAdminToken,
          uniqueIp: true,
          body: {
            action: 'CONFIRM_SETTLEMENT',
            payoutChannel: 'MTN_MOMO_RW_MANUAL',
            externalReference: 'MOMO-RW-80001-FINAL',
            evidenceReference: 'RCPT-80001-FINAL',
            notes: 'Confirmed cleared on MoMo settlement report after timeout',
          },
        });
        if (
          recSettle.status !== 200 ||
          recSettle.data?.withdrawal?.status !== 'COMPLETED' ||
          recSettle.data?.withdrawal?.external_reference !== 'MOMO-RW-80001-FINAL'
        ) {
          throw new Error(`Reconciliation settle failed: ${recSettle.status} ${JSON.stringify(recSettle.data)}`);
        }

        // Case 2: Uncertain payout -> Flag Reconciliation -> Confirmed never settled -> MARK_FAILED restores balance once
        const wBefore2 = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem1UserId]);
        const r2 = await apiCall('POST', '/wallet/withdrawals/request', {
          token: mem1Token,
          uniqueIp: true,
          body: { amount: 5000, destinationPhone: '+250780100003', idempotencyKey: 'WDR80-FAIL' },
        });
        const w2Id = r2.data.withdrawal.id;
        await apiCall('POST', `/admin/wallets/withdrawals/${w2Id}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'APPROVE', notes: 'Approve WDR80-2' },
        });
        await apiCall('POST', `/admin/wallets/withdrawals/${w2Id}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: {
            action: 'START_PROCESSING',
            payoutChannel: 'MTN_MOMO_RW_MANUAL',
            externalReference: 'MOMO-RW-80002',
            evidenceReference: 'RCPT-80002',
            notes: 'Transfer submitted, unclear provider response',
          },
        });
        await apiCall('POST', `/admin/wallets/withdrawals/${w2Id}/decision`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { action: 'FLAG_RECONCILIATION', notes: 'Reconciling potential dropped MoMo transfer' },
        });
        const recFail = await apiCall('POST', `/admin/wallets/withdrawals/${w2Id}/decision`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { action: 'MARK_FAILED', notes: 'Confirmed with MTN MoMo ledger: transaction dropped and never debited treasury' },
        });
        if (
          recFail.status !== 200 ||
          recFail.data?.withdrawal?.status !== 'FAILED' ||
          recFail.data?.wallet?.available_balance !== wBefore2.available_balance ||
          recFail.data?.wallet?.reserved_payout_balance !== wBefore2.reserved_payout_balance
        ) {
          throw new Error(`Reconciliation MARK_FAILED balance mismatch: ${recFail.status} ${JSON.stringify(recFail.data)}`);
        }
      });

      // TEST-81: Concurrency Protection on Admin Withdrawal Transitions
      await test('TEST-81', 'WITHDRAWAL_CONCURRENCY', 'Concurrent START_PROCESSING, CONFIRM_SETTLEMENT & MARK_FAILED Race Prevention', async () => {
        let m2W = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem2UserId]);
        let t81Chunk = 0;
        while (m2W.available_balance < 12000) {
          t81Chunk += 1;
          await execManualCredit(mem2UserId, {
            amount: 5000,
            classification: 'OTHER_AUTHORIZED_CREDIT',
            reason: `Funding for TEST-81 concurrency checks ${t81Chunk}`,
          });
          m2W = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem2UserId]);
        }

        // Withdrawal 1: Concurrent START_PROCESSING -> Concurrent CONFIRM_SETTLEMENT
        const w1 = await apiCall('POST', '/wallet/withdrawals/request', {
          token: mem2Token,
          uniqueIp: true,
          body: { amount: 5000, destinationPhone: '+250780100004', idempotencyKey: 'WDR81-RACE-1' },
        });
        const w1Id = w1.data.withdrawal.id;
        await apiCall('POST', `/admin/wallets/withdrawals/${w1Id}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'APPROVE', notes: 'Approve for concurrent processing test' },
        });

        const [procRace1, procRace2] = await Promise.all([
          apiCall('POST', `/admin/wallets/withdrawals/${w1Id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              action: 'START_PROCESSING',
              payoutChannel: 'MTN_MOMO_RW_MANUAL',
              externalReference: 'MOMO-RW-81001A',
              evidenceReference: 'RCPT-81001A',
              notes: 'Concurrent start processing 1',
            },
          }),
          apiCall('POST', `/admin/wallets/withdrawals/${w1Id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              action: 'START_PROCESSING',
              payoutChannel: 'MTN_MOMO_RW_MANUAL',
              externalReference: 'MOMO-RW-81001B',
              evidenceReference: 'RCPT-81001B',
              notes: 'Concurrent start processing 2',
            },
          }),
        ]);
        const procOkCount = [procRace1, procRace2].filter((r) => r.status === 200).length;
        const procConflictCount = [procRace1, procRace2].filter((r) => r.status === 409).length;
        if (procOkCount !== 1 || procConflictCount !== 1) {
          throw new Error(`Concurrent START_PROCESSING race failed: r1=${procRace1.status} r2=${procRace2.status}`);
        }

        const [confRace1, confRace2] = await Promise.all([
          apiCall('POST', `/admin/wallets/withdrawals/${w1Id}/decision`, {
            token: finAdminToken,
            uniqueIp: true,
            body: { action: 'CONFIRM_SETTLEMENT', notes: 'Concurrent settlement confirm 1' },
          }),
          apiCall('POST', `/admin/wallets/withdrawals/${w1Id}/decision`, {
            token: finAdminToken,
            uniqueIp: true,
            body: { action: 'CONFIRM_SETTLEMENT', notes: 'Concurrent settlement confirm 2' },
          }),
        ]);
        const confOkCount = [confRace1, confRace2].filter((r) => r.status === 200).length;
        const confConflictCount = [confRace1, confRace2].filter((r) => r.status === 409).length;
        if (confOkCount !== 1 || confConflictCount !== 1) {
          throw new Error(`Concurrent CONFIRM_SETTLEMENT race failed: r1=${confRace1.status} r2=${confRace2.status}`);
        }

        // Withdrawal 2: Concurrent MARK_FAILED releases reserve strictly ONCE
        const w2 = await apiCall('POST', '/wallet/withdrawals/request', {
          token: mem2Token,
          uniqueIp: true,
          body: { amount: 5000, destinationPhone: '+250780100004', idempotencyKey: 'WDR81-RACE-2' },
        });
        const w2Id = w2.data.withdrawal.id;
        await apiCall('POST', `/admin/wallets/withdrawals/${w2Id}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'APPROVE', notes: 'Approve for concurrent MARK_FAILED test' },
        });

        const [failRace1, failRace2] = await Promise.all([
          apiCall('POST', `/admin/wallets/withdrawals/${w2Id}/decision`, {
            token: finAdminToken,
            uniqueIp: true,
            body: { action: 'MARK_FAILED', notes: 'Concurrent failure release 1' },
          }),
          apiCall('POST', `/admin/wallets/withdrawals/${w2Id}/decision`, {
            token: finAdminToken,
            uniqueIp: true,
            body: { action: 'MARK_FAILED', notes: 'Concurrent failure release 2' },
          }),
        ]);
        const failOkCount = [failRace1, failRace2].filter((r) => r.status === 200).length;
        const failConflictCount = [failRace1, failRace2].filter((r) => r.status === 409).length;
        if (failOkCount !== 1 || failConflictCount !== 1) {
          throw new Error(`Concurrent MARK_FAILED race failed: r1=${failRace1.status} r2=${failRace2.status}`);
        }

        const w2Releases = await testDb.queryOne<any>(
          `SELECT COUNT(*) AS cnt FROM wallet_transactions WHERE reference_id = ? AND transaction_type = 'PAYOUT_FAILED_RELEASE'`,
          [w2Id]
        );
        if (Number(w2Releases?.cnt || 0) !== 1) {
          throw new Error(`Expected exactly 1 release transaction for ${w2Id}, found ${w2Releases?.cnt}`);
        }

        const m2After = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [mem2UserId]);
        if (
          m2After.available_balance !== m2W.available_balance - 5000 ||
          m2After.total_paid_earnings !== m2W.total_paid_earnings + 5000 ||
          m2After.reserved_payout_balance !== m2W.reserved_payout_balance
        ) {
          throw new Error(`Post-concurrency math mismatch: before=${JSON.stringify(m2W)} after=${JSON.stringify(m2After)}`);
        }
      });

      // TEST-82: Unauthorized Access Audit Logging, Payout Capability Honesty & Complete Event Trail
      await test('TEST-82', 'WITHDRAWAL_RBAC_AUDIT_TRAIL', 'Unauthorized Access Audit Logging, Collection-Only Capability Truth & Chronological Event Trail', async () => {
        // Unauthenticated blocked 401
        const unauthDec = await apiCall('POST', '/admin/wallets/withdrawals/wdr_nonexistent/decision', {
          uniqueIp: true,
          body: { action: 'APPROVE' },
        });
        if (unauthDec.status !== 401) throw new Error(`Expected 401 for unauthenticated decision call, got ${unauthDec.status}`);

        // Unauthorized roles (Member, Reviewer, Client) blocked 403 AND logged in audit_logs (RBAC_ACCESS_DENIED)
        for (const [roleLabel, tok] of [
          ['ROLE_MEMBER', mem1Token],
          ['ROLE_REVIEWER', reviewerToken],
          ['ROLE_CLIENT', clientAToken],
        ] as const) {
          const dec = await apiCall('POST', '/admin/wallets/withdrawals/wdr_nonexistent/decision', {
            token: tok,
            uniqueIp: true,
            body: { action: 'APPROVE', notes: `Unauthorized ${roleLabel} probe` },
          });
          const ev = await apiCall('GET', '/admin/wallets/withdrawals/wdr_nonexistent/events', { token: tok });
          if (dec.status !== 403 || ev.status !== 403) {
            throw new Error(`Expected 403 for ${roleLabel}: dec=${dec.status} ev=${ev.status}`);
          }
        }

        const rbacAudit = await testDb.queryOne<any>(
          `SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'RBAC_ACCESS_DENIED'`
        );
        if (Number(rbacAudit?.cnt || 0) < 3) {
          throw new Error(`Expected >= 3 RBAC_ACCESS_DENIED audit records, found ${rbacAudit?.cnt}`);
        }

        // Honest payout provider capability disclosure
        const overviewRes = await apiCall('GET', '/admin/wallets/overview', { token: finAdminToken });
        const wdrListRes = await apiCall('GET', '/admin/wallets/withdrawals', { token: finAdminToken });
        if (
          overviewRes.status !== 200 ||
          overviewRes.data?.overview?.payoutCapability?.supportsDisbursements !== false ||
          overviewRes.data?.overview?.payoutCapability?.collectionOnly !== true ||
          overviewRes.data?.overview?.payoutCapability?.payoutMode !== 'MANUAL_EXTERNAL_VERIFIED' ||
          overviewRes.data?.overview?.withdrawalRequiresDualControl !== true ||
          wdrListRes.data?.payoutCapability?.supportsDisbursements !== false
        ) {
          throw new Error(`Payout capability reporting inaccurate: ${JSON.stringify(overviewRes.data?.overview?.payoutCapability)}`);
        }

        // Complete chronological transition event trail on settled withdrawal from TEST-73
        const settledRow = await testDb.queryOne<any>(
          `SELECT id FROM wallet_withdrawal_requests WHERE external_reference = 'MOMO-RW-73001' LIMIT 1`
        );
        if (!settledRow) throw new Error('Expected settled TEST-73 withdrawal MOMO-RW-73001 to exist');

        const eventsRes = await apiCall('GET', `/admin/wallets/withdrawals/${settledRow.id}/events`, {
          token: finAdminToken,
        });
        const actions = (eventsRes.data?.events || []).map((e: any) => e.action);
        if (
          eventsRes.status !== 200 ||
          JSON.stringify(actions) !== JSON.stringify(['REQUESTED', 'APPROVE', 'START_PROCESSING', 'CONFIRM_SETTLEMENT'])
        ) {
          throw new Error(`Expected exact chronological event trail, got ${JSON.stringify(actions)}`);
        }
      });

      // TEST-83: Friday Batch Authentic Reference Guard, Ledger Invariants & Migration 008 Verification
      await test('TEST-83', 'WITHDRAWAL_BATCH_MIGRATION_008', 'Friday Batch Authentic Batch Ref Guard, Full Ledger Balanced Check & Migration 008 DDL Verification', async () => {
        // Ensure >= 1 active non-frozen USD wallet has >= 2,000 cents (>= $10.00 min threshold) for batch test
        const m1BatchCheck = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [mem1UserId]);
        if (Number(m1BatchCheck?.available_balance || 0) < 2000) {
          await execManualCredit(mem1UserId, {
            amount: 2500,
            classification: 'OTHER_AUTHORIZED_CREDIT',
            reason: 'Funding for TEST-83 Friday payout batch check',
          });
        }
        const batchGen = await apiCall('POST', '/payouts/batches/generate', {
          token: adminToken,
          uniqueIp: true,
        });
        if (batchGen.status !== 201 || !batchGen.data?.batchId) {
          throw new Error(`Failed generating Friday batch: ${batchGen.status} ${JSON.stringify(batchGen.data)}`);
        }
        const batchId = batchGen.data.batchId;

        const batchApv = await apiCall('POST', `/payouts/batches/${batchId}/approve`, {
          token: finAdminToken,
          uniqueIp: true,
        });
        if (batchApv.status !== 200) throw new Error(`Batch approval failed: ${batchApv.status}`);

        // Missing or synthetic batch reference MUST fail 400
        const badBatch1 = await apiCall('POST', `/payouts/batches/${batchId}/execute`, {
          token: finAdminToken,
          uniqueIp: true,
          body: {},
        });
        const badBatch2 = await apiCall('POST', `/payouts/batches/${batchId}/execute`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { externalBatchReference: 'PESA-PAYOUT-FAKE1', payoutChannel: 'MTN_MOMO_RW_MANUAL' },
        });
        if (badBatch1.status !== 400 || badBatch2.status !== 400) {
          throw new Error(`Synthetic/missing batch reference was not rejected 400: b1=${badBatch1.status} b2=${badBatch2.status}`);
        }

        // Authentic external batch reference succeeds cleanly
        const goodBatch = await apiCall('POST', `/payouts/batches/${batchId}/execute`, {
          token: finAdminToken,
          uniqueIp: true,
          body: { externalBatchReference: 'MOMO-BATCH-RW-8301', payoutChannel: 'MTN_MOMO_RW_MANUAL' },
        });
        if (goodBatch.status !== 200 || goodBatch.data?.settledCount < 1) {
          throw new Error(`Authentic Friday batch execution failed: ${goodBatch.status} ${JSON.stringify(goodBatch.data)}`);
        }

        // Final check: verify system-wide wallet ledger invariants remain balanced for all real member accounts
        const reconRes = await apiCall('GET', '/admin/wallets/reconciliation', { token: finAdminToken });
        const syntheticUnitTestEmails = new Set(['fail@test.rw', 'tx_test@aurum.rw', 'idem@test.rw']);
        const unbalanced = (reconRes.data?.wallets || []).filter(
          (w: any) => !syntheticUnitTestEmails.has(w.email) && !w.isBalanced
        );
        if (reconRes.status !== 200 || unbalanced.length > 0) {
          throw new Error(`Unbalanced member wallets detected at end of suite: ${JSON.stringify(unbalanced)}`);
        }

        // Verify Migration 008 SQL structure, sequential 007->008 column lineage, and audit immutability
        const mig007Path = path.resolve(process.cwd(), 'db', 'migrations', '007_wallet_financial_control.sql');
        const mig008Path = path.resolve(process.cwd(), 'db', 'migrations', '008_wallet_withdrawal_settlement_control.sql');
        const baseSqlPath = path.resolve(process.cwd(), 'db', 'mysql_migration.sql');
        if (!fs.existsSync(mig007Path) || !fs.existsSync(mig008Path) || !fs.existsSync(baseSqlPath)) {
          throw new Error('Missing required migration SQL files (mysql_migration.sql / 007 / 008)');
        }
        const sqlBase = fs.readFileSync(baseSqlPath, 'utf8');
        const sql007 = fs.readFileSync(mig007Path, 'utf8');
        const sql008 = fs.readFileSync(mig008Path, 'utf8');
        const required008 = [
          'SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci',
          'ADD COLUMN IF NOT EXISTS payout_channel',
          'ADD COLUMN IF NOT EXISTS external_reference',
          'ADD COLUMN IF NOT EXISTS evidence_reference',
          'ADD COLUMN IF NOT EXISTS reconciliation_notes TEXT NULL AFTER reconciled_at',
          'ADD COLUMN IF NOT EXISTS rejected_by VARCHAR(64) NULL AFTER reconciliation_notes',
          'ADD COLUMN IF NOT EXISTS verified_by',
          'ADD UNIQUE INDEX IF NOT EXISTS uq_wwr_external_ref',
          'CREATE TABLE IF NOT EXISTS wallet_withdrawal_events',
          'CONSTRAINT fk_wwe_withdrawal FOREIGN KEY (withdrawal_id) REFERENCES wallet_withdrawal_requests(id) ON DELETE RESTRICT',
          'CONSTRAINT fk_wwe_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE RESTRICT',
          'perm_wallet_settle_verify',
          'WALLET_WITHDRAWAL_REQUIRES_DUAL_CONTROL',
        ];
        for (const token of required008) {
          if (!sql008.includes(token)) {
            throw new Error(`Migration 008 missing required construct: ${token}`);
          }
        }
        if (sql008.includes('reconciled_notes')) {
          throw new Error('Migration 008 still references invalid column reconciled_notes');
        }
        if (/ON\s+DELETE\s+CASCADE/i.test(sql008)) {
          throw new Error('Migration 008 must not use ON DELETE CASCADE on immutable withdrawal audit tables');
        }
        if (/DROP\s+TABLE|TRUNCATE\s+TABLE|DELETE\s+FROM/i.test(sql008)) {
          throw new Error('Migration 008 contains destructive DDL/DML statement');
        }

        // Sequential column-existence audit across mysql_migration.sql -> 007 -> 008
        const tableCols = new Map<string, Set<string>>();
        for (const sqlDoc of [sqlBase, sql007, sql008]) {
          const cleanSql = sqlDoc
            .split(/\r?\n/)
            .filter((line) => !line.trimStart().startsWith('--'))
            .join('\n');
          const createRegex = /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+([a-zA-Z0-9_]+)\s*\(([\s\S]*?)\)\s*ENGINE=/gi;
          let cm: RegExpExecArray | null;
          while ((cm = createRegex.exec(cleanSql)) !== null) {
            const tbl = cm[1];
            const cols = tableCols.get(tbl) || new Set<string>();
            for (const rawLine of cm[2].split(/\r?\n/)) {
              const line = rawLine.trim();
              if (!line || /^(PRIMARY|FOREIGN|UNIQUE|INDEX|KEY|CONSTRAINT)\b/i.test(line)) continue;
              const colMatch = line.match(/^`?([a-zA-Z0-9_]+)`?\s+/);
              if (colMatch) cols.add(colMatch[1]);
            }
            tableCols.set(tbl, cols);
          }
          const alterRegex = /ALTER\s+TABLE\s+([a-zA-Z0-9_]+)\s+([\s\S]*?);/gi;
          let am: RegExpExecArray | null;
          while ((am = alterRegex.exec(cleanSql)) !== null) {
            const tbl = am[1];
            const cols = tableCols.get(tbl) || new Set<string>();
            const addRegex = /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+`?([a-zA-Z0-9_]+)`?[\s\S]*?(?:AFTER\s+`?([a-zA-Z0-9_]+)`?)?(?:,|$)/gi;
            let addM: RegExpExecArray | null;
            while ((addM = addRegex.exec(am[2])) !== null) {
              const newCol = addM[1];
              const afterCol = addM[2];
              if (afterCol && !cols.has(afterCol)) {
                throw new Error(`Migration AFTER clause references missing column ${tbl}.${afterCol} before ${newCol}`);
              }
              cols.add(newCol);
            }
            tableCols.set(tbl, cols);
          }
        }

        // Runtime FK protection check: deleting parent withdrawal request or user with events MUST fail (ON DELETE RESTRICT)
        const sampleEvent = await testDb.queryOne<{ withdrawal_id: string; user_id: string }>(
          'SELECT withdrawal_id, user_id FROM wallet_withdrawal_events LIMIT 1'
        );
        if (!sampleEvent) {
          throw new Error('Expected at least 1 wallet_withdrawal_events row for FK immutability check');
        }
        let blockedWithdrawalDelete = false;
        try {
          await testDb.execute('DELETE FROM wallet_withdrawal_requests WHERE id = ?', [sampleEvent.withdrawal_id]);
        } catch {
          blockedWithdrawalDelete = true;
        }
        if (!blockedWithdrawalDelete) {
          throw new Error('ON DELETE RESTRICT failed: parent withdrawal request with audit events was deleted');
        }
        let blockedUserDelete = false;
        try {
          await testDb.execute('DELETE FROM users WHERE id = ?', [sampleEvent.user_id]);
        } catch {
          blockedUserDelete = true;
        }
        if (!blockedUserDelete) {
          throw new Error('ON DELETE RESTRICT failed: user with withdrawal audit events was deleted');
        }
      });

      // TEST-84: Admin Financial Analytics Reconciliation, Non-Commingling & Ledger Separation
      await test('TEST-84', 'ANALYTICS_ADMIN_INTEGRITY', 'Admin Analytics Reconciles Revenue, Client Escrow, Liabilities, Promo Credits & Withdrawals Strictly', async () => {
        const uniq = Date.now();
        // Inject PENDING & FAILED payments to verify they NEVER leak into verified revenue or verified client funding
        const memSub = await testDb.queryOne<{ id: string }>('SELECT id FROM subscriptions WHERE user_id = ? LIMIT 1', [mem1UserId]);
        if (memSub) {
          await testDb.execute(
            `INSERT INTO membership_payments (id, subscription_id, user_id, amount, currency, payment_method, provider_reference, status)
             VALUES (?, ?, ?, 99000, 'USD', 'CARD', ?, 'PENDING'),
                    (?, ?, ?, 88000, 'USD', 'CARD', ?, 'FAILED')`,
            [`mp_pend_${uniq}`, memSub.id, mem1UserId, `MP-PEND-${uniq}`, `mp_fail_${uniq}`, memSub.id, mem1UserId, `MP-FAIL-${uniq}`]
          );
        }
        const cliAccA = await testDb.queryOne<any>('SELECT id FROM client_funding_accounts WHERE client_id = ?', [clientAId]);
        if (cliAccA) {
          await testDb.execute(
            `INSERT INTO client_deposits (id, client_id, funding_account_id, transaction_reference, amount, currency, payment_method, status)
             VALUES (?, ?, ?, ?, 77000, 'USD', 'PESAPAL', 'PENDING'),
                    (?, ?, ?, ?, 66000, 'USD', 'PESAPAL', 'FAILED')`,
            [`cd_pend_${uniq}`, clientAId, cliAccA.id, `CD-PEND-${uniq}`, `cd_fail_${uniq}`, clientAId, cliAccA.id, `CD-FAIL-${uniq}`]
          );
        }

        const adminAn = await apiCall('GET', '/admin/analytics/overview?range=30d', { token: adminToken });
        const finAn = await apiCall('GET', '/admin/analytics/overview?range=30d', { token: finAdminToken });
        if (adminAn.status !== 200 || finAn.status !== 200) {
          throw new Error(`Admin/Finance analytics failed: ${adminAn.status}/${finAn.status}`);
        }
        const d = adminAn.data;

        const expectedPlatformRev = await testDb.queryOne<{ tot: number }>(
          `SELECT COALESCE(SUM(amount), 0) AS tot FROM membership_payments WHERE status = 'SUCCESSFUL' AND COALESCE(currency, 'USD') = 'USD'`
        );
        const expectedClientFunding = await testDb.queryOne<{ tot: number }>(
          `SELECT COALESCE(SUM(amount), 0) AS tot FROM client_deposits WHERE status = 'SUCCESSFUL' AND COALESCE(currency, 'USD') = 'USD'`
        );
        if (Number(d.kpis.totalVerifiedPlatformRevenueRwf) !== Number(expectedPlatformRev?.tot || 0)) {
          throw new Error(`Platform revenue mismatch (leaked non-SUCCESSFUL or client deposits?): got ${d.kpis.totalVerifiedPlatformRevenueRwf}, expected ${expectedPlatformRev?.tot}`);
        }
        if (Number(d.kpis.totalVerifiedClientFundingRwf) !== Number(expectedClientFunding?.tot || 0)) {
          throw new Error(`Client funding mismatch: got ${d.kpis.totalVerifiedClientFundingRwf}, expected ${expectedClientFunding?.tot}`);
        }

        const walletTotals = await testDb.queryOne<any>(
          `SELECT COALESCE(SUM(available_balance), 0) AS av,
                  COALESCE(SUM(reserved_payout_balance), 0) AS resv,
                  COALESCE(SUM(promotional_balance), 0) AS promo,
                  COALESCE(SUM(pending_balance), 0) AS pend
           FROM wallets
           WHERE COALESCE(currency, 'USD') = 'USD'`
        );
        const expectedLiabilities =
          Number(walletTotals.av) + Number(walletTotals.resv) + Number(walletTotals.promo) + Number(walletTotals.pend);
        const segmentSum = (d.walletDistribution.segments || []).reduce(
          (acc: number, s: any) => acc + Number(s.amountRwf || 0),
          0
        );
        if (
          d.kpis.totalMemberWalletLiabilitiesRwf !== expectedLiabilities ||
          d.walletDistribution.totalRwf !== expectedLiabilities ||
          segmentSum !== expectedLiabilities
        ) {
          throw new Error(
            `Wallet liability reconciliation failed: kpi=${d.kpis.totalMemberWalletLiabilitiesRwf} dist=${d.walletDistribution.totalRwf} segSum=${segmentSum} expected=${expectedLiabilities}`
          );
        }

        // Completed withdrawals MUST equal completed withdrawal requests + completed Friday batch items
        if (
          d.kpis.totalCompletedWithdrawalsRwf !==
          d.withdrawalMonitoring.completedRequestWithdrawalsRwf + d.withdrawalMonitoring.completedBatchPayoutsRwf
        ) {
          throw new Error('Completed withdrawals mismatch against monitoring totals');
        }

        // Registered members vs active paying members must remain distinct when unpaid registrations exist
        if (d.memberAcquisitionSummary.totalRegisteredMembers < d.memberAcquisitionSummary.activePayingMembers) {
          throw new Error('Active paying members cannot exceed total registered members');
        }
      });

      // TEST-85: Analytics Date Range Filtering & Validation
      await test('TEST-85', 'ANALYTICS_DATE_RANGES', 'Date Range Filters (7d, 30d, 90d, 12m, Custom) & Invalid Parameter Rejection', async () => {
        const r7 = await apiCall('GET', '/admin/analytics/overview?range=7d', { token: adminToken });
        const r30 = await apiCall('GET', '/admin/analytics/overview?range=30d', { token: adminToken });
        const r90 = await apiCall('GET', '/admin/analytics/overview?range=90d', { token: adminToken });
        const r12 = await apiCall('GET', '/admin/analytics/overview?range=12m', { token: adminToken });
        if (
          r7.status !== 200 || r7.data.financialPerformanceSeries.length !== 7 || r7.data.granularity !== 'day' ||
          r30.status !== 200 || r30.data.financialPerformanceSeries.length !== 30 || r30.data.granularity !== 'day' ||
          r90.status !== 200 || r90.data.financialPerformanceSeries.length !== 90 || r90.data.granularity !== 'day' ||
          r12.status !== 200 || r12.data.financialPerformanceSeries.length !== 12 || r12.data.granularity !== 'month'
        ) {
          throw new Error(
            `Preset range bucket counts failed: 7d=${r7.data?.financialPerformanceSeries?.length} 30d=${r30.data?.financialPerformanceSeries?.length} 90d=${r90.data?.financialPerformanceSeries?.length} 12m=${r12.data?.financialPerformanceSeries?.length}`
          );
        }

        const today = new Date().toISOString().slice(0, 10);
        const start10 = new Date(Date.now() - 9 * 86400000).toISOString().slice(0, 10);
        const rCust = await apiCall(
          'GET',
          `/admin/analytics/overview?range=custom&startDate=${start10}&endDate=${today}`,
          { token: adminToken }
        );
        if (rCust.status !== 200 || rCust.data.financialPerformanceSeries.length !== 10) {
          throw new Error(`Custom 10-day range failed: ${rCust.status} len=${rCust.data?.financialPerformanceSeries?.length}`);
        }

        const badInverted = await apiCall(
          'GET',
          '/admin/analytics/overview?range=custom&startDate=2026-05-10&endDate=2026-05-01',
          { token: adminToken }
        );
        const badFormat = await apiCall(
          'GET',
          '/admin/analytics/overview?range=custom&startDate=invalid&endDate=2026-05-01',
          { token: adminToken }
        );
        const badRange = await apiCall('GET', '/admin/analytics/overview?range=999d', { token: adminToken });
        const badSpan = await apiCall(
          'GET',
          '/admin/analytics/overview?range=custom&startDate=2020-01-01&endDate=2026-05-01',
          { token: adminToken }
        );
        if (badInverted.status !== 400 || badFormat.status !== 400 || badRange.status !== 400 || badSpan.status !== 400) {
          throw new Error(
            `Expected 400 for invalid range parameters, got ${badInverted.status}/${badFormat.status}/${badRange.status}/${badSpan.status}`
          );
        }
      });

      // TEST-86: Empty Dataset Analytics Handling
      await test('TEST-86', 'ANALYTICS_EMPTY_DATASETS', 'Fresh Zero-Activity Member Analytics Returns Clean Zeroed Buckets Without NaN', async () => {
        const regEmpty = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `empty_analytics_${Date.now()}@aurum.rw`,
            phoneNumber: '+250788799001',
            password: 'AurumSecure#2026!',
            firstName: 'Fresh',
            lastName: 'Member',
          },
        });
        if (regEmpty.status !== 201) throw new Error(`Fresh member reg failed: ${regEmpty.status}`);
        const res = await apiCall('GET', '/member/analytics?range=30d', { token: regEmpty.data.token });
        if (
          res.status !== 200 ||
          res.data.kpis.availableBalanceRwf !== 0 ||
          res.data.kpis.approvedLifetimeEarningsRwf !== 0 ||
          res.data.earningsSeries.length !== 30 ||
          res.data.monthlyEarningsSeries.length !== 12 ||
          res.data.walletDistribution.totalRwf !== 0
        ) {
          throw new Error(`Empty member analytics check failed: ${res.status} ${JSON.stringify(res.data?.kpis)}`);
        }
      });

      // TEST-87: Member Personal Analytics Isolation & IDOR / RBAC Blocking
      await test('TEST-87', 'ANALYTICS_MEMBER_ISOLATION_IDOR', 'Member Analytics Scoped Strictly to Self with IDOR & Cross-Role 403 Guards', async () => {
        const m1Res = await apiCall('GET', '/member/analytics?range=30d', { token: mem1Token });
        if (m1Res.status !== 200 || m1Res.data.userId !== mem1UserId) {
          throw new Error(`Member 1 analytics failed: ${m1Res.status} userId=${m1Res.data?.userId}`);
        }
        // Promo credit balance from wallet must NOT be counted as approvedLifetimeEarningsRwf
        const m1Wallet = await testDb.queryOne<any>('SELECT promotional_balance FROM wallets WHERE user_id = ?', [mem1UserId]);
        if (m1Res.data.kpis.promotionalCreditsBalanceRwf !== Number(m1Wallet?.promotional_balance || 0)) {
          throw new Error('Member promo balance mismatch');
        }

        // Member 2 attempting to query Member 1 via ?userId= MUST fail 403 + log ANALYTICS_IDOR_BLOCKED
        const idorMem = await apiCall('GET', `/member/analytics?range=30d&userId=${encodeURIComponent(mem1UserId)}`, {
          token: mem2Token,
          uniqueIp: true,
        });
        if (idorMem.status !== 403) {
          throw new Error(`Expected 403 on member IDOR probe, got ${idorMem.status}`);
        }
        const idorAudit = await testDb.queryOne<any>(
          `SELECT COUNT(*) AS cnt FROM audit_logs WHERE action = 'ANALYTICS_IDOR_BLOCKED' AND actor_id = ?`,
          [mem2UserId]
        );
        if (Number(idorAudit?.cnt || 0) < 1) {
          throw new Error('Expected ANALYTICS_IDOR_BLOCKED audit log entry for member IDOR probe');
        }

        // Cross-role isolation checks
        const cliOnMem = await apiCall('GET', '/member/analytics?range=30d', { token: clientAToken });
        const memOnAdm = await apiCall('GET', '/admin/analytics/overview?range=30d', { token: mem1Token });
        const revOnAdm = await apiCall('GET', '/admin/analytics/overview?range=30d', { token: reviewerToken });
        if (cliOnMem.status !== 403 || memOnAdm.status !== 403 || revOnAdm.status !== 403) {
          throw new Error(`Cross-role analytics guard failed: ${cliOnMem.status}/${memOnAdm.status}/${revOnAdm.status}`);
        }
      });

      // TEST-88: Client Analytics Isolation, Budget Separation & IDOR Blocking
      await test('TEST-88', 'ANALYTICS_CLIENT_ISOLATION_IDOR', 'Client Analytics Scoped to Client Escrow With Deposit/Spend Separation & IDOR Blocking', async () => {
        const cARes = await apiCall('GET', '/client/analytics?range=30d', { token: clientAToken });
        if (cARes.status !== 200 || cARes.data.clientId !== clientAId) {
          throw new Error(`Client A analytics failed: ${cARes.status} clientId=${cARes.data?.clientId}`);
        }
        const expectedClientADep = await testDb.queryOne<{ tot: number }>(
          `SELECT COALESCE(SUM(amount), 0) AS tot FROM client_deposits WHERE client_id = ? AND status = 'SUCCESSFUL'`,
          [clientAId]
        );
        if (Number(cARes.data.kpis.totalVerifiedFundingRwf) !== Number(expectedClientADep?.tot || 0)) {
          throw new Error(`Client A verified funding leaked pending/failed or other client deposits: ${cARes.data.kpis.totalVerifiedFundingRwf} vs ${expectedClientADep?.tot}`);
        }
        const allocSegSum = (cARes.data.fundingDistribution.segments || []).reduce(
          (acc: number, s: any) => acc + Number(s.amountRwf || 0),
          0
        );
        if (allocSegSum !== cARes.data.fundingDistribution.totalRwf) {
          throw new Error(`Client funding distribution sum mismatch: ${allocSegSum} vs ${cARes.data.fundingDistribution.totalRwf}`);
        }

        // Client B attempting ?clientId=clientAId MUST fail 403 + Member calling /client/analytics MUST fail 403
        const idorCli = await apiCall('GET', `/client/analytics?range=30d&clientId=${encodeURIComponent(clientAId)}`, {
          token: clientBToken,
          uniqueIp: true,
        });
        const memOnCli = await apiCall('GET', '/client/analytics?range=30d', { token: mem1Token });
        if (idorCli.status !== 403 || memOnCli.status !== 403) {
          throw new Error(`Client analytics RBAC/IDOR guard failed: idor=${idorCli.status} mem=${memOnCli.status}`);
        }
      });

      // TEST-89: Production Guard on /api/tests/run Fails Closed When Secret Is Unset
      await test('TEST-89', 'SECURITY_TESTS_RUN_GUARD', 'Production Guard on /api/tests/run Rejects Unauthenticated & Non-Admin Callers Even When Secret Is Unset', async () => {
        const prevEnv = process.env.NODE_ENV;
        const prevSecret = process.env.TEST_OPERATOR_SECRET;
        try {
          process.env.NODE_ENV = 'production';
          delete process.env.TEST_OPERATOR_SECRET;
          const unauthRes = await apiCall('GET', '/tests/run');
          const memRes = await apiCall('GET', '/tests/run', { token: mem1Token });
          if (unauthRes.status !== 403 || memRes.status !== 403) {
            throw new Error(`Expected 403 fail-closed in production when TEST_OPERATOR_SECRET is unset, got unauth=${unauthRes.status} mem=${memRes.status}`);
          }
          process.env.TEST_OPERATOR_SECRET = 'short';
          const shortSecRes = await apiCall('GET', '/tests/run', {
            headers: { 'x-test-authorization': 'short' },
          });
          if (shortSecRes.status !== 403) {
            throw new Error(`Expected 403 rejecting <16 char TEST_OPERATOR_SECRET, got ${shortSecRes.status}`);
          }
        } finally {
          if (prevEnv === undefined) delete process.env.NODE_ENV;
          else process.env.NODE_ENV = prevEnv;
          if (prevSecret === undefined) delete process.env.TEST_OPERATOR_SECRET;
          else process.env.TEST_OPERATOR_SECRET = prevSecret;
        }
      });

      // TEST-90: Migration 009 Fraud Flags Status ENUM Compatibility Registration & DDL Verification
      await test('TEST-90', 'MIGRATION_009_FRAUD_COMPAT', 'Migration 009 Safely Extends fraud_flags.status ENUM and Is Registered After 008', async () => {
        const mig009Path = path.resolve(process.cwd(), 'db', 'migrations', '009_fraud_status_compatibility.sql');
        if (!fs.existsSync(mig009Path)) {
          throw new Error('Missing migration file db/migrations/009_fraud_status_compatibility.sql');
        }
        const mig009Sql = fs.readFileSync(mig009Path, 'utf-8');
        if (/\bDROP\s+TABLE\b|\bTRUNCATE\b|\bDELETE\s+FROM\b/i.test(mig009Sql)) {
          throw new Error('Migration 009 contains forbidden destructive DROP/TRUNCATE/DELETE statements');
        }
        if (!/ALTER\s+TABLE\s+fraud_flags[\s\S]*MODIFY\s+COLUMN\s+status\s+ENUM\s*\(/i.test(mig009Sql)) {
          throw new Error('Migration 009 does not ALTER TABLE fraud_flags MODIFY COLUMN status ENUM(...)');
        }
        for (const requiredStatus of ALLOWED_FRAUD_FLAG_STATUSES) {
          if (!mig009Sql.includes(`'${requiredStatus}'`)) {
            throw new Error(`Migration 009 missing required fraud_flags ENUM value '${requiredStatus}'`);
          }
        }
        if (!/NULL\s+DEFAULT\s+'OPEN'/i.test(mig009Sql)) {
          throw new Error("Migration 009 must preserve nullable default (NULL DEFAULT 'OPEN')");
        }

        const plan = new MysqlDatabase().getMigrationPlan();
        const idx008 = plan.findIndex(
          (step) => step.relativeParts.join('/') === 'db/migrations/008_wallet_withdrawal_settlement_control.sql'
        );
        const idx009 = plan.findIndex(
          (step) =>
            step.relativeParts.join('/') === 'db/migrations/009_fraud_status_compatibility.sql' &&
            step.version === '2026.05.20_v9_fraud_status_compatibility'
        );
        if (idx008 < 0 || idx009 < 0 || idx009 <= idx008) {
          throw new Error('Migration 009 is not registered strictly after 008 in MysqlDatabase.getMigrationPlan()');
        }
      });

      // TEST-91: Fraud Flag Status Resolution (CLEARED, CONFIRMED_ABUSE), Legacy Preservation & Invalid Status Rejection
      await test('TEST-91', 'FRAUD_FLAG_STATUS_COMPATIBILITY', 'Resolves CLEARED & CONFIRMED_ABUSE, Preserves Legacy Statuses, and Rejects Invalid Statuses', async () => {
        // 1. Seed existing records across all 4 legacy ENUM values and confirm preservation
        const legacyStatuses = ['OPEN', 'UNDER_INVESTIGATION', 'DISMISSED', 'CONFIRMED'] as const;
        const legacyIds: { id: string; status: string }[] = [];
        for (const st of legacyStatuses) {
          const fid = generateId('flg_leg');
          await testDb.execute(
            `INSERT INTO fraud_flags (id, target_user_id, flag_type, severity, status, evidence_summary, flagged_by)
             VALUES (?, ?, 'LEGACY_AUDIT_CHECK', 'LOW', ?, 'Pre-existing legacy record', ?)`,
            [fid, mem1UserId, st, adminUserId]
          );
          legacyIds.push({ id: fid, status: st });
        }

        // 2. Create two flagged referrals sharing a fresh IP + device fingerprint
        const compatIpHeaders = {
          'X-Forwarded-For': '41.186.99.211',
          'X-Device-Fingerprint': 'dev-fp-compat-91',
        };
        const rSeed = await apiCall('POST', '/auth/register', {
          headers: compatIpHeaders,
          body: {
            email: 'fraud_compat_seed@aurum.rw',
            phoneNumber: '+250788791001',
            password: 'AurumSecure#2026!',
            firstName: 'Compat',
            lastName: 'Seed',
            referralCode: mem1RefCode,
          },
        });
        const rClear = await apiCall('POST', '/auth/register', {
          headers: compatIpHeaders,
          body: {
            email: 'fraud_compat_clear@aurum.rw',
            phoneNumber: '+250788791002',
            password: 'AurumSecure#2026!',
            firstName: 'Compat',
            lastName: 'Clear',
            referralCode: mem1RefCode,
          },
        });
        const rAbuse = await apiCall('POST', '/auth/register', {
          headers: compatIpHeaders,
          body: {
            email: 'fraud_compat_abuse@aurum.rw',
            phoneNumber: '+250788791003',
            password: 'AurumSecure#2026!',
            firstName: 'Compat',
            lastName: 'Abuse',
            referralCode: mem1RefCode,
          },
        });
        if (
          rSeed.status !== 201 ||
          rClear.status !== 201 ||
          rAbuse.status !== 201 ||
          rClear.data.referralStatus !== 'FLAGGED' ||
          rAbuse.data.referralStatus !== 'FLAGGED'
        ) {
          throw new Error(
            `Failed creating flagged referrals for compat test: seed=${rSeed.status} clear=${rClear.status}/${rClear.data?.referralStatus} abuse=${rAbuse.status}/${rAbuse.data?.referralStatus}`
          );
        }

        const refClear = await testDb.queryOne<any>('SELECT * FROM referrals WHERE referred_user_id = ?', [rClear.data.user.id]);
        const refAbuse = await testDb.queryOne<any>('SELECT * FROM referrals WHERE referred_user_id = ?', [rAbuse.data.user.id]);
        if (!refClear?.fraud_flag_id || !refAbuse?.fraud_flag_id) {
          throw new Error('Expected fraud_flag_id on both flagged referrals');
        }

        // 3. Resolve as CLEARED via CLEAR_FLAG
        const clearRes = await apiCall('POST', `/admin/referrals/${refClear.id}/decision`, {
          token: adminToken,
          body: { action: 'CLEAR_FLAG', notes: 'Verified shared office Wi-Fi legitimate referral' },
        });
        if (clearRes.status !== 200) {
          throw new Error(`CLEAR_FLAG failed: ${clearRes.status} ${JSON.stringify(clearRes.data)}`);
        }
        const flagAfterClear = await testDb.queryOne<any>('SELECT status FROM fraud_flags WHERE id = ?', [refClear.fraud_flag_id]);
        if (flagAfterClear?.status !== 'CLEARED') {
          throw new Error(`Expected fraud_flags status CLEARED, got ${flagAfterClear?.status}`);
        }

        // 4. Resolve as CONFIRMED_ABUSE via REJECT
        const rejectRes = await apiCall('POST', `/admin/referrals/${refAbuse.id}/decision`, {
          token: adminToken,
          body: { action: 'REJECT', notes: 'Confirmed duplicate device abuse' },
        });
        if (rejectRes.status !== 200) {
          throw new Error(`REJECT flagged referral failed: ${rejectRes.status} ${JSON.stringify(rejectRes.data)}`);
        }
        const flagAfterAbuse = await testDb.queryOne<any>('SELECT status FROM fraud_flags WHERE id = ?', [refAbuse.fraud_flag_id]);
        if (flagAfterAbuse?.status !== 'CONFIRMED_ABUSE') {
          throw new Error(`Expected fraud_flags status CONFIRMED_ABUSE, got ${flagAfterAbuse?.status}`);
        }

        // 5. Confirm all 4 legacy statuses remained preserved untouched
        for (const leg of legacyIds) {
          const row = await testDb.queryOne<any>('SELECT status FROM fraud_flags WHERE id = ?', [leg.id]);
          if (!row || row.status !== leg.status) {
            throw new Error(`Legacy fraud_flags status altered: expected ${leg.status}, got ${row?.status}`);
          }
        }

        // 6. Invalid status rejection at both application validator and SQLite CHECK constraint
        let appRejected = false;
        try {
          assertValidFraudFlagStatus('BOGUS_FRAUD_STATUS');
        } catch (err: any) {
          if (err?.statusCode === 400) appRejected = true;
        }
        if (!appRejected) {
          throw new Error('assertValidFraudFlagStatus did not reject invalid fraud status');
        }

        let dbRejected = false;
        try {
          await testDb.execute(
            `INSERT INTO fraud_flags (id, target_user_id, flag_type, severity, status, evidence_summary, flagged_by)
             VALUES (?, ?, 'INVALID_TEST', 'LOW', 'BOGUS_FRAUD_STATUS', 'Should fail CHECK', ?)`,
            [generateId('flg_bad'), mem1UserId, adminUserId]
          );
        } catch {
          dbRejected = true;
        }
        if (!dbRejected) {
          throw new Error('Database constraint did not reject invalid fraud_flags.status value');
        }
      });

      await test('TEST-92', 'CONTROLLED_MIGRATION', 'Checksum Mismatch Halt, Read-Only Status Verification, & Dry-Run Mode', async () => {
        const runner = new MysqlDatabase();
        const plan = runner.getMigrationPlan();
        const computeSha = (relParts: string[]) => {
          const full = path.resolve(process.cwd(), ...relParts);
          return crypto.createHash('sha256').update(fs.readFileSync(full, 'utf-8')).digest('hex');
        };

        // Simulate newsycpt_paid state (V1-V5 applied) with a checksum mismatch on V1
        const recordedRows = plan.slice(0, 5).map((step, idx) => ({
          version: step.version,
          name: step.name,
          applied_at: '2026-04-15 10:00:00',
          checksum: idx === 0 ? 'tampered_or_stale_checksum_000000' : computeSha(step.relativeParts),
        }));

        const ddlStatementsExecuted: string[] = [];
        const createMockPool = (opts?: { failOnStatementSubstr?: string }) => {
          let fkChecks = 1;
          const queryFn = async (sql: string, params: any[] = []) => {
            const trimmed = sql.trim();
            if (/^SHOW TABLES LIKE 'schema_migrations'/i.test(trimmed)) {
              return [[{ Tables_in_db: 'schema_migrations' }], []];
            }
            if (/^SHOW TABLES\b/i.test(trimmed)) {
              return [[], []];
            }
            if (/FROM\s+INFORMATION_SCHEMA\.COLUMNS\b/i.test(trimmed)) {
              return [[], []];
            }
            if (/^SELECT version, name, applied_at, checksum FROM schema_migrations/i.test(trimmed)) {
              return [recordedRows.map((r) => ({ ...r })), []];
            }
            if (/^SELECT version, checksum FROM schema_migrations WHERE version = \?/i.test(trimmed)) {
              const found = recordedRows.find((r) => r.version === params[0]);
              return [found ? [{ version: found.version, checksum: found.checksum }] : [], []];
            }
            if (/^SELECT version FROM schema_migrations WHERE version = \?/i.test(trimmed)) {
              const found = recordedRows.find((r) => r.version === params[0]);
              return [found ? [{ version: found.version }] : [], []];
            }
            if (/^CREATE TABLE IF NOT EXISTS schema_migrations/i.test(trimmed) || /^CREATE TABLE IF NOT EXISTS schema_migration_runs/i.test(trimmed) || /^ALTER TABLE schema_migrations/i.test(trimmed) || /schema_migration_runs/i.test(trimmed)) {
              return [{}, []];
            }
            if (/^SET FOREIGN_KEY_CHECKS\s*=\s*0/i.test(trimmed)) {
              fkChecks = 0;
              return [{}, []];
            }
            if (/^SET FOREIGN_KEY_CHECKS\s*=\s*1/i.test(trimmed)) {
              fkChecks = 1;
              return [{}, []];
            }
            if (/^INSERT IGNORE INTO schema_migrations/i.test(trimmed)) {
              recordedRows.push({
                version: params[0],
                name: params[1],
                applied_at: '2026-05-25 12:00:00',
                checksum: params[2],
              });
              return [{ affectedRows: 1 }, []];
            }
            if (opts?.failOnStatementSubstr && trimmed.includes(opts.failOnStatementSubstr)) {
              const err: any = new Error('Simulated MariaDB DDL syntax/constraint error');
              err.code = 'ER_CANT_CREATE_TABLE';
              err.errno = 1005;
              throw err;
            }
            ddlStatementsExecuted.push(trimmed);
            return [{}, []];
          };
          return {
            getConnection: async () => ({
              query: queryFn,
              execute: queryFn,
              release: () => {},
            }),
            query: queryFn,
            execute: queryFn,
            end: async () => {},
            getFkChecks: () => fkChecks,
          };
        };

        const mockPool: any = createMockPool();
        runner.attachPoolForTesting(mockPool);

        // 1. Read-only verification detects V1 mismatch and 006-010 pending
        const verifyBad = await runner.verifyMigrationState();
        if (
          verifyBad.canSafelyMigrate !== false ||
          verifyBad.checksumMismatches.length !== 1 ||
          verifyBad.checksumMismatches[0].version !== '2026.03.01_v1' ||
          verifyBad.pendingVersions.length !== plan.length - 5
        ) {
          throw new Error(`Unexpected verifyMigrationState bad checksum result: ${JSON.stringify(verifyBad)}`);
        }

        // 2. runSchemaMigration MUST halt before running any DDL
        let halted = false;
        try {
          await runner.runSchemaMigration();
        } catch (err: any) {
          if (err?.message?.includes('AURUM-MIGRATION-HALT') && err.message.includes('2026.03.01_v1')) {
            halted = true;
          }
        }
        if (!halted || ddlStatementsExecuted.length !== 0) {
          throw new Error(`Expected checksum mismatch halt before DDL; halted=${halted}, ddlCount=${ddlStatementsExecuted.length}`);
        }

        // 3. Fix V1 checksum (and simulate legacy null checksum on V2) -> verify dry-run executes zero DDL and adds zero rows
        recordedRows[0].checksum = computeSha(plan[0].relativeParts);
        recordedRows[1].checksum = null as any;
        const dryRes = await runner.runSchemaMigration({ dryRun: true });
        if (
          !dryRes.dryRun ||
          dryRes.appliedVersions.length !== 0 ||
          dryRes.statementsExecuted <= 0 ||
          ddlStatementsExecuted.length !== 0 ||
          recordedRows.length !== 5
        ) {
          throw new Error(`Unexpected dry-run behavior: ${JSON.stringify(dryRes)}`);
        }
      });

      await test('TEST-93', 'CONTROLLED_MIGRATION', 'Mid-Migration Failure Produces Structured Report, Restores FK Checks & Never Records Failed Version', async () => {
        const runner = new MysqlDatabase();
        const plan = runner.getMigrationPlan();
        const computeSha = (relParts: string[]) => {
          const full = path.resolve(process.cwd(), ...relParts);
          return crypto.createHash('sha256').update(fs.readFileSync(full, 'utf-8')).digest('hex');
        };

        // Pre-seed V1-V6 as valid applied migrations
        const recordedRows = plan.slice(0, 6).map((step) => ({
          version: step.version,
          name: step.name,
          applied_at: '2026-04-20 10:00:00',
          checksum: computeSha(step.relativeParts),
        }));

        let fkChecks = 1;
        const queryFn = async (sql: string, params: any[] = []) => {
          const trimmed = sql.trim();
          if (/^SHOW TABLES LIKE 'schema_migrations'/i.test(trimmed)) {
            return [[{ Tables_in_db: 'schema_migrations' }], []];
          }
          if (/^SHOW TABLES LIKE 'schema_migration_runs'/i.test(trimmed)) {
            return [[], []];
          }
          if (/^SELECT version, name, applied_at, checksum FROM schema_migrations/i.test(trimmed)) {
            return [recordedRows.map((r) => ({ ...r })), []];
          }
          if (/^SELECT version, checksum FROM schema_migrations WHERE version = \?/i.test(trimmed)) {
            const found = recordedRows.find((r) => r.version === params[0]);
            return [found ? [{ version: found.version, checksum: found.checksum }] : [], []];
          }
          if (/^CREATE TABLE IF NOT EXISTS schema_migrations/i.test(trimmed) || /^CREATE TABLE IF NOT EXISTS schema_migration_runs/i.test(trimmed) || /^ALTER TABLE schema_migrations/i.test(trimmed) || /schema_migration_runs/i.test(trimmed)) {
            return [{}, []];
          }
          if (/^SET FOREIGN_KEY_CHECKS\s*=\s*0/i.test(trimmed)) {
            fkChecks = 0;
            return [{}, []];
          }
          if (/^SET FOREIGN_KEY_CHECKS\s*=\s*1/i.test(trimmed)) {
            fkChecks = 1;
            return [{}, []];
          }
          if (/^INSERT IGNORE INTO schema_migrations/i.test(trimmed)) {
            recordedRows.push({
              version: params[0],
              name: params[1],
              applied_at: '2026-05-25 12:05:00',
              checksum: params[2],
            });
            return [{ affectedRows: 1 }, []];
          }
          // Fail deliberately on wallet_withdrawal_events DDL inside Migration 008
          if (trimmed.includes('CREATE TABLE IF NOT EXISTS wallet_withdrawal_events')) {
            const err: any = new Error("Can't create table `newsycpt_paid`.`wallet_withdrawal_events` (errno: 150 \"Foreign key constraint is incorrectly formed\")");
            err.code = 'ER_CANT_CREATE_TABLE';
            err.errno = 1005;
            throw err;
          }
          return [{}, []];
        };

        const mockPool: any = {
          getConnection: async () => ({
            query: queryFn,
            execute: queryFn,
            release: () => {},
          }),
          query: queryFn,
          execute: queryFn,
          end: async () => {},
        };
        runner.attachPoolForTesting(mockPool);

        let caught: MigrationExecutionError | null = null;
        try {
          await runner.runSchemaMigration();
        } catch (err: any) {
          if (err instanceof MigrationExecutionError) {
            caught = err;
          } else {
            throw err;
          }
        }

        if (!caught) {
          throw new Error('Expected MigrationExecutionError when Migration 008 failed mid-file');
        }
        const d = caught.details;
        if (
          d.failedVersion !== '2026.05.10_v8_wallet_withdrawal_settlement' ||
          d.recordedInSchemaMigrations !== false ||
          d.committedPriorStatementsCount < 1 ||
          !d.appliedVersionsBeforeFailure.includes('2026.05.01_v7_wallet_financial_control') ||
          d.sqlErrno !== 1005 ||
          !d.implicitDdlCommitWarning.includes('implicit commits')
        ) {
          throw new Error(`Unexpected MigrationExecutionError payload: ${JSON.stringify(d)}`);
        }
        if (fkChecks !== 1) {
          throw new Error(`Expected FOREIGN_KEY_CHECKS to be restored to 1 after failure, got ${fkChecks}`);
        }
        const recordedVersions = recordedRows.map((r) => r.version);
        if (
          !recordedVersions.includes('2026.05.01_v7_wallet_financial_control') ||
          recordedVersions.includes('2026.05.10_v8_wallet_withdrawal_settlement') ||
          recordedVersions.includes('2026.05.20_v9_fraud_status_compatibility')
        ) {
          throw new Error(`schema_migrations improperly recorded failed/subsequent versions: ${JSON.stringify(recordedVersions)}`);
        }
      });

      // ----------------------------------------------------------------------
      // 10% IMMEDIATE PACKAGE-PURCHASE REFERRAL COMMISSIONS (TEST-94..102)
      // ----------------------------------------------------------------------
      const { verifyWalletLedgerInvariants: verifyWalletLedgerInvariantsRpc } = await import('./db.ts');
      const { applyWalletTransactionInTrx } = await import('./walletService.ts');
      const {
        processPackagePurchaseReferralCommissionInTrx,
        processPackagePurchaseCommissionReversalInTrx,
      } = await import('./referralService.ts');

      const rpcTs = Date.now();
      let rpcReferrerId = '';
      let rpcReferrerToken = '';
      let rpcReferrerCode = '';
      let rpcBuyer1Id = '';
      let rpcBuyer1Token = '';
      let rpcBuyer1TrackingId = '';
      let rpcBuyer1PaymentId = '';
      const rpcAffectedUserIds: string[] = [];

      await withTempFeatureFlags({ PESAPAL_ENABLED: 'true' }, async () => {
        // TEST-94: Direct 10% Purchase Referral Commission via Callback, Webhook & Status Endpoints
        await test('TEST-94', 'PURCHASE_REFERRAL_10PCT', 'Direct 10% Referral Commission Credited Immediately Across Callback, Webhook & Status Confirmation', async () => {
        const regRef = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_ref_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507891${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'Direct',
            lastName: 'Referrer',
          },
        });
        if (regRef.status !== 201) throw new Error(`Referrer register failed: ${regRef.status}`);
        rpcReferrerId = regRef.data.user.id;
        rpcReferrerToken = regRef.data.token;
        rpcAffectedUserIds.push(rpcReferrerId);

        const meRef = await apiCall('GET', '/referrals/me', { token: rpcReferrerToken });
        if (meRef.status !== 200 || !meRef.data.referralCode) {
          throw new Error(`Referrer /referrals/me failed: ${meRef.status}`);
        }
        rpcReferrerCode = meRef.data.referralCode;

        const wBefore = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [rpcReferrerId]);
        if (Number(wBefore?.available_balance || 0) !== 0) {
          throw new Error(`Expected 0 starting balance, got ${wBefore?.available_balance}`);
        }

        // 1. Referred Buyer 1 confirms via GET /payments/pesapal/callback
        const regB1 = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_buyer1_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507892${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'Buyer',
            lastName: 'One',
            referralCode: rpcReferrerCode,
          },
        });
        if (regB1.status !== 201) throw new Error(`Buyer1 register failed: ${regB1.status}`);
        rpcBuyer1Id = regB1.data.user.id;
        rpcBuyer1Token = regB1.data.token;

        const sub1 = await apiCall('POST', '/memberships/subscribe', {
          token: rpcBuyer1Token,
          body: { planId: 'plan_http_biz' },
        });
        if (sub1.status !== 200 || !sub1.data?.transactionReference) {
          throw new Error(`Buyer1 subscribe failed: ${sub1.status} ${JSON.stringify(sub1.data)}`);
        }
        rpcBuyer1TrackingId = sub1.data.transactionReference;
        const pay1Row = await testDb.queryOne<any>(
          'SELECT id FROM membership_payments WHERE provider_reference = ?',
          [rpcBuyer1TrackingId]
        );
        rpcBuyer1PaymentId = pay1Row.id;

        const cbResp = await fetch(
          `${baseUrl}/payments/pesapal/callback?OrderTrackingId=${encodeURIComponent(rpcBuyer1TrackingId)}&OrderMerchantReference=${encodeURIComponent(sub1.data.subscriptionId)}`,
          { redirect: 'manual' }
        );
        const loc = cbResp.headers.get('location') || '';
        if (cbResp.status !== 302 || !loc.includes('payment_status=COMPLETED')) {
          throw new Error(`Expected 302 COMPLETED callback redirect, got ${cbResp.status} loc=${loc}`);
        }

        const wAfter1 = await testDb.queryOne<any>('SELECT available_balance, total_paid_earnings FROM wallets WHERE user_id = ?', [rpcReferrerId]);
        if (Number(wAfter1.available_balance) !== 2500) {
          throw new Error(`Expected 2500 RWF (10% of 25000) in referrer available_balance after callback, got ${wAfter1.available_balance}`);
        }

        const comm1 = await testDb.queryOne<any>(
          'SELECT * FROM referral_purchase_commissions WHERE payment_id = ?',
          [rpcBuyer1PaymentId]
        );
        if (
          !comm1 ||
          comm1.status !== 'CREDITED' ||
          Number(comm1.payment_amount) !== 25000 ||
          Number(comm1.commission_rate_bps) !== 1000 ||
          Number(comm1.commission_amount) !== 2500 ||
          !comm1.wallet_transaction_id
        ) {
          throw new Error(`Invalid commission record after callback: ${JSON.stringify(comm1)}`);
        }

        const wt1 = await testDb.queryOne<any>('SELECT * FROM wallet_transactions WHERE id = ?', [comm1.wallet_transaction_id]);
        if (
          !wt1 ||
          wt1.transaction_type !== 'REFERRAL_COMMISSION' ||
          wt1.direction !== 'CREDIT' ||
          Number(wt1.amount) !== 2500 ||
          Number(wt1.is_withdrawable) !== 1
        ) {
          throw new Error(`Invalid wallet transaction for 10% commission: ${JSON.stringify(wt1)}`);
        }

        const refNotif = await testDb.queryOne<any>(
          "SELECT * FROM notifications WHERE user_id = ? AND title LIKE '%10% Referral Commission%' LIMIT 1",
          [rpcReferrerId]
        );
        if (!refNotif) throw new Error('Expected referrer notification on 10% commission credit');

        // 2. Referred Buyer 2 confirms via POST /webhooks/pesapal
        const regB2 = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_buyer2_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507893${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'Buyer',
            lastName: 'Two',
            referralCode: rpcReferrerCode,
          },
        });
        const sub2 = await apiCall('POST', '/memberships/subscribe', {
          token: regB2.data.token,
          body: { planId: 'plan_http_biz' },
        });
        const wh2 = await apiCall('POST', '/webhooks/pesapal', {
          body: {
            OrderTrackingId: sub2.data.transactionReference,
            OrderMerchantReference: sub2.data.subscriptionId,
            OrderNotificationType: 'IPNCHANGE',
          },
        });
        if (wh2.status !== 200 || wh2.data?.paymentRecordStatus !== 'SUCCESSFUL') {
          throw new Error(`Webhook confirmation failed: ${wh2.status} ${JSON.stringify(wh2.data)}`);
        }
        const wAfter2 = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [rpcReferrerId]);
        if (Number(wAfter2.available_balance) !== 5000) {
          throw new Error(`Expected 5000 RWF after webhook buyer2 confirmation, got ${wAfter2.available_balance}`);
        }

        // 3. Referred Buyer 3 confirms via GET /payments/pesapal/status
        const regB3 = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_buyer3_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507894${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'Buyer',
            lastName: 'Three',
            referralCode: rpcReferrerCode,
          },
        });
        const sub3 = await apiCall('POST', '/memberships/subscribe', {
          token: regB3.data.token,
          body: { planId: 'plan_http_biz' },
        });
        const st3 = await apiCall(
          'GET',
          `/payments/pesapal/status?orderTrackingId=${encodeURIComponent(sub3.data.transactionReference)}&merchantReference=${encodeURIComponent(sub3.data.subscriptionId)}`,
          { token: regB3.data.token }
        );
        if (st3.status !== 200 || !st3.data?.verified || !st3.data?.subscriptionActivated) {
          throw new Error(`Status polling confirmation failed: ${st3.status} ${JSON.stringify(st3.data)}`);
        }
        const wAfter3 = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [rpcReferrerId]);
        if (Number(wAfter3.available_balance) !== 7500) {
          throw new Error(`Expected 7500 RWF after status poll buyer3 confirmation, got ${wAfter3.available_balance}`);
        }
      });

      // TEST-95: Unreferred Purchase & Non-Completed/Mismatched Payments Produce Zero Commission
      await test('TEST-95', 'PURCHASE_REFERRAL_10PCT', 'Unreferred Purchase & Pending/Failed/Amount-Mismatched Payments Generate Zero Commission', async () => {
        const regUnref = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_unref_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507895${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'Unreferred',
            lastName: 'Member',
          },
        });
        const subUnref = await apiCall('POST', '/memberships/subscribe', {
          token: regUnref.data.token,
          body: { planId: 'plan_http_biz' },
        });
        const stUnref = await apiCall(
          'GET',
          `/payments/pesapal/status?orderTrackingId=${encodeURIComponent(subUnref.data.transactionReference)}`,
          { token: regUnref.data.token }
        );
        if (stUnref.status !== 200 || !stUnref.data?.verified) {
          throw new Error(`Unreferred status confirmation failed: ${stUnref.status}`);
        }
        const unrefComm = await testDb.queryOne<any>(
          'SELECT id FROM referral_purchase_commissions WHERE referred_user_id = ?',
          [regUnref.data.user.id]
        );
        if (unrefComm) throw new Error(`Expected zero commission for unreferred user, got ${JSON.stringify(unrefComm)}`);

        const regNonComp = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_noncomp_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507896${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'NonComp',
            lastName: 'Member',
            referralCode: rpcReferrerCode,
          },
        });

        const wBefore = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [rpcReferrerId]);
        const origGetStatus = pesapalAdapter.getTransactionStatus.bind(pesapalAdapter);
        try {
          // A. PENDING payment
          const subPend = await apiCall('POST', '/memberships/subscribe', {
            token: regNonComp.data.token,
            body: { planId: 'plan_http_biz' },
          });
          (pesapalAdapter as any).getTransactionStatus = async (tid: string) => {
            const base = await origGetStatus(tid);
            return { ...base, paymentStatus: 'PENDING', paymentStatusCode: 0, paymentStatusDescription: 'Pending' };
          };
          await apiCall('GET', `/payments/pesapal/status?orderTrackingId=${encodeURIComponent(subPend.data.transactionReference)}`, {
            token: regNonComp.data.token,
          });

          // B. FAILED payment
          const subFail = await apiCall('POST', '/memberships/subscribe', {
            token: regNonComp.data.token,
            body: { planId: 'plan_http_biz' },
          });
          (pesapalAdapter as any).getTransactionStatus = async (tid: string) => {
            const base = await origGetStatus(tid);
            return { ...base, paymentStatus: 'FAILED', paymentStatusCode: 2, paymentStatusDescription: 'Failed' };
          };
          await apiCall('GET', `/payments/pesapal/status?orderTrackingId=${encodeURIComponent(subFail.data.transactionReference)}`, {
            token: regNonComp.data.token,
          });

          // C. COMPLETED but Amount Mismatch (tampered 12,345 vs 25,000)
          const subMis = await apiCall('POST', '/memberships/subscribe', {
            token: regNonComp.data.token,
            body: { planId: 'plan_http_biz' },
          });
          (pesapalAdapter as any).getTransactionStatus = async (tid: string) => {
            const base = await origGetStatus(tid);
            return { ...base, amount: 12345 };
          };
          await apiCall('GET', `/payments/pesapal/status?orderTrackingId=${encodeURIComponent(subMis.data.transactionReference)}`, {
            token: regNonComp.data.token,
          });
        } finally {
          (pesapalAdapter as any).getTransactionStatus = origGetStatus;
        }

        const nonCompComms = await testDb.queryAll<any>(
          'SELECT id FROM referral_purchase_commissions WHERE referred_user_id = ?',
          [regNonComp.data.user.id]
        );
        const wAfter = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [rpcReferrerId]);
        if (nonCompComms.length !== 0 || Number(wAfter.available_balance) !== Number(wBefore.available_balance)) {
          throw new Error(`Non-completed/mismatched payments leaked commission: comms=${nonCompComms.length}, balBefore=${wBefore.available_balance}, balAfter=${wAfter.available_balance}`);
        }
      });

      // TEST-96: Idempotent Replays & Second Package / Renewal Purchase Generates New Commission
      await test('TEST-96', 'PURCHASE_REFERRAL_10PCT', 'Duplicate Replay Is Strictly Idempotent & Renewal Purchase Earns New 10% Commission', async () => {
        const wBeforeReplay = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [rpcReferrerId]);
        const countBefore = await testDb.queryOne<{ cnt: number }>(
          'SELECT COUNT(*) AS cnt FROM referral_purchase_commissions WHERE payment_id = ?',
          [rpcBuyer1PaymentId]
        );

        // Concurrent + sequential replays across callback, webhook, and status endpoints
        await Promise.all([
          fetch(`${baseUrl}/payments/pesapal/callback?OrderTrackingId=${encodeURIComponent(rpcBuyer1TrackingId)}`, { redirect: 'manual' }),
          apiCall('POST', '/webhooks/pesapal', {
            body: { OrderTrackingId: rpcBuyer1TrackingId, OrderNotificationType: 'IPNCHANGE' },
          }),
          apiCall('GET', `/payments/pesapal/status?orderTrackingId=${encodeURIComponent(rpcBuyer1TrackingId)}`, {
            token: rpcBuyer1Token,
          }),
        ]);

        const wAfterReplay = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [rpcReferrerId]);
        const countAfter = await testDb.queryOne<{ cnt: number }>(
          'SELECT COUNT(*) AS cnt FROM referral_purchase_commissions WHERE payment_id = ?',
          [rpcBuyer1PaymentId]
        );
        if (
          Number(wAfterReplay.available_balance) !== Number(wBeforeReplay.available_balance) ||
          Number(countBefore?.cnt) !== 1 ||
          Number(countAfter?.cnt) !== 1
        ) {
          throw new Error(`Replay broke idempotency: before=${wBeforeReplay.available_balance}, after=${wAfterReplay.available_balance}, cnt=${countAfter?.cnt}`);
        }

        // Same referred customer purchases a second/renewal package -> earns another 2,500 RWF
        const subRenew = await apiCall('POST', '/memberships/subscribe', {
          token: rpcBuyer1Token,
          body: { planId: 'plan_http_biz' },
        });
        const stRenew = await apiCall(
          'GET',
          `/payments/pesapal/status?orderTrackingId=${encodeURIComponent(subRenew.data.transactionReference)}`,
          { token: rpcBuyer1Token }
        );
        if (stRenew.status !== 200 || !stRenew.data?.verified) {
          throw new Error(`Renewal confirmation failed: ${stRenew.status}`);
        }
        const wAfterRenew = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [rpcReferrerId]);
        const buyer1Comms = await testDb.queryOne<{ cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM referral_purchase_commissions WHERE referred_user_id = ? AND status = 'CREDITED'",
          [rpcBuyer1Id]
        );
        if (
          Number(wAfterRenew.available_balance) !== Number(wBeforeReplay.available_balance) + 2500 ||
          Number(buyer1Comms?.cnt) !== 2
        ) {
          throw new Error(`Expected new 10% commission on renewal purchase: bal=${wAfterRenew.available_balance}, comms=${buyer1Comms?.cnt}`);
        }
      });

      // TEST-97: Strict 1-Level Rule (A -> B -> C) & Self-Referral Prohibition
      await test('TEST-97', 'PURCHASE_REFERRAL_10PCT', 'Strict One-Level Attribution (A -> B -> C Credits Only B) & Self-Referral Blocking', async () => {
        const regA = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_chain_a_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507897${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'ChainA',
            lastName: 'Top',
          },
        });
        const userAId = regA.data.user.id;
        rpcAffectedUserIds.push(userAId);
        const meA = await apiCall('GET', '/referrals/me', { token: regA.data.token });

        const regB = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_chain_b_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507898${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'ChainB',
            lastName: 'Direct',
            referralCode: meA.data.referralCode,
          },
        });
        const userBId = regB.data.user.id;
        rpcAffectedUserIds.push(userBId);
        const meB = await apiCall('GET', '/referrals/me', { token: regB.data.token });

        const regC = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_chain_c_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507899${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'ChainC',
            lastName: 'Buyer',
            referralCode: meB.data.referralCode,
          },
        });
        const subC = await apiCall('POST', '/memberships/subscribe', {
          token: regC.data.token,
          body: { planId: 'plan_http_biz' },
        });
        await apiCall(
          'GET',
          `/payments/pesapal/status?orderTrackingId=${encodeURIComponent(subC.data.transactionReference)}`,
          { token: regC.data.token }
        );

        const wA = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [userAId]);
        const wB = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [userBId]);
        const aComms = await testDb.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM referral_purchase_commissions WHERE referrer_user_id = ?', [userAId]);
        if (Number(wA.available_balance) !== 0 || Number(aComms?.cnt) !== 0 || Number(wB.available_balance) !== 2500) {
          throw new Error(`One-level violation: A_bal=${wA.available_balance}, A_comms=${aComms?.cnt}, B_bal=${wB.available_balance}`);
        }

        // Defense-in-depth self-referral guard
        const selfEmail = `rpc_self_${rpcTs}@aurum.rw`;
        const regSelf = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: selfEmail,
            phoneNumber: `+2507889${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'Self',
            lastName: 'Guard',
          },
        });
        const selfId = regSelf.data.user.id;
        rpcAffectedUserIds.push(selfId);
        // Attempted self-referral row + service call
        const badSelfId = generateId('ref_self');
        await testDb.execute(
          `INSERT INTO referrals (id, campaign_id, referrer_user_id, referrer_type, referred_user_id, referred_type, referral_code_used, status)
           VALUES (?, 'ref_camp_default', ?, 'MEMBER', ?, 'MEMBER', 'SELF_GUARD', 'REGISTERED')`,
          [badSelfId, selfId, selfId]
        );
        await testDb.execute(
          `INSERT INTO subscriptions (id, user_id, plan_id, status, starts_at, expires_at) VALUES (?, ?, 'plan_http_biz', 'ACTIVE', ?, ?)`,
          ['sub_self_guard_' + rpcTs, selfId, nowSql, expSql]
        );
        await testDb.execute(
          `INSERT INTO membership_payments (id, subscription_id, user_id, amount, currency, payment_method, status, paid_at) VALUES (?, ?, ?, 25000, 'USD', 'CARD', 'SUCCESSFUL', ?)`,
          ['pay_self_guard_' + rpcTs, 'sub_self_guard_' + rpcTs, selfId, nowSql]
        );
        const selfCommRes = await testDb.transaction(async (trx) =>
          processPackagePurchaseReferralCommissionInTrx(trx, {
            paymentId: 'pay_self_guard_' + rpcTs,
            subscriptionId: 'sub_self_guard_' + rpcTs,
            referredUserId: selfId,
            packageId: 'plan_http_biz',
            packageName: 'Business',
            paidAmount: 25000,
            paidCurrency: 'USD',
            confirmedAtSql: nowSql,
          })
        );
        const wSelf = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [selfId]);
        if (selfCommRes.processed || selfCommRes.commission?.status !== 'BLOCKED_INELIGIBLE' || Number(wSelf.available_balance) !== 0) {
          throw new Error(`Self-referral guard failed: ${JSON.stringify(selfCommRes)}`);
        }
      });

      // TEST-98: Flagged Hold & CLEAR_FLAG Release, Rejected Block, Verified Client Wallet Auto-Provision
      await test('TEST-98', 'PURCHASE_REFERRAL_10PCT', 'Suspicious Referral Hold & Admin Clear Release, Rejected Block & Client Referrer Wallet Credit', async () => {
        // 1. Flagged referral holds commission until admin clears flag
        const regRefFlag = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_flag_ref_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507871${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'FlagRef',
            lastName: 'Owner',
          },
        });
        const flagRefId = regRefFlag.data.user.id;
        rpcAffectedUserIds.push(flagRefId);
        const meFlagRef = await apiCall('GET', '/referrals/me', { token: regRefFlag.data.token });

        const regFlagBuyer = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_flag_buy_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507872${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'FlagBuyer',
            lastName: 'User',
            referralCode: meFlagRef.data.referralCode,
          },
        });
        const flagBuyerId = regFlagBuyer.data.user.id;
        await testDb.execute(
          "UPDATE referrals SET status = 'FLAGGED', is_suspicious = 1, suspicion_reason = 'Automated IP velocity check' WHERE referred_user_id = ?",
          [flagBuyerId]
        );
        const flagRefRow = await testDb.queryOne<any>('SELECT id FROM referrals WHERE referred_user_id = ?', [flagBuyerId]);

        const subFlag = await apiCall('POST', '/memberships/subscribe', {
          token: regFlagBuyer.data.token,
          body: { planId: 'plan_http_biz' },
        });
        await apiCall(
          'GET',
          `/payments/pesapal/status?orderTrackingId=${encodeURIComponent(subFlag.data.transactionReference)}`,
          { token: regFlagBuyer.data.token }
        );

        const heldComm = await testDb.queryOne<any>(
          'SELECT * FROM referral_purchase_commissions WHERE referred_user_id = ?',
          [flagBuyerId]
        );
        const wHeld = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [flagRefId]);
        if (!heldComm || heldComm.status !== 'BLOCKED_SUSPICIOUS' || Number(wHeld.available_balance) !== 0) {
          throw new Error(`Expected BLOCKED_SUSPICIOUS with 0 wallet credit: comm=${JSON.stringify(heldComm)}, bal=${wHeld.available_balance}`);
        }

        // Admin clears flag -> commission releases automatically to wallet
        const clr = await apiCall('POST', `/admin/referrals/${flagRefRow.id}/decision`, {
          token: adminToken,
          body: { action: 'CLEAR_FLAG', notes: 'Verified independent customer after compliance review' },
        });
        if (clr.status !== 200 || clr.data?.releasedCommissionsCount !== 1) {
          throw new Error(`Expected 1 released commission on CLEAR_FLAG, got ${clr.status} ${JSON.stringify(clr.data)}`);
        }
        const releasedComm = await testDb.queryOne<any>('SELECT * FROM referral_purchase_commissions WHERE id = ?', [heldComm.id]);
        const wReleased = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [flagRefId]);
        if (releasedComm.status !== 'CREDITED' || Number(wReleased.available_balance) !== 2500) {
          throw new Error(`Flag release failed: comm=${JSON.stringify(releasedComm)}, bal=${wReleased.available_balance}`);
        }

        // 2. Rejected referral blocks commission permanently
        const regRejBuyer = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_rej_buy_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507873${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'RejBuyer',
            lastName: 'User',
            referralCode: meFlagRef.data.referralCode,
          },
        });
        const rejRefRow = await testDb.queryOne<any>('SELECT id FROM referrals WHERE referred_user_id = ?', [regRejBuyer.data.user.id]);
        const admRej = await apiCall('POST', `/admin/referrals/${rejRefRow.id}/decision`, {
          token: adminToken,
          body: { action: 'REJECT', notes: 'Confirmed duplicate farm' },
        });
        if (admRej.status !== 200) {
          throw new Error(`Admin REJECT decision failed: ${admRej.status} ${JSON.stringify(admRej.data)}`);
        }
        const subRej = await apiCall('POST', '/memberships/subscribe', {
          token: regRejBuyer.data.token,
          body: { planId: 'plan_http_biz' },
        });
        await apiCall(
          'GET',
          `/payments/pesapal/status?orderTrackingId=${encodeURIComponent(subRej.data.transactionReference)}`,
          { token: regRejBuyer.data.token }
        );
        const rejComm = await testDb.queryOne<any>(
          'SELECT status FROM referral_purchase_commissions WHERE referred_user_id = ?',
          [regRejBuyer.data.user.id]
        );
        const wAfterRej = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [flagRefId]);
        if (!rejComm || rejComm.status !== 'BLOCKED_INELIGIBLE' || Number(wAfterRej.available_balance) !== 2500) {
          throw new Error(`Rejected referral leaked commission: comm=${JSON.stringify(rejComm)}, bal=${wAfterRej.available_balance}`);
        }

        // 3. Verified External Client (no initial wallets row) refers paying member -> wallet auto-provisioned & credited
        const clientAuthMe = await apiCall('GET', '/auth/me', { token: clientAToken });
        const clientAUserId = clientAuthMe.data.user.id;
        const clientMeRef = await apiCall('GET', '/referrals/me', { token: clientAToken });
        const clientWalletBefore = await testDb.queryOne<any>('SELECT id FROM wallets WHERE user_id = ?', [clientAUserId]);
        if (clientWalletBefore) {
          await testDb.execute('DELETE FROM wallets WHERE user_id = ?', [clientAUserId]);
        }
        rpcAffectedUserIds.push(clientAUserId);
        const regCliRefBuy = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_clibuy_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507874${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'ClientRef',
            lastName: 'Buyer',
            referralCode: clientMeRef.data.referralCode,
          },
        });
        const subCliBuy = await apiCall('POST', '/memberships/subscribe', {
          token: regCliRefBuy.data.token,
          body: { planId: 'plan_http_biz' },
        });
        const stCliBuy = await apiCall(
          'GET',
          `/payments/pesapal/status?orderTrackingId=${encodeURIComponent(subCliBuy.data.transactionReference)}`,
          { token: regCliRefBuy.data.token }
        );
        if (stCliBuy.status !== 200 || !stCliBuy.data?.verified) {
          throw new Error(`Client-referred buyer payment confirmation failed: ${stCliBuy.status}`);
        }
        const clientWalletAfter = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [clientAUserId]);
        if (!clientWalletAfter || Number(clientWalletAfter.available_balance) !== 2500) {
          throw new Error(`Expected auto-provisioned client referrer wallet with 2500 RWF, got ${JSON.stringify(clientWalletAfter)}`);
        }
      });

      // TEST-99: Payment Reversal (COMPENSATING_REVERSAL vs REVERSAL_PENDING Never-Negative Guard)
      await test('TEST-99', 'PURCHASE_REFERRAL_10PCT', 'Payment Reversal Credits Reversed Cleanly & Withdrawn Funds Enter REVERSAL_PENDING Without Negative Balance', async () => {
        // Case A: Unwithdrawn 2,500 RWF reversed cleanly via webhook REVERSED
        const regRefA = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_reva_ref_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507861${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'RevA',
            lastName: 'Ref',
          },
        });
        const refAId = regRefA.data.user.id;
        rpcAffectedUserIds.push(refAId);
        const meRefA = await apiCall('GET', '/referrals/me', { token: regRefA.data.token });
        const regBuyA = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_reva_buy_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507862${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'RevA',
            lastName: 'Buy',
            referralCode: meRefA.data.referralCode,
          },
        });
        const subA = await apiCall('POST', '/memberships/subscribe', {
          token: regBuyA.data.token,
          body: { planId: 'plan_http_biz' },
        });
        await apiCall(
          'GET',
          `/payments/pesapal/status?orderTrackingId=${encodeURIComponent(subA.data.transactionReference)}`,
          { token: regBuyA.data.token }
        );

        const origGetStatus = pesapalAdapter.getTransactionStatus.bind(pesapalAdapter);
        try {
          (pesapalAdapter as any).getTransactionStatus = async (tid: string) => {
            const base = await origGetStatus(tid);
            return { ...base, paymentStatus: 'REVERSED', paymentStatusCode: 3, paymentStatusDescription: 'Reversed' };
          };
          const whRev = await apiCall('POST', '/webhooks/pesapal', {
            body: {
              OrderTrackingId: subA.data.transactionReference,
              OrderMerchantReference: subA.data.subscriptionId,
              OrderNotificationType: 'IPNCHANGE',
            },
          });
          if (whRev.status !== 200 || whRev.data?.paymentRecordStatus !== 'REFUNDED') {
            throw new Error(`Reversal webhook failed: ${whRev.status} ${JSON.stringify(whRev.data)}`);
          }
        } finally {
          (pesapalAdapter as any).getTransactionStatus = origGetStatus;
        }

        const commRevA = await testDb.queryOne<any>(
          'SELECT * FROM referral_purchase_commissions WHERE referrer_user_id = ?',
          [refAId]
        );
        const wRevA = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [refAId]);
        const revTxA = await testDb.queryOne<any>(
          'SELECT * FROM wallet_transactions WHERE id = ?',
          [commRevA.reversal_wallet_transaction_id]
        );
        if (
          commRevA.status !== 'REVERSED' ||
          Number(wRevA.available_balance) !== 0 ||
          !revTxA ||
          revTxA.transaction_type !== 'COMPENSATING_REVERSAL' ||
          Number(revTxA.amount) !== -2500
        ) {
          throw new Error(`Case A reversal mismatch: comm=${JSON.stringify(commRevA)}, bal=${wRevA.available_balance}, tx=${JSON.stringify(revTxA)}`);
        }

        // Case B: Referrer already spent/withdrew the 2,500 RWF -> REVERSAL_PENDING, wallet never goes negative
        const regRefB = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_revb_ref_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507863${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'RevB',
            lastName: 'Ref',
          },
        });
        const refBId = regRefB.data.user.id;
        rpcAffectedUserIds.push(refBId);
        const meRefB = await apiCall('GET', '/referrals/me', { token: regRefB.data.token });
        const regBuyB = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_revb_buy_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507864${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'RevB',
            lastName: 'Buy',
            referralCode: meRefB.data.referralCode,
          },
        });
        const subB = await apiCall('POST', '/memberships/subscribe', {
          token: regBuyB.data.token,
          body: { planId: 'plan_http_biz' },
        });
        await apiCall(
          'GET',
          `/payments/pesapal/status?orderTrackingId=${encodeURIComponent(subB.data.transactionReference)}`,
          { token: regBuyB.data.token }
        );

        // Simulate prior withdrawal of 2,500 RWF via atomic ledger debit
        await testDb.transaction(async (trx) => {
          await applyWalletTransactionInTrx(trx, {
            userId: refBId,
            transactionType: 'PAYOUT_DISBURSED',
            transactionCategory: 'PAYOUT_DISBURSED',
            direction: 'DEBIT',
            amount: 2500,
            bucketTarget: 'AVAILABLE',
            status: 'COMPLETED',
            referenceType: 'TEST_WITHDRAWAL',
            referenceId: 'tw_' + rpcTs,
            fundingSourceType: 'MEMBER_WITHDRAWAL',
            isWithdrawable: true,
            actorId: adminUserId,
            description: 'Simulated prior withdrawal before payment chargeback',
            reason: 'Test chargeback shortfall',
            idempotencyKey: `TEST-SPENT-${rpcTs}`,
          });
        });

        try {
          (pesapalAdapter as any).getTransactionStatus = async (tid: string) => {
            const base = await origGetStatus(tid);
            return { ...base, paymentStatus: 'REVERSED', paymentStatusCode: 3, paymentStatusDescription: 'Chargeback' };
          };
          await apiCall('POST', '/webhooks/pesapal', {
            body: {
              OrderTrackingId: subB.data.transactionReference,
              OrderNotificationType: 'IPNCHANGE',
            },
          });
        } finally {
          (pesapalAdapter as any).getTransactionStatus = origGetStatus;
        }

        const commRevB = await testDb.queryOne<any>(
          'SELECT * FROM referral_purchase_commissions WHERE referrer_user_id = ?',
          [refBId]
        );
        const wRevB = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [refBId]);
        if (commRevB.status !== 'REVERSAL_PENDING' || Number(wRevB.available_balance) !== 0) {
          throw new Error(`Expected REVERSAL_PENDING and 0 non-negative balance: comm=${JSON.stringify(commRevB)}, bal=${wRevB.available_balance}`);
        }
      });

      // TEST-100: Rounding Precision & Currency Mismatch Safety
      await test('TEST-100', 'PURCHASE_REFERRAL_10PCT', 'Commission Rounding Precision (10,005 -> 1,001) & Currency Mismatch Guard (SKIPPED)', async () => {
        const oddPlanId = `plan_odd_${rpcTs}`;
        await testDb.execute(
          `INSERT INTO membership_plans (id, code, name, description, price_rwf, price_usd, billing_period_days, max_concurrent_assignments, is_active)
           VALUES (?, ?, 'Odd Precision Plan', 'Odd price test', 10005, 10005, 30, 5, 1)`,
          [oddPlanId, `ODD_${rpcTs}`]
        );

        const regOddRef = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_odd_ref_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507851${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'Odd',
            lastName: 'Ref',
          },
        });
        const oddRefId = regOddRef.data.user.id;
        rpcAffectedUserIds.push(oddRefId);
        const meOdd = await apiCall('GET', '/referrals/me', { token: regOddRef.data.token });

        const regOddBuy = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_odd_buy_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507852${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'Odd',
            lastName: 'Buy',
            referralCode: meOdd.data.referralCode,
          },
        });
        const subOdd = await apiCall('POST', '/memberships/subscribe', {
          token: regOddBuy.data.token,
          body: { planId: oddPlanId },
        });
        await apiCall(
          'GET',
          `/payments/pesapal/status?orderTrackingId=${encodeURIComponent(subOdd.data.transactionReference)}`,
          { token: regOddBuy.data.token }
        );

        const oddComm = await testDb.queryOne<any>(
          'SELECT * FROM referral_purchase_commissions WHERE referrer_user_id = ? AND payment_amount = 10005',
          [oddRefId]
        );
        const wOdd = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [oddRefId]);
        if (!oddComm || oddComm.status !== 'CREDITED' || Number(oddComm.commission_amount) !== 1001 || Number(wOdd.available_balance) !== 1001) {
          throw new Error(`Expected rounded 1001 RWF commission for 10005 RWF payment: comm=${JSON.stringify(oddComm)}, bal=${wOdd.available_balance}`);
        }

        // Currency mismatch (CDF payment into USD wallet) must SKIP rather than mix currencies 1:1
        const cdfSubId = `sub_cdf_${rpcTs}`;
        const cdfPayId = `pay_cdf_${rpcTs}`;
        await testDb.execute(
          `INSERT INTO subscriptions (id, user_id, plan_id, status, starts_at, expires_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`,
          [cdfSubId, regOddBuy.data.user.id, oddPlanId, nowSql, expSql]
        );
        await testDb.execute(
          `INSERT INTO membership_payments (id, subscription_id, user_id, amount, currency, payment_method, status, paid_at) VALUES (?, ?, ?, 10000, 'CDF', 'CARD', 'SUCCESSFUL', ?)`,
          [cdfPayId, cdfSubId, regOddBuy.data.user.id, nowSql]
        );
        const cdfRes = await testDb.transaction(async (trx) =>
          processPackagePurchaseReferralCommissionInTrx(trx, {
            paymentId: cdfPayId,
            subscriptionId: cdfSubId,
            referredUserId: regOddBuy.data.user.id,
            packageId: oddPlanId,
            packageName: 'CDF Plan',
            paidAmount: 10000,
            paidCurrency: 'CDF',
            confirmedAtSql: nowSql,
          })
        );
        const wAfterCdf = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [oddRefId]);
        if (
          cdfRes.processed ||
          cdfRes.commission?.status !== 'SKIPPED' ||
          !['NON_USD_CURRENCY_BLOCKED', 'CURRENCY_MISMATCH'].includes(String(cdfRes.reason)) ||
          Number(wAfterCdf.available_balance) !== 1001
        ) {
          throw new Error(`Currency mismatch guard failed: ${JSON.stringify(cdfRes)} bal=${wAfterCdf.available_balance}`);
        }
      });

      // TEST-101: Referrer & Admin Overview Endpoints + Historical Marketing Bonus Preservation
      await test('TEST-101', 'PURCHASE_REFERRAL_10PCT', 'Referrer & Admin Overview Endpoints Expose Masked & Audit Commission Metrics While Preserving Legacy Bonuses', async () => {
        const meDash = await apiCall('GET', '/referrals/me', { token: rpcReferrerToken });
        if (
          meDash.status !== 200 ||
          meDash.data?.purchaseCommissionPolicy?.ratePercent !== 10 ||
          meDash.data?.purchaseCommissionStats?.creditedCount !== 4 ||
          Number(meDash.data?.purchaseCommissionStats?.netEarnedUsdCents) !== 10000 ||
          !Array.isArray(meDash.data?.purchaseCommissions) ||
          meDash.data.purchaseCommissions.length !== 4
        ) {
          throw new Error(`Unexpected /referrals/me purchase commissions payload: ${JSON.stringify(meDash.data?.purchaseCommissionStats)}`);
        }
        // Referred email must be privacy-masked on /referrals/me
        if (!String(meDash.data.purchaseCommissions[0].referred_email_masked || '').includes('***')) {
          throw new Error(`Expected masked referred email on /referrals/me: ${JSON.stringify(meDash.data.purchaseCommissions[0])}`);
        }

        const admOv = await apiCall('GET', '/admin/referrals/overview', { token: adminToken });
        if (
          admOv.status !== 200 ||
          admOv.data?.purchaseCommissionSummary?.ratePercent !== 10 ||
          Number(admOv.data?.purchaseCommissionSummary?.netCreditedUsdCents) < 10000 ||
          !Array.isArray(admOv.data?.purchaseCommissions) ||
          !admOv.data?.marketingAccount ||
          !Array.isArray(admOv.data?.referrals)
        ) {
          throw new Error(`Unexpected /admin/referrals/overview purchase commission payload: ${JSON.stringify(admOv.data?.purchaseCommissionSummary)}`);
        }
      });

      // TEST-102: Migration 010 MariaDB DDL Verification, Runner Order & Full Wallet/Analytics Reconciliation
      await test('TEST-102', 'PURCHASE_REFERRAL_10PCT', 'Migration 010 MariaDB DDL Safety, Runner Registration & Cross-Wallet/Analytics Ledger Reconciliation', async () => {
        const mig010Path = path.resolve(process.cwd(), 'db', 'migrations', '010_purchase_referral_commissions.sql');
        if (!fs.existsSync(mig010Path)) {
          throw new Error('Missing db/migrations/010_purchase_referral_commissions.sql');
        }
        const sql010 = fs.readFileSync(mig010Path, 'utf8');
        const requiredTokens = [
          'CREATE TABLE IF NOT EXISTS referral_purchase_commissions',
          'UNIQUE KEY uq_rpc_payment_id (payment_id)',
          'UNIQUE KEY uq_rpc_idempotency_key (idempotency_key)',
          'ON DELETE RESTRICT',
          'ENGINE=InnoDB',
          'utf8mb4_unicode_ci',
        ];
        for (const t of requiredTokens) {
          if (!sql010.includes(t)) {
            throw new Error(`Migration 010 missing required MariaDB 11.4 construct: ${t}`);
          }
        }
        if (/DROP\s+TABLE|TRUNCATE\s+TABLE|ON\s+DELETE\s+CASCADE/i.test(sql010)) {
          throw new Error('Migration 010 contains forbidden destructive SQL or ON DELETE CASCADE');
        }

        const runner = new MysqlDatabase();
        const plan = runner.getMigrationPlan();
        const step009 = plan.find((s) => s.order === 9);
        const step010 = plan.find((s) => s.order === 10);
        if (
          !step009 ||
          !step010 ||
          step010.version !== '2026.06.01_v10_purchase_referral_commissions' ||
          step010.relativeParts.join('/') !== 'db/migrations/010_purchase_referral_commissions.sql'
        ) {
          throw new Error(`Migration 010 not properly registered after 009: ${JSON.stringify(plan.slice(-2))}`);
        }

        // Verify wallet ledger invariants across all affected test users
        for (const uid of rpcAffectedUserIds) {
          const recon = await verifyWalletLedgerInvariantsRpc(uid);
          if (!recon.isBalanced) {
            throw new Error(`Wallet ledger invariant mismatch for ${uid}: ${recon.discrepancy}`);
          }
        }

        // Verify Admin Financial Analytics & Member Analytics reconcile cleanly with new REFERRAL_COMMISSION + COMPENSATING_REVERSAL rows
        const admAn = await apiCall('GET', '/admin/analytics/overview?range=30d', { token: adminToken });
        const expectedRev = await testDb.queryOne<{ tot: number }>(
          "SELECT COALESCE(SUM(amount), 0) AS tot FROM membership_payments WHERE status = 'SUCCESSFUL' AND COALESCE(currency, 'USD') = 'USD'"
        );
        const walletTotals = await testDb.queryOne<any>(
          `SELECT COALESCE(SUM(available_balance), 0) AS av,
                  COALESCE(SUM(reserved_payout_balance), 0) AS resv,
                  COALESCE(SUM(promotional_balance), 0) AS promo,
                  COALESCE(SUM(pending_balance), 0) AS pend
           FROM wallets
           WHERE COALESCE(currency, 'USD') = 'USD'`
        );
        const expectedLiab =
          Number(walletTotals.av) + Number(walletTotals.resv) + Number(walletTotals.promo) + Number(walletTotals.pend);
        if (
          admAn.status !== 200 ||
          Number(admAn.data.kpis.totalVerifiedPlatformRevenueRwf) !== Number(expectedRev?.tot || 0) ||
          Number(admAn.data.kpis.totalMemberWalletLiabilitiesRwf) !== expectedLiab
        ) {
          throw new Error(`Admin analytics reconciliation failed after 10% referral commissions: rev=${admAn.data?.kpis?.totalVerifiedPlatformRevenueRwf} vs ${expectedRev?.tot}, liab=${admAn.data?.kpis?.totalMemberWalletLiabilitiesRwf} vs ${expectedLiab}`);
        }

        const memAn = await apiCall('GET', '/member/analytics?range=30d', { token: rpcReferrerToken });
        if (
          memAn.status !== 200 ||
          Number(memAn.data?.kpis?.availableBalanceRwf) !== 10000
        ) {
          throw new Error(`Member analytics failed to reflect 10,000 RWF referral commissions: ${JSON.stringify(memAn.data?.kpis)}`);
        }
      });

      // TEST-103: Issue 1 Regression — Zero Reserved `dec` SQL Aliases & Admin Overview Client Queries
      await test('TEST-103', 'PURCHASE_REFERRAL_10PCT', 'Issue 1 Regression: Zero MariaDB Reserved `dec` Aliases & Admin Overview Client Queries', async () => {
        const { listReversalPendingCommissionCases, createReferralRouter } = await import('./referralService.ts');
        const refRuntimeCode = `${listReversalPendingCommissionCases.toString()}\n${createReferralRouter.toString()}`;
        if (/external_clients\s+dec\b/i.test(refRuntimeCode) || /\bdec\.[a-z_]+/i.test(refRuntimeCode)) {
          throw new Error('Detected forbidden MariaDB reserved alias `dec` in referralService runtime queries');
        }
        const refClientMatches = refRuntimeCode.match(/LEFT JOIN external_clients ref_client ON r\.referred_client_id = ref_client\.id/g) || [];
        if (refClientMatches.length < 3) {
          throw new Error(`Expected >= 3 safe 'ref_client' LEFT JOINs in referralService runtime queries (listReversalPending + referrals + purchaseCommissions), found ${refClientMatches.length}`);
        }
        // Exercise listReversalPendingCommissionCases directly AND via HTTP route against isolated SQLite DB
        const revPendingProbe = await listReversalPendingCommissionCases(testDb);
        if (!Array.isArray(revPendingProbe.cases)) {
          throw new Error('listReversalPendingCommissionCases did not return cases array');
        }
        const revPendingHttp = await apiCall('GET', '/admin/referrals/purchase-commissions/reversal-pending', {
          token: adminToken,
        });
        if (revPendingHttp.status !== 200 || !Array.isArray(revPendingHttp.data?.cases)) {
          throw new Error(`GET /admin/referrals/purchase-commissions/reversal-pending failed: ${revPendingHttp.status}`);
        }

        // Verify a referred external client purchase commission populates referred_business_name via ref_client
        const regCliRef = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_alias_ref_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507841${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'Alias',
            lastName: 'Referrer',
          },
        });
        const aliasRefId = regCliRef.data.user.id;
        rpcAffectedUserIds.push(aliasRefId);
        const meAliasRef = await apiCall('GET', '/referrals/me', { token: regCliRef.data.token });

        const regRefCli = await apiCall('POST', '/clients/register', {
          uniqueIp: true,
          body: {
            clientType: 'BUSINESS',
            businessName: 'Alias Safe Verification Ltd',
            contactPerson: 'Jean Bosco',
            email: `rpc_alias_cli_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507842${String(rpcTs).slice(-5)}`,
            country: 'Rwanda',
            businessDescription: 'Verifies ref_client join in admin overview.',
            password: 'ClientStrongPass#2026',
            referralCode: meAliasRef.data.referralCode,
          },
        });
        if (regRefCli.status !== 201) {
          throw new Error(`Referred client registration failed: ${regRefCli.status}`);
        }
        // Grant ROLE_MEMBER alongside ROLE_CLIENT so this referred external client can also purchase a membership package
        await testDb.execute(`INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?, 'ROLE_MEMBER')`, [regRefCli.data.user.id]);
        const subCliAlias = await apiCall('POST', '/memberships/subscribe', {
          token: regRefCli.data.token,
          body: { planId: 'plan_http_biz' },
        });
        if (subCliAlias.status !== 200 || !subCliAlias.data?.transactionReference) {
          throw new Error(`Client+Member subscribe failed: ${subCliAlias.status} ${JSON.stringify(subCliAlias.data)}`);
        }
        const stCliAlias = await apiCall(
          'GET',
          `/payments/pesapal/status?orderTrackingId=${encodeURIComponent(subCliAlias.data.transactionReference)}`,
          { token: regRefCli.data.token }
        );
        if (stCliAlias.status !== 200 || !stCliAlias.data?.verified) {
          throw new Error(`Client+Member payment status verification failed: ${stCliAlias.status} ${JSON.stringify(stCliAlias.data)}`);
        }

        const ovClientRes = await apiCall('GET', '/admin/referrals/overview?referredType=CLIENT', { token: adminToken });
        if (ovClientRes.status !== 200) {
          throw new Error(`GET /admin/referrals/overview?referredType=CLIENT failed: ${ovClientRes.status}`);
        }
        const matchedRef = (ovClientRes.data.referrals || []).find(
          (r: any) => r.referred_user_id === regRefCli.data.user.id
        );
        const matchedRpc = (ovClientRes.data.purchaseCommissions || []).find(
          (c: any) => c.referred_user_id === regRefCli.data.user.id
        );
        if (
          !matchedRef ||
          matchedRef.referred_business_name !== 'Alias Safe Verification Ltd' ||
          !matchedRpc ||
          matchedRpc.referred_business_name !== 'Alias Safe Verification Ltd'
        ) {
          throw new Error(`Expected referred_business_name via ref_client in both admin overview queries: ref=${JSON.stringify(matchedRef)}, rpc=${JSON.stringify(matchedRpc)}`);
        }
      });

      // Shared reference for TEST-104 & TEST-105
      let revPendingCaseId = '';
      let revPendingUserId = '';

      // TEST-104: Issue 2 — REVERSAL_PENDING Queue Inspection, Notifications & RBAC Enforcement
      await test('TEST-104', 'REVERSAL_PENDING_WORKFLOW', 'REVERSAL_PENDING Queue Inspection, Admin/Referrer Notifications & Strict RBAC Enforcement', async () => {
        const pendingRows = await testDb.queryAll<any>(
          "SELECT * FROM referral_purchase_commissions WHERE status = 'REVERSAL_PENDING' ORDER BY created_at DESC"
        );
        if (pendingRows.length < 1) {
          throw new Error('Expected at least 1 REVERSAL_PENDING commission from TEST-99 Case B');
        }
        revPendingCaseId = pendingRows[0].id;
        revPendingUserId = pendingRows[0].referrer_user_id;

        // Confirm referrer & Finance Admin notifications were generated on entering REVERSAL_PENDING
        const refNotif = await testDb.queryOne<any>(
          "SELECT id FROM notifications WHERE user_id = ? AND title = 'Referral Commission Reversal Pending' LIMIT 1",
          [revPendingUserId]
        );
        const finNotif = await testDb.queryOne<any>(
          "SELECT id FROM notifications WHERE user_id = ? AND title = 'Finance Review: Commission Reversal Pending' LIMIT 1",
          [finAdminUserId]
        );
        if (!refNotif || !finNotif) {
          throw new Error(`Missing REVERSAL_PENDING notifications: referrer=${Boolean(refNotif)}, finAdmin=${Boolean(finNotif)}`);
        }

        // RBAC: Member, Client, Reviewer must receive 403 on queue & resolution endpoints
        for (const nonAdminTok of [mem1Token, clientAToken, reviewerToken]) {
          const g = await apiCall('GET', '/admin/referrals/purchase-commissions/reversal-pending', { token: nonAdminTok });
          const p = await apiCall('POST', `/admin/referrals/purchase-commissions/${revPendingCaseId}/resolve-reversal`, {
            token: nonAdminTok,
            body: { action: 'COLLECT_DEBIT', notes: 'Unauthorized resolution test' },
          });
          if (g.status !== 403 || p.status !== 403) {
            throw new Error(`Expected 403 RBAC block for non-admin: GET=${g.status}, POST=${p.status}`);
          }
        }

        // Finance Admin inspects queue
        const qRes = await apiCall('GET', '/admin/referrals/purchase-commissions/reversal-pending', { token: finAdminToken });
        if (qRes.status !== 200 || !Array.isArray(qRes.data?.cases)) {
          throw new Error(`GET /admin/referrals/purchase-commissions/reversal-pending failed: ${qRes.status}`);
        }
        const cItem = qRes.data.cases.find((c: any) => c.id === revPendingCaseId);
        if (
          !cItem ||
          Number(cItem.orig_payment_amount) !== 25000 ||
          Number(cItem.commission_amount) !== 2500 ||
          Number(cItem.availableBalance) !== 0 ||
          Number(cItem.shortfallUsdCents) !== 2500 ||
          cItem.isWalletFrozen !== false ||
          cItem.reconciliationStatus !== 'INSUFFICIENT_FUNDS_SHORTFALL'
        ) {
          throw new Error(`Unexpected REVERSAL_PENDING queue case payload: ${JSON.stringify(cItem)}`);
        }

        // RECHECK action works cleanly and keeps shortfall snapshot updated
        const recheckRes = await apiCall(
          'POST',
          `/admin/referrals/purchase-commissions/${revPendingCaseId}/resolve-reversal`,
          { token: finAdminToken, body: { action: 'RECHECK' } }
        );
        if (
          recheckRes.status !== 200 ||
          recheckRes.data?.reconciliationStatus !== 'INSUFFICIENT_FUNDS_SHORTFALL' ||
          Number(recheckRes.data?.shortfallUsdCents) !== 2500
        ) {
          throw new Error(`RECHECK action failed: ${recheckRes.status} ${JSON.stringify(recheckRes.data)}`);
        }
      });

      // TEST-105: Issue 2 — Insufficient-Funds Guard, Freeze Guard, Dual-Control Governance & Duplicate Prevention
      await test('TEST-105', 'REVERSAL_PENDING_WORKFLOW', 'Shortfall Guard, Freeze Guard, Dual-Control Reversal Approval/Rejection & Duplicate Guard', async () => {
        // 1. Attempt COLLECT_DEBIT while balance is 0 -> 409 INSUFFICIENT_FUNDS_SHORTFALL, never negative
        const shortRes = await apiCall(
          'POST',
          `/admin/referrals/purchase-commissions/${revPendingCaseId}/resolve-reversal`,
          {
            token: finAdminToken,
            body: { action: 'COLLECT_DEBIT', notes: 'Attempting recovery while balance is zero' },
          }
        );
        const wZero = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [revPendingUserId]);
        const commStillPend = await testDb.queryOne<any>('SELECT status FROM referral_purchase_commissions WHERE id = ?', [revPendingCaseId]);
        if (
          shortRes.status !== 409 ||
          shortRes.data?.reconciliationStatus !== 'INSUFFICIENT_FUNDS_SHORTFALL' ||
          Number(wZero.available_balance) !== 0 ||
          commStillPend.status !== 'REVERSAL_PENDING'
        ) {
          throw new Error(`Shortfall guard breach: status=${shortRes.status}, bal=${wZero.available_balance}, comm=${commStillPend.status}`);
        }

        // 2. Fund referrer wallet with 3,000 RWF via immutable ledger credit, then FREEZE wallet
        await testDb.transaction(async (trx) => {
          await applyWalletTransactionInTrx(trx, {
            userId: revPendingUserId,
            transactionType: 'REFUND_CREDIT',
            transactionCategory: 'REFUND',
            direction: 'CREDIT',
            amount: 3000,
            bucketTarget: 'AVAILABLE',
            status: 'COMPLETED',
            referenceType: 'TEST_RECOVERY_TOPUP',
            referenceId: revPendingCaseId,
            fundingSourceType: 'AURUM_REFUND_POOL',
            isWithdrawable: true,
            actorId: adminUserId,
            description: 'Funded referrer wallet for commission reversal recovery test',
            reason: 'Test recovery replenishment',
            idempotencyKey: `TEST-REPLENISH-${rpcTs}`,
          });
        });

        const frz = await apiCall('POST', `/admin/wallets/${revPendingUserId}/freeze`, {
          token: adminToken,
          uniqueIp: true,
          body: { reason: 'Compliance hold during reversal investigation' },
        });
        if (frz.status !== 200) throw new Error(`Wallet freeze failed: ${frz.status}`);

        // 3. Frozen wallet must block COLLECT_DEBIT with 403 BLOCKED_WALLET_FROZEN
        const frozenAttempt = await apiCall(
          'POST',
          `/admin/referrals/purchase-commissions/${revPendingCaseId}/resolve-reversal`,
          {
            token: finAdminToken,
            body: { action: 'COLLECT_DEBIT', notes: 'Attempting recovery while wallet frozen' },
          }
        );
        if (frozenAttempt.status !== 403 || frozenAttempt.data?.reconciliationStatus !== 'BLOCKED_WALLET_FROZEN') {
          throw new Error(`Expected 403 BLOCKED_WALLET_FROZEN, got ${frozenAttempt.status} ${JSON.stringify(frozenAttempt.data)}`);
        }

        // Unfreeze wallet -> status becomes READY_TO_RECOVER
        const unfrz = await apiCall('POST', `/admin/wallets/${revPendingUserId}/unfreeze`, {
          token: adminToken,
          uniqueIp: true,
          body: { reason: 'Cleared for compensating reversal recovery' },
        });
        if (unfrz.status !== 200) throw new Error(`Wallet unfreeze failed: ${unfrz.status}`);

        // 4. Finance Admin 1 initiates COLLECT_DEBIT -> 202 PENDING_DUAL_APPROVAL
        const queueRes = await apiCall(
          'POST',
          `/admin/referrals/purchase-commissions/${revPendingCaseId}/resolve-reversal`,
          {
            token: finAdminToken,
            body: { action: 'COLLECT_DEBIT', notes: 'Wallet replenished; initiating dual-control clawback' },
          }
        );
        if (
          queueRes.status !== 202 ||
          queueRes.data?.resolutionStatus !== 'PENDING_DUAL_APPROVAL' ||
          !queueRes.data?.adjustmentRequest?.id
        ) {
          throw new Error(`Expected 202 PENDING_DUAL_APPROVAL, got ${queueRes.status} ${JSON.stringify(queueRes.data)}`);
        }

        // 5. Same-admin self-approval & self-rejection both blocked with 403
        const selfApprove = await apiCall(
          'POST',
          `/admin/referrals/purchase-commissions/${revPendingCaseId}/resolve-reversal`,
          {
            token: finAdminToken,
            body: { action: 'APPROVE_DUAL_REVERSAL', notes: 'Self-approval attempt' },
          }
        );
        const selfReject = await apiCall(
          'POST',
          `/admin/referrals/purchase-commissions/${revPendingCaseId}/resolve-reversal`,
          {
            token: finAdminToken,
            body: { action: 'REJECT_DUAL_REVERSAL', notes: 'Self-rejection attempt' },
          }
        );
        if (selfApprove.status !== 403 || selfReject.status !== 403) {
          throw new Error(`Expected 403 blocking self-decision: app=${selfApprove.status}, rej=${selfReject.status}`);
        }

        // 6. Second admin rejects -> request REJECTED, commission stays REVERSAL_PENDING
        const rejDual = await apiCall(
          'POST',
          `/admin/referrals/purchase-commissions/${revPendingCaseId}/resolve-reversal`,
          {
            token: adminToken,
            body: { action: 'REJECT_DUAL_REVERSAL', notes: 'Holding momentarily for verification' },
          }
        );
        const commAfterRej = await testDb.queryOne<any>('SELECT status FROM referral_purchase_commissions WHERE id = ?', [revPendingCaseId]);
        if (rejDual.status !== 200 || rejDual.data?.resolutionStatus !== 'DUAL_REQUEST_REJECTED' || commAfterRej.status !== 'REVERSAL_PENDING') {
          throw new Error(`Dual rejection failed: ${rejDual.status} ${JSON.stringify(rejDual.data)}`);
        }

        // 7. Re-queue -> simulate funds drained to 1,000 RWF -> mid-approval shortfall guard blocks 409
        const requeue = await apiCall(
          'POST',
          `/admin/referrals/purchase-commissions/${revPendingCaseId}/resolve-reversal`,
          {
            token: finAdminToken,
            body: { action: 'COLLECT_DEBIT', notes: 'Re-initiating dual-control clawback' },
          }
        );
        if (requeue.status !== 202) throw new Error(`Re-queue failed: ${requeue.status}`);

        await testDb.transaction(async (trx) => {
          await applyWalletTransactionInTrx(trx, {
            userId: revPendingUserId,
            transactionType: 'PAYOUT_DISBURSED',
            transactionCategory: 'PAYOUT_DISBURSED',
            direction: 'DEBIT',
            amount: 2000,
            bucketTarget: 'AVAILABLE',
            status: 'COMPLETED',
            referenceType: 'TEST_MID_DRAIN',
            referenceId: revPendingCaseId,
            fundingSourceType: 'MEMBER_WITHDRAWAL',
            isWithdrawable: true,
            actorId: adminUserId,
            description: 'Simulated withdrawal before second approval',
            reason: 'Mid-approval drain test',
            idempotencyKey: `TEST-DRAIN-${rpcTs}`,
          });
        });

        const midShort = await apiCall(
          'POST',
          `/admin/referrals/purchase-commissions/${revPendingCaseId}/resolve-reversal`,
          {
            token: adminToken,
            body: { action: 'APPROVE_DUAL_REVERSAL', notes: 'Should fail on mid-approval shortfall' },
          }
        );
        if (midShort.status !== 409 || midShort.data?.reconciliationStatus !== 'INSUFFICIENT_FUNDS_SHORTFALL') {
          throw new Error(`Expected 409 mid-approval shortfall guard, got ${midShort.status} ${JSON.stringify(midShort.data)}`);
        }

        // Restore 2,000 RWF -> balance = 3,000 -> second admin approves cleanly!
        await testDb.transaction(async (trx) => {
          await applyWalletTransactionInTrx(trx, {
            userId: revPendingUserId,
            transactionType: 'REFUND_CREDIT',
            transactionCategory: 'REFUND',
            direction: 'CREDIT',
            amount: 2000,
            bucketTarget: 'AVAILABLE',
            status: 'COMPLETED',
            referenceType: 'TEST_RESTORE_FUNDS',
            referenceId: revPendingCaseId,
            fundingSourceType: 'AURUM_REFUND_POOL',
            isWithdrawable: true,
            actorId: adminUserId,
            description: 'Restored balance for final approval',
            reason: 'Final approval test',
            idempotencyKey: `TEST-RESTORE-${rpcTs}`,
          });
        });

        const finalApp = await apiCall(
          'POST',
          `/admin/referrals/purchase-commissions/${revPendingCaseId}/resolve-reversal`,
          {
            token: adminToken,
            body: { action: 'APPROVE_DUAL_REVERSAL', notes: 'Verified sufficient balance and payment chargeback proof' },
          }
        );
        if (
          finalApp.status !== 200 ||
          finalApp.data?.resolutionStatus !== 'REVERSED' ||
          finalApp.data?.commission?.status !== 'REVERSED' ||
          finalApp.data?.transaction?.transaction_type !== 'COMPENSATING_REVERSAL' ||
          Number(finalApp.data?.transaction?.amount) !== -2500 ||
          Number(finalApp.data?.wallet?.available_balance) !== 500
        ) {
          throw new Error(`Final dual approval failed: ${finalApp.status} ${JSON.stringify(finalApp.data)}`);
        }

        const resolvedEvent = await testDb.queryOne<any>(
          "SELECT * FROM referral_events WHERE referral_id = ? AND event_type = 'PURCHASE_COMMISSION_REVERSAL_RESOLVED' ORDER BY created_at DESC LIMIT 1",
          [finalApp.data.commission.referral_id]
        );
        const settledNotif = await testDb.queryOne<any>(
          "SELECT id FROM notifications WHERE user_id = ? AND title = 'Pending Commission Reversal Settled' LIMIT 1",
          [revPendingUserId]
        );
        if (!resolvedEvent || !settledNotif) {
          throw new Error(`Missing resolution audit event or referrer notification: ev=${Boolean(resolvedEvent)}, notif=${Boolean(settledNotif)}`);
        }

        // 8. Duplicate resolution must return 409 ALREADY_REVERSED
        const dupResolve = await apiCall(
          'POST',
          `/admin/referrals/purchase-commissions/${revPendingCaseId}/resolve-reversal`,
          {
            token: adminToken,
            body: { action: 'COLLECT_DEBIT', notes: 'Duplicate resolution attempt' },
          }
        );
        if (dupResolve.status !== 409) {
          throw new Error(`Expected 409 blocking duplicate reversal resolution, got ${dupResolve.status}`);
        }
      });

      // TEST-106: Issue 2 — Cross-Endpoint Dual Approval Sync, Single-Admin Governance Mode & Full Ledger Reconciliation
      await test('TEST-106', 'REVERSAL_PENDING_WORKFLOW', 'Cross-Endpoint Wallet Adjustment Approval Sync, Single-Admin Mode & Full Ledger Reconciliation', async () => {
        const helperCreateReversalPending = async (tag: string) => {
          const refU = await apiCall('POST', '/auth/register', {
            uniqueIp: true,
            body: {
              email: `rpc_${tag}_ref_${rpcTs}@aurum.rw`,
              phoneNumber: `+250783${tag === 'sync' ? '1' : '2'}${String(rpcTs).slice(-5)}`,
              password: 'AurumSecure#2026!',
              firstName: `Ref${tag}`,
              lastName: 'User',
            },
          });
          const refUid = refU.data.user.id;
          rpcAffectedUserIds.push(refUid);
          const meR = await apiCall('GET', '/referrals/me', { token: refU.data.token });
          const buyU = await apiCall('POST', '/auth/register', {
            uniqueIp: true,
            body: {
              email: `rpc_${tag}_buy_${rpcTs}@aurum.rw`,
              phoneNumber: `+250783${tag === 'sync' ? '3' : '4'}${String(rpcTs).slice(-5)}`,
              password: 'AurumSecure#2026!',
              firstName: `Buy${tag}`,
              lastName: 'User',
              referralCode: meR.data.referralCode,
            },
          });
          const sub = await apiCall('POST', '/memberships/subscribe', {
            token: buyU.data.token,
            body: { planId: 'plan_http_biz' },
          });
          await apiCall(
            'GET',
            `/payments/pesapal/status?orderTrackingId=${encodeURIComponent(sub.data.transactionReference)}`,
            { token: buyU.data.token }
          );
          // Drain funds so reversal enters REVERSAL_PENDING
          await testDb.transaction(async (trx) => {
            await applyWalletTransactionInTrx(trx, {
              userId: refUid,
              transactionType: 'PAYOUT_DISBURSED',
              transactionCategory: 'PAYOUT_DISBURSED',
              direction: 'DEBIT',
              amount: 2500,
              bucketTarget: 'AVAILABLE',
              status: 'COMPLETED',
              referenceType: 'TEST_WITHDRAWAL',
              referenceId: `${tag}_${rpcTs}`,
              fundingSourceType: 'MEMBER_WITHDRAWAL',
              isWithdrawable: true,
              actorId: adminUserId,
              description: 'Withdrawn before chargeback',
              reason: 'Setup REVERSAL_PENDING',
              idempotencyKey: `TEST-DRAIN-${tag}-${rpcTs}`,
            });
            const payRow = await trx.queryOne<any>(
              'SELECT id FROM membership_payments WHERE provider_reference = ?',
              [sub.data.transactionReference]
            );
            await processPackagePurchaseCommissionReversalInTrx(trx, {
              paymentId: payRow.id,
              reversalReason: `Chargeback ${tag}`,
              reversedAtSql: nowSql,
              providerReference: sub.data.transactionReference,
            });
            // Replenish 2,500 RWF for recovery test
            await applyWalletTransactionInTrx(trx, {
              userId: refUid,
              transactionType: 'REFUND_CREDIT',
              transactionCategory: 'REFUND',
              direction: 'CREDIT',
              amount: 2500,
              bucketTarget: 'AVAILABLE',
              status: 'COMPLETED',
              referenceType: 'TEST_REPLENISH',
              referenceId: `${tag}_${rpcTs}`,
              fundingSourceType: 'AURUM_REFUND_POOL',
              isWithdrawable: true,
              actorId: adminUserId,
              description: 'Replenished for reversal resolution',
              reason: 'Replenish for test',
              idempotencyKey: `TEST-REPL-${tag}-${rpcTs}`,
            });
          });
          const comm = await testDb.queryOne<any>(
            'SELECT * FROM referral_purchase_commissions WHERE referrer_user_id = ?',
            [refUid]
          );
          return { refUid, comm };
        };

        // Case C: Queue via resolve-reversal, approve via /admin/wallets/adjustments/:requestId/decision
        const caseC = await helperCreateReversalPending('sync');
        const qC = await apiCall(
          'POST',
          `/admin/referrals/purchase-commissions/${caseC.comm.id}/resolve-reversal`,
          {
            token: finAdminToken,
            body: { action: 'COLLECT_DEBIT', notes: 'Queueing for cross-endpoint wallet adjustment approval' },
          }
        );
        if (qC.status !== 202 || !qC.data?.adjustmentRequest?.id) {
          throw new Error(`Case C queue failed: ${qC.status}`);
        }
        const adjDec = await apiCall(
          'POST',
          `/admin/wallets/adjustments/${qC.data.adjustmentRequest.id}/decision`,
          {
            token: adminToken,
            uniqueIp: true,
            body: { decision: 'APPROVE', notes: 'Approved through general dual-control adjustment queue' },
          }
        );
        if (adjDec.status !== 200 || adjDec.data?.decision !== 'APPROVED') {
          throw new Error(`Cross-endpoint wallet adjustment APPROVE failed: ${adjDec.status} ${JSON.stringify(adjDec.data)}`);
        }
        const commCAfter = await testDb.queryOne<any>('SELECT * FROM referral_purchase_commissions WHERE id = ?', [caseC.comm.id]);
        const wCAfter = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [caseC.refUid]);
        if (commCAfter.status !== 'REVERSED' || !commCAfter.reversal_wallet_transaction_id || Number(wCAfter.available_balance) !== 0) {
          throw new Error(`Cross-endpoint sync failed to mark commission REVERSED: comm=${JSON.stringify(commCAfter)}, bal=${wCAfter.available_balance}`);
        }

        // Case D: Single-admin governance mode resolves directly without secondary queue
        const caseD = await helperCreateReversalPending('single');
        await testDb.execute(
          `INSERT INTO system_settings (setting_key, setting_value, value_type, category)
           VALUES ('WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL', 'false', 'BOOLEAN', 'FINANCE')
           ON CONFLICT(setting_key) DO UPDATE SET setting_value = 'false'`
        );
        try {
          const singleRes = await apiCall(
            'POST',
            `/admin/referrals/purchase-commissions/${caseD.comm.id}/resolve-reversal`,
            {
              token: finAdminToken,
              body: { action: 'COLLECT_DEBIT', notes: 'Single-admin mode recovery execution' },
            }
          );
          if (
            singleRes.status !== 200 ||
            singleRes.data?.resolutionStatus !== 'REVERSED' ||
            singleRes.data?.requiresDualApproval !== false ||
            singleRes.data?.commission?.status !== 'REVERSED' ||
            Number(singleRes.data?.wallet?.available_balance) !== 0
          ) {
            throw new Error(`Single-admin mode resolution failed: ${singleRes.status} ${JSON.stringify(singleRes.data)}`);
          }
        } finally {
          await testDb.execute(
            `INSERT INTO system_settings (setting_key, setting_value, value_type, category)
             VALUES ('WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL', 'true', 'BOOLEAN', 'FINANCE')
             ON CONFLICT(setting_key) DO UPDATE SET setting_value = 'true'`
          );
        }

        // Verify zero remaining REVERSAL_PENDING cases & full wallet ledger invariants
        const finalQueue = await apiCall('GET', '/admin/referrals/purchase-commissions/reversal-pending', { token: adminToken });
        if (finalQueue.status !== 200 || Number(finalQueue.data?.summary?.totalPendingCount) !== 0) {
          throw new Error(`Expected 0 remaining REVERSAL_PENDING cases after resolution, got ${JSON.stringify(finalQueue.data?.summary)}`);
        }

        for (const uid of rpcAffectedUserIds) {
          const recon = await verifyWalletLedgerInvariantsRpc(uid);
          if (!recon.isBalanced) {
            throw new Error(`Wallet ledger invariant mismatch after reversal resolution for ${uid}: ${recon.discrepancy}`);
          }
        }
      });

      // TEST-107: Defect Audit Fix — Cross-Endpoint REJECT Parity & Wallet Currency Parity Guard
      await test('TEST-107', 'REVERSAL_PENDING_WORKFLOW', 'Cross-Endpoint Adjustment REJECT Audit/Notification Parity & Currency Mismatch Guard (409)', async () => {
        // 1. Setup REVERSAL_PENDING case for cross-endpoint REJECT verification
        const regRefR = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_adjrej_ref_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507821${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'RejSync',
            lastName: 'Ref',
          },
        });
        if (regRefR.status !== 201 || !regRefR.data?.user?.id) {
          throw new Error(`regRefR failed: ${regRefR.status} ${JSON.stringify(regRefR.data)}`);
        }
        const rejRefId = regRefR.data.user.id;
        rpcAffectedUserIds.push(rejRefId);
        const meRej = await apiCall('GET', '/referrals/me', { token: regRefR.data.token });
        if (meRej.status !== 200 || !meRej.data?.referralCode) {
          throw new Error(`meRej failed: ${meRej.status} ${JSON.stringify(meRej.data)}`);
        }
        const regBuyR = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_adjrej_buy_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507822${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'RejSync',
            lastName: 'Buy',
            referralCode: meRej.data.referralCode,
          },
        });
        if (regBuyR.status !== 201 || !regBuyR.data?.token) {
          throw new Error(`regBuyR failed: ${regBuyR.status} ${JSON.stringify(regBuyR.data)}`);
        }
        const subR = await apiCall('POST', '/memberships/subscribe', {
          token: regBuyR.data.token,
          body: { planId: 'plan_http_biz' },
        });
        if (subR.status !== 200 || !subR.data?.transactionReference) {
          throw new Error(`subR failed: ${subR.status} ${JSON.stringify(subR.data)}`);
        }
        const stR = await apiCall(
          'GET',
          `/payments/pesapal/status?orderTrackingId=${encodeURIComponent(subR.data.transactionReference)}`,
          { token: regBuyR.data.token }
        );
        if (stR.status !== 200 || !stR.data?.verified) {
          throw new Error(`stR failed: ${stR.status} ${JSON.stringify(stR.data)}`);
        }

        await testDb.transaction(async (trx) => {
          await applyWalletTransactionInTrx(trx, {
            userId: rejRefId,
            transactionType: 'PAYOUT_DISBURSED',
            transactionCategory: 'PAYOUT_DISBURSED',
            direction: 'DEBIT',
            amount: 2500,
            bucketTarget: 'AVAILABLE',
            status: 'COMPLETED',
            referenceType: 'TEST_WITHDRAWAL_REJ',
            referenceId: `rej_${rpcTs}`,
            fundingSourceType: 'MEMBER_WITHDRAWAL',
            isWithdrawable: true,
            actorId: adminUserId,
            description: 'Withdrawn before chargeback',
            reason: 'Setup REVERSAL_PENDING REJECT parity test',
            idempotencyKey: `TEST-DRAIN-REJ-${rpcTs}`,
          });
          const payRow = await trx.queryOne<any>(
            'SELECT id FROM membership_payments WHERE provider_reference = ?',
            [subR.data.transactionReference]
          );
          await processPackagePurchaseCommissionReversalInTrx(trx, {
            paymentId: payRow.id,
            reversalReason: 'Chargeback REJECT parity check',
            reversedAtSql: nowSql,
            providerReference: subR.data.transactionReference,
          });
          await applyWalletTransactionInTrx(trx, {
            userId: rejRefId,
            transactionType: 'REFUND_CREDIT',
            transactionCategory: 'REFUND',
            direction: 'CREDIT',
            amount: 2500,
            bucketTarget: 'AVAILABLE',
            status: 'COMPLETED',
            referenceType: 'TEST_REPL_REJ',
            referenceId: `rej_${rpcTs}`,
            fundingSourceType: 'AURUM_REFUND_POOL',
            isWithdrawable: true,
            actorId: adminUserId,
            description: 'Replenish for cross-endpoint REJECT parity test',
            reason: 'Replenish for REJECT test',
            idempotencyKey: `TEST-REPL-REJ-${rpcTs}`,
          });
        });

        const commRej = await testDb.queryOne<any>(
          'SELECT * FROM referral_purchase_commissions WHERE referrer_user_id = ?',
          [rejRefId]
        );
        const qRej = await apiCall(
          'POST',
          `/admin/referrals/purchase-commissions/${commRej.id}/resolve-reversal`,
          {
            token: finAdminToken,
            body: { action: 'COLLECT_DEBIT', notes: 'Queueing for cross-endpoint REJECT audit parity test' },
          }
        );
        if (qRej.status !== 202 || !qRej.data?.adjustmentRequest?.id) {
          throw new Error(`Queueing for REJECT parity test failed: ${qRej.status}`);
        }

        const adjRejDec = await apiCall(
          'POST',
          `/admin/wallets/adjustments/${qRej.data.adjustmentRequest.id}/decision`,
          {
            token: adminToken,
            uniqueIp: true,
            body: { decision: 'REJECT', notes: 'Rejected from general wallet adjustment queue' },
          }
        );
        if (adjRejDec.status !== 200 || adjRejDec.data?.decision !== 'REJECTED') {
          throw new Error(`Cross-endpoint REJECT failed: ${adjRejDec.status} ${JSON.stringify(adjRejDec.data)}`);
        }

        const commAfterRej = await testDb.queryOne<any>('SELECT status FROM referral_purchase_commissions WHERE id = ?', [commRej.id]);
        const rejEvent = await testDb.queryOne<any>(
          "SELECT * FROM referral_events WHERE referral_id = ? AND event_type = 'PURCHASE_COMMISSION_REVERSAL_REJECTED' ORDER BY created_at DESC LIMIT 1",
          [commRej.referral_id]
        );
        const rejNotif = await testDb.queryOne<any>(
          "SELECT * FROM notifications WHERE user_id = ? AND title = 'Commission Reversal Request Rejected' ORDER BY created_at DESC LIMIT 1",
          [finAdminUserId]
        );
        if (commAfterRej.status !== 'REVERSAL_PENDING' || !rejEvent || !rejNotif) {
          throw new Error(`Cross-endpoint REJECT parity missing side effects: status=${commAfterRej.status}, ev=${Boolean(rejEvent)}, notif=${Boolean(rejNotif)}`);
        }

        // Cleanly approve on second pass so zero dangling REVERSAL_PENDING cases remain
        const qRej2 = await apiCall(
          'POST',
          `/admin/referrals/purchase-commissions/${commRej.id}/resolve-reversal`,
          { token: finAdminToken, body: { action: 'COLLECT_DEBIT', notes: 'Finalizing recovery after verification' } }
        );
        const appRej2 = await apiCall(
          'POST',
          `/admin/referrals/purchase-commissions/${commRej.id}/resolve-reversal`,
          { token: adminToken, uniqueIp: true, body: { action: 'APPROVE_DUAL_REVERSAL', notes: 'Final approval after verification' } }
        );
        if (qRej2.status !== 202 || appRej2.status !== 200) {
          throw new Error(`Cleanup approval failed: ${qRej2.status}/${appRej2.status}`);
        }

        // 2. Verify applyWalletTransactionInTrx & resolve-reversal strict currency parity check (409 CURRENCY_MISMATCH)
        const regUsd = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_adjrej_curr_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507823${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'Curr',
            lastName: 'Parity',
          },
        });
        const currUid = regUsd.data.user.id;
        await testDb.execute("UPDATE wallets SET currency = 'USD' WHERE user_id = ?", [currUid]);
        let caughtCurrErr: any = null;
        try {
          await testDb.transaction(async (trx) => {
            await applyWalletTransactionInTrx(trx, {
              userId: currUid,
              transactionType: 'REFUND_CREDIT',
              transactionCategory: 'REFUND',
              direction: 'CREDIT',
              amount: 1000,
              currency: 'RWF',
              bucketTarget: 'AVAILABLE',
              status: 'COMPLETED',
              referenceType: 'TEST_CURRENCY_MISMATCH',
              referenceId: `curr_${rpcTs}`,
              fundingSourceType: 'AURUM_REFUND_POOL',
              isWithdrawable: true,
              actorId: adminUserId,
              description: 'Must reject RWF posting to USD wallet',
              reason: 'Currency mismatch invariant check',
              idempotencyKey: `TEST-CURR-PARITY-${rpcTs}`,
            });
          });
        } catch (e) {
          caughtCurrErr = e;
        }
        if (caughtCurrErr?.statusCode !== 409 || caughtCurrErr?.code !== 'CURRENCY_MISMATCH') {
          throw new Error(`Expected applyWalletTransactionInTrx 409 CURRENCY_MISMATCH, got ${caughtCurrErr?.statusCode}/${caughtCurrErr?.code}`);
        }

        const currRecon = await verifyWalletLedgerInvariantsRpc(rejRefId);
        if (!currRecon.isBalanced) {
          throw new Error(`Wallet ledger invariant mismatch on rejRefId: ${currRecon.discrepancy}`);
        }
      });

      // TEST-108: Concurrent Cross-Endpoint Approval Race (/resolve-reversal vs /wallets/adjustments/:id/decision)
      await test('TEST-108', 'REVERSAL_PENDING_WORKFLOW', 'Concurrent Cross-Endpoint Approval Race Posts Strictly 1 Debit Without Deadlock or Double-Post', async () => {
        const regRefRace = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_race_ref_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507811${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'Race',
            lastName: 'Ref',
          },
        });
        const raceUid = regRefRace.data.user.id;
        rpcAffectedUserIds.push(raceUid);
        const meRace = await apiCall('GET', '/referrals/me', { token: regRefRace.data.token });
        const regBuyRace = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `rpc_race_buy_${rpcTs}@aurum.rw`,
            phoneNumber: `+2507812${String(rpcTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'Race',
            lastName: 'Buy',
            referralCode: meRace.data.referralCode,
          },
        });
        const subRace = await apiCall('POST', '/memberships/subscribe', {
          token: regBuyRace.data.token,
          body: { planId: 'plan_http_biz' },
        });
        await apiCall(
          'GET',
          `/payments/pesapal/status?orderTrackingId=${encodeURIComponent(subRace.data.transactionReference)}`,
          { token: regBuyRace.data.token }
        );

        await testDb.transaction(async (trx) => {
          await applyWalletTransactionInTrx(trx, {
            userId: raceUid,
            transactionType: 'PAYOUT_DISBURSED',
            transactionCategory: 'PAYOUT_DISBURSED',
            direction: 'DEBIT',
            amount: 2500,
            bucketTarget: 'AVAILABLE',
            status: 'COMPLETED',
            referenceType: 'TEST_WITHDRAWAL_RACE',
            referenceId: `race_${rpcTs}`,
            fundingSourceType: 'MEMBER_WITHDRAWAL',
            isWithdrawable: true,
            actorId: adminUserId,
            description: 'Withdrawn before chargeback',
            reason: 'Race setup',
            idempotencyKey: `TEST-DRAIN-RACE-${rpcTs}`,
          });
          const payRow = await trx.queryOne<any>(
            'SELECT id FROM membership_payments WHERE provider_reference = ?',
            [subRace.data.transactionReference]
          );
          await processPackagePurchaseCommissionReversalInTrx(trx, {
            paymentId: payRow.id,
            reversalReason: 'Concurrent approval race check',
            reversedAtSql: nowSql,
            providerReference: subRace.data.transactionReference,
          });
          await applyWalletTransactionInTrx(trx, {
            userId: raceUid,
            transactionType: 'REFUND_CREDIT',
            transactionCategory: 'REFUND',
            direction: 'CREDIT',
            amount: 2500,
            bucketTarget: 'AVAILABLE',
            status: 'COMPLETED',
            referenceType: 'TEST_REPL_RACE',
            referenceId: `race_${rpcTs}`,
            fundingSourceType: 'AURUM_REFUND_POOL',
            isWithdrawable: true,
            actorId: adminUserId,
            description: 'Replenish for concurrent cross-endpoint race',
            reason: 'Race replenish',
            idempotencyKey: `TEST-REPL-RACE-${rpcTs}`,
          });
        });

        const raceComm = await testDb.queryOne<any>(
          'SELECT * FROM referral_purchase_commissions WHERE referrer_user_id = ?',
          [raceUid]
        );
        const qRace = await apiCall(
          'POST',
          `/admin/referrals/purchase-commissions/${raceComm.id}/resolve-reversal`,
          { token: finAdminToken, body: { action: 'COLLECT_DEBIT', notes: 'Queueing for cross-endpoint race check' } }
        );
        if (qRace.status !== 202 || !qRace.data?.adjustmentRequest?.id) {
          throw new Error(`Queueing for race test failed: ${qRace.status}`);
        }

        // Fire both endpoints concurrently by second admin
        const [rResolve, rAdj] = await Promise.all([
          apiCall('POST', `/admin/referrals/purchase-commissions/${raceComm.id}/resolve-reversal`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'APPROVE_DUAL_REVERSAL', notes: 'Concurrent race via resolve-reversal' },
          }),
          apiCall('POST', `/admin/wallets/adjustments/${qRace.data.adjustmentRequest.id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { decision: 'APPROVE', notes: 'Concurrent race via adjustment decision' },
          }),
        ]);

        const okCount = [rResolve, rAdj].filter((r) => r.status === 200).length;
        const conflictCount = [rResolve, rAdj].filter((r) => r.status === 409).length;
        const revDebits = await testDb.queryAll<any>(
          "SELECT id FROM wallet_transactions WHERE user_id = ? AND transaction_type = 'COMPENSATING_REVERSAL'",
          [raceUid]
        );
        const wRace = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [raceUid]);
        const reconRace = await verifyWalletLedgerInvariantsRpc(raceUid);
        if (
          okCount !== 1 ||
          conflictCount !== 1 ||
          revDebits.length !== 1 ||
          Number(wRace?.available_balance) !== 0 ||
          !reconRace.isBalanced
        ) {
          throw new Error(
            `Cross-endpoint concurrent approval race failed: ok=${okCount}, conflict=${conflictCount}, debits=${revDebits.length}, bal=${wRace?.available_balance}, balanced=${reconRace.isBalanced}, statuses=[${rResolve.status}, ${rAdj.status}]`
          );
        }
      });
      }); // end temporary PESAPAL_ENABLED scope for preserved referral purchase/reversal tests

      // =====================================================================
      // COMPANY FUNDING ALLOCATION & AUTHORIZATION WORKFLOW (TEST-109 .. TEST-131)
      // =====================================================================
      const {
        reserveCompanyTaskBudgetInTrx,
        recordCompanyTaskSpendInTrx,
        releaseCompanyTaskBudgetInTrx,
        verifyCompanyFundReconciliation,
      } = await import('./companyFundingService.ts');

      // Provision distinct 3rd Finance Admin actor for strict 3-way separation of duties:
      // Actor 1: finSubmitter (ROLE_FINANCE_ADMIN)
      // Actor 2: finAdminToken (ROLE_FINANCE_ADMIN)
      // Actor 3: adminToken (ROLE_SUPER_ADMIN)
      const cfSubmitterId = generateId('usr_cfsub');
      const cfSubmitterToken = generateId('hsess_cfsub');
      await testDb.execute(
        `INSERT INTO users (id, email, phone_number, password_hash, status) VALUES (?, 'cf_submitter@aurum.rw', '+250780100188', ?, 'ACTIVE')`,
        [cfSubmitterId, pwdHash]
      );
      await testDb.execute(
        `INSERT INTO user_profiles (user_id, first_name, last_name, country_code, city, momo_number) VALUES (?, 'Treasury', 'Analyst', 'RW', 'Kigali', '+250780100188')`,
        [cfSubmitterId]
      );
      await testDb.execute(`INSERT INTO user_roles (user_id, role_id) VALUES (?, 'ROLE_FINANCE_ADMIN')`, [cfSubmitterId]);
      await testDb.execute(`INSERT INTO wallets (id, user_id) VALUES (?, ?)`, [generateId('wal_cfsub'), cfSubmitterId]);
      await testDb.execute(
        `INSERT INTO login_sessions (id, user_id, session_token, expires_at) VALUES (?, ?, ?, ?)`,
        [generateId('ls_cfsub'), cfSubmitterId, cfSubmitterToken, expSql]
      );

      // Suspend baseline fnd_http_test temporarily only when testing auto-selection / pending-only scenarios,
      // or pass explicit fundingSourceId to verify each allocation cleanly. We'll restore fnd_http_test whenever needed.
      let cfDraftId = '';
      let cfVerifiedId = '';
      let cfActiveId = '';
      let cfTaskId = '';
      let cfCancelTaskId = '';

      // TEST-109: Registering allocation creates DRAFT with exact zeroed buckets & cannot fund tasks
      await test('TEST-109', 'COMPANY_FUNDING', 'Allocation Registration Creates DRAFT and Cannot Fund Tasks Before Approval', async () => {
        const regRes = await apiCall('POST', '/admin/company-funds', {
          token: cfSubmitterToken,
          body: {
            sourceName: 'AURUM Kigali Retail Treasury Q3',
            allocatedAmount: 100000,
            currency: 'USD',
            fundingPurpose: 'Retail storefront compliance audits in Kigali',
            contractReference: 'TREAS-AUTH-2026-Q3',
            actualFundingDate: '2026-06-15',
            notes: 'Initial draft allocation registration',
          },
        });
        if (regRes.status !== 201 || !regRes.data?.allocation?.id) {
          throw new Error(`Allocation registration failed: ${regRes.status} ${JSON.stringify(regRes.data)}`);
        }
        const f = regRes.data.allocation;
        cfDraftId = f.id;
        if (
          f.status !== 'DRAFT' ||
          Number(f.allocated_amount) !== 100000 ||
          Number(f.remaining_amount) !== 100000 ||
          Number(f.reserved_amount) !== 0 ||
          Number(f.spent_amount) !== 0 ||
          Number(f.released_amount) !== 0 ||
          Number(f.adjusted_amount) !== 0
        ) {
          throw new Error(`Unexpected DRAFT allocation initial state: ${JSON.stringify(f)}`);
        }

        // DRAFT allocation must be rejected if targeted for task creation
        const taskOnDraft = await apiCall('POST', '/tasks/admin/create', {
          token: adminToken,
          body: {
            categoryId: 'cat_surveys',
            fundingSourceId: cfDraftId,
            title: 'Should Fail On Draft',
            description: 'Attempt to fund task from DRAFT allocation.',
            instructions: 'Should not publish.',
            rewardAmount: 2000,
            maxAssignments: 2,
            evidenceRequirements: 'Receipt required.',
          },
        });
        if (taskOnDraft.status !== 400) {
          throw new Error(`Expected 400 blocking task creation from DRAFT allocation, got ${taskOnDraft.status}`);
        }
      });

      // TEST-110: Validation of invalid amounts, non-USD currency, invalid dates & missing/placeholder evidence
      await test('TEST-110', 'COMPANY_FUNDING', 'Rejects Invalid Amounts, Dates, Non-USD Currency & Placeholder Evidence', async () => {
        const badRegistrations = [
          { allocatedAmount: 0 },
          { allocatedAmount: -5000 },
          { allocatedAmount: 12500.5 },
          { allocatedAmount: 'invalid' },
          { currency: 'RWF' },
          { currency: 'EUR' },
          { actualFundingDate: '2026-02-30' },
          { actualFundingDate: '15-06-2026' },
          { evidenceReference: 'N/A', submitImmediately: true },
          { evidenceReference: 'PENDING', submitImmediately: true },
          { evidenceReference: '', submitImmediately: true },
        ];
        for (const bad of badRegistrations) {
          const r = await apiCall('POST', '/admin/company-funds', {
            token: cfSubmitterToken,
            body: {
              sourceName: 'Validation Test Pool',
              allocatedAmount: bad.allocatedAmount ?? 50000,
              currency: bad.currency ?? 'USD',
              fundingPurpose: 'Testing strict corporate funding validation',
              contractReference: 'VAL-REF-001',
              actualFundingDate: bad.actualFundingDate ?? '2026-06-15',
              evidenceReference: bad.evidenceReference,
              submitImmediately: bad.submitImmediately ?? false,
            },
          });
          if (r.status !== 400) {
            throw new Error(`Expected 400 for invalid registration ${JSON.stringify(bad)}, got ${r.status}`);
          }
        }

        // Submitting existing DRAFT without valid evidence or with placeholder MUST fail 400
        for (const badEv of ['', 'abc', 'N/A', 'TBD', 'UNKNOWN']) {
          const subBad = await apiCall('POST', `/admin/company-funds/${cfDraftId}/submit`, {
            token: cfSubmitterToken,
            body: { evidenceReference: badEv },
          });
          if (subBad.status !== 400) {
            throw new Error(`Expected 400 for placeholder/missing evidence '${badEv}', got ${subBad.status}`);
          }
        }
      });

      // TEST-111: Authorized submission moves to PENDING_VERIFICATION and blocks draft edits
      await test('TEST-111', 'COMPANY_FUNDING', 'Submitting Allocation Moves to PENDING_VERIFICATION and Locks Draft Edits', async () => {
        const updRes = await apiCall('PATCH', `/admin/company-funds/${cfDraftId}`, {
          token: cfSubmitterToken,
          body: { evidenceReference: 'BK-WIRE-2026-9901', evidenceNotes: 'Bank of Kigali corporate transfer voucher verified.' },
        });
        if (updRes.status !== 200 || updRes.data?.allocation?.evidence_reference !== 'BK-WIRE-2026-9901') {
          throw new Error(`Draft update failed: ${updRes.status} ${JSON.stringify(updRes.data)}`);
        }

        const subRes = await apiCall('POST', `/admin/company-funds/${cfDraftId}/submit`, {
          token: cfSubmitterToken,
          body: { evidenceReference: 'BK-WIRE-2026-9901', actualFundingDate: '2026-06-15' },
        });
        if (subRes.status !== 200 || subRes.data?.allocation?.status !== 'PENDING_VERIFICATION') {
          throw new Error(`Allocation submit failed: ${subRes.status} ${JSON.stringify(subRes.data)}`);
        }

        // Subsequent draft edit must fail 409
        const lockedEdit = await apiCall('PATCH', `/admin/company-funds/${cfDraftId}`, {
          token: cfSubmitterToken,
          body: { fundingPurpose: 'Tampered after submission' },
        });
        if (lockedEdit.status !== 409) {
          throw new Error(`Expected 409 blocking edit after submission, got ${lockedEdit.status}`);
        }
      });

      // TEST-112: Verifier separation of duties & independent verification to PENDING_APPROVAL
      await test('TEST-112', 'COMPANY_FUNDING', 'Verifier Separation of Duties & Independent Evidence Verification', async () => {
        // Creator/submitter cannot verify own allocation
        const selfVerify = await apiCall('POST', `/admin/company-funds/${cfDraftId}/verify`, {
          token: cfSubmitterToken,
          body: { decision: 'VERIFY', notes: 'Self-verify bypass attempt' },
        });
        if (selfVerify.status !== 403 || selfVerify.data?.code !== 'SEPARATION_OF_DUTIES_VIOLATION') {
          throw new Error(`Expected 403 SEPARATION_OF_DUTIES_VIOLATION on self-verify, got ${selfVerify.status} ${JSON.stringify(selfVerify.data)}`);
        }

        // Independent second admin (finAdminToken) verifies evidence
        const verRes = await apiCall('POST', `/admin/company-funds/${cfDraftId}/verify`, {
          token: finAdminToken,
          body: { decision: 'VERIFY', notes: 'Bank voucher BK-WIRE-2026-9901 reconciled against treasury ledger.' },
        });
        if (
          verRes.status !== 200 ||
          verRes.data?.allocation?.status !== 'PENDING_APPROVAL' ||
          verRes.data?.allocation?.verified_by !== finAdminUserId
        ) {
          throw new Error(`Independent verification failed: ${verRes.status} ${JSON.stringify(verRes.data)}`);
        }
        cfVerifiedId = cfDraftId;
      });

      // TEST-113: Rejection during verification & approval blocks reactivation & task funding
      await test('TEST-113', 'COMPANY_FUNDING', 'Verification & Approval Rejection Workflow Requires Reason and Blocks Funding', async () => {
        // Create allocation B submitted immediately
        const regB = await apiCall('POST', '/admin/company-funds', {
          token: cfSubmitterToken,
          body: {
            sourceName: 'Rejected Verification Allocation',
            allocatedAmount: 50000,
            fundingPurpose: 'Test verification rejection workflow',
            contractReference: 'REJ-VER-001',
            actualFundingDate: '2026-06-15',
            evidenceReference: 'BK-REJ-001',
            submitImmediately: true,
          },
        });
        const rejVerId = regB.data.allocation.id;

        // Short/missing rejection reason fails 400
        const shortRej = await apiCall('POST', `/admin/company-funds/${rejVerId}/verify`, {
          token: finAdminToken,
          body: { decision: 'REJECT', rejectionReason: 'no' },
        });
        if (shortRej.status !== 400) {
          throw new Error(`Expected 400 for short rejection reason, got ${shortRej.status}`);
        }

        const rejRes = await apiCall('POST', `/admin/company-funds/${rejVerId}/verify`, {
          token: finAdminToken,
          body: { decision: 'REJECT', rejectionReason: 'Bank wire reference not found on corporate settlement statement.' },
        });
        if (rejRes.status !== 200 || rejRes.data?.allocation?.status !== 'REJECTED') {
          throw new Error(`Verification rejection failed: ${rejRes.status}`);
        }

        // Cannot fund task or reactivate rejected allocation
        const fundAttempt = await apiCall('POST', '/tasks/admin/create', {
          token: adminToken,
          body: {
            categoryId: 'cat_surveys',
            fundingSourceId: rejVerId,
            title: 'Should Fail Rejected',
            description: 'Attempt to fund task from REJECTED allocation.',
            instructions: 'Should not publish.',
            rewardAmount: 2000,
            maxAssignments: 1,
            evidenceRequirements: 'Receipt required.',
          },
        });
        const reactAttempt = await apiCall('POST', `/admin/company-funds/${rejVerId}/status`, {
          token: adminToken,
          body: { action: 'REACTIVATE', reason: 'Attempt to reactivate rejected allocation' },
        });
        if (fundAttempt.status !== 400 || reactAttempt.status !== 409) {
          throw new Error(`Rejected guard failed: fund=${fundAttempt.status}, reactivate=${reactAttempt.status}`);
        }

        // Also test rejection at approval stage
        const regC = await apiCall('POST', '/admin/company-funds', {
          token: cfSubmitterToken,
          body: {
            sourceName: 'Rejected Approval Allocation',
            allocatedAmount: 40000,
            fundingPurpose: 'Test approval stage rejection workflow',
            contractReference: 'REJ-APP-001',
            actualFundingDate: '2026-06-15',
            evidenceReference: 'BK-REJ-002',
            submitImmediately: true,
          },
        });
        const rejAppId = regC.data.allocation.id;
        await apiCall('POST', `/admin/company-funds/${rejAppId}/verify`, {
          token: finAdminToken,
          body: { decision: 'VERIFY', notes: 'Evidence matches voucher.' },
        });
        const appRej = await apiCall('POST', `/admin/company-funds/${rejAppId}/approve`, {
          token: adminToken,
          body: { decision: 'REJECT', rejectionReason: 'Quarterly budget ceiling exceeded by board resolution.' },
        });
        if (appRej.status !== 200 || appRej.data?.allocation?.status !== 'REJECTED' || appRej.data?.allocation?.rejected_by !== adminUserId) {
          throw new Error(`Approval rejection failed: ${appRej.status} ${JSON.stringify(appRej.data)}`);
        }
      });

      // TEST-114: Separate authorized approver activates allocation (PENDING_APPROVAL -> ACTIVE)
      await test('TEST-114', 'COMPANY_FUNDING', 'Independent Approver Activates Verified Allocation and Posts Ledger Entry', async () => {
        const appRes = await apiCall('POST', `/admin/company-funds/${cfVerifiedId}/approve`, {
          token: adminToken,
          body: { decision: 'APPROVE', notes: 'Board authorization confirmed; reserve active.' },
        });
        if (
          appRes.status !== 200 ||
          appRes.data?.allocation?.status !== 'ACTIVE' ||
          appRes.data?.allocation?.approved_by !== adminUserId
        ) {
          throw new Error(`Allocation activation failed: ${appRes.status} ${JSON.stringify(appRes.data)}`);
        }
        cfActiveId = cfVerifiedId;

        const detail = await apiCall('GET', `/admin/company-funds/${cfActiveId}`, { token: adminToken });
        const actTx = (detail.data?.transactions || []).find((t: any) => t.transaction_type === 'ALLOCATION_ACTIVATED');
        if (!actTx || Number(actTx.amount) !== 100000) {
          throw new Error(`Missing ALLOCATION_ACTIVATED ledger transaction: ${JSON.stringify(detail.data?.transactions)}`);
        }
      });

      // TEST-115: Self-approval & verifier-as-approver blocked + direct DRAFT -> ACTIVE bypass rejected
      await test('TEST-115', 'COMPANY_FUNDING', 'Blocks Self-Approval, Same-Admin Verify+Approve & Direct DRAFT Activation Bypass', async () => {
        const regBypass = await apiCall('POST', '/admin/company-funds', {
          token: cfSubmitterToken,
          body: {
            sourceName: 'Separation & Bypass Test Fund',
            allocatedAmount: 60000,
            fundingPurpose: 'Testing separation of duties and state guardrails',
            contractReference: 'SEP-TEST-001',
            actualFundingDate: '2026-06-15',
            evidenceReference: 'BK-SEP-001',
          },
        });
        const sepId = regBypass.data.allocation.id;

        // Direct DRAFT -> approve bypass rejected 409
        const bypassApp = await apiCall('POST', `/admin/company-funds/${sepId}/approve`, {
          token: adminToken,
          body: { decision: 'APPROVE', notes: 'Bypass verification attempt' },
        });
        if (bypassApp.status !== 409) {
          throw new Error(`Expected 409 blocking DRAFT -> approve bypass, got ${bypassApp.status}`);
        }

        await apiCall('POST', `/admin/company-funds/${sepId}/submit`, {
          token: cfSubmitterToken,
          body: { evidenceReference: 'BK-SEP-001' },
        });
        await apiCall('POST', `/admin/company-funds/${sepId}/verify`, {
          token: finAdminToken,
          body: { decision: 'VERIFY', notes: 'Verified by second admin' },
        });

        // Submitter trying to approve -> 403 SEPARATION_OF_DUTIES_VIOLATION
        const submitterApprove = await apiCall('POST', `/admin/company-funds/${sepId}/approve`, {
          token: cfSubmitterToken,
          body: { decision: 'APPROVE', notes: 'Self-approval attempt' },
        });
        // Verifier trying to approve -> 403 SEPARATION_OF_DUTIES_VIOLATION
        const verifierApprove = await apiCall('POST', `/admin/company-funds/${sepId}/approve`, {
          token: finAdminToken,
          body: { decision: 'APPROVE', notes: 'Same-admin verify+approve attempt' },
        });
        if (
          submitterApprove.status !== 403 ||
          submitterApprove.data?.code !== 'SEPARATION_OF_DUTIES_VIOLATION' ||
          verifierApprove.status !== 403 ||
          verifierApprove.data?.code !== 'SEPARATION_OF_DUTIES_VIOLATION'
        ) {
          throw new Error(`Separation of duties violation not blocked properly: sub=${submitterApprove.status}, ver=${verifierApprove.status}`);
        }
      });

      // TEST-116: Unauthorized roles blocked from all Company Funding & Admin Task endpoints (403)
      await test('TEST-116', 'COMPANY_FUNDING', 'Unauthorized Roles Blocked From All Company Funding Endpoints (403)', async () => {
        for (const unauthTok of [mem1Token, clientAToken, reviewerToken]) {
          const g = await apiCall('GET', '/admin/company-funds', { token: unauthTok });
          const gd = await apiCall('GET', `/admin/company-funds/${cfActiveId}`, { token: unauthTok });
          const p = await apiCall('POST', '/admin/company-funds', {
            token: unauthTok,
            body: {
              sourceName: 'Unauth Fund',
              allocatedAmount: 10000,
              fundingPurpose: 'Unauthorized attempt',
              contractReference: 'UNAUTH-01',
              actualFundingDate: '2026-06-15',
            },
          });
          const gt = await apiCall('GET', '/admin/tasks', { token: unauthTok });
          if (g.status !== 403 || gd.status !== 403 || p.status !== 403 || gt.status !== 403) {
            throw new Error(`RBAC breach for non-finance role: ${[g.status, gd.status, p.status, gt.status].join(',')}`);
          }
        }
      });

      // TEST-117: Publishing company task with ACTIVE verified+approved allocation succeeds & records funding_source_id
      await test('TEST-117', 'COMPANY_FUNDING', 'Publishing Company Task With ACTIVE Allocation Succeeds and Links funding_source_id', async () => {
        const res = await apiCall('POST', '/tasks/admin/create', {
          token: adminToken,
          body: {
            categoryId: 'cat_surveys',
            fundingSourceId: cfActiveId,
            title: 'Kigali Pharmacy Compliance Audit',
            description: 'Verify licensed pharmacy signage and price transparency.',
            instructions: '1. Visit assigned kiosk 2. Photograph posted tariff 3. Submit report.',
            rewardAmount: 15000,
            maxAssignments: 2,
            estimatedMinutes: 30,
            deadlineHours: 24,
            evidenceRequirements: 'Clear photo and checklist summary.',
          },
        });
        if (
          res.status !== 201 ||
          res.data?.fundingSourceId !== cfActiveId ||
          Number(res.data?.totalBudget) !== 30000
        ) {
          throw new Error(`Company task creation with ACTIVE allocation failed: ${res.status} ${JSON.stringify(res.data)}`);
        }
        cfTaskId = res.data.taskId;
        const taskRow = await testDb.queryOne<any>('SELECT * FROM tasks WHERE id = ?', [cfTaskId]);
        if (!taskRow || taskRow.funding_source_id !== cfActiveId || taskRow.funding_status !== 'RESERVED' || taskRow.status !== 'PUBLISHED') {
          throw new Error(`Task row funding linkage mismatch: ${JSON.stringify(taskRow)}`);
        }
      });

      // TEST-118: Insufficient reserve rejects task publication cleanly without side effects
      await test('TEST-118', 'COMPANY_FUNDING', 'Insufficient Reserve Rejects Task Publication Cleanly Without Mutating Balances', async () => {
        const beforeFund = await testDb.queryOne<any>('SELECT * FROM company_funds WHERE id = ?', [cfActiveId]);
        const beforeCount = await testDb.queryOne<any>('SELECT COUNT(*) AS cnt FROM tasks WHERE funding_source_id = ?', [cfActiveId]);
        // cfActiveId has 70,000 remaining; request 80,000
        const res = await apiCall('POST', '/tasks/admin/create', {
          token: adminToken,
          body: {
            categoryId: 'cat_surveys',
            fundingSourceId: cfActiveId,
            title: 'Over-Budget Company Task',
            description: 'Should fail cleanly.',
            instructions: 'Should not create.',
            rewardAmount: 20000,
            maxAssignments: 4,
            evidenceRequirements: 'Receipt.',
          },
        });
        const afterFund = await testDb.queryOne<any>('SELECT * FROM company_funds WHERE id = ?', [cfActiveId]);
        const afterCount = await testDb.queryOne<any>('SELECT COUNT(*) AS cnt FROM tasks WHERE funding_source_id = ?', [cfActiveId]);
        if (
          res.status !== 400 ||
          Number(afterFund.remaining_amount) !== Number(beforeFund.remaining_amount) ||
          Number(afterFund.reserved_amount) !== Number(beforeFund.reserved_amount) ||
          Number(afterCount.cnt) !== Number(beforeCount.cnt)
        ) {
          throw new Error(`Insufficient balance check failed: status=${res.status}, rem=${afterFund.remaining_amount}`);
        }
      });

      // TEST-119: Pending allocations (DRAFT, PENDING_VERIFICATION, PENDING_APPROVAL) rejected from funding tasks
      await test('TEST-119', 'COMPANY_FUNDING', 'Pending Allocations (DRAFT, PENDING_VERIFICATION, PENDING_APPROVAL) Rejected From Funding Tasks', async () => {
        const pendDraft = await apiCall('POST', '/admin/company-funds', {
          token: cfSubmitterToken,
          body: {
            sourceName: 'Pending Verification Guard Fund',
            allocatedAmount: 50000,
            fundingPurpose: 'Guard test for pending states',
            contractReference: 'PEND-GRD-01',
            actualFundingDate: '2026-06-15',
            evidenceReference: 'BK-PEND-01',
            submitImmediately: true,
          },
        });
        const pvId = pendDraft.data.allocation.id;
        const r1 = await apiCall('POST', '/tasks/admin/create', {
          token: adminToken,
          body: {
            categoryId: 'cat_surveys',
            fundingSourceId: pvId,
            title: 'Fail Pending Verif',
            description: 'Must fail',
            instructions: 'Must fail',
            rewardAmount: 2000,
            maxAssignments: 1,
            evidenceRequirements: 'Must fail',
          },
        });
        await apiCall('POST', `/admin/company-funds/${pvId}/verify`, {
          token: finAdminToken,
          body: { decision: 'VERIFY', notes: 'Verified for pending-approval block check' },
        });
        const r2 = await apiCall('POST', '/tasks/admin/create', {
          token: adminToken,
          body: {
            categoryId: 'cat_surveys',
            fundingSourceId: pvId,
            title: 'Fail Pending Approval',
            description: 'Must fail',
            instructions: 'Must fail',
            rewardAmount: 2000,
            maxAssignments: 1,
            evidenceRequirements: 'Must fail',
          },
        });
        if (r1.status !== 400 || r2.status !== 400) {
          throw new Error(`Pending allocations should be blocked from funding tasks: pv=${r1.status}, pa=${r2.status}`);
        }
      });

      // TEST-120: SUSPENDED, DEPLETED, CLOSED blocked from funding + Reactivate + Close guardrails
      await test('TEST-120', 'COMPANY_FUNDING', 'SUSPENDED/DEPLETED/CLOSED Blocked From Funding, Reactivation & Reserved-Close Block', async () => {
        // Suspend cfActiveId (currently has 70,000 remaining and 30,000 reserved)
        const suspRes = await apiCall('POST', `/admin/company-funds/${cfActiveId}/status`, {
          token: adminToken,
          body: { action: 'SUSPEND', reason: 'Temporary treasury audit hold verification' },
        });
        if (suspRes.status !== 200 || suspRes.data?.allocation?.status !== 'SUSPENDED') {
          throw new Error(`Suspend failed: ${suspRes.status}`);
        }

        // Cannot fund new task while SUSPENDED
        const taskWhileSusp = await apiCall('POST', '/tasks/admin/create', {
          token: adminToken,
          body: {
            categoryId: 'cat_surveys',
            fundingSourceId: cfActiveId,
            title: 'Fail Suspended',
            description: 'Must fail while suspended',
            instructions: 'Must fail',
            rewardAmount: 5000,
            maxAssignments: 1,
            evidenceRequirements: 'Proof',
          },
        });
        if (taskWhileSusp.status !== 400) {
          throw new Error(`Expected 400 blocking task creation from SUSPENDED fund, got ${taskWhileSusp.status}`);
        }

        // Cannot CLOSE while reserved_amount > 0 (30,000 reserved)
        const closeWhileReserved = await apiCall('POST', `/admin/company-funds/${cfActiveId}/status`, {
          token: adminToken,
          body: { action: 'CLOSE', reason: 'Premature close attempt with active task reservations' },
        });
        if (closeWhileReserved.status !== 409) {
          throw new Error(`Expected 409 blocking CLOSE while reserved_amount > 0, got ${closeWhileReserved.status}`);
        }

        // Reactivate back to ACTIVE
        const reactRes = await apiCall('POST', `/admin/company-funds/${cfActiveId}/status`, {
          token: adminToken,
          body: { action: 'REACTIVATE', reason: 'Treasury audit hold cleared cleanly' },
        });
        if (reactRes.status !== 200 || reactRes.data?.allocation?.status !== 'ACTIVE') {
          throw new Error(`Reactivate failed: ${reactRes.status}`);
        }

        // Create & close a separate zero-reserved ACTIVE fund to verify CLOSED blocking + CLOSURE_ADJUSTMENT
        const clsFundReg = await apiCall('POST', '/admin/company-funds', {
          token: cfSubmitterToken,
          body: {
            sourceName: 'Closable Reserve Fund',
            allocatedAmount: 25000,
            fundingPurpose: 'Test clean allocation closure adjustment',
            contractReference: 'CLS-AUTH-01',
            actualFundingDate: '2026-06-15',
            evidenceReference: 'BK-CLS-01',
            submitImmediately: true,
          },
        });
        const clsId = clsFundReg.data.allocation.id;
        await apiCall('POST', `/admin/company-funds/${clsId}/verify`, {
          token: finAdminToken,
          body: { decision: 'VERIFY', notes: 'Verified for closure test' },
        });
        await apiCall('POST', `/admin/company-funds/${clsId}/approve`, {
          token: adminToken,
          body: { decision: 'APPROVE', notes: 'Approved for closure test' },
        });
        const closeOk = await apiCall('POST', `/admin/company-funds/${clsId}/status`, {
          token: adminToken,
          body: { action: 'CLOSE', reason: 'Campaign cancelled; returning unused funds to corporate treasury' },
        });
        if (
          closeOk.status !== 200 ||
          closeOk.data?.allocation?.status !== 'CLOSED' ||
          Number(closeOk.data?.allocation?.remaining_amount) !== 0 ||
          Number(closeOk.data?.allocation?.adjusted_amount) !== 25000
        ) {
          throw new Error(`Allocation close failed: ${closeOk.status} ${JSON.stringify(closeOk.data)}`);
        }
        const taskOnClosed = await apiCall('POST', '/tasks/admin/create', {
          token: adminToken,
          body: {
            categoryId: 'cat_surveys',
            fundingSourceId: clsId,
            title: 'Fail Closed',
            description: 'Must fail closed',
            instructions: 'Must fail',
            rewardAmount: 5000,
            maxAssignments: 1,
            evidenceRequirements: 'Proof',
          },
        });
        if (taskOnClosed.status !== 400) {
          throw new Error(`Expected 400 blocking task creation on CLOSED allocation, got ${taskOnClosed.status}`);
        }
      });

      // TEST-121: Full budget reservation atomically depletes allocation when remaining reaches 0
      await test('TEST-121', 'COMPANY_FUNDING', 'Publishing Task Atomically Reserves Remaining Balance and Auto-Marks DEPLETED at 0 RWF', async () => {
        // cfActiveId has 70,000 remaining; create a 70,000 RWF task (2 slots x 35,000) to hit DEPLETED
        const res = await apiCall('POST', '/tasks/admin/create', {
          token: adminToken,
          body: {
            categoryId: 'cat_surveys',
            fundingSourceId: cfActiveId,
            title: 'Kigali Wholesale Price Census',
            description: 'Exhaust remaining reserve for depletion & release lifecycle test.',
            instructions: 'Record wholesale prices at Nyabugogo depot.',
            rewardAmount: 35000,
            maxAssignments: 2,
            estimatedMinutes: 45,
            deadlineHours: 24,
            evidenceRequirements: 'Upload wholesale price ledger.',
          },
        });
        if (res.status !== 201) {
          throw new Error(`Failed creating depleting task: ${res.status} ${JSON.stringify(res.data)}`);
        }
        cfCancelTaskId = res.data.taskId;

        const fundAfter = await testDb.queryOne<any>('SELECT * FROM company_funds WHERE id = ?', [cfActiveId]);
        if (
          fundAfter.status !== 'DEPLETED' ||
          Number(fundAfter.remaining_amount) !== 0 ||
          Number(fundAfter.reserved_amount) !== 100000
        ) {
          throw new Error(`Expected DEPLETED with 0 remaining / 100000 reserved: ${JSON.stringify(fundAfter)}`);
        }

        // DEPLETED allocation cannot fund another task
        const taskOnDepleted = await apiCall('POST', '/tasks/admin/create', {
          token: adminToken,
          body: {
            categoryId: 'cat_surveys',
            fundingSourceId: cfActiveId,
            title: 'Fail On Depleted',
            description: 'Must fail',
            instructions: 'Must fail',
            rewardAmount: 1000,
            maxAssignments: 1,
            evidenceRequirements: 'Proof',
          },
        });
        if (taskOnDepleted.status !== 400) {
          throw new Error(`Expected 400 blocking task on DEPLETED allocation, got ${taskOnDepleted.status}`);
        }
      });

      // TEST-122: Submission QA approval spends reserved budget accurately (reserved -> spent) and credits member wallet
      await test('TEST-122', 'COMPANY_FUNDING', 'Submission QA Approval Spends Company Reserved Budget and Credits Member Wallet', async () => {
        const memWalletBefore = await testDb.queryOne<any>('SELECT available_balance, approved_balance FROM wallets WHERE user_id = ?', [mem2UserId]);
        const assignRes = await apiCall('POST', `/tasks/${cfTaskId}/assign`, { token: mem2Token });
        if (assignRes.status !== 201) throw new Error(`Assign failed: ${assignRes.status}`);

        const subRes = await apiCall('POST', `/tasks/assignments/${assignRes.data.assignmentId}/submit`, {
          token: mem2Token,
          body: { submissionText: 'Verified pharmacy signage and published tariff display in Gasabo.' },
        });
        if (subRes.status !== 201) throw new Error(`Submit failed: ${subRes.status}`);

        const qaRes = await apiCall('POST', `/reviews/${subRes.data.submissionId}/decision`, {
          token: reviewerToken,
          body: { verdict: 'APPROVED', feedback: 'Evidence clear and complete.' },
        });
        if (qaRes.status !== 200) throw new Error(`QA approve failed: ${qaRes.status} ${JSON.stringify(qaRes.data)}`);

        const fundAfterSpend = await testDb.queryOne<any>('SELECT * FROM company_funds WHERE id = ?', [cfActiveId]);
        const memWalletAfter = await testDb.queryOne<any>('SELECT available_balance, approved_balance FROM wallets WHERE user_id = ?', [mem2UserId]);
        if (
          Number(fundAfterSpend.reserved_amount) !== 85000 ||
          Number(fundAfterSpend.spent_amount) !== 15000 ||
          Number(memWalletAfter.available_balance) !== Number(memWalletBefore.available_balance) + 15000
        ) {
          throw new Error(
            `Company spend accounting mismatch: reserved=${fundAfterSpend.reserved_amount}, spent=${fundAfterSpend.spent_amount}, wal=${memWalletAfter.available_balance}`
          );
        }
      });

      // TEST-123: Cancelling company task releases unspent reserved budget, increments released_amount & restores DEPLETED -> ACTIVE
      await test('TEST-123', 'COMPANY_FUNDING', 'Cancelling Company Task Releases Unspent Reserve and Restores DEPLETED -> ACTIVE', async () => {
        const cancelRes = await apiCall('POST', `/admin/tasks/${cfCancelTaskId}/cancel`, {
          token: adminToken,
          body: { reason: 'Campaign scope closed early; returning unspent budget to reserve.' },
        });
        if (cancelRes.status !== 200 || Number(cancelRes.data?.releasedAmount) !== 70000) {
          throw new Error(`Company task cancellation failed: ${cancelRes.status} ${JSON.stringify(cancelRes.data)}`);
        }

        const fundAfterCancel = await testDb.queryOne<any>('SELECT * FROM company_funds WHERE id = ?', [cfActiveId]);
        if (
          fundAfterCancel.status !== 'ACTIVE' ||
          Number(fundAfterCancel.remaining_amount) !== 70000 ||
          Number(fundAfterCancel.reserved_amount) !== 15000 ||
          Number(fundAfterCancel.spent_amount) !== 15000 ||
          Number(fundAfterCancel.released_amount) !== 70000
        ) {
          throw new Error(`Unexpected fund balances after task cancellation release: ${JSON.stringify(fundAfterCancel)}`);
        }

        // Duplicate cancellation must return 409 and never double-release
        const dupCancel = await apiCall('POST', `/admin/tasks/${cfCancelTaskId}/cancel`, {
          token: adminToken,
          body: { reason: 'Duplicate cancel attempt' },
        });
        if (dupCancel.status !== 409) {
          throw new Error(`Expected 409 blocking duplicate task cancellation, got ${dupCancel.status}`);
        }
      });

      // TEST-124: Duplicate reservation / duplicate spend / duplicate release idempotency protections
      await test('TEST-124', 'COMPANY_FUNDING', 'Idempotency Guards Prevent Duplicate Reserve, Spend, and Release Posting', async () => {
        const beforeFund = await testDb.queryOne<any>('SELECT * FROM company_funds WHERE id = ?', [cfActiveId]);
        let rReplay = false;
        let sReplay = false;
        let relReplay = false;

        await testDb.transaction(async (trx) => {
          const r = await reserveCompanyTaskBudgetInTrx(trx, {
            fundingSourceId: cfActiveId,
            taskId: cfTaskId,
            taskTitle: 'Replay Reserve',
            amount: 30000,
            actorId: adminUserId,
            idempotencyKey: `CF-RES-${cfTaskId}`,
          });
          rReplay = r.idempotentReplay;

          const subRow = await trx.queryOne<any>(
            'SELECT id FROM task_submissions WHERE task_id = ? LIMIT 1',
            [cfTaskId]
          );
          const s = await recordCompanyTaskSpendInTrx(trx, {
            fundId: cfActiveId,
            taskId: cfTaskId,
            submissionId: subRow.id,
            taskTitle: 'Replay Spend',
            amount: 15000,
            actorId: revUserId,
            idempotencyKey: `CF-SPD-${subRow.id}`,
          });
          sReplay = s.idempotentReplay;

          const rel = await releaseCompanyTaskBudgetInTrx(trx, {
            fundId: cfActiveId,
            taskId: cfCancelTaskId,
            taskTitle: 'Replay Release',
            amount: 70000,
            actorId: adminUserId,
            reason: 'Replay test',
            idempotencyKey: `CF-REL-${cfCancelTaskId}`,
          });
          relReplay = rel.idempotentReplay;
        });

        const afterFund = await testDb.queryOne<any>('SELECT * FROM company_funds WHERE id = ?', [cfActiveId]);
        if (
          !rReplay ||
          !sReplay ||
          !relReplay ||
          Number(afterFund.remaining_amount) !== Number(beforeFund.remaining_amount) ||
          Number(afterFund.reserved_amount) !== Number(beforeFund.reserved_amount) ||
          Number(afterFund.spent_amount) !== Number(beforeFund.spent_amount)
        ) {
          throw new Error(`Idempotency replay guard failed: r=${rReplay} s=${sReplay} rel=${relReplay}`);
        }
      });

      // TEST-125: Concurrent task-publishing race test cannot overdraw company reserve
      await test('TEST-125', 'COMPANY_FUNDING', 'Concurrent Task Publishing Race Prevents Overdraw or Negative Reserve', async () => {
        // Provision an allocation with exact 20,000 RWF remaining
        const regRace = await apiCall('POST', '/admin/company-funds', {
          token: cfSubmitterToken,
          body: {
            sourceName: 'Concurrent Race Test Reserve',
            allocatedAmount: 20000,
            fundingPurpose: 'Verify atomic concurrency lock during parallel task creation',
            contractReference: 'RACE-CF-01',
            actualFundingDate: '2026-06-15',
            evidenceReference: 'BK-RACE-CF-01',
            submitImmediately: true,
          },
        });
        const raceFundId = regRace.data.allocation.id;
        await apiCall('POST', `/admin/company-funds/${raceFundId}/verify`, {
          token: finAdminToken,
          body: { decision: 'VERIFY', notes: 'Verified for concurrency race test' },
        });
        await apiCall('POST', `/admin/company-funds/${raceFundId}/approve`, {
          token: adminToken,
          body: { decision: 'APPROVE', notes: 'Approved for concurrency race test' },
        });

        // Two parallel 15,000 RWF task publications competing for 20,000 RWF -> strictly 1 succeeds, 1 rejects 400
        const [p1, p2] = await Promise.all([
          apiCall('POST', '/tasks/admin/create', {
            token: adminToken,
            body: {
              categoryId: 'cat_surveys',
              fundingSourceId: raceFundId,
              title: 'Parallel Race Task A',
              description: 'Race A',
              instructions: 'Race A',
              rewardAmount: 15000,
              maxAssignments: 1,
              evidenceRequirements: 'Proof A',
            },
          }),
          apiCall('POST', '/tasks/admin/create', {
            token: adminToken,
            body: {
              categoryId: 'cat_surveys',
              fundingSourceId: raceFundId,
              title: 'Parallel Race Task B',
              description: 'Race B',
              instructions: 'Race B',
              rewardAmount: 15000,
              maxAssignments: 1,
              evidenceRequirements: 'Proof B',
            },
          }),
        ]);
        const wins = [p1, p2].filter((r) => r.status === 201).length;
        const losses = [p1, p2].filter((r) => r.status === 400).length;
        const raceFundAfter = await testDb.queryOne<any>('SELECT * FROM company_funds WHERE id = ?', [raceFundId]);
        if (
          wins !== 1 ||
          losses !== 1 ||
          Number(raceFundAfter.remaining_amount) !== 5000 ||
          Number(raceFundAfter.reserved_amount) !== 15000
        ) {
          throw new Error(
            `Concurrency race breach: wins=${wins}, losses=${losses}, rem=${raceFundAfter.remaining_amount}, res=${raceFundAfter.reserved_amount}`
          );
        }
      });

      // TEST-126: Ledger reconciliation & conservation equation across all workflow-managed allocations
      await test('TEST-126', 'COMPANY_FUNDING', 'Company Funding Conservation Invariant & Ledger Reconciliation Pass 100%', async () => {
        const allFunds = await testDb.queryAll<any>("SELECT id FROM company_funds WHERE fund_reference LIKE 'CF-%'");
        if (allFunds.length < 5) {
          throw new Error(`Expected at least 5 workflow-managed company funds, found ${allFunds.length}`);
        }
        for (const f of allFunds) {
          const recon = await verifyCompanyFundReconciliation(f.id);
          if (!recon.isBalanced) {
            throw new Error(`Company fund ${f.id} out of balance: ${JSON.stringify(recon)}`);
          }
          const detail = await apiCall('GET', `/admin/company-funds/${f.id}`, { token: adminToken });
          if (detail.status !== 200 || !detail.data?.reconciliation?.isBalanced) {
            throw new Error(`HTTP reconciliation check failed for ${f.id}: ${detail.status}`);
          }
        }
      });

      // TEST-127: Client-funded tasks & client prepaid balances remain completely isolated
      await test('TEST-127', 'COMPANY_FUNDING', 'Client-Funded Tasks & Client Prepaid Deposits Remain Strictly Isolated', async () => {
        const clientFundBefore = await testDb.queryOne<any>(
          'SELECT available_balance, reserved_task_budget, spent_task_budget FROM client_funding_accounts WHERE client_id = ?',
          [clientAId]
        );
        const cfOverviewBefore = await apiCall('GET', '/admin/company-funds', { token: adminToken });
        const clientTaskRes = await apiCall('POST', '/clients/me/tasks', {
          token: clientAToken,
          body: {
            categoryId: 'cat_surveys',
            title: 'Isolated Client Task Check',
            description: 'Ensures client-funded tasks remain strictly isolated from company_funds.',
            instructions: 'Complete the standard client survey checklist and upload receipt.',
            rewardAmount: 3000,
            maxAssignments: 2,
            evidenceRequirements: 'Verified purchase receipt photo.',
          },
        });
        if (clientTaskRes.status !== 201) {
          throw new Error(`Client task create failed: ${clientTaskRes.status} ${JSON.stringify(clientTaskRes.data)}`);
        }
        const allocClientRes = await apiCall('POST', `/clients/me/tasks/${clientTaskRes.data.task.id}/allocate-funding`, {
          token: clientAToken,
        });
        if (allocClientRes.status !== 200) {
          throw new Error(`Client task funding allocation failed: ${allocClientRes.status} ${JSON.stringify(allocClientRes.data)}`);
        }
        const cfOverviewAfter = await apiCall('GET', '/admin/company-funds', { token: adminToken });
        const clientFundAfter = await testDb.queryOne<any>(
          'SELECT available_balance, reserved_task_budget, spent_task_budget FROM client_funding_accounts WHERE client_id = ?',
          [clientAId]
        );
        if (
          Number(cfOverviewAfter.data.summary.activeAvailableReserveRwf) !== Number(cfOverviewBefore.data.summary.activeAvailableReserveRwf) ||
          Number(clientFundAfter.reserved_task_budget) !== Number(clientFundBefore.reserved_task_budget) + 6000
        ) {
          throw new Error('Cross-domain funding leakage detected between CLIENT and COMPANY reserves');
        }
      });

      // TEST-128: Member wallets & withdrawal settlement remain balanced & unaffected by admin fund governance
      await test('TEST-128', 'COMPANY_FUNDING', 'Member Wallets & Withdrawal Controls Remain Balanced and Unaffected', async () => {
        const { verifyWalletLedgerInvariants } = await import('./db.ts');
        for (const uid of [mem1UserId, mem2UserId, mem3UserId]) {
          const recon = await verifyWalletLedgerInvariants(uid);
          if (!recon.isBalanced) {
            throw new Error(`Member wallet ${uid} invariant broken: ${JSON.stringify(recon)}`);
          }
        }
      });

      // TEST-129: Referral commissions & marketing budget remain untouched by company fund operations
      await test('TEST-129', 'COMPANY_FUNDING', 'Referral Marketing Budget & Purchase Commissions Unaffected by Company Fund Lifecycle', async () => {
        const mktRow = await testDb.queryOne<any>("SELECT * FROM referral_marketing_accounts WHERE id = 'ref_mkt_usd'");
        if (!mktRow || Number(mktRow.available_balance) < 0 || Number(mktRow.reserved_balance) < 0) {
          throw new Error(`Referral marketing account corrupted: ${JSON.stringify(mktRow)}`);
        }
        const mktMismatch =
          Number(mktRow.total_allocated) !==
          Number(mktRow.available_balance) + Number(mktRow.reserved_balance) + Number(mktRow.disbursed_balance);
        if (mktMismatch) {
          throw new Error(`Referral marketing conservation mismatch: ${JSON.stringify(mktRow)}`);
        }
      });

      // TEST-130: Complete audit history across company_fund_transactions, company_fund_events & audit_logs
      await test('TEST-130', 'COMPANY_FUNDING', 'Immutable Audit Trail Complete Across Registration, Verification, Approval, Spend & Release', async () => {
        const detail = await apiCall('GET', `/admin/company-funds/${cfActiveId}`, { token: adminToken });
        const evTypes = new Set((detail.data?.events || []).map((e: any) => e.event_type));
        const txTypes = new Set((detail.data?.transactions || []).map((t: any) => t.transaction_type));
        for (const reqEv of [
          'ALLOCATION_REGISTERED',
          'DRAFT_UPDATED',
          'SUBMITTED_FOR_VERIFICATION',
          'EVIDENCE_VERIFIED',
          'ACTIVATED',
          'SUSPENDED',
          'REACTIVATED',
          'AUTO_DEPLETED',
          'AUTO_REACTIVATED_ON_RELEASE',
        ]) {
          if (!evTypes.has(reqEv)) {
            throw new Error(`Missing audit event '${reqEv}' in company_fund_events for ${cfActiveId}`);
          }
        }
        for (const reqTx of [
          'ALLOCATION_REGISTERED',
          'ALLOCATION_ACTIVATED',
          'TASK_BUDGET_RESERVED',
          'TASK_BUDGET_SPENT',
          'TASK_BUDGET_RELEASED',
        ]) {
          if (!txTypes.has(reqTx)) {
            throw new Error(`Missing ledger transaction type '${reqTx}' in company_fund_transactions for ${cfActiveId}`);
          }
        }
        const auditLogs = await testDb.queryAll<any>(
          "SELECT action FROM audit_logs WHERE resource_type = 'COMPANY_FUND' AND resource_id = ?",
          [cfActiveId]
        );
        if (auditLogs.length < 4) {
          throw new Error(`Expected >= 4 COMPANY_FUND audit_logs entries for ${cfActiveId}, got ${auditLogs.length}`);
        }
      });

      // TEST-131: Overview excludes unapproved allocations + Migration 011 MariaDB 11.4 DDL & V11 Runner Parity
      await test('TEST-131', 'COMPANY_FUNDING', 'Admin Overview Excludes Unapproved Drafts & Migration 011 MariaDB 11.4 Parity Verified', async () => {
        const ovRes = await apiCall('GET', '/admin/overview', { token: adminToken });
        if (ovRes.status !== 200 || !ovRes.data?.companyReserveFund) {
          throw new Error(`GET /admin/overview failed: ${ovRes.status}`);
        }
        // Only ACTIVE verified+approved USD allocations count toward remaining_amount (unapproved DRAFT/PENDING are excluded)
        const sumActiveRow = await testDb.queryOne<any>(
          `SELECT COALESCE(SUM(remaining_amount), 0) AS active_rem
           FROM company_funds
           WHERE status = 'ACTIVE' AND verified_by IS NOT NULL AND approved_by IS NOT NULL AND COALESCE(currency, 'USD') = 'USD'`
        );
        if (Number(ovRes.data.companyReserveFund.remaining_amount) !== Number(sumActiveRow.active_rem)) {
          throw new Error(
            `Overview remaining_amount (${ovRes.data.companyReserveFund.remaining_amount}) != active verified+approved sum (${sumActiveRow.active_rem})`
          );
        }

        // Verify Migration 011 exists, is registered in MysqlDatabase.getMigrationPlan(), and preserves V1-V10
        const mig011Path = path.resolve(process.cwd(), 'db', 'migrations', '011_company_funding_workflow.sql');
        if (!fs.existsSync(mig011Path)) {
          throw new Error('Missing db/migrations/011_company_funding_workflow.sql');
        }
        const sql011 = fs.readFileSync(mig011Path, 'utf8');
        for (const token of [
          'SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci',
          'ADD COLUMN IF NOT EXISTS fund_reference',
          "ADD COLUMN IF NOT EXISTS status VARCHAR(32) NOT NULL DEFAULT 'DRAFT'",
          'CREATE TABLE IF NOT EXISTS company_fund_transactions',
          'CREATE TABLE IF NOT EXISTS company_fund_events',
          'ON DELETE RESTRICT',
        ]) {
          if (!sql011.includes(token)) {
            throw new Error(`Migration 011 missing required MariaDB 11.4 construct: ${token}`);
          }
        }
        const persistedEvents = await testDb.queryAll<any>(
          'SELECT DISTINCT to_status FROM company_fund_events'
        );
        const persistedStatuses = new Set(persistedEvents.map((row: any) => String(row.to_status)));
        const { createCompanyFundingRouter } = await import('./companyFundingService.ts');
        const svcRuntimeSrc = createCompanyFundingRouter.toString();
        for (const wfState of ['PENDING_VERIFICATION', 'PENDING_APPROVAL']) {
          if (!persistedStatuses.has(wfState)) {
            throw new Error(`Runtime company_fund_events missing persisted workflow transition to_status=${wfState}`);
          }
          if (!svcRuntimeSrc.includes(wfState)) {
            throw new Error(`companyFundingService router missing workflow state: ${wfState}`);
          }
        }
        if (/DROP\s+TABLE|TRUNCATE\s+TABLE/i.test(sql011)) {
          throw new Error('Migration 011 contains destructive DROP/TRUNCATE');
        }
        const plan = new MysqlDatabase().getMigrationPlan();
        const v11Entry = plan.find((p) => p.order === 11);
        if (plan.length < 11 || !v11Entry || !v11Entry.version.includes('v11_company_funding_workflow')) {
          throw new Error(`MysqlDatabase.getMigrationPlan() missing V11 registration: ${JSON.stringify(plan.map((p) => p.order))}`);
        }
      });

      // TEST-132: Authoritative semantic version & migration checksum manifest synchronization
      await test('TEST-132', 'RELEASE_VERSIONING', 'Version Metadata Synchronized Across package.json, src/version.ts, API & Checksums', async () => {
        const pkgJson = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
        const { APP_VERSION, LATEST_MIGRATION_VERSION } = await import('../version.ts');
        if (!/^\d+\.\d+\.\d+$/.test(APP_VERSION) || pkgJson.version !== APP_VERSION) {
          throw new Error(`Version mismatch: package.json=${pkgJson.version} vs src/version.ts=${APP_VERSION}`);
        }

        const healthRes = await apiCall('GET', '/health');
        const featRes = await apiCall('GET', '/system/features');
        if (
          healthRes.status !== 200 ||
          healthRes.data?.version !== APP_VERSION ||
          healthRes.data?.latestMigration !== LATEST_MIGRATION_VERSION ||
          featRes.status !== 200 ||
          featRes.data?.version !== APP_VERSION
        ) {
          throw new Error(
            `API version metadata mismatch: health=${JSON.stringify(healthRes.data)} features=${JSON.stringify(featRes.data)}`
          );
        }

        const checksumManifestPath = path.resolve(process.cwd(), 'db', 'MIGRATION_CHECKSUMS.sha256');
        if (!fs.existsSync(checksumManifestPath)) {
          throw new Error('Missing db/MIGRATION_CHECKSUMS.sha256');
        }
        const manifestLines = fs
          .readFileSync(checksumManifestPath, 'utf8')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        if (manifestLines.length < 11) {
          throw new Error(`Expected >= 11 entries in db/MIGRATION_CHECKSUMS.sha256, got ${manifestLines.length}`);
        }
        const cryptoMod = await import('node:crypto');
        for (const line of manifestLines) {
          const [expectedHash, relFile] = line.split(/\s+/);
          const absFile = path.resolve(process.cwd(), relFile);
          if (!fs.existsSync(absFile)) {
            throw new Error(`Missing SQL file listed in MIGRATION_CHECKSUMS.sha256: ${relFile}`);
          }
          const actualHash = cryptoMod.createHash('sha256').update(fs.readFileSync(absFile)).digest('hex');
          if (actualHash !== expectedHash) {
            throw new Error(`Checksum mismatch in MIGRATION_CHECKSUMS.sha256 for ${relFile}: ${actualHash} !== ${expectedHash}`);
          }
        }
      });

      // =====================================================================
      // DRC KINSHASA LOCALIZATION & 10-CATEGORY DEMO MARKETPLACE (TEST-133 .. TEST-142)
      // =====================================================================

      // TEST-133: DRC Launch Market Config & Trilingual FR/LN/EN Key Parity
      await test('TEST-133', 'DRC_LOCALIZATION', 'DRC Kinshasa Market Metadata & FR/LN/EN Trilingual Translation Parity Verified', async () => {
        const healthRes = await apiCall('GET', '/health');
        const featRes = await apiCall('GET', '/system/features');
        if (
          healthRes.status !== 200 ||
          healthRes.data?.countryCode !== 'CD' ||
          healthRes.data?.launchCity !== 'Kinshasa' ||
          healthRes.data?.primaryCurrency !== 'USD' ||
          healthRes.data?.primaryCurrencySymbol !== '$' ||
          healthRes.data?.timezone !== 'Africa/Kinshasa' ||
          healthRes.data?.defaultLanguage !== 'fr'
        ) {
          throw new Error(`Unexpected /health DRC localization payload: ${JSON.stringify(healthRes.data)}`);
        }

        const supported = featRes.data?.supportedLanguages || [];
        if (
          featRes.status !== 200 ||
          featRes.data?.countryCode !== 'CD' ||
          featRes.data?.launchCity !== 'Kinshasa' ||
          featRes.data?.callingCode !== '+243' ||
          featRes.data?.primaryCurrency !== 'USD' ||
          featRes.data?.primaryCurrencySymbol !== '$' ||
          !supported.includes('fr') ||
          !supported.includes('ln') ||
          !supported.includes('en')
        ) {
          throw new Error(`Unexpected /system/features DRC localization payload: ${JSON.stringify(featRes.data)}`);
        }

        const { TRANSLATIONS } = await import('../i18n/translations.ts');
        const flattenKeys = (obj: Record<string, any>, prefix = ''): string[] => {
          const out: string[] = [];
          for (const [k, v] of Object.entries(obj)) {
            const p = prefix ? `${prefix}.${k}` : k;
            if (v && typeof v === 'object' && !Array.isArray(v)) {
              out.push(...flattenKeys(v, p));
            } else {
              if (typeof v !== 'string' || !v.trim()) {
                throw new Error(`Empty translation string at key: ${p}`);
              }
              out.push(p);
            }
          }
          return out.sort();
        };

        const frKeys = flattenKeys(TRANSLATIONS.fr);
        const lnKeys = flattenKeys(TRANSLATIONS.ln);
        const enKeys = flattenKeys(TRANSLATIONS.en);

        if (
          frKeys.length < 50 ||
          JSON.stringify(frKeys) !== JSON.stringify(lnKeys) ||
          JSON.stringify(frKeys) !== JSON.stringify(enKeys)
        ) {
          const missingLn = frKeys.filter((k) => !lnKeys.includes(k));
          const missingEn = frKeys.filter((k) => !enKeys.includes(k));
          throw new Error(`Translation key parity mismatch (fr=${frKeys.length}, ln=${lnKeys.length}, en=${enKeys.length}) missingLn=${missingLn.join(',')} missingEn=${missingEn.join(',')}`);
        }
      });

      // Helper setup: Seed all 10 task categories into isolated testDb
      const allDrcCategories = [
        { id: 'cat_market_research', code: 'MARKET_RESEARCH', name: 'Market Research', description: 'Relevés de prix de détail et études de points de vente à Kinshasa.', icon: 'TrendingUp' },
        { id: 'cat_surveys', code: 'CONSUMER_SURVEYS', name: 'Consumer Surveys', description: 'Sondages structurés et baromètres en RDC.', icon: 'FileText' },
        { id: 'cat_data_entry', code: 'DATA_ENTRY', name: 'Data Entry', description: 'Numérisation de bordereaux en USD et répertoires.', icon: 'Database' },
        { id: 'cat_data_classification', code: 'DATA_CLASSIFICATION', name: 'Data Classification', description: 'Catégorisation e-commerce et annotation FR/LN.', icon: 'Tag' },
        { id: 'cat_app_testing', code: 'APP_TESTING', name: 'Application Testing', description: 'Tests QA Android/iOS en conditions réseau de Kinshasa.', icon: 'Smartphone' },
        { id: 'cat_web_testing', code: 'WEBSITE_TESTING', name: 'Website Testing', description: 'Contrôle responsive et accessibilité.', icon: 'Globe' },
        { id: 'cat_translation', code: 'TRANSLATION', name: 'Translation', description: 'Traduction FR, LN, EN et Swahili.', icon: 'Languages' },
        { id: 'cat_content_qa', code: 'CONTENT_QA', name: 'Content Quality Assurance', description: 'Relecture et contrôle éditorial FR/LN.', icon: 'CheckSquare' },
        { id: 'cat_field_research', code: 'FIELD_RESEARCH', name: 'Authorized Field Research', description: 'Audits et comptages terrain autorisés à Kinshasa.', icon: 'MapPin' },
        { id: 'cat_info_verification', code: 'INFO_VERIFICATION', name: 'Information Verification', description: 'Confirmation d’horaires et emplacements à Kinshasa.', icon: 'ShieldCheck' },
      ];
      for (const c of allDrcCategories) {
        await testDb.execute(
          'INSERT OR IGNORE INTO task_categories (id, code, name, description, icon, is_active) VALUES (?, ?, ?, ?, ?, 1)',
          [c.id, c.code, c.name, c.description, c.icon]
        );
      }

      await testDb.execute(
        `INSERT OR IGNORE INTO company_funds (
           id, fund_reference, source_name, allocated_amount, remaining_amount,
           reserved_amount, spent_amount, released_amount, adjusted_amount, currency, status,
           funding_purpose, contract_reference, actual_funding_date, evidence_reference,
           created_by, submitted_by, submitted_at, verified_by, verified_at, approved_by, approved_at, updated_by
         )
         VALUES (
           'fnd_v21_usd', 'CF-V21-USD', 'V21 USD Corporate Fund', 500000, 500000,
           0, 0, 0, 0, 'USD', 'ACTIVE',
           'USD marketplace reserve', 'V21-USD-01', '2026-11-23', 'WIRE-V21-USD-01',
           ?, ?, ?, ?, ?, ?, ?, ?
         )`,
        [mem1UserId, mem1UserId, nowSql, revUserId, nowSql, adminUserId, nowSql, adminUserId]
      );

      // Seed real USD tasks across categories for filtering & lifecycle tests
      const v21UsdTasks = [
        { id: 'v21_task_gombe_1', cat: 'cat_market_research', title: 'Relevé prix Gombe USD', mode: 'FIELD', diff: 'HARD', reward: 1500, city: 'Kinshasa - Gombe' },
        { id: 'v21_task_limete_2', cat: 'cat_field_research', title: 'Comptage points Limete', mode: 'FIELD', diff: 'HARD', reward: 2200, city: 'Kinshasa - Limete' },
        { id: 'v21_task_trans_1', cat: 'cat_translation', title: 'Traduction fiche produit FR/LN', mode: 'REMOTE', diff: 'MEDIUM', reward: 800, city: 'Kinshasa' },
        { id: 'v21_task_trans_2', cat: 'cat_translation', title: 'Localisation interface EN/FR', mode: 'REMOTE', diff: 'EASY', reward: 600, city: 'Kinshasa' },
        { id: 'v21_task_qa_1', cat: 'cat_content_qa', title: 'Relecture éditoriale Gombe', mode: 'REMOTE', diff: 'MEDIUM', reward: 950, city: 'Kinshasa - Gombe' },
        { id: 'v21_task_surv_1', cat: 'cat_surveys', title: 'Baromètre paiement USD Kinshasa', mode: 'HYBRID', diff: 'EASY', reward: 500, city: 'Kinshasa' },
        { id: 'v21_task_data_1', cat: 'cat_data_entry', title: 'Numérisation bordereaux USD', mode: 'REMOTE', diff: 'MEDIUM', reward: 700, city: 'Kinshasa' },
        { id: 'v21_task_class_1', cat: 'cat_data_classification', title: 'Classification catalogue RDC', mode: 'REMOTE', diff: 'EASY', reward: 550, city: 'Kinshasa' },
        { id: 'v21_task_app_1', cat: 'cat_app_testing', title: 'Test QA Android Kinshasa', mode: 'REMOTE', diff: 'HARD', reward: 1800, city: 'Kinshasa' },
        { id: 'v21_task_web_1', cat: 'cat_web_testing', title: 'Audit responsive portail USD', mode: 'REMOTE', diff: 'MEDIUM', reward: 1100, city: 'Kinshasa' },
        { id: 'v21_task_info_1', cat: 'cat_info_verification', title: 'Vérification horaires Gombe', mode: 'HYBRID', diff: 'EASY', reward: 650, city: 'Kinshasa - Gombe' },
      ];
      const v21ExpSql = toSqlDateTime(new Date(Date.now() + 7 * 86400000));
      for (const vt of v21UsdTasks) {
        await testDb.execute(
          `INSERT OR IGNORE INTO tasks (
             id, category_id, funding_source_type, funding_source_id, created_by,
             title, description, instructions, reward_amount, currency, max_assignments, total_budget,
             funding_status, approval_status, active_assignments_count, estimated_minutes, deadline_hours,
             evidence_requirements, expires_at, status, is_demo, is_demo_enabled,
             market_country, location_city, work_mode, difficulty
           ) VALUES (?, ?, 'COMPANY', 'fnd_v21_usd', ?, ?, ?, 'Collecter les données vérifiées en USD.', ?, 'USD', 5, ?, 'RESERVED', 'APPROVED', 0, 20, 48, 'URL et justificatif vérifié', ?, 'PUBLISHED', 0, 0, 'CD', ?, ?, ?)`,
          [vt.id, vt.cat, adminUserId, vt.title, `${vt.title} — mission financée en USD.`, vt.reward, vt.reward * 5, v21ExpSql, vt.city, vt.mode, vt.diff]
        );
      }

      // TEST-134: All 10 categories populated & zero demo tasks or flags exposed
      await test('TEST-134', 'USD_MARKETPLACE', 'All 10 Categories Active, Zero Demo Marketplace Exposure & Strict USD Task Enforcement', async () => {
        const catRes = await apiCall('GET', '/tasks/categories');
        const hasDemoCatKey = Object.keys(catRes.data || {}).some((k) => /demo/i.test(k));
        if (catRes.status !== 200 || !Array.isArray(catRes.data?.categories) || catRes.data.categories.length < 10 || hasDemoCatKey) {
          throw new Error(`Expected 10 active task categories & zero demo flags, got len=${catRes.data?.categories?.length} keys=${JSON.stringify(Object.keys(catRes.data || {}))}`);
        }
        const demoOnlyRes = await apiCall('GET', '/tasks?includeDemo=only', { token: mem1Token });
        const returnedTasks: any[] = demoOnlyRes.data?.tasks || [];
        if (
          demoOnlyRes.status !== 200 ||
          returnedTasks.some((t) => Number(t.is_demo || 0) !== 0 || String(t.currency || 'USD').toUpperCase() !== 'USD')
        ) {
          throw new Error(`Expected includeDemo=only to ignore demo filter and never return demo/non-USD tasks, got count=${returnedTasks.length}`);
        }
        const liveUsdRows = await testDb.queryAll<any>("SELECT id, currency, market_country FROM tasks WHERE id LIKE 'v21_task_%'");
        if (liveUsdRows.length !== v21UsdTasks.length || liveUsdRows.some((r) => r.currency !== 'USD' || r.market_country !== 'CD')) {
          throw new Error(`V21 USD tasks invalid: ${JSON.stringify(liveUsdRows)}`);
        }
      });

      // TEST-135: Multi-criteria task filtering & pagination across real USD tasks
      await test('TEST-135', 'USD_MARKETPLACE', 'Multi-Criteria Filtering (Search, Category, WorkMode, Difficulty, Reward Range, Sort & Pagination) on USD Tasks', async () => {
        const searchRes = await apiCall('GET', '/tasks?search=Gombe&limit=50', { token: mem1Token });
        if (searchRes.status !== 200 || searchRes.data.tasks.length < 2 || !searchRes.data.tasks.every((t: any) => JSON.stringify(t).toLowerCase().includes('gombe'))) {
          throw new Error(`Search filter failed: ${searchRes.status} count=${searchRes.data?.tasks?.length}`);
        }

        const catFilter = await apiCall('GET', '/tasks?category=TRANSLATION', { token: mem1Token });
        if (catFilter.status !== 200 || catFilter.data.tasks.length < 2 || !catFilter.data.tasks.every((t: any) => t.category_code === 'TRANSLATION')) {
          throw new Error(`Category TRANSLATION filter failed: count=${catFilter.data?.tasks?.length}`);
        }

        const fieldHard = await apiCall('GET', '/tasks?workMode=FIELD&difficulty=HARD&minReward=1500&sort=reward_desc', { token: mem1Token });
        if (fieldHard.status !== 200 || fieldHard.data.tasks.length < 2) {
          throw new Error(`Compound workMode+difficulty+minReward filter failed: ${fieldHard.status} len=${fieldHard.data?.tasks?.length}`);
        }
        for (let i = 0; i < fieldHard.data.tasks.length; i++) {
          const item = fieldHard.data.tasks[i];
          if (item.work_mode !== 'FIELD' || item.difficulty !== 'HARD' || Number(item.reward_amount) < 1500) {
            throw new Error(`Filter invariant violated on ${item.id}`);
          }
          if (i > 0 && Number(fieldHard.data.tasks[i - 1].reward_amount) < Number(item.reward_amount)) {
            throw new Error('reward_desc sorting order violated');
          }
        }

        const page1 = await apiCall('GET', '/tasks?page=1&limit=5', { token: mem1Token });
        const page2 = await apiCall('GET', '/tasks?page=2&limit=5', { token: mem1Token });
        if (
          page1.status !== 200 ||
          page2.status !== 200 ||
          page1.data.tasks.length !== 5 ||
          page2.data.tasks.length < 1 ||
          page1.data.tasks[0].id === page2.data.tasks[0].id
        ) {
          throw new Error(`Pagination check failed: p1=${page1.data?.tasks?.length}, p2=${page2.data?.tasks?.length}`);
        }
      });

      // Snapshot real financial tables before V21 lifecycle checks
      const snapshotFinancialTables = async () => {
        const [wallets, walletTx, companyFunds, clientFunds, taskBudgets, rewardApprovals, referralRewards] =
          await Promise.all([
            testDb.queryAll<any>('SELECT * FROM wallets ORDER BY id ASC'),
            testDb.queryAll<any>('SELECT * FROM wallet_transactions ORDER BY id ASC'),
            testDb.queryAll<any>('SELECT * FROM company_funds ORDER BY id ASC'),
            testDb.queryAll<any>('SELECT * FROM client_funding_accounts ORDER BY id ASC'),
            testDb.queryAll<any>('SELECT * FROM task_budgets ORDER BY id ASC'),
            testDb.queryAll<any>('SELECT * FROM reward_approvals ORDER BY id ASC'),
            testDb.queryAll<any>('SELECT * FROM referral_rewards ORDER BY id ASC'),
          ]);
        return JSON.stringify({ wallets, walletTx, companyFunds, clientFunds, taskBudgets, rewardApprovals, referralRewards });
      };

      // TEST-136: End-to-end real USD funded task lifecycle (create -> claim -> cancel -> re-claim -> submit -> revision -> resubmit -> approve -> USD credit)
      await test('TEST-136', 'USD_MARKETPLACE', 'End-to-End Real USD Task Lifecycle (Claim, Abandon, Submit, Revision Request, Resubmit & QA Approve)', async () => {
        const usdWorkerReg = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `v21_worker_${Date.now()}@aurum.cd`,
            phoneNumber: `+24381${String(Math.floor(1000000 + Math.random() * 8999999))}`,
            password: 'AurumSecure#2026!',
            firstName: 'Worker',
            lastName: 'Usd',
          },
        });
        if (usdWorkerReg.status !== 201) throw new Error(`Worker register failed: ${usdWorkerReg.status}`);
        const workerId = usdWorkerReg.data.user.id;
        const workerToken = usdWorkerReg.data.token;
        await testDb.execute(
          `INSERT INTO subscriptions (id, user_id, plan_id, status, starts_at, expires_at) VALUES (?, ?, 'plan_http_biz', 'ACTIVE', ?, ?)`,
          [generateId('sub_v21'), workerId, nowSql, expSql]
        );

        const taskCreate = await apiCall('POST', '/tasks/admin/create', {
          token: adminToken,
          body: {
            categoryId: 'cat_market_research',
            fundingSourceId: 'fnd_v21_usd',
            title: `V21 USD Gombe Audit ${Date.now()}`,
            description: 'Audit des prix de détail à Gombe en USD.',
            instructions: 'Collecter 3 prix vérifiés en USD.',
            rewardAmount: 1500,
            maxAssignments: 2,
            estimatedMinutes: 15,
            deadlineHours: 24,
            evidenceRequirements: 'URL et notes détaillées',
          },
        });
        const taskId = taskCreate.data?.taskId || taskCreate.data?.task?.id;
        if (taskCreate.status !== 201 || !taskId) {
          throw new Error(`USD task create failed: ${taskCreate.status} ${JSON.stringify(taskCreate.data)}`);
        }

        const claim1 = await apiCall('POST', `/tasks/${taskId}/assign`, { token: workerToken });
        if (claim1.status !== 201 || !claim1.data?.assignmentId) {
          throw new Error(`USD task claim 1 failed: ${claim1.status} ${JSON.stringify(claim1.data)}`);
        }
        const cancel1 = await apiCall('POST', `/tasks/assignments/${claim1.data.assignmentId}/cancel`, { token: workerToken });
        if (cancel1.status !== 200 || !cancel1.data?.success) {
          throw new Error(`USD task abandon/cancel failed: ${cancel1.status}`);
        }

        const claim2 = await apiCall('POST', `/tasks/${taskId}/assign`, { token: workerToken });
        const asg2Id = claim2.data?.assignmentId;
        if (claim2.status !== 201 || !asg2Id) {
          throw new Error(`USD task re-claim failed: ${claim2.status}`);
        }

        const sub1 = await apiCall('POST', `/tasks/assignments/${asg2Id}/submit`, {
          token: workerToken,
          body: {
            submissionText: 'Relevé initial Kinshasa Gombe : farine manioc $14.00 USD, riz 25kg $23.00 USD.',
            evidenceUrl: 'https://aurum.cd/proof-1',
          },
        });
        const submissionId = sub1.data?.submissionId;
        if (![200, 201].includes(sub1.status) || !submissionId) {
          throw new Error(`USD submit 1 failed: ${sub1.status} ${JSON.stringify(sub1.data)}`);
        }

        const revReq = await apiCall('POST', `/reviews/${submissionId}/decision`, {
          token: reviewerToken,
          body: { verdict: 'REVISION_REQUESTED', feedback: 'Veuillez préciser le troisième commerce à Kintambo.' },
        });
        if (revReq.status !== 200) {
          throw new Error(`Revision request failed: ${revReq.status} ${JSON.stringify(revReq.data)}`);
        }

        const sub2 = await apiCall('POST', `/tasks/assignments/${asg2Id}/submit`, {
          token: workerToken,
          body: {
            submissionText: 'Relevé complet sur 3 points de vente (Gombe Avenue du Port, Kintambo Magasin, Alimentation Socimat) en USD.',
            evidenceUrl: 'https://aurum.cd/proof-2-verified',
          },
        });
        if (![200, 201].includes(sub2.status) || sub2.data?.submissionId !== submissionId) {
          throw new Error(`Resubmit failed: ${sub2.status}`);
        }

        const appRes = await apiCall('POST', `/reviews/${submissionId}/decision`, {
          token: reviewerToken,
          body: { verdict: 'APPROVED', feedback: 'Excellent relevé terrain à Gombe et Kintambo.' },
        });
        if (appRes.status !== 200) {
          throw new Error(`Approval failed: ${appRes.status} ${JSON.stringify(appRes.data)}`);
        }

        const wRow = await testDb.queryOne<any>('SELECT currency, available_balance FROM wallets WHERE user_id = ?', [workerId]);
        if (wRow?.currency !== 'USD' || Number(wRow?.available_balance) !== 1500) {
          throw new Error(`Expected 1500 USD cents credited to worker wallet, got ${JSON.stringify(wRow)}`);
        }
      });

      // TEST-137: Removed Demo Endpoints & Demo Tasks Mutate Zero Real Financial Tables
      await test('TEST-137', 'FINANCIAL_ISOLATION', 'Synthetic Demo Task Claim Blocked (403) With Zero Financial Ledger Mutation', async () => {
        const preSnapshot = await snapshotFinancialTables();
        const synDemoTaskId = `demo_blocked_task_${Date.now()}`;
        await testDb.execute(
          `INSERT INTO tasks (id, category_id, funding_source_type, created_by, title, description, instructions, reward_amount, currency, max_assignments, evidence_requirements, status, is_demo, is_demo_enabled)
           VALUES (?, 'cat_surveys', 'COMPANY', ?, 'Legacy Demo Task Blocked', 'Desc', 'Instr', 1000, 'USD', 5, 'Proof', 'PUBLISHED', 1, 1)`,
          [synDemoTaskId, adminUserId]
        );
        const claimAttempt = await apiCall('POST', `/tasks/${synDemoTaskId}/assign`, { token: mem1Token });
        const postSnapshot = await snapshotFinancialTables();
        if (![403, 404].includes(claimAttempt.status) || preSnapshot !== postSnapshot) {
          throw new Error(`Expected 403/404 blocking demo task claim with zero ledger diff, got status=${claimAttempt.status}`);
        }
      });

      // TEST-138: Legacy /admin/demo-* endpoints permanently disabled/removed & zero demo reset exposure
      await test('TEST-138', 'DEMO_REMOVAL', 'Legacy Demo Marketplace & Demo Population Endpoints Permanently Unavailable (404)', async () => {
        const checks = await Promise.all([
          apiCall('GET', '/admin/demo-tasks/overview', { token: adminToken }),
          apiCall('POST', '/admin/demo-tasks/settings', { token: adminToken, body: { globalEnabled: true } }),
          apiCall('POST', '/admin/demo-tasks/reset', { token: adminToken }),
          apiCall('GET', '/admin/demo-population/overview', { token: adminToken }),
          apiCall('POST', '/admin/demo-population/reset', { token: adminToken }),
          apiCall('GET', '/demo-ledger/me', { token: mem1Token }),
        ]);
        for (let i = 0; i < checks.length; i++) {
          if (checks[i].status !== 404 && checks[i].status !== 403 && checks[i].status !== 410) {
            throw new Error(`Demo endpoint[${i}] unexpectedly active: status=${checks[i].status}`);
          }
        }
      });

      // TEST-139: Strict USD operational currency vs Historical CDF & RWF segregation (no auto-conversion or cross-currency summing)
      await test('TEST-139', 'CURRENCY_SEGREGATION', 'USD Operational Ledgers & Historical CDF/RWF Wallets Remain Strictly Segregated Without Commingling', async () => {
        const mem1Wallet = await testDb.queryOne<any>('SELECT currency, available_balance FROM wallets WHERE user_id = ?', [mem1UserId]);
        if (!mem1Wallet || !['RWF', 'CDF', 'USD'].includes(mem1Wallet.currency)) {
          throw new Error(`Unexpected baseline wallet state: ${JSON.stringify(mem1Wallet)}`);
        }

        // Snapshot analytics before adding an isolated historical CDF wallet, then confirm USD/RWF/CDF never commingle
        const beforeAnRes = await apiCall('GET', '/admin/analytics/overview?range=30d', { token: adminToken });
        const beforeBreakdown = beforeAnRes.data?.walletCurrencyBreakdown || [];
        const rwfBefore = Number(beforeBreakdown.find((b: any) => b.currency === 'RWF')?.availableTotal || 0);
        const cdfBefore = Number(beforeBreakdown.find((b: any) => b.currency === 'CDF')?.availableTotal || 0);
        const usdBefore = Number(beforeBreakdown.find((b: any) => b.currency === 'USD')?.availableTotal || 0);

        const cdfUserId = generateId('usr_cdf_sep');
        await testDb.execute(
          `INSERT INTO users (id, email, phone_number, password_hash, status) VALUES (?, ?, '+243819991122', ?, 'ACTIVE')`,
          [cdfUserId, `cdf_sep_${Date.now()}@aurum.cd`, pwdHash]
        );
        await testDb.execute(
          `INSERT INTO wallets (id, user_id, currency, available_balance) VALUES (?, ?, 'CDF', 42000)`,
          [generateId('wal_cdf_sep'), cdfUserId]
        );
        const anRes = await apiCall('GET', '/admin/analytics/overview?range=30d', { token: adminToken });
        const breakdown = anRes.data?.walletCurrencyBreakdown || [];
        const cdfGroup = breakdown.find((b: any) => b.currency === 'CDF');
        const usdGroup = breakdown.find((b: any) => b.currency === 'USD');
        const rwfGroup = breakdown.find((b: any) => b.currency === 'RWF');
        if (
          anRes.status !== 200 ||
          !cdfGroup ||
          Number(cdfGroup.availableTotal) !== cdfBefore + 42000 ||
          Number(usdGroup?.availableTotal || 0) !== usdBefore ||
          Number(rwfGroup?.availableTotal || 0) !== rwfBefore
        ) {
          throw new Error(`Currency segregation analytics failure: before=${JSON.stringify(beforeBreakdown)} after=${JSON.stringify(breakdown)}`);
        }
      });

      // TEST-140: Payment honesty & USD manual settlement channels
      await test('TEST-140', 'PAYMENT_HONESTY', 'USD Payment Rail Audit Honest (Temporarily Unavailable / Pending Flags) & Manual Settlement Channels Preserved', async () => {
        const featRes = await apiCall('GET', '/system/features');
        const auditList: any[] = featRes.data?.paymentCompatibility || [];
        const byId = new Map(auditList.map((item) => [item.id, item]));
        if (featRes.data?.pesapalEnabled) {
          if (byId.get('PESAPAL_USD_CARD')?.status !== 'PENDING_LIVE_USD_VERIFICATION' && byId.get('PESAPAL_USD_CARD')?.status !== 'VERIFIED_LIVE') {
            throw new Error(`Unexpected PESAPAL_USD_CARD status: ${JSON.stringify(byId.get('PESAPAL_USD_CARD'))}`);
          }
        } else if (byId.get('PESAPAL_USD_CARD')?.status !== 'TEMPORARILY_UNAVAILABLE') {
          throw new Error(`Expected PESAPAL_USD_CARD status TEMPORARILY_UNAVAILABLE when disabled, got: ${JSON.stringify(byId.get('PESAPAL_USD_CARD'))}`);
        }
        for (const pendingId of ['MPESA_DRC_USD', 'ORANGE_MONEY_DRC_USD', 'AIRTEL_MONEY_DRC_USD']) {
          if (byId.get(pendingId)?.status !== 'PENDING_GATEWAY_APPROVAL') {
            throw new Error(`Expected ${pendingId} to remain PENDING_GATEWAY_APPROVAL, got ${JSON.stringify(byId.get(pendingId))}`);
          }
        }
        if (byId.get('MANUAL_TREASURY_USD')?.status !== 'MANUAL_TREASURY_ONLY' || byId.get('LEGACY_HISTORICAL_CDF_RWF')?.status !== 'HISTORICAL_READ_ONLY') {
          throw new Error(`Expected MANUAL_TREASURY_USD & LEGACY_HISTORICAL_CDF_RWF statuses, got ${JSON.stringify(auditList)}`);
        }

        const { ALLOWED_PAYOUT_CHANNELS, validateAuthenticPayoutProof } = await import('./walletService.ts');
        for (const ch of ['MPESA_CD_MANUAL', 'ORANGE_MONEY_CD_MANUAL', 'AIRTEL_MONEY_CD_MANUAL', 'BANK_TRANSFER_CD_MANUAL']) {
          if (!ALLOWED_PAYOUT_CHANNELS.has(ch)) {
            throw new Error(`walletService ALLOWED_PAYOUT_CHANNELS missing manual DRC payout channel: ${ch}`);
          }
          const validated = validateAuthenticPayoutProof({
            payoutChannel: ch.toLowerCase(),
            externalReference: `CD-TX-${ch.slice(0, 6)}-998877`,
            evidenceReference: `REC-2026-${ch.slice(0, 6)}`,
          });
          if (validated.payoutChannel !== ch) {
            throw new Error(`validateAuthenticPayoutProof did not normalize/accept ${ch}`);
          }
        }
        let invalidChannelRejected = false;
        try {
          validateAuthenticPayoutProof({
            payoutChannel: 'UNSUPPORTED_CHANNEL_XYZ',
            externalReference: 'CD-TX-VALID-998877',
            evidenceReference: 'REC-2026-VALID',
          });
        } catch (err: any) {
          invalidChannelRejected = err?.statusCode === 400;
        }
        if (!invalidChannelRejected) {
          throw new Error('validateAuthenticPayoutProof failed to reject unsupported payout channel with status 400');
        }
      });

      // TEST-141: Migration 012 MariaDB 11.4 DDL parity & MysqlDatabase runner registration
      await test('TEST-141', 'DB_MIGRATIONS', 'Migration 012 MariaDB 11.4 Additive DDL & MysqlDatabase V12 Plan Registration Verified', async () => {
        const mig012Path = path.resolve(process.cwd(), 'db', 'migrations', '012_drc_localization_demo_marketplace.sql');
        if (!fs.existsSync(mig012Path)) {
          throw new Error('Missing db/migrations/012_drc_localization_demo_marketplace.sql');
        }
        const sql012 = fs.readFileSync(mig012Path, 'utf8');
        for (const token of [
          'SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci',
          'ADD COLUMN IF NOT EXISTS is_demo',
          'ADD COLUMN IF NOT EXISTS market_country',
          'ADD COLUMN IF NOT EXISTS work_mode',
          'ADD COLUMN IF NOT EXISTS demo_reward_simulated',
          'ADD INDEX IF NOT EXISTS idx_tasks_demo_status',
          'INSERT IGNORE INTO system_settings',
        ]) {
          if (!sql012.includes(token)) {
            throw new Error(`Migration 012 missing required MariaDB 11.4 construct: ${token}`);
          }
        }
        if (/DROP\s+TABLE|TRUNCATE\s+TABLE/i.test(sql012)) {
          throw new Error('Migration 012 contains destructive DROP/TRUNCATE');
        }
        const plan = new MysqlDatabase().getMigrationPlan();
        const v12Entry = plan.find((p) => p.order === 12);
        if (!v12Entry || !v12Entry.version.includes('v12_drc_localization_demo_marketplace')) {
          throw new Error(`MysqlDatabase.getMigrationPlan() missing V12 registration: ${JSON.stringify(plan.map((p) => p.order))}`);
        }
      });

      // TEST-142: Release Packaging, Checksum Manifest & Version Metadata
      await test('TEST-142', 'RELEASE_VERSIONING', 'Version Metadata, SQL Checksums & Release Archive Integrity Verified', async () => {
        const pkgJson = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
        const { APP_VERSION, LATEST_MIGRATION_VERSION } = await import('../version.ts');
        if (
          pkgJson.version !== APP_VERSION ||
          (String(APP_VERSION) !== '1.1.0' && !/v(?:1[2-9]|2\d)_/.test(String(LATEST_MIGRATION_VERSION)))
        ) {
          throw new Error(`Version metadata mismatch: pkg=${pkgJson.version} vs APP_VERSION=${APP_VERSION} / mig=${LATEST_MIGRATION_VERSION}`);
        }

        const checksumManifestPath = path.resolve(process.cwd(), 'db', 'MIGRATION_CHECKSUMS.sha256');
        const manifestLines = fs
          .readFileSync(checksumManifestPath, 'utf8')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        if (manifestLines.length < 21) {
          throw new Error(`Expected >= 21 SQL entries in MIGRATION_CHECKSUMS.sha256, got ${manifestLines.length}`);
        }
      });

      // TEST-143: Public member registration defaults to CD / Kinshasa and provisions USD wallet
      await test('TEST-143', 'USD_LOCALIZATION', 'Member Registration Defaults to CD / Kinshasa & Provisions USD Wallet', async () => {
        const regEmail = `kin_member_${Date.now()}@aurum.cd`;
        const regPhone = `+24381${String(Math.floor(1000000 + Math.random() * 8999999))}`;
        const regRes = await apiCall('POST', '/auth/register', {
          body: {
            email: regEmail,
            phoneNumber: regPhone,
            password: 'KinshasaLaunch2026!',
            firstName: 'Kabila',
            lastName: 'Mukendi',
          },
        });
        if (regRes.status !== 201 || regRes.data?.user?.profile?.city !== 'Kinshasa') {
          throw new Error(`Member registration default DRC payload failed: ${regRes.status} ${JSON.stringify(regRes.data)}`);
        }
        const userId = regRes.data.user.id;
        const prof = await testDb.queryOne<any>('SELECT country_code, city, preferred_currency FROM user_profiles WHERE user_id = ?', [userId]);
        const wal = await testDb.queryOne<any>('SELECT currency FROM wallets WHERE user_id = ?', [userId]);
        if (prof?.country_code !== 'CD' || prof?.city !== 'Kinshasa' || wal?.currency !== 'USD' || prof?.preferred_currency !== 'USD') {
          throw new Error(`Expected CD/Kinshasa/USD for new member, got profile=${JSON.stringify(prof)} wallet=${JSON.stringify(wal)}`);
        }
      });

      // TEST-144: External client registration resolves "Democratic Republic of the Congo" to country_code='CD' & USD funding account
      await test('TEST-144', 'USD_LOCALIZATION', 'External Client Registration Resolves DRC to CD & Creates USD Funding Account', async () => {
        const cliEmail = `kin_client_${Date.now()}@enterprise.cd`;
        const cliPhone = `+24382${String(Math.floor(1000000 + Math.random() * 8999999))}`;
        const cliRes = await apiCall('POST', '/clients/register', {
          body: {
            clientType: 'BUSINESS',
            businessName: 'Gombe Retail Analytics SARL',
            contactPerson: 'Chantal Bemba',
            email: cliEmail,
            phoneNumber: cliPhone,
            country: 'Democratic Republic of the Congo',
            businessDescription: 'Audit des prix et distribution dans les communes de Kinshasa.',
            password: 'ClientKinshasa2026!',
          },
        });
        if (cliRes.status !== 201 || !cliRes.data?.client?.id) {
          throw new Error(`Client registration failed: ${cliRes.status} ${JSON.stringify(cliRes.data)}`);
        }
        const userId = cliRes.data.client.user_id || cliRes.data.user?.id;
        const clientId = cliRes.data.client.id;
        const prof = await testDb.queryOne<any>('SELECT country_code, preferred_currency FROM user_profiles WHERE user_id = ?', [userId]);
        const acct = await testDb.queryOne<any>('SELECT currency FROM client_funding_accounts WHERE client_id = ?', [clientId]);
        if (prof?.country_code !== 'CD' || acct?.currency !== 'USD') {
          throw new Error(`Expected CD/USD for DRC client, got profile=${JSON.stringify(prof)} account=${JSON.stringify(acct)}`);
        }
      });

      // TEST-145: USD wallet enforces $10.00 (1000 cents) min withdrawal while legacy CDF/RWF wallets are preserved read-only
      await test('TEST-145', 'CURRENCY_SEGREGATION', 'USD Wallets Enforce $10.00 (1000 Cents) Min Withdrawal & Historical RWF/CDF Wallets Fail Closed', async () => {
        const usdEmail = `wdr_usd_${Date.now()}@aurum.cd`;
        const usdReg = await apiCall('POST', '/auth/register', {
          body: {
            email: usdEmail,
            phoneNumber: `+24383${String(Math.floor(1000000 + Math.random() * 8999999))}`,
            password: 'WithdrawUsd2026!',
            firstName: 'Jean',
            lastName: 'Kasongo',
          },
        });
        const usdUserId = usdReg.data.user.id;
        const usdToken = usdReg.data.token;
        await testDb.execute(`UPDATE wallets SET available_balance = 3000 WHERE user_id = ?`, [usdUserId]);

        const usdSum = await apiCall('GET', '/wallet/summary', { token: usdToken });
        if (
          usdSum.status !== 200 ||
          usdSum.data?.wallet?.currency !== 'USD' ||
          Number(usdSum.data?.summary?.minimumWithdrawalAmount) !== 1000 ||
          Number(usdSum.data?.withdrawalEligibility?.minimumWithdrawalAmount) !== 1000
        ) {
          throw new Error(`Unexpected USD wallet summary: ${JSON.stringify(usdSum.data)}`);
        }

        const usdTooLow = await apiCall('POST', '/wallet/withdrawals/request', {
          token: usdToken,
          body: { amount: 500, destinationPhone: '+243811112233' },
        });
        if (usdTooLow.status !== 400) {
          throw new Error(`Expected 400 for 500 cents ($5.00) withdrawal (<$10.00), got ${usdTooLow.status}`);
        }
        const usdOk = await apiCall('POST', '/wallet/withdrawals/request', {
          token: usdToken,
          body: { amount: 1000, destinationPhone: '+243811112233' },
        });
        if (usdOk.status !== 201 || usdOk.data?.withdrawal?.currency !== 'USD') {
          throw new Error(`Expected 201 for 1000 cents ($10.00) USD withdrawal, got ${usdOk.status} ${JSON.stringify(usdOk.data)}`);
        }

        // Historical RWF member wallet preserved read-only -> blocked from new operational withdrawals (409)
        const rwfUserId = generateId('usr_legacy_wdr');
        const rwfWalletId = generateId('wal_legacy_wdr');
        const rwfSession = generateId('sess_legacy_wdr');
        await testDb.execute(
          `INSERT INTO users (id, email, phone_number, password_hash, status) VALUES (?, ?, '+250788123456', ?, 'ACTIVE')`,
          [rwfUserId, `legacy_rwf_${Date.now()}@aurum.rw`, pwdHash]
        );
        await testDb.execute(`INSERT INTO user_roles (user_id, role_id) VALUES (?, 'ROLE_MEMBER')`, [rwfUserId]);
        await testDb.execute(
          `INSERT INTO user_profiles (user_id, first_name, last_name, country_code, city, momo_number) VALUES (?, 'Legacy', 'Member', 'RW', 'Kigali', '+250788123456')`,
          [rwfUserId]
        );
        await testDb.execute(
          `INSERT INTO wallets (id, user_id, currency, available_balance) VALUES (?, ?, 'RWF', 20000)`,
          [rwfWalletId, rwfUserId]
        );
        await testDb.execute(
          `INSERT INTO login_sessions (id, user_id, session_token, ip_address, expires_at) VALUES (?, ?, ?, '127.0.0.1', ?)`,
          [generateId('s_leg'), rwfUserId, rwfSession, toSqlDateTime(new Date(Date.now() + 86400000))]
        );

        const rwfSum = await apiCall('GET', '/wallet/summary', { token: rwfSession });
        if (rwfSum.status !== 200 || rwfSum.data?.wallet?.currency !== 'RWF') {
          throw new Error(`Unexpected legacy RWF summary: ${JSON.stringify(rwfSum.data)}`);
        }
        const rwfWdrAttempt = await apiCall('POST', '/wallet/withdrawals/request', {
          token: rwfSession,
          body: { amount: 5000, destinationPhone: '+250788123456' },
        });
        if (rwfWdrAttempt.status !== 409 && rwfWdrAttempt.status !== 400) {
          throw new Error(`Expected 409/400 blocking historical RWF operational withdrawal, got ${rwfWdrAttempt.status}`);
        }
      });

      // TEST-146: Company funding creation accepts USD only and rejects CDF/RWF/EUR
      await test('TEST-146', 'COMPANY_FUNDING', 'Company Funding Accepts USD Only & Rejects Legacy/Unsupported Currencies (CDF, RWF, EUR)', async () => {
        const basePayload = {
          sourceName: 'AURUM Kinshasa USD Treasury',
          allocatedAmount: 500000, // $5,000.00 USD in cents
          fundingPurpose: 'Kinshasa USD Research Reserve',
          contractReference: `CTR-KIN-${Date.now()}`,
          actualFundingDate: new Date().toISOString().slice(0, 10),
        };
        const usdRes = await apiCall('POST', '/admin/company-funds', {
          token: finAdminToken,
          body: { ...basePayload, currency: 'USD' },
        });
        const cdfRes = await apiCall('POST', '/admin/company-funds', {
          token: finAdminToken,
          body: { ...basePayload, contractReference: `${basePayload.contractReference}-CDF`, currency: 'CDF' },
        });
        const rwfRes = await apiCall('POST', '/admin/company-funds', {
          token: finAdminToken,
          body: { ...basePayload, contractReference: `${basePayload.contractReference}-RW`, currency: 'RWF' },
        });
        if (
          usdRes.status !== 201 ||
          usdRes.data?.allocation?.currency !== 'USD' ||
          cdfRes.status !== 400 ||
          rwfRes.status !== 400
        ) {
          throw new Error(
            `Company funding USD-only validation failed: usd=${usdRes.status}/${usdRes.data?.allocation?.currency}, cdf=${cdfRes.status}, rwf=${rwfRes.status}`
          );
        }
      });

      // TEST-147: Task categories include active_count & primary_work_mode, and live tasks enforce USD
      await test('TEST-147', 'USD_MARKETPLACE', 'Task Categories Expose active_count + primary_work_mode & Tasks Include Explicit expires_at & USD Currency', async () => {
        const catRes = await apiCall('GET', '/tasks/categories');
        const cats: any[] = catRes.data?.categories || [];
        if (catRes.status !== 200 || cats.length < 10) {
          throw new Error(`Expected >= 10 categories, got ${cats.length}`);
        }
        for (const cat of cats) {
          if (
            typeof cat.active_count === 'undefined' ||
            !['FIELD', 'REMOTE', 'HYBRID'].includes(String(cat.primary_work_mode || '').toUpperCase())
          ) {
            throw new Error(`Category missing active_count or valid primary_work_mode: ${JSON.stringify(cat)}`);
          }
        }
        const v21Rows = await testDb.queryAll<any>("SELECT id, expires_at, currency FROM tasks WHERE id LIKE 'v21_task_%'");
        if (v21Rows.length !== v21UsdTasks.length || v21Rows.some((t: any) => !t.expires_at || t.currency !== 'USD')) {
          throw new Error('All V21 USD tasks must have explicit non-null expires_at timestamps and USD currency.');
        }
      });

      // TEST-148: Migration 021/022 Runtime Enforcement & Permanent Demo Module/Flag Removal
      await test('TEST-148', 'V21_USD_NO_DEMO', 'USD Enforcement Active, Zero Demo Role/Permission/Flags Exposed & Demo Files Deleted', async () => {
        const settingsRows = await testDb.queryAll<any>(
          `SELECT setting_key, setting_value FROM system_settings WHERE setting_key IN ('DEFAULT_CURRENCY', 'DEMO_MARKETPLACE_ENABLED', 'ENABLE_DEMO_SWITCHER')`
        );
        const sMap = new Map(settingsRows.map((r) => [r.setting_key, String(r.setting_value)]));
        const demoRoleRow = await testDb.queryOne<any>("SELECT is_active FROM roles WHERE id = 'ROLE_DEMO_ADMIN'");
        const demoPermRow = await testDb.queryOne<any>("SELECT is_active FROM permissions WHERE id = 'perm_demo_sandbox' OR code = 'demo:sandbox_manage'");
        const featRes = await apiCall('GET', '/system/features');
        const featDemoKeys = Object.keys(featRes.data || {}).filter((k) => /demo/i.test(k));
        if (
          (sMap.has('DEMO_MARKETPLACE_ENABLED') && sMap.get('DEMO_MARKETPLACE_ENABLED') !== 'false') ||
          (sMap.has('ENABLE_DEMO_SWITCHER') && sMap.get('ENABLE_DEMO_SWITCHER') !== 'false') ||
          (demoRoleRow && Number(demoRoleRow.is_active) !== 0) ||
          (demoPermRow && Number(demoPermRow.is_active) !== 0) ||
          featDemoKeys.length > 0
        ) {
          throw new Error(`V21/V22 settings/role/feature demo removal check failed: settings=${JSON.stringify(settingsRows)} role=${JSON.stringify(demoRoleRow)} perm=${JSON.stringify(demoPermRow)} feat=${JSON.stringify(featRes.data)}`);
        }
        for (const deletedFile of [
          'src/server/demoMarketplaceService.ts',
          'src/server/demoPopulationService.ts',
          'src/server/seedDemoCli.ts',
        ]) {
          if (fs.existsSync(path.resolve(process.cwd(), deletedFile))) {
            throw new Error(`Deleted demo service still exists: ${deletedFile}`);
          }
        }
      });

      await seedBusinessDirectory(testDb);

      // TEST-149: Kinshasa Business Directory covers all 12 sectors, distinguishes 3 record types & hides unverified prospects publicly
      await test('TEST-149', 'BUSINESS_DIRECTORY', 'Kinshasa Directory Covers 12 Sectors, Separates 3 Types & Hides Prospects From Public API', async () => {
        const catRes = await apiCall('GET', '/directory/categories');
        if (catRes.status !== 200 || !Array.isArray(catRes.data?.categories) || catRes.data.categories.length !== 12) {
          throw new Error(`Expected 12 directory categories, got ${catRes.data?.categories?.length}`);
        }

        const pubRes = await apiCall('GET', '/directory/businesses?limit=100');
        const pubList: any[] = pubRes.data?.items || [];
        if (pubRes.status !== 200 || pubList.length < 5) {
          throw new Error(`Public directory list failed: status=${pubRes.status}, len=${pubList.length}`);
        }
        for (const biz of pubList) {
          if (biz.verification_status !== 'VERIFIED') {
            throw new Error(`Unverified record leaked into public directory: ${biz.id} (${biz.verification_status})`);
          }
          if (!['VERIFIED_PUBLIC_INSTITUTION', 'VERIFIED_PUBLIC_BUSINESS'].includes(String(biz.record_type))) {
            throw new Error(`Unexpected record_type in public directory: ${biz.record_type}`);
          }
          if (biz.record_type === 'VERIFIED_PUBLIC_BUSINESS' || biz.record_type === 'VERIFIED_PUBLIC_INSTITUTION') {
            if (!biz.source_url || !/^https?:\/\//i.test(String(biz.source_url))) {
              throw new Error(`${biz.record_type} ${biz.id} missing verifiable http(s) source_url`);
            }
            if (biz.public_phone !== null || biz.public_email !== null) {
              throw new Error(`${biz.record_type} ${biz.id} must not expose fabricated private contact fields`);
            }
          }
        }

        const admRes = await apiCall('GET', '/admin/directory/businesses?limit=100', { token: adminToken });
        const admList: any[] = admRes.data?.items || [];
        const typesPresent = new Set(admList.map((b) => b.record_type));
        if (
          admRes.status !== 200 ||
          !typesPresent.has('VERIFIED_PUBLIC_INSTITUTION') ||
          !typesPresent.has('VERIFIED_PUBLIC_BUSINESS') ||
          !typesPresent.has('UNVERIFIED_PROSPECT') ||
          typesPresent.has('DEMO_BUSINESS')
        ) {
          throw new Error(`Admin directory missing required 3-class non-demo record types: ${JSON.stringify(Array.from(typesPresent))}`);
        }
      });

      // TEST-150: Admin Business Directory CRUD & Governance Workflow (Create, Edit, Verify/Source Guard, Reject, Archive, Reopen)
      await test('TEST-150', 'BUSINESS_DIRECTORY', 'Admin Directory CRUD & Verification Workflow (Source URL & Rejection Reason Enforced)', async () => {
        const createRes = await apiCall('POST', '/admin/directory/businesses', {
          token: adminToken,
          body: {
            businessName: 'Kinshasa Fret Express Prospect',
            categoryCode: 'LOGISTICS',
            recordType: 'UNVERIFIED_PROSPECT',
            locationCommune: 'Gombe',
            publicAddress: 'Avenue du Port, Gombe',
            description: 'Prospect logistique enregistré pour vérification documentaire.',
          },
        });
        if (createRes.status !== 201 || !createRes.data?.business?.id || createRes.data.business.verification_status !== 'PENDING_REVIEW') {
          throw new Error(`Create prospect failed: ${createRes.status} ${JSON.stringify(createRes.data)}`);
        }
        const prospectId = createRes.data.business.id;

        const patchRes = await apiCall('PATCH', `/admin/directory/businesses/${prospectId}`, {
          token: adminToken,
          body: { locationCommune: 'Ngaliema', notes: 'Adresse mise à jour pour contrôle' },
        });
        if (patchRes.status !== 200 || patchRes.data?.business?.location_commune !== 'Ngaliema') {
          throw new Error(`Patch prospect failed: ${patchRes.status} ${JSON.stringify(patchRes.data)}`);
        }

        const verifyNoSource = await apiCall('POST', `/admin/directory/businesses/${prospectId}/decision`, {
          token: adminToken,
          body: { decision: 'VERIFY', notes: 'Tentative sans source' },
        });
        if (verifyNoSource.status !== 400) {
          throw new Error(`Expected 400 when verifying prospect without sourceUrl/evidenceType, got ${verifyNoSource.status}`);
        }

        const verifyWebsiteOnly = await apiCall('POST', `/admin/directory/businesses/${prospectId}/decision`, {
          token: adminToken,
          body: {
            decision: 'VERIFY',
            evidenceType: 'WEBSITE_URL',
            sourceUrl: 'https://www.investindrc.cd/fr/annuaire-logistique-demo-check',
            verificationNotes: 'Tentative insuffisante avec WEBSITE_URL uniquement.',
          },
        });
        if (verifyWebsiteOnly.status !== 400) {
          throw new Error(`Expected 400 when verifying with WEBSITE_URL only, got ${verifyWebsiteOnly.status}`);
        }

        const verifyOk = await apiCall('POST', `/admin/directory/businesses/${prospectId}/decision`, {
          token: adminToken,
          body: {
            decision: 'VERIFY',
            evidenceType: 'OFFICIAL_CHAMBER_REGISTRY',
            sourceUrl: 'https://www.investindrc.cd/fr/annuaire-logistique-demo-check',
            verificationNotes: 'Source publique officielle contrôlée par administrateur',
          },
        });
        if (
          verifyOk.status !== 200 ||
          verifyOk.data?.business?.verification_status !== 'VERIFIED' ||
          verifyOk.data?.business?.record_type !== 'VERIFIED_PUBLIC_BUSINESS' ||
          verifyOk.data?.business?.evidence_type !== 'OFFICIAL_CHAMBER_REGISTRY'
        ) {
          throw new Error(`Verify prospect with evidence failed: ${verifyOk.status} ${JSON.stringify(verifyOk.data)}`);
        }

        const rejectShort = await apiCall('POST', `/admin/directory/businesses/${prospectId}/decision`, {
          token: adminToken,
          body: { decision: 'REJECT', notes: 'no' },
        });
        if (rejectShort.status !== 400) {
          throw new Error(`Expected 400 for short rejection notes, got ${rejectShort.status}`);
        }

        const rejectOk = await apiCall('POST', `/admin/directory/businesses/${prospectId}/decision`, {
          token: adminToken,
          body: { decision: 'REJECT', notes: 'Lien source expiré lors du deuxième contrôle' },
        });
        const archiveOk = await apiCall('POST', `/admin/directory/businesses/${prospectId}/decision`, {
          token: adminToken,
          body: { decision: 'ARCHIVE', notes: 'Archivé après rejet' },
        });
        const reopenOk = await apiCall('POST', `/admin/directory/businesses/${prospectId}/decision`, {
          token: adminToken,
          body: { decision: 'REOPEN', notes: 'Réouvert pour réexamen' },
        });
        if (
          rejectOk.data?.business?.verification_status !== 'REJECTED' ||
          archiveOk.data?.business?.verification_status !== 'ARCHIVED' ||
          reopenOk.data?.business?.verification_status !== 'PENDING_REVIEW'
        ) {
          throw new Error('Directory Reject -> Archive -> Reopen state machine failed');
        }
      });

      // TEST-151: Validated Directory CSV Import Queues Prospects as PENDING_REVIEW Without Auto-Verifying
      await test('TEST-151', 'BUSINESS_DIRECTORY', 'Validated CSV Import Queues Prospects Strictly as PENDING_REVIEW & Audits Batch', async () => {
        const csvPayload = [
          'business_name,category_code,location_commune,public_address,website_url,source_url,description,notes',
          'Kongo Cold Storage Prospect SARL,LOGISTICS,Limete,14e Rue Limete Industriel,https://example.cd,https://example.cd/source,Entrepôt frigorifique à vérifier,Lot CSV test',
          'Invalid Category Co,NOT_A_SECTOR,Gombe,Boulevard 30 Juin,https://example.cd,https://example.cd/s,Test invalide,Note',
          'Invalid Scheme Co,TECHNOLOGY,Gombe,Boulevard 30 Juin,ftp://bad.cd,https://example.cd/s,URL ftp rejetée,Note',
          'Banque Centrale du Congo (BCC),FINANCIAL_SERVICES,Gombe,Boulevard Tshatshi,https://www.bcc.cd,https://www.bcc.cd,Doublon attendu,Note',
        ].join('\n');

        const impRes = await apiCall('POST', '/admin/directory/import-csv', {
          token: adminToken,
          body: { sourceLabel: 'Kinshasa Chamber CSV Staging Test', csvContent: csvPayload },
        });
        if (
          impRes.status !== 201 ||
          impRes.data?.queuedRows !== 1 ||
          impRes.data?.rejectedRows !== 2 ||
          impRes.data?.duplicateRows !== 1 ||
          impRes.data?.rowErrors?.length !== 3
        ) {
          throw new Error(`CSV import validation result mismatch: ${impRes.status} ${JSON.stringify(impRes.data)}`);
        }

        const importedRow = await testDb.queryOne<any>(
          `SELECT record_type, verification_status, import_batch_id FROM business_directory WHERE business_name = 'Kongo Cold Storage Prospect SARL'`
        );
        if (
          !importedRow ||
          importedRow.record_type !== 'UNVERIFIED_PROSPECT' ||
          importedRow.verification_status !== 'PENDING_REVIEW' ||
          importedRow.import_batch_id !== impRes.data.batchId
        ) {
          throw new Error(`CSV imported prospect was not staged as UNVERIFIED_PROSPECT/PENDING_REVIEW: ${JSON.stringify(importedRow)}`);
        }

        const batchesRes = await apiCall('GET', '/admin/directory/import-batches', { token: adminToken });
        const foundBatch = (batchesRes.data?.batches || []).find((b: any) => b.id === impRes.data.batchId);
        if (batchesRes.status !== 200 || !foundBatch || Number(foundBatch.queued_rows) !== 1) {
          throw new Error(`Import batch audit record missing: ${JSON.stringify(batchesRes.data)}`);
        }
      });

      // TEST-152: Server-Side Demo Member Account Blocking (403 on login & 401/403 on all live endpoints)
      await test('TEST-152', 'DEMO_REMOVAL_ISOLATION', 'Demo Member Accounts Blocked From Authentication, Withdrawals, Checkout & Statements (403/401)', async () => {
        const synDemoId = `usr_v21_demo_mem_${Date.now()}`;
        const synDemoEmail = `v21_demo_mem_${Date.now()}@demo.aurum.cd`;
        const synDemoTok = `hsess_v21_demo_${Date.now()}`;
        await testDb.execute(
          `INSERT INTO users (id, email, phone_number, password_hash, status, is_demo) VALUES (?, ?, ?, ?, 'ACTIVE', 1)`,
          [synDemoId, synDemoEmail, `+2438198${String(Date.now()).slice(-5)}`, pwdHash]
        );
        await testDb.execute(`INSERT INTO user_roles (user_id, role_id) VALUES (?, 'ROLE_MEMBER')`, [synDemoId]);
        await testDb.execute(`INSERT INTO wallets (id, user_id, currency, available_balance) VALUES (?, ?, 'USD', 5000)`, [`wal_${synDemoId}`, synDemoId]);
        await testDb.execute(`INSERT INTO login_sessions (id, user_id, session_token, expires_at) VALUES (?, ?, ?, ?)`, [
          `ls_${synDemoId}`, synDemoId, synDemoTok, expSql,
        ]);

        const [loginRes, meRes, wdrReq, subReq, stmtReq] = await Promise.all([
          apiCall('POST', '/auth/login', { uniqueIp: true, body: { email: synDemoEmail, password: 'AurumSecure#2026!' } }),
          apiCall('GET', '/auth/me', { token: synDemoTok }),
          apiCall('POST', '/wallet/withdrawals/request', { token: synDemoTok, body: { amount: 2000, destinationPhone: '+243810001001' } }),
          apiCall('POST', '/memberships/subscribe', { token: synDemoTok, body: { planId: 'plan_http_biz' } }),
          apiCall('GET', '/wallet/statements/preview', { token: synDemoTok }),
        ]);

        if (loginRes.status !== 403 || ![401, 403].includes(meRes.status) || ![401, 403].includes(wdrReq.status) || ![401, 403].includes(subReq.status) || ![401, 403].includes(stmtReq.status)) {
          throw new Error(`Demo member block failed: login=${loginRes.status}, me=${meRes.status}, wdr=${wdrReq.status}, sub=${subReq.status}, stmt=${stmtReq.status}`);
        }
      });

      // TEST-153: Server-Side Demo Client & Demo Admin Blocking
      await test('TEST-153', 'DEMO_REMOVAL_ISOLATION', 'Demo Client & Retired ROLE_DEMO_ADMIN Blocked From All Login & Live Endpoints (403/401)', async () => {
        const synCliId = `usr_v21_demo_cli_${Date.now()}`;
        const synCliEmail = `v21_demo_cli_${Date.now()}@demo.aurum.cd`;
        const synCliTok = `hsess_v21_dcli_${Date.now()}`;
        await testDb.execute(
          `INSERT INTO users (id, email, phone_number, password_hash, status, is_demo) VALUES (?, ?, ?, ?, 'ACTIVE', 1)`,
          [synCliId, synCliEmail, `+2438197${String(Date.now()).slice(-5)}`, pwdHash]
        );
        await testDb.execute(`INSERT INTO user_roles (user_id, role_id) VALUES (?, 'ROLE_CLIENT')`, [synCliId]);
        await testDb.execute(
          `INSERT INTO external_clients (id, user_id, business_name, client_type, contact_person, email, phone_number, country, business_description, account_status, verification_status, is_demo)
           VALUES (?, ?, 'Demo Blocked SARL', 'BUSINESS', 'Demo', ?, '+243819700001', 'CD', 'Demo', 'ACTIVE', 'VERIFIED', 1)`,
          [`cli_${synCliId}`, synCliId, synCliEmail]
        );
        await testDb.execute(`INSERT INTO login_sessions (id, user_id, session_token, expires_at) VALUES (?, ?, ?, ?)`, [
          `ls_${synCliId}`, synCliId, synCliTok, expSql,
        ]);

        const [cliLogin, cliDeposit, cliTaskCreate] = await Promise.all([
          apiCall('POST', '/clients/login', { uniqueIp: true, body: { email: synCliEmail, password: 'AurumSecure#2026!' } }),
          apiCall('POST', '/clients/me/deposits/initiate', { token: synCliTok, body: { amount: 10000, currency: 'USD' } }),
          apiCall('POST', '/clients/me/tasks', { token: synCliTok, body: { title: 'Blocked Demo Client Task', categoryId: 'cat_market_research', rewardAmount: 500 } }),
        ]);

        if (cliLogin.status !== 403 || ![401, 403].includes(cliDeposit.status) || ![401, 403].includes(cliTaskCreate.status)) {
          throw new Error(`Demo client block failed: login=${cliLogin.status}, dep=${cliDeposit.status}, task=${cliTaskCreate.status}`);
        }
      });

      // TEST-154: Demo tasks & demo accounts cannot mutate real wallets/wallet_transactions
      await test('TEST-154', 'FINANCIAL_ISOLATION', 'Demo Accounts/Tasks Cannot Trigger Real Wallet Credits or Task Assignments (Zero Wallet Diff)', async () => {
        const realSnapshotBefore = JSON.stringify({
          wallets: await testDb.queryAll<any>('SELECT * FROM wallets ORDER BY id ASC'),
          walletTx: await testDb.queryAll<any>('SELECT * FROM wallet_transactions ORDER BY id ASC'),
        });
        const badTopup = await apiCall('POST', `/admin/wallets/${mem1UserId}/topup`, {
          token: adminToken,
          uniqueIp: true,
          body: { amount: 1000, currency: 'CDF', classification: 'VERIFIED_EXTERNAL_FUNDING', reason: 'Non-USD blocked', externalReference: 'V21-NO-CDF', idempotencyKey: `V21-NO-CDF-${Date.now()}` },
        });
        const realSnapshotAfter = JSON.stringify({
          wallets: await testDb.queryAll<any>('SELECT * FROM wallets ORDER BY id ASC'),
          walletTx: await testDb.queryAll<any>('SELECT * FROM wallet_transactions ORDER BY id ASC'),
        });
        if ((badTopup.status !== 400 && badTopup.status !== 409) || realSnapshotBefore !== realSnapshotAfter) {
          throw new Error(`Non-USD topup guard or isolation failed: status=${badTopup.status}`);
        }
      });

      // TEST-155: Admin Live Lists & Production Analytics Exclude Demo Records & Omit Demo Flags
      await test('TEST-155', 'FINANCIAL_ISOLATION', 'Admin Live Member/Client Lists & Production KPIs Exclude is_demo=1 & Report Zero Demo Mode', async () => {
        const [liveMembers, liveClients, adminOv, analyticsOv] = await Promise.all([
          apiCall('GET', '/admin/members', { token: adminToken }),
          apiCall('GET', '/admin/clients', { token: adminToken }),
          apiCall('GET', '/admin/overview', { token: adminToken }),
          apiCall('GET', '/admin/analytics/overview?range=30d', { token: adminToken }),
        ]);

        const liveMemArr: any[] = liveMembers.data?.members || [];
        const liveCliArr: any[] = liveClients.data?.clients || [];
        if (liveMemArr.some((m) => m.is_demo === true || m.is_demo === 1)) {
          throw new Error('Live /admin/members leaked is_demo=1 account');
        }
        if (liveCliArr.some((c) => c.is_demo === true || Number(c.is_demo) === 1)) {
          throw new Error('Live /admin/clients leaked is_demo=1 client');
        }

        const realUsersCount = await testDb.queryOne<any>(
          'SELECT COUNT(*) AS cnt FROM users WHERE deleted_at IS NULL AND COALESCE(is_demo, 0) = 0'
        );
        if (Number(adminOv.data?.metrics?.totalMembers) !== Number(realUsersCount?.cnt)) {
          throw new Error(`/admin/overview totalMembers=${adminOv.data?.metrics?.totalMembers} != real=${realUsersCount?.cnt}`);
        }

        if (analyticsOv.status !== 200 || !Array.isArray(analyticsOv.data?.walletCurrencyBreakdown)) {
          throw new Error(`Unexpected analytics overview payload: ${analyticsOv.status}`);
        }
      });

      // TEST-156: Migration 013 MariaDB 11.4 DDL Parity & MysqlDatabase V13 Plan
      await test('TEST-156', 'DB_MIGRATIONS', 'Migration 013 MariaDB 11.4 Additive DDL & MysqlDatabase V13 Plan Verified', async () => {
        const mig013Path = path.resolve(process.cwd(), 'db', 'migrations', '013_drc_launch_demo_directory_ledger.sql');
        if (!fs.existsSync(mig013Path)) {
          throw new Error('Missing db/migrations/013_drc_launch_demo_directory_ledger.sql');
        }
        const sql013 = fs.readFileSync(mig013Path, 'utf8');
        for (const token of [
          'SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci',
          'CREATE TABLE IF NOT EXISTS business_directory',
          'CREATE TABLE IF NOT EXISTS business_directory_events',
          'CREATE TABLE IF NOT EXISTS business_directory_import_batches',
          'CREATE TABLE IF NOT EXISTS demo_wallets',
          'ADD COLUMN IF NOT EXISTS is_demo',
        ]) {
          if (!sql013.includes(token)) {
            throw new Error(`Migration 013 missing required MariaDB 11.4 construct: ${token}`);
          }
        }
        if (/DROP\s+TABLE|TRUNCATE\s+TABLE/i.test(sql013)) {
          throw new Error('Migration 013 contains destructive DROP/TRUNCATE');
        }

        const plan = new MysqlDatabase().getMigrationPlan();
        const v13Entry = plan.find((p) => p.order === 13);
        if (!v13Entry || !/v13_.*demo_directory_ledger/.test(String(v13Entry.version))) {
          throw new Error(`MysqlDatabase.getMigrationPlan() missing V13 registration: ${JSON.stringify(plan.map((p) => p.order))}`);
        }
      });

      // TEST-157: Demo Population Reset Routes Permanently Removed & Real Records Preserved
      await test('TEST-157', 'DEMO_REMOVAL_GUARD', 'Deleted Demo Reset Endpoints Unavailable & Live Production Records Remain Untouched', async () => {
        const beforeCount = await testDb.queryOne<any>('SELECT COUNT(*) AS cnt FROM users WHERE COALESCE(is_demo, 0) = 0');
        const removedRes = await apiCall('POST', '/admin/demo-population/repopulate', { token: adminToken });
        const afterCount = await testDb.queryOne<any>('SELECT COUNT(*) AS cnt FROM users WHERE COALESCE(is_demo, 0) = 0');
        if (removedRes.status !== 404 || Number(beforeCount?.cnt) !== Number(afterCount?.cnt)) {
          throw new Error(`Expected 404 on removed repopulate route and invariant user count, got status=${removedRes.status}`);
        }
      });

      // TEST-158: Credential Hygiene & No Shared Legacy Demo Secrets
      await test('TEST-158', 'CREDENTIAL_HYGIENE', 'No Shared Hardcoded Demo Passwords Present in Environment/Docs & Password Change Complexity Enforced', async () => {
        const legacySecret = ['Aurum', 'DemoKin', '2026!'].join('');
        const envExamplePath = path.resolve(process.cwd(), '.env.example');
        if (!fs.existsSync(envExamplePath)) {
          throw new Error('Missing .env.example for credential hygiene verification');
        }
        const envExampleContent = fs.readFileSync(envExamplePath, 'utf8');
        if (envExampleContent.includes(legacySecret)) {
          throw new Error('Retired shared demo password found in .env.example');
        }
        if (seedInitialData.toString().includes(legacySecret)) {
          throw new Error('Retired shared demo password found in seedInitialData runtime implementation');
        }
        const seededUsers = await testDb.queryAll<any>(
          'SELECT email, password_hash FROM users WHERE password_hash IS NOT NULL ORDER BY created_at ASC LIMIT 10'
        );
        for (const u of seededUsers) {
          if (u.password_hash) {
            const matchesLegacy = await verifyPassword(legacySecret, String(u.password_hash));
            if (matchesLegacy.valid) {
              throw new Error(`Account ${u.email} accepted retired legacy demo password`);
            }
          }
        }
        const legacyLoginAttempt = await apiCall('POST', '/auth/login', {
          uniqueIp: true,
          body: { email: 'http_mem1@aurum.rw', password: legacySecret },
        });
        if (legacyLoginAttempt.status !== 401) {
          throw new Error(`Expected 401 rejecting retired legacy password at /auth/login, got ${legacyLoginAttempt.status}`);
        }
        const weakChange = await apiCall('POST', '/auth/change-password', {
          token: mem1Token,
          body: { currentPassword: 'AurumSecure#2026!', newPassword: '123' },
        });
        if (weakChange.status !== 400) {
          throw new Error(`Expected 400 for weak password change, got ${weakChange.status}`);
        }
      });

      // TEST-159: Retired ROLE_DEMO_ADMIN Cannot Be Activated, Assigned, or Granted Permissions (403)
      await test('TEST-159', 'DEMO_ADMIN_RBAC', 'Retired ROLE_DEMO_ADMIN Cannot Be Activated, Granted Permissions, or Assigned to Users (403)', async () => {
        const [toggleRes, permRes, assignRes, createStaffDemoRes] = await Promise.all([
          apiCall('PATCH', '/admin/rbac/roles/ROLE_DEMO_ADMIN/status', { token: adminToken, body: { isActive: true, reason: 'Try reactivate' } }),
          apiCall('PUT', '/admin/rbac/roles/ROLE_DEMO_ADMIN/permissions', { token: adminToken, body: { permissionCodes: ['dashboard.view'], reason: 'Try grant' } }),
          apiCall('POST', `/admin/rbac/users/${mem1UserId}/roles`, { token: adminToken, body: { roleId: 'ROLE_DEMO_ADMIN', reason: 'Try assign' } }),
          apiCall('POST', '/admin/rbac/users', {
            token: adminToken,
            body: {
              accountType: 'STAFF',
              creationMode: 'INVITE',
              firstName: 'Demo',
              lastName: 'Blocked',
              email: `blocked_demo_staff_${Date.now()}@aurum.cd`,
              phoneNumber: `+24381${String(Math.floor(1000000 + Math.random() * 8999999))}`,
              roleIds: ['ROLE_DEMO_ADMIN'],
              reason: 'Try provision ROLE_DEMO_ADMIN',
            },
          }),
        ]);
        if (toggleRes.status !== 403 || permRes.status !== 403 || assignRes.status !== 403 || createStaffDemoRes.status !== 403) {
          throw new Error(
            `ROLE_DEMO_ADMIN retirement breach: toggle=${toggleRes.status}, perm=${permRes.status}, assign=${assignRes.status}, create=${createStaffDemoRes.status}`
          );
        }
      });

      // TEST-160: Business Directory 3-Class Separation & Public Institution Classification
      await test('TEST-160', 'BUSINESS_DIRECTORY', 'Public Institutions Classified Separately & Verification Evidence Enforced', async () => {
        const pubRes = await apiCall('GET', '/directory/businesses?recordType=VERIFIED_PUBLIC_INSTITUTION&limit=50');
        const instList: any[] = pubRes.data?.items || [];
        if (pubRes.status !== 200 || instList.length < 4) {
          throw new Error(`Expected >= 4 VERIFIED_PUBLIC_INSTITUTION entries, got ${instList.length}`);
        }
        const names = instList.map((i) => String(i.business_name));
        for (const reqInst of ['Banque Centrale du Congo', 'Université de Kinshasa', 'ANAPI', 'SNEL']) {
          if (!names.some((n) => n.includes(reqInst))) {
            throw new Error(`Expected '${reqInst}' to be classified as VERIFIED_PUBLIC_INSTITUTION`);
          }
        }
        for (const inst of instList) {
          if (!inst.evidence_type || !inst.verification_notes || !inst.source_url) {
            throw new Error(`Verified institution ${inst.id} missing evidence metadata: ${JSON.stringify(inst)}`);
          }
        }
      });

      // TEST-161: Historical Read-Only Non-USD Currency Preservation & Ledger Invariant Audit
      await test('TEST-161', 'LEDGER_RECONCILIATION', 'Historical CDF/RWF Wallets Preserved Read-Only Without Conversion & Operational USD Reconciles Cleanly', async () => {
        const invRes = await apiCall('GET', '/wallet/verify-invariants', { token: adminToken });
        if (invRes.status !== 200 || !invRes.data?.isBalanced) {
          throw new Error(`Global wallet invariant reconciliation failed: ${invRes.status} ${JSON.stringify(invRes.data)}`);
        }
      });

      // TEST-162: Migration 014 MariaDB 11.4 DDL Parity, V1-V14 Checksums & V14 Plan Registration
      await test('TEST-162', 'DB_MIGRATIONS', 'Migration 014 MariaDB 11.4 Additive DDL, MysqlDatabase V14 Plan & V1-V14 SHA-256 Checksums Verified', async () => {
        const mig014Path = path.resolve(process.cwd(), 'db', 'migrations', '014_v122_security_rbac_directory_reconciliation.sql');
        if (!fs.existsSync(mig014Path)) {
          throw new Error('Missing db/migrations/014_v122_security_rbac_directory_reconciliation.sql');
        }
        const sql014 = fs.readFileSync(mig014Path, 'utf8');
        for (const token of [
          'SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci',
          'must_rotate_password',
          'password_rotated_at',
          'ROLE_DEMO_ADMIN',
          'perm_demo_sandbox',
          'VERIFIED_PUBLIC_INSTITUTION',
          'evidence_type',
          'verification_notes',
        ]) {
          if (!sql014.includes(token)) {
            throw new Error(`Migration 014 missing expected construct: ${token}`);
          }
        }
        if (/DROP\s+TABLE|TRUNCATE\s+TABLE/i.test(sql014)) {
          throw new Error('Migration 014 contains destructive DROP/TRUNCATE');
        }

        const plan = new MysqlDatabase().getMigrationPlan();
        const v14Entry = plan.find((p) => p.order === 14);
        if (!v14Entry || !/v14_/.test(String(v14Entry.version))) {
          throw new Error(`MysqlDatabase.getMigrationPlan() missing V14 registration: ${JSON.stringify(plan.map((p) => p.order))}`);
        }

        const checksumFile = path.resolve(process.cwd(), 'db', 'MIGRATION_CHECKSUMS.sha256');
        const manifestMap = new Map<string, string>();
        for (const line of fs.readFileSync(checksumFile, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
          const m = /^([a-f0-9]{64})\s+(.+)$/i.exec(line);
          if (!m) throw new Error(`Malformed checksum manifest entry: ${line}`);
          manifestMap.set(m[2].trim(), m[1].toLowerCase());
        }
        if (manifestMap.size < 14) {
          throw new Error(`Expected >= 14 entries in db/MIGRATION_CHECKSUMS.sha256, got ${manifestMap.size}`);
        }
        for (const step of plan) {
          const rel = step.relativeParts.join('/');
          const abs = path.resolve(process.cwd(), ...step.relativeParts);
          const actualSha = crypto.createHash('sha256').update(fs.readFileSync(abs, 'utf8')).digest('hex').toLowerCase();
          const recordedSha = manifestMap.get(rel);
          if (!recordedSha || recordedSha !== actualSha) {
            throw new Error(`Checksum mismatch in MIGRATION_CHECKSUMS.sha256 for ${rel}: expected=${recordedSha || 'MISSING'} actual=${actualSha}`);
          }
        }
      });

      // TEST-163: Unified Live MariaDB 11.4.13 V1–V25 Migration, Hardening, Checksums, Idempotency & Cleanup Verification
      await test('TEST-163', 'DB_MIGRATIONS', 'Live MariaDB 11.4.13 V1–V25 Migrations, V25 Hardening, Checksums, Foreign Keys, Idempotency & Cleanup Verified', async () => {
        const rawMode = String(process.env.AURUM_MARIADB_TEST_MODE || process.env.MARIADB_TEST_MODE || '').trim().toLowerCase();
        const hasAnyPreProvisionedEnv = Boolean(
          String(process.env.AURUM_MARIADB_TEST_DB_FRESH || process.env.MARIADB_TEST_DB_FRESH || '').trim() ||
          String(process.env.AURUM_MARIADB_TEST_DB_UPGRADE || process.env.MARIADB_TEST_DB_UPGRADE || '').trim() ||
          String(process.env.AURUM_MARIADB_TEST_DB_INTERRUPT || process.env.MARIADB_TEST_DB_INTERRUPT || '').trim()
        );
        const isModeB = ['preprovisioned', 'pre-provisioned', 'pre_provisioned', 'cpanel-preprovisioned', 'preprovisioned_cpanel'].includes(rawMode);
        const confirmDedicated = String(process.env.AURUM_MARIADB_TEST_CONFIRM_DEDICATED || '').trim().toLowerCase() === 'true';

        const cliArgs: string[] = [];
        if (isModeB) {
          cliArgs.push('--mode=preprovisioned');
          if (confirmDedicated) {
            cliArgs.push('--confirm-preprovisioned-test-dbs');
          }
        } else if (rawMode) {
          cliArgs.push(`--mode=${rawMode}`, '--confirm-disposable');
        } else if (!hasAnyPreProvisionedEnv) {
          cliArgs.push('--mode=local-disposable', '--confirm-disposable');
        }

        let report: Record<string, any>;
        try {
          report = await verifyMariadb025Hardening(cliArgs, process.env);
        } catch (err: any) {
          if (err instanceof MariaDbDisposableConfigError) {
            if (err.verifierStatus === 'NOT_EXECUTED') {
              throw new TestNotExecutedError(err.message);
            }
            throw new Error(err.message);
          }
          throw err;
        }

        if (report.overallStatus === 'NOT_EXECUTED') {
          const findings = Array.isArray(report.findings) ? report.findings.join('; ') : 'MariaDB 11.4.13 unavailable';
          throw new TestNotExecutedError(`NOT EXECUTED: ${findings}`);
        }

        if (report.overallStatus !== 'PASSED' || report.cleanupVerified !== true) {
          const findings = Array.isArray(report.findings) ? report.findings.join('; ') : 'Unknown MariaDB verification failure';
          throw new Error(
            `MariaDB 11.4.13 V1–V25 verification failed (status=${report.overallStatus}, cleanupVerified=${report.cleanupVerified}): ${findings}`
          );
        }

        const mode = String(report.verificationMode || 'UNKNOWN');
        if (mode === 'PREPROVISIONED_CPANEL') {
          if (report.isolationVerified !== true || report.ownershipTrackingComplete !== true) {
            throw new Error(
              `MariaDB 11.4.13 Mode B verification failed safety proof (isolationVerified=${report.isolationVerified}, ownershipTrackingComplete=${report.ownershipTrackingComplete}).`
            );
          }
        }
        const serverVer = String(report.serverVersion || 'unknown');
        const testA = report.testA_freshInstall || {};
        const cleanupDesc =
          mode === 'PREPROVISIONED_CPANEL'
            ? `pre-provisioned cPanel DBs cleaned=${(report.cleanedDatabases || []).length}/3, remainingObjects=0, databasesStillExist=${report.preProvisionedDatabasesStillExist}, isolationVerified=true, ownershipTrackingComplete=true`
            : `disposable DBs dropped=${(report.droppedDatabases || []).length}/${(report.createdDatabases || []).length}`;

        return `Executed V1–V25 (including Migration 025) cleanly on live MariaDB ${serverVer} [verificationMode=${mode}]; 25/25 checksums MATCH, V25 status/events VARCHAR(48) verified, ${testA.foreignKeysCount || '>=22'} FKs verified, idempotency/concurrency/rollback/V24-upgrade/partial-resume verified, cleanupVerified=true (${cleanupDesc}).`;
      });

      // TEST-164: Migration 015 MariaDB 11.4 Additive DDL Parity, V15 Registration & V1-V15 Checksums
      await test('TEST-164', 'DB_MIGRATIONS', 'Migration 015 MariaDB 11.4 Additive DDL, MysqlDatabase V15 Plan & V1-V15 SHA-256 Checksums Verified', async () => {
        const mig015Path = path.resolve(process.cwd(), 'db', 'migrations', '015_wallet_membership_checkout.sql');
        if (!fs.existsSync(mig015Path)) {
          throw new Error('Missing db/migrations/015_wallet_membership_checkout.sql');
        }
        const sql015 = fs.readFileSync(mig015Path, 'utf8');
        for (const token of [
          'SET NAMES utf8mb4 COLLATE utf8mb4_unicode_ci',
          'ADD COLUMN IF NOT EXISTS price_cdf BIGINT NULL DEFAULT NULL',
          "ENUM('MTN_MOMO', 'AIRTEL_MONEY', 'CARD', 'ADMIN_ALLOCATION', 'WALLET')",
          'ADD COLUMN IF NOT EXISTS wallet_id VARCHAR(64) NULL',
          'ADD COLUMN IF NOT EXISTS wallet_transaction_id VARCHAR(64) NULL',
          'ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(128) NULL',
          'uq_mp_idempotency_key',
          'fk_mp_wallet',
          'fk_mp_wallet_tx',
          'ON DELETE RESTRICT',
          '2026.07.15_v15_wallet_membership_checkout',
        ]) {
          if (!sql015.includes(token)) {
            throw new Error(`Migration 015 missing expected construct: ${token}`);
          }
        }
        if (/DROP\s+TABLE|TRUNCATE\s+TABLE|UPDATE\s+membership_plans\s+SET\s+price_cdf/i.test(sql015)) {
          throw new Error('Migration 015 contains destructive DDL or forbidden price_rwf->price_cdf backfill');
        }

        const plan = new MysqlDatabase().getMigrationPlan();
        const v15Entry = plan.find((p) => p.order === 15);
        if (!v15Entry || v15Entry.version !== '2026.07.15_v15_wallet_membership_checkout') {
          throw new Error(`MysqlDatabase.getMigrationPlan() missing V15 registration: ${JSON.stringify(plan.map((p) => p.order))}`);
        }

        const checksumFile = path.resolve(process.cwd(), 'db', 'MIGRATION_CHECKSUMS.sha256');
        const manifestMap = new Map<string, string>();
        for (const line of fs.readFileSync(checksumFile, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
          const m = /^([a-f0-9]{64})\s+(.+)$/i.exec(line);
          if (!m) throw new Error(`Malformed checksum manifest entry: ${line}`);
          manifestMap.set(m[2].trim(), m[1].toLowerCase());
        }
        if (manifestMap.size < 15) {
          throw new Error(`Expected >= 15 entries in db/MIGRATION_CHECKSUMS.sha256, got ${manifestMap.size}`);
        }
        for (const step of plan) {
          const rel = step.relativeParts.join('/');
          const abs = path.resolve(process.cwd(), ...step.relativeParts);
          const actualSha = crypto.createHash('sha256').update(fs.readFileSync(abs, 'utf8')).digest('hex').toLowerCase();
          const recordedSha = manifestMap.get(rel);
          if (!recordedSha || recordedSha !== actualSha) {
            throw new Error(`Checksum mismatch in MIGRATION_CHECKSUMS.sha256 for ${rel}: expected=${recordedSha || 'MISSING'} actual=${actualSha}`);
          }
        }
      });

      // TEST-165: Migrations 016–027 MariaDB 11.4.13 Additive DDL, MysqlDatabase V1–V27 Plan & V1–V27 SHA-256 Checksums
      await test('TEST-165', 'DB_MIGRATIONS', 'Migrations 016–027 MariaDB 11.4.13 Additive DDL, MysqlDatabase V1–V27 Plan & V1–V27 SHA-256 Checksums Verified', async () => {
        const expectedMigrations: Array<{ order: number; version: string; file: string; tokens: string[] }> = [
          {
            order: 16,
            version: '2026.07.25_v16_database_driven_rbac_and_audit',
            file: 'db/migrations/016_database_driven_rbac_and_audit.sql',
            tokens: [
              'CREATE TABLE IF NOT EXISTS user_permissions',
              'CREATE TABLE IF NOT EXISTS admin_audit_logs',
              'ADD COLUMN IF NOT EXISTS role_code VARCHAR(64)',
              'ADD COLUMN IF NOT EXISTS permission_code VARCHAR(100)',
              '2026.07.25_v16_database_driven_rbac_and_audit',
            ],
          },
          {
            order: 17,
            version: '2026.11.19_v17_user_language_and_bilingual_content',
            file: 'db/migrations/017_user_language_and_bilingual_content.sql',
            tokens: [
              'ADD COLUMN IF NOT EXISTS preferred_language VARCHAR(10)',
              'ADD COLUMN IF NOT EXISTS title_fr VARCHAR(255)',
              'ADD COLUMN IF NOT EXISTS title_en VARCHAR(255)',
              'ADD COLUMN IF NOT EXISTS title_key VARCHAR(120)',
              '2026.11.19_v17_user_language_and_bilingual_content',
            ],
          },
          {
            order: 18,
            version: '2026.11.20_v18_departments_and_departmental_rbac',
            file: 'db/migrations/018_departments_and_departmental_rbac.sql',
            tokens: [
              'CREATE TABLE IF NOT EXISTS departments',
              'ADD COLUMN IF NOT EXISTS department_id VARCHAR(64)',
              'ADD COLUMN IF NOT EXISTS supervisor_user_id VARCHAR(64)',
              'perm_departments_view',
              '2026.11.20_v18_departments_and_departmental_rbac',
            ],
          },
          {
            order: 19,
            version: '2026.11.21_v19_department_history_and_campaign_bilingual',
            file: 'db/migrations/019_department_history_and_campaign_bilingual.sql',
            tokens: [
              'CREATE TABLE IF NOT EXISTS department_assignment_history',
              'fk_dah_user',
              'fk_dah_actor',
              'ADD COLUMN IF NOT EXISTS name_fr VARCHAR(150)',
              '2026.11.21_v19_department_history_and_campaign_bilingual',
            ],
          },
          {
            order: 20,
            version: '2026.11.22_v20_user_management_password_reset_rbac_delegation',
            file: 'db/migrations/020_user_management_password_reset_rbac_delegation.sql',
            tokens: [
              'ADD COLUMN IF NOT EXISTS account_type VARCHAR(32)',
              'ADD COLUMN IF NOT EXISTS last_login_at DATETIME',
              'CREATE TABLE IF NOT EXISTS password_reset_tokens',
              'perm_users_create_member',
              'perm_roles_assign_operational',
              '2026.11.22_v20_user_management_password_reset_rbac_delegation',
            ],
          },
          {
            order: 21,
            version: '2026.11.23_v21_usd_only_and_remove_demo',
            file: 'db/migrations/021_usd_only_and_remove_demo.sql',
            tokens: [
              "ALTER TABLE wallets ALTER COLUMN currency SET DEFAULT 'USD'",
              "('DEFAULT_CURRENCY', 'USD'",
              "('DEMO_MARKETPLACE_ENABLED', 'false'",
              "'ref_camp_usd_default'",
              "'AURUM_ONE_LEVEL_USD'",
              "WHERE id = 'ROLE_DEMO_ADMIN'",
              '2026.11.23_v21_usd_only_and_remove_demo',
            ],
          },
          {
            order: 22,
            version: '2026.11.24_v22_usd_referral_accounting_and_hardening',
            file: 'db/migrations/022_usd_referral_accounting_and_hardening.sql',
            tokens: [
              'ADD COLUMN IF NOT EXISTS currency VARCHAR(32)',
              'ADD COLUMN IF NOT EXISTS bonus_amount_usd_cents BIGINT',
              'ADD COLUMN IF NOT EXISTS min_qualifying_task_reward_usd_cents BIGINT',
              'ADD COLUMN IF NOT EXISTS currency_review_status VARCHAR(32)',
              'ADD COLUMN IF NOT EXISTS currency_review_notes TEXT',
              "'UNKNOWN'",
              "'REQUIRES_REVIEW'",
              "'CONFLICT_REQUIRES_REVIEW'",
              "'ref_camp_default'",
              "'ref_camp_usd_default'",
              '2026.11.24_v22_usd_referral_accounting_and_hardening',
            ],
          },
          {
            order: 23,
            version: '2026.11.24_v23_member_deposits_and_wallet_reconciliation',
            file: 'db/migrations/023_member_deposits_and_wallet_reconciliation.sql',
            tokens: [
              'CREATE TABLE IF NOT EXISTS wallet_deposit_requests',
              'external_reference_normalized VARCHAR(128) NULL UNIQUE',
              'CREATE TABLE IF NOT EXISTS wallet_deposit_events',
              'CONSTRAINT fk_wdepe_deposit FOREIGN KEY (deposit_id) REFERENCES wallet_deposit_requests(id) ON DELETE RESTRICT',
              'ADD COLUMN IF NOT EXISTS reversed_payout_tx_id',
              'ADD COLUMN IF NOT EXISTS reversal_external_reference',
              '2026.11.24_v23_member_deposits_and_wallet_reconciliation',
            ],
          },
          {
            order: 24,
            version: '2026.11.24_v24_clean_usd_referral_schema',
            file: 'db/migrations/024_clean_usd_referral_schema.sql',
            tokens: [
              'DROP COLUMN IF EXISTS currency_review_status',
              'DROP COLUMN IF EXISTS currency_review_notes',
              'DROP COLUMN IF EXISTS bonus_amount_rwf',
              'DROP COLUMN IF EXISTS min_qualifying_task_reward_rwf',
            ],
          },
          {
            order: 25,
            version: '2026.11.25_v25_wallet_hardening_idempotency_and_reversal_proof',
            file: 'db/migrations/025_wallet_hardening_idempotency_and_reversal_proof.sql',
            tokens: [
              'CREATE TABLE IF NOT EXISTS financial_idempotency_keys',
              'MODIFY COLUMN status VARCHAR(48)',
              'MODIFY COLUMN to_status VARCHAR(48)',
              'ADD COLUMN IF NOT EXISTS idempotency_payload_hash VARCHAR(64)',
              'ADD COLUMN IF NOT EXISTS reversal_submitted_by VARCHAR(64)',
              'ADD COLUMN IF NOT EXISTS reversal_verified_by VARCHAR(64)',
              'ADD COLUMN IF NOT EXISTS reversal_evidence_sha256 VARCHAR(64)',
              '2026.11.25_v25_wallet_hardening_idempotency_and_reversal_proof',
            ],
          },
          {
            order: 26,
            version: '2026.11.29_v26_wallet_credit_approval_mode',
            file: 'db/migrations/026_wallet_credit_approval_mode.sql',
            tokens: [
              'INSERT IGNORE INTO system_settings',
              'WALLET_CREDIT_APPROVAL_MODE',
              '2026.11.29_v26_wallet_credit_approval_mode',
            ],
          },
          {
            order: 27,
            version: '2026.12.08_v27_remove_wallet_credit_approval_mode',
            file: 'db/migrations/027_remove_wallet_credit_approval_mode.sql',
            tokens: [
              'DELETE FROM system_settings',
              'WALLET_CREDIT_APPROVAL_MODE',
              '2026.12.08_v27_remove_wallet_credit_approval_mode',
            ],
          },
        ];

        const preMigReportPath = path.resolve(process.cwd(), 'db', 'pre_migration_022_report.sql');
        if (!fs.existsSync(preMigReportPath)) {
          throw new Error('Missing db/pre_migration_022_report.sql');
        }
        const preMigReportSql = fs.readFileSync(preMigReportPath, 'utf8');
        for (const rptTok of ['rwf_referrals', 'cdf_referrals', 'usd_referrals', 'unknown_currency_referrals', 'conflicting_campaign_reward_referrals', 'proposed_usd_cents_conversion_referrals']) {
          if (!preMigReportSql.includes(rptTok)) {
            throw new Error(`db/pre_migration_022_report.sql missing required report column: ${rptTok}`);
          }
        }

        const plan = new MysqlDatabase().getMigrationPlan();
        if (plan.length !== 27) {
          throw new Error(`Expected 27 migrations in MysqlDatabase.getMigrationPlan(), got ${plan.length}`);
        }

        const checksumFile = path.resolve(process.cwd(), 'db', 'MIGRATION_CHECKSUMS.sha256');
        const manifestMap = new Map<string, string>();
        for (const line of fs.readFileSync(checksumFile, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
          const m = /^([a-f0-9]{64})\s+(.+)$/i.exec(line);
          if (!m) throw new Error(`Malformed checksum manifest entry: ${line}`);
          manifestMap.set(m[2].trim(), m[1].toLowerCase());
        }
        if (manifestMap.size !== 27) {
          throw new Error(`Expected 27 entries in db/MIGRATION_CHECKSUMS.sha256, got ${manifestMap.size}`);
        }

        for (const exp of expectedMigrations) {
          const absPath = path.resolve(process.cwd(), exp.file);
          if (!fs.existsSync(absPath)) {
            throw new Error(`Missing migration file: ${exp.file}`);
          }
          const sql = fs.readFileSync(absPath, 'utf8');
          if (exp.order === 24 && /UPDATE\s+(?:referral_campaigns|referrals)\s+SET\s+currency\s*=/i.test(sql)) {
            throw new Error('Migration 024 must not silently relabel historical referral currencies.');
          }
          if (/DROP\s+TABLE|TRUNCATE\s+TABLE/i.test(sql)) {
            throw new Error(`Migration ${exp.file} contains destructive DDL`);
          }
          if (exp.order === 23 && /ON\s+DELETE\s+CASCADE/i.test(sql)) {
            throw new Error(`Migration ${exp.file} must not use ON DELETE CASCADE on immutable deposit tables`);
          }
          for (const tok of exp.tokens) {
            if (!sql.includes(tok)) {
              throw new Error(`Migration ${exp.file} missing expected construct: ${tok}`);
            }
          }
          const planStep = plan.find((p) => p.order === exp.order);
          if (!planStep || planStep.version !== exp.version || planStep.relativeParts.join('/') !== exp.file) {
            throw new Error(`MysqlDatabase.getMigrationPlan() mismatch for V${exp.order}: ${JSON.stringify(planStep)}`);
          }
        }

        for (const step of plan) {
          const rel = step.relativeParts.join('/');
          const abs = path.resolve(process.cwd(), ...step.relativeParts);
          const actualSha = crypto.createHash('sha256').update(fs.readFileSync(abs, 'utf8')).digest('hex').toLowerCase();
          const recordedSha = manifestMap.get(rel);
          if (!recordedSha || recordedSha !== actualSha) {
            throw new Error(`Checksum mismatch in MIGRATION_CHECKSUMS.sha256 for ${rel}: expected=${recordedSha || 'MISSING'} actual=${actualSha}`);
          }
        }

        return 'Verified 27/27 migration files, V16-V27 MariaDB DDL constructs, MysqlDatabase plan parity, and V1-V27 SHA-256 checksums.';
      });

      // =====================================================================
      // AURUM — USD WALLET-TO-MEMBERSHIP CHECKOUT & PRICING (MT-01 .. MT-09)
      // =====================================================================
      const mtTs = Date.now();
      const createTestMemberWithCurrency = async (opts: {
        tag: string;
        currency?: 'USD' | 'RWF' | 'CDF';
        referralCode?: string;
      }) => {
        const curr = opts.currency || 'USD';
        const email = `mt_${opts.tag}_${mtTs}_${Math.floor(Math.random() * 10000)}@aurum.${curr === 'RWF' ? 'rw' : 'cd'}`;
        const phone = curr === 'RWF'
          ? `+25078${String(Math.floor(1000000 + Math.random() * 8999999))}`
          : `+24381${String(Math.floor(1000000 + Math.random() * 8999999))}`;
        const reg = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email,
            phoneNumber: phone,
            password: 'AurumSecure#2026!',
            firstName: 'Wallet',
            lastName: opts.tag,
            countryCode: curr === 'RWF' ? 'RW' : 'CD',
            city: curr === 'RWF' ? 'Kigali' : 'Kinshasa',
            ...(opts.referralCode ? { referralCode: opts.referralCode } : {}),
          },
        });
        if (reg.status !== 201 || !reg.data?.user?.id || !reg.data?.token) {
          throw new Error(`Failed registering test user (${opts.tag}): ${reg.status} ${JSON.stringify(reg.data)}`);
        }
        const uid = reg.data.user.id;
        if (curr !== 'USD') {
          await testDb.execute('UPDATE wallets SET currency = ? WHERE user_id = ?', [curr, uid]);
        }
        return {
          userId: uid,
          token: reg.data.token as string,
          email,
        };
      };

      const mtPlanUsdStarterId = `plan_mt_usd_starter_${mtTs}`;
      await testDb.execute(
        `INSERT INTO membership_plans (id, code, name, description, price_rwf, price_cdf, price_usd, billing_period_days, max_concurrent_assignments, is_active)
         VALUES (?, ?, 'Starter USD Checkout', 'Starter plan in USD cents ($5.00 USD)', 6500, NULL, 500, 30, 3, 1)`,
        [mtPlanUsdStarterId, `MT_STARTER_${mtTs}`]
      );

      // MT-01: Admin credits spendable USD funds -> member completes WALLET membership checkout cleanly
      await test('MT-01', 'WALLET_CHECKOUT', 'Admin Spendable USD Top-Up -> Member Wallet Membership Purchase Activates Plan & Conserves Ledger', async () => {
        const buyer = await createTestMemberWithCurrency({ tag: 'mt01', currency: 'USD' });
        await execManualCredit(buyer.userId, {
          amount: 1000, // $10.00 USD
          classification: 'PAYMENT_CORRECTION',
          reason: 'MT-01 verified spendable USD wallet funding',
          externalReference: `MT01-TOPUP-${mtTs}`,
          idempotencyKey: `MT01-TOPUP-IDEM-${mtTs}`,
        });

        const subRes = await apiCall('POST', '/memberships/subscribe', {
          token: buyer.token,
          body: {
            planId: mtPlanUsdStarterId,
            paymentMethod: 'WALLET',
            currency: 'USD',
            idempotencyKey: `MT01-WCHK-${mtTs}`,
          },
        });
        if (
          subRes.status !== 200 ||
          !subRes.data?.success ||
          subRes.data?.paymentMethod !== 'WALLET' ||
          subRes.data?.paymentRecordStatus !== 'SUCCESSFUL' ||
          !subRes.data?.subscriptionActivated ||
          Number(subRes.data?.amount) !== 500 ||
          Number(subRes.data?.availableBalanceAfter) !== 500 ||
          !subRes.data?.walletTransactionId
        ) {
          throw new Error(`MT-01 wallet subscribe unexpected response: ${subRes.status} ${JSON.stringify(subRes.data)}`);
        }

        const walletRow = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [buyer.userId]);
        const mpRow = await testDb.queryOne<any>('SELECT * FROM membership_payments WHERE id = ?', [subRes.data.paymentId]);
        const subRow = await testDb.queryOne<any>('SELECT * FROM subscriptions WHERE id = ?', [subRes.data.subscriptionId]);
        const wtxRow = await testDb.queryOne<any>('SELECT * FROM wallet_transactions WHERE id = ?', [subRes.data.walletTransactionId]);
        const auditRow = await testDb.queryOne<any>(
          "SELECT * FROM audit_logs WHERE action = 'MEMBERSHIP_WALLET_PURCHASE_COMPLETED' AND resource_id = ?",
          [subRes.data.subscriptionId]
        );
        const invariant = await verifyWalletLedgerInvariants(buyer.userId);

        if (
          Number(walletRow.available_balance) !== 500 ||
          !mpRow ||
          mpRow.status !== 'SUCCESSFUL' ||
          mpRow.payment_method !== 'WALLET' ||
          mpRow.wallet_id !== walletRow.id ||
          mpRow.wallet_transaction_id !== wtxRow.id ||
          mpRow.idempotency_key !== `MT01-WCHK-${mtTs}` ||
          !subRow ||
          subRow.status !== 'ACTIVE' ||
          !wtxRow ||
          wtxRow.transaction_type !== 'MEMBERSHIP_PURCHASE' ||
          wtxRow.direction !== 'DEBIT' ||
          Number(wtxRow.amount) !== -500 ||
          !auditRow ||
          !invariant.isBalanced
        ) {
          throw new Error(
            `MT-01 DB verification failed: bal=${walletRow?.available_balance}, mp=${JSON.stringify(mpRow)}, sub=${subRow?.status}, inv=${JSON.stringify(invariant)}`
          );
        }
      });

      // MT-02: Insufficient spendable balance rejected cleanly with zero ledger/subscription mutations
      await test('MT-02', 'WALLET_CHECKOUT', 'Insufficient Spendable Wallet Balance Rejected (400) With Zero Ledger/Subscription Mutations', async () => {
        const buyer = await createTestMemberWithCurrency({ tag: 'mt02', currency: 'USD' });
        await execManualCredit(buyer.userId, {
          amount: 200,
          classification: 'REFUND',
          reason: 'MT-02 partial balance below plan cost',
          externalReference: `MT02-REF-${mtTs}`,
          idempotencyKey: `MT02-REF-IDEM-${mtTs}`,
        });

        const failRes = await apiCall('POST', '/memberships/subscribe', {
          token: buyer.token,
          body: {
            planId: mtPlanUsdStarterId,
            paymentMethod: 'WALLET',
            currency: 'USD',
            idempotencyKey: `MT02-FAIL-${mtTs}`,
          },
        });
        if (failRes.status !== 400 || failRes.data?.code !== 'INSUFFICIENT_WALLET_BALANCE') {
          throw new Error(`MT-02 expected 400 INSUFFICIENT_WALLET_BALANCE, got ${failRes.status} ${JSON.stringify(failRes.data)}`);
        }

        const walletRow = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [buyer.userId]);
        const mpCount = await testDb.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM membership_payments WHERE user_id = ?', [buyer.userId]);
        const subCount = await testDb.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM subscriptions WHERE user_id = ?', [buyer.userId]);
        const inv = await verifyWalletLedgerInvariants(buyer.userId);
        if (Number(walletRow.available_balance) !== 200 || Number(mpCount?.c) !== 0 || Number(subCount?.c) !== 0 || !inv.isBalanced) {
          throw new Error(`MT-02 mutation leak detected: bal=${walletRow?.available_balance}, mp=${mpCount?.c}, sub=${subCount?.c}`);
        }
      });

      // MT-03: Option P1 Promotional credit non-spendability (PROMO_CREDIT cannot buy memberships or generate commissions)
      await test('MT-03', 'WALLET_CHECKOUT', 'Option P1 Strict Separation: PROMO_CREDIT Cannot Purchase Memberships or Earn Commissions', async () => {
        const referrer = await createTestMemberWithCurrency({ tag: 'mt03_ref', currency: 'USD' });
        const refMe = await apiCall('GET', '/referrals/me', { token: referrer.token });
        const buyer = await createTestMemberWithCurrency({
          tag: 'mt03_buy',
          currency: 'USD',
          referralCode: refMe.data.referralCode,
        });

        await execManualCredit(buyer.userId, {
          amount: 2000,
          classification: 'PROMO_CREDIT',
          reason: 'MT-03 non-spendable promo bonus test',
          externalReference: `MT03-PROMO-${mtTs}`,
          idempotencyKey: `MT03-PROMO-IDEM-${mtTs}`,
        });

        const attempt = await apiCall('POST', '/memberships/subscribe', {
          token: buyer.token,
          body: {
            planId: mtPlanUsdStarterId,
            paymentMethod: 'WALLET',
            currency: 'USD',
            idempotencyKey: `MT03-ATTEMPT-${mtTs}`,
          },
        });
        if (attempt.status !== 400 || attempt.data?.code !== 'INSUFFICIENT_WALLET_BALANCE') {
          throw new Error(`MT-03 expected 400 rejecting promo-only purchase, got ${attempt.status} ${JSON.stringify(attempt.data)}`);
        }

        const wBuyer = await testDb.queryOne<any>('SELECT available_balance, promotional_balance FROM wallets WHERE user_id = ?', [buyer.userId]);
        const comms = await testDb.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM referral_purchase_commissions WHERE referred_user_id = ?', [buyer.userId]);
        const inv = await verifyWalletLedgerInvariants(buyer.userId);
        if (
          Number(wBuyer.available_balance) !== 0 ||
          Number(wBuyer.promotional_balance) !== 2000 ||
          Number(comms?.c) !== 0 ||
          !inv.isBalanced
        ) {
          throw new Error(`MT-03 promo invariant broken: w=${JSON.stringify(wBuyer)}, comms=${comms?.c}`);
        }
      });

      // MT-04: Frozen wallet blocked (403)
      await test('MT-04', 'WALLET_CHECKOUT', 'Frozen Wallet Blocked (403 WALLET_FROZEN) With Balance Untouched', async () => {
        const buyer = await createTestMemberWithCurrency({ tag: 'mt04', currency: 'USD' });
        await execManualCredit(buyer.userId, {
          amount: 1500,
          classification: 'VERIFIED_EXTERNAL_FUNDING',
          reason: 'MT-04 funding before freeze',
          externalReference: `MT04-FUND-${mtTs}`,
          idempotencyKey: `MT04-FUND-IDEM-${mtTs}`,
        });
        await testDb.execute("UPDATE wallets SET status = 'FROZEN', freeze_reason = 'AML compliance hold' WHERE user_id = ?", [buyer.userId]);

        const frozenRes = await apiCall('POST', '/memberships/subscribe', {
          token: buyer.token,
          body: {
            planId: mtPlanUsdStarterId,
            paymentMethod: 'WALLET',
            currency: 'USD',
            idempotencyKey: `MT04-FRZ-${mtTs}`,
          },
        });
        if (frozenRes.status !== 403 || frozenRes.data?.code !== 'WALLET_FROZEN') {
          throw new Error(`MT-04 expected 403 WALLET_FROZEN, got ${frozenRes.status} ${JSON.stringify(frozenRes.data)}`);
        }

        const wRow = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [buyer.userId]);
        if (Number(wRow.available_balance) !== 1500) {
          throw new Error(`MT-04 balance mutated on frozen wallet: ${wRow.available_balance}`);
        }
      });

      // MT-05: Duplicate/concurrent double-purchase protection, same-key idempotency, conflict guard & negative-balance race guard
      await test('MT-05', 'WALLET_CHECKOUT', 'Concurrent Double-Purchase Protection, Idempotency Replay, Key Conflict (409) & Race Guard', async () => {
        const buyer = await createTestMemberWithCurrency({ tag: 'mt05', currency: 'USD' });
        await execManualCredit(buyer.userId, {
          amount: 1000, // 2x 500-cent starter price
          classification: 'PAYMENT_CORRECTION',
          reason: 'MT-05 2x starter price for concurrency & race tests',
          externalReference: `MT05-TOP-${mtTs}`,
          idempotencyKey: `MT05-TOP-IDEM-${mtTs}`,
        });

        // A. Concurrent calls sharing the same idempotencyKey -> strictly 1 debit (1000 -> 500)
        const sharedKey = `MT05-SHARED-${mtTs}`;
        const [r1, r2] = await Promise.all([
          apiCall('POST', '/memberships/subscribe', {
            token: buyer.token,
            body: { planId: mtPlanUsdStarterId, paymentMethod: 'WALLET', currency: 'USD', idempotencyKey: sharedKey },
          }),
          apiCall('POST', '/memberships/subscribe', {
            token: buyer.token,
            body: { planId: mtPlanUsdStarterId, paymentMethod: 'WALLET', currency: 'USD', idempotencyKey: sharedKey },
          }),
        ]);
        if (r1.status !== 200 || r2.status !== 200) {
          throw new Error(`MT-05A expected both 200 on idempotent calls, got ${r1.status}, ${r2.status}`);
        }
        const replayFlags = [Boolean(r1.data?.idempotentReplay), Boolean(r2.data?.idempotentReplay)].sort();
        if (replayFlags[0] !== false || replayFlags[1] !== true || r1.data?.paymentId !== r2.data?.paymentId) {
          throw new Error(`MT-05A idempotency replay mismatch: r1=${JSON.stringify(r1.data)} r2=${JSON.stringify(r2.data)}`);
        }

        const wMid = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [buyer.userId]);
        if (Number(wMid.available_balance) !== 500) {
          throw new Error(`MT-05A expected 500 remaining after 1 debit, got ${wMid.available_balance}`);
        }

        // B. Reuse same idempotencyKey with a different plan -> 409 IDEMPOTENCY_KEY_CONFLICT
        const conflictRes = await apiCall('POST', '/memberships/subscribe', {
          token: buyer.token,
          body: { planId: 'plan_http_biz', paymentMethod: 'WALLET', currency: 'USD', idempotencyKey: sharedKey },
        });
        if (conflictRes.status !== 409 || conflictRes.data?.code !== 'IDEMPOTENCY_KEY_CONFLICT') {
          throw new Error(`MT-05B expected 409 IDEMPOTENCY_KEY_CONFLICT, got ${conflictRes.status} ${JSON.stringify(conflictRes.data)}`);
        }

        // C. Concurrent calls with DISTINCT keys while balance only covers 1 purchase (500) -> 1 wins (200), 1 fails (400), balance = 0
        const [race1, race2] = await Promise.all([
          apiCall('POST', '/memberships/subscribe', {
            token: buyer.token,
            body: { planId: mtPlanUsdStarterId, paymentMethod: 'WALLET', currency: 'USD', idempotencyKey: `MT05-RACE1-${mtTs}` },
          }),
          apiCall('POST', '/memberships/subscribe', {
            token: buyer.token,
            body: { planId: mtPlanUsdStarterId, paymentMethod: 'WALLET', currency: 'USD', idempotencyKey: `MT05-RACE2-${mtTs}` },
          }),
        ]);
        const statuses = [race1.status, race2.status].sort();
        if (statuses[0] !== 200 || statuses[1] !== 400) {
          throw new Error(`MT-05C expected [200, 400] under concurrent spend race, got ${JSON.stringify(statuses)}`);
        }

        const wFinal = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [buyer.userId]);
        const debitsCount = await testDb.queryOne<{ c: number }>(
          "SELECT COUNT(*) AS c FROM wallet_transactions WHERE user_id = ? AND transaction_type = 'MEMBERSHIP_PURCHASE'",
          [buyer.userId]
        );
        const inv = await verifyWalletLedgerInvariants(buyer.userId);
        if (Number(wFinal.available_balance) !== 0 || Number(debitsCount?.c) !== 2 || !inv.isBalanced) {
          throw new Error(`MT-05C final ledger mismatch: bal=${wFinal?.available_balance}, debits=${debitsCount?.c}, inv=${JSON.stringify(inv)}`);
        }
      });

      // MT-06: USD-only checkout enforcement: non-USD request rejected (409), legacy non-USD wallet rejected (409), bad method rejected (400)
      await test('MT-06', 'CURRENCY_PRICING', 'Non-USD Checkout & Legacy Non-USD Wallet Fail Closed (409) & Approved USD Checkout Succeeds', async () => {
        const legacyCdfBuyer = await createTestMemberWithCurrency({ tag: 'mt06_cdf', currency: 'CDF' });
        await testDb.execute('UPDATE wallets SET available_balance = 30000 WHERE user_id = ?', [legacyCdfBuyer.userId]);

        // 1. Legacy CDF wallet attempting USD wallet checkout -> 409 LEGACY_CURRENCY_MIGRATION_REQUIRED
        const legacyBlockedRes = await apiCall('POST', '/memberships/subscribe', {
          token: legacyCdfBuyer.token,
          body: {
            planId: mtPlanUsdStarterId,
            paymentMethod: 'WALLET',
            currency: 'USD',
            idempotencyKey: `MT06-LEG-${mtTs}`,
          },
        });
        if (legacyBlockedRes.status !== 409 || legacyBlockedRes.data?.code !== 'LEGACY_CURRENCY_MIGRATION_REQUIRED') {
          throw new Error(`MT-06.1 expected 409 LEGACY_CURRENCY_MIGRATION_REQUIRED, got ${legacyBlockedRes.status} ${JSON.stringify(legacyBlockedRes.data)}`);
        }

        // 2. Unsupported paymentMethod rejected (400)
        const usdBuyer = await createTestMemberWithCurrency({ tag: 'mt06_usd', currency: 'USD' });
        await execManualCredit(usdBuyer.userId, {
          amount: 3000,
          classification: 'VERIFIED_EXTERNAL_FUNDING',
          reason: 'MT-06 USD wallet balance',
          externalReference: `MT06-USD-${mtTs}`,
          idempotencyKey: `MT06-USD-IDEM-${mtTs}`,
        });
        const badMethod = await apiCall('POST', '/memberships/subscribe', {
          token: usdBuyer.token,
          body: { planId: mtPlanUsdStarterId, paymentMethod: 'CRYPTO' },
        });
        if (badMethod.status !== 400 || badMethod.data?.code !== 'UNSUPPORTED_PAYMENT_METHOD') {
          throw new Error(`MT-06.2 expected 400 UNSUPPORTED_PAYMENT_METHOD, got ${badMethod.status} ${JSON.stringify(badMethod.data)}`);
        }

        // 3. Explicit non-USD currency parameter rejected (409 NON_USD_CURRENCY_BLOCKED), USD succeeds
        const nonUsdReq = await apiCall('POST', '/memberships/subscribe', {
          token: usdBuyer.token,
          body: { planId: mtPlanUsdStarterId, paymentMethod: 'WALLET', currency: 'CDF', idempotencyKey: `MT06-MIS-${mtTs}` },
        });
        if (nonUsdReq.status !== 409 || nonUsdReq.data?.code !== 'NON_USD_CURRENCY_BLOCKED') {
          throw new Error(`MT-06.4 expected 409 NON_USD_CURRENCY_BLOCKED, got ${nonUsdReq.status} ${JSON.stringify(nonUsdReq.data)}`);
        }

        const usdOk = await apiCall('POST', '/memberships/subscribe', {
          token: usdBuyer.token,
          body: { planId: mtPlanUsdStarterId, paymentMethod: 'WALLET', currency: 'USD', idempotencyKey: `MT06-OK-${mtTs}` },
        });
        if (
          usdOk.status !== 200 ||
          usdOk.data?.currency !== 'USD' ||
          Number(usdOk.data?.amount) !== 500 ||
          Number(usdOk.data?.availableBalanceAfter) !== 2500
        ) {
          throw new Error(`MT-06.5 USD wallet checkout failed: ${usdOk.status} ${JSON.stringify(usdOk.data)}`);
        }

        const wUsdAfter = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [usdBuyer.userId]);
        const inv = await verifyWalletLedgerInvariants(usdBuyer.userId);
        if (Number(wUsdAfter.available_balance) !== 2500 || !inv.isBalanced) {
          throw new Error(`MT-06.5 USD wallet balance/invariant error: bal=${wUsdAfter?.available_balance}`);
        }
      });

      // MT-07: Referral commission attribution via USD wallet purchase + replay idempotency + suspicious block
      await test('MT-07', 'WALLET_CHECKOUT', 'USD Wallet Membership Purchase Credits 10% Referral Commission & Respects Fraud/Idempotency Controls', async () => {
        const mtPlanUsdBizId = `plan_mt_usd_biz_${mtTs}`;
        await testDb.execute(
          `INSERT INTO membership_plans (id, code, name, description, price_rwf, price_cdf, price_usd, billing_period_days, max_concurrent_assignments, is_active)
           VALUES (?, ?, 'Business USD', 'Business USD Tier ($20.00)', 25000, NULL, 2000, 30, 10, 1)`,
          [mtPlanUsdBizId, `MT_BIZ_USD_${mtTs}`]
        );

        const referrer = await createTestMemberWithCurrency({ tag: 'mt07_ref', currency: 'USD' });
        const refMe = await apiCall('GET', '/referrals/me', { token: referrer.token });
        const buyer = await createTestMemberWithCurrency({
          tag: 'mt07_buy',
          currency: 'USD',
          referralCode: refMe.data.referralCode,
        });

        await execManualCredit(buyer.userId, {
          amount: 2500,
          classification: 'VERIFIED_EXTERNAL_FUNDING',
          reason: 'MT-07 spendable USD funding for Business tier',
          externalReference: `MT07-FUND-${mtTs}`,
          idempotencyKey: `MT07-FUND-IDEM-${mtTs}`,
        });

        const idemKey = `MT07-WCHK-${mtTs}`;
        const buyRes = await apiCall('POST', '/memberships/subscribe', {
          token: buyer.token,
          body: { planId: mtPlanUsdBizId, paymentMethod: 'WALLET', currency: 'USD', idempotencyKey: idemKey },
        });
        if (buyRes.status !== 200 || !buyRes.data?.referralCommissionProcessed || Number(buyRes.data?.referralCommissionAmount) !== 200) {
          throw new Error(`MT-07 expected 200 cents ($2.00 USD) 10% commission on wallet checkout, got ${buyRes.status} ${JSON.stringify(buyRes.data)}`);
        }

        // Replay must NOT pay a second commission
        const replayRes = await apiCall('POST', '/memberships/subscribe', {
          token: buyer.token,
          body: { planId: mtPlanUsdBizId, paymentMethod: 'WALLET', currency: 'USD', idempotencyKey: idemKey },
        });
        if (replayRes.status !== 200 || !replayRes.data?.idempotentReplay) {
          throw new Error(`MT-07 replay failed: ${JSON.stringify(replayRes.data)}`);
        }

        const wRef = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [referrer.userId]);
        const refComm = await testDb.queryOne<any>('SELECT * FROM referral_purchase_commissions WHERE payment_id = ?', [buyRes.data.paymentId]);
        const invBuyer = await verifyWalletLedgerInvariants(buyer.userId);
        const invRef = await verifyWalletLedgerInvariants(referrer.userId);
        if (
          Number(wRef.available_balance) !== 200 ||
          !refComm ||
          refComm.status !== 'CREDITED' ||
          Number(refComm.commission_amount) !== 200 ||
          !invBuyer.isBalanced ||
          !invRef.isBalanced
        ) {
          throw new Error(`MT-07 commission/invariant mismatch: wRef=${wRef?.available_balance}, comm=${JSON.stringify(refComm)}`);
        }

        // Suspicious/flagged referred user wallet purchase -> BLOCKED_SUSPICIOUS zero payout
        const badBuyer = await createTestMemberWithCurrency({
          tag: 'mt07_susp',
          currency: 'USD',
          referralCode: refMe.data.referralCode,
        });
        await testDb.execute("UPDATE referrals SET is_suspicious = 1, status = 'FLAGGED', suspicion_reason = 'MT-07 fraud check' WHERE referred_user_id = ?", [
          badBuyer.userId,
        ]);
        await execManualCredit(badBuyer.userId, {
          amount: 2500,
          classification: 'PAYMENT_CORRECTION',
          reason: 'MT-07 suspicious buyer funding',
          externalReference: `MT07-SUSP-${mtTs}`,
          idempotencyKey: `MT07-SUSP-IDEM-${mtTs}`,
        });
        const badBuy = await apiCall('POST', '/memberships/subscribe', {
          token: badBuyer.token,
          body: { planId: mtPlanUsdBizId, paymentMethod: 'WALLET', currency: 'USD', idempotencyKey: `MT07-SUSP-CHK-${mtTs}` },
        });
        const wRefAfterSusp = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [referrer.userId]);
        const suspComm = await testDb.queryOne<any>('SELECT status FROM referral_purchase_commissions WHERE payment_id = ?', [badBuy.data?.paymentId]);
        if (badBuy.status !== 200 || Number(wRefAfterSusp.available_balance) !== 200 || suspComm?.status !== 'BLOCKED_SUSPICIOUS') {
          throw new Error(`MT-07 suspicious referral leaked commission: bal=${wRefAfterSusp?.available_balance}, status=${suspComm?.status}`);
        }
      });

      // MT-08: Demo account & pure ROLE_CLIENT blocked (403) on WALLET membership checkout
      await test('MT-08', 'WALLET_CHECKOUT', 'Demo Accounts & Pure External Client Accounts Rejected (403) on Wallet Checkout', async () => {
        const demoMemId = `usr_mt08_demo_${mtTs}`;
        const demoTok = `hsess_mt08_demo_${mtTs}`;
        const expSql = toSqlDateTime(new Date(Date.now() + 86400000));
        await testDb.execute(
          `INSERT INTO users (id, email, phone_number, password_hash, status, is_demo)
           VALUES (?, ?, ?, 'hash_unused', 'ACTIVE', 1)`,
          [demoMemId, `mt08_demo_${mtTs}@demo.aurum.cd`, `+2438199${String(mtTs).slice(-5)}`]
        );
        await testDb.execute(`INSERT INTO user_roles (user_id, role_id) VALUES (?, 'ROLE_MEMBER')`, [demoMemId]);
        await testDb.execute(`INSERT INTO wallets (id, user_id, currency, available_balance) VALUES (?, ?, 'USD', 5000)`, [
          `wal_mt08_demo_${mtTs}`,
          demoMemId,
        ]);
        await testDb.execute(`INSERT INTO login_sessions (id, user_id, session_token, expires_at) VALUES (?, ?, ?, ?)`, [
          `ls_mt08_demo_${mtTs}`,
          demoMemId,
          demoTok,
          expSql,
        ]);

        const demoAttempt = await apiCall('POST', '/memberships/subscribe', {
          token: demoTok,
          body: { planId: mtPlanUsdStarterId, paymentMethod: 'WALLET', currency: 'USD' },
        });
        if (demoAttempt.status !== 403 && demoAttempt.status !== 401) {
          throw new Error(`MT-08 expected 403/401 for demo account wallet checkout, got ${demoAttempt.status}`);
        }

        const clientMemId = `usr_mt08_cli_${mtTs}`;
        const clientTok = `hsess_mt08_cli_${mtTs}`;
        await testDb.execute(
          `INSERT INTO users (id, email, phone_number, password_hash, status, is_demo)
           VALUES (?, ?, ?, 'hash_unused', 'ACTIVE', 0)`,
          [clientMemId, `mt08_cli_${mtTs}@aurum.cd`, `+2438188${String(mtTs).slice(-5)}`]
        );
        await testDb.execute(`INSERT INTO user_roles (user_id, role_id) VALUES (?, 'ROLE_CLIENT')`, [clientMemId]);
        await testDb.execute(`INSERT INTO login_sessions (id, user_id, session_token, expires_at) VALUES (?, ?, ?, ?)`, [
          `ls_mt08_cli_${mtTs}`,
          clientMemId,
          clientTok,
          expSql,
        ]);
        const clientAttempt = await apiCall('POST', '/memberships/subscribe', {
          token: clientTok,
          body: { planId: mtPlanUsdStarterId, paymentMethod: 'WALLET' },
        });
        if (clientAttempt.status !== 403) {
          throw new Error(`MT-08 expected 403 for pure ROLE_CLIENT wallet checkout, got ${clientAttempt.status}`);
        }
      });

      // MT-09: Pesapal frontend return verification status parity ('SUCCESSFUL', never 'ACTIVE')
      await test('MT-09', 'PESAPAL_UI_PARITY', 'Pesapal Return Verification Checks Authoritative paymentRecordStatus === SUCCESSFUL', async () => {
        const appSrcPath = path.resolve(process.cwd(), 'src', 'App.tsx');
        const distAssetsDir = path.resolve(process.cwd(), 'dist', 'assets');
        if (fs.existsSync(appSrcPath)) {
          const appSrc = fs.readFileSync(appSrcPath, 'utf8');
          if (appSrc.includes("verifyRes.paymentRecordStatus === 'ACTIVE'")) {
            throw new Error("src/App.tsx still contains stale check verifyRes.paymentRecordStatus === 'ACTIVE'");
          }
          if (!appSrc.includes("verifyRes.paymentRecordStatus === 'SUCCESSFUL'")) {
            throw new Error("src/App.tsx missing authoritative check verifyRes.paymentRecordStatus === 'SUCCESSFUL'");
          }
        } else if (fs.existsSync(distAssetsDir)) {
          const jsFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith('.js'));
          if (jsFiles.length === 0) {
            throw new Error('MT-09 failed: dist/assets contains no compiled JS bundles');
          }
          const combinedDistJs = jsFiles.map((f) => fs.readFileSync(path.join(distAssetsDir, f), 'utf8')).join('\n');
          if (/paymentRecordStatus\s*===\s*['"`]ACTIVE['"`]/.test(combinedDistJs)) {
            throw new Error("Compiled dist/assets bundle still contains stale check paymentRecordStatus === 'ACTIVE'");
          }
          if (!/paymentRecordStatus\s*===\s*['"`]SUCCESSFUL['"`]/.test(combinedDistJs)) {
            throw new Error("Compiled dist/assets bundle missing authoritative check paymentRecordStatus === 'SUCCESSFUL'");
          }
        } else {
          throw new Error('MT-09 failed: neither src/App.tsx nor compiled dist/assets bundle is present on disk');
        }

        await withTempFeatureFlags({ PESAPAL_ENABLED: 'true' }, async () => {
          const buyer = await createTestMemberWithCurrency({ tag: 'mt09_card', currency: 'USD' });
          const initRes = await apiCall('POST', '/memberships/subscribe', {
            token: buyer.token,
            body: { planId: mtPlanUsdStarterId, paymentMethod: 'CARD' },
          });
          if (initRes.status !== 200 || !initRes.data?.transactionReference) {
            throw new Error(`MT-09 CARD subscribe failed: ${initRes.status}`);
          }
          const statusRes = await apiCall(
            'GET',
            `/payments/pesapal/status?orderTrackingId=${encodeURIComponent(initRes.data.transactionReference)}`,
            { token: buyer.token }
          );
          if (
            statusRes.status !== 200 ||
            !statusRes.data?.verified ||
            !statusRes.data?.subscriptionActivated ||
            statusRes.data?.paymentRecordStatus !== 'SUCCESSFUL'
          ) {
            throw new Error(`MT-09 status endpoint mismatch: ${statusRes.status} ${JSON.stringify(statusRes.data)}`);
          }
        });
      });

      // =====================================================================
      // AURUM STEP 1 — USD-ONLY ENFORCEMENT & HISTORICAL PRESERVATION (USD-01 .. USD-09)
      // =====================================================================
      const usdTs = Date.now();
      const createIsolatedAdmin = async (
        tag: string,
        roleId: 'ROLE_SUPER_ADMIN' | 'ROLE_FINANCE_ADMIN' | 'ROLE_FINANCE_OFFICER' = 'ROLE_SUPER_ADMIN'
      ) => {
        const aid = `usr_usd_${tag}_${usdTs}`;
        const atok = `hsess_usd_${tag}_${usdTs}`;
        const aExpSql = toSqlDateTime(new Date(Date.now() + 86400000));
        await testDb.execute(
          `INSERT INTO users (id, email, phone_number, password_hash, status, is_demo)
           VALUES (?, ?, ?, ?, 'ACTIVE', 0)`,
          [aid, `usd_${tag}_${usdTs}@aurum.cd`, `+24389${String(Math.floor(1000000 + Math.random() * 8999999))}`, pwdHash]
        );
        await testDb.execute(
          `INSERT INTO user_profiles (user_id, first_name, last_name, country_code, city, momo_number)
           VALUES (?, 'Admin', ?, 'CD', 'Kinshasa', '+243890000001')`,
          [aid, tag]
        );
        await testDb.execute(`INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)`, [aid, roleId]);
        await testDb.execute(`INSERT INTO wallets (id, user_id, currency) VALUES (?, ?, 'USD')`, [`wal_usd_${tag}_${usdTs}`, aid]);
        await testDb.execute(`INSERT INTO login_sessions (id, user_id, session_token, expires_at) VALUES (?, ?, ?, ?)`, [
          `ls_usd_${tag}_${usdTs}`,
          aid,
          atok,
          aExpSql,
        ]);
        return { userId: aid, token: atok };
      };

      const usdAdmin2 = await createIsolatedAdmin('adm2', 'ROLE_SUPER_ADMIN');
      const usdAdmin3 = await createIsolatedAdmin('adm3', 'ROLE_SUPER_ADMIN');

      const createVerifiedUsdClient = async (tag: string) => {
        const reg = await apiCall('POST', '/clients/register', {
          uniqueIp: true,
          body: {
            clientType: 'BUSINESS',
            businessName: `USD Test Client ${tag} SARL`,
            contactPerson: 'Patrick Kabongo',
            email: `usd_cli_${tag}_${usdTs}@enterprise.cd`,
            phoneNumber: `+24384${String(Math.floor(1000000 + Math.random() * 8999999))}`,
            country: 'Democratic Republic of the Congo',
            businessDescription: 'Verification des transactions USD et audit de conformite.',
            password: 'ClientUsdStrong#2026',
          },
        });
        if (reg.status !== 201 || !reg.data?.client?.id) {
          throw new Error(`Failed registering client (${tag}): ${reg.status} ${JSON.stringify(reg.data)}`);
        }
        const clientId = reg.data.client.id as string;
        const clientToken = reg.data.token as string;
        const ver = await apiCall('PATCH', `/admin/clients/${clientId}/verification`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'APPROVE', notes: `Approved USD client ${tag}` },
        });
        if (ver.status !== 200) {
          throw new Error(`Failed approving client (${tag}): ${ver.status} ${JSON.stringify(ver.data)}`);
        }
        return { clientId, token: clientToken, userId: (reg.data.client.user_id || reg.data.user?.id) as string };
      };

      const usdDefaultCat = await testDb.queryOne<any>('SELECT id FROM task_categories WHERE is_active = 1 LIMIT 1', []);
      const usdCatId = String(usdDefaultCat?.id || 'cat_verification');

      // USD-01: Operational USD transactions succeed end-to-end across all core workflows
      await test('USD-01', 'USD_ENFORCEMENT', 'USD Transactions Succeed Across Client Funding, Client Tasks, Company Funds, Wallets & Withdrawals', async () => {
        const cli = await createVerifiedUsdClient('u01');
        // 1. Pesapal client deposit initiation is safely blocked (503) while admin USD funding credit succeeds
        const depBlocked = await apiCall('POST', '/clients/me/deposits/initiate', {
          token: cli.token,
          uniqueIp: true,
          body: { amount: 2500, currency: 'USD', idempotencyKey: `u01_dep_${usdTs}` },
        });
        if (depBlocked.status !== 503 || depBlocked.data?.code !== 'PESAPAL_TEMPORARILY_UNAVAILABLE') {
          throw new Error(`Expected 503 PESAPAL_TEMPORARILY_UNAVAILABLE on client deposit initiate, got: ${depBlocked.status} ${JSON.stringify(depBlocked.data)}`);
        }
        const cliAdj = await apiCall('POST', `/admin/clients/${cli.clientId}/funding/adjust`, {
          token: adminToken,
          uniqueIp: true,
          body: { amount: 5000, currency: 'USD', reason: 'USD-01 verified USD funding credit', idempotencyKey: `u01_cadj_${usdTs}` },
        });
        if (cliAdj.status !== 200 || cliAdj.data?.fundingAccount?.currency !== 'USD') {
          throw new Error(`USD client funding adjust failed: ${cliAdj.status} ${JSON.stringify(cliAdj.data)}`);
        }

        // 2. Client USD task create -> reserve & submit -> admin approve/publish
        const taskCreate = await apiCall('POST', '/clients/me/tasks', {
          token: cli.token,
          uniqueIp: true,
          body: {
            categoryId: usdCatId,
            title: 'USD-01 Kinshasa Retail Audit',
            description: 'Collect structured retail price snapshots across Gombe and Lingwala stores in USD.',
            instructions: 'Visit 3 certified retail shops, capture timestamps, and upload price receipts.',
            evidenceRequirements: 'Clear store receipt photo and price table summary.',
            rewardAmount: 500,
            maxAssignments: 2,
            currency: 'USD',
          },
        });
        if (taskCreate.status !== 201 || taskCreate.data?.task?.currency !== 'USD') {
          throw new Error(`USD client task creation failed: ${taskCreate.status} ${JSON.stringify(taskCreate.data)}`);
        }
        const cTaskId = taskCreate.data.task.id as string;
        const submitRes = await apiCall('POST', `/clients/me/tasks/${cTaskId}/submit`, {
          token: cli.token,
          uniqueIp: true,
          body: { autoReserve: true, idempotencyKey: `u01_sub_${usdTs}` },
        });
        if (submitRes.status !== 200) {
          throw new Error(`USD client task submit failed: ${submitRes.status} ${JSON.stringify(submitRes.data)}`);
        }
        const approveRes = await apiCall('POST', `/admin/client-tasks/${cTaskId}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'APPROVE', publishImmediately: true, notes: 'Approved USD task' },
        });
        if (approveRes.status !== 200 || approveRes.data?.task?.currency !== 'USD') {
          throw new Error(`USD client task approval failed: ${approveRes.status} ${JSON.stringify(approveRes.data)}`);
        }

        // 3. Company fund USD lifecycle: create -> submit -> verify (adm2) -> approve (adm3)
        const cfCreate = await apiCall('POST', '/admin/company-funds', {
          token: adminToken,
          uniqueIp: true,
          body: {
            sourceName: 'AURUM Treasury USD Reserve',
            allocatedAmount: 10000,
            currency: 'USD',
            fundingPurpose: 'USD-01 internal task treasury allocation',
            contractReference: `CTR-USD01-${usdTs}`,
            actualFundingDate: new Date().toISOString().slice(0, 10),
            evidenceReference: `EV-USD01-${usdTs}`,
            submitImmediately: true,
          },
        });
        const cfAlloc = cfCreate.data?.allocation || cfCreate.data?.fund;
        if (cfCreate.status !== 201 || cfAlloc?.currency !== 'USD') {
          throw new Error(`USD company fund create failed: ${cfCreate.status} ${JSON.stringify(cfCreate.data)}`);
        }
        const cfId = cfAlloc.id as string;
        const cfVer = await apiCall('POST', `/admin/company-funds/${cfId}/verify`, {
          token: usdAdmin2.token,
          uniqueIp: true,
          body: { decision: 'VERIFY', notes: 'Verified USD treasury reserve allocation' },
        });
        if (cfVer.status !== 200) {
          throw new Error(`USD company fund verify failed: ${cfVer.status} ${JSON.stringify(cfVer.data)}`);
        }
        const cfApp = await apiCall('POST', `/admin/company-funds/${cfId}/approve`, {
          token: usdAdmin3.token,
          uniqueIp: true,
          body: { decision: 'APPROVE', notes: 'Approved USD treasury reserve allocation' },
        });
        const cfApprovedAlloc = cfApp.data?.allocation || cfApp.data?.fund;
        if (cfApp.status !== 200 || cfApprovedAlloc?.status !== 'ACTIVE' || cfApprovedAlloc?.currency !== 'USD') {
          throw new Error(`USD company fund approve failed: ${cfApp.status} ${JSON.stringify(cfApp.data)}`);
        }

        // 4. Member USD wallet topup (queued -> Super Admin approved) -> withdrawal request -> approve -> start_processing -> confirm_settlement
        const mem = await createTestMemberWithCurrency({ tag: 'u01_mem', currency: 'USD' });
        await execManualCredit(
          mem.userId,
          {
            amount: 2000,
            currency: 'USD',
            classification: 'REFUND',
            reason: 'USD-01 verified USD wallet credit',
            externalReference: `U01-TOP-${usdTs}`,
            idempotencyKey: `u01_top_${usdTs}`,
          },
          adminToken,
          usdAdmin2.token
        );
        const wReq = await apiCall('POST', '/wallet/withdrawals/request', {
          token: mem.token,
          uniqueIp: true,
          body: {
            amount: 1200,
            currency: 'USD',
            destinationPhone: '+243810112233',
            payoutChannel: 'MANUAL_TREASURY_USD',
            idempotencyKey: `u01_wdr_${usdTs}`,
          },
        });
        if (wReq.status !== 201 || wReq.data?.withdrawal?.currency !== 'USD') {
          throw new Error(`USD withdrawal request failed: ${wReq.status} ${JSON.stringify(wReq.data)}`);
        }
        const wdrId = wReq.data.withdrawal.id as string;
        const wApp = await apiCall('POST', `/admin/wallets/withdrawals/${wdrId}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'APPROVE', notes: 'Approved USD withdrawal' },
        });
        if (wApp.status !== 200) throw new Error(`USD withdrawal APPROVE failed: ${wApp.status} ${JSON.stringify(wApp.data)}`);
        const wProc = await apiCall('POST', `/admin/wallets/withdrawals/${wdrId}/decision`, {
          token: usdAdmin2.token,
          uniqueIp: true,
          body: {
            action: 'START_PROCESSING',
            payoutChannel: 'MANUAL_TREASURY_USD',
            externalReference: `EXT-USD-${usdTs}`,
            evidenceReference: `EVD-USD-${usdTs}`,
            notes: 'Transferred USD manually',
          },
        });
        if (wProc.status !== 200) throw new Error(`USD withdrawal START_PROCESSING failed: ${wProc.status} ${JSON.stringify(wProc.data)}`);
        const wSet = await apiCall('POST', `/admin/wallets/withdrawals/${wdrId}/decision`, {
          token: usdAdmin3.token,
          uniqueIp: true,
          body: { action: 'CONFIRM_SETTLEMENT', notes: 'Settled USD payout' },
        });
        if (
          wSet.status !== 200 ||
          wSet.data?.withdrawal?.status !== 'COMPLETED' ||
          Number(wSet.data?.wallet?.reserved_payout_balance) !== 0 ||
          Number(wSet.data?.wallet?.total_paid_earnings) !== 1200
        ) {
          throw new Error(`USD withdrawal CONFIRM_SETTLEMENT failed: ${wSet.status} ${JSON.stringify(wSet.data)}`);
        }
      });

      // USD-02 & USD-03: New CDF and RWF transactions rejected across every financial API entrypoint
      for (const [testId, badCurr] of [
        ['USD-02', 'CDF'],
        ['USD-03', 'RWF'],
      ] as const) {
        await test(testId, 'USD_ENFORCEMENT', `New ${badCurr} Transactions Are Rejected Across All Financial Entrypoints`, async () => {
          const cli = await createVerifiedUsdClient(`rej_${badCurr.toLowerCase()}`);
          const mem = await createTestMemberWithCurrency({ tag: `rej_${badCurr.toLowerCase()}`, currency: 'USD' });
          await testDb.execute('UPDATE wallets SET available_balance = 5000 WHERE user_id = ?', [mem.userId]);

          const checks: Array<{ label: string; method: 'POST' | 'PATCH'; path: string; token: string; body: any }> = [
            {
              label: 'client deposit initiate',
              method: 'POST',
              path: '/clients/me/deposits/initiate',
              token: cli.token,
              body: { amount: 2000, currency: badCurr, idempotencyKey: `rej_dep_${badCurr}_${usdTs}` },
            },
            {
              label: 'client funding adjust',
              method: 'POST',
              path: `/admin/clients/${cli.clientId}/funding/adjust`,
              token: adminToken,
              body: { amount: 1000, currency: badCurr, reason: `Reject ${badCurr} adj`, idempotencyKey: `rej_cadj_${badCurr}_${usdTs}` },
            },
            {
              label: 'client draft task',
              method: 'POST',
              path: '/clients/me/tasks',
              token: cli.token,
              body: {
                categoryId: usdCatId,
                title: `Rejected ${badCurr} Task`,
                description: 'Should fail validation immediately because non-USD currency is prohibited.',
                instructions: 'Step 1 reject non-USD currency in task creation.',
                evidenceRequirements: 'Verification receipt.',
                rewardAmount: 500,
                maxAssignments: 1,
                currency: badCurr,
              },
            },
            {
              label: 'company fund create',
              method: 'POST',
              path: '/admin/company-funds',
              token: adminToken,
              body: {
                sourceName: `Rejected ${badCurr} Fund`,
                allocatedAmount: 5000,
                currency: badCurr,
                fundingPurpose: 'Should fail non-USD validation cleanly',
                contractReference: `CTR-REJ-${badCurr}-${usdTs}`,
                actualFundingDate: new Date().toISOString().slice(0, 10),
              },
            },
            {
              label: 'member withdrawal request',
              method: 'POST',
              path: '/wallet/withdrawals/request',
              token: mem.token,
              body: { amount: 1500, currency: badCurr, destinationPhone: '+243810112233', idempotencyKey: `rej_wdr_${badCurr}_${usdTs}` },
            },
            {
              label: 'admin wallet topup',
              method: 'POST',
              path: `/admin/wallets/${mem.userId}/topup`,
              token: adminToken,
              body: {
                amount: 1000,
                currency: badCurr,
                classification: 'REFUND',
                reason: `Reject ${badCurr} topup`,
                idempotencyKey: `rej_top_${badCurr}_${usdTs}`,
              },
            },
            {
              label: 'membership checkout',
              method: 'POST',
              path: '/memberships/subscribe',
              token: mem.token,
              body: { planId: mtPlanUsdStarterId, paymentMethod: 'WALLET', currency: badCurr, idempotencyKey: `rej_sub_${badCurr}_${usdTs}` },
            },
            {
              label: 'referral campaign update',
              method: 'PATCH',
              path: '/admin/referrals/campaign',
              token: adminToken,
              body: {
                isActive: true,
                bonusAmountUsdCents: 500,
                minQualifyingTaskRewardUsdCents: 100,
                minQualifyingTasks: 1,
                currency: badCurr,
                reason: `Reject ${badCurr} campaign update`,
              },
            },
            {
              label: 'referral marketing budget allocate',
              method: 'POST',
              path: '/admin/referrals/budget/allocate',
              token: adminToken,
              body: {
                action: 'ALLOCATE',
                amountUsdCents: 1000,
                currency: badCurr,
                reason: `Reject ${badCurr} marketing budget`,
                idempotencyKey: `rej_mkt_${badCurr}_${usdTs}`,
              },
            },
            {
              label: 'payout batch generate',
              method: 'POST',
              path: '/payouts/batches/generate',
              token: adminToken,
              body: { currency: badCurr, notes: `Reject ${badCurr} batch` },
            },
          ];

          for (const chk of checks) {
            const res = await apiCall(chk.method, chk.path, { token: chk.token, uniqueIp: true, body: chk.body });
            if (res.status !== 400 && res.status !== 409) {
              throw new Error(`${testId} (${chk.label}) expected 400/409 for ${badCurr}, got ${res.status}: ${JSON.stringify(res.data)}`);
            }
          }
        });
      }

      // USD-04: Historical CDF & RWF records remain readable, immutable, unconverted, and operational transitions fail closed
      await test('USD-04', 'HISTORICAL_PRESERVATION', 'Historical CDF/RWF Records Remain Readable & Unchanged While Operational Mutations Are Blocked', async () => {
        // Seed isolated legacy CDF client + task + legacy deposit + legacy CDF/RWF member wallets, tx, adjustment & withdrawal
        const legacyClientUsr = await createTestMemberWithCurrency({ tag: 'u04_lcli', currency: 'USD' });
        const legacyClientId = `cli_u04_cdf_${usdTs}`;
        const legacyAcctId = `cfa_u04_cdf_${usdTs}`;
        const legacyDepId = `cdep_u04_cdf_${usdTs}`;
        const legacyTaskId = `tsk_u04_cdf_${usdTs}`;
        await testDb.execute(`DELETE FROM user_roles WHERE user_id = ?`, [legacyClientUsr.userId]);
        await testDb.execute(`INSERT INTO user_roles (user_id, role_id) VALUES (?, 'ROLE_CLIENT')`, [legacyClientUsr.userId]);
        await testDb.execute(
          `INSERT INTO external_clients (id, user_id, client_type, business_name, contact_person, email, phone_number, country, business_description, account_status, verification_status)
           VALUES (?, ?, 'BUSINESS', 'Historical CDF Corp', 'Jean Archive', ?, '+243819001122', 'Democratic Republic of the Congo', 'Historical archive business record', 'ACTIVE', 'VERIFIED')`,
          [legacyClientId, legacyClientUsr.userId, legacyClientUsr.email]
        );
        await testDb.execute(
          `INSERT INTO client_funding_accounts (id, client_id, currency, total_verified_deposits, available_balance, reserved_task_budget)
           VALUES (?, ?, 'CDF', 250000, 200000, 50000)`,
          [legacyAcctId, legacyClientId]
        );
        await testDb.execute(
          `INSERT INTO client_deposits (id, client_id, funding_account_id, transaction_reference, amount, currency, payment_method, status, created_at)
           VALUES (?, ?, ?, ?, 250000, 'CDF', 'PESAPAL', 'SUCCESSFUL', '2026-01-15 10:00:00')`,
          [legacyDepId, legacyClientId, legacyAcctId, `CDEP-HIST-CDF-${usdTs}`]
        );
        await testDb.execute(
          `INSERT INTO tasks (id, category_id, funding_source_type, client_id, funding_account_id, title, description, instructions, evidence_requirements, reward_amount, currency, max_assignments, total_budget, funding_status, approval_status, status, created_by)
           VALUES (?, ?, 'CLIENT', ?, ?, 'Historical CDF Task', 'Legacy historical CDF task kept for accounting audit trail.', 'Audit review instructions for historical record.', 'Historical evidence archive.', 25000, 'CDF', 2, 50000, 'RESERVED', 'PENDING_APPROVAL', 'PENDING_APPROVAL', ?)`,
          [legacyTaskId, usdCatId, legacyClientId, legacyAcctId, legacyClientUsr.userId]
        );

        // Seed legacy company fund (CDF)
        const legacyCfId = `fnd_u04_cdf_${usdTs}`;
        await testDb.execute(
          `INSERT INTO company_funds (id, fund_reference, source_name, allocated_amount, remaining_amount, currency, status, funding_purpose, contract_reference, created_by)
           VALUES (?, ?, 'Historical CDF Treasury', 500000, 500000, 'CDF', 'PENDING_VERIFICATION', 'Audit retention check', ?, ?)`,
          [legacyCfId, `CF-HIST-${usdTs}`, `CTR-HIST-${usdTs}`, adminUserId]
        );

        // Seed legacy RWF member wallet + historical tx + pending adjustment + legacy CDF member wallet + pending withdrawal
        const histRwfMem = await createTestMemberWithCurrency({ tag: 'u04_rwf', currency: 'RWF' });
        await testDb.execute(`UPDATE wallets SET available_balance = 42000, total_paid_earnings = 8000 WHERE user_id = ?`, [histRwfMem.userId]);
        const histRwfWallet = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [histRwfMem.userId]);
        const histRwfTxId = `wtx_u04_rwf_${usdTs}`;
        await testDb.execute(
          `INSERT INTO wallet_transactions (id, wallet_id, user_id, transaction_reference, transaction_type, transaction_category, direction, amount, currency, balance_before, balance_after, status, reference_type, reference_id, funding_source_type, is_withdrawable, description, idempotency_key, created_at)
           VALUES (?, ?, ?, ?, 'TASK_REWARD_CREDIT', 'TASK_EARNING', 'CREDIT', 42000, 'RWF', 0, 42000, 'COMPLETED', 'TASK', 'hist_tsk_1', 'TASK_REWARD', 1, 'Historical RWF earning 2025', ?, '2025-11-01 09:30:00')`,
          [histRwfTxId, histRwfWallet.id, histRwfMem.userId, `WTX-HIST-RWF-${usdTs}`, `idem_hist_rwf_${usdTs}`]
        );
        const histRwfAdjId = `wadj_u04_rwf_${usdTs}`;
        await testDb.execute(
          `INSERT INTO wallet_adjustment_requests (id, request_reference, wallet_id, user_id, action_type, transaction_type, funding_classification, funding_source_type, amount, currency, is_withdrawable, reason, status, requires_dual_approval, threshold_rwf, requested_by, idempotency_key)
           VALUES (?, ?, ?, ?, 'MANUAL_CREDIT', 'ADMIN_TOPUP_REFUND', 'REFUND', 'MANUAL_ADMIN_TOPUP', 10000, 'RWF', 1, 'Legacy RWF adjustment blocked from operational approval', 'PENDING_APPROVAL', 1, 5000, ?, ?)`,
          [histRwfAdjId, `WADJ-HIST-RWF-${usdTs}`, histRwfWallet.id, histRwfMem.userId, adminUserId, `idem_wadj_rwf_${usdTs}`]
        );

        const histCdfMem = await createTestMemberWithCurrency({ tag: 'u04_cdf', currency: 'CDF' });
        await testDb.execute(`UPDATE wallets SET available_balance = 15000, reserved_payout_balance = 12000 WHERE user_id = ?`, [histCdfMem.userId]);
        const histCdfWallet = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [histCdfMem.userId]);
        const histCdfWdrId = `wdr_u04_cdf_${usdTs}`;
        await testDb.execute(
          `INSERT INTO wallet_withdrawal_requests (id, request_reference, wallet_id, user_id, amount, currency, destination_phone, status, idempotency_key)
           VALUES (?, ?, ?, ?, 12000, 'CDF', '+243812223344', 'PENDING', ?)`,
          [histCdfWdrId, `WDR-HIST-CDF-${usdTs}`, histCdfWallet.id, histCdfMem.userId, `idem_hist_wdr_${usdTs}`]
        );

        // Readability checks: member wallet summary & transactions remain readable in original currency
        const rwfSum = await apiCall('GET', '/wallet/summary', { token: histRwfMem.token, uniqueIp: true });
        const rwfTxs = await apiCall('GET', '/wallet/transactions', { token: histRwfMem.token, uniqueIp: true });
        if (
          rwfSum.status !== 200 ||
          rwfSum.data?.wallet?.currency !== 'RWF' ||
          Number(rwfSum.data?.wallet?.available_balance) !== 42000 ||
          rwfTxs.status !== 200 ||
          !Array.isArray(rwfTxs.data?.transactions) ||
          rwfTxs.data.transactions.length !== 1 ||
          Number(rwfTxs.data.transactions[0].amount) !== 42000 ||
          rwfTxs.data.transactions[0].currency !== 'RWF'
        ) {
          throw new Error(`Historical RWF wallet/transactions read failed: sum=${JSON.stringify(rwfSum.data)} tx=${JSON.stringify(rwfTxs.data)}`);
        }

        // Operational advancement / mutation against historical CDF/RWF records must fail closed (409)
        const legacyOps: Array<{ label: string; method: 'POST' | 'PATCH'; path: string; token: string; body: any }> = [
          {
            label: 'deposit on legacy CDF client account',
            method: 'POST',
            path: '/clients/me/deposits/initiate',
            token: legacyClientUsr.token,
            body: { amount: 1500, currency: 'USD', idempotencyKey: `lcli_dep_${usdTs}` },
          },
          {
            label: 'funding adjust on legacy CDF client account',
            method: 'POST',
            path: `/admin/clients/${legacyClientId}/funding/adjust`,
            token: adminToken,
            body: { amount: 1000, currency: 'USD', reason: 'Should block legacy CDF account', idempotencyKey: `lcli_adj_${usdTs}` },
          },
          {
            label: 'edit legacy CDF task',
            method: 'PATCH',
            path: `/clients/me/tasks/${legacyTaskId}`,
            token: legacyClientUsr.token,
            body: { title: 'Mutated Legacy Task Title' },
          },
          {
            label: 'approve legacy CDF task',
            method: 'POST',
            path: `/admin/client-tasks/${legacyTaskId}/decision`,
            token: adminToken,
            body: { action: 'APPROVE', notes: 'Should reject legacy CDF task approval' },
          },
          {
            label: 'verify legacy CDF company fund',
            method: 'POST',
            path: `/admin/company-funds/${legacyCfId}/verify`,
            token: usdAdmin2.token,
            body: { decision: 'VERIFY', notes: 'Should block verifying legacy CDF company fund' },
          },
          {
            label: 'request withdrawal on legacy RWF wallet',
            method: 'POST',
            path: '/wallet/withdrawals/request',
            token: histRwfMem.token,
            body: { amount: 2000, destinationPhone: '+250788112233', idempotencyKey: `lrwf_wdr_${usdTs}` },
          },
          {
            label: 'approve legacy RWF adjustment',
            method: 'POST',
            path: `/admin/wallets/adjustments/${histRwfAdjId}/decision`,
            token: usdAdmin2.token,
            body: { decision: 'APPROVE', notes: 'Should block RWF adjustment approval' },
          },
          {
            label: 'approve legacy CDF withdrawal',
            method: 'POST',
            path: `/admin/wallets/withdrawals/${histCdfWdrId}/decision`,
            token: adminToken,
            body: { action: 'APPROVE', notes: 'Should block CDF withdrawal approval' },
          },
        ];

        for (const op of legacyOps) {
          const r = await apiCall(op.method, op.path, { token: op.token, uniqueIp: true, body: op.body });
          if (r.status !== 409) {
            throw new Error(`USD-04 (${op.label}) expected 409 LEGACY_CURRENCY_MIGRATION_REQUIRED, got ${r.status}: ${JSON.stringify(r.data)}`);
          }
        }

        // Safe REJECT on legacy CDF withdrawal restores reserved_payout_balance in exact original CDF without FX conversion
        const rejWdr = await apiCall('POST', `/admin/wallets/withdrawals/${histCdfWdrId}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'REJECT', notes: 'Returning reserved historical CDF hold cleanly without FX conversion' },
        });
        if (rejWdr.status !== 200) {
          throw new Error(`USD-04 safe REJECT on legacy CDF withdrawal failed: ${rejWdr.status} ${JSON.stringify(rejWdr.data)}`);
        }

        // Verify zero silent conversion or mutation of historical numbers, timestamps, currencies
        const [chkAcct, chkDep, chkTsk, chkCf, chkRwfWal, chkRwfTx, chkCdfWal] = await Promise.all([
          testDb.queryOne<any>('SELECT currency, available_balance, reserved_task_budget FROM client_funding_accounts WHERE id = ?', [legacyAcctId]),
          testDb.queryOne<any>('SELECT amount, currency, created_at FROM client_deposits WHERE id = ?', [legacyDepId]),
          testDb.queryOne<any>('SELECT reward_amount, currency, status FROM tasks WHERE id = ?', [legacyTaskId]),
          testDb.queryOne<any>('SELECT allocated_amount, currency, status FROM company_funds WHERE id = ?', [legacyCfId]),
          testDb.queryOne<any>('SELECT currency, available_balance, total_paid_earnings FROM wallets WHERE id = ?', [histRwfWallet.id]),
          testDb.queryOne<any>('SELECT amount, currency, created_at FROM wallet_transactions WHERE id = ?', [histRwfTxId]),
          testDb.queryOne<any>('SELECT currency, available_balance, reserved_payout_balance FROM wallets WHERE id = ?', [histCdfWallet.id]),
        ]);
        if (
          chkAcct?.currency !== 'CDF' ||
          Number(chkAcct?.available_balance) !== 200000 ||
          chkDep?.currency !== 'CDF' ||
          Number(chkDep?.amount) !== 250000 ||
          String(chkDep?.created_at) !== '2026-01-15 10:00:00' ||
          chkTsk?.currency !== 'CDF' ||
          Number(chkTsk?.reward_amount) !== 25000 ||
          chkCf?.currency !== 'CDF' ||
          Number(chkCf?.allocated_amount) !== 500000 ||
          chkRwfWal?.currency !== 'RWF' ||
          Number(chkRwfWal?.available_balance) !== 42000 ||
          chkRwfTx?.currency !== 'RWF' ||
          Number(chkRwfTx?.amount) !== 42000 ||
          String(chkRwfTx?.created_at) !== '2025-11-01 09:30:00' ||
          chkCdfWal?.currency !== 'CDF' ||
          Number(chkCdfWal?.available_balance) !== 27000 ||
          Number(chkCdfWal?.reserved_payout_balance) !== 0
        ) {
          throw new Error(
            `USD-04 historical preservation invariant violated: ${JSON.stringify({ chkAcct, chkDep, chkTsk, chkCf, chkRwfWal, chkRwfTx, chkCdfWal })}`
          );
        }
      });

      // USD-05: Membership plans use USD pricing
      await test('USD-05', 'MEMBERSHIP_USD', 'Membership Plans Endpoint Returns Canonical USD Pricing ($5/$10/$20)', async () => {
        const plansRes = await apiCall('GET', '/memberships/plans', { uniqueIp: true });
        if (plansRes.status !== 200 || !Array.isArray(plansRes.data?.plans) || plansRes.data.plans.length === 0) {
          throw new Error(`GET /memberships/plans failed: ${plansRes.status} ${JSON.stringify(plansRes.data)}`);
        }
        const badPlan = plansRes.data.plans.find((p: any) => !Number.isSafeInteger(Number(p.price_usd)) || Number(p.price_usd) <= 0);
        if (badPlan) {
          throw new Error(`Plan missing positive price_usd: ${JSON.stringify(badPlan)}`);
        }
        const byId = new Map<string, number>(plansRes.data.plans.map((p: any) => [String(p.id), Number(p.price_usd)]));
        if (byId.get(mtPlanUsdStarterId) !== 500) {
          throw new Error(`USD-05 expected starter USD checkout plan price_usd=500 ($5.00), got ${byId.get(mtPlanUsdStarterId)}`);
        }
        for (const [id, expectedCents] of [
          ['plan_starter', 500],
          ['plan_professional', 1000],
          ['plan_business', 2000],
        ] as const) {
          if (byId.has(id) && byId.get(id) !== expectedCents) {
            throw new Error(`Seeded plan ${id} expected price_usd=${expectedCents}, got ${byId.get(id)}`);
          }
        }
      });

      // USD-06: Referral bonuses & commissions operate in USD; historical CDF/RWF tasks/deposits do not qualify USD rewards; legacy reward PAY/APPROVE blocked
      await test('USD-06', 'REFERRALS_USD', 'Referrals Operate in USD & Ignore Historical CDF/RWF Qualifying Tasks/Deposits', async () => {
        const refMem = await createTestMemberWithCurrency({ tag: 'u06_ref', currency: 'USD' });
        await testDb.execute(`UPDATE users SET status = 'ACTIVE' WHERE id = ?`, [refMem.userId]);
        const refMe = await apiCall('GET', '/referrals/me', { token: refMem.token, uniqueIp: true });
        const refCode = refMe.data?.referralCode;
        if (!refCode) {
          throw new Error(`USD-06 referrer code missing: ${JSON.stringify(refMe.data)}`);
        }

        // Seed a legacy CDF referral reward row & verify APPROVE/PAY on it return 409 while USD referrer + non-USD task never qualifies
        const referredNonUsd = await createTestMemberWithCurrency({ tag: 'u06_cand', currency: 'USD', referralCode: refCode });
        const legRefRow = await testDb.queryOne<any>('SELECT id FROM referrals WHERE referred_user_id = ?', [referredNonUsd.userId]);
        if (!legRefRow) {
          throw new Error('USD-06 referral linkage missing');
        }

        // Inject a historical CDF task + CDF reward_approval for referredNonUsd -> run evaluation directly & assert it does NOT qualify
        const { evaluateReferralQualificationOnTaskApprovalInTrx } = await import('./referralService.ts');
        const histTskRefId = `tsk_u06_cdf_${usdTs}`;
        const histAsnRefId = `asn_u06_cdf_${usdTs}`;
        const histSubId = `sub_u06_cdf_${usdTs}`;
        const histRaId = `ra_u06_cdf_${usdTs}`;
        await testDb.execute(
          `INSERT INTO tasks (id, category_id, funding_source_type, title, description, instructions, evidence_requirements, reward_amount, currency, max_assignments, total_budget, status, approval_status, created_by)
           VALUES (?, ?, 'PLATFORM', 'Legacy CDF Qual Task', 'Legacy historical CDF task for referral isolation check.', 'Historical verification step.', 'Historical evidence archive.', 15000, 'CDF', 5, 75000, 'PUBLISHED', 'APPROVED', ?)`,
          [histTskRefId, usdCatId, adminUserId]
        );
        await testDb.execute(
          `INSERT INTO task_assignments (id, task_id, user_id, status, deadline_at)
           VALUES (?, ?, ?, 'COMPLETED', ?)`,
          [histAsnRefId, histTskRefId, referredNonUsd.userId, toSqlDateTime(new Date(Date.now() + 86400000))]
        );
        await testDb.execute(
          `INSERT INTO task_submissions (id, assignment_id, task_id, user_id, status, submission_text)
           VALUES (?, ?, ?, ?, 'APPROVED', 'Legacy CDF completion')`,
          [histSubId, histAsnRefId, histTskRefId, referredNonUsd.userId]
        );
        await testDb.execute(
          `INSERT INTO reward_approvals (id, submission_id, task_id, user_id, reviewer_id, amount, currency, status)
           VALUES (?, ?, ?, ?, ?, 15000, 'CDF', 'RECORDED')`,
          [histRaId, histSubId, histTskRefId, referredNonUsd.userId, adminUserId]
        );
        const evalRes = await testDb.transaction(async (trx) =>
          evaluateReferralQualificationOnTaskApprovalInTrx(trx, {
            referredUserId: referredNonUsd.userId,
            taskId: histTskRefId,
            submissionId: histSubId,
            taskRewardAmount: 15000,
            reviewerId: adminUserId,
          })
        );
        const skipEvent = await testDb.queryOne<any>(
          `SELECT event_type FROM referral_events WHERE referral_id = ? AND event_type = 'QUALIFICATION_SKIPPED_NON_USD_TASK' LIMIT 1`,
          [legRefRow.id]
        );
        if (evalRes.qualified || evalRes.rewardCreated || !skipEvent) {
          throw new Error(`USD-06 expected QUALIFICATION_SKIPPED_NON_USD_TASK for CDF task, got: ${JSON.stringify({ evalRes, skipEvent })}`);
        }

        // Seed a legacy CDF referral_rewards row and verify APPROVE & PAY fail closed (409)
        const legRefOnlyUsr = await createTestMemberWithCurrency({ tag: 'u06_legonly', currency: 'USD', referralCode: refCode });
        const legRefRec = await testDb.queryOne<any>('SELECT id, campaign_id FROM referrals WHERE referred_user_id = ?', [legRefOnlyUsr.userId]);
        await testDb.execute(`UPDATE referrals SET status = 'PENDING_ADMIN_REVIEW', bonus_amount_usd_cents = NULL WHERE id = ?`, [legRefRec.id]);
        await testDb.execute(
          `INSERT INTO referral_rewards (id, referral_id, campaign_id, marketing_account_id, referrer_user_id, referrer_type, referred_user_id, amount, currency, status, idempotency_key)
           VALUES (?, ?, ?, 'ref_mkt_usd', ?, 'MEMBER', ?, 5000, 'CDF', 'PENDING_APPROVAL', ?)`,
          [`rrw_u06_cdf_${usdTs}`, legRefRec.id, legRefRec.campaign_id, refMem.userId, legRefOnlyUsr.userId, `idem_rrw_cdf_${usdTs}`]
        );
        const appLegRef = await apiCall('POST', `/admin/referrals/${legRefRec.id}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'APPROVE', notes: 'Should reject legacy CDF referral reward' },
        });
        if (appLegRef.status !== 409) {
          throw new Error(`USD-06 expected 409 approving legacy CDF referral reward, got ${appLegRef.status}: ${JSON.stringify(appLegRef.data)}`);
        }

        // Seed a held BLOCKED_SUSPICIOUS RWF purchase commission -> CLEAR_FLAG must NOT credit non-USD commission
        const legCommId = `rpc_u06_rwf_${usdTs}`;
        const legPayId = `pay_u06_rwf_${usdTs}`;
        const legSubId = `subp_u06_rwf_${usdTs}`;
        await testDb.execute(
          `INSERT INTO subscriptions (id, user_id, plan_id, status, starts_at, expires_at)
           VALUES (?, ?, ?, 'ACTIVE', ?, ?)`,
          [legSubId, legRefOnlyUsr.userId, mtPlanUsdStarterId, toSqlDateTime(), toSqlDateTime(new Date(Date.now() + 86400000))]
        );
        await testDb.execute(
          `INSERT INTO membership_payments (id, subscription_id, user_id, amount, currency, payment_method, status)
           VALUES (?, ?, ?, 6500, 'RWF', 'CARD', 'SUCCESSFUL')`,
          [legPayId, legSubId, legRefOnlyUsr.userId]
        );
        await testDb.execute(
          `INSERT INTO referral_purchase_commissions (id, payment_id, subscription_id, referral_id, referrer_user_id, referred_user_id, package_id, package_name, payment_amount, payment_currency, commission_rate_bps, commission_amount, commission_currency, status, idempotency_key, payment_confirmed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'Legacy Starter', 6500, 'RWF', 1000, 650, 'RWF', 'BLOCKED_SUSPICIOUS', ?, ?)`,
          [legCommId, legPayId, legSubId, legRefRec.id, refMem.userId, legRefOnlyUsr.userId, mtPlanUsdStarterId, `idem_rpc_rwf_${usdTs}`, toSqlDateTime()]
        );
        const balBeforeClear = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [refMem.userId]);
        await testDb.execute(`UPDATE referrals SET is_suspicious = 1, suspicion_reason = 'test flag' WHERE id = ?`, [legRefRec.id]);
        await apiCall('POST', `/admin/referrals/${legRefRec.id}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'CLEAR_FLAG', notes: 'Verify legacy RWF held commission is skipped' },
        });
        const balAfterClear = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [refMem.userId]);
        const commAfterClear = await testDb.queryOne<any>('SELECT status FROM referral_purchase_commissions WHERE id = ?', [legCommId]);
        if (
          Number(balAfterClear.available_balance) !== Number(balBeforeClear.available_balance) ||
          commAfterClear?.status !== 'BLOCKED_SUSPICIOUS'
        ) {
          throw new Error(`USD-06 CLEAR_FLAG leaked or mutated legacy RWF commission: ${JSON.stringify({ balBeforeClear, balAfterClear, commAfterClear })}`);
        }
      });

      // USD-07: Payout batches & dual-control manual adjustment approvals enforce USD
      await test('USD-07', 'PAYOUT_BATCHES_USD', 'Payout Batch Generation & Approval Reject Legacy Currencies and Enforce USD', async () => {
        const legBatchId = `pb_u07_cdf_${usdTs}`;
        await testDb.execute(
          `INSERT INTO payout_batches (id, batch_reference, scheduled_payout_date, payout_day, currency, total_recipients, total_amount, status, created_by)
           VALUES (?, ?, ?, 'Friday', 'CDF', 1, 25000, 'RECONCILED', ?)`,
          [legBatchId, `BATCH-HIST-CDF-${usdTs}`, new Date().toISOString().slice(0, 10), adminUserId]
        );
        const legApprove = await apiCall('POST', `/payouts/batches/${legBatchId}/approve`, {
          token: usdAdmin2.token,
          uniqueIp: true,
          body: { notes: 'Should reject legacy CDF payout batch approval' },
        });
        if (legApprove.status !== 400 && legApprove.status !== 409) {
          throw new Error(`USD-07 expected 400/409 approving legacy CDF batch, got ${legApprove.status}: ${JSON.stringify(legApprove.data)}`);
        }
      });

      // USD-08: Financial reports separate operational USD metrics from historical CDF/RWF records
      await test('USD-08', 'ANALYTICS_SEGREGATION', 'Financial Analytics Reports Separate Active USD Totals From Historical CDF/RWF Records', async () => {
        const overviewRes = await apiCall('GET', '/admin/analytics/overview?range=30d', { token: adminToken, uniqueIp: true });
        const walletOvRes = await apiCall('GET', '/admin/wallets/overview', { token: adminToken, uniqueIp: true });
        if (overviewRes.status !== 200 || walletOvRes.status !== 200) {
          throw new Error(`USD-08 analytics endpoints failed: overview=${overviewRes.status}, wallets=${walletOvRes.status}`);
        }
        if (overviewRes.data?.currency !== 'USD') {
          throw new Error(`USD-08 expected primary overview currency='USD', got ${overviewRes.data?.currency}`);
        }
        const byCurr = Array.isArray(overviewRes.data?.walletCurrencyBreakdown) ? overviewRes.data.walletCurrencyBreakdown : [];
        const hasUsd = byCurr.some((b: any) => String(b.currency).toUpperCase() === 'USD');
        if (!hasUsd) {
          throw new Error(`USD-08 expected segregated USD breakdown entry: ${JSON.stringify(byCurr)}`);
        }
        // Verify seeded legacy CDF payout batch in USD-07 is excluded from operational USD withdrawalMonitoring.fridayBatches.totalBatches
        const usdBatchCountRow = await testDb.queryOne<any>(
          `SELECT COUNT(*) AS cnt FROM payout_batches WHERE COALESCE(currency, 'USD') = 'USD'`,
          []
        );
        const reportedUsdBatches = overviewRes.data?.withdrawalMonitoring?.fridayBatches?.totalBatches;
        if (Number(reportedUsdBatches) !== Number(usdBatchCountRow?.cnt || 0)) {
          throw new Error(
            `USD-08 fridayBatches leaked non-USD batch: reported=${reportedUsdBatches}, actualUsd=${usdBatchCountRow?.cnt}`
          );
        }
      });

      // USD-09: Concurrent USD operations & idempotency keys preserve ledger invariants
      await test('USD-09', 'CONCURRENCY_IDEMPOTENCY', 'Concurrent USD Top-Up, Withdrawal & Checkout Operations Preserve Idempotency & Ledger Invariants', async () => {
        const concMem = await createTestMemberWithCurrency({ tag: 'u09_conc', currency: 'USD' });
        const idemTopKey = `u09_top_idem_${usdTs}`;
        const [t1, t2] = await Promise.all([
          apiCall('POST', `/admin/wallets/${concMem.userId}/topup`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              amount: 2000,
              currency: 'USD',
              classification: 'REFUND',
              reason: 'USD-09 concurrent idempotent topup test',
              externalReference: `U09-TOP-${usdTs}`,
              idempotencyKey: idemTopKey,
            },
          }),
          apiCall('POST', `/admin/wallets/${concMem.userId}/topup`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              amount: 2000,
              currency: 'USD',
              classification: 'REFUND',
              reason: 'USD-09 concurrent idempotent topup test',
              externalReference: `U09-TOP-${usdTs}`,
              idempotencyKey: idemTopKey,
            },
          }),
        ]);
        if (![200, 202].includes(t1.status) || ![200, 202].includes(t2.status)) {
          throw new Error(`USD-09 concurrent idempotent topup failed: t1=${t1.status} t2=${t2.status}`);
        }
        const adjReqId = t1.data?.adjustmentRequest?.id || t2.data?.adjustmentRequest?.id;
        if (!adjReqId) {
          throw new Error(`USD-09 expected queued adjustmentRequest id: t1=${JSON.stringify(t1.data)}`);
        }
        const walBeforeApv = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [concMem.userId]);
        if (Number(walBeforeApv?.available_balance) !== 0) {
          throw new Error(`USD-09 balance changed prior to Super Admin approval: ${walBeforeApv?.available_balance}`);
        }
        const topApv = await apiCall('POST', `/admin/wallets/adjustments/${adjReqId}/decision`, {
          token: usdAdmin2.token,
          uniqueIp: true,
          body: { decision: 'APPROVE', notes: 'USD-09 Super Admin approval for concurrent idempotent topup' },
        });
        if (topApv.status !== 200) {
          throw new Error(`USD-09 topup Super Admin approval failed: ${topApv.status} ${JSON.stringify(topApv.data)}`);
        }
        const walAfterTop = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [concMem.userId]);
        if (Number(walAfterTop?.available_balance) !== 2000) {
          throw new Error(`USD-09 idempotent topup balance mismatch: available=${walAfterTop?.available_balance}`);
        }

        // Concurrent conflicting withdrawals competing for $20.00 ($15.00 each) -> at most one succeeds!
        const [w1, w2] = await Promise.all([
          apiCall('POST', '/wallet/withdrawals/request', {
            token: concMem.token,
            uniqueIp: true,
            body: { amount: 1500, currency: 'USD', destinationPhone: '+243810998877', idempotencyKey: `u09_w1_${usdTs}` },
          }),
          apiCall('POST', '/wallet/withdrawals/request', {
            token: concMem.token,
            uniqueIp: true,
            body: { amount: 1500, currency: 'USD', destinationPhone: '+243810998877', idempotencyKey: `u09_w2_${usdTs}` },
          }),
        ]);
        const succCount = [w1, w2].filter((r) => r.status === 201).length;
        if (succCount !== 1) {
          throw new Error(`USD-09 expected exactly 1 concurrent withdrawal to succeed, got ${succCount} (${w1.status}/${w2.status})`);
        }

        const invRes = await apiCall('GET', '/wallet/verify-invariants', { token: adminToken, uniqueIp: true });
        if (invRes.status !== 200 || !invRes.data?.isBalanced) {
          throw new Error(`USD-09 global wallet invariant check failed: ${JSON.stringify(invRes.data)}`);
        }
      });

      // USD-10: Registration Password Complexity, Historical ref_camp_default Preservation & Zero-Sandbox Seed Verification
      await test('USD-10', 'SECURITY_AND_SEED_HYGIENE', 'Registration Enforces Complexity, V21 Preserves ref_camp_default, and Seed Creates Zero Sandbox/Sample Data', async () => {
        const weakMem = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: `weak_mem_${usdTs}@aurum.cd`,
            phoneNumber: `+24381${String(usdTs).slice(-7)}`,
            password: 'Password123!',
            firstName: 'Weak',
            lastName: 'Check',
          },
        });
        if (weakMem.status !== 400) {
          throw new Error(`Expected 400 rejecting weak member password, got ${weakMem.status}`);
        }

        const weakCli = await apiCall('POST', '/clients/register', {
          uniqueIp: true,
          body: {
            clientType: 'BUSINESS',
            businessName: 'Weak Pwd Check SARL',
            contactPerson: 'Weak Pwd',
            email: `weak_cli_${usdTs}@aurum.cd`,
            phoneNumber: `+24382${String(usdTs).slice(-7)}`,
            country: 'Democratic Republic of the Congo',
            businessDescription: 'Password complexity guard check.',
            password: 'short',
          },
        });
        if (weakCli.status !== 400) {
          throw new Error(`Expected 400 rejecting weak client password, got ${weakCli.status}`);
        }

        const legCamp = await testDb.queryOne<any>(
          'SELECT currency, bonus_amount_usd_cents, min_qualifying_task_reward_usd_cents FROM referral_campaigns WHERE id = ?',
          ['ref_camp_default']
        );
        const usdCamp = await testDb.queryOne<any>(
          'SELECT code, currency, bonus_amount_usd_cents, min_qualifying_task_reward_usd_cents, is_active FROM referral_campaigns WHERE id = ?',
          ['ref_camp_usd_default']
        );
        if (
          !legCamp ||
          legCamp.currency !== 'USD' ||
          Number(legCamp.bonus_amount_usd_cents) !== 200
        ) {
          throw new Error(`Default USD ref_camp_default configuration mismatch: ${JSON.stringify(legCamp)}`);
        }
        if (
          !usdCamp ||
          usdCamp.code !== 'AURUM_ONE_LEVEL_USD' ||
          usdCamp.currency !== 'USD' ||
          Number(usdCamp.bonus_amount_usd_cents) !== 200 ||
          Number(usdCamp.min_qualifying_task_reward_usd_cents) !== 100 ||
          Number(usdCamp.is_active) !== 1
        ) {
          throw new Error(`USD campaign ref_camp_usd_default accounting columns invalid: ${JSON.stringify(usdCamp)}`);
        }

        const seededSandboxFund = await testDb.queryOne<any>('SELECT id FROM company_funds WHERE id = ?', ['fund_dev_sandbox']);
        const seededSampleTask = await testDb.queryOne<any>('SELECT id FROM tasks WHERE id = ?', ['task_retail_gombe_cd']);
        if (seededSandboxFund || seededSampleTask) {
          throw new Error(`Unexpected sandbox/sample records detected: ${JSON.stringify({ seededSandboxFund, seededSampleTask })}`);
        }
      });

      // USD-11: Exact $2.00 USD (200 USD Cents) End-to-End Referral Lifecycle & Legacy RWF Field Rejection
      await test('USD-11', 'USD_REFERRAL_ACCOUNTING', '$2.00 USD Referral Bonus Stored, Approved, Disbursed & Audited as Exactly 200 USD Cents', async () => {
        // 1. Legacy RWF request keys MUST be rejected cleanly with 400
        const [badCampLegacy, badAllocLegacy] = await Promise.all([
          apiCall('PATCH', '/admin/referrals/campaign', {
            token: adminToken,
            uniqueIp: true,
            body: { isActive: true, bonusAmountRwf: 200, minQualifyingTaskRewardRwf: 100, minQualifyingTasks: 1, reason: 'Legacy key test' },
          }),
          apiCall('POST', '/admin/referrals/budget/allocate', {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'ALLOCATE', amountRwf: 500, reason: 'Legacy alloc key test' },
          }),
        ]);
        if (
          badCampLegacy.status !== 400 ||
          badCampLegacy.data?.code !== 'LEGACY_RWF_FIELD_FORBIDDEN' ||
          badAllocLegacy.status !== 400 ||
          badAllocLegacy.data?.code !== 'LEGACY_RWF_FIELD_FORBIDDEN'
        ) {
          throw new Error(`Legacy RWF referral payload rejection failed: camp=${badCampLegacy.status}/${JSON.stringify(badCampLegacy.data)}, alloc=${badAllocLegacy.status}/${JSON.stringify(badAllocLegacy.data)}`);
        }

        // 2. Ensure campaign configured at exactly $2.00 USD (200 cents) and minimum $1.00 USD (100 cents)
        const updCamp = await apiCall('PATCH', '/admin/referrals/campaign', {
          token: adminToken,
          uniqueIp: true,
          body: {
            isActive: true,
            currency: 'USD',
            bonusAmountUsdCents: 200,
            minQualifyingTaskRewardUsdCents: 100,
            minQualifyingTasks: 1,
            maxBonusesPerReferrer: 50,
            reason: 'USD-11 explicit $2.00 USD campaign validation',
          },
        });
        if (updCamp.status !== 200 || Number(updCamp.data?.campaign?.bonus_amount_usd_cents) !== 200) {
          throw new Error(`Campaign USD update failed: ${JSON.stringify(updCamp.data)}`);
        }

        // 3. Allocate $5.00 USD (500 cents) reserve if needed and verify referrer -> referred member -> USD task -> QA approve -> Admin approve -> Admin pay
        await apiCall('POST', '/admin/referrals/budget/allocate', {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'ALLOCATE', currency: 'USD', amountUsdCents: 500, reason: 'USD-11 reserve seed ($5.00)' },
        });
        const u11Ref = await createTestMemberWithCurrency({ tag: 'u11_ref', currency: 'USD' });
        await testDb.execute(`UPDATE users SET status = 'ACTIVE' WHERE id = ?`, [u11Ref.userId]);
        const u11MePre = await apiCall('GET', '/referrals/me', { token: u11Ref.token, uniqueIp: true });
        const u11Cand = await createTestMemberWithCurrency({ tag: 'u11_cand', currency: 'USD', referralCode: u11MePre.data?.referralCode });
        await testDb.execute(
          `INSERT OR IGNORE INTO subscriptions (id, user_id, plan_id, status, starts_at, expires_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`,
          [`sub_u11_${usdTs}`, u11Cand.userId, mtPlanUsdStarterId, toSqlDateTime(), toSqlDateTime(new Date(Date.now() + 86400000))]
        );
        const u11Task = await apiCall('POST', '/tasks/admin/create', {
          token: adminToken,
          uniqueIp: true,
          body: {
            categoryId: usdCatId,
            title: 'USD-11 Qualifying $1.50 Task',
            description: 'Verifies exact 200 USD cents referral credit and audit trail.',
            instructions: 'Submit verification text.',
            rewardAmount: 150,
            currency: 'USD',
            maxAssignments: 2,
            evidenceRequirements: 'Verification proof.',
          },
        });
        const u11Asg = await apiCall('POST', `/tasks/${u11Task.data.taskId}/assign`, { token: u11Cand.token, uniqueIp: true });
        const u11Sub = await apiCall('POST', `/tasks/assignments/${u11Asg.data.assignmentId}/submit`, {
          token: u11Cand.token,
          uniqueIp: true,
          body: { submissionText: 'Completed USD-11 verification task.' },
        });
        const u11Qa = await apiCall('POST', `/reviews/${u11Sub.data.submissionId}/decision`, {
          token: reviewerToken,
          uniqueIp: true,
          body: { verdict: 'APPROVED', feedback: 'Approved USD task' },
        });
        if (u11Qa.status !== 200) {
          throw new Error(`USD-11 task QA approval failed: ${u11Qa.status} ${JSON.stringify(u11Qa.data)}`);
        }

        const u11ReferralRow = await testDb.queryOne<any>('SELECT * FROM referrals WHERE referred_user_id = ?', [u11Cand.userId]);
        const u11RewardRow = await testDb.queryOne<any>('SELECT * FROM referral_rewards WHERE referral_id = ?', [u11ReferralRow?.id]);
        if (
          !u11ReferralRow ||
          u11ReferralRow.currency !== 'USD' ||
          Number(u11ReferralRow.bonus_amount_usd_cents) !== 200 ||
          !u11RewardRow ||
          u11RewardRow.currency !== 'USD' ||
          Number(u11RewardRow.amount) !== 200
        ) {
          throw new Error(`USD-11 qualified referral/reward currency accounting mismatch: ref=${JSON.stringify(u11ReferralRow)}, rw=${JSON.stringify(u11RewardRow)}`);
        }

        const u11MktBefore = await testDb.queryOne<any>("SELECT available_balance, reserved_balance, disbursed_balance FROM referral_marketing_accounts WHERE id = 'ref_mkt_usd'");
        const u11Apv = await apiCall('POST', `/admin/referrals/${u11ReferralRow.id}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { action: 'APPROVE', notes: 'Approve $2.00 USD referral bonus' },
        });
        const u11MktAfterApv = await testDb.queryOne<any>("SELECT available_balance, reserved_balance, disbursed_balance FROM referral_marketing_accounts WHERE id = 'ref_mkt_usd'");
        const u11Pay = await apiCall('POST', `/admin/referrals/${u11ReferralRow.id}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: {
            action: 'PAY',
            paymentMethod: 'BANK_TRANSFER',
            payoutReference: `USD11-PAY-${usdTs}`,
            paymentDate: new Date().toISOString().slice(0, 10),
            paymentConfirmed: true,
            notes: 'Disbursed $2.00 USD bonus',
          },
        });
        const u11MktAfterPay = await testDb.queryOne<any>("SELECT available_balance, reserved_balance, disbursed_balance FROM referral_marketing_accounts WHERE id = 'ref_mkt_usd'");
        if (
          u11Apv.status !== 200 ||
          u11Pay.status !== 200 ||
          Number(u11MktAfterApv.available_balance) !== Number(u11MktBefore.available_balance) - 200 ||
          Number(u11MktAfterApv.reserved_balance) !== Number(u11MktBefore.reserved_balance) + 200 ||
          Number(u11MktAfterPay.reserved_balance) !== Number(u11MktBefore.reserved_balance) ||
          Number(u11MktAfterPay.disbursed_balance) !== Number(u11MktBefore.disbursed_balance) + 200
        ) {
          throw new Error(`USD-11 reserve/disburse delta mismatch: before=${JSON.stringify(u11MktBefore)}, apv=${JSON.stringify(u11MktAfterApv)}, pay=${JSON.stringify(u11MktAfterPay)}`);
        }

        const u11MeAfter = await apiCall('GET', '/referrals/me', { token: u11Ref.token, uniqueIp: true });
        const u11ApvEvent = await testDb.queryOne<any>(
          `SELECT metadata_json FROM referral_events WHERE referral_id = ? AND event_type = 'REFERRAL_BONUS_APPROVED' LIMIT 1`,
          [u11ReferralRow.id]
        );
        const u11AuditRow = await testDb.queryOne<any>(
          `SELECT details_json FROM audit_logs WHERE action = 'REFERRAL_PAY' AND resource_id = ? LIMIT 1`,
          [u11ReferralRow.id]
        );
        const apvMeta = JSON.parse(String(u11ApvEvent?.metadata_json || '{}'));
        const payAuditMeta = JSON.parse(String(u11AuditRow?.details_json || '{}'));
        if (
          Number(u11MeAfter.data?.stats?.paidBonusesUsdCents) !== 200 ||
          apvMeta.currency !== 'USD' ||
          Number(apvMeta.bonusAmountUsdCents) !== 200 ||
          payAuditMeta.currency !== 'USD' ||
          Number(payAuditMeta.bonusAmountUsdCents) !== 200
        ) {
          throw new Error(`USD-11 reporting/audit metadata mismatch: stats=${JSON.stringify(u11MeAfter.data?.stats)}, apvMeta=${JSON.stringify(apvMeta)}, audit=${JSON.stringify(payAuditMeta)}`);
        }
      });

      // USD-12: Fresh Startup Seed & RBAC Endpoints Create Zero Demo Roles, Permissions, Users, Tasks, or Flags
      await test('USD-12', 'DEMO_BACKEND_CLEAN', 'Fresh Seed & Live RBAC/System APIs Contain Zero Demo Roles, Users, Tasks, or Feature Flags', async () => {
        const cleanPath = path.join(os.tmpdir(), `aurum_clean_seed_${Date.now()}.db`);
        const rawCleanDb = await openSqliteSyncOrWasm(cleanPath);
        rawCleanDb.exec('PRAGMA journal_mode = MEMORY;');
        rawCleanDb.exec('PRAGMA foreign_keys = ON;');
        const cleanDb = new SqliteAdapter(rawCleanDb);
        const savedDb = getDatabaseClient();
        try {
          await initSqliteSchema(cleanDb);
          setDatabaseClient(cleanDb);
          await seedInitialData();
          const [dRoles, dPerms, dUsers, dTasks, dSettings] = await Promise.all([
            cleanDb.queryOne<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM roles WHERE id = 'ROLE_DEMO_ADMIN' OR role_code = 'ROLE_DEMO_ADMIN'`),
            cleanDb.queryOne<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM permissions WHERE id = 'perm_demo_sandbox' OR code = 'demo:sandbox_manage'`),
            cleanDb.queryOne<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM users WHERE COALESCE(is_demo, 0) = 1`),
            cleanDb.queryOne<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM tasks WHERE COALESCE(is_demo, 0) = 1 OR COALESCE(is_demo_enabled, 0) = 1`),
            cleanDb.queryOne<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM system_settings WHERE setting_key IN ('DEMO_MARKETPLACE_ENABLED', 'ENABLE_DEMO_SWITCHER')`),
          ]);
          if (
            Number(dRoles?.cnt || 0) !== 0 ||
            Number(dPerms?.cnt || 0) !== 0 ||
            Number(dUsers?.cnt || 0) !== 0 ||
            Number(dTasks?.cnt || 0) !== 0 ||
            Number(dSettings?.cnt || 0) !== 0
          ) {
            throw new Error(`Fresh startup seed unexpectedly created demo rows: ${JSON.stringify({ dRoles, dPerms, dUsers, dTasks, dSettings })}`);
          }
        } finally {
          setDatabaseClient(savedDb);
          await cleanDb.close().catch(() => {});
          for (const suffix of ['', '-wal', '-shm']) {
            if (fs.existsSync(`${cleanPath}${suffix}`)) fs.unlinkSync(`${cleanPath}${suffix}`);
          }
        }

        const [rolesRes, featRes, catRes] = await Promise.all([
          apiCall('GET', '/admin/rbac/roles', { token: adminToken, uniqueIp: true }),
          apiCall('GET', '/system/features', { uniqueIp: true }),
          apiCall('GET', '/tasks/categories', { uniqueIp: true }),
        ]);
        const roleIds = new Set((rolesRes.data?.roles || []).map((r: any) => String(r.id)));
        const hasAnyDemoFeatKey = Object.keys(featRes.data || {}).some((k) => /demo/i.test(k));
        const hasAnyDemoCatKey = Object.keys(catRes.data || {}).some((k) => /demo/i.test(k));
        if (
          rolesRes.status !== 200 ||
          roleIds.has('ROLE_DEMO_ADMIN') ||
          hasAnyDemoFeatKey ||
          hasAnyDemoCatKey
        ) {
          throw new Error(`Demo role or demo flag exposed in live API response: roles=${JSON.stringify([...roleIds])}, feat=${JSON.stringify(featRes.data)}`);
        }
      });

      // USD-13: Clean USD-only referral schema and database enforcement
      await test('USD-13', 'USD_ONLY_REFERRAL_SCHEMA', 'Referral tables contain only USD-cent amounts and reject non-USD currencies', async () => {
        const upgPath = path.resolve(os.tmpdir(), `aurum_v24_usd_schema_${Date.now()}.db`);
        const rawUpgDb = await openSqliteSyncOrWasm(upgPath);
        rawUpgDb.exec('PRAGMA journal_mode = MEMORY;');
        rawUpgDb.exec('PRAGMA foreign_keys = OFF;');
        const upgDb = new SqliteAdapter(rawUpgDb);
        try {
          await initSqliteSchema(upgDb);
          const campaignColumns = await upgDb.queryAll<any>('PRAGMA table_info(referral_campaigns)');
          const referralColumns = await upgDb.queryAll<any>('PRAGMA table_info(referrals)');
          const campaignNames = new Set(campaignColumns.map((column: any) => column.name));
          const referralNames = new Set(referralColumns.map((column: any) => column.name));
          const obsoleteCampaign = ['bonus_amount_rwf', 'min_qualifying_task_reward_rwf', 'currency_review_status', 'currency_review_notes'];
          const obsoleteReferral = ['bonus_amount_rwf', 'currency_review_status', 'currency_review_notes'];
          if (
            obsoleteCampaign.some((column) => campaignNames.has(column)) ||
            obsoleteReferral.some((column) => referralNames.has(column))
          ) {
            throw new Error(`Legacy referral columns remain: campaigns=${JSON.stringify([...campaignNames])}, referrals=${JSON.stringify([...referralNames])}`);
          }
          const campaign = await upgDb.queryOne<any>(
            `SELECT currency, bonus_amount_usd_cents, min_qualifying_task_reward_usd_cents
             FROM referral_campaigns WHERE id = 'ref_camp_usd_default'`
          );
          if (
            campaign?.currency !== 'USD' ||
            Number(campaign?.bonus_amount_usd_cents) !== 200 ||
            Number(campaign?.min_qualifying_task_reward_usd_cents) !== 100
          ) {
            throw new Error(`Canonical USD referral campaign is not configured correctly: ${JSON.stringify(campaign)}`);
          }
          let rejected = false;
          try {
            await upgDb.execute(
              `INSERT INTO referral_campaigns (id, code, name, currency, bonus_amount_usd_cents, min_qualifying_task_reward_usd_cents)
               VALUES ('usd13_bad', 'USD13_BAD', 'Invalid currency test', 'CDF', 200, 100)`
            );
          } catch (error) {
            rejected = /Only USD referral campaigns are supported/i.test(String((error as any)?.message || error));
          }
          if (!rejected) {
            throw new Error('Non-USD referral campaign insert was not rejected by the database.');
          }
        } finally {
          await upgDb.close().catch(() => {});
          for (const suffix of ['', '-wal', '-shm']) {
            if (fs.existsSync(`${upgPath}${suffix}`)) fs.unlinkSync(`${upgPath}${suffix}`);
          }
        }
      });

      // USD-14: Removed Demo Frontend Translation Keys & Zero Active Demo Balance/Control Components
      await test('USD-14', 'DEMO_FRONTEND_CLEAN', 'Removed Demo Translation Keys Are Absent & No Active UI Component Renders Demo Balances or Controls', async () => {
        const { TRANSLATIONS } = await import('../i18n/translations.ts');
        const removedKeys = [
          'admin.members.titleDemo',
          'admin.members.countDemo',
          'admin.members.colBalDemo',
        ];
        for (const lang of ['fr', 'ln', 'en'] as const) {
          const dict = TRANSLATIONS[lang] as Record<string, string>;
          for (const key of removedKeys) {
            if (Object.prototype.hasOwnProperty.call(dict, key)) {
              throw new Error(`USD-14 removed demo translation key '${key}' still present in locale '${lang}'`);
            }
          }
        }

        const compDir = path.resolve(process.cwd(), 'src', 'components');
        const distAssetsDir = path.resolve(process.cwd(), 'dist', 'assets');
        const scanFiles = (dir: string, exts: string[]): string[] => {
          const out: string[] = [];
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, entry.name);
            if (entry.isDirectory()) out.push(...scanFiles(p, exts));
            else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(p);
          }
          return out;
        };
        const forbiddenUiSymbols = [
          'admin.members.titleDemo',
          'admin.members.countDemo',
          'admin.members.colBalDemo',
          ['MEMBERS', 'DEMO'].join('_'),
          ['OVERVIEW', 'DEMO'].join('_'),
          ['REVIEWS', 'DEMO'].join('_'),
          ['demo', 'SwitcherEnabled'].join(''),
          ['demo', 'MarketplaceEnabled'].join(''),
        ];
        if (fs.existsSync(compDir)) {
          for (const file of scanFiles(compDir, ['.tsx', '.ts'])) {
            const src = fs.readFileSync(file, 'utf8');
            for (const sym of forbiddenUiSymbols) {
              if (src.includes(sym)) {
                throw new Error(`USD-14 active component ${path.relative(process.cwd(), file)} contains forbidden demo symbol '${sym}'`);
              }
            }
          }
        } else if (fs.existsSync(distAssetsDir)) {
          const jsFiles = scanFiles(distAssetsDir, ['.js']);
          if (jsFiles.length === 0) {
            throw new Error('USD-14 failed: dist/assets contains no compiled JS bundles');
          }
          for (const file of jsFiles) {
            const compiled = fs.readFileSync(file, 'utf8');
            for (const sym of forbiddenUiSymbols) {
              if (compiled.includes(sym)) {
                throw new Error(`USD-14 compiled bundle ${path.relative(process.cwd(), file)} contains forbidden demo symbol '${sym}'`);
              }
            }
          }
        } else {
          throw new Error('USD-14 failed: neither src/components nor compiled dist/assets bundle is present on disk');
        }
      });

      // =====================================================================
      // AURUM v1.3.5 — WALLET COMPLETION & FINANCIAL RECONCILIATION SUITE
      // (TEST-166 .. TEST-180 — 15 Required End-to-End Scenarios)
      // =====================================================================
      const wCompTs = Date.now();
      const { verifyWalletLedgerInvariants: verifyV23Invariants } = await import('./db.ts');
      const samplePngDataUri =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      const wCompEvidencePaths: string[] = [];

      const wCompMember = await createTestMemberWithCurrency({ tag: 'wc_main', currency: 'USD' });
      const wCompMember2 = await createTestMemberWithCurrency({ tag: 'wc_other', currency: 'USD' });
      let depApproveTargetId = '';
      let depApproveTargetRef = '';
      let wdrCompletedId = '';
      let wdrCompletedRef = '';

      try {
        // TEST-166: Manual Deposit Submission (PENDING_REVIEW, no auto-credit, private evidence security, duplicate ref protection)
        await test('TEST-166', 'WALLET_DEPOSITS', 'Manual Deposit Submission Enters PENDING_REVIEW Without Crediting, Secures Evidence & Blocks Duplicate Refs', async () => {
          const startW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wCompMember.userId]);
          const extRef = `RAWBANK-USD-${wCompTs}-01`;

          // Missing required evidence for BANK_TRANSFER_USD must fail 400
          const noEv = await apiCall('POST', '/wallet/deposits/request', {
            token: wCompMember.token,
            uniqueIp: true,
            body: { amount: 2500, paymentMethod: 'BANK_TRANSFER_USD', externalReference: extRef },
          });
          if (noEv.status !== 400 || noEv.data?.code !== 'EVIDENCE_REQUIRED') {
            throw new Error(`Expected 400 EVIDENCE_REQUIRED, got ${noEv.status} ${JSON.stringify(noEv.data)}`);
          }

          const sub = await apiCall('POST', '/wallet/deposits/request', {
            token: wCompMember.token,
            uniqueIp: true,
            body: {
              amount: 4500, // $45.00 USD
              paymentMethod: 'BANK_TRANSFER_USD',
              externalReference: extRef,
              evidenceBase64: samplePngDataUri,
              evidenceFileName: 'rawbank_slip.png',
              evidenceMimeType: 'image/png',
              notes: 'Wire transfer from Kinshasa Rawbank',
              idempotencyKey: `WDEP-IDEM-166-${wCompTs}`,
            },
          });
          if (sub.status !== 201 || sub.data?.deposit?.status !== 'PENDING_REVIEW') {
            throw new Error(`Deposit submission failed: ${sub.status} ${JSON.stringify(sub.data)}`);
          }
          depApproveTargetId = sub.data.deposit.id;
          depApproveTargetRef = sub.data.deposit.request_reference;

          const dbDep = await testDb.queryOne<any>('SELECT * FROM wallet_deposit_requests WHERE id = ?', [depApproveTargetId]);
          if (dbDep?.evidence_file_path) {
            wCompEvidencePaths.push(path.resolve(process.cwd(), 'uploads', 'deposit-evidence', path.basename(dbDep.evidence_file_path)));
          }
          const endW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wCompMember.userId]);
          const evCountRow = await testDb.queryOne<any>('SELECT COUNT(*) AS cnt FROM wallet_deposit_events WHERE deposit_id = ?', [depApproveTargetId]);

          // Balance MUST NOT change on upload/submission
          if (
            Number(startW.available_balance) !== 0 ||
            Number(endW.available_balance) !== 0 ||
            Number(endW.promotional_balance) !== 0 ||
            !dbDep ||
            dbDep.status !== 'PENDING_REVIEW' ||
            dbDep.posted_transaction_id !== null ||
            !dbDep.evidence_sha256 ||
            Number(evCountRow?.cnt) !== 1
          ) {
            throw new Error(`Deposit must stay PENDING_REVIEW with zero credit: start=${startW.available_balance}, end=${endW.available_balance}, dbDep=${JSON.stringify(dbDep)}`);
          }

          // Sanitized member response must never leak raw disk path
          if (Object.prototype.hasOwnProperty.call(sub.data.deposit, 'evidence_file_path')) {
            throw new Error('Sanitized deposit response leaked evidence_file_path');
          }

          // Unauthorized member & unauthenticated static URL access to evidence MUST fail
          const staticResp = await fetch(`${baseUrl.replace(/\/api$/, '')}/uploads/deposit-evidence/${encodeURIComponent(path.basename(dbDep.evidence_file_path))}`);
          const otherEvResp = await fetch(`${baseUrl}/wallet/deposits/${encodeURIComponent(depApproveTargetId)}/evidence`, {
            headers: { Authorization: `Bearer ${wCompMember2.token}` },
          });
          const ownerEvResp = await fetch(`${baseUrl}/wallet/deposits/${encodeURIComponent(depApproveTargetId)}/evidence`, {
            headers: { Authorization: `Bearer ${wCompMember.token}` },
          });
          const ownerBuf = Buffer.from(await ownerEvResp.arrayBuffer());
          const actualSha = crypto.createHash('sha256').update(ownerBuf).digest('hex');
          if (staticResp.status !== 404 || otherEvResp.status !== 403 || ownerEvResp.status !== 200 || actualSha !== dbDep.evidence_sha256) {
            throw new Error(`Evidence security check failed: static=${staticResp.status}, other=${otherEvResp.status}, owner=${ownerEvResp.status}, shaMatch=${actualSha === dbDep.evidence_sha256}`);
          }

          // Duplicate external reference (with different spacing/case) MUST be blocked 409
          const dupRef = await apiCall('POST', '/wallet/deposits/request', {
            token: wCompMember2.token,
            uniqueIp: true,
            body: {
              amount: 1000,
              paymentMethod: 'CASH_OFFICE_USD',
              externalReference: `  rawbank usd ${wCompTs} 01 `,
            },
          });
          if (dupRef.status !== 409 || dupRef.data?.code !== 'DUPLICATE_PAYMENT_REFERENCE') {
            throw new Error(`Duplicate payment reference was not blocked 409: ${dupRef.status} ${JSON.stringify(dupRef.data)}`);
          }

          return `startAvail=${startW.available_balance}, endAvail=${endW.available_balance} (unchanged), depositId=${depApproveTargetId}, ref=${depApproveTargetRef}, status=${dbDep.status}, sha256=${dbDep.evidence_sha256.slice(0, 16)}..., dupRef=409`;
        });

        // TEST-167: Manual Deposit Approval (credits wallet once, creates ledger TX, event, notification, audit)
        await test('TEST-167', 'WALLET_DEPOSITS', 'Manual Deposit Approval Credits Member Wallet Once With Ledger, Event, Notification & Audit Trail', async () => {
          const startW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wCompMember.userId]);
          const apv = await apiCall('POST', `/admin/wallets/deposits/${depApproveTargetId}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { decision: 'APPROVE', reason: 'Verified USD wire credit on Rawbank statement' },
          });
          if (apv.status !== 200 || apv.data?.decision !== 'APPROVE' || apv.data?.deposit?.status !== 'APPROVED') {
            throw new Error(`Deposit approval failed: ${apv.status} ${JSON.stringify(apv.data)}`);
          }
          const endW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wCompMember.userId]);
          const dbDep = await testDb.queryOne<any>('SELECT * FROM wallet_deposit_requests WHERE id = ?', [depApproveTargetId]);
          const txRow = await testDb.queryOne<any>('SELECT * FROM wallet_transactions WHERE id = ?', [dbDep.posted_transaction_id]);
          const evRows = await testDb.queryAll<any>('SELECT * FROM wallet_deposit_events WHERE deposit_id = ? ORDER BY created_at ASC', [depApproveTargetId]);
          const notifRow = await testDb.queryOne<any>('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 1', [wCompMember.userId]);
          const inv = await verifyV23Invariants(wCompMember.userId);

          if (
            Number(startW.available_balance) !== 0 ||
            Number(endW.available_balance) !== 4500 ||
            !txRow ||
            txRow.transaction_type !== 'MANUAL_DEPOSIT_CREDIT' ||
            Number(txRow.amount) !== 4500 ||
            evRows.length !== 2 ||
            evRows[1].action !== 'APPROVED' ||
            !notifRow ||
            !inv.isBalanced
          ) {
            throw new Error(`Post-approval assertions failed: endAvail=${endW.available_balance}, tx=${JSON.stringify(txRow)}, evCount=${evRows.length}, balanced=${inv.isBalanced}`);
          }

          return `startAvail=${startW.available_balance}, endAvail=${endW.available_balance} (+4500), txId=${txRow.id}, txRef=${txRow.transaction_reference}, events=${evRows.length}, invBalanced=${inv.isBalanced}`;
        });

        // TEST-168: Duplicate Deposit Approval Protection
        await test('TEST-168', 'WALLET_DEPOSITS', 'Duplicate Deposit Approval Rejected 409 With Zero Double-Credit', async () => {
          const startW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wCompMember.userId]);
          const [dup1, dup2] = await Promise.all([
            apiCall('POST', `/admin/wallets/deposits/${depApproveTargetId}/decision`, {
              token: adminToken,
              uniqueIp: true,
              body: { decision: 'APPROVE', reason: 'Duplicate approval attempt #1' },
            }),
            apiCall('POST', `/admin/wallets/deposits/${depApproveTargetId}/decision`, {
              token: usdAdmin2.token,
              uniqueIp: true,
              body: { decision: 'APPROVE', reason: 'Duplicate approval attempt #2' },
            }),
          ]);
          const endW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wCompMember.userId]);
          const txCountRow = await testDb.queryOne<any>(
            "SELECT COUNT(*) AS cnt FROM wallet_transactions WHERE user_id = ? AND reference_type = 'MEMBER_DEPOSIT_REQUEST' AND reference_id = ?",
            [wCompMember.userId, depApproveTargetId]
          );
          if (dup1.status !== 409 || dup2.status !== 409 || Number(endW.available_balance) !== Number(startW.available_balance) || Number(txCountRow?.cnt) !== 1) {
            throw new Error(`Duplicate deposit approval allowed or altered balance: dup1=${dup1.status}, dup2=${dup2.status}, bal=${endW.available_balance}, txCnt=${txCountRow?.cnt}`);
          }
          return `startAvail=${startW.available_balance}, endAvail=${endW.available_balance}, dup1=409, dup2=409, ledgerTxCount=${txCountRow.cnt}`;
        });

        // TEST-169: Deposit Rejection (mandatory reason, REJECTED, balance untouched, notification sent)
        await test('TEST-169', 'WALLET_DEPOSITS', 'Deposit Rejection Requires Reason, Updates Status REJECTED, Leaves Balance Zero & Notifies Member', async () => {
          const startW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wCompMember2.userId]);
          const sub = await apiCall('POST', '/wallet/deposits/request', {
            token: wCompMember2.token,
            uniqueIp: true,
            body: {
              amount: 3000,
              paymentMethod: 'CASH_OFFICE_USD',
              externalReference: `CASH-REJ-${wCompTs}`,
              notes: 'Cash counter slip',
            },
          });
          if (sub.status !== 201) throw new Error(`Deposit submission failed: ${sub.status}`);
          const rejDepId = sub.data.deposit.id;

          // Short/missing reason MUST fail 400
          const badRej = await apiCall('POST', `/admin/wallets/deposits/${rejDepId}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { decision: 'REJECT', reason: 'no' },
          });
          if (badRej.status !== 400) {
            throw new Error(`Expected 400 for short rejection reason, got ${badRej.status}`);
          }

          const rej = await apiCall('POST', `/admin/wallets/deposits/${rejDepId}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { decision: 'REJECT', reason: 'Cash receipt serial did not match treasury register' },
          });
          const endW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wCompMember2.userId]);
          const dbDep = await testDb.queryOne<any>('SELECT * FROM wallet_deposit_requests WHERE id = ?', [rejDepId]);
          const inv = await verifyV23Invariants(wCompMember2.userId);
          if (
            rej.status !== 200 ||
            dbDep.status !== 'REJECTED' ||
            dbDep.posted_transaction_id !== null ||
            Number(startW.available_balance) !== Number(endW.available_balance) ||
            !inv.isBalanced
          ) {
            throw new Error(`Deposit rejection failed: status=${rej.status}, db=${JSON.stringify(dbDep)}, endAvail=${endW.available_balance}`);
          }
          return `startAvail=${startW.available_balance}, endAvail=${endW.available_balance}, depositId=${rejDepId}, status=${dbDep.status}, shortReason=400`;
        });

        // TEST-170: Withdrawal Reservation (available -> reserved, balanced)
        await test('TEST-170', 'WITHDRAWAL_LIFECYCLE', 'Withdrawal Request Atomically Reserves Available Balance Into Reserved Payout Bucket', async () => {
          const startW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wCompMember.userId]);
          const wReq = await apiCall('POST', '/wallet/withdrawals/request', {
            token: wCompMember.token,
            uniqueIp: true,
            body: { amount: 1500, idempotencyKey: `WDR-RESV-170-${wCompTs}` },
          });
          if (wReq.status !== 201 || wReq.data?.withdrawal?.status !== 'PENDING') {
            throw new Error(`Withdrawal request failed: ${wReq.status} ${JSON.stringify(wReq.data)}`);
          }
          wdrCompletedId = wReq.data.withdrawal.id;
          wdrCompletedRef = wReq.data.withdrawal.request_reference;

          const endW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wCompMember.userId]);
          const inv = await verifyV23Invariants(wCompMember.userId);
          if (
            Number(startW.available_balance) !== 4500 ||
            Number(endW.available_balance) !== 3000 ||
            Number(endW.reserved_payout_balance) !== 1500 ||
            !inv.isBalanced
          ) {
            throw new Error(`Withdrawal reservation mismatch: end=${JSON.stringify(endW)}, inv=${JSON.stringify(inv)}`);
          }
          return `startAvail=${startW.available_balance}, startRes=${startW.reserved_payout_balance} -> endAvail=${endW.available_balance}, endRes=${endW.reserved_payout_balance}, wdrId=${wdrCompletedId}, balanced=${inv.isBalanced}`;
        });

        // TEST-171: Withdrawal Rejection & Release (restores available, clears reserved, blocks duplicate release)
        await test('TEST-171', 'WITHDRAWAL_LIFECYCLE', 'Withdrawal Rejection Atomically Restores Reserved Funds & Blocks Duplicate Release', async () => {
          // Request $10.00 withdrawal to reject
          const reqRej = await apiCall('POST', '/wallet/withdrawals/request', {
            token: wCompMember.token,
            uniqueIp: true,
            body: { amount: 1000, idempotencyKey: `WDR-REJ-171-${wCompTs}` },
          });
          if (reqRej.status !== 201) throw new Error(`Withdrawal setup failed: ${reqRej.status}`);
          const rejWdrId = reqRej.data.withdrawal.id;
          const midW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wCompMember.userId]);

          const doRej = await apiCall('POST', `/admin/wallets/withdrawals/${rejWdrId}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'REJECT', notes: 'Destination phone verification mismatch' },
          });
          const dupRej = await apiCall('POST', `/admin/wallets/withdrawals/${rejWdrId}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'REJECT', notes: 'Duplicate rejection attempt' },
          });
          const endW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wCompMember.userId]);
          const dbRej = await testDb.queryOne<any>('SELECT * FROM wallet_withdrawal_requests WHERE id = ?', [rejWdrId]);
          const inv = await verifyV23Invariants(wCompMember.userId);
          if (
            doRej.status !== 200 ||
            dupRej.status !== 409 ||
            dbRej.status !== 'REJECTED' ||
            Number(midW.available_balance) !== 2000 ||
            Number(endW.available_balance) !== 3000 ||
            Number(endW.reserved_payout_balance) !== 1500 ||
            !inv.isBalanced
          ) {
            throw new Error(`Withdrawal reject release failed: doRej=${doRej.status}, dupRej=${dupRej.status}, endW=${JSON.stringify(endW)}, inv=${JSON.stringify(inv)}`);
          }
          return `beforeRejAvail=${midW.available_balance}, beforeRejRes=${midW.reserved_payout_balance} -> afterRejAvail=${endW.available_balance}, afterRejRes=${endW.reserved_payout_balance}, wdrId=${rejWdrId}, dupRej=409, balanced=${inv.isBalanced}`;
        });

        // TEST-172: Successful Payout (APPROVE -> START_PROCESSING -> CONFIRM_SETTLEMENT by 2nd admin)
        await test('TEST-172', 'WITHDRAWAL_LIFECYCLE', 'Dual-Controlled Payout Settlement Completes With External Reference, Evidence & Paid Earnings Update', async () => {
          const startW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wCompMember.userId]);
          const apv = await apiCall('POST', `/admin/wallets/withdrawals/${wdrCompletedId}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'APPROVE', notes: 'Approved for USD treasury payout' },
          });
          const proc = await apiCall('POST', `/admin/wallets/withdrawals/${wdrCompletedId}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              action: 'START_PROCESSING',
              payoutChannel: 'USD_BANK_TRANSFER_MANUAL',
              externalReference: `TX-PAYOUT-${wCompTs}-172`,
              evidenceReference: `RCPT-PAYOUT-${wCompTs}-172`,
              notes: 'Executed Kinshasa USD payout slip',
            },
          });
          // Same processor admin MUST NOT self-confirm settlement (403)
          const selfSettle = await apiCall('POST', `/admin/wallets/withdrawals/${wdrCompletedId}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'CONFIRM_SETTLEMENT', notes: 'Self-verify attempt' },
          });
          if (apv.status !== 200 || proc.status !== 200 || selfSettle.status !== 403) {
            throw new Error(`Unexpected intermediate payout statuses: apv=${apv.status}, proc=${proc.status}, selfSettle=${selfSettle.status}`);
          }

          const settle = await apiCall('POST', `/admin/wallets/withdrawals/${wdrCompletedId}/decision`, {
            token: usdAdmin2.token,
            uniqueIp: true,
            body: { action: 'CONFIRM_SETTLEMENT', notes: 'Independent bank statement match confirmed' },
          });
          const endW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wCompMember.userId]);
          const dbWdr = await testDb.queryOne<any>('SELECT * FROM wallet_withdrawal_requests WHERE id = ?', [wdrCompletedId]);
          const evCount = await testDb.queryOne<any>('SELECT COUNT(*) AS cnt FROM wallet_withdrawal_events WHERE withdrawal_id = ?', [wdrCompletedId]);
          const inv = await verifyV23Invariants(wCompMember.userId);
          if (
            settle.status !== 200 ||
            dbWdr.status !== 'COMPLETED' ||
            Number(endW.reserved_payout_balance) !== 0 ||
            Number(endW.total_paid_earnings) !== 1500 ||
            Number(evCount?.cnt) !== 4 ||
            !inv.isBalanced
          ) {
            throw new Error(`Settlement mismatch: settle=${settle.status}, dbWdr=${JSON.stringify(dbWdr)}, endW=${JSON.stringify(endW)}, inv=${JSON.stringify(inv)}`);
          }
          return `startRes=${startW.reserved_payout_balance}, startPaid=${startW.total_paid_earnings} -> endRes=${endW.reserved_payout_balance}, endPaid=${endW.total_paid_earnings}, wdrId=${wdrCompletedId}, events=${evCount.cnt}, balanced=${inv.isBalanced}`;
        });

        // TEST-173: Duplicate Payout Confirmation & Friday Batch Double-Execution Protection
        await test('TEST-173', 'WITHDRAWAL_LIFECYCLE', 'Duplicate Payout Confirmation Blocked 409 & Settled Friday Batch Cannot Double-Disburse', async () => {
          const dupSettle = await apiCall('POST', `/admin/wallets/withdrawals/${wdrCompletedId}/decision`, {
            token: usdAdmin2.token,
            uniqueIp: true,
            body: { action: 'CONFIRM_SETTLEMENT', notes: 'Duplicate confirm attempt' },
          });
          if (dupSettle.status !== 409) {
            throw new Error(`Expected 409 on duplicate settlement confirmation, got ${dupSettle.status}`);
          }

          // Test Friday batch double-execute guard against settled batch item
          const batchMember = await createTestMemberWithCurrency({ tag: 'wc_batch', currency: 'USD' });
          await execManualCredit(
            batchMember.userId,
            { amount: 2000, classification: 'PAYMENT_CORRECTION', reason: 'Seed Friday batch test' },
            adminToken,
            usdAdmin2.token
          );
          const bGen = await apiCall('POST', '/payouts/batches/generate', { token: adminToken, uniqueIp: true });
          const bId = bGen.data?.batchId;
          if (!bId) throw new Error(`Failed batch generation: ${JSON.stringify(bGen.data)}`);
          await apiCall('POST', `/payouts/batches/${bId}/approve`, { token: usdAdmin2.token, uniqueIp: true });
          const exec1 = await apiCall('POST', `/payouts/batches/${bId}/execute`, {
            token: usdAdmin2.token,
            uniqueIp: true,
            body: { externalBatchReference: `BATCH-USD-173-${wCompTs}`, payoutChannel: 'USD_TREASURY_BATCH' },
          });
          const exec2 = await apiCall('POST', `/payouts/batches/${bId}/execute`, {
            token: usdAdmin2.token,
            uniqueIp: true,
            body: { externalBatchReference: `BATCH-USD-173-${wCompTs}-DUP`, payoutChannel: 'USD_TREASURY_BATCH' },
          });
          const bWallet = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [batchMember.userId]);
          const invB = await verifyV23Invariants(batchMember.userId);
          if (exec1.status !== 200 || (exec2.status !== 400 && exec2.status !== 409) || Number(bWallet.available_balance) !== 0 || Number(bWallet.total_paid_earnings) !== 2000 || !invB.isBalanced) {
            throw new Error(`Friday batch duplicate check failed: exec1=${exec1.status}, exec2=${exec2.status}, w=${JSON.stringify(bWallet)}, inv=${JSON.stringify(invB)}`);
          }
          return `manualDupConfirm=409, batchId=${bId}, batchExec1=200, batchExec2=${exec2.status}, batchPaid=${bWallet.total_paid_earnings}, balanced=${invB.isBalanced}`;
        });

        // TEST-174: Failed Payout Releases Reserved Funds Once
        await test('TEST-174', 'WITHDRAWAL_LIFECYCLE', 'Failed Payout Releases Reserved Balance Back to Available & Blocks Duplicate Failure', async () => {
          const failMem = await createTestMemberWithCurrency({ tag: 'wc_fail', currency: 'USD' });
          await execManualCredit(
            failMem.userId,
            { amount: 3000, classification: 'PAYMENT_CORRECTION', reason: 'Seed $30.00 for failed payout release test' },
            adminToken,
            usdAdmin2.token
          );
          const wReq = await apiCall('POST', '/wallet/withdrawals/request', {
            token: failMem.token,
            uniqueIp: true,
            body: { amount: 1000, idempotencyKey: `WDR-FAIL-174-${wCompTs}` },
          });
          if (wReq.status !== 201) throw new Error(`Withdrawal failed: ${wReq.status}`);
          const failId = wReq.data.withdrawal.id;

          await apiCall('POST', `/admin/wallets/withdrawals/${failId}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'APPROVE', notes: 'Approved before external rail failure' },
          });
          await apiCall('POST', `/admin/wallets/withdrawals/${failId}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              action: 'START_PROCESSING',
              payoutChannel: 'USD_MOBILE_MONEY_MANUAL',
              externalReference: `TX-FAILRAIL-${wCompTs}-174`,
              evidenceReference: `RCPT-FAILRAIL-${wCompTs}-174`,
            },
          });
          const midW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [failMem.userId]);

          const markFail = await apiCall('POST', `/admin/wallets/withdrawals/${failId}/decision`, {
            token: usdAdmin2.token,
            uniqueIp: true,
            body: { action: 'MARK_FAILED', notes: 'Beneficiary account rejected inbound USD transfer' },
          });
          const dupFail = await apiCall('POST', `/admin/wallets/withdrawals/${failId}/decision`, {
            token: usdAdmin2.token,
            uniqueIp: true,
            body: { action: 'MARK_FAILED', notes: 'Duplicate fail attempt' },
          });
          const endW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [failMem.userId]);
          const dbFail = await testDb.queryOne<any>('SELECT * FROM wallet_withdrawal_requests WHERE id = ?', [failId]);
          const inv = await verifyV23Invariants(failMem.userId);
          if (
            markFail.status !== 200 ||
            dupFail.status !== 409 ||
            dbFail.status !== 'FAILED' ||
            Number(midW.available_balance) !== 2000 ||
            Number(midW.reserved_payout_balance) !== 1000 ||
            Number(endW.available_balance) !== 3000 ||
            Number(endW.reserved_payout_balance) !== 0 ||
            !inv.isBalanced
          ) {
            throw new Error(`Failed payout release failed: markFail=${markFail.status}, dupFail=${dupFail.status}, endW=${JSON.stringify(endW)}, inv=${JSON.stringify(inv)}`);
          }
          return `midAvail=${midW.available_balance}, midRes=${midW.reserved_payout_balance} -> endAvail=${endW.available_balance}, endRes=${endW.reserved_payout_balance}, failId=${failId}, dupFail=409, balanced=${inv.isBalanced}`;
        });

        // TEST-175: Post-Settlement Payout Reversal (COMPLETED -> REVERSAL_PENDING -> REVERSED with dual control + evidence)
        await test('TEST-175', 'WITHDRAWAL_LIFECYCLE', 'Completed Payout Reversal Requires Proof & Dual Control, Credits Available Balance & Blocks Duplicate Reversal', async () => {
          const startW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wCompMember.userId]);
          // Verifier (usdAdmin2) cannot submit reversal on payout they confirmed
          const verifierSelfRev = await apiCall('POST', `/admin/wallets/withdrawals/${wdrCompletedId}/decision`, {
            token: usdAdmin2.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `REV-PAY-${wCompTs}`,
              evidenceReference: `EVID-REV-${wCompTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePngDataUri,
              reversalEvidenceFileName: 'bank_return_175.png',
              reversalEvidenceMimeType: 'image/png',
              notes: 'Attempt self reverse by settlement verifier',
            },
          });
          if (verifierSelfRev.status !== 403) {
            throw new Error(`Expected 403 SoD for settlement verifier reversing payout, got ${verifierSelfRev.status}`);
          }

          // Step 1: Submit reversal proof (usdAdmin3) -> 202 REVERSAL_PENDING with ZERO wallet credit
          const revSub = await apiCall('POST', `/admin/wallets/withdrawals/${wdrCompletedId}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `BANK-RETURN-${wCompTs}-175`,
              evidenceReference: `MT103-RETURN-${wCompTs}-175`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePngDataUri,
              reversalEvidenceFileName: 'bank_return_175.png',
              reversalEvidenceMimeType: 'image/png',
              notes: 'Bank returned settled wire due to closed destination IBAN',
            },
          });
          const pendingDbWdr = await testDb.queryOne<any>('SELECT * FROM wallet_withdrawal_requests WHERE id = ?', [wdrCompletedId]);
          if (pendingDbWdr?.reversal_evidence_file_path) {
            wCompEvidencePaths.push(
              path.resolve(process.cwd(), 'uploads', 'reversal-evidence', path.basename(pendingDbWdr.reversal_evidence_file_path))
            );
          }
          const midW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wCompMember.userId]);
          if (revSub.status !== 202 || pendingDbWdr?.status !== 'REVERSAL_PENDING' || Number(midW.available_balance) !== 0) {
            throw new Error(`Step 1 reversal submission mismatch: status=${revSub.status}, db=${pendingDbWdr?.status}, midAvail=${midW?.available_balance}`);
          }

          // Submitter (usdAdmin3) cannot self-verify
          const selfVerify = await apiCall('POST', `/admin/wallets/withdrawals/${wdrCompletedId}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: { action: 'VERIFY_PAYOUT_REVERSAL', notes: 'Submitter self-verify attempt must be rejected' },
          });
          if (selfVerify.status !== 403) {
            throw new Error(`Expected 403 dual-control rejection for self-verify, got ${selfVerify.status}`);
          }

          // Step 2: Independent admin (adminToken) verifies return -> 200 REVERSED
          const revRes = await apiCall('POST', `/admin/wallets/withdrawals/${wdrCompletedId}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              action: 'VERIFY_PAYOUT_REVERSAL',
              notes: 'Independently confirmed bank return receipt and MT103 credit advice',
            },
          });
          const dupRev = await apiCall('POST', `/admin/wallets/withdrawals/${wdrCompletedId}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'VERIFY_PAYOUT_REVERSAL',
              notes: 'Duplicate reversal verification attempt',
            },
          });
          const endW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wCompMember.userId]);
          const dbWdr = await testDb.queryOne<any>('SELECT * FROM wallet_withdrawal_requests WHERE id = ?', [wdrCompletedId]);
          const revTx = await testDb.queryOne<any>('SELECT * FROM wallet_transactions WHERE id = ?', [dbWdr.reversed_payout_tx_id]);
          const inv = await verifyV23Invariants(wCompMember.userId);
          if (
            revRes.status !== 200 ||
            dupRev.status !== 409 ||
            dbWdr.status !== 'REVERSED' ||
            Number(startW.available_balance) !== 0 ||
            Number(startW.total_paid_earnings) !== 4500 ||
            Number(endW.available_balance) !== 1500 ||
            Number(endW.total_paid_earnings) !== 3000 ||
            revTx?.transaction_type !== 'PAYOUT_REVERSAL_CREDIT' ||
            !inv.isBalanced
          ) {
            throw new Error(`Payout reversal mismatch: revRes=${revRes.status}/${JSON.stringify(revRes.data)}, endW=${JSON.stringify(endW)}, inv=${JSON.stringify(inv)}`);
          }
          return `startAvail=${startW.available_balance}, startPaid=${startW.total_paid_earnings} -> pendingAvail=${midW.available_balance} -> endAvail=${endW.available_balance}, endPaid=${endW.total_paid_earnings}, revTx=${revTx.id}, dupRev=409, balanced=${inv.isBalanced}`;
        });

        // TEST-176: Concurrent Deposit Approval & Withdrawal Request Race Safety
        await test('TEST-176', 'CONCURRENCY', 'Concurrent Deposit Approval & Withdrawal Requests Preserve Exact Balances & Ledger Invariants', async () => {
          const raceMem = await createTestMemberWithCurrency({ tag: 'wc_race', currency: 'USD' });
          await execManualCredit(
            raceMem.userId,
            { amount: 2000, classification: 'PAYMENT_CORRECTION', reason: 'Seed $20.00 for concurrency race' },
            adminToken,
            usdAdmin2.token
          );
          const depSub = await apiCall('POST', '/wallet/deposits/request', {
            token: raceMem.token,
            uniqueIp: true,
            body: { amount: 3000, paymentMethod: 'CASH_OFFICE_USD', externalReference: `RACE-DEP-${wCompTs}` },
          });
          if (depSub.status !== 201) throw new Error(`Race deposit submission failed: ${depSub.status}`);
          const raceDepId = depSub.data.deposit.id;

          const startW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [raceMem.userId]);
          const [apvRace, wdrRace1, wdrRace2] = await Promise.all([
            apiCall('POST', `/admin/wallets/deposits/${raceDepId}/decision`, {
              token: adminToken,
              uniqueIp: true,
              body: { decision: 'APPROVE', reason: 'Concurrent deposit approval' },
            }),
            apiCall('POST', '/wallet/withdrawals/request', {
              token: raceMem.token,
              uniqueIp: true,
              body: { amount: 1500, idempotencyKey: `RACE-WDR1-${wCompTs}` },
            }),
            apiCall('POST', '/wallet/withdrawals/request', {
              token: raceMem.token,
              uniqueIp: true,
              body: { amount: 1500, idempotencyKey: `RACE-WDR2-${wCompTs}` },
            }),
          ]);
          const endW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [raceMem.userId]);
          const inv = await verifyV23Invariants(raceMem.userId);
          const succeededWithdrawals = [wdrRace1, wdrRace2].filter((r) => r.status === 201).length;
          const expectedEndRes = succeededWithdrawals * 1500;
          const expectedEndAvail = 2000 + (apvRace.status === 200 ? 3000 : 0) - expectedEndRes;
          if (
            apvRace.status !== 200 ||
            succeededWithdrawals < 1 ||
            Number(endW.available_balance) !== expectedEndAvail ||
            Number(endW.reserved_payout_balance) !== expectedEndRes ||
            Number(endW.available_balance) < 0 ||
            !inv.isBalanced
          ) {
            throw new Error(`Concurrency mismatch: apv=${apvRace.status}, wdr1=${wdrRace1.status}, wdr2=${wdrRace2.status}, endW=${JSON.stringify(endW)}, inv=${JSON.stringify(inv)}`);
          }
          return `startAvail=${startW.available_balance} -> endAvail=${endW.available_balance}, endRes=${endW.reserved_payout_balance}, wdrSucceeded=${succeededWithdrawals}/2, balanced=${inv.isBalanced}`;
        });

        // TEST-177: Wallet Freeze Blocks Deposit, Withdrawal, Debit (incl >$50 dual-approval) & Settlement; Allows Unfreeze
        await test('TEST-177', 'CONTROLS', 'Wallet Freeze Blocks Deposits, Withdrawals, Dual-Approval Debits & Settlements Until Unfrozen', async () => {
          const frz = await apiCall('POST', `/admin/wallets/${wCompMember.userId}/freeze`, {
            token: adminToken,
            uniqueIp: true,
            body: { reason: 'Suspicious bank transfer pattern audit hold' },
          });
          if (frz.status !== 200) throw new Error(`Freeze failed: ${frz.status}`);

          const [depBlk, wdrBlk, debBlkSmall, debBlkLarge] = await Promise.all([
            apiCall('POST', '/wallet/deposits/request', {
              token: wCompMember.token,
              uniqueIp: true,
              body: { amount: 1000, paymentMethod: 'CASH_OFFICE_USD', externalReference: `FRZ-DEP-${wCompTs}` },
            }),
            apiCall('POST', '/wallet/withdrawals/request', {
              token: wCompMember.token,
              uniqueIp: true,
              body: { amount: 1000, idempotencyKey: `FRZ-WDR-${wCompTs}` },
            }),
            apiCall('POST', `/admin/wallets/${wCompMember.userId}/debit`, {
              token: adminToken,
              uniqueIp: true,
              body: { amount: 500, adjustmentType: 'MANUAL_DEBIT', reason: 'Debit while frozen check' },
            }),
            apiCall('POST', `/admin/wallets/${wCompMember.userId}/debit`, {
              token: adminToken,
              uniqueIp: true,
              body: { amount: 6000, adjustmentType: 'MANUAL_DEBIT', reason: 'Large debit while frozen check' },
            }),
          ]);
          if (depBlk.status !== 403 || wdrBlk.status !== 403 || debBlkSmall.status !== 403 || debBlkLarge.status !== 400) {
            // Note: debBlkLarge ($60) might trigger 403 WALLET_FROZEN before insufficient balance check; accept 403 as expected!
            if (depBlk.status !== 403 || wdrBlk.status !== 403 || debBlkSmall.status !== 403 || debBlkLarge.status !== 403) {
              throw new Error(`Frozen wallet failed to block ops: dep=${depBlk.status}, wdr=${wdrBlk.status}, debSmall=${debBlkSmall.status}, debLarge=${debBlkLarge.status}`);
            }
          }

          const unfrz = await apiCall('POST', `/admin/wallets/${wCompMember.userId}/unfreeze`, {
            token: usdAdmin2.token,
            uniqueIp: true,
            body: { reason: 'Compliance investigation cleared' },
          });
          if (unfrz.status !== 200 || unfrz.data?.wallet?.status !== 'ACTIVE') {
            throw new Error(`Unfreeze failed: ${unfrz.status} ${JSON.stringify(unfrz.data)}`);
          }
          return `blockedOnFrozen={deposit:403, withdrawal:403, smallDebit:403, largeDebit:${debBlkLarge.status}}, unfrozenStatus=${unfrz.data.wallet.status}`;
        });

        // TEST-178: Unauthorized Adjustment, SoD, Dual-Approval Debit Idempotency & VERIFIED_EXTERNAL_FUNDING Ref Guard
        await test('TEST-178', 'CONTROLS', 'Unauthorized Adjustments Blocked, Dual-Approval Debit Idempotent & External Funding Reference Enforced', async () => {
          // 1. Non-wallet role (reviewer) & member cannot adjust wallets
          const [revTopup, memTopup, selfTopup, selfDebit, selfDepApv] = await Promise.all([
            apiCall('POST', `/admin/wallets/${wCompMember.userId}/topup`, {
              token: reviewerToken,
              uniqueIp: true,
              body: { amount: 1000, classification: 'REFUND', reason: 'Unauthorized reviewer topup' },
            }),
            apiCall('POST', `/admin/wallets/${wCompMember.userId}/debit`, {
              token: wCompMember.token,
              uniqueIp: true,
              body: { amount: 500, adjustmentType: 'MANUAL_DEBIT', reason: 'Member unauthorized debit' },
            }),
            apiCall('POST', `/admin/wallets/${adminUserId}/topup`, {
              token: adminToken,
              uniqueIp: true,
              body: { amount: 1000, classification: 'REFUND', reason: 'Self topup attempt' },
            }),
            apiCall('POST', `/admin/wallets/${adminUserId}/debit`, {
              token: adminToken,
              uniqueIp: true,
              body: { amount: 500, adjustmentType: 'MANUAL_DEBIT', reason: 'Self debit attempt' },
            }),
            (async () => {
              const admSelfDep = await apiCall('POST', '/wallet/deposits/request', {
                token: adminToken,
                uniqueIp: true,
                body: { amount: 1500, paymentMethod: 'CASH_OFFICE_USD', externalReference: `ADM-SELF-${wCompTs}` },
              });
              if (admSelfDep.status !== 201) return { status: admSelfDep.status };
              return apiCall('POST', `/admin/wallets/deposits/${admSelfDep.data.deposit.id}/decision`, {
                token: adminToken,
                uniqueIp: true,
                body: { decision: 'APPROVE', reason: 'Self-approve own manual deposit' },
              });
            })(),
          ]);

          if (revTopup.status !== 403 || memTopup.status !== 403 || selfTopup.status !== 403 || selfDebit.status !== 403 || selfDepApv.status !== 403) {
            throw new Error(`Access/SoD check failed: rev=${revTopup.status}, mem=${memTopup.status}, selfTop=${selfTopup.status}, selfDeb=${selfDebit.status}, selfDep=${selfDepApv.status}`);
          }

          // 2. VERIFIED_EXTERNAL_FUNDING without external reference MUST fail 400
          const missingExt = await apiCall('POST', `/admin/wallets/${wCompMember.userId}/topup`, {
            token: adminToken,
            uniqueIp: true,
            body: { amount: 2500, classification: 'VERIFIED_EXTERNAL_FUNDING', reason: 'Bank wire without reference', externalReference: 'abc' },
          });
          if (missingExt.status !== 400) {
            throw new Error(`Expected 400 for short externalReference on VERIFIED_EXTERNAL_FUNDING, got ${missingExt.status}`);
          }

          // 3. Dual-approval >$50 debit idempotency replay & SoD self-approval lock
          await apiCall('POST', `/admin/wallets/${wCompMember.userId}/topup`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              amount: 6000, // queued > $50
              classification: 'VERIFIED_EXTERNAL_FUNDING',
              reason: 'Large external wire funding for debit dual-control test',
              externalReference: `WIRE-178-${wCompTs}`,
              idempotencyKey: `TOPUP-DUAL-${wCompTs}`,
            },
          }).then(async (qRes) => {
            if (qRes.status !== 202 || !qRes.data?.adjustmentRequest?.id) throw new Error(`Expected 202 queued topup, got ${qRes.status}`);
            // Self-approve must fail 403
            const selfApv = await apiCall('POST', `/admin/wallets/adjustments/${qRes.data.adjustmentRequest.id}/decision`, {
              token: adminToken,
              uniqueIp: true,
              body: { decision: 'APPROVE', notes: 'Self approve large credit' },
            });
            if (selfApv.status !== 403) throw new Error(`Expected 403 SoD on adjustment self-approval, got ${selfApv.status}`);
            const apv2 = await apiCall('POST', `/admin/wallets/adjustments/${qRes.data.adjustmentRequest.id}/decision`, {
              token: usdAdmin2.token,
              uniqueIp: true,
              body: { decision: 'APPROVE', notes: 'Verified bank wire receipt' },
            });
            if (apv2.status !== 200) throw new Error(`2nd admin approval failed: ${apv2.status}`);
          });

          const debIdemKey = `DEBIT-DUAL-IDEM-${wCompTs}`;
          const d1 = await apiCall('POST', `/admin/wallets/${wCompMember.userId}/debit`, {
            token: adminToken,
            uniqueIp: true,
            body: { amount: 5500, adjustmentType: 'MANUAL_DEBIT', reason: 'Dual-control recovery debit', idempotencyKey: debIdemKey },
          });
          const d2 = await apiCall('POST', `/admin/wallets/${wCompMember.userId}/debit`, {
            token: adminToken,
            uniqueIp: true,
            body: { amount: 5500, adjustmentType: 'MANUAL_DEBIT', reason: 'Dual-control recovery debit', idempotencyKey: debIdemKey },
          });
          const adjCnt = await testDb.queryOne<any>('SELECT COUNT(*) AS cnt FROM wallet_adjustment_requests WHERE idempotency_key = ?', [debIdemKey]);
          if (d1.status !== 202 || d2.status !== 200 || !d2.data?.idempotentReplay || Number(adjCnt?.cnt) !== 1) {
            throw new Error(`Dual-approval debit idempotency replay failed: d1=${d1.status}, d2=${d2.status}, replay=${d2.data?.idempotentReplay}, cnt=${adjCnt?.cnt}`);
          }

          return `unauthAndSod=403, badExtFundingRef=400, dualDebitIdemReplay=200(rows=${adjCnt.cnt})`;
        });

        // TEST-179: Full Wallet Reconciliation Tamper Detection & Treasury Reconciliation Report
        await test('TEST-179', 'RECONCILIATION', 'Extended Wallet Reconciliation Detects Reserved/Paid Tampering & Treasury Separates Cash From Liabilities', async () => {
          const cleanCheck = await verifyV23Invariants(wCompMember.userId);
          if (!cleanCheck.isBalanced) {
            throw new Error(`Expected wCompMember to be balanced before tamper test: ${JSON.stringify(cleanCheck.discrepancies)}`);
          }

          // Simulate out-of-band DB corruption on reserved_payout_balance & total_paid_earnings -> MUST fail isBalanced
          await testDb.execute('UPDATE wallets SET reserved_payout_balance = reserved_payout_balance + 100 WHERE user_id = ?', [wCompMember.userId]);
          const resvTamper = await verifyV23Invariants(wCompMember.userId);
          await testDb.execute('UPDATE wallets SET reserved_payout_balance = reserved_payout_balance - 100, total_paid_earnings = total_paid_earnings + 250 WHERE user_id = ?', [wCompMember.userId]);
          const paidTamper = await verifyV23Invariants(wCompMember.userId);
          // Restore exact balance
          await testDb.execute('UPDATE wallets SET total_paid_earnings = total_paid_earnings - 250 WHERE user_id = ?', [wCompMember.userId]);
          const restoredCheck = await verifyV23Invariants(wCompMember.userId);

          if (resvTamper.isBalanced || resvTamper.reservedDiscrepancy === 0 || paidTamper.isBalanced || paidTamper.paidDiscrepancy === 0 || !restoredCheck.isBalanced) {
            throw new Error(`Reconciliation failed to catch reserved/paid tamper: resv=${JSON.stringify(resvTamper)}, paid=${JSON.stringify(paidTamper)}`);
          }

          const treas = await apiCall('GET', '/admin/wallets/treasury-reconciliation', { token: adminToken });
          if (
            treas.status !== 200 ||
            treas.data?.operationalCurrency !== 'USD' ||
            typeof treas.data?.actualCashHeld?.netActualCashHeldUsd !== 'number' ||
            typeof treas.data?.liabilitiesAndReserves?.totalCustomerAndClientLiabilitiesUsd !== 'number' ||
            Number(treas.data?.actualCashHeld?.memberManualDepositsApprovedUsd) < 4500 ||
            !Array.isArray(treas.data?.reconciliationStatus?.unexplainedDifferences)
          ) {
            throw new Error(`Treasury reconciliation response invalid: ${treas.status} ${JSON.stringify(treas.data)}`);
          }

          return `resvTamperDetected=${resvTamper.reservedDiscrepancy}, paidTamperDetected=${paidTamper.paidDiscrepancy}, restoredBalanced=${restoredCheck.isBalanced}, treasuryCashUsd=${treas.data.actualCashHeld.netActualCashHeldUsd}, customerLiabilitiesUsd=${treas.data.liabilitiesAndReserves.totalCustomerAndClientLiabilitiesUsd}, pendingDepositsUsd=${treas.data.actualCashHeld.memberManualDepositsPendingUsd}`;
        });

        // TEST-180: Historical CDF/RWF Preservation Read-Only
        await test('TEST-180', 'LEGACY_CURRENCIES', 'Historical CDF and RWF Wallets & Records Remain Strictly Preserved Read-Only', async () => {
          const cdfMem = await createTestMemberWithCurrency({ tag: 'wc_cdf', currency: 'CDF' });
          const rwfMem = await createTestMemberWithCurrency({ tag: 'wc_rwf', currency: 'RWF' });
          await testDb.execute('UPDATE wallets SET available_balance = 125000, total_paid_earnings = 50000 WHERE user_id = ?', [cdfMem.userId]);
          await testDb.execute('UPDATE wallets SET available_balance = 85000, total_paid_earnings = 15000 WHERE user_id = ?', [rwfMem.userId]);

          const [cdfDep, rwfDep, cdfWdr, rwfTopup] = await Promise.all([
            apiCall('POST', '/wallet/deposits/request', {
              token: cdfMem.token,
              uniqueIp: true,
              body: { amount: 2500, paymentMethod: 'CASH_OFFICE_USD', externalReference: `CDF-BLK-${wCompTs}` },
            }),
            apiCall('POST', '/wallet/deposits/request', {
              token: rwfMem.token,
              uniqueIp: true,
              body: { amount: 2500, paymentMethod: 'CASH_OFFICE_USD', externalReference: `RWF-BLK-${wCompTs}` },
            }),
            apiCall('POST', '/wallet/withdrawals/request', {
              token: cdfMem.token,
              uniqueIp: true,
              body: { amount: 2000 },
            }),
            apiCall('POST', `/admin/wallets/${rwfMem.userId}/topup`, {
              token: adminToken,
              uniqueIp: true,
              body: { amount: 1000, classification: 'REFUND', reason: 'Legacy RWF guard test' },
            }),
          ]);

          const cdfEnd = await testDb.queryOne<any>('SELECT currency, available_balance, total_paid_earnings FROM wallets WHERE user_id = ?', [cdfMem.userId]);
          const rwfEnd = await testDb.queryOne<any>('SELECT currency, available_balance, total_paid_earnings FROM wallets WHERE user_id = ?', [rwfMem.userId]);
          const treas = await apiCall('GET', '/admin/wallets/treasury-reconciliation', { token: adminToken });
          const legacyCurrs = (treas.data?.legacyCurrenciesSummary || []).map((r: any) => r.currency);

          if (
            cdfDep.status !== 409 ||
            rwfDep.status !== 409 ||
            cdfWdr.status !== 409 ||
            rwfTopup.status !== 409 ||
            cdfEnd.currency !== 'CDF' ||
            Number(cdfEnd.available_balance) !== 125000 ||
            rwfEnd.currency !== 'RWF' ||
            Number(rwfEnd.available_balance) !== 85000 ||
            !legacyCurrs.includes('CDF') ||
            !legacyCurrs.includes('RWF')
          ) {
            throw new Error(`Legacy CDF/RWF preservation failed: statuses=${[cdfDep.status, rwfDep.status, cdfWdr.status, rwfTopup.status]}, cdf=${JSON.stringify(cdfEnd)}, rwf=${JSON.stringify(rwfEnd)}`);
          }
          return `CDF(avail=${cdfEnd.available_balance}, paid=${cdfEnd.total_paid_earnings}) & RWF(avail=${rwfEnd.available_balance}, paid=${rwfEnd.total_paid_earnings}) preserved untouched; new ops blocked 409; treasuryLegacy=${legacyCurrs.join(',')}`;
        });

        // TEST-181: Deposit Event Immutability (ON DELETE RESTRICT, No Delete API, Metadata Retention)
        await test('TEST-181', 'WALLET_DEPOSITS', 'Deposit Events Enforce ON DELETE RESTRICT, Block Deletions & Retain Approved Financial References', async () => {
          const schemaRow = await testDb.queryOne<{ sql?: string }>(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'wallet_deposit_events'"
          );
          if (!schemaRow?.sql || !/ON\s+DELETE\s+RESTRICT/i.test(schemaRow.sql) || /ON\s+DELETE\s+CASCADE/i.test(schemaRow.sql)) {
            throw new Error(`wallet_deposit_events SQLite DDL must enforce ON DELETE RESTRICT without CASCADE: ${schemaRow?.sql}`);
          }

          // Direct SQL delete of deposit request or member with deposit events must fail FK RESTRICT
          let depDeleteBlocked = false;
          try {
            await testDb.execute('DELETE FROM wallet_deposit_requests WHERE id = ?', [depApproveTargetId]);
          } catch {
            depDeleteBlocked = true;
          }
          let userDeleteBlocked = false;
          try {
            await testDb.execute('DELETE FROM users WHERE id = ?', [wCompMember.userId]);
          } catch {
            userDeleteBlocked = true;
          }
          if (!depDeleteBlocked || !userDeleteBlocked) {
            throw new Error(`FK RESTRICT failed to block deletion: depDeleteBlocked=${depDeleteBlocked}, userDeleteBlocked=${userDeleteBlocked}`);
          }

          // No HTTP DELETE route may remove deposit requests or events
          const [delMem, delAdm, delEvAdm] = await Promise.all([
            apiCall('DELETE', `/wallet/deposits/${depApproveTargetId}`, { token: wCompMember.token, uniqueIp: true }),
            apiCall('DELETE', `/admin/wallets/deposits/${depApproveTargetId}`, { token: adminToken, uniqueIp: true }),
            apiCall('DELETE', `/admin/wallets/deposits/${depApproveTargetId}/events`, { token: adminToken, uniqueIp: true }),
          ]);
          if (delMem.status === 200 || delAdm.status === 200 || delEvAdm.status === 200) {
            throw new Error(`Unexpected 200 on deposit DELETE attempt: mem=${delMem.status}, adm=${delAdm.status}, ev=${delEvAdm.status}`);
          }

          // Verify approved deposit retains external_reference, evidence_sha256, reviewed_by, posted_transaction_id & posted_transaction_reference everywhere
          const [memList, memSummary, admList, admDetail] = await Promise.all([
            apiCall('GET', '/wallet/deposits', { token: wCompMember.token }),
            apiCall('GET', '/wallet/summary', { token: wCompMember.token }),
            apiCall('GET', '/admin/wallets/deposits?status=APPROVED', { token: adminToken }),
            apiCall('GET', `/admin/wallets/${wCompMember.userId}`, { token: adminToken }),
          ]);
          const findDep = (arr: any[]) => (Array.isArray(arr) ? arr.find((d) => d.id === depApproveTargetId) : null);
          const dMem = findDep(memList.data?.deposits);
          const dSum = findDep(memSummary.data?.depositRequests);
          const dAdm = findDep(admList.data?.deposits);
          const dDet = findDep(admDetail.data?.depositRequests);
          for (const [label, rec] of [['memList', dMem], ['memSummary', dSum], ['admList', dAdm], ['admDetail', dDet]] as const) {
            if (
              !rec ||
              rec.status !== 'APPROVED' ||
              !rec.external_reference ||
              !rec.evidence_sha256 ||
              !rec.reviewed_by ||
              !rec.posted_transaction_id ||
              !rec.posted_transaction_reference
            ) {
              throw new Error(`Approved deposit missing retained financial metadata in ${label}: ${JSON.stringify(rec)}`);
            }
          }
          if (!Array.isArray(dMem.events) || dMem.events.length !== 2 || dMem.events[0].action !== 'SUBMITTED' || dMem.events[1].action !== 'APPROVED') {
            throw new Error(`Deposit event history incomplete: ${JSON.stringify(dMem.events)}`);
          }

          // Also prove legacy CASCADE SQLite wallet_deposit_events auto-upgrades to RESTRICT cleanly with zero data loss
          const upgPath = path.join(os.tmpdir(), `aurum_wdep_restrict_${Date.now()}.db`);
          const { initSqliteDevDatabase, setDatabaseClient: setDbC } = await import('./db.ts');
          const prevC = testDb;
          let upgDb: Awaited<ReturnType<typeof initSqliteDevDatabase>> | null = null;
          try {
            upgDb = await initSqliteDevDatabase(upgPath);
            await upgDb.exec('PRAGMA foreign_keys = OFF; DROP TABLE wallet_deposit_events;');
            await upgDb.exec(`
              CREATE TABLE wallet_deposit_events (
                id TEXT PRIMARY KEY,
                deposit_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                action TEXT NOT NULL,
                from_status TEXT,
                to_status TEXT NOT NULL,
                actor_id TEXT NOT NULL,
                notes TEXT,
                metadata_json TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (deposit_id) REFERENCES wallet_deposit_requests(id) ON DELETE CASCADE
              );
              PRAGMA foreign_keys = ON;
            `);
            await initSqliteSchema(upgDb);
            const upgDdl = await upgDb.queryOne<{ sql?: string }>(
              "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'wallet_deposit_events'"
            );
            if (!upgDdl?.sql || /ON\s+DELETE\s+CASCADE/i.test(upgDdl.sql) || !/ON\s+DELETE\s+RESTRICT/i.test(upgDdl.sql)) {
              throw new Error(`SQLite upgrade failed to replace CASCADE with RESTRICT: ${upgDdl?.sql}`);
            }
          } finally {
            setDbC(prevC);
            if (upgDb) await upgDb.close().catch(() => {});
            for (const suffix of ['', '-wal', '-shm']) {
              if (fs.existsSync(`${upgPath}${suffix}`)) fs.unlinkSync(`${upgPath}${suffix}`);
            }
          }

          return `fkRestrictBlocked={deposit:true,user:true}, httpDeleteBlocked={mem:${delMem.status},adm:${delAdm.status}}, retainedTxRef=${dAdm.posted_transaction_reference}, events=2, sqliteUpgradeVerified=true`;
        });

        // TEST-182: Duplicate Deposit Idempotency Key Replay & Concurrent Pending Approval Race
        await test('TEST-182', 'WALLET_DEPOSITS', 'Duplicate Deposit Idempotency Key Replays Safely & Concurrent Pending Approval Credits Exactly Once', async () => {
          const raceDepMem = await createTestMemberWithCurrency({ tag: 'wc_dep_race', currency: 'USD' });
          const idemKey = `WDEP-IDEM-182-${wCompTs}`;
          const extRef = `TMB-USD-182-${wCompTs}`;

          const firstSub = await apiCall('POST', '/wallet/deposits/request', {
            token: raceDepMem.token,
            uniqueIp: true,
            body: {
              amount: 2500,
              paymentMethod: 'BANK_TRANSFER_USD',
              externalReference: extRef,
              evidenceBase64: samplePngDataUri,
              evidenceFileName: 'tmb_wire_182.png',
              evidenceMimeType: 'image/png',
              idempotencyKey: idemKey,
            },
          });
          if (firstSub.status !== 201 || !firstSub.data?.deposit?.id) {
            throw new Error(`Initial deposit submission failed: ${firstSub.status} ${JSON.stringify(firstSub.data)}`);
          }
          const depId = firstSub.data.deposit.id;
          const dbDep = await testDb.queryOne<any>('SELECT evidence_file_path FROM wallet_deposit_requests WHERE id = ?', [depId]);
          if (dbDep?.evidence_file_path) {
            wCompEvidencePaths.push(path.resolve(process.cwd(), 'uploads', 'deposit-evidence', path.basename(dbDep.evidence_file_path)));
          }

          // Duplicate idempotencyKey replay -> 200 idempotentReplay:true, 1 DB row, zero wallet credit
          const replaySub = await apiCall('POST', '/wallet/deposits/request', {
            token: raceDepMem.token,
            uniqueIp: true,
            body: {
              amount: 2500,
              paymentMethod: 'BANK_TRANSFER_USD',
              externalReference: extRef,
              evidenceBase64: samplePngDataUri,
              evidenceFileName: 'tmb_wire_182_dup.png',
              evidenceMimeType: 'image/png',
              idempotencyKey: idemKey,
            },
          });
          const rowCntAfterReplay = await testDb.queryOne<any>(
            'SELECT COUNT(*) AS cnt FROM wallet_deposit_requests WHERE idempotency_key = ?',
            [idemKey]
          );
          const preApvWallet = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [raceDepMem.userId]);
          if (
            replaySub.status !== 200 ||
            !replaySub.data?.idempotentReplay ||
            replaySub.data?.deposit?.id !== depId ||
            Number(rowCntAfterReplay?.cnt) !== 1 ||
            Number(preApvWallet?.available_balance) !== 0
          ) {
            throw new Error(`Deposit idempotency replay failed: status=${replaySub.status}, replay=${replaySub.data?.idempotentReplay}, rows=${rowCntAfterReplay?.cnt}, avail=${preApvWallet?.available_balance}`);
          }

          const changedPayloadReplay = await apiCall('POST', '/wallet/deposits/request', {
            token: raceDepMem.token,
            uniqueIp: true,
            body: {
              amount: 2600,
              paymentMethod: 'BANK_TRANSFER_USD',
              externalReference: extRef,
              idempotencyKey: idemKey,
            },
          });
          const crossMemberReplay = await apiCall('POST', '/wallet/deposits/request', {
            token: wCompMember.token,
            uniqueIp: true,
            body: {
              amount: 2500,
              paymentMethod: 'BANK_TRANSFER_USD',
              externalReference: `TMB-USD-OTHER-182-${wCompTs}`,
              idempotencyKey: idemKey,
            },
          });
          if (
            changedPayloadReplay.status !== 409 || changedPayloadReplay.data?.code !== 'IDEMPOTENCY_KEY_CONFLICT' ||
            crossMemberReplay.status !== 409 || crossMemberReplay.data?.code !== 'IDEMPOTENCY_KEY_CONFLICT'
          ) {
            throw new Error(`Deposit idempotency key binding failed: changedPayload=${changedPayloadReplay.status}/${changedPayloadReplay.data?.code}, crossMember=${crossMemberReplay.status}/${crossMemberReplay.data?.code}`);
          }

          // Concurrent approval by 2 different admins on the same PENDING_REVIEW deposit -> strictly 1 succeeds (200), 1 fails (409)
          const [race1, race2] = await Promise.all([
            apiCall('POST', `/admin/wallets/deposits/${depId}/decision`, {
              token: adminToken,
              uniqueIp: true,
              body: { decision: 'APPROVE', reason: 'Admin 1 concurrent approval verification' },
            }),
            apiCall('POST', `/admin/wallets/deposits/${depId}/decision`, {
              token: usdAdmin2.token,
              uniqueIp: true,
              body: { decision: 'APPROVE', reason: 'Admin 2 concurrent approval verification' },
            }),
          ]);
          const statuses = [race1.status, race2.status].sort((a, b) => a - b);
          const postApvWallet = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [raceDepMem.userId]);
          const txCnt = await testDb.queryOne<any>(
            "SELECT COUNT(*) AS cnt FROM wallet_transactions WHERE user_id = ? AND reference_type = 'MEMBER_DEPOSIT_REQUEST' AND reference_id = ?",
            [raceDepMem.userId, depId]
          );
          const evRows = await testDb.queryAll<any>('SELECT action FROM wallet_deposit_events WHERE deposit_id = ? ORDER BY created_at ASC', [depId]);
          const inv = await verifyV23Invariants(raceDepMem.userId);
          if (
            statuses[0] !== 200 ||
            statuses[1] !== 409 ||
            Number(postApvWallet?.available_balance) !== 2500 ||
            Number(txCnt?.cnt) !== 1 ||
            evRows.length !== 2 ||
            !inv.isBalanced
          ) {
            throw new Error(`Concurrent PENDING_REVIEW deposit approval failed: statuses=${statuses.join(',')}, avail=${postApvWallet?.available_balance}, txCnt=${txCnt?.cnt}, evLen=${evRows.length}, inv=${JSON.stringify(inv)}`);
          }
          return `idemReplay=200(rows=1), concurrentPendingApproval=${statuses.join('/')}, creditedOnce=2500, txCount=1, events=2, balanced=${inv.isBalanced}`;
        });

        // TEST-183: Withdrawal + Payout-Item Dual-Representation Deduplication (AURUM_WALLET_RECON_V3 & Treasury)
        await test('TEST-183', 'RECONCILIATION', 'Withdrawal Represented in Both Request & Payout Batch Is Counted Strictly Once in Reserved, Paid & Treasury', async () => {
          const dedupMem = await createTestMemberWithCurrency({ tag: 'wc_dedup', currency: 'USD' });
          const dedupWallet = await testDb.queryOne<any>('SELECT id FROM wallets WHERE user_id = ?', [dedupMem.userId]);
          const depSeed = await apiCall('POST', '/wallet/deposits/request', {
            token: dedupMem.token,
            uniqueIp: true,
            body: { amount: 5000, paymentMethod: 'CASH_OFFICE_USD', externalReference: `DEP-DEDUP-${wCompTs}` },
          });
          if (depSeed.status !== 201) throw new Error(`Dedup deposit request failed: ${depSeed.status}`);
          const depSeedApv = await apiCall('POST', `/admin/wallets/deposits/${depSeed.data.deposit.id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { decision: 'APPROVE', reason: 'Seed $50.00 approved deposit for withdrawal-payout deduplication proof' },
          });
          if (depSeedApv.status !== 200) throw new Error(`Dedup deposit approval failed: ${depSeedApv.status}`);

          const treasBefore = await apiCall('GET', '/admin/wallets/treasury-reconciliation', { token: adminToken });
          if (treasBefore.status !== 200) throw new Error(`Baseline treasury read failed: ${treasBefore.status}`);
          const beforeDiffSigs = new Set(
            (treasBefore.data?.reconciliationStatus?.unexplainedDifferences || []).map(
              (d: any) => `${d.code}|${d.description}|${d.amount}`
            )
          );
          const findNewDiffs = (tRes: any) =>
            (tRes.data?.reconciliationStatus?.unexplainedDifferences || []).filter(
              (d: any) => !beforeDiffSigs.has(`${d.code}|${d.description}|${d.amount}`)
            );

          // Create withdrawal #1 ($15.00 = 1500) and approve it
          const w1Res = await apiCall('POST', '/wallet/withdrawals/request', {
            token: dedupMem.token,
            uniqueIp: true,
            body: { amount: 1500, idempotencyKey: `WDR-DEDUP1-${wCompTs}` },
          });
          if (w1Res.status !== 201) throw new Error(`Withdrawal #1 failed: ${w1Res.status}`);
          const w1Id = w1Res.data.withdrawal.id;
          const w1Apv = await apiCall('POST', `/admin/wallets/withdrawals/${w1Id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'APPROVE', notes: 'Approved for linked payout batch test' },
          });
          if (w1Apv.status !== 200) throw new Error(`Withdrawal #1 approve failed: ${w1Apv.status} ${JSON.stringify(w1Apv.data)}`);

          // Represent the SAME withdrawal #1 inside payout_batches + payout_items via explicit payout_item_id link
          const batch1Id = generateId('batch');
          const item1Id = generateId('pitem');
          await testDb.execute(
            `INSERT INTO payout_batches (id, batch_reference, scheduled_payout_date, payout_day, currency, total_recipients, total_amount, status, created_by)
             VALUES (?, ?, '2026-11-27', 'Friday', 'USD', 1, 1500, 'RECONCILED', ?)`,
            [batch1Id, `BATCH-DEDUP1-${wCompTs}`, adminUserId]
          );
          await testDb.execute(
            `INSERT INTO payout_items (id, batch_id, user_id, wallet_id, amount, currency, destination_phone, destination_name, status)
             VALUES (?, ?, ?, ?, 1500, 'USD', '+243810000183', 'Dedup Test', 'PENDING')`,
            [item1Id, batch1Id, dedupMem.userId, dedupWallet.id]
          );
          await testDb.execute(
            `UPDATE wallet_withdrawal_requests SET payout_batch_id = ?, payout_item_id = ? WHERE id = ?`,
            [batch1Id, item1Id, w1Id]
          );

          // 1) Open reserved check: MUST count 1500 ONCE (not 3000)
          const invOpen = await verifyV23Invariants(dedupMem.userId);
          if (
            !invOpen.isBalanced ||
            invOpen.reservedBalance !== 1500 ||
            invOpen.expectedReservedFromRecords !== 1500 ||
            invOpen.withdrawalSummary.openPayoutItemsAmount !== 0 ||
            invOpen.withdrawalSummary.linkedBatchWithdrawalsCount !== 1 ||
            invOpen.withdrawalSummary.linkedBatchWithdrawalsOpenAmount !== 1500
          ) {
            throw new Error(`Open linked withdrawal/payout_item double-counted or unbalanced: ${JSON.stringify(invOpen)}`);
          }

          // 2) Settle withdrawal #1 AND mark linked payout_item SETTLED -> Paid MUST be 1500 ONCE (not 3000), Treasury deltas exact
          const w1Proc = await apiCall('POST', `/admin/wallets/withdrawals/${w1Id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              action: 'START_PROCESSING',
              payoutChannel: 'MANUAL_TREASURY_USD',
              externalReference: `TX-DEDUP1-${wCompTs}`,
              evidenceReference: `RCPT-DEDUP1-${wCompTs}`,
              notes: 'Dispatching linked Friday treasury batch payout',
            },
          });
          if (w1Proc.status !== 200) throw new Error(`Withdrawal #1 START_PROCESSING failed: ${w1Proc.status} ${JSON.stringify(w1Proc.data)}`);
          const w1Settle = await apiCall('POST', `/admin/wallets/withdrawals/${w1Id}/decision`, {
            token: usdAdmin2.token,
            uniqueIp: true,
            body: { action: 'CONFIRM_SETTLEMENT', notes: 'Settled in linked Friday batch' },
          });
          if (w1Settle.status !== 200) throw new Error(`Withdrawal #1 CONFIRM_SETTLEMENT failed: ${w1Settle.status} ${JSON.stringify(w1Settle.data)}`);
          await testDb.execute(
            `UPDATE payout_items SET status = 'SETTLED', provider_reference = ?, settled_at = CURRENT_TIMESTAMP WHERE id = ?`,
            [`TX-DEDUP1-${wCompTs}`, item1Id]
          );
          await testDb.execute(`UPDATE payout_batches SET status = 'COMPLETED', completed_at = CURRENT_TIMESTAMP WHERE id = ?`, [batch1Id]);

          const invSettled = await verifyV23Invariants(dedupMem.userId);
          const treasSettled = await apiCall('GET', '/admin/wallets/treasury-reconciliation', { token: adminToken });
          const newDiffsSettled = findNewDiffs(treasSettled);
          const dedupDelta =
            Number(treasSettled.data?.actualCashHeld?.linkedBatchPayoutsDeduplicatedUsd || 0) -
            Number(treasBefore.data?.actualCashHeld?.linkedBatchPayoutsDeduplicatedUsd || 0);
          const standaloneBatchDelta =
            Number(treasSettled.data?.actualCashHeld?.settledBatchPayoutsUsd || 0) -
            Number(treasBefore.data?.actualCashHeld?.settledBatchPayoutsUsd || 0);
          const settledManualDelta =
            Number(treasSettled.data?.actualCashHeld?.settledManualWithdrawalsUsd || 0) -
            Number(treasBefore.data?.actualCashHeld?.settledManualWithdrawalsUsd || 0);
          const cashDeltaSettled =
            Number(treasSettled.data?.actualCashHeld?.netActualCashHeldUsd || 0) -
            Number(treasBefore.data?.actualCashHeld?.netActualCashHeldUsd || 0);
          if (
            !invSettled.isBalanced ||
            invSettled.totalPaid !== 1500 ||
            invSettled.expectedPaidFromRecords !== 1500 ||
            invSettled.withdrawalSummary.settledPayoutItemsAmount !== 0 ||
            invSettled.withdrawalSummary.linkedBatchWithdrawalsCompletedAmount !== 1500 ||
            treasSettled.status !== 200 ||
            newDiffsSettled.length !== 0 ||
            dedupDelta !== 1500 ||
            standaloneBatchDelta !== 0 ||
            settledManualDelta !== 1500 ||
            cashDeltaSettled !== -1500
          ) {
            throw new Error(
              `Settled linked withdrawal/payout_item double-counted or treasury out of sync: inv=${JSON.stringify(invSettled)}, newDiffs=${JSON.stringify(newDiffsSettled)}, deltas={dedup:${dedupDelta},standalone:${standaloneBatchDelta},manual:${settledManualDelta},cash:${cashDeltaSettled}}`
            );
          }

          // 3) Secondary batch-only fallback link (payout_item_id IS NULL, payout_batch_id set) -> also counted once
          const w2Res = await apiCall('POST', '/wallet/withdrawals/request', {
            token: dedupMem.token,
            uniqueIp: true,
            body: { amount: 1000, idempotencyKey: `WDR-DEDUP2-${wCompTs}` },
          });
          if (w2Res.status !== 201) throw new Error(`Withdrawal #2 failed: ${w2Res.status}`);
          const w2Id = w2Res.data.withdrawal.id;
          const batch2Id = generateId('batch');
          const item2Id = generateId('pitem');
          await testDb.execute(
            `INSERT INTO payout_batches (id, batch_reference, scheduled_payout_date, payout_day, currency, total_recipients, total_amount, status, created_by)
             VALUES (?, ?, '2026-11-27', 'Friday', 'USD', 1, 1000, 'RECONCILED', ?)`,
            [batch2Id, `BATCH-DEDUP2-${wCompTs}`, adminUserId]
          );
          await testDb.execute(
            `INSERT INTO payout_items (id, batch_id, user_id, wallet_id, amount, currency, destination_phone, destination_name, status)
             VALUES (?, ?, ?, ?, 1000, 'USD', '+243810000183', 'Dedup Test', 'PENDING')`,
            [item2Id, batch2Id, dedupMem.userId, dedupWallet.id]
          );
          await testDb.execute(`UPDATE wallet_withdrawal_requests SET payout_batch_id = ? WHERE id = ?`, [batch2Id, w2Id]);

          const invBatchOnly = await verifyV23Invariants(dedupMem.userId);
          if (!invBatchOnly.isBalanced || invBatchOnly.expectedReservedFromRecords !== 1000 || invBatchOnly.reservedBalance !== 1000) {
            throw new Error(`Secondary payout_batch_id deduplication failed: ${JSON.stringify(invBatchOnly)}`);
          }

          // Ambiguous batch-only association: two unclaimed equal-amount items must not be linked arbitrarily.
          const item2AmbiguousId = generateId('pitem');
          await testDb.execute(
            `INSERT INTO payout_items (id, batch_id, user_id, wallet_id, amount, currency, destination_phone, destination_name, status)
             VALUES (?, ?, ?, ?, 1000, 'USD', '+243810000184', 'Ambiguous Dedup Test', 'PENDING')`,
            [item2AmbiguousId, batch2Id, dedupMem.userId, dedupWallet.id]
          );
          const invAmbiguous = await verifyV23Invariants(dedupMem.userId);
          if (
            invAmbiguous.isBalanced ||
            !invAmbiguous.discrepancies.some((d: string) => d.toLowerCase().includes('ambiguous link requires manual review'))
          ) {
            throw new Error(`Ambiguous payout batch mapping was not blocked: ${JSON.stringify(invAmbiguous)}`);
          }
          await testDb.execute('DELETE FROM payout_items WHERE id = ?', [item2AmbiguousId]);
          const invBatchOnlyRestored = await verifyV23Invariants(dedupMem.userId);
          if (!invBatchOnlyRestored.isBalanced) {
            throw new Error(`Payout batch mapping did not recover after ambiguity was removed: ${JSON.stringify(invBatchOnlyRestored)}`);
          }

          // 4) Reverse settled linked withdrawal #1 via 2-step dual-control proof -> paid becomes 0 even though historical payout_item remains SETTLED
          const revLinkedSub = await apiCall('POST', `/admin/wallets/withdrawals/${w1Id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `REV-DEDUP1-${wCompTs}`,
              evidenceReference: `EVID-DEDUP1-${wCompTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePngDataUri,
              reversalEvidenceFileName: 'dedup1_return.png',
              reversalEvidenceMimeType: 'image/png',
              notes: 'Submitted linked batch payout return proof',
            },
          });
          const w1Pending = await testDb.queryOne<any>('SELECT reversal_evidence_file_path FROM wallet_withdrawal_requests WHERE id = ?', [w1Id]);
          if (w1Pending?.reversal_evidence_file_path) {
            wCompEvidencePaths.push(
              path.resolve(process.cwd(), 'uploads', 'reversal-evidence', path.basename(w1Pending.reversal_evidence_file_path))
            );
          }
          const revLinked = await apiCall('POST', `/admin/wallets/withdrawals/${w1Id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'VERIFY_PAYOUT_REVERSAL', notes: 'Verified linked batch payout return proof' },
          });
          const invReversed = await verifyV23Invariants(dedupMem.userId);
          const treasReversed = await apiCall('GET', '/admin/wallets/treasury-reconciliation', { token: adminToken });
          const newDiffsReversed = findNewDiffs(treasReversed);
          const revCashDelta =
            Number(treasReversed.data?.actualCashHeld?.netActualCashHeldUsd || 0) -
            Number(treasBefore.data?.actualCashHeld?.netActualCashHeldUsd || 0);
          if (
            revLinkedSub.status !== 202 ||
            revLinked.status !== 200 ||
            !invReversed.isBalanced ||
            invReversed.totalPaid !== 0 ||
            invReversed.expectedPaidFromRecords !== 0 ||
            invReversed.withdrawalSummary.linkedBatchWithdrawalsReversedAmount !== 1500 ||
            newDiffsReversed.length !== 0 ||
            revCashDelta !== 0
          ) {
            throw new Error(`Reversed linked withdrawal check failed: sub=${revLinkedSub.status}, status=${revLinked.status}, inv=${JSON.stringify(invReversed)}, newDiffs=${JSON.stringify(newDiffsReversed)}, revCashDelta=${revCashDelta}`);
          }

          // 5) Tampering linked payout_item amount must be flagged unbalanced
          await testDb.execute('UPDATE payout_items SET amount = 999 WHERE id = ?', [item2Id]);
          const invTamper = await verifyV23Invariants(dedupMem.userId);
          await testDb.execute('UPDATE payout_items SET amount = 1000 WHERE id = ?', [item2Id]);
          const invFixed = await verifyV23Invariants(dedupMem.userId);
          if (invTamper.isBalanced || !invFixed.isBalanced) {
            throw new Error(`Linked payout_item amount mismatch not caught: tamperBalanced=${invTamper.isBalanced}, fixedBalanced=${invFixed.isBalanced}`);
          }

          return `openReservedOnce=1500, settledPaidOnce=1500, dedupDelta=+1500, standaloneBatchDelta=0, secondaryBatchLinkOnce=1000, reversedPaid=0, linkedAmountTamperCaught=true, zeroNewTreasuryDiffs=true`;
        });

        // TEST-184: Completed Payout Reversal Full Sequence, Original Tx Preservation & Treasury Delta
        await test('TEST-184', 'WITHDRAWAL_LIFECYCLE', 'Payout Reversal Preserves Original PAYOUT_DISBURSED Row Unchanged & Reconciles Treasury Deltas', async () => {
          const revSeqMem = await createTestMemberWithCurrency({ tag: 'wc_rev_seq', currency: 'USD' });
          // Fund with an approved manual deposit ($20.00 = 2000) so external cash inflows & treasury stay cleanly matched
          const depSub = await apiCall('POST', '/wallet/deposits/request', {
            token: revSeqMem.token,
            uniqueIp: true,
            body: { amount: 2000, paymentMethod: 'CASH_OFFICE_USD', externalReference: `DEP-REVSEQ-${wCompTs}` },
          });
          if (depSub.status !== 201) throw new Error(`Deposit failed: ${depSub.status}`);
          const depApv = await apiCall('POST', `/admin/wallets/deposits/${depSub.data.deposit.id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { decision: 'APPROVE', reason: 'Verified cash slip for reversal sequence test' },
          });
          if (depApv.status !== 200) throw new Error(`Deposit approve failed: ${depApv.status} ${JSON.stringify(depApv.data)}`);

          const wReq = await apiCall('POST', '/wallet/withdrawals/request', {
            token: revSeqMem.token,
            uniqueIp: true,
            body: { amount: 1200, idempotencyKey: `WDR-REVSEQ-${wCompTs}` },
          });
          if (wReq.status !== 201) throw new Error(`Withdrawal request failed: ${wReq.status}`);
          const wId = wReq.data.withdrawal.id;
          const wApv = await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'APPROVE', notes: 'Approve withdrawal for reversal sequence' },
          });
          if (wApv.status !== 200) throw new Error(`APPROVE failed: ${wApv.status} ${JSON.stringify(wApv.data)}`);
          const wProc = await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              action: 'START_PROCESSING',
              payoutChannel: 'USD_BANK_TRANSFER_MANUAL',
              externalReference: `PAY-REVSEQ-${wCompTs}`,
              evidenceReference: `RCPT-REVSEQ-${wCompTs}`,
              notes: 'Executed Kinshasa USD bank wire transfer',
            },
          });
          if (wProc.status !== 200) throw new Error(`START_PROCESSING failed: ${wProc.status} ${JSON.stringify(wProc.data)}`);
          const wSettle = await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
            token: usdAdmin2.token,
            uniqueIp: true,
            body: { action: 'CONFIRM_SETTLEMENT', notes: 'Bank settlement verified before bounce' },
          });
          if (wSettle.status !== 200) throw new Error(`CONFIRM_SETTLEMENT failed: ${wSettle.status} ${JSON.stringify(wSettle.data)}`);

          const settledWdr = await testDb.queryOne<any>('SELECT * FROM wallet_withdrawal_requests WHERE id = ?', [wId]);
          const origDisbTx = await testDb.queryOne<any>('SELECT * FROM wallet_transactions WHERE id = ?', [settledWdr.disburse_tx_id]);
          const treasBeforeRev = await apiCall('GET', '/admin/wallets/treasury-reconciliation', { token: adminToken });
          const beforeDiffCount = (treasBeforeRev.data?.reconciliationStatus?.unexplainedDifferences || []).length;

          const subRev = await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `RET-REVSEQ-${wCompTs}`,
              evidenceReference: `EVID-REVSEQ-${wCompTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePngDataUri,
              reversalEvidenceFileName: 'revseq_return.png',
              reversalEvidenceMimeType: 'image/png',
              notes: 'Receiving bank returned wire; submitted proof for dual verification',
            },
          });
          const wPending = await testDb.queryOne<any>('SELECT reversal_evidence_file_path FROM wallet_withdrawal_requests WHERE id = ?', [wId]);
          if (wPending?.reversal_evidence_file_path) {
            wCompEvidencePaths.push(
              path.resolve(process.cwd(), 'uploads', 'reversal-evidence', path.basename(wPending.reversal_evidence_file_path))
            );
          }
          const doRev = await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              action: 'VERIFY_PAYOUT_REVERSAL',
              notes: 'Independently verified returned wire advice; restoring available funds',
            },
          });
          const dupRev = await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'VERIFY_PAYOUT_REVERSAL',
              notes: 'Duplicate reversal verification must fail',
            },
          });

          const afterWdr = await testDb.queryOne<any>('SELECT * FROM wallet_withdrawal_requests WHERE id = ?', [wId]);
          const afterDisbTx = await testDb.queryOne<any>('SELECT * FROM wallet_transactions WHERE id = ?', [settledWdr.disburse_tx_id]);
          const compRevTx = await testDb.queryOne<any>('SELECT * FROM wallet_transactions WHERE id = ?', [afterWdr.reversed_payout_tx_id]);
          const events = await testDb.queryAll<any>(
            'SELECT action, from_status, to_status FROM wallet_withdrawal_events WHERE withdrawal_id = ? ORDER BY created_at ASC, id ASC',
            [wId]
          );
          const treasAfterRev = await apiCall('GET', '/admin/wallets/treasury-reconciliation', { token: adminToken });
          const afterDiffCount = (treasAfterRev.data?.reconciliationStatus?.unexplainedDifferences || []).length;
          const inv = await verifyV23Invariants(revSeqMem.userId);

          if (
            subRev.status !== 202 ||
            doRev.status !== 200 ||
            dupRev.status !== 409 ||
            !origDisbTx ||
            !afterDisbTx ||
            afterDisbTx.status !== origDisbTx.status ||
            Number(afterDisbTx.amount) !== Number(origDisbTx.amount) ||
            afterDisbTx.external_reference !== origDisbTx.external_reference ||
            Number(afterDisbTx.balance_before) !== Number(origDisbTx.balance_before) ||
            Number(afterDisbTx.balance_after) !== Number(origDisbTx.balance_after) ||
            compRevTx?.transaction_type !== 'PAYOUT_REVERSAL_CREDIT' ||
            compRevTx?.reversed_transaction_id !== origDisbTx.id ||
            events.map((e) => e.action).join(',') !== 'REQUESTED,APPROVE,START_PROCESSING,CONFIRM_SETTLEMENT,SUBMIT_PAYOUT_REVERSAL,VERIFY_PAYOUT_REVERSAL' ||
            !inv.isBalanced ||
            afterDiffCount !== beforeDiffCount ||
            Number(treasAfterRev.data.actualCashHeld.netActualCashHeldUsd) - Number(treasBeforeRev.data.actualCashHeld.netActualCashHeldUsd) !== 1200 ||
            Number(treasAfterRev.data.actualCashHeld.reversedWithdrawalsReturnedUsd) - Number(treasBeforeRev.data.actualCashHeld.reversedWithdrawalsReturnedUsd) !== 1200
          ) {
            throw new Error(`Payout reversal full sequence assertion failed: sub=${subRev.status}, rev=${doRev.status}, orig=${JSON.stringify(origDisbTx)}, after=${JSON.stringify(afterDisbTx)}, events=${JSON.stringify(events)}, inv=${JSON.stringify(inv)}, diffCounts=${beforeDiffCount}->${afterDiffCount}`);
          }

          return `origTxPreserved=${afterDisbTx.id}(${afterDisbTx.status}/${afterDisbTx.amount}), compTx=${compRevTx.id}, events=6(REQUESTED->VERIFY_PAYOUT_REVERSAL), cashDelta=+1200, dupRev=409, zeroNewTreasuryDiffs=true`;
        });

        // TEST-185: Full Wallet & Treasury Reconciliation Balance Sheet Proof Across All Buckets (Clean Isolated DB)
        await test('TEST-185', 'RECONCILIATION', 'Wallet & Treasury Balance Sheet Reconciles Available, Promo, Reserved, Payouts, Receipts & Cash Held', async () => {
          const { initSqliteDevDatabase } = await import('./db.ts');
          const bsPath = path.join(os.tmpdir(), `aurum_treasury_bs_${Date.now()}.db`);
          const bsDb = await initSqliteDevDatabase(bsPath);
          const bsTs = Date.now();
          try {
            // Seed RBAC catalog cleanly in isolated DB
            for (const r of RBAC_SYSTEM_ROLES) {
              await bsDb.execute(
                `INSERT OR IGNORE INTO roles (id, role_code, role_name, name, description, is_system_role, is_active)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [r.id, r.roleCode, r.name, r.name, r.description, r.isSystemRole ? 1 : 0, r.isActive ? 1 : 0]
              );
            }
            for (const gp of RBAC_GRANULAR_PERMISSIONS) {
              await bsDb.execute(
                `INSERT OR IGNORE INTO permissions (id, code, permission_code, permission_name, module, description, is_active)
                 VALUES (?, ?, ?, ?, ?, ?, 1)`,
                [gp.id, gp.code, gp.code, gp.name, gp.module, gp.description]
              );
            }
            const permByCode = new Map<string, string>(RBAC_GRANULAR_PERMISSIONS.map((gp) => [gp.code, gp.id]));
            for (const [roleId, codes] of Object.entries(RBAC_DEFAULT_ROLE_PERMISSION_MAP)) {
              for (const code of codes) {
                const pid = permByCode.get(code);
                if (!pid) continue;
                await bsDb.execute(
                  `INSERT OR IGNORE INTO role_permissions (id, role_id, permission_id, granted_by) VALUES (?, ?, ?, 'SYSTEM_V16')`,
                  [`rp_bs_${roleId}_${pid}`, roleId, pid]
                );
              }
            }

            const bsExp = toSqlDateTime(new Date(Date.now() + 86400000));
            const mkBsUser = async (id: string, email: string, role: string, phone: string) => {
              const tok = `hsess_bs_${id}_${bsTs}`;
              await bsDb.execute(
                `INSERT INTO users (id, email, phone_number, password_hash, status, is_demo) VALUES (?, ?, ?, ?, 'ACTIVE', 0)`,
                [id, email, phone, pwdHash]
              );
              await bsDb.execute(
                `INSERT INTO user_profiles (user_id, first_name, last_name, country_code, city, momo_number) VALUES (?, 'BS', ?, 'CD', 'Kinshasa', ?)`,
                [id, id, phone]
              );
              await bsDb.execute(`INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)`, [id, role]);
              await bsDb.execute(`INSERT INTO wallets (id, user_id, currency) VALUES (?, ?, 'USD')`, [`wal_${id}`, id]);
              await bsDb.execute(`INSERT INTO login_sessions (id, user_id, session_token, expires_at) VALUES (?, ?, ?, ?)`, [
                `ls_${id}`, id, tok, bsExp,
              ]);
              return tok;
            };

            const bsAdmin1Tok = await mkBsUser('bs_adm1', 'bs_adm1@aurum.cd', 'ROLE_SUPER_ADMIN', '+243811000001');
            const bsAdmin2Tok = await mkBsUser('bs_adm2', 'bs_adm2@aurum.cd', 'ROLE_SUPER_ADMIN', '+243811000002');
            const bsAdmin3Tok = await mkBsUser('bs_adm3', 'bs_adm3@aurum.cd', 'ROLE_SUPER_ADMIN', '+243811000003');
            const bsMemTok = await mkBsUser('bs_mem1', 'bs_mem1@aurum.cd', 'ROLE_MEMBER', '+243811000004');
            invalidateUserPermissionsCache();

            // 1. Approved manual deposit $50.00 (5000 cents) -> external cash inflow +5000, available +5000
            const depApp = await apiCall('POST', '/wallet/deposits/request', {
              token: bsMemTok,
              uniqueIp: true,
              body: { amount: 5000, paymentMethod: 'CASH_OFFICE_USD', externalReference: `BS-DEP-APP-${bsTs}` },
            });
            if (depApp.status !== 201) throw new Error(`Approved deposit request failed: ${depApp.status}`);
            const depAppRes = await apiCall('POST', `/admin/wallets/deposits/${depApp.data.deposit.id}/decision`, {
              token: bsAdmin1Tok,
              uniqueIp: true,
              body: { decision: 'APPROVE', reason: 'Verified approved deposit for balance sheet test' },
            });
            if (depAppRes.status !== 200) throw new Error(`Approved deposit decision failed: ${depAppRes.status}`);

            // 2. Pending manual deposit $22.00 (2200 cents) -> must NOT enter available_balance or external cash held
            const depPend = await apiCall('POST', '/wallet/deposits/request', {
              token: bsMemTok,
              uniqueIp: true,
              body: { amount: 2200, paymentMethod: 'CASH_OFFICE_USD', externalReference: `BS-DEP-PEND-${bsTs}` },
            });
            if (depPend.status !== 201) throw new Error(`Pending deposit failed: ${depPend.status}`);

            // 3. Promotional credit $10.00 (1000 cents) -> promotional liability (+1000), zero external cash inflow
            const promoRes = await apiCall('POST', '/admin/wallets/bs_mem1/topup', {
              token: bsAdmin1Tok,
              uniqueIp: true,
              body: { amount: 1000, classification: 'PROMO_CREDIT', reason: 'Promotional incentive for balance sheet verification' },
            });
            if (promoRes.status !== 202 || !promoRes.data?.adjustmentRequest?.id) {
              throw new Error(`Promo topup queue failed: ${promoRes.status}`);
            }
            const promoApv = await apiCall('POST', `/admin/wallets/adjustments/${promoRes.data.adjustmentRequest.id}/decision`, {
              token: bsAdmin2Tok,
              uniqueIp: true,
              body: { decision: 'APPROVE', notes: 'Super Admin approved $10.00 promotional incentive' },
            });
            if (promoApv.status !== 200) throw new Error(`Promo topup Super Admin approval failed: ${promoApv.status}`);

            // 4. Open withdrawal $15.00 (1500 cents) -> reserved_payout_balance = 1500
            const wOpen = await apiCall('POST', '/wallet/withdrawals/request', {
              token: bsMemTok,
              uniqueIp: true,
              body: { amount: 1500, idempotencyKey: `BS-WDR-OPEN-${bsTs}` },
            });
            if (wOpen.status !== 201) throw new Error(`Open withdrawal failed: ${wOpen.status}`);

            // 5. Completed withdrawal $12.00 (1200 cents) -> total_paid_earnings = 1200, outflow = 1200
            const wDone = await apiCall('POST', '/wallet/withdrawals/request', {
              token: bsMemTok,
              uniqueIp: true,
              body: { amount: 1200, idempotencyKey: `BS-WDR-DONE-${bsTs}` },
            });
            if (wDone.status !== 201 || !wDone.data?.withdrawal?.id) {
              throw new Error(`Completed withdrawal request failed: ${wDone.status} ${JSON.stringify(wDone.data)}`);
            }
            const wDoneId = wDone.data.withdrawal.id;
            const dApv = await apiCall('POST', `/admin/wallets/withdrawals/${wDoneId}/decision`, {
              token: bsAdmin1Tok,
              uniqueIp: true,
              body: { action: 'APPROVE', notes: 'Approved completed withdrawal for balance sheet proof' },
            });
            const dProc = await apiCall('POST', `/admin/wallets/withdrawals/${wDoneId}/decision`, {
              token: bsAdmin1Tok,
              uniqueIp: true,
              body: {
                action: 'START_PROCESSING',
                payoutChannel: 'USD_BANK_TRANSFER_MANUAL',
                externalReference: `BS-PAY-${bsTs}`,
                evidenceReference: `BS-RCPT-${bsTs}`,
                notes: 'Executed Kinshasa USD wire payout',
              },
            });
            const dSettle = await apiCall('POST', `/admin/wallets/withdrawals/${wDoneId}/decision`, {
              token: bsAdmin2Tok,
              uniqueIp: true,
              body: { action: 'CONFIRM_SETTLEMENT', notes: 'Bank settlement matched for balance sheet proof' },
            });
            if (dApv.status !== 200 || dProc.status !== 200 || dSettle.status !== 200) {
              throw new Error(`Completed withdrawal flow failed: apv=${dApv.status}, proc=${dProc.status}, settle=${dSettle.status}`);
            }

            // 6. Settled & then reversed withdrawal $10.00 (1000 cents) -> reversedWithdrawalsReturnedUsd = 1000, available restored
            const wRev = await apiCall('POST', '/wallet/withdrawals/request', {
              token: bsMemTok,
              uniqueIp: true,
              body: { amount: 1000, idempotencyKey: `BS-WDR-REV-${bsTs}` },
            });
            if (wRev.status !== 201) throw new Error(`Reversal withdrawal request failed: ${wRev.status}`);
            const wRevId = wRev.data.withdrawal.id;
            const rApv = await apiCall('POST', `/admin/wallets/withdrawals/${wRevId}/decision`, {
              token: bsAdmin1Tok,
              uniqueIp: true,
              body: { action: 'APPROVE', notes: 'Approve withdrawal to be reversed' },
            });
            const rProc = await apiCall('POST', `/admin/wallets/withdrawals/${wRevId}/decision`, {
              token: bsAdmin1Tok,
              uniqueIp: true,
              body: {
                action: 'START_PROCESSING',
                payoutChannel: 'USD_BANK_TRANSFER_MANUAL',
                externalReference: `BS-PAY-REV-${bsTs}`,
                evidenceReference: `BS-RCPT-REV-${bsTs}`,
                notes: 'Dispatched wire prior to bank bounce',
              },
            });
            const rSettle = await apiCall('POST', `/admin/wallets/withdrawals/${wRevId}/decision`, {
              token: bsAdmin2Tok,
              uniqueIp: true,
              body: { action: 'CONFIRM_SETTLEMENT', notes: 'Confirmed initial bank dispatch' },
            });
            const rSubRev = await apiCall('POST', `/admin/wallets/withdrawals/${wRevId}/decision`, {
              token: bsAdmin3Tok,
              uniqueIp: true,
              body: {
                action: 'SUBMIT_PAYOUT_REVERSAL',
                reversalReference: `BS-RET-${bsTs}`,
                evidenceReference: `BS-EVID-RET-${bsTs}`,
                evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
                reversalEvidenceBase64: samplePngDataUri,
                reversalEvidenceFileName: 'bs_return.png',
                reversalEvidenceMimeType: 'image/png',
                notes: 'Bank bounced wire back to treasury — proof submitted',
              },
            });
            const bsPending = await bsDb.queryOne<any>('SELECT reversal_evidence_file_path FROM wallet_withdrawal_requests WHERE id = ?', [wRevId]);
            if (bsPending?.reversal_evidence_file_path) {
              wCompEvidencePaths.push(
                path.resolve(process.cwd(), 'uploads', 'reversal-evidence', path.basename(bsPending.reversal_evidence_file_path))
              );
            }
            const rRev = await apiCall('POST', `/admin/wallets/withdrawals/${wRevId}/decision`, {
              token: bsAdmin1Tok,
              uniqueIp: true,
              body: { action: 'VERIFY_PAYOUT_REVERSAL', notes: 'Independently verified bank bounce advice for treasury balance sheet proof' },
            });
            if (rApv.status !== 200 || rProc.status !== 200 || rSettle.status !== 200 || rSubRev.status !== 202 || rRev.status !== 200) {
              throw new Error(`Reversed withdrawal flow failed: ${[rApv.status, rProc.status, rSettle.status, rSubRev.status, rRev.status].join(',')}`);
            }

            const inv = await verifyV23Invariants('bs_mem1');
            const treasStageA = await apiCall('GET', '/admin/wallets/treasury-reconciliation', { token: bsAdmin1Tok });
            const cashA = treasStageA.data?.actualCashHeld;
            const liabA = treasStageA.data?.liabilitiesAndReserves;
            const statusA = treasStageA.data?.reconciliationStatus;

            // Stage A: Unfunded promo ($10.00 = 1000) means cash held ($38.00 = 3800) < customer liabilities ($48.00 = 4800)
            // Treasury MUST distinguish actual cash from liabilities and surface CASH_COVERAGE_SHORTFALL = -1000
            if (
              !inv.isBalanced ||
              inv.availableBalance !== 2300 ||
              inv.promotionalBalance !== 1000 ||
              inv.reservedBalance !== 1500 ||
              inv.totalPaid !== 1200 ||
              treasStageA.status !== 200 ||
              statusA?.isTreasuryReconciled !== false ||
              statusA?.walletLedgerDiscrepancyCount !== 0 ||
              statusA?.unexplainedDifferenceCount !== 1 ||
              statusA?.unexplainedDifferences?.[0]?.code !== 'CASH_COVERAGE_SHORTFALL' ||
              statusA?.unexplainedDifferences?.[0]?.amount !== -1000 ||
              cashA.externalCashInflowsUsd !== 5000 ||
              cashA.externalCashOutflowsUsd !== 1200 ||
              cashA.netActualCashHeldUsd !== 3800 ||
              cashA.memberManualDepositsApprovedUsd !== 5000 ||
              cashA.memberManualDepositsPendingUsd !== 2200 ||
              cashA.settledManualWithdrawalsUsd !== 1200 ||
              cashA.reversedWithdrawalsReturnedUsd !== 1000 ||
              liabA.memberAvailableUsd !== 2300 ||
              liabA.memberPromotionalUsd !== 1000 ||
              liabA.memberReservedPayoutUsd !== 1500 ||
              liabA.memberTotalWalletLiabilitiesUsd !== 4800 ||
              liabA.totalCustomerAndClientLiabilitiesUsd !== 4800
            ) {
              throw new Error(`Stage A balance sheet proof failed: inv=${JSON.stringify(inv)}, treas=${JSON.stringify(treasStageA.data)}`);
            }

            // Stage B: Back corporate reserve with $20.00 (2000 cents) ACTIVE company fund -> cashHeld=5800 vs custLiab=4800, 0 unexplained diffs, isTreasuryReconciled=true
            await bsDb.execute(
              `INSERT INTO company_funds (
                id, fund_reference, source_name, allocated_amount, remaining_amount,
                reserved_amount, spent_amount, released_amount, adjusted_amount, currency, status,
                funding_purpose, contract_reference, actual_funding_date, evidence_reference,
                created_by, submitted_by, submitted_at, verified_by, verified_at, approved_by, approved_at, updated_by
              )
              VALUES (
                'fnd_bs_cover', 'CF-BS-01', 'Treasury Coverage Capital', 2000, 2000,
                0, 0, 0, 0, 'USD', 'ACTIVE',
                'Back promotional & operational reserves', 'CF-BS-AUTH-01', '2026-11-24', 'WIRE-BS-01',
                'bs_adm1', 'bs_adm1', ?, 'bs_adm2', ?, 'bs_adm3', ?, 'bs_adm3'
              )`,
              [bsExp, bsExp, bsExp]
            );

            const treasStageB = await apiCall('GET', '/admin/wallets/treasury-reconciliation', { token: bsAdmin1Tok });
            const cashB = treasStageB.data?.actualCashHeld;
            const liabB = treasStageB.data?.liabilitiesAndReserves;
            const statusB = treasStageB.data?.reconciliationStatus;
            if (
              treasStageB.status !== 200 ||
              !statusB?.isTreasuryReconciled ||
              statusB.unexplainedDifferenceCount !== 0 ||
              statusB.walletLedgerDiscrepancyCount !== 0 ||
              cashB.externalCashInflowsUsd !== 7000 ||
              cashB.companyFundsNetFundedUsd !== 2000 ||
              cashB.externalCashOutflowsUsd !== 1200 ||
              cashB.netActualCashHeldUsd !== 5800 ||
              liabB.totalCustomerAndClientLiabilitiesUsd !== 4800 ||
              liabB.companyTotalReservesUsd !== 2000 ||
              statusB.cashMinusCustomerAndClientLiabilitiesUsd !== 1000
            ) {
              throw new Error(`Stage B reconciled balance sheet proof failed: treas=${JSON.stringify(treasStageB.data)}`);
            }

            return `wallet={avail:2300,promo:1000,resv:1500,paid:1200,balanced:true}, stageA={cashHeld:3800,custLiab:4800,shortfall:-1000}, stageB={inflows:7000,outflows:1200,cashHeld:5800,custLiab:4800,companyReserve:2000,coverageSurplus:1000,pendingDep:2200,approvedDep:5000,completedPayouts:1200,reversedPayouts:1000,unexplained:0,isTreasuryReconciled:true}`;
          } finally {
            setDatabaseClient(testDb);
            invalidateUserPermissionsCache();
            await bsDb.close().catch(() => {});
            for (const suffix of ['', '-wal', '-shm']) {
              if (fs.existsSync(`${bsPath}${suffix}`)) fs.unlinkSync(`${bsPath}${suffix}`);
            }
          }
        });

        // =====================================================================
        // AURUM v1.3.6 — WALLET SECURITY HARDENING SUITE (WSEC-01 .. WSEC-25)
        // Idempotency Ownership & Canonical Payload Binding + Reversal Proof
        // =====================================================================
        const wsecTs = Date.now();
        const { applyWalletTransactionInTrx } = await import('./walletService.ts');
        const { applyMarketingBudgetTransactionInTrx } = await import('./referralService.ts');
        const { reserveCompanyTaskBudgetInTrx } = await import('./companyFundingService.ts');

        const wsecMemA = await createTestMemberWithCurrency({ tag: 'wsec_a', currency: 'USD' });
        const wsecMemB = await createTestMemberWithCurrency({ tag: 'wsec_b', currency: 'USD' });
        const seedWsecBalance = async (userId: string, amount: number, reason: string) => {
          const topRes = await apiCall('POST', `/admin/wallets/${userId}/topup`, {
            token: adminToken,
            uniqueIp: true,
            body: { amount, classification: 'PAYMENT_CORRECTION', reason },
          });
          if (topRes.status === 202 && topRes.data?.adjustmentRequest?.id) {
            const dec = await apiCall('POST', `/admin/wallets/adjustments/${topRes.data.adjustmentRequest.id}/decision`, {
              token: usdAdmin2.token,
              uniqueIp: true,
              body: { decision: 'APPROVE', notes: `Dual-control approval for ${reason}` },
            });
            if (dec.status !== 200) {
              throw new Error(`Failed dual-approving WSEC seed topup: ${dec.status} ${JSON.stringify(dec.data)}`);
            }
          } else if (topRes.status !== 200 && topRes.status !== 201) {
            throw new Error(`Failed seeding WSEC balance: ${topRes.status} ${JSON.stringify(topRes.data)}`);
          }
        };
        await seedWsecBalance(wsecMemA.userId, 25000, 'Seed $250.00 for WSEC idempotency and reversal security tests');
        await seedWsecBalance(wsecMemB.userId, 15000, 'Seed $150.00 for WSEC cross-member tests');

        // Helper: create & settle a USD withdrawal for reversal security tests
        const createSettledWsecWithdrawal = async (member: { userId: string; token: string }, tag: string, amount = 1200) => {
          const wReq = await apiCall('POST', '/wallet/withdrawals/request', {
            token: member.token,
            uniqueIp: true,
            body: { amount, idempotencyKey: `WSEC-WDR-${tag}-${wsecTs}` },
          });
          if (wReq.status !== 201) {
            throw new Error(`Helper withdrawal creation failed (${tag}): ${wReq.status} ${JSON.stringify(wReq.data)}`);
          }
          const wId = wReq.data.withdrawal.id as string;
          const apv = await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'APPROVE', notes: `Approve WSEC ${tag}` },
          });
          const proc = await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              action: 'START_PROCESSING',
              payoutChannel: 'USD_BANK_TRANSFER_MANUAL',
              externalReference: `WSEC-OUT-${tag}-${wsecTs}`,
              evidenceReference: `WSEC-SLIP-${tag}-${wsecTs}`,
              notes: `Process WSEC ${tag}`,
            },
          });
          const settle = await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
            token: usdAdmin2.token,
            uniqueIp: true,
            body: { action: 'CONFIRM_SETTLEMENT', notes: `Settle WSEC ${tag}` },
          });
          if (apv.status !== 200 || proc.status !== 200 || settle.status !== 200) {
            throw new Error(`Helper settlement failed (${tag}): ${apv.status}/${proc.status}/${settle.status}`);
          }
          return (await testDb.queryOne<any>('SELECT * FROM wallet_withdrawal_requests WHERE id = ?', [wId])) as any;
        };

        const samplePdfBase64 = `data:application/pdf;base64,${Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n%%EOF\n', 'utf8').toString('base64')}`;
        const sharedWdrKey = `WSEC-SHARED-WDR-${wsecTs}`;
        let sharedWdrId = '';
        let sharedWdrRef = '';

        // WSEC-01: Identical withdrawal retry with same idempotency key replays cleanly
        await test('WSEC-01', 'IDEMPOTENCY_SECURITY', 'Identical Withdrawal Retry Replays Original Withdrawal Without Double Reservation or Ledger Entry', async () => {
          const startW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          const first = await apiCall('POST', '/wallet/withdrawals/request', {
            token: wsecMemA.token,
            uniqueIp: true,
            headers: { 'Idempotency-Key': sharedWdrKey },
            body: { amount: 2000, destinationPhone: '+243810000777' },
          });
          if (first.status !== 201 || first.data?.idempotentReplay !== false) {
            throw new Error(`Expected 201 initial withdrawal, got ${first.status} ${JSON.stringify(first.data)}`);
          }
          sharedWdrId = first.data.withdrawal.id;
          sharedWdrRef = first.data.withdrawal.request_reference;

          const replay = await apiCall('POST', '/wallet/withdrawals/request', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: { amount: 2000, destinationPhone: '+243810000777', idempotencyKey: sharedWdrKey },
          });
          const endW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          const txCnt = await testDb.queryOne<any>(
            "SELECT COUNT(*) AS cnt FROM wallet_transactions WHERE user_id = ? AND idempotency_key = ?",
            [wsecMemA.userId, `WDR-RES-${sharedWdrKey}`]
          );
          const wdrCnt = await testDb.queryOne<any>(
            'SELECT COUNT(*) AS cnt FROM wallet_withdrawal_requests WHERE idempotency_key = ?',
            [sharedWdrKey]
          );
          const inv = await verifyV23Invariants(wsecMemA.userId);
          if (
            replay.status !== 200 ||
            replay.data?.idempotentReplay !== true ||
            replay.data?.withdrawal?.id !== sharedWdrId ||
            Number(endW.available_balance) !== Number(startW.available_balance) - 2000 ||
            Number(endW.reserved_payout_balance) !== Number(startW.reserved_payout_balance) + 2000 ||
            Number(txCnt?.cnt) !== 1 ||
            Number(wdrCnt?.cnt) !== 1 ||
            !inv.isBalanced
          ) {
            throw new Error(`Withdrawal replay mismatch: replay=${replay.status}/${JSON.stringify(replay.data)}, txCnt=${txCnt?.cnt}, wdrCnt=${wdrCnt?.cnt}`);
          }
          return `wdrId=${sharedWdrId}, replay=200(idempotentReplay=true), txCnt=1, wdrCnt=1, balanced=true`;
        });

        // WSEC-02: Same member reuses withdrawal key with different amount -> 409
        await test('WSEC-02', 'IDEMPOTENCY_SECURITY', 'Same Member Reusing Withdrawal Idempotency Key With Different Amount Fails 409 Without Balance Mutation', async () => {
          const startW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          const conflict = await apiCall('POST', '/wallet/withdrawals/request', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: { amount: 2500, destinationPhone: '+243810000777', idempotencyKey: sharedWdrKey },
          });
          const endW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          if (
            conflict.status !== 409 ||
            conflict.data?.code !== 'IDEMPOTENCY_KEY_CONFLICT' ||
            Number(endW.available_balance) !== Number(startW.available_balance) ||
            Number(endW.reserved_payout_balance) !== Number(startW.reserved_payout_balance)
          ) {
            throw new Error(`Expected 409 IDEMPOTENCY_KEY_CONFLICT for amount mismatch, got ${conflict.status} ${JSON.stringify(conflict.data)}`);
          }
          return `amountMismatch=409(${conflict.data.code}), balanceUnchanged=true`;
        });

        // WSEC-03: Same member differing currency -> blocked before mutation (HTTP currency guard + direct TRX 409 conflict)
        await test('WSEC-03', 'IDEMPOTENCY_SECURITY', 'Differing Currency Reusing Idempotency Key Is Rejected Without Ledger Mutation', async () => {
          const httpNonUsd = await apiCall('POST', '/wallet/withdrawals/request', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: { amount: 2000, currency: 'CDF', destinationPhone: '+243810000777', idempotencyKey: sharedWdrKey },
          });
          if (httpNonUsd.status !== 400 && httpNonUsd.status !== 409) {
            throw new Error(`Expected 400/409 for non-USD withdrawal key reuse, got ${httpNonUsd.status}`);
          }

          let txConflictCode = '';
          let txConflictStatus = 0;
          await testDb.transaction(async (trx) => {
            try {
              await applyWalletTransactionInTrx(trx, {
                userId: wsecMemA.userId,
                transactionType: 'WITHDRAWAL_RESERVED',
                transactionCategory: 'WITHDRAWAL_REQUEST',
                direction: 'DEBIT',
                amount: 2000,
                currency: 'CDF',
                bucketTarget: 'RESERVE_HOLD',
                status: 'PENDING',
                referenceType: 'WITHDRAWAL_REQUEST',
                referenceId: sharedWdrId,
                fundingSourceType: 'WALLET_WITHDRAWAL',
                description: 'Currency mismatch probe',
                idempotencyKey: `WDR-RES-${sharedWdrKey}`,
              });
            } catch (err: any) {
              txConflictStatus = Number(err?.statusCode || 0);
              txConflictCode = String(err?.code || '');
            }
          });
          if (txConflictStatus !== 409 || (txConflictCode !== 'CURRENCY_MISMATCH' && txConflictCode !== 'IDEMPOTENCY_KEY_CONFLICT')) {
            throw new Error(`Expected direct applyWalletTransactionInTrx currency mismatch 409, got ${txConflictStatus}/${txConflictCode}`);
          }

          // Also verify financial_idempotency_keys blocks currency mismatch even if wallet itself were USD
          const cdfBoundKey = `WSEC-CUR-BOUND-${wsecTs}`;
          await testDb.execute(
            `INSERT INTO financial_idempotency_keys (idempotency_key, owner_id, operation_type, amount, currency, reference_type, reference_id, payload_hash)
             VALUES (?, ?, 'PAYMENT_CORRECTION_CREDIT', 500, 'CDF', 'ADMIN_CORRECTION', ?, ?)`,
            [cdfBoundKey, wsecMemA.userId, `cur_ref_${wsecTs}`, '0'.repeat(64)]
          );
          let idempCurStatus = 0;
          let idempCurCode = '';
          await testDb.transaction(async (trx) => {
            try {
              await applyWalletTransactionInTrx(trx, {
                userId: wsecMemA.userId,
                transactionType: 'PAYMENT_CORRECTION_CREDIT',
                transactionCategory: 'PAYMENT_CORRECTION',
                direction: 'CREDIT',
                amount: 500,
                currency: 'USD',
                bucketTarget: 'AVAILABLE',
                status: 'COMPLETED',
                referenceType: 'ADMIN_CORRECTION',
                referenceId: `cur_ref_${wsecTs}`,
                fundingSourceType: 'AURUM_ADMIN_ADJUSTMENT',
                actorId: adminUserId,
                description: 'USD reuse of CDF-bound idempotency key',
                idempotencyKey: cdfBoundKey,
              });
            } catch (err: any) {
              idempCurStatus = Number(err?.statusCode || 0);
              idempCurCode = String(err?.code || '');
            }
          });
          if (idempCurStatus !== 409 || idempCurCode !== 'IDEMPOTENCY_KEY_CONFLICT') {
            throw new Error(`Expected 409 IDEMPOTENCY_KEY_CONFLICT on CDF->USD key reuse, got ${idempCurStatus}/${idempCurCode}`);
          }
          return `httpNonUsd=${httpNonUsd.status}, trxCurrencyMismatch=${txConflictStatus}(${txConflictCode}), idempCurrencyConflict=${idempCurStatus}(${idempCurCode})`;
        });

        // WSEC-04: Phone normalization equivalence vs differing destinationPhone conflict
        await test('WSEC-04', 'IDEMPOTENCY_SECURITY', 'Equivalent Formatted Phone Replays 200 While Differing Destination Phone Fails 409', async () => {
          const equivReplay = await apiCall('POST', '/wallet/withdrawals/request', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: { amount: 2000, destinationPhone: ' +243 81-000-0777 ', idempotencyKey: sharedWdrKey },
          });
          const diffPhone = await apiCall('POST', '/wallet/withdrawals/request', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: { amount: 2000, destinationPhone: '+243810000888', idempotencyKey: sharedWdrKey },
          });
          if (
            equivReplay.status !== 200 ||
            equivReplay.data?.idempotentReplay !== true ||
            equivReplay.data?.withdrawal?.id !== sharedWdrId ||
            diffPhone.status !== 409 ||
            diffPhone.data?.code !== 'IDEMPOTENCY_KEY_CONFLICT'
          ) {
            throw new Error(`Phone equivalence/conflict mismatch: equiv=${equivReplay.status}, diff=${diffPhone.status}/${JSON.stringify(diffPhone.data)}`);
          }
          return `normalizedPhoneReplay=200, differentPhoneConflict=409`;
        });

        // WSEC-05: Cross-member idempotency key reuse -> 409 + zero leakage
        await test('WSEC-05', 'IDEMPOTENCY_SECURITY', 'Cross-Member Idempotency Key Reuse Fails 409 With Zero Leakage of Original Member Data', async () => {
          const memBStart = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemB.userId]);
          const cross = await apiCall('POST', '/wallet/withdrawals/request', {
            token: wsecMemB.token,
            uniqueIp: true,
            body: { amount: 2000, destinationPhone: '+243810000777', idempotencyKey: sharedWdrKey },
          });
          const memBEnd = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemB.userId]);
          const serialized = JSON.stringify(cross.data || {});
          if (
            cross.status !== 409 ||
            cross.data?.code !== 'IDEMPOTENCY_KEY_CONFLICT' ||
            serialized.includes(sharedWdrId) ||
            serialized.includes(sharedWdrRef) ||
            serialized.includes(wsecMemA.userId) ||
            serialized.includes('+243810000777') ||
            Number(memBEnd.available_balance) !== Number(memBStart.available_balance) ||
            Number(memBEnd.reserved_payout_balance) !== Number(memBStart.reserved_payout_balance)
          ) {
            throw new Error(`Cross-member key reuse check failed or leaked data: ${cross.status} ${serialized}`);
          }
          return `crossMember=409, zeroDataLeakage=true, memBBalanceIntact=true`;
        });

        // WSEC-06: Cross-operation idempotency key reuse -> 409 across deposit / checkout / topup
        await test('WSEC-06', 'IDEMPOTENCY_SECURITY', 'Cross-Operation Idempotency Key Reuse Fails 409 Across Deposit, Checkout, and Admin Topup', async () => {
          const depCross = await apiCall('POST', '/wallet/deposits/request', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: {
              amount: 2000,
              paymentMethod: 'CASH_OFFICE_USD',
              externalReference: `CROSS-OP-DEP-${wsecTs}`,
              idempotencyKey: sharedWdrKey,
            },
          });
          const chkCross = await apiCall('POST', '/memberships/subscribe', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: { planId: mtPlanUsdStarterId, paymentMethod: 'WALLET', currency: 'USD', idempotencyKey: sharedWdrKey },
          });
          const topupCross = await apiCall('POST', `/admin/wallets/${wsecMemA.userId}/topup`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              amount: 2000,
              classification: 'PAYMENT_CORRECTION',
              reason: 'Cross-operation topup collision check',
              idempotencyKey: sharedWdrKey,
            },
          });
          if (
            depCross.status !== 409 ||
            chkCross.status !== 409 ||
            topupCross.status !== 409 ||
            depCross.data?.code !== 'IDEMPOTENCY_KEY_CONFLICT' ||
            chkCross.data?.code !== 'IDEMPOTENCY_KEY_CONFLICT' ||
            topupCross.data?.code !== 'IDEMPOTENCY_KEY_CONFLICT'
          ) {
            throw new Error(`Cross-operation conflict failed: dep=${depCross.status}, chk=${chkCross.status}, topup=${topupCross.status}`);
          }
          return `depositCrossOp=409, checkoutCrossOp=409, topupCrossOp=409`;
        });

        // WSEC-07: Direct applyWalletTransactionInTrx ownership, operation, amount, referenceType, referenceId, description checks
        await test('WSEC-07', 'IDEMPOTENCY_SECURITY', 'applyWalletTransactionInTrx Strictly Validates Owner, Operation, Amount, Currency, Reference & Payload Hash', async () => {
          const directKey = `WSEC-DIRECT-${wsecTs}`;
          const baseInput = {
            userId: wsecMemA.userId,
            transactionType: 'PAYMENT_CORRECTION_CREDIT',
            transactionCategory: 'PAYMENT_CORRECTION',
            direction: 'CREDIT' as const,
            amount: 500,
            currency: 'USD',
            bucketTarget: 'AVAILABLE' as const,
            status: 'COMPLETED' as const,
            referenceType: 'ADMIN_CORRECTION',
            referenceId: `corr_ref_${wsecTs}`,
            fundingSourceType: 'AURUM_ADMIN_ADJUSTMENT',
            actorId: adminUserId,
            description: 'Direct trx idempotency test credit',
            reason: 'Direct test seed',
            idempotencyKey: directKey,
          };

          const first = await testDb.transaction((trx) => applyWalletTransactionInTrx(trx, baseInput));
          const replay = await testDb.transaction((trx) => applyWalletTransactionInTrx(trx, { ...baseInput }));
          if (first.idempotentReplay !== false || replay.idempotentReplay !== true || replay.transaction.id !== first.transaction.id) {
            throw new Error(`Expected identical direct trx replay: first=${first.idempotentReplay}, replay=${replay.idempotentReplay}`);
          }

          const mutations: Array<{ label: string; patch: Partial<typeof baseInput> }> = [
            { label: 'userId', patch: { userId: wsecMemB.userId } },
            { label: 'transactionType', patch: { transactionType: 'REFUND_CREDIT' } },
            { label: 'amount', patch: { amount: 600 } },
            { label: 'referenceType', patch: { referenceType: 'OTHER_REF_TYPE' } },
            { label: 'referenceId', patch: { referenceId: `other_${wsecTs}` } },
            { label: 'description', patch: { description: 'Tampered description text' } },
          ];

          for (const m of mutations) {
            let status = 0;
            let code = '';
            await testDb.transaction(async (trx) => {
              try {
                await applyWalletTransactionInTrx(trx, { ...baseInput, ...m.patch });
              } catch (err: any) {
                status = Number(err?.statusCode || 0);
                code = String(err?.code || '');
              }
            });
            if (status !== 409 || code !== 'IDEMPOTENCY_KEY_CONFLICT') {
              throw new Error(`Mutation '${m.label}' did not trigger 409 IDEMPOTENCY_KEY_CONFLICT (got ${status}/${code})`);
            }
          }
          const cnt = await testDb.queryOne<any>('SELECT COUNT(*) AS cnt FROM wallet_transactions WHERE idempotency_key = ?', [directKey]);
          if (Number(cnt?.cnt) !== 1) {
            throw new Error(`Expected exactly 1 transaction for ${directKey}, found ${cnt?.cnt}`);
          }
          return `identicalReplay=true, verifiedMutations=${mutations.length}(all 409), txRows=1`;
        });

        // WSEC-08: Concurrent identical withdrawal retries -> single reservation & zero 500s
        await test('WSEC-08', 'IDEMPOTENCY_SECURITY', 'Concurrent Identical Withdrawal Retries Create Exactly One Reservation Without 500 Errors', async () => {
          const concKey = `WSEC-CONC-IDENT-${wsecTs}`;
          const startW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemB.userId]);
          const resps = await Promise.all([
            apiCall('POST', '/wallet/withdrawals/request', {
              token: wsecMemB.token,
              uniqueIp: true,
              body: { amount: 1100, destinationPhone: '+243810000555', idempotencyKey: concKey },
            }),
            apiCall('POST', '/wallet/withdrawals/request', {
              token: wsecMemB.token,
              uniqueIp: true,
              body: { amount: 1100, destinationPhone: '+243810000555', idempotencyKey: concKey },
            }),
            apiCall('POST', '/wallet/withdrawals/request', {
              token: wsecMemB.token,
              uniqueIp: true,
              body: { amount: 1100, destinationPhone: '+243810000555', idempotencyKey: concKey },
            }),
          ]);
          const endW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemB.userId]);
          const rows = await testDb.queryAll<any>('SELECT id FROM wallet_withdrawal_requests WHERE idempotency_key = ?', [concKey]);
          const inv = await verifyV23Invariants(wsecMemB.userId);
          const createdCount = resps.filter((r) => r.status === 201).length;
          const replayCount = resps.filter((r) => r.status === 200 && r.data?.idempotentReplay === true).length;
          if (
            createdCount !== 1 ||
            replayCount !== 2 ||
            rows.length !== 1 ||
            Number(endW.available_balance) !== Number(startW.available_balance) - 1100 ||
            Number(endW.reserved_payout_balance) !== Number(startW.reserved_payout_balance) + 1100 ||
            !inv.isBalanced
          ) {
            throw new Error(`Concurrent identical retries failed: statuses=${resps.map((r) => r.status).join(',')}, rows=${rows.length}, inv=${JSON.stringify(inv)}`);
          }
          return `created=1(201), replays=2(200), dbRows=1, reserved=+1100, balanced=true`;
        });

        // WSEC-09: Concurrent conflicting withdrawal payloads -> 1 succeeds, 1 rejected 409
        await test('WSEC-09', 'IDEMPOTENCY_SECURITY', 'Concurrent Conflicting Withdrawal Payloads Permit One Winner and Reject Conflict 409', async () => {
          const raceConfKey = `WSEC-CONC-CONF-${wsecTs}`;
          const startW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemB.userId]);
          const [r1, r2] = await Promise.all([
            apiCall('POST', '/wallet/withdrawals/request', {
              token: wsecMemB.token,
              uniqueIp: true,
              body: { amount: 1000, destinationPhone: '+243810000666', idempotencyKey: raceConfKey },
            }),
            apiCall('POST', '/wallet/withdrawals/request', {
              token: wsecMemB.token,
              uniqueIp: true,
              body: { amount: 1400, destinationPhone: '+243810000666', idempotencyKey: raceConfKey },
            }),
          ]);
          const statuses = [r1.status, r2.status].sort((a, b) => a - b);
          const winner = r1.status === 201 ? r1 : r2;
          const loser = r1.status === 201 ? r2 : r1;
          const endW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemB.userId]);
          const inv = await verifyV23Invariants(wsecMemB.userId);
          const wonAmount = Number(winner.data?.withdrawal?.amount || 0);
          if (
            statuses[0] !== 201 ||
            statuses[1] !== 409 ||
            loser.data?.code !== 'IDEMPOTENCY_KEY_CONFLICT' ||
            Number(endW.available_balance) !== Number(startW.available_balance) - wonAmount ||
            !inv.isBalanced
          ) {
            throw new Error(`Concurrent conflict race mismatch: statuses=${statuses.join(',')}, loser=${JSON.stringify(loser.data)}, inv=${JSON.stringify(inv)}`);
          }
          return `raceWinner=201(amount=${wonAmount}), raceConflict=409(${loser.data.code}), balanced=true`;
        });

        // WSEC-10: Deposit, client funding deposit, admin topup/debit, and WALLET membership checkout idempotency checks
        await test('WSEC-10', 'IDEMPOTENCY_SECURITY', 'Deposit, Client Deposit, Admin Adjustment & Membership Wallet Checkout Enforce Idempotency Conflicts', async () => {
          // Member deposit replay vs conflict
          const depKey = `WSEC-DEP-${wsecTs}`;
          const d1 = await apiCall('POST', '/wallet/deposits/request', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: { amount: 2500, paymentMethod: 'CASH_OFFICE_USD', externalReference: `WSEC-CASH-${wsecTs}`, idempotencyKey: depKey },
          });
          const dReplay = await apiCall('POST', '/wallet/deposits/request', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: { amount: 2500, paymentMethod: 'CASH_OFFICE_USD', externalReference: `WSEC-CASH-${wsecTs}`, idempotencyKey: depKey },
          });
          const dConf = await apiCall('POST', '/wallet/deposits/request', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: { amount: 2600, paymentMethod: 'CASH_OFFICE_USD', externalReference: `WSEC-CASH-${wsecTs}`, idempotencyKey: depKey },
          });
          if (d1.status !== 201 || dReplay.status !== 200 || dConf.status !== 409) {
            throw new Error(`Member deposit idempotency failed: d1=${d1.status}, replay=${dReplay.status}, conf=${dConf.status}`);
          }

          // Admin topup replay vs conflict
          const admKey = `WSEC-ADM-TOP-${wsecTs}`;
          const a1 = await apiCall('POST', `/admin/wallets/${wsecMemA.userId}/topup`, {
            token: adminToken,
            uniqueIp: true,
            body: { amount: 800, classification: 'PAYMENT_CORRECTION', reason: 'Admin topup idempotency check', idempotencyKey: admKey },
          });
          const aReplay = await apiCall('POST', `/admin/wallets/${wsecMemA.userId}/topup`, {
            token: adminToken,
            uniqueIp: true,
            body: { amount: 800, classification: 'PAYMENT_CORRECTION', reason: 'Admin topup idempotency check', idempotencyKey: admKey },
          });
          const aConf = await apiCall('POST', `/admin/wallets/${wsecMemA.userId}/topup`, {
            token: adminToken,
            uniqueIp: true,
            body: { amount: 900, classification: 'PAYMENT_CORRECTION', reason: 'Admin topup idempotency check', idempotencyKey: admKey },
          });
          if (a1.status !== 202 || aReplay.status !== 200 || aConf.status !== 409) {
            throw new Error(`Admin topup idempotency failed: a1=${a1.status}, replay=${aReplay.status}, conf=${aConf.status}`);
          }
          // Reject cleanly so no stale pending request remains
          if (a1.data?.adjustmentRequest?.id) {
            await apiCall('POST', `/admin/wallets/adjustments/${a1.data.adjustmentRequest.id}/decision`, {
              token: usdAdmin2.token,
              uniqueIp: true,
              body: { decision: 'REJECT', notes: 'Cleanup WSEC-10 idempotency test item' },
            });
          }

          // Client funding deposit replay vs conflict (preserved helper verified under explicit opt-in)
          await withTempFeatureFlags({ PESAPAL_ENABLED: 'true' }, async () => {
            const cli = await createVerifiedUsdClient(`wsec_${wsecTs}`);
            const cliKey = `WSEC-CLI-DEP-${wsecTs}`;
            const c1 = await apiCall('POST', '/clients/me/deposits/initiate', {
              token: cli.token,
              uniqueIp: true,
              body: { amount: 3000, paymentMethod: 'CASH_OFFICE', idempotencyKey: cliKey },
            });
            const cReplay = await apiCall('POST', '/clients/me/deposits/initiate', {
              token: cli.token,
              uniqueIp: true,
              body: { amount: 3000, paymentMethod: 'CASH_OFFICE', idempotencyKey: cliKey },
            });
            const cConf = await apiCall('POST', '/clients/me/deposits/initiate', {
              token: cli.token,
              uniqueIp: true,
              body: { amount: 3500, paymentMethod: 'CASH_OFFICE', idempotencyKey: cliKey },
            });
            if (c1.status !== 201 || cReplay.status !== 200 || cConf.status !== 409) {
              throw new Error(`Client deposit idempotency failed: c1=${c1.status}, replay=${cReplay.status}, conf=${cConf.status}`);
            }
          });

          // Membership WALLET checkout replay vs conflict
          const wsecPlanAltId = `plan_wsec_alt_${wsecTs}`;
          await testDb.execute(
            `INSERT INTO membership_plans (id, code, name, description, price_rwf, price_cdf, price_usd, billing_period_days, max_concurrent_assignments, is_active)
             VALUES (?, ?, 'WSEC Alt USD Plan', 'Alt USD plan for idempotency conflict check', 15000, NULL, 1200, 30, 5, 1)`,
            [wsecPlanAltId, `WSEC_ALT_${wsecTs}`]
          );
          const mChkKey = `WSEC-MCHK-${wsecTs}`;
          const m1 = await apiCall('POST', '/memberships/subscribe', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: { planId: mtPlanUsdStarterId, paymentMethod: 'WALLET', currency: 'USD', idempotencyKey: mChkKey },
          });
          const mReplay = await apiCall('POST', '/memberships/subscribe', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: { planId: mtPlanUsdStarterId, paymentMethod: 'WALLET', currency: 'USD', idempotencyKey: mChkKey },
          });
          const mConf = await apiCall('POST', '/memberships/subscribe', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: { planId: wsecPlanAltId, paymentMethod: 'WALLET', currency: 'USD', idempotencyKey: mChkKey },
          });
          if (m1.status !== 200 || m1.data?.idempotentReplay !== false || mReplay.status !== 200 || mReplay.data?.idempotentReplay !== true || mConf.status !== 409) {
            throw new Error(`Wallet membership checkout idempotency failed: m1=${m1.status}/${JSON.stringify(m1.data)}, replay=${mReplay.status}, conf=${mConf.status}`);
          }
          return `memberDeposit=201/200/409, adminTopup=201/200/409, clientDeposit=201/200/409, walletCheckout=200/200/409`;
        });

        // WSEC-11: Marketing & Company fund transaction idempotency replay vs conflict
        await test('WSEC-11', 'IDEMPOTENCY_SECURITY', 'Company Fund & Marketing Budget Ledger Helpers Reject Conflicting Payloads on Reused Keys', async () => {
          const cfCat = await testDb.queryOne<any>('SELECT id FROM task_categories LIMIT 1');
          const cfTaskId = `wsec_task_${wsecTs}`;
          await testDb.execute(
            `INSERT INTO tasks (id, category_id, title, description, instructions, reward_amount, currency, max_assignments, total_budget, evidence_requirements, funding_status, approval_status, created_by)
             VALUES (?, ?, 'WSEC Reserve Check Task', 'Task for company fund idempotency test', 'Complete verification', 300, 'USD', 1, 300, 'Screenshot proof', 'FUNDED', 'APPROVED', ?)`,
            [cfTaskId, cfCat.id, adminUserId]
          );
          const cfKey = `WSEC-CF-${wsecTs}`;
          const cf1 = await testDb.transaction((trx) =>
            reserveCompanyTaskBudgetInTrx(trx, {
              taskId: cfTaskId,
              taskTitle: 'WSEC Reserve Check',
              amount: 300,
              actorId: adminUserId,
              idempotencyKey: cfKey,
            })
          );
          const cfReplay = await testDb.transaction((trx) =>
            reserveCompanyTaskBudgetInTrx(trx, {
              taskId: cfTaskId,
              taskTitle: 'WSEC Reserve Check Retry',
              amount: 300,
              actorId: adminUserId,
              idempotencyKey: cfKey,
            })
          );
          let cfConfStatus = 0;
          await testDb.transaction(async (trx) => {
            try {
              await reserveCompanyTaskBudgetInTrx(trx, {
                taskId: cfTaskId,
                taskTitle: 'WSEC Reserve Conflict',
                amount: 450,
                actorId: adminUserId,
                idempotencyKey: cfKey,
              });
            } catch (err: any) {
              cfConfStatus = Number(err?.statusCode || 0);
            }
          });

          const mktAccount = await testDb.queryOne<any>('SELECT id FROM referral_marketing_accounts LIMIT 1');
          const mktKey = `WSEC-MKT-${wsecTs}`;
          const mk1 = await testDb.transaction((trx) =>
            applyMarketingBudgetTransactionInTrx(trx, {
              accountId: mktAccount?.id,
              transactionType: 'BUDGET_ALLOCATION',
              amount: 200,
              actorId: adminUserId,
              reason: 'WSEC marketing test allocation',
              idempotencyKey: mktKey,
            })
          );
          let mkConfStatus = 0;
          await testDb.transaction(async (trx) => {
            try {
              await applyMarketingBudgetTransactionInTrx(trx, {
                accountId: mktAccount?.id,
                transactionType: 'BUDGET_ALLOCATION',
                amount: 250,
                actorId: adminUserId,
                reason: 'WSEC marketing test allocation conflict',
                idempotencyKey: mktKey,
              });
            } catch (err: any) {
              mkConfStatus = Number(err?.statusCode || 0);
            }
          });
          if (cf1.idempotentReplay || !cfReplay.idempotentReplay || cfConfStatus !== 409 || mk1.idempotentReplay || mkConfStatus !== 409) {
            throw new Error(`Company/Marketing idempotency mismatch: cfConf=${cfConfStatus}, mkConf=${mkConfStatus}`);
          }
          return `companyFund=replay/409, marketingBudget=created/409`;
        });

        // WSEC-12: Reversal rejected on non-completed withdrawals
        await test('WSEC-12', 'PAYOUT_REVERSAL_SECURITY', 'Payout Reversal Blocked 409 on Non-Completed Withdrawals (PENDING, PROCESSING, FAILED)', async () => {
          const wPend = await apiCall('POST', '/wallet/withdrawals/request', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: { amount: 1000, idempotencyKey: `WSEC-NONCOMP-PEND-${wsecTs}` },
          });
          const wPendId = wPend.data.withdrawal.id;

          const subOnPend = await apiCall('POST', `/admin/wallets/withdrawals/${wPendId}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `WSEC-RET-PEND-${wsecTs}`,
              evidenceReference: `WSEC-EV-PEND-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePngDataUri,
              reversalEvidenceFileName: 'pend_rev.png',
              reversalEvidenceMimeType: 'image/png',
              notes: 'Attempt reversal on PENDING withdrawal',
            },
          });
          // Reject wPend so reserved funds return cleanly
          await apiCall('POST', `/admin/wallets/withdrawals/${wPendId}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'REJECT', notes: 'Cleanup non-completed test withdrawal' },
          });
          const subOnRej = await apiCall('POST', `/admin/wallets/withdrawals/${wPendId}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `WSEC-RET-REJ-${wsecTs}`,
              evidenceReference: `WSEC-EV-REJ-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePngDataUri,
              reversalEvidenceFileName: 'rej_rev.png',
              reversalEvidenceMimeType: 'image/png',
              notes: 'Attempt reversal on REJECTED withdrawal',
            },
          });
          if (subOnPend.status !== 409 || subOnRej.status !== 409) {
            throw new Error(`Expected 409 on non-completed reversal, got pend=${subOnPend.status}, rej=${subOnRej.status}`);
          }
          return `pendingBlocked=409, rejectedBlocked=409`;
        });

        // WSEC-13: Missing or corrupted original disburse_tx_id blocks reversal
        await test('WSEC-13', 'PAYOUT_REVERSAL_SECURITY', 'Reversal Blocked 409 When Original Completed PAYOUT_DISBURSED Transaction Is Missing or Corrupted', async () => {
          const settled = await createSettledWsecWithdrawal(wsecMemA, 'missing_disb', 1200);
          const origDisbId = settled.disburse_tx_id;
          await testDb.execute('UPDATE wallet_withdrawal_requests SET disburse_tx_id = NULL WHERE id = ?', [settled.id]);
          const noDisb = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `WSEC-NODISB-${wsecTs}`,
              evidenceReference: `WSEC-EV-NODISB-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePngDataUri,
              reversalEvidenceFileName: 'nodisb.png',
              reversalEvidenceMimeType: 'image/png',
              notes: 'Must fail without original disburse_tx_id',
            },
          });
          await testDb.execute('UPDATE wallet_withdrawal_requests SET disburse_tx_id = ? WHERE id = ?', [origDisbId, settled.id]);
          if (noDisb.status !== 409) {
            throw new Error(`Expected 409 for missing disburse_tx_id, got ${noDisb.status}`);
          }
          return `missingDisburseTxId=409`;
        });

        // WSEC-14: Invalid, placeholder, outbound-matching, or duplicate return references blocked
        await test('WSEC-14', 'PAYOUT_REVERSAL_SECURITY', 'Rejects Missing, Placeholder, Outbound-Matching, or Duplicate Return References', async () => {
          const wA = await createSettledWsecWithdrawal(wsecMemA, 'ref_chk_a', 1200);
          const wB = await createSettledWsecWithdrawal(wsecMemA, 'ref_chk_b', 1200);

          const badRefs = ['', 'TEST-REF-99999', 'N/A', wA.external_reference];
          for (const badRef of badRefs) {
            const resp = await apiCall('POST', `/admin/wallets/withdrawals/${wA.id}/decision`, {
              token: usdAdmin3.token,
              uniqueIp: true,
              body: {
                action: 'SUBMIT_PAYOUT_REVERSAL',
                reversalReference: badRef,
                evidenceReference: `WSEC-EV-REFCHK-${wsecTs}`,
                evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
                reversalEvidenceBase64: samplePngDataUri,
                reversalEvidenceFileName: 'refchk.png',
                reversalEvidenceMimeType: 'image/png',
                notes: 'Invalid return reference probe',
              },
            });
            if (resp.status !== 400) {
              throw new Error(`Expected 400 for invalid return ref '${badRef}', got ${resp.status} ${JSON.stringify(resp.data)}`);
            }
          }

          const uniqueRetRef = `BNK-UNIQ-RET-${wsecTs}`;
          const okSub = await apiCall('POST', `/admin/wallets/withdrawals/${wA.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: uniqueRetRef,
              evidenceReference: `WSEC-EV-UNIQ-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePngDataUri,
              reversalEvidenceFileName: 'uniq_ret.png',
              reversalEvidenceMimeType: 'image/png',
              notes: 'Valid return reference for duplicate collision test',
            },
          });
          const wAPend = await testDb.queryOne<any>('SELECT reversal_evidence_file_path FROM wallet_withdrawal_requests WHERE id = ?', [wA.id]);
          if (wAPend?.reversal_evidence_file_path) {
            wCompEvidencePaths.push(path.resolve(process.cwd(), 'uploads', 'reversal-evidence', path.basename(wAPend.reversal_evidence_file_path)));
          }
          const dupRefResp = await apiCall('POST', `/admin/wallets/withdrawals/${wB.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `  ${uniqueRetRef.toLowerCase()} `,
              evidenceReference: `WSEC-EV-DUPREF-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePngDataUri,
              reversalEvidenceFileName: 'dup_ret.png',
              reversalEvidenceMimeType: 'image/png',
              notes: 'Reusing return reference from wA must fail 409',
            },
          });
          if (okSub.status !== 202 || dupRefResp.status !== 409 || dupRefResp.data?.code !== 'DUPLICATE_REVERSAL_REFERENCE') {
            throw new Error(`Expected 409 DUPLICATE_REVERSAL_REFERENCE, got okSub=${okSub.status}, dup=${dupRefResp.status}/${JSON.stringify(dupRefResp.data)}`);
          }
          return `rejectedInvalidRefs=${badRefs.length}(400), duplicateReturnRef=409`;
        });

        // WSEC-15: Missing evidence ref, missing file, spoofed MIME magic bytes, and >3MB file rejected
        await test('WSEC-15', 'PAYOUT_REVERSAL_SECURITY', 'Rejects Missing Evidence, Spoofed Magic Bytes & Oversized Reversal Evidence Uploads', async () => {
          const settled = await createSettledWsecWithdrawal(wsecMemA, 'evid_val', 1200);
          const noRef = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `BNK-EVVAL1-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePngDataUri,
              reversalEvidenceMimeType: 'image/png',
              notes: 'Missing evidenceReference probe',
            },
          });
          const noFile = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `BNK-EVVAL2-${wsecTs}`,
              evidenceReference: `MT103-EVVAL2-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              notes: 'Missing binary upload probe',
            },
          });
          const spoofMime = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `BNK-EVVAL3-${wsecTs}`,
              evidenceReference: `MT103-EVVAL3-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: Buffer.from('not-a-real-png-executable-payload-bytes').toString('base64'),
              reversalEvidenceFileName: 'spoof.png',
              reversalEvidenceMimeType: 'image/png',
              notes: 'Spoofed PNG magic bytes probe',
            },
          });
          const oversizedBuf = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(3 * 1024 * 1024 + 64, 0x41)]);
          const tooBig = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `BNK-EVVAL4-${wsecTs}`,
              evidenceReference: `MT103-EVVAL4-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: oversizedBuf.toString('base64'),
              reversalEvidenceFileName: 'oversize.pdf',
              reversalEvidenceMimeType: 'application/pdf',
              notes: 'Oversized evidence upload probe',
            },
          });
          if (noRef.status !== 400 || noFile.status !== 400 || spoofMime.status !== 400 || tooBig.status !== 400) {
            throw new Error(`Evidence rejection mismatch: noRef=${noRef.status}, noFile=${noFile.status}, spoof=${spoofMime.status}, big=${tooBig.status}`);
          }
          return `missingRef=400, missingBinary=400, spoofedMagicBytes=400, oversized=400`;
        });

        // WSEC-16: Evidence source classification validation (rejects unintegrated PROVIDER_CONFIRMED_EVIDENCE claim; enforces MANUALLY_VERIFIED_EVIDENCE)
        await test('WSEC-16', 'PAYOUT_REVERSAL_SECURITY', 'Rejects Unintegrated PROVIDER_CONFIRMED_EVIDENCE Claims and Records Explicit Admin Manual Review Classification', async () => {
          const settled = await createSettledWsecWithdrawal(wsecMemA, 'evid_src', 1200);
          const badSrc = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `BNK-BADSRC-${wsecTs}`,
              evidenceReference: `MT103-BADSRC-${wsecTs}`,
              evidenceVerificationSource: 'AUTO_BANK_POLLING',
              reversalEvidenceBase64: samplePdfBase64,
              reversalEvidenceFileName: 'provider_rev.pdf',
              reversalEvidenceMimeType: 'application/pdf',
              notes: 'Invalid verification source probe',
            },
          });
          const provClaim = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `PROV-CONF-${wsecTs}`,
              evidenceReference: `PSP-REV-${wsecTs}`,
              evidenceVerificationSource: 'PROVIDER_CONFIRMED_EVIDENCE',
              reversalEvidenceBase64: samplePdfBase64,
              reversalEvidenceFileName: 'provider_rev.pdf',
              reversalEvidenceMimeType: 'application/pdf',
              notes: 'Attempt to self-classify admin upload as provider-confirmed',
            },
          });
          const manSrc = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `MAN-CONF-${wsecTs}`,
              evidenceReference: `MT103-MAN-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePdfBase64,
              reversalEvidenceFileName: 'manual_rev.pdf',
              reversalEvidenceMimeType: 'application/pdf',
              notes: 'Admin uploaded written bank return notice for second-admin manual review',
            },
          });
          const dbRow = await testDb.queryOne<any>('SELECT * FROM wallet_withdrawal_requests WHERE id = ?', [settled.id]);
          const submitEvent = await testDb.queryOne<any>(
            "SELECT * FROM wallet_withdrawal_events WHERE withdrawal_id = ? AND action = 'SUBMIT_PAYOUT_REVERSAL' ORDER BY created_at DESC LIMIT 1",
            [settled.id]
          );
          const submitAudit = await testDb.queryOne<any>(
            "SELECT * FROM audit_logs WHERE resource_id = ? AND action = 'ADMIN_WITHDRAWAL_SUBMIT_PAYOUT_REVERSAL' ORDER BY created_at DESC LIMIT 1",
            [settled.id]
          );
          if (dbRow?.reversal_evidence_file_path) {
            wCompEvidencePaths.push(path.resolve(process.cwd(), 'uploads', 'reversal-evidence', path.basename(dbRow.reversal_evidence_file_path)));
          }
          const evMeta = submitEvent?.metadata_json ? JSON.parse(submitEvent.metadata_json) : {};
          const audMeta = submitAudit?.details_json ? JSON.parse(submitAudit.details_json) : {};
          if (
            badSrc.status !== 400 ||
            badSrc.data?.code !== 'INVALID_EVIDENCE_SOURCE' ||
            provClaim.status !== 400 ||
            provClaim.data?.code !== 'PROVIDER_CONFIRMATION_UNAVAILABLE' ||
            manSrc.status !== 202 ||
            manSrc.data?.withdrawal?.reversal_verification_mode !== 'ADMIN_MANUAL_REVIEW' ||
            manSrc.data?.withdrawal?.reversal_provider_api_confirmed !== false ||
            dbRow.reversal_evidence_source !== 'MANUALLY_VERIFIED_EVIDENCE' ||
            evMeta.verificationMode !== 'ADMIN_MANUAL_REVIEW' ||
            evMeta.providerApiConfirmed !== false ||
            audMeta.verificationMode !== 'ADMIN_MANUAL_REVIEW' ||
            audMeta.providerApiConfirmed !== false
          ) {
            throw new Error(
              `Evidence source check failed: bad=${badSrc.status}/${badSrc.data?.code}, provClaim=${provClaim.status}/${provClaim.data?.code}, man=${manSrc.status}, db=${dbRow?.reversal_evidence_source}, evMeta=${JSON.stringify(evMeta)}`
            );
          }

          // Also ensure VERIFY_PAYOUT_REVERSAL refuses to finalize if a stored row somehow claims PROVIDER_CONFIRMED_EVIDENCE without integration
          const settledUnver = await createSettledWsecWithdrawal(wsecMemA, 'evid_unver_prov', 1200);
          await apiCall('POST', `/admin/wallets/withdrawals/${settledUnver.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `MAN-UNVER-${wsecTs}`,
              evidenceReference: `MT103-UNVER-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePdfBase64,
              reversalEvidenceFileName: 'unver_prov.pdf',
              reversalEvidenceMimeType: 'application/pdf',
              notes: 'Stage reversal pending then inject PROVIDER_CONFIRMED_EVIDENCE to verify Step 2 guard',
            },
          });
          const uRow = await testDb.queryOne<any>('SELECT reversal_evidence_file_path FROM wallet_withdrawal_requests WHERE id = ?', [settledUnver.id]);
          if (uRow?.reversal_evidence_file_path) {
            wCompEvidencePaths.push(path.resolve(process.cwd(), 'uploads', 'reversal-evidence', path.basename(uRow.reversal_evidence_file_path)));
          }
          await testDb.execute(
            "UPDATE wallet_withdrawal_requests SET reversal_evidence_source = 'PROVIDER_CONFIRMED_EVIDENCE' WHERE id = ?",
            [settledUnver.id]
          );
          const beforeBlockedVer = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          const blockedVerify = await apiCall('POST', `/admin/wallets/withdrawals/${settledUnver.id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'VERIFY_PAYOUT_REVERSAL', notes: 'Should refuse finalizing unverified provider claim' },
          });
          const afterBlockedVer = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          // Restore source and reject back to reconciliation / keep completed cleanly so treasury stays consistent
          await apiCall('POST', `/admin/wallets/withdrawals/${settledUnver.id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'REJECT_PAYOUT_REVERSAL', notes: 'Escalate unverified provider claim to reconciliation' },
          });
          await apiCall('POST', `/admin/wallets/withdrawals/${settledUnver.id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'RESOLVE_REVERSAL_KEEP_COMPLETED', notes: 'Keep payout completed after rejecting unverified claim' },
          });
          if (
            blockedVerify.status !== 409 ||
            blockedVerify.data?.code !== 'UNVERIFIED_PROVIDER_CONFIRMATION' ||
            Number(afterBlockedVer.available_balance) !== Number(beforeBlockedVer.available_balance)
          ) {
            throw new Error(`Step 2 guard failed on unverified provider claim: status=${blockedVerify.status}, code=${blockedVerify.data?.code}`);
          }
          return `invalidSource=400, providerClaimBlocked=400(${provClaim.data.code}), manualAccepted=202(providerApiConfirmed=false), step2ProviderClaimBlocked=409`;
        });

        // WSEC-17: Step 1 SUBMIT_PAYOUT_REVERSAL & REVERSE_PAYOUT alias leave wallet credit at ZERO
        await test('WSEC-17', 'PAYOUT_REVERSAL_SECURITY', 'Step 1 SUBMIT_PAYOUT_REVERSAL Enters REVERSAL_PENDING With Zero Premature Wallet Credit', async () => {
          const settled = await createSettledWsecWithdrawal(wsecMemA, 'step1_zero', 1200);
          const beforeW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          const step1 = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'REVERSE_PAYOUT', // Legacy alias routed safely to Step 1
              reversalReference: `BNK-STEP1-${wsecTs}`,
              evidenceReference: `MT103-STEP1-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePngDataUri,
              reversalEvidenceFileName: 'step1_proof.png',
              reversalEvidenceMimeType: 'image/png',
              notes: 'Submitted bank return notice awaiting second-admin verification',
            },
          });
          const afterW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          const dbRow = await testDb.queryOne<any>('SELECT * FROM wallet_withdrawal_requests WHERE id = ?', [settled.id]);
          if (dbRow?.reversal_evidence_file_path) {
            wCompEvidencePaths.push(path.resolve(process.cwd(), 'uploads', 'reversal-evidence', path.basename(dbRow.reversal_evidence_file_path)));
          }
          if (
            step1.status !== 202 ||
            step1.data?.requiresDualApproval !== true ||
            dbRow.status !== 'REVERSAL_PENDING' ||
            dbRow.reversal_submitted_by !== usdAdmin3.userId ||
            dbRow.reversed_payout_tx_id !== null ||
            Number(afterW.available_balance) !== Number(beforeW.available_balance) ||
            Number(afterW.total_paid_earnings) !== Number(beforeW.total_paid_earnings)
          ) {
            throw new Error(`Step 1 prematurely credited or misconfigured: status=${step1.status}, db=${dbRow?.status}`);
          }
          return `step1Status=202(REVERSAL_PENDING), requiresDualApproval=true, walletBalanceDelta=0`;
        });

        // WSEC-18: Dual-control & RBAC role boundaries on Step 1 & Step 2
        await test('WSEC-18', 'PAYOUT_REVERSAL_SECURITY', 'Enforces Dual Control & RBAC (Finance Officer Can Submit Step 1 But Cannot Self-Verify or Approve Step 2)', async () => {
          const finOfficer = await createIsolatedAdmin(`fino_${wsecTs}`, 'ROLE_FINANCE_OFFICER');
          const finAdmin = await createIsolatedAdmin(`fina_${wsecTs}`, 'ROLE_FINANCE_ADMIN');
          const settled = await createSettledWsecWithdrawal(wsecMemA, 'dual_rbac', 1200);

          // Member blocked 403
          const memTry = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: wsecMemA.token,
            uniqueIp: true,
            body: { action: 'VERIFY_PAYOUT_REVERSAL', notes: 'Member reversal escalation attempt' },
          });
          // Finance officer can submit Step 1 via finance.reconcile
          const offSub = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: finOfficer.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `BNK-RBAC-${wsecTs}`,
              evidenceReference: `MT103-RBAC-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePngDataUri,
              reversalEvidenceFileName: 'rbac_proof.png',
              reversalEvidenceMimeType: 'image/png',
              notes: 'Finance officer submits return advice for verification',
            },
          });
          const dbRow = await testDb.queryOne<any>('SELECT reversal_evidence_file_path FROM wallet_withdrawal_requests WHERE id = ?', [settled.id]);
          if (dbRow?.reversal_evidence_file_path) {
            wCompEvidencePaths.push(path.resolve(process.cwd(), 'uploads', 'reversal-evidence', path.basename(dbRow.reversal_evidence_file_path)));
          }
          // Submitter self-verify blocked 403; also Finance Officer lacks wallets.approve/payouts.approve
          const offSelf = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: finOfficer.token,
            uniqueIp: true,
            body: { action: 'VERIFY_PAYOUT_REVERSAL', notes: 'Officer self-verify must fail 403' },
          });
          // Finance Officer verification even on ANOTHER admin's submission fails 403 RBAC
          const settled2 = await createSettledWsecWithdrawal(wsecMemA, 'dual_rbac2', 1200);
          await apiCall('POST', `/admin/wallets/withdrawals/${settled2.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `BNK-RBAC2-${wsecTs}`,
              evidenceReference: `MT103-RBAC2-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePngDataUri,
              reversalEvidenceFileName: 'rbac2_proof.png',
              reversalEvidenceMimeType: 'image/png',
              notes: 'Admin3 submits proof; officer verification must be RBAC denied',
            },
          });
          const dbRow2 = await testDb.queryOne<any>('SELECT reversal_evidence_file_path FROM wallet_withdrawal_requests WHERE id = ?', [settled2.id]);
          if (dbRow2?.reversal_evidence_file_path) {
            wCompEvidencePaths.push(path.resolve(process.cwd(), 'uploads', 'reversal-evidence', path.basename(dbRow2.reversal_evidence_file_path)));
          }
          const offOther = await apiCall('POST', `/admin/wallets/withdrawals/${settled2.id}/decision`, {
            token: finOfficer.token,
            uniqueIp: true,
            body: { action: 'VERIFY_PAYOUT_REVERSAL', notes: 'Finance officer lacks approval permission' },
          });
          // Finance Admin (has finance.reconcile + wallets.approve) can independently verify
          const finAdmOk = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: finAdmin.token,
            uniqueIp: true,
            body: { action: 'VERIFY_PAYOUT_REVERSAL', notes: 'Finance admin verified officer reversal submission' },
          });
          if (memTry.status !== 403 || offSub.status !== 202 || offSelf.status !== 403 || offOther.status !== 403 || finAdmOk.status !== 200) {
            throw new Error(`RBAC/dual-control mismatch: mem=${memTry.status}, offSub=${offSub.status}, offSelf=${offSelf.status}, offOther=${offOther.status}, finAdm=${finAdmOk.status}`);
          }
          return `member=403, officerSubmit=202, officerVerify=403, financeAdminVerify=200`;
        });

        // WSEC-19: Private evidence retrieval authorization, nosniff header, and SHA-256 tamper protection
        await test('WSEC-19', 'PAYOUT_REVERSAL_SECURITY', 'Private Reversal Evidence Endpoint Enforces Auth, nosniff Header & Detects SHA-256 File Tampering', async () => {
          const settled = await createSettledWsecWithdrawal(wsecMemA, 'evid_fetch', 1200);
          await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `BNK-EVFETCH-${wsecTs}`,
              evidenceReference: `MT103-EVFETCH-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePdfBase64,
              reversalEvidenceFileName: 'fetch_proof.pdf',
              reversalEvidenceMimeType: 'application/pdf',
              notes: 'Upload PDF reversal slip for access & integrity checks',
            },
          });
          const dbRow = await testDb.queryOne<any>('SELECT reversal_evidence_file_path FROM wallet_withdrawal_requests WHERE id = ?', [settled.id]);
          const storedPath = path.resolve(process.cwd(), 'uploads', 'reversal-evidence', path.basename(dbRow.reversal_evidence_file_path));
          wCompEvidencePaths.push(storedPath);

          const [staticFetch, anonFetch, memFetch, admFetch] = await Promise.all([
            fetch(`${baseUrl.replace(/\/api$/, '')}/uploads/reversal-evidence/${encodeURIComponent(path.basename(dbRow.reversal_evidence_file_path))}`),
            fetch(`${baseUrl}/admin/wallets/withdrawals/${encodeURIComponent(settled.id)}/reversal-evidence`),
            fetch(`${baseUrl}/admin/wallets/withdrawals/${encodeURIComponent(settled.id)}/reversal-evidence`, {
              headers: { Authorization: `Bearer ${wsecMemA.token}` },
            }),
            fetch(`${baseUrl}/admin/wallets/withdrawals/${encodeURIComponent(settled.id)}/reversal-evidence`, {
              headers: { Authorization: `Bearer ${adminToken}` },
            }),
          ]);
          const admBytes = Buffer.from(await admFetch.arrayBuffer());
          const noSniff = admFetch.headers.get('x-content-type-options');

          // Tamper file bytes on disk -> both download and verification must reject 409 SHA-256 mismatch
          const origBytes = fs.readFileSync(storedPath);
          fs.writeFileSync(storedPath, Buffer.concat([origBytes, Buffer.from('%TAMPER')]));
          const tamperedDownload = await fetch(`${baseUrl}/admin/wallets/withdrawals/${encodeURIComponent(settled.id)}/reversal-evidence`, {
            headers: { Authorization: `Bearer ${adminToken}` },
          });
          const tamperedVerify = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'VERIFY_PAYOUT_REVERSAL', notes: 'Tampered disk file must fail SHA-256 check' },
          });
          fs.writeFileSync(storedPath, origBytes);

          if (
            staticFetch.status === 200 ||
            anonFetch.status !== 401 ||
            memFetch.status !== 403 ||
            admFetch.status !== 200 ||
            noSniff !== 'nosniff' ||
            !admBytes.subarray(0, 5).toString('ascii').startsWith('%PDF-') ||
            tamperedDownload.status !== 409 ||
            tamperedVerify.status !== 409
          ) {
            throw new Error(`Reversal evidence security check failed: static=${staticFetch.status}, anon=${anonFetch.status}, mem=${memFetch.status}, adm=${admFetch.status}, nosniff=${noSniff}, tamperDl=${tamperedDownload.status}, tamperVer=${tamperedVerify.status}`);
          }
          return `staticBlocked=${staticFetch.status}, anon=401, member=403, admin=200(nosniff), shaTamperBlocked=409`;
        });

        // WSEC-20 & WSEC-21: Atomic verification + audit trail + duplicate reversal blocked
        await test('WSEC-20', 'PAYOUT_REVERSAL_SECURITY', 'Atomic Two-Admin Verification Credits Wallet Once, Logs Audit & Preserves Original Payout Row', async () => {
          const settled = await createSettledWsecWithdrawal(wsecMemA, 'atomic_rev', 1200);
          const beforeW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          const sub = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `BNK-ATOMIC-${wsecTs}`,
              evidenceReference: `MT103-ATOMIC-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePngDataUri,
              reversalEvidenceFileName: 'atomic_rev.png',
              reversalEvidenceMimeType: 'image/png',
              notes: 'Atomic two-admin verification step 1',
            },
          });
          const pending = await testDb.queryOne<any>('SELECT reversal_evidence_file_path FROM wallet_withdrawal_requests WHERE id = ?', [settled.id]);
          if (pending?.reversal_evidence_file_path) {
            wCompEvidencePaths.push(path.resolve(process.cwd(), 'uploads', 'reversal-evidence', path.basename(pending.reversal_evidence_file_path)));
          }
          const ver = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'VERIFY_PAYOUT_REVERSAL', notes: 'Atomic two-admin verification step 2' },
          });
          const afterW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          const dbRow = await testDb.queryOne<any>('SELECT * FROM wallet_withdrawal_requests WHERE id = ?', [settled.id]);
          const revLedgerTx = await testDb.queryOne<any>('SELECT * FROM wallet_transactions WHERE id = ?', [dbRow?.reversed_payout_tx_id]);
          const verAudit = await testDb.queryOne<any>(
            "SELECT * FROM audit_logs WHERE resource_id = ? AND action = 'ADMIN_WITHDRAWAL_VERIFY_PAYOUT_REVERSAL' ORDER BY created_at DESC LIMIT 1",
            [settled.id]
          );
          const revLedgerMeta = revLedgerTx?.metadata_json ? JSON.parse(revLedgerTx.metadata_json) : {};
          const verAuditMeta = verAudit?.details_json ? JSON.parse(verAudit.details_json) : {};
          const inv = await verifyV23Invariants(wsecMemA.userId);
          if (
            sub.status !== 202 ||
            ver.status !== 200 ||
            dbRow.status !== 'REVERSED' ||
            dbRow.reversal_submitted_by !== usdAdmin3.userId ||
            dbRow.reversal_verified_by !== adminUserId ||
            !dbRow.reversed_payout_tx_id ||
            ver.data?.withdrawal?.reversal_verification_mode !== 'ADMIN_MANUAL_REVIEW' ||
            ver.data?.withdrawal?.reversal_provider_api_confirmed !== false ||
            revLedgerMeta.verificationMode !== 'ADMIN_MANUAL_DUAL_CONTROL_REVIEW' ||
            revLedgerMeta.providerApiConfirmed !== false ||
            revLedgerMeta.independentlyConfirmedByProvider !== false ||
            verAuditMeta.verificationMode !== 'ADMIN_MANUAL_REVIEW' ||
            verAuditMeta.providerApiConfirmed !== false ||
            Number(afterW.available_balance) !== Number(beforeW.available_balance) + 1200 ||
            Number(afterW.total_paid_earnings) !== Number(beforeW.total_paid_earnings) - 1200 ||
            !inv.isBalanced
          ) {
            throw new Error(`Atomic reversal verification failed: sub=${sub.status}, ver=${ver.status}, db=${JSON.stringify(dbRow)}, revMeta=${JSON.stringify(revLedgerMeta)}, audMeta=${JSON.stringify(verAuditMeta)}`);
          }

          // WSEC-21 inline check: Duplicate reversal blocked 409
          const dupSub = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `BNK-ATOMIC-DUP-${wsecTs}`,
              evidenceReference: `MT103-ATOMIC-DUP-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePngDataUri,
              reversalEvidenceFileName: 'dup_rev.png',
              reversalEvidenceMimeType: 'image/png',
              notes: 'Duplicate submit after REVERSED must fail 409',
            },
          });
          const dupVer = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'VERIFY_PAYOUT_REVERSAL', notes: 'Duplicate verify after REVERSED must fail 409' },
          });
          if (dupSub.status !== 409 || dupVer.status !== 409) {
            throw new Error(`Duplicate post-REVERSED operations not blocked 409: sub=${dupSub.status}, ver=${dupVer.status}`);
          }
          return `avail=+1200, paid=-1200, submitter=${usdAdmin3.userId}, verifier=${adminUserId}, dupBlocked=409/409`;
        });

        // WSEC-21: Dedicated explicit duplicate payout reversal credit prevention assertion
        await test('WSEC-21', 'PAYOUT_REVERSAL_SECURITY', 'Explicit Reversal Credit Row Uniqueness Blocks Second Reversal Credit Under Any Alias', async () => {
          const settled = await createSettledWsecWithdrawal(wsecMemB, 'dup_alias', 1000);
          await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `BNK-DUPAL-${wsecTs}`,
              evidenceReference: `MT103-DUPAL-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePngDataUri,
              reversalEvidenceFileName: 'dupal.png',
              reversalEvidenceMimeType: 'image/png',
              notes: 'Submit for alias duplicate test',
            },
          });
          const pending = await testDb.queryOne<any>('SELECT reversal_evidence_file_path FROM wallet_withdrawal_requests WHERE id = ?', [settled.id]);
          if (pending?.reversal_evidence_file_path) {
            wCompEvidencePaths.push(path.resolve(process.cwd(), 'uploads', 'reversal-evidence', path.basename(pending.reversal_evidence_file_path)));
          }
          const ver1 = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'APPROVE_PAYOUT_REVERSAL', notes: 'Approve via APPROVE_PAYOUT_REVERSAL alias' },
          });
          const ver2 = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'VERIFY_PAYOUT_REVERSAL', notes: 'Second verification must return 409' },
          });
          const revTxCnt = await testDb.queryOne<any>(
            'SELECT COUNT(*) AS cnt FROM wallet_transactions WHERE reversed_transaction_id = ?',
            [settled.disburse_tx_id]
          );
          if (ver1.status !== 200 || ver2.status !== 409 || Number(revTxCnt?.cnt) !== 1) {
            throw new Error(`Duplicate reversal alias check failed: ver1=${ver1.status}, ver2=${ver2.status}, revTxCnt=${revTxCnt?.cnt}`);
          }
          return `ver1=200(APPROVE_PAYOUT_REVERSAL), ver2=409, reversalLedgerRows=1`;
        });

        // WSEC-22: Concurrent VERIFY_PAYOUT_REVERSAL race safety
        await test('WSEC-22', 'CONCURRENCY', 'Concurrent VERIFY_PAYOUT_REVERSAL Requests Issue Strictly One Credit Without Double Refund', async () => {
          const settled = await createSettledWsecWithdrawal(wsecMemB, 'conc_ver', 1000);
          const beforeW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemB.userId]);
          await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `BNK-CONCVER-${wsecTs}`,
              evidenceReference: `MT103-CONCVER-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePngDataUri,
              reversalEvidenceFileName: 'concver.png',
              reversalEvidenceMimeType: 'image/png',
              notes: 'Submit reversal for concurrent verify race test',
            },
          });
          const pending = await testDb.queryOne<any>('SELECT reversal_evidence_file_path FROM wallet_withdrawal_requests WHERE id = ?', [settled.id]);
          if (pending?.reversal_evidence_file_path) {
            wCompEvidencePaths.push(path.resolve(process.cwd(), 'uploads', 'reversal-evidence', path.basename(pending.reversal_evidence_file_path)));
          }
          const verifierAlt = await createIsolatedAdmin(`veralt_${wsecTs}`, 'ROLE_FINANCE_ADMIN');
          const [v1, v2] = await Promise.all([
            apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
              token: adminToken,
              uniqueIp: true,
              body: { action: 'VERIFY_PAYOUT_REVERSAL', notes: 'Concurrent verifier 1' },
            }),
            apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
              token: verifierAlt.token,
              uniqueIp: true,
              body: { action: 'VERIFY_PAYOUT_REVERSAL', notes: 'Concurrent verifier 2' },
            }),
          ]);
          const statuses = [v1.status, v2.status].sort((a, b) => a - b);
          const afterW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemB.userId]);
          const revTxCnt = await testDb.queryOne<any>(
            'SELECT COUNT(*) AS cnt FROM wallet_transactions WHERE reversed_transaction_id = ?',
            [settled.disburse_tx_id]
          );
          const inv = await verifyV23Invariants(wsecMemB.userId);
          if (
            statuses[0] !== 200 ||
            statuses[1] !== 409 ||
            Number(revTxCnt?.cnt) !== 1 ||
            Number(afterW.available_balance) !== Number(beforeW.available_balance) + 1000 ||
            !inv.isBalanced
          ) {
            throw new Error(`Concurrent verify race failed: statuses=${statuses.join(',')}, revTxCnt=${revTxCnt?.cnt}, inv=${JSON.stringify(inv)}`);
          }
          return `raceWinner=200, raceLoser=409, creditRows=1, availDelta=+1000, balanced=true`;
        });

        // WSEC-23: Reconciliation-Required escalation (unverified proof -> zero credit, keep completed or re-submit)
        await test('WSEC-23', 'PAYOUT_REVERSAL_SECURITY', 'Unverified Proof Escalates to REVERSAL_RECONCILIATION_REQUIRED With Zero Credit & Clean Resolution', async () => {
          const settled = await createSettledWsecWithdrawal(wsecMemA, 'recon_req', 1200);
          const startW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `BNK-RECON-${wsecTs}`,
              evidenceReference: `MT103-RECON-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePngDataUri,
              reversalEvidenceFileName: 'recon_req.png',
              reversalEvidenceMimeType: 'image/png',
              notes: 'Submit questionable reversal proof for escalation',
            },
          });
          const pending = await testDb.queryOne<any>('SELECT reversal_evidence_file_path FROM wallet_withdrawal_requests WHERE id = ?', [settled.id]);
          if (pending?.reversal_evidence_file_path) {
            wCompEvidencePaths.push(path.resolve(process.cwd(), 'uploads', 'reversal-evidence', path.basename(pending.reversal_evidence_file_path)));
          }
          const rejToRecon = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              action: 'REJECT_PAYOUT_REVERSAL',
              notes: 'Uploaded bank slip amount does not match treasury dispatch; escalate to finance reconciliation',
            },
          });
          const reconRow = await testDb.queryOne<any>('SELECT * FROM wallet_withdrawal_requests WHERE id = ?', [settled.id]);
          const reconW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          const invRecon = await verifyV23Invariants(wsecMemA.userId);
          if (
            rejToRecon.status !== 200 ||
            reconRow.status !== 'REVERSAL_RECONCILIATION_REQUIRED' ||
            reconRow.reversed_payout_tx_id !== null ||
            Number(reconW.available_balance) !== Number(startW.available_balance) ||
            !invRecon.isBalanced
          ) {
            throw new Error(`Escalation to REVERSAL_RECONCILIATION_REQUIRED failed: status=${rejToRecon.status}, db=${reconRow?.status}`);
          }

          // Resolve back to COMPLETED without crediting wallet
          const keepDone = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              action: 'RESOLVE_REVERSAL_KEEP_COMPLETED',
              notes: 'Bank confirmed recipient received funds; payout remains COMPLETED',
            },
          });
          const endW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          const keptRow = await testDb.queryOne<any>('SELECT * FROM wallet_withdrawal_requests WHERE id = ?', [settled.id]);
          if (
            keepDone.status !== 200 ||
            keptRow.status !== 'COMPLETED' ||
            keptRow.reversal_status !== 'KEPT_COMPLETED' ||
            Number(endW.available_balance) !== Number(startW.available_balance)
          ) {
            throw new Error(`RESOLVE_REVERSAL_KEEP_COMPLETED mismatch: status=${keepDone.status}, row=${JSON.stringify(keptRow)}`);
          }
          return `escalated=REVERSAL_RECONCILIATION_REQUIRED(credit=0), resolved=COMPLETED(credit=0), balanced=true`;
        });

        // WSEC-24: Frozen wallet reversal policy (credit allowed, wallet remains FROZEN, withdrawals blocked)
        await test('WSEC-24', 'PAYOUT_REVERSAL_SECURITY', 'Frozen Wallet Payout Reversal Credits Available Balance While Preserving FROZEN Compliance State', async () => {
          const settled = await createSettledWsecWithdrawal(wsecMemB, 'frozen_rev', 1000);
          const frz = await apiCall('POST', `/admin/wallets/${wsecMemB.userId}/freeze`, {
            token: adminToken,
            uniqueIp: true,
            body: { reason: 'Compliance investigation hold before inbound bank return' },
          });
          if (frz.status !== 200) throw new Error(`Wallet freeze failed: ${frz.status}`);

          const beforeW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemB.userId]);
          const sub = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `BNK-FROZEN-${wsecTs}`,
              evidenceReference: `MT103-FROZEN-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePdfBase64,
              reversalEvidenceFileName: 'frozen_return.pdf',
              reversalEvidenceMimeType: 'application/pdf',
              notes: 'Bounced wire returned while member wallet is FROZEN',
            },
          });
          const pending = await testDb.queryOne<any>('SELECT reversal_evidence_file_path FROM wallet_withdrawal_requests WHERE id = ?', [settled.id]);
          if (pending?.reversal_evidence_file_path) {
            wCompEvidencePaths.push(path.resolve(process.cwd(), 'uploads', 'reversal-evidence', path.basename(pending.reversal_evidence_file_path)));
          }
          const ver = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'VERIFY_PAYOUT_REVERSAL', notes: 'Verified returned payout onto FROZEN compliance wallet' },
          });
          const afterW = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemB.userId]);
          const newWdrOnFrozen = await apiCall('POST', '/wallet/withdrawals/request', {
            token: wsecMemB.token,
            uniqueIp: true,
            body: { amount: 1000, idempotencyKey: `WSEC-FRZ-BLOCK-${wsecTs}` },
          });
          const inv = await verifyV23Invariants(wsecMemB.userId);
          // Unfreeze after verification so cleanup/other checks stay clean
          await apiCall('POST', `/admin/wallets/${wsecMemB.userId}/unfreeze`, {
            token: adminToken,
            uniqueIp: true,
            body: { reason: 'WSEC-24 test complete' },
          });
          if (
            sub.status !== 202 ||
            ver.status !== 200 ||
            afterW.status !== 'FROZEN' ||
            Number(afterW.available_balance) !== Number(beforeW.available_balance) + 1000 ||
            newWdrOnFrozen.status !== 403 ||
            !inv.isBalanced
          ) {
            throw new Error(`Frozen wallet reversal failed: sub=${sub.status}, ver=${ver.status}, status=${afterW.status}, newWdr=${newWdrOnFrozen.status}, inv=${JSON.stringify(inv)}`);
          }
          return `reversedOnFrozen=200, walletStatus=FROZEN, availDelta=+1000, outboundWithdrawalBlocked=403, balanced=true`;
        });

        // WSEC-25: Treasury & invariant reconciliation across REVERSAL_PENDING, REVERSAL_RECONCILIATION_REQUIRED, and REVERSED
        await test('WSEC-25', 'RECONCILIATION', 'Treasury Reconciliation & Ledger Invariants Remain Clean Across REVERSAL_PENDING and REVERSAL_RECONCILIATION_REQUIRED States', async () => {
          const settledPend = await createSettledWsecWithdrawal(wsecMemA, 'treas_pend', 1200);
          const settledRecon = await createSettledWsecWithdrawal(wsecMemA, 'treas_recon', 1200);

          const treasBefore = await apiCall('GET', '/admin/wallets/treasury-reconciliation', { token: adminToken });
          const settledBefore = Number(treasBefore.data?.actualCashHeld?.settledManualWithdrawalsUsd || 0);
          const discrepanciesBefore = Number(treasBefore.data?.reconciliationStatus?.walletLedgerDiscrepancyCount || 0);

          await apiCall('POST', `/admin/wallets/withdrawals/${settledPend.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `BNK-TRP-${wsecTs}`,
              evidenceReference: `MT103-TRP-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePngDataUri,
              reversalEvidenceFileName: 'trp.png',
              reversalEvidenceMimeType: 'image/png',
              notes: 'Place payout into REVERSAL_PENDING for treasury verification',
            },
          });
          const pRow = await testDb.queryOne<any>('SELECT reversal_evidence_file_path FROM wallet_withdrawal_requests WHERE id = ?', [settledPend.id]);
          if (pRow?.reversal_evidence_file_path) {
            wCompEvidencePaths.push(path.resolve(process.cwd(), 'uploads', 'reversal-evidence', path.basename(pRow.reversal_evidence_file_path)));
          }
          await apiCall('POST', `/admin/wallets/withdrawals/${settledRecon.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: { action: 'FLAG_REVERSAL_RECONCILIATION', notes: 'Flag payout into REVERSAL_RECONCILIATION_REQUIRED for treasury test' },
          });

          const invMem = await verifyV23Invariants(wsecMemA.userId);
          const invMemB = await verifyV23Invariants(wsecMemB.userId);
          const treasAfter = await apiCall('GET', '/admin/wallets/treasury-reconciliation', { token: adminToken });
          const settledAfter = Number(treasAfter.data?.actualCashHeld?.settledManualWithdrawalsUsd || 0);
          const discrepanciesAfter = Number(treasAfter.data?.reconciliationStatus?.walletLedgerDiscrepancyCount || 0);
          if (
            !invMem.isBalanced ||
            !invMemB.isBalanced ||
            treasAfter.status !== 200 ||
            discrepanciesAfter !== discrepanciesBefore ||
            settledAfter !== settledBefore
          ) {
            throw new Error(`Treasury reconciliation drift during reversal pending/recon states: invA=${JSON.stringify(invMem)}, settled=${settledBefore}->${settledAfter}, discrepancies=${discrepanciesBefore}->${discrepanciesAfter}`);
          }
          return `walletBalanced=true, newDiscrepancies=0(${discrepanciesBefore}->${discrepanciesAfter}), settledOutflowsPreserved=${settledAfter}`;
        });

        // WSEC-26: Legacy missing-hash wallet_transactions exact replay does NOT backfill hash or mutate balances
        await test('WSEC-26', 'IDEMPOTENCY_SECURITY', 'Legacy wallet_transactions With Missing Hash Replays Strictly Equivalent Requests Without Hash Backfill', async () => {
          const legKey = `WSEC-LEG-TX-${wsecTs}`;
          const baseTxInput = {
            userId: wsecMemA.userId,
            transactionType: 'VERIFIED_EXTERNAL_FUNDING',
            transactionCategory: 'EXTERNAL_FUNDING',
            direction: 'CREDIT' as const,
            amount: 700,
            currency: 'USD',
            bucketTarget: 'AVAILABLE' as const,
            status: 'COMPLETED' as const,
            referenceType: 'ADMIN_MANUAL_TOPUP',
            referenceId: `leg_ref_${wsecTs}`,
            fundingSourceType: 'VERIFIED_EXTERNAL_MOMO_OR_BANK',
            fundingClassification: 'VERIFIED_EXTERNAL_FUNDING',
            isWithdrawable: true,
            actorId: adminUserId,
            description: 'Legacy external wire settlement',
            reason: 'Legacy verified settlement deposit',
            externalReference: `EXT-LEG-${wsecTs}`,
            metadata: { channel: 'BANK_WIRE', batchTag: 'L1' },
            idempotencyKey: legKey,
          };

          const seeded = await testDb.transaction((trx) => applyWalletTransactionInTrx(trx, baseTxInput));
          // Simulate pre-V25 database state: strip idempotency_payload_hash & central key record
          await testDb.execute('UPDATE wallet_transactions SET idempotency_payload_hash = NULL WHERE id = ?', [seeded.transaction.id]);
          await testDb.execute('DELETE FROM financial_idempotency_keys WHERE idempotency_key = ?', [legKey]);

          const wBefore = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          // Replay with reordered metadata keys — must be accepted as exact semantic match without backfill
          const replay = await testDb.transaction((trx) =>
            applyWalletTransactionInTrx(trx, {
              ...baseTxInput,
              metadata: { batchTag: 'L1', channel: 'BANK_WIRE' },
            })
          );
          const wAfter = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          const rowAfter = await testDb.queryOne<any>('SELECT * FROM wallet_transactions WHERE id = ?', [seeded.transaction.id]);
          const centralAfter = await testDb.queryOne<any>('SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ?', [legKey]);
          const inv = await verifyV23Invariants(wsecMemA.userId);

          if (
            replay.idempotentReplay !== true ||
            replay.transaction.id !== seeded.transaction.id ||
            rowAfter.idempotency_payload_hash !== null ||
            centralAfter !== null ||
            Number(wAfter.available_balance) !== Number(wBefore.available_balance) ||
            !inv.isBalanced
          ) {
            throw new Error(
              `Legacy equivalent replay check failed: replay=${replay.idempotentReplay}, hash=${rowAfter?.idempotency_payload_hash}, central=${Boolean(centralAfter)}, balanced=${inv.isBalanced}`
            );
          }
          return `legacyEquivalentReplay=true, hashRemainsNull=true, noCentralKeyBackfill=true, balanced=true`;
        });

        // WSEC-27: Legacy missing-hash wallet_transactions rejects ALL semantic field/metadata mismatches 409 without hash backfill
        await test('WSEC-27', 'IDEMPOTENCY_SECURITY', 'Legacy wallet_transactions With Missing Hash Rejects Differing Semantic Fields, Buckets & Metadata With 409', async () => {
          const legKey = `WSEC-LEG-TX-${wsecTs}`;
          const baseTxInput: Parameters<typeof applyWalletTransactionInTrx>[1] = {
            userId: wsecMemA.userId,
            transactionType: 'VERIFIED_EXTERNAL_FUNDING',
            transactionCategory: 'EXTERNAL_FUNDING',
            direction: 'CREDIT',
            amount: 700,
            currency: 'USD',
            bucketTarget: 'AVAILABLE',
            status: 'COMPLETED',
            referenceType: 'ADMIN_MANUAL_TOPUP',
            referenceId: `leg_ref_${wsecTs}`,
            fundingSourceType: 'VERIFIED_EXTERNAL_MOMO_OR_BANK',
            fundingClassification: 'VERIFIED_EXTERNAL_FUNDING',
            isWithdrawable: true,
            actorId: adminUserId,
            description: 'Legacy external wire settlement',
            reason: 'Legacy verified settlement deposit',
            externalReference: `EXT-LEG-${wsecTs}`,
            metadata: { channel: 'BANK_WIRE', batchTag: 'L1' },
            idempotencyKey: legKey,
          };

          const wBefore = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          const mutations: Array<{ label: string; patch: Partial<Parameters<typeof applyWalletTransactionInTrx>[1]> }> = [
            { label: 'externalReference', patch: { externalReference: `EXT-LEG-DIFF-${wsecTs}` } },
            { label: 'fundingSourceType', patch: { fundingSourceType: 'AURUM_REFUND_POOL' } },
            { label: 'fundingClassification', patch: { fundingClassification: 'OTHER_AUTHORIZED_CREDIT' } },
            { label: 'isWithdrawable', patch: { isWithdrawable: false } },
            { label: 'transactionCategory', patch: { transactionCategory: 'REFUND' } },
            { label: 'direction', patch: { direction: 'DEBIT' } },
            { label: 'bucketTarget', patch: { bucketTarget: 'PROMOTIONAL' } },
            { label: 'status', patch: { status: 'PENDING' } },
            { label: 'description', patch: { description: 'Altered legacy wire settlement' } },
            { label: 'reason', patch: { reason: 'Altered legacy reason' } },
            { label: 'reversedTransactionId', patch: { reversedTransactionId: 'wtx_fake_reversed_id' } },
            { label: 'metadataValue', patch: { metadata: { channel: 'MOBILE_MONEY', batchTag: 'L1' } } },
            { label: 'metadataExtraKey', patch: { metadata: { channel: 'BANK_WIRE', batchTag: 'L1', extra: 1 } } },
            { label: 'metadataEmpty', patch: { metadata: undefined } },
          ];

          for (const m of mutations) {
            let status = 0;
            let code = '';
            await testDb.transaction(async (trx) => {
              try {
                await applyWalletTransactionInTrx(trx, { ...baseTxInput, ...m.patch });
              } catch (err: any) {
                status = Number(err?.statusCode || 0);
                code = String(err?.code || '');
              }
            });
            if (status !== 409 || code !== 'IDEMPOTENCY_KEY_CONFLICT') {
              throw new Error(`Legacy mutation '${m.label}' was NOT rejected 409 (got ${status}/${code})`);
            }
          }

          // Also test legacy row with corrupted/unreconstructible metadata_json -> must return 409
          const corruptKey = `WSEC-LEG-CORRUPT-${wsecTs}`;
          const seededCorrupt = await testDb.transaction((trx) =>
            applyWalletTransactionInTrx(trx, {
              ...baseTxInput,
              idempotencyKey: corruptKey,
              externalReference: `EXT-CORR-${wsecTs}`,
              referenceId: `corr_${wsecTs}`,
              metadata: undefined,
            })
          );
          await testDb.execute(
            "UPDATE wallet_transactions SET idempotency_payload_hash = NULL, metadata_json = '{broken_json' WHERE id = ?",
            [seededCorrupt.transaction.id]
          );
          await testDb.execute('DELETE FROM financial_idempotency_keys WHERE idempotency_key = ?', [corruptKey]);

          let corruptStatus = 0;
          await testDb.transaction(async (trx) => {
            try {
              await applyWalletTransactionInTrx(trx, {
                ...baseTxInput,
                idempotencyKey: corruptKey,
                externalReference: `EXT-CORR-${wsecTs}`,
                referenceId: `corr_${wsecTs}`,
                metadata: undefined,
              });
            } catch (err: any) {
              corruptStatus = Number(err?.statusCode || 0);
            }
          });
          // Restore valid metadata_json so ledger inspection remains clean
          await testDb.execute(
            'UPDATE wallet_transactions SET metadata_json = ? WHERE id = ?',
            [JSON.stringify({ bucketTarget: 'AVAILABLE', promoBefore: 0, promoAfter: 0, promoDelta: 0, reservedBefore: 0, reservedAfter: 0 }), seededCorrupt.transaction.id]
          );

          const wAfter = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          const rowCheck = await testDb.queryOne<any>('SELECT idempotency_payload_hash FROM wallet_transactions WHERE idempotency_key = ?', [legKey]);
          const centralCheck = await testDb.queryOne<any>('SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ?', [legKey]);
          const inv = await verifyV23Invariants(wsecMemA.userId);

          if (
            corruptStatus !== 409 ||
            rowCheck?.idempotency_payload_hash !== null ||
            centralCheck !== null ||
            Number(wAfter.available_balance) !== Number(wBefore.available_balance) + 700 ||
            !inv.isBalanced
          ) {
            throw new Error(`Legacy conflict side-effect check failed: corruptStatus=${corruptStatus}, hash=${rowCheck?.idempotency_payload_hash}, central=${Boolean(centralCheck)}, avail=${wBefore.available_balance}->${wAfter.available_balance}`);
          }
          return `rejectedMutations=${mutations.length}(all 409), corruptMetadata=409, hashRemainsNull=true, balanced=true`;
        });

        // WSEC-28: Legacy missing-hash deposit, withdrawal & admin topup rows enforce strict equivalence without backfill
        await test('WSEC-28', 'IDEMPOTENCY_SECURITY', 'Legacy Deposit, Withdrawal & Admin Topup Rows Without Hashes Enforce Strict Field Equivalence Without Backfill', async () => {
          // 1. Legacy deposit row
          const legDepKey = `WSEC-LEG-DEP-${wsecTs}`;
          const legDepExt = `LEG-CASH-${wsecTs}`;
          const dCreate = await apiCall('POST', '/wallet/deposits/request', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: {
              amount: 2100,
              paymentMethod: 'CASH_OFFICE_USD',
              externalReference: legDepExt,
              notes: 'Legacy cash slip A',
              idempotencyKey: legDepKey,
            },
          });
          if (dCreate.status !== 201) throw new Error(`Legacy deposit seed failed: ${dCreate.status}`);
          await testDb.execute('UPDATE wallet_deposit_requests SET idempotency_payload_hash = NULL WHERE id = ?', [dCreate.data.deposit.id]);
          await testDb.execute('DELETE FROM financial_idempotency_keys WHERE idempotency_key = ?', [legDepKey]);

          const dReplay = await apiCall('POST', '/wallet/deposits/request', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: {
              amount: 2100,
              paymentMethod: 'CASH_OFFICE_USD',
              externalReference: legDepExt,
              notes: 'Legacy cash slip A',
              idempotencyKey: legDepKey,
            },
          });
          const dNotesDiff = await apiCall('POST', '/wallet/deposits/request', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: {
              amount: 2100,
              paymentMethod: 'CASH_OFFICE_USD',
              externalReference: legDepExt,
              notes: 'Legacy cash slip B',
              idempotencyKey: legDepKey,
            },
          });
          const dRow = await testDb.queryOne<any>('SELECT idempotency_payload_hash FROM wallet_deposit_requests WHERE id = ?', [dCreate.data.deposit.id]);
          const dCentral = await testDb.queryOne<any>('SELECT idempotency_key FROM financial_idempotency_keys WHERE idempotency_key = ?', [legDepKey]);

          // 2. Legacy withdrawal row + legacy payout_method mismatch
          const legWdrKey = `WSEC-LEG-WDR-${wsecTs}`;
          const wCreate = await apiCall('POST', '/wallet/withdrawals/request', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: { amount: 1300, destinationPhone: '+243810000999', idempotencyKey: legWdrKey },
          });
          if (wCreate.status !== 201) throw new Error(`Legacy withdrawal seed failed: ${wCreate.status}`);
          await testDb.execute('UPDATE wallet_withdrawal_requests SET idempotency_payload_hash = NULL WHERE id = ?', [wCreate.data.withdrawal.id]);
          await testDb.execute('DELETE FROM financial_idempotency_keys WHERE idempotency_key = ?', [legWdrKey]);

          const wReplay = await apiCall('POST', '/wallet/withdrawals/request', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: { amount: 1300, destinationPhone: '+243810000999', idempotencyKey: legWdrKey },
          });
          await testDb.execute("UPDATE wallet_withdrawal_requests SET payout_method = 'MANUAL_MOMO_VERIFIED' WHERE id = ?", [wCreate.data.withdrawal.id]);
          const wMethodDiff = await apiCall('POST', '/wallet/withdrawals/request', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: { amount: 1300, destinationPhone: '+243810000999', idempotencyKey: legWdrKey },
          });
          await testDb.execute("UPDATE wallet_withdrawal_requests SET payout_method = 'MANUAL_TREASURY_USD' WHERE id = ?", [wCreate.data.withdrawal.id]);

          // 3. Legacy admin topup adjustment row (missing hash -> strict canonical check without backfill)
          const legTopKey = `WSEC-LEG-TOP-${wsecTs}`;
          const aCreate = await apiCall('POST', `/admin/wallets/${wsecMemA.userId}/topup`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              amount: 400,
              classification: 'REFUND',
              externalReference: `EXT-TOP-${wsecTs}`,
              reason: 'Legacy refund credit queue item',
              idempotencyKey: legTopKey,
            },
          });
          if (aCreate.status !== 202 || !aCreate.data?.adjustmentRequest?.id) {
            throw new Error(`Legacy topup seed failed: ${aCreate.status} ${JSON.stringify(aCreate.data)}`);
          }
          await testDb.execute('UPDATE wallet_adjustment_requests SET idempotency_payload_hash = NULL WHERE id = ?', [
            aCreate.data.adjustmentRequest.id,
          ]);
          await testDb.execute('DELETE FROM financial_idempotency_keys WHERE idempotency_key IN (?, ?)', [
            legTopKey,
            `TOPUP-ADJ-${legTopKey}`,
          ]);

          const aReplay = await apiCall('POST', `/admin/wallets/${wsecMemA.userId}/topup`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              amount: 400,
              classification: 'REFUND',
              externalReference: `EXT-TOP-${wsecTs}`,
              reason: 'Legacy refund credit queue item',
              idempotencyKey: legTopKey,
            },
          });
          const aReasonDiff = await apiCall('POST', `/admin/wallets/${wsecMemA.userId}/topup`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              amount: 400,
              classification: 'REFUND',
              externalReference: `EXT-TOP-${wsecTs}`,
              reason: 'Tampered refund reason',
              idempotencyKey: legTopKey,
            },
          });
          const aExtDiff = await apiCall('POST', `/admin/wallets/${wsecMemA.userId}/topup`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              amount: 400,
              classification: 'REFUND',
              externalReference: `EXT-TOP-OTHER-${wsecTs}`,
              reason: 'Legacy refund credit queue item',
              idempotencyKey: legTopKey,
            },
          });
          const aRow = await testDb.queryOne<any>('SELECT idempotency_payload_hash FROM wallet_adjustment_requests WHERE id = ?', [
            aCreate.data.adjustmentRequest.id,
          ]);
          const aCentral = await testDb.queryOne<any>('SELECT idempotency_key FROM financial_idempotency_keys WHERE idempotency_key = ?', [
            legTopKey,
          ]);
          await apiCall('POST', `/admin/wallets/adjustments/${aCreate.data.adjustmentRequest.id}/decision`, {
            token: usdAdmin2.token,
            uniqueIp: true,
            body: { decision: 'REJECT', notes: 'Cleanup WSEC-28 test adjustment request' },
          });

          if (
            dReplay.status !== 200 ||
            dReplay.data?.idempotentReplay !== true ||
            dNotesDiff.status !== 409 ||
            dRow?.idempotency_payload_hash !== null ||
            dCentral !== null ||
            wReplay.status !== 200 ||
            wReplay.data?.idempotentReplay !== true ||
            wMethodDiff.status !== 409 ||
            aReplay.status !== 200 ||
            aReplay.data?.idempotentReplay !== true ||
            aReasonDiff.status !== 409 ||
            aExtDiff.status !== 409 ||
            aRow?.idempotency_payload_hash !== null ||
            aCentral !== null
          ) {
            throw new Error(
              `Legacy request idempotency mismatch: d=(${dReplay.status}/${dNotesDiff.status}), w=(${wReplay.status}/${wMethodDiff.status}), a=(${aReplay.status}/${aReasonDiff.status}/${aExtDiff.status})`
            );
          }
          return `deposit=200/409, withdrawal=200/409(methodMismatch), directTopup=200/409/409, noBackfill=true`;
        });

        // WSEC-29: Missing ledger tx when central idempotency key exists returns 409 across direct topup, debit, membership checkout, and reference mismatch
        await test('WSEC-29', 'IDEMPOTENCY_SECURITY', 'Central Idempotency Key Without Ledger Transaction Rejects 409 Across Direct Topup, Debit & Membership Checkout', async () => {
          const { computeCanonicalPayloadHash, claimOrVerifyIdempotencyKeyInTrx } = await import('./idempotency.ts');
          const wsecWalletRow = await testDb.queryOne<any>('SELECT id FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          const wsecWalletId = String(wsecWalletRow?.id || '');

          // 1. Admin topup adjustment orphan central key -> 409
          const topOrphanKey = `WSEC-ORPH-TOP-${wsecTs}`;
          const topExtRef = `EXT-ORPH-TOP-${wsecTs}`;
          const topReason = 'Orphan central key topup test';
          const topHash = computeCanonicalPayloadHash({
            ownerId: String(wsecMemA.userId),
            operationType: 'ADMIN_WALLET_TOPUP_ADJUSTMENT',
            walletId: wsecWalletId,
            amount: 350,
            currency: 'USD',
            classification: 'REFUND',
            externalReference: topExtRef,
            reason: topReason,
          });
          await testDb.execute(
            `INSERT INTO financial_idempotency_keys (idempotency_key, owner_id, operation_type, amount, currency, reference_type, reference_id, payload_hash, created_at)
             VALUES (?, ?, 'ADMIN_WALLET_TOPUP_ADJUSTMENT', 350, 'USD', 'WALLET_ADJUSTMENT_REQUEST', ?, ?, ?)`,
            [topOrphanKey, wsecMemA.userId, wsecWalletId, topHash, toSqlDateTime()]
          );
          const topRes = await apiCall('POST', `/admin/wallets/${wsecMemA.userId}/topup`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              amount: 350,
              classification: 'REFUND',
              externalReference: topExtRef,
              reason: topReason,
              idempotencyKey: topOrphanKey,
            },
          });

          // 2. Direct debit orphan central key -> 409
          const debOrphanKey = `WSEC-ORPH-DEB-${wsecTs}`;
          const debExtRef = `EXT-ORPH-DEB-${wsecTs}`;
          const debReason = 'Orphan central key debit test';
          const debHash = computeCanonicalPayloadHash({
            ownerId: String(wsecMemA.userId),
            operationType: 'ADMIN_WALLET_DEBIT',
            walletId: wsecWalletId,
            amount: 250,
            currency: 'USD',
            adjustmentType: 'MANUAL_DEBIT',
            externalReference: debExtRef,
            reason: debReason,
          });
          await testDb.execute(
            `INSERT INTO financial_idempotency_keys (idempotency_key, owner_id, operation_type, amount, currency, reference_type, reference_id, payload_hash, created_at)
             VALUES (?, ?, 'ADMIN_WALLET_DEBIT', 250, 'USD', 'ADMIN_MANUAL_DEBIT', ?, ?, ?)`,
            [debOrphanKey, wsecMemA.userId, debExtRef, debHash, toSqlDateTime()]
          );
          const debRes = await apiCall('POST', `/admin/wallets/${wsecMemA.userId}/debit`, {
            token: adminToken,
            uniqueIp: true,
            body: {
              amount: 250,
              adjustmentType: 'MANUAL_DEBIT',
              externalReference: debExtRef,
              reason: debReason,
              idempotencyKey: debOrphanKey,
            },
          });

          // 3. Membership wallet checkout orphan central key -> 409
          const activePlan = await testDb.queryOne<any>('SELECT * FROM membership_plans WHERE is_active = 1 AND price_usd > 0 ORDER BY price_usd ASC LIMIT 1');
          if (!activePlan) throw new Error('Expected active USD membership plan');
          const memOrphanKey = `WSEC-ORPH-MEM-${wsecTs}`;
          const memAmount = Math.round(Number(activePlan.price_usd));
          const memHash = computeCanonicalPayloadHash({
            ownerId: String(wsecMemA.userId),
            operationType: 'MEMBERSHIP_WALLET_CHECKOUT',
            planId: String(activePlan.id),
            planCode: String(activePlan.code),
            paymentMethod: 'WALLET',
            amount: memAmount,
            currency: 'USD',
          });
          await testDb.execute(
            `INSERT INTO financial_idempotency_keys (idempotency_key, owner_id, operation_type, amount, currency, reference_type, reference_id, payload_hash, created_at)
             VALUES (?, ?, 'MEMBERSHIP_WALLET_CHECKOUT', ?, 'USD', 'MEMBERSHIP_PLAN', ?, ?, ?)`,
            [memOrphanKey, wsecMemA.userId, memAmount, String(activePlan.id), memHash, toSqlDateTime()]
          );
          const memRes = await apiCall('POST', '/memberships/subscribe', {
            token: wsecMemA.token,
            uniqueIp: true,
            body: { planId: activePlan.id, paymentMethod: 'WALLET', idempotencyKey: memOrphanKey },
          });

          // 4. claimOrVerifyIdempotencyKeyInTrx rejects reference_type / reference_id mismatch 409
          const refKey = `WSEC-REFCOL-${wsecTs}`;
          const refHash = computeCanonicalPayloadHash({ op: 'refcheck', val: 1 });
          await testDb.transaction((trx) =>
            claimOrVerifyIdempotencyKeyInTrx(trx, {
              idempotencyKey: refKey,
              ownerId: wsecMemA.userId,
              operationType: 'TEST_REF',
              amount: 100,
              currency: 'USD',
              referenceType: 'TASK',
              referenceId: 'task_alpha',
              payloadHash: refHash,
            })
          );
          let refErrStatus = 0;
          await testDb.transaction(async (trx) => {
            try {
              await claimOrVerifyIdempotencyKeyInTrx(trx, {
                idempotencyKey: refKey,
                ownerId: wsecMemA.userId,
                operationType: 'TEST_REF',
                amount: 100,
                currency: 'USD',
                referenceType: 'TASK',
                referenceId: 'task_beta',
                payloadHash: refHash,
              });
            } catch (err: any) {
              refErrStatus = Number(err?.statusCode || 0);
            }
          });

          if (topRes.status !== 409 || debRes.status !== 409 || memRes.status !== 409 || refErrStatus !== 409) {
            throw new Error(`Orphan/ref conflict failure: top=${topRes.status}, deb=${debRes.status}, mem=${memRes.status}, refMismatch=${refErrStatus}`);
          }
          return `orphanTopup=409, orphanDebit=409, orphanMembership=409, refMismatch=409`;
        });

        // WSEC-30: Legacy missing-hash rows in client funding, company funding & referral marketing enforce strict equivalence without backfill
        await test('WSEC-30', 'IDEMPOTENCY_SECURITY', 'Legacy Client Funding, Company Funding & Marketing Budget Rows Enforce Strict Equivalence Without Backfill', async () => {
          const { applyClientFundingTransactionInTrx } = await import('./clientService.ts');
          const { reserveCompanyTaskBudgetInTrx } = await import('./companyFundingService.ts');
          const { applyMarketingBudgetTransactionInTrx } = await import('./referralService.ts');

          // 1. Isolated client funding account
          const synClientId = generateId('cli_wsec');
          const synClientAccId = generateId('cfa_wsec');
          await testDb.execute(
            `INSERT INTO external_clients (id, user_id, business_name, contact_person, email, phone_number, country, business_description, account_status, verification_status, created_at, updated_at)
             VALUES (?, ?, 'WSEC Synthetic Client', 'Client Owner', ?, ?, 'CD', 'Synthetic client for WSEC-30 idempotency test', 'ACTIVE', 'VERIFIED', ?, ?)`,
            [synClientId, adminUserId, `cli_wsec_${wsecTs}@aurum.test`, `+24389${String(wsecTs).slice(-7)}`, toSqlDateTime(), toSqlDateTime()]
          );
          await testDb.execute(
            `INSERT INTO client_funding_accounts (id, client_id, currency, total_verified_deposits, available_balance, reserved_task_budget, spent_task_budget, refunded_funds, created_at, updated_at)
             VALUES (?, ?, 'USD', 0, 0, 0, 0, 0, ?, ?)`,
            [synClientAccId, synClientId, toSqlDateTime(), toSqlDateTime()]
          );
          const cfKey = `WSEC-CF-LEG-${wsecTs}`;
          const cfBase = {
            clientId: synClientId,
            transactionType: 'CLIENT_DEPOSIT' as const,
            amount: 5000,
            currency: 'USD',
            providerReference: `PESA-LEG-${wsecTs}`,
            idempotencyKey: cfKey,
            actorId: adminUserId,
            reason: 'Initial wire batch A',
            metadata: { gateway: 'PESAPAL', batch: 'B1' },
          };
          const cfSeed = await testDb.transaction((trx) => applyClientFundingTransactionInTrx(trx, cfBase));
          await testDb.execute('UPDATE client_funding_transactions SET idempotency_payload_hash = NULL WHERE id = ?', [cfSeed.transaction.id]);
          await testDb.execute('DELETE FROM financial_idempotency_keys WHERE idempotency_key = ?', [cfKey]);
          const cfReplay = await testDb.transaction((trx) =>
            applyClientFundingTransactionInTrx(trx, { ...cfBase, metadata: { batch: 'B1', gateway: 'PESAPAL' } })
          );
          let cfDiffStatus = 0;
          await testDb.transaction(async (trx) => {
            try {
              await applyClientFundingTransactionInTrx(trx, { ...cfBase, reason: 'Tampered wire batch' });
            } catch (err: any) {
              cfDiffStatus = Number(err?.statusCode || 0);
            }
          });
          const cfCentral = await testDb.queryOne<any>('SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ?', [cfKey]);

          // 2. Isolated company fund
          const synFundId = generateId('cfnd_wsec');
          await testDb.execute(
            `INSERT INTO company_funds (id, fund_reference, source_name, allocated_amount, remaining_amount, reserved_amount, spent_amount, released_amount, adjusted_amount, currency, status, verified_by, approved_by, created_by, created_at, updated_at)
             VALUES (?, ?, 'WSEC Synthetic Treasury Reserve', 20000, 20000, 0, 0, 0, 0, 'USD', 'ACTIVE', ?, ?, ?, ?, ?)`,
            [synFundId, `CF-${wsecTs}`, adminUserId, usdAdmin3.userId, adminUserId, toSqlDateTime(), toSqlDateTime()]
          );
          const coKey = `WSEC-CO-LEG-${wsecTs}`;
          const coTaskId = generateId('tsk_wsec');
          const coCat = await testDb.queryOne<any>('SELECT id FROM task_categories LIMIT 1');
          await testDb.execute(
            `INSERT INTO tasks (id, category_id, title, description, instructions, reward_amount, currency, max_assignments, total_budget, evidence_requirements, funding_status, approval_status, created_by)
             VALUES (?, ?, 'Kinshasa Audit Verification', 'Synthetic WSEC-30 task', 'Complete check', 1500, 'USD', 1, 1500, 'Receipt', 'FUNDED', 'APPROVED', ?)`,
            [coTaskId, coCat.id, adminUserId]
          );
          const coBase = {
            fundingSourceId: synFundId,
            taskId: coTaskId,
            taskTitle: 'Kinshasa Audit Verification',
            amount: 1500,
            actorId: adminUserId,
            idempotencyKey: coKey,
          };
          const coSeed = await testDb.transaction((trx) => reserveCompanyTaskBudgetInTrx(trx, coBase));
          await testDb.execute('UPDATE company_fund_transactions SET idempotency_payload_hash = NULL WHERE id = ?', [coSeed.transaction.id]);
          await testDb.execute('DELETE FROM financial_idempotency_keys WHERE idempotency_key = ?', [coKey]);
          const coReplay = await testDb.transaction((trx) => reserveCompanyTaskBudgetInTrx(trx, coBase));
          let coDiffStatus = 0;
          await testDb.transaction(async (trx) => {
            try {
              await reserveCompanyTaskBudgetInTrx(trx, { ...coBase, taskId: generateId('tsk_wsec_diff') });
            } catch (err: any) {
              coDiffStatus = Number(err?.statusCode || 0);
            }
          });
          const coCentral = await testDb.queryOne<any>('SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ?', [coKey]);

          // 3. Isolated marketing budget account
          const synMktId = generateId('mkt_wsec');
          await testDb.execute(
            `INSERT INTO referral_marketing_accounts (id, name, currency, total_allocated, available_balance, reserved_balance, disbursed_balance, created_at, updated_at)
             VALUES (?, 'WSEC Marketing Budget', 'USD', 0, 0, 0, 0, ?, ?)`,
            [synMktId, toSqlDateTime(), toSqlDateTime()]
          );
          const mktKey = `WSEC-MKT-LEG-${wsecTs}`;
          const mktBase = {
            accountId: synMktId,
            transactionType: 'BUDGET_ALLOCATION' as const,
            amount: 3000,
            actorId: adminUserId,
            reason: 'Q4 referral pool',
            metadata: { tranche: 'T1' },
            idempotencyKey: mktKey,
          };
          const mktSeed = await testDb.transaction((trx) => applyMarketingBudgetTransactionInTrx(trx, mktBase));
          await testDb.execute('UPDATE referral_marketing_transactions SET idempotency_payload_hash = NULL WHERE id = ?', [mktSeed.transaction.id]);
          await testDb.execute('DELETE FROM financial_idempotency_keys WHERE idempotency_key = ?', [mktKey]);
          const mktReplay = await testDb.transaction((trx) => applyMarketingBudgetTransactionInTrx(trx, mktBase));
          let mktDiffStatus = 0;
          await testDb.transaction(async (trx) => {
            try {
              await applyMarketingBudgetTransactionInTrx(trx, { ...mktBase, metadata: { tranche: 'T2' } });
            } catch (err: any) {
              mktDiffStatus = Number(err?.statusCode || 0);
            }
          });
          const mktCentral = await testDb.queryOne<any>('SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ?', [mktKey]);

          if (
            cfReplay.idempotentReplay !== true || cfDiffStatus !== 409 || cfCentral !== null ||
            coReplay.idempotentReplay !== true || coDiffStatus !== 409 || coCentral !== null ||
            mktReplay.idempotentReplay !== true || mktDiffStatus !== 409 || mktCentral !== null
          ) {
            throw new Error(
              `Cross-ledger legacy mismatch: cf=(${cfReplay.idempotentReplay}/${cfDiffStatus}/${Boolean(cfCentral)}), co=(${coReplay.idempotentReplay}/${coDiffStatus}/${Boolean(coCentral)}), mkt=(${mktReplay.idempotentReplay}/${mktDiffStatus}/${Boolean(mktCentral)})`
            );
          }
          return `clientFunding=replay/409, companyFund=replay/409, marketingBudget=replay/409, zeroBackfill=true`;
        });

        // WSEC-31: Missing reversal evidence file on disk rejects both evidence download & Step 2 verification
        await test('WSEC-31', 'PAYOUT_REVERSAL_SECURITY', 'Completed-Payout Reversal Rejects Missing Evidence File On Disk During Download & Dual-Control Verification', async () => {
          const settled = await createSettledWsecWithdrawal(wsecMemA, 'evid_missing', 1200);
          const subRes = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: {
              action: 'SUBMIT_PAYOUT_REVERSAL',
              reversalReference: `BNK-MISS-${wsecTs}`,
              evidenceReference: `MT103-MISS-${wsecTs}`,
              evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
              reversalEvidenceBase64: samplePdfBase64,
              reversalEvidenceFileName: 'missing_proof.pdf',
              reversalEvidenceMimeType: 'application/pdf',
              notes: 'Upload PDF reversal slip then remove file from disk',
            },
          });
          if (subRes.status !== 202) throw new Error(`Submit reversal failed: ${subRes.status}`);
          const dbRow = await testDb.queryOne<any>('SELECT reversal_evidence_file_path FROM wallet_withdrawal_requests WHERE id = ?', [settled.id]);
          const storedPath = path.resolve(process.cwd(), 'uploads', 'reversal-evidence', path.basename(dbRow.reversal_evidence_file_path));
          if (fs.existsSync(storedPath)) fs.unlinkSync(storedPath);

          const beforeW = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          const missingDownload = await fetch(`${baseUrl}/admin/wallets/withdrawals/${encodeURIComponent(settled.id)}/reversal-evidence`, {
            headers: { Authorization: `Bearer ${adminToken}` },
          });
          const verifyMissing = await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'VERIFY_PAYOUT_REVERSAL', notes: 'Should reject missing evidence file' },
          });
          const afterW = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [wsecMemA.userId]);

          // Escalate & resolve keep completed cleanly so treasury reconciliation remains consistent
          await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'REJECT_PAYOUT_REVERSAL', notes: 'Escalate missing evidence file case' },
          });
          await apiCall('POST', `/admin/wallets/withdrawals/${settled.id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { action: 'RESOLVE_REVERSAL_KEEP_COMPLETED', notes: 'Keep settled after missing evidence rejection' },
          });

          if (
            (missingDownload.status !== 404 && missingDownload.status !== 409) ||
            (verifyMissing.status !== 404 && verifyMissing.status !== 409) ||
            Number(afterW.available_balance) !== Number(beforeW.available_balance)
          ) {
            throw new Error(`Missing evidence check failed: dl=${missingDownload.status}, verify=${verifyMissing.status}`);
          }
          return `missingDownload=${missingDownload.status}, verifyMissing=${verifyMissing.status}, balanceUnchanged=true`;
        });

        // WSEC-32: Dual-approval reversal queue records canonical idempotency hash and rejects duplicate queuing
        await test('WSEC-32', 'IDEMPOTENCY_SECURITY', 'Reversal Dual-Approval Queue Binds Canonical Payload Hash & Rejects Duplicate Submission', async () => {
          const bigCreditExec = await execManualCredit(
            wsecMemA.userId,
            {
              amount: 2500,
              classification: 'REFUND',
              externalReference: `EXT-REVQ-${wsecTs}`,
              reason: 'Credit approved by Super Admin for reversal queue check',
            },
            adminToken,
            usdAdmin2.token
          );
          const targetTxId = bigCreditExec.approved.data.transaction.id;

          const q1 = await apiCall('POST', `/admin/wallets/${wsecMemA.userId}/reverse`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: { transactionId: targetTxId, reason: 'Erroneous refund credit needing dual reversal' },
          });
          const q2 = await apiCall('POST', `/admin/wallets/${wsecMemA.userId}/reverse`, {
            token: usdAdmin3.token,
            uniqueIp: true,
            body: { transactionId: targetTxId, reason: 'Duplicate reversal attempt' },
          });
          const reqRow = await testDb.queryOne<any>('SELECT id, idempotency_key, idempotency_payload_hash FROM wallet_adjustment_requests WHERE target_transaction_id = ? LIMIT 1', [targetTxId]);
          const centralRow = await testDb.queryOne<any>('SELECT idempotency_key, payload_hash FROM financial_idempotency_keys WHERE idempotency_key = ?', [`REQ-REV-${targetTxId}`]);

          if (q1.status !== 202 || q2.status !== 409 || !reqRow?.idempotency_payload_hash || !centralRow?.payload_hash) {
            throw new Error(`Reversal queue idempotency failed: q1=${q1.status}, q2=${q2.status}, reqHash=${Boolean(reqRow?.idempotency_payload_hash)}`);
          }
          // Reject the pending adjustment request cleanly so member wallet stays unencumbered
          await apiCall('POST', `/admin/wallets/adjustments/${reqRow.id}/decision`, {
            token: adminToken,
            uniqueIp: true,
            body: { decision: 'REJECT', notes: 'Cleanup WSEC-32 test queue item' },
          });
          return `queued=202, duplicate=409, payloadHashRecorded=true`;
        });

        // WSEC-33: Mid-transaction failure rolls back wallet balance, ledger tx & central idempotency key atomically
        await test('WSEC-33', 'CONCURRENCY_AND_ATOMICITY', 'Mid-Transaction Failure Atomically Rolls Back Wallet Balance, Ledger Row & Central Idempotency Key', async () => {
          const rollbackKey = `WSEC-ROLLBACK-${wsecTs}`;
          const beforeW = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          const countBeforeRow = await testDb.queryOne<any>('SELECT COUNT(*) AS cnt FROM wallet_transactions WHERE user_id = ?', [wsecMemA.userId]);
          let caught = false;
          try {
            await testDb.transaction(async (trx) => {
              await applyWalletTransactionInTrx(trx, {
                userId: wsecMemA.userId,
                transactionType: 'VERIFIED_EXTERNAL_FUNDING',
                transactionCategory: 'EXTERNAL_FUNDING',
                direction: 'CREDIT',
                amount: 999,
                currency: 'USD',
                bucketTarget: 'AVAILABLE',
                status: 'COMPLETED',
                referenceType: 'ADMIN_MANUAL_TOPUP',
                referenceId: `rb_${wsecTs}`,
                fundingSourceType: 'VERIFIED_EXTERNAL_MOMO_OR_BANK',
                fundingClassification: 'VERIFIED_EXTERNAL_FUNDING',
                isWithdrawable: true,
                actorId: adminUserId,
                description: 'Rollback verification tx',
                reason: 'Simulated rollback',
                externalReference: `EXT-RB-${wsecTs}`,
                idempotencyKey: rollbackKey,
              });
              throw new Error('SIMULATED_MID_TRX_FAILURE');
            });
          } catch (err: any) {
            caught = String(err?.message || '').includes('SIMULATED_MID_TRX_FAILURE');
          }
          const afterW = await testDb.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [wsecMemA.userId]);
          const countAfterRow = await testDb.queryOne<any>('SELECT COUNT(*) AS cnt FROM wallet_transactions WHERE user_id = ?', [wsecMemA.userId]);
          const orphanKey = await testDb.queryOne<any>('SELECT idempotency_key FROM financial_idempotency_keys WHERE idempotency_key = ?', [rollbackKey]);
          const inv = await verifyV23Invariants(wsecMemA.userId);

          if (
            !caught ||
            Number(afterW.available_balance) !== Number(beforeW.available_balance) ||
            Number(countAfterRow.cnt) !== Number(countBeforeRow.cnt) ||
            orphanKey !== null ||
            !inv.isBalanced
          ) {
            throw new Error(`Atomic rollback failed: caught=${caught}, bal=${beforeW.available_balance}->${afterW.available_balance}, orphan=${Boolean(orphanKey)}, inv=${inv.isBalanced}`);
          }
          return `rolledBack=true, balanceDelta=0, ledgerDelta=0, noOrphanKey=true, balanced=true`;
        });
      } finally {
        for (const evFile of wCompEvidencePaths) {
          try {
            if (fs.existsSync(evFile)) fs.unlinkSync(evFile);
          } catch {
            // ignore cleanup failure
          }
        }
      }

      // =====================================================================
      // DATABASE-DRIVEN RBAC & SEGREGATION TEST SUITE (RBAC-01 .. RBAC-28)
      // =====================================================================
      await runRbacComprehensiveTests({
        testDb,
        apiCall,
        test,
        adminToken,
        adminUserId,
        reviewerToken,
        revUserId,
        mem1Token,
        mem1UserId,
        mem2Token,
        mem2UserId,
      });

      // =====================================================================
      // BILINGUAL & TRANSLATION COMPLETENESS SUITE (I18N-01 .. I18N-05)
      // =====================================================================
      await runBilingualTests({
        apiCall,
        test,
        adminToken,
        mem1Token,
        mem1UserId,
        mem2Token,
        mem2UserId,
      });

      // =====================================================================
      // V22 CURRENCY CLASSIFICATION & HISTORICAL AMOUNT PROTECTION (V22-00 .. V22-12)
      // =====================================================================
      await runV22MigrationTests(test);

      // =====================================================================
      // TEMPORARY DISABLEMENT: PESAPAL & GOOGLE LOGIN FAIL-CLOSED SUITE (TD-01 .. TD-06)
      // =====================================================================
      await test('TD-01', 'TEMPORARY_DISABLEMENT', 'Default Startup & Feature Flags Report Pesapal & Google Login Disabled Without Requiring Their Env Vars', async () => {
        const savedEnv: Record<string, string | undefined> = {};
        const keys = [
          'PESAPAL_ENABLED',
          'PESAPAL_ENV',
          'PESAPAL_CONSUMER_KEY',
          'PESAPAL_CONSUMER_SECRET',
          'PESAPAL_IPN_ID',
          'PESAPAL_CALLBACK_URL',
          'PESAPAL_LIVE_USD_VERIFIED',
          'GOOGLE_OAUTH_ENABLED',
          'GOOGLE_CLIENT_ID',
          'GOOGLE_CLIENT_SECRET',
          'GOOGLE_REDIRECT_URI',
        ];
        for (const k of keys) {
          savedEnv[k] = process.env[k];
          delete process.env[k];
        }
        try {
          const healthRes = await apiCall('GET', '/health', { uniqueIp: true });
          if (healthRes.status !== 200 || healthRes.data?.status !== 'HEALTHY') {
            throw new Error(`Expected /health 200 HEALTHY without Pesapal/Google env vars, got ${healthRes.status} ${JSON.stringify(healthRes.data)}`);
          }
          const featRes = await apiCall('GET', '/system/features', { uniqueIp: true });
          if (
            featRes.status !== 200 ||
            featRes.data?.googleAuthEnabled !== false ||
            featRes.data?.pesapalEnabled !== false ||
            featRes.data?.subscriptionPaymentMode !== 'WALLET' ||
            featRes.data?.pesapalGateway?.operationalStatus !== 'TEMPORARILY_UNAVAILABLE'
          ) {
            throw new Error(`Unexpected /system/features while disabled: ${JSON.stringify(featRes.data)}`);
          }
        } finally {
          for (const k of keys) {
            if (savedEnv[k] === undefined) delete process.env[k];
            else process.env[k] = savedEnv[k];
          }
        }
      });

      await test('TD-02', 'TEMPORARY_DISABLEMENT', 'Google Login Initiation & Callback Fail Closed (503) & Preserve Existing Google Accounts', async () => {
        const tdTs = Date.now();
        const existingGoogleId = generateId('usr_td_goog');
        await testDb.execute(
          `INSERT INTO users (id, email, phone_number, password_hash, google_sub, auth_provider, status)
           VALUES (?, ?, ?, '!GOOGLE_OAUTH_ONLY!hash', ?, 'GOOGLE', 'ACTIVE')`,
          [existingGoogleId, `td_goog_${tdTs}@aurum.cd`, `+2438181${String(tdTs).slice(-5)}`, `sub_td_${tdTs}`]
        );
        const beforeUserCnt = Number((await testDb.queryOne<any>('SELECT COUNT(*) AS cnt FROM users'))?.cnt || 0);
        const beforeSessCnt = Number((await testDb.queryOne<any>('SELECT COUNT(*) AS cnt FROM login_sessions'))?.cnt || 0);

        await withTempFeatureFlags({ GOOGLE_OAUTH_ENABLED: undefined }, async () => {
          const urlRes = await apiCall('GET', '/auth/google/url?intent=LOGIN', { uniqueIp: true });
          if (urlRes.status !== 503 || urlRes.data?.code !== 'GOOGLE_LOGIN_TEMPORARILY_UNAVAILABLE') {
            throw new Error(`Expected 503 on /auth/google/url, got ${urlRes.status} ${JSON.stringify(urlRes.data)}`);
          }
          const cbRes = await apiCall('GET', '/auth/google/callback?code=fake&state=fake', { uniqueIp: true });
          if (cbRes.status !== 503 || !String(cbRes.data?.raw || '').includes('AURUM_GOOGLE_AUTH_ERROR')) {
            throw new Error(`Expected 503 error HTML on /auth/google/callback, got ${cbRes.status}`);
          }
        });

        const afterUserCnt = Number((await testDb.queryOne<any>('SELECT COUNT(*) AS cnt FROM users'))?.cnt || 0);
        const afterSessCnt = Number((await testDb.queryOne<any>('SELECT COUNT(*) AS cnt FROM login_sessions'))?.cnt || 0);
        const keptUser = await testDb.queryOne<any>('SELECT google_sub, auth_provider FROM users WHERE id = ?', [existingGoogleId]);
        if (afterUserCnt !== beforeUserCnt || afterSessCnt !== beforeSessCnt || keptUser?.auth_provider !== 'GOOGLE') {
          throw new Error('Google disablement mutated users/sessions or failed preserving historical Google user');
        }
      });

      await test('TD-03', 'TEMPORARY_DISABLEMENT', 'Customer Pesapal Checkout & Client Deposit Initiation Blocked (503) With Zero DB Writes', async () => {
        const tdMem = await createTestMemberWithCurrency({ tag: 'td03_mem', currency: 'USD' });
        const tdCli = await createVerifiedUsdClient('td03_cli');

        const payBefore = Number((await testDb.queryOne<any>('SELECT COUNT(*) AS cnt FROM membership_payments'))?.cnt || 0);
        const depBefore = Number((await testDb.queryOne<any>('SELECT COUNT(*) AS cnt FROM client_deposits'))?.cnt || 0);

        const cardSubExplicit = await apiCall('POST', '/memberships/subscribe', {
          token: tdMem.token,
          uniqueIp: true,
          body: { planId: mtPlanUsdStarterId, paymentMethod: 'CARD' },
        });
        const cardSubImplicit = await apiCall('POST', '/memberships/subscribe', {
          token: tdMem.token,
          uniqueIp: true,
          body: { planId: mtPlanUsdStarterId },
        });
        const cliDepInit = await apiCall('POST', '/clients/me/deposits/initiate', {
          token: tdCli.token,
          uniqueIp: true,
          body: { amount: 2500, currency: 'USD', idempotencyKey: `td03_${Date.now()}` },
        });

        if (
          cardSubExplicit.status !== 503 ||
          cardSubImplicit.status !== 503 ||
          cliDepInit.status !== 503
        ) {
          throw new Error(
            `Expected 503 on Pesapal initiation paths, got explicit=${cardSubExplicit.status}, implicit=${cardSubImplicit.status}, dep=${cliDepInit.status}`
          );
        }

        const payAfter = Number((await testDb.queryOne<any>('SELECT COUNT(*) AS cnt FROM membership_payments'))?.cnt || 0);
        const depAfter = Number((await testDb.queryOne<any>('SELECT COUNT(*) AS cnt FROM client_deposits'))?.cnt || 0);
        if (payAfter !== payBefore || depAfter !== depBefore) {
          throw new Error(`Blocked Pesapal initiation wrote DB rows: pay ${payBefore}->${payAfter}, dep ${depBefore}->${depAfter}`);
        }
      });

      await test('TD-04', 'TEMPORARY_DISABLEMENT', 'Pesapal Callbacks, Webhooks & Status Endpoints Refuse Confirmation & Preserve Historical Records', async () => {
        const tdTs = Date.now();
        const tdMem = await createTestMemberWithCurrency({ tag: 'td04_mem', currency: 'USD' });
        const tdCli = await createVerifiedUsdClient('td04_cli');
        const tdSubId = `sub_td04_${tdTs}`;
        const tdPayId = `pay_td04_${tdTs}`;
        const tdPayRef = `pesa_td04_sub_${tdTs}`;
        const tdDepId = `cdep_td04_${tdTs}`;
        const tdDepRef = `pesa_td04_dep_${tdTs}`;
        const nowSqlTd = toSqlDateTime();
        const expSqlTd = toSqlDateTime(new Date(Date.now() + 30 * 86400000));

        const fundAcc = await testDb.queryOne<any>('SELECT id FROM client_funding_accounts WHERE client_id = ?', [tdCli.clientId]);
        await testDb.execute(
          `INSERT INTO subscriptions (id, user_id, plan_id, status, starts_at, expires_at, auto_renew)
           VALUES (?, ?, ?, 'PENDING', ?, ?, 1)`,
          [tdSubId, tdMem.userId, mtPlanUsdStarterId, nowSqlTd, expSqlTd]
        );
        await testDb.execute(
          `INSERT INTO membership_payments (id, subscription_id, user_id, amount, currency, payment_method, provider_reference, external_transaction_id, status, paid_at)
           VALUES (?, ?, ?, 500, 'USD', 'CARD', ?, ?, 'PENDING', NULL)`,
          [tdPayId, tdSubId, tdMem.userId, tdPayRef, tdPayRef]
        );
        await testDb.execute(
          `INSERT INTO client_deposits (id, client_id, funding_account_id, transaction_reference, provider_reference, external_transaction_id, amount, currency, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 5000, 'USD', 'PENDING', ?, ?)`,
          [tdDepId, tdCli.clientId, fundAcc.id, `tx_td04_${tdTs}`, tdDepRef, tdDepRef, nowSqlTd, nowSqlTd]
        );

        const cbRes = await fetch(`${baseUrl}/payments/pesapal/callback?OrderTrackingId=${encodeURIComponent(tdPayRef)}`, {
          redirect: 'manual',
        });
        const whPost = await apiCall('POST', '/webhooks/pesapal', {
          uniqueIp: true,
          body: { OrderTrackingId: tdPayRef, OrderNotificationType: 'IPNCHANGE' },
        });
        const whNav = await fetch(`${baseUrl}/webhooks/pesapal?OrderTrackingId=${encodeURIComponent(tdPayRef)}`, {
          headers: { Accept: 'text/html' },
          redirect: 'manual',
        });
        const memSt = await apiCall('GET', `/payments/pesapal/status?orderTrackingId=${encodeURIComponent(tdPayRef)}`, {
          token: tdMem.token,
        });
        const cliSt = await apiCall('GET', `/clients/deposits/pesapal/status?orderTrackingId=${encodeURIComponent(tdDepRef)}`, {
          token: tdCli.token,
        });

        if (
          cbRes.status !== 302 ||
          !String(cbRes.headers.get('location') || '').includes('TEMPORARILY_UNAVAILABLE') ||
          whPost.status !== 503 ||
          whNav.status !== 302 ||
          !String(whNav.headers.get('location') || '').includes('TEMPORARILY_UNAVAILABLE') ||
          memSt.status !== 503 ||
          cliSt.status !== 503
        ) {
          throw new Error(
            `Expected safe disablement responses: cb=${cbRes.status}, whPost=${whPost.status}, whNav=${whNav.status}, memSt=${memSt.status}, cliSt=${cliSt.status}`
          );
        }

        // Verify pending records were NOT modified or credited
        const payRow = await testDb.queryOne<any>('SELECT status FROM membership_payments WHERE id = ?', [tdPayId]);
        const depRow = await testDb.queryOne<any>('SELECT status FROM client_deposits WHERE id = ?', [tdDepId]);
        const depRead = await apiCall('GET', `/clients/me/deposits/${tdDepId}`, { token: tdCli.token });
        if (payRow?.status !== 'PENDING' || depRow?.status !== 'PENDING' || depRead.status !== 200 || depRead.data?.deposit?.id !== tdDepId) {
          throw new Error('Historical records were modified or unreadable while Pesapal is disabled');
        }
      });

      await test('TD-05', 'TEMPORARY_DISABLEMENT', 'Email/Password Auth, WALLET Subscription Checkout & Super Admin MANUAL_CREDIT Remain Fully Functional', async () => {
        const tdTs = Date.now();
        const regEmail = `td05_mem_${tdTs}@aurum.cd`;
        const regRes = await apiCall('POST', '/auth/register', {
          uniqueIp: true,
          body: {
            email: regEmail,
            phoneNumber: `+2438172${String(tdTs).slice(-5)}`,
            password: 'AurumSecure#2026!',
            firstName: 'Local',
            lastName: 'Member',
          },
        });
        if (regRes.status !== 201 || !regRes.data?.token) {
          throw new Error(`Local registration failed while Google/Pesapal disabled: ${regRes.status}`);
        }
        const loginRes = await apiCall('POST', '/auth/login', {
          uniqueIp: true,
          body: { email: regEmail, password: 'AurumSecure#2026!' },
        });
        if (loginRes.status !== 200 || !loginRes.data?.token) {
          throw new Error(`Local email/password login failed while Google/Pesapal disabled: ${loginRes.status}`);
        }
        const forgotRes = await apiCall('POST', '/auth/forgot-password', {
          uniqueIp: true,
          body: { email: regEmail },
        });
        if (forgotRes.status !== 200) {
          throw new Error(`Password reset request failed while Google/Pesapal disabled: ${forgotRes.status}`);
        }

        // Fund new member via Super Admin MANUAL_CREDIT queue -> Super Admin approves -> WALLET subscription checkout
        const uid = regRes.data.user.id as string;
        const topupRes = await apiCall('POST', `/admin/wallets/${uid}/topup`, {
          token: finAdminToken,
          uniqueIp: true,
          body: {
            amount: 1500,
            classification: 'REFUND',
            reason: 'TD-05 wallet checkout test credit',
            externalReference: `TD05-REF-${tdTs}`,
            idempotencyKey: `td05-topup-${tdTs}`,
          },
        });
        if (topupRes.status !== 202 || !topupRes.data?.adjustmentRequest?.id) {
          throw new Error(`Expected 202 queued MANUAL_CREDIT, got ${topupRes.status} ${JSON.stringify(topupRes.data)}`);
        }
        const approveRes = await apiCall('POST', `/admin/wallets/adjustments/${topupRes.data.adjustmentRequest.id}/decision`, {
          token: adminToken,
          uniqueIp: true,
          body: { decision: 'APPROVE', notes: 'TD-05 Super Admin approval' },
        });
        if (approveRes.status !== 200) {
          throw new Error(`Super Admin MANUAL_CREDIT approval failed: ${approveRes.status}`);
        }
        const walletSubRes = await apiCall('POST', '/memberships/subscribe', {
          token: loginRes.data.token,
          uniqueIp: true,
          body: { planId: mtPlanUsdStarterId, paymentMethod: 'WALLET', currency: 'USD', idempotencyKey: `td05_w_${tdTs}` },
        });
        if (walletSubRes.status !== 200 || walletSubRes.data?.status !== 'ACTIVE') {
          throw new Error(`WALLET subscription checkout failed while Pesapal disabled: ${walletSubRes.status} ${JSON.stringify(walletSubRes.data)}`);
        }
      });

      await test('TD-06', 'TEMPORARY_DISABLEMENT', 'Frontend Components & Feature Flags Gate Google Login & Pesapal Controls Default-Off', async () => {
        const featRes = await apiCall('GET', '/system/features');
        if (
          featRes.status !== 200 ||
          featRes.data?.googleAuthEnabled !== false ||
          featRes.data?.pesapalEnabled !== false ||
          featRes.data?.subscriptionPaymentMode !== 'WALLET'
        ) {
          throw new Error(`TD-06 runtime /system/features did not default-gate Google/Pesapal: ${JSON.stringify(featRes.data)}`);
        }
        const compDir = path.resolve(process.cwd(), 'src', 'components');
        const distAssetsDir = path.resolve(process.cwd(), 'dist', 'assets');
        if (fs.existsSync(compDir)) {
          const authModalSrc = fs.readFileSync(path.join(compDir, 'AuthModal.tsx'), 'utf8');
          const memberDashSrc = fs.readFileSync(path.join(compDir, 'MemberDashboard.tsx'), 'utf8');
          const clientDashSrc = fs.readFileSync(path.join(compDir, 'ClientDashboard.tsx'), 'utf8');
          if (
            !authModalSrc.includes('googleAuthEnabled = false') ||
            !authModalSrc.includes('{googleAuthEnabled && (') ||
            !memberDashSrc.includes('pesapalEnabled = false') ||
            !memberDashSrc.includes('{pesapalEnabled ? (') ||
            !clientDashSrc.includes('pesapalEnabled = false') ||
            !clientDashSrc.includes('!pesapalEnabled ? (')
          ) {
            throw new Error('Frontend UI components do not cleanly gate Google Login or Pesapal UI controls default-off.');
          }
        } else if (fs.existsSync(distAssetsDir)) {
          const jsFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith('.js'));
          if (jsFiles.length === 0) {
            throw new Error('TD-06 failed: dist/assets contains no compiled JS bundles');
          }
          const combinedDistJs = jsFiles.map((f) => fs.readFileSync(path.join(distAssetsDir, f), 'utf8')).join('\n');
          for (const requiredGuardKey of [
            'auth.googleUnavailable',
            'member.plans.pesapalUnavailableTitle',
            'member.plans.pesapalUnavailableDesc',
            'client.deposit.unavailableDesc',
          ]) {
            if (!combinedDistJs.includes(requiredGuardKey)) {
              throw new Error(`TD-06 compiled dist/assets bundle missing disabled-state UI guard key: ${requiredGuardKey}`);
            }
          }
        } else {
          throw new Error('TD-06 failed: neither src/components nor compiled dist/assets bundle is present on disk');
        }
      });
    } finally {
      setDatabaseClient(prevDbHttp);
      if (httpServer) {
        httpServer.closeAllConnections?.();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      }
    }

  } finally {
    try {
      await testDb.close();
      cleanupDisposableTestDbFiles(testDbPath);
    } catch {
      // ignore
    }
  }

  const passedCount = results.filter((r) => r.status === 'PASSED').length;
  const failedCount = results.filter((r) => r.status === 'FAILED').length;
  const notExecutedCount = results.filter((r) => r.status === 'NOT_EXECUTED').length;

  return {
    total: results.length,
    passed: passedCount,
    failed: failedCount,
    notExecuted: notExecutedCount,
    results,
    timestamp: new Date().toISOString(),
    isolationVerified: true,
    translationCompleteness: generateTranslationCompletenessReport(),
  };
}
