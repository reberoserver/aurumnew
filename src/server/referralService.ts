/**
 * AURUM — Phase 3: Secure One-Level Referral Programme Service
 *
 * Architectural Guarantees:
 * - Strictly ONE-LEVEL only (direct referrer -> referred user; zero multi-level cascades)
 * - Supports both active AURUM members (ROLE_MEMBER) and verified external business/individual clients (ROLE_CLIENT)
 * - Unverified / pending / rejected / suspended clients are blocked from active referral codes/links
 * - Self-referral & duplicate attribution prohibited and immutable after registration
 * - Abuse & duplicate-account heuristics (IP burst, device fingerprint, email alias, phone/ID similarity)
 * - Never rewards on registration or membership payment alone; qualifies ONLY after QA task approval
 * - Strictly isolated marketing budget ledger (`referral_marketing_accounts` + `referral_marketing_transactions`)
 *   and `referral_rewards` — never touches member task `wallets`, `client_funding_accounts`,
 *   `company_funds`, or `membership_payments`
 */

import crypto from 'node:crypto';
import express, { Request, Response } from 'express';
import {
  db,
  IDatabaseClient,
  IDatabaseExecutor,
  generateId,
  logAudit,
  toSqlDateTime,
} from './db.ts';
import { applyWalletTransactionInTrx, generateTxReference, getWalletGovernanceConfig } from './walletService.ts';
import {
  MARKET_CONFIG,
  DEFAULT_REFERRAL_MIN_TASK_REWARD_USD_CENTS,
  formatCurrency,
  assertOperationalCurrency,
  isOperationalCurrency,
} from '../config/market.ts';
import { requireAnyPermission, requirePermission } from './rbacService.ts';
import { localizeCampaignRow, resolveRequestLang } from './i18n.ts';
import {
  buildIdempotencyConflictError,
  canonicalizeJson,
  claimOrVerifyIdempotencyKeyInTrx,
  computeCanonicalPayloadHash,
  resolveRequestIdempotencyKey,
  timingSafeEqualHex,
} from './idempotency.ts';

export const PURCHASE_COMMISSION_RATE = 0.10;
export const PURCHASE_COMMISSION_RATE_BPS = 1000;

export type ReferralOwnerType = 'MEMBER' | 'CLIENT';
export type ReferralStatus =
  | 'REGISTERED'
  | 'QUALIFYING_TASK_COMPLETED'
  | 'PENDING_BUDGET'
  | 'PENDING_ADMIN_REVIEW'
  | 'APPROVED'
  | 'PAID'
  | 'REJECTED'
  | 'FLAGGED';
export type ReferralRewardStatus =
  | 'PENDING_BUDGET'
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'PAID'
  | 'REJECTED';
export type CanonicalReferralStage =
  | 'PENDING_QUALIFICATION'
  | 'PENDING_BUDGET'
  | 'ELIGIBLE'
  | 'APPROVED_FOR_PAYMENT'
  | 'PAID'
  | 'REJECTED'
  | 'FLAGGED_FOR_REVIEW';
export type MarketingBudgetTxType =
  | 'BUDGET_ALLOCATION'
  | 'BUDGET_RECLAIM'
  | 'BONUS_RESERVATION'
  | 'BONUS_RELEASE'
  | 'BONUS_DISBURSEMENT'
  | 'ADMIN_ADJUSTMENT';

export const ALLOWED_MANUAL_PAYMENT_METHODS = [
  'BANK_TRANSFER',
  'USD_BANK_TRANSFER_MANUAL',
  'USD_MOBILE_MONEY_MANUAL',
  'MANUAL_TREASURY_USD',
  'PESAPAL_MANUAL',
  'MPESA_CD_MANUAL',
  'ORANGE_MONEY_CD_MANUAL',
  'AIRTEL_MONEY_CD_MANUAL',
  'CHEQUE',
  'INTERNAL_SETTLEMENT',
] as const;

export const ALLOWED_FRAUD_FLAG_STATUSES = [
  'OPEN',
  'UNDER_INVESTIGATION',
  'DISMISSED',
  'CONFIRMED',
  'CLEARED',
  'CONFIRMED_ABUSE',
] as const;

export type FraudFlagStatus = (typeof ALLOWED_FRAUD_FLAG_STATUSES)[number];

export function assertValidFraudFlagStatus(status: string): FraudFlagStatus {
  const normalized = String(status || '').trim().toUpperCase();
  if (!(ALLOWED_FRAUD_FLAG_STATUSES as readonly string[]).includes(normalized)) {
    throw Object.assign(
      new Error(`Invalid fraud_flags status '${status}'. Allowed: ${ALLOWED_FRAUD_FLAG_STATUSES.join(', ')}`),
      { statusCode: 400 }
    );
  }
  return normalized as FraudFlagStatus;
}

export function mapReferralWorkflowStage(status: string, isSuspicious?: number | boolean): CanonicalReferralStage {
  if (status === 'REJECTED') return 'REJECTED';
  if (status === 'PAID') return 'PAID';
  if (status === 'FLAGGED' || Number(isSuspicious || 0) === 1) return 'FLAGGED_FOR_REVIEW';
  if (status === 'APPROVED') return 'APPROVED_FOR_PAYMENT';
  if (status === 'PENDING_BUDGET') return 'PENDING_BUDGET';
  if (['PENDING_ADMIN_REVIEW', 'QUALIFYING_TASK_COMPLETED'].includes(status)) return 'ELIGIBLE';
  return 'PENDING_QUALIFICATION';
}

export const MARKETING_ACCOUNT_ID = 'ref_mkt_usd';
export const DEFAULT_CAMPAIGN_ID = 'ref_camp_usd_default';

const REF_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

function sanitizeText(val: unknown, maxLen: number = 500): string {
  if (typeof val !== 'string') return '';
  return val
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

export function normalizeReferralCode(raw: unknown): string {
  return sanitizeText(raw, 32).toUpperCase().replace(/\s+/g, '');
}

export function normalizeEmailForSimilarity(email: string): string {
  const clean = String(email || '').trim().toLowerCase();
  const atIdx = clean.indexOf('@');
  if (atIdx <= 0) return clean;
  let local = clean.slice(0, atIdx);
  const domain = clean.slice(atIdx + 1);
  const plusIdx = local.indexOf('+');
  if (plusIdx > 0) local = local.slice(0, plusIdx);
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    local = local.replace(/\./g, '');
  }
  return `${local}@${domain}`;
}

export function normalizePhoneForSimilarity(phone: string): string {
  const digits = String(phone || '').replace(/\D+/g, '');
  if (digits.length >= 9) {
    return digits.slice(-9);
  }
  return digits;
}

function isLoopbackIp(ip: string): boolean {
  const clean = String(ip || '').trim().toLowerCase();
  return (
    !clean ||
    clean === '127.0.0.1' ||
    clean === '::1' ||
    clean === '::ffff:127.0.0.1' ||
    clean === 'localhost'
  );
}

export function extractClientRequestMeta(req: Request): {
  ipAddress: string;
  userAgent: string;
  deviceFingerprint: string | null;
} {
  const xff = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim();
  const ipAddress = sanitizeText(xff || req.ip || '127.0.0.1', 45) || '127.0.0.1';
  const userAgent = sanitizeText(req.headers['user-agent'] || '', 500);
  const rawFp = req.body?.deviceFingerprint || req.headers['x-device-fingerprint'];
  const deviceFingerprint = sanitizeText(rawFp, 128) || null;
  return { ipAddress, userAgent, deviceFingerprint };
}

function generateShortReferralCode(): string {
  const bytes = crypto.randomBytes(8);
  let body = '';
  for (let i = 0; i < 8; i++) {
    body += REF_CODE_ALPHABET[bytes[i] % REF_CODE_ALPHABET.length];
  }
  return `AUR-${body}`;
}

function parseSqlDateMs(val: unknown): number | null {
  if (!val) return null;
  if (val instanceof Date) return val.getTime();
  const str = String(val).trim();
  if (!str) return null;
  const iso = str.includes('T') || str.endsWith('Z') ? str : `${str.replace(' ', 'T')}Z`;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : null;
}

export interface ReferralSchemaCapabilities {
  hasLegacyReferralColumns: boolean;
  hasLegacyCampaignColumns: boolean;
}

