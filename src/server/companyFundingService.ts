/**
 * AURUM — Company Funding Allocation, Verification, Authorization & Ledger Service
 *
 * Implements:
 * - Controlled Company Funding Lifecycle:
 *   DRAFT -> PENDING_VERIFICATION -> PENDING_APPROVAL -> ACTIVE
 *   plus REJECTED, SUSPENDED, DEPLETED, CLOSED
 * - Strict Separation of Duties:
 *   1. Submitter/Creator registers allocation & submits supporting funding evidence
 *   2. Independent Verifier (!== creator && !== submitter) verifies evidence
 *   3. Independent Approver (!== creator && !== submitter && !== verifier) approves activation
 * - Atomic Integer USD Cents Balance Accounting & Row Locking (`SELECT ... FOR UPDATE`)
 * - Immutable Ledger (`company_fund_transactions`) + Event Audit (`company_fund_events`)
 * - Ledger Conservation Invariant:
 *   allocated_amount = remaining_amount + reserved_amount + spent_amount + adjusted_amount
 *   (where released_amount tracks cumulative unspent task budgets returned into remaining_amount)
 */

import express, { Request, Response, NextFunction } from 'express';
import { MARKET_CONFIG, assertOperationalCurrency, formatCurrency, isOperationalCurrency } from '../config/market.ts';
import { db, IDatabaseExecutor, generateId, logAudit, toSqlDateTime } from './db.ts';
import type { AuthRequest } from './clientService.ts';
import { requireAnyPermission, requirePermission } from './rbacService.ts';
import {
  buildIdempotencyConflictError,
  canonicalizeJson,
  claimOrVerifyIdempotencyKeyInTrx,
  computeCanonicalPayloadHash,
  timingSafeEqualHex,
} from './idempotency.ts';

export type CompanyFundStatus =
  | 'DRAFT'
  | 'PENDING_VERIFICATION'
  | 'PENDING_APPROVAL'
  | 'ACTIVE'
  | 'REJECTED'
  | 'SUSPENDED'
  | 'DEPLETED'
  | 'CLOSED';

export type CompanyFundTxType =
  | 'ALLOCATION_REGISTERED'
  | 'ALLOCATION_ACTIVATED'
  | 'TASK_BUDGET_RESERVED'
  | 'TASK_BUDGET_SPENT'
  | 'TASK_BUDGET_RELEASED'
  | 'CLOSURE_ADJUSTMENT';

const PLACEHOLDER_LITERALS = new Set([
  'N/A',
  'NA',
  'NONE',
  'NULL',
  'TBD',
  'PENDING',
  'UNKNOWN',
  'PLACEHOLDER',
  '000000',
  '123456',
]);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_COMPANY_ALLOCATION_USD_CENTS = 1_000_000_000; // $10,000,000.00 USD in cents

function sanitizeText(val: unknown, maxLen = 500): string {
  if (typeof val !== 'string') return '';
  return val
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

function assertPositiveIntAmount(raw: unknown, label = 'Allocated amount'): number {
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') {
    throw Object.assign(new Error(`${label} is required and must be a whole positive integer.`), {
      statusCode: 400,
    });
  }
  if (typeof raw === 'string' && raw.includes('.')) {
    throw Object.assign(new Error(`${label} must be a whole integer (decimals are not permitted).`), {
      statusCode: 400,
    });
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0 || num > MAX_COMPANY_ALLOCATION_USD_CENTS) {
    throw Object.assign(
      new Error(`${label} must be a whole integer between 1 and ${MAX_COMPANY_ALLOCATION_USD_CENTS.toLocaleString()} USD cents.`),
      { statusCode: 400 }
    );
  }
  return num;
}

function assertValidFundingDate(raw: unknown): string {
  const val = sanitizeText(raw, 20);
  if (!DATE_RE.test(val)) {
    throw Object.assign(new Error('Actual funding date must be in YYYY-MM-DD format.'), { statusCode: 400 });
  }
  const [y, m, d] = val.split('-').map((n) => Number.parseInt(n, 10));
  const dt = new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0));
  if (
    Number.isNaN(dt.getTime()) ||
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    throw Object.assign(new Error(`Invalid calendar date for actual funding date: '${val}'.`), { statusCode: 400 });
  }
  return val;
}

function assertValidEvidenceReference(raw: unknown): string {
  const ref = sanitizeText(raw, 255);
  if (ref.length < 5) {
    throw Object.assign(
      new Error('Supporting funding evidence or document reference (minimum 5 characters) is required.'),
      { statusCode: 400 }
    );
  }
  if (PLACEHOLDER_LITERALS.has(ref.toUpperCase())) {
    throw Object.assign(
      new Error(`Placeholder evidence reference '${ref}' is not accepted. Provide an authentic treasury/bank/board authorization reference.`),
      { statusCode: 400 }
    );
  }
  return ref;
}

function generateFundReference(): string {
  const stamp = new Date().toISOString().slice(2, 10).replace(/-/g, '');
  const suffix = generateId('').replace(/[^a-zA-Z0-9]/g, '').slice(0, 6).toUpperCase();
  return `CF-${stamp}-${suffix}`;
}

function generateLedgerReference(prefix = 'CFT'): string {
  const stamp = new Date().toISOString().slice(2, 10).replace(/-/g, '');
  const suffix = generateId('').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toUpperCase();
  return `${prefix}-${stamp}-${suffix}`;
}

async function insertFundEventInTrx(
  trx: IDatabaseExecutor,
  params: {
    fundId: string;
    eventType: string;
    fromStatus: string | null;
    toStatus: string;
    actorId: string;
    actorRole?: string | null;
    notes?: string | null;
    evidenceReference?: string | null;
    metadata?: Record<string, unknown>;
    createdAt?: string;
  }
): Promise<void> {
  await trx.execute(
    `INSERT INTO company_fund_events (
      id, fund_id, event_type, from_status, to_status, actor_id, actor_role, notes, evidence_reference, metadata_json, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      generateId('cfe'),
      params.fundId,
      params.eventType,
      params.fromStatus,
      params.toStatus,
      params.actorId,
      params.actorRole || null,
      params.notes || null,
      params.evidenceReference || null,
      params.metadata ? JSON.stringify(params.metadata) : null,
      params.createdAt || toSqlDateTime(),
    ]
  );
}

async function insertFundTransactionInTrx(
  trx: IDatabaseExecutor,
  params: {
    fundId: string;
    transactionReference?: string;
    transactionType: CompanyFundTxType;
    amount: number;
    currency?: string;
    availableBefore: number;
    availableAfter: number;
    reservedBefore: number;
    reservedAfter: number;
    spentBefore: number;
    spentAfter: number;
    releasedBefore: number;
    releasedAfter: number;
    taskId?: string | null;
    submissionId?: string | null;
    actorId: string;
    notes?: string | null;
    evidenceReference?: string | null;
    metadata?: Record<string, unknown>;
    idempotencyKey: string;
    idempotencyPayloadHash?: string | null;
    createdAt?: string;
  }
): Promise<any> {
  const txId = generateId('cft');
  const txRef = params.transactionReference || generateLedgerReference('CFT');
  await trx.execute(
    `INSERT INTO company_fund_transactions (
      id, fund_id, transaction_reference, transaction_type, amount, currency,
      available_before, available_after, reserved_before, reserved_after,
      spent_before, spent_after, released_before, released_after,
      task_id, submission_id, actor_id, notes, evidence_reference, metadata_json, idempotency_key, idempotency_payload_hash, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      txId,
      params.fundId,
      txRef,
      params.transactionType,
      params.amount,
      params.currency || MARKET_CONFIG.primaryCurrency,
      params.availableBefore,
      params.availableAfter,
      params.reservedBefore,
      params.reservedAfter,
      params.spentBefore,
      params.spentAfter,
      params.releasedBefore,
      params.releasedAfter,
      params.taskId || null,
      params.submissionId || null,
      params.actorId,
      params.notes || null,
      params.evidenceReference || null,
      params.metadata ? JSON.stringify(params.metadata) : null,
      params.idempotencyKey,
      params.idempotencyPayloadHash || null,
      params.createdAt || toSqlDateTime(),
    ]
  );

  return trx.queryOne<any>('SELECT * FROM company_fund_transactions WHERE id = ?', [txId]);
}

// ============================================================================
// ATOMIC TASK FUNDING LEDGER HOOKS (CALLED INSIDE DB TRANSACTIONS)
// ============================================================================

