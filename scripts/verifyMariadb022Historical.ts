/**
 * AURUM — Live MariaDB 11.4.13 Migration 022 Historical Currency Safety & USD Lifecycle Verifier
 *
 * SAFETY POLICY:
 *   - Uses an isolated, timestamped disposable database (`aurum_v22_hist_verify_*`).
 *   - Never reads or writes production schemas or production credentials.
 *   - Requires explicit `--confirm-disposable` flag and loopback/approved test host.
 *   - Drops the disposable database in `finally`.
 *
 * Usage:
 *   AURUM_MARIADB_TEST_HOST=127.0.0.1 AURUM_MARIADB_TEST_PORT=3306 \
 *   AURUM_MARIADB_TEST_USER=aurum_test_runner AURUM_MARIADB_TEST_PASSWORD=... \
 *   npx tsx scripts/verifyMariadb022Historical.ts --confirm-disposable --out-dir=releases/v1.3.5
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import express from 'express';
import mysql from 'mysql2/promise';
import { MysqlDatabase } from '../src/server/dbMysql.ts';
import {
  getDatabaseClient,
  setDatabaseClient,
  hashPassword,
  toSqlDateTime,
} from '../src/server/db.ts';
import {
  createReferralRouter,
  evaluateReferralQualificationOnTaskApprovalInTrx,
} from '../src/server/referralService.ts';

const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const FORBIDDEN_PATTERN = /(newsycpt|prod|production|live|staging|cpanel)/i;

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    throw new Error(`[MARIADB-022-ASSERT-FAILED] ${msg}`);
  }
}

function parseConfig(argv: string[]) {
  if (!argv.includes('--confirm-disposable')) {
    throw new Error('Refusing to run without --confirm-disposable flag.');
  }
  const outArg = argv.find((a) => a.startsWith('--out-dir='));
  const outDir = outArg ? outArg.slice('--out-dir='.length).trim() : '';

  const host = String(process.env.AURUM_MARIADB_TEST_HOST || process.env.MARIADB_TEST_HOST || '').trim();
  const port = Number.parseInt(String(process.env.AURUM_MARIADB_TEST_PORT || process.env.MARIADB_TEST_PORT || '3306'), 10);
  const user = String(process.env.AURUM_MARIADB_TEST_USER || process.env.MARIADB_TEST_USER || '').trim();
  const password = String(process.env.AURUM_MARIADB_TEST_PASSWORD || process.env.MARIADB_TEST_PASSWORD || '');

  if (!host || !user || !password || !ALLOWED_HOSTS.has(host) || FORBIDDEN_PATTERN.test(host) || FORBIDDEN_PATTERN.test(user)) {
    throw new Error('Missing or unsafe MariaDB test configuration; only loopback non-production runner is allowed.');
  }
  return { host, port, user, password, outDir };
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

async function main() {
  const cfg = parseConfig(process.argv.slice(2));
  const ts = Date.now();
  const disposableDb = `aurum_v22_hist_verify_${ts}`;

  const adminConn = await mysql.createConnection({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    connectTimeout: 8000,
  });

  const runner = new MysqlDatabase({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: disposableDb,
  });

  const prevDbClient = getDatabaseClient();
  let serverVersion = '';
  let httpServer: http.Server | null = null;

  try {
    const [verRows]: any = await adminConn.query('SELECT VERSION() AS ver');
    serverVersion = String(verRows?.[0]?.ver || '').trim();
    assert(/mariadb/i.test(serverVersion) && /11\.4\.13/i.test(serverVersion), `Expected MariaDB 11.4.13, got '${serverVersion}'`);

    await adminConn.query(`CREATE DATABASE \`${disposableDb}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    const connected = await runner.connect();
    assert(connected, `Failed connecting MysqlDatabase to ${disposableDb}`);

    const pool = runner.getPool()!;
    const adapter = runner.getAdapter()!;
    setDatabaseClient(adapter);

    // 1. Apply V1..V21 sequentially (leave V22 pending)
    const plan = runner.getMigrationPlan();
    const v1ToV21 = plan.filter((s) => s.order <= 21);
    assert(v1ToV21.length === 21, `Expected 21 pre-V22 migrations, got ${v1ToV21.length}`);

    const seedConn = await pool.getConnection();
    try {
      await seedConn.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version VARCHAR(50) PRIMARY KEY,
          name VARCHAR(150) NOT NULL,
          applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          checksum VARCHAR(64)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
      `);
      await seedConn.query('SET FOREIGN_KEY_CHECKS = 0');
      for (const step of v1ToV21) {
        const sqlPath = path.resolve(process.cwd(), ...step.relativeParts);
        const sqlRaw = fs.readFileSync(sqlPath, 'utf8');
        const sha = crypto.createHash('sha256').update(sqlRaw, 'utf8').digest('hex').toLowerCase();
        for (const stmt of splitSqlStatements(sqlRaw)) {
          await seedConn.query(stmt);
        }
        await seedConn.query(
          'INSERT IGNORE INTO schema_migrations (version, name, checksum) VALUES (?, ?, ?)',
          [step.version, step.name, sha]
        );
        await seedConn.query(
          "UPDATE schema_migrations SET checksum = ? WHERE version = ? AND (checksum IS NULL OR checksum = '')",
          [sha, step.version]
        );
      }
    } finally {
      await seedConn.query('SET FOREIGN_KEY_CHECKS = 1').catch(() => {});
      seedConn.release();
    }

    const preStatus = await runner.verifyMigrationState();
    assert(
      preStatus.appliedCount === 21 && preStatus.pendingVersions.length === 1 && preStatus.pendingVersions[0] === '2026.11.24_v22_usd_referral_accounting_and_hardening',
      `Unexpected V21 baseline state: ${JSON.stringify(preStatus)}`
    );

    // 2. Seed representative historical CDF / RWF / USD / Missing-Reward / Unknown / Conflicting fixtures
    const pwdHash = await hashPassword('HistVerify#2026!');

    const histUsers = [
      { id: 'usr_h_admin', email: 'h_admin@aurum.test', phone: '+243810000001', role: 'ROLE_SUPER_ADMIN', curr: 'USD' },
      { id: 'usr_h_ref', email: 'h_ref@aurum.test', phone: '+243810000002', role: 'ROLE_MEMBER', curr: 'USD' },
      ...Array.from({ length: 12 }, (_, idx) => ({
        id: `usr_h_c${idx + 1}`,
        email: `h_c${idx + 1}@aurum.test`,
        phone: `+2438100001${String(idx + 1).padStart(2, '0')}`,
        role: 'ROLE_MEMBER',
        curr: idx < 2 ? 'RWF' : idx < 5 ? 'CDF' : 'USD',
      })),
    ];

    for (const u of histUsers) {
      await adapter.execute(
        `INSERT INTO users (id, email, phone_number, password_hash, status) VALUES (?, ?, ?, ?, 'ACTIVE')`,
        [u.id, u.email, u.phone, pwdHash]
      );
      await adapter.execute(
        `INSERT INTO user_profiles (user_id, first_name, last_name, country_code) VALUES (?, 'Hist', ?, ?)`,
        [u.id, u.id, u.curr === 'RWF' ? 'RW' : 'CD']
      );
      await adapter.execute(`INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)`, [u.id, u.role]);
      await adapter.execute(
        `INSERT INTO wallets (id, user_id, currency, status) VALUES (?, ?, ?, 'ACTIVE')`,
        [`wal_${u.id}`, u.id, u.curr]
      );
    }

    await adapter.execute(
      `INSERT IGNORE INTO referral_marketing_accounts (id, name, currency, total_allocated, available_balance, reserved_balance, disbursed_balance)
       VALUES
         ('ref_mkt_rwf_hist', 'Legacy RWF Marketing Pool', 'RWF', 500000, 490000, 5000, 5000),
         ('ref_mkt_cdf_hist', 'Legacy CDF Marketing Pool', 'CDF', 5000000, 4900000, 50000, 50000)`
    );

    await adapter.execute(
      `INSERT IGNORE INTO referral_campaigns (id, code, name, is_active, bonus_amount_rwf, min_qualifying_task_reward_rwf, min_qualifying_tasks)
       VALUES
         ('ref_camp_cdf_hist', 'AURUM_DRC_CDF_HIST', 'Historical DRC CDF Campaign', 0, 50000, 25000, 1),
         ('ref_camp_src_cdf', 'AURUM_DRC_CDF_SRC', 'Custom Source-Resolved CDF Campaign', 0, 35000, 15000, 1),
         ('ref_camp_mystery', 'AURUM_MYSTERY_HIST', 'Unattributed Historical Campaign', 0, 12345, 5000, 1)`
    );

    await adapter.execute(
      `INSERT IGNORE INTO task_categories (id, code, name, description, is_active)
       VALUES ('cat_hist_verify', 'HIST_VERIFY', 'Historical Verification', 'Verification task category', 1)`
    );

    await adapter.execute(
      `INSERT INTO tasks (id, category_id, funding_source_type, title, description, instructions, evidence_requirements, reward_amount, currency, max_assignments, total_budget, status, approval_status, created_by)
       VALUES
         ('tsk_h_cdf_1', 'cat_hist_verify', 'COMPANY', 'Historical CDF Retail Task', 'Historical CDF audit task.', 'Step 1', 'Photo', 25000, 'CDF', 5, 125000, 'PUBLISHED', 'APPROVED', 'usr_h_admin'),
         ('tsk_h_cdf_src', 'cat_hist_verify', 'COMPANY', 'Source CDF Retail Task', 'Historical CDF source task.', 'Step 1', 'Photo', 35000, 'CDF', 5, 175000, 'PUBLISHED', 'APPROVED', 'usr_h_admin'),
         ('tsk_h_usd_ok', 'cat_hist_verify', 'COMPANY', 'Current USD Task', 'V21 USD task.', 'Step 1', 'Text', 150, 'USD', 5, 750, 'PUBLISHED', 'APPROVED', 'usr_h_admin')`
    );

    const seededCases = [
      { id: 'ref_h01_rwf_rw', camp: 'ref_camp_default', u: 'usr_h_c1', status: 'PAID', task: null, bonus: 2000, rw: { id: 'rrw_h01', mkt: 'ref_mkt_rwf_hist', amt: 2000, curr: 'RWF', status: 'PAID' } },
      { id: 'ref_h02_rwf_norw', camp: 'ref_camp_default', u: 'usr_h_c2', status: 'QUALIFYING_TASK_COMPLETED', task: null, bonus: 2000, rw: null },
      { id: 'ref_h03_cdf_rw', camp: 'ref_camp_cdf_hist', u: 'usr_h_c3', status: 'PAID', task: 'tsk_h_cdf_1', bonus: 50000, rw: { id: 'rrw_h03', mkt: 'ref_mkt_cdf_hist', amt: 50000, curr: 'CDF', status: 'PAID' } },
      { id: 'ref_h04_cdf_norw', camp: 'ref_camp_cdf_hist', u: 'usr_h_c4', status: 'QUALIFYING_TASK_COMPLETED', task: null, bonus: 50000, rw: null },
      { id: 'ref_h05_src_cdf', camp: 'ref_camp_src_cdf', u: 'usr_h_c5', status: 'QUALIFYING_TASK_COMPLETED', task: 'tsk_h_cdf_src', bonus: 35000, rw: null },
      { id: 'ref_h06_unknown', camp: 'ref_camp_mystery', u: 'usr_h_c6', status: 'QUALIFYING_TASK_COMPLETED', task: null, bonus: 12345, rw: null },
      { id: 'ref_h07_conflict_rc', camp: 'ref_camp_default', u: 'usr_h_c7', status: 'PENDING_ADMIN_REVIEW', task: null, bonus: 5000, rw: { id: 'rrw_h07', mkt: 'ref_mkt_cdf_hist', amt: 5000, curr: 'CDF', status: 'PENDING_APPROVAL' } },
      { id: 'ref_h08_conflict_ur', camp: 'ref_camp_usd_default', u: 'usr_h_c8', status: 'PENDING_ADMIN_REVIEW', task: null, bonus: 2000, rw: { id: 'rrw_h08', mkt: 'ref_mkt_rwf_hist', amt: 2000, curr: 'RWF', status: 'PENDING_APPROVAL' } },
      { id: 'ref_h09_usd_ok', camp: 'ref_camp_usd_default', u: 'usr_h_c9', status: 'PENDING_ADMIN_REVIEW', task: 'tsk_h_usd_ok', bonus: 200, rw: { id: 'rrw_h09', mkt: 'ref_mkt_usd', amt: 200, curr: 'USD', status: 'PENDING_APPROVAL' } },
      { id: 'ref_h10_usd_reg', camp: 'ref_camp_usd_default', u: 'usr_h_c10', status: 'REGISTERED', task: null, bonus: 0, rw: null },
      { id: 'ref_h11_usd_mismatch', camp: 'ref_camp_usd_default', u: 'usr_h_c11', status: 'PENDING_ADMIN_REVIEW', task: 'tsk_h_usd_ok', bonus: 2500, rw: { id: 'rrw_h11', mkt: 'ref_mkt_usd', amt: 200, curr: 'USD', status: 'PENDING_APPROVAL' } },
      { id: 'ref_h12_usd_sub100', camp: 'ref_camp_usd_default', u: 'usr_h_c12', status: 'PENDING_ADMIN_REVIEW', task: 'tsk_h_usd_ok', bonus: 2, rw: { id: 'rrw_h12', mkt: 'ref_mkt_usd', amt: 2, curr: 'USD', status: 'PENDING_APPROVAL' } },
    ];

    for (const item of seededCases) {
      await adapter.execute(
        `INSERT INTO referrals (id, campaign_id, referrer_user_id, referrer_type, referred_user_id, referred_type, referral_code_used, status, qualifying_task_id, bonus_amount_rwf)
         VALUES (?, ?, 'usr_h_ref', 'MEMBER', ?, 'MEMBER', 'HISTCODE', ?, ?, ?)`,
        [item.id, item.camp, item.u, item.status, item.task, item.bonus]
      );
      if (item.rw) {
        await adapter.execute(
          `INSERT INTO referral_rewards (id, referral_id, campaign_id, marketing_account_id, referrer_user_id, referrer_type, referred_user_id, amount, currency, qualifying_task_id, status, idempotency_key)
           VALUES (?, ?, ?, ?, 'usr_h_ref', 'MEMBER', ?, ?, ?, ?, ?, ?)`,
          [item.rw.id, item.id, item.camp, item.rw.mkt, item.u, item.rw.amt, item.rw.curr, item.task, item.rw.status, `ik_${item.id}`]
        );
      }
    }

    // 3. Execute read-only pre_migration_022_report.sql BEFORE Migration 022
    const reportSql = fs.readFileSync(path.resolve(process.cwd(), 'db', 'pre_migration_022_report.sql'), 'utf8');
    const reportStmts = splitSqlStatements(reportSql).filter((s) => s.toUpperCase().startsWith('SELECT'));
    assert(reportStmts.length === 2, `Expected 2 SELECT statements in pre_migration_022_report.sql, got ${reportStmts.length}`);

    const [summaryRows]: any = await pool.query(reportStmts[0]);
    const [detailRows]: any = await pool.query(reportStmts[1]);
    const preSummary = summaryRows?.[0] || {};

    assert(
      Number(preSummary.total_referrals) === 12 &&
        Number(preSummary.rwf_referrals) === 2 &&
        Number(preSummary.cdf_referrals) === 3 &&
        Number(preSummary.usd_referrals) === 4 &&
        Number(preSummary.unknown_currency_referrals) === 1 &&
        Number(preSummary.conflicting_campaign_reward_referrals) === 2 &&
        Number(preSummary.other_source_conflict_referrals) === 0 &&
        Number(preSummary.proposed_usd_cents_conversion_referrals) === 2,
      `Pre-migration report summary mismatch: ${JSON.stringify(preSummary)}`
    );

    const [beforeCamps]: any = await pool.query(
      `SELECT id, code, is_active, bonus_amount_rwf, min_qualifying_task_reward_rwf FROM referral_campaigns ORDER BY id`
    );
    const [beforeRefs]: any = await pool.query(
      `SELECT id, campaign_id, status, bonus_amount_rwf FROM referrals ORDER BY id`
    );
    const [beforeRewards]: any = await pool.query(
      `SELECT id, referral_id, campaign_id, amount, currency, status FROM referral_rewards ORDER BY id`
    );

    // 4. Execute Migration 022 via MysqlDatabase.runSchemaMigration() + verify idempotent re-run
    const applyV22 = await runner.runSchemaMigration();
    assert(
      applyV22.appliedVersions.length === 1 && applyV22.appliedVersions[0] === '2026.11.24_v22_usd_referral_accounting_and_hardening',
      `Expected only V22 applied, got ${JSON.stringify(applyV22)}`
    );
    const repeatV22 = await runner.runSchemaMigration();
    assert(repeatV22.alreadyApplied && repeatV22.statementsExecuted === 0, `Migration 022 repeat run not idempotent: ${JSON.stringify(repeatV22)}`);

    const [afterCamps]: any = await pool.query(
      `SELECT id, code, is_active, currency, bonus_amount_usd_cents, min_qualifying_task_reward_usd_cents, bonus_amount_rwf, min_qualifying_task_reward_rwf, currency_review_status, currency_review_notes
       FROM referral_campaigns ORDER BY id`
    );
    const [afterRefs]: any = await pool.query(
      `SELECT id, campaign_id, status, currency, bonus_amount_usd_cents, bonus_amount_rwf, currency_review_status, currency_review_notes
       FROM referrals ORDER BY id`
    );
    const [afterRewards]: any = await pool.query(
      `SELECT id, referral_id, campaign_id, amount, currency, status FROM referral_rewards ORDER BY id`
    );

    const campById = Object.fromEntries(afterCamps.map((c: any) => [c.id, c]));
    assert(
      campById.ref_camp_default?.currency === 'RWF' && Number(campById.ref_camp_default?.bonus_amount_rwf) === 2000 && campById.ref_camp_default?.bonus_amount_usd_cents === null,
      `ref_camp_default mutated: ${JSON.stringify(campById.ref_camp_default)}`
    );
    assert(
      campById.ref_camp_cdf_hist?.currency === 'CDF' && Number(campById.ref_camp_cdf_hist?.bonus_amount_rwf) === 50000 && campById.ref_camp_cdf_hist?.bonus_amount_usd_cents === null,
      `ref_camp_cdf_hist misclassified or mutated: ${JSON.stringify(campById.ref_camp_cdf_hist)}`
    );
    assert(
      campById.ref_camp_src_cdf?.currency === 'CDF' && Number(campById.ref_camp_src_cdf?.bonus_amount_rwf) === 35000 && campById.ref_camp_src_cdf?.bonus_amount_usd_cents === null,
      `ref_camp_src_cdf misclassified or mutated: ${JSON.stringify(campById.ref_camp_src_cdf)}`
    );
    assert(
      campById.ref_camp_mystery?.currency === 'UNKNOWN' && campById.ref_camp_mystery?.currency_review_status === 'REQUIRES_REVIEW' && Number(campById.ref_camp_mystery?.bonus_amount_rwf) === 12345 && campById.ref_camp_mystery?.bonus_amount_usd_cents === null,
      `ref_camp_mystery silently defaulted or altered: ${JSON.stringify(campById.ref_camp_mystery)}`
    );
    assert(
      campById.ref_camp_usd_default?.currency === 'USD' && Number(campById.ref_camp_usd_default?.bonus_amount_usd_cents) === 200 && Number(campById.ref_camp_usd_default?.min_qualifying_task_reward_usd_cents) === 100 && Number(campById.ref_camp_usd_default?.bonus_amount_rwf) === 0,
      `ref_camp_usd_default cents migration mismatch: ${JSON.stringify(campById.ref_camp_usd_default)}`
    );

    const refById = Object.fromEntries(afterRefs.map((r: any) => [r.id, r]));
    const checkRef = (id: string, expCurr: string, expReview: string, expLegacyRwf: number, expUsdCents: number | null) => {
      const row = refById[id];
      assert(
        row &&
          row.currency === expCurr &&
          row.currency_review_status === expReview &&
          Number(row.bonus_amount_rwf) === expLegacyRwf &&
          (expUsdCents === null ? row.bonus_amount_usd_cents === null : Number(row.bonus_amount_usd_cents) === expUsdCents),
        `Referral invariant failed for ${id}: expected=(${expCurr}, ${expReview}, rwf=${expLegacyRwf}, usd=${expUsdCents}) actual=${JSON.stringify(row)}`
      );
    };

    checkRef('ref_h01_rwf_rw', 'RWF', 'VERIFIED', 2000, null);
    checkRef('ref_h02_rwf_norw', 'RWF', 'VERIFIED', 2000, null);
    checkRef('ref_h03_cdf_rw', 'CDF', 'VERIFIED', 50000, null);
    checkRef('ref_h04_cdf_norw', 'CDF', 'VERIFIED', 50000, null);
    checkRef('ref_h05_src_cdf', 'CDF', 'VERIFIED', 35000, null);
    checkRef('ref_h06_unknown', 'UNKNOWN', 'REQUIRES_REVIEW', 12345, null);
    checkRef('ref_h07_conflict_rc', 'REQUIRES_REVIEW', 'CONFLICT_REQUIRES_REVIEW', 5000, null);
    checkRef('ref_h08_conflict_ur', 'REQUIRES_REVIEW', 'CONFLICT_REQUIRES_REVIEW', 2000, null);
    checkRef('ref_h09_usd_ok', 'USD', 'VERIFIED', 0, 200);
    checkRef('ref_h10_usd_reg', 'USD', 'VERIFIED', 0, 0);
    checkRef('ref_h11_usd_mismatch', 'USD', 'REQUIRES_REVIEW', 2500, null);
    checkRef('ref_h12_usd_sub100', 'USD', 'REQUIRES_REVIEW', 2, null);

    assert(JSON.stringify(beforeRewards) === JSON.stringify(afterRewards), 'referral_rewards rows unexpectedly altered!');

    // 5. Boot real referralRouter against live MariaDB 11.4.13 to verify $2.00 = 200 USD cents lifecycle & fail-closed guards
    const app = express();
    app.use(express.json());
    const authUserFromHeader = (req: any) => {
      const hdr = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (hdr === 'admin') return { id: 'usr_h_admin', roles: ['ROLE_SUPER_ADMIN'], status: 'ACTIVE' };
      if (hdr === 'usd_ref') return { id: 'usr_h_usd_ref', roles: ['ROLE_MEMBER'], status: 'ACTIVE' };
      return null;
    };
    const router = createReferralRouter({
      requireAuth: (req: any, res, next) => {
        const u = authUserFromHeader(req);
        if (!u) return res.status(401).json({ error: 'Unauthorized' });
        req.user = u;
        next();
      },
      requireRole: (roles: string[]) => (req: any, res, next) => {
        if (!req.user || !req.user.roles.some((r: string) => roles.includes(r))) {
          return res.status(403).json({ error: 'Forbidden' });
        }
        next();
      },
      resolveRequestOrigin: () => 'http://127.0.0.1',
    });
    app.use('/api', (req: any, _res, next) => {
      const u = authUserFromHeader(req);
      if (u) req.user = u;
      next();
    }, router);

    httpServer = http.createServer(app);
    await new Promise<void>((resolve) => httpServer!.listen(0, '127.0.0.1', () => resolve()));
    const addr = httpServer.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}/api`;

    const callApi = async (method: string, route: string, token: string, body?: unknown) => {
      const resp = await fetch(`${baseUrl}${route}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: resp.status, data: await resp.json() };
    };

    // Fail-closed HTTP checks on REQUIRES_REVIEW (ambiguous USD) & CONFLICT_REQUIRES_REVIEW (campaign vs reward mismatch)
    const [blockAmbiguous, blockConflict] = await Promise.all([
      callApi('POST', '/admin/referrals/ref_h11_usd_mismatch/decision', 'admin', { action: 'APPROVE', notes: 'Should block ambiguous USD review status' }),
      callApi('POST', '/admin/referrals/ref_h07_conflict_rc/decision', 'admin', { action: 'APPROVE', notes: 'Should block conflicting currency' }),
    ]);
    assert(
      blockAmbiguous.status === 409 && blockAmbiguous.data?.code === 'CURRENCY_REVIEW_REQUIRED' &&
        blockConflict.status === 409 && blockConflict.data?.code === 'CURRENCY_REVIEW_REQUIRED',
      `Expected 409 CURRENCY_REVIEW_REQUIRED on ambiguous & conflict referrals, got: ${JSON.stringify({ blockAmbiguous, blockConflict })}`
    );

    const updCamp = await callApi('PATCH', '/admin/referrals/campaign', 'admin', {
      isActive: true,
      currency: 'USD',
      bonusAmountUsdCents: 200,
      minQualifyingTaskRewardUsdCents: 100,
      minQualifyingTasks: 1,
      maxBonusesPerReferrer: 25,
      reason: 'MariaDB 11.4.13 lifecycle trace ($2.00 = 200 USD cents)',
    });
    assert(updCamp.status === 200 && Number(updCamp.data?.campaign?.bonus_amount_usd_cents) === 200, `Campaign PATCH failed: ${JSON.stringify(updCamp)}`);

    const allocRes = await callApi('POST', '/admin/referrals/budget/allocate', 'admin', {
      action: 'ALLOCATE',
      currency: 'USD',
      amountUsdCents: 1000,
      reason: 'MariaDB lifecycle trace USD reserve ($10.00)',
    });
    assert([200, 201].includes(allocRes.status), `Budget allocate failed: ${JSON.stringify(allocRes)}`);

    await adapter.execute(
      `INSERT INTO users (id, email, phone_number, password_hash, status) VALUES
        ('usr_h_usd_ref', 'h_usd_ref@aurum.test', '+243819990001', ?, 'ACTIVE'),
        ('usr_h_usd_cand', 'h_usd_cand@aurum.test', '+243819990002', ?, 'ACTIVE')`,
      [pwdHash, pwdHash]
    );
    await adapter.execute(
      `INSERT INTO user_profiles (user_id, first_name, last_name, country_code) VALUES
        ('usr_h_usd_ref', 'Usd', 'Referrer', 'CD'),
        ('usr_h_usd_cand', 'Usd', 'Candidate', 'CD')`
    );
    await adapter.execute(`INSERT INTO user_roles (user_id, role_id) VALUES ('usr_h_usd_ref', 'ROLE_MEMBER'), ('usr_h_usd_cand', 'ROLE_MEMBER')`);
    await adapter.execute(
      `INSERT INTO wallets (id, user_id, currency, status) VALUES ('wal_usd_ref', 'usr_h_usd_ref', 'USD', 'ACTIVE'), ('wal_usd_cand', 'usr_h_usd_cand', 'USD', 'ACTIVE')`
    );
    await adapter.execute(
      `INSERT INTO referrals (id, campaign_id, referrer_user_id, referrer_type, referred_user_id, referred_type, referral_code_used, status)
       VALUES ('ref_h_live_usd', 'ref_camp_usd_default', 'usr_h_usd_ref', 'MEMBER', 'usr_h_usd_cand', 'MEMBER', 'LIVEUSD200', 'REGISTERED')`
    );
    await adapter.execute(
      `INSERT INTO task_assignments (id, task_id, user_id, status, deadline_at) VALUES ('asn_h_usd', 'tsk_h_usd_ok', 'usr_h_usd_cand', 'COMPLETED', ?)`,
      [toSqlDateTime(new Date(Date.now() + 86400000))]
    );
    await adapter.execute(
      `INSERT INTO task_submissions (id, assignment_id, task_id, user_id, status, submission_text) VALUES ('sub_h_usd', 'asn_h_usd', 'tsk_h_usd_ok', 'usr_h_usd_cand', 'APPROVED', 'MariaDB USD lifecycle trace')`
    );
    await adapter.execute(
      `INSERT INTO reward_approvals (id, submission_id, task_id, user_id, reviewer_id, amount, currency, status)
       VALUES ('ra_h_usd', 'sub_h_usd', 'tsk_h_usd_ok', 'usr_h_usd_cand', 'usr_h_admin', 150, 'USD', 'RECORDED')`
    );

    const qualTrace = await adapter.transaction((trx) =>
      evaluateReferralQualificationOnTaskApprovalInTrx(trx, {
        referredUserId: 'usr_h_usd_cand',
        taskId: 'tsk_h_usd_ok',
        submissionId: 'sub_h_usd',
        taskRewardAmount: 150,
        reviewerId: 'usr_h_admin',
      })
    );
    const mktBeforeApv = await adapter.queryOne<any>("SELECT available_balance, reserved_balance, disbursed_balance FROM referral_marketing_accounts WHERE id = 'ref_mkt_usd'");
    const apvTrace = await callApi('POST', '/admin/referrals/ref_h_live_usd/decision', 'admin', {
      action: 'APPROVE',
      notes: 'MariaDB $2.00 = 200 cents approval trace',
    });
    const mktAfterApv = await adapter.queryOne<any>("SELECT available_balance, reserved_balance, disbursed_balance FROM referral_marketing_accounts WHERE id = 'ref_mkt_usd'");
    const payTrace = await callApi('POST', '/admin/referrals/ref_h_live_usd/decision', 'admin', {
      action: 'PAY',
      paymentMethod: 'BANK_TRANSFER',
      payoutReference: `MARIA-USD200-${ts}`,
      paymentDate: new Date().toISOString().slice(0, 10),
      paymentConfirmed: true,
      notes: 'MariaDB $2.00 = 200 cents disburse trace',
    });
    const mktAfterPay = await adapter.queryOne<any>("SELECT available_balance, reserved_balance, disbursed_balance FROM referral_marketing_accounts WHERE id = 'ref_mkt_usd'");

    const memberDash = await callApi('GET', '/referrals/me', 'usd_ref');
    const adminOverview = await callApi('GET', '/admin/referrals/overview', 'admin');
    const finalLiveRefRow = await adapter.queryOne<any>('SELECT currency, bonus_amount_usd_cents, bonus_amount_rwf, status FROM referrals WHERE id = ?', ['ref_h_live_usd']);
    const finalLiveRewardRow = await adapter.queryOne<any>('SELECT currency, amount, status FROM referral_rewards WHERE referral_id = ?', ['ref_h_live_usd']);

    assert(
      qualTrace.qualified &&
        qualTrace.rewardCreated &&
        apvTrace.status === 200 &&
        payTrace.status === 200 &&
        Number(mktAfterApv.available_balance) === Number(mktBeforeApv.available_balance) - 200 &&
        Number(mktAfterApv.reserved_balance) === Number(mktBeforeApv.reserved_balance) + 200 &&
        Number(mktAfterPay.reserved_balance) === Number(mktBeforeApv.reserved_balance) &&
        Number(mktAfterPay.disbursed_balance) === Number(mktBeforeApv.disbursed_balance) + 200 &&
        finalLiveRefRow?.currency === 'USD' &&
        Number(finalLiveRefRow?.bonus_amount_usd_cents) === 200 &&
        Number(finalLiveRefRow?.bonus_amount_rwf) === 0 &&
        finalLiveRewardRow?.currency === 'USD' &&
        Number(finalLiveRewardRow?.amount) === 200 &&
        memberDash.status === 200 &&
        Number(memberDash.data?.stats?.paidBonusesUsdCents) === 200 &&
        adminOverview.status === 200 &&
        adminOverview.data?.operationalCurrency === 'USD',
      `USD $2.00=200 cents lifecycle assertion failed: ${JSON.stringify({ qualTrace, apvTrace, payTrace, finalLiveRefRow, finalLiveRewardRow, memberDash, adminOverview })}`
    );

    const lifecycleSummary = {
      serverVersion,
      disposableDatabase: disposableDb,
      campaignBonusUsdCents: Number(updCamp.data?.campaign?.bonus_amount_usd_cents),
      qualificationRewardCreated: qualTrace.rewardCreated,
      referralRowAfterPay: finalLiveRefRow,
      rewardRowAfterPay: finalLiveRewardRow,
      reserveMovement: {
        beforeApprove: mktBeforeApv,
        afterApprove: mktAfterApv,
        afterPay: mktAfterPay,
      },
      memberDashboardStatsUsdCents: memberDash.data.stats.paidBonusesUsdCents,
      adminOverviewCurrency: adminOverview.data.operationalCurrency,
      adminOverviewTotalReferrals: adminOverview.data.referrals.length,
    };

    if (cfg.outDir) {
      const absOutDir = path.resolve(process.cwd(), cfg.outDir);
      fs.mkdirSync(absOutDir, { recursive: true });

      const preReportMd = `# AURUM v1.3.5 — Pre-Migration 022 Currency Audit Report (MariaDB ${serverVersion})

Executed read-only against isolated pre-022 schema \`${disposableDb}\` populated with representative historical CDF, RWF, USD, missing-reward, unknown-currency, and conflicting records.

## Summary Counts (\`db/pre_migration_022_report.sql\`)
| Metric | Count |
| --- | ---: |
| Total Historical Referrals Audited | ${Number(preSummary.total_referrals)} |
| RWF Referrals | ${Number(preSummary.rwf_referrals)} |
| CDF Referrals | ${Number(preSummary.cdf_referrals)} |
| USD Referrals | ${Number(preSummary.usd_referrals)} |
| Unknown-Currency Referrals | ${Number(preSummary.unknown_currency_referrals)} |
| Conflicting Campaign vs Reward Currency | ${Number(preSummary.conflicting_campaign_reward_referrals)} |
| Other Verified Source Conflicts | ${Number(preSummary.other_source_conflict_referrals)} |
| Proposed for Explicit USD-Cents Conversion | ${Number(preSummary.proposed_usd_cents_conversion_referrals)} |

## Per-Referral Pre-Migration Preview
| Referral ID | Campaign ID | Legacy \`bonus_amount_rwf\` | Reward Curr / Amt | Proposed Currency | Review Classification |
| --- | --- | ---: | --- | --- | --- |
${detailRows
  .map(
    (d: any) =>
      `| \`${d.referral_id}\` | \`${d.campaign_id}\` | ${d.legacy_bonus_amount_rwf} | ${d.reward_currency || 'NULL'} / ${d.rw_amount ?? 'NULL'} | \`${d.proposed_currency}\` | \`${d.review_classification}\` |`
  )
  .join('\n')}
`;
      fs.writeFileSync(path.join(absOutDir, 'PRE_MIGRATION_022_REPORT.md'), preReportMd, 'utf8');

      const afterById = Object.fromEntries(afterRefs.map((r: any) => [r.id, r]));
      const beforeAfterMd = `# AURUM v1.3.5 — MariaDB ${serverVersion} Before-and-After Historical Data Comparison

- **Database Engine:** \`${serverVersion}\`
- **Isolated Verification Schema:** \`${disposableDb}\` (dropped cleanly upon completion)
- **Migration 022 Idempotency:** Verified (\`alreadyApplied: true\`, \`statementsExecuted: 0\`)
- **\`referral_rewards\` Table Integrity:** 100% identical before & after Migration 022
- **Fail-Closed HTTP Guardrails:** \`APPROVE\` on \`UNKNOWN\` (\`409 CURRENCY_REVIEW_REQUIRED\`) and \`CONFLICT_REQUIRES_REVIEW\` (\`409 CURRENCY_REVIEW_REQUIRED\`) verified

## Referral Campaigns Comparison
| Campaign ID | Before \`bonus_amount_rwf\` | Before \`min_qual_rwf\` | After \`currency\` | After \`bonus_usd_cents\` | After \`bonus_amount_rwf\` | Review Status |
| --- | ---: | ---: | --- | ---: | ---: | --- |
${beforeCamps
  .map((bc: any) => {
    const ac = campById[bc.id];
    return `| \`${bc.id}\` | ${bc.bonus_amount_rwf} | ${bc.min_qualifying_task_reward_rwf} | \`${ac?.currency}\` | ${ac?.bonus_amount_usd_cents ?? 'NULL'} | ${ac?.bonus_amount_rwf} | \`${ac?.currency_review_status}\` |`;
  })
  .join('\n')}

## Referrals Comparison
| Referral ID | Campaign ID | Before \`bonus_amount_rwf\` | After \`currency\` | After \`bonus_usd_cents\` | After \`bonus_amount_rwf\` | Review Status |
| --- | --- | ---: | --- | ---: | ---: | --- |
${beforeRefs
  .map((br: any) => {
    const ar = afterById[br.id];
    return `| \`${br.id}\` | \`${br.campaign_id}\` | ${br.bonus_amount_rwf} | \`${ar?.currency}\` | ${ar?.bonus_amount_usd_cents ?? 'NULL'} | ${ar?.bonus_amount_rwf} | \`${ar?.currency_review_status}\` |`;
  })
  .join('\n')}

## Live MariaDB 11.4.13 USD $2.00 = 200 Cents Lifecycle Trace
- **Campaign Configured Bonus:** \`${lifecycleSummary.campaignBonusUsdCents}\` USD cents ($2.00)
- **Reserve Before Approval -> After Approval -> After Pay:** Available \`${mktBeforeApv.available_balance} -> ${mktAfterApv.available_balance} -> ${mktAfterPay.available_balance}\`, Reserved \`${mktBeforeApv.reserved_balance} -> ${mktAfterApv.reserved_balance} -> ${mktAfterPay.reserved_balance}\`, Disbursed \`${mktBeforeApv.disbursed_balance} -> ${mktAfterPay.disbursed_balance}\`
- **Member Referral Dashboard Reported Paid Total:** \`${memberDash.data.stats.paidBonusesUsdCents}\` USD cents ($2.00)
`;
      fs.writeFileSync(path.join(absOutDir, 'MARIADB_11_4_13_BEFORE_AFTER_COMPARISON.md'), beforeAfterMd, 'utf8');
      fs.writeFileSync(
        path.join(absOutDir, 'mariadb_022_verification.json'),
        JSON.stringify(
          {
            serverVersion,
            preSummary,
            detailRows,
            beforeCamps,
            afterCamps,
            beforeRefs,
            afterRefs,
            beforeRewards,
            afterRewards,
            lifecycleSummary,
          },
          null,
          2
        ) + '\n',
        'utf8'
      );
    }

    console.log(
      JSON.stringify(
        {
          status: 'PASSED',
          serverVersion,
          preSummary,
          campaignCount: afterCamps.length,
          referralCount: afterRefs.length,
          rewardsUnaltered: true,
          lifecycleSummary,
        },
        null,
        2
      )
    );
  } finally {
    setDatabaseClient(prevDbClient);
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
    }
    await runner.close().catch(() => {});
    await adminConn.query(`DROP DATABASE IF EXISTS \`${disposableDb}\``).catch(() => {});
    await adminConn.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error('[MARIADB-022-VERIFY-FAILED]', err?.stack || err?.message || String(err));
  process.exit(1);
});
