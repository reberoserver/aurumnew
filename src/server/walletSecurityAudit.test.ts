import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import os from 'node:os';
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
import { applyWalletTransactionInTrx } from './walletService.ts';
import { apiRouter } from './routes.ts';

const SAMPLE_PNG_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('AURUM Phase 4 Wallet Security Audit — Concurrency, Validation & Auditability', async (t) => {
  const dataDir = path.resolve(process.cwd(), 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const testDbPath = path.join(dataDir, `audit_phase4_${Date.now()}.db`);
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
  const createdEvidenceFiles: string[] = [];

  t.after(async () => {
    setDatabaseClient(prevDb);
    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await testDb.close();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(`${testDbPath}${suffix}`)) fs.unlinkSync(`${testDbPath}${suffix}`);
    }
    for (const f of createdEvidenceFiles) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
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
      'X-Forwarded-For': `10.240.0.${ipSeq}`,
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

  // Seed roles & permissions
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
         VALUES (?, ?, ?, 'AUDIT_TEST')`,
        [`rp_${roleId}_${permId}`, roleId, permId]
      );
    }
  }
  invalidateUserPermissionsCache();

  const pwdHash = await hashPassword('AurumAuditPass#2026!');
  const expSql = toSqlDateTime(new Date(Date.now() + 30 * 86400_000));

  async function seedActor(tag: string, roleId: string) {
    const id = generateId(`usr_${tag}`);
    const token = generateId(`tok_${tag}`);
    const email = `${tag}_${Date.now()}@aurum.test`;
    const phone = `+24381${String(Math.floor(1000000 + Math.random() * 8999999))}`;
    await testDb.execute(
      `INSERT INTO users (id, email, phone_number, password_hash, status) VALUES (?, ?, ?, ?, 'ACTIVE')`,
      [id, email, phone, pwdHash]
    );
    await testDb.execute(
      `INSERT INTO user_profiles (user_id, first_name, last_name, country_code, city, momo_number)
       VALUES (?, 'Audit', ?, 'CD', 'Kinshasa', ?)`,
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

  const admin1 = await seedActor('adm1', 'ROLE_SUPER_ADMIN');
  const superAdmin2 = await seedActor('sadm2', 'ROLE_SUPER_ADMIN');
  const admin2 = await seedActor('adm2', 'ROLE_FINANCE_ADMIN');
  const memberA = await seedActor('mema', 'ROLE_MEMBER');
  const memberB = await seedActor('memb', 'ROLE_MEMBER');
  const pureClient = await seedActor('cli1', 'ROLE_CLIENT');
  const taskReviewer = await seedActor('trev', 'ROLE_REVIEWER');

  await t.test('AUDIT-01: Concurrent distinct withdrawals cannot overdraft or produce negative balance', async () => {
    // Queue $20.00 (2000 cents) into memberA -> Finance Admin cannot approve -> 2nd active Super Admin approves
    const seedRes = await apiCall('POST', `/admin/wallets/${memberA.id}/topup`, {
      token: admin1.token,
      body: {
        amount: 2000,
        classification: 'PAYMENT_CORRECTION',
        reason: 'Seed $20.00 for concurrent withdrawal overdraft race',
        idempotencyKey: `AUD-SEED-WDR-${Date.now()}`,
      },
    });
    assert.equal(seedRes.status, 202);
    assert.equal(seedRes.data?.superAdminApprovalRequired, true);
    const seedReqId = seedRes.data?.adjustmentRequest?.id;
    assert.ok(seedReqId);

    const finBlock = await apiCall('POST', `/admin/wallets/adjustments/${seedReqId}/decision`, {
      token: admin2.token,
      body: { decision: 'APPROVE', notes: 'Finance Admin cannot approve MANUAL_CREDIT' },
    });
    assert.equal(finBlock.status, 403);
    assert.equal(finBlock.data?.code, 'SUPER_ADMIN_REQUIRED');

    const seedApprove = await apiCall('POST', `/admin/wallets/adjustments/${seedReqId}/decision`, {
      token: superAdmin2.token,
      body: { decision: 'APPROVE', notes: 'Super Admin approved $20.00 seed credit' },
    });
    assert.equal(seedApprove.status, 200);

    // Fire two parallel $15.00 withdrawals (distinct keys) + one $25.00 withdrawal
    const ts = Date.now();
    const [w1, w2, w3] = await Promise.all([
      apiCall('POST', '/wallet/withdrawals/request', {
        token: memberA.token,
        body: { amount: 1500, destinationPhone: memberA.phone, idempotencyKey: `AUD-RACE-W1-${ts}` },
      }),
      apiCall('POST', '/wallet/withdrawals/request', {
        token: memberA.token,
        body: { amount: 1500, destinationPhone: memberA.phone, idempotencyKey: `AUD-RACE-W2-${ts}` },
      }),
      apiCall('POST', '/wallet/withdrawals/request', {
        token: memberA.token,
        body: { amount: 2500, destinationPhone: memberA.phone, idempotencyKey: `AUD-RACE-W3-${ts}` },
      }),
    ]);

    const fifteenStatuses = [w1.status, w2.status].sort((a, b) => a - b);
    assert.deepEqual(fifteenStatuses, [201, 400]);
    assert.equal(w3.status, 400);

    const wallet = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [memberA.id]);
    assert.equal(Number(wallet.available_balance), 500);
    assert.equal(Number(wallet.reserved_payout_balance), 1500);
    assert.ok(Number(wallet.available_balance) >= 0);

    const inv = await verifyWalletLedgerInvariants(memberA.id);
    assert.equal(inv.isBalanced, true, `Invariant drift: ${inv.discrepancies.join('; ')}`);
  });

  await t.test('AUDIT-02: Concurrent identical deposits, duplicate externalReference deposits, and concurrent distinct deposit approvals', async () => {
    const ts = Date.now();
    const sharedKey = `AUD-DEP-IDENT-${ts}`;
    const sharedRef = `TMB-AUD-IDENT-${ts}`;

    // 1. Concurrent identical deposit submissions -> 1x 201, 2x 200 replay, 1 DB row
    const identResps = await Promise.all([
      apiCall('POST', '/wallet/deposits/request', {
        token: memberB.token,
        body: { amount: 1200, paymentMethod: 'CASH_OFFICE_USD', externalReference: sharedRef, idempotencyKey: sharedKey },
      }),
      apiCall('POST', '/wallet/deposits/request', {
        token: memberB.token,
        body: { amount: 1200, paymentMethod: 'CASH_OFFICE_USD', externalReference: sharedRef, idempotencyKey: sharedKey },
      }),
      apiCall('POST', '/wallet/deposits/request', {
        token: memberB.token,
        body: { amount: 1200, paymentMethod: 'CASH_OFFICE_USD', externalReference: sharedRef, idempotencyKey: sharedKey },
      }),
    ]);
    assert.equal(identResps.filter((r) => r.status === 201).length, 1);
    assert.equal(identResps.filter((r) => r.status === 200 && r.data?.idempotentReplay === true).length, 2);
    const depRows = await testDb.queryAll<any>('SELECT id FROM wallet_deposit_requests WHERE idempotency_key = ?', [sharedKey]);
    assert.equal(depRows.length, 1);

    // 2. Concurrent distinct idempotency keys sharing same externalReference -> 1x 201, 1x 409 DUPLICATE_PAYMENT_REFERENCE
    const dupExtRef = `TMB-AUD-DUPREF-${ts}`;
    const [rExt1, rExt2] = await Promise.all([
      apiCall('POST', '/wallet/deposits/request', {
        token: memberB.token,
        body: { amount: 1500, paymentMethod: 'CASH_OFFICE_USD', externalReference: dupExtRef, idempotencyKey: `AUD-DEP-K1-${ts}` },
      }),
      apiCall('POST', '/wallet/deposits/request', {
        token: memberB.token,
        body: { amount: 1500, paymentMethod: 'CASH_OFFICE_USD', externalReference: dupExtRef, idempotencyKey: `AUD-DEP-K2-${ts}` },
      }),
    ]);
    const extStatuses = [rExt1.status, rExt2.status].sort((a, b) => a - b);
    assert.deepEqual(extStatuses, [201, 409]);
    const winnerExt = rExt1.status === 201 ? rExt1 : rExt2;

    // 3. Concurrent approvals of TWO distinct pending deposits for memberB -> exact sum (1200 + 1500 = 2700)
    const [apvA, apvB] = await Promise.all([
      apiCall('POST', `/admin/wallets/deposits/${depRows[0].id}/decision`, {
        token: admin1.token,
        body: { decision: 'APPROVE', reason: 'Concurrent distinct deposit A verified' },
      }),
      apiCall('POST', `/admin/wallets/deposits/${winnerExt.data.deposit.id}/decision`, {
        token: admin2.token,
        body: { decision: 'APPROVE', reason: 'Concurrent distinct deposit B verified' },
      }),
    ]);
    assert.equal(apvA.status, 200);
    assert.equal(apvB.status, 200);

    const wB = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [memberB.id]);
    assert.equal(Number(wB.available_balance), 2700);
    const invB = await verifyWalletLedgerInvariants(memberB.id);
    assert.equal(invB.isBalanced, true);
  });

  await t.test('AUDIT-03: Insufficient balance rejected across withdrawal, manual debit, and compensating reversal', async () => {
    // memberA currently has available_balance = 500 ($5.00), memberB has 2700 ($27.00)
    const wdrTooHigh = await apiCall('POST', '/wallet/withdrawals/request', {
      token: memberA.token,
      body: { amount: 1000, destinationPhone: memberA.phone, idempotencyKey: `AUD-INSUF-WDR-${Date.now()}` },
    });
    assert.equal(wdrTooHigh.status, 400);

    const debTooHigh = await apiCall('POST', `/admin/wallets/${memberA.id}/debit`, {
      token: admin1.token,
      body: {
        amount: 600,
        adjustmentType: 'MANUAL_DEBIT',
        reason: 'Attempt debit exceeding $5.00 available balance',
      },
    });
    assert.equal(debTooHigh.status, 400);

    // Attempt compensating reversal of memberA's original $20.00 credit when only $5.00 remains available
    const creditTx = await testDb.queryOne<any>(
      "SELECT id FROM wallet_transactions WHERE user_id = ? AND transaction_type = 'PAYMENT_CORRECTION_CREDIT' LIMIT 1",
      [memberA.id]
    );
    assert.ok(creditTx?.id);
    const revTooHigh = await apiCall('POST', `/admin/wallets/${memberA.id}/reverse`, {
      token: admin1.token,
      body: { transactionId: creditTx.id, reason: 'Attempt reversal larger than remaining balance' },
    });
    assert.equal(revTooHigh.status, 400);

    const wA = await testDb.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [memberA.id]);
    assert.equal(Number(wA.available_balance), 500);
    assert.equal((await verifyWalletLedgerInvariants(memberA.id)).isBalanced, true);
  });

  await t.test('AUDIT-04: Server-side validation rejects invalid amounts, currency, classification, owner override, and synthetic refs', async () => {
    const badDecimal = await apiCall('POST', '/wallet/withdrawals/request', {
      token: memberB.token,
      body: { amount: '12.50', destinationPhone: memberB.phone },
    });
    const badZero = await apiCall('POST', '/wallet/withdrawals/request', {
      token: memberB.token,
      body: { amount: 0, destinationPhone: memberB.phone },
    });
    const badNeg = await apiCall('POST', `/admin/wallets/${memberB.id}/topup`, {
      token: admin1.token,
      body: { amount: -500, classification: 'REFUND', reason: 'Negative topup test' },
    });
    const badCur = await apiCall('POST', `/admin/wallets/${memberB.id}/topup`, {
      token: admin1.token,
      body: { amount: 500, currency: 'RWF', classification: 'REFUND', reason: 'Legacy currency test' },
    });
    const badClass = await apiCall('POST', `/admin/wallets/${memberB.id}/topup`, {
      token: admin1.token,
      body: { amount: 500, classification: 'TASK_APPROVAL', reason: 'Fabricate task earnings' },
    });
    const badOwner = await apiCall('POST', '/wallet/withdrawals/request', {
      token: memberB.token,
      body: { amount: 1000, userId: memberA.id, destinationPhone: memberA.phone },
    });
    const badRef = await apiCall('POST', '/wallet/deposits/request', {
      token: memberB.token,
      body: { amount: 1000, paymentMethod: 'CASH_OFFICE_USD', externalReference: 'TEST-123456' },
    });

    assert.equal(badDecimal.status, 400);
    assert.equal(badZero.status, 400);
    assert.equal(badNeg.status, 400);
    assert.equal(badCur.status, 400);
    assert.equal(badClass.status, 400);
    assert.equal(badOwner.status, 403);
    assert.equal(badRef.status, 400);

    // Direct ledger helper rejects negative amount and non-matching currency
    await assert.rejects(
      () =>
        testDb.transaction((trx) =>
          applyWalletTransactionInTrx(trx, {
            userId: memberB.id,
            transactionType: 'REFUND_CREDIT',
            transactionCategory: 'REFUND',
            direction: 'CREDIT',
            amount: -100,
            currency: 'USD',
            referenceType: 'TEST',
            referenceId: 'neg',
            fundingSourceType: 'AURUM_REFUND_POOL',
            description: 'Negative helper test',
            idempotencyKey: `AUD-NEG-${Date.now()}`,
          })
        ),
      (err: any) => err?.statusCode === 400
    );
  });

  await t.test('AUDIT-05: Audit logs capture sensitive wallet actions, payout reversals, and blocked reversal attempts', async () => {
    const ts = Date.now();
    // Create and settle a $10.00 withdrawal for memberB, then run dual-admin reversal and inspect audit_logs
    const wReq = await apiCall('POST', '/wallet/withdrawals/request', {
      token: memberB.token,
      body: { amount: 1000, destinationPhone: memberB.phone, idempotencyKey: `AUD-REV-WDR-${ts}` },
    });
    assert.equal(wReq.status, 201);
    const wId = wReq.data.withdrawal.id as string;

    assert.equal(
      (await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
        token: admin1.token,
        body: { action: 'APPROVE', notes: 'Audit approve payout' },
      })).status,
      200
    );
    assert.equal(
      (await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
        token: admin1.token,
        body: {
          action: 'START_PROCESSING',
          payoutChannel: 'USD_BANK_TRANSFER_MANUAL',
          externalReference: `AUD-OUT-${ts}`,
          evidenceReference: `AUD-SLIP-${ts}`,
          notes: 'Audit process payout',
        },
      })).status,
      200
    );
    assert.equal(
      (await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
        token: admin2.token,
        body: { action: 'CONFIRM_SETTLEMENT', notes: 'Audit confirm settlement' },
      })).status,
      200
    );

    // Blocked claim using PROVIDER_CONFIRMED_EVIDENCE -> must log ADMIN_WITHDRAWAL_DECISION_BLOCKED
    const blockedProv = await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
      token: admin1.token,
      body: {
        action: 'SUBMIT_PAYOUT_REVERSAL',
        reversalReference: `AUD-RET-${ts}`,
        evidenceReference: `AUD-EVID-${ts}`,
        evidenceVerificationSource: 'PROVIDER_CONFIRMED_EVIDENCE',
        reversalEvidenceBase64: SAMPLE_PNG_DATA_URI,
        reversalEvidenceFileName: 'prov.png',
        reversalEvidenceMimeType: 'image/png',
        notes: 'Attempt unintegrated provider classification',
      },
    });
    assert.equal(blockedProv.status, 400);

    // Valid Step 1 & Step 2
    const subOk = await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
      token: admin1.token,
      body: {
        action: 'SUBMIT_PAYOUT_REVERSAL',
        reversalReference: `AUD-RET-${ts}`,
        evidenceReference: `AUD-EVID-${ts}`,
        evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
        reversalEvidenceBase64: SAMPLE_PNG_DATA_URI,
        reversalEvidenceFileName: 'manual.png',
        reversalEvidenceMimeType: 'image/png',
        notes: 'Valid manual bank return proof',
      },
    });
    assert.equal(subOk.status, 202);
    const wRow = await testDb.queryOne<any>('SELECT reversal_evidence_file_path FROM wallet_withdrawal_requests WHERE id = ?', [wId]);
    if (wRow?.reversal_evidence_file_path) {
      createdEvidenceFiles.push(path.resolve(process.cwd(), 'uploads', 'reversal-evidence', path.basename(wRow.reversal_evidence_file_path)));
    }

    const verOk = await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
      token: admin2.token,
      body: { action: 'VERIFY_PAYOUT_REVERSAL', notes: 'Second admin verified manual return proof' },
    });
    assert.equal(verOk.status, 200);

    const auditRows = await testDb.queryAll<any>(
      'SELECT action, actor_id, details_json FROM audit_logs WHERE resource_id = ? ORDER BY created_at ASC',
      [wId]
    );
    const actions = auditRows.map((r) => r.action);
    assert.ok(actions.includes('WALLET_WITHDRAWAL_REQUESTED'));
    assert.ok(actions.includes('ADMIN_WITHDRAWAL_APPROVE'));
    assert.ok(actions.includes('ADMIN_WITHDRAWAL_START_PROCESSING'));
    assert.ok(actions.includes('ADMIN_WITHDRAWAL_CONFIRM_SETTLEMENT'));
    assert.ok(actions.includes('ADMIN_WITHDRAWAL_DECISION_BLOCKED'));
    assert.ok(actions.includes('ADMIN_WITHDRAWAL_SUBMIT_PAYOUT_REVERSAL'));
    assert.ok(actions.includes('ADMIN_WITHDRAWAL_VERIFY_PAYOUT_REVERSAL'));

    const verAudit = auditRows.find((r) => r.action === 'ADMIN_WITHDRAWAL_VERIFY_PAYOUT_REVERSAL');
    const verDetails = JSON.parse(verAudit.details_json);
    assert.equal(verDetails.verificationMode, 'ADMIN_MANUAL_REVIEW');
    assert.equal(verDetails.providerApiConfirmed, false);
    assert.equal((await verifyWalletLedgerInvariants(memberB.id)).isBalanced, true);
  });

  await t.test('AUDIT-06: RBAC, IDOR, withdrawal idempotency, dual-control self-approval, and tampered evidence rejection', async () => {
    const ts = Date.now();

    // 1. Unauthenticated requests rejected with 401 across member & admin wallet endpoints
    assert.equal((await apiCall('GET', '/wallet/summary')).status, 401);
    assert.equal((await apiCall('POST', '/wallet/withdrawals/request', { body: { amount: 1000, destinationPhone: '+243810000111' } })).status, 401);
    assert.equal((await apiCall('GET', '/admin/wallets/overview')).status, 401);
    assert.equal((await apiCall('GET', '/admin/wallets/treasury-reconciliation')).status, 401);
    assert.equal((await apiCall('POST', `/admin/wallets/${memberB.id}/topup`, { body: { amount: 500, classification: 'REFUND', reason: 'Unauth topup' } })).status, 401);

    // 2. Pure client & Member & Task Reviewer RBAC denial (403)
    assert.equal((await apiCall('GET', '/wallet/summary', { token: pureClient.token })).status, 403);
    assert.equal((await apiCall('GET', '/admin/wallets/overview', { token: memberA.token })).status, 403);
    assert.equal((await apiCall('GET', '/admin/wallets/overview', { token: taskReviewer.token })).status, 403);
    assert.equal((await apiCall('GET', '/admin/wallets/ledger/export', { token: taskReviewer.token })).status, 403);
    assert.equal(
      (await apiCall('POST', `/admin/wallets/${memberB.id}/freeze`, {
        token: taskReviewer.token,
        body: { reason: 'Unauthorized freeze test' },
      })).status,
      403
    );
    assert.equal(
      (await apiCall('POST', `/admin/wallets/${memberB.id}/topup`, {
        token: taskReviewer.token,
        body: { amount: 500, classification: 'REFUND', reason: 'Task reviewer unauthorized topup' },
      })).status,
      403
    );

    // Custom admin with wallets.view + payouts.approve only cannot run reconcile / submit reversal
    const viewOnlyAdmin = await seedActor(`vwadm_${ts}`, 'ROLE_REVIEWER');
    await testDb.execute(
      `INSERT OR IGNORE INTO user_permissions (id, user_id, permission_id, effect, granted_by)
       VALUES (?, ?, 'perm_wallets_view', 'GRANT', ?)`,
      [generateId('up'), viewOnlyAdmin.id, admin1.id]
    );
    await testDb.execute(
      `INSERT OR IGNORE INTO user_permissions (id, user_id, permission_id, effect, granted_by)
       VALUES (?, ?, 'perm_payouts_approve', 'GRANT', ?)`,
      [generateId('up'), viewOnlyAdmin.id, admin1.id]
    );
    invalidateUserPermissionsCache(viewOnlyAdmin.id);

    // 3. Cross-member IDOR attempts
    const memATx = await testDb.queryOne<any>('SELECT id FROM wallet_transactions WHERE user_id = ? LIMIT 1', [memberA.id]);
    const memAWdr = await testDb.queryOne<any>("SELECT id FROM wallet_withdrawal_requests WHERE user_id = ? AND status = 'PENDING' LIMIT 1", [memberA.id]);
    assert.ok(memATx?.id && memAWdr?.id);
    assert.equal((await apiCall('GET', `/wallet/summary?userId=${encodeURIComponent(memberA.id)}`, { token: memberB.token })).status, 403);
    assert.equal((await apiCall('GET', `/wallet/transactions/${encodeURIComponent(memATx.id)}`, { token: memberB.token })).status, 404);
    assert.equal((await apiCall('POST', `/wallet/withdrawals/${encodeURIComponent(memAWdr.id)}/cancel`, { token: memberB.token, body: { reason: 'IDOR cancel test' } })).status, 404);
    assert.equal((await apiCall('GET', `/wallet/statements/download?userId=${encodeURIComponent(memberA.id)}&periodType=MONTHLY&format=CSV`, { token: memberB.token })).status, 403);

    // Seed deposit with evidence for memberA and confirm memberB cannot read it
    const depId = generateId('wdep');
    await testDb.execute(
      `INSERT INTO wallet_deposit_requests (
         id, request_reference, wallet_id, user_id, amount, currency, payment_method, external_reference,
         external_reference_normalized, evidence_required, status, idempotency_key
       ) VALUES (?, ?, (SELECT id FROM wallets WHERE user_id = ?), ?, 1000, 'USD', 'CASH_OFFICE_USD', ?, ?, 0, 'PENDING_REVIEW', ?)`,
      [depId, `DEP-IDOR-${ts}`, memberA.id, memberA.id, `EXT-DEP-IDOR-${ts}`, `EXT-DEP-IDOR-${ts}`, `IDEM-DEP-IDOR-${ts}`]
    );
    assert.equal((await apiCall('GET', `/wallet/deposits/${encodeURIComponent(depId)}/evidence`, { token: memberB.token })).status, 403);

    // 4. Withdrawal idempotency replay, payload conflict, and cross-owner conflict
    // Ensure memberB has >= $20 available via queued MANUAL_CREDIT approved exclusively by active Super Admin
    const topB = await apiCall('POST', `/admin/wallets/${memberB.id}/topup`, {
      token: admin1.token,
      body: { amount: 2000, classification: 'REFUND', reason: 'Seed for withdrawal idempotency & reversal audit', idempotencyKey: `AUD6-TOP-${ts}` },
    });
    assert.equal(topB.status, 202);
    const topBReqId = topB.data?.adjustmentRequest?.id;
    assert.ok(topBReqId);
    const finRejectTopB = await apiCall('POST', `/admin/wallets/adjustments/${topBReqId}/decision`, {
      token: admin2.token,
      body: { decision: 'REJECT', notes: 'Finance Admin cannot reject MANUAL_CREDIT either' },
    });
    assert.equal(finRejectTopB.status, 403);
    assert.equal(finRejectTopB.data?.code, 'SUPER_ADMIN_REQUIRED');
    const superApproveTopB = await apiCall('POST', `/admin/wallets/adjustments/${topBReqId}/decision`, {
      token: superAdmin2.token,
      body: { decision: 'APPROVE', notes: 'Super Admin approves memberB $20 seed credit' },
    });
    assert.equal(superApproveTopB.status, 200);

    const wKey = `AUD6-WDR-IDEM-${ts}`;
    const wFirst = await apiCall('POST', '/wallet/withdrawals/request', {
      token: memberB.token,
      body: { amount: 1000, destinationPhone: memberB.phone, idempotencyKey: wKey },
    });
    assert.equal(wFirst.status, 201);
    const wId = wFirst.data.withdrawal.id as string;

    const wReplay = await apiCall('POST', '/wallet/withdrawals/request', {
      token: memberB.token,
      body: { amount: 1000, destinationPhone: memberB.phone, idempotencyKey: wKey },
    });
    assert.equal(wReplay.status, 200);
    assert.equal(wReplay.data.idempotentReplay, true);
    assert.equal(wReplay.data.withdrawal.id, wId);

    const wDiffPayload = await apiCall('POST', '/wallet/withdrawals/request', {
      token: memberB.token,
      body: { amount: 1100, destinationPhone: memberB.phone, idempotencyKey: wKey },
    });
    assert.equal(wDiffPayload.status, 409);

    const wCrossOwner = await apiCall('POST', '/wallet/withdrawals/request', {
      token: memberA.token,
      body: { amount: 1000, destinationPhone: memberA.phone, idempotencyKey: wKey },
    });
    assert.equal(wCrossOwner.status, 409);

    const wRows = await testDb.queryAll<any>('SELECT id FROM wallet_withdrawal_requests WHERE idempotency_key = ?', [wKey]);
    assert.equal(wRows.length, 1);

    // 5. Settlement & reversal dual-control, permission segregation, and tampered evidence rejection
    assert.equal(
      (await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
        token: admin1.token,
        body: { action: 'APPROVE', notes: 'Approve for dual-control audit' },
      })).status,
      200
    );
    assert.equal(
      (await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
        token: admin1.token,
        body: {
          action: 'START_PROCESSING',
          payoutChannel: 'USD_BANK_TRANSFER_MANUAL',
          externalReference: `AUD6-OUT-${ts}`,
          evidenceReference: `AUD6-SLIP-${ts}`,
          notes: 'Processed by admin1',
        },
      })).status,
      200
    );
    // Same admin1 cannot self-confirm settlement
    assert.equal(
      (await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
        token: admin1.token,
        body: { action: 'CONFIRM_SETTLEMENT', notes: 'Self-settlement must be blocked' },
      })).status,
      403
    );
    // Independent admin2 confirms settlement
    assert.equal(
      (await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
        token: admin2.token,
        body: { action: 'CONFIRM_SETTLEMENT', notes: 'Confirmed independently by admin2' },
      })).status,
      200
    );

    // viewOnlyAdmin has payouts.approve but lacks finance.reconcile -> blocked 403 on SUBMIT_PAYOUT_REVERSAL
    const noReconSub = await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
      token: viewOnlyAdmin.token,
      body: {
        action: 'SUBMIT_PAYOUT_REVERSAL',
        reversalReference: `AUD6-RET-${ts}`,
        evidenceReference: `AUD6-EV-${ts}`,
        evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
        reversalEvidenceBase64: SAMPLE_PNG_DATA_URI,
        reversalEvidenceFileName: 'unauth.png',
        reversalEvidenceMimeType: 'image/png',
        notes: 'Admin without finance.reconcile must fail',
      },
    });
    assert.equal(noReconSub.status, 403);
    assert.equal(noReconSub.data?.code, 'RBAC_PERMISSION_DENIED');

    // admin1 submits reversal
    const subRes = await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
      token: admin1.token,
      body: {
        action: 'SUBMIT_PAYOUT_REVERSAL',
        reversalReference: `AUD6-RET-${ts}`,
        evidenceReference: `AUD6-EV-${ts}`,
        evidenceVerificationSource: 'MANUALLY_VERIFIED_EVIDENCE',
        reversalEvidenceBase64: SAMPLE_PNG_DATA_URI,
        reversalEvidenceFileName: 'aud6.png',
        reversalEvidenceMimeType: 'image/png',
        notes: 'Submitted by admin1 for tamper & dual control checks',
      },
    });
    assert.equal(subRes.status, 202);
    const wMeta = await testDb.queryOne<any>('SELECT reversal_evidence_file_path FROM wallet_withdrawal_requests WHERE id = ?', [wId]);
    const evDiskPath = path.resolve(process.cwd(), 'uploads', 'reversal-evidence', path.basename(wMeta.reversal_evidence_file_path));
    createdEvidenceFiles.push(evDiskPath);

    // Submitter admin1 cannot self-verify or self-reject pending reversal
    const selfVerify = await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
      token: admin1.token,
      body: { action: 'VERIFY_PAYOUT_REVERSAL', notes: 'Self-verify reversal blocked' },
    });
    assert.equal(selfVerify.status, 403);
    assert.equal(selfVerify.data?.code, 'DUAL_CONTROL_VIOLATION');

    const selfReject = await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
      token: admin1.token,
      body: { action: 'REJECT_PAYOUT_REVERSAL', notes: 'Self-reject reversal blocked' },
    });
    assert.equal(selfReject.status, 403);
    assert.equal(selfReject.data?.code, 'DUAL_CONTROL_VIOLATION');

    // Corrupt evidence on disk -> download and verify both reject with 409 EVIDENCE_SHA256_MISMATCH
    fs.writeFileSync(evDiskPath, Buffer.from('corrupted-evidence-bytes'));
    const dlTampered = await apiCall('GET', `/admin/wallets/withdrawals/${wId}/reversal-evidence`, { token: admin2.token });
    assert.equal(dlTampered.status, 409);
    assert.equal(dlTampered.data?.code, 'EVIDENCE_SHA256_MISMATCH');

    const verifyTampered = await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
      token: admin2.token,
      body: { action: 'VERIFY_PAYOUT_REVERSAL', notes: 'Tampered evidence verification blocked' },
    });
    assert.equal(verifyTampered.status, 409);
    assert.equal(verifyTampered.data?.code, 'EVIDENCE_SHA256_MISMATCH');

    // admin2 escalates to REVERSAL_RECONCILIATION_REQUIRED (32 chars), admin1 cannot self-resolve, admin2 resolves back to COMPLETED
    const rejRes = await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
      token: admin2.token,
      body: { action: 'REJECT_PAYOUT_REVERSAL', notes: 'Tampered file escalated to reconciliation' },
    });
    assert.equal(rejRes.status, 200);
    const reconRow = await testDb.queryOne<any>('SELECT status FROM wallet_withdrawal_requests WHERE id = ?', [wId]);
    assert.equal(reconRow?.status, 'REVERSAL_RECONCILIATION_REQUIRED');

    const selfKeep = await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
      token: admin1.token,
      body: { action: 'RESOLVE_REVERSAL_KEEP_COMPLETED', notes: 'Original submitter cannot self-close reconciliation' },
    });
    assert.equal(selfKeep.status, 403);
    assert.equal(selfKeep.data?.code, 'DUAL_CONTROL_VIOLATION');

    const resolveKeep = await apiCall('POST', `/admin/wallets/withdrawals/${wId}/decision`, {
      token: admin2.token,
      body: { action: 'RESOLVE_REVERSAL_KEEP_COMPLETED', notes: 'Confirmed payout remained settled after reconciliation' },
    });
    assert.equal(resolveKeep.status, 200);
    assert.equal((await verifyWalletLedgerInvariants(memberB.id)).isBalanced, true);
  });

  await t.test('AUDIT-07: Node 20.x pure-WASM sql.js fallback supports schema, persistence, rollback, concurrency & cleanup', async () => {
    const tmpSqlJsPath = path.join(os.tmpdir(), `aurum_sqljs_compat_${Date.now()}.db`);
    const savedClient = getDatabaseClient();
    try {
      const wasmHandle = await openSqliteSyncOrWasm(tmpSqlJsPath, { forceSqlJs: true });
      assert.equal(wasmHandle.driver, 'sql.js');
      wasmHandle.exec('PRAGMA foreign_keys = ON;');
      const wasmAdapter = new SqliteAdapter(wasmHandle);
      await initSqliteSchema(wasmAdapter);

      const tsWasm = Date.now();
      const usrWasm = `usr_sqljs_${tsWasm}`;
      const walWasm = `wal_sqljs_${tsWasm}`;
      await wasmAdapter.transaction(async (trx) => {
        await trx.execute(
          `INSERT INTO roles (id, name, description) VALUES ('ROLE_SQLJS_TEST', 'SQLJS Test', 'Node 20 compat')`
        );
        await trx.execute(
          `INSERT OR IGNORE INTO roles (id, name, description) VALUES ('ROLE_MEMBER', 'Member', 'Member')`
        );
        await trx.execute(
          `INSERT INTO users (id, email, phone_number, password_hash, status) VALUES (?, ?, ?, ?, 'ACTIVE')`,
          [usrWasm, `sqljs_${tsWasm}@aurum.test`, `+24383${String(tsWasm).slice(-7)}`, await hashPassword('SqlJs#2026!')]
        );
        await trx.execute(`INSERT INTO wallets (id, user_id, currency, status) VALUES (?, ?, 'USD', 'ACTIVE')`, [walWasm, usrWasm]);
      });

      // Verify rollback isolates failed mutations cleanly
      await assert.rejects(
        () =>
          wasmAdapter.transaction(async (trx) => {
            await trx.execute(
              `INSERT INTO roles (id, name, description) VALUES ('ROLE_SQLJS_RB', 'Rollback Test', 'Should roll back')`
            );
            await trx.execute(`UPDATE wallets SET available_balance = available_balance + 9999 WHERE id = ?`, [walWasm]);
            throw new Error('INTENTIONAL_SQLJS_ROLLBACK');
          }),
        /INTENTIONAL_SQLJS_ROLLBACK/
      );

      setDatabaseClient(wasmAdapter);
      try {
        // Seed $20.00 (2000 cents), then run 5 concurrent $5.00 debits -> strictly 4 succeed, 1 rejects, balance = 0
        await wasmAdapter.transaction((trx) =>
          applyWalletTransactionInTrx(trx, {
            userId: usrWasm,
            transactionType: 'MANUAL_DEPOSIT_CREDIT',
            transactionCategory: 'EXTERNAL_FUNDING',
            direction: 'CREDIT',
            amount: 2000,
            currency: 'USD',
            referenceType: 'SQLJS_SEED',
            referenceId: `seed_${tsWasm}`,
            fundingSourceType: 'BANK_TRANSFER_USD',
            actorId: usrWasm,
            description: 'sql.js concurrent test seed',
            idempotencyKey: `SQLJS-SEED-${tsWasm}`,
          })
        );

        const conc = await Promise.allSettled(
          Array.from({ length: 5 }, (_, idx) =>
            wasmAdapter.transaction((trx) =>
              applyWalletTransactionInTrx(trx, {
                userId: usrWasm,
                transactionType: 'MANUAL_DEBIT',
                transactionCategory: 'ADMIN_ADJUSTMENT',
                direction: 'DEBIT',
                amount: 500,
                currency: 'USD',
                referenceType: 'SQLJS_CONC',
                referenceId: `conc_${idx}_${tsWasm}`,
                fundingSourceType: 'ADMIN_CONTROL',
                actorId: usrWasm,
                description: `sql.js concurrent debit ${idx}`,
                idempotencyKey: `SQLJS-CONC-${idx}-${tsWasm}`,
              })
            )
          )
        );
        assert.equal(conc.filter((r) => r.status === 'fulfilled').length, 4);
        assert.equal(conc.filter((r) => r.status === 'rejected').length, 1);

        const recon = await verifyWalletLedgerInvariants(usrWasm);
        assert.equal(recon.isBalanced, true);
        assert.equal(recon.availableBalance, 0);
      } finally {
        setDatabaseClient(savedClient);
      }

      await wasmAdapter.close();

      // Reopen persisted file with sql.js and verify committed row + balance survived & rolled-back row did not
      const reopened = await openSqliteSyncOrWasm(tmpSqlJsPath, { forceSqlJs: true });
      const reopenedAdapter = new SqliteAdapter(reopened);
      const committed = await reopenedAdapter.queryOne<any>(`SELECT id FROM roles WHERE id = 'ROLE_SQLJS_TEST'`);
      const rolledBack = await reopenedAdapter.queryOne<any>(`SELECT id FROM roles WHERE id = 'ROLE_SQLJS_RB'`);
      const persistedWallet = await reopenedAdapter.queryOne<any>(`SELECT available_balance FROM wallets WHERE id = ?`, [walWasm]);
      const txCountRow = await reopenedAdapter.queryOne<any>(`SELECT COUNT(*) AS cnt FROM wallet_transactions WHERE user_id = ?`, [usrWasm]);
      assert.equal(committed?.id, 'ROLE_SQLJS_TEST');
      assert.equal(rolledBack, null);
      assert.equal(Number(persistedWallet?.available_balance), 0);
      assert.equal(Number(txCountRow?.cnt), 5);
      await reopenedAdapter.close();
    } finally {
      setDatabaseClient(savedClient);
      for (const p of [tmpSqlJsPath, `${tmpSqlJsPath}-wal`, `${tmpSqlJsPath}-shm`]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
      assert.equal(fs.existsSync(tmpSqlJsPath), false);
    }
  });
});