export async function reserveCompanyTaskBudgetInTrx(
  trx: IDatabaseExecutor,
  params: {
    fundingSourceId?: string | null;
    taskId: string;
    taskTitle: string;
    amount: number;
    actorId: string;
    idempotencyKey: string;
    beforeLedgerInsert?: (fund: any) => Promise<void>;
  }
): Promise<{ idempotentReplay: boolean; fund: any; transaction: any }> {
  const amount = assertPositiveIntAmount(params.amount, 'Task budget');
  const requestedFundId = params.fundingSourceId ? String(params.fundingSourceId).trim() : '';

  const existingKeyRecord = await trx.queryOne<any>(
    'SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
    [params.idempotencyKey]
  );
  if (existingKeyRecord) {
    const expectedFundId = requestedFundId || String(existingKeyRecord.owner_id || '');
    const keyCurrency = String(existingKeyRecord.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
    const expectedPayloadHash = computeCanonicalPayloadHash({
      ownerId: String(expectedFundId),
      operationType: 'COMPANY_FUND:TASK_BUDGET_RESERVED',
      taskId: String(params.taskId),
      amount,
      currency: keyCurrency,
    });
    await claimOrVerifyIdempotencyKeyInTrx(trx, {
      idempotencyKey: params.idempotencyKey,
      ownerId: String(expectedFundId),
      operationType: 'COMPANY_FUND:TASK_BUDGET_RESERVED',
      amount,
      currency: keyCurrency,
      referenceType: 'TASK',
      referenceId: String(params.taskId),
      payloadHash: expectedPayloadHash,
    });
    const existingTx = await trx.queryOne<any>(
      'SELECT * FROM company_fund_transactions WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
      [params.idempotencyKey]
    );
    if (
      !existingTx ||
      String(existingTx.fund_id) !== String(expectedFundId) ||
      String(existingTx.transaction_type || '').toUpperCase() !== 'TASK_BUDGET_RESERVED' ||
      Number(existingTx.amount) !== amount ||
      String(existingTx.task_id || '') !== String(params.taskId) ||
      !existingTx.idempotency_payload_hash ||
      !timingSafeEqualHex(existingTx.idempotency_payload_hash, expectedPayloadHash)
    ) {
      throw buildIdempotencyConflictError();
    }
    const existingFund = await trx.queryOne<any>('SELECT * FROM company_funds WHERE id = ?', [existingTx.fund_id]);
    return { idempotentReplay: true, fund: existingFund, transaction: existingTx };
  }

  const legacyTx = await trx.queryOne<any>(
    'SELECT * FROM company_fund_transactions WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
    [params.idempotencyKey]
  );
  if (legacyTx) {
    const existingCurrency = String(legacyTx.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
    let parsedMeta: Record<string, unknown> | null = null;
    if (legacyTx.metadata_json !== null && legacyTx.metadata_json !== undefined && String(legacyTx.metadata_json).trim() !== '') {
      try {
        const decoded = typeof legacyTx.metadata_json === 'string' ? JSON.parse(legacyTx.metadata_json) : legacyTx.metadata_json;
        if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
          throw buildIdempotencyConflictError();
        }
        parsedMeta = decoded as Record<string, unknown>;
      } catch (err: any) {
        if (err?.statusCode === 409) throw err;
        throw buildIdempotencyConflictError();
      }
    }
    const legacyHash = computeCanonicalPayloadHash({
      ownerId: String(requestedFundId || legacyTx.fund_id),
      operationType: 'COMPANY_FUND:TASK_BUDGET_RESERVED',
      taskId: String(params.taskId),
      amount,
      currency: existingCurrency,
    });
    const metaCurrencyMatch =
      !parsedMeta || parsedMeta.currency === undefined || String(parsedMeta.currency).toUpperCase() === existingCurrency;
    if (
      String(legacyTx.transaction_type || '').toUpperCase() !== 'TASK_BUDGET_RESERVED' ||
      Number(legacyTx.amount) !== amount ||
      String(legacyTx.task_id || '') !== String(params.taskId) ||
      (requestedFundId && String(legacyTx.fund_id) !== requestedFundId) ||
      !metaCurrencyMatch ||
      (legacyTx.idempotency_payload_hash && !timingSafeEqualHex(legacyTx.idempotency_payload_hash, legacyHash))
    ) {
      throw buildIdempotencyConflictError();
    }
    const existingFund = await trx.queryOne<any>('SELECT * FROM company_funds WHERE id = ?', [legacyTx.fund_id]);
    return { idempotentReplay: true, fund: existingFund, transaction: legacyTx };
  }

  let fund: any = null;
  if (requestedFundId) {
    fund = await trx.queryOne<any>('SELECT * FROM company_funds WHERE id = ? FOR UPDATE', [requestedFundId]);
    if (!fund) {
      throw Object.assign(new Error(`Company funding allocation '${requestedFundId}' not found.`), { statusCode: 404 });
    }
    const fCur = String(fund.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
    assertOperationalCurrency(fCur, 'company task budget reservation');
    if (fund.status !== 'ACTIVE' || !fund.verified_by || !fund.approved_by) {
      throw Object.assign(
        new Error(
          `Company funding allocation '${fund.fund_reference || fund.source_name}' is '${fund.status}' and cannot fund tasks. Only verified and approved ACTIVE USD allocations are eligible.`
        ),
        { statusCode: 400 }
      );
    }
    if (Number(fund.remaining_amount || 0) < amount) {
      throw Object.assign(
        new Error(
          `Company reserve balance insufficient in '${fund.fund_reference || fund.source_name}' (${formatCurrency(Number(fund.remaining_amount || 0), fCur)} available vs ${formatCurrency(amount, fCur)} required).`
        ),
        { statusCode: 400 }
      );
    }
  } else {
    fund = await trx.queryOne<any>(
      `SELECT * FROM company_funds
       WHERE status = 'ACTIVE'
         AND COALESCE(currency, 'USD') = 'USD'
         AND verified_by IS NOT NULL
         AND approved_by IS NOT NULL
         AND remaining_amount >= ?
       ORDER BY remaining_amount DESC, created_at ASC
       LIMIT 1 FOR UPDATE`,
      [amount]
    );
    if (!fund) {
      const anyActive = await trx.queryOne<any>(
        `SELECT id, fund_reference, source_name, remaining_amount, currency
         FROM company_funds
         WHERE status = 'ACTIVE'
           AND COALESCE(currency, 'USD') = 'USD'
           AND verified_by IS NOT NULL
           AND approved_by IS NOT NULL
         ORDER BY remaining_amount DESC
         LIMIT 1 FOR UPDATE`
      );
      if (anyActive) {
        const aCur = String(anyActive.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
        throw Object.assign(
          new Error(
            `Company reserve balance insufficient (${formatCurrency(Number(anyActive.remaining_amount || 0), aCur)} available vs ${formatCurrency(amount, aCur)} required). Tasks cannot be created without verified USD corporate funding backing.`
          ),
          { statusCode: 400 }
        );
      }
      throw Object.assign(
        new Error(
          'No verified, approved, ACTIVE USD company funding allocation found. Register, verify, and approve a USD allocation before publishing tasks.'
        ),
        { statusCode: 400 }
      );
    }
  }

  const availableBefore = Number(fund.remaining_amount || 0);
  const reservedBefore = Number(fund.reserved_amount || 0);
  const spentBefore = Number(fund.spent_amount || 0);
  const releasedBefore = Number(fund.released_amount || 0);
  const fundCur = String(fund.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();

  if (availableBefore < amount) {
    throw Object.assign(
      new Error(`Company reserve balance insufficient (${formatCurrency(availableBefore, fundCur)} available vs ${formatCurrency(amount, fundCur)} required).`),
      { statusCode: 400 }
    );
  }

  const availableAfter = availableBefore - amount;
  const reservedAfter = reservedBefore + amount;
  const nextStatus: CompanyFundStatus = availableAfter === 0 ? 'DEPLETED' : 'ACTIVE';
  const nowSql = toSqlDateTime();

  await trx.execute(
    `UPDATE company_funds
     SET remaining_amount = ?,
         reserved_amount = ?,
         status = ?,
         updated_by = ?,
         updated_at = ?
     WHERE id = ?`,
    [availableAfter, reservedAfter, nextStatus, params.actorId, nowSql, fund.id]
  );

  if (params.beforeLedgerInsert) {
    await params.beforeLedgerInsert(fund);
  }

  const fundCurrency = String(fund.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
  const payloadHash = computeCanonicalPayloadHash({
    ownerId: String(fund.id),
    operationType: 'COMPANY_FUND:TASK_BUDGET_RESERVED',
    taskId: String(params.taskId),
    amount,
    currency: fundCurrency,
  });
  const { claimed } = await claimOrVerifyIdempotencyKeyInTrx(trx, {
    idempotencyKey: params.idempotencyKey,
    ownerId: String(fund.id),
    operationType: 'COMPANY_FUND:TASK_BUDGET_RESERVED',
    amount,
    currency: fundCurrency,
    referenceType: 'TASK',
    referenceId: String(params.taskId),
    payloadHash,
    createdAt: nowSql,
  });
  if (!claimed) {
    throw buildIdempotencyConflictError();
  }

  const tx = await insertFundTransactionInTrx(trx, {
    fundId: fund.id,
    transactionReference: generateLedgerReference('CFR'),
    transactionType: 'TASK_BUDGET_RESERVED',
    amount,
    currency: fundCurrency,
    availableBefore,
    availableAfter,
    reservedBefore,
    reservedAfter,
    spentBefore,
    spentAfter: spentBefore,
    releasedBefore,
    releasedAfter: releasedBefore,
    taskId: params.taskId,
    actorId: params.actorId,
    notes: `Reserved full task budget for "${params.taskTitle}"`,
    evidenceReference: fund.evidence_reference || null,
    metadata: { taskTitle: params.taskTitle, currency: fundCurrency, nextStatus },
    idempotencyKey: params.idempotencyKey,
    idempotencyPayloadHash: payloadHash,
    createdAt: nowSql,
  });

  if (nextStatus === 'DEPLETED') {
    await insertFundEventInTrx(trx, {
      fundId: fund.id,
      eventType: 'AUTO_DEPLETED',
      fromStatus: 'ACTIVE',
      toStatus: 'DEPLETED',
      actorId: params.actorId,
      notes: `Remaining unreserved balance reached ${formatCurrency(0, fundCurrency)} upon funding task "${params.taskTitle}".`,
      metadata: { taskId: params.taskId, reservedAfter },
      createdAt: nowSql,
    });
  }

  const updatedFund = await trx.queryOne<any>('SELECT * FROM company_funds WHERE id = ?', [fund.id]);
  return { idempotentReplay: false, fund: updatedFund, transaction: tx };
}

export async function recordCompanyTaskSpendInTrx(
  trx: IDatabaseExecutor,
  params: {
    fundId: string;
    taskId: string;
    submissionId: string;
    taskTitle: string;
    amount: number;
    actorId: string;
    idempotencyKey: string;
  }
): Promise<{ idempotentReplay: boolean; transaction: any }> {
  const amount = assertPositiveIntAmount(params.amount, 'Reward spend amount');

  const existingKeyRecord = await trx.queryOne<any>(
    'SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
    [params.idempotencyKey]
  );
  if (existingKeyRecord) {
    const keyCurrency = String(existingKeyRecord.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
    const expectedPayloadHash = computeCanonicalPayloadHash({
      ownerId: String(params.fundId),
      operationType: 'COMPANY_FUND:TASK_BUDGET_SPENT',
      taskId: String(params.taskId),
      submissionId: String(params.submissionId),
      amount,
      currency: keyCurrency,
    });
    await claimOrVerifyIdempotencyKeyInTrx(trx, {
      idempotencyKey: params.idempotencyKey,
      ownerId: String(params.fundId),
      operationType: 'COMPANY_FUND:TASK_BUDGET_SPENT',
      amount,
      currency: keyCurrency,
      referenceType: 'TASK_SUBMISSION',
      referenceId: String(params.submissionId),
      payloadHash: expectedPayloadHash,
    });
    const existingTx = await trx.queryOne<any>(
      'SELECT * FROM company_fund_transactions WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
      [params.idempotencyKey]
    );
    if (
      !existingTx ||
      String(existingTx.fund_id) !== String(params.fundId) ||
      String(existingTx.transaction_type || '').toUpperCase() !== 'TASK_BUDGET_SPENT' ||
      Number(existingTx.amount) !== amount ||
      String(existingTx.task_id || '') !== String(params.taskId) ||
      String(existingTx.submission_id || '') !== String(params.submissionId) ||
      !existingTx.idempotency_payload_hash ||
      !timingSafeEqualHex(existingTx.idempotency_payload_hash, expectedPayloadHash)
    ) {
      throw buildIdempotencyConflictError();
    }
    return { idempotentReplay: true, transaction: existingTx };
  }

  const legacyTx = await trx.queryOne<any>(
    'SELECT * FROM company_fund_transactions WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
    [params.idempotencyKey]
  );
  if (legacyTx) {
    const existingCurrency = String(legacyTx.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
    const expectedNotes = `Approved member reward settlement for "${params.taskTitle}"`;
    let parsedMeta: Record<string, unknown> | null = null;
    if (legacyTx.metadata_json !== null && legacyTx.metadata_json !== undefined && String(legacyTx.metadata_json).trim() !== '') {
      try {
        const decoded = typeof legacyTx.metadata_json === 'string' ? JSON.parse(legacyTx.metadata_json) : legacyTx.metadata_json;
        if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
          throw buildIdempotencyConflictError();
        }
        parsedMeta = decoded as Record<string, unknown>;
      } catch (err: any) {
        if (err?.statusCode === 409) throw err;
        throw buildIdempotencyConflictError();
      }
    }
    const legacyHash = computeCanonicalPayloadHash({
      ownerId: String(params.fundId),
      operationType: 'COMPANY_FUND:TASK_BUDGET_SPENT',
      taskId: String(params.taskId),
      submissionId: String(params.submissionId),
      amount,
      currency: existingCurrency,
    });
    const expectedMeta = canonicalizeJson({ submissionId: params.submissionId, currency: existingCurrency });
    const metaMatch = !parsedMeta || JSON.stringify(canonicalizeJson(parsedMeta)) === JSON.stringify(expectedMeta);
    if (
      String(legacyTx.fund_id) !== String(params.fundId) ||
      String(legacyTx.transaction_type || '').toUpperCase() !== 'TASK_BUDGET_SPENT' ||
      Number(legacyTx.amount) !== amount ||
      String(legacyTx.task_id || '') !== String(params.taskId) ||
      String(legacyTx.submission_id || '') !== String(params.submissionId) ||
      !metaMatch ||
      (legacyTx.idempotency_payload_hash && !timingSafeEqualHex(legacyTx.idempotency_payload_hash, legacyHash))
    ) {
      throw buildIdempotencyConflictError();
    }
    return { idempotentReplay: true, transaction: legacyTx };
  }

  const fund = await trx.queryOne<any>('SELECT * FROM company_funds WHERE id = ? FOR UPDATE', [params.fundId]);
  if (!fund) {
    throw Object.assign(new Error(`Company funding allocation '${params.fundId}' not found.`), { statusCode: 404 });
  }

  const availableBefore = Number(fund.remaining_amount || 0);
  const reservedBefore = Number(fund.reserved_amount || 0);
  const spentBefore = Number(fund.spent_amount || 0);
  const releasedBefore = Number(fund.released_amount || 0);

  const fundCurrency = String(fund.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
  const unitLabel = fundCurrency === 'CDF' ? 'FC' : fundCurrency;
  if (reservedBefore < amount) {
    throw Object.assign(
      new Error(
        `Insufficient reserved budget in company fund '${fund.fund_reference || fund.id}' (${reservedBefore.toLocaleString()} ${unitLabel} reserved vs ${amount.toLocaleString()} ${unitLabel} required).`
      ),
      { statusCode: 409 }
    );
  }

  const reservedAfter = reservedBefore - amount;
  const spentAfter = spentBefore + amount;
  const nowSql = toSqlDateTime();

  await trx.execute(
    `UPDATE company_funds
     SET reserved_amount = ?,
         spent_amount = ?,
         updated_by = ?,
         updated_at = ?
     WHERE id = ?`,
    [reservedAfter, spentAfter, params.actorId, nowSql, fund.id]
  );

  const spendPayloadHash = computeCanonicalPayloadHash({
    ownerId: String(fund.id),
    operationType: 'COMPANY_FUND:TASK_BUDGET_SPENT',
    taskId: String(params.taskId),
    submissionId: String(params.submissionId),
    amount,
    currency: fundCurrency,
  });
  const { claimed: spendClaimed } = await claimOrVerifyIdempotencyKeyInTrx(trx, {
    idempotencyKey: params.idempotencyKey,
    ownerId: String(fund.id),
    operationType: 'COMPANY_FUND:TASK_BUDGET_SPENT',
    amount,
    currency: fundCurrency,
    referenceType: 'TASK_SUBMISSION',
    referenceId: String(params.submissionId),
    payloadHash: spendPayloadHash,
    createdAt: nowSql,
  });
  if (!spendClaimed) {
    throw buildIdempotencyConflictError();
  }

  const tx = await insertFundTransactionInTrx(trx, {
    fundId: fund.id,
    transactionReference: generateLedgerReference('CFS'),
    transactionType: 'TASK_BUDGET_SPENT',
    amount,
    currency: fundCurrency,
    availableBefore,
    availableAfter: availableBefore,
    reservedBefore,
    reservedAfter,
    spentBefore,
    spentAfter,
    releasedBefore,
    releasedAfter: releasedBefore,
    taskId: params.taskId,
    submissionId: params.submissionId,
    actorId: params.actorId,
    notes: `Approved member reward settlement for "${params.taskTitle}"`,
    metadata: { submissionId: params.submissionId, currency: fundCurrency },
    idempotencyKey: params.idempotencyKey,
    idempotencyPayloadHash: spendPayloadHash,
    createdAt: nowSql,
  });

  return { idempotentReplay: false, transaction: tx };
}

export async function releaseCompanyTaskBudgetInTrx(
  trx: IDatabaseExecutor,
  params: {
    fundId: string;
    taskId: string;
    taskTitle: string;
    amount: number;
    actorId: string;
    reason: string;
    idempotencyKey: string;
  }
): Promise<{ idempotentReplay: boolean; fund: any; transaction: any }> {
  const amount = assertPositiveIntAmount(params.amount, 'Release amount');

  const existingKeyRecord = await trx.queryOne<any>(
    'SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
    [params.idempotencyKey]
  );
  if (existingKeyRecord) {
    const keyCurrency = String(existingKeyRecord.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
    const expectedPayloadHash = computeCanonicalPayloadHash({
      ownerId: String(params.fundId),
      operationType: 'COMPANY_FUND:TASK_BUDGET_RELEASED',
      taskId: String(params.taskId),
      amount,
      currency: keyCurrency,
    });
    await claimOrVerifyIdempotencyKeyInTrx(trx, {
      idempotencyKey: params.idempotencyKey,
      ownerId: String(params.fundId),
      operationType: 'COMPANY_FUND:TASK_BUDGET_RELEASED',
      amount,
      currency: keyCurrency,
      referenceType: 'TASK',
      referenceId: String(params.taskId),
      payloadHash: expectedPayloadHash,
    });
    const existingTx = await trx.queryOne<any>(
      'SELECT * FROM company_fund_transactions WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
      [params.idempotencyKey]
    );
    if (
      !existingTx ||
      String(existingTx.fund_id) !== String(params.fundId) ||
      String(existingTx.transaction_type || '').toUpperCase() !== 'TASK_BUDGET_RELEASED' ||
      Number(existingTx.amount) !== amount ||
      String(existingTx.task_id || '') !== String(params.taskId) ||
      !existingTx.idempotency_payload_hash ||
      !timingSafeEqualHex(existingTx.idempotency_payload_hash, expectedPayloadHash)
    ) {
      throw buildIdempotencyConflictError();
    }
    const existingFund = await trx.queryOne<any>('SELECT * FROM company_funds WHERE id = ?', [existingTx.fund_id]);
    return { idempotentReplay: true, fund: existingFund, transaction: existingTx };
  }

  const legacyTx = await trx.queryOne<any>(
    'SELECT * FROM company_fund_transactions WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
    [params.idempotencyKey]
  );
  if (legacyTx) {
    const existingCurrency = String(legacyTx.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
    const expectedNotes = `Released unspent budget from cancelled/closed task "${params.taskTitle}": ${params.reason}`;
    let parsedMeta: Record<string, unknown> | null = null;
    if (legacyTx.metadata_json !== null && legacyTx.metadata_json !== undefined && String(legacyTx.metadata_json).trim() !== '') {
      try {
        const decoded = typeof legacyTx.metadata_json === 'string' ? JSON.parse(legacyTx.metadata_json) : legacyTx.metadata_json;
        if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
          throw buildIdempotencyConflictError();
        }
        parsedMeta = decoded as Record<string, unknown>;
      } catch (err: any) {
        if (err?.statusCode === 409) throw err;
        throw buildIdempotencyConflictError();
      }
    }
    const legacyHash = computeCanonicalPayloadHash({
      ownerId: String(params.fundId),
      operationType: 'COMPANY_FUND:TASK_BUDGET_RELEASED',
      taskId: String(params.taskId),
      amount,
      currency: existingCurrency,
    });
    const metaCurrencyMatch =
      !parsedMeta || parsedMeta.currency === undefined || String(parsedMeta.currency).toUpperCase() === existingCurrency;
    if (
      String(legacyTx.fund_id) !== String(params.fundId) ||
      String(legacyTx.transaction_type || '').toUpperCase() !== 'TASK_BUDGET_RELEASED' ||
      Number(legacyTx.amount) !== amount ||
      String(legacyTx.task_id || '') !== String(params.taskId) ||
      !metaCurrencyMatch ||
      (legacyTx.idempotency_payload_hash && !timingSafeEqualHex(legacyTx.idempotency_payload_hash, legacyHash))
    ) {
      throw buildIdempotencyConflictError();
    }
    const existingFund = await trx.queryOne<any>('SELECT * FROM company_funds WHERE id = ?', [legacyTx.fund_id]);
    return { idempotentReplay: true, fund: existingFund, transaction: legacyTx };
  }

  const fund = await trx.queryOne<any>('SELECT * FROM company_funds WHERE id = ? FOR UPDATE', [params.fundId]);
  if (!fund) {
    throw Object.assign(new Error(`Company funding allocation '${params.fundId}' not found.`), { statusCode: 404 });
  }

  const availableBefore = Number(fund.remaining_amount || 0);
  const reservedBefore = Number(fund.reserved_amount || 0);
  const spentBefore = Number(fund.spent_amount || 0);
  const releasedBefore = Number(fund.released_amount || 0);

  const fundCurrency = String(fund.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
  const unitLabel = fundCurrency === 'CDF' ? 'FC' : fundCurrency;
  if (reservedBefore < amount) {
    throw Object.assign(
      new Error(
        `Cannot release ${amount.toLocaleString()} ${unitLabel} from company fund '${fund.fund_reference || fund.id}' because only ${reservedBefore.toLocaleString()} ${unitLabel} is reserved.`
      ),
      { statusCode: 409 }
    );
  }

  const availableAfter = availableBefore + amount;
  const reservedAfter = reservedBefore - amount;
  const releasedAfter = releasedBefore + amount;
  const nextStatus: CompanyFundStatus =
    fund.status === 'DEPLETED' && availableAfter > 0 ? 'ACTIVE' : (fund.status as CompanyFundStatus);
  const nowSql = toSqlDateTime();

  await trx.execute(
    `UPDATE company_funds
     SET remaining_amount = ?,
         reserved_amount = ?,
         released_amount = ?,
         status = ?,
         updated_by = ?,
         updated_at = ?
     WHERE id = ?`,
    [availableAfter, reservedAfter, releasedAfter, nextStatus, params.actorId, nowSql, fund.id]
  );

  const releasePayloadHash = computeCanonicalPayloadHash({
    ownerId: String(fund.id),
    operationType: 'COMPANY_FUND:TASK_BUDGET_RELEASED',
    taskId: String(params.taskId),
    amount,
    currency: fundCurrency,
  });
  const { claimed: releaseClaimed } = await claimOrVerifyIdempotencyKeyInTrx(trx, {
    idempotencyKey: params.idempotencyKey,
    ownerId: String(fund.id),
    operationType: 'COMPANY_FUND:TASK_BUDGET_RELEASED',
    amount,
    currency: fundCurrency,
    referenceType: 'TASK',
    referenceId: String(params.taskId),
    payloadHash: releasePayloadHash,
    createdAt: nowSql,
  });
  if (!releaseClaimed) {
    throw buildIdempotencyConflictError();
  }

  const tx = await insertFundTransactionInTrx(trx, {
    fundId: fund.id,
    transactionReference: generateLedgerReference('CFL'),
    transactionType: 'TASK_BUDGET_RELEASED',
    amount,
    currency: fundCurrency,
    availableBefore,
    availableAfter,
    reservedBefore,
    reservedAfter,
    spentBefore,
    spentAfter: spentBefore,
    releasedBefore,
    releasedAfter,
    taskId: params.taskId,
    actorId: params.actorId,
    notes: `Released unspent budget from cancelled/closed task "${params.taskTitle}": ${params.reason}`,
    metadata: { reason: params.reason, currency: fundCurrency, previousStatus: fund.status, nextStatus },
    idempotencyKey: params.idempotencyKey,
    idempotencyPayloadHash: releasePayloadHash,
    createdAt: nowSql,
  });

  if (fund.status === 'DEPLETED' && nextStatus === 'ACTIVE') {
    await insertFundEventInTrx(trx, {
      fundId: fund.id,
      eventType: 'AUTO_REACTIVATED_ON_RELEASE',
      fromStatus: 'DEPLETED',
      toStatus: 'ACTIVE',
      actorId: params.actorId,
      notes: `Allocation automatically restored to ACTIVE after ${amount.toLocaleString()} ${unitLabel} returned from cancelled task "${params.taskTitle}".`,
      metadata: { taskId: params.taskId, availableAfter },
      createdAt: nowSql,
    });
  }

  const updatedFund = await trx.queryOne<any>('SELECT * FROM company_funds WHERE id = ?', [fund.id]);
  return { idempotentReplay: false, fund: updatedFund, transaction: tx };
}

// ============================================================================
// RECONCILIATION ENGINE
// ============================================================================

export async function verifyCompanyFundReconciliation(fundId: string) {
  const fund = await db.queryOne<any>('SELECT * FROM company_funds WHERE id = ?', [fundId]);
  if (!fund) {
    throw Object.assign(new Error('Company funding allocation not found.'), { statusCode: 404 });
  }

  const allocated = Number(fund.allocated_amount || 0);
  const remaining = Number(fund.remaining_amount || 0);
  const reserved = Number(fund.reserved_amount || 0);
  const spent = Number(fund.spent_amount || 0);
  const released = Number(fund.released_amount || 0);
  const adjusted = Number(fund.adjusted_amount || 0);

  const txRows = await db.queryAll<any>(
    `SELECT transaction_type, COALESCE(SUM(amount), 0) AS total_amount, COUNT(*) AS tx_count
     FROM company_fund_transactions
     WHERE fund_id = ?
     GROUP BY transaction_type`,
    [fundId]
  );

  const sumByType = new Map<string, number>();
  for (const r of txRows) {
    sumByType.set(String(r.transaction_type), Number(r.total_amount || 0));
  }

  const ledgerReserved = sumByType.get('TASK_BUDGET_RESERVED') || 0;
  const ledgerSpent = sumByType.get('TASK_BUDGET_SPENT') || 0;
  const ledgerReleased = sumByType.get('TASK_BUDGET_RELEASED') || 0;
  const ledgerAdjusted = sumByType.get('CLOSURE_ADJUSTMENT') || 0;

  const expectedRemaining = allocated - ledgerReserved + ledgerReleased - ledgerAdjusted;
  const expectedReserved = ledgerReserved - ledgerSpent - ledgerReleased;

  const discrepancies: string[] = [];
  if (allocated < 0 || remaining < 0 || reserved < 0 || spent < 0 || released < 0 || adjusted < 0) {
    discrepancies.push('Negative monetary bucket detected on company_funds record.');
  }
  if (allocated !== remaining + reserved + spent + adjusted) {
    discrepancies.push(
      `Conservation equation mismatch: allocated (${allocated}) != remaining (${remaining}) + reserved (${reserved}) + spent (${spent}) + adjusted (${adjusted}).`
    );
  }
  if (txRows.length > 0) {
    if (remaining !== expectedRemaining) {
      discrepancies.push(`Remaining balance (${remaining}) != ledger computed (${expectedRemaining}).`);
    }
    if (reserved !== expectedReserved) {
      discrepancies.push(`Reserved balance (${reserved}) != ledger computed (${expectedReserved}).`);
    }
    if (spent !== ledgerSpent) {
      discrepancies.push(`Spent balance (${spent}) != ledger computed (${ledgerSpent}).`);
    }
    if (released !== ledgerReleased) {
      discrepancies.push(`Released balance (${released}) != ledger computed (${ledgerReleased}).`);
    }
    if (adjusted !== ledgerAdjusted) {
      discrepancies.push(`Adjusted balance (${adjusted}) != ledger computed (${ledgerAdjusted}).`);
    }
  }

  const taskTotalsRow = await db.queryOne<any>(
    `SELECT
       COUNT(*) AS task_count,
       COALESCE(SUM(b.total_allocated), 0) AS tasks_allocated,
       COALESCE(SUM(b.reserved_amount), 0) AS tasks_reserved,
       COALESCE(SUM(b.disbursed_amount), 0) AS tasks_disbursed,
       COALESCE(SUM(b.released_amount), 0) AS tasks_released
     FROM tasks t
     LEFT JOIN task_budgets b ON t.id = b.task_id
     WHERE t.funding_source_id = ? AND COALESCE(t.funding_source_type, 'COMPANY') = 'COMPANY' AND COALESCE(t.is_demo, 0) = 0`,
    [fundId]
  );

  return {
    fundId,
    fundReference: fund.fund_reference || fund.id,
    status: fund.status,
    isBalanced: discrepancies.length === 0,
    discrepancies,
    balances: {
      allocatedAmountRwf: allocated,
      remainingAmountRwf: remaining,
      reservedAmountRwf: reserved,
      spentAmountRwf: spent,
      releasedAmountRwf: released,
      adjustedAmountRwf: adjusted,
    },
    ledgerTotals: {
      totalReservedRwf: ledgerReserved,
      totalSpentRwf: ledgerSpent,
      totalReleasedRwf: ledgerReleased,
      totalAdjustedRwf: ledgerAdjusted,
    },
    linkedTasksTotals: {
      taskCount: Number(taskTotalsRow?.task_count || 0),
      tasksAllocatedRwf: Number(taskTotalsRow?.tasks_allocated || 0),
      tasksReservedRwf: Number(taskTotalsRow?.tasks_reserved || 0),
      tasksDisbursedRwf: Number(taskTotalsRow?.tasks_disbursed || 0),
      tasksReleasedRwf: Number(taskTotalsRow?.tasks_released || 0),
    },
  };
}

// ============================================================================
// QUERY HELPERS FOR ADMIN UI & ENDPOINTS
// ============================================================================

async function getEnrichedFundById(fundId: string) {
  return db.queryOne<any>(
    `SELECT cf.*,
            uc.email AS created_by_email,
            us.email AS submitted_by_email,
            uv.email AS verified_by_email,
            ua.email AS approved_by_email,
            ur.email AS rejected_by_email,
            usp.email AS suspended_by_email,
            ucl.email AS closed_by_email,
            (SELECT COUNT(*) FROM tasks t WHERE t.funding_source_id = cf.id AND COALESCE(t.is_demo, 0) = 0) AS linked_tasks_count
     FROM company_funds cf
     LEFT JOIN users uc ON cf.created_by = uc.id
     LEFT JOIN users us ON cf.submitted_by = us.id
     LEFT JOIN users uv ON cf.verified_by = uv.id
     LEFT JOIN users ua ON cf.approved_by = ua.id
     LEFT JOIN users ur ON cf.rejected_by = ur.id
     LEFT JOIN users usp ON cf.suspended_by = usp.id
     LEFT JOIN users ucl ON cf.closed_by = ucl.id
     WHERE cf.id = ?`,
    [fundId]
  );
}

// ============================================================================
// EXPRESS ROUTER
// ============================================================================

export function createCompanyFundingRouter(deps: {
  requireAuth: (req: AuthRequest, res: Response, next: NextFunction) => any;
  requireRole?: (roles: string[]) => (req: AuthRequest, res: Response, next: NextFunction) => any;
}) {
  const router = express.Router();
  const requireFundingView = [deps.requireAuth, requireAnyPermission(['funding.view', 'finance.view'])];
  const requireFundingManage = [deps.requireAuth, requirePermission('funding.manage')];
  const requireFundingVerify = [deps.requireAuth, requirePermission('funding.verify')];
  const requireFundingApprove = [deps.requireAuth, requirePermission('funding.approve')];

  // 1. List company funding allocations + portfolio summary
  router.get('/admin/company-funds', ...requireFundingView, async (req: AuthRequest, res: Response) => {
    try {
      const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim().toUpperCase() : '';
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';

      let sql = `
        SELECT cf.*,
               uc.email AS created_by_email,
               us.email AS submitted_by_email,
               uv.email AS verified_by_email,
               ua.email AS approved_by_email,
               ur.email AS rejected_by_email,
               usp.email AS suspended_by_email,
               ucl.email AS closed_by_email,
               (SELECT COUNT(*) FROM tasks t WHERE t.funding_source_id = cf.id AND COALESCE(t.is_demo, 0) = 0) AS linked_tasks_count
        FROM company_funds cf
        LEFT JOIN users uc ON cf.created_by = uc.id
        LEFT JOIN users us ON cf.submitted_by = us.id
        LEFT JOIN users uv ON cf.verified_by = uv.id
        LEFT JOIN users ua ON cf.approved_by = ua.id
        LEFT JOIN users ur ON cf.rejected_by = ur.id
        LEFT JOIN users usp ON cf.suspended_by = usp.id
        LEFT JOIN users ucl ON cf.closed_by = ucl.id
        WHERE 1=1
      `;
      const params: any[] = [];
      if (statusFilter && statusFilter !== 'ALL') {
        sql += ' AND cf.status = ?';
        params.push(statusFilter);
      }
      if (q) {
        sql += ' AND (cf.source_name LIKE ? OR cf.fund_reference LIKE ? OR cf.contract_reference LIKE ? OR cf.funding_purpose LIKE ?)';
        const like = `%${q}%`;
        params.push(like, like, like, like);
      }
      sql += ' ORDER BY cf.created_at DESC';

      const allocations = await db.queryAll<any>(sql, params);
      const allRows = statusFilter || q
        ? await db.queryAll<any>('SELECT * FROM company_funds')
        : allocations;

      const summaryByCurrency: Record<string, {
        currency: string;
        totalAllocationsCount: number;
        activeCount: number;
        depletedCount: number;
        verifiedAllocated: number;
        authorizedOriginal: number;
        activeAvailableReserve: number;
        reservedInTasks: number;
        spentRewards: number;
        releasedFromTasks: number;
        adjustedClosed: number;
        remainingBalance: number;
      }> = {};

      const summary = {
        totalAllocationsCount: allRows.length,
        activeCount: 0,
        pendingVerificationCount: 0,
        pendingApprovalCount: 0,
        draftCount: 0,
        suspendedCount: 0,
        depletedCount: 0,
        rejectedCount: 0,
        closedCount: 0,
        verifiedAllocatedRwf: 0,
        authorizedOriginalRwf: 0,
        activeAvailableReserveRwf: 0,
        reservedInTasksRwf: 0,
        spentRewardsRwf: 0,
        releasedFromTasksRwf: 0,
        adjustedClosedRwf: 0,
        summaryByCurrency,
      };

      for (const row of allRows) {
        const st = String(row.status || 'DRAFT');
        const cur = String(row.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
        const isUsd = cur === MARKET_CONFIG.primaryCurrency;
        if (!summaryByCurrency[cur]) {
          summaryByCurrency[cur] = {
            currency: cur,
            totalAllocationsCount: 0,
            activeCount: 0,
            depletedCount: 0,
            verifiedAllocated: 0,
            authorizedOriginal: 0,
            activeAvailableReserve: 0,
            reservedInTasks: 0,
            spentRewards: 0,
            releasedFromTasks: 0,
            adjustedClosed: 0,
            remainingBalance: 0,
          };
        }
        const bucket = summaryByCurrency[cur];
        bucket.totalAllocationsCount++;

        if (st === 'ACTIVE') {
          if (isUsd) summary.activeCount++;
          bucket.activeCount++;
        } else if (st === 'PENDING_VERIFICATION' && isUsd) summary.pendingVerificationCount++;
        else if (st === 'PENDING_APPROVAL' && isUsd) summary.pendingApprovalCount++;
        else if (st === 'DRAFT' && isUsd) summary.draftCount++;
        else if (st === 'SUSPENDED' && isUsd) summary.suspendedCount++;
        else if (st === 'DEPLETED') {
          if (isUsd) summary.depletedCount++;
          bucket.depletedCount++;
        } else if (st === 'REJECTED' && isUsd) summary.rejectedCount++;
        else if (st === 'CLOSED' && isUsd) summary.closedCount++;

        if (row.verified_by && st !== 'REJECTED') {
          const vAmt = Number(row.allocated_amount || 0);
          if (isUsd) summary.verifiedAllocatedRwf += vAmt;
          bucket.verifiedAllocated += vAmt;
        }

        if (['ACTIVE', 'DEPLETED', 'SUSPENDED', 'CLOSED'].includes(st)) {
          const orig = Number(row.allocated_amount || 0);
          const resAmt = Number(row.reserved_amount || 0);
          const spAmt = Number(row.spent_amount || 0);
          const relAmt = Number(row.released_amount || 0);
          const adjAmt = Number(row.adjusted_amount || 0);
          if (isUsd) {
            summary.authorizedOriginalRwf += orig;
            summary.reservedInTasksRwf += resAmt;
            summary.spentRewardsRwf += spAmt;
            summary.releasedFromTasksRwf += relAmt;
            summary.adjustedClosedRwf += adjAmt;
          }

          bucket.authorizedOriginal += orig;
          bucket.reservedInTasks += resAmt;
          bucket.spentRewards += spAmt;
          bucket.releasedFromTasks += relAmt;
          bucket.adjustedClosed += adjAmt;
          bucket.remainingBalance += Math.max(0, orig - spAmt - adjAmt);
        }
        if (st === 'ACTIVE' && row.verified_by && row.approved_by) {
          const avail = Number(row.remaining_amount || 0);
          if (isUsd) summary.activeAvailableReserveRwf += avail;
          bucket.activeAvailableReserve += avail;
        }
      }

      res.json({ allocations, summary, operationalCurrency: MARKET_CONFIG.primaryCurrency });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  // 2. Get detailed allocation view: transactions, events, linked tasks & reconciliation
  router.get('/admin/company-funds/:id', ...requireFundingView, async (req: AuthRequest, res: Response) => {
    try {
      const fundId = req.params.id;
      const fund = await getEnrichedFundById(fundId);
      if (!fund) {
        return res.status(404).json({ error: 'Company funding allocation not found.' });
      }

      const [transactions, events, linkedTasks, reconciliation] = await Promise.all([
        db.queryAll<any>(
          `SELECT t.*, u.email AS actor_email, tsk.title AS task_title
           FROM company_fund_transactions t
           LEFT JOIN users u ON t.actor_id = u.id
           LEFT JOIN tasks tsk ON t.task_id = tsk.id
           WHERE t.fund_id = ? AND (t.task_id IS NULL OR COALESCE(tsk.is_demo, 0) = 0)
           ORDER BY t.created_at DESC`,
          [fundId]
        ),
        db.queryAll<any>(
          `SELECT e.*, u.email AS actor_email
           FROM company_fund_events e
           LEFT JOIN users u ON e.actor_id = u.id
           WHERE e.fund_id = ?
           ORDER BY e.created_at DESC`,
          [fundId]
        ),
        db.queryAll<any>(
          `SELECT t.id, t.title, t.status, t.funding_status, t.reward_amount, t.max_assignments,
                  t.completed_assignments_count, t.active_assignments_count, t.created_at,
                  b.total_allocated, b.reserved_amount, b.disbursed_amount, b.released_amount
           FROM tasks t
           LEFT JOIN task_budgets b ON t.id = b.task_id
           WHERE t.funding_source_id = ? AND COALESCE(t.funding_source_type, 'COMPANY') = 'COMPANY' AND COALESCE(t.is_demo, 0) = 0
           ORDER BY t.created_at DESC`,
          [fundId]
        ),
        verifyCompanyFundReconciliation(fundId),
      ]);

      res.json({ allocation: fund, transactions, events, linkedTasks, reconciliation });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  // 3. Register new company funding allocation (starts strictly as DRAFT)
  router.post('/admin/company-funds', ...requireFundingManage, async (req: AuthRequest, res: Response) => {
    if (req.user?.isDemo) {
      return res.status(403).json({ error: 'Demo administrator accounts cannot register or modify real company reserves.' });
    }
    try {
      const {
        sourceName,
        allocatedAmount,
        currency = MARKET_CONFIG.primaryCurrency,
        fundingPurpose,
        contractReference,
        actualFundingDate,
        evidenceReference,
        evidenceNotes,
        notes,
        submitImmediately = false,
      } = req.body || {};

      const cleanSource = sanitizeText(sourceName, 150);
      if (cleanSource.length < 3) {
        return res.status(400).json({ error: 'Funding source / company name (minimum 3 characters) is required.' });
      }
      const cleanCurrency = assertOperationalCurrency(currency, 'company funding allocation');
      const parsedAmount = assertPositiveIntAmount(allocatedAmount, 'Allocated amount');
      const cleanPurpose = sanitizeText(fundingPurpose, 255);
      if (cleanPurpose.length < 5) {
        return res.status(400).json({ error: 'Funding purpose (minimum 5 characters) is required.' });
      }
      const cleanContractRef = sanitizeText(contractReference, 100);
      if (cleanContractRef.length < 3) {
        return res.status(400).json({ error: 'Contract or authorization reference (minimum 3 characters) is required.' });
      }
      const validFundingDate = assertValidFundingDate(actualFundingDate);
      const rawEvidenceRef = sanitizeText(evidenceReference, 255);
      const cleanEvidenceRef = submitImmediately
        ? assertValidEvidenceReference(rawEvidenceRef)
        : rawEvidenceRef
          ? assertValidEvidenceReference(rawEvidenceRef)
          : null;
      const cleanEvidenceNotes = sanitizeText(evidenceNotes, 1000) || null;
      const cleanNotes = sanitizeText(notes, 1000) || null;

      const fundId = generateId('fnd');
      const fundRef = generateFundReference();
      const nowSql = toSqlDateTime();
      const actorRole = req.user.roles?.[0] || 'ROLE_FINANCE_ADMIN';
      const initialStatus: CompanyFundStatus = submitImmediately ? 'PENDING_VERIFICATION' : 'DRAFT';

      await db.transaction(async (trx) => {
        await trx.execute(
          `INSERT INTO company_funds (
            id, fund_reference, source_name, allocated_amount, remaining_amount,
            reserved_amount, spent_amount, released_amount, adjusted_amount,
            currency, status, funding_purpose, contract_reference, actual_funding_date,
            evidence_reference, evidence_notes, notes,
            created_by, submitted_by, submitted_at, updated_by, created_at, updated_at
          )
          VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            fundId,
            fundRef,
            cleanSource,
            parsedAmount,
            parsedAmount,
            cleanCurrency,
            initialStatus,
            cleanPurpose,
            cleanContractRef,
            validFundingDate,
            cleanEvidenceRef,
            cleanEvidenceNotes,
            cleanNotes,
            req.user.id,
            submitImmediately ? req.user.id : null,
            submitImmediately ? nowSql : null,
            req.user.id,
            nowSql,
            nowSql,
          ]
        );

        await insertFundTransactionInTrx(trx, {
          fundId,
          transactionReference: generateLedgerReference('CFG'),
          transactionType: 'ALLOCATION_REGISTERED',
          amount: parsedAmount,
          currency: cleanCurrency,
          availableBefore: 0,
          availableAfter: parsedAmount,
          reservedBefore: 0,
          reservedAfter: 0,
          spentBefore: 0,
          spentAfter: 0,
          releasedBefore: 0,
          releasedAfter: 0,
          actorId: req.user.id,
          notes: `Registered company funding allocation "${cleanSource}" (${cleanContractRef}) — status: ${initialStatus}`,
          evidenceReference: cleanEvidenceRef,
          metadata: { currency: cleanCurrency, status: initialStatus, actualFundingDate: validFundingDate, fundingPurpose: cleanPurpose },
          idempotencyKey: `CF-REG-${fundId}`,
          createdAt: nowSql,
        });

        await insertFundEventInTrx(trx, {
          fundId,
          eventType: 'ALLOCATION_REGISTERED',
          fromStatus: null,
          toStatus: 'DRAFT',
          actorId: req.user.id,
          actorRole,
          notes: `Registered ${formatCurrency(parsedAmount, cleanCurrency)} allocation for "${cleanPurpose}".`,
          evidenceReference: cleanEvidenceRef,
          metadata: { currency: cleanCurrency, contractReference: cleanContractRef, actualFundingDate: validFundingDate },
          createdAt: nowSql,
        });

        if (submitImmediately) {
          await insertFundEventInTrx(trx, {
            fundId,
            eventType: 'SUBMITTED_FOR_VERIFICATION',
            fromStatus: 'DRAFT',
            toStatus: 'PENDING_VERIFICATION',
            actorId: req.user.id,
            actorRole,
            notes: `Submitted immediately with supporting reference ${cleanEvidenceRef}.`,
            evidenceReference: cleanEvidenceRef,
            createdAt: nowSql,
          });
        }
      });

      await logAudit(req.user.id, 'COMPANY_FUND_REGISTERED', 'COMPANY_FUND', fundId, {
        fundReference: fundRef,
        sourceName: cleanSource,
        allocatedAmount: parsedAmount,
        status: initialStatus,
        contractReference: cleanContractRef,
      });

      const created = await getEnrichedFundById(fundId);
      res.status(201).json({
        success: true,
        allocation: created,
        message: submitImmediately
          ? `Allocation ${fundRef} registered and submitted for independent verification.`
          : `Allocation ${fundRef} registered in DRAFT status. Attach evidence and submit for verification before activation.`,
      });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  // 4. Update a DRAFT allocation before submission
  router.patch('/admin/company-funds/:id', ...requireFundingManage, async (req: AuthRequest, res: Response) => {
    if (req.user?.isDemo) {
      return res.status(403).json({ error: 'Demo administrator accounts cannot modify real company reserves.' });
    }
    try {
      const fundId = req.params.id;
      const body = req.body || {};
      const nowSql = toSqlDateTime();

      await db.transaction(async (trx) => {
        const fund = await trx.queryOne<any>('SELECT * FROM company_funds WHERE id = ? FOR UPDATE', [fundId]);
        if (!fund) {
          throw Object.assign(new Error('Company funding allocation not found.'), { statusCode: 404 });
        }
        if (fund.status !== 'DRAFT') {
          throw Object.assign(
            new Error(`Only DRAFT allocations can be edited (current status: '${fund.status}').`),
            { statusCode: 409 }
          );
        }

        const nextSource = body.sourceName !== undefined ? sanitizeText(body.sourceName, 150) : fund.source_name;
        if (nextSource.length < 3) {
          throw Object.assign(new Error('Funding source name must be at least 3 characters.'), { statusCode: 400 });
        }
        const nextPurpose = body.fundingPurpose !== undefined ? sanitizeText(body.fundingPurpose, 255) : fund.funding_purpose || '';
        if (nextPurpose.length < 5) {
          throw Object.assign(new Error('Funding purpose must be at least 5 characters.'), { statusCode: 400 });
        }
        const nextContract = body.contractReference !== undefined ? sanitizeText(body.contractReference, 100) : fund.contract_reference || '';
        if (nextContract.length < 3) {
          throw Object.assign(new Error('Contract/authorization reference must be at least 3 characters.'), { statusCode: 400 });
        }
        const nextDate = body.actualFundingDate !== undefined
          ? assertValidFundingDate(body.actualFundingDate)
          : fund.actual_funding_date;
        const nextEvidenceRef = body.evidenceReference !== undefined
          ? (sanitizeText(body.evidenceReference, 255) ? assertValidEvidenceReference(body.evidenceReference) : null)
          : fund.evidence_reference;
        const nextEvidenceNotes = body.evidenceNotes !== undefined
          ? (sanitizeText(body.evidenceNotes, 1000) || null)
          : fund.evidence_notes;
        const nextNotes = body.notes !== undefined
          ? (sanitizeText(body.notes, 1000) || null)
          : fund.notes;

        await trx.execute(
          `UPDATE company_funds
           SET source_name = ?,
               funding_purpose = ?,
               contract_reference = ?,
               actual_funding_date = ?,
               evidence_reference = ?,
               evidence_notes = ?,
               notes = ?,
               updated_by = ?,
               updated_at = ?
           WHERE id = ?`,
          [
            nextSource,
            nextPurpose,
            nextContract,
            nextDate,
            nextEvidenceRef,
            nextEvidenceNotes,
            nextNotes,
            req.user.id,
            nowSql,
            fundId,
          ]
        );

        await insertFundEventInTrx(trx, {
          fundId,
          eventType: 'DRAFT_UPDATED',
          fromStatus: 'DRAFT',
          toStatus: 'DRAFT',
          actorId: req.user.id,
          actorRole: req.user.roles?.[0] || 'ROLE_FINANCE_ADMIN',
          notes: 'Draft allocation metadata / evidence updated prior to submission.',
          evidenceReference: nextEvidenceRef,
          createdAt: nowSql,
        });
      });

      await logAudit(req.user.id, 'COMPANY_FUND_DRAFT_UPDATED', 'COMPANY_FUND', fundId, {});
      const updated = await getEnrichedFundById(fundId);
      res.json({ success: true, allocation: updated, message: 'Draft allocation updated.' });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  // 5. Submit DRAFT allocation with supporting evidence for verification
  router.post('/admin/company-funds/:id/submit', ...requireFundingManage, async (req: AuthRequest, res: Response) => {
    if (req.user?.isDemo) {
      return res.status(403).json({ error: 'Demo administrator accounts cannot submit real company reserves.' });
    }
    try {
      const fundId = req.params.id;
      const body = req.body || {};
      const nowSql = toSqlDateTime();

      await db.transaction(async (trx) => {
        const fund = await trx.queryOne<any>('SELECT * FROM company_funds WHERE id = ? FOR UPDATE', [fundId]);
        if (!fund) {
          throw Object.assign(new Error('Company funding allocation not found.'), { statusCode: 404 });
        }
        if (fund.status !== 'DRAFT') {
          throw Object.assign(
            new Error(`Allocation '${fund.fund_reference || fund.id}' cannot be submitted from '${fund.status}' status.`),
            { statusCode: 409 }
          );
        }

        const candidateEvidence = body.evidenceReference !== undefined ? body.evidenceReference : fund.evidence_reference;
        const validEvidence = assertValidEvidenceReference(candidateEvidence);
        const validDate = assertValidFundingDate(body.actualFundingDate !== undefined ? body.actualFundingDate : fund.actual_funding_date);
        const cleanEvidenceNotes =
          body.evidenceNotes !== undefined ? sanitizeText(body.evidenceNotes, 1000) || null : fund.evidence_notes;

        if (!fund.contract_reference || String(fund.contract_reference).trim().length < 3) {
          throw Object.assign(new Error('Contract/authorization reference is required before submitting.'), { statusCode: 400 });
        }
        if (!fund.funding_purpose || String(fund.funding_purpose).trim().length < 5) {
          throw Object.assign(new Error('Funding purpose is required before submitting.'), { statusCode: 400 });
        }

        await trx.execute(
          `UPDATE company_funds
           SET status = 'PENDING_VERIFICATION',
               actual_funding_date = ?,
               evidence_reference = ?,
               evidence_notes = ?,
               submitted_by = ?,
               submitted_at = ?,
               updated_by = ?,
               updated_at = ?
           WHERE id = ?`,
          [validDate, validEvidence, cleanEvidenceNotes, req.user.id, nowSql, req.user.id, nowSql, fundId]
        );

        await insertFundEventInTrx(trx, {
          fundId,
          eventType: 'SUBMITTED_FOR_VERIFICATION',
          fromStatus: 'DRAFT',
          toStatus: 'PENDING_VERIFICATION',
          actorId: req.user.id,
          actorRole: req.user.roles?.[0] || 'ROLE_FINANCE_ADMIN',
          notes: `Submitted for independent evidence verification (${validEvidence}).`,
          evidenceReference: validEvidence,
          createdAt: nowSql,
        });
      });

      await logAudit(req.user.id, 'COMPANY_FUND_SUBMITTED', 'COMPANY_FUND', fundId, {});
      const updated = await getEnrichedFundById(fundId);
      res.json({
        success: true,
        allocation: updated,
        message: 'Allocation submitted for independent evidence verification.',
      });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  // 6. Independent Evidence Verification (Verifier !== Creator && !== Submitter)
  router.post('/admin/company-funds/:id/verify', ...requireFundingVerify, async (req: AuthRequest, res: Response) => {
    if (req.user?.isDemo) {
      return res.status(403).json({ error: 'Demo administrator accounts cannot verify real company reserves.' });
    }
    try {
      const fundId = req.params.id;
      const decision = sanitizeText(req.body?.decision, 20).toUpperCase();
      const notes = sanitizeText(req.body?.notes, 1000);
      const rejectionReason = sanitizeText(req.body?.rejectionReason, 1000);
      const nowSql = toSqlDateTime();

      if (!['VERIFY', 'REJECT'].includes(decision)) {
        return res.status(400).json({ error: "Decision must be 'VERIFY' or 'REJECT'." });
      }
      if (decision === 'REJECT' && rejectionReason.length < 5) {
        return res.status(400).json({ error: 'A clear rejection reason (minimum 5 characters) is required.' });
      }

      await db.transaction(async (trx) => {
        const fund = await trx.queryOne<any>('SELECT * FROM company_funds WHERE id = ? FOR UPDATE', [fundId]);
        if (!fund) {
          throw Object.assign(new Error('Company funding allocation not found.'), { statusCode: 404 });
        }
        if (fund.status !== 'PENDING_VERIFICATION') {
          throw Object.assign(
            new Error(`Allocation '${fund.fund_reference || fund.id}' cannot be verified from '${fund.status}' status.`),
            { statusCode: 409 }
          );
        }

        if (fund.created_by === req.user.id || fund.submitted_by === req.user.id) {
          throw Object.assign(
            new Error(
              'Separation of duties violation: the administrator who registered or submitted this funding allocation cannot verify its evidence.'
            ),
            { statusCode: 403, code: 'SEPARATION_OF_DUTIES_VIOLATION' }
          );
        }

        if (decision === 'VERIFY') {
          const fundCur = String(fund.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
          if (!isOperationalCurrency(fundCur)) {
            throw Object.assign(
              new Error(
                `Company allocation '${fund.fund_reference || fund.id}' is denominated in legacy currency ${fundCur}. Only USD allocations may be verified for active operations.`
              ),
              { statusCode: 409, code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED' }
            );
          }
          if (!fund.evidence_reference || String(fund.evidence_reference).trim().length < 5) {
            throw Object.assign(
              new Error('Cannot verify allocation without valid supporting evidence reference.'),
              { statusCode: 400 }
            );
          }

          await trx.execute(
            `UPDATE company_funds
             SET status = 'PENDING_APPROVAL',
                 verified_by = ?,
                 verified_at = ?,
                 verification_notes = ?,
                 updated_by = ?,
                 updated_at = ?
             WHERE id = ?`,
            [
              req.user.id,
              nowSql,
              notes || 'Supporting funding evidence verified against treasury/contract documentation.',
              req.user.id,
              nowSql,
              fundId,
            ]
          );

          await insertFundEventInTrx(trx, {
            fundId,
            eventType: 'EVIDENCE_VERIFIED',
            fromStatus: 'PENDING_VERIFICATION',
            toStatus: 'PENDING_APPROVAL',
            actorId: req.user.id,
            actorRole: req.user.roles?.[0] || 'ROLE_FINANCE_ADMIN',
            notes: notes || 'Supporting funding evidence verified. Queued for separate activation approval.',
            evidenceReference: fund.evidence_reference,
            createdAt: nowSql,
          });
        } else {
          await trx.execute(
            `UPDATE company_funds
             SET status = 'REJECTED',
                 rejected_by = ?,
                 rejected_at = ?,
                 rejection_reason = ?,
                 updated_by = ?,
                 updated_at = ?
             WHERE id = ?`,
            [req.user.id, nowSql, rejectionReason, req.user.id, nowSql, fundId]
          );

          await insertFundEventInTrx(trx, {
            fundId,
            eventType: 'VERIFICATION_REJECTED',
            fromStatus: 'PENDING_VERIFICATION',
            toStatus: 'REJECTED',
            actorId: req.user.id,
            actorRole: req.user.roles?.[0] || 'ROLE_FINANCE_ADMIN',
            notes: rejectionReason,
            evidenceReference: fund.evidence_reference,
            createdAt: nowSql,
          });
        }
      });

      await logAudit(
        req.user.id,
        decision === 'VERIFY' ? 'COMPANY_FUND_VERIFIED' : 'COMPANY_FUND_VERIFICATION_REJECTED',
        'COMPANY_FUND',
        fundId,
        { decision, notes, rejectionReason }
      );

      const updated = await getEnrichedFundById(fundId);
      res.json({
        success: true,
        allocation: updated,
        message:
          decision === 'VERIFY'
            ? 'Funding evidence verified. Allocation now awaits final activation approval by a separate administrator.'
            : 'Funding allocation rejected during evidence verification.',
      });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
    }
  });

  // 7. Separate Final Activation Approval (Approver !== Creator && !== Submitter && !== Verifier)
  router.post('/admin/company-funds/:id/approve', ...requireFundingApprove, async (req: AuthRequest, res: Response) => {
    if (req.user?.isDemo) {
      return res.status(403).json({ error: 'Demo administrator accounts cannot approve real company reserves.' });
    }
    try {
      const fundId = req.params.id;
      const decision = sanitizeText(req.body?.decision, 20).toUpperCase();
      const notes = sanitizeText(req.body?.notes, 1000);
      const rejectionReason = sanitizeText(req.body?.rejectionReason, 1000);
      const nowSql = toSqlDateTime();

      if (!['APPROVE', 'REJECT'].includes(decision)) {
        return res.status(400).json({ error: "Decision must be 'APPROVE' or 'REJECT'." });
      }
      if (decision === 'REJECT' && rejectionReason.length < 5) {
        return res.status(400).json({ error: 'A clear rejection reason (minimum 5 characters) is required.' });
      }

      await db.transaction(async (trx) => {
        const fund = await trx.queryOne<any>('SELECT * FROM company_funds WHERE id = ? FOR UPDATE', [fundId]);
        if (!fund) {
          throw Object.assign(new Error('Company funding allocation not found.'), { statusCode: 404 });
        }
        if (fund.status !== 'PENDING_APPROVAL') {
          throw Object.assign(
            new Error(`Allocation '${fund.fund_reference || fund.id}' cannot be approved from '${fund.status}' status.`),
            { statusCode: 409 }
          );
        }
        if (!fund.verified_by) {
          throw Object.assign(
            new Error('Allocation must complete independent evidence verification before activation approval.'),
            { statusCode: 409 }
          );
        }
        if (fund.created_by === req.user.id || fund.submitted_by === req.user.id) {
          throw Object.assign(
            new Error('Separation of duties violation: the submitter/creator cannot approve their own funding allocation.'),
            { statusCode: 403, code: 'SEPARATION_OF_DUTIES_VIOLATION' }
          );
        }
        if (fund.verified_by === req.user.id) {
          throw Object.assign(
            new Error('Separation of duties violation: the same administrator who verified evidence cannot complete final activation approval.'),
            { statusCode: 403, code: 'SEPARATION_OF_DUTIES_VIOLATION' }
          );
        }

        if (decision === 'APPROVE') {
          const actCurrencyCheck = String(fund.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
          if (!isOperationalCurrency(actCurrencyCheck)) {
            throw Object.assign(
              new Error(
                `Company allocation '${fund.fund_reference || fund.id}' is denominated in legacy currency ${actCurrencyCheck}. Only USD allocations may be activated.`
              ),
              { statusCode: 409, code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED' }
            );
          }
          const allocated = Number(fund.allocated_amount || 0);
          const remaining = Number(fund.remaining_amount || 0);
          const reserved = Number(fund.reserved_amount || 0);
          const spent = Number(fund.spent_amount || 0);
          const released = Number(fund.released_amount || 0);
          const nextStatus: CompanyFundStatus = remaining > 0 ? 'ACTIVE' : 'DEPLETED';

          await trx.execute(
            `UPDATE company_funds
             SET status = ?,
                 approved_by = ?,
                 approved_at = ?,
                 approval_notes = ?,
                 updated_by = ?,
                 updated_at = ?
             WHERE id = ?`,
            [
              nextStatus,
              req.user.id,
              nowSql,
              notes || 'Final activation approved under multi-admin financial control.',
              req.user.id,
              nowSql,
              fundId,
            ]
          );

          const actCurrency = String(fund.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
          await insertFundTransactionInTrx(trx, {
            fundId,
            transactionReference: generateLedgerReference('CFA'),
            transactionType: 'ALLOCATION_ACTIVATED',
            amount: allocated,
            currency: actCurrency,
            availableBefore: remaining,
            availableAfter: remaining,
            reservedBefore: reserved,
            reservedAfter: reserved,
            spentBefore: spent,
            spentAfter: spent,
            releasedBefore: released,
            releasedAfter: released,
            actorId: req.user.id,
            notes: notes || `Allocation authorized and activated (${formatCurrency(allocated, actCurrency)}).`,
            evidenceReference: fund.evidence_reference,
            metadata: { verifiedBy: fund.verified_by, submittedBy: fund.submitted_by },
            idempotencyKey: `CF-ACT-${fundId}`,
            createdAt: nowSql,
          });

          await insertFundEventInTrx(trx, {
            fundId,
            eventType: 'ACTIVATED',
            fromStatus: 'PENDING_APPROVAL',
            toStatus: nextStatus,
            actorId: req.user.id,
            actorRole: req.user.roles?.[0] || 'ROLE_SUPER_ADMIN',
            notes: notes || 'Final activation approved. Allocation is now ACTIVE for company task budgets.',
            evidenceReference: fund.evidence_reference,
            createdAt: nowSql,
          });
        } else {
          await trx.execute(
            `UPDATE company_funds
             SET status = 'REJECTED',
                 rejected_by = ?,
                 rejected_at = ?,
                 rejection_reason = ?,
                 updated_by = ?,
                 updated_at = ?
             WHERE id = ?`,
            [req.user.id, nowSql, rejectionReason, req.user.id, nowSql, fundId]
          );

          await insertFundEventInTrx(trx, {
            fundId,
            eventType: 'APPROVAL_REJECTED',
            fromStatus: 'PENDING_APPROVAL',
            toStatus: 'REJECTED',
            actorId: req.user.id,
            actorRole: req.user.roles?.[0] || 'ROLE_SUPER_ADMIN',
            notes: rejectionReason,
            evidenceReference: fund.evidence_reference,
            createdAt: nowSql,
          });
        }
      });

      await logAudit(
        req.user.id,
        decision === 'APPROVE' ? 'COMPANY_FUND_ACTIVATED' : 'COMPANY_FUND_APPROVAL_REJECTED',
        'COMPANY_FUND',
        fundId,
        { decision, notes, rejectionReason }
      );

      const updated = await getEnrichedFundById(fundId);
      res.json({
        success: true,
        allocation: updated,
        message:
          decision === 'APPROVE'
            ? `Allocation ${updated?.fund_reference || fundId} is now ACTIVE and eligible to fund company tasks.`
            : 'Funding allocation rejected at final approval.',
      });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
    }
  });

  // 8. Governance Status Control: SUSPEND / REACTIVATE / CLOSE
  router.post('/admin/company-funds/:id/status', ...requireFundingApprove, async (req: AuthRequest, res: Response) => {
    if (req.user?.isDemo) {
      return res.status(403).json({ error: 'Demo administrator accounts cannot change real company reserve statuses.' });
    }
    try {
      const fundId = req.params.id;
      const action = sanitizeText(req.body?.action, 20).toUpperCase();
      const reason = sanitizeText(req.body?.reason, 1000);
      const nowSql = toSqlDateTime();

      if (!['SUSPEND', 'REACTIVATE', 'CLOSE'].includes(action)) {
        return res.status(400).json({ error: "Action must be 'SUSPEND', 'REACTIVATE', or 'CLOSE'." });
      }
      if (reason.length < 5) {
        return res.status(400).json({ error: 'A clear governance reason (minimum 5 characters) is required.' });
      }

      await db.transaction(async (trx) => {
        const fund = await trx.queryOne<any>('SELECT * FROM company_funds WHERE id = ? FOR UPDATE', [fundId]);
        if (!fund) {
          throw Object.assign(new Error('Company funding allocation not found.'), { statusCode: 404 });
        }

        if (action === 'SUSPEND') {
          if (!['ACTIVE', 'DEPLETED'].includes(fund.status)) {
            throw Object.assign(
              new Error(`Only ACTIVE or DEPLETED allocations can be suspended (current status: '${fund.status}').`),
              { statusCode: 409 }
            );
          }

          await trx.execute(
            `UPDATE company_funds
             SET status = 'SUSPENDED',
                 suspended_by = ?,
                 suspended_at = ?,
                 suspension_reason = ?,
                 updated_by = ?,
                 updated_at = ?
             WHERE id = ?`,
            [req.user.id, nowSql, reason, req.user.id, nowSql, fundId]
          );

          await insertFundEventInTrx(trx, {
            fundId,
            eventType: 'SUSPENDED',
            fromStatus: fund.status,
            toStatus: 'SUSPENDED',
            actorId: req.user.id,
            actorRole: req.user.roles?.[0] || 'ROLE_FINANCE_ADMIN',
            notes: reason,
            createdAt: nowSql,
          });
        } else if (action === 'REACTIVATE') {
          if (fund.status !== 'SUSPENDED') {
            throw Object.assign(
              new Error(`Only SUSPENDED allocations can be reactivated (current status: '${fund.status}').`),
              { statusCode: 409 }
            );
          }
          const reactCur = String(fund.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
          if (!isOperationalCurrency(reactCur)) {
            throw Object.assign(
              new Error(
                `Company allocation '${fund.fund_reference || fund.id}' is denominated in legacy currency ${reactCur}. Non-USD reserves cannot be reactivated for operational use.`
              ),
              { statusCode: 409, code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED' }
            );
          }
          if (!fund.verified_by || !fund.approved_by) {
            throw Object.assign(
              new Error('Cannot reactivate an allocation that has not been independently verified and approved.'),
              { statusCode: 409 }
            );
          }
          const nextStatus: CompanyFundStatus = Number(fund.remaining_amount || 0) > 0 ? 'ACTIVE' : 'DEPLETED';

          await trx.execute(
            `UPDATE company_funds
             SET status = ?,
                 updated_by = ?,
                 updated_at = ?
             WHERE id = ?`,
            [nextStatus, req.user.id, nowSql, fundId]
          );

          await insertFundEventInTrx(trx, {
            fundId,
            eventType: 'REACTIVATED',
            fromStatus: 'SUSPENDED',
            toStatus: nextStatus,
            actorId: req.user.id,
            actorRole: req.user.roles?.[0] || 'ROLE_FINANCE_ADMIN',
            notes: reason,
            createdAt: nowSql,
          });
        } else if (action === 'CLOSE') {
          if (!['ACTIVE', 'DEPLETED', 'SUSPENDED'].includes(fund.status)) {
            throw Object.assign(
              new Error(`Allocation in '${fund.status}' status cannot be closed.`),
              { statusCode: 409 }
            );
          }
          const closeCur = String(fund.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
          const reserved = Number(fund.reserved_amount || 0);
          if (reserved > 0) {
            throw Object.assign(
              new Error(
                `Cannot close allocation while ${formatCurrency(reserved, closeCur)} remains reserved in active tasks. Complete or cancel linked tasks first.`
              ),
              { statusCode: 409 }
            );
          }

          const remaining = Number(fund.remaining_amount || 0);
          const spent = Number(fund.spent_amount || 0);
          const released = Number(fund.released_amount || 0);
          const adjustedBefore = Number(fund.adjusted_amount || 0);
          const adjustedAfter = adjustedBefore + remaining;

          await trx.execute(
            `UPDATE company_funds
             SET status = 'CLOSED',
                 remaining_amount = 0,
                 adjusted_amount = ?,
                 closed_by = ?,
                 closed_at = ?,
                 closure_reason = ?,
                 updated_by = ?,
                 updated_at = ?
             WHERE id = ?`,
            [adjustedAfter, req.user.id, nowSql, reason, req.user.id, nowSql, fundId]
          );

          if (remaining > 0) {
            await insertFundTransactionInTrx(trx, {
              fundId,
              transactionReference: generateLedgerReference('CFC'),
              transactionType: 'CLOSURE_ADJUSTMENT',
              amount: remaining,
              currency: closeCur,
              availableBefore: remaining,
              availableAfter: 0,
              reservedBefore: 0,
              reservedAfter: 0,
              spentBefore: spent,
              spentAfter: spent,
              releasedBefore: released,
              releasedAfter: released,
              actorId: req.user.id,
              notes: `Closed allocation and swept unused ${formatCurrency(remaining, closeCur)} out of active task reserve: ${reason}`,
              metadata: { previousStatus: fund.status, adjustedAfter },
              idempotencyKey: `CF-CLS-${fundId}`,
              createdAt: nowSql,
            });
          }

          await insertFundEventInTrx(trx, {
            fundId,
            eventType: 'CLOSED',
            fromStatus: fund.status,
            toStatus: 'CLOSED',
            actorId: req.user.id,
            actorRole: req.user.roles?.[0] || 'ROLE_FINANCE_ADMIN',
            notes: reason,
            metadata: { unusedClosedOutRwf: remaining },
            createdAt: nowSql,
          });
        }
      });

      await logAudit(req.user.id, `COMPANY_FUND_${action}`, 'COMPANY_FUND', fundId, { reason });
      const updated = await getEnrichedFundById(fundId);
      res.json({
        success: true,
        allocation: updated,
        message: `Company funding allocation status updated to ${updated?.status}.`,
      });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  return router;
}
