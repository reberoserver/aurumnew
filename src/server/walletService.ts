/**
 * AURUM — Wallet & Financial Control Service
 *
 * Unified server-authoritative financial control layer operating directly on the
 * existing `wallets` and `wallet_transactions` tables plus additive governance tables:
 * - Integer USD cents validation ($1.00 = 100, zero floating-point arithmetic)
 * - Row-level locking (`SELECT ... FOR UPDATE`) + transactional idempotency
 * - Explicit funding source classification & promotional vs withdrawable segregation
 * - Dual-approval workflow for high-risk adjustments and compensating reversals
 * - Wallet freeze / unfreeze governance & immutable history
 * - Member withdrawal requests integrated with Friday payout batches & rollback
 * - Authoritative PDF & CSV statement generation with strict ownership enforcement
 * - Historical CDF/RWF records preserved read-only without conversion or commingling
 */

import express, { Request, Response, NextFunction } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  db,
  IDatabaseClient,
  IDatabaseExecutor,
  generateId,
  logAudit,
  toSqlDateTime,
  verifyWalletLedgerInvariants,
  classifyWalletLedgerTx,
} from './db.ts';
import { pesapalAdapter } from './pesapalAdapter.ts';
import { isSyntheticOauthPhone } from './googleAuthService.ts';
import { buildWalletStatementPdf } from './pdfStatement.ts';
import {
  MARKET_CONFIG,
  MINIMUM_PAYOUT_USD_CENTS,
  WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS,
  assertOperationalCurrency,
  formatCurrency,
  getMinimumWithdrawalForCurrency,
  isOperationalCurrency,
} from '../config/market.ts';
import { resolveRequestLang, ServerLanguage } from './i18n.ts';
import {
  requireAllPermissions,
  requireAnyPermission,
  requirePermission,
  resolveUserRbacContext,
} from './rbacService.ts';
import {
  buildIdempotencyConflictError,
  canonicalizeJson,
  claimOrVerifyIdempotencyKeyInTrx,
  computeCanonicalPayloadHash,
  normalizePhoneForIdempotency,
  resolveRequestIdempotencyKey,
  timingSafeEqualHex,
} from './idempotency.ts';

export type WalletTransactionClassification =
  | 'PROMO_CREDIT'
  | 'REFUND'
  | 'PAYMENT_CORRECTION'
  | 'VERIFIED_EXTERNAL_FUNDING'
  | 'OTHER_AUTHORIZED_CREDIT'
  | 'MANUAL_DEBIT'
  | 'CORRECTION_DEBIT'
  | 'PROMOTIONAL_DEBIT'
  | 'COMPENSATING_REVERSAL';

export interface ApplyWalletTxInput {
  userId: string;
  transactionType: string;
  transactionCategory: string;
  direction: 'CREDIT' | 'DEBIT' | 'NEUTRAL';
  amount: number; // Positive integer RWF magnitude (for ledger display, or signed for legacy compat)
  currency?: string;
  bucketTarget?: 'AVAILABLE' | 'PROMOTIONAL' | 'RESERVED_SETTLEMENT' | 'RESERVED_RELEASE' | 'RESERVE_HOLD' | 'PAID_REVERSAL';
  status?: 'PENDING' | 'COMPLETED' | 'REVERSED' | 'FAILED';
  referenceType: string;
  referenceId: string;
  fundingSourceType: string;
  fundingClassification?: string | null;
  isWithdrawable?: boolean;
  actorId?: string | null;
  description: string;
  reason?: string | null;
  externalReference?: string | null;
  reversedTransactionId?: string | null;
  metadata?: Record<string, unknown>;
  idempotencyKey: string;
  allowOnFrozenWallet?: boolean;
}

export function assertPositiveIntRwf(raw: unknown, label = 'Amount'): number {
  if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') {
    throw Object.assign(new Error(`${label} is required and must be a positive whole integer.`), {
      statusCode: 400,
    });
  }
  if (typeof raw === 'string' && raw.includes('.')) {
    throw Object.assign(new Error(`${label} must be a whole integer (decimals are not permitted).`), {
      statusCode: 400,
    });
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0 || num > 1_000_000_000) {
    throw Object.assign(new Error(`${label} must be a positive whole integer between 1 and 1,000,000,000.`), {
      statusCode: 400,
    });
  }
  return num;
}

export function normalizeRwfText(val: unknown, maxLen = 500): string {
  return typeof val === 'string' ? val.trim().slice(0, maxLen) : '';
}

export function generateTxReference(prefix = 'WTX'): string {
  const stamp = new Date().toISOString().slice(2, 10).replace(/-/g, '');
  const rand = generateId('').slice(0, 8).toUpperCase();
  return `${prefix}-${stamp}-${rand}`;
}

const ALLOWED_PAYOUT_CHANNELS = new Set([
  'MANUAL_TREASURY_USD',
  'USD_BANK_TRANSFER_MANUAL',
  'USD_MOBILE_MONEY_MANUAL',
  'MANUAL_TREASURY_TRANSFER',
  'MPESA_CD_MANUAL',
  'ORANGE_MONEY_CD_MANUAL',
  'AIRTEL_MONEY_CD_MANUAL',
  'BANK_TRANSFER_CD_MANUAL',
  'MTN_MOMO_RW_MANUAL',
  'AIRTEL_MONEY_RW_MANUAL',
  'BANK_TRANSFER_RW_MANUAL',
]);

const SYNTHETIC_REF_PATTERN =
  /^(PESA-WDR-|PESA-PAYOUT-|PESAPAL-WDR-|PESAPAL-PAYOUT-|AUTO-|SIM-|MOCK-|FAKE-|TEST-|DUMMY-|GENERATED-|PLACEHOLDER)/i;
const PLACEHOLDER_REF_LITERALS = new Set([
  'N/A',
  'NA',
  'NONE',
  'NULL',
  'TBD',
  'PENDING',
  'UNKNOWN',
  'TEST',
  '000000',
  '123456',
  'DUMMY',
]);

export function validateAuthenticPayoutProof(params: {
  payoutChannel?: unknown;
  externalReference?: unknown;
  evidenceReference?: unknown;
  requireChannel?: boolean;
}): { payoutChannel: string; externalReference: string; evidenceReference: string } {
  const payoutChannel = normalizeRwfText(params.payoutChannel, 64).toUpperCase();
  if (params.requireChannel !== false || payoutChannel) {
    if (!ALLOWED_PAYOUT_CHANNELS.has(payoutChannel)) {
      throw Object.assign(
        new Error(
          `Valid manual external payoutChannel is required (${Array.from(ALLOWED_PAYOUT_CHANNELS).join(', ')}).`
        ),
        { statusCode: 400 }
      );
    }
  }

  const externalReference = normalizeRwfText(params.externalReference, 120);
  if (!externalReference || externalReference.length < 6) {
    throw Object.assign(
      new Error('Authentic external transfer transaction reference (minimum 6 characters) is required.'),
      { statusCode: 400 }
    );
  }
  if (
    SYNTHETIC_REF_PATTERN.test(externalReference) ||
    PLACEHOLDER_REF_LITERALS.has(externalReference.toUpperCase())
  ) {
    throw Object.assign(
      new Error(
        `Rejected invalid/synthetic external reference '${externalReference}'. Provide the genuine provider/bank transfer reference.`
      ),
      { statusCode: 400 }
    );
  }

  const evidenceReference = normalizeRwfText(params.evidenceReference, 120);
  if (!evidenceReference || evidenceReference.length < 5) {
    throw Object.assign(
      new Error('Receipt / settlement evidence reference (minimum 5 characters) is required.'),
      { statusCode: 400 }
    );
  }
  if (
    SYNTHETIC_REF_PATTERN.test(evidenceReference) ||
    PLACEHOLDER_REF_LITERALS.has(evidenceReference.toUpperCase())
  ) {
    throw Object.assign(
      new Error(`Rejected invalid/synthetic evidence reference '${evidenceReference}'.`),
      { statusCode: 400 }
    );
  }

  return {
    payoutChannel: payoutChannel || 'MANUAL_TREASURY_TRANSFER',
    externalReference,
    evidenceReference,
  };
}

let withdrawalEventSeq = 0;

function generateChronologicalEventId(): string {
  withdrawalEventSeq = (withdrawalEventSeq + 1) % 100000;
  return `wwe_${Date.now().toString().padStart(15, '0')}_${String(withdrawalEventSeq).padStart(5, '0')}_${crypto
    .randomBytes(3)
    .toString('hex')}`;
}

async function recordWithdrawalEvent(
  trx: IDatabaseExecutor,
  event: {
    withdrawalId: string;
    userId: string;
    action: string;
    fromStatus: string;
    toStatus: string;
    actorId: string;
    payoutChannel?: string | null;
    externalReference?: string | null;
    evidenceReference?: string | null;
    notes?: string | null;
    metadata?: Record<string, unknown>;
  }
) {
  await trx.execute(
    `INSERT INTO wallet_withdrawal_events (
      id, withdrawal_id, user_id, action, from_status, to_status, actor_id,
      payout_channel, external_reference, evidence_reference, notes, metadata_json, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      generateChronologicalEventId(),
      event.withdrawalId,
      event.userId,
      event.action,
      event.fromStatus,
      event.toStatus,
      event.actorId,
      event.payoutChannel || null,
      event.externalReference || null,
      event.evidenceReference || null,
      event.notes || null,
      event.metadata ? JSON.stringify(event.metadata) : null,
      toSqlDateTime(),
    ]
  );
}

const DEPOSIT_EVIDENCE_ROOT = path.resolve(process.cwd(), 'uploads', 'deposit-evidence');
const REVERSAL_EVIDENCE_ROOT = path.resolve(process.cwd(), 'uploads', 'reversal-evidence');
const MAX_DEPOSIT_EVIDENCE_BYTES = 3 * 1024 * 1024; // 3 MB decoded limit

const ALLOWED_DEPOSIT_METHODS: Record<string, { label: string; evidenceRequired: boolean }> = {
  BANK_TRANSFER_USD: { label: 'USD Bank Wire / Deposit', evidenceRequired: true },
  MOBILE_MONEY_USD_AGENT: { label: 'USD Mobile Money Agent Receipt', evidenceRequired: true },
  CARD_MANUAL_RECEIPT_USD: { label: 'USD Card / POS Slip', evidenceRequired: true },
  CASH_OFFICE_USD: { label: 'Cash Office Counter Receipt (USD)', evidenceRequired: false },
};

const DEPOSIT_EVIDENCE_MIME_MAP: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
};

const HAS_AUTOMATED_PROVIDER_REVERSAL_INTEGRATION = false;
const ADMIN_MANUAL_REVERSAL_EVIDENCE_SOURCE = 'MANUALLY_VERIFIED_EVIDENCE' as const;
const SYSTEM_PROVIDER_REVERSAL_EVIDENCE_SOURCE = 'PROVIDER_CONFIRMED_EVIDENCE' as const;
const ALLOWED_REVERSAL_EVIDENCE_SOURCES = new Set<string>([
  ADMIN_MANUAL_REVERSAL_EVIDENCE_SOURCE,
  SYSTEM_PROVIDER_REVERSAL_EVIDENCE_SOURCE,
]);

export function normalizeDepositReference(raw: unknown): { raw: string; normalized: string } {
  const cleaned = normalizeRwfText(raw, 120);
  if (!cleaned || cleaned.length < 6) {
    throw Object.assign(
      new Error('Authentic payment reference (minimum 6 characters) is required.'),
      { statusCode: 400, code: 'INVALID_PAYMENT_REFERENCE' }
    );
  }
  if (SYNTHETIC_REF_PATTERN.test(cleaned) || PLACEHOLDER_REF_LITERALS.has(cleaned.toUpperCase())) {
    throw Object.assign(
      new Error(`Rejected invalid or placeholder payment reference '${cleaned}'.`),
      { statusCode: 400, code: 'INVALID_PAYMENT_REFERENCE' }
    );
  }
  const normalized = cleaned.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (normalized.length < 6) {
    throw Object.assign(
      new Error('Payment reference must contain at least 6 alphanumeric characters.'),
      { statusCode: 400, code: 'INVALID_PAYMENT_REFERENCE' }
    );
  }
  return { raw: cleaned, normalized };
}

function verifyEvidenceMagicBytes(buf: Buffer, mime: string): boolean {
  if (buf.length < 16) return false;
  if (mime === 'image/png') {
    return (
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    );
  }
  if (mime === 'image/jpeg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mime === 'image/webp') {
    return (
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  if (mime === 'application/pdf') {
    return buf.subarray(0, 5).toString('ascii') === '%PDF-';
  }
  return false;
}

interface StoredEvidenceFileResult {
  relativeFileName: string;
  absolutePath: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

function validateAndStoreEvidenceFile(
  rootDir: string,
  filePrefix: string,
  label: string,
  params: {
    evidenceBase64?: unknown;
    evidenceFileName?: unknown;
    evidenceMimeType?: unknown;
  }
): StoredEvidenceFileResult {
  let rawBase64 = typeof params.evidenceBase64 === 'string' ? params.evidenceBase64.trim() : '';
  let declaredMime = normalizeRwfText(params.evidenceMimeType, 80).toLowerCase();
  if (declaredMime === 'image/jpg') declaredMime = 'image/jpeg';

  const dataUrlMatch = rawBase64.match(/^data:([^;]+);base64,(.+)$/i);
  if (dataUrlMatch) {
    if (!declaredMime) declaredMime = dataUrlMatch[1].trim().toLowerCase();
    if (declaredMime === 'image/jpg') declaredMime = 'image/jpeg';
    rawBase64 = dataUrlMatch[2].trim();
  }

  if (!rawBase64) {
    throw Object.assign(new Error(`${label} file content is required.`), {
      statusCode: 400,
      code: 'EVIDENCE_REQUIRED',
    });
  }

  const ext = DEPOSIT_EVIDENCE_MIME_MAP[declaredMime];
  if (!ext) {
    throw Object.assign(
      new Error(`Unsupported ${label.toLowerCase()} file type. Allowed formats: PNG, JPEG, WEBP, or PDF.`),
      { statusCode: 400, code: 'INVALID_EVIDENCE_TYPE' }
    );
  }

  const cleanB64 = rawBase64.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=]+$/.test(cleanB64)) {
    throw Object.assign(new Error(`Invalid base64 encoding for ${label.toLowerCase()}.`), {
      statusCode: 400,
      code: 'INVALID_EVIDENCE_ENCODING',
    });
  }

  const buf = Buffer.from(cleanB64, 'base64');
  if (buf.length < 16 || buf.length > MAX_DEPOSIT_EVIDENCE_BYTES) {
    throw Object.assign(
      new Error(
        `${label} size must be between 16 bytes and ${Math.round(MAX_DEPOSIT_EVIDENCE_BYTES / (1024 * 1024))} MB.`
      ),
      { statusCode: 400, code: 'INVALID_EVIDENCE_SIZE' }
    );
  }

  if (!verifyEvidenceMagicBytes(buf, declaredMime)) {
    throw Object.assign(
      new Error(`${label} binary signature does not match declared MIME type (${declaredMime}).`),
      { statusCode: 400, code: 'EVIDENCE_SIGNATURE_MISMATCH' }
    );
  }

  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const originalName =
    normalizeRwfText(params.evidenceFileName, 160).replace(/[^A-Za-z0-9._-]/g, '_') ||
    `${filePrefix}evidence${ext}`;
  const storedName = `${filePrefix}${crypto.randomUUID()}${ext}`;

  fs.mkdirSync(rootDir, { recursive: true });
  const resolved = path.resolve(rootDir, storedName);
  if (!resolved.startsWith(rootDir + path.sep)) {
    throw Object.assign(new Error('Invalid evidence storage path.'), { statusCode: 400 });
  }
  fs.writeFileSync(resolved, buf, { mode: 0o600 });

  return {
    relativeFileName: storedName,
    absolutePath: resolved,
    originalName,
    mimeType: declaredMime,
    sizeBytes: buf.length,
    sha256,
  };
}

function validateAndStoreDepositEvidence(params: {
  evidenceBase64?: unknown;
  evidenceFileName?: unknown;
  evidenceMimeType?: unknown;
}): StoredEvidenceFileResult {
  return validateAndStoreEvidenceFile(
    DEPOSIT_EVIDENCE_ROOT,
    'dep_evid_',
    'Payment evidence',
    params
  );
}

function validateAndStoreReversalEvidence(params: {
  evidenceBase64?: unknown;
  evidenceFileName?: unknown;
  evidenceMimeType?: unknown;
}): StoredEvidenceFileResult {
  return validateAndStoreEvidenceFile(
    REVERSAL_EVIDENCE_ROOT,
    'rev_evid_',
    'Return-of-funds evidence',
    params
  );
}

function deleteEvidenceFileSafe(rootDir: string, relativeFileName: string | null | undefined) {
  if (!relativeFileName) return;
  try {
    const safeName = path.basename(String(relativeFileName));
    const resolved = path.resolve(rootDir, safeName);
    if (resolved.startsWith(rootDir + path.sep) && fs.existsSync(resolved)) {
      fs.unlinkSync(resolved);
    }
  } catch {
    // non-fatal cleanup
  }
}

function deleteDepositEvidenceSafe(relativeFileName: string | null | undefined) {
  deleteEvidenceFileSafe(DEPOSIT_EVIDENCE_ROOT, relativeFileName);
}

function deleteReversalEvidenceSafe(relativeFileName: string | null | undefined) {
  deleteEvidenceFileSafe(REVERSAL_EVIDENCE_ROOT, relativeFileName);
}

function verifyStoredEvidenceIntegrity(params: {
  rootDir: string;
  relativeFilePath: string | null | undefined;
  expectedSha256: string | null | undefined;
}): { fileBuf: Buffer; safeFileName: string } {
  if (!params.relativeFilePath) {
    throw Object.assign(new Error('Supporting evidence document is missing.'), {
      statusCode: 404,
      code: 'EVIDENCE_REQUIRED',
    });
  }
  const safeFileName = path.basename(String(params.relativeFilePath));
  if (safeFileName !== String(params.relativeFilePath).trim()) {
    throw Object.assign(new Error('Invalid evidence storage reference.'), {
      statusCode: 409,
      code: 'EVIDENCE_INTEGRITY_ERROR',
    });
  }
  const resolvedPath = path.resolve(params.rootDir, safeFileName);
  if (!resolvedPath.startsWith(params.rootDir + path.sep) || !fs.existsSync(resolvedPath)) {
    throw Object.assign(new Error('Evidence file could not be located on secure storage.'), {
      statusCode: 404,
      code: 'EVIDENCE_MISSING',
    });
  }
  const fileBuf = fs.readFileSync(resolvedPath);
  if (params.expectedSha256) {
    const actualSha = crypto.createHash('sha256').update(fileBuf).digest('hex');
    if (!timingSafeEqualHex(actualSha, params.expectedSha256)) {
      throw Object.assign(new Error('Evidence integrity check failed (SHA-256 mismatch).'), {
        statusCode: 409,
        code: 'EVIDENCE_SHA256_MISMATCH',
      });
    }
  }
  return { fileBuf, safeFileName };
}

function sanitizeDepositRow(row: any, scope: 'member' | 'admin' = 'member') {
  if (!row) return row;
  const { evidence_file_path, ...rest } = row;
  const hasEvidence = Boolean(evidence_file_path);
  return {
    ...rest,
    has_evidence: hasEvidence,
    evidence_url: hasEvidence
      ? scope === 'admin'
        ? `/api/admin/wallets/deposits/${row.id}/evidence`
        : `/api/wallet/deposits/${row.id}/evidence`
      : null,
  };
}

function sanitizeWithdrawalRow(row: any, scope: 'member' | 'admin' = 'admin') {
  if (!row) return row;
  const { reversal_evidence_file_path, ...rest } = row;
  const hasReversalEvidence = Boolean(reversal_evidence_file_path);
  const evSource = row.reversal_evidence_source
    ? String(row.reversal_evidence_source).trim().toUpperCase()
    : null;
  const verificationMode =
    evSource === SYSTEM_PROVIDER_REVERSAL_EVIDENCE_SOURCE && HAS_AUTOMATED_PROVIDER_REVERSAL_INTEGRATION
      ? 'PROVIDER_API_CONFIRMED'
      : evSource === ADMIN_MANUAL_REVERSAL_EVIDENCE_SOURCE
        ? 'ADMIN_MANUAL_REVIEW'
        : evSource === SYSTEM_PROVIDER_REVERSAL_EVIDENCE_SOURCE
          ? 'UNVERIFIED_PROVIDER_CLAIM'
          : null;
  return {
    ...rest,
    has_reversal_evidence: hasReversalEvidence,
    reversal_verification_mode: verificationMode,
    reversal_provider_api_confirmed: Boolean(
      evSource === SYSTEM_PROVIDER_REVERSAL_EVIDENCE_SOURCE && HAS_AUTOMATED_PROVIDER_REVERSAL_INTEGRATION
    ),
    reversal_evidence_url:
      hasReversalEvidence && scope === 'admin'
        ? `/api/admin/wallets/withdrawals/${row.id}/reversal-evidence`
        : null,
  };
}

async function recordDepositEvent(
  trx: IDatabaseExecutor,
  event: {
    depositId: string;
    userId: string;
    action: string;
    fromStatus: string;
    toStatus: string;
    actorId: string;
    notes?: string | null;
    metadata?: Record<string, unknown>;
  }
) {
  withdrawalEventSeq = (withdrawalEventSeq + 1) % 100000;
  const eventId = `wde_${Date.now().toString().padStart(15, '0')}_${String(withdrawalEventSeq).padStart(5, '0')}_${crypto
    .randomBytes(3)
    .toString('hex')}`;
  await trx.execute(
    `INSERT INTO wallet_deposit_events (
      id, deposit_id, user_id, action, from_status, to_status, actor_id, notes, metadata_json, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      eventId,
      event.depositId,
      event.userId,
      event.action,
      event.fromStatus,
      event.toStatus,
      event.actorId,
      event.notes || null,
      event.metadata ? JSON.stringify(event.metadata) : null,
      toSqlDateTime(),
    ]
  );
}

export function mapClassificationToCreditConfig(classification: string): {
  transactionType: string;
  transactionCategory: string;
  fundingSourceType: string;
  isWithdrawable: boolean;
  bucketTarget: 'AVAILABLE' | 'PROMOTIONAL';
} {
  switch (String(classification || '').trim().toUpperCase()) {
    case 'PROMO_CREDIT':
      return {
        transactionType: 'PROMOTIONAL_CREDIT',
        transactionCategory: 'PROMOTIONAL_CREDIT',
        fundingSourceType: 'AURUM_PROMOTIONAL_BUDGET',
        isWithdrawable: false,
        bucketTarget: 'PROMOTIONAL',
      };
    case 'REFUND':
      return {
        transactionType: 'REFUND_CREDIT',
        transactionCategory: 'REFUND',
        fundingSourceType: 'AURUM_REFUND_POOL',
        isWithdrawable: true,
        bucketTarget: 'AVAILABLE',
      };
    case 'PAYMENT_CORRECTION':
      return {
        transactionType: 'PAYMENT_CORRECTION_CREDIT',
        transactionCategory: 'PAYMENT_CORRECTION',
        fundingSourceType: 'AURUM_TREASURY_CORRECTION',
        isWithdrawable: true,
        bucketTarget: 'AVAILABLE',
      };
    case 'VERIFIED_EXTERNAL_FUNDING':
      return {
        transactionType: 'VERIFIED_EXTERNAL_FUNDING',
        transactionCategory: 'EXTERNAL_FUNDING',
        fundingSourceType: 'VERIFIED_EXTERNAL_MOMO_OR_BANK',
        isWithdrawable: true,
        bucketTarget: 'AVAILABLE',
      };
    case 'OTHER_AUTHORIZED_CREDIT':
      return {
        transactionType: 'OTHER_AUTHORIZED_CREDIT',
        transactionCategory: 'OTHER_AUTHORIZED_CREDIT',
        fundingSourceType: 'AURUM_AUTHORIZED_TREASURY',
        isWithdrawable: true,
        bucketTarget: 'AVAILABLE',
      };
    default:
      throw Object.assign(
        new Error(
          `Invalid credit classification '${classification}'. Manual top-ups cannot fabricate task approval rewards and must use one of: PROMO_CREDIT, REFUND, PAYMENT_CORRECTION, VERIFIED_EXTERNAL_FUNDING, OTHER_AUTHORIZED_CREDIT.`
        ),
        { statusCode: 400 }
      );
  }
}

export type WalletCreditApprovalMode = 'SINGLE' | 'DUAL';

export function normalizeWalletCreditApprovalMode(value: unknown): WalletCreditApprovalMode {
  return String(value ?? '').trim().toUpperCase() === 'SINGLE' ? 'SINGLE' : 'DUAL';
}

function parseRoleExpiryMs(raw: unknown): number | null {
  if (!raw) return null;
  const str = String(raw).trim();
  if (!str) return null;
  const isoCandidate = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(str)
    ? str.replace(' ', 'T') + (str.endsWith('Z') ? '' : 'Z')
    : str;
  const ms = Date.parse(isoCandidate);
  return Number.isNaN(ms) ? null : ms;
}

function isRoleAssignmentActiveNow(expiresAt: unknown, nowMs: number): boolean {
  if (expiresAt === null || expiresAt === undefined || String(expiresAt).trim() === '') {
    return true;
  }
  const ms = parseRoleExpiryMs(expiresAt);
  if (ms === null) return false;
  return ms > nowMs;
}

export async function isActiveSuperAdministrator(
  executor: IDatabaseExecutor,
  userId: string
): Promise<boolean> {
  const trimmedId = String(userId || '').trim();
  if (!trimmedId) return false;

  const userRow = await executor.queryOne<any>(
    `SELECT id, status, COALESCE(is_demo, 0) AS is_demo, deleted_at
     FROM users
     WHERE id = ?`,
    [trimmedId]
  );
  if (
    !userRow ||
    userRow.deleted_at ||
    Number(userRow.is_demo || 0) === 1 ||
    String(userRow.status || '').toUpperCase() !== 'ACTIVE'
  ) {
    return false;
  }

  const roleRows = await executor.queryAll<any>(
    `SELECT ur.role_id, ur.expires_at,
            COALESCE(ur.is_active, 1) AS ur_active,
            COALESCE(r.is_active, 1) AS role_active
     FROM user_roles ur
     JOIN roles r ON ur.role_id = r.id
     WHERE ur.user_id = ?
       AND ur.role_id = 'ROLE_SUPER_ADMIN'`,
    [trimmedId]
  );

  const nowMs = Date.now();
  return roleRows.some(
    (row) =>
      Number(row.ur_active ?? 1) === 1 &&
      Number(row.role_active ?? 1) === 1 &&
      isRoleAssignmentActiveNow(row.expires_at, nowMs)
  );
}

export async function getWalletGovernanceConfig(client: IDatabaseExecutor = db): Promise<{
  dualApprovalThresholdUsdCents: number;
  dualApprovalThresholdRwf: number;
  creditApprovalMode: WalletCreditApprovalMode;
  reversalRequiresDualApproval: boolean;
  withdrawalRequiresDualControl: boolean;
  minimumWithdrawalUsdCents: number;
  minimumWithdrawalRwf: number;
}> {
  const rows = await client.queryAll<any>(
    `SELECT setting_key, setting_value
     FROM system_settings
     WHERE setting_key IN (
       'WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS',
       'WALLET_CREDIT_APPROVAL_MODE',
       'WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL',
       'WALLET_WITHDRAWAL_REQUIRES_DUAL_CONTROL',
       'MINIMUM_PAYOUT_USD_CENTS'
     )`
  );
  const map = new Map(rows.map((r: any) => [r.setting_key, r.setting_value]));
  const threshold = Number.parseInt(
    String(map.get('WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS') ?? String(WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS)),
    10
  );
  const minWithdrawalUsdCents = Number.parseInt(
    String(map.get('MINIMUM_PAYOUT_USD_CENTS') ?? String(MINIMUM_PAYOUT_USD_CENTS)),
    10
  );
  const creditApprovalMode = normalizeWalletCreditApprovalMode(map.get('WALLET_CREDIT_APPROVAL_MODE'));
  const reversalSetting = String(map.get('WALLET_REVERSAL_REQUIRES_DUAL_APPROVAL') ?? 'true').toLowerCase();
  const withdrawalDualSetting = String(map.get('WALLET_WITHDRAWAL_REQUIRES_DUAL_CONTROL') ?? 'true').toLowerCase();

  const resolvedThreshold =
    Number.isFinite(threshold) && threshold >= 0 ? threshold : WALLET_DUAL_APPROVAL_THRESHOLD_USD_CENTS;
  const resolvedMinPayout =
    Number.isFinite(minWithdrawalUsdCents) && minWithdrawalUsdCents > 0
      ? minWithdrawalUsdCents
      : MINIMUM_PAYOUT_USD_CENTS;

  return {
    dualApprovalThresholdUsdCents: resolvedThreshold,
    dualApprovalThresholdRwf: resolvedThreshold,
    creditApprovalMode,
    reversalRequiresDualApproval: reversalSetting !== 'false',
    withdrawalRequiresDualControl: withdrawalDualSetting !== 'false',
    minimumWithdrawalUsdCents: resolvedMinPayout,
    minimumWithdrawalRwf: resolvedMinPayout,
  };
}

/**
 * Core atomic wallet ledger posting inside an active database transaction.
 * Locks the `wallets` row with FOR UPDATE, enforces idempotency, freeze rules,
 * and non-negative integer invariants.
 */