export async function getReferralSchemaCapabilities(
  executor: IDatabaseExecutor = db
): Promise<ReferralSchemaCapabilities> {
  try {
    const readCols = async (tableName: string): Promise<Set<string>> => {
      if (db.engine === 'mysql') {
        const rows = await executor.queryAll<{ column_name?: string; COLUMN_NAME?: string }>(
          `SELECT COLUMN_NAME AS column_name
           FROM INFORMATION_SCHEMA.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
          [tableName]
        );
        return new Set(
          rows.map((r) => String(r.column_name || r.COLUMN_NAME || '').toLowerCase()).filter(Boolean)
        );
      }
      const rows = await executor.queryAll<{ name: string }>(`PRAGMA table_info(${tableName})`);
      return new Set(rows.map((r) => String(r.name || '').toLowerCase()).filter(Boolean));
    };

    const [refCols, campCols] = await Promise.all([
      readCols('referrals'),
      readCols('referral_campaigns'),
    ]);

    return {
      hasLegacyReferralColumns:
        refCols.has('bonus_amount_rwf') && refCols.has('currency_review_status'),
      hasLegacyCampaignColumns:
        campCols.has('bonus_amount_rwf') &&
        campCols.has('min_qualifying_task_reward_rwf') &&
        campCols.has('currency_review_status'),
    };
  } catch {
    return {
      hasLegacyReferralColumns: false,
      hasLegacyCampaignColumns: false,
    };
  }
}

export function normalizeHistoricalReferralRow<T extends Record<string, any>>(row: T): T & {
  currency: string;
  currency_review_status: string | null;
  currency_review_notes: string | null;
  bonus_amount_rwf: number | null;
  is_legacy_non_usd: boolean;
  legacy_display_amount: number | null;
  legacy_display_currency: string | null;
  payout_eligible_usd: boolean;
} {
  const rowCurr = String(row.currency || '').trim().toUpperCase();
  const rewardCurr = String(row.reward_currency || '').trim().toUpperCase();
  const effectiveCurrency = rowCurr || rewardCurr || 'UNKNOWN';
  const dbReviewStatus = String(row.currency_review_status || '').trim().toUpperCase();
  const dbReviewNotes = row.currency_review_notes ? String(row.currency_review_notes) : null;

  const explicitRwfRaw =
    row.bonus_amount_rwf !== undefined && row.bonus_amount_rwf !== null
      ? Number(row.bonus_amount_rwf)
      : null;
  const rewardAmtRaw =
    row.reward_amount !== undefined && row.reward_amount !== null
      ? Number(row.reward_amount)
      : null;
  const usdCentsRaw =
    row.bonus_amount_usd_cents !== undefined && row.bonus_amount_usd_cents !== null
      ? Number(row.bonus_amount_usd_cents)
      : null;

  const isLegacyCurrency = ['RWF', 'CDF'].includes(effectiveCurrency);
  const isAmbiguousCurrency =
    !effectiveCurrency || ['UNKNOWN', 'REQUIRES_REVIEW'].includes(effectiveCurrency);
  const currencyConflict =
    Boolean(rowCurr && rewardCurr && rowCurr !== rewardCurr);

  let derivedReviewStatus: string | null = dbReviewStatus || null;
  if (!derivedReviewStatus) {
    if (currencyConflict) {
      derivedReviewStatus = 'CONFLICT_REQUIRES_REVIEW';
    } else if (isAmbiguousCurrency) {
      derivedReviewStatus = 'REQUIRES_REVIEW';
    } else if (isLegacyCurrency) {
      derivedReviewStatus = 'LEGACY_READ_ONLY';
    }
  }

  let legacyDisplayAmount: number | null = null;
  let legacyDisplayCurrency: string | null = null;

  if (isLegacyCurrency) {
    legacyDisplayCurrency = effectiveCurrency;
    if (explicitRwfRaw !== null && Number.isFinite(explicitRwfRaw) && explicitRwfRaw > 0) {
      legacyDisplayAmount = explicitRwfRaw;
    } else if (
      rewardAmtRaw !== null &&
      Number.isFinite(rewardAmtRaw) &&
      rewardAmtRaw > 0 &&
      (!rewardCurr || rewardCurr === effectiveCurrency)
    ) {
      legacyDisplayAmount = rewardAmtRaw;
    } else if (explicitRwfRaw !== null && Number.isFinite(explicitRwfRaw)) {
      legacyDisplayAmount = explicitRwfRaw;
    }
  } else if (isAmbiguousCurrency) {
    legacyDisplayCurrency = effectiveCurrency || 'UNKNOWN';
    if (explicitRwfRaw !== null && Number.isFinite(explicitRwfRaw) && explicitRwfRaw > 0) {
      legacyDisplayAmount = explicitRwfRaw;
    } else if (rewardAmtRaw !== null && Number.isFinite(rewardAmtRaw) && rewardAmtRaw > 0) {
      legacyDisplayAmount = rewardAmtRaw;
    }
  }

  const isLegacyNonUsd = isLegacyCurrency || isAmbiguousCurrency || currencyConflict;
  const payoutEligibleUsd =
    effectiveCurrency === 'USD' &&
    (!rewardCurr || rewardCurr === 'USD') &&
    !['REQUIRES_REVIEW', 'CONFLICT_REQUIRES_REVIEW', 'LEGACY_READ_ONLY'].includes(
      derivedReviewStatus || ''
    ) &&
    Number(usdCentsRaw ?? 0) > 0;

  return {
    ...row,
    currency: effectiveCurrency,
    currency_review_status: derivedReviewStatus,
    currency_review_notes: dbReviewNotes,
    bonus_amount_rwf: explicitRwfRaw,
    is_legacy_non_usd: isLegacyNonUsd,
    legacy_display_amount: legacyDisplayAmount,
    legacy_display_currency: legacyDisplayCurrency,
    payout_eligible_usd: payoutEligibleUsd,
  };
}

export async function attachArchivedReferralHistory(
  executor: IDatabaseExecutor,
  referral: Record<string, any>
): Promise<Record<string, any>> {
  if (!referral?.id) return referral;
  try {
    const archiveStates = await executor.queryAll<any>(
      `SELECT source_id FROM referral_legacy_history_archive
       WHERE source_table = '__ARCHIVE_STATE__'
         AND source_id IN ('V24_ARCHIVE_COMPLETE', 'V24_ARCHIVE_INCOMPLETE')`
    );
    const hasComplete = archiveStates.some((s) => String(s.source_id) === 'V24_ARCHIVE_COMPLETE');
    const hasIncomplete = archiveStates.some((s) => String(s.source_id) === 'V24_ARCHIVE_INCOMPLETE');
    if (!hasComplete || hasIncomplete) {
      throw Object.assign(
        new Error('Referral historical archive is not certified complete. Verify a pre-V24 backup before making payout decisions.'),
        { statusCode: 409, code: 'LEGACY_REFERRAL_ARCHIVE_INCOMPLETE' }
      );
    }

    const [archived, archivedCampaign] = await Promise.all([
      executor.queryOne<any>(
        `SELECT currency, currency_review_status, currency_review_notes, bonus_amount_rwf
         FROM referral_legacy_history_archive
         WHERE source_table = 'referrals' AND source_id = ? LIMIT 1`,
        [String(referral.id)]
      ),
      referral.campaign_id
        ? executor.queryOne<any>(
            `SELECT currency, currency_review_status, currency_review_notes,
                    bonus_amount_rwf, min_qualifying_task_reward_rwf
             FROM referral_legacy_history_archive
             WHERE source_table = 'referral_campaigns' AND source_id = ? LIMIT 1`,
            [String(referral.campaign_id)]
          )
        : Promise.resolve(null),
    ]);

    if (archived) {
      if (
        archived.currency !== null &&
        archived.currency !== undefined &&
        referral.currency !== null &&
        referral.currency !== undefined &&
        String(archived.currency) !== String(referral.currency)
      ) {
        throw Object.assign(
          new Error(
            `Conflicting historical currency between archive ('${archived.currency}') and referral '${referral.id}' ('${referral.currency}'). Manual reconciliation required.`
          ),
          { statusCode: 409, code: 'LEGACY_REFERRAL_ARCHIVE_CONFLICT' }
        );
      }
      for (const field of ['currency_review_status', 'currency_review_notes'] as const) {
        if (
          Object.prototype.hasOwnProperty.call(referral, field) &&
          referral[field] !== undefined &&
          archived[field] !== undefined &&
          (referral[field] === null ? null : String(referral[field])) !==
            (archived[field] === null ? null : String(archived[field]))
        ) {
          throw Object.assign(
            new Error(
              `Conflicting historical ${field} between archive and referral '${referral.id}'. Manual reconciliation required.`
            ),
            { statusCode: 409, code: 'LEGACY_REFERRAL_ARCHIVE_CONFLICT' }
          );
        }
      }
      if (
        Object.prototype.hasOwnProperty.call(referral, 'bonus_amount_rwf') &&
        referral.bonus_amount_rwf !== undefined &&
        archived.bonus_amount_rwf !== undefined &&
        (referral.bonus_amount_rwf === null ? null : Number(referral.bonus_amount_rwf)) !==
          (archived.bonus_amount_rwf === null ? null : Number(archived.bonus_amount_rwf))
      ) {
        throw Object.assign(
          new Error(
            `Conflicting historical bonus_amount_rwf between archive (${archived.bonus_amount_rwf}) and referral '${referral.id}' (${referral.bonus_amount_rwf}).`
          ),
          { statusCode: 409, code: 'LEGACY_REFERRAL_ARCHIVE_CONFLICT' }
        );
      }
    } else {
      const liveCurr = String(referral.currency || '').trim().toUpperCase();
      const campCurr = archivedCampaign?.currency
        ? String(archivedCampaign.currency).trim().toUpperCase()
        : null;
      const isCleanPostV24Usd =
        liveCurr === 'USD' &&
        referral.bonus_amount_usd_cents !== null &&
        referral.bonus_amount_usd_cents !== undefined &&
        (!campCurr || campCurr === 'USD');
      if (!isCleanPostV24Usd) {
        throw Object.assign(
          new Error(
            `Referral '${referral.id}' is missing from V24 historical archive and cannot be certified as post-V24 USD. Verify a pre-V24 backup before making payout decisions.`
          ),
          { statusCode: 409, code: 'LEGACY_REFERRAL_ARCHIVE_INCOMPLETE' }
        );
      }
    }

    return {
      ...referral,
      currency:
        archived && archived.currency !== undefined
          ? archived.currency ?? referral.currency ?? archivedCampaign?.currency ?? null
          : archivedCampaign?.currency ?? referral.currency,
      currency_review_status:
        archived && archived.currency_review_status !== undefined
          ? archived.currency_review_status ?? referral.currency_review_status ?? archivedCampaign?.currency_review_status ?? null
          : archivedCampaign?.currency_review_status ?? referral.currency_review_status,
      currency_review_notes:
        archived && archived.currency_review_notes !== undefined
          ? archived.currency_review_notes ?? referral.currency_review_notes ?? archivedCampaign?.currency_review_notes ?? null
          : archivedCampaign?.currency_review_notes ?? referral.currency_review_notes,
      bonus_amount_rwf:
        archived && archived.bonus_amount_rwf !== undefined
          ? archived.bonus_amount_rwf ?? referral.bonus_amount_rwf ?? archivedCampaign?.bonus_amount_rwf ?? null
          : archivedCampaign?.bonus_amount_rwf ?? referral.bonus_amount_rwf ?? null,
      min_qualifying_task_reward_rwf:
        archivedCampaign?.min_qualifying_task_reward_rwf ??
        referral.min_qualifying_task_reward_rwf ??
        null,
      legacy_history_archived: Boolean(archived || archivedCampaign),
    };
  } catch (err: any) {
    if (err?.statusCode === 409) {
      throw err;
    }
    // Only fall back when the archive table itself does not exist.
    // An existing but uncertified archive must never be bypassed.
    let archiveTableExists = false;
    try {
      await executor.queryOne<any>('SELECT source_id FROM referral_legacy_history_archive LIMIT 1');
      archiveTableExists = true;
    } catch {
      archiveTableExists = false;
    }
    if (!archiveTableExists) {
      if (
        ['currency', 'currency_review_status', 'currency_review_notes', 'bonus_amount_rwf']
          .every((field) => Object.prototype.hasOwnProperty.call(referral, field))
      ) {
        return referral;
      }
      // On a verified fresh-install database where V24 completed without fabricating an archive table,
      // clean post-V24 USD referrals (with zero non-USD referrals or non-default non-USD campaigns in DB)
      // may proceed safely. Any non-USD/legacy/custom-campaign row still fails closed with 409.
      const liveCurr = String(referral.currency || '').trim().toUpperCase();
      const hasUsdCents =
        referral.bonus_amount_usd_cents !== null &&
        referral.bonus_amount_usd_cents !== undefined;
      const isDefaultLegacyCamp = String(referral.campaign_id || '').trim() === 'ref_camp_default';
      if (liveCurr === 'USD' && hasUsdCents && !isDefaultLegacyCamp) {
        try {
          const [nonUsdRefRow, customNonUsdCampRow] = await Promise.all([
            executor.queryOne<any>(
              `SELECT COUNT(*) AS cnt FROM referrals
               WHERE UPPER(COALESCE(currency, '')) != 'USD'
                  OR bonus_amount_usd_cents IS NULL
                  OR campaign_id = 'ref_camp_default'`
            ),
            executor.queryOne<any>(
              `SELECT COUNT(*) AS cnt FROM referral_campaigns
               WHERE id != 'ref_camp_default'
                 AND (UPPER(COALESCE(currency, '')) != 'USD' OR bonus_amount_usd_cents IS NULL)`
            ),
          ]);
          const nonUsdRefs = Number(nonUsdRefRow?.cnt || 0);
          const customNonUsdCamps = Number(customNonUsdCampRow?.cnt || 0);
          if (nonUsdRefs === 0 && customNonUsdCamps === 0) {
            return {
              ...referral,
              currency: 'USD',
              currency_review_status: referral.currency_review_status ?? 'VERIFIED',
              currency_review_notes: referral.currency_review_notes ?? null,
              bonus_amount_rwf: null,
              min_qualifying_task_reward_rwf: null,
              legacy_history_archived: false,
            };
          }
        } catch {
          // Fall through to fail-closed 409 error
        }
      }
    }
    throw Object.assign(
      new Error('Referral historical currency-review archive is unavailable or incomplete. Verify a pre-V24 backup before making payout decisions.'),
      { statusCode: 409, code: 'LEGACY_REFERRAL_ARCHIVE_UNAVAILABLE' }
    );
  }
}

export function assertReferralUsdDecisionAllowed(referral: any, reward: any): void {
  const normalized = normalizeHistoricalReferralRow({
    ...referral,
    reward_currency: reward?.currency,
    reward_amount: reward?.amount,
  });

  const explicitReviewStatus = String(referral?.currency_review_status || '').trim().toUpperCase();
  const normalizedReviewStatus = String(normalized.currency_review_status || '').trim().toUpperCase();
  if (
    ['REQUIRES_REVIEW', 'CONFLICT_REQUIRES_REVIEW', 'LEGACY_READ_ONLY'].includes(explicitReviewStatus) ||
    ['REQUIRES_REVIEW', 'CONFLICT_REQUIRES_REVIEW'].includes(normalizedReviewStatus)
  ) {
    throw Object.assign(
      new Error(
        `Referral '${referral?.id || 'unknown'}' is flagged '${explicitReviewStatus || normalizedReviewStatus}' and must undergo manual currency review before USD approval or payout.`
      ),
      { statusCode: 409, code: 'CURRENCY_REVIEW_REQUIRED' }
    );
  }

  const refCurrency = String(referral?.currency || '').trim().toUpperCase();
  if (refCurrency !== 'USD') {
    throw Object.assign(
      new Error(
        `Referral '${referral?.id || 'unknown'}' is denominated in historical/non-USD currency '${refCurrency || 'UNSET'}' and is preserved read-only.`
      ),
      { statusCode: 409, code: 'USD_ONLY_CURRENCY_REQUIRED' }
    );
  }

  const rewardCurrency = String(reward?.currency || '').trim().toUpperCase();
  if (!isOperationalCurrency(rewardCurrency)) {
    throw Object.assign(
      new Error(
        `Referral reward '${reward?.id || 'unknown'}' is denominated in historical currency '${rewardCurrency || 'UNKNOWN'}'. AURUM only supports USD referral rewards.`
      ),
      { statusCode: 409, code: 'USD_ONLY_CURRENCY_REQUIRED' }
    );
  }

  const rewardAmount = Number(reward?.amount ?? 0);
  const referralUsdCents =
    referral?.bonus_amount_usd_cents !== undefined && referral?.bonus_amount_usd_cents !== null
      ? Number(referral.bonus_amount_usd_cents)
      : null;

  if (!Number.isSafeInteger(rewardAmount) || rewardAmount <= 0) {
    throw Object.assign(
      new Error(`Referral reward '${reward?.id || 'unknown'}' does not have a valid positive USD cent amount.`),
      { statusCode: 409, code: 'USD_ONLY_CURRENCY_REQUIRED' }
    );
  }

  if (referralUsdCents !== null && referralUsdCents > 0 && referralUsdCents !== rewardAmount) {
    throw Object.assign(
      new Error(
        `Referral '${referral?.id || 'unknown'}' USD bonus (${referralUsdCents} cents) disagrees with reward record (${rewardAmount} cents); manual reconciliation required.`
      ),
      { statusCode: 409, code: 'CURRENCY_REVIEW_REQUIRED' }
    );
  }
}

// ----------------------------------------------------------------------------
// ELIGIBILITY & REFERRAL PROFILE SYNC
// ----------------------------------------------------------------------------

export async function checkUserReferralEligibility(
  userId: string,
  executor: IDatabaseExecutor = db
): Promise<{
  eligible: boolean;
  ownerType: ReferralOwnerType;
  clientId: string | null;
  reason?: string;
}> {
  const user = await executor.queryOne<any>(
    'SELECT id, status, deleted_at, is_demo FROM users WHERE id = ?',
    [userId]
  );
  if (!user || user.deleted_at) {
    return { eligible: false, ownerType: 'MEMBER', clientId: null, reason: 'Account not found.' };
  }
  if (Number(user.is_demo) === 1) {
    return { eligible: false, ownerType: 'MEMBER', clientId: null, reason: 'Demo accounts are permanently disabled.' };
  }
  if (user.status !== 'ACTIVE') {
    return { eligible: false, ownerType: 'MEMBER', clientId: null, reason: `Account status is ${user.status}.` };
  }

  const roleRows = await executor.queryAll<any>(
    'SELECT role_id FROM user_roles WHERE user_id = ?',
    [userId]
  );
  const roles = roleRows.map((r) => r.role_id);

  if (roles.includes('ROLE_CLIENT') && !roles.includes('ROLE_MEMBER') && !roles.includes('ROLE_SUPER_ADMIN')) {
    const client = await executor.queryOne<any>(
      'SELECT id, account_status, verification_status, is_demo FROM external_clients WHERE user_id = ? LIMIT 1',
      [userId]
    );
    if (!client || Number(client.is_demo) === 1) {
      return { eligible: false, ownerType: 'CLIENT', clientId: null, reason: 'External client profile not found.' };
    }
    if (client.verification_status !== 'VERIFIED' || client.account_status !== 'ACTIVE') {
      return {
        eligible: false,
        ownerType: 'CLIENT',
        clientId: client.id,
        reason: 'External client accounts must be VERIFIED and ACTIVE before accessing a referral code or referral link.',
      };
    }
    return { eligible: true, ownerType: 'CLIENT', clientId: client.id };
  }

  if (roles.includes('ROLE_MEMBER') || roles.includes('ROLE_SUPER_ADMIN') || roles.includes('ROLE_FINANCE_ADMIN')) {
    return { eligible: true, ownerType: 'MEMBER', clientId: null };
  }

  return {
    eligible: false,
    ownerType: 'MEMBER',
    clientId: null,
    reason: 'Account role is not enabled for the referral programme.',
  };
}

export async function ensureReferralProfileForUser(
  userId: string,
  executor: IDatabaseExecutor = db
): Promise<{
  eligible: boolean;
  reason?: string;
  profile: any | null;
}> {
  const eligibility = await checkUserReferralEligibility(userId, executor);
  const existing = await executor.queryOne<any>(
    'SELECT * FROM referral_profiles WHERE user_id = ? LIMIT 1',
    [userId]
  );

  const nowSql = toSqlDateTime();

  if (!eligibility.eligible) {
    if (existing && Number(existing.is_active) === 1) {
      await executor.execute(
        'UPDATE referral_profiles SET is_active = 0, updated_at = ? WHERE user_id = ?',
        [nowSql, userId]
      );
      existing.is_active = 0;
    }
    return { eligible: false, reason: eligibility.reason, profile: existing || null };
  }

  if (existing) {
    if (
      Number(existing.is_active) !== 1 ||
      existing.owner_type !== eligibility.ownerType ||
      (existing.client_id || null) !== (eligibility.clientId || null)
    ) {
      await executor.execute(
        `UPDATE referral_profiles
         SET is_active = 1, owner_type = ?, client_id = ?, updated_at = ?
         WHERE id = ?`,
        [eligibility.ownerType, eligibility.clientId || null, nowSql, existing.id]
      );
      const updated = await executor.queryOne<any>('SELECT * FROM referral_profiles WHERE id = ?', [existing.id]);
      return { eligible: true, profile: updated };
    }
    return { eligible: true, profile: existing };
  }

  for (let attempt = 0; attempt < 6; attempt++) {
    const code = generateShortReferralCode();
    const id = generateId('rpf');
    try {
      await executor.execute(
        `INSERT OR IGNORE INTO referral_profiles (
          id, user_id, owner_type, client_id, referral_code, is_active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
        [id, userId, eligibility.ownerType, eligibility.clientId || null, code, nowSql, nowSql]
      );
      const row = await executor.queryOne<any>('SELECT * FROM referral_profiles WHERE user_id = ?', [userId]);
      if (row) {
        return { eligible: true, profile: row };
      }
    } catch {
      // retry if random referral code collided
    }
  }

  throw new Error('Unable to generate a unique referral code after multiple attempts.');
}

export async function syncClientReferralEligibilityInTrx(
  trx: IDatabaseExecutor,
  params: {
    clientId: string;
    userId: string;
    nextAccountStatus: string;
    nextVerificationStatus: string;
  }
): Promise<void> {
  const nowSql = toSqlDateTime();
  const isVerifiedActive = params.nextAccountStatus === 'ACTIVE' && params.nextVerificationStatus === 'VERIFIED';
  if (isVerifiedActive) {
    await ensureReferralProfileForUser(params.userId, trx);
  } else {
    await trx.execute(
      'UPDATE referral_profiles SET is_active = 0, updated_at = ? WHERE user_id = ?',
      [nowSql, params.userId]
    );
  }
}

// ----------------------------------------------------------------------------
// ISOLATED MARKETING BUDGET LEDGER ENGINE
// ----------------------------------------------------------------------------

export async function verifyMarketingBudgetInvariants(
  accountId: string = MARKETING_ACCOUNT_ID,
  executor: IDatabaseExecutor = db
): Promise<{
  balanced: boolean;
  totalAllocated: number;
  availableBalance: number;
  reservedBalance: number;
  disbursedBalance: number;
  netAllocationsMinusReclaims: number;
  computedReserved: number;
  computedDisbursed: number;
  computedAvailable: number;
}> {
  const acc = await executor.queryOne<any>(
    'SELECT * FROM referral_marketing_accounts WHERE id = ?',
    [accountId]
  );
  if (!acc) {
    throw new Error(`Marketing budget account '${accountId}' not found.`);
  }

  const agg = await executor.queryOne<any>(
    `SELECT
       COALESCE(SUM(CASE WHEN transaction_type = 'BUDGET_ALLOCATION' THEN amount ELSE 0 END), 0) AS sum_alloc,
       COALESCE(SUM(CASE WHEN transaction_type = 'BUDGET_RECLAIM' THEN amount ELSE 0 END), 0) AS sum_reclaim,
       COALESCE(SUM(CASE WHEN transaction_type = 'ADMIN_ADJUSTMENT' THEN amount ELSE 0 END), 0) AS sum_adj,
       COALESCE(SUM(CASE WHEN transaction_type = 'BONUS_RESERVATION' THEN amount ELSE 0 END), 0) AS sum_res,
       COALESCE(SUM(CASE WHEN transaction_type = 'BONUS_RELEASE' THEN amount ELSE 0 END), 0) AS sum_rel,
       COALESCE(SUM(CASE WHEN transaction_type = 'BONUS_DISBURSEMENT' THEN amount ELSE 0 END), 0) AS sum_disb
     FROM referral_marketing_transactions
     WHERE account_id = ?`,
    [accountId]
  );

  const netAlloc = Number(agg?.sum_alloc || 0) - Number(agg?.sum_reclaim || 0) + Number(agg?.sum_adj || 0);
  const computedReserved = Number(agg?.sum_res || 0) - Number(agg?.sum_rel || 0) - Number(agg?.sum_disb || 0);
  const computedDisbursed = Number(agg?.sum_disb || 0);
  const computedAvailable = netAlloc - computedReserved - computedDisbursed;

  const totalAllocated = Number(acc.total_allocated || 0);
  const availableBalance = Number(acc.available_balance || 0);
  const reservedBalance = Number(acc.reserved_balance || 0);
  const disbursedBalance = Number(acc.disbursed_balance || 0);

  const balanced =
    totalAllocated === netAlloc &&
    availableBalance === computedAvailable &&
    reservedBalance === computedReserved &&
    disbursedBalance === computedDisbursed &&
    availableBalance >= 0 &&
    reservedBalance >= 0 &&
    disbursedBalance >= 0 &&
    totalAllocated === availableBalance + reservedBalance + disbursedBalance;

  return {
    balanced,
    totalAllocated,
    availableBalance,
    reservedBalance,
    disbursedBalance,
    netAllocationsMinusReclaims: netAlloc,
    computedReserved,
    computedDisbursed,
    computedAvailable,
  };
}

export async function applyMarketingBudgetTransactionInTrx(
  trx: IDatabaseExecutor,
  input: {
    accountId?: string;
    transactionType: MarketingBudgetTxType;
    amount: number;
    transactionReference?: string;
    referralId?: string | null;
    rewardId?: string | null;
    idempotencyKey: string;
    actorId?: string | null;
    reason?: string | null;
    metadata?: Record<string, unknown>;
  }
): Promise<{ idempotentReplay: boolean; transaction: any; account: any }> {
  const accountId = input.accountId || MARKETING_ACCOUNT_ID;
  const amount = Number(input.amount);
  if (!Number.isSafeInteger(amount)) {
    throw Object.assign(new Error('Marketing budget transaction amount must be a whole integer.'), {
      statusCode: 400,
    });
  }
  if (input.transactionType !== 'ADMIN_ADJUSTMENT' && amount <= 0) {
    throw Object.assign(new Error('Transaction amount must be a positive whole integer.'), {
      statusCode: 400,
    });
  }

  const account = await trx.queryOne<any>(
    'SELECT * FROM referral_marketing_accounts WHERE id = ? FOR UPDATE',
    [accountId]
  );
  if (!account) {
    throw Object.assign(new Error(`Marketing budget account '${accountId}' not found.`), { statusCode: 404 });
  }

  const acctCurrency = String(account.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() || MARKET_CONFIG.primaryCurrency;
  assertOperationalCurrency(acctCurrency, 'referral marketing budget account operation');

  const normalizedReferralId = input.referralId ? String(input.referralId).trim() : null;
  const normalizedRewardId = input.rewardId ? String(input.rewardId).trim() : null;
  const normalizedReason = input.reason ? String(input.reason) : null;
  const payloadHash = computeCanonicalPayloadHash({
    ownerId: String(accountId),
    operationType: `MARKETING_BUDGET:${input.transactionType}`,
    amount,
    currency: acctCurrency,
    referralId: normalizedReferralId,
    rewardId: normalizedRewardId,
    reason: normalizedReason,
    metadata: input.metadata || null,
  });

  const existingKeyRecord = await trx.queryOne<any>(
    'SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
    [input.idempotencyKey]
  );

  if (!existingKeyRecord) {
    const legacyTx = await trx.queryOne<any>(
      'SELECT * FROM referral_marketing_transactions WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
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
      const legacyRefId = legacyTx.referral_id ? String(legacyTx.referral_id).trim() : null;
      const legacyRewardId = legacyTx.reward_id ? String(legacyTx.reward_id).trim() : null;
      const legacyReason = legacyTx.reason ? String(legacyTx.reason) : null;
      const ownerMatch = String(legacyTx.account_id) === String(accountId);
      const typeMatch = String(legacyTx.transaction_type || '').toUpperCase() === String(input.transactionType).toUpperCase();
      const amountMatch = Number(legacyTx.amount) === amount;
      const currencyMatch = String(legacyTx.currency || '').toUpperCase() === acctCurrency;
      const refMatch = legacyRefId === normalizedReferralId && legacyRewardId === normalizedRewardId;
      const reasonMatch = legacyReason === normalizedReason;
      const metaMatch =
        JSON.stringify(canonicalizeJson(parsedMeta)) === JSON.stringify(canonicalizeJson(input.metadata || {}));
      const hashMatch =
        !legacyTx.idempotency_payload_hash || timingSafeEqualHex(legacyTx.idempotency_payload_hash, payloadHash);
      if (!ownerMatch || !typeMatch || !amountMatch || !currencyMatch || !refMatch || !reasonMatch || !metaMatch || !hashMatch) {
        throw buildIdempotencyConflictError();
      }
      return { idempotentReplay: true, transaction: legacyTx, account };
    }
  }

  const { claimed } = await claimOrVerifyIdempotencyKeyInTrx(trx, {
    idempotencyKey: input.idempotencyKey,
    ownerId: String(accountId),
    operationType: `MARKETING_BUDGET:${input.transactionType}`,
    amount,
    currency: acctCurrency,
    referenceType: normalizedReferralId ? 'REFERRAL' : 'MARKETING_ACCOUNT',
    referenceId: normalizedReferralId || accountId,
    payloadHash,
  });

  const existingTx = await trx.queryOne<any>(
    'SELECT * FROM referral_marketing_transactions WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
    [input.idempotencyKey]
  );
  if (!claimed || existingTx) {
    if (!existingTx) {
      throw buildIdempotencyConflictError();
    }
    const ownerMatch = String(existingTx.account_id) === String(accountId);
    const typeMatch = String(existingTx.transaction_type || '').toUpperCase() === String(input.transactionType).toUpperCase();
    const amountMatch = Number(existingTx.amount) === amount;
    const currencyMatch = String(existingTx.currency || '').toUpperCase() === acctCurrency;
    const hashMatch =
      Boolean(existingTx.idempotency_payload_hash) && timingSafeEqualHex(existingTx.idempotency_payload_hash, payloadHash);
    if (!ownerMatch || !typeMatch || !amountMatch || !currencyMatch || !hashMatch) {
      throw buildIdempotencyConflictError();
    }
    return { idempotentReplay: true, transaction: existingTx, account };
  }
  const availBefore = Number(account.available_balance || 0);
  const resBefore = Number(account.reserved_balance || 0);
  let totalAllocated = Number(account.total_allocated || 0);
  let availableBalance = availBefore;
  let reservedBalance = resBefore;
  let disbursedBalance = Number(account.disbursed_balance || 0);

  switch (input.transactionType) {
    case 'BUDGET_ALLOCATION': {
      totalAllocated += amount;
      availableBalance += amount;
      break;
    }
    case 'BUDGET_RECLAIM': {
      if (availableBalance < amount) {
        throw Object.assign(
          new Error(
            `Cannot reclaim ${formatCurrency(amount, acctCurrency)}; only ${formatCurrency(availableBalance, acctCurrency)} unreserved marketing budget is available.`
          ),
          { statusCode: 409 }
        );
      }
      totalAllocated -= amount;
      availableBalance -= amount;
      break;
    }
    case 'BONUS_RESERVATION': {
      if (availableBalance < amount) {
        throw Object.assign(
          new Error(
            `Insufficient AURUM marketing referral budget (${formatCurrency(availableBalance, acctCurrency)} available, ${formatCurrency(amount, acctCurrency)} required).`
          ),
          { statusCode: 409 }
        );
      }
      availableBalance -= amount;
      reservedBalance += amount;
      break;
    }
    case 'BONUS_RELEASE': {
      if (reservedBalance < amount) {
        throw Object.assign(
          new Error(
            `Insufficient reserved marketing budget to release (${formatCurrency(reservedBalance, acctCurrency)} reserved, ${formatCurrency(amount, acctCurrency)} requested).`
          ),
          { statusCode: 409 }
        );
      }
      reservedBalance -= amount;
      availableBalance += amount;
      break;
    }
    case 'BONUS_DISBURSEMENT': {
      if (reservedBalance < amount) {
        throw Object.assign(
          new Error(
            `Insufficient reserved marketing budget to disburse (${formatCurrency(reservedBalance, acctCurrency)} reserved, ${formatCurrency(amount, acctCurrency)} requested).`
          ),
          { statusCode: 409 }
        );
      }
      reservedBalance -= amount;
      disbursedBalance += amount;
      break;
    }
    case 'ADMIN_ADJUSTMENT': {
      if (availableBalance + amount < 0) {
        throw Object.assign(
          new Error(
            `Adjustment rejected: resulting marketing budget cannot be negative (current ${formatCurrency(availableBalance, acctCurrency)}).`
          ),
          { statusCode: 400 }
        );
      }
      totalAllocated += amount;
      availableBalance += amount;
      break;
    }
    default: {
      throw Object.assign(new Error(`Unsupported marketing budget transaction type: ${input.transactionType}`), {
        statusCode: 400,
      });
    }
  }

  if (availableBalance < 0 || reservedBalance < 0 || disbursedBalance < 0 || totalAllocated < 0) {
    throw Object.assign(new Error('Financial invariant violation: negative marketing referral budget prevented.'), {
      statusCode: 409,
    });
  }

  const nowSql = toSqlDateTime();
  const upd = await trx.execute(
    `UPDATE referral_marketing_accounts
     SET total_allocated = ?,
         available_balance = ?,
         reserved_balance = ?,
         disbursed_balance = ?,
         updated_by = ?,
         updated_at = ?
     WHERE id = ? AND available_balance = ? AND reserved_balance = ?`,
    [
      totalAllocated,
      availableBalance,
      reservedBalance,
      disbursedBalance,
      input.actorId || null,
      nowSql,
      accountId,
      availBefore,
      resBefore,
    ]
  );

  if (!upd.changes || upd.changes === 0) {
    throw Object.assign(new Error('Concurrent marketing budget update conflict detected. Please retry.'), {
      statusCode: 409,
    });
  }

  const txId = generateId('rmt');
  const txRef = input.transactionReference || `MKT-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
  await trx.execute(
    `INSERT INTO referral_marketing_transactions (
      id, account_id, transaction_reference, transaction_type, amount, currency,
      balance_before, balance_after, referral_id, reward_id, idempotency_key, idempotency_payload_hash,
      actor_id, reason, metadata_json, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      txId,
      accountId,
      txRef,
      input.transactionType,
      amount,
      acctCurrency,
      availBefore,
      availableBalance,
      input.referralId || null,
      input.rewardId || null,
      input.idempotencyKey,
      payloadHash,
      input.actorId || null,
      input.reason || null,
      JSON.stringify(input.metadata || {}),
      nowSql,
    ]
  );

  const transaction = await trx.queryOne<any>('SELECT * FROM referral_marketing_transactions WHERE id = ?', [txId]);
  const updatedAccount = await trx.queryOne<any>('SELECT * FROM referral_marketing_accounts WHERE id = ?', [accountId]);
  return { idempotentReplay: false, transaction, account: updatedAccount };
}

// ----------------------------------------------------------------------------
// ONE-LEVEL ATTRIBUTION & ANTI-ABUSE DETECTION AT REGISTRATION
// ----------------------------------------------------------------------------

export async function attributeReferralOnRegistrationInTrx(
  trx: IDatabaseExecutor,
  params: {
    referralCode: string;
    referredUserId: string;
    referredType: ReferralOwnerType;
    referredClientId?: string | null;
    referredEmail: string;
    referredPhone: string;
    referredNationalId?: string | null;
    ipAddress: string;
    userAgent: string;
    deviceFingerprint?: string | null;
  }
): Promise<{ attributed: boolean; referral: any | null }> {
  const code = normalizeReferralCode(params.referralCode);
  if (!code) {
    return { attributed: false, referral: null };
  }

  const profile = await trx.queryOne<any>(
    `SELECT rp.*, u.email AS referrer_email, u.phone_number AS referrer_phone, u.status AS referrer_user_status,
            u.deleted_at AS referrer_deleted_at, u.is_demo AS referrer_is_demo, p.national_id AS referrer_national_id
     FROM referral_profiles rp
     JOIN users u ON rp.user_id = u.id
     LEFT JOIN user_profiles p ON u.id = p.user_id
     WHERE rp.referral_code = ?
     LIMIT 1`,
    [code]
  );

  if (!profile || Number(profile.is_active) !== 1 || Number(profile.referrer_is_demo) === 1 || profile.referrer_deleted_at || profile.referrer_user_status !== 'ACTIVE') {
    throw Object.assign(new Error('The provided referral code is invalid or inactive.'), { statusCode: 400 });
  }

  if (profile.owner_type === 'CLIENT') {
    const refClient = await trx.queryOne<any>(
      'SELECT id, account_status, verification_status FROM external_clients WHERE user_id = ? LIMIT 1',
      [profile.user_id]
    );
    if (!refClient || refClient.account_status !== 'ACTIVE' || refClient.verification_status !== 'VERIFIED') {
      throw Object.assign(
        new Error('The referring external client account is not currently verified and active.'),
        { statusCode: 400 }
      );
    }
  }

  const normEmail = normalizeEmailForSimilarity(params.referredEmail);
  const normPhone = normalizePhoneForSimilarity(params.referredPhone);
  const refNormEmail = normalizeEmailForSimilarity(profile.referrer_email);
  const refNormPhone = normalizePhoneForSimilarity(profile.referrer_phone);

  // Strict Self-Referral Prevention
  if (profile.user_id === params.referredUserId) {
    throw Object.assign(new Error('Self-referral is prohibited.'), { statusCode: 400 });
  }
  if (normEmail && refNormEmail && normEmail === refNormEmail) {
    throw Object.assign(
      new Error('Self-referral is prohibited: email identity matches the referrer account.'),
      { statusCode: 400 }
    );
  }
  if (normPhone && refNormPhone && normPhone === refNormPhone) {
    throw Object.assign(
      new Error('Self-referral is prohibited: phone number matches the referrer account.'),
      { statusCode: 400 }
    );
  }
  if (
    params.referredNationalId &&
    profile.referrer_national_id &&
    String(params.referredNationalId).trim() === String(profile.referrer_national_id).trim()
  ) {
    throw Object.assign(
      new Error('Self-referral is prohibited: National ID matches the referrer account.'),
      { statusCode: 400 }
    );
  }

  // Strict Duplicate / Single-Attribution Immutability
  const existingAttr = await trx.queryOne<any>(
    'SELECT id FROM referrals WHERE referred_user_id = ? LIMIT 1',
    [params.referredUserId]
  );
  if (existingAttr) {
    throw Object.assign(new Error('Referral attribution has already been recorded for this account.'), {
      statusCode: 409,
    });
  }

  // Ensure default campaign exists cleanly
  const campaign = await trx.queryOne<any>(
    'SELECT * FROM referral_campaigns WHERE id = ? LIMIT 1',
    [DEFAULT_CAMPAIGN_ID]
  );
  if (!campaign) {
    throw Object.assign(new Error('Referral programme campaign configuration is missing.'), { statusCode: 500 });
  }

  // Suspicious duplicate account & referral abuse heuristics
  const suspicionReasons: string[] = [];

  if (normEmail) {
    const dupEmailAlias = await trx.queryOne<any>(
      `SELECT id FROM referrals
       WHERE normalized_email = ? AND referrer_user_id = ?
       LIMIT 1`,
      [normEmail, profile.user_id]
    );
    if (dupEmailAlias) {
      suspicionReasons.push(`Duplicate normalized email alias (${normEmail}) referred by the same referrer.`);
    }
  }

  if (params.deviceFingerprint) {
    const dupDevice = await trx.queryOne<any>(
      `SELECT id FROM referrals
       WHERE device_fingerprint = ? AND referrer_user_id = ?
       LIMIT 1`,
      [params.deviceFingerprint, profile.user_id]
    );
    if (dupDevice) {
      suspicionReasons.push(`Matching device fingerprint (${params.deviceFingerprint}) across multiple referred accounts.`);
    }
  }

  if (params.ipAddress && !isLoopbackIp(params.ipAddress)) {
    const yesterdaySql = toSqlDateTime(new Date(Date.now() - 86400000));
    const ipBurst = await trx.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM referrals
       WHERE ip_address = ? AND created_at >= ?`,
      [params.ipAddress, yesterdaySql]
    );
    if (Number(ipBurst?.cnt || 0) >= 1) {
      suspicionReasons.push(`Multiple referred signups originated from IP ${params.ipAddress} within 24 hours.`);
    }
  }

  const isSuspicious = suspicionReasons.length > 0 ? 1 : 0;
  const suspicionReason = suspicionReasons.length > 0 ? suspicionReasons.join(' | ') : null;
  const initialStatus: ReferralStatus = isSuspicious ? 'FLAGGED' : 'REGISTERED';
  const nowSql = toSqlDateTime();
  const referralId = generateId('ref');
  let fraudFlagId: string | null = null;

  if (isSuspicious) {
    fraudFlagId = generateId('flg');
    await trx.execute(
      `INSERT INTO fraud_flags (
        id, target_user_id, target_submission_id, flag_type, severity, status, evidence_summary, flagged_by, created_at, updated_at
      ) VALUES (?, ?, NULL, 'REFERRAL_ABUSE_SUSPECTED', 'HIGH', 'OPEN', ?, ?, ?, ?)`,
      [
        fraudFlagId,
        params.referredUserId,
        `Suspected referral abuse on code ${code} (referrer ${profile.user_id}): ${suspicionReason}`,
        profile.user_id,
        nowSql,
        nowSql,
      ]
    );
  }

  await trx.execute(
    `INSERT INTO referrals (
      id, campaign_id, referrer_user_id, referrer_type, referrer_client_id,
      referred_user_id, referred_type, referred_client_id, referral_code_used,
      status, qualifying_tasks_completed, currency, bonus_amount_usd_cents,
      is_suspicious, suspicion_reason, fraud_flag_id,
      ip_address, user_agent, device_fingerprint, normalized_email, normalized_phone,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'USD', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      referralId,
      campaign.id,
      profile.user_id,
      profile.owner_type,
      profile.client_id || null,
      params.referredUserId,
      params.referredType,
      params.referredClientId || null,
      code,
      initialStatus,
      isSuspicious,
      suspicionReason,
      fraudFlagId,
      params.ipAddress,
      params.userAgent,
      params.deviceFingerprint || null,
      normEmail || null,
      normPhone || null,
      nowSql,
      nowSql,
    ]
  );

  await trx.execute(
    `INSERT INTO referral_events (
      id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
    [
      generateId('rev'),
      referralId,
      params.referredUserId,
      params.referredType === 'CLIENT' ? 'ROLE_CLIENT' : 'ROLE_MEMBER',
      isSuspicious ? 'REFERRAL_FLAGGED' : 'REFERRAL_ATTRIBUTED',
      initialStatus,
      isSuspicious
        ? `Referral attributed via ${code} and automatically flagged for compliance review: ${suspicionReason}`
        : `One-level referral attributed at registration via code ${code}. Reward requires completing a qualifying QA-approved task.`,
      JSON.stringify({
        referralCodeUsed: code,
        referrerUserId: profile.user_id,
        referrerType: profile.owner_type,
        referredType: params.referredType,
        isSuspicious: Boolean(isSuspicious),
      }),
      nowSql,
    ]
  );

  const referral = await trx.queryOne<any>('SELECT * FROM referrals WHERE id = ?', [referralId]);
  return { attributed: true, referral };
}

// ----------------------------------------------------------------------------
// SHARED QUALIFICATION FINALIZATION & JOURNEY EVALUATION (MEMBER + CLIENT)
// ----------------------------------------------------------------------------

async function finalizeReferralQualificationInTrx(
  trx: IDatabaseExecutor,
  params: {
    referral: any;
    campaign: any;
    marketingAccount: any;
    qualifiedCount: number;
    qualifyingTaskId: string;
    qualifyingSubmissionId?: string | null;
    qualifyingRewardApprovalId?: string | null;
    qualifyingDepositId?: string | null;
    qualifyingTaskApprovalEventId?: string | null;
    actorId: string;
    actorRole: string;
    eventType: 'REFERRAL_QUALIFIED' | 'CLIENT_REFERRAL_QUALIFIED';
    referredLabel: 'member' | 'external client';
    extraMetadata?: Record<string, unknown>;
  }
): Promise<{ qualified: boolean; rewardCreated: boolean; status?: string }> {
  const { referral, campaign, marketingAccount } = params;
  const nowSql = toSqlDateTime();

  if (Number(campaign.require_verified_referrer) === 1) {
    const referrerEligibility = await checkUserReferralEligibility(referral.referrer_user_id, trx);
    if (!referrerEligibility.eligible) {
      await trx.execute(
        `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
         VALUES (?, ?, ?, ?, 'QUALIFICATION_BLOCKED_REFERRER_UNVERIFIED', ?, ?, ?, ?, ?)`,
        [
          generateId('rev'),
          referral.id,
          params.actorId,
          params.actorRole,
          referral.status,
          referral.status,
          referrerEligibility.reason || 'Referrer is not verified/active.',
          JSON.stringify(params.extraMetadata || { taskId: params.qualifyingTaskId }),
          nowSql,
        ]
      );
      return { qualified: false, rewardCreated: false, status: referral.status };
    }
  }

  // Enforce global campaign cap and per-referrer cap
  if (campaign.max_total_bonuses !== null && campaign.max_total_bonuses !== undefined) {
    const totalRes = await trx.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM referral_rewards WHERE campaign_id = ? AND status != 'REJECTED'`,
      [campaign.id]
    );
    if (Number(totalRes?.cnt || 0) >= Number(campaign.max_total_bonuses)) {
      await trx.execute(
        `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
         VALUES (?, ?, ?, ?, 'QUALIFICATION_CAP_REACHED', ?, ?, ?, ?, ?)`,
        [
          generateId('rev'),
          referral.id,
          params.actorId,
          params.actorRole,
          referral.status,
          referral.status,
          `Campaign maximum total bonus limit (${campaign.max_total_bonuses}) reached.`,
          JSON.stringify(params.extraMetadata || { taskId: params.qualifyingTaskId }),
          nowSql,
        ]
      );
      return { qualified: false, rewardCreated: false, status: referral.status };
    }
  }

  if (campaign.max_bonuses_per_referrer !== null && campaign.max_bonuses_per_referrer !== undefined) {
    const perRefRes = await trx.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM referral_rewards WHERE referrer_user_id = ? AND campaign_id = ? AND status != 'REJECTED'`,
      [referral.referrer_user_id, campaign.id]
    );
    if (Number(perRefRes?.cnt || 0) >= Number(campaign.max_bonuses_per_referrer)) {
      await trx.execute(
        `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
         VALUES (?, ?, ?, ?, 'QUALIFICATION_REFERRER_CAP_REACHED', ?, ?, ?, ?, ?)`,
        [
          generateId('rev'),
          referral.id,
          params.actorId,
          params.actorRole,
          referral.status,
          referral.status,
          `Per-referrer cap (${campaign.max_bonuses_per_referrer}) reached for referrer ${referral.referrer_user_id}.`,
          JSON.stringify(params.extraMetadata || { taskId: params.qualifyingTaskId }),
          nowSql,
        ]
      );
      return { qualified: false, rewardCreated: false, status: referral.status };
    }
  }

  const campaignCurrency = String(campaign.currency || 'USD').trim().toUpperCase();
  if (!isOperationalCurrency(campaignCurrency)) {
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, ?, ?, 'QUALIFICATION_SKIPPED_NON_USD_CAMPAIGN', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        referral.id,
        params.actorId,
        params.actorRole,
        referral.status,
        referral.status,
        `Referral campaign '${campaign.id}' uses historical currency '${campaignCurrency}'. Only USD campaigns can generate operational referral rewards.`,
        JSON.stringify({ campaignId: campaign.id, currency: campaignCurrency, taskId: params.qualifyingTaskId }),
        nowSql,
      ]
    );
    return { qualified: false, rewardCreated: false, status: referral.status };
  }

  const bonusAmount = Number(campaign.bonus_amount_usd_cents ?? 0);
  if (!Number.isSafeInteger(bonusAmount) || bonusAmount <= 0) {
    return { qualified: false, rewardCreated: false, status: referral.status };
  }

  const availBudget = Number(marketingAccount?.available_balance || 0);
  const isSuspicious = Number(referral.is_suspicious || 0) === 1;
  const nextReferralStatus: ReferralStatus = isSuspicious
    ? 'FLAGGED'
    : availBudget >= bonusAmount
    ? 'PENDING_ADMIN_REVIEW'
    : 'PENDING_BUDGET';
  const nextRewardStatus: ReferralRewardStatus =
    !isSuspicious && availBudget < bonusAmount ? 'PENDING_BUDGET' : 'PENDING_APPROVAL';

  await trx.execute(
    `UPDATE referrals
     SET status = ?,
         qualifying_tasks_completed = ?,
         qualifying_task_id = ?,
         qualifying_submission_id = ?,
         qualifying_reward_approval_id = ?,
         qualifying_deposit_id = ?,
         qualifying_task_approval_event_id = ?,
         qualified_at = ?,
         currency = 'USD',
         bonus_amount_usd_cents = ?,
         updated_at = ?
     WHERE id = ?`,
    [
      nextReferralStatus,
      params.qualifiedCount,
      params.qualifyingTaskId,
      params.qualifyingSubmissionId || null,
      params.qualifyingRewardApprovalId || null,
      params.qualifyingDepositId || null,
      params.qualifyingTaskApprovalEventId || null,
      nowSql,
      bonusAmount,
      nowSql,
      referral.id,
    ]
  );

  const mktCurrency = String(marketingAccount?.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() || MARKET_CONFIG.primaryCurrency;
  const rewardId = generateId('rrw');
  await trx.execute(
    `INSERT OR IGNORE INTO referral_rewards (
      id, referral_id, campaign_id, marketing_account_id, referrer_user_id,
      referrer_type, referrer_client_id, referred_user_id,
      qualifying_submission_id, qualifying_task_id, qualifying_deposit_id,
      amount, currency, status, idempotency_key, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      rewardId,
      referral.id,
      campaign.id,
      marketingAccount?.id || MARKETING_ACCOUNT_ID,
      referral.referrer_user_id,
      referral.referrer_type,
      referral.referrer_client_id || null,
      referral.referred_user_id,
      params.qualifyingSubmissionId || null,
      params.qualifyingTaskId,
      params.qualifyingDepositId || null,
      bonusAmount,
      mktCurrency,
      nextRewardStatus,
      `REF-RWD-${referral.id}`,
      nowSql,
      nowSql,
    ]
  );

  await trx.execute(
    `INSERT INTO referral_events (
      id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      generateId('rev'),
      referral.id,
      params.actorId,
      params.actorRole,
      params.eventType,
      referral.status,
      nextReferralStatus,
      isSuspicious
        ? `Referred ${params.referredLabel} met task qualification criteria, but referral remains FLAGGED pending compliance clearance.`
        : availBudget < bonusAmount
        ? `Referred ${params.referredLabel} completed qualifying milestone (${formatCurrency(bonusAmount, mktCurrency)} fixed bonus). Queued in PENDING_BUDGET until admin allocates marketing funds.`
        : params.referredLabel === 'external client'
        ? `Referred external client completed verification, confirmed deposit, and admin task approval (${formatCurrency(bonusAmount, mktCurrency)} fixed bonus). Eligible for admin review.`
        : `Referred member completed qualifying QA-approved task (${formatCurrency(bonusAmount, mktCurrency)} fixed bonus). Ready for admin review.`,
      JSON.stringify({
        ...(params.extraMetadata || {}),
        taskId: params.qualifyingTaskId,
        submissionId: params.qualifyingSubmissionId || null,
        depositId: params.qualifyingDepositId || null,
        bonusAmountUsdCents: bonusAmount,
        currency: mktCurrency,
        rewardId,
      }),
      nowSql,
    ]
  );

  await trx.execute(
    `INSERT INTO notifications (id, user_id, title, message, type)
     VALUES (?, ?, ?, ?, ?)`,
    [
      generateId('notif'),
      referral.referrer_user_id,
      'Referral Milestone Qualified',
      isSuspicious
        ? `Your referred ${params.referredLabel} met task qualification criteria; the referral is currently undergoing compliance review.`
        : params.referredLabel === 'external client'
        ? `Your referred external client completed verification, funding, and admin task approval! Your ${formatCurrency(bonusAmount, mktCurrency)} promotional bonus is awaiting administrator approval from the AURUM marketing budget.`
        : `Your referred member completed a qualifying QA-approved task! Your ${formatCurrency(bonusAmount, mktCurrency)} promotional bonus is awaiting administrator approval from the AURUM marketing budget.`,
      isSuspicious ? 'WARNING' : 'INFO',
    ]
  );

  return { qualified: true, rewardCreated: true, status: nextReferralStatus };
}

export async function evaluateReferralQualificationOnTaskApprovalInTrx(
  trx: IDatabaseExecutor,
  params: {
    referredUserId: string;
    taskId: string;
    submissionId: string;
    taskRewardAmount: number;
    reviewerId: string;
  }
): Promise<{ qualified: boolean; rewardCreated: boolean; status?: string }> {
  const existingRef = await trx.queryOne<any>(
    "SELECT id FROM referrals WHERE referred_user_id = ? AND referred_type = 'MEMBER' LIMIT 1",
    [params.referredUserId]
  );
  if (!existingRef) {
    return { qualified: false, rewardCreated: false };
  }

  // Consistent lock order: referral_marketing_accounts -> referrals -> referral_campaigns
  const marketingAccount = await trx.queryOne<any>(
    'SELECT * FROM referral_marketing_accounts WHERE id = ? FOR UPDATE',
    [MARKETING_ACCOUNT_ID]
  );
  const referral = await trx.queryOne<any>(
    'SELECT * FROM referrals WHERE id = ? FOR UPDATE',
    [existingRef.id]
  );
  if (!referral) {
    return { qualified: false, rewardCreated: false };
  }

  if (['APPROVED', 'PAID', 'REJECTED'].includes(referral.status)) {
    return { qualified: false, rewardCreated: false, status: referral.status };
  }

  const existingReward = await trx.queryOne<any>(
    'SELECT id, status FROM referral_rewards WHERE referral_id = ? LIMIT 1',
    [referral.id]
  );
  if (existingReward) {
    return { qualified: true, rewardCreated: false, status: referral.status };
  }

  const campaign = await trx.queryOne<any>(
    'SELECT * FROM referral_campaigns WHERE id = ? FOR UPDATE',
    [referral.campaign_id]
  );
  const now = Date.now();
  const nowSql = toSqlDateTime(new Date(now));

  if (!campaign || Number(campaign.is_active) !== 1) {
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, ?, 'ROLE_REVIEWER', 'QUALIFICATION_SKIPPED_CAMPAIGN_INACTIVE', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        referral.id,
        params.reviewerId,
        referral.status,
        referral.status,
        'Task approved, but referral campaign is disabled.',
        JSON.stringify({ submissionId: params.submissionId, taskId: params.taskId }),
        nowSql,
      ]
    );
    return { qualified: false, rewardCreated: false, status: referral.status };
  }

  const startsMs = parseSqlDateMs(campaign.starts_at);
  const endsMs = parseSqlDateMs(campaign.ends_at);
  if ((startsMs !== null && now < startsMs) || (endsMs !== null && now > endsMs)) {
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, ?, 'ROLE_REVIEWER', 'QUALIFICATION_SKIPPED_OUTSIDE_WINDOW', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        referral.id,
        params.reviewerId,
        referral.status,
        referral.status,
        'Task approved outside configured referral campaign active dates.',
        JSON.stringify({ submissionId: params.submissionId, taskId: params.taskId }),
        nowSql,
      ]
    );
    return { qualified: false, rewardCreated: false, status: referral.status };
  }

  const taskRow = await trx.queryOne<any>('SELECT id, currency FROM tasks WHERE id = ? LIMIT 1', [params.taskId]);
  const taskCurr = String(taskRow?.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
  if (!isOperationalCurrency(taskCurr)) {
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, ?, 'ROLE_REVIEWER', 'QUALIFICATION_SKIPPED_NON_USD_TASK', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        referral.id,
        params.reviewerId,
        referral.status,
        referral.status,
        `Task ${params.taskId} is denominated in legacy currency '${taskCurr}'. Only USD tasks qualify for operational referral bonuses.`,
        JSON.stringify({ submissionId: params.submissionId, taskId: params.taskId, currency: taskCurr }),
        nowSql,
      ]
    );
    return { qualified: false, rewardCreated: false, status: referral.status };
  }

  const campaignCurrency = String(campaign.currency || 'USD').trim().toUpperCase();
  if (!isOperationalCurrency(campaignCurrency)) {
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, ?, 'ROLE_REVIEWER', 'QUALIFICATION_SKIPPED_NON_USD_CAMPAIGN', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        referral.id,
        params.reviewerId,
        referral.status,
        referral.status,
        `Campaign '${campaign.id}' is denominated in legacy currency '${campaignCurrency}'. Only USD campaigns qualify operationally.`,
        JSON.stringify({ submissionId: params.submissionId, taskId: params.taskId, currency: campaignCurrency }),
        nowSql,
      ]
    );
    return { qualified: false, rewardCreated: false, status: referral.status };
  }

  const minTaskReward = Number(campaign.min_qualifying_task_reward_usd_cents ?? 0);
  if (Number(params.taskRewardAmount || 0) < minTaskReward) {
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, ?, 'ROLE_REVIEWER', 'QUALIFYING_TASK_BELOW_MIN_REWARD', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        referral.id,
        params.reviewerId,
        referral.status,
        referral.status,
        `Approved task reward (${params.taskRewardAmount}) is below campaign minimum (${minTaskReward}).`,
        JSON.stringify({ submissionId: params.submissionId, taskId: params.taskId }),
        nowSql,
      ]
    );
    return { qualified: false, rewardCreated: false, status: referral.status };
  }

  const qualifiedRow = await trx.queryOne<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt
     FROM reward_approvals ra
     JOIN tasks t ON ra.task_id = t.id
     WHERE ra.user_id = ?
       AND t.reward_amount >= ?
       AND UPPER(COALESCE(t.currency, 'USD')) = 'USD'
       AND UPPER(COALESCE(ra.currency, 'USD')) = 'USD'`,
    [params.referredUserId, minTaskReward]
  );
  const qualifiedCount = Math.max(1, Number(qualifiedRow?.cnt || 0));
  const requiredTasks = Math.max(1, Number(campaign.min_qualifying_tasks || 1));

  await trx.execute(
    'UPDATE referrals SET qualifying_tasks_completed = ?, updated_at = ? WHERE id = ?',
    [qualifiedCount, nowSql, referral.id]
  );

  if (qualifiedCount < requiredTasks) {
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, ?, 'ROLE_REVIEWER', 'QUALIFYING_PROGRESS_RECORDED', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        referral.id,
        params.reviewerId,
        referral.status,
        referral.status,
        `Completed ${qualifiedCount} of ${requiredTasks} qualifying tasks required.`,
        JSON.stringify({ submissionId: params.submissionId, qualifiedCount, requiredTasks }),
        nowSql,
      ]
    );
    return { qualified: false, rewardCreated: false, status: referral.status };
  }

  const rewardApprovalRow = await trx.queryOne<any>(
    'SELECT id FROM reward_approvals WHERE submission_id = ? LIMIT 1',
    [params.submissionId]
  );

  return finalizeReferralQualificationInTrx(trx, {
    referral,
    campaign,
    marketingAccount,
    qualifiedCount,
    qualifyingTaskId: params.taskId,
    qualifyingSubmissionId: params.submissionId,
    qualifyingRewardApprovalId: rewardApprovalRow?.id || null,
    actorId: params.reviewerId,
    actorRole: 'ROLE_REVIEWER',
    eventType: 'REFERRAL_QUALIFIED',
    referredLabel: 'member',
    extraMetadata: { submissionId: params.submissionId, taskId: params.taskId },
  });
}

