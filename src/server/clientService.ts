/**
 * AURUM — Phase 1: External Client Accounts & Prepaid Funding Architecture
 *
 * Implements:
 * - External Client Onboarding, Profile Management & Admin Verification Lifecycle
 * - Strict Role Separation (ROLE_CLIENT only; never member or admin escalation)
 * - Strictly Isolated Prepaid Funding Ledger (`client_funding_accounts` + immutable `client_funding_transactions`)
 * - MariaDB/InnoDB Row-Level Locking (`SELECT ... FOR UPDATE`) & Atomic Integer RWF Accounting
 * - Negative-Balance Prevention & Idempotency Enforcement
 * - PesaPal v3 Client Deposit Initiation & Authoritative Transaction Status Verification
 * - Admin Client Governance, Ledger Reconciliation & Audited Adjustments
 */

import crypto from 'node:crypto';
import express, { Request, Response, NextFunction } from 'express';
import {
  db,
  IDatabaseExecutor,
  hashPassword,
  verifyPassword,
  generateId,
  logAudit,
  toSqlDateTime,
} from './db.ts';
import { isPesapalEnabled, pesapalAdapter } from './pesapalAdapter.ts';
import { getFailClosedSecurityFlags } from './runtimeConfig.ts';
import { MARKET_CONFIG, resolveCountryIso2, assertOperationalCurrency, formatCurrency, isOperationalCurrency } from '../config/market.ts';
import {
  attributeReferralOnRegistrationInTrx,
  extractClientRequestMeta,
  syncClientReferralEligibilityInTrx,
} from './referralService.ts';
import { normalizeServerLanguage } from './i18n.ts';
import {
  requireAllPermissions,
  requireAnyPermission,
  requirePermission,
  resolveUserRbacContext,
} from './rbacService.ts';
import { validatePasswordComplexity } from './routes.ts';
import {
  buildIdempotencyConflictError,
  canonicalizeJson,
  claimOrVerifyIdempotencyKeyInTrx,
  computeCanonicalPayloadHash,
  resolveRequestIdempotencyKey,
  timingSafeEqualHex,
} from './idempotency.ts';

export type ClientAccountStatus = 'PENDING_VERIFICATION' | 'ACTIVE' | 'SUSPENDED' | 'REJECTED';
export type ClientVerificationStatus = 'UNVERIFIED' | 'PENDING' | 'VERIFIED' | 'REJECTED';
export type ClientFundingTxType =
  | 'CLIENT_DEPOSIT'
  | 'TASK_BUDGET_RESERVATION'
  | 'TASK_BUDGET_RELEASE'
  | 'TASK_BUDGET_REFUND'
  | 'TASK_BUDGET_SPEND'
  | 'ADMIN_ADJUSTMENT';

export interface AuthRequest extends Request {
  user?: any;
}

export interface ClientFundingTxInput {
  clientId: string;
  transactionType: ClientFundingTxType;
  amount: number;
  currency?: string;
  transactionReference?: string;
  providerReference?: string | null;
  idempotencyKey: string;
  actorId?: string | null;
  reason?: string | null;
  metadata?: Record<string, unknown>;
  verifiedAt?: string | null;
}