export async function applyWalletTransactionInTrx(
  trx: IDatabaseExecutor,
  input: ApplyWalletTxInput
): Promise<{ idempotentReplay: boolean; transaction: any; wallet: any }> {
  const idempotencyKey = String(input.idempotencyKey || '').trim();
  if (!idempotencyKey || idempotencyKey.length > 140) {
    throw Object.assign(new Error('Valid idempotencyKey (1..140 characters) is required.'), {
      statusCode: 400,
      code: 'INVALID_IDEMPOTENCY_KEY',
    });
  }

  const absAmount = assertPositiveIntRwf(input.amount, 'Transaction amount');
  const wallet = await trx.queryOne<any>('SELECT * FROM wallets WHERE user_id = ? FOR UPDATE', [input.userId]);
  if (!wallet) {
    throw Object.assign(new Error(`Member wallet not found for user '${input.userId}'.`), { statusCode: 404 });
  }

  const walletCurrency =
    String(wallet.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() || MARKET_CONFIG.primaryCurrency;
  if (input.currency) {
    const requestedCurrency = String(input.currency).trim().toUpperCase();
    if (requestedCurrency && requestedCurrency !== walletCurrency) {
      throw Object.assign(
        new Error(
          `Currency mismatch: wallet is denominated in ${walletCurrency}, cannot apply ${requestedCurrency} transaction.`
        ),
        { statusCode: 409, code: 'CURRENCY_MISMATCH' }
      );
    }
  }

  const txCurrency = walletCurrency;
  const bucketTarget = input.bucketTarget || 'AVAILABLE';
  const normalizedOpType = String(input.transactionType || '').trim().toUpperCase();
  const normalizedCategory = String(input.transactionCategory || '').trim().toUpperCase();
  const normalizedStatus = String(input.status || 'COMPLETED').trim().toUpperCase();
  const normalizedRefType = String(input.referenceType || '').trim().toUpperCase();
  const normalizedRefId = String(input.referenceId || '').trim();
  const normalizedFundingSource = String(input.fundingSourceType || '').trim().toUpperCase();
  const normalizedFundingClass = input.fundingClassification
    ? String(input.fundingClassification).trim().toUpperCase()
    : null;
  const normalizedExtRef = input.externalReference ? String(input.externalReference).trim() : null;
  const normalizedRevTxId = input.reversedTransactionId ? String(input.reversedTransactionId).trim() : null;

  let effectiveDirection = input.direction;
  if (bucketTarget === 'RESERVE_HOLD') effectiveDirection = 'DEBIT';
  else if (bucketTarget === 'RESERVED_RELEASE') effectiveDirection = 'CREDIT';
  else if (bucketTarget === 'RESERVED_SETTLEMENT') effectiveDirection = 'NEUTRAL';
  else if (bucketTarget === 'PAID_REVERSAL') effectiveDirection = 'CREDIT';

  const payloadHash = computeCanonicalPayloadHash({
    ownerId: String(input.userId),
    operationType: normalizedOpType,
    transactionCategory: normalizedCategory,
    direction: effectiveDirection,
    amount: absAmount,
    currency: txCurrency,
    bucketTarget,
    status: normalizedStatus,
    referenceType: normalizedRefType,
    referenceId: normalizedRefId,
    fundingSourceType: normalizedFundingSource,
    fundingClassification: normalizedFundingClass,
    isWithdrawable: input.isWithdrawable === false ? 0 : 1,
    externalReference: normalizedExtRef,
    reversedTransactionId: normalizedRevTxId,
    description: normalizeRwfText(input.description, 500),
    reason: input.reason ? normalizeRwfText(input.reason, 500) : null,
    metadata: input.metadata || null,
  });

  const nowSql = toSqlDateTime();

  // Check central idempotency registry first without silently creating a record over a legacy row
  const existingKeyRecord = await trx.queryOne<any>(
    'SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
    [idempotencyKey]
  );

  if (existingKeyRecord) {
    const ownerMatch = String(existingKeyRecord.owner_id) === String(input.userId);
    const opMatch = String(existingKeyRecord.operation_type || '').trim().toUpperCase() === normalizedOpType;
    const amountMatch = Number(existingKeyRecord.amount) === absAmount;
    const currencyMatch = String(existingKeyRecord.currency || 'USD').trim().toUpperCase() === txCurrency;
    const hashMatch = timingSafeEqualHex(existingKeyRecord.payload_hash, payloadHash);
    if (!ownerMatch || !opMatch || !amountMatch || !currencyMatch || !hashMatch) {
      throw buildIdempotencyConflictError();
    }
    const existingTx = await trx.queryOne<any>(
      'SELECT * FROM wallet_transactions WHERE idempotency_key = ? LIMIT 1',
      [idempotencyKey]
    );
    if (!existingTx || String(existingTx.user_id) !== String(input.userId)) {
      throw buildIdempotencyConflictError();
    }
    return { idempotentReplay: true, transaction: existingTx, wallet };
  }

  // Fallback compatibility check if a pre-V25 wallet_transactions row exists without a central key record.
  // Strict policy: verify every reconstructible field, never accept ambiguous equivalence, and never
  // overwrite or backfill a missing historical hash from an unverified replay request.
  const legacyTx = await trx.queryOne<any>(
    'SELECT * FROM wallet_transactions WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
    [idempotencyKey]
  );
  if (legacyTx) {
    const isLegacyEquivalent = (): boolean => {
      if (String(legacyTx.user_id) !== String(input.userId)) return false;
      if (String(legacyTx.transaction_type || '').trim().toUpperCase() !== normalizedOpType) return false;
      if (String(legacyTx.transaction_category || '').trim().toUpperCase() !== normalizedCategory) return false;
      if (String(legacyTx.direction || '').trim().toUpperCase() !== effectiveDirection) return false;

      const legacyRawAmt = Number(legacyTx.amount);
      if (!Number.isFinite(legacyRawAmt) || Math.abs(legacyRawAmt) !== absAmount) return false;
      if (effectiveDirection === 'DEBIT' && legacyRawAmt >= 0) return false;
      if (effectiveDirection !== 'DEBIT' && legacyRawAmt <= 0) return false;

      if (String(legacyTx.currency || 'USD').trim().toUpperCase() !== txCurrency) return false;
      if (String(legacyTx.status || 'COMPLETED').trim().toUpperCase() !== normalizedStatus) return false;
      if (String(legacyTx.reference_type || '').trim().toUpperCase() !== normalizedRefType) return false;
      if (String(legacyTx.reference_id || '').trim() !== normalizedRefId) return false;
      if (String(legacyTx.funding_source_type || '').trim().toUpperCase() !== normalizedFundingSource) return false;

      const legacyFundingClass = legacyTx.funding_classification
        ? String(legacyTx.funding_classification).trim().toUpperCase()
        : null;
      if (legacyFundingClass !== normalizedFundingClass) return false;

      if (legacyTx.is_withdrawable === null || legacyTx.is_withdrawable === undefined) return false;
      const legacyWithdrawable = Number(legacyTx.is_withdrawable) === 0 ? 0 : 1;
      const inputWithdrawable = input.isWithdrawable === false ? 0 : 1;
      if (legacyWithdrawable !== inputWithdrawable) return false;

      const legacyExtRef = legacyTx.external_reference ? String(legacyTx.external_reference).trim() : null;
      if (legacyExtRef !== normalizedExtRef) return false;

      const legacyRevTxId = legacyTx.reversed_transaction_id ? String(legacyTx.reversed_transaction_id).trim() : null;
      if (legacyRevTxId !== normalizedRevTxId) return false;

      if (normalizeRwfText(legacyTx.description || '', 500) !== normalizeRwfText(input.description, 500)) {
        return false;
      }
      const legacyReason = legacyTx.reason ? normalizeRwfText(legacyTx.reason, 500) : null;
      const inputReason = input.reason ? normalizeRwfText(input.reason, 500) : null;
      if (legacyReason !== inputReason) return false;

      let parsedMeta: Record<string, unknown> | null = null;
      if (legacyTx.metadata_json !== null && legacyTx.metadata_json !== undefined && String(legacyTx.metadata_json).trim() !== '') {
        try {
          const decoded =
            typeof legacyTx.metadata_json === 'string' ? JSON.parse(legacyTx.metadata_json) : legacyTx.metadata_json;
          if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
            return false;
          }
          parsedMeta = decoded as Record<string, unknown>;
        } catch {
          return false;
        }
      }

      // Verify bucket target equivalence
      const explicitLegacyBucket =
        parsedMeta && typeof parsedMeta.bucketTarget === 'string' && parsedMeta.bucketTarget.trim()
          ? parsedMeta.bucketTarget.trim().toUpperCase()
          : null;
      if (explicitLegacyBucket) {
        if (explicitLegacyBucket !== bucketTarget) return false;
      } else {
        const eff = classifyWalletLedgerTx(legacyTx);
        if (eff.ruleApplied.startsWith('FALLBACK_')) return false;
        if (bucketTarget === 'RESERVE_HOLD') {
          if (eff.ruleApplied !== 'WITHDRAWAL_RESERVE_HOLD' && eff.ruleApplied !== 'FRIDAY_BATCH_RESERVE_HOLD') {
            return false;
          }
        } else if (bucketTarget === 'RESERVED_RELEASE') {
          if (eff.ruleApplied !== 'RESERVED_WITHDRAWAL_RELEASE') return false;
        } else if (bucketTarget === 'RESERVED_SETTLEMENT') {
          if (eff.ruleApplied !== 'PAYOUT_DISBURSEMENT_SETTLEMENT') return false;
        } else if (bucketTarget === 'PAID_REVERSAL') {
          if (eff.ruleApplied !== 'COMPLETED_PAYOUT_REVERSAL') return false;
        } else if (bucketTarget === 'PROMOTIONAL') {
          if (eff.bucket !== 'PROMOTIONAL') return false;
        } else {
          // AVAILABLE
          if (
            eff.bucket !== 'AVAILABLE' ||
            eff.ruleApplied === 'RESERVED_WITHDRAWAL_RELEASE' ||
            eff.ruleApplied === 'LEGACY_DIRECT_PAYOUT_DEBIT'
          ) {
            return false;
          }
        }
      }

      // Compare semantic metadata (excluding internal runtime balance snapshot fields)
      const INTERNAL_META_KEYS = new Set([
        'bucketTarget',
        'promoBefore',
        'promoAfter',
        'promoDelta',
        'reservedBefore',
        'reservedAfter',
      ]);
      const legacyUserMeta: Record<string, unknown> = {};
      if (parsedMeta) {
        for (const [k, v] of Object.entries(parsedMeta)) {
          if (!INTERNAL_META_KEYS.has(k) && v !== undefined) {
            legacyUserMeta[k] = v;
          }
        }
      }
      const inputUserMeta: Record<string, unknown> = {};
      if (input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)) {
        for (const [k, v] of Object.entries(input.metadata)) {
          if (v !== undefined) {
            inputUserMeta[k] = v;
          }
        }
      }
      if (JSON.stringify(canonicalizeJson(legacyUserMeta)) !== JSON.stringify(canonicalizeJson(inputUserMeta))) {
        return false;
      }

      if (legacyTx.idempotency_payload_hash) {
        if (!timingSafeEqualHex(legacyTx.idempotency_payload_hash, payloadHash)) return false;
      }

      return true;
    };

    if (!isLegacyEquivalent()) {
      throw buildIdempotencyConflictError();
    }

    return { idempotentReplay: true, transaction: legacyTx, wallet };
  }

  const { claimed } = await claimOrVerifyIdempotencyKeyInTrx(trx, {
    idempotencyKey,
    ownerId: String(input.userId),
    operationType: normalizedOpType,
    amount: absAmount,
    currency: txCurrency,
    referenceType: normalizedRefType,
    referenceId: normalizedRefId,
    payloadHash,
    createdAt: nowSql,
  });

  if (!claimed) {
    const existingTx = await trx.queryOne<any>(
      'SELECT * FROM wallet_transactions WHERE idempotency_key = ? LIMIT 1',
      [idempotencyKey]
    );
    if (
      !existingTx ||
      String(existingTx.user_id) !== String(input.userId) ||
      !existingTx.idempotency_payload_hash ||
      !timingSafeEqualHex(existingTx.idempotency_payload_hash, payloadHash)
    ) {
      throw buildIdempotencyConflictError();
    }
    return { idempotentReplay: true, transaction: existingTx, wallet };
  }

  const walletStatus = String(wallet.status || 'ACTIVE').toUpperCase();

  const blockedWhenFrozen =
    walletStatus === 'FROZEN' &&
    !input.allowOnFrozenWallet &&
    (input.direction === 'DEBIT' ||
      bucketTarget === 'RESERVE_HOLD' ||
      bucketTarget === 'RESERVED_SETTLEMENT' ||
      input.transactionType === 'WITHDRAWAL_RESERVED' ||
      input.transactionType === 'PAYOUT_RESERVED' ||
      input.transactionType === 'PAYOUT_DISBURSED' ||
      input.transactionType === 'MANUAL_DEBIT' ||
      input.transactionType === 'PROMOTIONAL_DEBIT');

  if (blockedWhenFrozen) {
    throw Object.assign(
      new Error(`Wallet is currently FROZEN (${wallet.freeze_reason || 'compliance review'}). Withdrawals, payouts, and debits are blocked.`),
      { statusCode: 403 }
    );
  }

  const availBefore = Number(wallet.available_balance || 0);
  const promoBefore = Number(wallet.promotional_balance || 0);
  const reservedBefore = Number(wallet.reserved_payout_balance || 0);
  const paidBefore = Number(wallet.total_paid_earnings || 0);

  let availAfter = availBefore;
  let promoAfter = promoBefore;
  let reservedAfter = reservedBefore;
  let paidAfter = paidBefore;
  let signedLedgerAmount = absAmount;

  if (bucketTarget === 'PROMOTIONAL') {
    if (input.direction === 'CREDIT') {
      promoAfter = promoBefore + absAmount;
      signedLedgerAmount = absAmount;
    } else if (input.direction === 'DEBIT') {
      if (promoBefore < absAmount) {
        throw Object.assign(
          new Error(`Insufficient promotional balance (${formatCurrency(promoBefore, walletCurrency)} available, ${formatCurrency(absAmount, walletCurrency)} requested).`),
          { statusCode: 400 }
        );
      }
      promoAfter = promoBefore - absAmount;
      signedLedgerAmount = -absAmount;
    }
  } else if (bucketTarget === 'RESERVE_HOLD') {
    if (availBefore < absAmount) {
      throw Object.assign(
        new Error(`Insufficient withdrawable balance (${formatCurrency(availBefore, walletCurrency)} available, ${formatCurrency(absAmount, walletCurrency)} requested).`),
        { statusCode: 400 }
      );
    }
    availAfter = availBefore - absAmount;
    reservedAfter = reservedBefore + absAmount;
    signedLedgerAmount = -absAmount;
    effectiveDirection = 'DEBIT';
  } else if (bucketTarget === 'RESERVED_RELEASE') {
    if (reservedBefore < absAmount) {
      throw Object.assign(
        new Error(`Insufficient reserved withdrawal balance (${formatCurrency(reservedBefore, walletCurrency)} reserved, ${formatCurrency(absAmount, walletCurrency)} release requested).`),
        { statusCode: 409 }
      );
    }
    reservedAfter = reservedBefore - absAmount;
    availAfter = availBefore + absAmount;
    signedLedgerAmount = absAmount;
    effectiveDirection = 'CREDIT';
  } else if (bucketTarget === 'RESERVED_SETTLEMENT') {
    if (reservedBefore < absAmount) {
      throw Object.assign(
        new Error(`Insufficient reserved withdrawal balance (${formatCurrency(reservedBefore, walletCurrency)} reserved, ${formatCurrency(absAmount, walletCurrency)} settlement requested).`),
        { statusCode: 409 }
      );
    }
    reservedAfter = reservedBefore - absAmount;
    paidAfter = paidBefore + absAmount;
    signedLedgerAmount = absAmount;
    effectiveDirection = 'NEUTRAL';
  } else if (bucketTarget === 'PAID_REVERSAL') {
    if (paidBefore < absAmount) {
      throw Object.assign(
        new Error(`Insufficient paid earnings balance (${formatCurrency(paidBefore, walletCurrency)} settled, ${formatCurrency(absAmount, walletCurrency)} reversal requested).`),
        { statusCode: 409 }
      );
    }
    paidAfter = paidBefore - absAmount;
    availAfter = availBefore + absAmount;
    signedLedgerAmount = absAmount;
    effectiveDirection = 'CREDIT';
  } else {
    // AVAILABLE bucket
    if (input.direction === 'CREDIT') {
      availAfter = availBefore + absAmount;
      signedLedgerAmount = absAmount;
    } else if (input.direction === 'DEBIT') {
      if (availBefore < absAmount) {
        throw Object.assign(
          new Error(`Debit rejected: insufficient withdrawable balance (${formatCurrency(availBefore, walletCurrency)} available vs ${formatCurrency(absAmount, walletCurrency)} requested). Negative balances are prohibited.`),
          { statusCode: 400 }
        );
      }
      availAfter = availBefore - absAmount;
      signedLedgerAmount = -absAmount;
    }
  }

  if (availAfter < 0 || promoAfter < 0 || reservedAfter < 0 || paidAfter < 0) {
    throw Object.assign(new Error('Financial invariant violation: negative wallet bucket prevented.'), {
      statusCode: 409,
    });
  }

  await trx.execute(
    `UPDATE wallets
     SET available_balance = ?,
         promotional_balance = ?,
         reserved_payout_balance = ?,
         total_paid_earnings = ?,
         updated_by = ?,
         updated_at = ?
     WHERE id = ?`,
    [availAfter, promoAfter, reservedAfter, paidAfter, input.actorId || null, nowSql, wallet.id]
  );

  const txId = generateId('wtx');
  const txRef = generateTxReference('WTX');
  const promoDelta = promoAfter - promoBefore;
  const enrichedMetadata = {
    ...(input.metadata || {}),
    bucketTarget,
    promoBefore,
    promoAfter,
    promoDelta,
    reservedBefore,
    reservedAfter,
  };

  await trx.execute(
    `INSERT INTO wallet_transactions (
      id, transaction_reference, wallet_id, user_id, transaction_type, transaction_category,
      direction, amount, currency, status, balance_before, balance_after,
      reference_type, reference_id, funding_source_type, funding_classification,
      is_withdrawable, actor_id, description, reason, external_reference,
      reversed_transaction_id, metadata_json, idempotency_key, idempotency_payload_hash, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      txId,
      txRef,
      wallet.id,
      input.userId,
      input.transactionType,
      input.transactionCategory,
      effectiveDirection,
      signedLedgerAmount,
      txCurrency,
      input.status || 'COMPLETED',
      availBefore,
      availAfter,
      input.referenceType,
      input.referenceId,
      input.fundingSourceType,
      input.fundingClassification || null,
      input.isWithdrawable === false ? 0 : 1,
      input.actorId || null,
      input.description,
      input.reason || null,
      input.externalReference || null,
      input.reversedTransactionId || null,
      JSON.stringify(enrichedMetadata),
      idempotencyKey,
      payloadHash,
      nowSql,
    ]
  );

  const [createdTx, updatedWallet] = await Promise.all([
    trx.queryOne<any>('SELECT * FROM wallet_transactions WHERE id = ?', [txId]),
    trx.queryOne<any>('SELECT * FROM wallets WHERE id = ?', [wallet.id]),
  ]);

  return { idempotentReplay: false, transaction: createdTx, wallet: updatedWallet };
}

export async function computeMemberWalletMetrics(userId: string) {
  const wallet = await db.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [userId]);
  if (!wallet) return null;

  const walletCurrency =
    String(wallet.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() || MARKET_CONFIG.primaryCurrency;

  const [txRows, membershipSuccessRow, referralPaidRow, governance] = await Promise.all([
    db.queryAll<any>(
      `SELECT id, transaction_type, transaction_category, direction, amount, balance_before, balance_after,
              funding_source_type, funding_classification, is_withdrawable, status, metadata_json
       FROM wallet_transactions
       WHERE user_id = ? AND COALESCE(currency, 'USD') = ?`,
      [userId, walletCurrency]
    ),
    db.queryOne<any>(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM membership_payments
       WHERE user_id = ? AND status = 'SUCCESSFUL' AND COALESCE(currency, 'USD') = 'USD'`,
      [userId]
    ),
    db.queryOne<any>(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM referral_rewards
       WHERE referrer_user_id = ? AND status = 'PAID' AND COALESCE(currency, 'USD') = ?`,
      [userId, walletCurrency]
    ),
    getWalletGovernanceConfig(),
  ]);

  let totalApprovedTaskEarnings = 0;
  let totalReferralWalletCredits = 0;
  let totalPromotionalCredits = 0;
  let totalRefunds = 0;
  let totalAdjustmentsNet = 0;

  for (const tx of txRows) {
    const delta = Number(tx.balance_after || 0) - Number(tx.balance_before || 0);
    const tType = String(tx.transaction_type || '');
    const tCat = String(tx.transaction_category || '');

    if (tType === 'TASK_EARNING_APPROVED') {
      totalApprovedTaskEarnings += Math.max(0, Number(tx.amount || delta));
    } else if (tType === 'REFERRAL_COMMISSION' || tCat === 'REFERRAL_COMMISSION') {
      totalReferralWalletCredits += Math.max(0, delta);
    } else if (tType === 'PROMOTIONAL_CREDIT') {
      let promoDelta = Number(tx.amount || 0);
      if (tx.metadata_json) {
        try {
          const m = typeof tx.metadata_json === 'string' ? JSON.parse(tx.metadata_json) : tx.metadata_json;
          if (typeof m?.promoDelta === 'number') promoDelta = m.promoDelta;
        } catch {
          // ignore
        }
      }
      totalPromotionalCredits += Math.max(0, promoDelta);
    } else if (tType === 'REFUND_CREDIT' || tCat === 'REFUND') {
      totalRefunds += delta;
      totalAdjustmentsNet += delta;
    } else if (
      [
        'PAYMENT_CORRECTION_CREDIT',
        'VERIFIED_EXTERNAL_FUNDING',
        'OTHER_AUTHORIZED_CREDIT',
        'MANUAL_DEBIT',
        'CORRECTION_ADJUSTMENT',
        'COMPENSATING_REVERSAL',
      ].includes(tType)
    ) {
      totalAdjustmentsNet += delta;
    }
  }

  const totalReferralCommissions =
    totalReferralWalletCredits > 0 ? totalReferralWalletCredits : Number(referralPaidRow?.total || 0);
  const totalEarningsToDate = totalApprovedTaskEarnings + totalReferralWalletCredits;
  const minimumWithdrawalAmount = getMinimumWithdrawalForCurrency(walletCurrency, {
    usdCents: governance.minimumWithdrawalUsdCents,
  });

  return {
    wallet,
    metrics: {
      currency: walletCurrency,
      isLegacyNonUsdWallet: walletCurrency !== MARKET_CONFIG.primaryCurrency,
      availableBalance: Number(wallet.available_balance || 0),
      promotionalBalance: Number(wallet.promotional_balance || 0),
      pendingEarnings: Number(wallet.pending_balance || 0),
      approvedEarnings: Number(wallet.approved_balance || 0),
      reservedWithdrawalAmount: Number(wallet.reserved_payout_balance || 0),
      totalEarningsToDate,
      totalWithdrawalsToDate: Number(wallet.total_paid_earnings || 0),
      totalMembershipPayments: Number(membershipSuccessRow?.total || 0),
      totalReferralCommissions,
      totalRefundsAndAdjustments: totalAdjustmentsNet,
      totalRefunds,
      totalPromotionalCredits,
      walletStatus: String(wallet.status || 'ACTIVE'),
      minimumWithdrawalUsdCents: minimumWithdrawalAmount,
      minimumWithdrawalRwf: minimumWithdrawalAmount,
      minimumWithdrawalAmount,
    },
  };
}

export function resolveStatementPeriod(
  periodTypeRaw: string,
  startDateRaw?: string,
  endDateRaw?: string,
  lang: ServerLanguage = 'en'
): { periodType: string; label: string; startSql: string; endSql: string } {
  const isFr = lang !== 'en';
  const periodType = String(periodTypeRaw || 'LAST_30_DAYS').trim().toUpperCase();
  const now = new Date();
  let start: Date;
  let end: Date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 23, 59, 59));
  let label = isFr ? '30 derniers jours' : 'Last 30 Days';

  switch (periodType) {
    case 'LAST_7_DAYS': {
      start = new Date(end.getTime() - 7 * 86400_000 + 1000);
      label = isFr ? '7 derniers jours' : 'Last 7 Days';
      break;
    }
    case 'LAST_30_DAYS': {
      start = new Date(end.getTime() - 30 * 86400_000 + 1000);
      label = isFr ? '30 derniers jours' : 'Last 30 Days';
      break;
    }
    case 'LAST_90_DAYS': {
      start = new Date(end.getTime() - 90 * 86400_000 + 1000);
      label = isFr ? '90 derniers jours' : 'Last 90 Days';
      break;
    }
    case 'CURRENT_MONTH': {
      start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0));
      label = isFr ? `Mois en cours (${now.toISOString().slice(0, 7)})` : `Current Month (${now.toISOString().slice(0, 7)})`;
      break;
    }
    case 'PREVIOUS_MONTH': {
      const prevMonthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0, 23, 59, 59));
      const prevMonthStart = new Date(Date.UTC(prevMonthEnd.getUTCFullYear(), prevMonthEnd.getUTCMonth(), 1, 0, 0, 0));
      start = prevMonthStart;
      end = prevMonthEnd;
      label = isFr ? `Mois précédent (${prevMonthStart.toISOString().slice(0, 7)})` : `Previous Month (${prevMonthStart.toISOString().slice(0, 7)})`;
      break;
    }
    case 'CUSTOM': {
      if (!startDateRaw || !endDateRaw) {
        throw Object.assign(new Error('Custom statement period requires both startDate and endDate (YYYY-MM-DD).'), {
          statusCode: 400,
        });
      }
      const parsedStart = new Date(`${String(startDateRaw).slice(0, 10)}T00:00:00Z`);
      const parsedEnd = new Date(`${String(endDateRaw).slice(0, 10)}T23:59:59Z`);
      if (Number.isNaN(parsedStart.getTime()) || Number.isNaN(parsedEnd.getTime()) || parsedStart > parsedEnd) {
        throw Object.assign(new Error('Invalid custom statement date range. Ensure startDate <= endDate.'), {
          statusCode: 400,
        });
      }
      start = parsedStart;
      end = parsedEnd;
      label = isFr
        ? `Personnalisé (${String(startDateRaw).slice(0, 10)} au ${String(endDateRaw).slice(0, 10)})`
        : `Custom (${String(startDateRaw).slice(0, 10)} to ${String(endDateRaw).slice(0, 10)})`;
      break;
    }
    default: {
      throw Object.assign(
        new Error(`Unsupported statement period '${periodTypeRaw}'. Use LAST_7_DAYS, LAST_30_DAYS, LAST_90_DAYS, CURRENT_MONTH, PREVIOUS_MONTH, or CUSTOM.`),
        { statusCode: 400 }
      );
    }
  }

  return {
    periodType,
    label,
    startSql: toSqlDateTime(start),
    endSql: toSqlDateTime(end),
  };
}

export async function buildMemberStatementData(
  userId: string,
  periodTypeRaw: string,
  startDateRaw?: string,
  endDateRaw?: string,
  lang: ServerLanguage = 'en'
) {
  const { periodType, label, startSql, endSql } = resolveStatementPeriod(periodTypeRaw, startDateRaw, endDateRaw, lang);

  const [userRow, wallet] = await Promise.all([
    db.queryOne<any>(
      `SELECT u.id, u.email, p.first_name, p.last_name
       FROM users u
       LEFT JOIN user_profiles p ON u.id = p.user_id
       WHERE u.id = ?`,
      [userId]
    ),
    db.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [userId]),
  ]);

  if (!userRow || !wallet) {
    throw Object.assign(new Error('Member wallet not found.'), { statusCode: 404 });
  }

  const [priorTxs, periodTxs] = await Promise.all([
    db.queryAll<any>(
      `SELECT balance_before, balance_after
       FROM wallet_transactions
       WHERE user_id = ? AND created_at < ?
       ORDER BY created_at ASC, id ASC`,
      [userId, startSql]
    ),
    db.queryAll<any>(
      `SELECT *
       FROM wallet_transactions
       WHERE user_id = ? AND created_at >= ? AND created_at <= ?
       ORDER BY created_at ASC, id ASC`,
      [userId, startSql, endSql]
    ),
  ]);

  let openingBalance = 0;
  for (const ptx of priorTxs) {
    openingBalance += Number(ptx.balance_after || 0) - Number(ptx.balance_before || 0);
  }

  let totalCredits = 0;
  let totalDebits = 0;
  for (const tx of periodTxs) {
    const delta = Number(tx.balance_after || 0) - Number(tx.balance_before || 0);
    if (delta > 0) totalCredits += delta;
    else if (delta < 0) totalDebits += Math.abs(delta);
  }

  const closingBalance = openingBalance + totalCredits - totalDebits;
  const memberName = [userRow.first_name, userRow.last_name].filter(Boolean).join(' ') || userRow.email;

  return {
    statementReference: generateTxReference('STMT'),
    generatedAtIso: new Date().toISOString(),
    memberId: userRow.id,
    memberEmail: userRow.email,
    memberName,
    walletId: wallet.id,
    walletStatus: String(wallet.status || 'ACTIVE'),
    currency: wallet.currency || MARKET_CONFIG.primaryCurrency,
    periodType,
    periodLabel: label,
    periodStart: startSql,
    periodEnd: endSql,
    openingBalanceRwf: openingBalance,
    totalCreditsRwf: totalCredits,
    totalDebitsRwf: totalDebits,
    closingBalanceRwf: closingBalance,
    promotionalBalanceRwf: Number(wallet.promotional_balance || 0),
    reservedBalanceRwf: Number(wallet.reserved_payout_balance || 0),
    transactions: periodTxs,
  };
}

function escapeCsvCell(val: unknown): string {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return `"${s}"`;
}

export function buildStatementCsv(
  stmt: Awaited<ReturnType<typeof buildMemberStatementData>>,
  lang: ServerLanguage = 'en'
): string {
  const isEn = lang === 'en';
  const isLn = lang === 'ln';
  const isFr = !isEn && !isLn;
  const cur = String(stmt.currency || MARKET_CONFIG.primaryCurrency).toUpperCase();
  const lines: string[] = [];
  if (isLn) {
    lines.push(['AURUM MOKANDA YA PORTEFEUILLE YA MOSANGANI', stmt.statementReference].map(escapeCsvCell).join(','));
    lines.push(['Nkombo ya mosangani', stmt.memberName, 'ID Mosangani', stmt.memberId, 'Imele', stmt.memberEmail].map(escapeCsvCell).join(','));
    lines.push(['ID Portefeuille', stmt.walletId, 'Etat ya Portefeuille', stmt.walletStatus, 'Mbongo', cur].map(escapeCsvCell).join(','));
    lines.push(['Eleko', stmt.periodLabel, 'Banda (UTC)', stmt.periodStart, 'Kino (UTC)', stmt.periodEnd].map(escapeCsvCell).join(','));
    lines.push(
      [
        `Solde ya ebandeli (${cur})`,
        stmt.openingBalanceRwf,
        `Bakredit nyonso (${cur})`,
        stmt.totalCreditsRwf,
        `Badebit nyonso (${cur})`,
        stmt.totalDebitsRwf,
        `Solde ya suka (${cur})`,
        stmt.closingBalanceRwf,
        `Solde ya promo (${cur}) (Ekokoka kobimisa te)`,
        stmt.promotionalBalanceRwf,
      ]
        .map(escapeCsvCell)
        .join(',')
    );
    lines.push('');
    lines.push(
      [
        'Mokolo (UTC)',
        'ID Mosala',
        'Referansi ya Mosala',
        'Katégorie',
        'Lolenge',
        'Nzela',
        `Motango (${cur})`,
        `Solde Liboso (${cur})`,
        `Solde Nsima (${cur})`,
        'Etat',
        'Esika ya mbongo',
        'Ekoki kobimisama',
        'Ndimbola',
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  } else if (isFr) {
    lines.push(['AURUM RELEVÉ DE PORTEFEUILLE MEMBRE', stmt.statementReference].map(escapeCsvCell).join(','));
    lines.push(['Nom du membre', stmt.memberName, 'ID Membre', stmt.memberId, 'E-mail', stmt.memberEmail].map(escapeCsvCell).join(','));
    lines.push(['ID Portefeuille', stmt.walletId, 'Statut Portefeuille', stmt.walletStatus, 'Devise', cur].map(escapeCsvCell).join(','));
    lines.push(['Période', stmt.periodLabel, 'Du (UTC)', stmt.periodStart, 'Au (UTC)', stmt.periodEnd].map(escapeCsvCell).join(','));
    lines.push(
      [
        `Solde d’ouverture (${cur})`,
        stmt.openingBalanceRwf,
        `Total Crédits (${cur})`,
        stmt.totalCreditsRwf,
        `Total Débits (${cur})`,
        stmt.totalDebitsRwf,
        `Solde de clôture (${cur})`,
        stmt.closingBalanceRwf,
        `Solde promotionnel (${cur}) (Non retirable)`,
        stmt.promotionalBalanceRwf,
      ]
        .map(escapeCsvCell)
        .join(',')
    );
    lines.push('');
    lines.push(
      [
        'Date (UTC)',
        'ID Transaction',
        'Référence Transaction',
        'Catégorie',
        'Type',
        'Sens',
        `Montant (${cur})`,
        `Solde Avant (${cur})`,
        `Solde Après (${cur})`,
        'Statut',
        'Source de financement',
        'Retirable',
        'Description',
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  } else {
    lines.push(['AURUM MEMBER WALLET STATEMENT', stmt.statementReference].map(escapeCsvCell).join(','));
    lines.push(['Member Name', stmt.memberName, 'Member ID', stmt.memberId, 'Email', stmt.memberEmail].map(escapeCsvCell).join(','));
    lines.push(['Wallet ID', stmt.walletId, 'Wallet Status', stmt.walletStatus, 'Currency', cur].map(escapeCsvCell).join(','));
    lines.push(['Period', stmt.periodLabel, 'From (UTC)', stmt.periodStart, 'To (UTC)', stmt.periodEnd].map(escapeCsvCell).join(','));
    lines.push(
      [
        `Opening Balance (${cur})`,
        stmt.openingBalanceRwf,
        `Total Credits (${cur})`,
        stmt.totalCreditsRwf,
        `Total Debits (${cur})`,
        stmt.totalDebitsRwf,
        `Closing Balance (${cur})`,
        stmt.closingBalanceRwf,
        `Promotional Balance (${cur}) (Non-Withdrawable)`,
        stmt.promotionalBalanceRwf,
      ]
        .map(escapeCsvCell)
        .join(',')
    );
    lines.push('');
    lines.push(
      [
        'Date (UTC)',
        'Transaction ID',
        'Transaction Reference',
        'Category',
        'Type',
        'Direction',
        `Amount (${cur})`,
        `Balance Before (${cur})`,
        `Balance After (${cur})`,
        'Status',
        'Funding Source',
        'Withdrawable',
        'Description',
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }

  for (const tx of stmt.transactions) {
    lines.push(
      [
        tx.created_at,
        tx.id,
        tx.transaction_reference || tx.id,
        tx.transaction_category || tx.transaction_type,
        tx.transaction_type,
        tx.direction || (Number(tx.balance_after) >= Number(tx.balance_before) ? 'CREDIT' : 'DEBIT'),
        tx.amount,
        tx.balance_before,
        tx.balance_after,
        tx.status || 'COMPLETED',
        tx.funding_source_type || '',
        tx.is_withdrawable === 0 ? (isLn ? 'TE' : isFr ? 'NON' : 'NO') : (isLn ? 'EE' : isFr ? 'OUI' : 'YES'),
        tx.description,
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }

  return lines.join('\n') + '\n';
}

export async function decideWalletAdjustment(
  client: IDatabaseClient,
  actor: { id: string; roles?: string[] },
  params: { requestId: string; decision: string; notes?: string }
) {
  const decision = String(params.decision || '').trim().toUpperCase();
  const notes = normalizeRwfText(params.notes, 500);

  if (decision !== 'APPROVE' && decision !== 'REJECT') {
    throw Object.assign(new Error("Decision must be 'APPROVE' or 'REJECT'."), { statusCode: 400 });
  }
  if (decision === 'REJECT' && notes.length < 5) {
    throw Object.assign(new Error('Rejection notes (at least 5 characters) are required.'), { statusCode: 400 });
  }

  return client.transaction(async (trx) => {
    const reqRow = await trx.queryOne<any>(
      'SELECT * FROM wallet_adjustment_requests WHERE id = ? FOR UPDATE',
      [params.requestId]
    );
    if (!reqRow) {
      throw Object.assign(new Error('Wallet adjustment request not found.'), { statusCode: 404 });
    }
    if (reqRow.status !== 'PENDING_APPROVAL') {
      throw Object.assign(
        new Error(`Adjustment request already decided with status '${reqRow.status}'.`),
        { statusCode: 409 }
      );
    }

    if (reqRow.user_id === actor.id) {
      throw Object.assign(
        new Error(
          'Separation of Duties Violation: Wallet beneficiary cannot approve or reject adjustments on their own wallet.'
        ),
        { statusCode: 403 }
      );
    }

    // Policy invariant: ALL MANUAL_CREDIT requests require approval/rejection exclusively by
    // an active Super Administrator (ROLE_SUPER_ADMIN), regardless of amount or approval mode.
    // Unrelated adjustments (MANUAL_DEBIT, COMPENSATING_REVERSAL) preserve existing governance.
    const isManualCredit = String(reqRow.action_type || '').toUpperCase() === 'MANUAL_CREDIT';
    if (isManualCredit) {
      const superAdminAuthorized = await isActiveSuperAdministrator(trx, actor.id);
      if (!superAdminAuthorized) {
        throw Object.assign(
          new Error(
            'Forbidden: Only an active Super Administrator (ROLE_SUPER_ADMIN) can approve or reject manual wallet credit requests (MANUAL_CREDIT), regardless of amount.'
          ),
          { statusCode: 403, code: 'SUPER_ADMIN_REQUIRED' }
        );
      }
    }

    // WALLET_CREDIT_APPROVAL_MODE applies exclusively to MANUAL_CREDIT requests and is
    // snapshotted at creation time (`requires_dual_approval`). Debits, reversals, and
    // any non-MANUAL_CREDIT adjustment always require dual control.
    const requiresDualApproval = isManualCredit
      ? Number(reqRow.requires_dual_approval ?? 1) !== 0
      : true;
    const approvalMode: WalletCreditApprovalMode = requiresDualApproval ? 'DUAL' : 'SINGLE';

    if (reqRow.requested_by === actor.id) {
      throw Object.assign(
        new Error(
          requiresDualApproval
            ? 'Dual-Control Policy Violation: Initiating administrator cannot approve or reject this high-risk wallet adjustment or reversal.'
            : 'Separation of Duties Violation: Initiating administrator cannot approve or reject their own manual wallet credit request even in SINGLE mode. Another active Super Administrator must decide.'
        ),
        { statusCode: 403 }
      );
    }

    const nowSql = toSqlDateTime();

    if (decision === 'REJECT') {
      await trx.execute(
        `UPDATE wallet_adjustment_requests
         SET status = 'REJECTED', rejected_by = ?, decision_notes = ?, decided_at = ?
         WHERE id = ?`,
        [actor.id, notes, nowSql, reqRow.id]
      );

      if (reqRow.action_type === 'COMPENSATING_REVERSAL' && reqRow.target_transaction_id) {
        const linkedRpc = await trx.queryOne<any>(
          "SELECT * FROM referral_purchase_commissions WHERE wallet_transaction_id = ? AND status = 'REVERSAL_PENDING' LIMIT 1 FOR UPDATE",
          [reqRow.target_transaction_id]
        );
        if (linkedRpc) {
          await trx.execute(
            `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
             VALUES (?, ?, ?, ?, 'PURCHASE_COMMISSION_REVERSAL_REJECTED', 'REVERSAL_PENDING', 'REVERSAL_PENDING', ?, ?, ?)`,
            [
              generateId('rev'),
              linkedRpc.referral_id,
              actor.id,
              actor.roles?.[0] || 'ROLE_FINANCE_ADMIN',
              `Dual-control reversal request ${reqRow.request_reference} rejected via adjustment queue (commission remains REVERSAL_PENDING): ${notes}`,
              JSON.stringify({
                commissionId: linkedRpc.id,
                paymentId: linkedRpc.payment_id,
                adjustmentRequestId: reqRow.id,
                requestedBy: reqRow.requested_by,
                rejectedBy: actor.id,
              }),
              nowSql,
            ]
          );
          await trx.execute(
            `INSERT INTO notifications (id, user_id, title, message, type)
             VALUES (?, ?, 'Commission Reversal Request Rejected', ?, 'INFO')`,
            [
              generateId('notif'),
              reqRow.requested_by,
              `Your dual-control reversal request (${reqRow.request_reference}) for commission ${linkedRpc.id} was rejected. Notes: ${notes}`,
            ]
          );
        }
      }

      const updated = await trx.queryOne<any>('SELECT * FROM wallet_adjustment_requests WHERE id = ?', [reqRow.id]);
      return {
        decision: 'REJECTED',
        requiresDualApproval,
        approvalMode,
        request: updated,
        transaction: null,
        wallet: null,
      };
    }

    // APPROVE path
    let txRes: { idempotentReplay: boolean; transaction: any; wallet: any };
    let linkedRpcCommission: any = null;
    if (reqRow.action_type === 'COMPENSATING_REVERSAL') {
      const origTx = await trx.queryOne<any>(
        'SELECT * FROM wallet_transactions WHERE id = ? FOR UPDATE',
        [reqRow.target_transaction_id]
      );
      if (!origTx) {
        throw Object.assign(new Error('Target transaction for reversal no longer exists.'), { statusCode: 404 });
      }
      const alreadyReversed = await trx.queryOne<any>(
        'SELECT id FROM wallet_transactions WHERE reversed_transaction_id = ? LIMIT 1',
        [origTx.id]
      );
      if (alreadyReversed) {
        throw Object.assign(new Error('Target transaction has already been reversed.'), { statusCode: 409 });
      }

      linkedRpcCommission = await trx.queryOne<any>(
        "SELECT * FROM referral_purchase_commissions WHERE wallet_transaction_id = ? AND status = 'REVERSAL_PENDING' LIMIT 1 FOR UPDATE",
        [origTx.id]
      );

      const origAvailDelta = Number(origTx.balance_after || 0) - Number(origTx.balance_before || 0);
      let isPromo = origTx.transaction_type === 'PROMOTIONAL_CREDIT' || origTx.transaction_type === 'PROMOTIONAL_DEBIT';
      let promoDelta = 0;
      if (origTx.metadata_json) {
        try {
          const parsed = typeof origTx.metadata_json === 'string' ? JSON.parse(origTx.metadata_json) : origTx.metadata_json;
          if (typeof parsed?.promoDelta === 'number' && parsed.promoDelta !== 0) {
            isPromo = true;
            promoDelta = parsed.promoDelta;
          }
        } catch {
          // ignore
        }
      }

      const reverseDirection: 'CREDIT' | 'DEBIT' =
        (isPromo ? promoDelta : origAvailDelta) > 0 ? 'DEBIT' : 'CREDIT';

      txRes = await applyWalletTransactionInTrx(trx, {
        userId: reqRow.user_id,
        transactionType: isPromo && reverseDirection === 'DEBIT' ? 'PROMOTIONAL_DEBIT' : 'COMPENSATING_REVERSAL',
        transactionCategory: 'COMPENSATING_REVERSAL',
        direction: reverseDirection,
        amount: Number(reqRow.amount),
        currency: origTx.currency || reqRow.currency || MARKET_CONFIG.primaryCurrency,
        bucketTarget: isPromo ? 'PROMOTIONAL' : 'AVAILABLE',
        status: 'REVERSED',
        referenceType: linkedRpcCommission ? 'PURCHASE_COMMISSION_REVERSAL' : 'TRANSACTION_REVERSAL',
        referenceId: linkedRpcCommission ? linkedRpcCommission.id : origTx.id,
        fundingSourceType: origTx.funding_source_type || 'ADMIN_CONTROL',
        fundingClassification: reqRow.funding_classification || 'COMPENSATING_REVERSAL',
        isWithdrawable: !isPromo,
        actorId: actor.id,
        description: `Dual-approved compensating reversal for ${origTx.transaction_reference || origTx.id}: ${reqRow.reason}`,
        reason: notes || reqRow.reason,
        externalReference: reqRow.external_reference || reqRow.request_reference,
        reversedTransactionId: origTx.id,
        metadata: {
          initiatedBy: reqRow.requested_by,
          approvedBy: actor.id,
          adjustmentRequestId: reqRow.id,
          ...(linkedRpcCommission ? { commissionId: linkedRpcCommission.id, paymentId: linkedRpcCommission.payment_id } : {}),
        },
        idempotencyKey: linkedRpcCommission ? `REV-REFCOM-${linkedRpcCommission.payment_id}` : `REV-${origTx.id}`,
      });

      if (linkedRpcCommission) {
        await trx.execute(
          `UPDATE referral_purchase_commissions
           SET status = 'REVERSED',
               reversal_wallet_transaction_id = ?,
               reversal_reason = ?,
               reversed_at = ?,
               updated_at = ?
           WHERE id = ? AND status = 'REVERSAL_PENDING'`,
          [
            txRes.transaction.id,
            notes || reqRow.reason || linkedRpcCommission.reversal_reason,
            nowSql,
            nowSql,
            linkedRpcCommission.id,
          ]
        );
        await trx.execute(
          `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
           VALUES (?, ?, ?, ?, 'PURCHASE_COMMISSION_REVERSAL_RESOLVED', 'REVERSAL_PENDING', 'REVERSED', ?, ?, ?)`,
          [
            generateId('rev'),
            linkedRpcCommission.referral_id,
            actor.id,
            actor.roles?.[0] || 'ROLE_FINANCE_ADMIN',
            `Resolved REVERSAL_PENDING commission via dual-control wallet adjustment ${reqRow.request_reference}: ${notes || reqRow.reason}`,
            JSON.stringify({
              commissionId: linkedRpcCommission.id,
              paymentId: linkedRpcCommission.payment_id,
              adjustmentRequestId: reqRow.id,
              reversalWalletTransactionId: txRes.transaction.id,
              initiatedBy: reqRow.requested_by,
              approvedBy: actor.id,
            }),
            nowSql,
          ]
        );
      }
    } else {
      const targetWallet = await trx.queryOne<any>('SELECT * FROM wallets WHERE user_id = ? FOR UPDATE', [reqRow.user_id]);
      if (!targetWallet) {
        throw Object.assign(new Error('Member wallet not found.'), { statusCode: 404 });
      }
      const reqCurr = String(reqRow.currency || targetWallet.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
      const walCurr = String(targetWallet.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
      if (!isOperationalCurrency(reqCurr) || !isOperationalCurrency(walCurr)) {
        throw Object.assign(
          new Error(
            `Legacy non-USD wallet adjustment (${reqCurr}/${walCurr}) cannot be approved. Operational adjustments must be denominated in USD.`
          ),
          { statusCode: 409, code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED' }
        );
      }

      const isCredit = reqRow.action_type === 'MANUAL_CREDIT';
      const isPromo = reqRow.is_withdrawable === 0 || reqRow.transaction_type === 'PROMOTIONAL_CREDIT' || reqRow.transaction_type === 'PROMOTIONAL_DEBIT';
      const approvalLabel = requiresDualApproval ? 'Dual-approved' : 'Single-admin approved';

      txRes = await applyWalletTransactionInTrx(trx, {
        userId: reqRow.user_id,
        transactionType: reqRow.transaction_type,
        transactionCategory:
          reqRow.funding_classification === 'PROMO_CREDIT'
            ? 'PROMOTIONAL_CREDIT'
            : reqRow.action_type === 'MANUAL_DEBIT'
              ? 'MANUAL_DEBIT'
              : reqRow.funding_classification || reqRow.action_type,
        direction: isCredit ? 'CREDIT' : 'DEBIT',
        amount: Number(reqRow.amount),
        currency: MARKET_CONFIG.primaryCurrency,
        bucketTarget: isPromo ? 'PROMOTIONAL' : 'AVAILABLE',
        status: 'COMPLETED',
        referenceType: 'ADMIN_ADJUSTMENT_REQUEST',
        referenceId: reqRow.id,
        fundingSourceType: reqRow.funding_source_type,
        fundingClassification: reqRow.funding_classification,
        isWithdrawable: !isPromo,
        actorId: actor.id,
        description: `${approvalLabel} ${isCredit ? 'credit' : 'debit'} (${reqRow.funding_classification || reqRow.transaction_type}): ${reqRow.reason}`,
        reason: reqRow.reason,
        externalReference: reqRow.external_reference || reqRow.request_reference,
        metadata: {
          initiatedBy: reqRow.requested_by,
          approvedBy: actor.id,
          adjustmentRequestId: reqRow.id,
          approvalMode,
          requiresDualApproval,
        },
        idempotencyKey: `ADJ-APP-${reqRow.id}`,
      });
    }

    await trx.execute(
      `UPDATE wallet_adjustment_requests
       SET status = 'APPROVED', approved_by = ?, decision_notes = ?, posted_transaction_id = ?, decided_at = ?
       WHERE id = ?`,
      [
        actor.id,
        notes ||
          (isManualCredit
            ? requiresDualApproval
              ? 'Approved by active Super Administrator under dual-control verification'
              : 'Approved by active Super Administrator under single-administrator manual credit governance'
            : 'Approved under dual-control verification'),
        txRes.transaction.id,
        nowSql,
        reqRow.id,
      ]
    );

    if (linkedRpcCommission) {
      await trx.execute(
        `INSERT INTO notifications (id, user_id, title, message, type)
         VALUES (?, ?, 'Pending Commission Reversal Settled', ?, 'WARNING')`,
        [
          generateId('notif'),
          linkedRpcCommission.referrer_user_id,
          `Your pending 10% referral commission reversal (${Number(reqRow.amount).toLocaleString()} ${reqRow.currency || MARKET_CONFIG.primaryCurrency}) was settled via compensating ledger entry ${txRes.transaction.transaction_reference || txRes.transaction.id}.`,
        ]
      );
      await trx.execute(
        `INSERT INTO notifications (id, user_id, title, message, type)
         VALUES (?, ?, 'Commission Reversal Dual-Approved', ?, 'SUCCESS')`,
        [
          generateId('notif'),
          reqRow.requested_by,
          `Your dual-control reversal request (${reqRow.request_reference}) for commission ${linkedRpcCommission.id} was approved and posted (${txRes.transaction.transaction_reference}).`,
        ]
      );
    } else {
      const adjCurrency = String(reqRow.currency || txRes.wallet?.currency || MARKET_CONFIG.primaryCurrency).toUpperCase();
      await trx.execute(
        `INSERT INTO notifications (id, user_id, title, message, type)
         VALUES (?, ?, ?, ?, 'PAYMENT')`,
        [
          generateId('notif'),
          reqRow.user_id,
          `Wallet Adjustment Approved (${formatCurrency(Number(reqRow.amount), adjCurrency)})`,
          `An authorized wallet adjustment (${reqRow.request_reference}) for ${formatCurrency(Number(reqRow.amount), adjCurrency)} has been posted to your ledger. Reason: ${reqRow.reason}`,
        ]
      );
    }

    const updated = await trx.queryOne<any>('SELECT * FROM wallet_adjustment_requests WHERE id = ?', [reqRow.id]);
    return {
      decision: 'APPROVED',
      requiresDualApproval,
      approvalMode,
      request: updated,
      transaction: txRes.transaction,
      wallet: txRes.wallet,
    };
  });
}

export function createWalletRouter(deps: {
  requireAuth: (req: any, res: Response, next: NextFunction) => any;
  rejectPureClient: (req: any, res: Response, next: NextFunction) => any;
  requireRole?: (roles: string[]) => (req: any, res: Response, next: NextFunction) => any;
  sensitiveRateLimiter: (req: Request, res: Response, next: NextFunction) => any;
}) {
  const router = express.Router();
  const { requireAuth, rejectPureClient, sensitiveRateLimiter } = deps;

  const requireSuperAdminWalletGovernance = async (req: any, res: Response, next: NextFunction) => {
    try {
      if (!req.user?.id) {
        return res.status(401).json({ error: 'Authentication required.' });
      }
      if (req.user.isDemo || (Array.isArray(req.user.roles) && req.user.roles.includes('ROLE_DEMO_ADMIN'))) {
        return res.status(403).json({
          error: 'Demo administrator accounts cannot view or modify wallet governance settings.',
        });
      }
      const rbacCtx = await resolveUserRbacContext(req.user.id);
      const activeRoles = Array.isArray(rbacCtx?.roles) ? rbacCtx.roles : [];
      if (
        rbacCtx?.status !== 'ACTIVE' ||
        rbacCtx?.isDemo ||
        !activeRoles.includes('ROLE_SUPER_ADMIN')
      ) {
        return res.status(403).json({
          error: 'Forbidden: Only an active Super Administrator (ROLE_SUPER_ADMIN) can view or update WALLET_CREDIT_APPROVAL_MODE.',
          code: 'SUPER_ADMIN_REQUIRED',
        });
      }
      return next();
    } catch (err: any) {
      return res.status(err?.statusCode || 500).json({ error: err?.message || 'Authorization verification failed.' });
    }
  };

  // ==========================================================================
  // MEMBER WALLET ROUTES
  // ==========================================================================

  router.get('/wallet/summary', requireAuth, rejectPureClient, requirePermission('member.wallet'), async (req: any, res: Response) => {
    if (req.user?.isDemo) {
      return res.status(403).json({ error: 'Demo accounts have been permanently disabled on AURUM.' });
    }
    try {
      const requestedUserId = normalizeRwfText(req.query.userId || req.query.memberId, 64);
      if (requestedUserId && requestedUserId !== req.user.id) {
        return res.status(403).json({ error: 'Access denied: cannot inspect another member wallet summary.' });
      }

      const [computed, recentTransactions, membershipPayments, withdrawalRequests, depositRequestsRaw, governance] = await Promise.all([
        computeMemberWalletMetrics(req.user.id),
        db.queryAll<any>(
          `SELECT * FROM wallet_transactions
           WHERE user_id = ?
           ORDER BY created_at DESC, id DESC LIMIT 25`,
          [req.user.id]
        ),
        db.queryAll<any>(
          `SELECT mp.id, mp.subscription_id, mp.amount, mp.currency, mp.payment_method,
                  mp.provider_reference, mp.external_transaction_id, mp.status,
                  mp.failure_reason, mp.paid_at, mp.created_at,
                  p.name AS plan_name, p.code AS plan_code, p.billing_period_days
           FROM membership_payments mp
           JOIN subscriptions s ON mp.subscription_id = s.id
           JOIN membership_plans p ON s.plan_id = p.id
           WHERE mp.user_id = ?
           ORDER BY mp.created_at DESC LIMIT 30`,
          [req.user.id]
        ),
        db.queryAll<any>(
          `SELECT * FROM wallet_withdrawal_requests
           WHERE user_id = ?
           ORDER BY created_at DESC LIMIT 20`,
          [req.user.id]
        ),
        db.queryAll<any>(
          `SELECT d.*, rev.email AS reviewed_by_email,
                  wt.transaction_reference AS posted_transaction_reference
           FROM wallet_deposit_requests d
           LEFT JOIN users rev ON d.reviewed_by = rev.id
           LEFT JOIN wallet_transactions wt ON d.posted_transaction_id = wt.id
           WHERE d.user_id = ?
           ORDER BY d.created_at DESC LIMIT 20`,
          [req.user.id]
        ),
        getWalletGovernanceConfig(),
      ]);

      if (!computed) {
        return res.status(404).json({ error: 'Member wallet not found.' });
      }

      const walletCurrency =
        String(computed.wallet.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() ||
        MARKET_CONFIG.primaryCurrency;
      const isOperationalUsd = walletCurrency === MARKET_CONFIG.primaryCurrency;
      const minWithdrawalAmount = getMinimumWithdrawalForCurrency(walletCurrency, {
        usdCents: governance.minimumWithdrawalUsdCents,
      });

      const payoutPhone = req.user.profile?.payout_phone || req.user.phoneNumber || null;
      const isFrozen = String(computed.wallet.status || 'ACTIVE').toUpperCase() === 'FROZEN';
      const hasSufficientBalance = Number(computed.wallet.available_balance || 0) >= minWithdrawalAmount;
      const hasValidPhone = Boolean(
        payoutPhone &&
          String(payoutPhone).trim().length >= 6 &&
          !isSyntheticOauthPhone(String(payoutPhone))
      );
      const blockingReasons: string[] = [];
      if (!isOperationalUsd) {
        blockingReasons.push(
          `Legacy ${walletCurrency} wallet balances are preserved read-only for audit and require a separately approved migration process before new USD withdrawals.`
        );
      }
      if (isFrozen) blockingReasons.push(`Wallet is frozen: ${computed.wallet.freeze_reason || 'Under administrative review'}`);
      if (!hasValidPhone) blockingReasons.push('Configure a valid payout phone number in your profile.');
      if (isOperationalUsd && !hasSufficientBalance) {
        blockingReasons.push(
          `Minimum withdrawable balance is ${formatCurrency(minWithdrawalAmount, walletCurrency)} (current: ${formatCurrency(Number(computed.wallet.available_balance || 0), walletCurrency)}).`
        );
      }

      res.json({
        wallet: computed.wallet,
        summary: computed.metrics,
        transactions: recentTransactions,
        membershipPayments,
        withdrawalRequests: withdrawalRequests.map((w: any) => sanitizeWithdrawalRow(w, 'member')),
        depositRequests: depositRequestsRaw.map((d: any) => sanitizeDepositRow(d, 'member')),
        withdrawalEligibility: {
          currency: walletCurrency,
          isLegacyNonUsdWallet: !isOperationalUsd,
          minimumWithdrawalAmount: minWithdrawalAmount,
          minimumWithdrawalUsdCents: minWithdrawalAmount,
          minimumWithdrawalRwf: minWithdrawalAmount,
          isFrozen,
          payoutPhone,
          hasValidPhone,
          hasSufficientBalance,
          canWithdraw: isOperationalUsd && !isFrozen && hasValidPhone && hasSufficientBalance,
          blockingReasons,
        },
      });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  // ==========================================================================
  // MEMBER MANUAL DEPOSIT WORKFLOW ROUTES
  // ==========================================================================

  router.get('/wallet/deposits', requireAuth, rejectPureClient, requirePermission('member.wallet'), async (req: any, res: Response) => {
    if (req.user?.isDemo) {
      return res.status(403).json({ error: 'Demo accounts have been permanently disabled on AURUM.' });
    }
    try {
      const requestedUserId = normalizeRwfText(req.query.userId || req.query.memberId, 64);
      if (requestedUserId && requestedUserId !== req.user.id) {
        return res.status(403).json({ error: 'Access denied: cannot inspect another member deposit requests.' });
      }
      const rows = await db.queryAll<any>(
        `SELECT d.*, rev.email AS reviewed_by_email,
                wt.transaction_reference AS posted_transaction_reference
         FROM wallet_deposit_requests d
         LEFT JOIN users rev ON d.reviewed_by = rev.id
         LEFT JOIN wallet_transactions wt ON d.posted_transaction_id = wt.id
         WHERE d.user_id = ?
         ORDER BY d.created_at DESC`,
        [req.user.id]
      );
      let deposits = rows.map((r: any) => sanitizeDepositRow(r, 'member'));
      if (deposits.length > 0) {
        const ids = deposits.map((d: any) => d.id);
        const placeholders = ids.map(() => '?').join(',');
        const events = await db.queryAll<any>(
          `SELECT e.*, act.email AS actor_email
           FROM wallet_deposit_events e
           LEFT JOIN users act ON e.actor_id = act.id
           WHERE e.deposit_id IN (${placeholders})
           ORDER BY e.created_at ASC, e.id ASC`,
          ids
        );
        const byDep = new Map<string, any[]>();
        for (const ev of events) {
          const list = byDep.get(ev.deposit_id) || [];
          list.push(ev);
          byDep.set(ev.deposit_id, list);
        }
        deposits = deposits.map((d: any) => ({ ...d, events: byDep.get(d.id) || [] }));
      }
      res.json({ deposits });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.post(
    '/wallet/deposits/request',
    requireAuth,
    rejectPureClient,
    requirePermission('member.wallet'),
    sensitiveRateLimiter,
    async (req: any, res: Response) => {
      if (req.user?.isDemo) {
        return res.status(403).json({ error: 'Demo accounts have been permanently disabled on AURUM.' });
      }
      let storedEvidence: ReturnType<typeof validateAndStoreDepositEvidence> | null = null;
      try {
        const requestedUserId = normalizeRwfText(req.body?.userId || req.body?.memberId, 64);
        if (requestedUserId && requestedUserId !== req.user.id) {
          return res.status(403).json({ error: 'Access denied: cannot submit a deposit request for another member.' });
        }
        if (req.body?.currency !== undefined) {
          assertOperationalCurrency(req.body.currency, 'member manual deposit request');
        }
        const amount = assertPositiveIntRwf(req.body?.amount, 'Deposit amount');
        if (amount < 100 || amount > 50_000_000) {
          return res.status(400).json({
            error: 'Manual USD deposit amount must be between $1.00 (100 cents) and $500,000.00.',
          });
        }

        const paymentMethod = normalizeRwfText(req.body?.paymentMethod, 64).toUpperCase();
        const methodCfg = ALLOWED_DEPOSIT_METHODS[paymentMethod];
        if (!methodCfg) {
          return res.status(400).json({
            error: `Invalid paymentMethod. Supported methods: ${Object.keys(ALLOWED_DEPOSIT_METHODS).join(', ')}.`,
          });
        }

        const refCheck = normalizeDepositReference(req.body?.externalReference || req.body?.paymentReference);
        const notes = normalizeRwfText(req.body?.notes, 500);

        const wallet = await db.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [req.user.id]);
        if (!wallet) {
          return res.status(404).json({ error: 'Member wallet not found.' });
        }
        const walletCurrency = String(wallet.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
        if (walletCurrency !== MARKET_CONFIG.primaryCurrency) {
          return res.status(409).json({
            error: `Legacy ${walletCurrency} wallet cannot receive new operational USD deposits.`,
            code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED',
          });
        }
        if (String(wallet.status || 'ACTIVE').toUpperCase() === 'FROZEN') {
          return res.status(403).json({
            error: `Wallet is currently FROZEN (${wallet.freeze_reason || 'compliance review'}). New deposit requests are blocked.`,
            code: 'WALLET_FROZEN',
          });
        }

        const idempRaw = resolveRequestIdempotencyKey({
          headerValue: req.headers['idempotency-key'],
          bodyValue: req.body?.idempotencyKey,
          fallbackPrefix: 'wdep_idem',
          generateId,
        });

        const payloadHash = computeCanonicalPayloadHash({
          ownerId: String(req.user.id),
          operationType: 'DEPOSIT_REQUEST',
          walletId: String(wallet.id),
          amount,
          currency: walletCurrency,
          paymentMethod,
          externalReferenceNormalized: refCheck.normalized,
          notes: notes || null,
        });

        const preExistingKey = await db.queryOne<any>(
          'SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ? LIMIT 1',
          [idempRaw]
        );
        if (preExistingKey) {
          const sameOwner = String(preExistingKey.owner_id) === String(req.user.id);
          const sameOp = String(preExistingKey.operation_type || '').toUpperCase() === 'DEPOSIT_REQUEST';
          const sameAmt = Number(preExistingKey.amount) === amount;
          const sameCur = String(preExistingKey.currency || '').toUpperCase() === walletCurrency;
          const sameHash = timingSafeEqualHex(preExistingKey.payload_hash, payloadHash);
          if (!sameOwner || !sameOp || !sameAmt || !sameCur || !sameHash) {
            return res.status(409).json({
              error: 'Idempotency key conflict: key is already bound to a different owner, operation, or request payload.',
              code: 'IDEMPOTENCY_KEY_CONFLICT',
            });
          }
          const preExistingByIdemp = await db.queryOne<any>(
            'SELECT * FROM wallet_deposit_requests WHERE idempotency_key = ? AND user_id = ? LIMIT 1',
            [idempRaw, req.user.id]
          );
          if (!preExistingByIdemp) {
            return res.status(409).json({
              error: 'Idempotency key conflict: key is already bound without a matching deposit request.',
              code: 'IDEMPOTENCY_KEY_CONFLICT',
            });
          }
          const replayWallet = await db.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [req.user.id]);
          return res.status(200).json({
            success: true,
            idempotentReplay: true,
            deposit: sanitizeDepositRow(preExistingByIdemp, 'member'),
            wallet: replayWallet,
            message: `Deposit request ${preExistingByIdemp.request_reference} submitted for finance review (PENDING_REVIEW).`,
          });
        }

        // Legacy fallback pre-check for rows inserted before Migration 025
        const preExistingByIdemp = await db.queryOne<any>(
          'SELECT * FROM wallet_deposit_requests WHERE idempotency_key = ? LIMIT 1',
          [idempRaw]
        );

        if (preExistingByIdemp) {
          const sameOwner = String(preExistingByIdemp.user_id) === String(req.user.id);
          const samePayload =
            String(preExistingByIdemp.wallet_id) === String(wallet.id) &&
            Number(preExistingByIdemp.amount) === amount &&
            String(preExistingByIdemp.currency || 'USD').toUpperCase() === walletCurrency &&
            String(preExistingByIdemp.payment_method || '').toUpperCase() === paymentMethod &&
            Number(preExistingByIdemp.evidence_required) === (methodCfg.evidenceRequired ? 1 : 0) &&
            String(preExistingByIdemp.external_reference_normalized || '') === refCheck.normalized &&
            (preExistingByIdemp.notes ? String(preExistingByIdemp.notes) : null) === (notes || null) &&
            (!preExistingByIdemp.idempotency_payload_hash ||
              timingSafeEqualHex(preExistingByIdemp.idempotency_payload_hash, payloadHash));

          if (!sameOwner || !samePayload) {
            return res.status(409).json({
              error: 'Idempotency key conflict: key is already bound to a different owner, operation, or request payload.',
              code: 'IDEMPOTENCY_KEY_CONFLICT',
            });
          }

          const replayWallet = await db.queryOne<any>(
            'SELECT * FROM wallets WHERE user_id = ?',
            [req.user.id]
          );

          return res.status(200).json({
            success: true,
            idempotentReplay: true,
            deposit: sanitizeDepositRow(preExistingByIdemp, 'member'),
            wallet: replayWallet,
            message: `Deposit request ${preExistingByIdemp.request_reference} submitted for finance review (PENDING_REVIEW).`,
          });
        }

        const hasEvidencePayload = Boolean(
          typeof req.body?.evidenceBase64 === 'string' && req.body.evidenceBase64.trim().length > 0
        );
        if (methodCfg.evidenceRequired && !hasEvidencePayload) {
          return res.status(400).json({
            error: `Payment proof / receipt upload is required for ${methodCfg.label}.`,
            code: 'EVIDENCE_REQUIRED',
          });
        }
        if (hasEvidencePayload) {
          storedEvidence = validateAndStoreDepositEvidence({
            evidenceBase64: req.body?.evidenceBase64,
            evidenceFileName: req.body?.evidenceFileName,
            evidenceMimeType: req.body?.evidenceMimeType,
          });
        }

        const result = await db.transaction(async (trx) => {
          const nowSql = toSqlDateTime();
          const existingKeyRecord = await trx.queryOne<any>(
            'SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
            [idempRaw]
          );
          if (!existingKeyRecord) {
            const legacyDep = await trx.queryOne<any>(
              'SELECT * FROM wallet_deposit_requests WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
              [idempRaw]
            );
            if (legacyDep) {
              const sameOwner = String(legacyDep.user_id) === String(req.user.id);
              const samePayload =
                String(legacyDep.wallet_id) === String(wallet.id) &&
                Number(legacyDep.amount) === amount &&
                String(legacyDep.currency || 'USD').toUpperCase() === walletCurrency &&
                String(legacyDep.payment_method || '').toUpperCase() === paymentMethod &&
                Number(legacyDep.evidence_required) === (methodCfg.evidenceRequired ? 1 : 0) &&
                String(legacyDep.external_reference_normalized || '') === refCheck.normalized &&
                (legacyDep.notes ? String(legacyDep.notes) : null) === (notes || null) &&
                (!legacyDep.idempotency_payload_hash ||
                  timingSafeEqualHex(legacyDep.idempotency_payload_hash, payloadHash));
              if (!sameOwner || !samePayload) {
                throw buildIdempotencyConflictError();
              }
              if (storedEvidence) deleteDepositEvidenceSafe(storedEvidence.relativeFileName);
              const curWallet = await trx.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [req.user.id]);
              return { idempotentReplay: true, deposit: legacyDep, wallet: curWallet };
            }
          }

          const { claimed } = await claimOrVerifyIdempotencyKeyInTrx(trx, {
            idempotencyKey: idempRaw,
            ownerId: String(req.user.id),
            operationType: 'DEPOSIT_REQUEST',
            amount,
            currency: walletCurrency,
            referenceType: 'WALLET_DEPOSIT_REQUEST',
            referenceId: wallet.id,
            payloadHash,
            createdAt: nowSql,
          });

          const existingByIdemp = await trx.queryOne<any>(
            'SELECT * FROM wallet_deposit_requests WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
            [idempRaw]
          );
          if (!claimed || existingByIdemp) {
            const sameOwner = existingByIdemp && String(existingByIdemp.user_id) === String(req.user.id);
            const samePayload =
              existingByIdemp &&
              String(existingByIdemp.wallet_id) === String(wallet.id) &&
              Number(existingByIdemp.amount) === amount &&
              String(existingByIdemp.currency || 'USD').toUpperCase() === walletCurrency &&
              String(existingByIdemp.payment_method || '').toUpperCase() === paymentMethod &&
              String(existingByIdemp.external_reference_normalized || '') === refCheck.normalized &&
              (existingByIdemp.notes ? String(existingByIdemp.notes) : null) === (notes || null) &&
              Boolean(existingByIdemp.idempotency_payload_hash) &&
              timingSafeEqualHex(existingByIdemp.idempotency_payload_hash, payloadHash);
            if (!sameOwner || !samePayload) {
              throw buildIdempotencyConflictError();
            }
            if (storedEvidence) deleteDepositEvidenceSafe(storedEvidence.relativeFileName);
            const curWallet = await trx.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [req.user.id]);
            return { idempotentReplay: true, deposit: existingByIdemp, wallet: curWallet };
          }

          const dupRef = await trx.queryOne<any>(
            'SELECT id, request_reference, status FROM wallet_deposit_requests WHERE external_reference_normalized = ? LIMIT 1',
            [refCheck.normalized]
          );
          if (dupRef) {
            throw Object.assign(
              new Error(
                `Duplicate payment reference '${refCheck.raw}' has already been submitted (${dupRef.request_reference}, status: ${dupRef.status}).`
              ),
              { statusCode: 409, code: 'DUPLICATE_PAYMENT_REFERENCE' }
            );
          }

          const depId = generateId('wdep');
          const depRef = generateTxReference('WDEP');

          await trx.execute(
            `INSERT INTO wallet_deposit_requests (
              id, request_reference, wallet_id, user_id, amount, currency, payment_method,
              external_reference, external_reference_normalized, evidence_required,
              evidence_file_path, evidence_original_name, evidence_mime_type, evidence_size_bytes, evidence_sha256,
              notes, status, idempotency_key, idempotency_payload_hash, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, 'USD', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_REVIEW', ?, ?, ?, ?)`,
            [
              depId,
              depRef,
              wallet.id,
              req.user.id,
              amount,
              paymentMethod,
              refCheck.raw,
              refCheck.normalized,
              methodCfg.evidenceRequired ? 1 : 0,
              storedEvidence?.relativeFileName || null,
              storedEvidence?.originalName || null,
              storedEvidence?.mimeType || null,
              storedEvidence?.sizeBytes || null,
              storedEvidence?.sha256 || null,
              notes || null,
              idempRaw,
              payloadHash,
              nowSql,
              nowSql,
            ]
          );

          await recordDepositEvent(trx, {
            depositId: depId,
            userId: req.user.id,
            action: 'SUBMITTED',
            fromStatus: 'NONE',
            toStatus: 'PENDING_REVIEW',
            actorId: req.user.id,
            notes: `Submitted ${formatCurrency(amount, 'USD')} via ${paymentMethod} (Ref: ${refCheck.raw}) — awaiting finance review; wallet not yet credited.`,
            metadata: {
              paymentMethod,
              externalReference: refCheck.raw,
              hasEvidence: Boolean(storedEvidence),
              evidenceSha256: storedEvidence?.sha256 || null,
            },
          });

          await trx.execute(
            `INSERT INTO notifications (id, user_id, title, message, type)
             VALUES (?, ?, ?, ?, 'INFO')`,
            [
              generateId('notif'),
              req.user.id,
              `Deposit Request Submitted (${formatCurrency(amount, 'USD')})`,
              `Your manual deposit request ${depRef} for ${formatCurrency(amount, 'USD')} (Ref: ${refCheck.raw}) is now PENDING_REVIEW by Finance. Your wallet will be credited only after approval.`,
            ]
          );

          const created = await trx.queryOne<any>('SELECT * FROM wallet_deposit_requests WHERE id = ?', [depId]);
          const curWallet = await trx.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [req.user.id]);
          return { idempotentReplay: false, deposit: created, wallet: curWallet };
        });

        if (!result.idempotentReplay) {
          await logAudit(req.user.id, 'WALLET_DEPOSIT_REQUESTED', 'DEPOSIT_REQUEST', result.deposit.id, {
            amount,
            currency: 'USD',
            paymentMethod,
            externalReference: refCheck.raw,
            hasEvidence: Boolean(storedEvidence),
            status: 'PENDING_REVIEW',
          });
        }

        res.status(result.idempotentReplay ? 200 : 201).json({
          success: true,
          idempotentReplay: result.idempotentReplay,
          deposit: sanitizeDepositRow(result.deposit, 'member'),
          wallet: result.wallet,
          message: `Deposit request ${result.deposit.request_reference} submitted for finance review (PENDING_REVIEW).`,
        });
      } catch (err: any) {
        if (storedEvidence) {
          deleteDepositEvidenceSafe(storedEvidence.relativeFileName);
        }
        res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
      }
    }
  );

  router.get('/wallet/deposits/:id/evidence', requireAuth, async (req: any, res: Response) => {
    try {
      const dep = await db.queryOne<any>('SELECT * FROM wallet_deposit_requests WHERE id = ?', [req.params.id]);
      if (!dep) {
        return res.status(404).json({ error: 'Deposit request not found.' });
      }
      const isOwner = dep.user_id === req.user.id;
      if (!isOwner) {
        const rbacCtx = await resolveUserRbacContext(req.user.id);
        const canInspectAdmin =
          rbacCtx.permissionSet.has('wallets.view') ||
          rbacCtx.permissionSet.has('wallets.approve') ||
          rbacCtx.permissionSet.has('finance.view');
        if (!canInspectAdmin) {
          return res.status(403).json({ error: 'Forbidden: you are not authorized to access this payment evidence.' });
        }
      }
      if (!dep.evidence_file_path) {
        return res.status(404).json({ error: 'No payment evidence file attached to this deposit request.' });
      }

      const { fileBuf, safeFileName } = verifyStoredEvidenceIntegrity({
        rootDir: DEPOSIT_EVIDENCE_ROOT,
        relativeFilePath: dep.evidence_file_path,
        expectedSha256: dep.evidence_sha256,
      });
      const safeOrigName = String(dep.evidence_original_name || safeFileName).replace(/[^A-Za-z0-9._-]/g, '_');
      res.setHeader('Content-Type', dep.evidence_mime_type || 'application/octet-stream');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Disposition', `inline; filename="${safeOrigName}"`);
      return res.status(200).send(fileBuf);
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.get('/wallet/transactions', requireAuth, rejectPureClient, requirePermission('member.wallet'), async (req: any, res: Response) => {
    if (req.user?.isDemo) {
      return res.status(403).json({ error: 'Demo accounts have been permanently disabled on AURUM.' });
    }
    try {
      const requestedUserId = normalizeRwfText(req.query.userId || req.query.memberId, 64);
      if (requestedUserId && requestedUserId !== req.user.id) {
        return res.status(403).json({ error: 'Access denied: cannot inspect another member wallet transactions.' });
      }
      const page = Math.max(1, Number.parseInt(String(req.query.page || '1'), 10) || 1);
      const pageSize = Math.min(100, Math.max(1, Number.parseInt(String(req.query.pageSize || '20'), 10) || 20));
      const search = normalizeRwfText(req.query.search, 120);
      const category = normalizeRwfText(req.query.category, 64);
      const txType = normalizeRwfText(req.query.type, 64);
      const direction = normalizeRwfText(req.query.direction, 16).toUpperCase();
      const status = normalizeRwfText(req.query.status, 24).toUpperCase();
      const fromDate = normalizeRwfText(req.query.fromDate, 20);
      const toDate = normalizeRwfText(req.query.toDate, 20);

      const where: string[] = ['wt.user_id = ?'];
      const params: any[] = [req.user.id];

      if (search) {
        where.push('(wt.id LIKE ? OR wt.transaction_reference LIKE ? OR wt.reference_id LIKE ? OR wt.description LIKE ?)');
        const like = `%${search}%`;
        params.push(like, like, like, like);
      }
      if (category && category !== 'ALL') {
        where.push('wt.transaction_category = ?');
        params.push(category);
      }
      if (txType && txType !== 'ALL') {
        where.push('wt.transaction_type = ?');
        params.push(txType);
      }
      if (direction && direction !== 'ALL') {
        where.push('wt.direction = ?');
        params.push(direction);
      }
      if (status && status !== 'ALL') {
        where.push('wt.status = ?');
        params.push(status);
      }
      if (fromDate) {
        where.push('wt.created_at >= ?');
        params.push(`${fromDate.slice(0, 10)} 00:00:00`);
      }
      if (toDate) {
        where.push('wt.created_at <= ?');
        params.push(`${toDate.slice(0, 10)} 23:59:59`);
      }

      const whereSql = where.join(' AND ');
      const countRow = await db.queryOne<any>(
        `SELECT COUNT(*) AS total FROM wallet_transactions wt WHERE ${whereSql}`,
        params
      );
      const total = Number(countRow?.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const offset = (page - 1) * pageSize;

      const transactions = await db.queryAll<any>(
        `SELECT wt.*, rev.id AS reversed_by_tx_id, rev.transaction_reference AS reversed_by_reference
         FROM wallet_transactions wt
         LEFT JOIN wallet_transactions rev ON rev.reversed_transaction_id = wt.id
         WHERE ${whereSql}
         ORDER BY wt.created_at DESC, wt.id DESC
         LIMIT ${pageSize} OFFSET ${offset}`,
        params
      );

      res.json({
        transactions,
        pagination: { page, pageSize, total, totalPages },
      });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.get('/wallet/transactions/:id', requireAuth, rejectPureClient, requirePermission('member.wallet'), async (req: any, res: Response) => {
    if (req.user?.isDemo) {
      return res.status(403).json({ error: 'Demo accounts have been permanently disabled on AURUM.' });
    }
    try {
      const tx = await db.queryOne<any>(
        `SELECT wt.*, rev.id AS reversed_by_tx_id, rev.transaction_reference AS reversed_by_reference
         FROM wallet_transactions wt
         LEFT JOIN wallet_transactions rev ON rev.reversed_transaction_id = wt.id
         WHERE (wt.id = ? OR wt.transaction_reference = ?) AND wt.user_id = ?`,
        [req.params.id, req.params.id, req.user.id]
      );
      if (!tx) {
        return res.status(404).json({ error: 'Wallet transaction not found.' });
      }
      res.json({ transaction: tx });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.get('/wallet/statements/preview', requireAuth, rejectPureClient, requirePermission('member.wallet'), async (req: any, res: Response) => {
    if (req.user?.isDemo) {
      return res.status(403).json({ error: 'Demo accounts cannot generate real payout financial statements.' });
    }
    try {
      const requestedUserId = normalizeRwfText(req.query.userId, 64);
      if (requestedUserId && requestedUserId !== req.user.id) {
        return res.status(403).json({
          error: 'Access denied: you can only view statements for your own member wallet.',
        });
      }

      const reqLang = resolveRequestLang(req);
      const stmt = await buildMemberStatementData(
        req.user.id,
        String(req.query.period || 'LAST_30_DAYS'),
        req.query.startDate as string | undefined,
        req.query.endDate as string | undefined,
        reqLang
      );

      res.json({ statement: stmt });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.get('/wallet/statements/download', requireAuth, rejectPureClient, requirePermission('member.wallet'), async (req: any, res: Response) => {
    if (req.user?.isDemo) {
      return res.status(403).json({ error: 'Demo accounts cannot download real payout financial statements.' });
    }
    try {
      const requestedUserId = normalizeRwfText(req.query.userId, 64);
      if (requestedUserId && requestedUserId !== req.user.id) {
        return res.status(403).json({
          error: 'Access denied: you cannot download another member wallet statement.',
        });
      }

      const format = String(req.query.format || 'pdf').trim().toLowerCase();
      if (format !== 'pdf' && format !== 'csv') {
        return res.status(400).json({ error: "Unsupported statement format. Use 'pdf' or 'csv'." });
      }

      const reqLang = resolveRequestLang(req);
      const stmt = await buildMemberStatementData(
        req.user.id,
        String(req.query.period || 'LAST_30_DAYS'),
        req.query.startDate as string | undefined,
        req.query.endDate as string | undefined,
        reqLang
      );

      await db.execute(
        `INSERT INTO wallet_statements (
          id, statement_reference, wallet_id, user_id, period_type, period_start, period_end,
          opening_balance, total_credits, total_debits, closing_balance, transaction_count, format
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          generateId('stmt'),
          stmt.statementReference,
          stmt.walletId,
          req.user.id,
          stmt.periodType,
          stmt.periodStart,
          stmt.periodEnd,
          stmt.openingBalanceRwf,
          stmt.totalCreditsRwf,
          stmt.totalDebitsRwf,
          stmt.closingBalanceRwf,
          stmt.transactions.length,
          format.toUpperCase(),
        ]
      );

      await logAudit(req.user.id, 'WALLET_STATEMENT_DOWNLOADED', 'WALLET_STATEMENT', stmt.statementReference, {
        walletId: stmt.walletId,
        periodType: stmt.periodType,
        format: format.toUpperCase(),
        transactionCount: stmt.transactions.length,
      });

      const fileDate = new Date().toISOString().slice(0, 10);

      if (format === 'csv') {
        const csv = buildStatementCsv(stmt, reqLang);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="AURUM_Wallet_Statement_${fileDate}_${stmt.statementReference}.csv"`
        );
        return res.status(200).send(csv);
      }

      const pdfBuffer = buildWalletStatementPdf({
        statementReference: stmt.statementReference,
        generatedAtIso: stmt.generatedAtIso,
        memberName: stmt.memberName,
        memberId: stmt.memberId,
        memberEmail: stmt.memberEmail,
        walletId: stmt.walletId,
        walletStatus: stmt.walletStatus,
        currency: stmt.currency,
        language: reqLang,
        periodLabel: stmt.periodLabel,
        periodStart: stmt.periodStart,
        periodEnd: stmt.periodEnd,
        openingBalanceRwf: stmt.openingBalanceRwf,
        totalCreditsRwf: stmt.totalCreditsRwf,
        totalDebitsRwf: stmt.totalDebitsRwf,
        closingBalanceRwf: stmt.closingBalanceRwf,
        promotionalBalanceRwf: stmt.promotionalBalanceRwf,
        reservedBalanceRwf: stmt.reservedBalanceRwf,
        transactions: stmt.transactions.map((tx: any) => ({
          date: tx.created_at,
          reference: tx.transaction_reference || tx.id,
          category: tx.transaction_category || tx.transaction_type,
          description: tx.description,
          direction: tx.direction || (Number(tx.balance_after) >= Number(tx.balance_before) ? 'CREDIT' : 'DEBIT'),
          amountRwf: Number(tx.amount || 0),
          balanceAfterRwf: Number(tx.balance_after || 0),
          status: tx.status || 'COMPLETED',
        })),
      });

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="AURUM_Wallet_Statement_${fileDate}_${stmt.statementReference}.pdf"`
      );
      return res.status(200).send(pdfBuffer);
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.get('/wallet/withdrawals', requireAuth, rejectPureClient, requirePermission('member.wallet'), async (req: any, res: Response) => {
    if (req.user?.isDemo) {
      return res.status(403).json({ error: 'Demo accounts have been permanently disabled on AURUM.' });
    }
    try {
      const requestedUserId = normalizeRwfText(req.query.userId || req.query.memberId, 64);
      if (requestedUserId && requestedUserId !== req.user.id) {
        return res.status(403).json({ error: 'Access denied: cannot inspect another member withdrawal requests.' });
      }
      const requests = await db.queryAll<any>(
        `SELECT * FROM wallet_withdrawal_requests
         WHERE user_id = ?
         ORDER BY created_at DESC`,
        [req.user.id]
      );
      res.json({ withdrawals: requests.map((r: any) => sanitizeWithdrawalRow(r, 'member')) });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.post(
    '/wallet/withdrawals/request',
    requireAuth,
    rejectPureClient,
    requirePermission('member.wallet'),
    sensitiveRateLimiter,
    async (req: any, res: Response) => {
      if (req.user?.isDemo) {
        return res.status(403).json({
          error: 'Demo accounts have been permanently disabled on AURUM.',
        });
      }
      try {
        const requestedUserId = normalizeRwfText(
          req.body?.userId || req.body?.memberId || req.query?.userId || req.query?.memberId,
          64
        );
        if (requestedUserId && requestedUserId !== req.user.id) {
          return res.status(403).json({
            error: 'Access denied: cannot create a withdrawal request for another member.',
          });
        }
        if (req.body?.currency !== undefined) {
          assertOperationalCurrency(req.body.currency, 'withdrawal request');
        }
        const amount = assertPositiveIntRwf(req.body?.amount, 'Withdrawal amount');
        const [governance, memberWallet] = await Promise.all([
          getWalletGovernanceConfig(),
          db.queryOne<any>('SELECT id, currency FROM wallets WHERE user_id = ?', [req.user.id]),
        ]);
        if (!memberWallet) {
          return res.status(404).json({ error: 'Member wallet not found.' });
        }

        const walletCurrency = String(memberWallet.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
        if (walletCurrency !== MARKET_CONFIG.primaryCurrency) {
          return res.status(409).json({
            error: `Legacy ${walletCurrency} wallet balances are preserved read-only for audit and require an approved migration process before new USD withdrawals.`,
            code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED',
          });
        }
        const minWithdrawalAmount = getMinimumWithdrawalForCurrency(walletCurrency, {
          usdCents: governance.minimumWithdrawalUsdCents,
        });

        if (amount < minWithdrawalAmount) {
          return res.status(400).json({
            error: `Minimum withdrawal request is ${formatCurrency(minWithdrawalAmount, walletCurrency)}.`,
          });
        }

        const profilePhone = req.user.profile?.payout_phone || req.user.phoneNumber;
        const destinationPhone = normalizeRwfText(req.body?.destinationPhone || profilePhone, 40);
        if (!destinationPhone || destinationPhone.length < 6 || isSyntheticOauthPhone(destinationPhone)) {
          return res.status(400).json({
            error: 'A valid payout phone number is required before requesting a withdrawal.',
          });
        }

        const idempRaw = resolveRequestIdempotencyKey({
          headerValue: req.headers['idempotency-key'],
          bodyValue: req.body?.idempotencyKey,
          fallbackPrefix: 'wdr_idem',
          generateId,
        });
        const normalizedPhone = normalizePhoneForIdempotency(destinationPhone);
        const payloadHash = computeCanonicalPayloadHash({
          ownerId: String(req.user.id),
          operationType: 'WITHDRAWAL_REQUEST',
          walletId: String(memberWallet.id),
          amount,
          currency: walletCurrency,
          destinationPhone: normalizedPhone,
        });

        const result = await db.transaction(async (trx) => {
          const nowSql = toSqlDateTime();
          const existingKeyRecord = await trx.queryOne<any>(
            'SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
            [idempRaw]
          );
          if (!existingKeyRecord) {
            const legacyReq = await trx.queryOne<any>(
              'SELECT * FROM wallet_withdrawal_requests WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
              [idempRaw]
            );
            if (legacyReq) {
              const ownerMatch = String(legacyReq.user_id) === String(req.user.id);
              const walletMatch = String(legacyReq.wallet_id) === String(memberWallet.id);
              const amountMatch = Number(legacyReq.amount) === amount;
              const currencyMatch =
                String(legacyReq.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() === walletCurrency;
              const phoneMatch = normalizePhoneForIdempotency(legacyReq.destination_phone) === normalizedPhone;
              const methodMatch =
                String(legacyReq.payout_method || '').trim().toUpperCase() === 'MANUAL_TREASURY_USD';
              const hashMatch = legacyReq.idempotency_payload_hash
                ? timingSafeEqualHex(legacyReq.idempotency_payload_hash, payloadHash)
                : true;
              if (!ownerMatch || !walletMatch || !amountMatch || !currencyMatch || !phoneMatch || !methodMatch || !hashMatch) {
                throw buildIdempotencyConflictError();
              }
              const wallet = await trx.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [req.user.id]);
              return { idempotentReplay: true, withdrawal: legacyReq, wallet };
            }
          }

          const { claimed } = await claimOrVerifyIdempotencyKeyInTrx(trx, {
            idempotencyKey: idempRaw,
            ownerId: String(req.user.id),
            operationType: 'WITHDRAWAL_REQUEST',
            amount,
            currency: walletCurrency,
            referenceType: 'WALLET_WITHDRAWAL_REQUEST',
            referenceId: memberWallet.id,
            payloadHash,
            createdAt: nowSql,
          });

          const existingReq = await trx.queryOne<any>(
            'SELECT * FROM wallet_withdrawal_requests WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
            [idempRaw]
          );
          if (!claimed || existingReq) {
            const ownerMatch = existingReq && String(existingReq.user_id) === String(req.user.id);
            const walletMatch = existingReq && String(existingReq.wallet_id) === String(memberWallet.id);
            const amountMatch = existingReq && Number(existingReq.amount) === amount;
            const currencyMatch =
              existingReq &&
              String(existingReq.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() === walletCurrency;
            const phoneMatch =
              existingReq && normalizePhoneForIdempotency(existingReq.destination_phone) === normalizedPhone;
            const hashMatch = existingReq?.idempotency_payload_hash
              ? timingSafeEqualHex(existingReq.idempotency_payload_hash, payloadHash)
              : false;

            if (!ownerMatch || !walletMatch || !amountMatch || !currencyMatch || !phoneMatch || !hashMatch) {
              throw buildIdempotencyConflictError();
            }

            const wallet = await trx.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [req.user.id]);
            return { idempotentReplay: true, withdrawal: existingReq, wallet };
          }

          const requestId = generateId('wdr');
          const requestRef = generateTxReference('WDR');
          const destinationName =
            normalizeRwfText(
              [req.user.profile?.first_name, req.user.profile?.last_name].filter(Boolean).join(' '),
              120
            ) || req.user.email;

          const txRes = await applyWalletTransactionInTrx(trx, {
            userId: req.user.id,
            transactionType: 'WITHDRAWAL_RESERVED',
            transactionCategory: 'WITHDRAWAL_REQUEST',
            direction: 'DEBIT',
            amount,
            currency: walletCurrency,
            bucketTarget: 'RESERVE_HOLD',
            status: 'PENDING',
            referenceType: 'WITHDRAWAL_REQUEST',
            referenceId: requestId,
            fundingSourceType: 'WALLET_WITHDRAWAL',
            isWithdrawable: true,
            actorId: req.user.id,
            description: `USD withdrawal request reserved for Friday treasury disbursement (${destinationPhone})`,
            reason: 'Member-initiated USD withdrawal request',
            externalReference: requestRef,
            idempotencyKey: `WDR-RES-${idempRaw}`,
          });

          const payoutMethod = 'MANUAL_TREASURY_USD';
          await trx.execute(
            `INSERT INTO wallet_withdrawal_requests (
              id, request_reference, wallet_id, user_id, amount, currency,
              destination_phone, destination_name, payout_method, status, reserve_tx_id,
              idempotency_key, idempotency_payload_hash, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?)`,
            [
              requestId,
              requestRef,
              txRes.wallet.id,
              req.user.id,
              amount,
              walletCurrency,
              destinationPhone,
              destinationName,
              payoutMethod,
              txRes.transaction.id,
              idempRaw,
              payloadHash,
              nowSql,
              nowSql,
            ]
          );

          await recordWithdrawalEvent(trx, {
            withdrawalId: requestId,
            userId: req.user.id,
            action: 'REQUESTED',
            fromStatus: 'NONE',
            toStatus: 'PENDING',
            actorId: req.user.id,
            notes: `Reserved ${formatCurrency(amount, walletCurrency)} for destination ${destinationPhone}`,
          });

          await trx.execute(
            `INSERT INTO notifications (id, user_id, title, message, type)
             VALUES (?, ?, ?, ?, 'PAYMENT')`,
            [
              generateId('notif'),
              req.user.id,
              `Withdrawal Requested (${formatCurrency(amount, walletCurrency)})`,
              `Your withdrawal request ${requestRef} for ${formatCurrency(amount, walletCurrency)} to ${destinationPhone} has been reserved and queued for finance approval.`,
            ]
          );

          const withdrawal = await trx.queryOne<any>('SELECT * FROM wallet_withdrawal_requests WHERE id = ?', [requestId]);
          return { idempotentReplay: false, withdrawal, wallet: txRes.wallet, transaction: txRes.transaction };
        });

        await logAudit(req.user.id, 'WALLET_WITHDRAWAL_REQUESTED', 'WITHDRAWAL_REQUEST', result.withdrawal.id, {
          amount,
          requestReference: result.withdrawal.request_reference,
          idempotentReplay: result.idempotentReplay,
        });

        res.status(result.idempotentReplay ? 200 : 201).json({
          success: true,
          idempotentReplay: result.idempotentReplay,
          withdrawal: sanitizeWithdrawalRow(result.withdrawal, 'member'),
          wallet: result.wallet,
          message: `Withdrawal request ${result.withdrawal.request_reference} reserved cleanly.`,
        });
      } catch (err: any) {
        res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
      }
    }
  );

  router.post('/wallet/withdrawals/:id/cancel', requireAuth, rejectPureClient, requirePermission('member.wallet'), async (req: any, res: Response) => {
    if (req.user?.isDemo) {
      return res.status(403).json({ error: 'Demo accounts cannot modify real withdrawal requests.' });
    }
    try {
      const result = await db.transaction(async (trx) => {
        const wdr = await trx.queryOne<any>(
          'SELECT * FROM wallet_withdrawal_requests WHERE id = ? AND user_id = ? FOR UPDATE',
          [req.params.id, req.user.id]
        );
        if (!wdr) {
          throw Object.assign(new Error('Withdrawal request not found.'), { statusCode: 404 });
        }
        if (wdr.status !== 'PENDING') {
          throw Object.assign(
            new Error(`Only PENDING withdrawal requests can be cancelled (current status: ${wdr.status}).`),
            { statusCode: 409 }
          );
        }
        if (wdr.reversal_tx_id) {
          throw Object.assign(new Error('Withdrawal reservation has already been released.'), { statusCode: 409 });
        }

        const wdrCurrency = String(wdr.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
        const rel = await applyWalletTransactionInTrx(trx, {
          userId: req.user.id,
          transactionType: 'PAYOUT_FAILED_RELEASE',
          transactionCategory: 'WITHDRAWAL_REVERSAL',
          direction: 'CREDIT',
          amount: Number(wdr.amount),
          currency: wdrCurrency,
          bucketTarget: 'RESERVED_RELEASE',
          status: 'COMPLETED',
          referenceType: 'WITHDRAWAL_CANCELLATION',
          referenceId: wdr.id,
          fundingSourceType: 'WALLET_SETTLEMENT',
          isWithdrawable: true,
          actorId: req.user.id,
          description: `Cancelled withdrawal request ${wdr.request_reference}; reserved funds restored to available balance.`,
          reason: 'Cancelled by member prior to approval',
          reversedTransactionId: wdr.reserve_tx_id || null,
          idempotencyKey: `WDR-CANCEL-${wdr.id}`,
          allowOnFrozenWallet: true,
        });

        await trx.execute(
          `UPDATE wallet_withdrawal_requests
           SET status = 'CANCELLED', reversal_tx_id = ?, failure_reason = 'Cancelled by member', updated_at = ?
           WHERE id = ?`,
          [rel.transaction.id, toSqlDateTime(), wdr.id]
        );

        await recordWithdrawalEvent(trx, {
          withdrawalId: wdr.id,
          userId: req.user.id,
          action: 'CANCELLED',
          fromStatus: 'PENDING',
          toStatus: 'CANCELLED',
          actorId: req.user.id,
          notes: 'Cancelled by member prior to approval; reserved funds restored',
        });

        const updatedWdr = await trx.queryOne<any>('SELECT * FROM wallet_withdrawal_requests WHERE id = ?', [wdr.id]);
        return { withdrawal: updatedWdr, wallet: rel.wallet };
      });

      await logAudit(req.user.id, 'WALLET_WITHDRAWAL_CANCELLED', 'WITHDRAWAL_REQUEST', result.withdrawal.id, {
        amount: result.withdrawal.amount,
      });

      res.json({
        success: true,
        withdrawal: result.withdrawal,
        wallet: result.wallet,
        message: 'Withdrawal cancelled and reserved balance restored.',
      });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  // ==========================================================================
  // ADMIN WALLET MANAGEMENT, DUAL APPROVAL & RECONCILIATION ROUTES
  // ==========================================================================

  router.get('/admin/wallets/overview', requireAnyPermission(['wallets.view', 'finance.view']), async (_req: Request, res: Response) => {
    try {
      const [agg, currencyRows, frozenRow, pendingAdjRow, pendingWdrRow, reconWdrRow, governance, recentAdj, recentFreezes] =
        await Promise.all([
          db.queryOne<any>(
            `SELECT
               COUNT(*) AS total_wallets,
               COALESCE(SUM(w.available_balance), 0) AS total_available,
               COALESCE(SUM(w.promotional_balance), 0) AS total_promotional,
               COALESCE(SUM(w.pending_balance), 0) AS total_pending,
               COALESCE(SUM(w.approved_balance), 0) AS total_approved,
               COALESCE(SUM(w.reserved_payout_balance), 0) AS total_reserved,
               COALESCE(SUM(w.total_paid_earnings), 0) AS total_paid
             FROM wallets w
             JOIN users u ON w.user_id = u.id
             WHERE COALESCE(u.is_demo, 0) = 0 AND COALESCE(w.currency, 'USD') = 'USD'`
          ),
          db.queryAll<any>(
            `SELECT
               COALESCE(w.currency, 'USD') AS currency,
               COUNT(*) AS wallet_count,
               COALESCE(SUM(w.available_balance), 0) AS total_available,
               COALESCE(SUM(w.promotional_balance), 0) AS total_promotional,
               COALESCE(SUM(w.pending_balance), 0) AS total_pending,
               COALESCE(SUM(w.approved_balance), 0) AS total_approved,
               COALESCE(SUM(w.reserved_payout_balance), 0) AS total_reserved,
               COALESCE(SUM(w.total_paid_earnings), 0) AS total_paid
             FROM wallets w
             JOIN users u ON w.user_id = u.id
             WHERE COALESCE(u.is_demo, 0) = 0
             GROUP BY COALESCE(w.currency, 'USD')`
          ),
          db.queryOne<any>("SELECT COUNT(*) AS count FROM wallets w JOIN users u ON w.user_id = u.id WHERE COALESCE(u.is_demo, 0) = 0 AND w.status = 'FROZEN'"),
          db.queryOne<any>("SELECT COUNT(*) AS count FROM wallet_adjustment_requests r JOIN users u ON r.user_id = u.id WHERE COALESCE(u.is_demo, 0) = 0 AND r.status = 'PENDING_APPROVAL'"),
          db.queryOne<any>(
            "SELECT COUNT(*) AS count FROM wallet_withdrawal_requests r JOIN users u ON r.user_id = u.id WHERE COALESCE(u.is_demo, 0) = 0 AND COALESCE(r.currency, 'USD') = 'USD' AND r.status IN ('PENDING', 'APPROVED', 'PROCESSING', 'RECONCILIATION_REQUIRED')"
          ),
          db.queryOne<any>(
            "SELECT COUNT(*) AS count FROM wallet_withdrawal_requests r JOIN users u ON r.user_id = u.id WHERE COALESCE(u.is_demo, 0) = 0 AND COALESCE(r.currency, 'USD') = 'USD' AND r.status IN ('RECONCILIATION_REQUIRED', 'REVERSAL_RECONCILIATION_REQUIRED')"
          ),
          getWalletGovernanceConfig(),
          db.queryAll<any>(
            `SELECT r.*, u.email AS member_email, req_u.email AS requested_by_email
             FROM wallet_adjustment_requests r
             JOIN users u ON r.user_id = u.id
             LEFT JOIN users req_u ON r.requested_by = req_u.id
             WHERE COALESCE(u.is_demo, 0) = 0
             ORDER BY r.created_at DESC LIMIT 10`
          ),
          db.queryAll<any>(
            `SELECT f.*, u.email AS member_email, act.email AS actor_email
             FROM wallet_freeze_history f
             JOIN users u ON f.user_id = u.id
             LEFT JOIN users act ON f.actor_id = act.id
             WHERE COALESCE(u.is_demo, 0) = 0
             ORDER BY f.created_at DESC LIMIT 10`
          ),
        ]);

      const byCurrency = currencyRows.map((row: any) => {
        const cur = String(row.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
        return {
          currency: cur,
          isLegacyReadOnly: cur !== MARKET_CONFIG.primaryCurrency,
          walletCount: Number(row.wallet_count || 0),
          totalAvailable: Number(row.total_available || 0),
          totalPromotional: Number(row.total_promotional || 0),
          totalPending: Number(row.total_pending || 0),
          totalApproved: Number(row.total_approved || 0),
          totalReserved: Number(row.total_reserved || 0),
          totalPaid: Number(row.total_paid || 0),
        };
      });

      res.json({
        overview: {
          primaryCurrency: MARKET_CONFIG.primaryCurrency,
          operationalCurrency: MARKET_CONFIG.primaryCurrency,
          totalWallets: Number(agg?.total_wallets || 0),
          totalAvailableRwf: Number(agg?.total_available || 0),
          totalPromotionalRwf: Number(agg?.total_promotional || 0),
          totalPendingRwf: Number(agg?.total_pending || 0),
          totalApprovedRwf: Number(agg?.total_approved || 0),
          totalReservedRwf: Number(agg?.total_reserved || 0),
          totalPaidRwf: Number(agg?.total_paid || 0),
          byCurrency,
          currencySegregated: true,
          frozenWalletsCount: Number(frozenRow?.count || 0),
          pendingAdjustmentsCount: Number(pendingAdjRow?.count || 0),
          pendingWithdrawalsCount: Number(pendingWdrRow?.count || 0),
          reconciliationWithdrawalsCount: Number(reconWdrRow?.count || 0),
          dualApprovalThresholdUsdCents: governance.dualApprovalThresholdUsdCents,
          dualApprovalThresholdRwf: governance.dualApprovalThresholdUsdCents,
          creditApprovalMode: governance.creditApprovalMode,
          manualCreditRequiresSuperAdminApproval: true,
          minimumWithdrawalUsdCents: governance.minimumWithdrawalUsdCents,
          minimumWithdrawalRwf: governance.minimumWithdrawalUsdCents,
          reversalRequiresDualApproval: governance.reversalRequiresDualApproval,
          withdrawalRequiresDualControl: governance.withdrawalRequiresDualControl,
          payoutCapability: pesapalAdapter.getStatusInfo(),
        },
        recentAdjustments: recentAdj,
        recentFreezeEvents: recentFreezes,
      });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  // Super Admin-only manual wallet credit approval mode controls
  router.get(
    '/admin/wallets/settings/credit-approval-mode',
    requireAuth,
    requireSuperAdminWalletGovernance,
    async (_req: Request, res: Response) => {
      try {
        const [row, governance] = await Promise.all([
          db.queryOne<any>(
            `SELECT setting_key, setting_value, updated_by, updated_at
             FROM system_settings
             WHERE setting_key = 'WALLET_CREDIT_APPROVAL_MODE'`
          ),
          getWalletGovernanceConfig(),
        ]);
        res.json({
          settingKey: 'WALLET_CREDIT_APPROVAL_MODE',
          mode: governance.creditApprovalMode,
          defaultMode: 'DUAL',
          appliesTo: 'MANUAL_CREDIT',
          dualApprovalThresholdUsdCents: governance.dualApprovalThresholdUsdCents,
          reversalRequiresDualApproval: governance.reversalRequiresDualApproval,
          updatedBy: row?.updated_by || null,
          updatedAt: row?.updated_at || null,
        });
      } catch (err: any) {
        res.status(err.statusCode || 500).json({ error: err.message });
      }
    }
  );

  const handleUpdateCreditApprovalMode = async (req: any, res: Response) => {
    try {
      const rawMode = String(req.body?.mode ?? req.body?.approvalMode ?? '').trim().toUpperCase();
      if (rawMode !== 'SINGLE' && rawMode !== 'DUAL') {
        return res.status(400).json({
          error: "Invalid WALLET_CREDIT_APPROVAL_MODE. Allowed values are 'SINGLE' or 'DUAL'.",
        });
      }
      const nextMode: WalletCreditApprovalMode = rawMode;
      const reason = normalizeRwfText(req.body?.reason, 500);
      const nowSql = toSqlDateTime();

      const updateResult = await db.transaction(async (trx) => {
        const existingRow = await trx.queryOne<any>(
          `SELECT setting_value FROM system_settings WHERE setting_key = 'WALLET_CREDIT_APPROVAL_MODE' FOR UPDATE`
        );
        const previousMode = normalizeWalletCreditApprovalMode(existingRow?.setting_value);

        if (existingRow) {
          await trx.execute(
            `UPDATE system_settings
             SET setting_value = ?, updated_by = ?, updated_at = ?
             WHERE setting_key = 'WALLET_CREDIT_APPROVAL_MODE'`,
            [nextMode, req.user.id, nowSql]
          );
        } else {
          await trx.execute(
            `INSERT INTO system_settings (setting_key, setting_value, value_type, category, description, updated_by, updated_at)
             VALUES ('WALLET_CREDIT_APPROVAL_MODE', ?, 'STRING', 'FINANCE', 'Approval mode exclusively for queued manual wallet credits (SINGLE or DUAL)', ?, ?)`,
            [nextMode, req.user.id, nowSql]
          );
        }

        const governanceAfter = await getWalletGovernanceConfig(trx);
        return { previousMode, governanceAfter };
      });

      await logAudit(
        req.user.id,
        'WALLET_CREDIT_APPROVAL_MODE_UPDATED',
        'SYSTEM_SETTING',
        'WALLET_CREDIT_APPROVAL_MODE',
        {
          previousMode: updateResult.previousMode,
          newMode: nextMode,
          reason: reason || null,
          appliesTo: 'MANUAL_CREDIT',
          existingPendingRequestsUntouched: true,
        }
      );

      res.json({
        success: true,
        settingKey: 'WALLET_CREDIT_APPROVAL_MODE',
        previousMode: updateResult.previousMode,
        mode: updateResult.governanceAfter.creditApprovalMode,
        defaultMode: 'DUAL',
        appliesTo: 'MANUAL_CREDIT',
        dualApprovalThresholdUsdCents: updateResult.governanceAfter.dualApprovalThresholdUsdCents,
        reversalRequiresDualApproval: updateResult.governanceAfter.reversalRequiresDualApproval,
        updatedBy: req.user.id,
        updatedAt: nowSql,
        message:
          nextMode === 'SINGLE'
            ? 'Manual wallet credit approval mode updated to SINGLE (applies only to new queued manual credits; debits, reversals, withdrawals, and existing pending requests remain unchanged).'
            : 'Manual wallet credit approval mode updated to DUAL (secondary administrator approval required for new queued manual credits).',
      });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  };

  router.put(
    '/admin/wallets/settings/credit-approval-mode',
    requireAuth,
    requireSuperAdminWalletGovernance,
    sensitiveRateLimiter,
    handleUpdateCreditApprovalMode
  );

  router.patch(
    '/admin/wallets/settings/credit-approval-mode',
    requireAuth,
    requireSuperAdminWalletGovernance,
    sensitiveRateLimiter,
    handleUpdateCreditApprovalMode
  );

  router.get('/admin/wallets/search', requirePermission('wallets.view'), async (req: Request, res: Response) => {
    try {
      const q = normalizeRwfText(req.query.q, 120);
      const status = normalizeRwfText(req.query.status, 24).toUpperCase();
      const where: string[] = ['u.deleted_at IS NULL', 'COALESCE(u.is_demo, 0) = 0'];
      const params: any[] = [];

      if (status && status !== 'ALL') {
        where.push("COALESCE(w.status, 'ACTIVE') = ?");
        params.push(status);
      }

      if (q) {
        const like = `%${q}%`;
        where.push(
          `(u.id LIKE ? OR u.email LIKE ? OR w.id LIKE ? OR p.first_name LIKE ? OR p.last_name LIKE ? OR EXISTS (
            SELECT 1 FROM wallet_transactions wt
            WHERE wt.user_id = u.id AND (wt.id LIKE ? OR wt.transaction_reference LIKE ? OR wt.reference_id LIKE ?)
          ))`
        );
        params.push(like, like, like, like, like, like, like, like);
      }

      const wallets = await db.queryAll<any>(
        `SELECT w.*, u.email, u.status AS user_status, u.phone_number,
                p.first_name, p.last_name, p.momo_number, k.status AS kyc_status
         FROM wallets w
         JOIN users u ON w.user_id = u.id
         LEFT JOIN user_profiles p ON u.id = p.user_id
         LEFT JOIN user_kyc k ON u.id = k.user_id
         WHERE ${where.join(' AND ')}
         ORDER BY w.updated_at DESC, w.created_at DESC
         LIMIT 50`,
        params
      );

      res.json({ wallets });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.get('/admin/wallets/ledger', requireAnyPermission(['wallets.view', 'finance.view']), async (req: Request, res: Response) => {
    try {
      const page = Math.max(1, Number.parseInt(String(req.query.page || '1'), 10) || 1);
      const pageSize = Math.min(100, Math.max(1, Number.parseInt(String(req.query.pageSize || '25'), 10) || 25));
      const q = normalizeRwfText(req.query.q, 120);
      const userId = normalizeRwfText(req.query.userId, 64);
      const actorId = normalizeRwfText(req.query.actorId, 64);
      const category = normalizeRwfText(req.query.category, 64);
      const status = normalizeRwfText(req.query.status, 24).toUpperCase();
      const direction = normalizeRwfText(req.query.direction, 16).toUpperCase();
      const fromDate = normalizeRwfText(req.query.fromDate, 20);
      const toDate = normalizeRwfText(req.query.toDate, 20);
      const minAmount = req.query.minAmount ? Number(req.query.minAmount) : null;
      const maxAmount = req.query.maxAmount ? Number(req.query.maxAmount) : null;

      const where: string[] = ['COALESCE(u.is_demo, 0) = 0'];
      const params: any[] = [];

      if (q) {
        const like = `%${q}%`;
        where.push('(wt.id LIKE ? OR wt.transaction_reference LIKE ? OR wt.description LIKE ? OR u.email LIKE ?)');
        params.push(like, like, like, like);
      }
      if (userId) {
        where.push('wt.user_id = ?');
        params.push(userId);
      }
      if (actorId) {
        where.push('wt.actor_id = ?');
        params.push(actorId);
      }
      if (category && category !== 'ALL') {
        where.push('wt.transaction_category = ?');
        params.push(category);
      }
      if (status && status !== 'ALL') {
        where.push('wt.status = ?');
        params.push(status);
      }
      if (direction && direction !== 'ALL') {
        where.push('wt.direction = ?');
        params.push(direction);
      }
      if (fromDate) {
        where.push('wt.created_at >= ?');
        params.push(`${fromDate.slice(0, 10)} 00:00:00`);
      }
      if (toDate) {
        where.push('wt.created_at <= ?');
        params.push(`${toDate.slice(0, 10)} 23:59:59`);
      }
      if (minAmount !== null && Number.isFinite(minAmount)) {
        where.push('ABS(wt.amount) >= ?');
        params.push(minAmount);
      }
      if (maxAmount !== null && Number.isFinite(maxAmount)) {
        where.push('ABS(wt.amount) <= ?');
        params.push(maxAmount);
      }

      const whereSql = where.join(' AND ');
      const countRow = await db.queryOne<any>(
        `SELECT COUNT(*) AS total
         FROM wallet_transactions wt
         JOIN users u ON wt.user_id = u.id
         WHERE ${whereSql}`,
        params
      );
      const total = Number(countRow?.total || 0);
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const offset = (page - 1) * pageSize;

      const entries = await db.queryAll<any>(
        `SELECT wt.*, u.email AS member_email, p.first_name, p.last_name,
                act.email AS actor_email, rev.transaction_reference AS reversed_by_reference
         FROM wallet_transactions wt
         JOIN users u ON wt.user_id = u.id
         LEFT JOIN user_profiles p ON u.id = p.user_id
         LEFT JOIN users act ON wt.actor_id = act.id
         LEFT JOIN wallet_transactions rev ON rev.reversed_transaction_id = wt.id
         WHERE ${whereSql}
         ORDER BY wt.created_at DESC, wt.id DESC
         LIMIT ${pageSize} OFFSET ${offset}`,
        params
      );

      res.json({
        entries,
        pagination: { page, pageSize, total, totalPages },
      });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.get('/admin/wallets/ledger/export', requireAllPermissions(['wallets.view', 'reports.export']), async (req: any, res: Response) => {
    try {
      const fromDate = normalizeRwfText(req.query.fromDate, 20);
      const toDate = normalizeRwfText(req.query.toDate, 20);
      const category = normalizeRwfText(req.query.category, 64);
      const where: string[] = ['COALESCE(u.is_demo, 0) = 0'];
      const params: any[] = [];

      if (fromDate) {
        where.push('wt.created_at >= ?');
        params.push(`${fromDate.slice(0, 10)} 00:00:00`);
      }
      if (toDate) {
        where.push('wt.created_at <= ?');
        params.push(`${toDate.slice(0, 10)} 23:59:59`);
      }
      if (category && category !== 'ALL') {
        where.push('wt.transaction_category = ?');
        params.push(category);
      }

      const rows = await db.queryAll<any>(
        `SELECT wt.*, u.email AS member_email, act.email AS actor_email
         FROM wallet_transactions wt
         JOIN users u ON wt.user_id = u.id
         LEFT JOIN users act ON wt.actor_id = act.id
         WHERE ${where.join(' AND ')}
         ORDER BY wt.created_at DESC, wt.id DESC
         LIMIT 5000`,
        params
      );

      const header = [
        'Date (UTC)',
        'Transaction ID',
        'Transaction Reference',
        'Member Email',
        'User ID',
        'Wallet ID',
        'Category',
        'Type',
        'Direction',
        'Currency',
        'Amount',
        'Balance Before',
        'Balance After',
        'Status',
        'Funding Source',
        'Classification',
        'Withdrawable',
        'Admin Actor',
        'External Reference',
        'Reason',
        'Description',
      ]
        .map(escapeCsvCell)
        .join(',');

      const body = rows.map((r: any) =>
        [
          r.created_at,
          r.id,
          r.transaction_reference || r.id,
          r.member_email,
          r.user_id,
          r.wallet_id,
          r.transaction_category || r.transaction_type,
          r.transaction_type,
          r.direction || '',
          r.currency || MARKET_CONFIG.primaryCurrency,
          r.amount,
          r.balance_before,
          r.balance_after,
          r.status || 'COMPLETED',
          r.funding_source_type || '',
          r.funding_classification || '',
          r.is_withdrawable === 0 ? 'NO' : 'YES',
          r.actor_email || r.actor_id || 'SYSTEM',
          r.external_reference || '',
          r.reason || '',
          r.description,
        ]
          .map(escapeCsvCell)
          .join(',')
      );

      await logAudit(req.user.id, 'ADMIN_WALLET_LEDGER_EXPORTED', 'WALLET_LEDGER', 'GLOBAL', {
        rowCount: rows.length,
        fromDate: fromDate || null,
        toDate: toDate || null,
        category: category || 'ALL',
      });

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="AURUM_Financial_Ledger_${new Date().toISOString().slice(0, 10)}.csv"`
      );
      res.status(200).send([header, ...body].join('\n') + '\n');
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.get('/admin/wallets/reconciliation', requireAnyPermission(['finance.reconcile', 'wallets.view']), async (_req: Request, res: Response) => {
    try {
      const wallets = await db.queryAll<any>(
        `SELECT w.*, u.email, p.first_name, p.last_name
         FROM wallets w
         JOIN users u ON w.user_id = u.id
         LEFT JOIN user_profiles p ON u.id = p.user_id
         WHERE COALESCE(u.is_demo, 0) = 0
         ORDER BY w.available_balance DESC`
      );

      const results = await Promise.all(
        wallets.map(async (w: any) => {
          const v = await verifyWalletLedgerInvariants(w.user_id);
          return {
            ...v,
            email: w.email,
            memberName: [w.first_name, w.last_name].filter(Boolean).join(' ') || w.email,
            status: String(w.status || 'ACTIVE'),
          };
        })
      );

      const discrepancyCount = results.filter((r) => !r.isBalanced).length;
      const systemTotalsByCurrency: Record<string, { totalAvailable: number; totalPromotional: number; totalReserved: number; totalPaid: number; walletCount: number }> = {};
      const systemTotals = results.reduce(
        (acc, r: any) => {
          const cur = String(r.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
          if (!systemTotalsByCurrency[cur]) {
            systemTotalsByCurrency[cur] = { totalAvailable: 0, totalPromotional: 0, totalReserved: 0, totalPaid: 0, walletCount: 0 };
          }
          systemTotalsByCurrency[cur].walletCount += 1;
          systemTotalsByCurrency[cur].totalAvailable += r.availableBalance;
          systemTotalsByCurrency[cur].totalPromotional += r.promotionalBalance;
          systemTotalsByCurrency[cur].totalReserved += r.reservedBalance;
          systemTotalsByCurrency[cur].totalPaid += r.totalPaid;
          if (cur === MARKET_CONFIG.primaryCurrency) {
            acc.totalAvailableRwf += r.availableBalance;
            acc.totalPromotionalRwf += r.promotionalBalance;
            acc.totalReservedRwf += r.reservedBalance;
            acc.totalPaidRwf += r.totalPaid;
          }
          return acc;
        },
        { totalAvailableRwf: 0, totalPromotionalRwf: 0, totalReservedRwf: 0, totalPaidRwf: 0 }
      );

      res.json({
        generatedAt: new Date().toISOString(),
        operationalCurrency: MARKET_CONFIG.primaryCurrency,
        totalWalletsChecked: results.length,
        balancedCount: results.length - discrepancyCount,
        discrepancyCount,
        isSystemBalanced: discrepancyCount === 0,
        systemTotals,
        systemTotalsByCurrency,
        wallets: results,
      });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.get('/admin/wallets/adjustments', requireAnyPermission(['wallets.view', 'wallets.approve']), async (req: Request, res: Response) => {
    try {
      const status = normalizeRwfText(req.query.status, 32).toUpperCase();
      const whereSql = status && status !== 'ALL' ? 'WHERE COALESCE(u.is_demo, 0) = 0 AND r.status = ?' : 'WHERE COALESCE(u.is_demo, 0) = 0';
      const params = status && status !== 'ALL' ? [status] : [];

      const requests = await db.queryAll<any>(
        `SELECT r.*, u.email AS member_email, p.first_name, p.last_name,
                req_u.email AS requested_by_email,
                app_u.email AS approved_by_email,
                rej_u.email AS rejected_by_email
         FROM wallet_adjustment_requests r
         JOIN users u ON r.user_id = u.id
         LEFT JOIN user_profiles p ON u.id = p.user_id
         LEFT JOIN users req_u ON r.requested_by = req_u.id
         LEFT JOIN users app_u ON r.approved_by = app_u.id
         LEFT JOIN users rej_u ON r.rejected_by = rej_u.id
         ${whereSql}
         ORDER BY r.created_at DESC`,
        params
      );
      res.json({
        requests: requests.map((r: any) => ({
          ...r,
          requires_super_admin_approval: String(r.action_type || '').toUpperCase() === 'MANUAL_CREDIT' ? 1 : 0,
        })),
      });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.post(
    '/admin/wallets/adjustments/:requestId/decision',
    requirePermission('wallets.approve'),
    sensitiveRateLimiter,
    async (req: any, res: Response) => {
      if (req.user?.isDemo) {
        return res.status(403).json({ error: 'Demo administrator accounts cannot approve or reject real wallet adjustments.' });
      }
      const decision = String(req.body?.decision || '').trim().toUpperCase();
      const notes = normalizeRwfText(req.body?.notes || req.body?.decisionNotes || req.body?.reason, 500);
      try {
        const result = await decideWalletAdjustment(db, req.user, {
          requestId: req.params.requestId,
          decision,
          notes,
        });
        const isManualCredit = String(result.request?.action_type || '').toUpperCase() === 'MANUAL_CREDIT';

        await logAudit(req.user.id, `WALLET_ADJUSTMENT_${result.decision}`, 'WALLET_ADJUSTMENT_REQUEST', req.params.requestId, {
          decision: result.decision,
          actionType: result.request?.action_type || null,
          approvalMode: result.approvalMode,
          requiresDualApproval: result.requiresDualApproval,
          superAdminApprovalRequired: isManualCredit,
          requestedBy: result.request?.requested_by || null,
          approvedBy: result.decision === 'APPROVED' ? req.user.id : null,
          postedTransactionId: result.transaction?.id || null,
          notes,
        });

        res.json({
          success: true,
          decision: result.decision,
          approvalMode: result.approvalMode,
          requiresDualApproval: result.requiresDualApproval,
          superAdminApprovalRequired: isManualCredit,
          request: {
            ...result.request,
            requires_super_admin_approval: isManualCredit ? 1 : 0,
          },
          transaction: result.transaction,
          wallet: result.wallet,
          message:
            result.decision === 'APPROVED'
              ? isManualCredit
                ? 'Manual wallet credit approved by Super Administrator and posted to ledger.'
                : result.requiresDualApproval
                  ? 'Adjustment approved by secondary administrator and posted to ledger.'
                  : 'Adjustment approved and posted to ledger.'
              : 'Adjustment request rejected.',
        });
      } catch (err: any) {
        if (err?.code === 'SUPER_ADMIN_REQUIRED' && req.user?.id) {
          await logAudit(req.user.id, 'ADMIN_WALLET_ADJUSTMENT_BLOCKED', 'WALLET_ADJUSTMENT_REQUEST', req.params.requestId, {
            decision,
            code: err.code,
            reason: err.message,
          }).catch(() => {});
        }
        res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
      }
    }
  );

  router.get('/admin/wallets/withdrawals', requirePermission('payouts.view'), async (req: Request, res: Response) => {
    try {
      const status = normalizeRwfText(req.query.status, 32).toUpperCase();
      const whereSql = status && status !== 'ALL' ? 'WHERE COALESCE(u.is_demo, 0) = 0 AND r.status = ?' : 'WHERE COALESCE(u.is_demo, 0) = 0';
      const params = status && status !== 'ALL' ? [status] : [];

      const withdrawals = await db.queryAll<any>(
        `SELECT r.*,
                u.email AS member_email, p.first_name, p.last_name, w.status AS wallet_status,
                app_u.email AS approved_by_email,
                proc_u.email AS processed_by_email,
                ver_u.email AS verified_by_email,
                rec_u.email AS reconciled_by_email,
                rej_u.email AS rejected_by_email,
                fail_u.email AS failed_by_email,
                rev_sub_u.email AS reversal_submitted_by_email,
                rev_ver_u.email AS reversal_verified_by_email,
                rev_rec_u.email AS reversal_reconciled_by_email
         FROM wallet_withdrawal_requests r
         JOIN users u ON r.user_id = u.id
         JOIN wallets w ON r.wallet_id = w.id
         LEFT JOIN user_profiles p ON u.id = p.user_id
         LEFT JOIN users app_u ON r.approved_by = app_u.id
         LEFT JOIN users proc_u ON r.processed_by = proc_u.id
         LEFT JOIN users ver_u ON r.verified_by = ver_u.id
         LEFT JOIN users rec_u ON r.reconciled_by = rec_u.id
         LEFT JOIN users rej_u ON r.rejected_by = rej_u.id
         LEFT JOIN users fail_u ON r.failed_by = fail_u.id
         LEFT JOIN users rev_sub_u ON r.reversal_submitted_by = rev_sub_u.id
         LEFT JOIN users rev_ver_u ON r.reversal_verified_by = rev_ver_u.id
         LEFT JOIN users rev_rec_u ON r.reversal_reconciled_by = rev_rec_u.id
         ${whereSql}
         ORDER BY r.created_at DESC`,
        params
      );

      let sanitizedWithdrawals = withdrawals.map((w: any) => sanitizeWithdrawalRow(w, 'admin'));
      if (sanitizedWithdrawals.length > 0) {
        const ids = sanitizedWithdrawals.map((w: any) => w.id);
        const placeholders = ids.map(() => '?').join(',');
        const events = await db.queryAll<any>(
          `SELECT e.*, act.email AS actor_email
           FROM wallet_withdrawal_events e
           LEFT JOIN users act ON e.actor_id = act.id
           WHERE e.withdrawal_id IN (${placeholders})
           ORDER BY e.created_at ASC, e.id ASC`,
          ids
        );
        const byWdr = new Map<string, any[]>();
        for (const ev of events) {
          const arr = byWdr.get(ev.withdrawal_id) || [];
          arr.push(ev);
          byWdr.set(ev.withdrawal_id, arr);
        }
        sanitizedWithdrawals = sanitizedWithdrawals.map((w: any) => ({ ...w, events: byWdr.get(w.id) || [] }));
      }

      res.json({ withdrawals: sanitizedWithdrawals, payoutCapability: pesapalAdapter.getStatusInfo() });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.get('/admin/wallets/withdrawals/:id/events', requirePermission('payouts.view'), async (req: Request, res: Response) => {
    try {
      const withdrawal = await db.queryOne<any>('SELECT * FROM wallet_withdrawal_requests WHERE id = ?', [req.params.id]);
      if (!withdrawal) {
        return res.status(404).json({ error: 'Withdrawal request not found.' });
      }
      const events = await db.queryAll<any>(
        `SELECT e.*, act.email AS actor_email
         FROM wallet_withdrawal_events e
         LEFT JOIN users act ON e.actor_id = act.id
         WHERE e.withdrawal_id = ?
         ORDER BY e.created_at ASC, e.id ASC`,
        [req.params.id]
      );
      res.json({ withdrawal: sanitizeWithdrawalRow(withdrawal, 'admin'), events });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.get(
    '/admin/wallets/withdrawals/:id/reversal-evidence',
    requireAnyPermission(['wallets.view', 'payouts.view', 'finance.view', 'finance.reconcile']),
    async (req: any, res: Response) => {
      try {
        const wdr = await db.queryOne<any>('SELECT * FROM wallet_withdrawal_requests WHERE id = ?', [req.params.id]);
        if (!wdr || !wdr.reversal_evidence_file_path) {
          return res.status(404).json({ error: 'Return-of-funds evidence document not found for this withdrawal.' });
        }

        const { fileBuf, safeFileName } = verifyStoredEvidenceIntegrity({
          rootDir: REVERSAL_EVIDENCE_ROOT,
          relativeFilePath: wdr.reversal_evidence_file_path,
          expectedSha256: wdr.reversal_evidence_sha256,
        });

        await logAudit(req.user.id, 'ADMIN_REVERSAL_EVIDENCE_ACCESSED', 'WITHDRAWAL_REQUEST', wdr.id, {
          withdrawalReference: wdr.request_reference,
          evidenceSha256: wdr.reversal_evidence_sha256 || null,
        }).catch(() => {});

        const safeOrigName = String(wdr.reversal_evidence_original_name || safeFileName).replace(/[^A-Za-z0-9._-]/g, '_');
        res.setHeader('Content-Type', wdr.reversal_evidence_mime_type || 'application/octet-stream');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Content-Disposition', `inline; filename="${safeOrigName}"`);
        return res.status(200).send(fileBuf);
      } catch (err: any) {
        res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
      }
    }
  );

  router.post(
    '/admin/wallets/withdrawals/:id/decision',
    requireAnyPermission(['payouts.approve', 'payouts.reject', 'payouts.execute', 'finance.reconcile', 'wallets.approve']),
    sensitiveRateLimiter,
    async (req: any, res: Response) => {
      if (req.user?.isDemo) {
        return res.status(403).json({ error: 'Demo administrator accounts cannot decide or settle real withdrawal requests.' });
      }
      const rawAction = String(req.body?.action || '').trim().toUpperCase();
      const notes = normalizeRwfText(req.body?.notes || req.body?.reason, 500);
      let storedReversalEvidence: StoredEvidenceFileResult | null = null;

      try {
        if (rawAction === 'EXECUTE') {
          throw Object.assign(
            new Error(
              "Direct 'EXECUTE' is disabled: AURUM has no automated outbound payout provider integration. Advance withdrawals sequentially: APPROVE -> START_PROCESSING (record authentic external transfer & evidence reference) -> independent second-admin CONFIRM_SETTLEMENT."
            ),
            { statusCode: 400 }
          );
        }

        const isReversalSubmitAction = rawAction === 'SUBMIT_PAYOUT_REVERSAL' || rawAction === 'REVERSE_PAYOUT';
        const isReversalVerifyAction = rawAction === 'VERIFY_PAYOUT_REVERSAL' || rawAction === 'APPROVE_PAYOUT_REVERSAL';
        const isReversalFlagReconAction =
          rawAction === 'FLAG_REVERSAL_RECONCILIATION' || rawAction === 'REJECT_PAYOUT_REVERSAL';
        const isReversalKeepCompletedAction = rawAction === 'RESOLVE_REVERSAL_KEEP_COMPLETED';

        if (
          ![
            'APPROVE',
            'REJECT',
            'START_PROCESSING',
            'FLAG_RECONCILIATION',
            'CONFIRM_SETTLEMENT',
            'MARK_FAILED',
            'REVERSE_PAYOUT',
            'SUBMIT_PAYOUT_REVERSAL',
            'VERIFY_PAYOUT_REVERSAL',
            'APPROVE_PAYOUT_REVERSAL',
            'FLAG_REVERSAL_RECONCILIATION',
            'REJECT_PAYOUT_REVERSAL',
            'RESOLVE_REVERSAL_KEEP_COMPLETED',
          ].includes(rawAction)
        ) {
          throw Object.assign(
            new Error(
              "Action must be 'APPROVE', 'REJECT', 'START_PROCESSING', 'FLAG_RECONCILIATION', 'CONFIRM_SETTLEMENT', 'MARK_FAILED', 'SUBMIT_PAYOUT_REVERSAL', 'VERIFY_PAYOUT_REVERSAL', 'FLAG_REVERSAL_RECONCILIATION', 'REJECT_PAYOUT_REVERSAL', or 'RESOLVE_REVERSAL_KEEP_COMPLETED'."
            ),
            { statusCode: 400 }
          );
        }

        const rbacCtx = await resolveUserRbacContext(req.user.id);
        const checkPermDenied = async (requiredPerm: string) => {
          await logAudit(req.user.id, 'RBAC_ACCESS_DENIED', 'WITHDRAWAL_DECISION', req.params.id, {
            action: rawAction,
            requiredPermission: requiredPerm,
          }).catch(() => {});
          return res.status(403).json({
            error: `Forbidden. Action '${rawAction}' requires permission '${requiredPerm}'.`,
            code: 'RBAC_PERMISSION_DENIED',
          });
        };

        if (isReversalVerifyAction || rawAction === 'REJECT_PAYOUT_REVERSAL' || isReversalKeepCompletedAction) {
          if (!rbacCtx.permissionSet.has('finance.reconcile')) {
            return checkPermDenied('finance.reconcile');
          }
          if (!rbacCtx.permissionSet.has('wallets.approve') && !rbacCtx.permissionSet.has('payouts.approve')) {
            return checkPermDenied('wallets.approve or payouts.approve');
          }
        } else {
          const actionPermissionMap: Record<string, string> = {
            APPROVE: 'payouts.approve',
            CONFIRM_SETTLEMENT: 'payouts.approve',
            REJECT: 'payouts.reject',
            MARK_FAILED: 'payouts.reject',
            START_PROCESSING: 'payouts.execute',
            FLAG_RECONCILIATION: 'finance.reconcile',
            REVERSE_PAYOUT: 'finance.reconcile',
            SUBMIT_PAYOUT_REVERSAL: 'finance.reconcile',
            FLAG_REVERSAL_RECONCILIATION: 'finance.reconcile',
          };
          const requiredActionPerm = actionPermissionMap[rawAction];
          if (requiredActionPerm && !rbacCtx.permissionSet.has(requiredActionPerm)) {
            return checkPermDenied(requiredActionPerm);
          }
        }

        if (rawAction === 'REJECT' && notes.length < 5) {
          throw Object.assign(
            new Error('A clear rejection reason (minimum 5 characters) is required.'),
            { statusCode: 400 }
          );
        }
        if (rawAction === 'FLAG_RECONCILIATION' && notes.length < 8) {
          throw Object.assign(
            new Error('Uncertain payout reconciliation requires investigation notes (minimum 8 characters).'),
            { statusCode: 400 }
          );
        }
        if (
          (isReversalSubmitAction ||
            isReversalVerifyAction ||
            isReversalFlagReconAction ||
            isReversalKeepCompletedAction) &&
          notes.length < 8
        ) {
          throw Object.assign(
            new Error('Completed payout reversal workflow actions require detailed audit/reconciliation notes (minimum 8 characters).'),
            { statusCode: 400 }
          );
        }

        const governance = await getWalletGovernanceConfig();

        let reversalSubmitPayload: {
          reversalExtRef: string;
          evidenceRef: string;
          evidenceSource: string;
        } | null = null;

        if (isReversalSubmitAction) {
          const reversalExtRef = normalizeDepositReference(
            req.body?.reversalReference || req.body?.reversalExternalReference
          ).raw;
          const evidenceRef = normalizeRwfText(
            req.body?.evidenceReference || req.body?.reversalEvidenceReference,
            120
          );
          if (!evidenceRef || evidenceRef.length < 5) {
            throw Object.assign(
              new Error('Return-of-funds supporting evidence reference (minimum 5 characters) is required.'),
              { statusCode: 400, code: 'EVIDENCE_REFERENCE_REQUIRED' }
            );
          }
          if (SYNTHETIC_REF_PATTERN.test(evidenceRef) || PLACEHOLDER_REF_LITERALS.has(evidenceRef.toUpperCase())) {
            throw Object.assign(
              new Error(`Rejected invalid or placeholder evidence reference '${evidenceRef}'.`),
              { statusCode: 400, code: 'INVALID_EVIDENCE_REFERENCE' }
            );
          }

          const rawEvidenceSource = normalizeRwfText(
            req.body?.evidenceVerificationSource || req.body?.reversalEvidenceSource,
            48
          ).toUpperCase();
          if (rawEvidenceSource === SYSTEM_PROVIDER_REVERSAL_EVIDENCE_SOURCE && !HAS_AUTOMATED_PROVIDER_REVERSAL_INTEGRATION) {
            throw Object.assign(
              new Error(
                "Cannot classify admin-submitted reversal evidence as 'PROVIDER_CONFIRMED_EVIDENCE': AURUM has no automated bank or payment-provider reversal confirmation integration. Submitted evidence must use 'MANUALLY_VERIFIED_EVIDENCE' and undergoes dual-admin manual review."
              ),
              { statusCode: 400, code: 'PROVIDER_CONFIRMATION_UNAVAILABLE' }
            );
          }
          if (rawEvidenceSource !== ADMIN_MANUAL_REVERSAL_EVIDENCE_SOURCE) {
            throw Object.assign(
              new Error(
                "Valid evidenceVerificationSource ('MANUALLY_VERIFIED_EVIDENCE') is required for admin-submitted reversal evidence. AURUM has no automated bank or provider reversal API."
              ),
              { statusCode: 400, code: 'INVALID_EVIDENCE_SOURCE' }
            );
          }

          storedReversalEvidence = validateAndStoreReversalEvidence({
            evidenceBase64: req.body?.reversalEvidenceBase64 || req.body?.evidenceBase64,
            evidenceFileName: req.body?.reversalEvidenceFileName || req.body?.evidenceFileName,
            evidenceMimeType: req.body?.reversalEvidenceMimeType || req.body?.evidenceMimeType,
          });

          reversalSubmitPayload = {
            reversalExtRef,
            evidenceRef,
            evidenceSource: rawEvidenceSource,
          };
        }

        const result = await db.transaction(async (trx) => {
          const wdr = await trx.queryOne<any>(
            'SELECT * FROM wallet_withdrawal_requests WHERE id = ? FOR UPDATE',
            [req.params.id]
          );
          if (!wdr) {
            throw Object.assign(new Error('Withdrawal request not found.'), { statusCode: 404 });
          }

          const wallet = await trx.queryOne<any>('SELECT * FROM wallets WHERE id = ? FOR UPDATE', [wdr.wallet_id]);
          if (!wallet) {
            throw Object.assign(new Error('Associated wallet not found.'), { statusCode: 404 });
          }

          if (wdr.user_id === req.user.id) {
            throw Object.assign(
              new Error(
                'Separation of Duties Violation: You cannot approve, reject, process, or confirm settlement on your own withdrawal request.'
              ),
              { statusCode: 403 }
            );
          }

          const fromStatus = String(wdr.status || '').toUpperCase();
          const wdrCurrency = String(wdr.currency || wallet.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
          const walletCurrency = String(wallet.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
          const nowSql = toSqlDateTime();

          if (rawAction === 'APPROVE') {
            if (!isOperationalCurrency(wdrCurrency) || !isOperationalCurrency(walletCurrency)) {
              throw Object.assign(
                new Error(
                  `Legacy non-USD withdrawal (${wdrCurrency}/${walletCurrency}) cannot be approved for settlement. Use REJECT to return historical reserved funds to the member wallet.`
                ),
                { statusCode: 409, code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED' }
              );
            }
            if (fromStatus !== 'PENDING') {
              throw Object.assign(
                new Error(`Cannot approve withdrawal in '${fromStatus}' status. Only PENDING requests can be approved.`),
                { statusCode: 409 }
              );
            }
            if (String(wallet.status || 'ACTIVE').toUpperCase() === 'FROZEN') {
              throw Object.assign(
                new Error('Cannot approve withdrawal while member wallet is FROZEN.'),
                { statusCode: 409 }
              );
            }

            await trx.execute(
              `UPDATE wallet_withdrawal_requests
               SET status = 'APPROVED',
                   approved_by = ?,
                   approved_at = ?,
                   reviewed_by = ?,
                   reviewed_at = ?,
                   review_notes = ?,
                   updated_at = ?
               WHERE id = ?`,
              [
                req.user.id,
                nowSql,
                req.user.id,
                nowSql,
                notes || 'Approved for external payout initiation',
                nowSql,
                wdr.id,
              ]
            );

            await recordWithdrawalEvent(trx, {
              withdrawalId: wdr.id,
              userId: wdr.user_id,
              action: 'APPROVE',
              fromStatus,
              toStatus: 'APPROVED',
              actorId: req.user.id,
              notes: notes || 'Approved for external payout initiation',
            });
          } else if (rawAction === 'REJECT') {
            if (fromStatus !== 'PENDING') {
              throw Object.assign(
                new Error(`Cannot reject withdrawal in '${fromStatus}' status. Only PENDING requests can be rejected.`),
                { statusCode: 409 }
              );
            }
            if (wdr.reversal_tx_id || wdr.disburse_tx_id) {
              throw Object.assign(
                new Error('Withdrawal reservation has already been settled or released.'),
                { statusCode: 409 }
              );
            }

            const releaseRes = await applyWalletTransactionInTrx(trx, {
              userId: wdr.user_id,
              transactionType: 'PAYOUT_FAILED_RELEASE',
              transactionCategory: 'WITHDRAWAL_REVERSAL',
              direction: 'CREDIT',
              amount: Number(wdr.amount),
              currency: wdrCurrency,
              bucketTarget: 'RESERVED_RELEASE',
              status: 'COMPLETED',
              referenceType: 'WITHDRAWAL_ROLLBACK',
              referenceId: wdr.id,
              fundingSourceType: 'WALLET_SETTLEMENT',
              isWithdrawable: true,
              actorId: req.user.id,
              description: `Withdrawal rejected (${notes}). Funds restored to available balance.`,
              reason: notes,
              reversedTransactionId: wdr.reserve_tx_id || null,
              idempotencyKey: `WDR-FAIL-${wdr.id}`,
              allowOnFrozenWallet: true,
            });

            await trx.execute(
              `UPDATE wallet_withdrawal_requests
               SET status = 'REJECTED',
                   reversal_tx_id = ?,
                   failure_reason = ?,
                   rejected_by = ?,
                   rejected_at = ?,
                   reviewed_by = ?,
                   reviewed_at = ?,
                   review_notes = ?,
                   updated_at = ?
               WHERE id = ?`,
              [releaseRes.transaction.id, notes, req.user.id, nowSql, req.user.id, nowSql, notes, nowSql, wdr.id]
            );

            await recordWithdrawalEvent(trx, {
              withdrawalId: wdr.id,
              userId: wdr.user_id,
              action: 'REJECT',
              fromStatus,
              toStatus: 'REJECTED',
              actorId: req.user.id,
              notes,
            });

            const wdrCur = String(wdr.currency || wallet.currency || MARKET_CONFIG.primaryCurrency).toUpperCase();
            await trx.execute(
              `INSERT INTO notifications (id, user_id, title, message, type)
               VALUES (?, ?, ?, ?, 'WARNING')`,
              [
                generateId('notif'),
                wdr.user_id,
                `Withdrawal Declined & Restored (${formatCurrency(Number(wdr.amount), wdrCur)})`,
                `Withdrawal ${wdr.request_reference} was declined (${notes}). Your reserved funds have been fully restored to your available balance.`,
              ]
            );
          } else if (rawAction === 'START_PROCESSING') {
            if (!isOperationalCurrency(wdrCurrency) || !isOperationalCurrency(walletCurrency)) {
              throw Object.assign(
                new Error(
                  `Legacy non-USD withdrawal (${wdrCurrency}/${walletCurrency}) cannot enter USD external payout processing.`
                ),
                { statusCode: 409, code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED' }
              );
            }
            if (fromStatus !== 'APPROVED') {
              throw Object.assign(
                new Error(
                  `Cannot move withdrawal to PROCESSING from '${fromStatus}'. Only APPROVED requests may enter processing.`
                ),
                { statusCode: 409 }
              );
            }
            if (String(wallet.status || 'ACTIVE').toUpperCase() === 'FROZEN') {
              throw Object.assign(
                new Error('Cannot initiate external payout while member wallet is FROZEN.'),
                { statusCode: 409 }
              );
            }
            if (notes.length < 5) {
              throw Object.assign(
                new Error('Processing notes (minimum 5 characters) summarizing the external transfer are required.'),
                { statusCode: 400 }
              );
            }

            const proof = validateAuthenticPayoutProof({
              payoutChannel: req.body?.payoutChannel,
              externalReference: req.body?.externalReference,
              evidenceReference: req.body?.evidenceReference,
              requireChannel: true,
            });

            const duplicateRef = await trx.queryOne<any>(
              'SELECT id, request_reference FROM wallet_withdrawal_requests WHERE external_reference = ? AND id <> ? LIMIT 1',
              [proof.externalReference, wdr.id]
            );
            if (duplicateRef) {
              throw Object.assign(
                new Error(
                  `Duplicate external transaction reference '${proof.externalReference}' already recorded on withdrawal ${duplicateRef.request_reference}.`
                ),
                { statusCode: 409 }
              );
            }

            await trx.execute(
              `UPDATE wallet_withdrawal_requests
               SET status = 'PROCESSING',
                   payout_method = ?,
                   payout_channel = ?,
                   external_reference = ?,
                   evidence_reference = ?,
                   evidence_notes = ?,
                   processed_by = ?,
                   processed_at = ?,
                   updated_at = ?
               WHERE id = ?`,
              [
                proof.payoutChannel,
                proof.payoutChannel,
                proof.externalReference,
                proof.evidenceReference,
                notes,
                req.user.id,
                nowSql,
                nowSql,
                wdr.id,
              ]
            );

            await recordWithdrawalEvent(trx, {
              withdrawalId: wdr.id,
              userId: wdr.user_id,
              action: 'START_PROCESSING',
              fromStatus,
              toStatus: 'PROCESSING',
              actorId: req.user.id,
              payoutChannel: proof.payoutChannel,
              externalReference: proof.externalReference,
              evidenceReference: proof.evidenceReference,
              notes,
            });
          } else if (rawAction === 'FLAG_RECONCILIATION') {
            if (fromStatus !== 'PROCESSING') {
              throw Object.assign(
                new Error(
                  `Cannot flag reconciliation from '${fromStatus}'. Only PROCESSING withdrawals with uncertain external outcome may enter RECONCILIATION_REQUIRED.`
                ),
                { statusCode: 409 }
              );
            }

            await trx.execute(
              `UPDATE wallet_withdrawal_requests
               SET status = 'RECONCILIATION_REQUIRED',
                   reconciled_by = ?,
                   reconciled_at = ?,
                   reconciliation_notes = ?,
                   updated_at = ?
               WHERE id = ?`,
              [req.user.id, nowSql, notes, nowSql, wdr.id]
            );

            await recordWithdrawalEvent(trx, {
              withdrawalId: wdr.id,
              userId: wdr.user_id,
              action: 'FLAG_RECONCILIATION',
              fromStatus,
              toStatus: 'RECONCILIATION_REQUIRED',
              actorId: req.user.id,
              payoutChannel: wdr.payout_channel || null,
              externalReference: wdr.external_reference || null,
              evidenceReference: wdr.evidence_reference || null,
              notes,
            });
          } else if (rawAction === 'CONFIRM_SETTLEMENT') {
            if (!isOperationalCurrency(wdrCurrency) || !isOperationalCurrency(walletCurrency)) {
              throw Object.assign(
                new Error(
                  `Legacy non-USD withdrawal (${wdrCurrency}/${walletCurrency}) cannot be settled in USD operations.`
                ),
                { statusCode: 409, code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED' }
              );
            }
            if (fromStatus !== 'PROCESSING' && fromStatus !== 'RECONCILIATION_REQUIRED') {
              throw Object.assign(
                new Error(
                  `Cannot confirm settlement in '${fromStatus}' status. Withdrawals must first be APPROVED and moved to PROCESSING (or RECONCILIATION_REQUIRED) with authentic external proof.`
                ),
                { statusCode: 409 }
              );
            }
            if (String(wallet.status || 'ACTIVE').toUpperCase() === 'FROZEN') {
              throw Object.assign(
                new Error('Cannot complete settlement while member wallet is FROZEN.'),
                { statusCode: 409 }
              );
            }
            if (wdr.disburse_tx_id || wdr.reversal_tx_id) {
              throw Object.assign(
                new Error('Withdrawal has already been disbursed or released and cannot be settled again.'),
                { statusCode: 409 }
              );
            }

            if (governance.withdrawalRequiresDualControl && wdr.processed_by === req.user.id) {
              throw Object.assign(
                new Error(
                  'Dual-Control Policy Violation: Settlement confirmation must be completed by an independent authorized administrator who did not record the external payout processing proof.'
                ),
                { statusCode: 403 }
              );
            }

            const minNoteLen = fromStatus === 'RECONCILIATION_REQUIRED' ? 8 : 5;
            if (notes.length < minNoteLen) {
              throw Object.assign(
                new Error(`Verification notes (minimum ${minNoteLen} characters) are required to confirm settlement.`),
                { statusCode: 400 }
              );
            }

            const candidateExtRef =
              normalizeRwfText(req.body?.externalReference, 120) || wdr.external_reference || '';
            const candidateEvidRef =
              normalizeRwfText(req.body?.evidenceReference, 120) || wdr.evidence_reference || '';
            const candidateChannel =
              normalizeRwfText(req.body?.payoutChannel, 64) || wdr.payout_channel || wdr.payout_method || '';

            const proof = validateAuthenticPayoutProof({
              payoutChannel: candidateChannel,
              externalReference: candidateExtRef,
              evidenceReference: candidateEvidRef,
              requireChannel: true,
            });

            if (
              fromStatus === 'PROCESSING' &&
              wdr.external_reference &&
              proof.externalReference !== wdr.external_reference
            ) {
              throw Object.assign(
                new Error(
                  `Confirmed external reference '${proof.externalReference}' does not match processing reference '${wdr.external_reference}'. Flag reconciliation if provider reference changed.`
                ),
                { statusCode: 400 }
              );
            }

            if (proof.externalReference !== wdr.external_reference) {
              const duplicateRef = await trx.queryOne<any>(
                'SELECT id, request_reference FROM wallet_withdrawal_requests WHERE external_reference = ? AND id <> ? LIMIT 1',
                [proof.externalReference, wdr.id]
              );
              if (duplicateRef) {
                throw Object.assign(
                  new Error(
                    `Duplicate external transaction reference '${proof.externalReference}' already belongs to withdrawal ${duplicateRef.request_reference}.`
                  ),
                  { statusCode: 409 }
                );
              }
            }

            const disburseRes = await applyWalletTransactionInTrx(trx, {
              userId: wdr.user_id,
              transactionType: 'PAYOUT_DISBURSED',
              transactionCategory: 'WITHDRAWAL_SETTLEMENT',
              direction: 'NEUTRAL',
              amount: Number(wdr.amount),
              currency: MARKET_CONFIG.primaryCurrency,
              bucketTarget: 'RESERVED_SETTLEMENT',
              status: 'COMPLETED',
              referenceType: 'WITHDRAWAL_SETTLEMENT',
              referenceId: wdr.id,
              fundingSourceType: proof.payoutChannel,
              isWithdrawable: true,
              actorId: req.user.id,
              description: `Verified external withdrawal settled to ${wdr.destination_phone} via ${proof.payoutChannel} (Ref: ${proof.externalReference})`,
              reason: notes,
              externalReference: proof.externalReference,
              metadata: {
                payoutChannel: proof.payoutChannel,
                evidenceReference: proof.evidenceReference,
                processedBy: wdr.processed_by,
                verifiedBy: req.user.id,
                reconciledFromUncertain: fromStatus === 'RECONCILIATION_REQUIRED',
              },
              idempotencyKey: `WDR-DISB-${wdr.id}`,
            });

            await trx.execute(
              `UPDATE wallet_withdrawal_requests
               SET status = 'COMPLETED',
                   payout_channel = ?,
                   external_reference = ?,
                   evidence_reference = ?,
                   disburse_tx_id = ?,
                   verified_by = ?,
                   verified_at = ?,
                   verification_notes = ?,
                   reconciled_by = CASE WHEN ? = 'RECONCILIATION_REQUIRED' THEN ? ELSE reconciled_by END,
                   reconciled_at = CASE WHEN ? = 'RECONCILIATION_REQUIRED' THEN ? ELSE reconciled_at END,
                   reconciliation_notes = CASE WHEN ? = 'RECONCILIATION_REQUIRED' THEN ? ELSE reconciliation_notes END,
                   updated_at = ?
               WHERE id = ?`,
              [
                proof.payoutChannel,
                proof.externalReference,
                proof.evidenceReference,
                disburseRes.transaction.id,
                req.user.id,
                nowSql,
                notes,
                fromStatus,
                req.user.id,
                fromStatus,
                nowSql,
                fromStatus,
                notes,
                nowSql,
                wdr.id,
              ]
            );

            await recordWithdrawalEvent(trx, {
              withdrawalId: wdr.id,
              userId: wdr.user_id,
              action: 'CONFIRM_SETTLEMENT',
              fromStatus,
              toStatus: 'COMPLETED',
              actorId: req.user.id,
              payoutChannel: proof.payoutChannel,
              externalReference: proof.externalReference,
              evidenceReference: proof.evidenceReference,
              notes,
            });

            const wdrCur = String(wdr.currency || wallet.currency || MARKET_CONFIG.primaryCurrency).toUpperCase();
            await trx.execute(
              `INSERT INTO notifications (id, user_id, title, message, type)
               VALUES (?, ?, ?, ?, 'PAYMENT')`,
              [
                generateId('notif'),
                wdr.user_id,
                `Withdrawal Completed (${formatCurrency(Number(wdr.amount), wdrCur)})`,
                `Your withdrawal ${wdr.request_reference} of ${formatCurrency(Number(wdr.amount), wdrCur)} to ${wdr.destination_phone} has been verified and settled. External Ref: ${proof.externalReference}`,
              ]
            );
          } else if (rawAction === 'MARK_FAILED') {
            // MARK_FAILED -> allowed ONLY on APPROVED, PROCESSING, or RECONCILIATION_REQUIRED
            if (!['APPROVED', 'PROCESSING', 'RECONCILIATION_REQUIRED'].includes(fromStatus)) {
              throw Object.assign(
                new Error(
                  `Cannot mark withdrawal FAILED from '${fromStatus}' status.${fromStatus === 'PENDING' ? " Use 'REJECT' on PENDING requests." : ''}`
                ),
                { statusCode: 409 }
              );
            }
            if (wdr.disburse_tx_id || wdr.reversal_tx_id) {
              throw Object.assign(
                new Error('Withdrawal reservation has already been settled or released. Duplicate release blocked.'),
                { statusCode: 409 }
              );
            }

            const minNoteLen = fromStatus === 'PROCESSING' || fromStatus === 'RECONCILIATION_REQUIRED' ? 8 : 5;
            if (notes.length < minNoteLen) {
              throw Object.assign(
                new Error(
                  `Marking a ${fromStatus} withdrawal as FAILED requires investigation/failure notes (minimum ${minNoteLen} characters).`
                ),
                { statusCode: 400 }
              );
            }

            const releaseRes = await applyWalletTransactionInTrx(trx, {
              userId: wdr.user_id,
              transactionType: 'PAYOUT_FAILED_RELEASE',
              transactionCategory: 'WITHDRAWAL_REVERSAL',
              direction: 'CREDIT',
              amount: Number(wdr.amount),
              currency: wdrCurrency,
              bucketTarget: 'RESERVED_RELEASE',
              status: 'COMPLETED',
              referenceType: 'WITHDRAWAL_ROLLBACK',
              referenceId: wdr.id,
              fundingSourceType: 'WALLET_SETTLEMENT',
              isWithdrawable: true,
              actorId: req.user.id,
              description: `Withdrawal failed (${notes}). Reserved funds restored once to available balance.`,
              reason: notes,
              reversedTransactionId: wdr.reserve_tx_id || null,
              idempotencyKey: `WDR-FAIL-${wdr.id}`,
              allowOnFrozenWallet: true,
            });

            await trx.execute(
              `UPDATE wallet_withdrawal_requests
               SET status = 'FAILED',
                   reversal_tx_id = ?,
                   failure_reason = ?,
                   failed_by = ?,
                   failed_at = ?,
                   reconciled_by = CASE WHEN ? = 'RECONCILIATION_REQUIRED' THEN ? ELSE reconciled_by END,
                   reconciled_at = CASE WHEN ? = 'RECONCILIATION_REQUIRED' THEN ? ELSE reconciled_at END,
                   reconciliation_notes = CASE WHEN ? = 'RECONCILIATION_REQUIRED' THEN ? ELSE reconciliation_notes END,
                   review_notes = ?,
                   updated_at = ?
               WHERE id = ?`,
              [
                releaseRes.transaction.id,
                notes,
                req.user.id,
                nowSql,
                fromStatus,
                req.user.id,
                fromStatus,
                nowSql,
                fromStatus,
                notes,
                notes,
                nowSql,
                wdr.id,
              ]
            );

            await recordWithdrawalEvent(trx, {
              withdrawalId: wdr.id,
              userId: wdr.user_id,
              action: 'MARK_FAILED',
              fromStatus,
              toStatus: 'FAILED',
              actorId: req.user.id,
              payoutChannel: wdr.payout_channel || null,
              externalReference: wdr.external_reference || null,
              evidenceReference: wdr.evidence_reference || null,
              notes,
            });

            const wdrCur = String(wdr.currency || wallet.currency || MARKET_CONFIG.primaryCurrency).toUpperCase();
            await trx.execute(
              `INSERT INTO notifications (id, user_id, title, message, type)
               VALUES (?, ?, ?, ?, 'WARNING')`,
              [
                generateId('notif'),
                wdr.user_id,
                `Withdrawal Failed — Funds Restored (${formatCurrency(Number(wdr.amount), wdrCur)})`,
                `Withdrawal ${wdr.request_reference} could not be settled (${notes}). Your reserved funds have been fully restored to your available balance.`,
              ]
            );
          } else if (isReversalSubmitAction) {
            if (!['COMPLETED', 'REVERSAL_RECONCILIATION_REQUIRED'].includes(fromStatus)) {
              throw Object.assign(
                new Error(
                  fromStatus === 'REVERSED'
                    ? 'Completed payout has already been reversed. Duplicate reversal blocked.'
                    : fromStatus === 'REVERSAL_PENDING'
                      ? 'A payout reversal submission is already pending independent secondary verification.'
                      : `Cannot submit payout reversal from '${fromStatus}' status. Only COMPLETED or REVERSAL_RECONCILIATION_REQUIRED payouts may enter reversal verification.`
                ),
                { statusCode: 409, code: fromStatus === 'REVERSED' ? 'ALREADY_REVERSED' : 'INVALID_WITHDRAWAL_STATUS' }
              );
            }
            if (!wdr.disburse_tx_id) {
              throw Object.assign(
                new Error('Cannot reverse payout without a recorded original disbursement transaction.'),
                { statusCode: 409 }
              );
            }
            if (wdr.reversed_payout_tx_id || wdr.reversal_tx_id) {
              throw Object.assign(
                new Error('Completed payout has already been reversed. Duplicate reversal blocked.'),
                { statusCode: 409 }
              );
            }
            const origDisbTx = await trx.queryOne<any>(
              'SELECT id, user_id, transaction_type, status, amount, currency FROM wallet_transactions WHERE id = ? LIMIT 1',
              [wdr.disburse_tx_id]
            );
            if (
              !origDisbTx ||
              String(origDisbTx.user_id) !== String(wdr.user_id) ||
              String(origDisbTx.transaction_type || '').toUpperCase() !== 'PAYOUT_DISBURSED' ||
              String(origDisbTx.status || '').toUpperCase() !== 'COMPLETED' ||
              Math.abs(Number(origDisbTx.amount || 0)) !== Number(wdr.amount)
            ) {
              throw Object.assign(
                new Error('Original completed disbursement transaction could not be verified for this payout.'),
                { statusCode: 409, code: 'MISSING_ORIGINAL_DISBURSEMENT' }
              );
            }
            const existingRevLedgerTx = await trx.queryOne<any>(
              'SELECT id FROM wallet_transactions WHERE reversed_transaction_id = ? LIMIT 1',
              [wdr.disburse_tx_id]
            );
            if (existingRevLedgerTx) {
              throw Object.assign(
                new Error('A reversal ledger transaction already exists for this disbursement.'),
                { statusCode: 409, code: 'ALREADY_REVERSED' }
              );
            }
            if (!isOperationalCurrency(wdrCurrency) || !isOperationalCurrency(walletCurrency)) {
              throw Object.assign(
                new Error(`Legacy non-USD payout (${wdrCurrency}/${walletCurrency}) cannot be reversed operationally.`),
                { statusCode: 409, code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED' }
              );
            }
            if (governance.withdrawalRequiresDualControl && wdr.verified_by === req.user.id) {
              throw Object.assign(
                new Error(
                  'Dual-Control Policy Violation: Payout reversal cannot be submitted by the administrator who verified settlement.'
                ),
                { statusCode: 403 }
              );
            }
            if (!reversalSubmitPayload || !storedReversalEvidence) {
              throw Object.assign(new Error('Return-of-funds reference and uploaded evidence are required.'), {
                statusCode: 400,
              });
            }
            if (
              wdr.external_reference &&
              reversalSubmitPayload.reversalExtRef.toUpperCase() === String(wdr.external_reference).trim().toUpperCase()
            ) {
              throw Object.assign(
                new Error('Return-of-funds reference must be distinct from the original outbound payout external reference.'),
                { statusCode: 400, code: 'INVALID_REVERSAL_REFERENCE' }
              );
            }

            const dupRevRef = await trx.queryOne<any>(
              `SELECT id, request_reference
               FROM wallet_withdrawal_requests
               WHERE UPPER(TRIM(COALESCE(reversal_external_reference, ''))) = UPPER(?)
                 AND id <> ?
               LIMIT 1`,
              [reversalSubmitPayload.reversalExtRef, wdr.id]
            );
            if (dupRevRef) {
              throw Object.assign(
                new Error(
                  `Duplicate return-of-funds reference '${reversalSubmitPayload.reversalExtRef}' is already attached to withdrawal ${dupRevRef.request_reference}.`
                ),
                { statusCode: 409, code: 'DUPLICATE_REVERSAL_REFERENCE' }
              );
            }

            const prevEvidencePath = wdr.reversal_evidence_file_path;
            const updSub = await trx.execute(
              `UPDATE wallet_withdrawal_requests
               SET status = 'REVERSAL_PENDING',
                   reversal_status = 'PENDING_VERIFICATION',
                   reversal_external_reference = ?,
                   reversal_reason = ?,
                   reversal_submitted_by = ?,
                   reversal_submitted_at = ?,
                   reversal_evidence_reference = ?,
                   reversal_evidence_source = ?,
                   reversal_evidence_file_path = ?,
                   reversal_evidence_original_name = ?,
                   reversal_evidence_mime_type = ?,
                   reversal_evidence_size_bytes = ?,
                   reversal_evidence_sha256 = ?,
                   updated_at = ?
               WHERE id = ? AND status IN ('COMPLETED', 'REVERSAL_RECONCILIATION_REQUIRED') AND reversed_payout_tx_id IS NULL`,
              [
                reversalSubmitPayload.reversalExtRef,
                notes,
                req.user.id,
                nowSql,
                reversalSubmitPayload.evidenceRef,
                reversalSubmitPayload.evidenceSource,
                storedReversalEvidence.relativeFileName,
                storedReversalEvidence.originalName,
                storedReversalEvidence.mimeType,
                storedReversalEvidence.sizeBytes,
                storedReversalEvidence.sha256,
                nowSql,
                wdr.id,
              ]
            );
            if (updSub.changes !== 1) {
              throw Object.assign(new Error('Concurrent payout reversal submission conflict detected.'), {
                statusCode: 409,
              });
            }

            await recordWithdrawalEvent(trx, {
              withdrawalId: wdr.id,
              userId: wdr.user_id,
              action: 'SUBMIT_PAYOUT_REVERSAL',
              fromStatus,
              toStatus: 'REVERSAL_PENDING',
              actorId: req.user.id,
              payoutChannel: wdr.payout_channel || null,
              externalReference: reversalSubmitPayload.reversalExtRef,
              evidenceReference: reversalSubmitPayload.evidenceRef,
              notes,
              metadata: {
                requestedAction: rawAction,
                evidenceVerificationSource: reversalSubmitPayload.evidenceSource,
                verificationMode: 'ADMIN_MANUAL_REVIEW',
                providerApiConfirmed: false,
                automatedProviderIntegrationAvailable: HAS_AUTOMATED_PROVIDER_REVERSAL_INTEGRATION,
                evidenceSha256: storedReversalEvidence.sha256,
                originalDisburseTxId: wdr.disburse_tx_id,
                originalExternalReference: wdr.external_reference || null,
                requiresSecondAdminVerification: true,
              },
            });

            if (prevEvidencePath && prevEvidencePath !== storedReversalEvidence.relativeFileName) {
              deleteReversalEvidenceSafe(prevEvidencePath);
            }
          } else if (isReversalVerifyAction) {
            if (fromStatus !== 'REVERSAL_PENDING') {
              throw Object.assign(
                new Error(
                  fromStatus === 'REVERSED'
                    ? 'Completed payout has already been reversed. Duplicate reversal blocked.'
                    : `Cannot verify payout reversal from '${fromStatus}' status. Reversal proof must first be submitted (REVERSAL_PENDING).`
                ),
                { statusCode: 409, code: fromStatus === 'REVERSED' ? 'ALREADY_REVERSED' : 'INVALID_WITHDRAWAL_STATUS' }
              );
            }
            if (!wdr.reversal_submitted_by) {
              throw Object.assign(
                new Error('Cannot verify payout reversal without a recorded submitter.'),
                { statusCode: 409 }
              );
            }
            if (wdr.reversal_submitted_by === req.user.id) {
              throw Object.assign(
                new Error(
                  'Dual-Control Policy Violation: The same administrator cannot both submit and independently verify a completed payout reversal.'
                ),
                { statusCode: 403, code: 'DUAL_CONTROL_VIOLATION' }
              );
            }
            if (!wdr.disburse_tx_id) {
              throw Object.assign(
                new Error('Cannot verify payout reversal without a recorded original disbursement transaction.'),
                { statusCode: 409 }
              );
            }
            if (wdr.reversed_payout_tx_id || wdr.reversal_tx_id) {
              throw Object.assign(
                new Error('Completed payout has already been reversed. Duplicate reversal blocked.'),
                { statusCode: 409 }
              );
            }
            const origDisbTx = await trx.queryOne<any>(
              'SELECT id, user_id, transaction_type, status, amount, currency FROM wallet_transactions WHERE id = ? LIMIT 1',
              [wdr.disburse_tx_id]
            );
            if (
              !origDisbTx ||
              String(origDisbTx.user_id) !== String(wdr.user_id) ||
              String(origDisbTx.transaction_type || '').toUpperCase() !== 'PAYOUT_DISBURSED' ||
              String(origDisbTx.status || '').toUpperCase() !== 'COMPLETED' ||
              Math.abs(Number(origDisbTx.amount || 0)) !== Number(wdr.amount)
            ) {
              throw Object.assign(
                new Error('Original completed disbursement transaction could not be verified.'),
                { statusCode: 409, code: 'MISSING_ORIGINAL_DISBURSEMENT' }
              );
            }
            const existingRevLedgerTx = await trx.queryOne<any>(
              'SELECT id FROM wallet_transactions WHERE reversed_transaction_id = ? LIMIT 1',
              [wdr.disburse_tx_id]
            );
            if (existingRevLedgerTx) {
              throw Object.assign(
                new Error('A reversal ledger transaction already exists for this disbursement.'),
                { statusCode: 409, code: 'ALREADY_REVERSED' }
              );
            }
            if (!isOperationalCurrency(wdrCurrency) || !isOperationalCurrency(walletCurrency)) {
              throw Object.assign(
                new Error(`Legacy non-USD payout (${wdrCurrency}/${walletCurrency}) cannot be reversed operationally.`),
                { statusCode: 409, code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED' }
              );
            }
            const storedEvidenceSource = String(wdr.reversal_evidence_source || '').trim().toUpperCase();
            if (
              storedEvidenceSource === SYSTEM_PROVIDER_REVERSAL_EVIDENCE_SOURCE &&
              !HAS_AUTOMATED_PROVIDER_REVERSAL_INTEGRATION
            ) {
              throw Object.assign(
                new Error(
                  "Cannot finalize reversal under 'PROVIDER_CONFIRMED_EVIDENCE': no automated bank or payment-provider reversal confirmation integration exists in AURUM. Re-submit under 'MANUALLY_VERIFIED_EVIDENCE' or escalate to reconciliation."
                ),
                { statusCode: 409, code: 'UNVERIFIED_PROVIDER_CONFIRMATION' }
              );
            }
            if (
              !wdr.reversal_external_reference ||
              !wdr.reversal_evidence_reference ||
              !ALLOWED_REVERSAL_EVIDENCE_SOURCES.has(storedEvidenceSource)
            ) {
              throw Object.assign(
                new Error('Reversal lacks required return reference, evidence reference, or evidence source classification.'),
                { statusCode: 409, code: 'EVIDENCE_REQUIRED' }
              );
            }

            verifyStoredEvidenceIntegrity({
              rootDir: REVERSAL_EVIDENCE_ROOT,
              relativeFilePath: wdr.reversal_evidence_file_path,
              expectedSha256: wdr.reversal_evidence_sha256,
            });

            const walletStatusBeforeReversal = String(wallet.status || 'ACTIVE').toUpperCase();
            const frozenWalletCreditPolicy =
              walletStatusBeforeReversal === 'FROZEN'
                ? 'CREDIT_ALLOWED_WALLET_REMAINS_FROZEN'
                : 'ACTIVE_WALLET_CREDITED';

            const revRes = await applyWalletTransactionInTrx(trx, {
              userId: wdr.user_id,
              transactionType: 'PAYOUT_REVERSAL_CREDIT',
              transactionCategory: 'WITHDRAWAL_REVERSAL',
              direction: 'CREDIT',
              amount: Number(wdr.amount),
              currency: wdrCurrency,
              bucketTarget: 'PAID_REVERSAL',
              status: 'COMPLETED',
              referenceType: 'PAYOUT_REVERSAL',
              referenceId: wdr.id,
              fundingSourceType: wdr.payout_channel || 'MANUAL_TREASURY_USD',
              isWithdrawable: true,
              actorId: req.user.id,
              description: `Dual-admin manually verified payout reversal for ${wdr.request_reference} (${wdr.reversal_reason || notes}). Credited back to available balance.`,
              reason: notes,
              externalReference: wdr.reversal_external_reference,
              reversedTransactionId: wdr.disburse_tx_id,
              metadata: {
                originalDisburseTxId: wdr.disburse_tx_id,
                originalExternalReference: wdr.external_reference || null,
                reversalExternalReference: wdr.reversal_external_reference,
                reversalEvidenceReference: wdr.reversal_evidence_reference,
                evidenceVerificationSource: storedEvidenceSource,
                verificationMode: 'ADMIN_MANUAL_DUAL_CONTROL_REVIEW',
                providerApiConfirmed: false,
                independentlyConfirmedByProvider: false,
                reversalEvidenceSha256: wdr.reversal_evidence_sha256,
                reversalSubmittedBy: wdr.reversal_submitted_by,
                reversalVerifiedBy: req.user.id,
                walletStatusAtReversal: walletStatusBeforeReversal,
                frozenWalletCreditPolicy,
              },
              idempotencyKey: `WDR-PAYOUT-REV-${wdr.id}`,
              allowOnFrozenWallet: true,
            });

            const updRev = await trx.execute(
              `UPDATE wallet_withdrawal_requests
               SET status = 'REVERSED',
                   reversal_status = 'VERIFIED',
                   reversed_payout_tx_id = ?,
                   reversed_by = ?,
                   reversed_at = ?,
                   reversal_verified_by = ?,
                   reversal_verified_at = ?,
                   reversal_verification_notes = ?,
                   failure_reason = ?,
                   updated_at = ?
               WHERE id = ? AND status = 'REVERSAL_PENDING' AND reversed_payout_tx_id IS NULL`,
              [
                revRes.transaction.id,
                req.user.id,
                nowSql,
                req.user.id,
                nowSql,
                notes,
                `Payout reversed (dual-verified): ${wdr.reversal_reason || notes}`,
                nowSql,
                wdr.id,
              ]
            );
            if (updRev.changes !== 1) {
              throw Object.assign(
                new Error('Concurrent payout reversal verification conflict detected. Duplicate credit prevented.'),
                { statusCode: 409 }
              );
            }

            await recordWithdrawalEvent(trx, {
              withdrawalId: wdr.id,
              userId: wdr.user_id,
              action: 'VERIFY_PAYOUT_REVERSAL',
              fromStatus,
              toStatus: 'REVERSED',
              actorId: req.user.id,
              payoutChannel: wdr.payout_channel || null,
              externalReference: wdr.reversal_external_reference,
              evidenceReference: wdr.reversal_evidence_reference,
              notes,
              metadata: {
                reversedPayoutTxId: revRes.transaction.id,
                originalDisburseTxId: wdr.disburse_tx_id,
                reversalSubmittedBy: wdr.reversal_submitted_by,
                reversalVerifiedBy: req.user.id,
                evidenceVerificationSource: storedEvidenceSource,
                verificationMode: 'ADMIN_MANUAL_DUAL_CONTROL_REVIEW',
                providerApiConfirmed: false,
                independentlyConfirmedByProvider: false,
                reversalEvidenceSha256: wdr.reversal_evidence_sha256,
                frozenWalletCreditPolicy,
              },
            });

            await trx.execute(
              `INSERT INTO notifications (id, user_id, title, message, type)
               VALUES (?, ?, ?, ?, 'WARNING')`,
              [
                generateId('notif'),
                wdr.user_id,
                `Payout Reversed — Funds Returned (${formatCurrency(Number(wdr.amount), wdrCurrency)})`,
                `Completed withdrawal ${wdr.request_reference} was independently verified as returned (${wdr.reversal_reason || notes}). ${formatCurrency(Number(wdr.amount), wdrCurrency)} has been credited back to your available wallet balance (Return Ref: ${wdr.reversal_external_reference}).`,
              ]
            );
          } else if (isReversalFlagReconAction) {
            if (!['COMPLETED', 'REVERSAL_PENDING'].includes(fromStatus)) {
              throw Object.assign(
                new Error(
                  `Cannot escalate payout reversal to reconciliation from '${fromStatus}'. Only COMPLETED or REVERSAL_PENDING withdrawals apply.`
                ),
                { statusCode: 409 }
              );
            }
            if (rawAction === 'REJECT_PAYOUT_REVERSAL' && fromStatus !== 'REVERSAL_PENDING') {
              throw Object.assign(
                new Error("Action 'REJECT_PAYOUT_REVERSAL' applies only to withdrawals in REVERSAL_PENDING status."),
                { statusCode: 409 }
              );
            }
            if (fromStatus === 'REVERSAL_PENDING' && wdr.reversal_submitted_by === req.user.id && rawAction === 'REJECT_PAYOUT_REVERSAL') {
              throw Object.assign(
                new Error(
                  'Dual-Control Policy Violation: Rejection/escalation of a pending payout reversal must be recorded by an independent administrator.'
                ),
                { statusCode: 403, code: 'DUAL_CONTROL_VIOLATION' }
              );
            }

            await trx.execute(
              `UPDATE wallet_withdrawal_requests
               SET status = 'REVERSAL_RECONCILIATION_REQUIRED',
                   reversal_status = 'RECONCILIATION_REQUIRED',
                   reversal_reconciled_by = ?,
                   reversal_reconciled_at = ?,
                   reversal_reconciliation_notes = ?,
                   updated_at = ?
               WHERE id = ? AND status IN ('COMPLETED', 'REVERSAL_PENDING') AND reversed_payout_tx_id IS NULL`,
              [req.user.id, nowSql, notes, nowSql, wdr.id]
            );

            await recordWithdrawalEvent(trx, {
              withdrawalId: wdr.id,
              userId: wdr.user_id,
              action: rawAction,
              fromStatus,
              toStatus: 'REVERSAL_RECONCILIATION_REQUIRED',
              actorId: req.user.id,
              payoutChannel: wdr.payout_channel || null,
              externalReference: wdr.reversal_external_reference || wdr.external_reference || null,
              evidenceReference: wdr.reversal_evidence_reference || wdr.evidence_reference || null,
              notes,
              metadata: {
                walletCredited: false,
                reason: 'Insufficient or unverified return-of-funds proof; escalated for Finance reconciliation',
              },
            });
          } else if (isReversalKeepCompletedAction) {
            if (fromStatus !== 'REVERSAL_RECONCILIATION_REQUIRED') {
              throw Object.assign(
                new Error(
                  `Cannot resolve reversal reconciliation to COMPLETED from '${fromStatus}' status.`
                ),
                { statusCode: 409 }
              );
            }
            if (wdr.reversal_submitted_by && wdr.reversal_submitted_by === req.user.id) {
              throw Object.assign(
                new Error(
                  'Dual-Control Policy Violation: Closing a reversal reconciliation case must be reviewed by an administrator other than the original reversal submitter.'
                ),
                { statusCode: 403, code: 'DUAL_CONTROL_VIOLATION' }
              );
            }

            await trx.execute(
              `UPDATE wallet_withdrawal_requests
               SET status = 'COMPLETED',
                   reversal_status = 'KEPT_COMPLETED',
                   reversal_reconciled_by = ?,
                   reversal_reconciled_at = ?,
                   reversal_reconciliation_notes = ?,
                   updated_at = ?
               WHERE id = ? AND status = 'REVERSAL_RECONCILIATION_REQUIRED' AND reversed_payout_tx_id IS NULL`,
              [req.user.id, nowSql, notes, nowSql, wdr.id]
            );

            await recordWithdrawalEvent(trx, {
              withdrawalId: wdr.id,
              userId: wdr.user_id,
              action: 'RESOLVE_REVERSAL_KEEP_COMPLETED',
              fromStatus,
              toStatus: 'COMPLETED',
              actorId: req.user.id,
              payoutChannel: wdr.payout_channel || null,
              externalReference: wdr.external_reference || null,
              evidenceReference: wdr.evidence_reference || null,
              notes,
              metadata: { walletCredited: false },
            });
          }

          const updatedWdr = await trx.queryOne<any>('SELECT * FROM wallet_withdrawal_requests WHERE id = ?', [wdr.id]);
          const updatedWallet = await trx.queryOne<any>('SELECT * FROM wallets WHERE id = ?', [wallet.id]);
          return { fromStatus, withdrawal: updatedWdr, wallet: updatedWallet };
        });

        const requiresDualApprovalResp =
          result.withdrawal.status === 'REVERSAL_PENDING';

        await logAudit(req.user.id, `ADMIN_WITHDRAWAL_${rawAction}`, 'WITHDRAWAL_REQUEST', req.params.id, {
          fromStatus: result.fromStatus,
          toStatus: result.withdrawal.status,
          reversalStatus: result.withdrawal.reversal_status || 'NONE',
          payoutChannel: result.withdrawal.payout_channel || null,
          externalReference: result.withdrawal.reversal_external_reference || result.withdrawal.external_reference || null,
          evidenceReference: result.withdrawal.reversal_evidence_reference || result.withdrawal.evidence_reference || null,
          evidenceVerificationSource: result.withdrawal.reversal_evidence_source || null,
          verificationMode:
            result.withdrawal.reversal_evidence_source === SYSTEM_PROVIDER_REVERSAL_EVIDENCE_SOURCE &&
            HAS_AUTOMATED_PROVIDER_REVERSAL_INTEGRATION
              ? 'PROVIDER_API_CONFIRMED'
              : result.withdrawal.reversal_evidence_source === ADMIN_MANUAL_REVERSAL_EVIDENCE_SOURCE
                ? 'ADMIN_MANUAL_REVIEW'
                : null,
          providerApiConfirmed: Boolean(
            result.withdrawal.reversal_evidence_source === SYSTEM_PROVIDER_REVERSAL_EVIDENCE_SOURCE &&
              HAS_AUTOMATED_PROVIDER_REVERSAL_INTEGRATION
          ),
          reversalEvidenceSha256: result.withdrawal.reversal_evidence_sha256 || null,
          walletFrozenAtReversal: String(result.wallet?.status || '').toUpperCase() === 'FROZEN',
          notes,
        });

        res.status(requiresDualApprovalResp ? 202 : 200).json({
          success: true,
          requiresDualApproval: requiresDualApprovalResp,
          withdrawal: sanitizeWithdrawalRow(result.withdrawal, 'admin'),
          wallet: result.wallet,
          message:
            result.withdrawal.status === 'REVERSAL_PENDING'
              ? `Payout reversal proof submitted for ${result.withdrawal.request_reference}. Awaiting independent second-admin verification before any wallet credit.`
              : `Withdrawal request transitioned ${result.fromStatus} -> ${result.withdrawal.status}.`,
        });
      } catch (err: any) {
        if (storedReversalEvidence) {
          deleteReversalEvidenceSafe(storedReversalEvidence.relativeFileName);
        }
        if (req.user?.id) {
          await logAudit(req.user.id, 'ADMIN_WITHDRAWAL_DECISION_BLOCKED', 'WITHDRAWAL_REQUEST', req.params.id, {
            action: rawAction,
            statusCode: err.statusCode || 500,
            error: err.message,
          }).catch(() => {});
        }
        res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
      }
    }
  );

  // ==========================================================================
  // ADMIN MANUAL DEPOSIT REVIEW & TREASURY RECONCILIATION ROUTES
  // (Must be declared BEFORE /admin/wallets/:userIdOrWalletId)
  // ==========================================================================

  router.get('/admin/wallets/deposits', requireAnyPermission(['wallets.view', 'wallets.approve', 'finance.view']), async (req: Request, res: Response) => {
    try {
      const status = normalizeRwfText(req.query.status, 32).toUpperCase();
      const whereSql =
        status && status !== 'ALL'
          ? 'WHERE COALESCE(u.is_demo, 0) = 0 AND d.status = ?'
          : 'WHERE COALESCE(u.is_demo, 0) = 0';
      const params = status && status !== 'ALL' ? [status] : [];

      const rows = await db.queryAll<any>(
        `SELECT d.*,
                u.email AS member_email, p.first_name, p.last_name, w.status AS wallet_status,
                rev.email AS reviewed_by_email,
                wt.transaction_reference AS posted_transaction_reference
         FROM wallet_deposit_requests d
         JOIN users u ON d.user_id = u.id
         JOIN wallets w ON d.wallet_id = w.id
         LEFT JOIN user_profiles p ON u.id = p.user_id
         LEFT JOIN users rev ON d.reviewed_by = rev.id
         LEFT JOIN wallet_transactions wt ON d.posted_transaction_id = wt.id
         ${whereSql}
         ORDER BY d.created_at DESC`,
        params
      );

      let deposits = rows.map((r: any) => sanitizeDepositRow(r, 'admin'));
      if (deposits.length > 0) {
        const ids = deposits.map((d: any) => d.id);
        const placeholders = ids.map(() => '?').join(',');
        const events = await db.queryAll<any>(
          `SELECT e.*, act.email AS actor_email
           FROM wallet_deposit_events e
           LEFT JOIN users act ON e.actor_id = act.id
           WHERE e.deposit_id IN (${placeholders})
           ORDER BY e.created_at ASC, e.id ASC`,
          ids
        );
        const byDep = new Map<string, any[]>();
        for (const ev of events) {
          const arr = byDep.get(ev.deposit_id) || [];
          arr.push(ev);
          byDep.set(ev.deposit_id, arr);
        }
        deposits = deposits.map((d: any) => ({ ...d, events: byDep.get(d.id) || [] }));
      }

      res.json({ deposits });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.get('/admin/wallets/deposits/:id/evidence', requireAnyPermission(['wallets.view', 'wallets.approve', 'finance.view']), async (req: Request, res: Response) => {
    try {
      const dep = await db.queryOne<any>('SELECT * FROM wallet_deposit_requests WHERE id = ?', [req.params.id]);
      if (!dep || !dep.evidence_file_path) {
        return res.status(404).json({ error: 'Deposit payment evidence not found.' });
      }
      const { fileBuf, safeFileName } = verifyStoredEvidenceIntegrity({
        rootDir: DEPOSIT_EVIDENCE_ROOT,
        relativeFilePath: dep.evidence_file_path,
        expectedSha256: dep.evidence_sha256,
      });
      const safeOrigName = String(dep.evidence_original_name || safeFileName).replace(/[^A-Za-z0-9._-]/g, '_');
      res.setHeader('Content-Type', dep.evidence_mime_type || 'application/octet-stream');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Disposition', `inline; filename="${safeOrigName}"`);
      return res.status(200).send(fileBuf);
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.post(
    '/admin/wallets/deposits/:id/decision',
    requireAnyPermission(['wallets.approve', 'wallets.credit']),
    sensitiveRateLimiter,
    async (req: any, res: Response) => {
      if (req.user?.isDemo) {
        return res.status(403).json({ error: 'Demo administrator accounts cannot review real manual deposits.' });
      }
      const decision = String(req.body?.decision || '').trim().toUpperCase();
      const reason = normalizeRwfText(req.body?.reason || req.body?.notes, 500);
      try {
        if (decision !== 'APPROVE' && decision !== 'REJECT') {
          return res.status(400).json({ error: "decision must be 'APPROVE' or 'REJECT'." });
        }
        if (reason.length < 5) {
          return res.status(400).json({ error: 'A mandatory review reason (minimum 5 characters) is required.' });
        }

        const result = await db.transaction(async (trx) => {
          const deposit = await trx.queryOne<any>(
            'SELECT * FROM wallet_deposit_requests WHERE id = ? FOR UPDATE',
            [req.params.id]
          );
          if (!deposit) {
            throw Object.assign(new Error('Member deposit request not found.'), { statusCode: 404 });
          }

          if (deposit.user_id === req.user.id) {
            throw Object.assign(
              new Error('Separation of Duties Violation: Administrators cannot approve or reject their own manual deposit request.'),
              { statusCode: 403 }
            );
          }

          const wallet = await trx.queryOne<any>('SELECT * FROM wallets WHERE id = ? FOR UPDATE', [deposit.wallet_id]);
          if (!wallet) {
            throw Object.assign(new Error('Associated member wallet not found.'), { statusCode: 404 });
          }

          const depStatus = String(deposit.status || '').toUpperCase();
          if (depStatus !== 'PENDING_REVIEW' || deposit.posted_transaction_id) {
            throw Object.assign(
              new Error(`Deposit request ${deposit.request_reference} has already been decided (status: ${depStatus}). Duplicate processing blocked.`),
              { statusCode: 409, code: 'DEPOSIT_ALREADY_DECIDED' }
            );
          }

          const depCurrency = String(deposit.currency || wallet.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
          const walletCurrency = String(wallet.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
          if (!isOperationalCurrency(depCurrency) || !isOperationalCurrency(walletCurrency)) {
            throw Object.assign(
              new Error(`Legacy non-USD wallet (${depCurrency}/${walletCurrency}) cannot receive manual USD deposit credits.`),
              { statusCode: 409, code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED' }
            );
          }

          const nowSql = toSqlDateTime();

          if (decision === 'APPROVE') {
            if (Number(deposit.evidence_required) === 1 && !deposit.evidence_file_path) {
              throw Object.assign(
                new Error('Cannot approve deposit request without required verified payment evidence.'),
                { statusCode: 400, code: 'EVIDENCE_REQUIRED' }
              );
            }

            const txRes = await applyWalletTransactionInTrx(trx, {
              userId: deposit.user_id,
              transactionType: 'MANUAL_DEPOSIT_CREDIT',
              transactionCategory: 'MEMBER_MANUAL_DEPOSIT',
              direction: 'CREDIT',
              amount: Number(deposit.amount),
              currency: depCurrency,
              bucketTarget: 'AVAILABLE',
              status: 'COMPLETED',
              referenceType: 'MEMBER_DEPOSIT_REQUEST',
              referenceId: deposit.id,
              fundingSourceType: `MEMBER_MANUAL_${deposit.payment_method}`,
              fundingClassification: 'MEMBER_MANUAL_DEPOSIT',
              isWithdrawable: true,
              actorId: req.user.id,
              description: `Approved manual USD deposit ${deposit.request_reference} via ${deposit.payment_method} (Ref: ${deposit.external_reference}): ${reason}`,
              reason,
              externalReference: deposit.external_reference,
              metadata: {
                depositId: deposit.id,
                depositReference: deposit.request_reference,
                paymentMethod: deposit.payment_method,
                evidenceSha256: deposit.evidence_sha256 || null,
                reviewedBy: req.user.id,
              },
              idempotencyKey: `WDEP-APP-${deposit.id}`,
              allowOnFrozenWallet: true,
            });

            const updRes = await trx.execute(
              `UPDATE wallet_deposit_requests
               SET status = 'APPROVED',
                   review_reason = ?,
                   reviewed_by = ?,
                   reviewed_at = ?,
                   posted_transaction_id = ?,
                   updated_at = ?
               WHERE id = ? AND status = 'PENDING_REVIEW'`,
              [reason, req.user.id, nowSql, txRes.transaction.id, nowSql, deposit.id]
            );
            if (updRes.changes !== 1) {
              throw Object.assign(new Error('Concurrent deposit approval conflict detected.'), { statusCode: 409 });
            }

            await recordDepositEvent(trx, {
              depositId: deposit.id,
              userId: deposit.user_id,
              action: 'APPROVED',
              fromStatus: 'PENDING_REVIEW',
              toStatus: 'APPROVED',
              actorId: req.user.id,
              notes: reason,
              metadata: {
                postedTransactionId: txRes.transaction.id,
                transactionReference: txRes.transaction.transaction_reference,
              },
            });

            await trx.execute(
              `INSERT INTO notifications (id, user_id, title, message, type)
               VALUES (?, ?, ?, ?, 'SUCCESS')`,
              [
                generateId('notif'),
                deposit.user_id,
                `Deposit Approved & Credited (+${formatCurrency(Number(deposit.amount), depCurrency)})`,
                `Your manual deposit ${deposit.request_reference} of ${formatCurrency(Number(deposit.amount), depCurrency)} (Ref: ${deposit.external_reference}) was verified and credited to your available balance. Note: ${reason}`,
              ]
            );

            const updatedDeposit = await trx.queryOne<any>(
              `SELECT d.*, wt.transaction_reference AS posted_transaction_reference
               FROM wallet_deposit_requests d
               LEFT JOIN wallet_transactions wt ON d.posted_transaction_id = wt.id
               WHERE d.id = ?`,
              [deposit.id]
            );
            return { decision, deposit: updatedDeposit, transaction: txRes.transaction, wallet: txRes.wallet };
          }

          // REJECT
          const rejRes = await trx.execute(
            `UPDATE wallet_deposit_requests
             SET status = 'REJECTED',
                 review_reason = ?,
                 reviewed_by = ?,
                 reviewed_at = ?,
                 updated_at = ?
             WHERE id = ? AND status = 'PENDING_REVIEW'`,
            [reason, req.user.id, nowSql, nowSql, deposit.id]
          );
          if (rejRes.changes !== 1) {
            throw Object.assign(new Error('Concurrent deposit rejection conflict detected.'), { statusCode: 409 });
          }

          await recordDepositEvent(trx, {
            depositId: deposit.id,
            userId: deposit.user_id,
            action: 'REJECTED',
            fromStatus: 'PENDING_REVIEW',
            toStatus: 'REJECTED',
            actorId: req.user.id,
            notes: reason,
          });

          await trx.execute(
            `INSERT INTO notifications (id, user_id, title, message, type)
             VALUES (?, ?, ?, ?, 'WARNING')`,
            [
              generateId('notif'),
              deposit.user_id,
              `Deposit Request Declined (${formatCurrency(Number(deposit.amount), depCurrency)})`,
              `Your manual deposit request ${deposit.request_reference} (${formatCurrency(Number(deposit.amount), depCurrency)}, Ref: ${deposit.external_reference}) was declined. Reason: ${reason}`,
            ]
          );

          const updatedDeposit = await trx.queryOne<any>('SELECT * FROM wallet_deposit_requests WHERE id = ?', [deposit.id]);
          return { decision, deposit: updatedDeposit, transaction: null, wallet };
        });

        await logAudit(req.user.id, `ADMIN_WALLET_DEPOSIT_${result.decision}`, 'DEPOSIT_REQUEST', req.params.id, {
          decision: result.decision,
          postedTransactionId: result.transaction?.id || null,
          reason,
        });

        res.json({
          success: true,
          decision: result.decision,
          deposit: sanitizeDepositRow(result.deposit, 'admin'),
          transaction: result.transaction,
          wallet: result.wallet,
          message:
            result.decision === 'APPROVE'
              ? `Manual deposit approved and wallet credited (${result.transaction?.transaction_reference}).`
              : 'Manual deposit request rejected without crediting the wallet.',
        });
      } catch (err: any) {
        res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
      }
    }
  );

  router.get('/admin/wallets/treasury-reconciliation', requireAnyPermission(['finance.reconcile', 'wallets.view', 'finance.view']), async (_req: Request, res: Response) => {
    try {
      const [
        walletUsdAgg,
        legacyWalletRows,
        memberDepositsAgg,
        clientDepositsAgg,
        clientFundingAgg,
        companyFundsRows,
        membershipAgg,
        ledgerAggRows,
        withdrawalAggRows,
        batchItemsAggRows,
        refMktRows,
        refCommAgg,
        allUsdWallets,
      ] = await Promise.all([
        db.queryOne<any>(
          `SELECT COUNT(*) AS wallet_count,
                  COALESCE(SUM(w.available_balance), 0) AS available_balance,
                  COALESCE(SUM(w.promotional_balance), 0) AS promotional_balance,
                  COALESCE(SUM(w.reserved_payout_balance), 0) AS reserved_payout_balance,
                  COALESCE(SUM(w.pending_balance), 0) AS pending_balance,
                  COALESCE(SUM(w.approved_balance), 0) AS approved_balance,
                  COALESCE(SUM(w.total_paid_earnings), 0) AS total_paid_earnings
           FROM wallets w
           JOIN users u ON w.user_id = u.id
           WHERE COALESCE(u.is_demo, 0) = 0 AND COALESCE(w.currency, 'USD') = 'USD'`
        ),
        db.queryAll<any>(
          `SELECT COALESCE(w.currency, 'UNKNOWN') AS currency,
                  COUNT(*) AS wallet_count,
                  COALESCE(SUM(w.available_balance), 0) AS available_balance,
                  COALESCE(SUM(w.promotional_balance), 0) AS promotional_balance,
                  COALESCE(SUM(w.reserved_payout_balance), 0) AS reserved_payout_balance,
                  COALESCE(SUM(w.total_paid_earnings), 0) AS total_paid_earnings
           FROM wallets w
           JOIN users u ON w.user_id = u.id
           WHERE COALESCE(u.is_demo, 0) = 0 AND COALESCE(w.currency, 'USD') != 'USD'
           GROUP BY COALESCE(w.currency, 'UNKNOWN')`
        ),
        db.queryOne<any>(
          `SELECT
             COALESCE(SUM(CASE WHEN d.status = 'APPROVED' THEN d.amount ELSE 0 END), 0) AS approved_amount,
             SUM(CASE WHEN d.status = 'APPROVED' THEN 1 ELSE 0 END) AS approved_count,
             COALESCE(SUM(CASE WHEN d.status = 'PENDING_REVIEW' THEN d.amount ELSE 0 END), 0) AS pending_amount,
             SUM(CASE WHEN d.status = 'PENDING_REVIEW' THEN 1 ELSE 0 END) AS pending_count,
             COALESCE(SUM(CASE WHEN d.status = 'REJECTED' THEN d.amount ELSE 0 END), 0) AS rejected_amount,
             SUM(CASE WHEN d.status = 'REJECTED' THEN 1 ELSE 0 END) AS rejected_count
           FROM wallet_deposit_requests d
           JOIN users u ON d.user_id = u.id
           WHERE COALESCE(u.is_demo, 0) = 0 AND COALESCE(d.currency, 'USD') = 'USD'`
        ),
        db.queryOne<any>(
          `SELECT COALESCE(SUM(CASE WHEN cd.status = 'SUCCESSFUL' THEN cd.amount ELSE 0 END), 0) AS successful_amount,
                  SUM(CASE WHEN cd.status = 'SUCCESSFUL' THEN 1 ELSE 0 END) AS successful_count
           FROM client_deposits cd
           JOIN external_clients ec ON cd.client_id = ec.id
           JOIN users client_user ON ec.user_id = client_user.id
           WHERE COALESCE(client_user.is_demo, 0) = 0 AND COALESCE(cd.currency, 'USD') = 'USD'`
        ),
        db.queryOne<any>(
          `SELECT COALESCE(SUM(cfa.total_verified_deposits), 0) AS total_verified_deposits,
                  COALESCE(SUM(cfa.available_balance), 0) AS available_balance,
                  COALESCE(SUM(cfa.reserved_task_budget), 0) AS reserved_task_budget,
                  COALESCE(SUM(cfa.spent_task_budget), 0) AS spent_task_budget,
                  COALESCE(SUM(cfa.refunded_funds), 0) AS refunded_funds
           FROM client_funding_accounts cfa
           JOIN external_clients ec ON cfa.client_id = ec.id
           JOIN users client_user ON ec.user_id = client_user.id
           WHERE COALESCE(client_user.is_demo, 0) = 0 AND COALESCE(cfa.currency, 'USD') = 'USD'`
        ),
        db.queryAll<any>(
          `SELECT id, fund_reference, source_name, allocated_amount, remaining_amount, reserved_amount,
                  spent_amount, released_amount, COALESCE(adjusted_amount, 0) AS adjusted_amount, status
           FROM company_funds
           WHERE COALESCE(currency, 'USD') = 'USD'`
        ),
        db.queryOne<any>(
          `SELECT
             COALESCE(SUM(CASE WHEN mp.status = 'SUCCESSFUL' AND UPPER(COALESCE(mp.payment_method, '')) != 'WALLET' THEN mp.amount ELSE 0 END), 0) AS external_paid,
             COALESCE(SUM(CASE WHEN mp.status = 'SUCCESSFUL' AND UPPER(COALESCE(mp.payment_method, '')) = 'WALLET' THEN mp.amount ELSE 0 END), 0) AS wallet_paid
           FROM membership_payments mp
           JOIN users u ON mp.user_id = u.id
           WHERE COALESCE(u.is_demo, 0) = 0 AND COALESCE(mp.currency, 'USD') = 'USD'`
        ),
        db.queryAll<any>(
          `SELECT wt.transaction_type, wt.status, COALESCE(SUM(wt.amount), 0) AS total_amount, COUNT(*) AS tx_count
           FROM wallet_transactions wt
           JOIN users u ON wt.user_id = u.id
           WHERE COALESCE(u.is_demo, 0) = 0 AND COALESCE(wt.currency, 'USD') = 'USD'
           GROUP BY wt.transaction_type, wt.status`
        ),
        db.queryAll<any>(
          `SELECT wdr.status, COALESCE(SUM(wdr.amount), 0) AS total_amount, COUNT(*) AS req_count
           FROM wallet_withdrawal_requests wdr
           JOIN users u ON wdr.user_id = u.id
           WHERE COALESCE(u.is_demo, 0) = 0 AND COALESCE(wdr.currency, 'USD') = 'USD'
           GROUP BY wdr.status`
        ),
        db.queryAll<any>(
          `SELECT pi.status,
                  COALESCE(SUM(pi.amount), 0) AS total_amount,
                  COUNT(*) AS item_count,
                  COALESCE(SUM(CASE WHEN NOT EXISTS (
                    SELECT 1 FROM wallet_withdrawal_requests w
                    WHERE w.user_id = pi.user_id
                      AND (w.payout_item_id = pi.id OR ((w.payout_item_id IS NULL OR w.payout_item_id = '') AND w.payout_batch_id = pi.batch_id))
                  ) THEN pi.amount ELSE 0 END), 0) AS standalone_amount,
                  SUM(CASE WHEN NOT EXISTS (
                    SELECT 1 FROM wallet_withdrawal_requests w
                    WHERE w.user_id = pi.user_id
                      AND (w.payout_item_id = pi.id OR ((w.payout_item_id IS NULL OR w.payout_item_id = '') AND w.payout_batch_id = pi.batch_id))
                  ) THEN 1 ELSE 0 END) AS standalone_count
           FROM payout_items pi
           JOIN users u ON pi.user_id = u.id
           WHERE COALESCE(u.is_demo, 0) = 0 AND COALESCE(pi.currency, 'USD') = 'USD'
           GROUP BY pi.status`
        ),
        db.queryAll<any>(
          `SELECT id, name, total_allocated, available_balance, reserved_balance, disbursed_balance
           FROM referral_marketing_accounts
           WHERE COALESCE(currency, 'USD') = 'USD'`
        ),
        db.queryOne<any>(
          `SELECT
             COALESCE(SUM(CASE WHEN rpc.status = 'CREDITED' THEN rpc.commission_amount ELSE 0 END), 0) AS credited_amount,
             COALESCE(SUM(CASE WHEN rpc.status = 'REVERSED' THEN rpc.commission_amount ELSE 0 END), 0) AS reversed_amount
           FROM referral_purchase_commissions rpc
           JOIN users referrer ON rpc.referrer_user_id = referrer.id
           JOIN users referred ON rpc.referred_user_id = referred.id
           WHERE COALESCE(referrer.is_demo, 0) = 0
             AND COALESCE(referred.is_demo, 0) = 0
             AND COALESCE(rpc.commission_currency, 'USD') = 'USD'`
        ),
        db.queryAll<any>(
          `SELECT w.user_id FROM wallets w JOIN users u ON w.user_id = u.id
           WHERE COALESCE(u.is_demo, 0) = 0 AND COALESCE(w.currency, 'USD') = 'USD'`
        ),
      ]);

      const ledgerMap = new Map<string, number>();
      for (const r of ledgerAggRows) {
        ledgerMap.set(`${String(r.transaction_type).toUpperCase()}:${String(r.status).toUpperCase()}`, Number(r.total_amount || 0));
      }
      const wdrMap = new Map<string, { amount: number; count: number }>();
      for (const r of withdrawalAggRows) {
        wdrMap.set(String(r.status).toUpperCase(), { amount: Number(r.total_amount || 0), count: Number(r.req_count || 0) });
      }
      const piMap = new Map<string, { amount: number; count: number; standaloneAmount: number; standaloneCount: number }>();
      for (const r of batchItemsAggRows) {
        piMap.set(String(r.status).toUpperCase(), {
          amount: Number(r.total_amount || 0),
          count: Number(r.item_count || 0),
          standaloneAmount: Number(r.standalone_amount || 0),
          standaloneCount: Number(r.standalone_count || 0),
        });
      }

      const activeCompanyFunds = companyFundsRows.filter((f: any) =>
        ['ACTIVE', 'DEPLETED', 'SUSPENDED', 'CLOSED'].includes(String(f.status || '').toUpperCase())
      );
      const companyFundsNetFunded = activeCompanyFunds.reduce(
        (s: number, f: any) => s + Math.max(0, Number(f.allocated_amount || 0) - Number(f.adjusted_amount || 0)),
        0
      );
      const companyFundsRemaining = activeCompanyFunds.reduce((s: number, f: any) => s + Number(f.remaining_amount || 0), 0);
      const companyFundsReserved = activeCompanyFunds.reduce((s: number, f: any) => s + Number(f.reserved_amount || 0), 0);
      const companyFundsSpent = activeCompanyFunds.reduce((s: number, f: any) => s + Number(f.spent_amount || 0), 0);

      const refMktAllocated = refMktRows.reduce((s: number, r: any) => s + Number(r.total_allocated || 0), 0);
      const refMktAvailable = refMktRows.reduce((s: number, r: any) => s + Number(r.available_balance || 0), 0);
      const refMktReserved = refMktRows.reduce((s: number, r: any) => s + Number(r.reserved_balance || 0), 0);
      const refMktDisbursed = refMktRows.reduce((s: number, r: any) => s + Number(r.disbursed_balance || 0), 0);

      const memberDepositsApproved = Number(memberDepositsAgg?.approved_amount || 0);
      const clientDepositsSuccessful = Number(clientDepositsAgg?.successful_amount || 0);
      const membershipExternalPaid = Number(membershipAgg?.external_paid || 0);
      const membershipWalletPaid = Number(membershipAgg?.wallet_paid || 0);
      const adminDirectExternalFunding = ledgerMap.get('VERIFIED_EXTERNAL_FUNDING:COMPLETED') || 0;

      const settledManualWithdrawals =
        (wdrMap.get('COMPLETED')?.amount || 0) +
        (wdrMap.get('REVERSAL_PENDING')?.amount || 0) +
        (wdrMap.get('REVERSAL_RECONCILIATION_REQUIRED')?.amount || 0);
      const reversedManualWithdrawals = wdrMap.get('REVERSED')?.amount || 0;
      const settledBatchPayoutsGross = piMap.get('SETTLED')?.amount || 0;
      const settledBatchPayouts = piMap.get('SETTLED')?.standaloneAmount || 0;
      const linkedBatchPayoutsDeduplicated = Math.max(0, settledBatchPayoutsGross - settledBatchPayouts);

      const ledgerPayoutDisbursed = ledgerMap.get('PAYOUT_DISBURSED:COMPLETED') || 0;
      const ledgerPayoutReversed = (ledgerMap.get('PAYOUT_REVERSAL_CREDIT:COMPLETED') || 0) + (ledgerMap.get('WITHDRAWAL_PAYOUT_REVERSED:COMPLETED') || 0);
      const netSettledPayoutsFromRecords = settledManualWithdrawals + settledBatchPayouts;
      const netSettledPayoutsFromLedger = ledgerPayoutDisbursed - ledgerPayoutReversed;

      const totalExternalCashInflows =
        memberDepositsApproved +
        clientDepositsSuccessful +
        companyFundsNetFunded +
        membershipExternalPaid +
        adminDirectExternalFunding;
      const totalExternalCashOutflows = netSettledPayoutsFromRecords;
      const actualCashHeld = totalExternalCashInflows - totalExternalCashOutflows;

      const memberAvailable = Number(walletUsdAgg?.available_balance || 0);
      const memberPromotional = Number(walletUsdAgg?.promotional_balance || 0);
      const memberReservedPayout = Number(walletUsdAgg?.reserved_payout_balance || 0);
      const memberPendingTaskEarnings = Number(walletUsdAgg?.pending_balance || 0);
      const memberPaidEarnings = Number(walletUsdAgg?.total_paid_earnings || 0);
      const memberTotalLiabilities = memberAvailable + memberPromotional + memberReservedPayout;

      const clientAvailable = Number(clientFundingAgg?.available_balance || 0);
      const clientReserved = Number(clientFundingAgg?.reserved_task_budget || 0);
      const clientEscrowLiabilities = clientAvailable + clientReserved;

      const totalCompanyReserves = companyFundsRemaining + companyFundsReserved;
      const totalReferralReserve = refMktAvailable + refMktReserved;
      const totalLiabilitiesAndReserves = memberTotalLiabilities + clientEscrowLiabilities + totalCompanyReserves;

      const walletChecks = await Promise.all(allUsdWallets.map((w: any) => verifyWalletLedgerInvariants(w.user_id)));
      const unbalancedWallets = walletChecks.filter((c) => !c.isBalanced);

      const unexplainedDifferences: Array<{ code: string; description: string; amount: number }> = [];
      const depositLedgerApproved = ledgerMap.get('MANUAL_DEPOSIT_CREDIT:COMPLETED') || 0;
      // Note: MANUAL_DEPOSIT_CREDIT also covers any historical manual topups with that type only if posted directly; verify posted deposit tx sum cleanly
      const [postedManualDepSumRow, preApprovalCreditAnomaly] = await Promise.all([
        db.queryOne<any>(
          `SELECT COALESCE(SUM(wt.amount), 0) AS total_amount
           FROM wallet_deposit_requests d
           JOIN users u ON d.user_id = u.id
           JOIN wallet_transactions wt ON d.posted_transaction_id = wt.id
           WHERE COALESCE(u.is_demo, 0) = 0 AND d.status = 'APPROVED' AND COALESCE(d.currency, 'USD') = 'USD'`
        ),
        db.queryOne<any>(
          `SELECT COUNT(*) AS cnt, COALESCE(SUM(d.amount), 0) AS total_amount
           FROM wallet_deposit_requests d
           JOIN users u ON d.user_id = u.id
           WHERE COALESCE(u.is_demo, 0) = 0 AND d.status != 'APPROVED' AND d.posted_transaction_id IS NOT NULL`
        ),
      ]);
      const postedManualDepSum = Number(postedManualDepSumRow?.total_amount || 0);
      if (memberDepositsApproved !== postedManualDepSum) {
        unexplainedDifferences.push({
          code: 'MANUAL_DEPOSIT_LEDGER_MISMATCH',
          description: 'Approved member manual deposits do not match linked wallet ledger credit transactions.',
          amount: memberDepositsApproved - postedManualDepSum,
        });
      }
      if (Number(preApprovalCreditAnomaly?.cnt || 0) > 0) {
        unexplainedDifferences.push({
          code: 'PRE_APPROVAL_DEPOSIT_CREDIT_ANOMALY',
          description: 'Non-approved member manual deposit has a linked posted_transaction_id.',
          amount: Number(preApprovalCreditAnomaly?.total_amount || 0),
        });
      }

      if (netSettledPayoutsFromRecords !== netSettledPayoutsFromLedger) {
        unexplainedDifferences.push({
          code: 'PAYOUT_SETTLEMENT_LEDGER_MISMATCH',
          description: 'Completed withdrawal & standalone Friday batch settlement records disagree with PAYOUT_DISBURSED net of PAYOUT_REVERSAL_CREDIT ledger entries.',
          amount: netSettledPayoutsFromRecords - netSettledPayoutsFromLedger,
        });
      }

      if (memberPaidEarnings !== netSettledPayoutsFromLedger) {
        unexplainedDifferences.push({
          code: 'PAID_EARNINGS_LEDGER_MISMATCH',
          description: 'Sum of wallets.total_paid_earnings differs from net ledger payout disbursements.',
          amount: memberPaidEarnings - netSettledPayoutsFromLedger,
        });
      }

      const clientDepVsAccount = clientDepositsSuccessful - Number(clientFundingAgg?.total_verified_deposits || 0);
      if (clientDepVsAccount !== 0) {
        unexplainedDifferences.push({
          code: 'CLIENT_DEPOSIT_ACCOUNT_MISMATCH',
          description: 'Successful client deposits differ from client_funding_accounts.total_verified_deposits.',
          amount: clientDepVsAccount,
        });
      }

      for (const cf of activeCompanyFunds) {
        const cfInv =
          Number(cf.allocated_amount || 0) -
          Number(cf.adjusted_amount || 0) -
          Number(cf.spent_amount || 0) -
          Number(cf.remaining_amount || 0) -
          Number(cf.reserved_amount || 0);
        if (cfInv !== 0) {
          unexplainedDifferences.push({
            code: 'COMPANY_FUND_INVARIANT_GAP',
            description: `Company fund ${cf.fund_reference || cf.id} allocated/adjusted/spent/remaining/reserved equation out of balance.`,
            amount: cfInv,
          });
        }
      }

      for (const uw of unbalancedWallets) {
        unexplainedDifferences.push({
          code: 'WALLET_INVARIANT_MISMATCH',
          description: `Wallet ${uw.walletId} (user ${uw.userId}): ${uw.discrepancies.join('; ')}`,
          amount: uw.discrepancy,
        });
      }

      if (actualCashHeld < memberTotalLiabilities + clientEscrowLiabilities) {
        unexplainedDifferences.push({
          code: 'CASH_COVERAGE_SHORTFALL',
          description: 'External cash held is below combined member wallet + client escrow liabilities.',
          amount: actualCashHeld - (memberTotalLiabilities + clientEscrowLiabilities),
        });
      }

      const netVarianceTotal = unexplainedDifferences.reduce((s, d) => s + Math.abs(d.amount), 0);

      res.json({
        generatedAt: new Date().toISOString(),
        operationalCurrency: MARKET_CONFIG.primaryCurrency,
        actualCashHeld: {
          externalCashInflowsUsd: totalExternalCashInflows,
          memberManualDepositsApprovedUsd: memberDepositsApproved,
          memberManualDepositsApprovedCount: Number(memberDepositsAgg?.approved_count || 0),
          memberManualDepositsPendingUsd: Number(memberDepositsAgg?.pending_amount || 0),
          memberManualDepositsPendingCount: Number(memberDepositsAgg?.pending_count || 0),
          clientDepositsSuccessfulUsd: clientDepositsSuccessful,
          companyFundsNetFundedUsd: companyFundsNetFunded,
          membershipExternalRevenueUsd: membershipExternalPaid,
          adminDirectExternalFundingUsd: adminDirectExternalFunding,
          externalCashOutflowsUsd: totalExternalCashOutflows,
          settledManualWithdrawalsUsd: settledManualWithdrawals,
          settledBatchPayoutsUsd: settledBatchPayouts,
          settledBatchPayoutsGrossUsd: settledBatchPayoutsGross,
          linkedBatchPayoutsDeduplicatedUsd: linkedBatchPayoutsDeduplicated,
          reversedWithdrawalsReturnedUsd: reversedManualWithdrawals,
          netActualCashHeldUsd: actualCashHeld,
        },
        liabilitiesAndReserves: {
          memberWalletCount: Number(walletUsdAgg?.wallet_count || 0),
          memberAvailableUsd: memberAvailable,
          memberPromotionalUsd: memberPromotional,
          memberReservedPayoutUsd: memberReservedPayout,
          memberPendingTaskObligationsUsd: memberPendingTaskEarnings,
          memberTotalWalletLiabilitiesUsd: memberTotalLiabilities,
          memberTotalPaidCumulativeUsd: memberPaidEarnings,
          clientEscrowAvailableUsd: clientAvailable,
          clientEscrowReservedUsd: clientReserved,
          clientTotalEscrowLiabilitiesUsd: clientEscrowLiabilities,
          companyFundsRemainingUsd: companyFundsRemaining,
          companyFundsReservedUsd: companyFundsReserved,
          companyFundsSpentUsd: companyFundsSpent,
          companyTotalReservesUsd: totalCompanyReserves,
          referralMarketingAllocatedUsd: refMktAllocated,
          referralMarketingAvailableUsd: refMktAvailable,
          referralMarketingReservedUsd: refMktReserved,
          referralMarketingDisbursedUsd: refMktDisbursed,
          referralMarketingTotalReserveUsd: totalReferralReserve,
          purchaseCommissionsCreditedUsd: Number(refCommAgg?.credited_amount || 0),
          purchaseCommissionsReversedUsd: Number(refCommAgg?.reversed_amount || 0),
          totalCustomerAndClientLiabilitiesUsd: memberTotalLiabilities + clientEscrowLiabilities,
          totalLiabilitiesAndReservesUsd: totalLiabilitiesAndReserves,
        },
        internalActivityBreakdown: {
          taskRewardsApprovedUsd:
            (ledgerMap.get('TASK_EARNING_APPROVED:COMPLETED') || 0) +
            (ledgerMap.get('TASK_REWARD_CREDIT:COMPLETED') || 0) +
            (ledgerMap.get('TASK_REWARD:COMPLETED') || 0),
          promotionalCreditsUsd: ledgerMap.get('PROMOTIONAL_CREDIT:COMPLETED') || 0,
          promotionalDebitsUsd: Math.abs(ledgerMap.get('PROMOTIONAL_DEBIT:COMPLETED') || 0),
          membershipWalletPaidUsd: membershipWalletPaid,
          manualDepositsLedgerUsd: depositLedgerApproved,
          withdrawalsOpenReservedCount:
            (wdrMap.get('PENDING')?.count || 0) +
            (wdrMap.get('APPROVED')?.count || 0) +
            (wdrMap.get('PROCESSING')?.count || 0) +
            (wdrMap.get('BATCHED')?.count || 0) +
            (wdrMap.get('RECONCILIATION_REQUIRED')?.count || 0) +
            (piMap.get('PENDING')?.standaloneCount || 0) +
            (piMap.get('PROCESSING')?.standaloneCount || 0),
          withdrawalsOpenReservedUsd:
            (wdrMap.get('PENDING')?.amount || 0) +
            (wdrMap.get('APPROVED')?.amount || 0) +
            (wdrMap.get('PROCESSING')?.amount || 0) +
            (wdrMap.get('BATCHED')?.amount || 0) +
            (wdrMap.get('RECONCILIATION_REQUIRED')?.amount || 0) +
            (piMap.get('PENDING')?.standaloneAmount || 0) +
            (piMap.get('PROCESSING')?.standaloneAmount || 0),
        },
        reconciliationStatus: {
          isTreasuryReconciled: unexplainedDifferences.length === 0,
          cashMinusCustomerAndClientLiabilitiesUsd: actualCashHeld - (memberTotalLiabilities + clientEscrowLiabilities),
          cashMinusAllLiabilitiesAndReservesUsd: actualCashHeld - totalLiabilitiesAndReserves,
          walletLedgerCheckedCount: walletChecks.length,
          walletLedgerDiscrepancyCount: unbalancedWallets.length,
          unexplainedDifferenceCount: unexplainedDifferences.length,
          unexplainedDifferenceAbsTotalUsd: netVarianceTotal,
          unexplainedDifferences,
        },
        legacyCurrenciesSummary: legacyWalletRows,
      });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.get('/admin/wallets/:userIdOrWalletId', requirePermission('wallets.view'), async (req: Request, res: Response) => {
    try {
      const target = await db.queryOne<any>(
        `SELECT w.*, u.email, u.status AS user_status, u.phone_number,
                p.first_name, p.last_name, p.momo_number, p.city, k.status AS kyc_status
         FROM wallets w
         JOIN users u ON w.user_id = u.id
         LEFT JOIN user_profiles p ON u.id = p.user_id
         LEFT JOIN user_kyc k ON u.id = k.user_id
         WHERE w.user_id = ? OR w.id = ?
         LIMIT 1`,
        [req.params.userIdOrWalletId, req.params.userIdOrWalletId]
      );

      if (!target) {
        return res.status(404).json({ error: 'Member wallet not found.' });
      }

      const [metricsData, transactions, freezeHistory, adjustmentRequests, withdrawalRequests, depositRequestsRaw, reconciliation] =
        await Promise.all([
          computeMemberWalletMetrics(target.user_id),
          db.queryAll<any>(
            `SELECT wt.*, act.email AS actor_email, rev.transaction_reference AS reversed_by_reference
             FROM wallet_transactions wt
             LEFT JOIN users act ON wt.actor_id = act.id
             LEFT JOIN wallet_transactions rev ON rev.reversed_transaction_id = wt.id
             WHERE wt.user_id = ?
             ORDER BY wt.created_at DESC, wt.id DESC`,
            [target.user_id]
          ),
          db.queryAll<any>(
            `SELECT f.*, act.email AS actor_email
             FROM wallet_freeze_history f
             LEFT JOIN users act ON f.actor_id = act.id
             WHERE f.wallet_id = ?
             ORDER BY f.created_at DESC`,
            [target.id]
          ),
          db.queryAll<any>(
            `SELECT r.*, req_u.email AS requested_by_email, app_u.email AS approved_by_email, rej_u.email AS rejected_by_email
             FROM wallet_adjustment_requests r
             LEFT JOIN users req_u ON r.requested_by = req_u.id
             LEFT JOIN users app_u ON r.approved_by = app_u.id
             LEFT JOIN users rej_u ON r.rejected_by = rej_u.id
             WHERE r.user_id = ?
             ORDER BY r.created_at DESC`,
            [target.user_id]
          ),
          db.queryAll<any>(
            `SELECT * FROM wallet_withdrawal_requests
             WHERE user_id = ?
             ORDER BY created_at DESC`,
            [target.user_id]
          ),
          db.queryAll<any>(
            `SELECT d.*, rev.email AS reviewed_by_email,
                    wt.transaction_reference AS posted_transaction_reference
             FROM wallet_deposit_requests d
             LEFT JOIN users rev ON d.reviewed_by = rev.id
             LEFT JOIN wallet_transactions wt ON d.posted_transaction_id = wt.id
             WHERE d.user_id = ?
             ORDER BY d.created_at DESC`,
            [target.user_id]
          ),
          verifyWalletLedgerInvariants(target.user_id),
        ]);

      res.json({
        member: {
          id: target.user_id,
          email: target.email,
          firstName: target.first_name,
          lastName: target.last_name,
          phoneNumber: isSyntheticOauthPhone(target.phone_number) ? null : target.phone_number,
          payoutPhone: target.momo_number || (isSyntheticOauthPhone(target.phone_number) ? null : target.phone_number),
          city: target.city,
          userStatus: target.user_status,
          kycStatus: target.kyc_status,
        },
        wallet: target,
        summary: metricsData?.metrics || null,
        transactions,
        freezeHistory,
        adjustmentRequests,
        withdrawalRequests: withdrawalRequests.map((w: any) => sanitizeWithdrawalRow(w, 'admin')),
        depositRequests: depositRequestsRaw.map((d: any) => sanitizeDepositRow(d, 'admin')),
        reconciliation,
      });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  router.post(
    '/admin/wallets/:userId/topup',
    requirePermission('wallets.credit'),
    sensitiveRateLimiter,
    async (req: any, res: Response) => {
      if (req.user?.isDemo) {
        return res.status(403).json({ error: 'Demo administrator accounts cannot credit real member wallets.' });
      }
      try {
        const userId = req.params.userId;
        if (userId === req.user.id) {
          return res.status(403).json({
            error: 'Separation of Duties Violation: Administrators cannot post manual credits on their own wallet.',
          });
        }
        const targetUsr = await db.queryOne<any>('SELECT is_demo FROM users WHERE id = ?', [userId]);
        if (Number(targetUsr?.is_demo) === 1) {
          return res.status(403).json({ error: 'Cannot post live wallet credits against an isolated demo account.' });
        }
        const amount = assertPositiveIntRwf(req.body?.amount, 'Top-up amount');
        const classification = String(req.body?.classification || req.body?.fundingClassification || '').trim().toUpperCase();
        const reason = normalizeRwfText(req.body?.reason, 500);
        const externalReference = normalizeRwfText(req.body?.externalReference, 120);

        if (reason.length < 5) {
          return res.status(400).json({ error: 'A clear administrative reason (minimum 5 characters) is mandatory for manual wallet credits.' });
        }

        if (
          classification.includes('TASK_EARNING') ||
          classification.includes('TASK_REWARD') ||
          classification === 'TASK_APPROVAL'
        ) {
          return res.status(400).json({
            error: 'Prohibited: Manual top-ups cannot fabricate commercial task earnings. Task rewards may only originate from QA-approved task submissions.',
          });
        }

        const config = mapClassificationToCreditConfig(classification);
        if (classification === 'VERIFIED_EXTERNAL_FUNDING') {
          normalizeDepositReference(externalReference);
        }
        const governance = await getWalletGovernanceConfig();
        const idempRaw = resolveRequestIdempotencyKey({
          headerValue: req.headers['idempotency-key'],
          bodyValue: req.body?.idempotencyKey,
          fallbackPrefix: 'topup_idem',
          generateId,
        });

        if (req.body?.currency !== undefined) {
          assertOperationalCurrency(req.body.currency, 'manual wallet top-up');
        }
        const wallet = await db.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [userId]);
        if (!wallet) {
          return res.status(404).json({ error: 'Member wallet not found.' });
        }
        const walletCurrency =
          String(wallet.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() ||
          MARKET_CONFIG.primaryCurrency;
        if (walletCurrency !== MARKET_CONFIG.primaryCurrency) {
          return res.status(409).json({
            error: `Legacy ${walletCurrency} wallet is read-only for audit and cannot receive new USD top-ups without an approved currency migration.`,
            code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED',
          });
        }

        // Mandatory policy: ALL manual wallet credits (MANUAL_CREDIT) must be queued for approval
        // exclusively by an active Super Administrator (ROLE_SUPER_ADMIN), regardless of amount.
        const creditRequiresDualApproval = governance.creditApprovalMode === 'DUAL';
        const operationType = 'ADMIN_WALLET_TOPUP_ADJUSTMENT';
        const payloadHash = computeCanonicalPayloadHash({
          ownerId: String(userId),
          operationType,
          walletId: String(wallet.id),
          amount,
          currency: walletCurrency,
          classification,
          externalReference: externalReference || null,
          reason,
        });

        const queued = await db.transaction(async (trx) => {
          const nowSql = toSqlDateTime();
          const existingKeyRecord = await trx.queryOne<any>(
            'SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
            [idempRaw]
          );
          if (!existingKeyRecord) {
            const legacyReq = await trx.queryOne<any>(
              'SELECT * FROM wallet_adjustment_requests WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
              [idempRaw]
            );
            if (legacyReq) {
              const ownerMatch = String(legacyReq.user_id) === String(userId);
              const payloadMatch =
                String(legacyReq.wallet_id) === String(wallet.id) &&
                String(legacyReq.action_type || '').toUpperCase() === 'MANUAL_CREDIT' &&
                String(legacyReq.transaction_type || '').toUpperCase() === config.transactionType &&
                String(legacyReq.funding_source_type || '').toUpperCase() === config.fundingSourceType &&
                Number(legacyReq.is_withdrawable) === (config.isWithdrawable ? 1 : 0) &&
                Number(legacyReq.amount) === amount &&
                String(legacyReq.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() === walletCurrency &&
                String(legacyReq.funding_classification || '').toUpperCase() === classification &&
                (legacyReq.external_reference ? String(legacyReq.external_reference).trim() : null) ===
                  (externalReference || null) &&
                String(legacyReq.reason || '') === reason &&
                (!legacyReq.idempotency_payload_hash ||
                  timingSafeEqualHex(legacyReq.idempotency_payload_hash, payloadHash));
              if (!ownerMatch || !payloadMatch) {
                throw buildIdempotencyConflictError();
              }
              return { idempotentReplay: true, adjReq: legacyReq };
            }
          }

          const { claimed } = await claimOrVerifyIdempotencyKeyInTrx(trx, {
            idempotencyKey: idempRaw,
            ownerId: String(userId),
            operationType,
            amount,
            currency: walletCurrency,
            referenceType: 'WALLET_ADJUSTMENT_REQUEST',
            referenceId: wallet.id,
            payloadHash,
            createdAt: nowSql,
          });

          const existingReq = await trx.queryOne<any>(
            'SELECT * FROM wallet_adjustment_requests WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
            [idempRaw]
          );
          if (!claimed || existingReq) {
            const ownerMatch = existingReq && String(existingReq.user_id) === String(userId);
            const payloadMatch =
              existingReq &&
              String(existingReq.wallet_id) === String(wallet.id) &&
              String(existingReq.action_type || '').toUpperCase() === 'MANUAL_CREDIT' &&
              String(existingReq.transaction_type || '').toUpperCase() === config.transactionType &&
              String(existingReq.funding_source_type || '').toUpperCase() === config.fundingSourceType &&
              Number(existingReq.is_withdrawable) === (config.isWithdrawable ? 1 : 0) &&
              Number(existingReq.amount) === amount &&
              String(existingReq.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() === walletCurrency &&
              String(existingReq.funding_classification || '').toUpperCase() === classification &&
              (existingReq.external_reference ? String(existingReq.external_reference).trim() : null) ===
                (externalReference || null) &&
              String(existingReq.reason || '') === reason &&
              Boolean(existingReq.idempotency_payload_hash) &&
              timingSafeEqualHex(existingReq.idempotency_payload_hash, payloadHash);
            if (!ownerMatch || !payloadMatch) {
              throw buildIdempotencyConflictError();
            }
            return { idempotentReplay: true, adjReq: existingReq };
          }

          const reqId = generateId('wadj');
          const reqRef = generateTxReference('WADJ');
          await trx.execute(
            `INSERT INTO wallet_adjustment_requests (
              id, request_reference, wallet_id, user_id, action_type, transaction_type,
              funding_classification, funding_source_type, amount, currency, is_withdrawable,
              reason, external_reference, status, requires_dual_approval, threshold_rwf, requested_by, idempotency_key, idempotency_payload_hash
            )
            VALUES (?, ?, ?, ?, 'MANUAL_CREDIT', ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL', ?, ?, ?, ?, ?)`,
            [
              reqId,
              reqRef,
              wallet.id,
              userId,
              config.transactionType,
              classification,
              config.fundingSourceType,
              amount,
              walletCurrency,
              config.isWithdrawable ? 1 : 0,
              reason,
              externalReference || null,
              creditRequiresDualApproval ? 1 : 0,
              governance.dualApprovalThresholdRwf,
              req.user.id,
              idempRaw,
              payloadHash,
            ]
          );

          const adjReq = await trx.queryOne<any>('SELECT * FROM wallet_adjustment_requests WHERE id = ?', [reqId]);
          return { idempotentReplay: false, adjReq };
        });

        if (queued.idempotentReplay) {
          const replayRequiresDual = Number(queued.adjReq?.requires_dual_approval ?? 1) !== 0;
          return res.status(200).json({
            success: true,
            requiresDualApproval: replayRequiresDual,
            superAdminApprovalRequired: true,
            approvalMode: replayRequiresDual ? 'DUAL' : 'SINGLE',
            queuedForApproval: true,
            idempotentReplay: true,
            adjustmentRequest: {
              ...queued.adjReq,
              requires_super_admin_approval: 1,
            },
            wallet,
            message: `Credit request ${queued.adjReq.request_reference} already queued for approval exclusively by an active Super Administrator.`,
          });
        }

        await logAudit(
          req.user.id,
          creditRequiresDualApproval
            ? 'ADMIN_WALLET_TOPUP_QUEUED_DUAL_APPROVAL'
            : 'ADMIN_WALLET_TOPUP_QUEUED_SINGLE_APPROVAL',
          'WALLET_ADJUSTMENT_REQUEST',
          queued.adjReq.id,
          {
            userId,
            amount,
            currency: walletCurrency,
            classification,
            approvalMode: governance.creditApprovalMode,
            requiresDualApproval: creditRequiresDualApproval,
            superAdminApprovalRequired: true,
            thresholdRwf: governance.dualApprovalThresholdRwf,
          }
        );

        return res.status(202).json({
          success: true,
          requiresDualApproval: creditRequiresDualApproval,
          superAdminApprovalRequired: true,
          approvalMode: governance.creditApprovalMode,
          queuedForApproval: true,
          adjustmentRequest: {
            ...queued.adjReq,
            requires_super_admin_approval: 1,
          },
          wallet,
          message: creditRequiresDualApproval
            ? `Manual wallet credit (${formatCurrency(amount, walletCurrency)}) queued (${queued.adjReq.request_reference}) for approval exclusively by an active Super Administrator.`
            : `Manual wallet credit (${formatCurrency(amount, walletCurrency)}) queued (${queued.adjReq.request_reference}) for single-administrator approval exclusively by an independent active Super Administrator.`,
        });
      } catch (err: any) {
        res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
      }
    }
  );

  router.post(
    '/admin/wallets/:userId/debit',
    requirePermission('wallets.debit'),
    sensitiveRateLimiter,
    async (req: any, res: Response) => {
      if (req.user?.isDemo) {
        return res.status(403).json({ error: 'Demo administrator accounts cannot debit real member wallets.' });
      }
      try {
        const userId = req.params.userId;
        if (userId === req.user.id) {
          return res.status(403).json({
            error: 'Separation of Duties Violation: Administrators cannot post manual debits on their own wallet.',
          });
        }
        const targetUsr = await db.queryOne<any>('SELECT is_demo FROM users WHERE id = ?', [userId]);
        if (Number(targetUsr?.is_demo) === 1) {
          return res.status(403).json({ error: 'Cannot post live wallet debits against an isolated demo account.' });
        }
        const amount = assertPositiveIntRwf(req.body?.amount, 'Debit amount');
        const adjustmentType = String(req.body?.adjustmentType || 'MANUAL_DEBIT').trim().toUpperCase();
        const reason = normalizeRwfText(req.body?.reason, 500);
        const externalReference = normalizeRwfText(req.body?.externalReference, 120);

        if (!['MANUAL_DEBIT', 'CORRECTION_DEBIT', 'PROMOTIONAL_DEBIT'].includes(adjustmentType)) {
          return res.status(400).json({
            error: "adjustmentType must be 'MANUAL_DEBIT', 'CORRECTION_DEBIT', or 'PROMOTIONAL_DEBIT'.",
          });
        }
        if (reason.length < 5) {
          return res.status(400).json({ error: 'A clear explanation (minimum 5 characters) is mandatory for manual debits.' });
        }

        if (req.body?.currency !== undefined) {
          assertOperationalCurrency(req.body.currency, 'manual wallet debit');
        }
        const wallet = await db.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [userId]);
        if (!wallet) {
          return res.status(404).json({ error: 'Member wallet not found.' });
        }
        const walletCurrency =
          String(wallet.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() ||
          MARKET_CONFIG.primaryCurrency;
        if (walletCurrency !== MARKET_CONFIG.primaryCurrency) {
          return res.status(409).json({
            error: `Legacy ${walletCurrency} wallet is read-only for audit and cannot be debited operationally without an approved migration process.`,
            code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED',
          });
        }

        const isPromo = adjustmentType === 'PROMOTIONAL_DEBIT';
        if (String(wallet.status || 'ACTIVE').toUpperCase() === 'FROZEN') {
          return res.status(403).json({
            error: `Wallet is currently FROZEN (${wallet.freeze_reason || 'compliance review'}). Manual debits are blocked.`,
            code: 'WALLET_FROZEN',
          });
        }

        const governance = await getWalletGovernanceConfig();
        const idempRaw = resolveRequestIdempotencyKey({
          headerValue: req.headers['idempotency-key'],
          bodyValue: req.body?.idempotencyKey,
          fallbackPrefix: 'debit_idem',
          generateId,
        });
        const requiresDualApproval = amount > governance.dualApprovalThresholdUsdCents;
        const operationType = requiresDualApproval ? 'ADMIN_WALLET_DEBIT_ADJUSTMENT' : 'ADMIN_WALLET_DEBIT';
        const payloadHash = computeCanonicalPayloadHash({
          ownerId: String(userId),
          operationType,
          walletId: String(wallet.id),
          amount,
          currency: walletCurrency,
          adjustmentType,
          externalReference: externalReference || null,
          reason,
        });

        const preExistingKey = await db.queryOne<any>(
          'SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ? LIMIT 1',
          [idempRaw]
        );
        if (preExistingKey) {
          const sameOwner = String(preExistingKey.owner_id) === String(userId);
          const sameOp = String(preExistingKey.operation_type || '').toUpperCase() === operationType;
          const sameAmt = Number(preExistingKey.amount) === amount;
          const sameCur = String(preExistingKey.currency || '').toUpperCase() === walletCurrency;
          const sameHash = timingSafeEqualHex(preExistingKey.payload_hash, payloadHash);
          if (!sameOwner || !sameOp || !sameAmt || !sameCur || !sameHash) {
            return res.status(409).json({
              error: 'Idempotency key conflict: key is already bound to a different owner, operation, or request payload.',
              code: 'IDEMPOTENCY_KEY_CONFLICT',
            });
          }
        }

        const availableBucket = isPromo ? Number(wallet.promotional_balance || 0) : Number(wallet.available_balance || 0);
        if (!preExistingKey && availableBucket < amount) {
          return res.status(400).json({
            error: `Debit rejected: insufficient ${isPromo ? 'promotional' : 'withdrawable'} balance (${formatCurrency(availableBucket, walletCurrency)} available vs ${formatCurrency(amount, walletCurrency)} requested).`,
          });
        }

        if (requiresDualApproval) {
          const queued = await db.transaction(async (trx) => {
            const nowSql = toSqlDateTime();
            const existingKeyRecord = await trx.queryOne<any>(
              'SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
              [idempRaw]
            );
            if (!existingKeyRecord) {
              const legacyReq = await trx.queryOne<any>(
                'SELECT * FROM wallet_adjustment_requests WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
                [idempRaw]
              );
              if (legacyReq) {
                const ownerMatch = String(legacyReq.user_id) === String(userId);
                const expectedAdjTxType = isPromo
                  ? 'PROMOTIONAL_DEBIT'
                  : adjustmentType === 'CORRECTION_DEBIT'
                    ? 'CORRECTION_ADJUSTMENT'
                    : 'MANUAL_DEBIT';
                const payloadMatch =
                  String(legacyReq.wallet_id) === String(wallet.id) &&
                  String(legacyReq.action_type || '').toUpperCase() === 'MANUAL_DEBIT' &&
                  String(legacyReq.transaction_type || '').toUpperCase() === expectedAdjTxType &&
                  String(legacyReq.funding_source_type || '').toUpperCase() === 'ADMIN_CONTROL' &&
                  Number(legacyReq.is_withdrawable) === (isPromo ? 0 : 1) &&
                  Number(legacyReq.amount) === amount &&
                  String(legacyReq.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() === walletCurrency &&
                  String(legacyReq.funding_classification || '').toUpperCase() === adjustmentType &&
                  (legacyReq.external_reference ? String(legacyReq.external_reference).trim() : null) ===
                    (externalReference || null) &&
                  String(legacyReq.reason || '') === reason &&
                  (!legacyReq.idempotency_payload_hash ||
                    timingSafeEqualHex(legacyReq.idempotency_payload_hash, payloadHash));
                if (!ownerMatch || !payloadMatch) {
                  throw buildIdempotencyConflictError();
                }
                return { idempotentReplay: true, adjReq: legacyReq };
              }
            }

            const { claimed } = await claimOrVerifyIdempotencyKeyInTrx(trx, {
              idempotencyKey: idempRaw,
              ownerId: String(userId),
              operationType,
              amount,
              currency: walletCurrency,
              referenceType: 'WALLET_ADJUSTMENT_REQUEST',
              referenceId: wallet.id,
              payloadHash,
              createdAt: nowSql,
            });

            const existingReq = await trx.queryOne<any>(
              'SELECT * FROM wallet_adjustment_requests WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
              [idempRaw]
            );
            if (!claimed || existingReq) {
              const ownerMatch = existingReq && String(existingReq.user_id) === String(userId);
              const expectedAdjTxType = isPromo
                ? 'PROMOTIONAL_DEBIT'
                : adjustmentType === 'CORRECTION_DEBIT'
                  ? 'CORRECTION_ADJUSTMENT'
                  : 'MANUAL_DEBIT';
              const payloadMatch =
                existingReq &&
                String(existingReq.wallet_id) === String(wallet.id) &&
                String(existingReq.action_type || '').toUpperCase() === 'MANUAL_DEBIT' &&
                String(existingReq.transaction_type || '').toUpperCase() === expectedAdjTxType &&
                String(existingReq.funding_source_type || '').toUpperCase() === 'ADMIN_CONTROL' &&
                Number(existingReq.is_withdrawable) === (isPromo ? 0 : 1) &&
                Number(existingReq.amount) === amount &&
                String(existingReq.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() === walletCurrency &&
                String(existingReq.funding_classification || '').toUpperCase() === adjustmentType &&
                (existingReq.external_reference ? String(existingReq.external_reference).trim() : null) ===
                  (externalReference || null) &&
                String(existingReq.reason || '') === reason &&
                Boolean(existingReq.idempotency_payload_hash) &&
                timingSafeEqualHex(existingReq.idempotency_payload_hash, payloadHash);
              if (!ownerMatch || !payloadMatch) {
                throw buildIdempotencyConflictError();
              }
              return { idempotentReplay: true, adjReq: existingReq };
            }

            const reqId = generateId('wadj');
            const reqRef = generateTxReference('WADJ');
            await trx.execute(
              `INSERT INTO wallet_adjustment_requests (
                id, request_reference, wallet_id, user_id, action_type, transaction_type,
                funding_classification, funding_source_type, amount, currency, is_withdrawable,
                reason, external_reference, status, requires_dual_approval, threshold_rwf, requested_by, idempotency_key, idempotency_payload_hash
              )
              VALUES (?, ?, ?, ?, 'MANUAL_DEBIT', ?, ?, 'ADMIN_CONTROL', ?, ?, ?, ?, ?, 'PENDING_APPROVAL', 1, ?, ?, ?, ?)`,
              [
                reqId,
                reqRef,
                wallet.id,
                userId,
                isPromo ? 'PROMOTIONAL_DEBIT' : adjustmentType === 'CORRECTION_DEBIT' ? 'CORRECTION_ADJUSTMENT' : 'MANUAL_DEBIT',
                adjustmentType,
                amount,
                walletCurrency,
                isPromo ? 0 : 1,
                reason,
                externalReference || null,
                governance.dualApprovalThresholdRwf,
                req.user.id,
                idempRaw,
                payloadHash,
              ]
            );
            const adjReq = await trx.queryOne<any>('SELECT * FROM wallet_adjustment_requests WHERE id = ?', [reqId]);
            return { idempotentReplay: false, adjReq };
          });

          if (queued.idempotentReplay) {
            return res.status(200).json({
              success: true,
              requiresDualApproval: true,
              idempotentReplay: true,
              adjustmentRequest: queued.adjReq,
              wallet,
              message: `Debit request ${queued.adjReq.request_reference} already queued for secondary admin approval.`,
            });
          }

          await logAudit(req.user.id, 'ADMIN_WALLET_DEBIT_QUEUED_DUAL_APPROVAL', 'WALLET_ADJUSTMENT_REQUEST', queued.adjReq.id, {
            userId,
            amount,
            currency: walletCurrency,
            adjustmentType,
          });
          return res.status(202).json({
            success: true,
            requiresDualApproval: true,
            adjustmentRequest: queued.adjReq,
            wallet,
            message: `Debit exceeds the ${formatCurrency(governance.dualApprovalThresholdRwf, walletCurrency)} threshold. Queued (${queued.adjReq.request_reference}) for secondary admin approval.`,
          });
        }

        const posted = await db.transaction(async (trx) => {
          const nowSql = toSqlDateTime();
          const txIdempKey = `DEBIT-${idempRaw}`;
          const existingKeyRecord = await trx.queryOne<any>(
            'SELECT idempotency_key FROM financial_idempotency_keys WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
            [idempRaw]
          );
          const existingDirectTx = await trx.queryOne<any>(
            'SELECT id FROM wallet_transactions WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
            [txIdempKey]
          );
          if (existingKeyRecord) {
            const { claimed } = await claimOrVerifyIdempotencyKeyInTrx(trx, {
              idempotencyKey: idempRaw,
              ownerId: String(userId),
              operationType,
              amount,
              currency: walletCurrency,
              referenceType: 'ADMIN_MANUAL_DEBIT',
              referenceId: externalReference || wallet.id,
              payloadHash,
              createdAt: nowSql,
            });
            if (claimed || !existingDirectTx) {
              throw buildIdempotencyConflictError();
            }
          } else if (!existingDirectTx) {
            const { claimed } = await claimOrVerifyIdempotencyKeyInTrx(trx, {
              idempotencyKey: idempRaw,
              ownerId: String(userId),
              operationType,
              amount,
              currency: walletCurrency,
              referenceType: 'ADMIN_MANUAL_DEBIT',
              referenceId: externalReference || wallet.id,
              payloadHash,
              createdAt: nowSql,
            });
            if (!claimed) {
              throw buildIdempotencyConflictError();
            }
          }

          return applyWalletTransactionInTrx(trx, {
            userId,
            transactionType:
              isPromo ? 'PROMOTIONAL_DEBIT' : adjustmentType === 'CORRECTION_DEBIT' ? 'CORRECTION_ADJUSTMENT' : 'MANUAL_DEBIT',
            transactionCategory: adjustmentType,
            direction: 'DEBIT',
            amount,
            currency: walletCurrency,
            bucketTarget: isPromo ? 'PROMOTIONAL' : 'AVAILABLE',
            status: 'COMPLETED',
            referenceType: 'ADMIN_MANUAL_DEBIT',
            referenceId: externalReference || idempRaw,
            fundingSourceType: 'ADMIN_CONTROL',
            fundingClassification: adjustmentType,
            isWithdrawable: !isPromo,
            actorId: req.user.id,
            description: `Administrative debit (${adjustmentType}): ${reason}`,
            reason,
            externalReference: externalReference || null,
            idempotencyKey: txIdempKey,
          });
        });

        await logAudit(req.user.id, 'ADMIN_WALLET_DEBIT_POSTED', 'WALLET_TRANSACTION', posted.transaction.id, {
          userId,
          amount,
          currency: walletCurrency,
          adjustmentType,
          reason,
        });

        res.status(posted.idempotentReplay ? 200 : 201).json({
          success: true,
          requiresDualApproval: false,
          idempotentReplay: posted.idempotentReplay,
          transaction: posted.transaction,
          wallet: posted.wallet,
          message: `Administrative debit of ${formatCurrency(amount, walletCurrency)} posted. Ref: ${posted.transaction.transaction_reference}`,
        });
      } catch (err: any) {
        res.status(err.statusCode || 500).json({ error: err.message, code: err.code });
      }
    }
  );

  router.post(
    '/admin/wallets/:userId/reverse',
    requireAnyPermission(['wallets.debit', 'wallets.approve']),
    sensitiveRateLimiter,
    async (req: any, res: Response) => {
      if (req.user?.isDemo) {
        return res.status(403).json({ error: 'Demo administrator accounts cannot reverse real wallet transactions.' });
      }
      try {
        const userId = req.params.userId;
        if (userId === req.user.id) {
          return res.status(403).json({
            error: 'Separation of Duties Violation: Administrators cannot reverse transactions on their own wallet.',
          });
        }
        const targetUsr = await db.queryOne<any>('SELECT is_demo FROM users WHERE id = ?', [userId]);
        if (Number(targetUsr?.is_demo) === 1) {
          return res.status(403).json({ error: 'Cannot reverse real ledger transactions on an isolated demo account.' });
        }
        const targetTxId = normalizeRwfText(req.body?.transactionId, 64);
        const reason = normalizeRwfText(req.body?.reason, 500);

        if (!targetTxId) {
          return res.status(400).json({ error: 'target transactionId is required for a compensating reversal.' });
        }
        if (reason.length < 5) {
          return res.status(400).json({ error: 'A clear reversal justification (minimum 5 characters) is required.' });
        }

        const origTx = await db.queryOne<any>(
          'SELECT * FROM wallet_transactions WHERE (id = ? OR transaction_reference = ?) AND user_id = ?',
          [targetTxId, targetTxId, userId]
        );
        if (!origTx) {
          return res.status(404).json({ error: 'Original ledger transaction not found for this member.' });
        }
        if (origTx.transaction_type === 'COMPENSATING_REVERSAL') {
          return res.status(400).json({ error: 'Cannot reverse a compensating reversal transaction.' });
        }

        const existingReversal = await db.queryOne<any>(
          'SELECT id, transaction_reference FROM wallet_transactions WHERE reversed_transaction_id = ? LIMIT 1',
          [origTx.id]
        );
        if (existingReversal) {
          return res.status(409).json({
            error: `Transaction has already been reversed by ${existingReversal.transaction_reference || existingReversal.id}.`,
          });
        }

        const pendingReversalReq = await db.queryOne<any>(
          "SELECT id, request_reference FROM wallet_adjustment_requests WHERE target_transaction_id = ? AND status = 'PENDING_APPROVAL' LIMIT 1",
          [origTx.id]
        );
        if (pendingReversalReq) {
          return res.status(409).json({
            error: `A pending dual-approval reversal request (${pendingReversalReq.request_reference}) already exists for this transaction.`,
          });
        }

        const availDelta = Number(origTx.balance_after || 0) - Number(origTx.balance_before || 0);
        let isPromo = origTx.transaction_type === 'PROMOTIONAL_CREDIT' || origTx.transaction_type === 'PROMOTIONAL_DEBIT';
        let promoDelta = 0;
        if (origTx.metadata_json) {
          try {
            const m = typeof origTx.metadata_json === 'string' ? JSON.parse(origTx.metadata_json) : origTx.metadata_json;
            if (typeof m?.promoDelta === 'number' && m.promoDelta !== 0) {
              isPromo = true;
              promoDelta = m.promoDelta;
            }
          } catch {
            // ignore
          }
        }

        const effectiveDelta = isPromo ? promoDelta : availDelta;
        if (effectiveDelta === 0) {
          return res.status(400).json({
            error: `Transaction '${origTx.transaction_type}' has zero net wallet balance movement and cannot be reversed here.`,
          });
        }

        const reversalAmount = Math.abs(effectiveDelta);
        const reverseDirection: 'CREDIT' | 'DEBIT' = effectiveDelta > 0 ? 'DEBIT' : 'CREDIT';
        const governance = await getWalletGovernanceConfig();

        const wallet = await db.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [userId]);
        if (!wallet) {
          return res.status(404).json({ error: 'Member wallet not found.' });
        }
        const walletCurrency = String(origTx.currency || wallet.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() || MARKET_CONFIG.primaryCurrency;

        if (reverseDirection === 'DEBIT') {
          const checkBal = isPromo ? Number(wallet.promotional_balance || 0) : Number(wallet.available_balance || 0);
          if (checkBal < reversalAmount) {
            return res.status(400).json({
              error: `Cannot reverse credit of ${formatCurrency(reversalAmount, walletCurrency)}: current balance is only ${formatCurrency(checkBal, walletCurrency)} (would result in negative balance).`,
            });
          }
        }

        const requiresDualApproval =
          governance.reversalRequiresDualApproval || reversalAmount > governance.dualApprovalThresholdRwf;

        if (requiresDualApproval) {
          const revIdempKey = `REQ-REV-${origTx.id}`;
          const revPayloadHash = computeCanonicalPayloadHash({
            ownerId: String(userId),
            operationType: 'ADMIN_WALLET_REVERSAL_QUEUE',
            walletId: String(wallet.id),
            targetTransactionId: String(origTx.id),
            amount: reversalAmount,
            currency: walletCurrency,
            isWithdrawable: isPromo ? 0 : 1,
            reason,
          });
          const adjReq = await db.transaction(async (trx) => {
            const nowSql = toSqlDateTime();
            const existingKey = await trx.queryOne<any>(
              'SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
              [revIdempKey]
            );
            const existingRevReq = await trx.queryOne<any>(
              'SELECT * FROM wallet_adjustment_requests WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
              [revIdempKey]
            );
            if (!existingKey && existingRevReq) {
              throw Object.assign(
                new Error(
                  `A dual-approval reversal request (${existingRevReq.request_reference}) already exists for this transaction.`
                ),
                { statusCode: 409 }
              );
            }
            const { claimed } = await claimOrVerifyIdempotencyKeyInTrx(trx, {
              idempotencyKey: revIdempKey,
              ownerId: String(userId),
              operationType: 'ADMIN_WALLET_REVERSAL_QUEUE',
              amount: reversalAmount,
              currency: walletCurrency,
              referenceType: 'WALLET_TRANSACTION',
              referenceId: String(origTx.id),
              payloadHash: revPayloadHash,
              createdAt: nowSql,
            });
            if (!claimed || existingRevReq) {
              throw buildIdempotencyConflictError();
            }

            const reqId = generateId('wadj');
            const reqRef = generateTxReference('WREV');
            await trx.execute(
              `INSERT INTO wallet_adjustment_requests (
                id, request_reference, wallet_id, user_id, action_type, transaction_type,
                funding_classification, funding_source_type, amount, currency, is_withdrawable,
                reason, external_reference, target_transaction_id, status, requires_dual_approval, threshold_rwf, requested_by, idempotency_key, idempotency_payload_hash
              )
              VALUES (?, ?, ?, ?, 'COMPENSATING_REVERSAL', 'COMPENSATING_REVERSAL', 'COMPENSATING_REVERSAL', ?, ?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL', 1, ?, ?, ?, ?)`,
              [
                reqId,
                reqRef,
                wallet.id,
                userId,
                origTx.funding_source_type || 'ADMIN_CONTROL',
                reversalAmount,
                walletCurrency,
                isPromo ? 0 : 1,
                reason,
                origTx.transaction_reference || origTx.id,
                origTx.id,
                governance.dualApprovalThresholdRwf,
                req.user.id,
                revIdempKey,
                revPayloadHash,
              ]
            );

            return trx.queryOne<any>('SELECT * FROM wallet_adjustment_requests WHERE id = ?', [reqId]);
          });

          await logAudit(req.user.id, 'ADMIN_WALLET_REVERSAL_QUEUED', 'WALLET_ADJUSTMENT_REQUEST', adjReq.id, {
            userId,
            targetTransactionId: origTx.id,
            amount: reversalAmount,
            currency: walletCurrency,
            reason,
          });

          return res.status(202).json({
            success: true,
            requiresDualApproval: true,
            adjustmentRequest: adjReq,
            wallet,
            message: `Compensating reversal queued (${adjReq.request_reference}) for mandatory secondary administrator approval.`,
          });
        }

        const posted = await db.transaction(async (trx) => {
          return applyWalletTransactionInTrx(trx, {
            userId,
            transactionType: isPromo && reverseDirection === 'DEBIT' ? 'PROMOTIONAL_DEBIT' : 'COMPENSATING_REVERSAL',
            transactionCategory: 'COMPENSATING_REVERSAL',
            direction: reverseDirection,
            amount: reversalAmount,
            currency: walletCurrency,
            bucketTarget: isPromo ? 'PROMOTIONAL' : 'AVAILABLE',
            status: 'REVERSED',
            referenceType: 'TRANSACTION_REVERSAL',
            referenceId: origTx.id,
            fundingSourceType: origTx.funding_source_type || 'ADMIN_CONTROL',
            fundingClassification: 'COMPENSATING_REVERSAL',
            isWithdrawable: !isPromo,
            actorId: req.user.id,
            description: `Compensating reversal for ${origTx.transaction_reference || origTx.id}: ${reason}`,
            reason,
            externalReference: origTx.transaction_reference || origTx.id,
            reversedTransactionId: origTx.id,
            idempotencyKey: `REV-${origTx.id}`,
          });
        });

        await logAudit(req.user.id, 'ADMIN_WALLET_REVERSAL_POSTED', 'WALLET_TRANSACTION', posted.transaction.id, {
          userId,
          targetTransactionId: origTx.id,
          amount: reversalAmount,
          reason,
        });

        res.status(201).json({
          success: true,
          requiresDualApproval: false,
          transaction: posted.transaction,
          wallet: posted.wallet,
          message: `Compensating reversal posted (${posted.transaction.transaction_reference}). Original transaction preserved immutably.`,
        });
      } catch (err: any) {
        res.status(err.statusCode || 500).json({ error: err.message });
      }
    }
  );

  router.post(
    '/admin/wallets/:userId/freeze',
    requirePermission('wallets.freeze'),
    sensitiveRateLimiter,
    async (req: any, res: Response) => {
      if (req.user?.isDemo) {
        return res.status(403).json({ error: 'Demo administrator accounts cannot freeze real wallets.' });
      }
      try {
        const userId = req.params.userId;
        const reason = normalizeRwfText(req.body?.reason, 500);
        if (reason.length < 5) {
          return res.status(400).json({ error: 'A clear compliance reason (minimum 5 characters) is required to freeze a wallet.' });
        }

        const result = await db.transaction(async (trx) => {
          const wallet = await trx.queryOne<any>('SELECT * FROM wallets WHERE user_id = ? FOR UPDATE', [userId]);
          if (!wallet) {
            throw Object.assign(new Error('Member wallet not found.'), { statusCode: 404 });
          }
          if (String(wallet.status || 'ACTIVE').toUpperCase() === 'FROZEN') {
            throw Object.assign(new Error('Wallet is already frozen.'), { statusCode: 409 });
          }

          const nowSql = toSqlDateTime();
          await trx.execute(
            `UPDATE wallets
             SET status = 'FROZEN', freeze_reason = ?, frozen_by = ?, frozen_at = ?, updated_by = ?, updated_at = ?
             WHERE id = ?`,
            [reason, req.user.id, nowSql, req.user.id, nowSql, wallet.id]
          );

          await trx.execute(
            `INSERT INTO wallet_freeze_history (id, wallet_id, user_id, action, reason, actor_id, created_at)
             VALUES (?, ?, ?, 'FREEZE', ?, ?, ?)`,
            [generateId('wfh'), wallet.id, userId, reason, req.user.id, nowSql]
          );

          await trx.execute(
            `INSERT INTO notifications (id, user_id, title, message, type)
             VALUES (?, ?, 'Wallet Temporarily Frozen', ?, 'WARNING')`,
            [
              generateId('notif'),
              userId,
              `Your wallet withdrawals and debits have been paused pending review. Reason: ${reason}. Historical statements remain accessible.`,
            ]
          );

          return trx.queryOne<any>('SELECT * FROM wallets WHERE id = ?', [wallet.id]);
        });

        await logAudit(req.user.id, 'ADMIN_WALLET_FROZEN', 'WALLET', result.id, { userId, reason });

        res.json({
          success: true,
          wallet: result,
          message: 'Member wallet has been frozen. Withdrawals, disbursements, and debits are blocked.',
        });
      } catch (err: any) {
        res.status(err.statusCode || 500).json({ error: err.message });
      }
    }
  );

  router.post(
    '/admin/wallets/:userId/unfreeze',
    requirePermission('wallets.unfreeze'),
    sensitiveRateLimiter,
    async (req: any, res: Response) => {
      if (req.user?.isDemo) {
        return res.status(403).json({ error: 'Demo administrator accounts cannot unfreeze real wallets.' });
      }
      try {
        const userId = req.params.userId;
        const reason = normalizeRwfText(req.body?.reason, 500);
        if (reason.length < 5) {
          return res.status(400).json({ error: 'A clear audit reason (minimum 5 characters) is required to unfreeze a wallet.' });
        }

        const result = await db.transaction(async (trx) => {
          const wallet = await trx.queryOne<any>('SELECT * FROM wallets WHERE user_id = ? FOR UPDATE', [userId]);
          if (!wallet) {
            throw Object.assign(new Error('Member wallet not found.'), { statusCode: 404 });
          }
          if (String(wallet.status || 'ACTIVE').toUpperCase() !== 'FROZEN') {
            throw Object.assign(new Error('Wallet is already active (not frozen).'), { statusCode: 409 });
          }

          const nowSql = toSqlDateTime();
          await trx.execute(
            `UPDATE wallets
             SET status = 'ACTIVE', unfrozen_by = ?, unfrozen_at = ?, updated_by = ?, updated_at = ?
             WHERE id = ?`,
            [req.user.id, nowSql, req.user.id, nowSql, wallet.id]
          );

          await trx.execute(
            `INSERT INTO wallet_freeze_history (id, wallet_id, user_id, action, reason, actor_id, created_at)
             VALUES (?, ?, ?, 'UNFREEZE', ?, ?, ?)`,
            [generateId('wfh'), wallet.id, userId, reason, req.user.id, nowSql]
          );

          await trx.execute(
            `INSERT INTO notifications (id, user_id, title, message, type)
             VALUES (?, ?, 'Wallet Reactivated', ?, 'SUCCESS')`,
            [
              generateId('notif'),
              userId,
              `Your AURUM wallet has been unfrozen and restored to ACTIVE status. Note: ${reason}`,
            ]
          );

          return trx.queryOne<any>('SELECT * FROM wallets WHERE id = ?', [wallet.id]);
        });

        await logAudit(req.user.id, 'ADMIN_WALLET_UNFROZEN', 'WALLET', result.id, { userId, reason });

        res.json({
          success: true,
          wallet: result,
          message: 'Member wallet unfrozen and restored to ACTIVE status.',
        });
      } catch (err: any) {
        res.status(err.statusCode || 500).json({ error: err.message });
      }
    }
  );

  return router;
}

function txLabel(code: string): string {
  return String(code || '').replace(/_/g, ' ');
}
