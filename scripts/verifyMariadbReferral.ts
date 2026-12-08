/**
 * AURUM — Fail-Closed Disposable MariaDB 11.4 Migration & 10% Referral Integration Verifier
 *
 * SAFETY POLICY (FAIL CLOSED):
 *   - Requires explicit `--confirm-disposable` CLI flag.
 *   - Requires non-empty MARIADB_TEST_HOST, MARIADB_TEST_PORT, MARIADB_TEST_USER,
 *     MARIADB_TEST_PASSWORD, and MARIADB_TEST_DATABASE.
 *   - Enforces explicit host allowlist (localhost / 127.0.0.1 / ::1, or explicit
 *     non-production MARIADB_TEST_ALLOWED_HOSTS). Rejects production hosts/domains.
 *   - Enforces strict disposable database naming (`aurum_disposable*` or `aurum_test_*`);
 *     always rejects `newsycpt_paid`, `*prod*`, `*live*`, `*staging*`.
 *   - Enforces dedicated non-production database user (rejects `root`, `newsycpt*`, `*prod*`).
 *   - Verifies server identity & version (`SELECT VERSION() AS ver`) BEFORE any migrations:
 *     requires MariaDB 11.4 (`11.4.x` + `MariaDB`).
 *   - Verifies target schema is completely empty (`information_schema.TABLES` count === 0)
 *     BEFORE running migrations V1..V10. Never drops, truncates, or resets pre-existing tables.
 *   - Never prints credentials or passwords in logs or error output.
 *   - Cleans up ONLY records created by this verifier run in reverse foreign-key order.
 *
 * Usage:
 *   npx tsx scripts/verifyMariadbReferral.ts --confirm-disposable
 */

import mysql from 'mysql2/promise';
import { MysqlDatabase } from '../src/server/dbMysql.ts';
import {
  MysqlAdapter,
  setDatabaseClient,
  generateId,
  hashPassword,
  toSqlDateTime,
  verifyWalletLedgerInvariants,
} from '../src/server/db.ts';
import {
  processPackagePurchaseReferralCommissionInTrx,
  processPackagePurchaseCommissionReversalInTrx,
  listReversalPendingCommissionCases,
  resolveReversalPendingCommission,
} from '../src/server/referralService.ts';
import {
  applyWalletTransactionInTrx,
  decideWalletAdjustment,
} from '../src/server/walletService.ts';

interface TrackedRecords {
  notificationUserIds: string[];
  auditUserIds: string[];
  referralIds: string[];
  adjustmentRequestIds: string[];
  commissionIds: string[];
  walletIds: string[];
  paymentIds: string[];
  subscriptionIds: string[];
  clientIds: string[];
  userIds: string[];
  planIds: string[];
}

const DEFAULT_ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const FORBIDDEN_DB_PATTERN = /(newsycpt|prod|production|live|staging|cpanel)/i;
const STRICT_DISPOSABLE_DB_PATTERN = /^(aurum_disposable[a-z0-9_]*|aurum_test_[a-z0-9_]+)$/;
const FORBIDDEN_USER_PATTERN = /^(root|admin|master|mysql|mariadb)$|newsycpt|prod|production|live|staging/i;
const FORBIDDEN_HOST_PATTERN = /(aparthotel|cpanel|prod|production|live|newsycpt|\*)/i;

function sanitizeErrorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const pwd = process.env.MARIADB_TEST_PASSWORD || '';
  if (pwd && msg.includes(pwd)) {
    return msg.split(pwd).join('[REDACTED]');
  }
  return msg;
}

function validateFailClosedConfig(args: string[]) {
  if (!args.includes('--confirm-disposable')) {
    console.error(
      '[MARIADB-VERIFY-BLOCKED] Refusing to run without explicit --confirm-disposable flag.'
    );
    process.exit(2);
  }

  const host = String(process.env.MARIADB_TEST_HOST || '').trim();
  const rawPort = String(process.env.MARIADB_TEST_PORT || '').trim();
  const user = String(process.env.MARIADB_TEST_USER || '').trim();
  const password = process.env.MARIADB_TEST_PASSWORD;
  const database = String(process.env.MARIADB_TEST_DATABASE || '').trim();

  if (!host || !rawPort || !user || !password || password.length === 0 || !database) {
    console.error(
      '[MARIADB-VERIFY-BLOCKED] All disposable variables are required and non-empty: MARIADB_TEST_HOST, MARIADB_TEST_PORT, MARIADB_TEST_USER, MARIADB_TEST_PASSWORD, MARIADB_TEST_DATABASE.'
    );
    process.exit(2);
  }

  const port = Number.parseInt(rawPort, 10);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || String(port) !== rawPort) {
    console.error(`[MARIADB-VERIFY-BLOCKED] Invalid MARIADB_TEST_PORT '${rawPort}'.`);
    process.exit(2);
  }

  const allowedHosts = new Set(DEFAULT_ALLOWED_HOSTS);
  const extraHostsRaw = String(process.env.MARIADB_TEST_ALLOWED_HOSTS || '').trim();
  if (extraHostsRaw) {
    for (const h of extraHostsRaw.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (FORBIDDEN_HOST_PATTERN.test(h)) {
        console.error(
          `[MARIADB-VERIFY-ABORT] Rejected unsafe host '${h}' in MARIADB_TEST_ALLOWED_HOSTS.`
        );
        process.exit(3);
      }
      allowedHosts.add(h);
    }
  }

  if (FORBIDDEN_HOST_PATTERN.test(host) || !allowedHosts.has(host)) {
    console.error(
      `[MARIADB-VERIFY-ABORT] Refusing to connect to unapproved host '${host}'. Only loopback or explicitly allowed non-production hosts are permitted.`
    );
    process.exit(3);
  }

  if (
    FORBIDDEN_DB_PATTERN.test(database) ||
    !STRICT_DISPOSABLE_DB_PATTERN.test(database) ||
    (process.env.MYSQL_DATABASE && database === process.env.MYSQL_DATABASE.trim())
  ) {
    console.error(
      `[MARIADB-VERIFY-ABORT] Refusing database '${database}'. Must match 'aurum_disposable*' or 'aurum_test_*' and never target production/staging schemas.`
    );
    process.exit(3);
  }

  if (
    FORBIDDEN_USER_PATTERN.test(user) ||
    (process.env.MYSQL_USER && user === process.env.MYSQL_USER.trim())
  ) {
    console.error(
      `[MARIADB-VERIFY-ABORT] Refusing privileged or production-like DB user '${user}'. Use a dedicated disposable test user.`
    );
    process.exit(3);
  }

  return { host, port, user, password, database };
}

