import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import {
  generateId,
  getDatabaseClient,
  hashPassword,
  initSqliteSchema,
  openSqliteSyncOrWasm,
  setDatabaseClient,
  SqliteAdapter,
  toSqlDateTime,
  verifyWalletLedgerInvariants,
} from './db.ts';
import {
  RBAC_DEFAULT_ROLE_PERMISSION_MAP,
  RBAC_GRANULAR_PERMISSIONS,
  RBAC_SYSTEM_ROLES,
} from './rbacCatalog.ts';
import { invalidateUserPermissionsCache } from './rbacService.ts';
import {
  decideWalletAdjustment,
  getWalletGovernanceConfig,
} from './walletService.ts';
import { apiRouter } from './routes.ts';

test('AURUM Permanent Super Admin Manual Wallet Credit Approval Policy', async (t) => {
  const dataDir = path.resolve(process.cwd(), 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const testDbPath = path.join(dataDir, `credit_approval_policy_${Date.now()}.db`);
  const rawDb = await openSqliteSyncOrWasm(testDbPath);
  rawDb.exec('PRAGMA journal_mode = MEMORY;');
  rawDb.exec('PRAGMA foreign_keys = ON;');
  const testDb = new SqliteAdapter(rawDb);
  await initSqliteSchema(testDb);

  const prevDb = getDatabaseClient();
  setDatabaseClient(testDb);

  const app = express();
  app.use('/api', apiRouter);
  const httpServer = http.createServer(app);
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = (httpServer.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  t.after(async () => {
    setDatabaseClient(prevDb);
    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await testDb.close();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(`${testDbPath}${suffix}`)) fs.unlinkSync(`${testDbPath}${suffix}`);
    }
  });

  let ipSeq = 1;
  async function apiCall(
    method: string,
    route: string,
    opts?: { token?: string; body?: unknown; headers?: Record<string, string> }
  ) {
    ipSeq += 1;
    const headers: Record<string, string> = {
      'X-Forwarded-For': `10.242.1.${ipSeq}`,
      ...(opts?.headers || {}),
    };
    if (opts?.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts?.token) headers['Authorization'] = `Bearer ${opts.token}`;
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text };
    }
    return { status: res.status, data };
  }

  // Seed RBAC roles & permissions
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
         VALUES (?, ?, ?, 'TEST_SEED')`,
        [`rp_${roleId}_${permId}`, roleId, permId]
      );
    }
  }
  invalidateUserPermissionsCache();

  const pwdHash = await hashPassword('AurumGovPass#2026!');
  const expSql = toSqlDateTime(new Date(Date.now() + 30 * 86400_000));

  async function seedActor(tag: string, roleId: string, opts?: { isDemo?: boolean }) {
    const id = generateId(`usr_${tag}`);
    const token = generateId(`tok_${tag}`);
    const email = `${tag}_${Date.now()}_${Math.floor(Math.random() * 10000)}@aurum.test`;
    const phone = `+24381${String(Math.floor(1000000 + Math.random() * 8999999))}`;
    await testDb.execute(
      `INSERT INTO users (id, email, phone_number, password_hash, status, is_demo)
       VALUES (?, ?, ?, ?, 'ACTIVE', ?)`,
      [id, email, phone, pwdHash, opts?.isDemo ? 1 : 0]
    );
    await testDb.execute(
      `INSERT INTO user_profiles (user_id, first_name, last_name, country_code, city, momo_number)
       VALUES (?, 'Gov', ?, 'CD', 'Kinshasa', ?)`,
      [id, tag, phone]
    );
    await testDb.execute(`INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)`, [id, roleId]);
    await testDb.execute(`INSERT INTO wallets (id, user_id, currency) VALUES (?, ?, 'USD')`, [generateId('wal'), id]);
    await testDb.execute(
      `INSERT INTO login_sessions (id, user_id, session_token, expires_at) VALUES (?, ?, ?, ?)`,
      [generateId('ls'), id, token, expSql]
    );
    return { id, token, email, phone };
  }

  const superAdmin = await seedActor('superadm', 'ROLE_SUPER_ADMIN');
  const superAdmin2 = await seedActor('superadm2', 'ROLE_SUPER_ADMIN');
  const superAdmin3 = await seedActor('superadm3', 'ROLE_SUPER_ADMIN');
  const financeAdmin1 = await seedActor('finadm1', 'ROLE_FINANCE_ADMIN');
  const financeAdmin2 = await seedActor('finadm2', 'ROLE_FINANCE_ADMIN');
  const platformAdmin = await seedActor('platadm', 'ROLE_ADMIN');
  const reviewer = await seedActor('rev', 'ROLE_REVIEWER');
  const memberTarget = await seedActor('member', 'ROLE_MEMBER');

  await t.test('CAP-01: Obsolete WALLET_CREDIT_APPROVAL_MODE UI, API, setting, and migration 027 state verified', async () => {
    // 1. WALLET_CREDIT_APPROVAL_MODE is absent from system_settings after SQLite schema init (V27 cleanup)
    const row = await testDb.queryOne<any>(
      `SELECT setting_value FROM system_settings WHERE setting_key = 'WALLET_CREDIT_APPROVAL_MODE'`
    );
    assert.equal(row, null);

    // 2. Governance config preserves unrelated settings and no longer exposes creditApprovalMode
    const cfg = await getWalletGovernanceConfig(testDb);
    assert.equal('creditApprovalMode' in (cfg as Record<string, unknown>), false);
    assert.equal(cfg.dualApprovalThresholdUsdCents, 5000);
    assert.equal(cfg.reversalRequiresDualApproval, true);
    assert.equal(cfg.withdrawalRequiresDualControl, true);

    // 3. Overview endpoint exposes manualCreditRequiresSuperAdminApproval: true and omits creditApprovalMode
    const ovRes = await apiCall('GET', '/admin/wallets/overview', { token: financeAdmin1.token });
    assert.equal(ovRes.status, 200);
    assert.equal(ovRes.data?.overview?.manualCreditRequiresSuperAdminApproval, true);
    assert.equal('creditApprovalMode' in (ovRes.data?.overview || {}), false);

    // 4. Obsolete endpoints GET/PUT/PATCH /admin/wallets/settings/credit-approval-mode are removed (404)
    for (const method of ['GET', 'PUT', 'PATCH'] as const) {
      const res = await apiCall(method, '/admin/wallets/settings/credit-approval-mode', {
        token: superAdmin.token,
        body: method === 'GET' ? undefined : { mode: 'SINGLE' },
      });
      assert.equal(res.status, 404, `Expected 404 for ${method} /admin/wallets/settings/credit-approval-mode, got ${res.status}`);
    }

    // 5. Historical migration 026 remains preserved; additive migration 027 cleans only WALLET_CREDIT_APPROVAL_MODE
    const mig026 = fs.readFileSync(
      path.resolve(process.cwd(), 'db', 'migrations', '026_wallet_credit_approval_mode.sql'),
      'utf8'
    );
    assert.match(mig026, /2026\.11\.29_v26_wallet_credit_approval_mode/);
    const mig027 = fs.readFileSync(
      path.resolve(process.cwd(), 'db', 'migrations', '027_remove_wallet_credit_approval_mode.sql'),
      'utf8'
    );
    assert.match(mig027, /DELETE\s+FROM\s+system_settings\s+WHERE\s+setting_key\s*=\s*'WALLET_CREDIT_APPROVAL_MODE'/i);
    assert.match(mig027, /2026\.12\.08_v27_remove_wallet_credit_approval_mode/);
    assert.doesNotMatch(mig027, /DROP\s+TABLE|TRUNCATE\s+TABLE|DELETE\s+FROM\s+audit_logs|DELETE\s+FROM\s+wallet_/i);

    // 6. Active frontend/API/type/seed files contain zero references to obsolete mode or manual-credit Dual Approval UI copy
    for (const rel of [
      'src/api.ts',
      'src/types.ts',
      'src/components/AdminWalletsTab.tsx',
      'src/i18n/locales/admin.ts',
      'src/server/seed.ts',
    ]) {
      const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
      assert.doesNotMatch(
        content,
        /WALLET_CREDIT_APPROVAL_MODE|creditApprovalMode|WalletCreditApprovalMode|getWalletCreditApprovalMode|updateWalletCreditApprovalMode|credit-approval-mode|superAdminCreditDualCanApproveNote|dualThresholdRule|Dual-Approval Queue|Dual-Approval >|Dual-Approval Threshold/
      );
    }
    const apiSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/api.ts'), 'utf8');
    assert.doesNotMatch(apiSrc, /\/api\/admin\/settings|getSettings\(|updateSetting\(/);
  });

  await t.test('CAP-02: Every MANUAL_CREDIT (1-cent, below-threshold, above-threshold) queues unconditionally and ignores any stale DB row', async () => {
    const ts = Date.now();
    // Simulate a legacy installation having a stale WALLET_CREDIT_APPROVAL_MODE='SINGLE' row before V27 runs
    await testDb.execute(
      `INSERT OR REPLACE INTO system_settings (setting_key, setting_value, value_type, category)
       VALUES ('WALLET_CREDIT_APPROVAL_MODE', 'SINGLE', 'STRING', 'FINANCE')`
    );

    const cases = [
      { label: '1-cent credit', amount: 1, classification: 'PROMO_CREDIT', key: `CAP-1C-${ts}` },
      { label: 'below-threshold $20 credit', amount: 2000, classification: 'PAYMENT_CORRECTION', key: `CAP-20D-${ts}` },
      { label: 'above-threshold $65 credit', amount: 6500, classification: 'REFUND', key: `CAP-65D-${ts}` },
    ];

    const queuedIds: string[] = [];
    for (const c of cases) {
      const res = await apiCall('POST', `/admin/wallets/${memberTarget.id}/topup`, {
        token: financeAdmin1.token,
        body: {
          amount: c.amount,
          classification: c.classification,
          reason: `Verify ${c.label} queues unconditionally`,
          idempotencyKey: c.key,
        },
      });
      assert.equal(res.status, 202, `Expected 202 for ${c.label}, got ${res.status}`);
      assert.equal(res.data?.queuedForApproval, true);
      assert.equal('requiresDualApproval' in (res.data || {}), false);
      assert.equal(res.data?.superAdminApprovalRequired, true);
      assert.equal('approvalMode' in (res.data || {}), false);
      assert.equal(Number(res.data?.adjustmentRequest?.requires_dual_approval), 0);
      queuedIds.push(res.data.adjustmentRequest.id);
    }

    // Remove simulated stale row so test state returns clean
    await testDb.execute(`DELETE FROM system_settings WHERE setting_key = 'WALLET_CREDIT_APPROVAL_MODE'`);

    // Wallet balances MUST remain untouched while requests are queued
    const wPending = await testDb.queryOne<any>(
      'SELECT available_balance, promotional_balance FROM wallets WHERE user_id = ?',
      [memberTarget.id]
    );
    assert.equal(Number(wPending.available_balance), 0);
    assert.equal(Number(wPending.promotional_balance), 0);

    // Approve 1-cent and $65 credits via active Super Admin; reject $20 credit via active Super Admin
    const approve1c = await apiCall('POST', `/admin/wallets/adjustments/${queuedIds[0]}/decision`, {
      token: superAdmin.token,
      body: { decision: 'APPROVE', notes: 'Active Super Admin approved 1-cent promo credit' },
    });
    assert.equal(approve1c.status, 200);
    assert.equal(approve1c.data?.decision, 'APPROVED');
    assert.equal(approve1c.data?.superAdminApprovalRequired, true);
    assert.equal('requiresDualApproval' in (approve1c.data || {}), false);
    assert.equal('approvalMode' in (approve1c.data || {}), false);

    const reject20d = await apiCall('POST', `/admin/wallets/adjustments/${queuedIds[1]}/decision`, {
      token: superAdmin2.token,
      body: { decision: 'REJECT', notes: 'Active Super Admin rejected $20 correction' },
    });
    assert.equal(reject20d.status, 200);
    assert.equal(reject20d.data?.decision, 'REJECTED');
    assert.equal(reject20d.data?.request?.rejected_by, superAdmin2.id);

    const approve65d = await apiCall('POST', `/admin/wallets/adjustments/${queuedIds[2]}/decision`, {
      token: superAdmin2.token,
      body: { decision: 'APPROVE', notes: 'Active Super Admin approved $65 refund credit' },
    });
    assert.equal(approve65d.status, 200);
    assert.equal(approve65d.data?.decision, 'APPROVED');

    const wAfter = await testDb.queryOne<any>(
      'SELECT available_balance, promotional_balance FROM wallets WHERE user_id = ?',
      [memberTarget.id]
    );
    assert.equal(Number(wAfter.promotional_balance), 1);
    assert.equal(Number(wAfter.available_balance), 6500);
    assert.equal((await verifyWalletLedgerInvariants(memberTarget.id)).isBalanced, true);
  });

  await t.test('CAP-03: Finance Admin and ordinary Admin receive 403 on BOTH approve and reject, with blocked audit logs', async () => {
    const ts = Date.now();
    const queueRes = await apiCall('POST', `/admin/wallets/${memberTarget.id}/topup`, {
      token: superAdmin.token,
      body: {
        amount: 2500,
        classification: 'PAYMENT_CORRECTION',
        reason: 'Authorization denial check for non-super-admins',
        idempotencyKey: `CAP-AUTHZ-${ts}`,
      },
    });
    assert.equal(queueRes.status, 202);
    const reqId = queueRes.data.adjustmentRequest.id;

    // Finance Admin (has wallets.approve permission) receives 403 SUPER_ADMIN_REQUIRED on APPROVE & REJECT + audit log
    for (const actor of [financeAdmin1, financeAdmin2]) {
      for (const decision of ['APPROVE', 'REJECT'] as const) {
        const res = await apiCall('POST', `/admin/wallets/adjustments/${reqId}/decision`, {
          token: actor.token,
          body: { decision, notes: `Finance Admin ${decision} attempt` },
        });
        assert.equal(res.status, 403, `Expected 403 ${decision} for ${actor.email}, got ${res.status}`);
        assert.equal(res.data?.code, 'SUPER_ADMIN_REQUIRED');

        const blockedAudit = await testDb.queryOne<any>(
          `SELECT * FROM audit_logs
           WHERE action = 'ADMIN_WALLET_ADJUSTMENT_BLOCKED' AND resource_id = ? AND actor_id = ?
           ORDER BY created_at DESC LIMIT 1`,
          [reqId, actor.id]
        );
        assert.ok(blockedAudit, `Expected ADMIN_WALLET_ADJUSTMENT_BLOCKED audit log for ${actor.email}`);
        assert.equal(JSON.parse(blockedAudit.details_json).code, 'SUPER_ADMIN_REQUIRED');
      }
    }

    // Ordinary Admin (ROLE_ADMIN) receives 403 on HTTP and 403 SUPER_ADMIN_REQUIRED inside decideWalletAdjustment
    for (const decision of ['APPROVE', 'REJECT'] as const) {
      const httpRes = await apiCall('POST', `/admin/wallets/adjustments/${reqId}/decision`, {
        token: platformAdmin.token,
        body: { decision, notes: `Ordinary Admin ${decision} attempt` },
      });
      assert.equal(httpRes.status, 403);
      await assert.rejects(
        () => decideWalletAdjustment(testDb, { id: platformAdmin.id, roles: ['ROLE_ADMIN'] }, {
          requestId: reqId,
          decision,
          notes: `Direct service check for ordinary Admin ${decision}`,
        }),
        (err: any) => err?.statusCode === 403 && err?.code === 'SUPER_ADMIN_REQUIRED'
      );
    }

    // Reviewer and Member also receive 403
    for (const actor of [reviewer, memberTarget]) {
      const res = await apiCall('POST', `/admin/wallets/adjustments/${reqId}/decision`, {
        token: actor.token,
        body: { decision: 'APPROVE', notes: 'Unauthorized role attempt' },
      });
      assert.equal(res.status, 403);
    }

    // Cleanly reject via independent active Super Admin
    const cleanReject = await apiCall('POST', `/admin/wallets/adjustments/${reqId}/decision`, {
      token: superAdmin2.token,
      body: { decision: 'REJECT', notes: 'Active Super Admin rejects test request' },
    });
    assert.equal(cleanReject.status, 200);
    assert.equal(cleanReject.data?.decision, 'REJECTED');
  });

  await t.test('CAP-04: Inactive, expired, suspended, soft-deleted, and demo Super Admin accounts are rejected inside transaction', async () => {
    const ts = Date.now();
    const queueRes = await apiCall('POST', `/admin/wallets/${memberTarget.id}/topup`, {
      token: financeAdmin1.token,
      body: {
        amount: 1000,
        classification: 'REFUND',
        reason: 'Super Admin account eligibility enforcement test',
        idempotencyKey: `CAP-ELIG-${ts}`,
      },
    });
    assert.equal(queueRes.status, 202);
    const reqId = queueRes.data.adjustmentRequest.id;

    // 1. Inactive user_roles assignment (is_active = 0)
    const inactiveRoleSA = await seedActor('sa_inact', 'ROLE_SUPER_ADMIN');
    await testDb.execute(
      `UPDATE user_roles SET is_active = 0 WHERE user_id = ? AND role_id = 'ROLE_SUPER_ADMIN'`,
      [inactiveRoleSA.id]
    );
    for (const decision of ['APPROVE', 'REJECT'] as const) {
      await assert.rejects(
        () => decideWalletAdjustment(testDb, { id: inactiveRoleSA.id, roles: ['ROLE_SUPER_ADMIN'] }, {
          requestId: reqId,
          decision,
          notes: 'Inactive role assignment must fail',
        }),
        (err: any) => err?.statusCode === 403 && err?.code === 'SUPER_ADMIN_REQUIRED'
      );
    }

    // 2. Expired user_roles assignment (expires_at in the past)
    const expiredRoleSA = await seedActor('sa_exp', 'ROLE_SUPER_ADMIN');
    await testDb.execute(
      `UPDATE user_roles SET expires_at = ? WHERE user_id = ? AND role_id = 'ROLE_SUPER_ADMIN'`,
      [toSqlDateTime(new Date(Date.now() - 3600_000)), expiredRoleSA.id]
    );
    for (const decision of ['APPROVE', 'REJECT'] as const) {
      await assert.rejects(
        () => decideWalletAdjustment(testDb, { id: expiredRoleSA.id, roles: ['ROLE_SUPER_ADMIN'] }, {
          requestId: reqId,
          decision,
          notes: 'Expired Super Admin role must fail',
        }),
        (err: any) => err?.statusCode === 403 && err?.code === 'SUPER_ADMIN_REQUIRED'
      );
    }

    // 3. Suspended user with active ROLE_SUPER_ADMIN row
    const suspendedSA = await seedActor('sa_susp', 'ROLE_SUPER_ADMIN');
    await testDb.execute(`UPDATE users SET status = 'SUSPENDED' WHERE id = ?`, [suspendedSA.id]);
    await assert.rejects(
      () => decideWalletAdjustment(testDb, { id: suspendedSA.id, roles: ['ROLE_SUPER_ADMIN'] }, {
        requestId: reqId,
        decision: 'APPROVE',
        notes: 'Suspended user must fail',
      }),
      (err: any) => err?.statusCode === 403 && err?.code === 'SUPER_ADMIN_REQUIRED'
    );

    // 4. Soft-deleted Super Admin user (deleted_at set while role row still exists)
    const deletedSA = await seedActor('sa_del', 'ROLE_SUPER_ADMIN');
    await testDb.execute(
      `UPDATE users SET deleted_at = ? WHERE id = ?`,
      [toSqlDateTime(new Date(Date.now() - 60_000)), deletedSA.id]
    );
    await assert.rejects(
      () => decideWalletAdjustment(testDb, { id: deletedSA.id, roles: ['ROLE_SUPER_ADMIN'] }, {
        requestId: reqId,
        decision: 'APPROVE',
        notes: 'Soft-deleted Super Admin must fail',
      }),
      (err: any) => err?.statusCode === 403 && err?.code === 'SUPER_ADMIN_REQUIRED'
    );

    // 5. Demo Super Admin
    const demoSA = await seedActor('sa_demo', 'ROLE_SUPER_ADMIN', { isDemo: true });
    await assert.rejects(
      () => decideWalletAdjustment(testDb, { id: demoSA.id, roles: ['ROLE_SUPER_ADMIN'] }, {
        requestId: reqId,
        decision: 'APPROVE',
        notes: 'Demo Super Admin must fail',
      }),
      (err: any) => err?.statusCode === 403 && err?.code === 'SUPER_ADMIN_REQUIRED'
    );

    // Cleanly reject via genuine active Super Admin
    const cleanRes = await apiCall('POST', `/admin/wallets/adjustments/${reqId}/decision`, {
      token: superAdmin.token,
      body: { decision: 'REJECT', notes: 'Active Super Admin closes eligibility check' },
    });
    assert.equal(cleanRes.status, 200);
  });

  await t.test('CAP-05: Legacy pending MANUAL_CREDIT requests from historical SINGLE and DUAL modes remain Super Admin-only', async () => {
    const walletRow = await testDb.queryOne<any>('SELECT id FROM wallets WHERE user_id = ?', [memberTarget.id]);
    const nowSql = toSqlDateTime();

    const legacySingleReqId = generateId('war_leg_single');
    const legacyDualReqId = generateId('war_leg_dual');

    // Legacy pending request created under historical SINGLE mode (requires_dual_approval = 0)
    await testDb.execute(
      `INSERT INTO wallet_adjustment_requests (
        id, request_reference, wallet_id, user_id, action_type, transaction_type,
        funding_classification, funding_source_type, amount, currency, is_withdrawable,
        reason, status, requires_dual_approval, threshold_rwf, requested_by, idempotency_key, created_at
      ) VALUES (?, ?, ?, ?, 'MANUAL_CREDIT', 'REFUND_CREDIT', 'REFUND', 'REFUND_SOURCE', 1200, 'USD', 1, ?, 'PENDING_APPROVAL', 0, 5000, ?, ?, ?)`,
      [legacySingleReqId, `WAR-LEG-S-${Date.now()}`, walletRow.id, memberTarget.id, 'Legacy SINGLE mode pending credit', financeAdmin1.id, `LEG-SINGLE-${Date.now()}`, nowSql]
    );

    // Legacy pending request created under historical DUAL mode (requires_dual_approval = 1)
    await testDb.execute(
      `INSERT INTO wallet_adjustment_requests (
        id, request_reference, wallet_id, user_id, action_type, transaction_type,
        funding_classification, funding_source_type, amount, currency, is_withdrawable,
        reason, status, requires_dual_approval, threshold_rwf, requested_by, idempotency_key, created_at
      ) VALUES (?, ?, ?, ?, 'MANUAL_CREDIT', 'REFUND_CREDIT', 'REFUND', 'REFUND_SOURCE', 1800, 'USD', 1, ?, 'PENDING_APPROVAL', 1, 5000, ?, ?, ?)`,
      [legacyDualReqId, `WAR-LEG-D-${Date.now()}`, walletRow.id, memberTarget.id, 'Legacy DUAL mode pending credit', financeAdmin1.id, `LEG-DUAL-${Date.now()}`, nowSql]
    );

    for (const reqId of [legacySingleReqId, legacyDualReqId]) {
      // Finance Admin blocked 403 SUPER_ADMIN_REQUIRED on both legacy SINGLE & DUAL rows
      const finTry = await apiCall('POST', `/admin/wallets/adjustments/${reqId}/decision`, {
        token: financeAdmin2.token,
        body: { decision: 'APPROVE', notes: 'Finance Admin attempting legacy credit approval' },
      });
      assert.equal(finTry.status, 403);
      assert.equal(finTry.data?.code, 'SUPER_ADMIN_REQUIRED');

      // Initiator self-decision blocked 403
      const selfTry = await apiCall('POST', `/admin/wallets/adjustments/${reqId}/decision`, {
        token: financeAdmin1.token,
        body: { decision: 'REJECT', notes: 'Initiator self-rejection must fail' },
      });
      assert.equal(selfTry.status, 403);
    }

    // Active independent Super Admin approves legacy SINGLE row and rejects legacy DUAL row
    const approveSingleLegacy = await apiCall('POST', `/admin/wallets/adjustments/${legacySingleReqId}/decision`, {
      token: superAdmin.token,
      body: { decision: 'APPROVE', notes: 'Super Admin approves legacy SINGLE pending request' },
    });
    assert.equal(approveSingleLegacy.status, 200);
    assert.equal(approveSingleLegacy.data?.decision, 'APPROVED');
    assert.equal(approveSingleLegacy.data?.superAdminApprovalRequired, true);

    const rejectDualLegacy = await apiCall('POST', `/admin/wallets/adjustments/${legacyDualReqId}/decision`, {
      token: superAdmin2.token,
      body: { decision: 'REJECT', notes: 'Super Admin rejects legacy DUAL pending request' },
    });
    assert.equal(rejectDualLegacy.status, 200);
    assert.equal(rejectDualLegacy.data?.decision, 'REJECTED');

    assert.equal((await verifyWalletLedgerInvariants(memberTarget.id)).isBalanced, true);
  });

  await t.test('CAP-06: Initiator self-approval, beneficiary self-approval, idempotent replay, and exactly-once ledger posting', async () => {
    const ts = Date.now();
    const idemKey = `CAP-IDEM-${ts}`;

    // Super Admin 1 queues credit for Super Admin 2's wallet
    const q1 = await apiCall('POST', `/admin/wallets/${superAdmin2.id}/topup`, {
      token: superAdmin.token,
      body: {
        amount: 3300,
        classification: 'REFUND',
        reason: 'Idempotency & self/beneficiary SoD test',
        idempotencyKey: idemKey,
      },
    });
    assert.equal(q1.status, 202);
    const reqId = q1.data.adjustmentRequest.id;

    // Idempotent replay with same key & payload returns 200 without creating a second request row
    const replay = await apiCall('POST', `/admin/wallets/${superAdmin2.id}/topup`, {
      token: superAdmin.token,
      body: {
        amount: 3300,
        classification: 'REFUND',
        reason: 'Idempotency & self/beneficiary SoD test',
        idempotencyKey: idemKey,
      },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.data?.idempotentReplay, true);
    assert.equal(replay.data?.adjustmentRequest?.id, reqId);

    // Same idempotency key with mismatched amount returns 409 conflict
    const mismatch = await apiCall('POST', `/admin/wallets/${superAdmin2.id}/topup`, {
      token: superAdmin.token,
      body: {
        amount: 3400,
        classification: 'REFUND',
        reason: 'Idempotency & self/beneficiary SoD test',
        idempotencyKey: idemKey,
      },
    });
    assert.equal(mismatch.status, 409);

    // Initiator Super Admin 1 CANNOT approve or reject own request (403)
    for (const decision of ['APPROVE', 'REJECT'] as const) {
      const selfRes = await apiCall('POST', `/admin/wallets/adjustments/${reqId}/decision`, {
        token: superAdmin.token,
        body: { decision, notes: `Initiator self-${decision} must fail` },
      });
      assert.equal(selfRes.status, 403);
      const blockedAudit = await testDb.queryOne<any>(
        `SELECT * FROM audit_logs
         WHERE action = 'ADMIN_WALLET_ADJUSTMENT_BLOCKED' AND resource_id = ? AND actor_id = ?
         ORDER BY created_at DESC LIMIT 1`,
        [reqId, superAdmin.id]
      );
      assert.ok(blockedAudit, 'Blocked initiator decision must emit audit record');
    }

    // Beneficiary Super Admin 2 CANNOT approve or reject own wallet credit (403)
    await assert.rejects(
      () => decideWalletAdjustment(testDb, { id: superAdmin2.id, roles: ['ROLE_SUPER_ADMIN'] }, {
        requestId: reqId,
        decision: 'APPROVE',
        notes: 'Beneficiary self-approve must fail',
      }),
      (err: any) => err?.statusCode === 403
    );

    // Third independent active Super Admin approves cleanly
    const approveOnce = await apiCall('POST', `/admin/wallets/adjustments/${reqId}/decision`, {
      token: superAdmin3.token,
      body: { decision: 'APPROVE', notes: 'Independent Super Admin posts credit' },
    });
    assert.equal(approveOnce.status, 200);
    assert.ok(approveOnce.data?.transaction?.id);

    // Duplicate APPROVE returns 409 and posts ledger transaction exactly once
    const approveTwice = await apiCall('POST', `/admin/wallets/adjustments/${reqId}/decision`, {
      token: superAdmin3.token,
      body: { decision: 'APPROVE', notes: 'Duplicate approval replay check' },
    });
    assert.equal(approveTwice.status, 409);

    const postedRows = await testDb.queryAll<any>(
      `SELECT id FROM wallet_transactions WHERE reference_type = 'ADMIN_ADJUSTMENT_REQUEST' AND reference_id = ?`,
      [reqId]
    );
    assert.equal(postedRows.length, 1);
    assert.equal((await verifyWalletLedgerInvariants(superAdmin2.id)).isBalanced, true);
  });

  await t.test('CAP-07: Manual debits, compensating reversals, withdrawal dual-control, and company funding remain unchanged', async () => {
    const ts = Date.now();

    // 1. Below-threshold manual debit ($5 = 500 cents) STILL posts directly (201) by Finance Admin
    const smallDeb = await apiCall('POST', `/admin/wallets/${memberTarget.id}/debit`, {
      token: financeAdmin1.token,
      body: {
        amount: 500,
        adjustmentType: 'MANUAL_DEBIT',
        reason: 'Below-threshold manual debit retains direct Finance Admin execution',
        idempotencyKey: `CAP-SM-DEB-${ts}`,
      },
    });
    assert.equal(smallDeb.status, 201);
    assert.equal(smallDeb.data?.requiresDualApproval, false);

    // 2. Above-threshold manual debit ($52 = 5200 cents) queues & can still be approved by 2nd Finance Admin
    const largeDeb = await apiCall('POST', `/admin/wallets/${memberTarget.id}/debit`, {
      token: financeAdmin1.token,
      body: {
        amount: 5200,
        adjustmentType: 'MANUAL_DEBIT',
        reason: 'Above-threshold manual debit retains dual Finance Admin approval',
        idempotencyKey: `CAP-LG-DEB-${ts}`,
      },
    });
    assert.equal(largeDeb.status, 202);
    const largeDebId = largeDeb.data.adjustmentRequest.id;
    const fin2DebApprove = await apiCall('POST', `/admin/wallets/adjustments/${largeDebId}/decision`, {
      token: financeAdmin2.token,
      body: { decision: 'APPROVE', notes: 'Finance Admin 2 approves dual debit' },
    });
    assert.equal(fin2DebApprove.status, 200);
    assert.equal(fin2DebApprove.data?.superAdminApprovalRequired, false);

    // 3. Compensating reversal queues & can still be approved by 2nd Finance Admin
    const targetTx = await testDb.queryOne<any>(
      `SELECT id FROM wallet_transactions
       WHERE user_id = ? AND direction = 'CREDIT' AND status = 'COMPLETED' AND amount <= 2000
       ORDER BY created_at DESC LIMIT 1`,
      [memberTarget.id]
    );
    assert.ok(targetTx?.id);

    const revQueue = await apiCall('POST', `/admin/wallets/${memberTarget.id}/reverse`, {
      token: financeAdmin1.token,
      body: { transactionId: targetTx.id, reason: 'Verify reversal governance unchanged' },
    });
    assert.equal(revQueue.status, 202);
    const fin2RevApprove = await apiCall('POST', `/admin/wallets/adjustments/${revQueue.data.adjustmentRequest.id}/decision`, {
      token: financeAdmin2.token,
      body: { decision: 'APPROVE', notes: 'Finance Admin 2 approves compensating reversal' },
    });
    assert.equal(fin2RevApprove.status, 200);
    assert.equal(fin2RevApprove.data?.superAdminApprovalRequired, false);

    // 4. Withdrawal dual-control and company funding settings/endpoints remain intact
    const govAfter = await getWalletGovernanceConfig(testDb);
    assert.equal(govAfter.reversalRequiresDualApproval, true);
    assert.equal(govAfter.dualApprovalThresholdUsdCents, 5000);
    assert.equal(govAfter.withdrawalRequiresDualControl, true);

    const companyFundingRes = await apiCall('GET', '/admin/company-funds', { token: financeAdmin1.token });
    assert.equal(companyFundingRes.status, 200);
    const wdrListRes = await apiCall('GET', '/admin/wallets/withdrawals', { token: financeAdmin1.token });
    assert.equal(wdrListRes.status, 200);

    assert.equal((await verifyWalletLedgerInvariants(memberTarget.id)).isBalanced, true);
  });
});