// ----------------------------------------------------------------------------
// EXTERNAL CLIENT QUALIFICATION TRIGGER (RUNS ONLY AFTER VERIFICATION + CONFIRMED DEPOSIT + ADMIN TASK APPROVAL)
// ----------------------------------------------------------------------------

export async function findVerifiedClientDepositInTrx(
  executor: IDatabaseExecutor,
  clientId: string
): Promise<any | null> {
  const deposits = await executor.queryAll<any>(
    `SELECT * FROM client_deposits
     WHERE client_id = ?
       AND status = 'SUCCESSFUL'
       AND verified_at IS NOT NULL
       AND amount > 0
       AND UPPER(COALESCE(currency, 'USD')) = 'USD'
     ORDER BY verified_at ASC`,
    [clientId]
  );
  for (const dep of deposits) {
    const ledgerTx = await executor.queryOne<any>(
      `SELECT id FROM client_funding_transactions
       WHERE client_id = ?
         AND transaction_type = 'CLIENT_DEPOSIT'
         AND status = 'COMPLETED'
         AND UPPER(COALESCE(currency, 'USD')) = 'USD'
         AND (idempotency_key = ? OR transaction_reference = ?)
       LIMIT 1`,
      [clientId, `CDEP-${dep.id}`, dep.transaction_reference]
    );
    if (ledgerTx) {
      return dep;
    }
  }
  return null;
}

export async function evaluateClientReferralQualificationOnTaskApprovalInTrx(
  trx: IDatabaseExecutor,
  params: {
    clientId: string;
    taskId: string;
    approvalEventId?: string | null;
    adminUserId: string;
    adminRole?: string;
  }
): Promise<{ qualified: boolean; rewardCreated: boolean; status?: string }> {
  const clientRow = await trx.queryOne<any>(
    `SELECT ec.*, u.status AS user_status, u.deleted_at AS user_deleted_at
     FROM external_clients ec
     JOIN users u ON ec.user_id = u.id
     WHERE ec.id = ?
     LIMIT 1`,
    [params.clientId]
  );
  if (!clientRow) {
    return { qualified: false, rewardCreated: false };
  }

  const existingRef = await trx.queryOne<any>(
    "SELECT id FROM referrals WHERE referred_user_id = ? AND referred_type = 'CLIENT' LIMIT 1",
    [clientRow.user_id]
  );
  if (!existingRef) {
    return { qualified: false, rewardCreated: false };
  }

  // Consistent lock order: referral_marketing_accounts -> referrals -> referral_campaigns
  const marketingAccount = await trx.queryOne<any>(
    'SELECT * FROM referral_marketing_accounts WHERE id = ? FOR UPDATE',
    [MARKETING_ACCOUNT_ID]
  );
  const referral = await trx.queryOne<any>(
    'SELECT * FROM referrals WHERE id = ? FOR UPDATE',
    [existingRef.id]
  );
  if (!referral) {
    return { qualified: false, rewardCreated: false };
  }

  if (['APPROVED', 'PAID', 'REJECTED'].includes(referral.status)) {
    return { qualified: false, rewardCreated: false, status: referral.status };
  }

  const existingReward = await trx.queryOne<any>(
    'SELECT id, status FROM referral_rewards WHERE referral_id = ? LIMIT 1',
    [referral.id]
  );
  if (existingReward) {
    return { qualified: true, rewardCreated: false, status: referral.status };
  }

  const actorRole = params.adminRole || 'ROLE_SUPER_ADMIN';
  const now = Date.now();
  const nowSql = toSqlDateTime(new Date(now));

  // Gate 1: Referred client MUST be ACTIVE & VERIFIED (and underlying user ACTIVE)
  if (
    clientRow.account_status !== 'ACTIVE' ||
    clientRow.verification_status !== 'VERIFIED' ||
    clientRow.user_deleted_at ||
    clientRow.user_status !== 'ACTIVE'
  ) {
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, ?, ?, 'CLIENT_QUALIFICATION_BLOCKED_UNVERIFIED', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        referral.id,
        params.adminUserId,
        actorRole,
        referral.status,
        referral.status,
        `External client must be ACTIVE and VERIFIED (current: ${clientRow.account_status} / ${clientRow.verification_status}).`,
        JSON.stringify({ clientId: clientRow.id, taskId: params.taskId }),
        nowSql,
      ]
    );
    return { qualified: false, rewardCreated: false, status: referral.status };
  }

  // Gate 2: Referred client MUST have at least one confirmed SUCCESSFUL client deposit
  const confirmedDeposit = await findVerifiedClientDepositInTrx(trx, clientRow.id);
  if (!confirmedDeposit) {
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, ?, ?, 'CLIENT_QUALIFICATION_BLOCKED_NO_CONFIRMED_DEPOSIT', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        referral.id,
        params.adminUserId,
        actorRole,
        referral.status,
        referral.status,
        'Task approved, but referred external client has no confirmed client deposit in client_deposits / client_funding_transactions.',
        JSON.stringify({ clientId: clientRow.id, taskId: params.taskId }),
        nowSql,
      ]
    );
    return { qualified: false, rewardCreated: false, status: referral.status };
  }

  // Gate 3: The task must be an admin-approved, prepaid-funded client task belonging to this client
  const task = await trx.queryOne<any>('SELECT * FROM tasks WHERE id = ? LIMIT 1', [params.taskId]);
  const budgetRow = await trx.queryOne<any>('SELECT * FROM task_budgets WHERE task_id = ? LIMIT 1', [params.taskId]);
  const approvalEv = params.approvalEventId
    ? { id: params.approvalEventId }
    : await trx.queryOne<any>(
        `SELECT id FROM task_approval_events
         WHERE task_id = ? AND event_type IN ('ADMIN_APPROVED', 'ADMIN_APPROVED_AND_PUBLISHED')
         ORDER BY created_at DESC LIMIT 1`,
        [params.taskId]
      );

  if (
    !task ||
    !isOperationalCurrency(task.currency || MARKET_CONFIG.primaryCurrency) ||
    task.funding_source_type !== 'CLIENT' ||
    task.client_id !== clientRow.id ||
    task.approval_status !== 'APPROVED' ||
    !['APPROVED', 'PUBLISHED', 'IN_PROGRESS', 'COMPLETED'].includes(task.status) ||
    !['RESERVED', 'PARTIALLY_SPENT', 'FULLY_SPENT'].includes(task.funding_status) ||
    Number(task.total_budget || 0) <= 0 ||
    !budgetRow ||
    Number(budgetRow.total_allocated || 0) < Number(task.total_budget) ||
    !approvalEv
  ) {
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, ?, ?, 'CLIENT_QUALIFICATION_BLOCKED_TASK_INVALID', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        referral.id,
        params.adminUserId,
        actorRole,
        referral.status,
        referral.status,
        'Referred client task did not satisfy funded + admin-approved qualification invariants.',
        JSON.stringify({ clientId: clientRow.id, taskId: params.taskId }),
        nowSql,
      ]
    );
    return { qualified: false, rewardCreated: false, status: referral.status };
  }

  const campaign = await trx.queryOne<any>(
    'SELECT * FROM referral_campaigns WHERE id = ? FOR UPDATE',
    [referral.campaign_id]
  );

  if (!campaign || Number(campaign.is_active) !== 1) {
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, ?, ?, 'QUALIFICATION_SKIPPED_CAMPAIGN_INACTIVE', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        referral.id,
        params.adminUserId,
        actorRole,
        referral.status,
        referral.status,
        'Client task approved, but referral campaign is disabled.',
        JSON.stringify({ clientId: clientRow.id, taskId: task.id }),
        nowSql,
      ]
    );
    return { qualified: false, rewardCreated: false, status: referral.status };
  }

  const startsMs = parseSqlDateMs(campaign.starts_at);
  const endsMs = parseSqlDateMs(campaign.ends_at);
  if ((startsMs !== null && now < startsMs) || (endsMs !== null && now > endsMs)) {
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, ?, ?, 'QUALIFICATION_SKIPPED_OUTSIDE_WINDOW', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        referral.id,
        params.adminUserId,
        actorRole,
        referral.status,
        referral.status,
        'Client task approved outside configured referral campaign active dates.',
        JSON.stringify({ clientId: clientRow.id, taskId: task.id }),
        nowSql,
      ]
    );
    return { qualified: false, rewardCreated: false, status: referral.status };
  }

  const campaignCurrency = String(campaign.currency || 'USD').trim().toUpperCase();
  if (!isOperationalCurrency(campaignCurrency)) {
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, ?, ?, 'QUALIFICATION_SKIPPED_NON_USD_CAMPAIGN', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        referral.id,
        params.adminUserId,
        actorRole,
        referral.status,
        referral.status,
        `Campaign '${campaign.id}' is denominated in legacy currency '${campaignCurrency}'. Only USD campaigns qualify operationally.`,
        JSON.stringify({ clientId: clientRow.id, taskId: task.id, currency: campaignCurrency }),
        nowSql,
      ]
    );
    return { qualified: false, rewardCreated: false, status: referral.status };
  }

  const minTaskReward = Number(campaign.min_qualifying_task_reward_usd_cents ?? 0);
  if (Number(task.total_budget || 0) < minTaskReward) {
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, ?, ?, 'QUALIFYING_TASK_BELOW_MIN_REWARD', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        referral.id,
        params.adminUserId,
        actorRole,
        referral.status,
        referral.status,
        `Approved client task budget (${task.total_budget}) is below campaign minimum (${minTaskReward}).`,
        JSON.stringify({ clientId: clientRow.id, taskId: task.id }),
        nowSql,
      ]
    );
    return { qualified: false, rewardCreated: false, status: referral.status };
  }

  const qualifiedRow = await trx.queryOne<{ cnt: number }>(
    `SELECT COUNT(*) AS cnt
     FROM tasks
     WHERE client_id = ?
       AND funding_source_type = 'CLIENT'
       AND approval_status = 'APPROVED'
       AND funding_status IN ('RESERVED', 'PARTIALLY_SPENT', 'FULLY_SPENT')
       AND UPPER(COALESCE(currency, 'USD')) = 'USD'
       AND total_budget >= ?`,
    [clientRow.id, minTaskReward]
  );
  const qualifiedCount = Math.max(1, Number(qualifiedRow?.cnt || 0));
  const requiredTasks = Math.max(1, Number(campaign.min_qualifying_tasks || 1));

  await trx.execute(
    'UPDATE referrals SET qualifying_tasks_completed = ?, updated_at = ? WHERE id = ?',
    [qualifiedCount, nowSql, referral.id]
  );

  if (qualifiedCount < requiredTasks) {
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, ?, ?, 'QUALIFYING_PROGRESS_RECORDED', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        referral.id,
        params.adminUserId,
        actorRole,
        referral.status,
        referral.status,
        `External client has ${qualifiedCount} of ${requiredTasks} admin-approved funded task(s) required.`,
        JSON.stringify({ clientId: clientRow.id, taskId: task.id, qualifiedCount, requiredTasks }),
        nowSql,
      ]
    );
    return { qualified: false, rewardCreated: false, status: referral.status };
  }

  return finalizeReferralQualificationInTrx(trx, {
    referral,
    campaign,
    marketingAccount,
    qualifiedCount,
    qualifyingTaskId: task.id,
    qualifyingDepositId: confirmedDeposit.id,
    qualifyingTaskApprovalEventId: approvalEv.id,
    actorId: params.adminUserId,
    actorRole,
    eventType: 'CLIENT_REFERRAL_QUALIFIED',
    referredLabel: 'external client',
    extraMetadata: {
      clientId: clientRow.id,
      taskId: task.id,
      depositId: confirmedDeposit.id,
      approvalEventId: approvalEv.id,
    },
  });
}