async function preflightVerifyServerAndEmptySchema(cfg: {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}): Promise<{ serverVersion: string }> {
  let conn: mysql.Connection | null = null;
  try {
    conn = await mysql.createConnection({
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      password: cfg.password,
      database: cfg.database,
      connectTimeout: 8000,
    });

    const [verRows]: any = await conn.query('SELECT VERSION() AS ver');
    const serverVersion = String(verRows?.[0]?.ver || '').trim();
    if (!serverVersion) {
      throw new Error('Server version query returned empty result; failing closed.');
    }
    const isMariaDb114 = /mariadb/i.test(serverVersion) && /(^|[^0-9])11\.4\.\d+/i.test(serverVersion);
    if (!isMariaDb114) {
      throw new Error(
        `Incompatible database engine/version '${serverVersion}'. Strict MariaDB 11.4 (e.g., 11.4.x-MariaDB) is required.`
      );
    }

    const [tblRows]: any = await conn.query(
      'SELECT COUNT(*) AS table_count FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?',
      [cfg.database]
    );
    const tableCount = Number(tblRows?.[0]?.table_count ?? -1);
    if (tableCount !== 0) {
      throw new Error(
        `Target database '${cfg.database}' is NOT empty (found ${tableCount} pre-existing table(s)). Refusing to drop, truncate, overwrite, or reset existing data.`
      );
    }

    return { serverVersion };
  } finally {
    if (conn) {
      await conn.end().catch(() => {});
    }
  }
}

async function deleteWhereIn(
  adapter: any,
  table: string,
  column: string,
  ids: string[]
) {
  const unique = Array.from(new Set(ids.filter(Boolean)));
  if (unique.length === 0) return;
  const placeholders = unique.map(() => '?').join(', ');
  await adapter.execute(`DELETE FROM ${table} WHERE ${column} IN (${placeholders})`, unique);
}

async function safeCleanupTrackedRecords(adapter: any, tracked: TrackedRecords) {
  // Delete ONLY rows created by this verifier run in strict reverse FK order
  await deleteWhereIn(adapter, 'notifications', 'user_id', tracked.notificationUserIds);
  await deleteWhereIn(adapter, 'audit_logs', 'user_id', tracked.auditUserIds);
  await deleteWhereIn(adapter, 'referral_events', 'referral_id', tracked.referralIds);
  await deleteWhereIn(adapter, 'wallet_adjustment_requests', 'id', tracked.adjustmentRequestIds);
  await deleteWhereIn(adapter, 'referral_purchase_commissions', 'id', tracked.commissionIds);
  await deleteWhereIn(adapter, 'wallet_transactions', 'user_id', tracked.userIds);
  await deleteWhereIn(adapter, 'referrals', 'id', tracked.referralIds);
  await deleteWhereIn(adapter, 'referral_profiles', 'user_id', tracked.userIds);
  await deleteWhereIn(adapter, 'membership_payments', 'id', tracked.paymentIds);
  await deleteWhereIn(adapter, 'subscriptions', 'id', tracked.subscriptionIds);
  await deleteWhereIn(adapter, 'external_clients', 'id', tracked.clientIds);
  await deleteWhereIn(adapter, 'wallets', 'id', tracked.walletIds);
  await deleteWhereIn(adapter, 'user_roles', 'user_id', tracked.userIds);
  await deleteWhereIn(adapter, 'user_profiles', 'user_id', tracked.userIds);
  await deleteWhereIn(adapter, 'users', 'id', tracked.userIds);
  await deleteWhereIn(adapter, 'membership_plans', 'id', tracked.planIds);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`[ASSERTION-FAILED] ${message}`);
  }
}