export interface ClientDepositConfirmationResult {
  statusData: Awaited<ReturnType<typeof pesapalAdapter.getTransactionStatus>>;
  depositRecordStatus: 'PENDING' | 'SUCCESSFUL' | 'FAILED' | 'REFUNDED';
  depositCredited: boolean;
  alreadyProcessed: boolean;
  found: boolean;
  rejected: boolean;
  forbidden: boolean;
  rejectionReason?: string;
  depositId?: string;
  clientId?: string;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_DEPOSIT_USD_CENTS = 100; // $1.00 USD
const MAX_DEPOSIT_USD_CENTS = 50_000_000; // $500,000.00 USD

function sanitizeText(val: unknown, maxLen: number = 500): string {
  if (typeof val !== 'string') return '';
  return val
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

// ----------------------------------------------------------------------------
// FINANCIAL LEDGER ENGINE (ATOMIC, IDEMPOTENT, NON-NEGATIVE, ROW-LOCKED)
// ----------------------------------------------------------------------------

export async function applyClientFundingTransactionInTrx(
  trx: IDatabaseExecutor,
  input: ClientFundingTxInput
): Promise<{
  idempotentReplay: boolean;
  transaction: any;
  fundingAccount: any;
}> {
  const requestedCurrency = input.currency ? String(input.currency).trim().toUpperCase() : null;
  if (
    requestedCurrency &&
    ['CLIENT_DEPOSIT', 'TASK_BUDGET_RESERVATION', 'ADMIN_ADJUSTMENT'].includes(input.transactionType)
  ) {
    assertOperationalCurrency(requestedCurrency, `client ${input.transactionType.toLowerCase()}`);
  } else if (requestedCurrency && !isOperationalCurrency(requestedCurrency) && !MARKET_CONFIG.legacyCurrencies.includes(requestedCurrency as any)) {
    throw Object.assign(
      new Error(`Unsupported currency '${requestedCurrency}'. AURUM operates exclusively in USD.`),
      { statusCode: 400 }
    );
  }

  const amount = Number(input.amount);
  if (!Number.isSafeInteger(amount)) {
    throw Object.assign(new Error('Transaction amount must be a valid integer value.'), { statusCode: 400 });
  }

  if (input.transactionType === 'ADMIN_ADJUSTMENT') {
    if (amount === 0) {
      throw Object.assign(new Error('Adjustment amount must be non-zero.'), { statusCode: 400 });
    }
  } else if (amount <= 0) {
    throw Object.assign(new Error('Transaction amount must be strictly positive.'), { statusCode: 400 });
  }

  // 1. Lock funding account row first to serialize concurrent operations for this client
  const account = await trx.queryOne<any>(
    'SELECT * FROM client_funding_accounts WHERE client_id = ? FOR UPDATE',
    [input.clientId]
  );

  if (!account) {
    throw Object.assign(new Error(`Client funding account not found for client '${input.clientId}'.`), {
      statusCode: 404,
    });
  }

  const accountCurrency = String(account.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
  const currency = requestedCurrency || accountCurrency;
  if (['CLIENT_DEPOSIT', 'TASK_BUDGET_RESERVATION', 'ADMIN_ADJUSTMENT'].includes(input.transactionType)) {
    assertOperationalCurrency(accountCurrency, `client ${input.transactionType.toLowerCase()}`);
  }
  if (currency !== accountCurrency) {
    throw Object.assign(
      new Error(`Currency mismatch: transaction currency '${currency}' does not match client funding account currency '${accountCurrency}'.`),
      { statusCode: 400 }
    );
  }

  // 2. Claim & verify canonical idempotency key inside the locked transaction
  const txTaskId = (input.metadata as any)?.taskId ? String((input.metadata as any).taskId) : null;
  const txSubmissionId = (input.metadata as any)?.submissionId ? String((input.metadata as any).submissionId) : null;
  const normalizedExtProviderRef = input.providerReference ? String(input.providerReference).trim() : null;
  const normalizedReason = input.reason ? String(input.reason) : null;
  const payloadHash = computeCanonicalPayloadHash({
    ownerId: String(input.clientId),
    fundingAccountId: String(account.id),
    operationType: `CLIENT_FUNDING:${input.transactionType}`,
    amount,
    currency,
    providerReference: normalizedExtProviderRef,
    taskId: txTaskId,
    submissionId: txSubmissionId,
    reason: normalizedReason,
    metadata: input.metadata || null,
  });

  const existingKeyRecord = await trx.queryOne<any>(
    'SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
    [input.idempotencyKey]
  );

  if (!existingKeyRecord) {
    const legacyTx = await trx.queryOne<any>(
      'SELECT * FROM client_funding_transactions WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
      [input.idempotencyKey]
    );
    if (legacyTx) {
      let parsedMeta: Record<string, unknown> = {};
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
      const legacyProviderRef = legacyTx.provider_reference ? String(legacyTx.provider_reference).trim() : null;
      const legacyReason = legacyTx.reason ? String(legacyTx.reason) : null;
      const ownerMatch = String(legacyTx.client_id) === String(input.clientId);
      const acctMatch = String(legacyTx.funding_account_id) === String(account.id);
      const typeMatch = String(legacyTx.transaction_type || '').toUpperCase() === String(input.transactionType).toUpperCase();
      const amountMatch = Number(legacyTx.amount) === amount;
      const currencyMatch = String(legacyTx.currency || '').toUpperCase() === currency;
      const providerMatch = legacyProviderRef === normalizedExtProviderRef;
      const reasonMatch = legacyReason === normalizedReason;
      const metaMatch =
        JSON.stringify(canonicalizeJson(parsedMeta)) === JSON.stringify(canonicalizeJson(input.metadata || {}));
      const hashMatch =
        !legacyTx.idempotency_payload_hash || timingSafeEqualHex(legacyTx.idempotency_payload_hash, payloadHash);
      if (!ownerMatch || !acctMatch || !typeMatch || !amountMatch || !currencyMatch || !providerMatch || !reasonMatch || !metaMatch || !hashMatch) {
        throw buildIdempotencyConflictError();
      }
      return {
        idempotentReplay: true,
        transaction: legacyTx,
        fundingAccount: account,
      };
    }
  }

  const { claimed } = await claimOrVerifyIdempotencyKeyInTrx(trx, {
    idempotencyKey: input.idempotencyKey,
    ownerId: String(input.clientId),
    operationType: `CLIENT_FUNDING:${input.transactionType}`,
    amount,
    currency,
    referenceType: txTaskId ? 'TASK' : 'CLIENT_FUNDING_ACCOUNT',
    referenceId: txTaskId || account.id,
    payloadHash,
  });

  const existingTx = await trx.queryOne<any>(
    'SELECT * FROM client_funding_transactions WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
    [input.idempotencyKey]
  );

  if (!claimed || existingTx) {
    if (!existingTx) {
      throw buildIdempotencyConflictError();
    }
    const ownerMatch = String(existingTx.client_id) === String(input.clientId);
    const typeMatch = String(existingTx.transaction_type || '').toUpperCase() === String(input.transactionType).toUpperCase();
    const amountMatch = Number(existingTx.amount) === amount;
    const currencyMatch = String(existingTx.currency || '').toUpperCase() === currency;
    const hashMatch =
      Boolean(existingTx.idempotency_payload_hash) && timingSafeEqualHex(existingTx.idempotency_payload_hash, payloadHash);
    if (!ownerMatch || !typeMatch || !amountMatch || !currencyMatch || !hashMatch) {
      throw buildIdempotencyConflictError();
    }
    return {
      idempotentReplay: true,
      transaction: existingTx,
      fundingAccount: account,
    };
  }

  const balanceBefore = Number(account.available_balance || 0);
  const reservedBefore = Number(account.reserved_task_budget || 0);
  let totalVerifiedDeposits = Number(account.total_verified_deposits || 0);
  let availableBalance = balanceBefore;
  let reservedTaskBudget = reservedBefore;
  let spentTaskBudget = Number(account.spent_task_budget || 0);
  let refundedFunds = Number(account.refunded_funds || 0);

  switch (input.transactionType) {
    case 'CLIENT_DEPOSIT': {
      totalVerifiedDeposits += amount;
      availableBalance += amount;
      break;
    }
    case 'TASK_BUDGET_RESERVATION': {
      if (availableBalance < amount) {
        throw Object.assign(
          new Error(
            `Insufficient available client funding balance (${formatCurrency(availableBalance, currency)} available, ${formatCurrency(amount, currency)} required).`
          ),
          { statusCode: 400 }
        );
      }
      availableBalance -= amount;
      reservedTaskBudget += amount;
      break;
    }
    case 'TASK_BUDGET_RELEASE': {
      if (reservedTaskBudget < amount) {
        throw Object.assign(
          new Error(
            `Insufficient reserved task budget to release (${formatCurrency(reservedTaskBudget, currency)} reserved, ${formatCurrency(amount, currency)} requested).`
          ),
          { statusCode: 400 }
        );
      }
      reservedTaskBudget -= amount;
      availableBalance += amount;
      break;
    }
    case 'TASK_BUDGET_REFUND': {
      if (reservedTaskBudget < amount) {
        throw Object.assign(
          new Error(
            `Insufficient reserved task budget to refund (${formatCurrency(reservedTaskBudget, currency)} reserved, ${formatCurrency(amount, currency)} requested).`
          ),
          { statusCode: 400 }
        );
      }
      reservedTaskBudget -= amount;
      availableBalance += amount;
      refundedFunds += amount;
      break;
    }
    case 'TASK_BUDGET_SPEND': {
      if (reservedTaskBudget < amount) {
        throw Object.assign(
          new Error(
            `Insufficient reserved task budget to spend (${formatCurrency(reservedTaskBudget, currency)} reserved, ${formatCurrency(amount, currency)} requested).`
          ),
          { statusCode: 400 }
        );
      }
      reservedTaskBudget -= amount;
      spentTaskBudget += amount;
      break;
    }
    case 'ADMIN_ADJUSTMENT': {
      if (availableBalance + amount < 0) {
        throw Object.assign(
          new Error(
            `Adjustment rejected: resulting available balance cannot be negative (current ${formatCurrency(availableBalance, currency)}, adjustment ${formatCurrency(amount, currency)}).`
          ),
          { statusCode: 400 }
        );
      }
      availableBalance += amount;
      break;
    }
    default: {
      throw Object.assign(new Error(`Unsupported transaction type: ${input.transactionType}`), { statusCode: 400 });
    }
  }

  if (
    availableBalance < 0 ||
    reservedTaskBudget < 0 ||
    spentTaskBudget < 0 ||
    totalVerifiedDeposits < 0 ||
    refundedFunds < 0
  ) {
    throw Object.assign(new Error('Financial invariant violation: negative client funding balance prevented.'), {
      statusCode: 400,
    });
  }

  const nowSql = toSqlDateTime();
  const updateRes = await trx.execute(
    `UPDATE client_funding_accounts
     SET total_verified_deposits = ?,
         available_balance = ?,
         reserved_task_budget = ?,
         spent_task_budget = ?,
         refunded_funds = ?,
         updated_at = ?
     WHERE id = ? AND available_balance = ? AND reserved_task_budget = ?`,
    [
      totalVerifiedDeposits,
      availableBalance,
      reservedTaskBudget,
      spentTaskBudget,
      refundedFunds,
      nowSql,
      account.id,
      balanceBefore,
      reservedBefore,
    ]
  );

  if (updateRes.changes !== 1) {
    throw Object.assign(new Error('Concurrent balance modification detected. Please retry.'), { statusCode: 409 });
  }

  const txId = generateId('cft');
  const txRef = input.transactionReference || generateId('cftref');
  const verifiedAtSql = input.verifiedAt === undefined ? nowSql : input.verifiedAt;
  const metadataStr = JSON.stringify(input.metadata || {});

  await trx.execute(
    `INSERT INTO client_funding_transactions (
      id, client_id, funding_account_id, transaction_reference, transaction_type,
      amount, currency, balance_before, balance_after, status,
      provider_reference, idempotency_key, idempotency_payload_hash, actor_id, reason, metadata_json, verified_at, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'COMPLETED', ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      txId,
      input.clientId,
      account.id,
      txRef,
      input.transactionType,
      amount,
      currency,
      balanceBefore,
      availableBalance,
      input.providerReference || null,
      input.idempotencyKey,
      payloadHash,
      input.actorId || null,
      input.reason || null,
      metadataStr,
      verifiedAtSql,
      nowSql,
    ]
  );

  const insertedTx = await trx.queryOne<any>('SELECT * FROM client_funding_transactions WHERE id = ?', [txId]);
  const updatedAccount = await trx.queryOne<any>('SELECT * FROM client_funding_accounts WHERE id = ?', [account.id]);

  return {
    idempotentReplay: false,
    transaction: insertedTx,
    fundingAccount: updatedAccount,
  };
}

export async function applyClientFundingTransaction(input: ClientFundingTxInput) {
  return db.transaction((trx) => applyClientFundingTransactionInTrx(trx, input));
}

export interface ClientFundingLedgerVerification {
  clientId: string;
  fundingAccountId: string;
  isBalanced: boolean;
  discrepancies: string[];
  stored: {
    total_verified_deposits: number;
    available_balance: number;
    reserved_task_budget: number;
    spent_task_budget: number;
    refunded_funds: number;
  };
  computed: {
    total_verified_deposits: number;
    available_balance: number;
    reserved_task_budget: number;
    spent_task_budget: number;
    refunded_funds: number;
    admin_adjustments_net: number;
  };
  successfulDepositsTotal: number;
}

export async function verifyClientFundingLedgerInvariants(
  clientId: string,
  executor: IDatabaseExecutor = db
): Promise<ClientFundingLedgerVerification> {
  const account = await executor.queryOne<any>(
    'SELECT * FROM client_funding_accounts WHERE client_id = ?',
    [clientId]
  );
  if (!account) {
    throw new Error(`Client funding account not found for client '${clientId}'`);
  }

  const txs = await executor.queryAll<any>(
    `SELECT transaction_type, amount, status
     FROM client_funding_transactions
     WHERE client_id = ? AND status = 'COMPLETED'`,
    [clientId]
  );

  const depositsRow = await executor.queryOne<any>(
    `SELECT COALESCE(SUM(amount), 0) AS total_success
     FROM client_deposits
     WHERE client_id = ? AND (status = 'SUCCESSFUL' OR (status = 'REFUNDED' AND verified_at IS NOT NULL))`,
    [clientId]
  );

  let deposits = 0;
  let reservations = 0;
  let releases = 0;
  let refunds = 0;
  let spends = 0;
  let adjustments = 0;

  for (const tx of txs) {
    const amt = Number(tx.amount || 0);
    switch (tx.transaction_type) {
      case 'CLIENT_DEPOSIT':
        deposits += amt;
        break;
      case 'TASK_BUDGET_RESERVATION':
        reservations += amt;
        break;
      case 'TASK_BUDGET_RELEASE':
        releases += amt;
        break;
      case 'TASK_BUDGET_REFUND':
        refunds += amt;
        break;
      case 'TASK_BUDGET_SPEND':
        spends += amt;
        break;
      case 'ADMIN_ADJUSTMENT':
        adjustments += amt;
        break;
    }
  }

  const computedAvailable = deposits - reservations + releases + refunds + adjustments;
  const computedReserved = reservations - releases - refunds - spends;
  const computedSpent = spends;
  const computedTotalDeposits = deposits;
  const computedRefunded = refunds;

  const stored = {
    total_verified_deposits: Number(account.total_verified_deposits || 0),
    available_balance: Number(account.available_balance || 0),
    reserved_task_budget: Number(account.reserved_task_budget || 0),
    spent_task_budget: Number(account.spent_task_budget || 0),
    refunded_funds: Number(account.refunded_funds || 0),
  };

  const successfulDepositsTotal = Number(depositsRow?.total_success || 0);
  const discrepancies: string[] = [];

  if (stored.available_balance < 0) discrepancies.push('Negative available_balance');
  if (stored.reserved_task_budget < 0) discrepancies.push('Negative reserved_task_budget');
  if (stored.spent_task_budget < 0) discrepancies.push('Negative spent_task_budget');
  if (stored.total_verified_deposits !== computedTotalDeposits) {
    discrepancies.push(`total_verified_deposits mismatch: stored=${stored.total_verified_deposits}, ledger=${computedTotalDeposits}`);
  }
  if (stored.available_balance !== computedAvailable) {
    discrepancies.push(`available_balance mismatch: stored=${stored.available_balance}, ledger=${computedAvailable}`);
  }
  if (stored.reserved_task_budget !== computedReserved) {
    discrepancies.push(`reserved_task_budget mismatch: stored=${stored.reserved_task_budget}, ledger=${computedReserved}`);
  }
  if (stored.spent_task_budget !== computedSpent) {
    discrepancies.push(`spent_task_budget mismatch: stored=${stored.spent_task_budget}, ledger=${computedSpent}`);
  }
  if (stored.refunded_funds !== computedRefunded) {
    discrepancies.push(`refunded_funds mismatch: stored=${stored.refunded_funds}, ledger=${computedRefunded}`);
  }
  if (stored.total_verified_deposits !== successfulDepositsTotal) {
    discrepancies.push(`client_deposits sum (${successfulDepositsTotal}) differs from account total_verified_deposits (${stored.total_verified_deposits})`);
  }

  return {
    clientId,
    fundingAccountId: account.id,
    isBalanced: discrepancies.length === 0,
    discrepancies,
    stored,
    computed: {
      total_verified_deposits: computedTotalDeposits,
      available_balance: computedAvailable,
      reserved_task_budget: computedReserved,
      spent_task_budget: computedSpent,
      refunded_funds: computedRefunded,
      admin_adjustments_net: adjustments,
    },
    successfulDepositsTotal,
  };
}

// ----------------------------------------------------------------------------
// PESAPAL CLIENT DEPOSIT CONFIRMATION (CONCURRENCY SAFE & IDEMPOTENT)
// ----------------------------------------------------------------------------

const inFlightClientDepositConfirmations = new Map<string, Promise<ClientDepositConfirmationResult>>();

async function executePesapalClientDepositConfirmation(
  orderTrackingId: string,
  merchantRef?: string,
  options?: { expectedUserId?: string; expectedClientId?: string }
): Promise<ClientDepositConfirmationResult> {
  if (!isPesapalEnabled()) {
    throw Object.assign(new Error('Pesapal payment gateway is temporarily unavailable.'), {
      statusCode: 503,
      code: 'PESAPAL_TEMPORARILY_UNAVAILABLE',
    });
  }
  const trackingKey = String(orderTrackingId || '').trim();
  const providedMerchantRef = merchantRef ? String(merchantRef).trim() : '';
  const statusData = await pesapalAdapter.getTransactionStatus(trackingKey);

  let depositCredited = false;
  let depositRecordStatus: 'PENDING' | 'SUCCESSFUL' | 'FAILED' | 'REFUNDED' = 'PENDING';
  let alreadyProcessed = false;
  let found = false;
  let rejected = false;
  let forbidden = false;
  let rejectionReason: string | undefined;
  let depositId: string | undefined;
  let clientId: string | undefined;
  let auditEvent: { actorId: string | null; action: string; details: Record<string, unknown> } | null = null;

  await db.transaction(async (trx) => {
    const existingDep = await trx.queryOne<any>(
      `SELECT d.*, ec.user_id AS client_user_id, ec.business_name, ec.account_status, ec.verification_status
       FROM client_deposits d
       JOIN external_clients ec ON d.client_id = ec.id
       WHERE d.provider_reference = ?
       LIMIT 1 FOR UPDATE`,
      [trackingKey]
    );

    if (!existingDep) {
      rejected = true;
      rejectionReason = `No client deposit record found for OrderTrackingId '${trackingKey}'.`;
      return;
    }

    found = true;
    depositId = existingDep.id;
    clientId = existingDep.client_id;
    depositRecordStatus = (existingDep.status || 'PENDING') as 'PENDING' | 'SUCCESSFUL' | 'FAILED' | 'REFUNDED';

    // 1. Strict Client Ownership Verification
    if (options?.expectedUserId && existingDep.client_user_id !== options.expectedUserId) {
      forbidden = true;
      rejected = true;
      rejectionReason = 'Access denied: this deposit does not belong to the authenticated client account.';
      return;
    }
    if (options?.expectedClientId && existingDep.client_id !== options.expectedClientId) {
      forbidden = true;
      rejected = true;
      rejectionReason = 'Access denied: client ownership mismatch on deposit verification.';
      return;
    }

    // 2. Verify authoritative OrderTrackingId returned by Pesapal matches queried trackingKey
    const remoteTrackingId = String(statusData.orderTrackingId || '').trim();
    if (!remoteTrackingId || remoteTrackingId !== trackingKey) {
      rejected = true;
      rejectionReason = `OrderTrackingId mismatch: expected '${trackingKey}', got '${remoteTrackingId || 'EMPTY'}'.`;
      if (existingDep.status === 'PENDING') {
        await trx.execute(
          `UPDATE client_deposits SET status = 'FAILED', failure_reason = ?, updated_at = ? WHERE id = ? AND status = 'PENDING'`,
          [rejectionReason, toSqlDateTime(), existingDep.id]
        );
        depositRecordStatus = 'FAILED';
      }
      auditEvent = {
        actorId: existingDep.client_user_id,
        action: 'CLIENT_DEPOSIT_VERIFICATION_MISMATCH',
        details: { depositId: existingDep.id, clientId: existingDep.client_id, trackingKey, remoteTrackingId, reason: rejectionReason },
      };
      return;
    }

    // 3. Verify optional query/IPN merchant reference matches transaction_reference
    if (providedMerchantRef && providedMerchantRef !== String(existingDep.transaction_reference).trim()) {
      rejected = true;
      rejectionReason = `Merchant reference mismatch on callback: expected '${existingDep.transaction_reference}', got '${providedMerchantRef}'.`;
      auditEvent = {
        actorId: existingDep.client_user_id,
        action: 'CLIENT_DEPOSIT_VERIFICATION_MISMATCH',
        details: {
          depositId: existingDep.id,
          clientId: existingDep.client_id,
          trackingKey,
          providedMerchantRef,
          expectedMerchantRef: existingDep.transaction_reference,
          reason: rejectionReason,
        },
      };
      return;
    }

    // 4. Verify authoritative merchant_reference returned by Pesapal matches transaction_reference
    const remoteMerchantRef = String(statusData.merchantReference || '').trim();
    if (!remoteMerchantRef || remoteMerchantRef !== String(existingDep.transaction_reference).trim()) {
      rejected = true;
      rejectionReason = `Merchant reference mismatch from Pesapal: expected '${existingDep.transaction_reference}', got '${remoteMerchantRef || 'EMPTY'}'.`;
      if (existingDep.status === 'PENDING') {
        await trx.execute(
          `UPDATE client_deposits SET status = 'FAILED', failure_reason = ?, updated_at = ? WHERE id = ? AND status = 'PENDING'`,
          [rejectionReason, toSqlDateTime(), existingDep.id]
        );
        depositRecordStatus = 'FAILED';
      }
      auditEvent = {
        actorId: existingDep.client_user_id,
        action: 'CLIENT_DEPOSIT_VERIFICATION_MISMATCH',
        details: {
          depositId: existingDep.id,
          clientId: existingDep.client_id,
          trackingKey,
          remoteMerchantRef,
          expectedMerchantRef: existingDep.transaction_reference,
          reason: rejectionReason,
        },
      };
      return;
    }

    // 5. Evaluate authoritative Pesapal status
    if (statusData.paymentStatus === 'COMPLETED') {
      const expectedAmount = Number(existingDep.amount);
      const paidAmount = Number(statusData.amount);
      const expectedCurrency = String(existingDep.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
      const paidCurrency = String(statusData.currency || '').trim().toUpperCase();

      if (!Number.isFinite(paidAmount) || paidAmount <= 0 || paidAmount !== expectedAmount) {
        rejected = true;
        rejectionReason = `Client deposit amount mismatch: expected ${expectedAmount} ${expectedCurrency}, got ${paidAmount}.`;
      } else if (!paidCurrency || paidCurrency !== expectedCurrency) {
        rejected = true;
        rejectionReason = `Client deposit currency mismatch: expected ${expectedCurrency}, got '${paidCurrency || 'EMPTY'}'.`;
      }

      if (rejected) {
        if (existingDep.status === 'PENDING') {
          await trx.execute(
            `UPDATE client_deposits SET status = 'FAILED', failure_reason = ?, updated_at = ? WHERE id = ? AND status = 'PENDING'`,
            [rejectionReason, toSqlDateTime(), existingDep.id]
          );
          depositRecordStatus = 'FAILED';
        }
        auditEvent = {
          actorId: existingDep.client_user_id,
          action: 'CLIENT_DEPOSIT_VERIFICATION_MISMATCH',
          details: {
            depositId: existingDep.id,
            clientId: existingDep.client_id,
            trackingKey,
            expectedAmount,
            paidAmount,
            expectedCurrency,
            paidCurrency,
            reason: rejectionReason,
          },
        };
        return;
      }

      if (existingDep.status === 'PENDING') {
        const nowSql = toSqlDateTime();
        const depUpdate = await trx.execute(
          `UPDATE client_deposits
           SET status = 'SUCCESSFUL',
               external_transaction_id = ?,
               verified_at = ?,
               paid_at = ?,
               updated_at = ?
           WHERE id = ? AND status = 'PENDING'`,
          [statusData.confirmationCode || trackingKey, nowSql, nowSql, nowSql, existingDep.id]
        );

        if (depUpdate.changes === 1) {
          await applyClientFundingTransactionInTrx(trx, {
            clientId: existingDep.client_id,
            transactionType: 'CLIENT_DEPOSIT',
            amount: expectedAmount,
            currency: expectedCurrency,
            transactionReference: existingDep.transaction_reference,
            providerReference: trackingKey,
            idempotencyKey: `CDEP-${existingDep.id}`,
            actorId: existingDep.client_user_id,
            reason: `Verified Pesapal client prepaid deposit (${statusData.confirmationCode || trackingKey})`,
            metadata: {
              depositId: existingDep.id,
              orderTrackingId: trackingKey,
              confirmationCode: statusData.confirmationCode,
              paymentMethod: statusData.paymentMethod || existingDep.payment_method,
              businessName: existingDep.business_name,
            },
            verifiedAt: nowSql,
          });

          await trx.execute(
            `INSERT INTO notifications (id, user_id, title, message, type)
             VALUES (?, ?, 'Prepaid Client Deposit Verified', ?, 'PAYMENT')`,
            [
              generateId('notif'),
              existingDep.client_user_id,
              `Your prepaid deposit of ${formatCurrency(expectedAmount, expectedCurrency)} (Ref: ${existingDep.transaction_reference}) has been verified via Pesapal and credited to your funding account.`,
            ]
          );

          depositRecordStatus = 'SUCCESSFUL';
          depositCredited = true;
          auditEvent = {
            actorId: existingDep.client_user_id,
            action: 'CLIENT_DEPOSIT_VERIFIED',
            details: {
              depositId: existingDep.id,
              clientId: existingDep.client_id,
              transactionReference: existingDep.transaction_reference,
              orderTrackingId: trackingKey,
              confirmationCode: statusData.confirmationCode,
              amount: expectedAmount,
              currency: expectedCurrency,
            },
          };
        } else {
          alreadyProcessed = true;
          depositRecordStatus = 'SUCCESSFUL';
          depositCredited = true;
        }
      } else if (existingDep.status === 'SUCCESSFUL') {
        alreadyProcessed = true;
        depositRecordStatus = 'SUCCESSFUL';
        depositCredited = true;
      } else {
        // Terminal FAILED or REFUNDED cannot be re-activated via replay
        alreadyProcessed = true;
        depositRecordStatus = existingDep.status;
        depositCredited = false;
      }
    } else if (statusData.paymentStatus === 'REVERSED') {
      const reversalReason = sanitizeText(
        statusData.paymentStatusDescription || statusData.message || 'Deposit reversed by Pesapal',
        400
      );
      if (existingDep.status === 'PENDING') {
        const revUpdate = await trx.execute(
          `UPDATE client_deposits
           SET status = 'REFUNDED', failure_reason = ?, updated_at = ?
           WHERE id = ? AND status = 'PENDING'`,
          [reversalReason, toSqlDateTime(), existingDep.id]
        );
        if (revUpdate.changes === 1) {
          depositRecordStatus = 'REFUNDED';
          auditEvent = {
            actorId: existingDep.client_user_id,
            action: 'CLIENT_DEPOSIT_REVERSED',
            details: { depositId: existingDep.id, clientId: existingDep.client_id, trackingKey, reason: reversalReason },
          };
        }
        depositCredited = false;
      } else if (existingDep.status === 'SUCCESSFUL') {
        const expectedAmount = Number(existingDep.amount);
        const lockedAccount = await trx.queryOne<any>(
          'SELECT available_balance FROM client_funding_accounts WHERE client_id = ? FOR UPDATE',
          [existingDep.client_id]
        );
        const availableNow = Number(lockedAccount?.available_balance || 0);
        if (availableNow >= expectedAmount) {
          const revUpdate = await trx.execute(
            `UPDATE client_deposits
             SET status = 'REFUNDED', failure_reason = ?, updated_at = ?
             WHERE id = ? AND status = 'SUCCESSFUL'`,
            [reversalReason, toSqlDateTime(), existingDep.id]
          );
          if (revUpdate.changes === 1) {
            await applyClientFundingTransactionInTrx(trx, {
              clientId: existingDep.client_id,
              transactionType: 'ADMIN_ADJUSTMENT',
              amount: -expectedAmount,
              currency: String(existingDep.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase(),
              transactionReference: `${existingDep.transaction_reference}_REV`,
              providerReference: trackingKey,
              idempotencyKey: `CDEP-REV-${existingDep.id}`,
              actorId: existingDep.client_user_id,
              reason: `Authoritative PesaPal payment reversal/refund: ${reversalReason}`,
              metadata: {
                depositId: existingDep.id,
                orderTrackingId: trackingKey,
                reversalReason,
              },
              verifiedAt: toSqlDateTime(),
            });
            const revCurrency = String(existingDep.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
            await trx.execute(
              `INSERT INTO notifications (id, user_id, title, message, type)
               VALUES (?, ?, 'Prepaid Deposit Reversed by Provider', ?, 'WARNING')`,
              [
                generateId('notif'),
                existingDep.client_user_id,
                `Your prepaid deposit of ${formatCurrency(expectedAmount, revCurrency)} (Ref: ${existingDep.transaction_reference}) was reversed by PesaPal and debited from your available funding balance.`,
              ]
            );
            depositRecordStatus = 'REFUNDED';
            auditEvent = {
              actorId: existingDep.client_user_id,
              action: 'CLIENT_DEPOSIT_SETTLED_REVERSED',
              details: {
                depositId: existingDep.id,
                clientId: existingDep.client_id,
                trackingKey,
                amount: expectedAmount,
                reason: reversalReason,
              },
            };
          }
          depositCredited = false;
        } else {
          // Funds already reserved/spent: prevent negative balance, suspend client, flag for admin resolution
          await trx.execute(
            `UPDATE external_clients SET account_status = 'SUSPENDED', updated_at = ? WHERE id = ?`,
            [toSqlDateTime(), existingDep.client_id]
          );
          await trx.execute(
            `INSERT INTO notifications (id, user_id, title, message, type)
             VALUES (?, ?, 'Deposit Reversal Requires Compliance Review', ?, 'WARNING')`,
            [
              generateId('notif'),
              existingDep.client_user_id,
              `Deposit ${existingDep.transaction_reference} was reversed by PesaPal after funds were allocated. Your client account has been paused pending administrator reconciliation.`,
            ]
          );
          depositRecordStatus = existingDep.status;
          depositCredited = false;
          auditEvent = {
            actorId: existingDep.client_user_id,
            action: 'CLIENT_DEPOSIT_REVERSAL_REQUIRES_ADMIN_REVIEW',
            details: {
              depositId: existingDep.id,
              clientId: existingDep.client_id,
              trackingKey,
              expectedAmount,
              availableNow,
              reason: reversalReason,
            },
          };
        }
      } else {
        alreadyProcessed = true;
        depositRecordStatus = existingDep.status;
        depositCredited = false;
      }
    } else if (statusData.paymentStatus === 'FAILED') {
      const failReason = statusData.paymentStatusDescription || statusData.message || 'Deposit payment failed';
      if (existingDep.status === 'PENDING') {
        await trx.execute(
          `UPDATE client_deposits
           SET status = 'FAILED', failure_reason = ?, updated_at = ?
           WHERE id = ? AND status = 'PENDING'`,
          [failReason, toSqlDateTime(), existingDep.id]
        );
        depositRecordStatus = 'FAILED';
        auditEvent = {
          actorId: existingDep.client_user_id,
          action: 'CLIENT_DEPOSIT_FAILED',
          details: { depositId: existingDep.id, clientId: existingDep.client_id, trackingKey, reason: failReason },
        };
      } else {
        alreadyProcessed = true;
        depositRecordStatus = existingDep.status;
      }
      depositCredited = existingDep.status === 'SUCCESSFUL';
    } else {
      // PENDING: leave untouched, do not credit balance
      depositRecordStatus = existingDep.status;
      depositCredited = existingDep.status === 'SUCCESSFUL';
    }
  });

  if (auditEvent) {
    const evt = auditEvent as { actorId: string | null; action: string; details: Record<string, unknown> };
    await logAudit(evt.actorId, evt.action, 'CLIENT_DEPOSIT', trackingKey, evt.details);
  }

  return {
    statusData,
    depositRecordStatus,
    depositCredited,
    alreadyProcessed,
    found,
    rejected,
    forbidden,
    rejectionReason,
    depositId,
    clientId,
  };
}

export async function processPesapalClientDepositConfirmation(
  orderTrackingId: string,
  merchantRef?: string,
  options?: { expectedUserId?: string; expectedClientId?: string }
): Promise<ClientDepositConfirmationResult> {
  const lockKey = `cdep:${String(orderTrackingId || '').trim() || 'EMPTY'}`;
  const previous = inFlightClientDepositConfirmations.get(lockKey) || Promise.resolve(null as any);
  const currentPromise = previous
    .catch(() => null)
    .then(() => executePesapalClientDepositConfirmation(orderTrackingId, merchantRef, options));

  inFlightClientDepositConfirmations.set(lockKey, currentPromise);
  try {
    return await currentPromise;
  } finally {
    if (inFlightClientDepositConfirmations.get(lockKey) === currentPromise) {
      inFlightClientDepositConfirmations.delete(lockKey);
    }
  }
}

// ----------------------------------------------------------------------------
// EXPRESS ROUTER FOR PHASE 1 CLIENT PORTAL & ADMIN CLIENT GOVERNANCE
// ----------------------------------------------------------------------------

interface ClientRouterDeps {
  authRateLimiter: (req: Request, res: Response, next: NextFunction) => any;
  requireAuth: (req: AuthRequest, res: Response, next: NextFunction) => any;
  requireRole: (roles: string[]) => (req: AuthRequest, res: Response, next: NextFunction) => any;
  resolveRequestOrigin: (req: Request) => string;
}

const depositRateLimits = new Map<string, { count: number; windowStart: number }>();

function depositRateLimiter(req: AuthRequest, res: Response, next: NextFunction) {
  const key = req.user?.id || req.ip || '127.0.0.1';
  const now = Date.now();
  const windowMs = 60 * 1000;
  const maxRequests = 30;
  const current = depositRateLimits.get(key);
  if (!current || now - current.windowStart > windowMs) {
    depositRateLimits.set(key, { count: 1, windowStart: now });
    return next();
  }
  current.count += 1;
  if (current.count > maxRequests) {
    return res.status(429).json({
      error: 'Too many deposit requests in a short window. Please wait a minute before trying again.',
    });
  }
  next();
}

function splitContactPerson(contactPerson: string): { firstName: string; lastName: string } {
  const parts = contactPerson.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: 'Business', lastName: 'Client' };
  if (parts.length === 1) return { firstName: parts[0], lastName: 'Client' };
  return {
    firstName: parts[0],
    lastName: parts.slice(1).join(' '),
  };
}

export function createClientRouter(deps: ClientRouterDeps): express.Router {
  const router = express.Router();
  const { authRateLimiter, requireAuth, requireRole, resolveRequestOrigin } = deps;

  const requireClientRole = async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (req.user.isDemo) {
      return res.status(403).json({ error: 'Demo accounts are permanently disabled.' });
    }
    if (req.user.status !== 'ACTIVE') {
      return res.status(403).json({ error: 'User account is not active.' });
    }
    const ctx = await resolveUserRbacContext(req.user.id);
    req.user.roles = ctx.activeRoleIds;
    req.user.permissions = ctx.permissions;
    req.user.department = ctx.department;

    const isProfileRoute = req.path === '/clients/me';
    const hasRequiredPermission = isProfileRoute
      ? ctx.permissionSet.has('client.funding') || ctx.permissionSet.has('client.tasks')
      : ctx.permissionSet.has('client.funding');

    if (!ctx.activeRoleIds.includes('ROLE_CLIENT') || !hasRequiredPermission) {
      await logAudit(
        req.user.id,
        'RBAC_ACCESS_DENIED',
        'ENDPOINT',
        req.originalUrl,
        {
          code: 'RBAC_PERMISSION_DENIED',
          requiredPermissions: isProfileRoute ? ['client.funding', 'client.tasks'] : ['client.funding'],
          roles: ctx.activeRoleIds,
          method: req.method,
        },
        req.ip || '127.0.0.1'
      ).catch(() => {});
      return res.status(403).json({
        error: 'Forbidden. Database-resolved client.funding permission and active ROLE_CLIENT required.',
        code: 'RBAC_PERMISSION_DENIED',
      });
    }
    const client = await db.queryOne<any>('SELECT * FROM external_clients WHERE user_id = ? LIMIT 1', [req.user.id]);
    if (!client) {
      return res.status(404).json({ error: 'External client profile not found.' });
    }
    if (Number(client.is_demo) === 1) {
      return res.status(403).json({ error: 'Demo client accounts are permanently disabled.' });
    }
    (req as any).clientRecord = client;
    next();
  };

  // 1. Register External Client (ROLE_CLIENT only — never ROLE_MEMBER or ADMIN)
  router.post('/clients/register', authRateLimiter, async (req: Request, res: Response) => {
    const rawClientType = sanitizeText(req.body?.clientType || 'BUSINESS', 20).toUpperCase() || 'BUSINESS';
    if (!['BUSINESS', 'INDIVIDUAL'].includes(rawClientType)) {
      return res.status(400).json({ error: 'Invalid clientType. Allowed values: BUSINESS or INDIVIDUAL.' });
    }
    const contactPerson = sanitizeText(req.body?.contactPerson, 150);
    const businessNameRaw = sanitizeText(req.body?.businessName, 200);
    const businessName = businessNameRaw || (rawClientType === 'INDIVIDUAL' ? contactPerson : '');
    const email = sanitizeText(req.body?.email, 255).toLowerCase();
    const phoneNumber = sanitizeText(req.body?.phoneNumber, 32);
    const country = sanitizeText(req.body?.country || 'Democratic Republic of the Congo', 80) || 'Democratic Republic of the Congo';
    const businessDescription = sanitizeText(req.body?.businessDescription, 2000);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const referralCode = req.body?.referralCode;

    if (!businessName || !contactPerson || !email || !phoneNumber || !businessDescription || !password) {
      return res.status(400).json({ error: 'Please complete all required client registration fields.' });
    }
    if (!EMAIL_REGEX.test(email)) {
      return res.status(400).json({ error: 'Please enter a valid client email address.' });
    }
    const complexity = validatePasswordComplexity(password);
    if (!complexity.valid) {
      return res.status(400).json({ error: complexity.reason });
    }

    try {
      const existingEmail = await db.queryOne<any>('SELECT id FROM users WHERE email = ? LIMIT 1', [email]);
      if (existingEmail) {
        return res.status(409).json({ error: 'An account with this email address already exists.' });
      }
      const existingClientEmail = await db.queryOne<any>('SELECT id FROM external_clients WHERE email = ? LIMIT 1', [email]);
      if (existingClientEmail) {
        return res.status(409).json({ error: 'An external client with this email address already exists.' });
      }
      const existingPhone = await db.queryOne<any>('SELECT id FROM users WHERE phone_number = ? LIMIT 1', [phoneNumber]);
      if (existingPhone) {
        return res.status(409).json({ error: 'An account with this phone number already exists.' });
      }

      const userId = generateId('usr');
      const clientId = generateId('cli');
      const fundingAccountId = generateId('cfa');
      const sessionToken = generateId('sess');
      const pwdHash = await hashPassword(password);
      const nowSql = toSqlDateTime();
      const expiresAt = toSqlDateTime(new Date(Date.now() + 7 * 86400000));
      const { firstName, lastName } = splitContactPerson(contactPerson);
      const reqMeta = extractClientRequestMeta(req);
      let referralInfo: any = null;

      await db.transaction(async (trx) => {
        await trx.execute(
          `INSERT INTO users (id, email, phone_number, password_hash, status, account_type, email_verified_at, last_login_at, phone_verified_at)
           VALUES (?, ?, ?, ?, 'ACTIVE', 'CLIENT', NULL, ?, NULL)`,
          [userId, email, phoneNumber, pwdHash, nowSql]
        );

        const countryCode = resolveCountryIso2(country);
        const defaultClientCurrency = MARKET_CONFIG.primaryCurrency;
        const preferredLang = normalizeServerLanguage(req.body?.preferredLanguage) || MARKET_CONFIG.defaultLanguage;
        await trx.execute(
          `INSERT INTO user_profiles (user_id, first_name, last_name, country_code, city, momo_number, momo_account_name, preferred_currency, preferred_language)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [userId, firstName, lastName, countryCode, country, phoneNumber, businessName, defaultClientCurrency, preferredLang]
        );

        // Strictly grant ONLY ROLE_CLIENT
        await trx.execute('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)', [userId, 'ROLE_CLIENT']);

        await trx.execute(
          `INSERT INTO external_clients (
            id, user_id, business_name, client_type, contact_person, email, phone_number, country,
            business_description, account_status, verification_status, registered_at, created_at, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_VERIFICATION', 'PENDING', ?, ?, ?)`,
          [
            clientId,
            userId,
            businessName,
            rawClientType,
            contactPerson,
            email,
            phoneNumber,
            country,
            businessDescription,
            nowSql,
            nowSql,
            nowSql,
          ]
        );

        await trx.execute(
          `INSERT INTO client_funding_accounts (
            id, client_id, currency, total_verified_deposits, available_balance,
            reserved_task_budget, spent_task_budget, refunded_funds, created_at, updated_at
          )
          VALUES (?, ?, ?, 0, 0, 0, 0, 0, ?, ?)`,
          [fundingAccountId, clientId, defaultClientCurrency, nowSql, nowSql]
        );

        if (referralCode && String(referralCode).trim()) {
          const attr = await attributeReferralOnRegistrationInTrx(trx, {
            referralCode: String(referralCode),
            referredUserId: userId,
            referredType: 'CLIENT',
            referredClientId: clientId,
            referredEmail: email,
            referredPhone: phoneNumber,
            ipAddress: reqMeta.ipAddress,
            userAgent: reqMeta.userAgent,
            deviceFingerprint: reqMeta.deviceFingerprint,
          });
          referralInfo = attr.referral;
        }

        await trx.execute(
          `INSERT INTO login_sessions (id, user_id, session_token, ip_address, expires_at)
           VALUES (?, ?, ?, ?, ?)`,
          [generateId('s'), userId, sessionToken, reqMeta.ipAddress, expiresAt]
        );
      });

      res.cookie('aurum_session', sessionToken, {
        httpOnly: true,
        secure: getFailClosedSecurityFlags(process.env).isProductionLike,
        sameSite: 'lax',
        maxAge: 7 * 86400000,
      });

      await logAudit(
        userId,
        'CLIENT_REGISTERED',
        'EXTERNAL_CLIENT',
        clientId,
        { businessName, clientType: rawClientType, email, country, referralCodeUsed: referralInfo?.referral_code_used || null },
        reqMeta.ipAddress
      );

      const client = await db.queryOne<any>('SELECT * FROM external_clients WHERE id = ?', [clientId]);
      const fundingAccount = await db.queryOne<any>('SELECT * FROM client_funding_accounts WHERE id = ?', [fundingAccountId]);

      res.status(201).json({
        success: true,
        token: sessionToken,
        referralAttributed: Boolean(referralInfo),
        user: {
          id: userId,
          email,
          phoneNumber,
          roles: ['ROLE_CLIENT'],
        },
        client,
        fundingAccount,
      });
    } catch (err: any) {
      console.error('[AURUM-CLIENT] Registration failed:', err);
      const status = err.statusCode || 500;
      res.status(status).json({ error: err.statusCode ? err.message : 'Client registration failed: ' + err.message });
    }
  });

  // 2. External Client Login (verifies Argon2id + enforces ROLE_CLIENT)
  router.post('/clients/login', authRateLimiter, async (req: Request, res: Response) => {
    const email = sanitizeText(req.body?.email, 255).toLowerCase();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const rememberMe = Boolean(req.body?.rememberMe);

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    try {
      const user = await db.queryOne<any>('SELECT * FROM users WHERE email = ? AND deleted_at IS NULL', [email]);
      if (!user) {
        return res.status(401).json({ error: 'Invalid email or password.' });
      }

      if (Number(user.is_demo) === 1) {
        await logAudit(user.id, 'DEMO_CLIENT_LOGIN_BLOCKED', 'USER', user.id, { email }, req.ip || '127.0.0.1');
        return res.status(403).json({
          error: 'Demo client accounts have been permanently disabled.',
        });
      }

      if (user.locked_until) {
        const lockedTime =
          user.locked_until instanceof Date
            ? user.locked_until.getTime()
            : new Date(String(user.locked_until).includes('T') ? String(user.locked_until) : `${user.locked_until}Z`).getTime();
        if (Number.isFinite(lockedTime) && lockedTime > Date.now()) {
          const remainingMinutes = Math.ceil((lockedTime - Date.now()) / 60000);
          return res.status(423).json({
            error: `Account is temporarily locked. Please retry in ${remainingMinutes} minutes.`,
          });
        }
      }

      if (user.status === 'SUSPENDED' || user.status === 'DEACTIVATED') {
        return res.status(403).json({ error: `Account is suspended or deactivated. Contact ${MARKET_CONFIG.complianceEmail}.` });
      }

      const verification = await verifyPassword(password, user.password_hash);
      if (!verification.valid) {
        const nextAttempts = Number(user.failed_login_attempts || 0) + 1;
        if (nextAttempts >= 5) {
          await db.execute(
            'UPDATE users SET failed_login_attempts = failed_login_attempts + 1, locked_until = ? WHERE id = ?',
            [toSqlDateTime(new Date(Date.now() + 30 * 60000)), user.id]
          );
        } else {
          await db.execute('UPDATE users SET failed_login_attempts = failed_login_attempts + 1 WHERE id = ?', [user.id]);
        }
        return res.status(401).json({ error: 'Invalid email or password.' });
      }

      const roleRows = await db.queryAll<any>('SELECT role_id FROM user_roles WHERE user_id = ?', [user.id]);
      const roles = roleRows.map((r) => r.role_id);
      if (!roles.includes('ROLE_CLIENT')) {
        return res.status(403).json({
          error: 'This account is not registered as an External Business Client. Please use the standard Member/Admin sign-in.',
        });
      }

      const client = await db.queryOne<any>('SELECT * FROM external_clients WHERE user_id = ? LIMIT 1', [user.id]);
      if (!client) {
        return res.status(404).json({ error: 'External client profile missing.' });
      }

      if (verification.needsUpgrade) {
        const newHash = await hashPassword(password).catch(() => null);
        if (newHash) {
          await db.execute('UPDATE users SET password_hash = ? WHERE id = ?', [newHash, user.id]);
        }
      }

      const loginNowSql = toSqlDateTime();
      await db.execute(
        'UPDATE users SET failed_login_attempts = 0, locked_until = NULL, last_login_at = ? WHERE id = ?',
        [loginNowSql, user.id]
      );

      const sessionToken = generateId('sess');
      const sessionTtlMs = rememberMe ? 30 * 86400000 : 24 * 3600000;
      const expiresAt = toSqlDateTime(new Date(Date.now() + sessionTtlMs));
      await db.execute(
        `INSERT INTO login_sessions (id, user_id, session_token, ip_address, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
        [generateId('s'), user.id, sessionToken, req.ip || '127.0.0.1', expiresAt]
      );

      res.cookie('aurum_session', sessionToken, {
        httpOnly: true,
        secure: getFailClosedSecurityFlags(process.env).isProductionLike,
        sameSite: 'lax',
        ...(rememberMe ? { maxAge: sessionTtlMs } : {}),
      });

      await logAudit(user.id, 'CLIENT_LOGGED_IN', 'EXTERNAL_CLIENT', client.id, { rememberMe }, req.ip || '127.0.0.1');

      res.json({
        success: true,
        token: sessionToken,
        rememberMe,
        sessionExpiresAt: expiresAt,
        sessionTtlHours: rememberMe ? 720 : 24,
        client,
        mustRotatePassword: Number(user.must_rotate_password || 0) === 1,
        passwordRotatedAt: user.password_rotated_at || null,
      });
    } catch (err: any) {
      res.status(500).json({ error: 'Client login failed: ' + err.message });
    }
  });

  // 3. Get Current External Client Profile & Funding Summary
  router.get('/clients/me', requireAuth, requireClientRole, async (req: AuthRequest, res: Response) => {
    const client = (req as any).clientRecord;
    const fundingAccount = await db.queryOne<any>(
      'SELECT * FROM client_funding_accounts WHERE client_id = ?',
      [client.id]
    );
    const reconciliation = fundingAccount ? await verifyClientFundingLedgerInvariants(client.id) : null;
    const acctCurr = String(fundingAccount?.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
    res.json({
      operationalCurrency: MARKET_CONFIG.primaryCurrency,
      isLegacyNonUsdAccount: acctCurr !== MARKET_CONFIG.primaryCurrency,
      client,
      fundingAccount,
      reconciliation,
    });
  });

  // 4. Update Client Profile (only safe descriptive fields; never statuses or balances)
  router.patch('/clients/me', requireAuth, requireClientRole, async (req: AuthRequest, res: Response) => {
    const client = (req as any).clientRecord;
    const contactPerson = req.body?.contactPerson !== undefined ? sanitizeText(req.body.contactPerson, 150) : client.contact_person;
    const phoneNumber = req.body?.phoneNumber !== undefined ? sanitizeText(req.body.phoneNumber, 32) : client.phone_number;
    const country = req.body?.country !== undefined ? sanitizeText(req.body.country, 80) : client.country;
    const businessDescription =
      req.body?.businessDescription !== undefined ? sanitizeText(req.body.businessDescription, 2000) : client.business_description;

    if (!contactPerson || !phoneNumber || !country || !businessDescription) {
      return res.status(400).json({ error: 'Contact person, phone number, country, and business description cannot be empty.' });
    }

    const nowSql = toSqlDateTime();
    await db.execute(
      `UPDATE external_clients
       SET contact_person = ?, phone_number = ?, country = ?, business_description = ?, updated_at = ?
       WHERE id = ? AND user_id = ?`,
      [contactPerson, phoneNumber, country, businessDescription, nowSql, client.id, req.user.id]
    );

    await logAudit(req.user.id, 'CLIENT_PROFILE_UPDATED', 'EXTERNAL_CLIENT', client.id, {
      contactPerson,
      country,
    });

    const updated = await db.queryOne<any>('SELECT * FROM external_clients WHERE id = ?', [client.id]);
    res.json({ success: true, client: updated });
  });

  // 5. Client Funding Overview + Deposits + Immutable Ledger History
  router.get('/clients/me/funding', requireAuth, requireClientRole, async (req: AuthRequest, res: Response) => {
    const client = (req as any).clientRecord;
    const [fundingAccount, deposits, transactions, reconciliation] = await Promise.all([
      db.queryOne<any>('SELECT * FROM client_funding_accounts WHERE client_id = ?', [client.id]),
      db.queryAll<any>(
        'SELECT * FROM client_deposits WHERE client_id = ? ORDER BY created_at DESC LIMIT 100',
        [client.id]
      ),
      db.queryAll<any>(
        'SELECT * FROM client_funding_transactions WHERE client_id = ? ORDER BY created_at DESC LIMIT 200',
        [client.id]
      ),
      verifyClientFundingLedgerInvariants(client.id),
    ]);

    const acctCurr = String(fundingAccount?.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
    res.json({
      operationalCurrency: MARKET_CONFIG.primaryCurrency,
      isLegacyNonUsdAccount: acctCurr !== MARKET_CONFIG.primaryCurrency,
      client,
      fundingAccount,
      deposits,
      transactions,
      reconciliation,
    });
  });

  const inFlightDepositInitiations = new Map<string, Promise<any>>();

  // 6. Initiate Prepaid Client Deposit via Existing PesaPal Integration
  // Strict ordering:
  // 1. Validate & deduplicate by idempotency key (or generate unique transaction_reference)
  // 2. Insert unique PENDING client_deposits row FIRST (provider_reference = NULL)
  // 3. Submit order to PesaPal API 3.0 using transaction_reference as merchant reference
  // 4. Update client_deposits with tracking ID on success, or mark FAILED + safe reason on failure
  router.post(
    '/clients/me/deposits/initiate',
    requireAuth,
    requireClientRole,
    depositRateLimiter,
    async (req: AuthRequest, res: Response) => {
      const client = (req as any).clientRecord;
      if (Number(client?.is_demo) === 1 || req.user?.isDemo) {
        return res.status(403).json({
          error: 'Demo business client accounts are permanently disabled.',
        });
      }

      // Only ACTIVE + VERIFIED clients may deposit or fund
      if (client.account_status !== 'ACTIVE' || client.verification_status !== 'VERIFIED') {
        return res.status(403).json({
          error:
            client.account_status === 'SUSPENDED'
              ? 'Your client account is currently suspended. Funding operations are blocked.'
              : client.account_status === 'REJECTED' || client.verification_status === 'REJECTED'
              ? 'Your client verification was rejected. Funding operations are disabled.'
              : 'Your business client account is awaiting AURUM administrator verification before deposits can be initiated.',
          accountStatus: client.account_status,
          verificationStatus: client.verification_status,
        });
      }

      const fundingAccount = await db.queryOne<any>(
        'SELECT * FROM client_funding_accounts WHERE client_id = ? LIMIT 1',
        [client.id]
      );
      const accountCurrency = String(fundingAccount?.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
      if (!isOperationalCurrency(accountCurrency)) {
        return res.status(409).json({
          error: `Historical ${accountCurrency} funding accounts are read-only for accounting audit. A separate documented migration to USD is required before initiating new USD deposits.`,
          code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED',
          accountCurrency,
          operationalCurrency: MARKET_CONFIG.primaryCurrency,
        });
      }
      const rawAmount = Number(req.body?.amount);
      const currency = String(req.body?.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
      if (!isOperationalCurrency(currency)) {
        return res.status(400).json({ error: 'Only USD deposits are supported.' });
      }
      if (!Number.isSafeInteger(rawAmount) || rawAmount < MIN_DEPOSIT_USD_CENTS || rawAmount > MAX_DEPOSIT_USD_CENTS) {
        return res.status(400).json({
          error: `Deposit amount must be between ${formatCurrency(MIN_DEPOSIT_USD_CENTS, 'USD')} and ${formatCurrency(MAX_DEPOSIT_USD_CENTS, 'USD')}.`,
        });
      }

      if (!isPesapalEnabled()) {
        return res.status(503).json({
          error: 'Pesapal card deposits are temporarily unavailable. Please contact AURUM finance for manual prepaid funding.',
          code: 'PESAPAL_TEMPORARILY_UNAVAILABLE',
        });
      }

      let idempRaw: string;
      try {
        idempRaw = resolveRequestIdempotencyKey({
          headerValue: req.get('Idempotency-Key'),
          bodyValue: req.body?.idempotencyKey,
          fallbackPrefix: 'cdep_idem',
          generateId,
        });
      } catch (err: any) {
        return res.status(err.statusCode || 400).json({ error: err.message, code: err.code });
      }

      const payloadHash = computeCanonicalPayloadHash({
        ownerId: String(client.id),
        operationType: 'CLIENT_DEPOSIT_INITIATE',
        amount: rawAmount,
        currency,
      });

      const txReference =
        req.get('Idempotency-Key') || req.body?.idempotencyKey
          ? `cdep_${crypto.createHash('sha256').update(`${client.id}:${idempRaw}`).digest('hex').slice(0, 24)}`
          : generateId('cdep');
      const lockKey = `${client.id}:${idempRaw}`;

      const executeInitiation = async (): Promise<{ statusCode: number; body: any }> => {
        const step1 = await db.transaction(async (trx) => {
          const fundingAccount = await trx.queryOne<any>(
            'SELECT * FROM client_funding_accounts WHERE client_id = ? FOR UPDATE',
            [client.id]
          );
          if (!fundingAccount) {
            return { kind: 'ERROR' as const, statusCode: 404, body: { error: 'Client funding account not initialized.' } };
          }

          const existingKeyRecord = await trx.queryOne<any>(
            'SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
            [idempRaw]
          );

          // Check existing deposit for this transaction_reference (idempotent retry protection)
          const existingDep = await trx.queryOne<any>(
            'SELECT * FROM client_deposits WHERE transaction_reference = ? LIMIT 1 FOR UPDATE',
            [txReference]
          );

          if (!existingKeyRecord && existingDep) {
            if (
              existingDep.client_id !== client.id ||
              String(existingDep.funding_account_id) !== String(fundingAccount.id) ||
              Number(existingDep.amount) !== rawAmount ||
              String(existingDep.currency).toUpperCase() !== currency ||
              String(existingDep.payment_method || '').toUpperCase() !== 'PESAPAL'
            ) {
              throw buildIdempotencyConflictError();
            }
          } else {
            const { claimed } = await claimOrVerifyIdempotencyKeyInTrx(trx, {
              idempotencyKey: idempRaw,
              ownerId: String(client.id),
              operationType: 'CLIENT_DEPOSIT_INITIATE',
              amount: rawAmount,
              currency,
              referenceType: 'CLIENT_DEPOSIT',
              referenceId: txReference,
              payloadHash,
            });
            if (!claimed && !existingDep) {
              throw buildIdempotencyConflictError();
            }
          }

          if (existingDep) {
            if (
              existingDep.client_id !== client.id ||
              String(existingDep.funding_account_id) !== String(fundingAccount.id) ||
              Number(existingDep.amount) !== rawAmount ||
              String(existingDep.currency).toUpperCase() !== currency ||
              String(existingDep.payment_method || '').toUpperCase() !== 'PESAPAL'
            ) {
              throw buildIdempotencyConflictError();
            }
            if (existingDep.status === 'SUCCESSFUL') {
              return {
                kind: 'RETURN' as const,
                statusCode: 200,
                body: {
                  success: true,
                  idempotentReplay: true,
                  alreadyProcessed: true,
                  depositId: existingDep.id,
                  transactionReference: existingDep.transaction_reference,
                  orderTrackingId: existingDep.provider_reference,
                  amount: existingDep.amount,
                  currency: existingDep.currency,
                  status: 'SUCCESSFUL',
                  redirectUrl: null,
                },
              };
            }
            if (existingDep.status === 'PENDING' && existingDep.provider_reference) {
              return {
                kind: 'RETURN' as const,
                statusCode: 200,
                body: {
                  success: true,
                  idempotentReplay: true,
                  alreadyProcessed: false,
                  depositId: existingDep.id,
                  transactionReference: existingDep.transaction_reference,
                  orderTrackingId: existingDep.provider_reference,
                  amount: existingDep.amount,
                  currency: existingDep.currency,
                  status: 'PENDING',
                  redirectUrl: null,
                },
              };
            }
            return {
              kind: 'RETURN' as const,
              statusCode: 409,
              body: {
                error: `Deposit attempt for this reference already ended in status '${existingDep.status}'. Please start a new deposit.`,
                depositId: existingDep.id,
                status: existingDep.status,
              },
            };
          }

          const depositId = generateId('cdip');
          const nowSql = toSqlDateTime();

          // STEP 1: Create unique PENDING deposit record BEFORE submitting order to PesaPal
          await trx.execute(
            `INSERT INTO client_deposits (
              id, client_id, funding_account_id, transaction_reference, amount, currency,
              payment_method, provider_reference, external_transaction_id, status, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, 'PESAPAL', NULL, NULL, 'PENDING', ?, ?)`,
            [depositId, client.id, fundingAccount.id, txReference, rawAmount, currency, nowSql, nowSql]
          );

          return { kind: 'CREATED' as const, depositId };
        });

        if (step1.kind === 'ERROR' || step1.kind === 'RETURN') {
          return { statusCode: step1.statusCode, body: step1.body };
        }
        const depositId = step1.depositId;

        const origin = resolveRequestOrigin(req);
        const callbackUrl = pesapalAdapter.getCallbackUrl(origin);
        const { firstName, lastName } = splitContactPerson(client.contact_person);

        // STEP 2: Submit order to PesaPal API 3.0 using existing transaction_reference as merchant reference
        let pesapalOrder: Awaited<ReturnType<typeof pesapalAdapter.submitOrder>>;
        try {
          pesapalOrder = await pesapalAdapter.submitOrder({
            id: txReference,
            currency,
            amount: rawAmount,
            description: `AURUM Prepaid Task Funding Deposit (${client.business_name})`.slice(0, 100),
            callbackUrl,
            billingAddress: {
              emailAddress: client.email,
              phoneNumber: client.phone_number,
              countryCode: resolveCountryIso2(client.country),
              firstName,
              lastName,
              city: client.country || 'Kinshasa',
            },
          });
        } catch (submitErr: any) {
          const safeReason = sanitizeText(
            submitErr?.message || 'Unable to submit deposit order to payment gateway.',
            300
          ).replace(/(Bearer\s+[A-Za-z0-9._-]+|consumer_secret[^\s]*)/gi, '[REDACTED]');

          await db.execute(
            `UPDATE client_deposits
             SET status = 'FAILED', failure_reason = ?, updated_at = ?
             WHERE id = ? AND status = 'PENDING'`,
            [safeReason, toSqlDateTime(), depositId]
          );

          await logAudit(req.user.id, 'CLIENT_DEPOSIT_INITIATION_FAILED', 'CLIENT_DEPOSIT', depositId, {
            clientId: client.id,
            transactionReference: txReference,
            amount: rawAmount,
            reason: safeReason,
          });

          return {
            statusCode: 400,
            body: {
              error: safeReason,
              depositId,
              transactionReference: txReference,
              status: 'FAILED',
            },
          };
        }

        // STEP 3A: If submission failed or returned no tracking ID, mark deposit FAILED with safe reason
        if (pesapalOrder.status === 'FAILED' || !pesapalOrder.orderTrackingId) {
          const safeReason = sanitizeText(
            pesapalOrder.error || 'Failed to initiate PesaPal deposit order.',
            300
          ).replace(/(Bearer\s+[A-Za-z0-9._-]+|consumer_secret[^\s]*)/gi, '[REDACTED]');

          await db.execute(
            `UPDATE client_deposits
             SET status = 'FAILED', failure_reason = ?, updated_at = ?
             WHERE id = ? AND status = 'PENDING'`,
            [safeReason, toSqlDateTime(), depositId]
          );

          await logAudit(req.user.id, 'CLIENT_DEPOSIT_INITIATION_FAILED', 'CLIENT_DEPOSIT', depositId, {
            clientId: client.id,
            transactionReference: txReference,
            amount: rawAmount,
            reason: safeReason,
          });

          return {
            statusCode: 400,
            body: {
              error: safeReason,
              depositId,
              transactionReference: txReference,
              status: 'FAILED',
            },
          };
        }

        // STEP 3B: Update existing PENDING deposit record with returned PesaPal tracking ID
        await db.execute(
          `UPDATE client_deposits
           SET provider_reference = ?, external_transaction_id = ?, updated_at = ?
           WHERE id = ? AND status = 'PENDING'`,
          [pesapalOrder.orderTrackingId, pesapalOrder.orderTrackingId, toSqlDateTime(), depositId]
        );

        await logAudit(req.user.id, 'CLIENT_DEPOSIT_INITIATED', 'CLIENT_DEPOSIT', depositId, {
          clientId: client.id,
          transactionReference: txReference,
          orderTrackingId: pesapalOrder.orderTrackingId,
          amount: rawAmount,
          currency,
        });

        return {
          statusCode: 201,
          body: {
            success: true,
            idempotentReplay: false,
            depositId,
            transactionReference: txReference,
            orderTrackingId: pesapalOrder.orderTrackingId,
            amount: rawAmount,
            currency,
            status: 'PENDING',
            redirectUrl: pesapalOrder.redirectUrl || null,
            isSimulated: pesapalOrder.isSimulated,
          },
        };
      };

      const prev = inFlightDepositInitiations.get(lockKey) || Promise.resolve(null);
      const current = prev.catch(() => null).then(executeInitiation);
      inFlightDepositInitiations.set(lockKey, current);

      try {
        const result = await current;
        return res.status(result.statusCode).json(result.body);
      } catch (err: any) {
        return res.status(err?.statusCode || 500).json({
          error: err?.message || 'Unable to initiate client deposit.',
          code: err?.code,
        });
      } finally {
        if (inFlightDepositInitiations.get(lockKey) === current) {
          inFlightDepositInitiations.delete(lockKey);
        }
      }
    }
  );

  // 7. Get Single Deposit With Strict Ownership Isolation
  router.get('/clients/me/deposits/:id', requireAuth, requireClientRole, async (req: AuthRequest, res: Response) => {
    const client = (req as any).clientRecord;
    const deposit = await db.queryOne<any>('SELECT * FROM client_deposits WHERE id = ?', [req.params.id]);
    if (!deposit) {
      return res.status(404).json({ error: 'Deposit record not found.' });
    }
    if (deposit.client_id !== client.id) {
      return res.status(403).json({ error: 'Forbidden: deposit record belongs to another client.' });
    }
    res.json({ deposit });
  });

  // 8. Verify PesaPal Client Deposit Status (Authenticated Client + Strict Ownership)
  router.get('/clients/deposits/pesapal/status', requireAuth, requireClientRole, async (req: AuthRequest, res: Response) => {
    const client = (req as any).clientRecord;
    if (Number(client?.is_demo) === 1 || req.user?.isDemo) {
      return res.status(403).json({ error: 'Demo business client accounts cannot query live PesaPal deposit verification.' });
    }
    if (!isPesapalEnabled()) {
      return res.status(503).json({
        error: 'Pesapal deposit verification is temporarily unavailable.',
        code: 'PESAPAL_TEMPORARILY_UNAVAILABLE',
        verified: false,
        depositCredited: false,
      });
    }
    const orderTrackingId = String(req.query.orderTrackingId || req.query.OrderTrackingId || '').trim();
    const merchantRef = (req.query.merchantReference || req.query.OrderMerchantReference) as string | undefined;

    if (!orderTrackingId) {
      return res.status(400).json({ error: 'orderTrackingId is required' });
    }

    try {
      const result = await processPesapalClientDepositConfirmation(orderTrackingId, merchantRef, {
        expectedUserId: req.user.id,
      });

      if (result.forbidden) {
        return res.status(403).json({
          error: result.rejectionReason || 'Forbidden',
          verified: false,
          depositCredited: false,
        });
      }

      if (!result.found) {
        return res.status(404).json({
          error: result.rejectionReason || 'Client deposit record not found',
          verified: false,
          depositCredited: false,
        });
      }

      if (result.rejected) {
        return res.status(400).json({
          error: result.rejectionReason || 'Deposit verification mismatch',
          verified: false,
          depositCredited: false,
          depositRecordStatus: result.depositRecordStatus,
        });
      }

      res.json({
        ...result.statusData,
        verified: true,
        depositCredited: result.depositCredited,
        depositRecordStatus: result.depositRecordStatus,
        alreadyProcessed: result.alreadyProcessed,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // --------------------------------------------------------------------------
  // ADMIN CLIENT & PREPAID FUNDING GOVERNANCE ROUTES
  // --------------------------------------------------------------------------

  router.get(
    '/admin/clients/funding/overview',
    requireAnyPermission(['clients.view', 'finance.view']),
    async (_req: Request, res: Response) => {
      const [totals, byCurrencyRows, recentDeposits, recentTransactions, clients] = await Promise.all([
        db.queryOne<any>(
          `SELECT
            COUNT(*) AS client_accounts_count,
            COALESCE(SUM(cfa.total_verified_deposits), 0) AS total_verified_deposits,
            COALESCE(SUM(cfa.available_balance), 0) AS total_available_balance,
            COALESCE(SUM(cfa.reserved_task_budget), 0) AS total_reserved_budget,
            COALESCE(SUM(cfa.spent_task_budget), 0) AS total_spent_budget,
            COALESCE(SUM(cfa.refunded_funds), 0) AS total_refunded_funds
           FROM client_funding_accounts cfa
           JOIN external_clients ec ON cfa.client_id = ec.id
           WHERE COALESCE(ec.is_demo, 0) = 0
             AND COALESCE(cfa.currency, 'USD') = 'USD'`
        ),
        db.queryAll<any>(
          `SELECT
            UPPER(COALESCE(cfa.currency, 'USD')) AS currency,
            COUNT(*) AS client_accounts_count,
            COALESCE(SUM(cfa.total_verified_deposits), 0) AS total_verified_deposits,
            COALESCE(SUM(cfa.available_balance), 0) AS total_available_balance,
            COALESCE(SUM(cfa.reserved_task_budget), 0) AS total_reserved_budget,
            COALESCE(SUM(cfa.spent_task_budget), 0) AS total_spent_budget,
            COALESCE(SUM(cfa.refunded_funds), 0) AS total_refunded_funds
           FROM client_funding_accounts cfa
           JOIN external_clients ec ON cfa.client_id = ec.id
           WHERE COALESCE(ec.is_demo, 0) = 0
           GROUP BY UPPER(COALESCE(cfa.currency, 'USD'))`
        ),
        db.queryAll<any>(
          `SELECT d.*, ec.business_name, ec.email
           FROM client_deposits d
           JOIN external_clients ec ON d.client_id = ec.id
           WHERE COALESCE(ec.is_demo, 0) = 0
           ORDER BY d.created_at DESC LIMIT 50`
        ),
        db.queryAll<any>(
          `SELECT t.*, ec.business_name
           FROM client_funding_transactions t
           JOIN external_clients ec ON t.client_id = ec.id
           WHERE COALESCE(ec.is_demo, 0) = 0
           ORDER BY t.created_at DESC LIMIT 100`
        ),
        db.queryAll<any>('SELECT id FROM external_clients WHERE COALESCE(is_demo, 0) = 0'),
      ]);

      const discrepancies: ClientFundingLedgerVerification[] = [];
      for (const c of clients) {
        const check = await verifyClientFundingLedgerInvariants(c.id);
        if (!check.isBalanced) {
          discrepancies.push(check);
        }
      }

      const summaryByCurrency = byCurrencyRows.map((r) => {
        const cur = String(r.currency || 'USD').toUpperCase();
        return {
          currency: cur,
          isLegacyReadOnly: cur !== MARKET_CONFIG.primaryCurrency,
          clientAccountsCount: Number(r.client_accounts_count || 0),
          totalVerifiedDeposits: Number(r.total_verified_deposits || 0),
          totalAvailableBalance: Number(r.total_available_balance || 0),
          totalReservedBudget: Number(r.total_reserved_budget || 0),
          totalSpentBudget: Number(r.total_spent_budget || 0),
          totalRefundedFunds: Number(r.total_refunded_funds || 0),
        };
      });

      res.json({
        operationalCurrency: MARKET_CONFIG.primaryCurrency,
        summary: {
          currency: MARKET_CONFIG.primaryCurrency,
          clientAccountsCount: Number(totals?.client_accounts_count || 0),
          totalVerifiedDepositsRwf: Number(totals?.total_verified_deposits || 0),
          totalAvailableBalanceRwf: Number(totals?.total_available_balance || 0),
          totalReservedBudgetRwf: Number(totals?.total_reserved_budget || 0),
          totalSpentBudgetRwf: Number(totals?.total_spent_budget || 0),
          totalRefundedFundsRwf: Number(totals?.total_refunded_funds || 0),
          discrepancyCount: discrepancies.length,
        },
        summaryByCurrency,
        discrepancies,
        recentDeposits,
        recentTransactions,
      });
    }
  );

  router.get(
    '/admin/clients',
    requireAnyPermission(['clients.view', 'finance.view']),
    async (_req: Request, res: Response) => {
      const rows = await db.queryAll<any>(
        `SELECT ec.*, u.status AS user_status,
                cfa.id AS funding_account_id,
                cfa.currency AS funding_currency,
                cfa.total_verified_deposits,
                cfa.available_balance,
                cfa.reserved_task_budget,
                cfa.spent_task_budget,
                cfa.refunded_funds
         FROM external_clients ec
         JOIN users u ON ec.user_id = u.id
         LEFT JOIN client_funding_accounts cfa ON ec.id = cfa.client_id
         WHERE COALESCE(ec.is_demo, 0) = 0
         ORDER BY ec.registered_at DESC`
      );

      const clients = await Promise.all(
        rows.map(async (row) => {
          const ledger = row.funding_account_id
            ? await verifyClientFundingLedgerInvariants(row.id)
            : { isBalanced: true, discrepancies: [] };
          return {
            ...row,
            isLedgerBalanced: ledger.isBalanced,
            ledgerDiscrepancies: ledger.discrepancies,
          };
        })
      );

      res.json({ clients });
    }
  );

  router.get(
    '/admin/clients/:id',
    requireAnyPermission(['clients.view', 'finance.view']),
    async (req: Request, res: Response) => {
      const client = await db.queryOne<any>(
        `SELECT ec.*, u.status AS user_status
         FROM external_clients ec
         JOIN users u ON ec.user_id = u.id
         WHERE ec.id = ? AND COALESCE(ec.is_demo, 0) = 0`,
        [req.params.id]
      );
      if (!client) {
        return res.status(404).json({ error: 'External client not found.' });
      }

      const [fundingAccount, deposits, transactions, reconciliation] = await Promise.all([
        db.queryOne<any>('SELECT * FROM client_funding_accounts WHERE client_id = ?', [client.id]),
        db.queryAll<any>('SELECT * FROM client_deposits WHERE client_id = ? ORDER BY created_at DESC', [client.id]),
        db.queryAll<any>(
          'SELECT * FROM client_funding_transactions WHERE client_id = ? ORDER BY created_at DESC',
          [client.id]
        ),
        verifyClientFundingLedgerInvariants(client.id),
      ]);

      res.json({
        client,
        fundingAccount,
        deposits,
        transactions,
        reconciliation,
      });
    }
  );

  router.patch(
    '/admin/clients/:id/verification',
    requirePermission('clients.manage'),
    async (req: AuthRequest, res: Response) => {
      if (req.user?.isDemo) {
        return res.status(403).json({ error: 'Demo administrator accounts cannot verify or suspend real external clients.' });
      }
      const action = String(req.body?.action || '').trim().toUpperCase();
      const notes = sanitizeText(req.body?.notes || '', 1000);

      if (!['APPROVE', 'REJECT', 'SUSPEND', 'REACTIVATE'].includes(action)) {
        return res.status(400).json({ error: 'Invalid action. Use APPROVE, REJECT, SUSPEND, or REACTIVATE.' });
      }

      const client = await db.queryOne<any>('SELECT * FROM external_clients WHERE id = ?', [req.params.id]);
      if (!client) {
        return res.status(404).json({ error: 'External client not found.' });
      }
      if (Number(client.is_demo) === 1) {
        return res.status(403).json({ error: 'Demo business client accounts cannot enter live client verification workflows.' });
      }

      if (action === 'REJECT' && notes.length < 3) {
        return res.status(400).json({ error: 'Please provide verification notes explaining why this client is rejected.' });
      }
      if (action === 'REACTIVATE' && client.verification_status !== 'VERIFIED') {
        return res.status(400).json({ error: 'Cannot reactivate an unverified client. Approve verification first.' });
      }

      const nowSql = toSqlDateTime();
      let nextAccountStatus: ClientAccountStatus = client.account_status;
      let nextVerificationStatus: ClientVerificationStatus = client.verification_status;

      if (action === 'APPROVE') {
        nextAccountStatus = 'ACTIVE';
        nextVerificationStatus = 'VERIFIED';
      } else if (action === 'REJECT') {
        nextAccountStatus = 'REJECTED';
        nextVerificationStatus = 'REJECTED';
      } else if (action === 'SUSPEND') {
        nextAccountStatus = 'SUSPENDED';
      } else if (action === 'REACTIVATE') {
        nextAccountStatus = 'ACTIVE';
      }

      await db.execute(
        `UPDATE external_clients
         SET account_status = ?,
             verification_status = ?,
             verification_notes = ?,
             reviewed_by = ?,
             reviewed_at = ?,
             updated_at = ?
         WHERE id = ?`,
        [
          nextAccountStatus,
          nextVerificationStatus,
          notes || client.verification_notes || null,
          req.user.id,
          nowSql,
          nowSql,
          client.id,
        ]
      );

      await syncClientReferralEligibilityInTrx(db, {
        clientId: client.id,
        userId: client.user_id,
        nextAccountStatus,
        nextVerificationStatus,
      });

      await db.execute(
        `INSERT INTO notifications (id, user_id, title, message, type)
         VALUES (?, ?, ?, ?, ?)`,
        [
          generateId('notif'),
          client.user_id,
          `Client Account Status: ${nextAccountStatus}`,
          action === 'APPROVE'
            ? 'Your AURUM business client account has been verified and activated. You may now initiate prepaid funding deposits.'
            : action === 'REJECT'
            ? `Your client verification was declined: ${notes}`
            : action === 'SUSPEND'
            ? `Your client account has been suspended${notes ? `: ${notes}` : '.'}`
            : 'Your client account has been reactivated.',
          action === 'APPROVE' || action === 'REACTIVATE' ? 'SUCCESS' : 'WARNING',
        ]
      );

      await logAudit(req.user.id, `CLIENT_VERIFICATION_${action}`, 'EXTERNAL_CLIENT', client.id, {
        previousAccountStatus: client.account_status,
        previousVerificationStatus: client.verification_status,
        nextAccountStatus,
        nextVerificationStatus,
        notes,
      });

      const updated = await db.queryOne<any>('SELECT * FROM external_clients WHERE id = ?', [client.id]);
      res.json({
        success: true,
        client: updated,
        message: `Client ${client.business_name} updated (${nextAccountStatus} / ${nextVerificationStatus}).`,
      });
    }
  );

  router.post(
    '/admin/clients/:id/funding/adjust',
    requireAllPermissions(['clients.manage', 'wallets.credit']),
    async (req: AuthRequest, res: Response) => {
      if (req.user?.isDemo) {
        return res.status(403).json({ error: 'Demo administrator accounts cannot adjust real client funding balances.' });
      }
      const amount = Number(req.body?.amount);
      const reason = sanitizeText(req.body?.reason, 500);
      const idempotencyKey = resolveRequestIdempotencyKey({
        headerValue: req.headers['idempotency-key'],
        bodyValue: req.body?.idempotencyKey,
        fallbackPrefix: `ADJ-${req.params.id}`,
        generateId,
      });

      if (!Number.isSafeInteger(amount) || amount === 0) {
        return res.status(400).json({ error: 'Adjustment amount must be a non-zero integer value.' });
      }
      if (reason.length < 5) {
        return res.status(400).json({ error: 'An explicit audit reason (at least 5 characters) is mandatory for admin balance adjustments.' });
      }

      const client = await db.queryOne<any>('SELECT * FROM external_clients WHERE id = ?', [req.params.id]);
      if (!client) {
        return res.status(404).json({ error: 'External client not found.' });
      }
      if (Number(client.is_demo) === 1) {
        return res.status(403).json({ error: 'Cannot adjust live client_funding_accounts for an isolated demo business client.' });
      }
      const fundingAcct = await db.queryOne<any>('SELECT currency FROM client_funding_accounts WHERE client_id = ?', [client.id]);
      const acctCurr = String(fundingAcct?.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
      if (!isOperationalCurrency(acctCurr)) {
        return res.status(409).json({
          error: `Historical ${acctCurr} client funding accounts are read-only for accounting audit. A separate documented migration to USD is required before adjustments.`,
          code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED',
          accountCurrency: acctCurr,
        });
      }
      try {
        const adjCurrency = req.body?.currency
          ? String(req.body.currency).trim().toUpperCase()
          : MARKET_CONFIG.primaryCurrency;
        assertOperationalCurrency(adjCurrency, 'client funding adjustment');
        const result = await applyClientFundingTransaction({
          clientId: client.id,
          transactionType: 'ADMIN_ADJUSTMENT',
          amount,
          currency: adjCurrency,
          transactionReference: generateId('cadj'),
          idempotencyKey,
          actorId: req.user.id,
          reason,
          metadata: {
            actorId: req.user.id,
            actorEmail: req.user.email,
            reason,
            businessName: client.business_name,
            currency: adjCurrency,
          },
        });

        await logAudit(req.user.id, 'CLIENT_FUNDING_ADJUSTED', 'CLIENT_FUNDING_ACCOUNT', result.fundingAccount.id, {
          clientId: client.id,
          amount,
          reason,
          balanceBefore: result.transaction.balance_before,
          balanceAfter: result.transaction.balance_after,
          idempotencyKey,
        });

        res.json({
          success: true,
          idempotentReplay: result.idempotentReplay,
          transaction: result.transaction,
          fundingAccount: result.fundingAccount,
        });
      } catch (err: any) {
        res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
      }
    }
  );

  return router;
}
