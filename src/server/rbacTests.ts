import crypto from 'node:crypto';
import {
  db,
  generateId,
  hashPassword,
  toSqlDateTime,
} from './db.ts';
import {
  resolveUserRbacContext,
  invalidateUserPermissionsCache,
} from './rbacService.ts';
import {
  RBAC_SYSTEM_ROLES,
  RBAC_GRANULAR_PERMISSIONS,
  RBAC_DEFAULT_ROLE_PERMISSION_MAP,
  RBAC_DEFAULT_DEPARTMENTS,
} from './rbacCatalog.ts';
import {
  filterSidebarCategoriesForUser,
  canAccessAdminModule,
  ADMIN_SLUG_TO_ITEM,
  resolveAdminTabFromSlug,
} from '../components/AdminSidebarConfig.ts';
import { evaluatePermissionGate } from '../components/rbac/permissionGateCore.ts';

export interface RbacTestHarness {
  testDb: typeof db;
  apiCall: (
    method: string,
    route: string,
    options?: { token?: string; body?: any; headers?: Record<string, string>; uniqueIp?: boolean }
  ) => Promise<{ status: number; data: any }>;
  test: (
    id: string,
    category: string,
    name: string,
    fn: () => string | void | Promise<string | void>
  ) => Promise<void>;
  adminToken: string;
  adminUserId: string;
  reviewerToken: string;
  revUserId: string;
  mem1Token: string;
  mem1UserId: string;
  mem2Token: string;
  mem2UserId: string;
}