async function main() {
  const cfg = validateFailClosedConfig(process.argv.slice(2));
  const { serverVersion } = await preflightVerifyServerAndEmptySchema(cfg);

  const mysqlDb = new MysqlDatabase({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
  });

  const plan = mysqlDb.getMigrationPlan();
  console.log('[MARIADB-VERIFY] Verified disposable target (credentials redacted):');
  console.log(
    JSON.stringify(
      {
        host: cfg.host,
        port: cfg.port,
        database: cfg.database,
        user: cfg.user,
        serverVersion,
        migrationPlan: plan.map((s) => ({ order: s.order, version: s.version, file: s.relativeParts.join('/') })),
      },
      null,
      2
    )
  );

  const connected = await mysqlDb.connect();
  assert(connected, `Unable to connect pool to ${cfg.host}:${cfg.port}/${cfg.database}`);

  const tracked: TrackedRecords = {
    notificationUserIds: [],
    auditUserIds: [],
    referralIds: [],
    adjustmentRequestIds: [],
    commissionIds: [],
    walletIds: [],
    paymentIds: [],
    subscriptionIds: [],
    clientIds: [],
    userIds: [],
    planIds: [],
  };

  let adapter: MysqlAdapter | null = null;

  try {
    // 1. Run full V1..V10 migrations in exact order on clean empty schema
    const migRes1 = await mysqlDb.runSchemaMigration({ dryRun: false });
    assert(
      migRes1.success && migRes1.appliedVersions.length === 10 && migRes1.verification.isUpToDate,
      `Expected 10 clean migrations applied, got ${JSON.stringify({
        success: migRes1.success,
        applied: migRes1.appliedVersions,
        isUpToDate: migRes1.verification.isUpToDate,
      })}`
    );
    const appliedOrder = migRes1.appliedVersions;
    assert(
      appliedOrder[0] === '2026.03.01_v1' &&
        appliedOrder[8] === '2026.05.20_v9_fraud_status_compatibility' &&
        appliedOrder[9] === '2026.06.01_v10_purchase_referral_commissions',
      `Unexpected migration order: ${JSON.stringify(appliedOrder)}`
    );
    console.log('[PASS 01] Applied V1..V10 in exact order on empty MariaDB 11.4 schema.');

    // 2. Repeated migration run is idempotent and checksums match
    const migRes2 = await mysqlDb.runSchemaMigration({ dryRun: false });
    assert(
      migRes2.success &&
        migRes2.alreadyApplied &&
        migRes2.appliedVersions.length === 0 &&
        migRes2.verification.isUpToDate &&
        migRes2.verification.checksumMismatches.length === 0 &&
        migRes2.verification.items.every((i) => i.checksumStatus === 'MATCH'),
      `Repeated idempotent migration / checksum check failed: ${JSON.stringify(migRes2.verification)}`
    );
    console.log('[PASS 02] Verified idempotent migration re-run and all 10 SHA-256 checksums MATCH.');

    adapter = mysqlDb.getAdapter()!;
    setDatabaseClient(adapter);

    // 3. Verify referral_purchase_commissions schema & FK ON DELETE RESTRICT rules
    const fkRows = await adapter.queryAll<any>(
      `SELECT CONSTRAINT_NAME, DELETE_RULE
       FROM information_schema.REFERENTIAL_CONSTRAINTS
       WHERE CONSTRAINT_SCHEMA = ? AND TABLE_NAME = 'referral_purchase_commissions'`,
      [cfg.database]
    );
    assert(
      fkRows.length >= 8 && fkRows.every((r: any) => r.DELETE_RULE === 'RESTRICT'),
      `Expected >= 8 ON DELETE RESTRICT FKs on referral_purchase_commissions, got ${JSON.stringify(fkRows)}`
    );
    console.log(`[PASS 03] Verified ${fkRows.length} ON DELETE RESTRICT foreign keys on referral_purchase_commissions.`);

    // 4. Seed disposable actors, roles, plan, and referrals
    const ts = Date.now();
    const nowSql = toSqlDateTime();
    const expSql = toSqlDateTime(new Date(Date.now() + 30 * 86400000));
    const pwdHash = await hashPassword('DisposableMariaTest#2026!');

    const admin1Id = generateId('usr_madm1');
    const admin2Id = generateId('usr_madm2');
    const referrerId = generateId('usr_mref');
    const buyerId = generateId('usr_mbuy');
    const buyerOddId = generateId('usr_modd');
    const clientUserId = generateId('usr_mcli');
    const usdReferrerId = generateId('usr_musd');
    const usdBuyerId = generateId('usr_musdb');
    const clientId = generateId('cli_m');
    const planId = `plan_maria_${ts}`;
    const oddPlanId = `plan_maria_odd_${ts}`;

    tracked.planIds.push(planId, oddPlanId);
    tracked.clientIds.push(clientId);

    await adapter.execute(
      `INSERT IGNORE INTO roles (id, name, description)
       VALUES ('ROLE_MEMBER', 'Member', 'Member'),
              ('ROLE_CLIENT', 'Client', 'Client'),
              ('ROLE_FINANCE_ADMIN', 'Finance Admin', 'Finance Admin'),
              ('ROLE_SUPER_ADMIN', 'Super Admin', 'Super Admin')`
    );

    await adapter.execute(
      `INSERT IGNORE INTO system_settings (setting_key, setting_value, value_type, category)
       VALUES ('WALLET_DUAL_APPROVAL_THRESHOLD_RWF', '50000', 'NUMBER', 'FINANCE'),
              ('WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL', 'true', 'BOOLEAN', 'FINANCE'),
              ('WALLET_WITHDRAWAL_REQUIRES_DUAL_CONTROL', 'true', 'BOOLEAN', 'FINANCE'),
              ('MINIMUM_PAYOUT_RWF', '5000', 'NUMBER', 'FINANCE')`
    );

    await adapter.execute(
      `INSERT INTO membership_plans (id, code, name, description, price_rwf, price_usd, billing_period_days, max_concurrent_assignments, is_active)
       VALUES (?, ?, 'Maria Standard Plan', 'Standard 25k plan', 25000, 18, 30, 5, 1),
              (?, ?, 'Maria Odd Precision Plan', 'Odd 10005 plan', 10005, 8, 30, 5, 1)`,
      [planId, `MPLAN_${ts}`, oddPlanId, `MPLAN_ODD_${ts}`]
    );

    const actors = [
      { id: admin1Id, email: `m_adm1_${ts}@aurum.test`, phone: `+2507801${String(ts).slice(-5)}`, role: 'ROLE_FINANCE_ADMIN', currency: 'RWF' },
      { id: admin2Id, email: `m_adm2_${ts}@aurum.test`, phone: `+2507802${String(ts).slice(-5)}`, role: 'ROLE_SUPER_ADMIN', currency: 'RWF' },
      { id: referrerId, email: `m_ref_${ts}@aurum.test`, phone: `+2507803${String(ts).slice(-5)}`, role: 'ROLE_MEMBER', currency: 'RWF' },
      { id: buyerId, email: `m_buy_${ts}@aurum.test`, phone: `+2507804${String(ts).slice(-5)}`, role: 'ROLE_MEMBER', currency: 'RWF' },
      { id: buyerOddId, email: `m_odd_${ts}@aurum.test`, phone: `+2507805${String(ts).slice(-5)}`, role: 'ROLE_MEMBER', currency: 'RWF' },
      { id: clientUserId, email: `m_cli_${ts}@aurum.test`, phone: `+2507806${String(ts).slice(-5)}`, role: 'ROLE_CLIENT', currency: 'RWF' },
      { id: usdReferrerId, email: `m_usdr_${ts}@aurum.test`, phone: `+2507807${String(ts).slice(-5)}`, role: 'ROLE_MEMBER', currency: 'USD' },
      { id: usdBuyerId, email: `m_usdb_${ts}@aurum.test`, phone: `+2507808${String(ts).slice(-5)}`, role: 'ROLE_MEMBER', currency: 'RWF' },
    ];

    for (const u of actors) {
      const wId = generateId('wal_m');
      tracked.userIds.push(u.id);
      tracked.notificationUserIds.push(u.id);
      tracked.auditUserIds.push(u.id);
      tracked.walletIds.push(wId);

      await adapter.execute(
        `INSERT INTO users (id, email, phone_number, password_hash, status) VALUES (?, ?, ?, ?, 'ACTIVE')`,
        [u.id, u.email, u.phone, pwdHash]
      );
      await adapter.execute(
        `INSERT INTO user_profiles (user_id, first_name, last_name, country_code) VALUES (?, 'Maria', 'Verifier', 'RW')`,
        [u.id]
      );
      await adapter.execute(`INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)`, [u.id, u.role]);
      await adapter.execute(
        `INSERT INTO wallets (id, user_id, currency, status) VALUES (?, ?, ?, 'ACTIVE')`,
        [wId, u.id, u.currency]
      );
    }

    await adapter.execute(
      `INSERT INTO external_clients (id, user_id, client_type, business_name, contact_person, email, phone_number, country, account_status, verification_status)
       VALUES (?, ?, 'BUSINESS', 'Maria Alias Safe Co', 'Contact', ?, '+250780999001', 'RW', 'ACTIVE', 'VERIFIED')`,
      [clientId, clientUserId, `m_cli_${ts}@aurum.test`]
    );

    const referralId = generateId('ref_m1');
    const oddReferralId = generateId('ref_m2');
    const clientReferralId = generateId('ref_mc');
    const usdReferralId = generateId('ref_mu');
    tracked.referralIds.push(referralId, oddReferralId, clientReferralId, usdReferralId);

    await adapter.execute(
      `INSERT INTO referrals (id, campaign_id, referrer_user_id, referrer_type, referred_user_id, referred_type, referral_code_used, status)
       VALUES (?, 'ref_camp_default', ?, 'MEMBER', ?, 'MEMBER', ?, 'REGISTERED'),
              (?, 'ref_camp_default', ?, 'MEMBER', ?, 'MEMBER', ?, 'REGISTERED'),
              (?, 'ref_camp_default', ?, 'MEMBER', ?, 'CLIENT', ?, 'REGISTERED'),
              (?, 'ref_camp_default', ?, 'MEMBER', ?, 'MEMBER', ?, 'REGISTERED')`,
      [
        referralId, referrerId, buyerId, `MCODE_${ts}`,
        oddReferralId, referrerId, buyerOddId, `MCODE_${ts}`,
        clientReferralId, referrerId, clientUserId, `MCODE_${ts}`,
        usdReferralId, usdReferrerId, usdBuyerId, `MCODEU_${ts}`,
      ]
    );
    await adapter.execute(`UPDATE referrals SET referred_client_id = ? WHERE id = ?`, [clientId, clientReferralId]);

    const subId = generateId('sub_m1');
    const paymentId = generateId('pay_m1');
    const oddSubId = generateId('sub_modd');
    const oddPayId = generateId('pay_modd');
    const usdSubId = generateId('sub_musd');
    const usdPayId = generateId('pay_musd');
    tracked.subscriptionIds.push(subId, oddSubId, usdSubId);
    tracked.paymentIds.push(paymentId, oddPayId, usdPayId);

    await adapter.execute(
      `INSERT INTO subscriptions (id, user_id, plan_id, status, starts_at, expires_at)
       VALUES (?, ?, ?, 'ACTIVE', ?, ?),
              (?, ?, ?, 'ACTIVE', ?, ?),
              (?, ?, ?, 'ACTIVE', ?, ?)`,
      [
        subId, buyerId, planId, nowSql, expSql,
        oddSubId, buyerOddId, oddPlanId, nowSql, expSql,
        usdSubId, usdBuyerId, planId, nowSql, expSql,
      ]
    );
    await adapter.execute(
      `INSERT INTO membership_payments (id, subscription_id, user_id, amount, currency, payment_method, status, provider_reference, paid_at)
       VALUES (?, ?, ?, 25000, 'RWF', 'PESAPAL', 'SUCCESSFUL', ?, ?),
              (?, ?, ?, 10005, 'RWF', 'PESAPAL', 'SUCCESSFUL', ?, ?),
              (?, ?, ?, 25000, 'RWF', 'PESAPAL', 'SUCCESSFUL', ?, ?)`,
      [
        paymentId, subId, buyerId, `MPESA-${ts}-1`, nowSql,
        oddPayId, oddSubId, buyerOddId, `MPESA-${ts}-ODD`, nowSql,
        usdPayId, usdSubId, usdBuyerId, `MPESA-${ts}-USD`, nowSql,
      ]
    );

    // 5. Concurrent commission execution -> strictly 1 credit of 2,500 RWF
    const [conc1, conc2] = await Promise.all([
      adapter.transaction((trx: any) =>
        processPackagePurchaseReferralCommissionInTrx(trx, {
          paymentId,
          subscriptionId: subId,
          referredUserId: buyerId,
          packageId: planId,
          packageName: 'Maria Standard Plan',
          paidAmount: 25000,
          paidCurrency: 'RWF',
          providerReference: `MPESA-${ts}-1`,
          confirmedAtSql: nowSql,
        })
      ),
      adapter.transaction((trx: any) =>
        processPackagePurchaseReferralCommissionInTrx(trx, {
          paymentId,
          subscriptionId: subId,
          referredUserId: buyerId,
          packageId: planId,
          packageName: 'Maria Standard Plan',
          paidAmount: 25000,
          paidCurrency: 'RWF',
          providerReference: `MPESA-${ts}-1`,
          confirmedAtSql: nowSql,
        })
      ),
    ]);

    const mainComm = conc1.commission || conc2.commission;
    if (mainComm?.id) tracked.commissionIds.push(mainComm.id);

    // Duplicate sequential call also returns idempotently with 1 row total
    const dupSeq = await adapter.transaction((trx: any) =>
      processPackagePurchaseReferralCommissionInTrx(trx, {
        paymentId,
        subscriptionId: subId,
        referredUserId: buyerId,
        packageId: planId,
        packageName: 'Maria Standard Plan',
        paidAmount: 25000,
        paidCurrency: 'RWF',
        providerReference: `MPESA-${ts}-1`,
        confirmedAtSql: nowSql,
      })
    );

    const commRowsForPay1 = await adapter.queryAll<any>(
      'SELECT * FROM referral_purchase_commissions WHERE payment_id = ?',
      [paymentId]
    );
    const wAfterConc = await adapter.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [referrerId]);
    assert(
      commRowsForPay1.length === 1 &&
        Number(wAfterConc?.available_balance) === 2500 &&
        !dupSeq.processed &&
        (conc1.processed !== conc2.processed || conc1.idempotentReplay || conc2.idempotentReplay),
      `Concurrent/duplicate commission protection failed: count=${commRowsForPay1.length}, bal=${wAfterConc?.available_balance}`
    );
    console.log('[PASS 04] Concurrent & duplicate commission credit produced strictly 1 record and 2,500 RWF balance.');

    // 6. Exact 10% rounding precision (10,005 -> 1,001)
    const oddRes = await adapter.transaction((trx: any) =>
      processPackagePurchaseReferralCommissionInTrx(trx, {
        paymentId: oddPayId,
        subscriptionId: oddSubId,
        referredUserId: buyerOddId,
        packageId: oddPlanId,
        packageName: 'Maria Odd Precision Plan',
        paidAmount: 10005,
        paidCurrency: 'RWF',
        providerReference: `MPESA-${ts}-ODD`,
        confirmedAtSql: nowSql,
      })
    );
    if (oddRes.commission?.id) tracked.commissionIds.push(oddRes.commission.id);
    assert(
      oddRes.processed && Number(oddRes.commission?.commission_amount) === 1001,
      `Expected Math.round 10% of 10005 to equal 1001, got ${oddRes.commission?.commission_amount}`
    );
    const wAfterOdd = await adapter.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [referrerId]);
    assert(Number(wAfterOdd?.available_balance) === 3501, `Expected 3501 RWF after odd commission, got ${wAfterOdd?.available_balance}`);
    console.log('[PASS 05] Exact 10% Math.round commission calculation verified (10,005 -> 1,001 RWF).');

    // 7. FK ON DELETE RESTRICT rejects deleting referenced membership_payments row
    let fkBlocked = false;
    try {
      await adapter.execute('DELETE FROM membership_payments WHERE id = ?', [paymentId]);
    } catch (err: any) {
      if (err?.code === 'ER_ROW_IS_REFERENCED_2' || err?.errno === 1451) {
        fkBlocked = true;
      } else {
        throw err;
      }
    }
    assert(fkBlocked, 'Expected ON DELETE RESTRICT to block deleting referenced membership_payments row');
    console.log('[PASS 06] Verified InnoDB ON DELETE RESTRICT blocks parent payment deletion.');

    // 8. Execute both corrected `ref_client` admin overview SQL queries
    const adminRefRows = await adapter.queryAll<any>(
      `SELECT r.id, ref_client.business_name AS referred_business_name
       FROM referrals r
       JOIN users ru ON r.referrer_user_id = ru.id
       LEFT JOIN external_clients rec ON r.referrer_client_id = rec.id
       JOIN users du ON r.referred_user_id = du.id
       LEFT JOIN external_clients ref_client ON r.referred_client_id = ref_client.id
       WHERE r.id IN (?, ?, ?)`,
      [referralId, oddReferralId, clientReferralId]
    );
    const adminRpcRows = await adapter.queryAll<any>(
      `SELECT rpc.id, ref_client.business_name AS referred_business_name
       FROM referral_purchase_commissions rpc
       JOIN referrals r ON rpc.referral_id = r.id
       LEFT JOIN external_clients rec ON r.referrer_client_id = rec.id
       LEFT JOIN external_clients ref_client ON r.referred_client_id = ref_client.id
       WHERE rpc.payment_id = ?`,
      [paymentId]
    );
    assert(
      adminRefRows.length === 3 &&
        adminRefRows.some((r: any) => r.referred_business_name === 'Maria Alias Safe Co') &&
        adminRpcRows.length === 1,
      `Admin ref_client queries returned unexpected results: refs=${adminRefRows.length}, rpc=${adminRpcRows.length}`
    );
    console.log('[PASS 07] Executed both corrected `ref_client` admin SQL queries cleanly under MariaDB 11.4.');

    // 9. Normal reversal of odd commission (1,001 RWF) -> COMPENSATING_REVERSAL
    const oddRevOut = await adapter.transaction((trx: any) =>
      processPackagePurchaseCommissionReversalInTrx(trx, {
        paymentId: oddPayId,
        reversalReason: 'MariaDB normal compensating reversal check',
        reversedAtSql: nowSql,
        providerReference: `MPESA-${ts}-ODD`,
      })
    );
    assert(oddRevOut.reversed && oddRevOut.status === 'REVERSED', `Normal reversal failed: ${JSON.stringify(oddRevOut)}`);
    const wAfterOddRev = await adapter.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [referrerId]);
    assert(Number(wAfterOddRev?.available_balance) === 2500, `Expected 2500 RWF after 1001 reversal, got ${wAfterOddRev?.available_balance}`);
    console.log('[PASS 08] Verified normal payment reversal posts COMPENSATING_REVERSAL debit cleanly.');

    // 10. Withdrawn-funds scenario -> REVERSAL_PENDING & non-negative balance invariant
    await adapter.transaction(async (trx: any) => {
      await applyWalletTransactionInTrx(trx, {
        userId: referrerId,
        transactionType: 'PAYOUT_DISBURSED',
        transactionCategory: 'PAYOUT_DISBURSED',
        direction: 'DEBIT',
        amount: 2500,
        bucketTarget: 'AVAILABLE',
        status: 'COMPLETED',
        referenceType: 'MARIA_TEST_WITHDRAWAL',
        referenceId: `wdr_m_${ts}`,
        fundingSourceType: 'MEMBER_WITHDRAWAL',
        isWithdrawable: true,
        actorId: admin1Id,
        description: 'Simulated withdrawal before payment reversal',
        reason: 'MariaDB REVERSAL_PENDING setup',
        idempotencyKey: `MARIA-WDR-${ts}`,
      });
    });

    const revPendingOut = await adapter.transaction((trx: any) =>
      processPackagePurchaseCommissionReversalInTrx(trx, {
        paymentId,
        reversalReason: 'Payer chargeback after funds withdrawn',
        reversedAtSql: nowSql,
        providerReference: `MPESA-${ts}-1`,
      })
    );
    const wZero = await adapter.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [referrerId]);
    assert(
      !revPendingOut.reversed &&
        revPendingOut.status === 'REVERSAL_PENDING' &&
        Number(wZero?.available_balance) === 0,
      `Expected REVERSAL_PENDING with 0 non-negative balance, got status=${revPendingOut.status}, bal=${wZero?.available_balance}`
    );

    // Non-negative guard: attempting COLLECT_DEBIT while balance is 0 throws 409 INSUFFICIENT_FUNDS_SHORTFALL
    let shortfallErr: any = null;
    try {
      await resolveReversalPendingCommission(adapter, { id: admin1Id, roles: ['ROLE_FINANCE_ADMIN'] }, {
        commissionId: mainComm.id,
        action: 'COLLECT_DEBIT',
        notes: 'Attempt debit with zero balance',
      });
    } catch (e) {
      shortfallErr = e;
    }
    assert(
      shortfallErr?.statusCode === 409 && shortfallErr?.reconciliationStatus === 'INSUFFICIENT_FUNDS_SHORTFALL',
      `Expected 409 INSUFFICIENT_FUNDS_SHORTFALL, got ${shortfallErr?.statusCode} / ${shortfallErr?.reconciliationStatus}`
    );
    console.log('[PASS 09] Verified withdrawn-funds REVERSAL_PENDING entry & non-negative balance shortfall guard.');

    // 11. Frozen wallet guard
    await adapter.transaction(async (trx: any) => {
      await applyWalletTransactionInTrx(trx, {
        userId: referrerId,
        transactionType: 'REFUND_CREDIT',
        transactionCategory: 'REFUND',
        direction: 'CREDIT',
        amount: 3000,
        bucketTarget: 'AVAILABLE',
        status: 'COMPLETED',
        referenceType: 'MARIA_TEST_REPLENISH',
        referenceId: mainComm.id,
        fundingSourceType: 'AURUM_REFUND_POOL',
        isWithdrawable: true,
        actorId: admin1Id,
        description: 'Replenish wallet for MariaDB reversal resolution tests',
        reason: 'MariaDB test replenish',
        idempotencyKey: `MARIA-REPL-${ts}`,
      });
    });

    await adapter.execute(`UPDATE wallets SET status = 'FROZEN', freeze_reason = 'MariaDB compliance check' WHERE user_id = ?`, [referrerId]);
    let frozenErr: any = null;
    try {
      await resolveReversalPendingCommission(adapter, { id: admin1Id, roles: ['ROLE_FINANCE_ADMIN'] }, {
        commissionId: mainComm.id,
        action: 'COLLECT_DEBIT',
        notes: 'Should fail on frozen wallet',
      });
    } catch (e) {
      frozenErr = e;
    }
    assert(
      frozenErr?.statusCode === 403 && frozenErr?.reconciliationStatus === 'BLOCKED_WALLET_FROZEN',
      `Expected 403 BLOCKED_WALLET_FROZEN, got ${frozenErr?.statusCode} / ${frozenErr?.reconciliationStatus}`
    );
    await adapter.execute(`UPDATE wallets SET status = 'ACTIVE', freeze_reason = NULL WHERE user_id = ?`, [referrerId]);
    console.log('[PASS 10] Verified FROZEN wallet blocks reversal collection (403 BLOCKED_WALLET_FROZEN).');

    // 12. Currency mismatch block (commission credit SKIPPED + ledger transaction 409 CURRENCY_MISMATCH + resolve-reversal CURRENCY_MISMATCH)
    const usdCommRes = await adapter.transaction((trx: any) =>
      processPackagePurchaseReferralCommissionInTrx(trx, {
        paymentId: usdPayId,
        subscriptionId: usdSubId,
        referredUserId: usdBuyerId,
        packageId: planId,
        packageName: 'Maria Standard Plan',
        paidAmount: 25000,
        paidCurrency: 'RWF',
        providerReference: `MPESA-${ts}-USD`,
        confirmedAtSql: nowSql,
      })
    );
    if (usdCommRes.commission?.id) tracked.commissionIds.push(usdCommRes.commission.id);
    assert(
      !usdCommRes.processed && usdCommRes.reason === 'CURRENCY_MISMATCH' && usdCommRes.commission?.status === 'SKIPPED',
      `Expected SKIPPED CURRENCY_MISMATCH for RWF payment into USD wallet, got ${JSON.stringify(usdCommRes)}`
    );
    let directCurrErr: any = null;
    try {
      await adapter.transaction((trx: any) =>
        applyWalletTransactionInTrx(trx, {
          userId: usdReferrerId,
          transactionType: 'REFUND_CREDIT',
          transactionCategory: 'REFUND',
          direction: 'CREDIT',
          amount: 1000,
          currency: 'RWF',
          bucketTarget: 'AVAILABLE',
          status: 'COMPLETED',
          referenceType: 'MARIA_CURR_TEST',
          referenceId: 'curr_test',
          fundingSourceType: 'AURUM_REFUND_POOL',
          isWithdrawable: true,
          actorId: admin1Id,
          description: 'Currency parity rejection check',
          reason: 'Currency mismatch guard check',
          idempotencyKey: `MARIA-CURR-${ts}`,
        })
      );
    } catch (e) {
      directCurrErr = e;
    }
    assert(
      directCurrErr?.statusCode === 409 && directCurrErr?.code === 'CURRENCY_MISMATCH',
      `Expected applyWalletTransactionInTrx 409 CURRENCY_MISMATCH, got ${directCurrErr?.statusCode}/${directCurrErr?.code}`
    );
    console.log('[PASS 11] Verified currency mismatch parity guard (SKIPPED + 409 CURRENCY_MISMATCH).');

    // 13. Finance Admin queue appearance (listReversalPendingCommissionCases)
    const queue = await listReversalPendingCommissionCases(adapter);
    const queuedCase = queue.cases.find((c: any) => c.id === mainComm.id);
    assert(
      queuedCase &&
        Number(queuedCase.requiredAmount) === 2500 &&
        Number(queuedCase.availableBalance) === 3000 &&
        queuedCase.reconciliationStatus === 'READY_TO_RECOVER' &&
        queuedCase.canCollectDebit === true,
      `Expected READY_TO_RECOVER case in Finance Admin queue, got ${JSON.stringify(queuedCase)}`
    );
    console.log('[PASS 12] Verified REVERSAL_PENDING case appears accurately in Finance Admin queue.');

    // 14. Dual-approval creation -> PENDING_DUAL_APPROVAL
    const q1 = await resolveReversalPendingCommission(adapter, { id: admin1Id, roles: ['ROLE_FINANCE_ADMIN'] }, {
      commissionId: mainComm.id,
      action: 'COLLECT_DEBIT',
      notes: 'MariaDB test initiating dual-control clawback',
    });
    assert(
      q1.statusCode === 202 && q1.resolutionStatus === 'PENDING_DUAL_APPROVAL' && q1.adjustmentRequest?.id,
      `Expected 202 PENDING_DUAL_APPROVAL, got ${JSON.stringify(q1)}`
    );
    tracked.adjustmentRequestIds.push(q1.adjustmentRequest.id);
    console.log('[PASS 13] Dual-control reversal request queued (202 PENDING_DUAL_APPROVAL).');

    // 15. Same-admin self-approval & self-rejection blocked (403)
    let selfAppErr: any = null;
    try {
      await resolveReversalPendingCommission(adapter, { id: admin1Id, roles: ['ROLE_FINANCE_ADMIN'] }, {
        commissionId: mainComm.id,
        action: 'APPROVE_DUAL_REVERSAL',
        notes: 'Self approve attempt',
      });
    } catch (e) {
      selfAppErr = e;
    }
    let selfRejErr: any = null;
    try {
      await resolveReversalPendingCommission(adapter, { id: admin1Id, roles: ['ROLE_FINANCE_ADMIN'] }, {
        commissionId: mainComm.id,
        action: 'REJECT_DUAL_REVERSAL',
        notes: 'Self reject attempt',
      });
    } catch (e) {
      selfRejErr = e;
    }
    assert(
      selfAppErr?.statusCode === 403 && selfRejErr?.statusCode === 403,
      `Expected 403 on self-approve & self-reject, got app=${selfAppErr?.statusCode}, rej=${selfRejErr?.statusCode}`
    );
    console.log('[PASS 14] Same-admin self-approval and self-rejection both blocked with 403.');

    // 16. Second-admin reject via resolveReversalPendingCommission preserves REVERSAL_PENDING
    const rejRes = await resolveReversalPendingCommission(adapter, { id: admin2Id, roles: ['ROLE_SUPER_ADMIN'] }, {
      commissionId: mainComm.id,
      action: 'REJECT_DUAL_REVERSAL',
      notes: 'Second admin holding for chargeback verification',
    });
    assert(
      rejRes.statusCode === 200 &&
        rejRes.resolutionStatus === 'DUAL_REQUEST_REJECTED' &&
        rejRes.commission?.status === 'REVERSAL_PENDING' &&
        rejRes.adjustmentRequest?.status === 'REJECTED',
      `Dual rejection did not preserve REVERSAL_PENDING cleanly: ${JSON.stringify(rejRes)}`
    );
    console.log('[PASS 15] Second-admin rejection preserved REVERSAL_PENDING and updated adjustment request to REJECTED.');

    // 17. Re-queue and verify second-admin APPROVE_DUAL_REVERSAL via resolveReversalPendingCommission
    const q2 = await resolveReversalPendingCommission(adapter, { id: admin1Id, roles: ['ROLE_FINANCE_ADMIN'] }, {
      commissionId: mainComm.id,
      action: 'COLLECT_DEBIT',
      notes: 'Re-queueing for direct APPROVE_DUAL_REVERSAL verification',
    });
    assert(q2.statusCode === 202 && q2.adjustmentRequest?.id, 'Failed re-queue for APPROVE_DUAL_REVERSAL test');
    tracked.adjustmentRequestIds.push(q2.adjustmentRequest.id);

    const directAppRes = await resolveReversalPendingCommission(adapter, { id: admin2Id, roles: ['ROLE_SUPER_ADMIN'] }, {
      commissionId: mainComm.id,
      action: 'APPROVE_DUAL_REVERSAL',
      notes: 'MariaDB second-admin APPROVE_DUAL_REVERSAL verified',
    });
    assert(
      directAppRes.statusCode === 200 &&
        directAppRes.resolutionStatus === 'REVERSED' &&
        directAppRes.transaction?.transaction_type === 'COMPENSATING_REVERSAL' &&
        directAppRes.commission?.status === 'REVERSED' &&
        Number(directAppRes.wallet?.available_balance) === 500,
      `APPROVE_DUAL_REVERSAL failed: ${JSON.stringify(directAppRes)}`
    );
    console.log('[PASS 16] Second-admin APPROVE_DUAL_REVERSAL posted 1 immutable COMPENSATING_REVERSAL debit.');

    // 18. Duplicate approval / resolution blocked with 409 ALREADY_REVERSED
    let dupErr: any = null;
    try {
      await resolveReversalPendingCommission(adapter, { id: admin2Id, roles: ['ROLE_SUPER_ADMIN'] }, {
        commissionId: mainComm.id,
        action: 'COLLECT_DEBIT',
        notes: 'Duplicate recovery attempt',
      });
    } catch (e) {
      dupErr = e;
    }
    assert(
      dupErr?.statusCode === 409 && dupErr?.code === 'ALREADY_REVERSED',
      `Expected 409 ALREADY_REVERSED on duplicate resolution, got ${dupErr?.statusCode}/${dupErr?.code}`
    );
    console.log('[PASS 17] Duplicate reversal resolution blocked with 409 ALREADY_REVERSED.');

    // 19. Dedicated cross-endpoint test: decideWalletAdjustment (REJECT + APPROVE) syncs linked REVERSAL_PENDING commission
    const syncSubId = generateId('sub_msync');
    const syncPayId = generateId('pay_msync');
    tracked.subscriptionIds.push(syncSubId);
    tracked.paymentIds.push(syncPayId);
    await adapter.execute(
      `INSERT INTO subscriptions (id, user_id, plan_id, status, starts_at, expires_at) VALUES (?, ?, ?, 'ACTIVE', ?, ?)`,
      [syncSubId, buyerId, planId, nowSql, expSql]
    );
    await adapter.execute(
      `INSERT INTO membership_payments (id, subscription_id, user_id, amount, currency, payment_method, status, provider_reference, paid_at)
       VALUES (?, ?, ?, 25000, 'RWF', 'PESAPAL', 'SUCCESSFUL', ?, ?)`,
      [syncPayId, syncSubId, buyerId, `MPESA-${ts}-SYNC`, nowSql]
    );
    const syncCred = await adapter.transaction((trx: any) =>
      processPackagePurchaseReferralCommissionInTrx(trx, {
        paymentId: syncPayId,
        subscriptionId: syncSubId,
        referredUserId: buyerId,
        packageId: planId,
        packageName: 'Maria Standard Plan',
        paidAmount: 25000,
        paidCurrency: 'RWF',
        providerReference: `MPESA-${ts}-SYNC`,
        confirmedAtSql: nowSql,
      })
    );
    assert(syncCred.processed && syncCred.commission?.id, 'Failed creating cross-endpoint sync commission');
    tracked.commissionIds.push(syncCred.commission.id);

    // Withdraw 3,000 -> balance 0, then trigger reversal -> REVERSAL_PENDING
    await adapter.transaction(async (trx: any) => {
      await applyWalletTransactionInTrx(trx, {
        userId: referrerId,
        transactionType: 'PAYOUT_DISBURSED',
        transactionCategory: 'PAYOUT_DISBURSED',
        direction: 'DEBIT',
        amount: 3000,
        bucketTarget: 'AVAILABLE',
        status: 'COMPLETED',
        referenceType: 'MARIA_TEST_WITHDRAWAL_SYNC',
        referenceId: `wdr_ms_${ts}`,
        fundingSourceType: 'MEMBER_WITHDRAWAL',
        isWithdrawable: true,
        actorId: admin1Id,
        description: 'Withdraw remaining balance before sync chargeback',
        reason: 'MariaDB cross-endpoint sync test setup',
        idempotencyKey: `MARIA-WDR-SYNC-${ts}`,
      });
    });
    const syncPendOut = await adapter.transaction((trx: any) =>
      processPackagePurchaseCommissionReversalInTrx(trx, {
        paymentId: syncPayId,
        reversalReason: 'Sync chargeback',
        reversedAtSql: nowSql,
        providerReference: `MPESA-${ts}-SYNC`,
      })
    );
    assert(syncPendOut.status === 'REVERSAL_PENDING', 'Expected REVERSAL_PENDING for sync case');

    // Replenish 2,500 RWF, queue, reject via decideWalletAdjustment, re-queue, approve via decideWalletAdjustment
    await adapter.transaction(async (trx: any) => {
      await applyWalletTransactionInTrx(trx, {
        userId: referrerId,
        transactionType: 'REFUND_CREDIT',
        transactionCategory: 'REFUND',
        direction: 'CREDIT',
        amount: 2500,
        bucketTarget: 'AVAILABLE',
        status: 'COMPLETED',
        referenceType: 'MARIA_TEST_REPL_SYNC',
        referenceId: syncCred.commission.id,
        fundingSourceType: 'AURUM_REFUND_POOL',
        isWithdrawable: true,
        actorId: admin1Id,
        description: 'Replenish for cross-endpoint adjustment decision check',
        reason: 'Sync replenish',
        idempotencyKey: `MARIA-REPL-SYNC-${ts}`,
      });
    });

    const qs1 = await resolveReversalPendingCommission(adapter, { id: admin1Id, roles: ['ROLE_FINANCE_ADMIN'] }, {
      commissionId: syncCred.commission.id,
      action: 'COLLECT_DEBIT',
      notes: 'Queueing for decideWalletAdjustment REJECT test',
    });
    tracked.adjustmentRequestIds.push(qs1.adjustmentRequest.id);
    const adjRej = await decideWalletAdjustment(adapter, { id: admin2Id, roles: ['ROLE_SUPER_ADMIN'] }, {
      requestId: qs1.adjustmentRequest.id,
      decision: 'REJECT',
      notes: 'Testing cross-endpoint REJECT synchronization',
    });
    const commAfterAdjRej = await adapter.queryOne<any>('SELECT status FROM referral_purchase_commissions WHERE id = ?', [syncCred.commission.id]);
    assert(
      adjRej.decision === 'REJECTED' && commAfterAdjRej?.status === 'REVERSAL_PENDING',
      `Cross-endpoint adjustment REJECT failed to preserve REVERSAL_PENDING: ${adjRej.decision}/${commAfterAdjRej?.status}`
    );

    const qs2 = await resolveReversalPendingCommission(adapter, { id: admin1Id, roles: ['ROLE_FINANCE_ADMIN'] }, {
      commissionId: syncCred.commission.id,
      action: 'COLLECT_DEBIT',
      notes: 'Re-queueing for decideWalletAdjustment APPROVE test',
    });
    tracked.adjustmentRequestIds.push(qs2.adjustmentRequest.id);
    const adjDecRes = await decideWalletAdjustment(adapter, { id: admin2Id, roles: ['ROLE_SUPER_ADMIN'] }, {
      requestId: qs2.adjustmentRequest.id,
      decision: 'APPROVE',
      notes: 'MariaDB cross-endpoint dual approval verified',
    });
    const commSyncFinal = await adapter.queryOne<any>('SELECT * FROM referral_purchase_commissions WHERE id = ?', [syncCred.commission.id]);
    const wSyncFinal = await adapter.queryOne<any>('SELECT available_balance FROM wallets WHERE user_id = ?', [referrerId]);
    assert(
      adjDecRes.decision === 'APPROVED' &&
        adjDecRes.transaction?.transaction_type === 'COMPENSATING_REVERSAL' &&
        commSyncFinal?.status === 'REVERSED' &&
        commSyncFinal?.reversal_wallet_transaction_id === adjDecRes.transaction.id &&
        Number(wSyncFinal?.available_balance) === 0,
      `Cross-endpoint adjustment APPROVE sync failed: decision=${adjDecRes.decision}, comm=${commSyncFinal?.status}, bal=${wSyncFinal?.available_balance}`
    );
    console.log('[PASS 18] Cross-endpoint /admin/wallets/adjustments/:id/decision REJECT + APPROVE synchronized linked commission.');

    // 20. Wallet ledger invariants across all verifier-created users
    for (const uid of tracked.userIds) {
      const recon = await verifyWalletLedgerInvariants(uid);
      assert(recon.isBalanced, `Wallet ledger invariant failed for user ${uid}: ${recon.discrepancy}`);
    }
    console.log('[PASS 19] All verifier wallet ledger invariants balanced cleanly.');

    console.log('[MARIADB-VERIFY-PASS] All fail-closed guards, V1..V10 migrations, checksums, FKs, concurrency, ref_client queries, dual-control reversal & ledger invariants passed.');
  } finally {
    if (adapter) {
      await safeCleanupTrackedRecords(adapter, tracked).catch((cleanupErr) => {
        console.error('[MARIADB-VERIFY-CLEANUP-WARNING]', sanitizeErrorMessage(cleanupErr));
      });
    }
    await mysqlDb.getPool()?.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error('[MARIADB-VERIFY-FAILED]', sanitizeErrorMessage(err));
  process.exit(1);
});