// ----------------------------------------------------------------------------
// 10% IMMEDIATE PURCHASE-BASED REFERRAL COMMISSIONS (PACKAGE PAYMENTS)
// ----------------------------------------------------------------------------

async function ensureReferrerWalletInTrx(
  trx: IDatabaseExecutor,
  referrerUserId: string,
  currency: string
): Promise<any> {
  assertOperationalCurrency(currency, 'referral commission wallet credit');
  const existing = await trx.queryOne<any>('SELECT * FROM wallets WHERE user_id = ? FOR UPDATE', [referrerUserId]);
  if (existing) {
    return existing;
  }
  const nowSql = toSqlDateTime();
  await trx.execute(
    `INSERT OR IGNORE INTO wallets (
      id, user_id, currency, pending_balance, approved_balance, available_balance,
      reserved_payout_balance, total_paid_earnings, status, promotional_balance, created_at, updated_at
    ) VALUES (?, ?, ?, 0, 0, 0, 0, 0, 'ACTIVE', 0, ?, ?)`,
    [generateId('wal'), referrerUserId, MARKET_CONFIG.primaryCurrency, nowSql, nowSql]
  );
  const created = await trx.queryOne<any>('SELECT * FROM wallets WHERE user_id = ? FOR UPDATE', [referrerUserId]);
  if (!created) {
    throw new Error(`Unable to provision referrer wallet for user '${referrerUserId}'.`);
  }
  return created;
}