export async function runRbacComprehensiveTests(harness: RbacTestHarness): Promise<void> {
  const {
    testDb,
    apiCall,
    test,
    adminToken,
    adminUserId,
    mem1Token,
    mem1UserId,
    mem2Token,
    mem2UserId,
  } = harness;

  const ts = Date.now();
  const pwdHash = await hashPassword('RbacSuiteStrong#2026!');

  // Ensure Migration 016 canonical roles & permissions exist in testDb cleanly
  for (const r of RBAC_SYSTEM_ROLES) {
    await testDb.execute(
      `INSERT OR IGNORE INTO roles (id, role_code, role_name, name, description, is_system_role, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [r.id, r.roleCode, r.name, r.name, r.description, r.isSystemRole ? 1 : 0, r.isActive ? 1 : 0]
    );
  }
  for (const p of RBAC_GRANULAR_PERMISSIONS) {
    await testDb.execute(
      `INSERT OR IGNORE INTO permissions (id, code, permission_code, permission_name, module, description, is_active)
       VALUES (?, ?, ?, ?, ?, ?, 1)`,
      [p.id, p.code, p.code, p.name, p.module, p.description]
    );
  }
  const rbacPermIdByCode = new Map<string, string>(RBAC_GRANULAR_PERMISSIONS.map((gp) => [gp.code, gp.id]));
  for (const [roleId, codes] of Object.entries(RBAC_DEFAULT_ROLE_PERMISSION_MAP)) {
    for (const code of codes) {
      const permId = rbacPermIdByCode.get(code);
      if (!permId) continue;
      await testDb.execute(
        `INSERT OR IGNORE INTO role_permissions (id, role_id, permission_id, granted_by)
         VALUES (?, ?, ?, 'SYSTEM_V16')`,
        [`rp_${roleId}_${permId}`, roleId, permId]
      );
    }
  }
  for (const d of RBAC_DEFAULT_DEPARTMENTS) {
    await testDb.execute(
      `INSERT OR IGNORE INTO departments (
         id, code, name, name_fr, name_en, name_ln, description, description_fr, description_en,
         is_system, is_active
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        d.id,
        d.code,
        d.name,
        d.nameFr,
        d.nameEn,
        d.nameLn,
        d.description,
        d.descriptionFr,
        d.descriptionEn,
        d.isSystem ? 1 : 0,
        d.isActive ? 1 : 0,
      ]
    );
  }
  invalidateUserPermissionsCache();

  async function provisionUser(opts: {
    tag: string;
    roleIds: string[];
    isDemo?: boolean;
    currency?: 'USD' | 'CDF' | 'RWF';
    withSubscription?: boolean;
  }) {
    const uid = `usr_rbac_${opts.tag}_${ts}_${Math.floor(Math.random() * 9999)}`;
    const email = `rbac_${opts.tag}_${ts}_${Math.floor(Math.random() * 9999)}@aurum.cd`;
    const phone = `+24382${String(Math.floor(1000000 + Math.random() * 8999999))}`;
    const tok = `hsess_rbac_${opts.tag}_${ts}_${Math.floor(Math.random() * 99999)}`;
    const nowSql = toSqlDateTime();
    const expSql = toSqlDateTime(new Date(Date.now() + 30 * 86400000));

    await testDb.execute(
      `INSERT INTO users (id, email, phone_number, password_hash, status, is_demo)
       VALUES (?, ?, ?, ?, 'ACTIVE', ?)`,
      [uid, email, phone, pwdHash, opts.isDemo ? 1 : 0]
    );
    await testDb.execute(
      `INSERT INTO user_profiles (user_id, first_name, last_name, country_code, city)
       VALUES (?, 'RBAC', ?, 'CD', 'Kinshasa')`,
      [uid, opts.tag]
    );
    for (const rid of opts.roleIds) {
      await testDb.execute(
        `INSERT INTO user_roles (id, user_id, role_id, assigned_by, is_active, reason)
         VALUES (?, ?, ?, ?, 1, 'RBAC test provisioning')`,
        [`ur_${uid}_${rid}`, uid, rid, adminUserId]
      );
    }
    await testDb.execute(
      `INSERT INTO wallets (id, user_id, currency, available_balance)
       VALUES (?, ?, ?, 0)`,
      [generateId('wal_rbac'), uid, opts.currency || 'USD']
    );
    if (opts.withSubscription) {
      await testDb.execute(
        `INSERT INTO subscriptions (id, user_id, plan_id, status, starts_at, expires_at)
         VALUES (?, ?, 'plan_http_biz', 'ACTIVE', ?, ?)`,
        [generateId('sub_rbac'), uid, nowSql, expSql]
      );
    }
    await testDb.execute(
      `INSERT INTO login_sessions (id, user_id, session_token, expires_at)
       VALUES (?, ?, ?, ?)`,
      [generateId('ls_rbac'), uid, tok, expSql]
    );

    return { userId: uid, email, token: tok };
  }

  const financeOfficer = await provisionUser({ tag: 'finofficer', roleIds: ['ROLE_FINANCE_OFFICER'] });
  const financeAdmin2 = await provisionUser({ tag: 'finadmin2', roleIds: ['ROLE_FINANCE_ADMIN'] });
  const superAdmin2 = await provisionUser({ tag: 'superadmin2', roleIds: ['ROLE_SUPER_ADMIN'] });
  const opsOfficer = await provisionUser({ tag: 'opsofficer', roleIds: ['ROLE_OPERATIONS_OFFICER'] });
  const roleManagerWithoutFinance = await provisionUser({ tag: 'role_mgr', roleIds: ['ROLE_ADMIN'] });

  async function execManualCredit(
    targetUserId: string,
    body: {
      amount: number;
      classification?: string;
      reason: string;
      externalReference?: string;
      idempotencyKey?: string;
    },
    requesterToken = adminToken,
    approverToken = requesterToken === adminToken ? superAdmin2.token : adminToken
  ) {
    const reqRes = await apiCall('POST', `/admin/wallets/${targetUserId}/topup`, {
      token: requesterToken,
      uniqueIp: true,
      body,
    });
    if (reqRes.status !== 200 && reqRes.status !== 202) {
      throw new Error(`Manual credit request failed: ${reqRes.status} ${JSON.stringify(reqRes.data)}`);
    }
    const adjId = reqRes.data?.adjustmentRequest?.id;
    if (adjId && reqRes.data?.adjustmentRequest?.status === 'PENDING_APPROVAL') {
      const aprRes = await apiCall('POST', `/admin/wallets/adjustments/${adjId}/decision`, {
        token: approverToken,
        uniqueIp: true,
        body: { decision: 'APPROVE', notes: 'Active Super Admin RBAC test approval' },
      });
      if (aprRes.status !== 200) {
        throw new Error(`Manual credit Super Admin approval failed: ${aprRes.status} ${JSON.stringify(aprRes.data)}`);
      }
      return aprRes;
    }
    return reqRes;
  }

  // RBAC-01: Unauthenticated requests are rejected (401)
  await test('RBAC-01', 'RBAC_AUTH', 'Unauthenticated Requests Rejected (401) Across Protected Admin & Member Endpoints', async () => {
    const checks = await Promise.all([
      apiCall('GET', '/admin/rbac/roles'),
      apiCall('GET', '/admin/overview'),
      apiCall('GET', '/admin/wallets/overview'),
      apiCall('GET', '/wallet/summary'),
      apiCall('GET', '/referrals/me'),
      apiCall('POST', '/admin/rbac/roles', { body: { roleCode: 'UNAUTH', roleName: 'Unauth' } }),
    ]);
    for (let i = 0; i < checks.length; i++) {
      if (checks[i].status !== 401) {
        throw new Error(`Expected 401 for unauthenticated check[${i}], got ${checks[i].status}`);
      }
    }
  });

  // RBAC-02: A normal member cannot access administrative endpoints
  await test('RBAC-02', 'RBAC_ENFORCEMENT', 'Normal Member Denied (403) Across All Administrative Endpoints', async () => {
    const checks = await Promise.all([
      apiCall('GET', '/admin/overview', { token: mem1Token }),
      apiCall('GET', '/admin/rbac/roles', { token: mem1Token }),
      apiCall('GET', '/admin/rbac/permissions', { token: mem1Token }),
      apiCall('GET', '/admin/rbac/users', { token: mem1Token }),
      apiCall('GET', '/admin/wallets/overview', { token: mem1Token }),
      apiCall('GET', '/admin/company-funds', { token: mem1Token }),
      apiCall('GET', '/admin/members', { token: mem1Token }),
      apiCall('GET', '/admin/audit-logs', { token: mem1Token }),
      apiCall('POST', '/payouts/batches/generate', { token: mem1Token, body: { currency: 'USD' } }),
    ]);
    for (let i = 0; i < checks.length; i++) {
      if (checks[i].status !== 403) {
        throw new Error(`Expected 403 for member check[${i}], got ${checks[i].status}`);
      }
    }
  });

  // RBAC-03: A finance officer cannot access role management
  await test('RBAC-03', 'RBAC_ROLES', 'Finance Officer Denied (403) From RBAC Role & Permission Management', async () => {
    const checks = await Promise.all([
      apiCall('GET', '/admin/rbac/roles', { token: financeOfficer.token }),
      apiCall('GET', '/admin/rbac/permissions', { token: financeOfficer.token }),
      apiCall('POST', '/admin/rbac/roles', {
        token: financeOfficer.token,
        body: { roleCode: 'FIN_ESC', roleName: 'Finance Escalation' },
      }),
      apiCall('PUT', '/admin/rbac/roles/ROLE_FINANCE_OFFICER/permissions', {
        token: financeOfficer.token,
        body: { permissionCodes: ['roles.manage', 'wallets.credit'], reason: 'Self-grant test' },
      }),
      apiCall('POST', `/admin/rbac/users/${financeOfficer.userId}/roles`, {
        token: financeOfficer.token,
        body: { roleId: 'ROLE_SUPER_ADMIN', reason: 'Attempt privilege escalation' },
      }),
    ]);
    for (let i = 0; i < checks.length; i++) {
      if (checks[i].status !== 403) {
        throw new Error(`Expected 403 for Finance Officer RBAC attempt[${i}], got ${checks[i].status}`);
      }
    }
  });

  // RBAC-04: An operations officer cannot credit a wallet without permission
  await test('RBAC-04', 'RBAC_ENFORCEMENT', 'Operations Officer Denied (403) on Wallet Credit & Treasury Mutations', async () => {
    const checks = await Promise.all([
      apiCall('POST', `/admin/wallets/${mem1UserId}/topup`, {
        token: opsOfficer.token,
        uniqueIp: true,
        body: {
          amount: 5000,
          classification: 'VERIFIED_EXTERNAL_FUNDING',
          reason: 'Unauthorized ops credit',
          externalReference: `OPS-DENY-${ts}`,
          idempotencyKey: `OPS-DENY-IDEM-${ts}`,
        },
      }),
      apiCall('POST', '/payouts/batches/generate', { token: opsOfficer.token, body: { currency: 'USD' } }),
      apiCall('GET', '/admin/wallets/overview', { token: opsOfficer.token }),
    ]);
    for (let i = 0; i < checks.length; i++) {
      if (checks[i].status !== 403) {
        throw new Error(`Expected 403 for Ops Officer financial attempt[${i}], got ${checks[i].status}`);
      }
    }
  });

  // RBAC-05: A finance officer can access authorized financial viewing endpoints
  await test('RBAC-05', 'RBAC_ENFORCEMENT', 'Finance Officer Allowed (200) on Authorized Financial Viewing Endpoints', async () => {
    const checks = await Promise.all([
      apiCall('GET', '/admin/wallets/overview', { token: financeOfficer.token }),
      apiCall('GET', '/admin/company-funds', { token: financeOfficer.token }),
      apiCall('GET', '/payouts/batches', { token: financeOfficer.token }),
      apiCall('GET', '/wallet/verify-invariants', { token: financeOfficer.token }),
    ]);
    for (let i = 0; i < checks.length; i++) {
      if (checks[i].status !== 200) {
        throw new Error(`Expected 200 for Finance Officer view check[${i}], got ${checks[i].status} ${JSON.stringify(checks[i].data)}`);
      }
    }
  });

  // RBAC-06: A user with an expired role loses its inherited permissions
  await test('RBAC-06', 'RBAC_RESOLUTION', 'Expired Role Assignment Immediately Revokes Inherited Permissions', async () => {
    const tempAdmin = await provisionUser({ tag: 'expired_role', roleIds: ['ROLE_REVIEWER'] });
    const before = await apiCall('GET', '/reviews/pending', { token: tempAdmin.token });
    if (before.status !== 200) {
      throw new Error(`Expected active ROLE_REVIEWER access before expiry, got ${before.status}`);
    }

    const pastSql = toSqlDateTime(new Date(Date.now() - 3600 * 1000));
    await testDb.execute(
      `UPDATE user_roles SET expires_at = ? WHERE user_id = ? AND role_id = 'ROLE_REVIEWER'`,
      [pastSql, tempAdmin.userId]
    );
    invalidateUserPermissionsCache(tempAdmin.userId);

    const ctx = await resolveUserRbacContext(tempAdmin.userId);
    const after = await apiCall('GET', '/reviews/pending', { token: tempAdmin.token });
    if (ctx.permissions.length !== 0 || ctx.canAccessAdmin || after.status !== 403) {
      throw new Error(`Expired role still retained permissions: perms=${ctx.permissions.length}, status=${after.status}`);
    }
  });

  // RBAC-07: A disabled role grants no permissions
  await test('RBAC-07', 'RBAC_ROLES', 'Disabled Custom Role Immediately Grants Zero Permissions', async () => {
    const createRes = await apiCall('POST', '/admin/rbac/roles', {
      token: adminToken,
      body: {
        roleCode: `TEMP_AUDITOR_${ts}`,
        roleName: 'Temporary Auditor',
        description: 'Testing role deactivation',
        permissionIds: ['perm_audit_logs_view'],
        reason: 'RBAC-07 test role',
      },
    });
    if (createRes.status !== 201) {
      throw new Error(`Failed creating custom role: ${createRes.status} ${JSON.stringify(createRes.data)}`);
    }
    const customRoleId = createRes.data.role.id;
    const holder = await provisionUser({ tag: 'disabled_role', roleIds: [customRoleId] });

    const activeCheck = await apiCall('GET', '/admin/audit-logs', { token: holder.token });
    if (activeCheck.status !== 200) {
      throw new Error(`Expected active custom role access to /admin/audit-logs, got ${activeCheck.status}`);
    }

    const disableRes = await apiCall('PATCH', `/admin/rbac/roles/${customRoleId}/status`, {
      token: adminToken,
      body: { isActive: false, reason: 'RBAC-07 deactivation check' },
    });
    if (disableRes.status !== 200) {
      throw new Error(`Failed deactivating custom role: ${disableRes.status}`);
    }

    const afterDisable = await apiCall('GET', '/admin/audit-logs', { token: holder.token });
    if (afterDisable.status !== 403) {
      throw new Error(`Expected 403 after role deactivation, got ${afterDisable.status}`);
    }
  });

  // RBAC-08: An explicit DENY overrides an inherited ALLOW
  await test('RBAC-08', 'RBAC_OVERRIDES', 'Explicit User DENY Override Strictly Overrides Inherited Role ALLOW', async () => {
    const targetRev = await provisionUser({ tag: 'deny_override', roleIds: ['ROLE_REVIEWER'] });
    const allowRes = await apiCall('GET', '/reviews/pending', { token: targetRev.token });
    if (allowRes.status !== 200) {
      throw new Error(`Expected initial 200 for reviewer, got ${allowRes.status}`);
    }

    const setDeny = await apiCall('POST', `/admin/rbac/users/${targetRev.userId}/permissions`, {
      token: adminToken,
      body: {
        permissionCode: 'submissions.view',
        effect: 'DENY',
        reason: 'RBAC-08 compliance hold on submission viewing',
      },
    });
    if (setDeny.status !== 200) {
      throw new Error(`Failed setting DENY override: ${setDeny.status} ${JSON.stringify(setDeny.data)}`);
    }

    const deniedRes = await apiCall('GET', '/reviews/pending', { token: targetRev.token });
    const ctx = await resolveUserRbacContext(targetRev.userId);
    if (ctx.permissionSet.has('submissions.view') || deniedRes.status !== 403) {
      throw new Error(`DENY override failed to block submissions.view: status=${deniedRes.status}`);
    }
  });

  // RBAC-09: An authorized individual ALLOW works as documented
  await test('RBAC-09', 'RBAC_OVERRIDES', 'Authorized Individual ALLOW Override Grants Only Specified Permission', async () => {
    const targetOps = await provisionUser({ tag: 'allow_override', roleIds: ['ROLE_OPERATIONS_OFFICER'] });
    const preAudit = await apiCall('GET', '/admin/audit-logs', { token: targetOps.token });
    if (preAudit.status !== 403) {
      throw new Error(`Expected 403 before ALLOW override, got ${preAudit.status}`);
    }

    const grantAllow = await apiCall('POST', `/admin/rbac/users/${targetOps.userId}/permissions`, {
      token: adminToken,
      body: {
        permissionCode: 'audit_logs.view',
        effect: 'ALLOW',
        reason: 'RBAC-09 temporary audit inspection mandate',
      },
    });
    if (grantAllow.status !== 200) {
      throw new Error(`Failed granting ALLOW override: ${grantAllow.status}`);
    }

    const postAudit = await apiCall('GET', '/admin/audit-logs', { token: targetOps.token });
    const stillDeniedWallets = await apiCall('GET', '/admin/wallets/overview', { token: targetOps.token });
    if (postAudit.status !== 200 || stillDeniedWallets.status !== 403) {
      throw new Error(`ALLOW override behavior mismatch: audit=${postAudit.status}, wallets=${stillDeniedWallets.status}`);
    }
  });

  // RBAC-10: A user cannot grant permissions to themselves without delegation authority
  await test('RBAC-10', 'RBAC_SECURITY', 'Self-Escalation & Exceeding Delegation Authority Blocked (403)', async () => {
    // Give a delegated manager roles.manage + permissions.manage WITHOUT wallets.credit
    const delegator = await provisionUser({ tag: 'delegator', roleIds: ['ROLE_CUSTOMER_SUPPORT'] });
    await apiCall('POST', `/admin/rbac/users/${delegator.userId}/permissions`, {
      token: adminToken,
      body: { permissionCode: 'roles.manage', effect: 'ALLOW', reason: 'RBAC-10 delegated role mgr' },
    });
    await apiCall('POST', `/admin/rbac/users/${delegator.userId}/permissions`, {
      token: adminToken,
      body: { permissionCode: 'permissions.manage', effect: 'ALLOW', reason: 'RBAC-10 delegated perm mgr' },
    });

    const selfEsc = await apiCall('POST', `/admin/rbac/users/${delegator.userId}/permissions`, {
      token: delegator.token,
      body: { permissionCode: 'wallets.credit', effect: 'ALLOW', reason: 'Self-grant wallets.credit' },
    });
    const overDelegation = await apiCall('POST', `/admin/rbac/users/${opsOfficer.userId}/permissions`, {
      token: delegator.token,
      body: { permissionCode: 'wallets.credit', effect: 'ALLOW', reason: 'Delegation beyond own permissions' },
    });
    const nonSuperAdminRoleEsc = await apiCall('POST', `/admin/rbac/users/${opsOfficer.userId}/roles`, {
      token: roleManagerWithoutFinance.token,
      body: { roleId: 'ROLE_SUPER_ADMIN', reason: 'Unauthorized super admin assignment' },
    });

    if (selfEsc.status !== 403 || overDelegation.status !== 403 || nonSuperAdminRoleEsc.status !== 403) {
      throw new Error(
        `Delegation/self-escalation breach: self=${selfEsc.status}, over=${overDelegation.status}, super=${nonSuperAdminRoleEsc.status}`
      );
    }
  });

  // RBAC-11: Permission changes are recorded in audit logs
  await test('RBAC-11', 'RBAC_AUDIT', 'Role & Permission Changes Recorded in admin_audit_logs', async () => {
    const logsRes = await apiCall('GET', '/admin/rbac/audit-logs?limit=50', { token: adminToken });
    const logs: any[] = logsRes.data?.logs || [];
    const actions = new Set(logs.map((l) => String(l.action)));
    if (
      logsRes.status !== 200 ||
      !actions.has('ROLE_CREATED') ||
      !actions.has('ROLE_DEACTIVATED') ||
      !actions.has('PERMISSION_OVERRIDE_DENY_SET') ||
      !actions.has('PERMISSION_OVERRIDE_ALLOW_SET')
    ) {
      throw new Error(`Missing expected RBAC governance audit records: ${JSON.stringify([...actions])}`);
    }
  });

  // RBAC-12: A payout preparer cannot approve their own payout batch
  await test('RBAC-12', 'FINANCIAL_SOD', 'Payout Batch Preparer Blocked (403) From Approving Own Batch', async () => {
    const eligMember = await provisionUser({ tag: 'rb12_mem', roleIds: ['ROLE_MEMBER'], currency: 'USD' });
    await testDb.execute(
      `UPDATE wallets SET available_balance = 2500, approved_balance = 2500, total_paid_earnings = 0 WHERE user_id = ?`,
      [eligMember.userId]
    );
    await testDb.execute(
      `INSERT INTO wallet_transactions (
         id, transaction_reference, wallet_id, user_id, transaction_type, transaction_category,
         direction, amount, currency, status, balance_before, balance_after,
         reference_type, reference_id, funding_source_type, is_withdrawable, description
       )
       SELECT ?, ?, id, ?, 'TASK_REWARD_CREDIT', 'TASK_EARNING',
              'CREDIT', 2500, 'USD', 'COMPLETED', 0, 2500,
              'TASK', ?, 'COMPANY_RESERVE', 1, 'RBAC-12 eligible payout balance'
       FROM wallets WHERE user_id = ?`,
      [generateId('wtx_rb12'), `RB12-BAL-${ts}`, eligMember.userId, `tsk_rb12_${ts}`, eligMember.userId]
    );

    const genRes = await apiCall('POST', '/payouts/batches/generate', {
      token: adminToken,
      body: { currency: 'USD' },
    });
    if ((genRes.status !== 200 && genRes.status !== 201) || !genRes.data?.batchId) {
      throw new Error(`RBAC-12 failed generating USD batch: ${genRes.status} ${JSON.stringify(genRes.data)}`);
    }
    const batchId = genRes.data.batchId;

    // Preparer attempting self-approval MUST be blocked unconditionally
    const selfApprove = await apiCall('POST', `/payouts/batches/${batchId}/approve`, {
      token: adminToken,
    });
    if (selfApprove.status !== 403 || selfApprove.data?.code !== 'SEPARATION_OF_DUTIES_VIOLATION') {
      throw new Error(`Expected 403 SEPARATION_OF_DUTIES_VIOLATION on self-approval, got ${selfApprove.status} ${JSON.stringify(selfApprove.data)}`);
    }

    // Independent second Finance Admin succeeds
    const secondApprove = await apiCall('POST', `/payouts/batches/${batchId}/approve`, {
      token: financeAdmin2.token,
    });
    if (secondApprove.status !== 200) {
      throw new Error(`Expected independent Finance Admin approval to succeed, got ${secondApprove.status} ${JSON.stringify(secondApprove.data)}`);
    }
  });

  // RBAC-13: User without wallet credit permission cannot create a wallet credit
  await test('RBAC-13', 'FINANCIAL_RBAC', 'User Lacking wallets.credit Permission Denied (403) on Wallet Credit', async () => {
    const res = await apiCall('POST', `/admin/wallets/${mem1UserId}/topup`, {
      token: financeOfficer.token,
      uniqueIp: true,
      body: {
        amount: 2000,
        classification: 'VERIFIED_EXTERNAL_FUNDING',
        reason: 'Finance Officer only has view permissions',
        externalReference: `FINOFF-CRED-${ts}`,
        idempotencyKey: `FINOFF-CRED-IDEM-${ts}`,
      },
    });
    if (res.status !== 403) {
      throw new Error(`Expected 403 for Finance Officer lacking wallets.credit, got ${res.status}`);
    }
  });

  // RBAC-14: User without wallet debit permission cannot debit a wallet
  await test('RBAC-14', 'FINANCIAL_RBAC', 'User Lacking wallets.debit Permission Denied (403) on Wallet Debit', async () => {
    const res = await apiCall('POST', `/admin/wallets/${mem1UserId}/debit`, {
      token: financeOfficer.token,
      uniqueIp: true,
      body: {
        amount: 1000,
        reason: 'Unauthorized debit attempt',
        idempotencyKey: `FINOFF-DEB-IDEM-${ts}`,
      },
    });
    if (res.status !== 403) {
      throw new Error(`Expected 403 for Finance Officer lacking wallets.debit, got ${res.status}`);
    }
  });

  // RBAC-15: Existing dual-approval protections remain effective
  await test('RBAC-15', 'FINANCIAL_SOD', 'Dual-Approval Protections Enforced for High-Value Adjustments & Company Funding', async () => {
    const memTarget = await provisionUser({ tag: 'rb15_mem', roleIds: ['ROLE_MEMBER'], currency: 'USD' });
    // High-value credit (> $50.00 / 5000 cents) creates PENDING_APPROVAL adjustment request
    const reqAdj = await apiCall('POST', `/admin/wallets/${memTarget.userId}/topup`, {
      token: adminToken,
      uniqueIp: true,
      body: {
        amount: 7500,
        classification: 'VERIFIED_EXTERNAL_FUNDING',
        reason: 'RBAC-15 high-value dual-control verification',
        externalReference: `RB15-HV-${ts}`,
        idempotencyKey: `RB15-HV-IDEM-${ts}`,
      },
    });
    if (reqAdj.status !== 200 && reqAdj.status !== 202) {
      throw new Error(`High-value topup failed: ${reqAdj.status} ${JSON.stringify(reqAdj.data)}`);
    }
    const adjId = reqAdj.data?.adjustmentRequest?.id;
    if (!adjId) {
      throw new Error(`Expected PENDING_APPROVAL adjustmentRequest.id, got ${JSON.stringify(reqAdj.data)}`);
    }

    // Same admin attempting self-approval of adjustment request MUST get 403
    const selfAdjApprove = await apiCall('POST', `/admin/wallets/adjustments/${adjId}/decision`, {
      token: adminToken,
      uniqueIp: true,
      body: { decision: 'APPROVE', notes: 'Self-approval attempt' },
    });
    if (selfAdjApprove.status !== 403) {
      throw new Error(`Expected 403 on wallet adjustment self-approval, got ${selfAdjApprove.status}`);
    }

    // Finance Admin (non-Super Admin) attempting MANUAL_CREDIT approval MUST get 403 SUPER_ADMIN_REQUIRED
    const finAdminAdjDeny = await apiCall('POST', `/admin/wallets/adjustments/${adjId}/decision`, {
      token: financeAdmin2.token,
      uniqueIp: true,
      body: { decision: 'APPROVE', notes: 'Finance Admin credit approval attempt' },
    });
    if (finAdminAdjDeny.status !== 403 || finAdminAdjDeny.data?.code !== 'SUPER_ADMIN_REQUIRED') {
      throw new Error(
        `Expected 403 SUPER_ADMIN_REQUIRED for Finance Admin on MANUAL_CREDIT, got ${finAdminAdjDeny.status} ${JSON.stringify(finAdminAdjDeny.data)}`
      );
    }

    // Independent active Super Admin approves successfully
    const peerAdjApprove = await apiCall('POST', `/admin/wallets/adjustments/${adjId}/decision`, {
      token: superAdmin2.token,
      uniqueIp: true,
      body: { decision: 'APPROVE', notes: 'Verified by independent active Super Admin' },
    });
    if (peerAdjApprove.status !== 200) {
      throw new Error(`Peer Super Admin approval failed: ${peerAdjApprove.status} ${JSON.stringify(peerAdjApprove.data)}`);
    }
  });

  // RBAC-16: Member A cannot access Member B's wallet
  await test('RBAC-16', 'MEMBER_IDOR', 'Member A Blocked (403) From Reading or Mutating Member B Wallet', async () => {
    const checks = await Promise.all([
      apiCall('GET', `/wallet/summary?userId=${encodeURIComponent(mem2UserId)}`, { token: mem1Token }),
      apiCall('GET', `/wallet/withdrawals?userId=${encodeURIComponent(mem2UserId)}`, { token: mem1Token }),
      apiCall('POST', '/wallet/withdrawals/request', {
        token: mem1Token,
        uniqueIp: true,
        body: { userId: mem2UserId, amount: 1500, destinationPhone: '+243810000001' },
      }),
    ]);
    for (let i = 0; i < checks.length; i++) {
      if (checks[i].status !== 403) {
        throw new Error(`Member A wallet IDOR check[${i}] returned ${checks[i].status} instead of 403`);
      }
    }
  });

  // RBAC-17: Member A cannot view Member B's transactions or statements
  await test('RBAC-17', 'MEMBER_IDOR', 'Member A Blocked (403/404) From Reading Member B Transactions & Statements', async () => {
    const mem2TxId = `wtx_idor_${ts}`;
    await testDb.execute(
      `INSERT INTO wallet_transactions (
         id, transaction_reference, wallet_id, user_id, transaction_type, transaction_category,
         direction, amount, currency, status, balance_before, balance_after,
         reference_type, reference_id, funding_source_type, is_withdrawable, description
       )
       SELECT ?, ?, id, ?, 'TASK_REWARD_CREDIT', 'TASK_EARNING',
              'CREDIT', 1000, 'USD', 'COMPLETED', 0, 1000,
              'TASK', ?, 'COMPANY_RESERVE', 1, 'RBAC-17 confidential member2 transaction'
       FROM wallets WHERE user_id = ?`,
      [mem2TxId, `RB17-CONF-${ts}`, mem2UserId, `tsk_rb17_${ts}`, mem2UserId]
    );

    const checks = await Promise.all([
      apiCall('GET', `/wallet/transactions?userId=${encodeURIComponent(mem2UserId)}`, { token: mem1Token }),
      apiCall('GET', `/wallet/statements/preview?userId=${encodeURIComponent(mem2UserId)}`, { token: mem1Token }),
      apiCall('GET', `/wallet/statements/download?format=pdf&userId=${encodeURIComponent(mem2UserId)}`, { token: mem1Token }),
      apiCall('GET', `/wallet/statements/download?format=csv&userId=${encodeURIComponent(mem2UserId)}`, { token: mem1Token }),
    ]);
    for (let i = 0; i < checks.length; i++) {
      if (checks[i].status !== 403) {
        throw new Error(`Member A transaction IDOR check[${i}] returned ${checks[i].status} instead of 403`);
      }
    }
    const txById = await apiCall('GET', `/wallet/transactions/${mem2TxId}`, { token: mem1Token });
    if (txById.status !== 404 && txById.status !== 403) {
      throw new Error(`Expected 404/403 when reading Member B tx by ID, got ${txById.status}`);
    }
  });

  // RBAC-18: Member A cannot modify Member B's profile or membership
  await test('RBAC-18', 'MEMBER_IDOR', 'Member A Blocked (403) From Modifying Member B Profile, Language, or Membership', async () => {
    const langIdor = await apiCall('PATCH', '/auth/language', {
      token: mem1Token,
      body: { userId: mem2UserId, language: 'ln' },
    });
    const memSubIdor = await apiCall('POST', '/memberships/subscribe', {
      token: mem1Token,
      body: { userId: mem2UserId, planId: 'plan_http_biz', paymentMethod: 'WALLET' },
    });
    const mem1Me = await apiCall('GET', '/auth/me', { token: mem1Token });
    const mem2Me = await apiCall('GET', '/auth/me', { token: mem2Token });
    if (
      langIdor.status !== 403 ||
      memSubIdor.status !== 403 ||
      mem1Me.data?.user?.id !== mem1UserId ||
      mem2Me.data?.user?.id !== mem2UserId
    ) {
      throw new Error(`Member profile/ownership isolation failed: langIdor=${langIdor.status}, memSubIdor=${memSubIdor.status}`);
    }
  });

  // RBAC-19: The finance sidebar contains only authorized modules
  await test('RBAC-19', 'SIDEBAR_RBAC', 'Finance Officer Sidebar Exposes Strictly Authorized Executive & Treasury Modules', async () => {
    const ctx = await resolveUserRbacContext(financeOfficer.userId);
    const cats = filterSidebarCategoriesForUser({
      status: 'ACTIVE',
      roles: ctx.roles,
      permissions: ctx.permissions,
    });
    const catIds = cats.map((c) => c.id);
    const itemIds = cats.flatMap((c) => c.items.map((i) => i.id));
    if (
      !catIds.includes('EXECUTIVE') ||
      !catIds.includes('TREASURY') ||
      catIds.includes('USERS') ||
      catIds.includes('MARKETPLACE') ||
      catIds.includes('COMPLIANCE') ||
      catIds.includes('ADMINISTRATION') ||
      !itemIds.includes('WALLETS') ||
      !itemIds.includes('PAYOUTS') ||
      !itemIds.includes('COMPANY_FUNDING') ||
      itemIds.includes('ROLES_PERMISSIONS')
    ) {
      throw new Error(`Unexpected Finance Officer sidebar: cats=${JSON.stringify(catIds)} items=${JSON.stringify(itemIds)}`);
    }
  });

  // RBAC-20: The operations sidebar contains only authorized modules
  await test('RBAC-20', 'SIDEBAR_RBAC', 'Operations Officer Sidebar Exposes Strictly Authorized Executive & Marketplace Modules', async () => {
    const ctx = await resolveUserRbacContext(opsOfficer.userId);
    const cats = filterSidebarCategoriesForUser({
      status: 'ACTIVE',
      roles: ctx.roles,
      permissions: ctx.permissions,
    });
    const catIds = cats.map((c) => c.id);
    const itemIds = cats.flatMap((c) => c.items.map((i) => i.id));
    if (
      !catIds.includes('EXECUTIVE') ||
      !catIds.includes('MARKETPLACE') ||
      catIds.includes('TREASURY') ||
      catIds.includes('COMPLIANCE') ||
      catIds.includes('ADMINISTRATION') ||
      !itemIds.includes('REVIEWS') ||
      !itemIds.includes('DIRECTORY') ||
      itemIds.includes('WALLETS') ||
      itemIds.includes('ROLES_PERMISSIONS')
    ) {
      throw new Error(`Unexpected Operations Officer sidebar: cats=${JSON.stringify(catIds)} items=${JSON.stringify(itemIds)}`);
    }
  });

  // RBAC-21: Members never receive administrative menu items
  await test('RBAC-21', 'SIDEBAR_RBAC', 'Standard Members & Clients Receive Zero Administrative Sidebar Items', async () => {
    const memCtx = await resolveUserRbacContext(mem1UserId);
    const memCats = filterSidebarCategoriesForUser({
      status: 'ACTIVE',
      roles: memCtx.roles,
      permissions: memCtx.permissions,
    });
    const meRes = await apiCall('GET', '/auth/me', { token: mem1Token });
    const gateEval = evaluatePermissionGate(
      { status: 'ACTIVE', permissions: memCtx.permissions } as any,
      { permission: 'roles.view' }
    );
    if (memCats.length !== 0 || memCtx.canAccessAdmin || meRes.data?.user?.canAccessAdmin || gateEval) {
      throw new Error(`Member received admin capabilities: cats=${memCats.length}, canAccessAdmin=${memCtx.canAccessAdmin}`);
    }
  });

  // RBAC-22: Direct navigation to a restricted page is denied
  await test('RBAC-22', 'SIDEBAR_RBAC', 'Direct Hash URL Navigation to Restricted Module Rejected at UI Guard & API Layer', async () => {
    const resolvedTab = resolveAdminTabFromSlug('#admin/roles-permissions');
    const rolesItem = ADMIN_SLUG_TO_ITEM['roles-permissions'];
    const finCtx = await resolveUserRbacContext(financeOfficer.userId);
    const allowedInUi = canAccessAdminModule(
      { status: 'ACTIVE', roles: finCtx.roles, permissions: finCtx.permissions },
      rolesItem
    );
    const apiAttempt = await apiCall('GET', '/admin/rbac/roles', { token: financeOfficer.token });
    if (resolvedTab !== 'ROLES_PERMISSIONS' || allowedInUi || apiAttempt.status !== 403) {
      throw new Error(`Direct URL protection failed: tab=${resolvedTab}, allowedInUi=${allowedInUi}, status=${apiAttempt.status}`);
    }
  });

  // RBAC-23: Permission changes update visible navigation after permission refresh
  await test('RBAC-23', 'SIDEBAR_RBAC', 'Dynamic Permission Updates Reflect Immediately in /auth/me & Filtered Sidebar', async () => {
    const mutableOps = await provisionUser({ tag: 'refresh_nav', roleIds: ['ROLE_OPERATIONS_OFFICER'] });
    const beforeMe = await apiCall('GET', '/auth/me', { token: mutableOps.token });
    const beforeCats = filterSidebarCategoriesForUser(beforeMe.data.user).flatMap((c) => c.items.map((i) => i.id));
    if (beforeCats.includes('AUDIT')) {
      throw new Error('Operations officer unexpectedly started with AUDIT visibility');
    }

    // Grant audit_logs.view via ALLOW override
    await apiCall('POST', `/admin/rbac/users/${mutableOps.userId}/permissions`, {
      token: adminToken,
      body: { permissionCode: 'audit_logs.view', effect: 'ALLOW', reason: 'RBAC-23 live refresh verification' },
    });

    const afterMe = await apiCall('GET', '/auth/me', { token: mutableOps.token });
    const afterCats = filterSidebarCategoriesForUser(afterMe.data.user).flatMap((c) => c.items.map((i) => i.id));
    if (!afterMe.data?.user?.permissions?.includes('audit_logs.view') || !afterCats.includes('AUDIT')) {
      throw new Error(`Refreshed navigation missing AUDIT module: perms=${afterMe.data?.user?.permissions?.length}`);
    }
  });

  // RBAC-24: Login and registration still work (+ staff provisioning endpoint)
  await test('RBAC-24', 'REGRESSION', 'Registration, Staff Account Provisioning, & Login With /auth/me Permissions Work', async () => {
    const regEmail = `rbac24_${ts}@aurum.cd`;
    const regRes = await apiCall('POST', '/auth/register', {
      uniqueIp: true,
      body: {
        email: regEmail,
        phoneNumber: `+24383${String(ts).slice(-7)}`,
        password: 'AurumMemberPass#2026',
        firstName: 'Jean',
        lastName: 'Kabila',
        countryCode: 'CD',
        city: 'Kinshasa',
      },
    });
    if (regRes.status !== 201 || !regRes.data?.token) {
      throw new Error(`Member registration failed: ${regRes.status} ${JSON.stringify(regRes.data)}`);
    }

    const staffEmail = `staff24_${ts}@aurum.cd`;
    const staffCreate = await apiCall('POST', '/admin/rbac/users', {
      token: adminToken,
      body: {
        email: staffEmail,
        phoneNumber: `+24384${String(ts).slice(-7)}`,
        password: 'AurumStaffPass#2026!',
        firstName: 'Marie',
        lastName: 'Ndongo',
        roleIds: ['ROLE_FINANCE_OFFICER'],
        reason: 'RBAC-24 staff provisioning check',
      },
    });
    const staffLogin = await apiCall('POST', '/auth/login', {
      uniqueIp: true,
      body: { email: staffEmail, password: 'AurumStaffPass#2026!' },
    });
    if (
      staffCreate.status !== 201 ||
      staffLogin.status !== 200 ||
      !staffLogin.data?.user?.canAccessAdmin ||
      !Array.isArray(staffLogin.data?.user?.permissions) ||
      !staffLogin.data.user.permissions.includes('wallets.view')
    ) {
      throw new Error(`Staff create/login mismatch: create=${staffCreate.status}, login=${staffLogin.status}`);
    }
  });

  // RBAC-25: Membership purchase still works
  await test('RBAC-25', 'REGRESSION', 'Authorized Member Membership Purchase & Option P1 Policy Remain Operational', async () => {
    const buyer = await provisionUser({ tag: 'rb25_buy', roleIds: ['ROLE_MEMBER'], currency: 'USD' });
    for (let k = 0; k < 6; k++) {
      await execManualCredit(buyer.userId, {
        amount: 5000,
        classification: 'VERIFIED_EXTERNAL_FUNDING',
        reason: `RBAC-25 spendable membership purchase balance (${k + 1}/6)`,
        externalReference: `RB25-REF-${ts}-${k}`,
        idempotencyKey: `RB25-IDEM-${ts}-${k}`,
      });
    }
    const subRes = await apiCall('POST', '/memberships/subscribe', {
      token: buyer.token,
      body: { planId: 'plan_http_biz', paymentMethod: 'WALLET', currency: 'USD', idempotencyKey: `RB25-SUB-${ts}` },
    });
    if (subRes.status !== 200 || !subRes.data?.subscriptionActivated) {
      throw new Error(`RBAC-25 wallet membership checkout failed: ${subRes.status} ${JSON.stringify(subRes.data)}`);
    }
  });

  // RBAC-26: Wallet history still works
  await test('RBAC-26', 'REGRESSION', 'Authorized Member Wallet Summary, History, & Statement Preview Operational', async () => {
    const [sumRes, txRes, wdrRes, stmtRes] = await Promise.all([
      apiCall('GET', '/wallet/summary', { token: mem1Token }),
      apiCall('GET', '/wallet/transactions', { token: mem1Token }),
      apiCall('GET', '/wallet/withdrawals', { token: mem1Token }),
      apiCall('GET', '/wallet/statements/preview', { token: mem1Token }),
    ]);
    if (sumRes.status !== 200 || txRes.status !== 200 || wdrRes.status !== 200 || stmtRes.status !== 200) {
      throw new Error(
        `Member wallet read failed: sum=${sumRes.status}, tx=${txRes.status}, wdr=${wdrRes.status}, stmt=${stmtRes.status}`
      );
    }
  });

  // RBAC-27: Task and submission functionality still works
  await test('RBAC-27', 'REGRESSION', 'Task Lifecycle (Create -> Claim -> Submit -> Ops Officer Review) Operational', async () => {
    const createTask = await apiCall('POST', '/tasks/admin/create', {
      token: adminToken,
      body: {
        categoryId: 'cat_surveys',
        fundingSourceId: 'fnd_http_test',
        title: `RBAC-27 Verification Task ${ts}`,
        description: 'End-to-end RBAC regression task verification',
        instructions: 'Submit verification payload',
        rewardAmount: 2000,
        maxAssignments: 5,
        estimatedMinutes: 10,
        deadlineHours: 24,
        evidenceRequirements: 'Clear evidence string',
      },
    });
    const taskId = createTask.data?.taskId || createTask.data?.task?.id;
    if ((createTask.status !== 200 && createTask.status !== 201) || !taskId) {
      throw new Error(`RBAC-27 task creation failed: ${createTask.status} ${JSON.stringify(createTask.data)}`);
    }

    const claim = await apiCall('POST', `/tasks/${taskId}/assign`, { token: mem1Token, uniqueIp: true });
    const assignmentId = claim.data?.assignmentId || claim.data?.assignment?.id;
    if (claim.status !== 201 || !assignmentId) {
      throw new Error(`RBAC-27 assign failed: ${claim.status} ${JSON.stringify(claim.data)}`);
    }

    const submit = await apiCall('POST', `/tasks/assignments/${assignmentId}/submit`, {
      token: mem1Token,
      uniqueIp: true,
      body: { submissionText: 'RBAC-27 completed verification survey in Gombe' },
    });
    const subId = submit.data?.submissionId;
    if (submit.status !== 201 || !subId) {
      throw new Error(`RBAC-27 submit failed: ${submit.status} ${JSON.stringify(submit.data)}`);
    }

    // Operations officer holds submissions.review and can approve
    const review = await apiCall('POST', `/reviews/${subId}/decision`, {
      token: opsOfficer.token,
      body: { verdict: 'APPROVED', feedback: 'Approved under RBAC-27 regression check' },
    });
    if (review.status !== 200) {
      throw new Error(`RBAC-27 review approval failed: ${review.status} ${JSON.stringify(review.data)}`);
    }
  });

  // RBAC-28: Existing payout and reconciliation workflows remain functional for authorized users
  await test('RBAC-28', 'REGRESSION', 'Wallet Invariant Reconciliation & Payout Batch Export Functional for Finance', async () => {
    const [invRes, batchesRes] = await Promise.all([
      apiCall('GET', '/wallet/verify-invariants', { token: financeOfficer.token }),
      apiCall('GET', '/payouts/batches', { token: financeOfficer.token }),
    ]);
    if (invRes.status !== 200 || !invRes.data?.isBalanced || batchesRes.status !== 200) {
      throw new Error(`RBAC-28 reconciliation/payout check failed: inv=${invRes.status}, bal=${invRes.data?.isBalanced}`);
    }
  });

  // RBAC-29: Department management, assignment history, manager designation, & zero-auto-privilege rule
  await test('RBAC-29', 'RBAC_DEPARTMENTS', 'Department Governance, Assignment History, & Department Does Not Auto-Grant Permissions', async () => {
    const listDepts = await apiCall('GET', '/admin/rbac/departments', { token: adminToken });
    const deptList: any[] = listDepts.data?.departments || [];
    const requiredIds = [
      'DEPT_EXEC',
      'DEPT_ADMIN',
      'DEPT_FINANCE',
      'DEPT_OPS',
      'DEPT_MARKETPLACE',
      'DEPT_COMPLIANCE',
      'DEPT_SUPPORT',
    ];
    for (const reqId of requiredIds) {
      if (!deptList.some((d) => d.id === reqId && d.isActive)) {
        throw new Error(`Missing or inactive seeded department: ${reqId}`);
      }
    }

    // Create custom department + designate active manager
    const deptCode = `TREASURY_AUDIT_${ts % 10000}`;
    const createDept = await apiCall('POST', '/admin/rbac/departments', {
      token: adminToken,
      body: {
        code: deptCode,
        name: `Treasury Audit Unit ${ts % 10000}`,
        nameFr: `Cellule Audit Trésorerie ${ts % 10000}`,
        nameEn: `Treasury Audit Unit ${ts % 10000}`,
        description: 'Isolated internal department test',
        managerUserId: financeOfficer.userId,
        reason: 'RBAC-29 department governance test',
      },
    });
    const newDeptId = createDept.data?.department?.id;
    if (createDept.status !== 201 || !newDeptId) {
      throw new Error(`Failed creating custom department: ${createDept.status} ${JSON.stringify(createDept.data)}`);
    }

    // Assign a pure ROLE_MEMBER user to DEPT_FINANCE and confirm department membership grants 0 admin/finance permissions!
    const deptOnlyMember = await provisionUser({ tag: 'rb29_deptmem', roleIds: ['ROLE_MEMBER'] });
    const assignFinanceDept = await apiCall('POST', `/admin/rbac/users/${deptOnlyMember.userId}/department`, {
      token: adminToken,
      body: {
        departmentId: 'DEPT_FINANCE',
        supervisorUserId: financeOfficer.userId,
        reason: 'Assign member to Finance department to verify permissions are strictly role-based',
      },
    });
    if (assignFinanceDept.status !== 200) {
      throw new Error(`Department assignment failed: ${assignFinanceDept.status} ${JSON.stringify(assignFinanceDept.data)}`);
    }

    const [blockedAdmin, blockedWallets, blockedPayouts, histRes, rosterRes] = await Promise.all([
      apiCall('GET', '/admin/overview', { token: deptOnlyMember.token }),
      apiCall('GET', '/admin/wallets/overview', { token: deptOnlyMember.token }),
      apiCall('GET', '/payouts/batches', { token: deptOnlyMember.token }),
      apiCall('GET', `/admin/rbac/departments/history?departmentId=DEPT_FINANCE`, { token: adminToken }),
      apiCall('GET', '/admin/rbac/departments/DEPT_FINANCE/members', { token: adminToken }),
    ]);

    if (blockedAdmin.status !== 403 || blockedWallets.status !== 403 || blockedPayouts.status !== 403) {
      throw new Error(
        `Department membership illegally granted permissions: overview=${blockedAdmin.status}, wallets=${blockedWallets.status}, payouts=${blockedPayouts.status}`
      );
    }
    const historyList: any[] = histRes.data?.history || [];
    if (
      histRes.status !== 200 ||
      !historyList.some(
        (h) =>
          h.userId === deptOnlyMember.userId &&
          h.newDepartmentId === 'DEPT_FINANCE' &&
          h.newSupervisorUserId === financeOfficer.userId
      )
    ) {
      throw new Error('Department assignment history did not record the assignment and supervisor transition.');
    }
    const membersList: any[] = rosterRes.data?.members || [];
    if (rosterRes.status !== 200 || !membersList.some((m) => m.id === deptOnlyMember.userId)) {
      throw new Error('Department members roster failed to include assigned member.');
    }

    // Deactivate custom department & ensure assigning a user to an inactive department is blocked (400)
    const deactivateDept = await apiCall('PATCH', `/admin/rbac/departments/${newDeptId}`, {
      token: adminToken,
      body: { isActive: false, reason: 'RBAC-29 deactivate check' },
    });
    const assignInactive = await apiCall('POST', `/admin/rbac/users/${deptOnlyMember.userId}/department`, {
      token: adminToken,
      body: { departmentId: newDeptId, reason: 'Should be rejected for inactive department' },
    });
    if (deactivateDept.status !== 200 || assignInactive.status !== 400) {
      throw new Error(`Inactive department enforcement failed: patch=${deactivateDept.status}, assign=${assignInactive.status}`);
    }

    // Demo accounts cannot be assigned to live corporate departments
    const demoAcct = await provisionUser({ tag: 'rb29_demo', roleIds: ['ROLE_MEMBER'], isDemo: true });
    const assignDemoDept = await apiCall('POST', `/admin/rbac/users/${demoAcct.userId}/department`, {
      token: adminToken,
      body: { departmentId: 'DEPT_OPS', reason: 'Should fail demo isolation' },
    });
    if (assignDemoDept.status !== 403) {
      throw new Error(`Expected 403 blocking demo user department assignment, got ${assignDemoDept.status}`);
    }
  });

  // RBAC-30: Immediate permission revocation across role matrix, role deactivation, user role revocation & DENY override
  await test('RBAC-30', 'RBAC_REVOCATION', 'Immediate Effect of Role Revocation, Matrix Removal, Deactivation & DENY Override', async () => {
    const customCode = `REVOKABLE_FIN_SPEC_${ts % 10000}`;
    const createCustom = await apiCall('POST', '/admin/rbac/roles', {
      token: adminToken,
      body: {
        roleCode: customCode,
        roleName: 'Revokable Finance Specialist',
        description: 'Temporary audit test role for immediate revocation verification',
        permissionCodes: ['dashboard.view', 'wallets.view', 'finance.view'],
        reason: 'RBAC-30 revocation verification setup',
      },
    });
    const customRoleId = createCustom.data?.role?.id;
    if (createCustom.status !== 201 || !customRoleId) {
      throw new Error(`Failed creating custom role for revocation test: ${createCustom.status} ${JSON.stringify(createCustom.data)}`);
    }

    const tempStaff = await provisionUser({ tag: 'rb30_staff', roleIds: [customRoleId] });

    // Confirm allowed initially
    const initialWallets = await apiCall('GET', '/admin/wallets/overview', { token: tempStaff.token });
    if (initialWallets.status !== 200) {
      throw new Error(`Initial authorized call failed: ${initialWallets.status}`);
    }

    // 1. Remove wallets.view from role matrix -> immediate 403 on next request without re-login!
    const matrixEdit = await apiCall('PUT', `/admin/rbac/roles/${customRoleId}/permissions`, {
      token: adminToken,
      body: {
        permissionCodes: ['dashboard.view', 'finance.view'],
        reason: 'Remove wallets.view to verify immediate revocation',
      },
    });
    const afterMatrixRemove = await apiCall('GET', '/admin/wallets/search', { token: tempStaff.token });
    const overviewStillAllowed = await apiCall('GET', '/admin/wallets/overview', { token: tempStaff.token }); // accepts wallets.view OR finance.view
    if (matrixEdit.status !== 200 || afterMatrixRemove.status !== 403 || overviewStillAllowed.status !== 200) {
      throw new Error(
        `Matrix removal revocation check failed: edit=${matrixEdit.status}, search=${afterMatrixRemove.status}, overview=${overviewStillAllowed.status}`
      );
    }

    // 2. DENY override takes immediate precedence over remaining finance.view permission
    const addDeny = await apiCall('POST', `/admin/rbac/users/${tempStaff.userId}/permissions`, {
      token: adminToken,
      body: {
        permissionCode: 'finance.view',
        effect: 'DENY',
        reason: 'Immediate DENY override test',
      },
    });
    const afterDeny = await apiCall('GET', '/admin/wallets/overview', { token: tempStaff.token });
    if (addDeny.status !== 200 || afterDeny.status !== 403) {
      throw new Error(`DENY override immediate revocation failed: add=${addDeny.status}, call=${afterDeny.status}`);
    }

    // 3. Deactivate role -> dashboard.view immediately fails
    const deactRole = await apiCall('PATCH', `/admin/rbac/roles/${customRoleId}/status`, {
      token: adminToken,
      body: { isActive: false, reason: 'Deactivate custom role' },
    });
    const afterDeact = await apiCall('GET', '/admin/overview', { token: tempStaff.token });
    if (deactRole.status !== 200 || afterDeact.status !== 403) {
      throw new Error(`Role deactivation immediate revocation failed: deact=${deactRole.status}, call=${afterDeact.status}`);
    }

    // 4. Re-activate role with dashboard.view, verify allowed, then DELETE user role assignment -> immediate 403
    await apiCall('PATCH', `/admin/rbac/roles/${customRoleId}/status`, {
      token: adminToken,
      body: { isActive: true, reason: 'Reactivate role for user revocation test' },
    });
    const beforeUserRevoke = await apiCall('GET', '/admin/overview', { token: tempStaff.token });
    const revokeUserRole = await apiCall('DELETE', `/admin/rbac/users/${tempStaff.userId}/roles/${customRoleId}`, {
      token: adminToken,
      body: { reason: 'Revoke role from staff member' },
    });
    const afterUserRevoke = await apiCall('GET', '/admin/overview', { token: tempStaff.token });
    if (beforeUserRevoke.status !== 200 || revokeUserRole.status !== 200 || afterUserRevoke.status !== 403) {
      throw new Error(
        `User role revocation failed: before=${beforeUserRevoke.status}, revoke=${revokeUserRole.status}, after=${afterUserRevoke.status}`
      );
    }

    // 5. Client permission DENY override immediately blocks client portal task endpoints
    const clientUsr = await provisionUser({ tag: 'rb30_client', roleIds: ['ROLE_CLIENT'] });
    await testDb.execute(
      `INSERT INTO external_clients (id, user_id, client_type, business_name, contact_person, email, phone_number, country, business_description, account_status, verification_status)
       VALUES (?, ?, 'BUSINESS', 'RBAC30 Client SARL', 'Client Admin', ?, '+243810000130', 'CD', 'RBAC-30 client verification', 'ACTIVE', 'VERIFIED')`,
      [`cli_rb30_${ts}`, clientUsr.userId, clientUsr.email]
    );
    const cliAllowed = await apiCall('GET', '/clients/me/tasks', { token: clientUsr.token });
    await apiCall('POST', `/admin/rbac/users/${clientUsr.userId}/permissions`, {
      token: adminToken,
      body: { permissionCode: 'client.tasks', effect: 'DENY', reason: 'Client task portal freeze' },
    });
    const cliBlocked = await apiCall('GET', '/clients/me/tasks', { token: clientUsr.token });
    if (cliAllowed.status !== 200 || cliBlocked.status !== 403) {
      throw new Error(`Client permission revocation failed: before=${cliAllowed.status}, after=${cliBlocked.status}`);
    }
  });

  // RBAC-31: Financial Separation of Duties & Member IDOR Protection
  await test('RBAC-31', 'SOD_FINANCIAL', 'Financial Separation of Duties (Payouts, Adjustments, Withdrawals, Role Boundaries, & Member IDOR)', async () => {
    // 1. Payout batch preparer CANNOT approve the same batch
    const payoutEligible = await provisionUser({ tag: 'rb31_paymem', roleIds: ['ROLE_MEMBER'], currency: 'USD' });
    await execManualCredit(payoutEligible.userId, {
      amount: 2500,
      classification: 'VERIFIED_EXTERNAL_FUNDING',
      reason: 'RBAC-31 payout batch SoD threshold funding',
      externalReference: `RB31-PAY-${ts}`,
      idempotencyKey: `RB31-PAY-IDEM-${ts}`,
    });

    // Give financeAdmin2 payouts.prepare? Note ROLE_FINANCE_ADMIN holds both payouts.prepare and payouts.approve,
    // which makes it the critical dual-control test: financeAdmin2 prepares -> financeAdmin2 CANNOT approve,
    // and adminUser (another approver) CAN approve!
    const prepBatch = await apiCall('POST', '/payouts/batches/generate', {
      token: financeAdmin2.token,
      uniqueIp: true,
      body: { currency: 'USD' },
    });
    const batchId = prepBatch.data?.batchId;
    if (prepBatch.status !== 201 || !batchId) {
      throw new Error(`RBAC-31 payout batch generate failed: ${prepBatch.status} ${JSON.stringify(prepBatch.data)}`);
    }

    const selfApproveBatch = await apiCall('POST', `/payouts/batches/${batchId}/approve`, {
      token: financeAdmin2.token,
      uniqueIp: true,
    });
    const otherApproveBatch = await apiCall('POST', `/payouts/batches/${batchId}/approve`, {
      token: adminToken,
      uniqueIp: true,
    });
    if (selfApproveBatch.status !== 403 || otherApproveBatch.status !== 200) {
      throw new Error(
        `Payout batch SoD check failed: selfApprove=${selfApproveBatch.status}, otherApprove=${otherApproveBatch.status}`
      );
    }

    // 2. Wallet adjustment dual-control: creator cannot approve own adjustment request & admin cannot self-credit/debit
    const targetMem = await provisionUser({ tag: 'rb31_adjmem', roleIds: ['ROLE_MEMBER'], currency: 'USD' });
    const reqAdj = await apiCall('POST', `/admin/wallets/${targetMem.userId}/topup`, {
      token: financeAdmin2.token,
      uniqueIp: true,
      body: {
        amount: 10000, // above dual approval threshold ($50.00 / 5000 cents) -> PENDING_APPROVAL adjustment request
        classification: 'VERIFIED_EXTERNAL_FUNDING',
        reason: 'RBAC-31 dual-control adjustment SoD verification',
        externalReference: `RB31-ADJ-${ts}`,
        idempotencyKey: `RB31-ADJ-IDEM-${ts}`,
      },
    });
    const reqId = reqAdj.data?.adjustmentRequest?.id;
    if ((reqAdj.status !== 200 && reqAdj.status !== 202) || !reqId) {
      throw new Error(`RBAC-31 dual-control topup request failed: ${reqAdj.status} ${JSON.stringify(reqAdj.data)}`);
    }

    const selfApproveAdj = await apiCall('POST', `/admin/wallets/adjustments/${reqId}/decision`, {
      token: financeAdmin2.token,
      uniqueIp: true,
      body: { decision: 'APPROVE', notes: 'Attempting self approval' },
    });
    const otherApproveAdj = await apiCall('POST', `/admin/wallets/adjustments/${reqId}/decision`, {
      token: adminToken,
      uniqueIp: true,
      body: { decision: 'APPROVE', notes: 'Secondary approver validation' },
    });
    if (selfApproveAdj.status !== 403 || otherApproveAdj.status !== 200) {
      throw new Error(
        `Adjustment self-approval SoD failed: selfApprove=${selfApproveAdj.status}, otherApprove=${otherApproveAdj.status}`
      );
    }

    // Admin cannot credit or debit their own wallet
    const selfTopup = await apiCall('POST', `/admin/wallets/${adminUserId}/topup`, {
      token: adminToken,
      uniqueIp: true,
      body: {
        amount: 500,
        classification: 'VERIFIED_EXTERNAL_FUNDING',
        reason: 'Self credit SoD test',
        externalReference: `RB31-SELF-${ts}`,
        idempotencyKey: `RB31-SELF-IDEM-${ts}`,
      },
    });
    if (selfTopup.status !== 403) {
      throw new Error(`Expected 403 blocking admin self-credit, got ${selfTopup.status}`);
    }

    // 3. Withdrawal lifecycle SoD: processor (START_PROCESSING) CANNOT confirm own settlement (CONFIRM_SETTLEMENT)
    // Note: Use an isolated USD member wallet (mem1UserId may be legacy RWF in baseline suite)
    const wdrMember = await provisionUser({ tag: 'rb31_wdrmem', roleIds: ['ROLE_MEMBER'], currency: 'USD' });
    await execManualCredit(wdrMember.userId, {
      amount: 4000,
      classification: 'VERIFIED_EXTERNAL_FUNDING',
      reason: 'RBAC-31 withdrawal SoD funding',
      externalReference: `RB31-WDRFUND-${ts}`,
      idempotencyKey: `RB31-WDRFUND-${ts}`,
    });
    const createWdr = await apiCall('POST', '/wallet/withdrawals/request', {
      token: wdrMember.token,
      uniqueIp: true,
      body: {
        amount: 2000,
        payoutMethod: 'MPESA_CD_MANUAL',
        destinationPhone: '+243812345678',
        idempotencyKey: `RB31-WDR-${ts}`,
      },
    });
    const wdrId = createWdr.data?.withdrawal?.id;
    if ((createWdr.status !== 200 && createWdr.status !== 201) || !wdrId) {
      throw new Error(`RBAC-31 withdrawal request failed: ${createWdr.status} ${JSON.stringify(createWdr.data)}`);
    }

    const aprWdr = await apiCall('POST', `/admin/wallets/withdrawals/${wdrId}/decision`, {
      token: financeAdmin2.token,
      uniqueIp: true,
      body: { action: 'APPROVE', notes: 'Approved for M-Pesa treasury transfer' },
    });
    const startProcWdr = await apiCall('POST', `/admin/wallets/withdrawals/${wdrId}/decision`, {
      token: financeAdmin2.token,
      uniqueIp: true,
      body: {
        action: 'START_PROCESSING',
        payoutChannel: 'MPESA_CD_MANUAL',
        externalReference: `MPESA-CD-REAL-${ts}`,
        evidenceReference: `RCPT-CD-REAL-${ts}`,
        notes: 'Sent M-Pesa payment from treasury line',
      },
    });
    const selfConfirmSettle = await apiCall('POST', `/admin/wallets/withdrawals/${wdrId}/decision`, {
      token: financeAdmin2.token,
      uniqueIp: true,
      body: {
        action: 'CONFIRM_SETTLEMENT',
        notes: 'Attempting self verification of settlement',
      },
    });
    const secondAdminSettle = await apiCall('POST', `/admin/wallets/withdrawals/${wdrId}/decision`, {
      token: adminToken,
      uniqueIp: true,
      body: {
        action: 'CONFIRM_SETTLEMENT',
        notes: 'Independent treasury settlement confirmation',
      },
    });
    if (
      aprWdr.status !== 200 ||
      startProcWdr.status !== 200 ||
      selfConfirmSettle.status !== 403 ||
      secondAdminSettle.status !== 200
    ) {
      throw new Error(
        `Withdrawal SoD lifecycle check failed: apr=${aprWdr.status}, start=${startProcWdr.status}, selfSettle=${selfConfirmSettle.status}, dualSettle=${secondAdminSettle.status}`
      );
    }

    // 4. Operations Officer blocked from ALL financial execution routes & Finance Officer view/prepare only
    const [opsWalletCredit, opsBatchGen, opsFundingVerify, finOfficerCredit, finOfficerExecBatch] = await Promise.all([
      apiCall('POST', `/admin/wallets/${mem1UserId}/topup`, {
        token: opsOfficer.token,
        uniqueIp: true,
        body: { amount: 500, reason: 'Unauthorized ops', externalReference: 'OPS-NO', idempotencyKey: `OPS-${ts}` },
      }),
      apiCall('POST', '/payouts/batches/generate', { token: opsOfficer.token, body: { currency: 'USD' } }),
      apiCall('POST', '/admin/company-funds/fnd_http_test/verify', { token: opsOfficer.token, body: { verificationNotes: 'No access' } }),
      apiCall('POST', `/admin/wallets/${mem1UserId}/topup`, {
        token: financeOfficer.token,
        uniqueIp: true,
        body: { amount: 500, reason: 'Officer view-only', externalReference: 'FIN-NO', idempotencyKey: `FIN-${ts}` },
      }),
      apiCall('POST', `/payouts/batches/${batchId}/execute`, {
        token: financeOfficer.token,
        body: { externalBatchReference: `BATCH-FIN-NO-${ts}` },
      }),
    ]);
    if (
      opsWalletCredit.status !== 403 ||
      opsBatchGen.status !== 403 ||
      opsFundingVerify.status !== 403 ||
      finOfficerCredit.status !== 403 ||
      finOfficerExecBatch.status !== 403
    ) {
      throw new Error(
        `Financial execution isolation failed: opsCredit=${opsWalletCredit.status}, opsBatch=${opsBatchGen.status}, opsFund=${opsFundingVerify.status}, finOffCredit=${finOfficerCredit.status}, finOffExec=${finOfficerExecBatch.status}`
      );
    }

    // 5. Member IDOR isolation: mem2 cannot read mem1's wallet, transaction ID, withdrawal cancel, or statement
    const mem1Txs = await apiCall('GET', '/wallet/transactions', { token: mem1Token });
    const firstTxId = mem1Txs.data?.transactions?.[0]?.id;
    const [mem2ReadMem1Tx, mem2CancelMem1Wdr, mem2AdminSearch] = await Promise.all([
      firstTxId
        ? apiCall('GET', `/wallet/transactions/${firstTxId}`, { token: mem2Token })
        : Promise.resolve({ status: 404, data: {} }),
      apiCall('POST', `/wallet/withdrawals/${wdrId}/cancel`, { token: mem2Token, body: { reason: 'IDOR cancel test' } }),
      apiCall('GET', `/admin/wallets/${mem1UserId}`, { token: mem2Token }),
    ]);
    if (
      ![403, 404].includes(mem2ReadMem1Tx.status) ||
      ![403, 404].includes(mem2CancelMem1Wdr.status) ||
      mem2AdminSearch.status !== 403
    ) {
      throw new Error(
        `Member IDOR protection failed: readTx=${mem2ReadMem1Tx.status}, cancelWdr=${mem2CancelMem1Wdr.status}, adminWallet=${mem2AdminSearch.status}`
      );
    }
  });

  // RBAC-32: V20 User Management Module (Delegation Options, 4 Account Types, Invite Mode, Status Lifecycle, Session Revocation & History)
  await test('RBAC-32', 'USER_MANAGEMENT_V20', 'User Management Directory, 4 Account Types, Granular Delegation, Status Lifecycle & Audit History', async () => {
    if (resolveAdminTabFromSlug('user-management') !== 'USER_MANAGEMENT') {
      throw new Error('AdminSidebarConfig slug user-management did not resolve to USER_MANAGEMENT');
    }

    const [supDel, opsDel] = await Promise.all([
      apiCall('GET', '/admin/rbac/delegation-options', { token: adminToken }),
      apiCall('GET', '/admin/rbac/delegation-options', { token: opsOfficer.token }),
    ]);
    if (supDel.status !== 200 || !Array.isArray(supDel.data?.creatableAccountTypes)) {
      throw new Error(`Super admin delegation-options failed: ${supDel.status}`);
    }
    for (const accType of ['MEMBER', 'STAFF', 'CLIENT', 'ADMINISTRATOR']) {
      if (!supDel.data.creatableAccountTypes.includes(accType)) {
        throw new Error(`Super admin missing creatable account type: ${accType}`);
      }
    }
    if (opsDel.status !== 403) {
      throw new Error(`Expected 403 for opsOfficer on delegation-options, got ${opsDel.status}`);
    }

    // Create MEMBER, STAFF (INVITE mode in DEPT_OPS), and CLIENT via User Management API
    const [createMem, createStaffInv, createCli] = await Promise.all([
      apiCall('POST', '/admin/rbac/users', {
        token: adminToken,
        body: {
          accountType: 'MEMBER',
          creationMode: 'PASSWORD',
          firstName: 'Jean',
          lastName: 'Mbala',
          email: `rb32_mem_${ts}@aurum.cd`,
          phoneNumber: `+24381${String((ts + 11) % 10000000).padStart(7, '0')}`,
          password: 'MemberStrong#2026!',
          countryCode: 'CD',
          city: 'Kinshasa',
          preferredLanguage: 'fr',
          reason: 'RBAC-32 member provisioning test',
        },
      }),
      apiCall('POST', '/admin/rbac/users', {
        token: adminToken,
        body: {
          accountType: 'STAFF',
          creationMode: 'INVITE',
          firstName: 'Aline',
          lastName: 'Kanku',
          email: `rb32_staff_${ts}@aurum.cd`,
          phoneNumber: `+24381${String((ts + 22) % 10000000).padStart(7, '0')}`,
          departmentId: 'DEPT_OPS',
          roleIds: ['ROLE_OPERATIONS_OFFICER'],
          preferredLanguage: 'en',
          reason: 'RBAC-32 staff invitation provisioning',
        },
      }),
      apiCall('POST', '/admin/rbac/users', {
        token: adminToken,
        body: {
          accountType: 'CLIENT',
          creationMode: 'PASSWORD',
          firstName: 'Marc',
          lastName: 'Lumumba',
          email: `rb32_cli_${ts}@enterprise.cd`,
          phoneNumber: `+24381${String((ts + 33) % 10000000).padStart(7, '0')}`,
          password: 'ClientStrong#2026!',
          businessName: `RBAC32 Client Corp ${ts}`,
          clientType: 'BUSINESS',
          country: 'Democratic Republic of the Congo',
          verifyClient: true,
          reason: 'RBAC-32 client provisioning',
        },
      }),
    ]);

    if (
      createMem.status !== 201 ||
      createStaffInv.status !== 201 ||
      !createStaffInv.data?.inviteIssued ||
      createCli.status !== 201 ||
      !createCli.data?.user?.clientId
    ) {
      throw new Error(
        `User creation failed: mem=${createMem.status}, staff=${createStaffInv.status}, cli=${createCli.status}`
      );
    }

    const createdMemId = createMem.data.user.id;
    const createdStaffId = createStaffInv.data.user.id;

    // Verify invite token stored hashed (not plaintext) and MEMBER has zero fake balance
    const [invTokenRow, memWalRow] = await Promise.all([
      testDb.queryOne<any>("SELECT * FROM password_reset_tokens WHERE user_id = ? AND purpose = 'ACCOUNT_INVITE'", [createdStaffId]),
      testDb.queryOne<any>('SELECT available_balance, pending_balance, approved_balance FROM wallets WHERE user_id = ?', [createdMemId]),
    ]);
    if (!invTokenRow || Number(memWalRow?.available_balance || 0) !== 0 || Number(memWalRow?.pending_balance || 0) !== 0) {
      throw new Error(`Invite token or zero-balance wallet invariant failed: inv=${Boolean(invTokenRow)}, wal=${JSON.stringify(memWalRow)}`);
    }

    // Login as created member -> verify token works -> SUSPEND user -> verify immediate session revocation!
    const loginMem = await apiCall('POST', '/auth/login', {
      uniqueIp: true,
      body: { email: createMem.data.user.email, password: 'MemberStrong#2026!' },
    });
    const memSessionTok = loginMem.data?.token;
    if (loginMem.status !== 200 || !memSessionTok) {
      throw new Error(`Created member login failed: ${loginMem.status}`);
    }

    const patchProfile = await apiCall('PATCH', `/admin/rbac/users/${createdMemId}`, {
      token: adminToken,
      body: { firstName: 'Jean-Luc', city: 'Lubumbashi', reason: 'Update profile city via User Management' },
    });
    const suspendRes = await apiCall('PATCH', `/admin/rbac/users/${createdMemId}/status`, {
      token: adminToken,
      body: { status: 'SUSPENDED', reason: 'RBAC-32 compliance suspension test' },
    });
    const afterSuspendMe = await apiCall('GET', '/auth/me', { token: memSessionTok });
    const histRes = await apiCall('GET', `/admin/rbac/users/${createdMemId}/history`, { token: adminToken });
    const staffHistRes = await apiCall('GET', `/admin/rbac/users/${createdStaffId}/history`, { token: adminToken });

    if (
      patchProfile.status !== 200 ||
      suspendRes.status !== 200 ||
      afterSuspendMe.status !== 401 ||
      histRes.status !== 200 ||
      !(histRes.data?.history?.length >= 2) ||
      staffHistRes.status !== 200 ||
      !staffHistRes.data?.history?.some((h: any) => h.source === 'DEPARTMENT')
    ) {
      throw new Error(
        `User lifecycle/history check failed: patch=${patchProfile.status}, suspend=${suspendRes.status}, meAfter=${afterSuspendMe.status}, hist=${histRes.status}/${histRes.data?.history?.length}`
      );
    }
  });

  // RBAC-33: Password Reset Flow (Non-Enumeration, Complexity Enforcement, Single-Use Token & Session Invalidation)
  await test('RBAC-33', 'AUTH_PASSWORD_RESET', 'Non-Enumerating Forgot Password, Single-Use Reset Token, Complexity & Session Revocation', async () => {
    const resetTarget = await provisionUser({ tag: 'rb33_reset', roleIds: ['ROLE_MEMBER'] });

    // 1. Non-enumerating forgot-password returns identical 200 for existing and nonexistent emails
    const [forgotKnown, forgotUnknown] = await Promise.all([
      apiCall('POST', '/auth/forgot-password', { uniqueIp: true, body: { email: resetTarget.email } }),
      apiCall('POST', '/auth/forgot-password', { uniqueIp: true, body: { email: `nobody_${ts}@aurum.cd` } }),
    ]);
    if (forgotKnown.status !== 200 || forgotUnknown.status !== 200 || forgotKnown.data?.message !== forgotUnknown.data?.message) {
      throw new Error(`Forgot password enumeration leak or error: known=${forgotKnown.status}, unknown=${forgotUnknown.status}`);
    }

    // 2. Insert deterministic raw token hash for test reset completion
    const rawResetToken = `aurum_reset_${crypto.randomBytes(24).toString('hex')}`;
    const tokenHash = crypto.createHash('sha256').update(rawResetToken).digest('hex');
    const expSql = toSqlDateTime(new Date(Date.now() + 30 * 60000));
    await testDb.execute(
      `INSERT INTO password_reset_tokens (id, user_id, token_hash, purpose, expires_at, requested_ip)
       VALUES (?, ?, ?, 'PASSWORD_RESET', ?, '127.0.0.1')`,
      [generateId('prt_test'), resetTarget.userId, tokenHash, expSql]
    );

    // Weak password rejected (400) without consuming token
    const weakAttempt = await apiCall('POST', '/auth/reset-password', {
      uniqueIp: true,
      body: { token: rawResetToken, newPassword: 'weak' },
    });
    if (weakAttempt.status !== 400) {
      throw new Error(`Expected 400 for weak reset password, got ${weakAttempt.status}`);
    }

    // Valid strong password succeeds (200), revokes existing session, and cannot replay token
    const newStrongPwd = 'AurumResetStrong#2026!';
    const resetOk = await apiCall('POST', '/auth/reset-password', {
      uniqueIp: true,
      body: { token: rawResetToken, newPassword: newStrongPwd },
    });
    const replayAttempt = await apiCall('POST', '/auth/reset-password', {
      uniqueIp: true,
      body: { token: rawResetToken, newPassword: 'AnotherStrong#2026!' },
    });
    const oldSessionAfter = await apiCall('GET', '/auth/me', { token: resetTarget.token });
    const newLogin = await apiCall('POST', '/auth/login', {
      uniqueIp: true,
      body: { email: resetTarget.email, password: newStrongPwd },
    });

    if (
      resetOk.status !== 200 ||
      replayAttempt.status !== 400 ||
      oldSessionAfter.status !== 401 ||
      newLogin.status !== 200
    ) {
      throw new Error(
        `Reset password lifecycle failed: ok=${resetOk.status}, replay=${replayAttempt.status}, oldSess=${oldSessionAfter.status}, newLogin=${newLogin.status}`
      );
    }
  });

  // RBAC-34: Expired & Invalid Reset Tokens + Remember Me Session Duration (Member & Client)
  await test('RBAC-34', 'AUTH_REMEMBER_ME_AND_RESET_EXPIRY', 'Expired/Invalid Reset Token Rejection & Remember Me 30d vs 24h Session TTLs', async () => {
    const memUser = await provisionUser({ tag: 'rb34_mem', roleIds: ['ROLE_MEMBER'] });

    // 1. Expired password reset token rejected (400)
    const expiredRawToken = `aurum_exp_${crypto.randomBytes(20).toString('hex')}`;
    const expiredHash = crypto.createHash('sha256').update(expiredRawToken).digest('hex');
    const pastSql = toSqlDateTime(new Date(Date.now() - 10 * 60000));
    await testDb.execute(
      `INSERT INTO password_reset_tokens (id, user_id, token_hash, purpose, expires_at, requested_ip)
       VALUES (?, ?, ?, 'PASSWORD_RESET', ?, '127.0.0.1')`,
      [generateId('prt_exp'), memUser.userId, expiredHash, pastSql]
    );
    const expiredAttempt = await apiCall('POST', '/auth/reset-password', {
      uniqueIp: true,
      body: { token: expiredRawToken, newPassword: 'ExpiredValidPwd#2026!' },
    });
    const unknownAttempt = await apiCall('POST', '/auth/reset-password', {
      uniqueIp: true,
      body: { token: 'nonexistent_token_99999', newPassword: 'ExpiredValidPwd#2026!' },
    });
    if (expiredAttempt.status !== 400 || unknownAttempt.status !== 400) {
      throw new Error(`Expected 400 for expired/unknown reset tokens, got exp=${expiredAttempt.status}, unk=${unknownAttempt.status}`);
    }

    // 2. Member login with rememberMe=false (24h) vs rememberMe=true (720h / 30d)
    const [shortLogin, longLogin] = await Promise.all([
      apiCall('POST', '/auth/login', {
        uniqueIp: true,
        body: { email: memUser.email, password: 'RbacSuiteStrong#2026!', rememberMe: false },
      }),
      apiCall('POST', '/auth/login', {
        uniqueIp: true,
        body: { email: memUser.email, password: 'RbacSuiteStrong#2026!', rememberMe: true },
      }),
    ]);
    if (
      shortLogin.status !== 200 ||
      shortLogin.data?.rememberMe !== false ||
      shortLogin.data?.sessionTtlHours !== 24 ||
      longLogin.status !== 200 ||
      longLogin.data?.rememberMe !== true ||
      longLogin.data?.sessionTtlHours !== 720
    ) {
      throw new Error(`Member rememberMe TTL mismatch: short=${JSON.stringify(shortLogin.data)}, long=${JSON.stringify(longLogin.data)}`);
    }

    // Verify persisted login_sessions expiry span reflects 30d vs 24h
    const [shortRow, longRow] = await Promise.all([
      testDb.queryOne<any>('SELECT expires_at FROM login_sessions WHERE session_token = ?', [shortLogin.data.token]),
      testDb.queryOne<any>('SELECT expires_at FROM login_sessions WHERE session_token = ?', [longLogin.data.token]),
    ]);
    const shortHours = (new Date(String(shortRow?.expires_at).replace(' ', 'T') + 'Z').getTime() - Date.now()) / 3600000;
    const longHours = (new Date(String(longRow?.expires_at).replace(' ', 'T') + 'Z').getTime() - Date.now()) / 3600000;
    if (!(shortHours > 20 && shortHours <= 25 && longHours > 700 && longHours <= 725)) {
      throw new Error(`Persisted login_sessions TTL mismatch: shortHours=${shortHours.toFixed(1)}, longHours=${longHours.toFixed(1)}`);
    }

    // 3. External client login rememberMe=true vs false
    const cliUser = await provisionUser({ tag: 'rb34_cli', roleIds: ['ROLE_CLIENT'] });
    await testDb.execute(
      `INSERT INTO external_clients (id, user_id, business_name, client_type, contact_person, email, phone_number, country, business_description, account_status, verification_status)
       VALUES (?, ?, 'RB34 Client SARL', 'BUSINESS', 'Tester', ?, '+243810000034', 'CD', 'Test client', 'ACTIVE', 'VERIFIED')`,
      [generateId('cli_rb34'), cliUser.userId, cliUser.email]
    );
    const cliLongLogin = await apiCall('POST', '/clients/login', {
      uniqueIp: true,
      body: { email: cliUser.email, password: 'RbacSuiteStrong#2026!', rememberMe: true },
    });
    if (cliLongLogin.status !== 200 || cliLongLogin.data?.rememberMe !== true || cliLongLogin.data?.sessionTtlHours !== 720) {
      throw new Error(`Client rememberMe login failed: ${cliLongLogin.status} ${JSON.stringify(cliLongLogin.data)}`);
    }
  });

  // RBAC-35: User Directory Filtering (Role, User ID, Account Type, Status, Pagination & Creator Metadata)
  await test('RBAC-35', 'USER_DIRECTORY_FILTER_PAGINATION', 'User Directory Search by ID, Role Filter, Pagination & Creator Metadata', async () => {
    const searchTarget = await apiCall('POST', '/admin/rbac/users', {
      token: adminToken,
      body: {
        email: `rb35_ops_${ts}@aurum.cd`,
        phoneNumber: '+243810000035',
        creationMode: 'INVITE',
        firstName: 'Pascaline',
        lastName: 'Directory',
        accountType: 'STAFF',
        roleIds: ['ROLE_OPERATIONS_OFFICER'],
        departmentId: 'DEPT_OPS',
        reason: 'RBAC-35 directory filter test',
      },
    });
    if (searchTarget.status !== 201) {
      throw new Error(`RBAC-35 setup failed: ${searchTarget.status}`);
    }
    const targetId = searchTarget.data.user.id;

    const [byId, byRole, paged, badAcctFilter, badPage] = await Promise.all([
      apiCall('GET', `/admin/rbac/users?search=${encodeURIComponent(targetId)}`, { token: adminToken }),
      apiCall('GET', '/admin/rbac/users?roleId=ROLE_OPERATIONS_OFFICER&accountType=STAFF&status=ACTIVE', { token: adminToken }),
      apiCall('GET', '/admin/rbac/users?page=1&pageSize=2', { token: adminToken }),
      apiCall('GET', '/admin/rbac/users?accountType=SUPERUSER', { token: adminToken }),
      apiCall('GET', '/admin/rbac/users?page=0&pageSize=5', { token: adminToken }),
    ]);

    const foundUser = byId.data?.users?.[0];
    if (
      byId.status !== 200 ||
      byId.data?.users?.length !== 1 ||
      foundUser?.id !== targetId ||
      !foundUser?.createdByEmail ||
      !foundUser?.createdAt ||
      byRole.status !== 200 ||
      !byRole.data?.users?.some((u: any) => u.id === targetId) ||
      paged.status !== 200 ||
      paged.data?.users?.length > 2 ||
      !paged.data?.pagination?.total ||
      !paged.data?.summaryCounts?.byAccountType ||
      badAcctFilter.status !== 400 ||
      badPage.status !== 400
    ) {
      throw new Error(
        `Directory filter/pagination check failed: byId=${byId.status}/${byId.data?.users?.length}, byRole=${byRole.status}, paged=${paged.status}/${paged.data?.users?.length}, badAcct=${badAcctFilter.status}, badPage=${badPage.status}`
      );
    }
  });

  // RBAC-36: Admin-Initiated Password Reset Security, Non-Exposure & Audit History
  await test('RBAC-36', 'ADMIN_INITIATE_PASSWORD_RESET', 'Admin-Initiated Password Reset, Hierarchy Protection, Token Non-Exposure & Audit Log', async () => {
    const memberTarget = await provisionUser({ tag: 'rb36_mem', roleIds: ['ROLE_MEMBER'] });
    const adminTarget = await provisionUser({ tag: 'rb36_adm', roleIds: ['ROLE_ADMIN'] });
    await testDb.execute(`UPDATE users SET account_type = 'ADMINISTRATOR' WHERE id = ?`, [adminTarget.userId]);
    const demoTarget = await provisionUser({ tag: 'rb36_demo', roleIds: ['ROLE_MEMBER'], isDemo: true });

    // Create a staff manager with ONLY users.update (no admin delegation)
    const staffRoleId = `ROLE_UPD_ONLY_${ts}`;
    await apiCall('POST', '/admin/rbac/roles', {
      token: adminToken,
      body: {
        roleCode: `UPD_ONLY_${ts}`,
        roleName: 'Profile Update Staff',
        permissionIds: ['perm_users_view', 'perm_users_update'],
        reason: 'RBAC-36 test role',
      },
    });
    // Resolve created role id
    const roleRow = await testDb.queryOne<any>('SELECT id FROM roles WHERE role_code = ?', [`UPD_ONLY_${ts}`]);
    const staffManager = await provisionUser({ tag: 'rb36_mgr', roleIds: [String(roleRow?.id || staffRoleId)] });

    // 1. Authorized Super Admin initiates password reset for member -> 200, never exposes token or hash
    const okReset = await apiCall('POST', `/admin/rbac/users/${memberTarget.userId}/initiate-password-reset`, {
      token: adminToken,
      body: { reason: 'Member locked out and verified by support' },
    });
    const okPayloadJson = JSON.stringify(okReset.data || {});
    const tokenRow = await testDb.queryOne<any>(
      "SELECT id, token_hash, purpose FROM password_reset_tokens WHERE user_id = ? AND purpose = 'PASSWORD_RESET' AND used_at IS NULL",
      [memberTarget.userId]
    );
    const histRes = await apiCall('GET', `/admin/rbac/users/${memberTarget.userId}/history`, { token: adminToken });

    if (
      okReset.status !== 200 ||
      okReset.data?.success !== true ||
      !okReset.data?.expiresAt ||
      !tokenRow?.token_hash ||
      okPayloadJson.includes(tokenRow.token_hash) ||
      'token' in (okReset.data || {}) ||
      'rawToken' in (okReset.data || {}) ||
      !histRes.data?.history?.some((h: any) => h.action === 'ADMIN_PASSWORD_RESET_INITIATED')
    ) {
      throw new Error(`Admin password reset success/non-exposure invariant failed: status=${okReset.status}, data=${okPayloadJson}`);
    }

    // 2. Self-reset (403), demo target (403), staff reset on Admin/SuperAdmin (403), suspended target (400)
    await testDb.execute(`UPDATE users SET status = 'SUSPENDED' WHERE id = ?`, [memberTarget.userId]);
    const [selfAttempt, demoAttempt, mgrOnAdmin, mgrOnSuperAdmin, suspendedAttempt] = await Promise.all([
      apiCall('POST', `/admin/rbac/users/${adminUserId}/initiate-password-reset`, {
        token: adminToken,
        body: { reason: 'Self reset attempt' },
      }),
      apiCall('POST', `/admin/rbac/users/${demoTarget.userId}/initiate-password-reset`, {
        token: adminToken,
        body: { reason: 'Demo reset attempt' },
      }),
      apiCall('POST', `/admin/rbac/users/${adminTarget.userId}/initiate-password-reset`, {
        token: staffManager.token,
        body: { reason: 'Escalation reset attempt on admin' },
      }),
      apiCall('POST', `/admin/rbac/users/${adminUserId}/initiate-password-reset`, {
        token: staffManager.token,
        body: { reason: 'Escalation reset attempt on super admin' },
      }),
      apiCall('POST', `/admin/rbac/users/${memberTarget.userId}/initiate-password-reset`, {
        token: adminToken,
        body: { reason: 'Reset on suspended user' },
      }),
    ]);

    if (
      selfAttempt.status !== 403 ||
      demoAttempt.status !== 403 ||
      mgrOnAdmin.status !== 403 ||
      mgrOnSuperAdmin.status !== 403 ||
      suspendedAttempt.status !== 400
    ) {
      throw new Error(
        `Admin password reset security guard failed: self=${selfAttempt.status}, demo=${demoAttempt.status}, onAdmin=${mgrOnAdmin.status}, onSuper=${mgrOnSuperAdmin.status}, suspended=${suspendedAttempt.status}`
      );
    }
  });

  // RBAC-37: Mass-Assignment Rejection, Protected Field Blocking & Hierarchy Escalation Guards
  await test('RBAC-37', 'MASS_ASSIGNMENT_AND_HIERARCHY_GUARDS', 'Mass-Assignment Blocking, Protected Field Audits & Non-Super-Admin Hierarchy Protection', async () => {
    const targetMem = await provisionUser({ tag: 'rb37_mem', roleIds: ['ROLE_MEMBER'] });
    const targetAdm = await provisionUser({ tag: 'rb37_adm', roleIds: ['ROLE_ADMIN'] });
    await testDb.execute(`UPDATE users SET account_type = 'ADMINISTRATOR' WHERE id = ?`, [targetAdm.userId]);

    // Staff manager with users.update + users.suspend ONLY (cannot manage administrators)
    await apiCall('POST', '/admin/rbac/roles', {
      token: adminToken,
      body: {
        roleCode: `STAFF_GOV_${ts}`,
        roleName: 'Staff Governance Role',
        permissionIds: ['perm_users_view', 'perm_users_update', 'perm_users_suspend'],
        reason: 'RBAC-37 test role',
      },
    });
    const govRole = await testDb.queryOne<any>('SELECT id FROM roles WHERE role_code = ?', [`STAFF_GOV_${ts}`]);
    const staffGov = await provisionUser({ tag: 'rb37_gov', roleIds: [String(govRole?.id)] });

    const [massEmail, massAccountType, massRoles, unknownField, govSuspendAdmin, govPatchAdmin, badCreateType] = await Promise.all([
      apiCall('PATCH', `/admin/rbac/users/${targetMem.userId}`, {
        token: adminToken,
        body: { firstName: 'Hack', email: 'hijack@aurum.cd', isSuperAdmin: true, reason: 'Mass assignment test' },
      }),
      apiCall('PATCH', `/admin/rbac/users/${targetMem.userId}`, {
        token: adminToken,
        body: { accountType: 'ADMINISTRATOR', status: 'ACTIVE', reason: 'Mass assignment accountType' },
      }),
      apiCall('PATCH', `/admin/rbac/users/${targetMem.userId}`, {
        token: adminToken,
        body: { roles: ['ROLE_SUPER_ADMIN'], passwordHash: 'x', reason: 'Mass assignment roles' },
      }),
      apiCall('PATCH', `/admin/rbac/users/${targetMem.userId}`, {
        token: adminToken,
        body: { arbitraryColumn: 'bad', reason: 'Unknown field test' },
      }),
      apiCall('PATCH', `/admin/rbac/users/${targetAdm.userId}/status`, {
        token: staffGov.token,
        body: { status: 'SUSPENDED', reason: 'Non-admin suspending ROLE_ADMIN' },
      }),
      apiCall('PATCH', `/admin/rbac/users/${targetAdm.userId}`, {
        token: staffGov.token,
        body: { city: 'Goma', reason: 'Non-admin editing ROLE_ADMIN' },
      }),
      apiCall('POST', '/admin/rbac/users', {
        token: adminToken,
        body: {
          email: `rb37_bad_${ts}@aurum.cd`,
          phoneNumber: '+243810000037',
          creationMode: 'INVITE',
          firstName: 'Bad',
          lastName: 'Type',
          accountType: 'ROOT_OWNER',
          roleIds: ['ROLE_MEMBER'],
        },
      }),
    ]);

    const blockedLog = await testDb.queryOne<any>(
      "SELECT id FROM admin_audit_logs WHERE action = 'USER_MASS_ASSIGNMENT_BLOCKED' AND target_user_id = ?",
      [targetMem.userId]
    );

    if (
      massEmail.status !== 403 ||
      massAccountType.status !== 403 ||
      massRoles.status !== 403 ||
      unknownField.status !== 400 ||
      govSuspendAdmin.status !== 403 ||
      govPatchAdmin.status !== 403 ||
      badCreateType.status !== 400 ||
      !blockedLog
    ) {
      throw new Error(
        `Mass-assignment/hierarchy guard failed: massEmail=${massEmail.status}, massType=${massAccountType.status}, massRoles=${massRoles.status}, unk=${unknownField.status}, suspAdm=${govSuspendAdmin.status}, patchAdm=${govPatchAdmin.status}, badCreate=${badCreateType.status}, log=${Boolean(blockedLog)}`
      );
    }
  });
}