export async function processPackagePurchaseReferralCommissionInTrx(
  trx: IDatabaseExecutor,
  params: {
    paymentId: string;
    subscriptionId: string;
    referredUserId: string;
    packageId: string;
    packageName: string;
    paidAmount: number;
    paidCurrency: string;
    providerReference?: string | null;
    externalTransactionId?: string | null;
    confirmedAtSql: string;
  }
): Promise<{
  processed: boolean;
  idempotentReplay?: boolean;
  reason?: string;
  commission: any | null;
  walletTransaction?: any | null;
}> {
  const existingCommission = await trx.queryOne<any>(
    'SELECT * FROM referral_purchase_commissions WHERE payment_id = ? LIMIT 1 FOR UPDATE',
    [params.paymentId]
  );
  if (existingCommission) {
    const reqAmount = Math.round(Number(params.paidAmount || 0));
    const reqCurrency = String(params.paidCurrency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() || MARKET_CONFIG.primaryCurrency;
    if (
      String(existingCommission.referred_user_id) !== String(params.referredUserId) ||
      String(existingCommission.subscription_id) !== String(params.subscriptionId) ||
      String(existingCommission.package_id) !== String(params.packageId) ||
      Number(existingCommission.payment_amount) !== reqAmount ||
      String(existingCommission.payment_currency || '').toUpperCase() !== reqCurrency
    ) {
      throw buildIdempotencyConflictError('Purchase commission idempotency conflict for paymentId.');
    }
    return {
      processed: false,
      idempotentReplay: true,
      reason: 'ALREADY_RECORDED',
      commission: existingCommission,
      walletTransaction: null,
    };
  }

  // Strictly ONE-LEVEL lookup: only the direct referrer registered for params.referredUserId
  const referral = await trx.queryOne<any>(
    'SELECT * FROM referrals WHERE referred_user_id = ? LIMIT 1 FOR UPDATE',
    [params.referredUserId]
  );
  if (!referral) {
    return {
      processed: false,
      reason: 'NO_REFERRAL_ATTRIBUTION',
      commission: null,
      walletTransaction: null,
    };
  }

  const paidAmount = Math.round(Number(params.paidAmount || 0));
  const paidCurrency = String(params.paidCurrency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() || MARKET_CONFIG.primaryCurrency;
  const commissionAmount = Math.round(paidAmount * PURCHASE_COMMISSION_RATE);
  const commissionId = generateId('rpc');
  const idempotencyKey = `REF-COM-${params.paymentId}`;
  const nowSql = toSqlDateTime();

  const insertAuditCommission = async (fields: {
    status: string;
    walletId?: string | null;
    walletTxId?: string | null;
    creditedAt?: string | null;
    notes: string;
    metadata?: Record<string, unknown>;
  }) => {
    await trx.execute(
      `INSERT INTO referral_purchase_commissions (
        id, payment_id, subscription_id, referral_id, referrer_user_id, referred_user_id,
        package_id, package_name, payment_amount, payment_currency, commission_rate_bps,
        commission_amount, commission_currency, status, wallet_id, wallet_transaction_id,
        provider_reference, external_transaction_id, idempotency_key, notes, metadata_json,
        payment_confirmed_at, credited_at, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        commissionId,
        params.paymentId,
        params.subscriptionId,
        referral.id,
        referral.referrer_user_id,
        params.referredUserId,
        params.packageId,
        params.packageName || 'AURUM Membership',
        paidAmount,
        paidCurrency,
        PURCHASE_COMMISSION_RATE_BPS,
        commissionAmount,
        paidCurrency,
        fields.status,
        fields.walletId || null,
        fields.walletTxId || null,
        params.providerReference || null,
        params.externalTransactionId || null,
        idempotencyKey,
        fields.notes,
        JSON.stringify({
          ratePercent: 10,
          rateBps: PURCHASE_COMMISSION_RATE_BPS,
          referralCodeUsed: referral.referral_code_used,
          providerReference: params.providerReference || null,
          ...(fields.metadata || {}),
        }),
        params.confirmedAtSql,
        fields.creditedAt || null,
        nowSql,
        nowSql,
      ]
    );
    return trx.queryOne<any>('SELECT * FROM referral_purchase_commissions WHERE id = ?', [commissionId]);
  };

  if (!isOperationalCurrency(paidCurrency)) {
    const comm = await insertAuditCommission({
      status: 'SKIPPED',
      notes: `Non-USD currency (${paidCurrency}) cannot earn operational purchase commissions without separate legacy migration.`,
    });
    return { processed: false, reason: 'NON_USD_CURRENCY_BLOCKED', commission: comm, walletTransaction: null };
  }

  if (paidAmount <= 0 || commissionAmount <= 0) {
    const comm = await insertAuditCommission({
      status: 'SKIPPED',
      notes: 'Computed 10% commission rounded to zero for payment amount.',
    });
    return { processed: false, reason: 'ZERO_COMMISSION', commission: comm, walletTransaction: null };
  }

  // Defense-in-depth self-referral check
  if (referral.referrer_user_id === params.referredUserId) {
    const comm = await insertAuditCommission({
      status: 'BLOCKED_INELIGIBLE',
      notes: 'Self-referral is strictly prohibited.',
    });
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, NULL, 'SYSTEM', 'PURCHASE_COMMISSION_BLOCKED', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        referral.id,
        referral.status,
        referral.status,
        'Blocked purchase commission due to self-referral guard.',
        JSON.stringify({ commissionId, paymentId: params.paymentId, commissionAmount }),
        nowSql,
      ]
    );
    return { processed: false, reason: 'SELF_REFERRAL_BLOCKED', commission: comm, walletTransaction: null };
  }

  // Respect existing fraud/suspicious & rejected referral controls
  if (referral.status === 'REJECTED') {
    const comm = await insertAuditCommission({
      status: 'BLOCKED_INELIGIBLE',
      notes: 'Referral was rejected by compliance governance.',
    });
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, NULL, 'SYSTEM', 'PURCHASE_COMMISSION_BLOCKED', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        referral.id,
        referral.status,
        referral.status,
        `Blocked 10% purchase commission (${formatCurrency(commissionAmount, paidCurrency)}) because referral is REJECTED.`,
        JSON.stringify({ commissionId, paymentId: params.paymentId, commissionAmount }),
        nowSql,
      ]
    );
    return { processed: false, reason: 'REFERRAL_REJECTED', commission: comm, walletTransaction: null };
  }

  if (Number(referral.is_suspicious) === 1 || referral.status === 'FLAGGED') {
    const comm = await insertAuditCommission({
      status: 'BLOCKED_SUSPICIOUS',
      notes: `Held due to suspicious referral compliance flag: ${referral.suspicion_reason || 'Under review'}`,
    });
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, NULL, 'SYSTEM', 'PURCHASE_COMMISSION_BLOCKED', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        referral.id,
        referral.status,
        referral.status,
        `Held 10% purchase commission (${formatCurrency(commissionAmount, paidCurrency)}) due to suspicious referral flag.`,
        JSON.stringify({ commissionId, paymentId: params.paymentId, commissionAmount, suspicionReason: referral.suspicion_reason || null }),
        nowSql,
      ]
    );
    return { processed: false, reason: 'BLOCKED_SUSPICIOUS', commission: comm, walletTransaction: null };
  }

  const referrerElig = await checkUserReferralEligibility(referral.referrer_user_id, trx);
  if (!referrerElig.eligible) {
    const comm = await insertAuditCommission({
      status: 'BLOCKED_INELIGIBLE',
      notes: referrerElig.reason || 'Referrer account is currently ineligible or inactive.',
    });
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, NULL, 'SYSTEM', 'PURCHASE_COMMISSION_BLOCKED', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        referral.id,
        referral.status,
        referral.status,
        `Blocked 10% purchase commission: ${referrerElig.reason || 'Referrer inactive or unverified.'}`,
        JSON.stringify({ commissionId, paymentId: params.paymentId, commissionAmount }),
        nowSql,
      ]
    );
    return { processed: false, reason: 'REFERRER_INELIGIBLE', commission: comm, walletTransaction: null };
  }

  const wallet = await ensureReferrerWalletInTrx(trx, referral.referrer_user_id, paidCurrency);
  const walletCurrency = String(wallet.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
  if (walletCurrency !== paidCurrency) {
    const comm = await insertAuditCommission({
      status: 'SKIPPED',
      walletId: wallet.id,
      notes: `Currency mismatch prevented automatic wallet credit (payment ${paidCurrency} vs wallet ${walletCurrency}). Historical non-USD wallets cannot receive USD credits without explicit migration.`,
    });
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, NULL, 'SYSTEM', 'PURCHASE_COMMISSION_SKIPPED', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        referral.id,
        referral.status,
        referral.status,
        `Skipped purchase commission due to currency mismatch (${paidCurrency} vs ${walletCurrency}).`,
        JSON.stringify({ commissionId, paymentId: params.paymentId, paidAmount, paidCurrency, walletCurrency }),
        nowSql,
      ]
    );
    return { processed: false, reason: 'CURRENCY_MISMATCH', commission: comm, walletTransaction: null };
  }

  const txRes = await applyWalletTransactionInTrx(trx, {
    userId: referral.referrer_user_id,
    transactionType: 'REFERRAL_COMMISSION',
    transactionCategory: 'REFERRAL_COMMISSION',
    direction: 'CREDIT',
    amount: commissionAmount,
    currency: paidCurrency,
    bucketTarget: 'AVAILABLE',
    status: 'COMPLETED',
    referenceType: 'MEMBERSHIP_PAYMENT',
    referenceId: params.paymentId,
    fundingSourceType: 'PACKAGE_PURCHASE_REFERRAL_COMMISSION',
    fundingClassification: 'REFERRAL_COMMISSION_10PCT',
    isWithdrawable: true,
    actorId: null,
    description: `10% referral commission (${params.packageName || 'Package'}) from direct referral payment ${params.providerReference || params.paymentId}`,
    reason: `Automatic 10% direct referral commission on confirmed ${formatCurrency(paidAmount, paidCurrency)} package payment`,
    externalReference: params.providerReference || params.externalTransactionId || params.paymentId,
    metadata: {
      commissionId,
      referralId: referral.id,
      paymentId: params.paymentId,
      subscriptionId: params.subscriptionId,
      referredUserId: params.referredUserId,
      packageId: params.packageId,
      packageName: params.packageName,
      paidAmount,
      paidCurrency,
      commissionRate: PURCHASE_COMMISSION_RATE,
      commissionRateBps: PURCHASE_COMMISSION_RATE_BPS,
    },
    idempotencyKey,
  });

  const comm = await insertAuditCommission({
    status: 'CREDITED',
    walletId: txRes.wallet.id,
    walletTxId: txRes.transaction.id,
    creditedAt: params.confirmedAtSql,
    notes: `Credited 10% (${formatCurrency(commissionAmount, paidCurrency)}) of ${formatCurrency(paidAmount, paidCurrency)} package payment directly to referrer wallet.`,
  });

  await trx.execute(
    `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
     VALUES (?, ?, NULL, 'SYSTEM', 'PURCHASE_COMMISSION_CREDITED', ?, ?, ?, ?, ?)`,
    [
      generateId('rev'),
      referral.id,
      referral.status,
      referral.status,
      `Credited 10% package purchase commission (${formatCurrency(commissionAmount, paidCurrency)}) to referrer wallet (${txRes.transaction.transaction_reference || txRes.transaction.id}).`,
      JSON.stringify({
        commissionId,
        paymentId: params.paymentId,
        packageName: params.packageName,
        paidAmount,
        commissionAmount,
        walletTransactionId: txRes.transaction.id,
        walletTransactionRef: txRes.transaction.transaction_reference,
      }),
      nowSql,
    ]
  );

  await trx.execute(
    `INSERT INTO notifications (id, user_id, title, message, type)
     VALUES (?, ?, '10% Referral Commission Credited!', ?, 'SUCCESS')`,
    [
      generateId('notif'),
      referral.referrer_user_id,
      `You earned ${formatCurrency(commissionAmount, paidCurrency)} (10% of ${formatCurrency(paidAmount, paidCurrency)}) directly into your AURUM wallet from your direct referral's ${params.packageName || 'AURUM'} package payment.`,
    ]
  );

  return {
    processed: true,
    commission: comm,
    walletTransaction: txRes.transaction,
  };
}

export async function processPackagePurchaseCommissionReversalInTrx(
  trx: IDatabaseExecutor,
  params: {
    paymentId: string;
    reversalReason: string;
    reversedAtSql: string;
    providerReference?: string | null;
  }
): Promise<{ reversed: boolean; status: string; commission: any | null }> {
  const commission = await trx.queryOne<any>(
    'SELECT * FROM referral_purchase_commissions WHERE payment_id = ? LIMIT 1 FOR UPDATE',
    [params.paymentId]
  );
  if (!commission) {
    return { reversed: false, status: 'NO_COMMISSION', commission: null };
  }

  if (['REVERSED', 'REVERSAL_PENDING', 'CANCELLED_PAYMENT_REVERSED'].includes(commission.status)) {
    return { reversed: false, status: commission.status, commission };
  }

  const nowSql = toSqlDateTime();

  if (['BLOCKED_SUSPICIOUS', 'BLOCKED_INELIGIBLE', 'SKIPPED'].includes(commission.status)) {
    await trx.execute(
      `UPDATE referral_purchase_commissions
       SET status = 'CANCELLED_PAYMENT_REVERSED', reversal_reason = ?, reversed_at = ?, updated_at = ?
       WHERE id = ?`,
      [params.reversalReason, params.reversedAtSql, nowSql, commission.id]
    );
    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, NULL, 'SYSTEM', 'PURCHASE_COMMISSION_CANCELLED', ?, ?, ?, ?, ?)`,
      [
        generateId('rev'),
        commission.referral_id,
        commission.status,
        'CANCELLED_PAYMENT_REVERSED',
        `Cancelled held/skipped purchase commission after underlying payment reversal: ${params.reversalReason}`,
        JSON.stringify({ commissionId: commission.id, paymentId: params.paymentId }),
        nowSql,
      ]
    );
    const updated = await trx.queryOne<any>('SELECT * FROM referral_purchase_commissions WHERE id = ?', [commission.id]);
    return { reversed: true, status: 'CANCELLED_PAYMENT_REVERSED', commission: updated };
  }

  // status === 'CREDITED'
  const wallet = await trx.queryOne<any>(
    'SELECT * FROM wallets WHERE user_id = ? FOR UPDATE',
    [commission.referrer_user_id]
  );
  const availBalance = Number(wallet?.available_balance || 0);
  const commAmount = Number(commission.commission_amount || 0);
  const isFrozen = String(wallet?.status || 'ACTIVE').toUpperCase() === 'FROZEN';

  if (wallet && !isFrozen && availBalance >= commAmount && commAmount > 0) {
    const revTxRes = await applyWalletTransactionInTrx(trx, {
      userId: commission.referrer_user_id,
      transactionType: 'COMPENSATING_REVERSAL',
      transactionCategory: 'COMPENSATING_REVERSAL',
      direction: 'DEBIT',
      amount: commAmount,
      currency: commission.commission_currency || MARKET_CONFIG.primaryCurrency,
      bucketTarget: 'AVAILABLE',
      status: 'REVERSED',
      referenceType: 'PURCHASE_COMMISSION_REVERSAL',
      referenceId: commission.id,
      fundingSourceType: 'PACKAGE_PURCHASE_REFERRAL_COMMISSION',
      fundingClassification: 'COMPENSATING_REVERSAL',
      isWithdrawable: true,
      actorId: null,
      description: `Reversal of 10% referral commission for reversed payment ${params.providerReference || params.paymentId}`,
      reason: params.reversalReason,
      externalReference: params.providerReference || params.paymentId,
      reversedTransactionId: commission.wallet_transaction_id || null,
      metadata: {
        commissionId: commission.id,
        paymentId: params.paymentId,
        referralId: commission.referral_id,
      },
      idempotencyKey: `REV-REFCOM-${params.paymentId}`,
    });

    await trx.execute(
      `UPDATE referral_purchase_commissions
       SET status = 'REVERSED',
           reversal_wallet_transaction_id = ?,
           reversal_reason = ?,
           reversed_at = ?,
           updated_at = ?
       WHERE id = ?`,
      [revTxRes.transaction.id, params.reversalReason, params.reversedAtSql, nowSql, commission.id]
    );

    await trx.execute(
      `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
       VALUES (?, ?, NULL, 'SYSTEM', 'PURCHASE_COMMISSION_REVERSED', 'CREDITED', 'REVERSED', ?, ?, ?)`,
      [
        generateId('rev'),
        commission.referral_id,
        `Reversed 10% referral commission (${commAmount.toLocaleString()} ${commission.commission_currency || MARKET_CONFIG.primaryCurrency}) via compensating debit ${revTxRes.transaction.transaction_reference || revTxRes.transaction.id}.`,
        JSON.stringify({
          commissionId: commission.id,
          paymentId: params.paymentId,
          reversalWalletTransactionId: revTxRes.transaction.id,
          reversalReason: params.reversalReason,
        }),
        nowSql,
      ]
    );

    await trx.execute(
      `INSERT INTO notifications (id, user_id, title, message, type)
       VALUES (?, ?, 'Referral Commission Reversed', ?, 'WARNING')`,
      [
        generateId('notif'),
        commission.referrer_user_id,
        `A 10% referral commission of ${commAmount.toLocaleString()} ${commission.commission_currency || MARKET_CONFIG.primaryCurrency} was reversed from your wallet because the underlying package payment (${params.providerReference || params.paymentId}) was reversed.`,
      ]
    );

    const updated = await trx.queryOne<any>('SELECT * FROM referral_purchase_commissions WHERE id = ?', [commission.id]);
    return { reversed: true, status: 'REVERSED', commission: updated };
  }

  // Referrer wallet is frozen or funds were already withdrawn: preserve non-negative wallet invariant
  // and flag REVERSAL_PENDING for Finance Admin clawback / reconciliation.
  const pendingNote = isFrozen
    ? `Wallet is FROZEN; manual clawback required after unfreeze. Reason: ${params.reversalReason}`
    : `Insufficient available balance (${availBalance.toLocaleString()} vs ${commAmount.toLocaleString()} ${commission.commission_currency || MARKET_CONFIG.primaryCurrency}) because funds were already withdrawn or reserved. Reason: ${params.reversalReason}`;

  let existingMeta: Record<string, unknown> = {};
  if (commission.metadata_json) {
    try {
      existingMeta = typeof commission.metadata_json === 'string' ? JSON.parse(commission.metadata_json) : commission.metadata_json;
    } catch {
      existingMeta = {};
    }
  }
  existingMeta.reversalPending = {
    walletAvailableAtReversal: availBalance,
    commissionAmount: commAmount,
    shortfallAmount: Math.max(0, commAmount - availBalance),
    walletFrozen: isFrozen,
    recordedAt: nowSql,
  };

  await trx.execute(
    `UPDATE referral_purchase_commissions
     SET status = 'REVERSAL_PENDING',
         reversal_reason = ?,
         reversed_at = ?,
         metadata_json = ?,
         updated_at = ?
     WHERE id = ?`,
    [pendingNote, params.reversedAtSql, JSON.stringify(existingMeta), nowSql, commission.id]
  );

  await trx.execute(
    `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
     VALUES (?, ?, NULL, 'SYSTEM', 'PURCHASE_COMMISSION_REVERSAL_PENDING', 'CREDITED', 'REVERSAL_PENDING', ?, ?, ?)`,
    [
      generateId('rev'),
      commission.referral_id,
      pendingNote,
      JSON.stringify({ commissionId: commission.id, paymentId: params.paymentId, availBalance, commAmount, isFrozen }),
      nowSql,
    ]
  );

  await trx.execute(
    `INSERT INTO notifications (id, user_id, title, message, type)
     VALUES (?, ?, 'Referral Commission Reversal Pending', ?, 'WARNING')`,
    [
      generateId('notif'),
      commission.referrer_user_id,
      `A 10% referral commission (${commAmount.toLocaleString()} ${commission.commission_currency || MARKET_CONFIG.primaryCurrency}) for payment ${params.providerReference || params.paymentId} was reversed by the payer and is pending wallet reconciliation (${isFrozen ? 'wallet frozen' : `shortfall ${Math.max(0, commAmount - availBalance).toLocaleString()} ${commission.commission_currency || MARKET_CONFIG.primaryCurrency}`}).`,
    ]
  );

  const financeAdmins = await trx.queryAll<{ user_id: string }>(
    `SELECT DISTINCT ur.user_id
     FROM user_roles ur
     JOIN users u ON ur.user_id = u.id
     WHERE ur.role_id IN ('ROLE_FINANCE_ADMIN', 'ROLE_SUPER_ADMIN')
       AND u.status = 'ACTIVE'
       AND u.deleted_at IS NULL`
  );
  for (const fa of financeAdmins) {
    await trx.execute(
      `INSERT INTO notifications (id, user_id, title, message, type)
       VALUES (?, ?, 'Finance Review: Commission Reversal Pending', ?, 'WARNING')`,
      [
        generateId('notif'),
        fa.user_id,
        `Purchase referral commission ${commission.id} (${commAmount.toLocaleString()} ${commission.commission_currency || MARKET_CONFIG.primaryCurrency}) entered REVERSAL_PENDING. ${pendingNote}`,
      ]
    );
  }

  const updated = await trx.queryOne<any>('SELECT * FROM referral_purchase_commissions WHERE id = ?', [commission.id]);
  return { reversed: false, status: 'REVERSAL_PENDING', commission: updated };
}

export async function listReversalPendingCommissionCases(client: IDatabaseExecutor = db) {
  const governance = await getWalletGovernanceConfig(client);
  const rows = await client.queryAll<any>(
    `SELECT rpc.*,
            mp.amount AS orig_payment_amount,
            mp.currency AS orig_payment_currency,
            mp.status AS orig_payment_status,
            mp.payment_method AS orig_payment_method,
            mp.paid_at AS orig_payment_paid_at,
            ru.email AS referrer_email,
            rp.first_name AS referrer_first_name,
            rp.last_name AS referrer_last_name,
            rec.business_name AS referrer_business_name,
            du.email AS referred_email,
            dp.first_name AS referred_first_name,
            dp.last_name AS referred_last_name,
            ref_client.business_name AS referred_business_name,
            r.referral_code_used,
            r.referrer_type,
            r.referred_type,
            w.id AS wallet_id,
            w.status AS wallet_status,
            w.currency AS wallet_currency,
            w.available_balance AS wallet_available_balance,
            w.reserved_payout_balance AS wallet_reserved_payout_balance,
            w.promotional_balance AS wallet_promotional_balance,
            wt.transaction_reference AS wallet_transaction_reference
     FROM referral_purchase_commissions rpc
     JOIN membership_payments mp ON rpc.payment_id = mp.id
     JOIN referrals r ON rpc.referral_id = r.id
     JOIN users ru ON rpc.referrer_user_id = ru.id
     LEFT JOIN user_profiles rp ON ru.id = rp.user_id
     LEFT JOIN external_clients rec ON r.referrer_client_id = rec.id
     JOIN users du ON rpc.referred_user_id = du.id
     LEFT JOIN user_profiles dp ON du.id = dp.user_id
     LEFT JOIN external_clients ref_client ON r.referred_client_id = ref_client.id
     LEFT JOIN wallets w ON rpc.referrer_user_id = w.user_id
     LEFT JOIN wallet_transactions wt ON rpc.wallet_transaction_id = wt.id
     WHERE rpc.status = 'REVERSAL_PENDING'
     ORDER BY rpc.updated_at DESC, rpc.created_at DESC`
  );

  const pendingReqRows = await client.queryAll<any>(
    `SELECT war.*,
            req_u.email AS requested_by_email
     FROM wallet_adjustment_requests war
     LEFT JOIN users req_u ON war.requested_by = req_u.id
     WHERE war.action_type = 'COMPENSATING_REVERSAL'
       AND war.status = 'PENDING_APPROVAL'
       AND war.target_transaction_id IS NOT NULL`
  );
  const pendingByTxId = new Map<string, any>();
  for (const pr of pendingReqRows) {
    if (pr.target_transaction_id && !pendingByTxId.has(pr.target_transaction_id)) {
      pendingByTxId.set(pr.target_transaction_id, pr);
    }
  }

  const cases = rows.map((row) => {
    const requiredAmount = Number(row.commission_amount || 0);
    const availableBalance = Number(row.wallet_available_balance || 0);
    const shortfallUsdCents = Math.max(0, requiredAmount - availableBalance);
    const isWalletFrozen = String(row.wallet_status || 'ACTIVE').toUpperCase() === 'FROZEN';
    const walletCurr = String(row.wallet_currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
    const commCurr = String(row.commission_currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
    const currencyMatch = Boolean(row.wallet_id) && walletCurr === commCurr;
    const requiresDualApproval =
      governance.reversalRequiresDualApproval || requiredAmount > governance.dualApprovalThresholdRwf;
    const pendingAdjustmentRequest = row.wallet_transaction_id
      ? pendingByTxId.get(row.wallet_transaction_id) || null
      : null;

    let reconciliationStatus:
      | 'PENDING_DUAL_APPROVAL'
      | 'BLOCKED_WALLET_FROZEN'
      | 'CURRENCY_MISMATCH'
      | 'INSUFFICIENT_FUNDS_SHORTFALL'
      | 'READY_TO_RECOVER' = 'READY_TO_RECOVER';

    if (pendingAdjustmentRequest) {
      reconciliationStatus = 'PENDING_DUAL_APPROVAL';
    } else if (isWalletFrozen) {
      reconciliationStatus = 'BLOCKED_WALLET_FROZEN';
    } else if (!currencyMatch) {
      reconciliationStatus = 'CURRENCY_MISMATCH';
    } else if (shortfallUsdCents > 0) {
      reconciliationStatus = 'INSUFFICIENT_FUNDS_SHORTFALL';
    }

    return {
      ...row,
      requiredAmount,
      availableBalance,
      shortfallUsdCents,
      isWalletFrozen,
      currencyMatch,
      requiresDualApproval,
      dualApprovalThresholdRwf: governance.dualApprovalThresholdRwf,
      pendingAdjustmentRequest,
      reconciliationStatus,
      canCollectDebit:
        !pendingAdjustmentRequest && !isWalletFrozen && currencyMatch && shortfallUsdCents === 0 && Boolean(row.wallet_id),
      canDecideDualApproval:
        Boolean(pendingAdjustmentRequest) && !isWalletFrozen && currencyMatch && shortfallUsdCents === 0,
    };
  });

  const summary = {
    totalPendingCount: cases.length,
    currency: MARKET_CONFIG.primaryCurrency,
    totalPendingCommissionUsdCents: cases.reduce((s, c) => s + c.requiredAmount, 0),
    totalShortfallUsdCents: cases.reduce((s, c) => s + c.shortfallUsdCents, 0),
    readyToRecoverCount: cases.filter((c) => c.reconciliationStatus === 'READY_TO_RECOVER').length,
    pendingDualApprovalCount: cases.filter((c) => c.reconciliationStatus === 'PENDING_DUAL_APPROVAL').length,
    insufficientFundsCount: cases.filter((c) => c.reconciliationStatus === 'INSUFFICIENT_FUNDS_SHORTFALL').length,
    frozenWalletCount: cases.filter((c) => c.reconciliationStatus === 'BLOCKED_WALLET_FROZEN').length,
    reversalRequiresDualApproval: governance.reversalRequiresDualApproval,
    dualApprovalThresholdRwf: governance.dualApprovalThresholdRwf,
  };

  return { summary, cases };
}

export async function resolveReversalPendingCommission(
  client: IDatabaseClient,
  actor: { id: string; roles?: string[] },
  params: { commissionId: string; action: string; notes?: string }
) {
  const commissionId = sanitizeText(params.commissionId, 64);
  const rawAction = sanitizeText(params.action || 'COLLECT_DEBIT', 40).toUpperCase();
  const notes = sanitizeText(params.notes, 500);

  if (!['COLLECT_DEBIT', 'APPROVE_DUAL_REVERSAL', 'REJECT_DUAL_REVERSAL', 'RECHECK'].includes(rawAction)) {
    throw Object.assign(
      new Error('Invalid resolution action. Allowed: COLLECT_DEBIT, APPROVE_DUAL_REVERSAL, REJECT_DUAL_REVERSAL, RECHECK.'),
      { statusCode: 400 }
    );
  }

  if (rawAction !== 'RECHECK' && notes.length < 3) {
    throw Object.assign(
      new Error('Audit notes (minimum 3 characters) are required for reversal resolution decisions.'),
      { statusCode: 400 }
    );
  }

  return client.transaction(async (trx) => {
    // Consistent lock order with decideWalletAdjustment:
    // wallet_adjustment_requests -> referral_purchase_commissions -> wallets
    let prePendingAdjId: string | null = null;
    if (rawAction === 'APPROVE_DUAL_REVERSAL' || rawAction === 'REJECT_DUAL_REVERSAL') {
      const preComm = await trx.queryOne<{ wallet_transaction_id: string | null }>(
        'SELECT wallet_transaction_id FROM referral_purchase_commissions WHERE id = ?',
        [commissionId]
      );
      if (preComm?.wallet_transaction_id) {
        const preAdj = await trx.queryOne<{ id: string }>(
          `SELECT id FROM wallet_adjustment_requests
           WHERE target_transaction_id = ?
             AND action_type = 'COMPENSATING_REVERSAL'
             AND status = 'PENDING_APPROVAL'
           LIMIT 1 FOR UPDATE`,
          [preComm.wallet_transaction_id]
        );
        prePendingAdjId = preAdj?.id || null;
      }
    }

    const commission = await trx.queryOne<any>(
      'SELECT * FROM referral_purchase_commissions WHERE id = ? FOR UPDATE',
      [commissionId]
    );
    if (!commission) {
      throw Object.assign(new Error('Purchase referral commission record not found.'), { statusCode: 404 });
    }

    if (commission.status === 'REVERSED') {
      throw Object.assign(
        new Error('Duplicate resolution blocked: this referral commission reversal has already been resolved and posted.'),
        { statusCode: 409, code: 'ALREADY_REVERSED' }
      );
    }

    if (commission.status !== 'REVERSAL_PENDING') {
      throw Object.assign(
        new Error(`Commission is currently '${commission.status}' and cannot be resolved as REVERSAL_PENDING.`),
        { statusCode: 409, code: 'INVALID_COMMISSION_STATUS' }
      );
    }

    const pendingAdjReq = prePendingAdjId
      ? await trx.queryOne<any>(
          "SELECT * FROM wallet_adjustment_requests WHERE id = ? AND status = 'PENDING_APPROVAL' FOR UPDATE",
          [prePendingAdjId]
        )
      : commission.wallet_transaction_id
        ? await trx.queryOne<any>(
            `SELECT * FROM wallet_adjustment_requests
             WHERE target_transaction_id = ?
               AND action_type = 'COMPENSATING_REVERSAL'
               AND status = 'PENDING_APPROVAL'
             LIMIT 1 FOR UPDATE`,
            [commission.wallet_transaction_id]
          )
        : null;

    const wallet = await trx.queryOne<any>(
      'SELECT * FROM wallets WHERE user_id = ? FOR UPDATE',
      [commission.referrer_user_id]
    );
    if (!wallet) {
      throw Object.assign(new Error('Referrer wallet not found.'), { statusCode: 404 });
    }

    const availBalance = Number(wallet.available_balance || 0);
    const commAmount = Number(commission.commission_amount || 0);
    const isFrozen = String(wallet.status || 'ACTIVE').toUpperCase() === 'FROZEN';
    const walletCurrency = String(wallet.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
    const commCurrency = String(commission.commission_currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
    const currencyMatch = walletCurrency === commCurrency;
    const shortfallUsdCents = Math.max(0, commAmount - availBalance);
    const nowSql = toSqlDateTime();

    const req = { user: actor };

    let meta: Record<string, any> = {};
    if (commission.metadata_json) {
      try {
        meta = typeof commission.metadata_json === 'string'
          ? JSON.parse(commission.metadata_json)
          : commission.metadata_json;
      } catch {
        meta = {};
      }
    }

    const updateSnapshot = async (reconciliationStatus: string) => {
      meta.reversalPending = {
        ...(meta.reversalPending || {}),
        lastCheckedAt: nowSql,
        lastCheckedBy: req.user.id,
        walletAvailableAtLastCheck: availBalance,
        commissionAmount: commAmount,
        shortfallAmount: shortfallUsdCents,
        currency: commCurrency,
        walletFrozen: isFrozen,
        reconciliationStatus,
      };
      await trx.execute(
        'UPDATE referral_purchase_commissions SET metadata_json = ?, updated_at = ? WHERE id = ?',
        [JSON.stringify(meta), nowSql, commission.id]
      );
    };

    if (rawAction === 'RECHECK') {
      const recStatus = pendingAdjReq
        ? 'PENDING_DUAL_APPROVAL'
        : isFrozen
          ? 'BLOCKED_WALLET_FROZEN'
          : !currencyMatch
            ? 'CURRENCY_MISMATCH'
            : shortfallUsdCents > 0
              ? 'INSUFFICIENT_FUNDS_SHORTFALL'
              : 'READY_TO_RECOVER';

      await updateSnapshot(recStatus);
      const refreshed = await trx.queryOne<any>('SELECT * FROM referral_purchase_commissions WHERE id = ?', [commission.id]);
      return {
        statusCode: 200,
        resolutionStatus: 'RECHECKED',
        reconciliationStatus: recStatus,
        requiredAmount: commAmount,
        availableBalance: availBalance,
        shortfallUsdCents,
        isWalletFrozen: isFrozen,
        commission: refreshed,
        adjustmentRequest: pendingAdjReq,
        transaction: null,
        wallet,
        message: `Reconciliation status: ${recStatus}. Available ${formatCurrency(availBalance, walletCurrency)} vs required ${formatCurrency(commAmount, commCurrency)} (shortfall ${formatCurrency(shortfallUsdCents, commCurrency)}).`,
      };
    }

    if (rawAction === 'REJECT_DUAL_REVERSAL') {
      if (!pendingAdjReq) {
        throw Object.assign(
          new Error('No pending dual-approval reversal request exists for this commission.'),
          { statusCode: 404 }
        );
      }
      if (pendingAdjReq.requested_by === req.user.id) {
        throw Object.assign(
          new Error('Dual-Control Policy Violation: Initiating administrator cannot approve or reject their own reversal request.'),
          { statusCode: 403 }
        );
      }

      await trx.execute(
        `UPDATE wallet_adjustment_requests
         SET status = 'REJECTED', rejected_by = ?, decision_notes = ?, decided_at = ?
         WHERE id = ?`,
        [req.user.id, notes, nowSql, pendingAdjReq.id]
      );

      await trx.execute(
        `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
         VALUES (?, ?, ?, ?, 'PURCHASE_COMMISSION_REVERSAL_REJECTED', 'REVERSAL_PENDING', 'REVERSAL_PENDING', ?, ?, ?)`,
        [
          generateId('rev'),
          commission.referral_id,
          req.user.id,
          req.user.roles?.[0] || 'ROLE_FINANCE_ADMIN',
          `Dual-control reversal request ${pendingAdjReq.request_reference} rejected (commission remains REVERSAL_PENDING): ${notes}`,
          JSON.stringify({
            commissionId: commission.id,
            paymentId: commission.payment_id,
            adjustmentRequestId: pendingAdjReq.id,
            requestedBy: pendingAdjReq.requested_by,
            rejectedBy: req.user.id,
          }),
          nowSql,
        ]
      );

      await trx.execute(
        `INSERT INTO notifications (id, user_id, title, message, type)
         VALUES (?, ?, 'Commission Reversal Request Rejected', ?, 'INFO')`,
        [
          generateId('notif'),
          pendingAdjReq.requested_by,
          `Your dual-control reversal request (${pendingAdjReq.request_reference}) for commission ${commission.id} was rejected. Notes: ${notes}`,
        ]
      );

      const recStatus = isFrozen
        ? 'BLOCKED_WALLET_FROZEN'
        : !currencyMatch
          ? 'CURRENCY_MISMATCH'
          : shortfallUsdCents > 0
            ? 'INSUFFICIENT_FUNDS_SHORTFALL'
            : 'READY_TO_RECOVER';
      await updateSnapshot(recStatus);
      const updatedReq = await trx.queryOne<any>('SELECT * FROM wallet_adjustment_requests WHERE id = ?', [pendingAdjReq.id]);
      const updatedComm = await trx.queryOne<any>('SELECT * FROM referral_purchase_commissions WHERE id = ?', [commission.id]);

      return {
        statusCode: 200,
        resolutionStatus: 'DUAL_REQUEST_REJECTED',
        reconciliationStatus: recStatus,
        requiredAmount: commAmount,
        availableBalance: availBalance,
        shortfallUsdCents,
        isWalletFrozen: isFrozen,
        commission: updatedComm,
        adjustmentRequest: updatedReq,
        transaction: null,
        wallet,
        message: `Dual-control reversal request ${pendingAdjReq.request_reference} rejected. Commission remains REVERSAL_PENDING.`,
      };
    }

    // Guards common to COLLECT_DEBIT and APPROVE_DUAL_REVERSAL
    if (isFrozen) {
      await updateSnapshot('BLOCKED_WALLET_FROZEN');
      throw Object.assign(
        new Error(`Wallet is FROZEN (${wallet.freeze_reason || 'compliance review'}). Frozen wallets cannot be debited; commission remains REVERSAL_PENDING.`),
        {
          statusCode: 403,
          reconciliationStatus: 'BLOCKED_WALLET_FROZEN',
          requiredAmount: commAmount,
          availableBalance: availBalance,
          shortfallUsdCents,
          isWalletFrozen: true,
        }
      );
    }

    if (!currencyMatch) {
      await updateSnapshot('CURRENCY_MISMATCH');
      throw Object.assign(
        new Error(`Currency mismatch (${commCurrency} commission vs ${walletCurrency} wallet). Cannot debit across currencies; commission remains REVERSAL_PENDING.`),
        {
          statusCode: 409,
          reconciliationStatus: 'CURRENCY_MISMATCH',
          requiredAmount: commAmount,
          availableBalance: availBalance,
          shortfallUsdCents,
          isWalletFrozen: false,
        }
      );
    }

    if (availBalance < commAmount) {
      await updateSnapshot('INSUFFICIENT_FUNDS_SHORTFALL');
      await trx.execute(
        `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
         VALUES (?, ?, ?, ?, 'PURCHASE_COMMISSION_REVERSAL_SHORTFALL', 'REVERSAL_PENDING', 'REVERSAL_PENDING', ?, ?, ?)`,
        [
          generateId('rev'),
          commission.referral_id,
          req.user.id,
          req.user.roles?.[0] || 'ROLE_FINANCE_ADMIN',
          `Recovery blocked by shortfall: available ${formatCurrency(availBalance, walletCurrency)} < required ${formatCurrency(commAmount, commCurrency)} (shortfall ${formatCurrency(shortfallUsdCents, commCurrency)}). Notes: ${notes}`,
          JSON.stringify({
            commissionId: commission.id,
            paymentId: commission.payment_id,
            availableBalance: availBalance,
            requiredAmount: commAmount,
            shortfallUsdCents,
            currency: commCurrency,
          }),
          nowSql,
        ]
      );
      throw Object.assign(
        new Error(`Insufficient available balance (${formatCurrency(availBalance, walletCurrency)} available vs ${formatCurrency(commAmount, commCurrency)} required; shortfall ${formatCurrency(shortfallUsdCents, commCurrency)}). Commission remains REVERSAL_PENDING to preserve non-negative wallet balance invariants.`),
        {
          statusCode: 409,
          reconciliationStatus: 'INSUFFICIENT_FUNDS_SHORTFALL',
          requiredAmount: commAmount,
          availableBalance: availBalance,
          shortfallUsdCents,
          isWalletFrozen: false,
        }
      );
    }

    const governance = await getWalletGovernanceConfig(trx);
    const requiresDualApproval =
      governance.reversalRequiresDualApproval || commAmount > governance.dualApprovalThresholdRwf;

    const postImmutableReversalDebit = async (extraMeta: Record<string, unknown>) => {
      const txRes = await applyWalletTransactionInTrx(trx, {
        userId: commission.referrer_user_id,
        transactionType: 'COMPENSATING_REVERSAL',
        transactionCategory: 'COMPENSATING_REVERSAL',
        direction: 'DEBIT',
        amount: commAmount,
        currency: commCurrency,
        bucketTarget: 'AVAILABLE',
        status: 'REVERSED',
        referenceType: 'PURCHASE_COMMISSION_REVERSAL',
        referenceId: commission.id,
        fundingSourceType: 'PACKAGE_PURCHASE_REFERRAL_COMMISSION',
        fundingClassification: 'COMPENSATING_REVERSAL',
        isWithdrawable: true,
        actorId: req.user.id,
        description: `Finance-resolved reversal of 10% referral commission for reversed payment ${commission.provider_reference || commission.payment_id}`,
        reason: notes,
        externalReference: commission.provider_reference || commission.payment_id,
        reversedTransactionId: commission.wallet_transaction_id || null,
        metadata: {
          commissionId: commission.id,
          paymentId: commission.payment_id,
          referralId: commission.referral_id,
          ...extraMeta,
        },
        idempotencyKey: `REV-REFCOM-${commission.payment_id}`,
      });

      meta.reversalResolution = {
        resolvedBy: req.user.id,
        resolvedAt: nowSql,
        notes,
        reversalWalletTransactionId: txRes.transaction.id,
        ...extraMeta,
      };

      await trx.execute(
        `UPDATE referral_purchase_commissions
         SET status = 'REVERSED',
             reversal_wallet_transaction_id = ?,
             reversal_reason = ?,
             reversed_at = ?,
             metadata_json = ?,
             updated_at = ?
         WHERE id = ? AND status = 'REVERSAL_PENDING'`,
        [txRes.transaction.id, notes, nowSql, JSON.stringify(meta), nowSql, commission.id]
      );

      await trx.execute(
        `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
         VALUES (?, ?, ?, ?, 'PURCHASE_COMMISSION_REVERSAL_RESOLVED', 'REVERSAL_PENDING', 'REVERSED', ?, ?, ?)`,
        [
          generateId('rev'),
          commission.referral_id,
          req.user.id,
          req.user.roles?.[0] || 'ROLE_FINANCE_ADMIN',
          `Resolved REVERSAL_PENDING commission (${commAmount.toLocaleString()} ${commCurrency}) via compensating debit ${txRes.transaction.transaction_reference || txRes.transaction.id}: ${notes}`,
          JSON.stringify({
            commissionId: commission.id,
            paymentId: commission.payment_id,
            reversalWalletTransactionId: txRes.transaction.id,
            ...extraMeta,
          }),
          nowSql,
        ]
      );

      await trx.execute(
        `INSERT INTO notifications (id, user_id, title, message, type)
         VALUES (?, ?, 'Pending Commission Reversal Settled', ?, 'WARNING')`,
        [
          generateId('notif'),
          commission.referrer_user_id,
          `Your pending 10% referral commission reversal (${commAmount.toLocaleString()} ${commCurrency}) for payment ${commission.provider_reference || commission.payment_id} has been settled via compensating ledger entry ${txRes.transaction.transaction_reference || txRes.transaction.id}.`,
        ]
      );

      return txRes;
    };

    if (rawAction === 'APPROVE_DUAL_REVERSAL') {
      if (!pendingAdjReq) {
        throw Object.assign(
          new Error('No pending dual-approval reversal request found for this commission. Initiate recovery first.'),
          { statusCode: 404 }
        );
      }
      if (pendingAdjReq.requested_by === req.user.id) {
        throw Object.assign(
          new Error('Dual-Control Policy Violation: Initiating administrator cannot approve or reject their own high-risk reversal.'),
          { statusCode: 403 }
        );
      }

      const txRes = await postImmutableReversalDebit({
        initiatedBy: pendingAdjReq.requested_by,
        approvedBy: req.user.id,
        adjustmentRequestId: pendingAdjReq.id,
        dualControlVerified: true,
      });

      await trx.execute(
        `UPDATE wallet_adjustment_requests
         SET status = 'APPROVED', approved_by = ?, decision_notes = ?, posted_transaction_id = ?, decided_at = ?
         WHERE id = ?`,
        [req.user.id, notes, txRes.transaction.id, nowSql, pendingAdjReq.id]
      );

      await trx.execute(
        `INSERT INTO notifications (id, user_id, title, message, type)
         VALUES (?, ?, 'Commission Reversal Dual-Approved', ?, 'SUCCESS')`,
        [
          generateId('notif'),
          pendingAdjReq.requested_by,
          `Your dual-control reversal request (${pendingAdjReq.request_reference}) for commission ${commission.id} was approved and posted (${txRes.transaction.transaction_reference}).`,
        ]
      );

      const updatedReq = await trx.queryOne<any>('SELECT * FROM wallet_adjustment_requests WHERE id = ?', [pendingAdjReq.id]);
      const updatedComm = await trx.queryOne<any>('SELECT * FROM referral_purchase_commissions WHERE id = ?', [commission.id]);

      return {
        statusCode: 200,
        resolutionStatus: 'REVERSED',
        reconciliationStatus: 'REVERSED',
        requiresDualApproval: true,
        commission: updatedComm,
        adjustmentRequest: updatedReq,
        transaction: txRes.transaction,
        wallet: txRes.wallet,
        message: `Dual-approved compensating reversal posted (${txRes.transaction.transaction_reference}). Commission marked REVERSED.`,
      };
    }

    // COLLECT_DEBIT path
    if (pendingAdjReq) {
      throw Object.assign(
        new Error(`A dual-control reversal request (${pendingAdjReq.request_reference}) is already pending secondary Finance Admin approval.`),
        {
          statusCode: 409,
          reconciliationStatus: 'PENDING_DUAL_APPROVAL',
          adjustmentRequest: pendingAdjReq,
        }
      );
    }

    if (requiresDualApproval) {
      if (!commission.wallet_transaction_id) {
        throw Object.assign(
          new Error('Commission is missing its original wallet_transaction_id and cannot be queued for reversal.'),
          { statusCode: 409 }
        );
      }
      const reqId = generateId('wadj');
      const reqRef = generateTxReference('WREV');
      await trx.execute(
        `INSERT INTO wallet_adjustment_requests (
          id, request_reference, wallet_id, user_id, action_type, transaction_type,
          funding_classification, funding_source_type, amount, currency, is_withdrawable,
          reason, external_reference, target_transaction_id, status, requires_dual_approval, threshold_rwf, requested_by, idempotency_key
        )
        VALUES (?, ?, ?, ?, 'COMPENSATING_REVERSAL', 'COMPENSATING_REVERSAL', 'COMPENSATING_REVERSAL', 'PACKAGE_PURCHASE_REFERRAL_COMMISSION', ?, ?, 1, ?, ?, ?, 'PENDING_APPROVAL', 1, ?, ?, ?)`,
        [
          reqId,
          reqRef,
          wallet.id,
          commission.referrer_user_id,
          commAmount,
          commCurrency,
          notes,
          commission.provider_reference || commission.payment_id,
          commission.wallet_transaction_id,
          governance.dualApprovalThresholdRwf,
          req.user.id,
          `REQ-REFCOM-${commission.id}-${generateId('r')}`,
        ]
      );

      await updateSnapshot('PENDING_DUAL_APPROVAL');
      await trx.execute(
        `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
         VALUES (?, ?, ?, ?, 'PURCHASE_COMMISSION_REVERSAL_QUEUED', 'REVERSAL_PENDING', 'REVERSAL_PENDING', ?, ?, ?)`,
        [
          generateId('rev'),
          commission.referral_id,
          req.user.id,
          req.user.roles?.[0] || 'ROLE_FINANCE_ADMIN',
          `Queued dual-control compensating reversal ${reqRef} (${commAmount.toLocaleString()} ${commCurrency}) awaiting secondary Finance Admin verification: ${notes}`,
          JSON.stringify({
            commissionId: commission.id,
            paymentId: commission.payment_id,
            adjustmentRequestId: reqId,
            requestReference: reqRef,
            requestedBy: req.user.id,
          }),
          nowSql,
        ]
      );

      const otherFinanceAdmins = await trx.queryAll<{ user_id: string }>(
        `SELECT DISTINCT ur.user_id
         FROM user_roles ur
         JOIN users u ON ur.user_id = u.id
         WHERE ur.role_id IN ('ROLE_FINANCE_ADMIN', 'ROLE_SUPER_ADMIN')
           AND u.status = 'ACTIVE'
           AND u.deleted_at IS NULL
           AND ur.user_id != ?`,
        [req.user.id]
      );
      for (const fa of otherFinanceAdmins) {
        await trx.execute(
          `INSERT INTO notifications (id, user_id, title, message, type)
           VALUES (?, ?, 'Dual-Approval Needed: Commission Reversal', ?, 'INFO')`,
          [
            generateId('notif'),
            fa.user_id,
            `Finance Admin queued commission reversal ${reqRef} (${commAmount.toLocaleString()} ${commCurrency}) for secondary approval.`,
          ]
        );
      }

      const adjReq = await trx.queryOne<any>('SELECT * FROM wallet_adjustment_requests WHERE id = ?', [reqId]);
      const updatedComm = await trx.queryOne<any>('SELECT * FROM referral_purchase_commissions WHERE id = ?', [commission.id]);
      return {
        statusCode: 202,
        resolutionStatus: 'PENDING_DUAL_APPROVAL',
        reconciliationStatus: 'PENDING_DUAL_APPROVAL',
        requiresDualApproval: true,
        commission: updatedComm,
        adjustmentRequest: adjReq,
        transaction: null,
        wallet,
        message: `Compensating reversal (${reqRef}) queued for mandatory secondary Finance Administrator approval.`,
      };
    }

    // Single-admin resolution allowed by governance
    const txRes = await postImmutableReversalDebit({
      resolvedBy: req.user.id,
      dualControlVerified: false,
    });
    const updatedComm = await trx.queryOne<any>('SELECT * FROM referral_purchase_commissions WHERE id = ?', [commission.id]);

    return {
      statusCode: 200,
      resolutionStatus: 'REVERSED',
      reconciliationStatus: 'REVERSED',
      requiresDualApproval: false,
      commission: updatedComm,
      adjustmentRequest: null,
      transaction: txRes.transaction,
      wallet: txRes.wallet,
      message: `Compensating reversal posted (${txRes.transaction.transaction_reference}). Commission marked REVERSED.`,
    };
  });
}

// ----------------------------------------------------------------------------
// EXPRESS ROUTER FOR USERS, VERIFIED CLIENTS, AND ADMINISTRATORS
// ----------------------------------------------------------------------------

export function createReferralRouter(deps: {
  requireAuth: (req: any, res: Response, next: any) => void;
  requireRole: (roles: string[]) => (req: any, res: Response, next: any) => void;
  resolveRequestOrigin: (req: Request) => string;
}) {
  const router = express.Router();
  const { requireAuth, requireRole, resolveRequestOrigin } = deps;

  // Public helper for pre-signup referral code verification (never exposes sensitive PII)
  router.get('/referrals/validate/:code', async (req: Request, res: Response) => {
    const code = normalizeReferralCode(req.params.code);
    if (!code) {
      return res.status(400).json({ valid: false, error: 'Referral code is required.' });
    }

    const row = await db.queryOne<any>(
      `SELECT rp.referral_code, rp.owner_type, rp.is_active,
              u.status AS user_status, u.deleted_at, u.is_demo,
              p.first_name,
              ec.business_name, ec.client_type, ec.account_status, ec.verification_status
       FROM referral_profiles rp
       JOIN users u ON rp.user_id = u.id
       LEFT JOIN user_profiles p ON u.id = p.user_id
       LEFT JOIN external_clients ec ON rp.client_id = ec.id
       WHERE rp.referral_code = ?
       LIMIT 1`,
      [code]
    );

    if (!row || Number(row.is_active) !== 1 || Number(row.is_demo) === 1 || row.deleted_at || row.user_status !== 'ACTIVE') {
      return res.json({ valid: false, reason: 'Referral code not found or inactive.' });
    }

    if (row.owner_type === 'CLIENT' && (row.account_status !== 'ACTIVE' || row.verification_status !== 'VERIFIED')) {
      return res.json({ valid: false, reason: 'Referring client account is not verified.' });
    }

    const campaign = await db.queryOne<any>(
      'SELECT currency, is_active, bonus_amount_usd_cents, min_qualifying_task_reward_usd_cents, min_qualifying_tasks FROM referral_campaigns WHERE id = ?',
      [DEFAULT_CAMPAIGN_ID]
    );

    const referrerDisplayName =
      row.owner_type === 'CLIENT'
        ? row.business_name || 'Verified AURUM Client'
        : row.first_name
        ? `${row.first_name} (AURUM Member)`
        : 'AURUM Member';

    res.json({
      valid: true,
      referralCode: row.referral_code,
      referrerType: row.owner_type,
      referrerDisplayName,
      currency: String(campaign?.currency || MARKET_CONFIG.primaryCurrency),
      programmeActive: Number(campaign?.is_active || 0) === 1,
      bonusAmountUsdCents: Number(campaign?.bonus_amount_usd_cents ?? 200),
      minQualifyingTaskRewardUsdCents: Number(campaign?.min_qualifying_task_reward_usd_cents ?? DEFAULT_REFERRAL_MIN_TASK_REWARD_USD_CENTS),
      minQualifyingTasks: Number(campaign?.min_qualifying_tasks || 1),
    });
  });

  // Explicitly block any post-registration referrer mutation attempts
  router.all('/referrals/attribute', requireAuth, (_req: any, res: Response) => {
    return res.status(403).json({
      error: 'Referral attribution can only be set once at account registration and cannot be added or modified afterwards.',
    });
  });

  // Authenticated Member or Verified External Client Referral Dashboard
  router.get('/referrals/me', requireAuth, requirePermission('member.referrals'), async (req: any, res: Response) => {
    try {
      if (req.user?.isDemo) {
        return res.status(403).json({ error: 'Demo accounts are permanently disabled on AURUM.' });
      }

      const { eligible, reason, profile } = await ensureReferralProfileForUser(req.user.id);
      const campaign = await db.queryOne<any>('SELECT * FROM referral_campaigns WHERE id = ?', [DEFAULT_CAMPAIGN_ID]);

      const referrals = await db.queryAll<any>(
        `SELECT r.*,
                rw.amount AS reward_amount,
                rw.currency AS reward_currency,
                u.email AS referred_email,
                p.first_name AS referred_first_name,
                ec.business_name AS referred_business_name,
                ec.client_type AS referred_client_type,
                ec.account_status AS referred_client_account_status,
                ec.verification_status AS referred_client_verification_status
         FROM referrals r
         JOIN users u ON r.referred_user_id = u.id
         LEFT JOIN user_profiles p ON u.id = p.user_id
         LEFT JOIN external_clients ec ON r.referred_client_id = ec.id
         LEFT JOIN referral_rewards rw ON r.id = rw.referral_id
         WHERE r.referrer_user_id = ?
         ORDER BY r.created_at DESC`,
        [req.user.id]
      );

      const safeReferrals = await Promise.all(
        referrals.map(async (r) => {
          try {
            r = await attachArchivedReferralHistory(db, r);
          } catch {
            r = {
              ...r,
              currency_review_status: 'REQUIRES_REVIEW',
              currency_review_notes: 'Historical referral currency review evidence is unavailable; payout is blocked pending backup verification.',
            };
          }
          const emailParts = String(r.referred_email || '').split('@');
          const maskedEmail =
            emailParts.length === 2
              ? `${emailParts[0].slice(0, 2)}***@${emailParts[1]}`
              : '***';
          const displayName =
            r.referred_type === 'CLIENT'
              ? r.referred_business_name || 'External Client'
              : r.referred_first_name || 'Member';

          let milestoneSummary: Record<string, unknown> | null = null;
          if (r.referred_type === 'CLIENT' && r.referred_client_id) {
            const [depOk, taskStats] = await Promise.all([
              findVerifiedClientDepositInTrx(db, r.referred_client_id),
              db.queryOne<any>(
                `SELECT
                   COUNT(*) AS created_cnt,
                   SUM(CASE WHEN submitted_for_approval_at IS NOT NULL OR approval_status IN ('PENDING_APPROVAL','APPROVED','REJECTED','CHANGES_REQUESTED','SUSPENDED') THEN 1 ELSE 0 END) AS submitted_cnt,
                   SUM(CASE WHEN approval_status = 'APPROVED' THEN 1 ELSE 0 END) AS approved_cnt
                 FROM tasks
                 WHERE client_id = ? AND funding_source_type = 'CLIENT'`,
                [r.referred_client_id]
              ),
            ]);
            milestoneSummary = {
              verifiedActive:
                r.referred_client_account_status === 'ACTIVE' &&
                r.referred_client_verification_status === 'VERIFIED',
              depositConfirmed: Boolean(depOk),
              taskCreated: Number(taskStats?.created_cnt || 0) > 0,
              taskSubmitted: Number(taskStats?.submitted_cnt || 0) > 0,
              taskApproved: Number(taskStats?.approved_cnt || 0) > 0,
            };
          }

          return normalizeHistoricalReferralRow({
            ...r,
            workflow_stage: mapReferralWorkflowStage(r.status, r.is_suspicious),
            referred_email_masked: maskedEmail,
            referred_email: undefined,
            referred_display_name: displayName,
            milestone_summary: milestoneSummary,
          });
        })
      );

      const rewardsRaw = await db.queryAll<any>(
        `SELECT rw.*, r.referral_code_used, r.qualifying_submission_id, r.referred_type, r.is_suspicious
         FROM referral_rewards rw
         JOIN referrals r ON rw.referral_id = r.id
         WHERE rw.referrer_user_id = ?
         ORDER BY rw.created_at DESC`,
        [req.user.id]
      );
      const rewards = rewardsRaw.map((rw) => ({
        ...rw,
        workflow_stage: mapReferralWorkflowStage(rw.status, rw.is_suspicious),
      }));

      const purchaseCommissionsRaw = await db.queryAll<any>(
        `SELECT rpc.*,
                u.email AS referred_email,
                p.first_name AS referred_first_name,
                ec.business_name AS referred_business_name,
                r.referred_type AS referred_type,
                r.referral_code_used AS referral_code_used,
                wt.transaction_reference AS wallet_transaction_reference,
                rwt.transaction_reference AS reversal_wallet_transaction_reference
         FROM referral_purchase_commissions rpc
         JOIN referrals r ON rpc.referral_id = r.id
         JOIN users u ON rpc.referred_user_id = u.id
         LEFT JOIN user_profiles p ON u.id = p.user_id
         LEFT JOIN external_clients ec ON r.referred_client_id = ec.id
         LEFT JOIN wallet_transactions wt ON rpc.wallet_transaction_id = wt.id
         LEFT JOIN wallet_transactions rwt ON rpc.reversal_wallet_transaction_id = rwt.id
         WHERE rpc.referrer_user_id = ?
         ORDER BY rpc.created_at DESC`,
        [req.user.id]
      );

      const purchaseCommissions = purchaseCommissionsRaw.map((c) => {
        const emailParts = String(c.referred_email || '').split('@');
        const maskedEmail =
          emailParts.length === 2 ? `${emailParts[0].slice(0, 2)}***@${emailParts[1]}` : '***';
        const displayName =
          c.referred_type === 'CLIENT'
            ? c.referred_business_name || 'External Client'
            : c.referred_first_name || 'Member';
        return {
          ...c,
          referred_email: undefined,
          referred_email_masked: maskedEmail,
          referred_display_name: displayName,
          commission_rate_percent: Number(c.commission_rate_bps || 1000) / 100,
        };
      });

      const referrerWalletRow = await db.queryOne<any>(
        'SELECT available_balance, currency FROM wallets WHERE user_id = ?',
        [req.user.id]
      );

      const usdPurchaseCommissions = purchaseCommissions.filter(
        (c) => String(c.commission_currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() === MARKET_CONFIG.primaryCurrency
      );
      const creditedCommissions = usdPurchaseCommissions.filter((c) => c.status === 'CREDITED');
      const reversedCommissions = usdPurchaseCommissions.filter((c) => c.status === 'REVERSED');
      const reversalPendingCommissions = usdPurchaseCommissions.filter((c) => c.status === 'REVERSAL_PENDING');
      const blockedCommissions = usdPurchaseCommissions.filter((c) =>
        ['BLOCKED_SUSPICIOUS', 'BLOCKED_INELIGIBLE', 'CANCELLED_PAYMENT_REVERSED', 'SKIPPED'].includes(c.status)
      );

      const totalGrossCreditedUsdCents = usdPurchaseCommissions
        .filter((c) => ['CREDITED', 'REVERSED', 'REVERSAL_PENDING'].includes(c.status))
        .reduce((sum, c) => sum + Number(c.commission_amount || 0), 0);
      const totalReversedUsdCents = reversedCommissions.reduce((sum, c) => sum + Number(c.commission_amount || 0), 0);
      const netEarnedUsdCents = totalGrossCreditedUsdCents - totalReversedUsdCents;

      const usdRewards = rewards.filter(
        (rw) => String(rw.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() === MARKET_CONFIG.primaryCurrency
      );
      const totalReferrals = safeReferrals.length;
      const referredMembersCount = safeReferrals.filter((r) => r.referred_type === 'MEMBER').length;
      const referredClientsCount = safeReferrals.filter((r) => r.referred_type === 'CLIENT').length;
      const pendingReferrals = safeReferrals.filter((r) =>
        ['REGISTERED', 'QUALIFYING_TASK_COMPLETED', 'PENDING_BUDGET', 'PENDING_ADMIN_REVIEW', 'FLAGGED'].includes(r.status)
      ).length;
      const qualifiedReferrals = safeReferrals.filter((r) =>
        ['PENDING_BUDGET', 'PENDING_ADMIN_REVIEW', 'APPROVED', 'PAID'].includes(r.status)
      ).length;
      const pendingBudgetRewardsUsdCents = usdRewards
        .filter((rw) => rw.status === 'PENDING_BUDGET')
        .reduce((sum, rw) => sum + Number(rw.amount || 0), 0);
      const approvedBonusesUsdCents = usdRewards
        .filter((rw) => rw.status === 'APPROVED')
        .reduce((sum, rw) => sum + Number(rw.amount || 0), 0);
      const paidBonusesUsdCents = usdRewards
        .filter((rw) => rw.status === 'PAID')
        .reduce((sum, rw) => sum + Number(rw.amount || 0), 0);

      const origin = resolveRequestOrigin(req);
      const activeCode = eligible && profile?.referral_code ? profile.referral_code : null;
      const referralLink = activeCode ? `${origin}/?ref=${encodeURIComponent(activeCode)}` : null;

      const lang = resolveRequestLang(req);
      const localizedCamp = campaign ? localizeCampaignRow(campaign, lang) : null;
      const walletCurr = String(referrerWalletRow?.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
      res.json({
        currency: MARKET_CONFIG.primaryCurrency,
        eligible,
        ineligibleReason: eligible ? null : reason,
        referralCode: activeCode,
        referralLink,
        ownerType: profile?.owner_type || (req.user.roles?.includes('ROLE_CLIENT') ? 'CLIENT' : 'MEMBER'),
        campaign: localizedCamp
          ? {
              id: localizedCamp.id,
              name: localizedCamp.name,
              description: localizedCamp.description || null,
              nameFr: localizedCamp.name_fr || null,
              nameEn: localizedCamp.name_en || null,
              descriptionFr: localizedCamp.description_fr || null,
              descriptionEn: localizedCamp.description_en || null,
              translationStatus: localizedCamp.translationStatus,
              translationMissing: localizedCamp.translationMissing,
              translationSourceLang: localizedCamp.translationSourceLang,
              isActive: Number(localizedCamp.is_active) === 1,
              currency: String(localizedCamp.currency || MARKET_CONFIG.primaryCurrency),
              bonusAmountUsdCents: Number(localizedCamp.bonus_amount_usd_cents ?? 0),
              minQualifyingTaskRewardUsdCents: Number(localizedCamp.min_qualifying_task_reward_usd_cents ?? 0),
              minQualifyingTasks: Number(localizedCamp.min_qualifying_tasks || 1),
              maxBonusesPerReferrer: localizedCamp.max_bonuses_per_referrer !== null ? Number(localizedCamp.max_bonuses_per_referrer) : null,
              startsAt: localizedCamp.starts_at,
              endsAt: localizedCamp.ends_at,
            }
          : null,
        purchaseCommissionPolicy: {
          ratePercent: 10,
          rateBps: PURCHASE_COMMISSION_RATE_BPS,
          creditTarget: 'WALLET_AVAILABLE',
          currency: MARKET_CONFIG.primaryCurrency,
          oneLevelOnly: true,
        },
        purchaseCommissionStats: {
          currency: MARKET_CONFIG.primaryCurrency,
          walletCurrency: walletCurr,
          totalCommissionsCount: usdPurchaseCommissions.length,
          creditedCount: creditedCommissions.length,
          reversedCount: reversedCommissions.length,
          reversalPendingCount: reversalPendingCommissions.length,
          blockedCount: blockedCommissions.length,
          totalGrossCreditedUsdCents,
          totalReversedUsdCents,
          netEarnedUsdCents,
          currentWalletAvailableUsdCents: walletCurr === MARKET_CONFIG.primaryCurrency ? Number(referrerWalletRow?.available_balance || 0) : 0,
        },
        purchaseCommissions,
        stats: {
          totalReferrals,
          referredMembersCount,
          referredClientsCount,
          pendingReferrals,
          qualifiedReferrals,
          pendingBudgetRewardsUsdCents,
          pendingBudgetRewardsCount: rewards.filter((rw) => rw.status === 'PENDING_BUDGET').length,
          approvedBonusesUsdCents,
          paidBonusesUsdCents,
          totalConfirmedBonusesUsdCents: approvedBonusesUsdCents + paidBonusesUsdCents,
          approvedBonusesCount: rewards.filter((rw) => rw.status === 'APPROVED').length,
          paidBonusesCount: rewards.filter((rw) => rw.status === 'PAID').length,
        },
        referrals: safeReferrals,
        rewardTransactions: rewards,
      });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  });

  // --------------------------------------------------------------------------
  // ADMIN REFERRAL GOVERNANCE & MARKETING BUDGET ENDPOINTS
  // --------------------------------------------------------------------------

  router.get(
    '/admin/referrals/overview',
    requireAnyPermission(['referrals.view', 'referrals.manage']),
    async (req: any, res: Response) => {
      try {
        const lang = resolveRequestLang(req);
        const statusFilter = sanitizeText(req.query.status, 40).toUpperCase();
        const referredTypeFilter = sanitizeText(req.query.referredType, 20).toUpperCase();
        const [schemaCompatibility, rawCampaign, legacyCampaignsRaw] = await Promise.all([
          getReferralSchemaCapabilities(db),
          db.queryOne<any>('SELECT * FROM referral_campaigns WHERE id = ?', [DEFAULT_CAMPAIGN_ID]),
          db.queryAll<any>('SELECT * FROM referral_campaigns WHERE id != ? ORDER BY id ASC', [DEFAULT_CAMPAIGN_ID]),
        ]);
        const campaign = rawCampaign
          ? {
              ...localizeCampaignRow(rawCampaign, lang),
              currency: String(rawCampaign.currency || MARKET_CONFIG.primaryCurrency),
              bonusAmountUsdCents: Number(rawCampaign.bonus_amount_usd_cents ?? 0),
              minQualifyingTaskRewardUsdCents: Number(rawCampaign.min_qualifying_task_reward_usd_cents ?? 0),
            }
          : null;
        const archivedLegacyCampaignMap = new Map<string, any>();
        let legacyCampaignArchiveCertified = false;
        if (legacyCampaignsRaw.length > 0) {
          try {
            const campArchiveStates = await db.queryAll<any>(
              `SELECT source_id FROM referral_legacy_history_archive
               WHERE source_table = '__ARCHIVE_STATE__'
                 AND source_id IN ('V24_ARCHIVE_COMPLETE', 'V24_ARCHIVE_INCOMPLETE')`
            );
            legacyCampaignArchiveCertified =
              campArchiveStates.some((s) => String(s.source_id) === 'V24_ARCHIVE_COMPLETE') &&
              !campArchiveStates.some((s) => String(s.source_id) === 'V24_ARCHIVE_INCOMPLETE');
            if (legacyCampaignArchiveCertified) {
              const campIds = legacyCampaignsRaw.map((lc) => String(lc.id));
              const ph = campIds.map(() => '?').join(', ');
              const archCamps = await db.queryAll<any>(
                `SELECT source_id, currency, currency_review_status, currency_review_notes,
                        bonus_amount_rwf, min_qualifying_task_reward_rwf
                 FROM referral_legacy_history_archive
                 WHERE source_table = 'referral_campaigns' AND source_id IN (${ph})`,
                campIds
              );
              for (const ac of archCamps) {
                archivedLegacyCampaignMap.set(String(ac.source_id), ac);
              }
            }
          } catch {
            legacyCampaignArchiveCertified = false;
          }
        }

        const legacyCampaigns = legacyCampaignsRaw.map((lc) => {
          const archivedLc = archivedLegacyCampaignMap.get(String(lc.id));
          const effCurrency = String(archivedLc?.currency ?? lc.currency ?? 'UNKNOWN').trim().toUpperCase();
          const effBonusRwfRaw = archivedLc?.bonus_amount_rwf ?? lc.bonus_amount_rwf;
          const effMinRewardRwfRaw = archivedLc?.min_qualifying_task_reward_rwf ?? lc.min_qualifying_task_reward_rwf;
          const effReviewStatus = archivedLc?.currency_review_status ?? lc.currency_review_status;
          const effReviewNotes = archivedLc?.currency_review_notes ?? lc.currency_review_notes;
          return {
            ...localizeCampaignRow(lc, lang),
            currency: effCurrency,
            bonusAmountUsdCents:
              lc.bonus_amount_usd_cents !== undefined && lc.bonus_amount_usd_cents !== null
                ? Number(lc.bonus_amount_usd_cents)
                : null,
            bonusAmountRwf:
              effBonusRwfRaw !== undefined && effBonusRwfRaw !== null
                ? Number(effBonusRwfRaw)
                : null,
            minQualifyingTaskRewardRwf:
              effMinRewardRwfRaw !== undefined && effMinRewardRwfRaw !== null
                ? Number(effMinRewardRwfRaw)
                : null,
            currencyReviewStatus: effReviewStatus ? String(effReviewStatus) : null,
            currencyReviewNotes: effReviewNotes ? String(effReviewNotes) : null,
            isActive: Number(lc.is_active) === 1,
          };
        });
        const marketingAccount = await db.queryOne<any>(
          'SELECT * FROM referral_marketing_accounts WHERE id = ?',
          [MARKETING_ACCOUNT_ID]
        );
        const legacyMarketingAccounts = await db.queryAll<any>(
          "SELECT * FROM referral_marketing_accounts WHERE COALESCE(currency, 'USD') != 'USD' ORDER BY id ASC"
        );
        const reconciliation = marketingAccount
          ? await verifyMarketingBudgetInvariants(MARKETING_ACCOUNT_ID)
          : {
              balanced: true,
              totalAllocated: 0,
              availableBalance: 0,
              reservedBalance: 0,
              disbursedBalance: 0,
              netAllocationsMinusReclaims: 0,
              computedReserved: 0,
              computedDisbursed: 0,
              computedAvailable: 0,
            };

        let refSql = `
          SELECT r.*,
                 ru.email AS referrer_email,
                 rp.first_name AS referrer_first_name,
                 rp.last_name AS referrer_last_name,
                 rec.business_name AS referrer_business_name,
                 rec.client_type AS referrer_client_type,
                 rec.verification_status AS referrer_verification_status,
                 du.email AS referred_email,
                 du.status AS referred_user_status,
                 dp.first_name AS referred_first_name,
                 dp.last_name AS referred_last_name,
                 ref_client.business_name AS referred_business_name,
                 ref_client.client_type AS referred_client_type,
                 ref_client.account_status AS referred_client_account_status,
                 ref_client.verification_status AS referred_client_verification_status,
                 rw.id AS reward_id,
                 rw.status AS reward_status,
                 rw.amount AS reward_amount,
                 rw.currency AS reward_currency,
                 rw.payout_reference AS reward_payout_reference,
                 rw.payment_method AS reward_payment_method,
                 rw.payment_date AS reward_payment_date,
                 rw.payment_notes AS reward_payment_notes,
                 rw.payment_confirmed_at AS reward_payment_confirmed_at
          FROM referrals r
          JOIN users ru ON r.referrer_user_id = ru.id
          LEFT JOIN user_profiles rp ON ru.id = rp.user_id
          LEFT JOIN external_clients rec ON r.referrer_client_id = rec.id
          JOIN users du ON r.referred_user_id = du.id
          LEFT JOIN user_profiles dp ON du.id = dp.user_id
          LEFT JOIN external_clients ref_client ON r.referred_client_id = ref_client.id
          LEFT JOIN referral_rewards rw ON r.id = rw.referral_id
          WHERE COALESCE(ru.is_demo, 0) = 0 AND COALESCE(du.is_demo, 0) = 0
        `;
        const refParams: any[] = [];
        if (referredTypeFilter && ['MEMBER', 'CLIENT'].includes(referredTypeFilter)) {
          refSql += ' AND r.referred_type = ?';
          refParams.push(referredTypeFilter);
        }
        if (statusFilter && statusFilter !== 'ALL') {
          if (statusFilter === 'SUSPICIOUS' || statusFilter === 'FLAGGED_FOR_REVIEW') {
            refSql += " AND (r.status = 'FLAGGED' OR (r.is_suspicious = 1 AND r.status != 'REJECTED'))";
          } else if (statusFilter === 'PENDING_QUALIFICATION') {
            refSql += " AND r.status = 'REGISTERED' AND r.is_suspicious = 0";
          } else if (statusFilter === 'ELIGIBLE') {
            refSql += " AND r.status IN ('PENDING_ADMIN_REVIEW', 'QUALIFYING_TASK_COMPLETED') AND r.is_suspicious = 0";
          } else if (statusFilter === 'APPROVED_FOR_PAYMENT') {
            refSql += " AND r.status = 'APPROVED'";
          } else {
            refSql += ' AND r.status = ?';
            refParams.push(statusFilter);
          }
        }
        refSql += ' ORDER BY r.created_at DESC LIMIT 200';

        const referralsRaw = await db.queryAll<any>(refSql, refParams);

        // Load archived V22 currency-review evidence in one bounded read for the admin view.
        let referralArchiveCertified = false;
        let freshInstallUsdOnlyVerified = false;
        const archivedReferralHistory = new Map<string, any>();
        if (referralsRaw.length > 0) {
          try {
            const archiveStates = await db.queryAll<any>(
              `SELECT source_id FROM referral_legacy_history_archive
               WHERE source_table = '__ARCHIVE_STATE__'
                 AND source_id IN ('V24_ARCHIVE_COMPLETE', 'V24_ARCHIVE_INCOMPLETE')`
            );
            referralArchiveCertified =
              archiveStates.some((s) => String(s.source_id) === 'V24_ARCHIVE_COMPLETE') &&
              !archiveStates.some((s) => String(s.source_id) === 'V24_ARCHIVE_INCOMPLETE');
            if (referralArchiveCertified) {
              const archiveIds = Array.from(new Set(
                referralsRaw.flatMap((row) => [String(row.id), row.campaign_id ? String(row.campaign_id) : null].filter(Boolean) as string[])
              ));
              const placeholders = archiveIds.map(() => '?').join(', ');
              const archiveRows = await db.queryAll<any>(
                `SELECT source_table, source_id, currency, currency_review_status,
                        currency_review_notes, bonus_amount_rwf, min_qualifying_task_reward_rwf
                 FROM referral_legacy_history_archive
                 WHERE source_table IN ('referrals', 'referral_campaigns')
                   AND source_id IN (${placeholders})`,
                archiveIds
              );
              for (const archived of archiveRows) {
                archivedReferralHistory.set(`${archived.source_table}:${archived.source_id}`, archived);
              }
            }
          } catch {
            referralArchiveCertified = false;
            try {
              const [nonUsdRefRow, customNonUsdCampRow] = await Promise.all([
                db.queryOne<any>(
                  `SELECT COUNT(*) AS cnt FROM referrals
                   WHERE UPPER(COALESCE(currency, '')) != 'USD'
                      OR bonus_amount_usd_cents IS NULL
                      OR campaign_id = 'ref_camp_default'`
                ),
                db.queryOne<any>(
                  `SELECT COUNT(*) AS cnt FROM referral_campaigns
                   WHERE id != 'ref_camp_default'
                     AND (UPPER(COALESCE(currency, '')) != 'USD' OR bonus_amount_usd_cents IS NULL)`
                ),
              ]);
              freshInstallUsdOnlyVerified =
                Number(nonUsdRefRow?.cnt || 0) === 0 && Number(customNonUsdCampRow?.cnt || 0) === 0;
            } catch {
              freshInstallUsdOnlyVerified = false;
            }
          }
        }

        // Enrich every referral row with canonical workflow_stage & journey progress checkpoints
        const referrals = await Promise.all(
          referralsRaw.map(async (r) => {
            const archivedReferral = archivedReferralHistory.get(`referrals:${r.id}`);
            const archivedCampaign = archivedReferralHistory.get(`referral_campaigns:${r.campaign_id}`);
            const hasDirectLegacyEvidence = schemaCompatibility.hasLegacyReferralColumns && schemaCompatibility.hasLegacyCampaignColumns;
            const archiveCurrencyConflict = Boolean(
              archivedReferral &&
              archivedReferral.currency !== null &&
              archivedReferral.currency !== undefined &&
              r.currency !== null &&
              r.currency !== undefined &&
              String(archivedReferral.currency) !== String(r.currency)
            );
            const missingExpectedArchive =
              referralArchiveCertified &&
              !archivedReferral &&
              (String(r.currency || '').trim().toUpperCase() !== 'USD' ||
                r.bonus_amount_usd_cents === null ||
                r.bonus_amount_usd_cents === undefined);
            const isVerifiedCleanFreshUsd =
              freshInstallUsdOnlyVerified &&
              String(r.currency || '').trim().toUpperCase() === 'USD' &&
              r.bonus_amount_usd_cents !== null &&
              r.bonus_amount_usd_cents !== undefined &&
              String(r.campaign_id || '').trim() !== 'ref_camp_default';
            r = {
              ...r,
              currency:
                archivedReferral && archivedReferral.currency !== undefined
                  ? archivedReferral.currency ?? r.currency ?? archivedCampaign?.currency
                  : archivedCampaign?.currency ?? r.currency,
              currency_review_status: archiveCurrencyConflict
                ? 'CONFLICT_REQUIRES_REVIEW'
                : missingExpectedArchive
                  ? 'REQUIRES_REVIEW'
                  : archivedReferral?.currency_review_status ??
                    archivedCampaign?.currency_review_status ??
                    (referralArchiveCertified || hasDirectLegacyEvidence
                      ? r.currency_review_status
                      : isVerifiedCleanFreshUsd
                        ? r.currency_review_status ?? 'VERIFIED'
                        : 'REQUIRES_REVIEW'),
              currency_review_notes: archiveCurrencyConflict
                ? `Archive currency conflict (${archivedReferral.currency} vs ${r.currency}); payout blocked pending reconciliation.`
                : missingExpectedArchive
                  ? 'Historical referral record missing from V24 archive; payout blocked pending backup verification.'
                  : archivedReferral?.currency_review_notes ??
                    archivedCampaign?.currency_review_notes ??
                    r.currency_review_notes ??
                    (!referralArchiveCertified && !hasDirectLegacyEvidence && !isVerifiedCleanFreshUsd
                      ? 'Historical referral currency review evidence is unavailable; payout is blocked pending backup verification.'
                      : null),
              bonus_amount_rwf: archivedReferral?.bonus_amount_rwf ?? archivedCampaign?.bonus_amount_rwf ?? r.bonus_amount_rwf,
              min_qualifying_task_reward_rwf: archivedCampaign?.min_qualifying_task_reward_rwf ?? r.min_qualifying_task_reward_rwf,
              legacy_history_archived: Boolean(archivedReferral || archivedCampaign),
            };
            const workflowStage = mapReferralWorkflowStage(r.status, r.is_suspicious);
            if (r.referred_type === 'CLIENT' && r.referred_client_id) {
              const [depStats, verifiedDep, taskStats] = await Promise.all([
                db.queryOne<any>(
                  `SELECT
                     SUM(CASE WHEN status = 'SUCCESSFUL' AND verified_at IS NOT NULL AND UPPER(COALESCE(currency, 'USD')) = 'USD' THEN 1 ELSE 0 END) AS ok_cnt,
                     COALESCE(SUM(CASE WHEN status = 'SUCCESSFUL' AND verified_at IS NOT NULL AND UPPER(COALESCE(currency, 'USD')) = 'USD' THEN amount ELSE 0 END), 0) AS ok_sum,
                     SUM(CASE WHEN status != 'SUCCESSFUL' THEN 1 ELSE 0 END) AS non_ok_cnt
                   FROM client_deposits
                   WHERE client_id = ?`,
                  [r.referred_client_id]
                ),
                findVerifiedClientDepositInTrx(db, r.referred_client_id),
                db.queryOne<any>(
                  `SELECT
                     COUNT(*) AS created_cnt,
                     SUM(CASE WHEN submitted_for_approval_at IS NOT NULL OR approval_status IN ('PENDING_APPROVAL','APPROVED','REJECTED','CHANGES_REQUESTED','SUSPENDED') THEN 1 ELSE 0 END) AS submitted_cnt,
                     SUM(CASE WHEN approval_status = 'APPROVED' THEN 1 ELSE 0 END) AS approved_cnt,
                     SUM(CASE WHEN approval_status = 'REJECTED' THEN 1 ELSE 0 END) AS rejected_cnt
                   FROM tasks
                   WHERE client_id = ? AND funding_source_type = 'CLIENT'`,
                  [r.referred_client_id]
                ),
              ]);
              return normalizeHistoricalReferralRow({
                ...r,
                workflow_stage: workflowStage,
                client_journey: {
                  accountStatus: r.referred_client_account_status || 'PENDING_VERIFICATION',
                  verificationStatus: r.referred_client_verification_status || 'PENDING',
                  isVerifiedActive:
                    r.referred_client_account_status === 'ACTIVE' &&
                    r.referred_client_verification_status === 'VERIFIED' &&
                    r.referred_user_status === 'ACTIVE',
                  confirmedDepositsCount: Number(depStats?.ok_cnt || 0),
                  confirmedDepositsTotalUsdCents: Number(depStats?.ok_sum || 0),
                  currency: MARKET_CONFIG.primaryCurrency,
                  hasConfirmedDeposit: Boolean(verifiedDep),
                  pendingOrFailedDepositsCount: Number(depStats?.non_ok_cnt || 0),
                  tasksCreatedCount: Number(taskStats?.created_cnt || 0),
                  tasksSubmittedCount: Number(taskStats?.submitted_cnt || 0),
                  tasksApprovedCount: Number(taskStats?.approved_cnt || 0),
                  tasksRejectedCount: Number(taskStats?.rejected_cnt || 0),
                  rewardEligible: ['ELIGIBLE', 'APPROVED_FOR_PAYMENT', 'PAID'].includes(workflowStage),
                },
              });
            }

            const memStats = await db.queryOne<any>(
              `SELECT
                 COUNT(*) AS submitted_cnt,
                 SUM(CASE WHEN status = 'APPROVED' THEN 1 ELSE 0 END) AS approved_cnt,
                 SUM(CASE WHEN status = 'REJECTED' THEN 1 ELSE 0 END) AS rejected_cnt
               FROM task_submissions
               WHERE user_id = ?`,
              [r.referred_user_id]
            );
            return normalizeHistoricalReferralRow({
              ...r,
              workflow_stage: workflowStage,
              member_journey: {
                userStatus: r.referred_user_status || 'ACTIVE',
                submittedTasksCount: Number(memStats?.submitted_cnt || 0),
                approvedTasksCount: Number(memStats?.approved_cnt || 0),
                rejectedTasksCount: Number(memStats?.rejected_cnt || 0),
                rewardEligible: ['ELIGIBLE', 'APPROVED_FOR_PAYMENT', 'PAID'].includes(workflowStage),
              },
            });
          })
        );

        const allSummaryRows = await db.queryAll<any>(
          `SELECT r.status, r.is_suspicious, r.referred_type
           FROM referrals r
           JOIN users ru ON r.referrer_user_id = ru.id
           JOIN users du ON r.referred_user_id = du.id
           WHERE COALESCE(ru.is_demo, 0) = 0 AND COALESCE(du.is_demo, 0) = 0`,
          []
        );

        const marketingTransactions = await db.queryAll<any>(
          `SELECT t.*, u.email AS actor_email
           FROM referral_marketing_transactions t
           LEFT JOIN users u ON t.actor_id = u.id
           WHERE t.account_id = ?
           ORDER BY t.created_at DESC LIMIT 100`,
          [MARKETING_ACCOUNT_ID]
        );

        const events = await db.queryAll<any>(
          `SELECT e.*, u.email AS actor_email
           FROM referral_events e
           LEFT JOIN users u ON e.actor_id = u.id
           ORDER BY e.created_at DESC LIMIT 100`
        );

        const purchaseCommissionsRaw = await db.queryAll<any>(
          `SELECT rpc.*,
                  ru.email AS referrer_email,
                  rp.first_name AS referrer_first_name,
                  rp.last_name AS referrer_last_name,
                  rec.business_name AS referrer_business_name,
                  du.email AS referred_email,
                  dp.first_name AS referred_first_name,
                  dp.last_name AS referred_last_name,
                  ref_client.business_name AS referred_business_name,
                  r.referral_code_used,
                  r.referrer_type,
                  r.referred_type,
                  wt.transaction_reference AS wallet_transaction_reference,
                  rwt.transaction_reference AS reversal_wallet_transaction_reference
           FROM referral_purchase_commissions rpc
           JOIN referrals r ON rpc.referral_id = r.id
           JOIN users ru ON rpc.referrer_user_id = ru.id
           LEFT JOIN user_profiles rp ON ru.id = rp.user_id
           LEFT JOIN external_clients rec ON r.referrer_client_id = rec.id
           JOIN users du ON rpc.referred_user_id = du.id
           LEFT JOIN user_profiles dp ON du.id = dp.user_id
           LEFT JOIN external_clients ref_client ON r.referred_client_id = ref_client.id
           LEFT JOIN wallet_transactions wt ON rpc.wallet_transaction_id = wt.id
           LEFT JOIN wallet_transactions rwt ON rpc.reversal_wallet_transaction_id = rwt.id
           WHERE COALESCE(ru.is_demo, 0) = 0 AND COALESCE(du.is_demo, 0) = 0
           ORDER BY rpc.created_at DESC LIMIT 200`
        );

        const purchaseCommissions = purchaseCommissionsRaw.map((c) => ({
          ...c,
          commission_rate_percent: Number(c.commission_rate_bps || 1000) / 100,
        }));

        const allRpcSummaryRows = await db.queryAll<any>(
          `SELECT rpc.status, rpc.payment_amount, rpc.commission_amount, rpc.commission_currency
           FROM referral_purchase_commissions rpc
           JOIN users ru ON rpc.referrer_user_id = ru.id
           JOIN users du ON rpc.referred_user_id = du.id
           WHERE COALESCE(ru.is_demo, 0) = 0 AND COALESCE(du.is_demo, 0) = 0`
        );
        const usdRpcSummaryRows = allRpcSummaryRows.filter(
          (c) => String(c.commission_currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() === MARKET_CONFIG.primaryCurrency
        );

        const creditedRpcRows = usdRpcSummaryRows.filter((c) => c.status === 'CREDITED');
        const reversedRpcRows = usdRpcSummaryRows.filter((c) => c.status === 'REVERSED');
        const revPendingRpcRows = usdRpcSummaryRows.filter((c) => c.status === 'REVERSAL_PENDING');
        const blockedRpcRows = usdRpcSummaryRows.filter((c) =>
          ['BLOCKED_SUSPICIOUS', 'BLOCKED_INELIGIBLE', 'CANCELLED_PAYMENT_REVERSED', 'SKIPPED'].includes(c.status)
        );
        const grossCreditedUsdCents = usdRpcSummaryRows
          .filter((c) => ['CREDITED', 'REVERSED', 'REVERSAL_PENDING'].includes(c.status))
          .reduce((s, c) => s + Number(c.commission_amount || 0), 0);
        const reversedUsdCents = reversedRpcRows.reduce((s, c) => s + Number(c.commission_amount || 0), 0);

        const purchaseCommissionSummary = {
          currency: MARKET_CONFIG.primaryCurrency,
          ratePercent: 10,
          rateBps: PURCHASE_COMMISSION_RATE_BPS,
          totalCount: usdRpcSummaryRows.length,
          creditedCount: creditedRpcRows.length,
          reversedCount: reversedRpcRows.length,
          reversalPendingCount: revPendingRpcRows.length,
          blockedCount: blockedRpcRows.length,
          totalGrossCreditedUsdCents: grossCreditedUsdCents,
          totalReversedUsdCents: reversedUsdCents,
          netCreditedUsdCents: grossCreditedUsdCents - reversedUsdCents,
          totalQualifyingPaymentVolumeUsdCents: creditedRpcRows.reduce((s, c) => s + Number(c.payment_amount || 0), 0),
        };

        const metrics = {
          totalReferrals: allSummaryRows.length,
          filteredCount: referrals.length,
          memberReferralsCount: allSummaryRows.filter((r) => r.referred_type === 'MEMBER').length,
          clientReferralsCount: allSummaryRows.filter((r) => r.referred_type === 'CLIENT').length,
          registeredCount: allSummaryRows.filter((r) => r.status === 'REGISTERED' && Number(r.is_suspicious) === 0).length,
          pendingReviewCount: allSummaryRows.filter((r) => ['PENDING_ADMIN_REVIEW', 'QUALIFYING_TASK_COMPLETED'].includes(r.status) && Number(r.is_suspicious) === 0).length,
          pendingBudgetCount: allSummaryRows.filter((r) => r.status === 'PENDING_BUDGET' && Number(r.is_suspicious) === 0).length,
          flaggedCount: allSummaryRows.filter((r) => r.status === 'FLAGGED' || (Number(r.is_suspicious) === 1 && r.status !== 'REJECTED')).length,
          approvedCount: allSummaryRows.filter((r) => r.status === 'APPROVED').length,
          paidCount: allSummaryRows.filter((r) => r.status === 'PAID').length,
          rejectedCount: allSummaryRows.filter((r) => r.status === 'REJECTED').length,
        };

        const reversalPendingData = await listReversalPendingCommissionCases(db);

        res.json({
          operationalCurrency: MARKET_CONFIG.primaryCurrency,
          campaign,
          legacyCampaigns,
          schemaCompatibility,
          marketingAccount,
          legacyMarketingAccounts,
          reconciliation,
          metrics,
          referrals,
          marketingTransactions,
          purchaseCommissionSummary,
          purchaseCommissions,
          reversalPendingSummary: reversalPendingData.summary,
          reversalPendingCases: reversalPendingData.cases,
          events,
        });
      } catch (err: any) {
        res.status(err.statusCode || 500).json({ error: err.message });
      }
    }
  );

  // Dedicated Finance Admin queue for REVERSAL_PENDING purchase commissions
  router.get(
    '/admin/referrals/purchase-commissions/reversal-pending',
    requireAnyPermission(['referrals.view', 'referrals.manage']),
    async (_req: any, res: Response) => {
      try {
        const result = await listReversalPendingCommissionCases(db);
        res.json(result);
      } catch (err: any) {
        res.status(err.statusCode || 500).json({ error: err.message });
      }
    }
  );

  // Auditable Finance Admin resolution workflow for REVERSAL_PENDING purchase commissions
  router.post(
    '/admin/referrals/purchase-commissions/:commissionId/resolve-reversal',
    requirePermission('referrals.manage'),
    async (req: any, res: Response) => {
      if (req.user?.isDemo) {
        return res.status(403).json({ error: 'Demo administrator accounts cannot resolve real referral commission reversals.' });
      }
      const commissionId = sanitizeText(req.params.commissionId, 64);
      const rawAction = sanitizeText(req.body?.action || 'COLLECT_DEBIT', 40).toUpperCase();
      const notes = sanitizeText(req.body?.notes, 500);

      try {
        const outcome = await resolveReversalPendingCommission(db, req.user, {
          commissionId,
          action: rawAction,
          notes,
        });

        if (rawAction !== 'RECHECK') {
          await logAudit(
            req.user.id,
            `REFERRAL_COMMISSION_REVERSAL_${outcome.resolutionStatus}`,
            'REFERRAL_PURCHASE_COMMISSION',
            commissionId,
            {
              action: rawAction,
              notes,
              resolutionStatus: outcome.resolutionStatus,
              adjustmentRequestId: outcome.adjustmentRequest?.id || null,
              walletTransactionId: outcome.transaction?.id || null,
            }
          );
        }

        return res.status(outcome.statusCode).json({
          success: true,
          ...outcome,
        });
      } catch (err: any) {
        if (err.statusCode && err.reconciliationStatus) {
          await logAudit(
            req.user.id,
            `REFERRAL_COMMISSION_REVERSAL_${err.reconciliationStatus}`,
            'REFERRAL_PURCHASE_COMMISSION',
            commissionId,
            {
              action: rawAction,
              notes,
              reconciliationStatus: err.reconciliationStatus,
              shortfallUsdCents: err.shortfallUsdCents,
              availableBalance: err.availableBalance,
              requiredAmount: err.requiredAmount,
            }
          );
        }
        return res.status(err.statusCode || 500).json({
          error: err.message,
          reconciliationStatus: err.reconciliationStatus,
          requiredAmount: err.requiredAmount,
          availableBalance: err.availableBalance,
          shortfallUsdCents: err.shortfallUsdCents,
          isWalletFrozen: err.isWalletFrozen,
          adjustmentRequest: err.adjustmentRequest,
        });
      }
    }
  );

  router.patch(
    '/admin/referrals/campaign',
    requirePermission('referrals.manage'),
    async (req: any, res: Response) => {
      if (req.user?.isDemo) {
        return res.status(403).json({ error: 'Demo administrator accounts cannot update real referral campaign rules.' });
      }
      if (req.body?.bonusAmountRwf !== undefined || req.body?.minQualifyingTaskRewardRwf !== undefined) {
        return res.status(400).json({
          error: 'Legacy RWF campaign fields (bonusAmountRwf, minQualifyingTaskRewardRwf) are no longer accepted. Use USD integer cents fields bonusAmountUsdCents and minQualifyingTaskRewardUsdCents.',
          code: 'LEGACY_RWF_FIELD_FORBIDDEN',
        });
      }
      const {
        isActive,
        bonusAmountUsdCents,
        minQualifyingTaskRewardUsdCents,
        minQualifyingTasks,
        maxTotalBonuses,
        maxBonusesPerReferrer,
        requireVerifiedReferrer,
        startsAt,
        endsAt,
        nameFr,
        nameEn,
        descriptionFr,
        descriptionEn,
        reason,
        currency,
      } = req.body || {};

      if (currency !== undefined && currency !== null && String(currency).trim() !== '') {
        try {
          assertOperationalCurrency(currency, 'referral campaign update');
        } catch (err: any) {
          return res.status(err.statusCode || 400).json({ error: err.message, code: err.code });
        }
      }

      const cleanReason = sanitizeText(reason, 500);
      if (cleanReason.length < 3) {
        return res.status(400).json({ error: 'Audit reason (minimum 3 characters) is required when updating referral campaign settings.' });
      }

      const bonusAmtUsdCents = Number(bonusAmountUsdCents);
      const minRewardAmtUsdCents = Number(minQualifyingTaskRewardUsdCents);
      const minTasks = Number(minQualifyingTasks);

      if (!Number.isSafeInteger(bonusAmtUsdCents) || bonusAmtUsdCents <= 0 || bonusAmtUsdCents > 1_000_000) {
        return res.status(400).json({ error: 'bonusAmountUsdCents must be a positive whole integer between 1 and 1,000,000.' });
      }
      if (!Number.isSafeInteger(minRewardAmtUsdCents) || minRewardAmtUsdCents < 0) {
        return res.status(400).json({ error: 'minQualifyingTaskRewardUsdCents must be a non-negative whole integer.' });
      }
      if (!Number.isSafeInteger(minTasks) || minTasks < 1 || minTasks > 20) {
        return res.status(400).json({ error: 'minQualifyingTasks must be an integer between 1 and 20.' });
      }

      let maxTotal: number | null = null;
      if (maxTotalBonuses !== null && maxTotalBonuses !== undefined && maxTotalBonuses !== '') {
        maxTotal = Number(maxTotalBonuses);
        if (!Number.isSafeInteger(maxTotal) || maxTotal < 1) {
          return res.status(400).json({ error: 'maxTotalBonuses must be a positive integer or null.' });
        }
      }

      let maxPerRef: number | null = null;
      if (maxBonusesPerReferrer !== null && maxBonusesPerReferrer !== undefined && maxBonusesPerReferrer !== '') {
        maxPerRef = Number(maxBonusesPerReferrer);
        if (!Number.isSafeInteger(maxPerRef) || maxPerRef < 1) {
          return res.status(400).json({ error: 'maxBonusesPerReferrer must be a positive integer or null.' });
        }
      }

      const startsSql = startsAt ? toSqlDateTime(new Date(startsAt)) : null;
      const endsSql = endsAt ? toSqlDateTime(new Date(endsAt)) : null;
      if (startsAt && endsAt && new Date(startsAt).getTime() > new Date(endsAt).getTime()) {
        return res.status(400).json({ error: 'Campaign start date must be earlier than end date.' });
      }

      const cleanNameFr = nameFr !== undefined ? sanitizeText(nameFr, 150) : null;
      const cleanNameEn = nameEn !== undefined ? sanitizeText(nameEn, 150) : null;
      const cleanDescFr = descriptionFr !== undefined ? sanitizeText(descriptionFr, 1000) : null;
      const cleanDescEn = descriptionEn !== undefined ? sanitizeText(descriptionEn, 1000) : null;

      const nowSql = toSqlDateTime();
      await db.transaction(async (trx) => {
        await trx.execute(
          `UPDATE referral_campaigns
           SET is_active = ?,
               currency = 'USD',
               bonus_amount_usd_cents = ?,
               min_qualifying_task_reward_usd_cents = ?,
               min_qualifying_tasks = ?,
               max_total_bonuses = ?,
               max_bonuses_per_referrer = ?,
               require_verified_referrer = ?,
               starts_at = ?,
               ends_at = ?,
               name_fr = COALESCE(?, name_fr),
               name_en = COALESCE(?, name_en),
               description_fr = COALESCE(?, description_fr),
               description_en = COALESCE(?, description_en),
               updated_by = ?,
               updated_at = ?
           WHERE id = ?`,
          [
            isActive ? 1 : 0,
            bonusAmtUsdCents,
            minRewardAmtUsdCents,
            minTasks,
            maxTotal,
            maxPerRef,
            requireVerifiedReferrer === false ? 0 : 1,
            startsSql,
            endsSql,
            cleanNameFr || null,
            cleanNameEn || null,
            cleanDescFr || null,
            cleanDescEn || null,
            req.user.id,
            nowSql,
            DEFAULT_CAMPAIGN_ID,
          ]
        );

        await trx.execute(
          `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
           VALUES (?, NULL, ?, ?, 'CAMPAIGN_UPDATED', NULL, ?, ?, ?, ?)`,
          [
            generateId('rev'),
            req.user.id,
            req.user.roles?.[0] || 'ROLE_SUPER_ADMIN',
            isActive ? 'ACTIVE' : 'PAUSED',
            cleanReason,
            JSON.stringify({
              currency: MARKET_CONFIG.primaryCurrency,
              bonusAmountUsdCents: bonusAmtUsdCents,
              minQualifyingTaskRewardUsdCents: minRewardAmtUsdCents,
              minQualifyingTasks: minTasks,
              maxTotalBonuses: maxTotal,
              maxBonusesPerReferrer: maxPerRef,
            }),
            nowSql,
          ]
        );
      });

      await logAudit(req.user.id, 'REFERRAL_CAMPAIGN_UPDATED', 'REFERRAL_CAMPAIGN', DEFAULT_CAMPAIGN_ID, {
        isActive: Boolean(isActive),
        currency: MARKET_CONFIG.primaryCurrency,
        bonusAmountUsdCents: bonusAmtUsdCents,
        minQualifyingTaskRewardUsdCents: minRewardAmtUsdCents,
        minQualifyingTasks: minTasks,
        reason: cleanReason,
      });

      const updatedCampaignRaw = await db.queryOne<any>('SELECT * FROM referral_campaigns WHERE id = ?', [DEFAULT_CAMPAIGN_ID]);
      const updatedCampaign = updatedCampaignRaw
        ? {
            ...updatedCampaignRaw,
            bonusAmountUsdCents: Number(updatedCampaignRaw.bonus_amount_usd_cents ?? 0),
            minQualifyingTaskRewardUsdCents: Number(updatedCampaignRaw.min_qualifying_task_reward_usd_cents ?? 0),
          }
        : null;
      res.json({ success: true, campaign: updatedCampaign });
    }
  );

  router.post(
    '/admin/referrals/budget/allocate',
    requirePermission('referrals.manage'),
    async (req: any, res: Response) => {
      if (req.user?.isDemo) {
        return res.status(403).json({ error: 'Demo administrator accounts cannot allocate real referral marketing budgets.' });
      }
      if (req.body?.amountRwf !== undefined) {
        return res.status(400).json({
          error: 'Legacy RWF field amountRwf is no longer accepted. Use USD integer cents field amountUsdCents.',
          code: 'LEGACY_RWF_FIELD_FORBIDDEN',
        });
      }
      const action = sanitizeText(req.body?.action || 'ALLOCATE', 20).toUpperCase();
      const amountUsdCents = Number(req.body?.amountUsdCents);
      const reason = sanitizeText(req.body?.reason, 500);
      let idempotencyKey: string;
      try {
        idempotencyKey = resolveRequestIdempotencyKey({
          headerValue: req.headers['idempotency-key'],
          bodyValue: req.body?.idempotencyKey,
          fallbackPrefix: `MKT-${action}`,
          generateId,
        });
      } catch (err: any) {
        return res.status(err.statusCode || 400).json({ error: err.message, code: err.code });
      }

      if (req.body?.currency !== undefined && req.body?.currency !== null && String(req.body.currency).trim() !== '') {
        try {
          assertOperationalCurrency(req.body.currency, 'referral marketing budget allocation');
        } catch (err: any) {
          return res.status(err.statusCode || 400).json({ error: err.message, code: err.code });
        }
      }
      if (!['ALLOCATE', 'RECLAIM'].includes(action)) {
        return res.status(400).json({ error: 'Invalid budget action. Use ALLOCATE or RECLAIM.' });
      }
      if (!Number.isSafeInteger(amountUsdCents) || amountUsdCents <= 0) {
        return res.status(400).json({ error: 'amountUsdCents must be a positive whole integer.' });
      }
      if (reason.length < 3) {
        return res.status(400).json({ error: 'Audit reason (minimum 3 characters) is required for marketing budget changes.' });
      }

      try {
        const result = await db.transaction(async (trx) => {
          const txResult = await applyMarketingBudgetTransactionInTrx(trx, {
            accountId: MARKETING_ACCOUNT_ID,
            transactionType: action === 'ALLOCATE' ? 'BUDGET_ALLOCATION' : 'BUDGET_RECLAIM',
            amount: amountUsdCents,
            idempotencyKey,
            actorId: req.user.id,
            reason,
            metadata: { action, amountUsdCents, currency: MARKET_CONFIG.primaryCurrency },
          });

          // When budget is added, unblock PENDING_BUDGET non-flagged USD referrals into PENDING_ADMIN_REVIEW
          let unblockedCount = 0;
          if (action === 'ALLOCATE' && !txResult.idempotentReplay) {
            const avail = Number(txResult.account.available_balance || 0);
            const queued = await trx.queryAll<any>(
              `SELECT r.id, r.bonus_amount_usd_cents
               FROM referrals r
               WHERE r.status = 'PENDING_BUDGET'
                 AND r.is_suspicious = 0
                 AND UPPER(COALESCE(r.currency, 'USD')) = 'USD'
               ORDER BY r.qualified_at ASC`,
              []
            );
            const nowSql = toSqlDateTime();
            let projected = avail;
            for (const q of queued) {
              const qBonusCents = Number(q.bonus_amount_usd_cents ?? 0);
              if (qBonusCents > 0 && projected >= qBonusCents) {
                projected -= qBonusCents;
                await trx.execute(
                  "UPDATE referrals SET status = 'PENDING_ADMIN_REVIEW', updated_at = ? WHERE id = ?",
                  [nowSql, q.id]
                );
                await trx.execute(
                  "UPDATE referral_rewards SET status = 'PENDING_APPROVAL', updated_at = ? WHERE referral_id = ? AND status = 'PENDING_BUDGET'",
                  [nowSql, q.id]
                );
                unblockedCount++;
              }
            }

            await trx.execute(
              `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
               VALUES (?, NULL, ?, ?, 'MARKETING_BUDGET_ALLOCATED', NULL, NULL, ?, ?, ?)`,
              [
                generateId('rev'),
                req.user.id,
                req.user.roles?.[0] || 'ROLE_FINANCE_ADMIN',
                reason,
                JSON.stringify({ amountUsdCents, currency: MARKET_CONFIG.primaryCurrency, unblockedCount }),
                nowSql,
              ]
            );
          }

          return { ...txResult, unblockedCount };
        });

        await logAudit(req.user.id, `REFERRAL_BUDGET_${action}`, 'REFERRAL_MARKETING_ACCOUNT', MARKETING_ACCOUNT_ID, {
          amountUsdCents,
          currency: MARKET_CONFIG.primaryCurrency,
          reason,
          idempotentReplay: result.idempotentReplay,
          unblockedCount: result.unblockedCount,
        });

        const reconciliation = await verifyMarketingBudgetInvariants(MARKETING_ACCOUNT_ID);
        res.status(result.idempotentReplay ? 200 : 201).json({
          success: true,
          idempotentReplay: result.idempotentReplay,
          account: result.account,
          transaction: result.transaction,
          unblockedCount: result.unblockedCount,
          reconciliation,
        });
      } catch (err: any) {
        res.status(err.statusCode || 500).json({ error: err.message });
      }
    }
  );

  router.post(
    '/admin/referrals/:id/decision',
    requirePermission('referrals.manage'),
    async (req: any, res: Response) => {
      if (req.user?.isDemo) {
        return res.status(403).json({ error: 'Demo administrator accounts cannot approve or pay real referral bonuses.' });
      }
      const referralId = req.params.id;
      const action = sanitizeText(req.body?.action, 24).toUpperCase();
      const notes = sanitizeText(req.body?.notes || req.body?.paymentNotes || req.body?.reason, 1000);
      const payoutReferenceInput = sanitizeText(
        req.body?.payoutReference ?? req.body?.paymentReference,
        120
      );
      const paymentMethodInput = sanitizeText(req.body?.paymentMethod, 60).toUpperCase();
      const paymentDateInput = sanitizeText(req.body?.paymentDate, 64);
      const paymentConfirmed = req.body?.paymentConfirmed === true;

      if (req.body?.currency !== undefined && req.body?.currency !== null && String(req.body.currency).trim() !== '') {
        try {
          assertOperationalCurrency(req.body.currency, 'referral bonus decision');
        } catch (err: any) {
          return res.status(err.statusCode || 400).json({ error: err.message, code: err.code });
        }
      }
      if (!['APPROVE', 'PAY', 'REJECT', 'CLEAR_FLAG'].includes(action)) {
        return res.status(400).json({ error: 'Invalid action. Use APPROVE, PAY, REJECT, or CLEAR_FLAG.' });
      }
      if (['REJECT', 'CLEAR_FLAG'].includes(action) && notes.length < 3) {
        return res.status(400).json({ error: `Mandatory audit notes (minimum 3 characters) are required to ${action}.` });
      }

      let paymentDateSql: string | null = null;
      if (action === 'PAY') {
        if (!paymentMethodInput || !(ALLOWED_MANUAL_PAYMENT_METHODS as readonly string[]).includes(paymentMethodInput)) {
          return res.status(400).json({
            error: `Valid manual payment method is required (${ALLOWED_MANUAL_PAYMENT_METHODS.join(', ')}).`,
          });
        }
        if (payoutReferenceInput.length < 4) {
          return res.status(400).json({
            error: 'A unique external payment transaction reference (minimum 4 characters) is mandatory before marking a referral bonus as paid.',
          });
        }
        if (!paymentDateInput) {
          return res.status(400).json({
            error: 'Payment date is mandatory when confirming referral bonus disbursement.',
          });
        }
        const parsedPaymentDate = new Date(
          /^\d{4}-\d{2}-\d{2}$/.test(paymentDateInput) ? `${paymentDateInput}T00:00:00Z` : paymentDateInput
        );
        if (Number.isNaN(parsedPaymentDate.getTime())) {
          return res.status(400).json({ error: 'Invalid payment date format. Provide YYYY-MM-DD or an ISO timestamp.' });
        }
        if (parsedPaymentDate.getTime() > Date.now() + 48 * 3600 * 1000) {
          return res.status(400).json({ error: 'Payment date cannot be in the future.' });
        }
        paymentDateSql = toSqlDateTime(parsedPaymentDate);
        if (!paymentConfirmed) {
          return res.status(400).json({
            error: 'Explicit payment confirmation (paymentConfirmed: true) is required to confirm funds were transferred.',
          });
        }
        if (notes.length < 3) {
          return res.status(400).json({
            error: 'Supporting payment details / confirmation notes (minimum 3 characters) are required.',
          });
        }
      }

      try {
        const result = await db.transaction(async (trx) => {
          // Strict lock ordering: marketing_account -> referral -> referral_reward
          const account = await trx.queryOne<any>(
            'SELECT * FROM referral_marketing_accounts WHERE id = ? FOR UPDATE',
            [MARKETING_ACCOUNT_ID]
          );
          let referral = await trx.queryOne<any>(
            'SELECT * FROM referrals WHERE id = ? FOR UPDATE',
            [referralId]
          );
          if (!referral) {
            throw Object.assign(new Error('Referral record not found.'), { statusCode: 404 });
          }
          referral = await attachArchivedReferralHistory(trx, referral);

          const reward = await trx.queryOne<any>(
            'SELECT * FROM referral_rewards WHERE referral_id = ? FOR UPDATE',
            [referral.id]
          );
          const nowSql = toSqlDateTime();

          if (action === 'CLEAR_FLAG') {
            if (Number(referral.is_suspicious) !== 1 && referral.status !== 'FLAGGED') {
              throw Object.assign(new Error('Referral is not flagged for review.'), { statusCode: 409 });
            }

            const restoredStatus: ReferralStatus = reward
              ? Number(account?.available_balance || 0) >= Number(reward.amount || 0)
                ? 'PENDING_ADMIN_REVIEW'
                : 'PENDING_BUDGET'
              : 'REGISTERED';

            await trx.execute(
              `UPDATE referrals
               SET is_suspicious = 0, status = ?, reviewed_by = ?, reviewed_at = ?, review_notes = ?, updated_at = ?
               WHERE id = ?`,
              [restoredStatus, req.user.id, nowSql, notes, nowSql, referral.id]
            );

            if (referral.fraud_flag_id) {
              const clearedStatus = assertValidFraudFlagStatus('CLEARED');
              await trx.execute(
                `UPDATE fraud_flags
                 SET status = ?, resolved_by = ?, resolution_notes = ?, updated_at = ?
                 WHERE id = ?`,
                [clearedStatus, req.user.id, notes, nowSql, referral.fraud_flag_id]
              );
            }

            await trx.execute(
              `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, created_at)
               VALUES (?, ?, ?, ?, 'REFERRAL_FLAG_CLEARED', ?, ?, ?, ?)`,
              [
                generateId('rev'),
                referral.id,
                req.user.id,
                req.user.roles?.[0] || 'ROLE_SUPER_ADMIN',
                referral.status,
                restoredStatus,
                notes,
                nowSql,
              ]
            );

            // Release any held BLOCKED_SUSPICIOUS package purchase commissions whose underlying payment is still SUCCESSFUL
            const heldCommissions = await trx.queryAll<any>(
              `SELECT rpc.*, mp.status AS payment_status
               FROM referral_purchase_commissions rpc
               JOIN membership_payments mp ON rpc.payment_id = mp.id
               WHERE rpc.referral_id = ? AND rpc.status = 'BLOCKED_SUSPICIOUS' AND rpc.wallet_transaction_id IS NULL
               FOR UPDATE`,
              [referral.id]
            );
            let releasedCommissionsCount = 0;
            for (const hc of heldCommissions) {
              if (hc.payment_status !== 'SUCCESSFUL') continue;
              const referrerElig = await checkUserReferralEligibility(hc.referrer_user_id, trx);
              if (!referrerElig.eligible) continue;
              const commCurr = String(hc.commission_currency || '').trim().toUpperCase();
              if (!isOperationalCurrency(commCurr) || Number(hc.commission_amount || 0) <= 0) continue;
              const wallet = await ensureReferrerWalletInTrx(trx, hc.referrer_user_id, commCurr);
              const walletCurr = String(wallet.currency || '').trim().toUpperCase();
              if (!isOperationalCurrency(walletCurr) || walletCurr !== commCurr) continue;

              const txRes = await applyWalletTransactionInTrx(trx, {
                userId: hc.referrer_user_id,
                transactionType: 'REFERRAL_COMMISSION',
                transactionCategory: 'REFERRAL_COMMISSION',
                direction: 'CREDIT',
                amount: Number(hc.commission_amount),
                currency: commCurr,
                bucketTarget: 'AVAILABLE',
                status: 'COMPLETED',
                referenceType: 'MEMBERSHIP_PAYMENT',
                referenceId: hc.payment_id,
                fundingSourceType: 'PACKAGE_PURCHASE_REFERRAL_COMMISSION',
                fundingClassification: 'REFERRAL_COMMISSION_10PCT',
                isWithdrawable: true,
                actorId: req.user.id,
                description: `10% referral commission (${hc.package_name || 'Package'}) released after compliance flag clearance`,
                reason: notes,
                externalReference: hc.provider_reference || hc.external_transaction_id || hc.payment_id,
                metadata: {
                  commissionId: hc.id,
                  referralId: referral.id,
                  paymentId: hc.payment_id,
                  releasedOnClearFlagBy: req.user.id,
                },
                idempotencyKey: hc.idempotency_key || `REF-COM-${hc.payment_id}`,
              });

              await trx.execute(
                `UPDATE referral_purchase_commissions
                 SET status = 'CREDITED',
                     wallet_id = ?,
                     wallet_transaction_id = ?,
                     credited_at = ?,
                     notes = ?,
                     updated_at = ?
                 WHERE id = ?`,
                [
                  txRes.wallet.id,
                  txRes.transaction.id,
                  nowSql,
                  `Released after admin cleared compliance flag: ${notes}`,
                  nowSql,
                  hc.id,
                ]
              );

              await trx.execute(
                `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
                 VALUES (?, ?, ?, ?, 'PURCHASE_COMMISSION_CREDITED', 'BLOCKED_SUSPICIOUS', 'CREDITED', ?, ?, ?)`,
                [
                  generateId('rev'),
                  referral.id,
                  req.user.id,
                  req.user.roles?.[0] || 'ROLE_SUPER_ADMIN',
                  `Released 10% purchase commission (${Number(hc.commission_amount).toLocaleString()} ${commCurr}) after clearing flag.`,
                  JSON.stringify({ commissionId: hc.id, paymentId: hc.payment_id, walletTransactionId: txRes.transaction.id }),
                  nowSql,
                ]
              );

              await trx.execute(
                `INSERT INTO notifications (id, user_id, title, message, type)
                 VALUES (?, ?, '10% Referral Commission Released!', ?, 'SUCCESS')`,
                [
                  generateId('notif'),
                  hc.referrer_user_id,
                  `Your 10% referral commission of ${Number(hc.commission_amount).toLocaleString()} ${commCurr} (${hc.package_name}) has been credited to your wallet following compliance verification.`,
                ]
              );
              releasedCommissionsCount += 1;
            }

            const updated = await trx.queryOne<any>('SELECT * FROM referrals WHERE id = ?', [referral.id]);
            return { referral: updated, reward, releasedCommissionsCount };
          }

          if (action === 'APPROVE') {
            if (Number(referral.is_suspicious) === 1 || referral.status === 'FLAGGED') {
              throw Object.assign(
                new Error('Cannot approve a flagged suspicious referral. Clear the compliance flag or reject the referral first.'),
                { statusCode: 409 }
              );
            }
            if (!['PENDING_ADMIN_REVIEW', 'PENDING_BUDGET', 'QUALIFYING_TASK_COMPLETED'].includes(referral.status) || !reward) {
              throw Object.assign(
                new Error(`Referral in '${referral.status}' status is not eligible for bonus approval. Completing the qualifying milestone is required.`),
                { statusCode: 409 }
              );
            }
            if (reward.status === 'APPROVED' || reward.status === 'PAID') {
              throw Object.assign(new Error(`Referral bonus has already been ${reward.status.toLowerCase()}.`), {
                statusCode: 409,
              });
            }
            assertReferralUsdDecisionAllowed(referral, reward);

            // Re-verify genuine qualifying milestone depending on referred account type
            if (referral.referred_type === 'CLIENT') {
              const clientRec = await trx.queryOne<any>(
                `SELECT ec.*, u.status AS user_status, u.deleted_at
                 FROM external_clients ec
                 JOIN users u ON ec.user_id = u.id
                 WHERE ec.user_id = ? LIMIT 1`,
                [referral.referred_user_id]
              );
              if (
                !clientRec ||
                clientRec.deleted_at ||
                clientRec.user_status !== 'ACTIVE' ||
                clientRec.account_status !== 'ACTIVE' ||
                clientRec.verification_status !== 'VERIFIED'
              ) {
                throw Object.assign(
                  new Error('Referred external client is not currently ACTIVE and VERIFIED.'),
                  { statusCode: 409 }
                );
              }
              const confirmedDep = await findVerifiedClientDepositInTrx(trx, clientRec.id);
              if (!confirmedDep) {
                throw Object.assign(
                  new Error('Referred external client does not have a confirmed SUCCESSFUL prepaid USD deposit.'),
                  { statusCode: 409 }
                );
              }
              const approvedTask = await trx.queryOne<any>(
                `SELECT id FROM tasks
                 WHERE client_id = ?
                   AND funding_source_type = 'CLIENT'
                   AND approval_status = 'APPROVED'
                   AND funding_status IN ('RESERVED', 'PARTIALLY_SPENT', 'FULLY_SPENT')
                   AND UPPER(COALESCE(currency, 'USD')) = 'USD'
                   AND total_budget > 0
                 LIMIT 1`,
                [clientRec.id]
              );
              if (!approvedTask) {
                throw Object.assign(
                  new Error('Referred external client does not have an admin-approved funded USD task.'),
                  { statusCode: 409 }
                );
              }
            } else {
              const verifiedApproval = await trx.queryOne<any>(
                `SELECT ra.id
                 FROM reward_approvals ra
                 JOIN task_submissions ts ON ra.submission_id = ts.id
                 JOIN tasks t ON ra.task_id = t.id
                 WHERE ra.user_id = ?
                   AND ts.status = 'APPROVED'
                   AND UPPER(COALESCE(t.currency, 'USD')) = 'USD'
                   AND UPPER(COALESCE(ra.currency, 'USD')) = 'USD'
                 LIMIT 1`,
                [referral.referred_user_id]
              );
              if (!verifiedApproval) {
                throw Object.assign(
                  new Error('Referred member does not have an approved qualifying USD task submission.'),
                  { statusCode: 409 }
                );
              }
            }

            const bonusAmount = Number(reward.amount || 0);
            const reserveRes = await applyMarketingBudgetTransactionInTrx(trx, {
              accountId: MARKETING_ACCOUNT_ID,
              transactionType: 'BONUS_RESERVATION',
              amount: bonusAmount,
              referralId: referral.id,
              rewardId: reward.id,
              idempotencyKey: `REF-RES-${referral.id}`,
              actorId: req.user.id,
              reason: notes || `Admin approved one-level referral bonus for ${referral.referral_code_used}`,
              metadata: {
                referrerUserId: referral.referrer_user_id,
                referredUserId: referral.referred_user_id,
                referredType: referral.referred_type,
              },
            });

            await trx.execute(
              `UPDATE referrals
               SET status = 'APPROVED', reviewed_by = ?, reviewed_at = ?, review_notes = ?, updated_at = ?
               WHERE id = ?`,
              [req.user.id, nowSql, notes || 'Approved from AURUM marketing budget', nowSql, referral.id]
            );

            await trx.execute(
              `UPDATE referral_rewards
               SET status = 'APPROVED', reserve_tx_id = ?, approved_by = ?, approved_at = ?, updated_at = ?
               WHERE id = ?`,
              [reserveRes.transaction.id, req.user.id, nowSql, nowSql, reward.id]
            );

            const acctCurrency = String(account?.currency || reward.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
            await trx.execute(
              `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
               VALUES (?, ?, ?, ?, 'REFERRAL_BONUS_APPROVED', ?, 'APPROVED', ?, ?, ?)`,
              [
                generateId('rev'),
                referral.id,
                req.user.id,
                req.user.roles?.[0] || 'ROLE_FINANCE_ADMIN',
                referral.status,
                notes || `Reserved ${formatCurrency(bonusAmount, acctCurrency)} from marketing budget.`,
                JSON.stringify({ rewardId: reward.id, bonusAmountUsdCents: bonusAmount, currency: acctCurrency, reserveTxId: reserveRes.transaction.id }),
                nowSql,
              ]
            );

            await trx.execute(
              `INSERT INTO notifications (id, user_id, title, message, type)
               VALUES (?, ?, 'Referral Bonus Approved', ?, 'SUCCESS')`,
              [
                generateId('notif'),
                referral.referrer_user_id,
                `Your ${formatCurrency(bonusAmount, acctCurrency)} referral bonus has been approved from AURUM's marketing budget and queued for settlement.`,
              ]
            );

            const updated = await trx.queryOne<any>('SELECT * FROM referrals WHERE id = ?', [referral.id]);
            const updatedReward = await trx.queryOne<any>('SELECT * FROM referral_rewards WHERE id = ?', [reward.id]);
            return { referral: updated, reward: updatedReward, account: reserveRes.account };
          }

          if (action === 'PAY') {
            if (Number(referral.is_suspicious) === 1 || referral.status === 'FLAGGED') {
              throw Object.assign(
                new Error('Cannot confirm payment for a flagged suspicious referral.'),
                { statusCode: 409 }
              );
            }
            if (referral.status !== 'APPROVED' || !reward || reward.status !== 'APPROVED') {
              throw Object.assign(
                new Error(`Only APPROVED referral bonuses can be confirmed as paid (current status: ${referral.status}).`),
                { statusCode: 409 }
              );
            }
            assertReferralUsdDecisionAllowed(referral, reward);

            // Enforce globally unique manual payout reference across both referral tables
            const dupRewardRef = await trx.queryOne<any>(
              'SELECT id FROM referral_rewards WHERE payout_reference = ? LIMIT 1',
              [payoutReferenceInput]
            );
            const dupReferralRef = await trx.queryOne<any>(
              'SELECT id FROM referrals WHERE payout_reference = ? LIMIT 1',
              [payoutReferenceInput]
            );
            if (dupRewardRef || dupReferralRef) {
              throw Object.assign(
                new Error(`Duplicate payment reference: '${payoutReferenceInput}' has already been recorded on another referral payout.`),
                { statusCode: 409 }
              );
            }

            const bonusAmount = Number(reward.amount || 0);
            const payRes = await applyMarketingBudgetTransactionInTrx(trx, {
              accountId: MARKETING_ACCOUNT_ID,
              transactionType: 'BONUS_DISBURSEMENT',
              amount: bonusAmount,
              referralId: referral.id,
              rewardId: reward.id,
              idempotencyKey: `REF-PAY-${referral.id}`,
              actorId: req.user.id,
              reason: notes || `Manual referral bonus settlement (${paymentMethodInput}: ${payoutReferenceInput})`,
              metadata: {
                payoutReference: payoutReferenceInput,
                paymentMethod: paymentMethodInput,
                paymentDate: paymentDateSql,
                paymentConfirmed: true,
                referrerUserId: referral.referrer_user_id,
              },
            });

            await trx.execute(
              `UPDATE referrals
               SET status = 'PAID',
                   paid_by = ?,
                   paid_at = ?,
                   payout_reference = ?,
                   payment_method = ?,
                   payment_date = ?,
                   payment_notes = ?,
                   payment_confirmed = 1,
                   payment_confirmed_at = ?,
                   updated_at = ?
               WHERE id = ?`,
              [
                req.user.id,
                nowSql,
                payoutReferenceInput,
                paymentMethodInput,
                paymentDateSql,
                notes,
                nowSql,
                nowSql,
                referral.id,
              ]
            );

            await trx.execute(
              `UPDATE referral_rewards
               SET status = 'PAID',
                   disburse_tx_id = ?,
                   paid_by = ?,
                   paid_at = ?,
                   payout_reference = ?,
                   payment_method = ?,
                   payment_date = ?,
                   payment_notes = ?,
                   payment_confirmed = 1,
                   payment_confirmed_at = ?,
                   updated_at = ?
               WHERE id = ?`,
              [
                payRes.transaction.id,
                req.user.id,
                nowSql,
                payoutReferenceInput,
                paymentMethodInput,
                paymentDateSql,
                notes,
                nowSql,
                nowSql,
                reward.id,
              ]
            );

            const acctCurrency = String(account?.currency || reward.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
            await trx.execute(
              `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at)
               VALUES (?, ?, ?, ?, 'REFERRAL_BONUS_PAID', 'APPROVED', 'PAID', ?, ?, ?)`,
              [
                generateId('rev'),
                referral.id,
                req.user.id,
                req.user.roles?.[0] || 'ROLE_FINANCE_ADMIN',
                `Manual payout confirmed via ${paymentMethodInput} (Ref: ${payoutReferenceInput}): ${notes}`,
                JSON.stringify({
                  rewardId: reward.id,
                  bonusAmountUsdCents: bonusAmount,
                  currency: acctCurrency,
                  payoutReference: payoutReferenceInput,
                  paymentMethod: paymentMethodInput,
                  paymentDate: paymentDateSql,
                  paymentConfirmed: true,
                }),
                nowSql,
              ]
            );

            await trx.execute(
              `INSERT INTO notifications (id, user_id, title, message, type)
               VALUES (?, ?, 'Referral Bonus Paid', ?, 'PAYMENT')`,
              [
                generateId('notif'),
                referral.referrer_user_id,
                `Your ${formatCurrency(bonusAmount, acctCurrency)} referral bonus has been settled from AURUM's marketing budget via ${paymentMethodInput} (Reference: ${payoutReferenceInput}).`,
              ]
            );

            const updated = await trx.queryOne<any>('SELECT * FROM referrals WHERE id = ?', [referral.id]);
            const updatedReward = await trx.queryOne<any>('SELECT * FROM referral_rewards WHERE id = ?', [reward.id]);
            return { referral: updated, reward: updatedReward, account: payRes.account };
          }

          // REJECT
          if (referral.status === 'PAID' || reward?.status === 'PAID') {
            throw Object.assign(new Error('Cannot reject a referral bonus that has already been paid.'), {
              statusCode: 409,
            });
          }
          if (referral.status === 'REJECTED') {
            throw Object.assign(new Error('Referral has already been rejected.'), { statusCode: 409 });
          }

          let updatedAccount = account;
          if (reward && reward.status === 'APPROVED') {
            const relRes = await applyMarketingBudgetTransactionInTrx(trx, {
              accountId: MARKETING_ACCOUNT_ID,
              transactionType: 'BONUS_RELEASE',
              amount: Number(reward.amount || 0),
              referralId: referral.id,
              rewardId: reward.id,
              idempotencyKey: `REF-REL-${referral.id}`,
              actorId: req.user.id,
              reason: `Released reserved bonus after rejection: ${notes}`,
            });
            updatedAccount = relRes.account;
          }

          await trx.execute(
            `UPDATE referrals
             SET status = 'REJECTED', reviewed_by = ?, reviewed_at = ?, review_notes = ?, updated_at = ?
             WHERE id = ?`,
            [req.user.id, nowSql, notes, nowSql, referral.id]
          );

          if (reward) {
            await trx.execute(
              `UPDATE referral_rewards
               SET status = 'REJECTED', rejection_reason = ?, updated_at = ?
               WHERE id = ?`,
              [notes, nowSql, reward.id]
            );
          }

          if (referral.fraud_flag_id) {
            const confirmedAbuseStatus = assertValidFraudFlagStatus('CONFIRMED_ABUSE');
            await trx.execute(
              `UPDATE fraud_flags
               SET status = ?, resolved_by = ?, resolution_notes = ?, updated_at = ?
               WHERE id = ?`,
              [confirmedAbuseStatus, req.user.id, notes, nowSql, referral.fraud_flag_id]
            );
          }

          await trx.execute(
            `INSERT INTO referral_events (id, referral_id, actor_id, actor_role, event_type, previous_status, new_status, notes, created_at)
             VALUES (?, ?, ?, ?, 'REFERRAL_REJECTED', ?, 'REJECTED', ?, ?)`,
            [
              generateId('rev'),
              referral.id,
              req.user.id,
              req.user.roles?.[0] || 'ROLE_FINANCE_ADMIN',
              referral.status,
              notes,
              nowSql,
            ]
          );

          const updated = await trx.queryOne<any>('SELECT * FROM referrals WHERE id = ?', [referral.id]);
          const updatedReward = reward
            ? await trx.queryOne<any>('SELECT * FROM referral_rewards WHERE id = ?', [reward.id])
            : null;
          return { referral: updated, reward: updatedReward, account: updatedAccount };
        });

        await logAudit(req.user.id, `REFERRAL_${action}`, 'REFERRAL', referralId, {
          notes,
          currency: result.reward?.currency || result.referral?.currency || MARKET_CONFIG.primaryCurrency,
          bonusAmountUsdCents: result.reward?.amount ?? result.referral?.bonus_amount_usd_cents ?? null,
          payoutReference: result.referral?.payout_reference || null,
          paymentMethod: result.referral?.payment_method || null,
          paymentDate: result.referral?.payment_date || null,
          paymentConfirmed: action === 'PAY' ? true : undefined,
        });

        res.json({ success: true, ...result });
      } catch (err: any) {
        res.status(err.statusCode || 500).json({ error: err.message, ...(err.code ? { code: err.code } : {}) });
      }
    }
  );

  return router;
}
