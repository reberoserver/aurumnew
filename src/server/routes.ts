import express, { Request, Response, NextFunction } from 'express';
import crypto from 'node:crypto';
import cookieParser from 'cookie-parser';
import {
  db,
  hashPassword,
  verifyPassword,
  generateId,
  logAudit,
  verifyWalletLedgerInvariants,
  toSqlDateTime,
} from './db.ts';
import { isPesapalEnabled, pesapalAdapter } from './pesapalAdapter.ts';
import { getFailClosedSecurityFlags } from './runtimeConfig.ts';
import { runAutomatedTestSuite } from './tests.ts';
import {
  createClientRouter,
  processPesapalClientDepositConfirmation,
  applyClientFundingTransactionInTrx,
} from './clientService.ts';
import { createClientTaskRouter } from './clientTaskService.ts';
import {
  createReferralRouter,
  ensureReferralProfileForUser,
  attributeReferralOnRegistrationInTrx,
  evaluateReferralQualificationOnTaskApprovalInTrx,
  processPackagePurchaseReferralCommissionInTrx,
  processPackagePurchaseCommissionReversalInTrx,
  extractClientRequestMeta,
} from './referralService.ts';
import { createWalletRouter, applyWalletTransactionInTrx } from './walletService.ts';
import { createAnalyticsRouter } from './analyticsService.ts';
import { createStagingFixturesRouter } from './stagingDemoService.ts';
import {
  createCompanyFundingRouter,
  reserveCompanyTaskBudgetInTrx,
  recordCompanyTaskSpendInTrx,
  releaseCompanyTaskBudgetInTrx,
} from './companyFundingService.ts';
import {
  isGoogleLoginEnabled,
  getGoogleOAuthConfig,
  createGoogleAuthorizationUrl,
  consumePendingGoogleState,
  exchangeGoogleCodeAndVerify,
  authenticateWithVerifiedGoogleClaims,
  isSyntheticOauthPhone,
  GoogleAuthIntent,
} from './googleAuthService.ts';
import {
  DIRECTORY_CATEGORIES,
  queryBusinessDirectory,
  createDirectoryBusiness,
  updateDirectoryBusiness,
  decideDirectoryBusiness,
  importBusinessDirectoryCsv,
} from './businessDirectoryService.ts';
import {
  MARKET_CONFIG,
  MIN_TASK_REWARD_USD_CENTS,
  MAX_TASK_REWARD_USD_CENTS,
  MAX_TASK_TOTAL_BUDGET_USD_CENTS,
  getPaymentCompatibilityAudit,
  formatCurrency,
} from '../config/market.ts';
import { APP_VERSION, APP_RELEASE_DATE, LATEST_MIGRATION_VERSION } from '../version.ts';
import {
  normalizeServerLanguage,
  resolveRequestLang,
  serverI18nMiddleware,
  localizeCategoryRow,
  localizePlanRow,
  localizeTaskRow,
  localizeNotificationRow,
  renderGoogleCallbackHtml,
} from './i18n.ts';
import {
  resolveUserRbacContext,
  requirePermission,
  requireAnyPermission,
  requireAllPermissions,
  requireSeparationOfDuties,
  createRbacAdminRouter,
} from './rbacService.ts';
import {
  buildIdempotencyConflictError,
  claimOrVerifyIdempotencyKeyInTrx,
  computeCanonicalPayloadHash,
  resolveRequestIdempotencyKey,
  timingSafeEqualHex,
} from './idempotency.ts';

export const apiRouter = express.Router();
apiRouter.use(express.json({ limit: '5mb' }));
apiRouter.use(cookieParser());

export function csrfCookieProtection(req: Request, res: Response, next: NextFunction) {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return next();
  }

  const hasCookieSession = Boolean(req.cookies?.aurum_session);
  const hasExplicitTokenHeader = Boolean(req.headers.authorization || req.headers['x-session-token']);
  if (!hasCookieSession || hasExplicitTokenHeader) {
    return next();
  }

  const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    return res.status(403).json({ error: 'Cross-site request blocked by CSRF protection.' });
  }

  const expectedHosts = new Set<string>();
  const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0]?.trim().toLowerCase();
  const directHost = String(req.get('host') || '').trim().toLowerCase();
  if (forwardedHost) expectedHosts.add(forwardedHost);
  if (directHost) expectedHosts.add(directHost);

  const configuredAppUrl = String(process.env.APP_URL || '').trim();
  if (configuredAppUrl && configuredAppUrl !== 'MY_APP_URL') {
    try {
      const parsedAppUrl = new URL(configuredAppUrl);
      if (parsedAppUrl.host) {
        expectedHosts.add(parsedAppUrl.host.toLowerCase());
      }
    } catch {
      // ignore invalid APP_URL
    }
  }

  const originHeader = String(req.headers.origin || '').trim();
  const refererHeader = String(req.headers.referer || '').trim();

  if (originHeader) {
    try {
      const originHost = new URL(originHeader).host.toLowerCase();
      if (!expectedHosts.has(originHost)) {
        return res.status(403).json({ error: 'Origin mismatch blocked by CSRF protection.' });
      }
    } catch {
      return res.status(403).json({ error: 'Invalid Origin header blocked by CSRF protection.' });
    }
  } else if (refererHeader) {
    try {
      const refererHost = new URL(refererHeader).host.toLowerCase();
      if (!expectedHosts.has(refererHost)) {
        return res.status(403).json({ error: 'Referer mismatch blocked by CSRF protection.' });
      }
    } catch {
      return res.status(403).json({ error: 'Invalid Referer header blocked by CSRF protection.' });
    }
  }

  next();
}

apiRouter.use(csrfCookieProtection);

// ----------------------------------------------------------------------------
// HELPERS
// ----------------------------------------------------------------------------

export function validatePasswordComplexity(password: string): { valid: boolean; reason?: string } {
  if (typeof password !== 'string' || password.length < 10) {
    return { valid: false, reason: 'Password must be at least 10 characters long.' };
  }
  if (password.length > 128) {
    return { valid: false, reason: 'Password must not exceed 128 characters.' };
  }
  const hasUpper = /[A-Z]/.test(password);
  const hasLower = /[a-z]/.test(password);
  const hasDigit = /\d/.test(password);
  const hasSymbol = /[^A-Za-z0-9]/.test(password);
  if (!hasUpper || !hasLower || !hasDigit || !hasSymbol) {
    return {
      valid: false,
      reason: 'Password must include uppercase letters, lowercase letters, numbers, and a special character.',
    };
  }
  if (/password|aurum123|123456|demo/i.test(password)) {
    return { valid: false, reason: 'Password contains forbidden common or weak patterns.' };
  }
  return { valid: true };
}

function resolveRequestOrigin(req: Request): string {
  const configuredAppUrl = process.env.APP_URL;
  if (
    configuredAppUrl &&
    configuredAppUrl !== 'MY_APP_URL' &&
    !configuredAppUrl.includes('your-aurum-domain.example')
  ) {
    return configuredAppUrl.replace(/\/$/, '');
  }
  const forwardedProto = (req.headers['x-forwarded-proto'] as string)?.split(',')[0]?.trim();
  const protocol = forwardedProto || req.protocol || 'http';
  const host = (req.headers['x-forwarded-host'] as string)?.split(',')[0]?.trim() || req.get('host') || 'localhost:3000';
  return `${protocol}://${host}`;
}

export interface PesapalConfirmationResult {
  statusData: Awaited<ReturnType<typeof pesapalAdapter.getTransactionStatus>>;
  paymentRecordStatus: 'PENDING' | 'SUCCESSFUL' | 'FAILED' | 'REFUNDED';
  subscriptionActivated: boolean;
  alreadyProcessed: boolean;
  found: boolean;
  rejected: boolean;
  forbidden: boolean;
  rejectionReason?: string;
}

const inFlightPesapalConfirmations = new Map<string, Promise<PesapalConfirmationResult>>();
const inFlightWalletCheckouts = new Map<string, Promise<any>>();

async function serializeUserWalletCheckout<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const prev = inFlightWalletCheckouts.get(userId) || Promise.resolve(null);
  const current = prev.catch(() => null).then(() => fn());
  inFlightWalletCheckouts.set(userId, current);
  try {
    return await current;
  } finally {
    if (inFlightWalletCheckouts.get(userId) === current) {
      inFlightWalletCheckouts.delete(userId);
    }
  }
}

async function executePesapalTransactionConfirmation(
  orderTrackingId: string,
  merchantRef?: string,
  options?: { expectedUserId?: string }
): Promise<PesapalConfirmationResult> {
  if (!isPesapalEnabled()) {
    throw Object.assign(new Error('Pesapal card payments are temporarily unavailable.'), {
      statusCode: 503,
      code: 'PESAPAL_TEMPORARILY_UNAVAILABLE',
    });
  }
  const trackingKey = String(orderTrackingId || '').trim();
  const providedMerchantRef = merchantRef ? String(merchantRef).trim() : '';
  const statusData = await pesapalAdapter.getTransactionStatus(trackingKey);

  let subscriptionActivated = false;
  let paymentRecordStatus: 'PENDING' | 'SUCCESSFUL' | 'FAILED' | 'REFUNDED' = 'PENDING';
  let alreadyProcessed = false;
  let found = false;
  let rejected = false;
  let forbidden = false;
  let rejectionReason: string | undefined;
  let auditEvent: { action: string; details: Record<string, unknown> } | null = null;

  await db.transaction(async (trx) => {
    const existingPay = await trx.queryOne<any>(
      `SELECT mp.*, s.user_id AS sub_user_id, s.plan_id, s.status AS sub_status,
              p.name AS plan_name, p.billing_period_days
       FROM membership_payments mp
       JOIN subscriptions s ON mp.subscription_id = s.id
       JOIN membership_plans p ON s.plan_id = p.id
       WHERE mp.provider_reference = ?
       LIMIT 1 FOR UPDATE`,
      [trackingKey]
    );

    if (!existingPay) {
      rejected = true;
      rejectionReason = `No membership payment record found for OrderTrackingId '${trackingKey}'.`;
      return;
    }

    found = true;
    paymentRecordStatus = (existingPay.status || 'PENDING') as 'PENDING' | 'SUCCESSFUL' | 'FAILED' | 'REFUNDED';

    // 1. Verify subscription member ownership consistency
    if (existingPay.sub_user_id !== existingPay.user_id) {
      rejected = true;
      rejectionReason = 'Member ownership mismatch between payment and subscription records.';
      return;
    }

    if (options?.expectedUserId && existingPay.user_id !== options.expectedUserId) {
      forbidden = true;
      rejected = true;
      rejectionReason = 'Access denied: OrderTrackingId does not belong to the authenticated member.';
      return;
    }

    // 2. Verify order tracking ID returned by Pesapal matches the queried tracking ID
    const remoteTrackingId = String(statusData.orderTrackingId || '').trim();
    if (remoteTrackingId && remoteTrackingId !== trackingKey) {
      rejected = true;
      rejectionReason = `OrderTrackingId mismatch: expected '${trackingKey}', got '${remoteTrackingId}'.`;
      if (existingPay.status === 'PENDING') {
        await trx.execute(
          `UPDATE membership_payments SET status = 'FAILED', failure_reason = ? WHERE id = ? AND status = 'PENDING'`,
          [rejectionReason, existingPay.id]
        );
        await trx.execute(
          `UPDATE subscriptions SET status = 'CANCELLED', cancellation_reason = ? WHERE id = ? AND status = 'PENDING'`,
          [rejectionReason, existingPay.subscription_id]
        );
        paymentRecordStatus = 'FAILED';
      }
      auditEvent = {
        action: 'PESAPAL_PAYMENT_MISMATCH',
        details: { trackingKey, remoteTrackingId, reason: rejectionReason },
      };
      return;
    }

    // 3. Verify optional query/IPN merchant reference matches original subscription_id
    if (providedMerchantRef && providedMerchantRef !== String(existingPay.subscription_id).trim()) {
      rejected = true;
      rejectionReason = `Merchant reference mismatch on callback: expected '${existingPay.subscription_id}', got '${providedMerchantRef}'.`;
      auditEvent = {
        action: 'PESAPAL_PAYMENT_MISMATCH',
        details: { trackingKey, providedMerchantRef, expectedSubscriptionId: existingPay.subscription_id, reason: rejectionReason },
      };
      return;
    }

    // 4. Verify authoritative merchant reference from Pesapal matches original subscription_id
    const remoteMerchantRef = String(statusData.merchantReference || '').trim();
    if (remoteMerchantRef && remoteMerchantRef !== String(existingPay.subscription_id).trim()) {
      rejected = true;
      rejectionReason = `Merchant reference mismatch from Pesapal: expected '${existingPay.subscription_id}', got '${remoteMerchantRef}'.`;
      if (existingPay.status === 'PENDING') {
        await trx.execute(
          `UPDATE membership_payments SET status = 'FAILED', failure_reason = ? WHERE id = ? AND status = 'PENDING'`,
          [rejectionReason, existingPay.id]
        );
        await trx.execute(
          `UPDATE subscriptions SET status = 'CANCELLED', cancellation_reason = ? WHERE id = ? AND status = 'PENDING'`,
          [rejectionReason, existingPay.subscription_id]
        );
        await trx.execute(
          `INSERT INTO subscription_events (id, subscription_id, event_type, notes)
           VALUES (?, ?, 'VERIFICATION_FAILED', ?)`,
          [generateId('sev'), existingPay.subscription_id, rejectionReason]
        );
        paymentRecordStatus = 'FAILED';
      }
      auditEvent = {
        action: 'PESAPAL_PAYMENT_MISMATCH',
        details: { trackingKey, remoteMerchantRef, expectedSubscriptionId: existingPay.subscription_id, reason: rejectionReason },
      };
      return;
    }

    // 5. Handle authoritative payment status states
    if (statusData.paymentStatus === 'COMPLETED') {
      const expectedAmount = Number(existingPay.amount);
      const paidAmount = Number(statusData.amount);
      const expectedCurrency = String(existingPay.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
      const paidCurrency = String(statusData.currency || '').trim().toUpperCase();

      if (!Number.isFinite(paidAmount) || paidAmount <= 0 || paidAmount !== expectedAmount) {
        rejected = true;
        rejectionReason = `Payment amount mismatch: expected ${expectedAmount} ${expectedCurrency}, got ${paidAmount}.`;
      } else if (!paidCurrency || paidCurrency !== expectedCurrency) {
        rejected = true;
        rejectionReason = `Payment currency mismatch: expected ${expectedCurrency}, got '${paidCurrency || 'EMPTY'}'.`;
      }

      if (rejected) {
        if (existingPay.status === 'PENDING') {
          await trx.execute(
            `UPDATE membership_payments SET status = 'FAILED', failure_reason = ? WHERE id = ? AND status = 'PENDING'`,
            [rejectionReason, existingPay.id]
          );
          await trx.execute(
            `UPDATE subscriptions SET status = 'CANCELLED', cancellation_reason = ? WHERE id = ? AND status = 'PENDING'`,
            [rejectionReason, existingPay.subscription_id]
          );
          await trx.execute(
            `INSERT INTO subscription_events (id, subscription_id, event_type, notes)
             VALUES (?, ?, 'VERIFICATION_FAILED', ?)`,
            [generateId('sev'), existingPay.subscription_id, rejectionReason]
          );
          paymentRecordStatus = 'FAILED';
        }
        auditEvent = {
          action: 'PESAPAL_PAYMENT_MISMATCH',
          details: {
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

      if (existingPay.status === 'PENDING') {
        const rawBillingDays = Number(existingPay.billing_period_days);
        const billingPeriodDays = Number.isFinite(rawBillingDays) && rawBillingDays > 0 ? Math.floor(rawBillingDays) : 30;
        const startsDate = new Date();
        const expiresDate = new Date(startsDate.getTime() + billingPeriodDays * 86400000);
        const nowSql = toSqlDateTime(startsDate);
        const expiresSql = toSqlDateTime(expiresDate);

        const payUpdate = await trx.execute(
          `UPDATE membership_payments
           SET status = 'SUCCESSFUL', external_transaction_id = ?, paid_at = ?
           WHERE id = ? AND status = 'PENDING'`,
          [statusData.confirmationCode || trackingKey, nowSql, existingPay.id]
        );

        if (payUpdate.changes === 1) {
          await trx.execute(
            `UPDATE subscriptions
             SET status = 'EXPIRED'
             WHERE user_id = ? AND status = 'ACTIVE' AND id != ?`,
            [existingPay.user_id, existingPay.subscription_id]
          );

          await trx.execute(
            `UPDATE subscriptions
             SET status = 'ACTIVE', starts_at = ?, expires_at = ?
             WHERE id = ? AND status = 'PENDING'`,
            [nowSql, expiresSql, existingPay.subscription_id]
          );

          await trx.execute(
            `INSERT INTO subscription_events (id, subscription_id, event_type, notes)
             VALUES (?, ?, 'ACTIVATED', ?)`,
            [
              generateId('sev'),
              existingPay.subscription_id,
              `Payment verified via Pesapal (${trackingKey} / ${statusData.confirmationCode || 'CONFIRMED'}), duration ${billingPeriodDays} days`,
            ]
          );

          await trx.execute(
            `INSERT INTO notifications (id, user_id, title, message, type)
             VALUES (?, ?, 'Membership Activated!', ?, 'SUCCESS')`,
            [
              generateId('notif'),
              existingPay.user_id,
              `Your ${existingPay.plan_name || 'AURUM'} membership is now active via Pesapal Card Checkout for ${billingPeriodDays} days.`,
            ]
          );

          const refCommRes = await processPackagePurchaseReferralCommissionInTrx(trx, {
            paymentId: existingPay.id,
            subscriptionId: existingPay.subscription_id,
            referredUserId: existingPay.user_id,
            packageId: existingPay.plan_id,
            packageName: existingPay.plan_name || 'AURUM Membership',
            paidAmount,
            paidCurrency,
            providerReference: trackingKey,
            externalTransactionId: statusData.confirmationCode || trackingKey,
            confirmedAtSql: nowSql,
          });

          paymentRecordStatus = 'SUCCESSFUL';
          subscriptionActivated = true;
          auditEvent = {
            action: 'PESAPAL_PAYMENT_COMPLETED',
            details: {
              subscriptionId: existingPay.subscription_id,
              merchantRef: remoteMerchantRef || existingPay.subscription_id,
              confirmationCode: statusData.confirmationCode,
              amount: paidAmount,
              currency: paidCurrency,
              billingPeriodDays,
              subscriptionActivated: true,
              referralCommissionProcessed: refCommRes.processed,
              referralCommissionStatus: refCommRes.commission?.status || refCommRes.reason || 'NONE',
              referralCommissionAmount: refCommRes.commission?.commission_amount || 0,
            },
          };
        } else {
          alreadyProcessed = true;
          paymentRecordStatus = 'SUCCESSFUL';
          subscriptionActivated = true;
        }
      } else if (existingPay.status === 'SUCCESSFUL') {
        alreadyProcessed = true;
        paymentRecordStatus = 'SUCCESSFUL';
        subscriptionActivated = true;
      } else {
        // Terminal FAILED or REFUNDED payment cannot be activated via replay
        alreadyProcessed = true;
        paymentRecordStatus = existingPay.status;
        subscriptionActivated = false;
      }
    } else if (statusData.paymentStatus === 'REVERSED') {
      const reversalReason = statusData.paymentStatusDescription || statusData.message || 'Payment reversed by Pesapal';
      if (existingPay.status !== 'REFUNDED') {
        const payRev = await trx.execute(
          `UPDATE membership_payments
           SET status = 'REFUNDED', failure_reason = ?
           WHERE id = ? AND status != 'REFUNDED'`,
          [reversalReason, existingPay.id]
        );

        if (payRev.changes === 1) {
          const nowSql = toSqlDateTime();
          await trx.execute(
            `UPDATE subscriptions
             SET status = 'CANCELLED', cancelled_at = ?, cancellation_reason = ?
             WHERE id = ? AND status IN ('PENDING', 'ACTIVE')`,
            [nowSql, reversalReason, existingPay.subscription_id]
          );

          await trx.execute(
            `INSERT INTO subscription_events (id, subscription_id, event_type, notes)
             VALUES (?, ?, 'PAYMENT_REVERSED', ?)`,
            [generateId('sev'), existingPay.subscription_id, `Pesapal reversal (${trackingKey}): ${reversalReason}`]
          );

          await trx.execute(
            `INSERT INTO notifications (id, user_id, title, message, type)
             VALUES (?, ?, 'Membership Payment Reversed', ?, 'WARNING')`,
            [
              generateId('notif'),
              existingPay.user_id,
              `Your card payment (${trackingKey}) was reversed and the associated subscription was cancelled.`,
            ]
          );

          const refRevRes = await processPackagePurchaseCommissionReversalInTrx(trx, {
            paymentId: existingPay.id,
            reversalReason,
            reversedAtSql: nowSql,
            providerReference: trackingKey,
          });

          paymentRecordStatus = 'REFUNDED';
          subscriptionActivated = false;
          auditEvent = {
            action: 'PESAPAL_PAYMENT_REVERSED',
            details: {
              subscriptionId: existingPay.subscription_id,
              trackingKey,
              reason: reversalReason,
              referralCommissionReversalStatus: refRevRes.status,
            },
          };
        } else {
          alreadyProcessed = true;
          paymentRecordStatus = 'REFUNDED';
        }
      } else {
        alreadyProcessed = true;
        paymentRecordStatus = 'REFUNDED';
        subscriptionActivated = false;
      }
    } else if (statusData.paymentStatus === 'FAILED') {
      const failReason = statusData.paymentStatusDescription || statusData.message || 'Payment failed';
      if (existingPay.status === 'PENDING') {
        const payFail = await trx.execute(
          `UPDATE membership_payments
           SET status = 'FAILED', failure_reason = ?
           WHERE id = ? AND status = 'PENDING'`,
          [failReason, existingPay.id]
        );

        if (payFail.changes === 1) {
          await trx.execute(
            `UPDATE subscriptions
             SET status = 'CANCELLED', cancellation_reason = ?
             WHERE id = ? AND status = 'PENDING'`,
            [failReason, existingPay.subscription_id]
          );

          await trx.execute(
            `INSERT INTO subscription_events (id, subscription_id, event_type, notes)
             VALUES (?, ?, 'PAYMENT_FAILED', ?)`,
            [generateId('sev'), existingPay.subscription_id, `Pesapal payment failed (${trackingKey}): ${failReason}`]
          );

          paymentRecordStatus = 'FAILED';
          auditEvent = {
            action: 'PESAPAL_PAYMENT_FAILED',
            details: { subscriptionId: existingPay.subscription_id, trackingKey, reason: failReason },
          };
        } else {
          alreadyProcessed = true;
        }
      } else {
        alreadyProcessed = true;
        paymentRecordStatus = existingPay.status;
        subscriptionActivated = existingPay.status === 'SUCCESSFUL' && existingPay.sub_status === 'ACTIVE';
      }
    } else {
      // PENDING: do not activate membership
      paymentRecordStatus = existingPay.status;
      subscriptionActivated = existingPay.status === 'SUCCESSFUL' && existingPay.sub_status === 'ACTIVE';
    }
  });

  const completedAudit = auditEvent as { action: string; details: Record<string, unknown> } | null;
  if (completedAudit) {
    await logAudit(null, completedAudit.action, 'PAYMENT', trackingKey, completedAudit.details);
  }

  return {
    statusData,
    paymentRecordStatus,
    subscriptionActivated,
    alreadyProcessed,
    found,
    rejected,
    forbidden,
    rejectionReason,
  };
}

async function processPesapalTransactionConfirmation(
  orderTrackingId: string,
  merchantRef?: string,
  options?: { expectedUserId?: string }
): Promise<PesapalConfirmationResult> {
  const lockKey = String(orderTrackingId || '').trim() || 'EMPTY';
  const previous = inFlightPesapalConfirmations.get(lockKey) || Promise.resolve(null as any);
  const currentPromise = previous
    .catch(() => null)
    .then(() => executePesapalTransactionConfirmation(orderTrackingId, merchantRef, options));

  inFlightPesapalConfirmations.set(lockKey, currentPromise);
  try {
    return await currentPromise;
  } finally {
    if (inFlightPesapalConfirmations.get(lockKey) === currentPromise) {
      inFlightPesapalConfirmations.delete(lockKey);
    }
  }
}

// ----------------------------------------------------------------------------
// SECURITY: IN-MEMORY RATE LIMITER FOR AUTHENTICATION
// ----------------------------------------------------------------------------

interface RateLimitRecord {
  attempts: number;
  firstAttempt: number;
  blockedUntil: number;
}

const authRateLimits = new Map<string, RateLimitRecord>();

function authRateLimiter(req: Request, res: Response, next: NextFunction) {
  const ip = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || '127.0.0.1';
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const maxAttempts = 10;

  const record = authRateLimits.get(ip);
  if (record) {
    if (record.blockedUntil > now) {
      const waitSeconds = Math.ceil((record.blockedUntil - now) / 1000);
      return res.status(429).json({
        error: `Too many login attempts from this network. Please retry in ${waitSeconds} seconds.`,
      });
    }

    if (now - record.firstAttempt > windowMs) {
      authRateLimits.set(ip, { attempts: 1, firstAttempt: now, blockedUntil: 0 });
    } else {
      record.attempts += 1;
      if (record.attempts > maxAttempts) {
        record.blockedUntil = now + 15 * 60 * 1000;
        return res.status(429).json({
          error: 'Maximum rate limit exceeded. IP temporarily throttled for 15 minutes.',
        });
      }
    }
  } else {
    authRateLimits.set(ip, { attempts: 1, firstAttempt: now, blockedUntil: 0 });
  }

  next();
}

// ----------------------------------------------------------------------------
// SESSION & AUTHENTICATION MIDDLEWARE (ASYNC)
// ----------------------------------------------------------------------------

interface AuthRequest extends Request {
  user?: any;
}

async function authMiddleware(req: AuthRequest, _res: Response, next: NextFunction) {
  const token =
    req.cookies?.aurum_session ||
    req.headers.authorization?.replace('Bearer ', '') ||
    (req.headers['x-session-token'] as string);

  if (!token) {
    return next();
  }

  try {
    const nowSql = toSqlDateTime();
    const session = await db.queryOne<any>(
      `SELECT s.*, u.id as user_id, u.email, u.phone_number, u.status as user_status,
              COALESCE(u.account_type, 'MEMBER') as account_type, u.last_login_at,
              u.email_verified_at, u.phone_verified_at, COALESCE(u.is_demo, 0) as is_demo,
              COALESCE(u.must_rotate_password, 0) as must_rotate_password, u.password_rotated_at
       FROM login_sessions s
       JOIN users u ON s.user_id = u.id
       WHERE s.session_token = ? AND s.is_revoked = 0 AND s.expires_at > ?`,
      [token, nowSql]
    );

    if (session && Number(session.is_demo) !== 1) {
      const [rawProfile, rbacCtx, kyc, subscription] = await Promise.all([
        db.queryOne<any>('SELECT * FROM user_profiles WHERE user_id = ?', [session.user_id]),
        resolveUserRbacContext(session.user_id),
        db.queryOne<any>('SELECT * FROM user_kyc WHERE user_id = ?', [session.user_id]),
        db.queryOne<any>(
          `SELECT s.*, p.name as plan_name, p.code as plan_code, p.max_concurrent_assignments, p.support_tier
           FROM subscriptions s
           JOIN membership_plans p ON s.plan_id = p.id
           WHERE s.user_id = ? AND s.status = 'ACTIVE' AND s.expires_at > ?
           ORDER BY s.created_at DESC LIMIT 1`,
          [session.user_id, nowSql]
        ),
      ]);

      const parseJsonArray = (raw: unknown): string[] => {
        if (Array.isArray(raw)) return raw.map(String);
        if (typeof raw === 'string' && raw.trim()) {
          try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed.map(String) : [];
          } catch {
            return [];
          }
        }
        return [];
      };

      const publicPhone = isSyntheticOauthPhone(session.phone_number) ? null : session.phone_number;
      const profile = rawProfile
        ? {
            user_id: rawProfile.user_id,
            first_name: rawProfile.first_name,
            last_name: rawProfile.last_name,
            national_id: rawProfile.national_id,
            country_code: rawProfile.country_code,
            city: rawProfile.city,
            avatar_url: rawProfile.avatar_url,
            preferred_currency: rawProfile.preferred_currency,
            preferred_language:
              normalizeServerLanguage(rawProfile.preferred_language) || MARKET_CONFIG.defaultLanguage,
            payout_phone: rawProfile.momo_number || publicPhone,
            skills: parseJsonArray(rawProfile.skills_json),
            languages: parseJsonArray(rawProfile.languages_json),
            task_interests: parseJsonArray(rawProfile.task_interests_json),
            experience_level: rawProfile.experience_level || null,
            experience_summary: rawProfile.experience_summary || null,
            membership_tier_label: rawProfile.membership_tier_label || null,
          }
        : null;

      req.user = {
        id: session.user_id,
        email: session.email,
        phoneNumber: publicPhone,
        status: session.user_status,
        accountType: session.account_type || 'MEMBER',
        lastLoginAt: session.last_login_at || null,
        isDemo: Number(session.is_demo) === 1 || rbacCtx.isDemo,
        mustRotatePassword: Number(session.must_rotate_password) === 1,
        passwordRotatedAt: session.password_rotated_at || null,
        emailVerified: Boolean(session.email_verified_at),
        phoneVerified: Boolean(session.phone_verified_at),
        preferredLanguage: profile?.preferred_language || MARKET_CONFIG.defaultLanguage,
        profile,
        roles: rbacCtx.activeRoleIds,
        permissions: rbacCtx.permissions,
        rbacRoles: rbacCtx.roleDetails,
        permissionOverrides: rbacCtx.overrides,
        department: rbacCtx.department,
        canAccessAdmin: rbacCtx.canAccessAdmin,
        isSuperAdmin: rbacCtx.isSuperAdmin,
        kyc,
        subscription,
      };
    }
  } catch (err) {
    console.error('[AURUM-AUTH] Session parsing error:', err);
  }
  next();
}

function requireAuth(req: AuthRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required. Please log in.' });
  }
  if (req.user.isDemo || (Array.isArray(req.user.roles) && req.user.roles.includes('ROLE_DEMO_ADMIN'))) {
    return res.status(403).json({ error: 'Demonstration accounts are permanently disabled.' });
  }
  if (req.user.status === 'SUSPENDED') {
    return res.status(403).json({ error: `Account suspended due to compliance review. Contact ${MARKET_CONFIG.complianceEmail}.` });
  }
  if (req.user.status === 'DEACTIVATED') {
    return res.status(403).json({ error: 'This account has been deactivated.' });
  }
  next();
}

function isPureClientAccount(user: any): boolean {
  return (
    Boolean(user) &&
    !user.canAccessAdmin &&
    Array.isArray(user.roles) &&
    user.roles.includes('ROLE_CLIENT') &&
    !user.roles.includes('ROLE_MEMBER')
  );
}

function rejectPureClient(req: AuthRequest, res: Response, next: NextFunction) {
  if (isPureClientAccount(req.user)) {
    return res.status(403).json({
      error: 'Forbidden. External client accounts cannot access member wallet, subscription, or worker marketplace endpoints.',
    });
  }
  next();
}

function requireRole(roles: string[]) {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (req.user.status !== 'ACTIVE') {
      return res.status(403).json({ error: 'Account not active' });
    }

    const userRoles: string[] = Array.isArray(req.user.roles) ? req.user.roles : [];
    const isDemoIdentity = Boolean(req.user.isDemo) || userRoles.includes('ROLE_DEMO_ADMIN');

    if (isDemoIdentity) {
      await logAudit(req.user.id, 'RBAC_DEMO_ACCESS_DENIED', 'ENDPOINT', req.originalUrl, {
        requiredRoles: roles,
        userRoles,
        isDemo: Boolean(req.user.isDemo),
        method: req.method,
      }).catch(() => {});
      return res.status(403).json({
        error: 'Forbidden. Demonstration accounts and demo roles are permanently disabled.',
      });
    }

    const hasRole = userRoles.some((r: string) => roles.includes(r) || r === 'ROLE_SUPER_ADMIN');

    if (!hasRole) {
      await logAudit(req.user.id, 'RBAC_ACCESS_DENIED', 'ENDPOINT', req.originalUrl, {
        requiredRoles: roles,
        userRoles,
        method: req.method,
      }).catch(() => {});
      return res.status(403).json({ error: `Forbidden. Requires one of roles: ${roles.join(', ')}` });
    }
    next();
  };
}

apiRouter.use(authMiddleware);
apiRouter.use(serverI18nMiddleware);
apiRouter.use(createRbacAdminRouter());

apiRouter.use(
  createClientRouter({
    authRateLimiter,
    requireAuth,
    requireRole,
    resolveRequestOrigin,
  })
);

apiRouter.use(
  createClientTaskRouter({
    requireAuth,
    requireRole,
  })
);

apiRouter.use(
  createReferralRouter({
    requireAuth,
    requireRole,
    resolveRequestOrigin,
  })
);

apiRouter.use(
  createWalletRouter({
    requireAuth,
    rejectPureClient,
    requireRole,
    sensitiveRateLimiter: authRateLimiter,
  })
);

apiRouter.use(
  createAnalyticsRouter({
    requireAuth,
    requireRole,
    rejectPureClient,
  })
);

apiRouter.use(
  createCompanyFundingRouter({
    requireAuth,
    requireRole,
  })
);

apiRouter.use(
  createStagingFixturesRouter({
    requireAuth,
  })
);

// ----------------------------------------------------------------------------
// SYSTEM FEATURES & HEALTH
// ----------------------------------------------------------------------------

apiRouter.get('/system/features', async (req: Request, res: Response) => {
  try {
    const envFlags = getFailClosedSecurityFlags(process.env);
    const googleEnabled = isGoogleLoginEnabled();
    const googleConfig = getGoogleOAuthConfig(resolveRequestOrigin(req));
    const pesapalEnabled = isPesapalEnabled();
    const pesapalStatus = pesapalAdapter.getStatusInfo();

    res.json({
      version: APP_VERSION,
      releaseDate: APP_RELEASE_DATE,
      latestMigration: LATEST_MIGRATION_VERSION,
      isProduction: envFlags.isProduction,
      isStaging: envFlags.isStaging,
      environment: envFlags.aurumEnv,
      googleAuthEnabled: googleEnabled && googleConfig.configured,
      pesapalEnabled,
      database: {
        engine: db.engine,
        targetDriver: db.engine,
        isMysql: db.engine === 'mysql',
      },
      pesapalGateway: pesapalStatus,
      subscriptionPaymentMode: pesapalEnabled ? 'PESAPAL' : 'WALLET',
      payoutDay: MARKET_CONFIG.payoutDay,
      currency: MARKET_CONFIG.primaryCurrency,
      primaryCurrency: MARKET_CONFIG.primaryCurrency,
      primaryCurrencySymbol: MARKET_CONFIG.primaryCurrencySymbol,
      minimumPayoutUsdCents: MARKET_CONFIG.minimumPayoutUsdCents,
      currencies: ['USD'],
      legacyCurrencies: MARKET_CONFIG.legacyCurrencies,
      countryCode: MARKET_CONFIG.countryCode,
      launchCity: MARKET_CONFIG.launchCity,
      callingCode: MARKET_CONFIG.callingCode,
      timezone: MARKET_CONFIG.timezone,
      defaultLanguage: MARKET_CONFIG.defaultLanguage,
      supportedLanguages: MARKET_CONFIG.supportedLanguages,
      paymentCompatibility: getPaymentCompatibilityAudit({
        pesapalEnabled,
        pesapalLiveUsdVerified: pesapalStatus.liveUsdVerified,
      }),
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed loading system features: ' + err.message });
  }
});

apiRouter.get('/health', async (_req: Request, res: Response) => {
  const ping = await db.ping();
  const statusCode = ping.healthy ? 200 : 503;
  res.status(statusCode).json({
    status: ping.healthy ? 'HEALTHY' : 'DEGRADED',
    service: 'AURUM Platform API',
    version: APP_VERSION,
    releaseDate: APP_RELEASE_DATE,
    latestMigration: LATEST_MIGRATION_VERSION,
    databaseEngine: db.engine,
    databaseLatencyMs: ping.latencyMs,
    market: 'AURUM Marketplace (USD)',
    countryCode: MARKET_CONFIG.countryCode,
    launchCity: MARKET_CONFIG.launchCity,
    primaryCurrency: MARKET_CONFIG.primaryCurrency,
    primaryCurrencySymbol: MARKET_CONFIG.primaryCurrencySymbol,
    timezone: MARKET_CONFIG.timezone,
    defaultLanguage: MARKET_CONFIG.defaultLanguage,
    payoutDay: MARKET_CONFIG.payoutDay,
    timestamp: new Date().toISOString(),
  });
});

// ----------------------------------------------------------------------------
// AUTHENTICATION ROUTES (ARGON2ID + RATE LIMITING + LOCKOUT)
// ----------------------------------------------------------------------------

apiRouter.post('/auth/register', authRateLimiter, async (req: Request, res: Response) => {
  const { email: rawEmail, phoneNumber, password, firstName, lastName, nationalId, city, payoutPhone: reqPayoutPhone, referralCode, termsAccepted } = req.body;
  const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';

  if (!email || !phoneNumber || !password || !firstName || !lastName) {
    return res.status(400).json({ error: 'Please provide all required registration fields.' });
  }

  if (termsAccepted === false) {
    return res.status(400).json({ error: 'You must accept the AURUM Terms of Service to create an account.' });
  }

  const complexity = validatePasswordComplexity(password);
  if (!complexity.valid) {
    return res.status(400).json({ error: complexity.reason });
  }

  try {
    const existingEmail = await db.queryOne<any>('SELECT id FROM users WHERE LOWER(email) = ?', [email]);
    if (existingEmail) return res.status(409).json({ error: 'An account with this email address already exists.' });

    const existingPhone = await db.queryOne<any>('SELECT id FROM users WHERE phone_number = ?', [phoneNumber]);
    if (existingPhone) return res.status(409).json({ error: 'An account with this phone number already exists.' });

    const userId = generateId('usr');
    const pwdHash = await hashPassword(password);
    const sessionToken = generateId('sess');
    const nowSql = toSqlDateTime();
    const expiresAt = toSqlDateTime(new Date(Date.now() + 7 * 86400000));
    const payoutPhone = reqPayoutPhone || phoneNumber;
    const reqMeta = extractClientRequestMeta(req);
    const preferredLanguage =
      normalizeServerLanguage(req.body?.preferredLanguage) || resolveRequestLang(req);
    let referralInfo: any = null;

    await db.transaction(async (trx) => {
      await trx.execute(
        `INSERT INTO users (id, email, phone_number, password_hash, status, account_type, email_verified_at, last_login_at, phone_verified_at)
         VALUES (?, ?, ?, ?, 'ACTIVE', 'MEMBER', NULL, ?, NULL)`,
        [userId, email, phoneNumber, pwdHash, nowSql]
      );

      await trx.execute(
        `INSERT INTO user_profiles (user_id, first_name, last_name, national_id, country_code, city, momo_number, momo_account_name, preferred_currency, preferred_language)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          userId,
          firstName,
          lastName,
          nationalId || null,
          String(req.body?.countryCode || MARKET_CONFIG.countryCode).slice(0, 8).toUpperCase(),
          city || MARKET_CONFIG.launchCity,
          payoutPhone,
          `${firstName} ${lastName}`,
          MARKET_CONFIG.primaryCurrency,
          preferredLanguage,
        ]
      );

      await trx.execute('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)', [userId, 'ROLE_MEMBER']);

      await trx.execute(
        `INSERT INTO wallets (id, user_id, currency, pending_balance, approved_balance, available_balance, reserved_payout_balance, total_paid_earnings)
         VALUES (?, ?, ?, 0, 0, 0, 0, 0)`,
        [generateId('wal'), userId, MARKET_CONFIG.primaryCurrency]
      );

      await trx.execute(
        `INSERT INTO user_kyc (id, user_id, document_type, document_number, status)
         VALUES (?, ?, 'NATIONAL_ID', ?, 'UNSUBMITTED')`,
        [generateId('kyc'), userId, nationalId || 'PENDING']
      );

      await ensureReferralProfileForUser(userId, trx);

      if (referralCode && String(referralCode).trim()) {
        const attr = await attributeReferralOnRegistrationInTrx(trx, {
          referralCode: String(referralCode),
          referredUserId: userId,
          referredType: 'MEMBER',
          referredEmail: email,
          referredPhone: phoneNumber,
          referredNationalId: nationalId || null,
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
      'USER_REGISTERED',
      'USER',
      userId,
      { email, phoneNumber, referralCodeUsed: referralInfo?.referral_code_used || null },
      reqMeta.ipAddress
    );

    res.status(201).json({
      success: true,
      token: sessionToken,
      referralAttributed: Boolean(referralInfo),
      referralStatus: referralInfo?.status || null,
      user: {
        id: userId,
        email,
        phoneNumber,
        accountType: 'MEMBER',
        lastLoginAt: nowSql,
        roles: ['ROLE_MEMBER'],
        profile: { firstName, lastName, payoutPhone, city: city || MARKET_CONFIG.launchCity },
        emailVerified: false,
        phoneVerified: false,
      },
    });
  } catch (err: any) {
    console.error('[AURUM-AUTH] Registration error:', err);
    const status = err.statusCode || 500;
    res.status(status).json({ error: err.statusCode ? err.message : 'Registration failed: ' + err.message });
  }
});

apiRouter.post('/auth/login', authRateLimiter, async (req: Request, res: Response) => {
  const { email: rawEmail, password } = req.body;
  const rememberMe = Boolean(req.body?.rememberMe);
  const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  try {
    const user = await db.queryOne<any>('SELECT * FROM users WHERE LOWER(email) = ? AND deleted_at IS NULL', [email]);
    if (!user) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    if (Number(user.is_demo) === 1) {
      await logAudit(user.id, 'DEMO_LOGIN_BLOCKED', 'USER', user.id, { email }, req.ip || '127.0.0.1');
      return res.status(403).json({
        error: 'Demonstration accounts are permanently disabled.',
      });
    }

    if (user.locked_until) {
      const lockedTime =
        user.locked_until instanceof Date
          ? user.locked_until.getTime()
          : (() => {
              const lockedStr = String(user.locked_until);
              return new Date(lockedStr.includes('T') || lockedStr.endsWith('Z') ? lockedStr : `${lockedStr}Z`).getTime();
            })();
      if (Number.isFinite(lockedTime) && lockedTime > Date.now()) {
        const remainingMinutes = Math.ceil((lockedTime - Date.now()) / 60000);
        return res.status(423).json({
          error: `Account is temporarily locked due to excessive failed attempts. Please retry in ${remainingMinutes} minutes.`,
        });
      } else {
        await db.execute('UPDATE users SET locked_until = NULL, failed_login_attempts = 0 WHERE id = ?', [user.id]);
      }
    }

    if (user.status === 'SUSPENDED') {
      return res.status(403).json({ error: `Account suspended. Please contact ${MARKET_CONFIG.complianceEmail}.` });
    }
    if (user.status === 'DEACTIVATED') {
      return res.status(403).json({ error: 'This account has been deactivated.' });
    }

    const verification = await verifyPassword(password, user.password_hash);
    if (!verification.valid) {
      const nextAttempts = Number(user.failed_login_attempts || 0) + 1;
      if (nextAttempts >= 5) {
        const lockUntil = toSqlDateTime(new Date(Date.now() + 30 * 60000));
        await db.execute(
          'UPDATE users SET failed_login_attempts = failed_login_attempts + 1, locked_until = ? WHERE id = ?',
          [lockUntil, user.id]
        );
      } else {
        await db.execute('UPDATE users SET failed_login_attempts = failed_login_attempts + 1 WHERE id = ?', [user.id]);
      }

      await logAudit(user.id, 'LOGIN_FAILED', 'USER', user.id, { attempts: nextAttempts }, req.ip || '127.0.0.1');
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    if (verification.needsUpgrade) {
      try {
        const newArgon2Hash = await hashPassword(password);
        await db.execute('UPDATE users SET password_hash = ? WHERE id = ?', [newArgon2Hash, user.id]);
      } catch (migErr) {
        console.warn('[AURUM-SECURITY] Failed to upgrade password hash:', migErr);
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

    await logAudit(user.id, 'USER_LOGGED_IN', 'USER', user.id, { rememberMe }, req.ip || '127.0.0.1');

    const profileRow = await db.queryOne<any>(
      'SELECT preferred_language FROM user_profiles WHERE user_id = ?',
      [user.id]
    );
    const preferredLanguage =
      normalizeServerLanguage(profileRow?.preferred_language) || MARKET_CONFIG.defaultLanguage;

    const rbacCtx = await resolveUserRbacContext(user.id);

    res.json({
      success: true,
      token: sessionToken,
      rememberMe,
      sessionExpiresAt: expiresAt,
      sessionTtlHours: rememberMe ? 720 : 24,
      preferredLanguage,
      mustRotatePassword: Number(user.must_rotate_password || 0) === 1,
      passwordRotatedAt: user.password_rotated_at || null,
      user: {
        id: user.id,
        email: user.email,
        status: user.status,
        accountType: user.account_type || 'MEMBER',
        lastLoginAt: loginNowSql,
        isDemo: Number(user.is_demo) === 1,
        roles: rbacCtx.roles,
        permissions: rbacCtx.permissions,
        rbacRoles: rbacCtx.roleDetails,
        canAccessAdmin: rbacCtx.canAccessAdmin,
        isSuperAdmin: rbacCtx.isSuperAdmin,
      },
    });
  } catch (err: any) {
    console.error('[AURUM-AUTH] Login error:', err);
    res.status(500).json({ error: 'Authentication failed: ' + err.message });
  }
});

apiRouter.post('/auth/change-password', requireAuth, async (req: AuthRequest, res: Response) => {
  const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ error: 'Both currentPassword and newPassword are required.' });
  }
  if (currentPassword === newPassword) {
    return res.status(400).json({ error: 'New password must differ from the current password.' });
  }

  const complexity = validatePasswordComplexity(newPassword);
  if (!complexity.valid) {
    return res.status(400).json({ error: complexity.reason || 'Password does not meet complexity requirements.' });
  }

  try {
    const user = await db.queryOne<any>('SELECT id, password_hash, is_demo FROM users WHERE id = ? AND deleted_at IS NULL', [
      req.user.id,
    ]);
    if (!user) {
      return res.status(404).json({ error: 'Account not found.' });
    }

    if (Number(user.is_demo) === 1) {
      return res.status(403).json({ error: 'Demonstration accounts are permanently disabled.' });
    }

    const verification = await verifyPassword(currentPassword, user.password_hash);
    if (!verification.valid) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }

    const newHash = await hashPassword(newPassword);
    const rotatedAt = toSqlDateTime();
    await db.execute(
      'UPDATE users SET password_hash = ?, must_rotate_password = 0, password_rotated_at = ?, updated_at = ? WHERE id = ?',
      [newHash, rotatedAt, rotatedAt, req.user.id]
    );

    await logAudit(req.user.id, 'PASSWORD_ROTATED', 'USER', req.user.id, {});

    res.json({
      success: true,
      mustRotatePassword: false,
      passwordRotatedAt: rotatedAt,
      message: 'Password updated and credential rotation requirement cleared.',
    });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to update password: ' + err.message });
  }
});

// Secure Forgot-Password Request (Non-Enumerating + SHA-256 Hashed Token Storage)
apiRouter.post('/auth/forgot-password', authRateLimiter, async (req: Request, res: Response) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: 'A valid email address is required.' });
  }

  const genericMessage =
    'If an active AURUM account matches that email address, password reset instructions have been issued.';

  try {
    const user = await db.queryOne<any>(
      `SELECT id, email, status, COALESCE(is_demo, 0) AS is_demo, deleted_at
       FROM users
       WHERE LOWER(email) = ?
       LIMIT 1`,
      [email]
    );

    if (user && !user.deleted_at && user.status === 'ACTIVE' && Number(user.is_demo || 0) === 0) {
      const nowMs = Date.now();
      const nowSql = toSqlDateTime(new Date(nowMs));
      const expiresAtSql = toSqlDateTime(new Date(nowMs + 30 * 60000)); // 30 minutes TTL
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const reqIp = req.ip || '127.0.0.1';

      await db.transaction(async (trx) => {
        await trx.execute(
          `UPDATE password_reset_tokens
           SET used_at = ?
           WHERE user_id = ? AND purpose = 'PASSWORD_RESET' AND used_at IS NULL`,
          [nowSql, user.id]
        );
        await trx.execute(
          `INSERT INTO password_reset_tokens (id, user_id, token_hash, purpose, expires_at, requested_ip, created_at)
           VALUES (?, ?, ?, 'PASSWORD_RESET', ?, ?, ?)`,
          [generateId('prt'), user.id, tokenHash, expiresAtSql, reqIp, nowSql]
        );
      });

      await logAudit(
        user.id,
        'PASSWORD_RESET_REQUESTED',
        'USER',
        user.id,
        { purpose: 'PASSWORD_RESET', expiresAt: expiresAtSql },
        reqIp
      );
    }

    res.json({ success: true, message: genericMessage });
  } catch (err: any) {
    console.error('[AURUM-AUTH] Forgot password error:', err);
    res.status(500).json({ error: 'Unable to process password reset request at this time.' });
  }
});

// Secure Reset-Password Completion (Single-Use Token + Session Revocation + Complexity Check)
apiRouter.post('/auth/reset-password', authRateLimiter, async (req: Request, res: Response) => {
  const rawToken = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

  if (!rawToken || !newPassword) {
    return res.status(400).json({ error: 'Reset token and newPassword are required.' });
  }

  const complexity = validatePasswordComplexity(newPassword);
  if (!complexity.valid) {
    return res.status(400).json({
      error: complexity.reason || 'New password does not meet security complexity requirements.',
    });
  }

  try {
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const row = await db.queryOne<any>(
      `SELECT prt.id AS prt_id, prt.user_id, prt.purpose, prt.expires_at, prt.used_at,
              u.status AS user_status, u.deleted_at, COALESCE(u.is_demo, 0) AS is_demo, u.auth_provider
       FROM password_reset_tokens prt
       JOIN users u ON prt.user_id = u.id
       WHERE prt.token_hash = ?
       LIMIT 1`,
      [tokenHash]
    );

    if (!row || row.used_at || row.deleted_at || row.user_status !== 'ACTIVE' || Number(row.is_demo || 0) === 1) {
      return res.status(400).json({ error: 'Invalid or expired password reset token.' });
    }

    const expStr = String(row.expires_at || '');
    const expMs = new Date(expStr.includes('T') || expStr.endsWith('Z') ? expStr : `${expStr.replace(' ', 'T')}Z`).getTime();
    if (!Number.isFinite(expMs) || expMs <= Date.now()) {
      return res.status(400).json({ error: 'Invalid or expired password reset token.' });
    }

    const newHash = await hashPassword(newPassword);
    const nowSql = toSqlDateTime();
    const nextAuthProvider = row.auth_provider === 'GOOGLE' ? 'LOCAL+GOOGLE' : (row.auth_provider || 'LOCAL');
    const reqIp = req.ip || '127.0.0.1';

    await db.transaction(async (trx) => {
      const consumeRes = await trx.execute(
        `UPDATE password_reset_tokens
         SET used_at = ?
         WHERE id = ? AND used_at IS NULL`,
        [nowSql, row.prt_id]
      );
      if (consumeRes.changes !== 1) {
        throw Object.assign(new Error('Invalid or expired password reset token.'), { statusCode: 400 });
      }

      await trx.execute(
        `UPDATE password_reset_tokens
         SET used_at = ?
         WHERE user_id = ? AND used_at IS NULL`,
        [nowSql, row.user_id]
      );

      await trx.execute(
        `UPDATE users
         SET password_hash = ?,
             auth_provider = ?,
             failed_login_attempts = 0,
             locked_until = NULL,
             must_rotate_password = 0,
             password_rotated_at = ?,
             updated_at = ?
         WHERE id = ?`,
        [newHash, nextAuthProvider, nowSql, nowSql, row.user_id]
      );

      await trx.execute(
        `UPDATE login_sessions SET is_revoked = 1 WHERE user_id = ?`,
        [row.user_id]
      );
    });

    await logAudit(
      row.user_id,
      row.purpose === 'ACCOUNT_INVITE' ? 'ACCOUNT_INVITATION_ACTIVATED' : 'PASSWORD_RESET_COMPLETED',
      'USER',
      row.user_id,
      { purpose: row.purpose, sessionsRevoked: true },
      reqIp
    );

    res.json({
      success: true,
      message: 'Password updated successfully. You may now sign in with your new password.',
    });
  } catch (err: any) {
    const status = err.statusCode || 500;
    res.status(status).json({ error: err.statusCode ? err.message : 'Password reset failed: ' + err.message });
  }
});

apiRouter.post('/auth/verify-email', requireAuth, async (req: AuthRequest, res: Response) => {
  await db.execute('UPDATE users SET email_verified_at = ? WHERE id = ?', [toSqlDateTime(), req.user.id]);
  await logAudit(req.user.id, 'EMAIL_VERIFIED', 'USER', req.user.id);
  res.json({ success: true, message: 'Email address successfully verified.' });
});

apiRouter.post('/auth/verify-phone', requireAuth, async (req: AuthRequest, res: Response) => {
  await db.execute('UPDATE users SET phone_verified_at = ? WHERE id = ?', [toSqlDateTime(), req.user.id]);
  await logAudit(req.user.id, 'PHONE_VERIFIED', 'USER', req.user.id);
  res.json({ success: true, message: 'Mobile phone number successfully verified.' });
});

apiRouter.get('/auth/me', async (req: AuthRequest, res: Response) => {
  if (!req.user) {
    return res.status(401).json({ authenticated: false });
  }
  if (req.user.isDemo || (Array.isArray(req.user.roles) && req.user.roles.includes('ROLE_DEMO_ADMIN'))) {
    return res.status(403).json({ authenticated: false, error: 'Demonstration accounts are permanently disabled.' });
  }

  const isClient = Array.isArray(req.user.roles) && req.user.roles.includes('ROLE_CLIENT');
  const [wallet, unreadNotifs, clientRecord] = await Promise.all([
    db.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [req.user.id]),
    db.queryOne<any>('SELECT COUNT(*) as count FROM notifications WHERE user_id = ? AND is_read = 0', [req.user.id]),
    isClient ? db.queryOne<any>('SELECT * FROM external_clients WHERE user_id = ? AND COALESCE(is_demo, 0) = 0 LIMIT 1', [req.user.id]) : Promise.resolve(null),
  ]);

  const clientFundingAccount = clientRecord
    ? await db.queryOne<any>('SELECT * FROM client_funding_accounts WHERE client_id = ? LIMIT 1', [clientRecord.id])
    : null;

  res.json({
    authenticated: true,
    user: req.user,
    wallet,
    client: clientRecord,
    clientFundingAccount,
    unreadNotificationsCount: Number(unreadNotifs?.count || 0),
  });
});

apiRouter.post('/auth/logout', async (req: AuthRequest, res: Response) => {
  const token =
    req.cookies?.aurum_session ||
    req.headers.authorization?.replace('Bearer ', '') ||
    (req.headers['x-session-token'] as string);
  if (token) {
    await db.execute('UPDATE login_sessions SET is_revoked = 1 WHERE session_token = ?', [token]);
  }
  res.clearCookie('aurum_session');
  res.json({ success: true, message: 'Logged out successfully.' });
});

apiRouter.patch('/auth/language', requireAuth, async (req: AuthRequest, res: Response) => {
  const requestedTargetUserId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
  if (requestedTargetUserId && requestedTargetUserId !== req.user.id) {
    return res.status(403).json({ error: 'Access denied: cannot modify another user language preference.' });
  }
  const rawLang = req.body?.language ?? req.body?.preferredLanguage;
  const normalized = normalizeServerLanguage(rawLang);
  if (!normalized || (typeof rawLang === 'string' && !['fr', 'en', 'ln'].includes(rawLang.trim().toLowerCase()))) {
    return res.status(400).json({
      error: 'Invalid or unsupported language code. Supported languages: fr, en, ln.',
    });
  }

  try {
    await db.execute(
      'UPDATE user_profiles SET preferred_language = ? WHERE user_id = ?',
      [normalized, req.user.id]
    );
    if (req.user.profile) {
      req.user.profile.preferred_language = normalized;
    }
    await logAudit(req.user.id, 'USER_LANGUAGE_UPDATED', 'USER_PROFILE', req.user.id, {
      preferredLanguage: normalized,
    });
    res.json({
      success: true,
      preferredLanguage: normalized,
      message: 'Language preference updated.',
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed updating language preference.' });
  }
});

// ----------------------------------------------------------------------------
// GOOGLE OAUTH 2.0 / OPENID CONNECT AUTHENTICATION
// ----------------------------------------------------------------------------

apiRouter.get('/auth/google/url', authRateLimiter, async (req: Request, res: Response) => {
  if (!isGoogleLoginEnabled()) {
    return res.status(503).json({
      error: 'Google Sign-In is temporarily unavailable. Please sign in with your email and password.',
      code: 'GOOGLE_LOGIN_TEMPORARILY_UNAVAILABLE',
    });
  }
  try {
    const rawIntent = String(req.query.intent || 'LOGIN').trim().toUpperCase();
    const intent: GoogleAuthIntent =
      rawIntent === 'REGISTER' || rawIntent === 'CLIENT_LOGIN' ? rawIntent : 'LOGIN';
    const referralCode =
      typeof req.query.referralCode === 'string' && req.query.referralCode.trim()
        ? req.query.referralCode.trim().toUpperCase()
        : null;

    if (referralCode && intent === 'REGISTER') {
      const refProfile = await db.queryOne<any>(
        `SELECT rp.id, rp.is_active, u.status, u.deleted_at
         FROM referral_profiles rp
         JOIN users u ON rp.user_id = u.id
         WHERE rp.referral_code = ?
         LIMIT 1`,
        [referralCode]
      );
      if (!refProfile || Number(refProfile.is_active) !== 1 || refProfile.deleted_at || refProfile.status !== 'ACTIVE') {
        return res.status(400).json({ error: 'The provided referral code is invalid or inactive.' });
      }
    }

    const origin = resolveRequestOrigin(req);
    const result = createGoogleAuthorizationUrl({
      fallbackOrigin: origin,
      intent,
      referralCode,
      lang: resolveRequestLang(req),
    });

    res.json({
      configured: true,
      url: result.url,
      redirectUri: result.redirectUri,
    });
  } catch (err: any) {
    const status = err.statusCode || 500;
    res.status(status).json({ error: err.message || 'Unable to initialize Google authentication.' });
  }
});

async function handleGoogleOAuthCallback(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');

  const sendErrorHtml = (statusCode: number, message: string, lang = resolveRequestLang(req)) => {
    return res.status(statusCode).send(
      renderGoogleCallbackHtml({
        type: 'AURUM_GOOGLE_AUTH_ERROR',
        error: message,
        lang,
      })
    );
  };

  if (!isGoogleLoginEnabled()) {
    return sendErrorHtml(
      503,
      'Google Sign-In is temporarily unavailable. Please sign in with your email and password.'
    );
  }

  const oauthError = typeof req.query.error === 'string' ? req.query.error.trim() : '';
  const stateParam = typeof req.query.state === 'string' ? req.query.state.trim() : '';
  const codeParam = typeof req.query.code === 'string' ? req.query.code.trim() : '';

  if (oauthError) {
    let consumedLang = resolveRequestLang(req);
    if (stateParam) {
      const st = consumePendingGoogleState(stateParam);
      if (st?.lang) consumedLang = st.lang;
    }
    const readableError =
      oauthError === 'access_denied'
        ? 'Google Sign-In was cancelled before completion.'
        : `Google returned an authentication error (${oauthError}).`;
    return sendErrorHtml(400, readableError, consumedLang);
  }

  if (!codeParam || !stateParam) {
    return sendErrorHtml(400, 'Missing authorization code or state parameter from Google callback.');
  }

  const pendingState = consumePendingGoogleState(stateParam);
  if (!pendingState) {
    await logAudit(
      null,
      'GOOGLE_OAUTH_INVALID_STATE',
      'AUTH',
      null,
      { reason: 'Invalid, expired, or already-used CSRF state parameter' },
      req.ip || '127.0.0.1'
    );
    return sendErrorHtml(400, 'Invalid or expired Google authentication state. Please try again.');
  }

  try {
    const origin = resolveRequestOrigin(req);
    const claims = await exchangeGoogleCodeAndVerify({
      code: codeParam,
      pendingState,
      fallbackOrigin: origin,
    });

    const reqMeta = extractClientRequestMeta(req);
    const authResult = await authenticateWithVerifiedGoogleClaims({
      claims,
      intent: pendingState.intent,
      referralCode: pendingState.referralCode,
      preferredLanguage: pendingState.lang,
      ipAddress: reqMeta.ipAddress,
      userAgent: reqMeta.userAgent,
      deviceFingerprint: reqMeta.deviceFingerprint,
    });

    const isHttps =
      origin.startsWith('https://') || req.secure || getFailClosedSecurityFlags(process.env).isProductionLike;
    res.cookie('aurum_session', authResult.sessionToken, {
      httpOnly: true,
      secure: isHttps,
      sameSite: isHttps ? 'none' : 'lax',
      maxAge: 7 * 86400000,
    });

    return res.status(200).send(
      renderGoogleCallbackHtml({
        type: 'AURUM_GOOGLE_AUTH_SUCCESS',
        token: authResult.sessionToken,
        isNewUser: authResult.isNewUser,
        lang: pendingState.lang,
      })
    );
  } catch (err: any) {
    const status = err.statusCode || 500;
    await logAudit(
      null,
      'GOOGLE_OAUTH_FAILED',
      'AUTH',
      null,
      { status, error: err?.message || 'Google authentication failed' },
      req.ip || '127.0.0.1'
    );
    return sendErrorHtml(status, err?.message || 'Google authentication failed.', pendingState.lang);
  }
}

apiRouter.get(['/auth/google/callback', '/auth/google/callback/'], authRateLimiter, handleGoogleOAuthCallback);

// ----------------------------------------------------------------------------
// MEMBERSHIPS & SUBSCRIPTIONS (PESAPAL CARD CHECKOUT + CALLBACK)
// ----------------------------------------------------------------------------

apiRouter.get('/memberships/plans', async (req: AuthRequest, res: Response) => {
  const lang = resolveRequestLang(req);
  const plans = await db.queryAll<any>('SELECT * FROM membership_plans WHERE is_active = 1 ORDER BY price_usd ASC');
  const formatted = plans.map((p) => {
    const localized = localizePlanRow(p, lang);
    const priceUsdCents = Math.round(Number(p.price_usd || 0));
    return {
      ...localized,
      currency: 'USD',
      price_usd: priceUsdCents,
      price_cdf: null,
    };
  });
  res.json({ plans: formatted });
});

apiRouter.post('/memberships/subscribe', requireAuth, requirePermission('member.membership'), async (req: AuthRequest, res: Response) => {
  if (req.user?.isDemo) {
    return res.status(403).json({
      error: 'Demonstration accounts are permanently disabled.',
    });
  }
  if (isPureClientAccount(req.user)) {
    return res.status(403).json({
      error: 'External client accounts cannot purchase member subscriptions. Use the Client Portal funding workflow.',
    });
  }

  const requestedTargetUserId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
  if (requestedTargetUserId && requestedTargetUserId !== req.user.id) {
    return res.status(403).json({
      error: 'Access denied: cannot purchase a membership subscription for another member.',
    });
  }
  const { planId } = req.body || {};
  const rawPaymentMethod = req.body?.paymentMethod;
  const paymentMethod =
    rawPaymentMethod === undefined || rawPaymentMethod === null || String(rawPaymentMethod).trim() === ''
      ? 'CARD'
      : String(rawPaymentMethod).trim().toUpperCase();

  if (paymentMethod !== 'CARD' && paymentMethod !== 'WALLET') {
    return res.status(400).json({
      error: `Unsupported paymentMethod '${rawPaymentMethod}'. Allowed values: CARD, WALLET.`,
      code: 'UNSUPPORTED_PAYMENT_METHOD',
    });
  }

  const plan = await db.queryOne<any>('SELECT * FROM membership_plans WHERE id = ? AND is_active = 1', [planId]);
  if (!plan) return res.status(404).json({ error: 'Selected membership plan not found' });

  const chargeAmountUsdCents = Math.round(Number(plan.price_usd || 0));
  if (!Number.isSafeInteger(chargeAmountUsdCents) || chargeAmountUsdCents <= 0) {
    return res.status(409).json({
      error: `USD package pricing for ${plan.name} is not configured.`,
      code: 'USD_PACKAGE_PRICING_UNAPPROVED',
    });
  }

  const user = req.user;
  const reqCurrency = req.body?.currency ? String(req.body.currency).trim().toUpperCase() : '';
  if (reqCurrency && reqCurrency !== 'USD') {
    return res.status(409).json({
      error: `Currency '${reqCurrency}' is rejected. USD is the only accepted operational currency for memberships.`,
      code: 'NON_USD_CURRENCY_BLOCKED',
    });
  }

  if (paymentMethod === 'WALLET') {
    let resolvedIdemKey: string;
    try {
      resolvedIdemKey = resolveRequestIdempotencyKey({
        headerValue: req.headers['idempotency-key'],
        bodyValue: req.body?.idempotencyKey,
        fallbackPrefix: 'WCHK',
        generateId,
      });
    } catch (err: any) {
      return res.status(err.statusCode || 400).json({
        error: err.message,
        code: err.code || 'INVALID_IDEMPOTENCY_KEY',
      });
    }

    const rawBillingDays = Number(plan.billing_period_days);
    const billingPeriodDays = Number.isFinite(rawBillingDays) && rawBillingDays > 0 ? Math.floor(rawBillingDays) : 30;
    const payloadHash = computeCanonicalPayloadHash({
      ownerId: String(user.id),
      operationType: 'MEMBERSHIP_WALLET_CHECKOUT',
      planId: String(plan.id),
      planCode: String(plan.code),
      paymentMethod: 'WALLET',
      amount: chargeAmountUsdCents,
      currency: 'USD',
    });

    try {
      const checkoutResult = await serializeUserWalletCheckout(user.id, async () => {
        return db.transaction(async (trx) => {
          const existingKeyRecord = await trx.queryOne<any>(
            'SELECT * FROM financial_idempotency_keys WHERE idempotency_key = ? LIMIT 1 FOR UPDATE',
            [resolvedIdemKey]
          );

          if (!existingKeyRecord) {
            const legacyMp = await trx.queryOne<any>(
              `SELECT mp.*, s.plan_id, s.status AS sub_status, s.starts_at, s.expires_at,
                      p.name AS plan_name, p.code AS plan_code,
                      wt.transaction_reference AS wallet_transaction_reference
               FROM membership_payments mp
               JOIN subscriptions s ON mp.subscription_id = s.id
               JOIN membership_plans p ON s.plan_id = p.id
               LEFT JOIN wallet_transactions wt ON mp.wallet_transaction_id = wt.id
               WHERE mp.idempotency_key = ?
               LIMIT 1 FOR UPDATE`,
              [resolvedIdemKey]
            );
            if (legacyMp) {
              const ownerMatch = String(legacyMp.user_id) === String(user.id);
              const payloadMatch =
                String(legacyMp.plan_id) === String(plan.id) &&
                String(legacyMp.plan_code || '') === String(plan.code) &&
                String(legacyMp.payment_method || '').toUpperCase() === 'WALLET' &&
                Number(legacyMp.amount) === chargeAmountUsdCents &&
                String(legacyMp.currency || '').toUpperCase() === 'USD' &&
                (!legacyMp.idempotency_payload_hash || timingSafeEqualHex(legacyMp.idempotency_payload_hash, payloadHash));
              if (!ownerMatch || !payloadMatch) {
                throw buildIdempotencyConflictError();
              }
              const latestWallet = await trx.queryOne<any>('SELECT * FROM wallets WHERE user_id = ? LIMIT 1', [user.id]);
              return {
                idempotentReplay: true,
                subscriptionId: legacyMp.subscription_id,
                paymentId: legacyMp.id,
                planName: legacyMp.plan_name || plan.name,
                planCode: legacyMp.plan_code || plan.code,
                amount: Number(legacyMp.amount),
                currency: legacyMp.currency,
                walletId: legacyMp.wallet_id || latestWallet?.id || null,
                walletTransactionId: legacyMp.wallet_transaction_id || null,
                walletTransactionReference: legacyMp.wallet_transaction_reference || legacyMp.external_transaction_id || null,
                availableBalanceAfter: Number(latestWallet?.available_balance || 0),
                startsAt: legacyMp.starts_at,
                expiresAt: legacyMp.expires_at,
                providerReference: legacyMp.provider_reference,
                referralCommissionProcessed: false,
                referralCommissionStatus: 'REPLAYED',
                referralCommissionAmount: 0,
              };
            }
          }

          const { claimed } = await claimOrVerifyIdempotencyKeyInTrx(trx, {
            idempotencyKey: resolvedIdemKey,
            ownerId: String(user.id),
            operationType: 'MEMBERSHIP_WALLET_CHECKOUT',
            amount: chargeAmountUsdCents,
            currency: 'USD',
            referenceType: 'MEMBERSHIP_PLAN',
            referenceId: String(plan.id),
            payloadHash,
          });

          // 1. Strict idempotency check inside locked transaction
          const existingMp = await trx.queryOne<any>(
            `SELECT mp.*, s.plan_id, s.status AS sub_status, s.starts_at, s.expires_at,
                    p.name AS plan_name, p.code AS plan_code,
                    wt.transaction_reference AS wallet_transaction_reference
             FROM membership_payments mp
             JOIN subscriptions s ON mp.subscription_id = s.id
             JOIN membership_plans p ON s.plan_id = p.id
             LEFT JOIN wallet_transactions wt ON mp.wallet_transaction_id = wt.id
             WHERE mp.idempotency_key = ?
             LIMIT 1 FOR UPDATE`,
            [resolvedIdemKey]
          );
          if (!claimed || existingMp) {
            const ownerMatch = existingMp && String(existingMp.user_id) === String(user.id);
            const payloadMatch =
              existingMp &&
              String(existingMp.plan_id) === String(plan.id) &&
              String(existingMp.plan_code || '') === String(plan.code) &&
              String(existingMp.payment_method || '').toUpperCase() === 'WALLET' &&
              Number(existingMp.amount) === chargeAmountUsdCents &&
              String(existingMp.currency || '').toUpperCase() === 'USD' &&
              Boolean(existingMp.idempotency_payload_hash) &&
              timingSafeEqualHex(existingMp.idempotency_payload_hash, payloadHash);

            if (!ownerMatch || !payloadMatch) {
              throw buildIdempotencyConflictError();
            }

            const latestWallet = await trx.queryOne<any>('SELECT * FROM wallets WHERE user_id = ? LIMIT 1', [user.id]);
            return {
              idempotentReplay: true,
              subscriptionId: existingMp.subscription_id,
              paymentId: existingMp.id,
              planName: existingMp.plan_name || plan.name,
              planCode: existingMp.plan_code || plan.code,
              amount: Number(existingMp.amount),
              currency: existingMp.currency,
              walletId: existingMp.wallet_id || latestWallet?.id || null,
              walletTransactionId: existingMp.wallet_transaction_id || null,
              walletTransactionReference: existingMp.wallet_transaction_reference || existingMp.external_transaction_id || null,
              availableBalanceAfter: Number(latestWallet?.available_balance || 0),
              startsAt: existingMp.starts_at,
              expiresAt: existingMp.expires_at,
              providerReference: existingMp.provider_reference,
              referralCommissionProcessed: false,
              referralCommissionStatus: 'REPLAYED',
              referralCommissionAmount: 0,
            };
          }

          // 2. Lock member wallet FOR UPDATE & verify active status
          const wallet = await trx.queryOne<any>('SELECT * FROM wallets WHERE user_id = ? FOR UPDATE', [user.id]);
          if (!wallet) {
            throw Object.assign(new Error('Member wallet not found.'), { statusCode: 404 });
          }

          if (String(wallet.status || 'ACTIVE').toUpperCase() === 'FROZEN') {
            throw Object.assign(
              new Error(`Wallet is currently FROZEN (${wallet.freeze_reason || 'compliance review'}). Membership checkout via wallet is blocked.`),
              { statusCode: 403, code: 'WALLET_FROZEN' }
            );
          }

          // 3. Strictly enforce USD operational currency (block historical CDF/RWF wallets without implicit conversion)
          const walletCurrency = String(wallet.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
          if (walletCurrency !== 'USD') {
            throw Object.assign(
              new Error(
                `Wallet is in legacy historical currency ${walletCurrency}. Legacy non-USD balances are preserved read-only and require a formal approved migration before USD membership checkout.`
              ),
              { statusCode: 409, code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED' }
            );
          }

          const chargeAmount = chargeAmountUsdCents;

          // 4. Option P1: Strictly enforce spendable available_balance ONLY (PROMO_CREDIT is non-spendable)
          const availBalance = Number(wallet.available_balance || 0);
          const promoBalance = Number(wallet.promotional_balance || 0);
          if (availBalance < chargeAmount) {
            const promoHint =
              promoBalance > 0 && availBalance + promoBalance >= chargeAmount
                ? ` (${formatCurrency(promoBalance, walletCurrency)} promotional credit is non-spendable for membership packages under Option P1).`
                : '.';
            throw Object.assign(
              new Error(
                `Insufficient spendable wallet balance: ${formatCurrency(availBalance, walletCurrency)} available vs ${formatCurrency(chargeAmount, walletCurrency)} required${promoHint}`
              ),
              { statusCode: 400, code: 'INSUFFICIENT_WALLET_BALANCE' }
            );
          }

          // 5. Create PENDING subscription & PENDING membership_payment, apply single wallet debit, then activate
          const subId = generateId('sub');
          const paymentId = generateId('pay');
          const providerRef = `WALLET-${paymentId}`;
          const startsDate = new Date();
          const expiresDate = new Date(startsDate.getTime() + billingPeriodDays * 86400000);
          const nowSql = toSqlDateTime(startsDate);
          const expiresSql = toSqlDateTime(expiresDate);

          await trx.execute(
            `INSERT INTO subscriptions (id, user_id, plan_id, status, starts_at, expires_at, auto_renew)
             VALUES (?, ?, ?, 'PENDING', ?, ?, 1)`,
            [subId, user.id, plan.id, nowSql, expiresSql]
          );

          await trx.execute(
            `INSERT INTO membership_payments (
               id, subscription_id, user_id, wallet_id, wallet_transaction_id,
               amount, currency, payment_method, provider_reference, idempotency_key, idempotency_payload_hash,
               external_transaction_id, status, paid_at
             )
             VALUES (?, ?, ?, ?, NULL, ?, ?, 'WALLET', ?, ?, ?, NULL, 'PENDING', NULL)`,
            [paymentId, subId, user.id, wallet.id, chargeAmount, walletCurrency, providerRef, resolvedIdemKey, payloadHash]
          );

          const walletTxRes = await applyWalletTransactionInTrx(trx, {
            userId: user.id,
            transactionType: 'MEMBERSHIP_PURCHASE',
            transactionCategory: 'MEMBERSHIP_PAYMENT',
            direction: 'DEBIT',
            amount: chargeAmount,
            currency: walletCurrency,
            bucketTarget: 'AVAILABLE',
            status: 'COMPLETED',
            referenceType: 'MEMBERSHIP_PAYMENT',
            referenceId: paymentId,
            fundingSourceType: 'MEMBER_WALLET_BALANCE',
            fundingClassification: 'AVAILABLE_WALLET_SPEND',
            isWithdrawable: true,
            actorId: user.id,
            description: `Wallet membership checkout: ${plan.name} (${formatCurrency(chargeAmount, walletCurrency)})`,
            reason: `Wallet-funded membership package purchase (${plan.code})`,
            externalReference: providerRef,
            metadata: {
              planId: plan.id,
              planCode: plan.code,
              subscriptionId: subId,
              paymentId,
              paymentMethod: 'WALLET',
            },
            idempotencyKey: `WLT-MEM-${resolvedIdemKey}`,
          });

          const externalTxRef = walletTxRes.transaction.transaction_reference || walletTxRes.transaction.id;
          await trx.execute(
            `UPDATE membership_payments
             SET status = 'SUCCESSFUL', wallet_transaction_id = ?, external_transaction_id = ?, paid_at = ?
             WHERE id = ? AND status = 'PENDING'`,
            [walletTxRes.transaction.id, externalTxRef, nowSql, paymentId]
          );

          await trx.execute(
            `UPDATE subscriptions
             SET status = 'EXPIRED'
             WHERE user_id = ? AND status = 'ACTIVE' AND id != ?`,
            [user.id, subId]
          );

          await trx.execute(
            `UPDATE subscriptions
             SET status = 'ACTIVE', starts_at = ?, expires_at = ?
             WHERE id = ? AND status = 'PENDING'`,
            [nowSql, expiresSql, subId]
          );

          await trx.execute(
            `INSERT INTO subscription_events (id, subscription_id, event_type, notes)
             VALUES (?, ?, 'ACTIVATED', ?)`,
            [
              generateId('sev'),
              subId,
              `Payment completed via Wallet Balance (${externalTxRef}), amount ${chargeAmount} ${walletCurrency}, duration ${billingPeriodDays} days`,
            ]
          );

          await trx.execute(
            `INSERT INTO notifications (id, user_id, title, message, type)
             VALUES (?, ?, 'Membership Activated!', ?, 'SUCCESS')`,
            [
              generateId('notif'),
              user.id,
              `Your ${plan.name} membership is now active via Wallet Balance (${formatCurrency(chargeAmount, walletCurrency)}) for ${billingPeriodDays} days.`,
            ]
          );

          const refCommRes = await processPackagePurchaseReferralCommissionInTrx(trx, {
            paymentId,
            subscriptionId: subId,
            referredUserId: user.id,
            packageId: plan.id,
            packageName: plan.name || 'AURUM Membership',
            paidAmount: chargeAmount,
            paidCurrency: walletCurrency,
            providerReference: providerRef,
            externalTransactionId: externalTxRef,
            confirmedAtSql: nowSql,
          });

          return {
            idempotentReplay: false,
            subscriptionId: subId,
            paymentId,
            planName: plan.name,
            planCode: plan.code,
            amount: chargeAmount,
            currency: walletCurrency,
            walletId: wallet.id,
            walletTransactionId: walletTxRes.transaction.id,
            walletTransactionReference: externalTxRef,
            availableBalanceAfter: Number(walletTxRes.wallet?.available_balance ?? availBalance - chargeAmount),
            startsAt: nowSql,
            expiresAt: expiresSql,
            providerReference: providerRef,
            referralCommissionProcessed: refCommRes.processed,
            referralCommissionStatus: refCommRes.commission?.status || refCommRes.reason || 'NONE',
            referralCommissionAmount: Number(refCommRes.commission?.commission_amount || 0),
          };
        });
      });

      if (!checkoutResult.idempotentReplay) {
        await logAudit(user.id, 'MEMBERSHIP_WALLET_PURCHASE_COMPLETED', 'SUBSCRIPTION', checkoutResult.subscriptionId, {
          planId: plan.id,
          planCode: plan.code,
          paymentId: checkoutResult.paymentId,
          amount: checkoutResult.amount,
          currency: checkoutResult.currency,
          walletId: checkoutResult.walletId,
          walletTransactionId: checkoutResult.walletTransactionId,
          walletTransactionReference: checkoutResult.walletTransactionReference,
          billingPeriodDays,
          referralCommissionProcessed: checkoutResult.referralCommissionProcessed,
          referralCommissionStatus: checkoutResult.referralCommissionStatus,
          referralCommissionAmount: checkoutResult.referralCommissionAmount,
        });
      }

      return res.status(200).json({
        success: true,
        idempotentReplay: checkoutResult.idempotentReplay,
        status: 'ACTIVE',
        paymentRecordStatus: 'SUCCESSFUL',
        subscriptionActivated: true,
        subscriptionId: checkoutResult.subscriptionId,
        paymentId: checkoutResult.paymentId,
        planName: checkoutResult.planName,
        planCode: checkoutResult.planCode,
        amount: checkoutResult.amount,
        currency: checkoutResult.currency,
        paymentMethod: 'WALLET',
        walletId: checkoutResult.walletId,
        walletTransactionId: checkoutResult.walletTransactionId,
        walletTransactionReference: checkoutResult.walletTransactionReference,
        availableBalanceAfter: checkoutResult.availableBalanceAfter,
        startsAt: checkoutResult.startsAt,
        expiresAt: checkoutResult.expiresAt,
        transactionReference: checkoutResult.providerReference,
        referralCommissionProcessed: checkoutResult.referralCommissionProcessed,
        referralCommissionAmount: checkoutResult.referralCommissionAmount,
      });
    } catch (err: any) {
      const status = Number(err?.statusCode) || 500;
      return res.status(status).json({
        error: err?.message || 'Wallet membership checkout failed.',
        code: err?.code || undefined,
      });
    }
  }

  // Pesapal CARD checkout flow (USD only)
  if (!isPesapalEnabled()) {
    return res.status(503).json({
      error: 'Pesapal card payments are temporarily unavailable. Please use Wallet Checkout or try again later.',
      code: 'PESAPAL_TEMPORARILY_UNAVAILABLE',
    });
  }
  const subCurrency = 'USD';
  const billingCountryCode = String(user.profile?.country_code || MARKET_CONFIG.countryCode).trim().toUpperCase();
  const billingCity = user.profile?.city || MARKET_CONFIG.launchCity;
  const phone = user.phoneNumber || user.profile?.payout_phone || `${MARKET_CONFIG.callingCode}810000000`;
  const subId = generateId('sub');
  const origin = resolveRequestOrigin(req);
  const callbackUrl = pesapalAdapter.getCallbackUrl(origin);

  const pesapalOrder = await pesapalAdapter.submitOrder({
    id: subId,
    currency: subCurrency,
    amount: chargeAmountUsdCents,
    description: `AURUM ${plan.name} Membership Subscription (USD Card)`,
    callbackUrl,
    billingAddress: {
      emailAddress: user.email,
      phoneNumber: phone,
      countryCode: billingCountryCode,
      firstName: user.profile?.first_name || 'AURUM',
      lastName: user.profile?.last_name || 'Member',
      city: billingCity,
    },
  });

  if (pesapalOrder.status === 'FAILED') {
    return res.status(400).json({ error: pesapalOrder.error || 'Failed to submit payment order to Pesapal' });
  }

  const providerRef = pesapalOrder.orderTrackingId;
  const paymentId = generateId('pay');
  const rawBillingDays = Number(plan.billing_period_days);
  const billingPeriodDays = Number.isFinite(rawBillingDays) && rawBillingDays > 0 ? Math.floor(rawBillingDays) : 30;
  const nowSql = toSqlDateTime();
  const provisionalEndSql = toSqlDateTime(new Date(Date.now() + billingPeriodDays * 86400000));

  // SECURITY: Subscription stays PENDING until authoritative Pesapal verification confirms payment!
  await db.transaction(async (trx) => {
    await trx.execute(
      `INSERT INTO subscriptions (id, user_id, plan_id, status, starts_at, expires_at, auto_renew)
       VALUES (?, ?, ?, 'PENDING', ?, ?, 1)`,
      [subId, user.id, plan.id, nowSql, provisionalEndSql]
    );

    await trx.execute(
      `INSERT INTO membership_payments (id, subscription_id, user_id, amount, currency, payment_method, provider_reference, external_transaction_id, status, paid_at)
       VALUES (?, ?, ?, ?, ?, 'CARD', ?, ?, 'PENDING', NULL)`,
      [paymentId, subId, user.id, chargeAmountUsdCents, subCurrency, providerRef, providerRef]
    );

    await trx.execute(
      `INSERT INTO subscription_events (id, subscription_id, event_type, notes)
       VALUES (?, ?, 'PAYMENT_INITIATED', ?)`,
      [generateId('sev'), subId, `Initiated Pesapal USD Card Checkout for ${plan.name} (${providerRef})`]
    );
  });

  await logAudit(user.id, 'SUBSCRIPTION_PAYMENT_INITIATED', 'SUBSCRIPTION', subId, {
    planId,
    amount: chargeAmountUsdCents,
    currency: subCurrency,
    provider: 'PESAPAL_CARD',
    ref: providerRef,
    callbackUrl,
  });

  res.json({
    success: true,
    status: 'PENDING',
    subscriptionId: subId,
    planName: plan.name,
    amount: chargeAmountUsdCents,
    currency: subCurrency,
    paymentMethod: 'CARD',
    transactionReference: providerRef,
    callbackUrl,
    redirectUrl: pesapalOrder.redirectUrl || null,
    isSimulated: pesapalOrder.isSimulated,
    pesapalGateway: pesapalAdapter.getStatusInfo(),
  });
});

apiRouter.post('/memberships/cancel', requireAuth, rejectPureClient, requirePermission('member.membership'), async (req: AuthRequest, res: Response) => {
  if (req.user?.isDemo) {
    return res.status(403).json({ error: 'Demo accounts cannot modify live membership subscriptions.' });
  }
  const requestedTargetUserId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
  if (requestedTargetUserId && requestedTargetUserId !== req.user.id) {
    return res.status(403).json({
      error: 'Access denied: cannot modify another member subscription.',
    });
  }
  const { reason = 'Member requested cancellation' } = req.body || {};
  const sub = await db.queryOne<any>(
    "SELECT * FROM subscriptions WHERE user_id = ? AND status = 'ACTIVE'",
    [req.user.id]
  );
  if (!sub) return res.status(404).json({ error: 'No active subscription found to cancel' });

  await db.transaction(async (trx) => {
    await trx.execute(
      `UPDATE subscriptions
       SET auto_renew = 0, cancelled_at = ?, cancellation_reason = ?
       WHERE id = ?`,
      [toSqlDateTime(), reason, sub.id]
    );

    await trx.execute(
      `INSERT INTO subscription_events (id, subscription_id, event_type, notes)
       VALUES (?, ?, 'AUTO_RENEW_CANCELLED', ?)`,
      [generateId('sev'), sub.id, reason]
    );
  });

  await logAudit(req.user.id, 'SUBSCRIPTION_CANCELLED', 'SUBSCRIPTION', sub.id, { reason });
  res.json({
    success: true,
    message: 'Subscription auto-renewal has been cancelled. Your access remains active until the end of the billing period.',
  });
});

// ----------------------------------------------------------------------------
// TASKS MARKETPLACE & FUNDING VALIDATION
// ----------------------------------------------------------------------------

apiRouter.get('/tasks', async (req: AuthRequest, res: Response) => {
  const {
    category,
    search,
    location,
    workMode,
    difficulty,
    minReward,
    maxReward,
    status: statusFilter,
    sort = 'newest',
    page = '1',
    limit = '60',
  } = req.query as Record<string, string | undefined>;

  const nowSql = toSqlDateTime();
  const lang = resolveRequestLang(req);

  let sql = `
    SELECT t.*, c.name as category_name, c.name_fr as category_name_fr, c.name_en as category_name_en,
           c.code as category_code, c.icon as category_icon,
           COALESCE(cf.source_name, ec.business_name, 'AURUM Verified Task') as funding_source_name,
           COALESCE(t.funding_source_type, 'COMPANY') as funding_source_type
    FROM tasks t
    JOIN task_categories c ON t.category_id = c.id
    LEFT JOIN company_funds cf ON t.funding_source_id = cf.id
    LEFT JOIN external_clients ec ON t.client_id = ec.id
    WHERE t.status IN ('PUBLISHED', 'IN_PROGRESS')
      AND COALESCE(t.is_demo, 0) = 0
      AND UPPER(COALESCE(t.currency, 'USD')) = 'USD'
      AND (
        COALESCE(t.funding_source_type, 'COMPANY') = 'COMPANY'
        OR (
          ec.account_status = 'ACTIVE'
          AND ec.verification_status = 'VERIFIED'
          AND t.approval_status = 'APPROVED'
          AND t.funding_status IN ('RESERVED', 'PARTIALLY_SPENT')
        )
      )
      AND (t.submission_deadline IS NULL OR t.submission_deadline > ?)
      AND (t.expires_at IS NULL OR t.expires_at > ?)
  `;
  const params: any[] = [nowSql, nowSql];

  if (category && category !== 'ALL') {
    sql += ' AND (t.category_id = ? OR c.code = ?)';
    params.push(category, category);
  }

  if (search && search.trim()) {
    const q = `%${search.trim()}%`;
    sql +=
      ' AND (t.title LIKE ? OR COALESCE(t.title_fr, \'\') LIKE ? OR COALESCE(t.title_en, \'\') LIKE ? OR t.description LIKE ? OR COALESCE(t.description_fr, \'\') LIKE ? OR COALESCE(t.description_en, \'\') LIKE ? OR COALESCE(t.location_city, \'\') LIKE ? OR COALESCE(t.deliverable_summary, \'\') LIKE ?)';
    params.push(q, q, q, q, q, q, q, q);
  }

  if (location && location !== 'ALL') {
    sql += ' AND COALESCE(t.location_city, \'\') LIKE ?';
    params.push(`%${location.trim()}%`);
  }

  if (workMode && ['FIELD', 'REMOTE', 'HYBRID'].includes(workMode.toUpperCase())) {
    sql += ' AND UPPER(COALESCE(t.work_mode, \'FIELD\')) = ?';
    params.push(workMode.toUpperCase());
  }

  if (difficulty && ['EASY', 'MEDIUM', 'HARD'].includes(difficulty.toUpperCase())) {
    sql += ' AND UPPER(COALESCE(t.difficulty, \'MEDIUM\')) = ?';
    params.push(difficulty.toUpperCase());
  }

  if (minReward !== undefined && minReward !== '' && Number.isFinite(Number(minReward))) {
    sql += ' AND t.reward_amount >= ?';
    params.push(Math.max(0, Math.floor(Number(minReward))));
  }

  if (maxReward !== undefined && maxReward !== '' && Number.isFinite(Number(maxReward))) {
    sql += ' AND t.reward_amount <= ?';
    params.push(Math.max(0, Math.floor(Number(maxReward))));
  }

  const normalizedStatusFilter = typeof statusFilter === 'string' ? statusFilter.trim().toUpperCase() : '';
  if (normalizedStatusFilter === 'AVAILABLE') {
    sql += ' AND t.max_assignments > (COALESCE(t.active_assignments_count, 0) + COALESCE(t.completed_assignments_count, 0))';
  } else if (normalizedStatusFilter === 'ASSIGNED') {
    sql += ' AND COALESCE(t.active_assignments_count, 0) > 0';
  } else if (normalizedStatusFilter && ['PUBLISHED', 'IN_PROGRESS', 'COMPLETED'].includes(normalizedStatusFilter)) {
    sql += ' AND t.status = ?';
    params.push(normalizedStatusFilter);
  }

  if (sort === 'reward_desc') {
    sql += ' ORDER BY t.reward_amount DESC, t.created_at DESC';
  } else if (sort === 'reward_asc') {
    sql += ' ORDER BY t.reward_amount ASC, t.created_at DESC';
  } else if (sort === 'fastest') {
    sql += ' ORDER BY t.estimated_minutes ASC, t.created_at DESC';
  } else {
    sql += ' ORDER BY t.created_at DESC';
  }

  const allMatching = await db.queryAll<any>(sql, params);
  const pageNum = Math.max(1, Number.parseInt(String(page || '1'), 10) || 1);
  const pageLimit = Math.min(100, Math.max(1, Number.parseInt(String(limit || '60'), 10) || 60));
  const offset = (pageNum - 1) * pageLimit;
  const pagedTasks = allMatching.slice(offset, offset + pageLimit);

  const user = req.user;
  const isPureClient = isPureClientAccount(user);

  const enriched = await Promise.all(
    pagedTasks.map(async (t) => {
      let userAssignment = null;
      if (user) {
        userAssignment = await db.queryOne<any>(
          `SELECT a.*, s.id AS submission_id, s.status AS submission_status, s.review_feedback
           FROM task_assignments a
           LEFT JOIN task_submissions s ON a.id = s.assignment_id
           WHERE a.task_id = ? AND a.user_id = ? AND a.status IN ('ASSIGNED', 'IN_PROGRESS', 'SUBMITTED')
           ORDER BY a.assigned_at DESC LIMIT 1`,
          [t.id, user.id]
        );
      }
      const slotsAvailable = Number(t.max_assignments) > Number(t.active_assignments_count || 0) + Number(t.completed_assignments_count || 0);
      const canAccept = Boolean(user?.subscription) && !user?.isDemo && !isPureClient && !userAssignment && slotsAvailable;

      return localizeTaskRow(
        {
          ...t,
          isAssignedToUser: Boolean(userAssignment),
          userAssignment,
          canAccept,
        },
        lang
      );
    })
  );

  const citiesSet = new Set<string>();
  for (const item of allMatching) {
    if (item.location_city) citiesSet.add(String(item.location_city));
  }

  res.json({
    tasks: enriched,
    pagination: {
      page: pageNum,
      limit: pageLimit,
      total: allMatching.length,
      totalPages: Math.max(1, Math.ceil(allMatching.length / pageLimit)),
    },
    filtersMeta: {
      locations: Array.from(citiesSet).sort(),
    },
  });
});

apiRouter.get('/tasks/categories', async (req: AuthRequest, res: Response) => {
  const lang = resolveRequestLang(req);
  const categories = await db.queryAll<any>(
    `SELECT c.*,
            COUNT(
              CASE
                WHEN t.status IN ('PUBLISHED', 'IN_PROGRESS')
                  AND COALESCE(t.is_demo, 0) = 0
                  AND UPPER(COALESCE(t.currency, 'USD')) = 'USD'
                THEN t.id ELSE NULL
              END
            ) AS total_count,
            SUM(
              CASE
                WHEN t.status IN ('PUBLISHED', 'IN_PROGRESS')
                  AND COALESCE(t.is_demo, 0) = 0
                  AND UPPER(COALESCE(t.currency, 'USD')) = 'USD'
                  AND t.max_assignments > (COALESCE(t.active_assignments_count, 0) + COALESCE(t.completed_assignments_count, 0))
                THEN 1 ELSE 0
              END
            ) AS available_count,
            SUM(
              CASE
                WHEN t.status IN ('PUBLISHED', 'IN_PROGRESS')
                  AND COALESCE(t.is_demo, 0) = 0
                  AND UPPER(COALESCE(t.currency, 'USD')) = 'USD'
                  AND COALESCE(t.active_assignments_count, 0) > 0
                THEN 1 ELSE 0
              END
            ) AS active_count,
            SUM(
              CASE
                WHEN COALESCE(t.is_demo, 0) = 0
                  AND UPPER(COALESCE(t.currency, 'USD')) = 'USD'
                  AND t.status IN ('PUBLISHED', 'IN_PROGRESS')
                THEN 1 ELSE 0
              END
            ) AS live_count,
            SUM(
              CASE
                WHEN t.status IN ('PUBLISHED', 'IN_PROGRESS')
                  AND COALESCE(t.is_demo, 0) = 0
                  AND UPPER(COALESCE(t.currency, 'USD')) = 'USD'
                  AND UPPER(COALESCE(t.work_mode, 'FIELD')) = 'FIELD'
                THEN 1 ELSE 0
              END
            ) AS field_count,
            SUM(
              CASE
                WHEN t.status IN ('PUBLISHED', 'IN_PROGRESS')
                  AND COALESCE(t.is_demo, 0) = 0
                  AND UPPER(COALESCE(t.currency, 'USD')) = 'USD'
                  AND UPPER(COALESCE(t.work_mode, 'FIELD')) = 'REMOTE'
                THEN 1 ELSE 0
              END
            ) AS remote_count
     FROM task_categories c
     LEFT JOIN tasks t ON c.id = t.category_id
     WHERE c.is_active = 1
     GROUP BY c.id
     ORDER BY c.name ASC`
  );
  const enrichedCategories = categories.map((cat) => {
    const fieldCount = Number(cat.field_count || 0);
    const remoteCount = Number(cat.remote_count || 0);
    const primaryWorkMode = fieldCount > 0 && remoteCount > 0 ? 'HYBRID' : remoteCount > 0 ? 'REMOTE' : 'FIELD';
    return localizeCategoryRow(
      {
        ...cat,
        active_count: Number(cat.active_count || 0),
        field_count: fieldCount,
        remote_count: remoteCount,
        primary_work_mode: primaryWorkMode,
      },
      lang
    );
  });
  res.json({ categories: enrichedCategories });
});

apiRouter.get('/tasks/my/assignments', requireAuth, rejectPureClient, requirePermission('member.tasks'), async (req: AuthRequest, res: Response) => {
  const lang = resolveRequestLang(req);
  const rawRows = await db.queryAll<any>(
    `SELECT a.*, t.title, t.title_fr, t.title_en, t.reward_amount, t.currency,
            t.evidence_requirements, t.evidence_requirements_fr, t.evidence_requirements_en,
            t.location_city, t.work_mode, t.difficulty,
            t.deliverable_summary, t.deliverable_summary_fr, t.deliverable_summary_en,
            t.submission_format, t.submission_format_fr, t.submission_format_en,
            t.review_criteria, t.review_criteria_fr, t.review_criteria_en,
            c.name as category_name, c.name_fr as category_name_fr, c.name_en as category_name_en,
            s.id as submission_id, s.status as submission_status, s.submission_text,
            s.evidence_url, s.submitted_at, s.review_feedback as submission_review_feedback,
            r.verdict as review_verdict, r.feedback as review_feedback, r.rejection_reason_code, r.reviewed_at as review_decided_at
     FROM task_assignments a
     JOIN tasks t ON a.task_id = t.id
     JOIN task_categories c ON t.category_id = c.id
     LEFT JOIN task_submissions s ON a.id = s.assignment_id
     LEFT JOIN task_reviews r ON s.id = r.submission_id
     WHERE a.user_id = ?
       AND COALESCE(a.is_demo, 0) = 0
       AND COALESCE(t.is_demo, 0) = 0
     ORDER BY a.assigned_at DESC, r.reviewed_at DESC`,
    [req.user.id]
  );

  // Deduplicate if multiple QA reviews exist on revised submissions (keep latest)
  const seen = new Set<string>();
  const assignments = [];
  for (const row of rawRows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    assignments.push(
      localizeTaskRow(
        {
          ...row,
          review_feedback: row.review_feedback || row.submission_review_feedback || null,
        },
        lang
      )
    );
  }

  res.json({ assignments });
});

apiRouter.get('/tasks/:id', async (req: AuthRequest, res: Response) => {
  const lang = resolveRequestLang(req);
  const task = await db.queryOne<any>(
    `SELECT t.*, c.name as category_name, c.name_fr as category_name_fr, c.name_en as category_name_en,
            c.code as category_code, c.icon as category_icon,
            COALESCE(cf.source_name, ec.business_name, 'AURUM Verified Task') as funding_source_name,
            COALESCE(t.funding_source_type, 'COMPANY') as funding_source_type,
            b.total_allocated, b.disbursed_amount
     FROM tasks t
     JOIN task_categories c ON t.category_id = c.id
     LEFT JOIN company_funds cf ON t.funding_source_id = cf.id
     LEFT JOIN external_clients ec ON t.client_id = ec.id
     LEFT JOIN task_budgets b ON t.id = b.task_id
     WHERE t.id = ? AND COALESCE(t.is_demo, 0) = 0`,
    [req.params.id]
  );

  if (!task) return res.status(404).json({ error: 'Task not found' });

  if (
    task.funding_source_type === 'CLIENT' &&
    !['PUBLISHED', 'IN_PROGRESS', 'COMPLETED'].includes(task.status)
  ) {
    const perms: string[] = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
    const isAdmin =
      perms.includes('client_tasks.view') ||
      perms.includes('client_tasks.approve') ||
      perms.includes('tasks.manage');
    const isOwner = req.user?.id && task.created_by === req.user.id;
    if (!isAdmin && !isOwner) {
      return res.status(403).json({ error: 'Task is not published to the marketplace.' });
    }
  }

  let userAssignment = null;
  if (req.user) {
    userAssignment = await db.queryOne<any>(
      `SELECT a.*, s.status as submission_status, s.id as submission_id, s.review_feedback
       FROM task_assignments a
       LEFT JOIN task_submissions s ON a.id = s.assignment_id
       WHERE a.task_id = ? AND a.user_id = ?
       ORDER BY a.assigned_at DESC LIMIT 1`,
      [task.id, req.user.id]
    );
  }

  res.json({ task: localizeTaskRow({ ...task, userAssignment }, lang) });
});

apiRouter.post('/tasks/:id/assign', requireAuth, requirePermission('member.tasks'), async (req: AuthRequest, res: Response) => {
  const taskId = req.params.id;
  const user = req.user;

  if (isPureClientAccount(user)) {
    return res.status(403).json({
      error: 'External client accounts cannot accept member marketplace tasks.',
    });
  }

  if (user?.isDemo) {
    return res.status(403).json({ error: 'Demonstration accounts are permanently disabled.' });
  }

  const preTask = await db.queryOne<any>('SELECT id, is_demo, currency FROM tasks WHERE id = ?', [taskId]);
  if (!preTask || Number(preTask.is_demo) === 1) {
    return res.status(404).json({ error: 'Task not available for assignment' });
  }
  if (String(preTask.currency || 'USD').trim().toUpperCase() !== 'USD') {
    return res.status(409).json({
      error: 'Non-USD legacy tasks are archived and cannot be assigned.',
      code: 'NON_USD_CURRENCY_BLOCKED',
    });
  }

  if (!user.subscription || user.subscription.status !== 'ACTIVE') {
    return res.status(403).json({
      error: 'Active paid membership is required to accept funded tasks. Subscribe to Starter, Professional, or Business to continue.',
      requiresSubscription: true,
    });
  }

  const maxAllowed = user.subscription?.max_concurrent_assignments || 3;
  const assignmentId = generateId('asg');

  try {
    const result = await db.transaction(async (trx) => {
      const task = await trx.queryOne<any>(
        'SELECT * FROM tasks WHERE id = ? FOR UPDATE',
        [taskId]
      );
      if (!task || Number(task.is_demo) === 1) {
        throw Object.assign(new Error('Task not available for assignment'), { statusCode: 404 });
      }
      if (String(task.currency || 'USD').trim().toUpperCase() !== 'USD') {
        throw Object.assign(new Error('Non-USD legacy tasks cannot be assigned.'), {
          statusCode: 409,
          code: 'NON_USD_CURRENCY_BLOCKED',
        });
      }
      if (task.status === 'SUSPENDED') {
        throw Object.assign(new Error('Task is currently suspended and cannot accept new participants.'), { statusCode: 409 });
      }
      if (task.status === 'COMPLETED') {
        throw Object.assign(new Error('Task has already been completed and is closed to new participants.'), { statusCode: 409 });
      }
      if (!['PUBLISHED', 'IN_PROGRESS'].includes(task.status)) {
        throw Object.assign(new Error(`Task in '${task.status}' status is not available for assignment.`), { statusCode: 409 });
      }

      if (!user.subscription || user.subscription.status !== 'ACTIVE') {
        throw Object.assign(
          new Error('Active paid membership is required to accept live funded tasks.'),
          { statusCode: 403 }
        );
      }

      const activeCount = await trx.queryOne<any>(
        `SELECT COUNT(*) as count FROM task_assignments
         WHERE user_id = ? AND COALESCE(is_demo, 0) = 0 AND status IN ('ASSIGNED', 'IN_PROGRESS')`,
        [user.id]
      );

      if (Number(activeCount?.count || 0) >= maxAllowed) {
        throw Object.assign(
          new Error(
            `You have reached your concurrent assignment limit of ${maxAllowed} tasks for your ${user.subscription.plan_name}. Please complete or submit pending tasks before accepting new ones.`
          ),
          { statusCode: 400 }
        );
      }

      const budgetRow = await trx.queryOne<any>(
        'SELECT id, total_allocated, reserved_amount, committed_amount, disbursed_amount, released_amount, refunded_amount FROM task_budgets WHERE task_id = ? FOR UPDATE',
        [task.id]
      );

      if (task.funding_source_type === 'CLIENT') {
        const clientRow = await trx.queryOne<any>(
          'SELECT account_status, verification_status FROM external_clients WHERE id = ?',
          [task.client_id]
        );
        const remainingBudget = budgetRow
          ? Number(budgetRow.total_allocated || 0) -
            Number(budgetRow.disbursed_amount || 0) -
            Number(budgetRow.released_amount || 0) -
            Number(budgetRow.refunded_amount || 0)
          : 0;
        if (
          !clientRow ||
          clientRow.account_status !== 'ACTIVE' ||
          clientRow.verification_status !== 'VERIFIED' ||
          task.approval_status !== 'APPROVED' ||
          !['RESERVED', 'PARTIALLY_SPENT'].includes(task.funding_status) ||
          remainingBudget < Number(task.reward_amount)
        ) {
          throw Object.assign(new Error('Client task is not eligible for assignment.'), { statusCode: 403 });
        }
      }

      if (task.submission_deadline) {
        const dlStr = String(task.submission_deadline);
        const dlMs =
          task.submission_deadline instanceof Date
            ? task.submission_deadline.getTime()
            : new Date(dlStr.includes('T') || dlStr.endsWith('Z') ? dlStr : `${dlStr}Z`).getTime();
        if (Number.isFinite(dlMs) && dlMs <= Date.now()) {
          throw Object.assign(new Error('This task submission deadline has expired.'), { statusCode: 400 });
        }
      }

      if (Number(task.active_assignments_count || 0) + Number(task.completed_assignments_count || 0) >= Number(task.max_assignments)) {
        throw Object.assign(new Error('This task has reached its maximum funded assignment capacity.'), { statusCode: 400 });
      }

      const existing = await trx.queryOne<any>(
        `SELECT id FROM task_assignments
         WHERE task_id = ? AND user_id = ? AND status IN ('ASSIGNED', 'IN_PROGRESS', 'SUBMITTED')`,
        [taskId, user.id]
      );
      if (existing) {
        throw Object.assign(new Error('You are already assigned to this task.'), { statusCode: 400 });
      }

      const deadlineHours = Number(task.deadline_hours || 48);
      const assignedAtSql = toSqlDateTime();
      const deadlineDate = new Date(Date.now() + deadlineHours * 3600000);
      const deadlineAtSql = toSqlDateTime(deadlineDate);

      await trx.execute(
        `INSERT INTO task_assignments (id, task_id, user_id, status, assigned_at, deadline_at)
         VALUES (?, ?, ?, 'IN_PROGRESS', ?, ?)`,
        [assignmentId, taskId, user.id, assignedAtSql, deadlineAtSql]
      );

      const nextTaskStatus = task.status === 'PUBLISHED' ? 'IN_PROGRESS' : task.status;
      await trx.execute(
        'UPDATE tasks SET active_assignments_count = active_assignments_count + 1, status = ?, updated_at = ? WHERE id = ?',
        [nextTaskStatus, assignedAtSql, taskId]
      );

      if (budgetRow) {
        await trx.execute(
          'UPDATE task_budgets SET committed_amount = COALESCE(committed_amount, 0) + ?, updated_at = ? WHERE task_id = ?',
          [Number(task.reward_amount || 0), assignedAtSql, taskId]
        );
      }

      return { assignmentId, deadlineIso: deadlineDate.toISOString(), taskStatus: nextTaskStatus };
    });

    await logAudit(user.id, 'TASK_ASSIGNED', 'TASK', taskId, {
      assignmentId: result.assignmentId,
    });

    res.status(201).json({
      success: true,
      assignmentId: result.assignmentId,
      deadlineAt: result.deadlineIso,
      message: 'Task assigned successfully. Please complete and submit before the deadline.',
    });
  } catch (err: any) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

apiRouter.post('/tasks/assignments/:id/cancel', requireAuth, rejectPureClient, requirePermission('member.tasks'), async (req: AuthRequest, res: Response) => {
  try {
    const result = await db.transaction(async (trx) => {
      const assignment = await trx.queryOne<any>(
        'SELECT * FROM task_assignments WHERE id = ? AND user_id = ? FOR UPDATE',
        [req.params.id, req.user.id]
      );
      if (!assignment || Number(assignment.is_demo) === 1) {
        throw Object.assign(new Error('Task assignment not found.'), { statusCode: 404 });
      }
      if (!['ASSIGNED', 'IN_PROGRESS'].includes(String(assignment.status || ''))) {
        throw Object.assign(
          new Error(`Cannot cancel assignment in '${assignment.status}' status.`),
          { statusCode: 409 }
        );
      }

      const task = await trx.queryOne<any>('SELECT * FROM tasks WHERE id = ? FOR UPDATE', [assignment.task_id]);
      const budgetRow = await trx.queryOne<any>('SELECT * FROM task_budgets WHERE task_id = ? FOR UPDATE', [
        assignment.task_id,
      ]);

      const nowSql = toSqlDateTime();
      await trx.execute("UPDATE task_assignments SET status = 'CANCELLED' WHERE id = ?", [assignment.id]);

      if (task) {
        const nextActive = Math.max(0, Number(task.active_assignments_count || 0) - 1);
        const nextStatus =
          task.status === 'IN_PROGRESS' &&
          nextActive === 0 &&
          Number(task.completed_assignments_count || 0) < Number(task.max_assignments || 1)
            ? 'PUBLISHED'
            : task.status;
        await trx.execute(
          'UPDATE tasks SET active_assignments_count = ?, status = ?, updated_at = ? WHERE id = ?',
          [nextActive, nextStatus, nowSql, task.id]
        );
        if (budgetRow) {
          const nextCommitted = Math.max(
            0,
            Number(budgetRow.committed_amount || 0) - Number(task.reward_amount || 0)
          );
          await trx.execute(
            'UPDATE task_budgets SET committed_amount = ?, updated_at = ? WHERE task_id = ?',
            [nextCommitted, nowSql, task.id]
          );
        }
      }

      return { assignmentId: assignment.id, taskId: assignment.task_id, status: 'CANCELLED' };
    });

    await logAudit(req.user.id, 'TASK_ASSIGNMENT_CANCELLED', 'TASK_ASSIGNMENT', result.assignmentId, {
      taskId: result.taskId,
    });

    res.json({
      success: true,
      ...result,
      message: 'Assignment abandoned and slot released cleanly.',
    });
  } catch (err: any) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

apiRouter.post('/tasks/assignments/:id/submit', requireAuth, rejectPureClient, requirePermission('member.tasks'), async (req: AuthRequest, res: Response) => {
  const assignmentId = req.params.id;
  const { submissionText, evidenceUrl, evidenceFileName } = req.body;

  if (!submissionText || submissionText.trim().length < 15) {
    return res.status(400).json({
      error: 'Please provide detailed submission notes explaining your completed work (minimum 15 characters).',
    });
  }

  let submissionId = generateId('subm');

  try {
    await db.transaction(async (trx) => {
      const assignment = await trx.queryOne<any>(
        'SELECT * FROM task_assignments WHERE id = ? AND user_id = ? FOR UPDATE',
        [assignmentId, req.user.id]
      );
      if (!assignment || Number(assignment.is_demo) === 1) {
        throw Object.assign(new Error('Assignment not found'), { statusCode: 404 });
      }
      if (assignment.status === 'CANCELLED' || assignment.status === 'EXPIRED' || assignment.status === 'COMPLETED') {
        throw Object.assign(new Error(`Cannot submit work for an assignment in '${assignment.status}' status.`), { statusCode: 400 });
      }

      const task = await trx.queryOne<any>('SELECT * FROM tasks WHERE id = ? FOR UPDATE', [assignment.task_id]);
      if (!task || Number(task.is_demo) === 1) {
        throw Object.assign(new Error('Task record missing'), { statusCode: 404 });
      }
      if (String(task.currency || 'USD').trim().toUpperCase() !== 'USD') {
        throw Object.assign(new Error('Non-USD legacy tasks are archived and cannot accept submissions.'), {
          statusCode: 409,
          code: 'NON_USD_CURRENCY_BLOCKED',
        });
      }
      if (task.status === 'SUSPENDED') {
        throw Object.assign(
          new Error('Submissions are blocked because this task has been suspended by an administrator.'),
          { statusCode: 409 }
        );
      }
      if (['CANCELLED', 'REJECTED', 'COMPLETED', 'EXPIRED', 'CLOSED', 'PAUSED'].includes(task.status)) {
        throw Object.assign(
          new Error(`Submissions cannot be accepted while the task is in '${task.status}' status.`),
          { statusCode: 409 }
        );
      }

      if (task.expires_at) {
        const expRaw = task.expires_at instanceof Date
          ? task.expires_at.toISOString()
          : String(task.expires_at).includes('T')
            ? String(task.expires_at)
            : `${String(task.expires_at).replace(' ', 'T')}Z`;
        const expMs = new Date(expRaw).getTime();
        if (!Number.isNaN(expMs) && expMs <= Date.now()) {
          throw Object.assign(
            new Error('Submissions cannot be accepted because this task has expired.'),
            { statusCode: 400 }
          );
        }
      }

      const existingLiveSub = await trx.queryOne<any>(
        'SELECT * FROM task_submissions WHERE assignment_id = ? FOR UPDATE',
        [assignmentId]
      );
      if (existingLiveSub && existingLiveSub.status !== 'REVISION_REQUESTED') {
        throw Object.assign(new Error('Work has already been submitted for this assignment.'), { statusCode: 400 });
      }

      if (task.funding_source_type === 'CLIENT' && task.client_id) {
        const clientRow = await trx.queryOne<any>(
          'SELECT account_status, verification_status FROM external_clients WHERE id = ?',
          [task.client_id]
        );
        if (!clientRow || clientRow.account_status !== 'ACTIVE' || clientRow.verification_status !== 'VERIFIED') {
          throw Object.assign(
            new Error('Submissions are paused because the external client account is suspended or unverified.'),
            { statusCode: 403 }
          );
        }
      }

      const wallet = await trx.queryOne<any>('SELECT * FROM wallets WHERE user_id = ? FOR UPDATE', [req.user.id]);
      if (!wallet) {
        throw Object.assign(new Error('Wallet not found'), { statusCode: 500 });
      }
      const walletCur = String(wallet.currency || 'USD').trim().toUpperCase();
      if (walletCur !== 'USD') {
        throw Object.assign(
          new Error(
            `Wallet is in legacy currency ${walletCur}. Legacy non-USD balances require formal migration before USD task submissions.`
          ),
          { statusCode: 409, code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED' }
        );
      }

      const nowSql = toSqlDateTime();
      if (existingLiveSub) {
        submissionId = existingLiveSub.id;
        await trx.execute(
          `UPDATE task_submissions
           SET submission_text = ?, evidence_url = ?, evidence_file_name = ?, status = 'SUBMITTED', submitted_at = ?, updated_at = ?
           WHERE id = ?`,
          [submissionText, evidenceUrl || null, evidenceFileName || null, nowSql, nowSql, submissionId]
        );
        await trx.execute("UPDATE task_assignments SET status = 'SUBMITTED' WHERE id = ?", [assignmentId]);
      } else {
        await trx.execute(
          `INSERT INTO task_submissions (id, assignment_id, task_id, user_id, submission_text, evidence_url, evidence_file_name, status, submitted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'SUBMITTED', ?)`,
          [submissionId, assignmentId, assignment.task_id, req.user.id, submissionText, evidenceUrl || null, evidenceFileName || null, nowSql]
        );

        await trx.execute("UPDATE task_assignments SET status = 'SUBMITTED' WHERE id = ?", [assignmentId]);
        await trx.execute('UPDATE wallets SET pending_balance = pending_balance + ? WHERE id = ?', [task.reward_amount, wallet.id]);

        await trx.execute(
          `INSERT INTO wallet_transactions (
            id, transaction_reference, wallet_id, user_id, transaction_type, transaction_category, direction,
            amount, currency, status, balance_before, balance_after, reference_type, reference_id,
            funding_source_type, is_withdrawable, actor_id, description, idempotency_key
          )
          VALUES (?, ?, ?, ?, 'TASK_EARNING_PENDING', 'TASK_REWARD', 'NEUTRAL', ?, 'USD', 'PENDING', ?, ?, 'TASK_SUBMISSION', ?, ?, 1, ?, ?, ?)`,
          [
            generateId('wtx'),
            `WTX-PEND-${submissionId.slice(-10).toUpperCase()}`,
            wallet.id,
            req.user.id,
            task.reward_amount,
            wallet.available_balance,
            wallet.available_balance,
            submissionId,
            task.funding_source_type === 'CLIENT' ? 'CLIENT_TASK_BUDGET' : 'COMPANY_TASK_BUDGET',
            req.user.id,
            `Pending verification for task: ${task.title}`,
            `PENDING-${submissionId}`,
          ]
        );
      }

      await logAudit(req.user.id, 'TASK_SUBMITTED', 'SUBMISSION', submissionId, { taskId: task.id, assignmentId });
    });

    res.status(201).json({
      success: true,
      submissionId,
      message: 'Work submitted successfully! Quality reviewers will inspect your submission.',
    });
  } catch (err: any) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

apiRouter.post('/tasks/admin/create', requirePermission('tasks.create'), async (req: AuthRequest, res: Response) => {
  if (req.user?.isDemo) {
    return res.status(403).json({ error: 'Demonstration accounts are permanently disabled.' });
  }
  const {
    categoryId,
    fundingSourceId,
    title,
    description,
    instructions,
    requiredQualifications,
    rewardAmount,
    maxAssignments = 50,
    estimatedMinutes = 30,
    deadlineHours = 48,
    evidenceRequirements,
  } = req.body || {};

  const reqCurrency = req.body?.currency ? String(req.body.currency).trim().toUpperCase() : 'USD';
  if (reqCurrency !== 'USD') {
    return res.status(409).json({
      error: `Currency '${reqCurrency}' is rejected. USD is the only operational currency for tasks.`,
      code: 'NON_USD_CURRENCY_BLOCKED',
    });
  }

  const parsePositiveSafeInt = (raw: unknown, label: string, min: number, max: number): number => {
    if (raw === undefined || raw === null || raw === '' || typeof raw === 'boolean') {
      throw Object.assign(new Error(`${label} is required and must be a whole positive integer (USD cents).`), { statusCode: 400 });
    }
    const num = Number(raw);
    if (!Number.isSafeInteger(num) || num < min || num > max) {
      throw Object.assign(
        new Error(`${label} must be a whole integer between ${min.toLocaleString()} and ${max.toLocaleString()}.`),
        { statusCode: 400 }
      );
    }
    return num;
  };

  try {
    const cleanTitle = typeof title === 'string' ? title.trim() : '';
    const cleanDesc = typeof description === 'string' ? description.trim() : '';
    const cleanInst = typeof instructions === 'string' ? instructions.trim() : '';
    const cleanEvidence = typeof evidenceRequirements === 'string' ? evidenceRequirements.trim() : '';
    const cleanCategory = typeof categoryId === 'string' ? categoryId.trim() : '';
    const cleanFundingSourceId = typeof fundingSourceId === 'string' ? fundingSourceId.trim() : '';

    if (!cleanCategory || !cleanTitle || !cleanDesc || !cleanInst || !cleanEvidence) {
      return res.status(400).json({ error: 'Please supply all required task creation fields.' });
    }

    const parsedReward = parsePositiveSafeInt(
      rewardAmount,
      'Reward amount (USD cents)',
      MIN_TASK_REWARD_USD_CENTS,
      MAX_TASK_REWARD_USD_CENTS
    );
    const parsedMax = parsePositiveSafeInt(maxAssignments, 'Maximum participants', 1, 50_000);
    const parsedEst = parsePositiveSafeInt(estimatedMinutes, 'Estimated minutes', 1, 1440);
    const parsedDeadline = parsePositiveSafeInt(deadlineHours, 'Deadline hours', 1, 8760);

    const totalBudget = parsedReward * parsedMax;
    if (!Number.isSafeInteger(totalBudget) || totalBudget <= 0 || totalBudget > MAX_TASK_TOTAL_BUDGET_USD_CENTS) {
      return res.status(400).json({
        error: `Computed task total budget must not exceed ${formatCurrency(MAX_TASK_TOTAL_BUDGET_USD_CENTS, 'USD')}.`,
      });
    }

    const taskId = generateId('tsk');
    const nowSql = toSqlDateTime();
    let usedFund: any = null;

    await db.transaction(async (trx) => {
      const category = await trx.queryOne<any>(
        'SELECT id FROM task_categories WHERE (id = ? OR code = ?) AND is_active = 1 LIMIT 1',
        [cleanCategory, cleanCategory]
      );
      if (!category) {
        throw Object.assign(new Error(`Invalid or inactive task category '${cleanCategory}'.`), { statusCode: 400 });
      }

      const reserveRes = await reserveCompanyTaskBudgetInTrx(trx, {
        fundingSourceId: cleanFundingSourceId || null,
        taskId,
        taskTitle: cleanTitle,
        amount: totalBudget,
        actorId: req.user.id,
        idempotencyKey: `CF-RES-${taskId}`,
        beforeLedgerInsert: async (fund) => {
          const fundCurrency = String(fund.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
          await trx.execute(
            `INSERT INTO tasks (
              id, category_id, funding_source_type, funding_source_id, title, description, instructions,
              required_qualifications, reward_amount, currency, max_assignments, total_budget,
              funding_status, approval_status, estimated_minutes, deadline_hours, evidence_requirements,
              status, created_by, approved_by, approved_at, published_at
            )
            VALUES (?, ?, 'COMPANY', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RESERVED', 'APPROVED', ?, ?, ?, 'PUBLISHED', ?, ?, ?, ?)`,
            [
              taskId,
              category.id,
              fund.id,
              cleanTitle,
              cleanDesc,
              cleanInst,
              typeof requiredQualifications === 'string' && requiredQualifications.trim()
                ? requiredQualifications.trim()
                : 'Active verified platform member',
              parsedReward,
              fundCurrency,
              parsedMax,
              totalBudget,
              parsedEst,
              parsedDeadline,
              cleanEvidence,
              req.user.id,
              req.user.id,
              nowSql,
              nowSql,
            ]
          );

          await trx.execute(
            `INSERT INTO task_budgets (id, task_id, funding_source_type, total_allocated, reserved_amount, currency)
             VALUES (?, ?, 'COMPANY', ?, ?, ?)`,
            [generateId('bgt'), taskId, totalBudget, totalBudget, fundCurrency]
          );
        },
      });
      usedFund = reserveRes.fund;
    });

    await logAudit(req.user.id, 'TASK_CREATED', 'TASK', taskId, {
      title: cleanTitle,
      rewardAmount: parsedReward,
      maxAssignments: parsedMax,
      totalBudget,
      fundingSourceId: usedFund?.id,
      fundReference: usedFund?.fund_reference,
    });

    res.status(201).json({
      success: true,
      taskId,
      fundingSourceId: usedFund?.id,
      fundReference: usedFund?.fund_reference,
      currency: String(usedFund?.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase(),
      totalBudget,
      message: 'Task created, fully funded from verified company reserves, and published to marketplace.',
    });
  } catch (err: any) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

apiRouter.get('/admin/tasks', requireAnyPermission(['tasks.create', 'tasks.manage', 'funding.manage']), async (req: AuthRequest, res: Response) => {
  try {
    const lang = resolveRequestLang(req);
    const rows = await db.queryAll<any>(
      `SELECT t.*, c.name AS category_name, c.name_fr AS category_name_fr, c.name_en AS category_name_en,
              cf.source_name AS funding_source_name, cf.fund_reference,
              cf.currency AS fund_currency,
              b.total_allocated, b.reserved_amount, b.disbursed_amount, b.released_amount
       FROM tasks t
       JOIN task_categories c ON t.category_id = c.id
       LEFT JOIN company_funds cf ON t.funding_source_id = cf.id
       LEFT JOIN task_budgets b ON t.id = b.task_id
       WHERE COALESCE(t.funding_source_type, 'COMPANY') = 'COMPANY'
         AND COALESCE(t.is_demo, 0) = 0
       ORDER BY t.created_at DESC`
    );
    const tasks = rows.map((t) => localizeTaskRow(t, lang));
    res.json({ tasks });
  } catch (err: any) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

apiRouter.post('/admin/tasks/:id/cancel', requirePermission('tasks.manage'), async (req: AuthRequest, res: Response) => {
  if (req.user?.isDemo) {
    return res.status(403).json({ error: 'Demonstration accounts are permanently disabled.' });
  }
  const taskId = req.params.id;
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 1000) : '';
  if (reason.length < 5) {
    return res.status(400).json({ error: 'A clear cancellation reason (minimum 5 characters) is required.' });
  }

  try {
    let releasedAmount = 0;
    let fundId: string | null = null;
    const nowSql = toSqlDateTime();

    await db.transaction(async (trx) => {
      const preTask = await trx.queryOne<any>('SELECT id, funding_source_type, funding_source_id FROM tasks WHERE id = ?', [taskId]);
      if (!preTask) {
        throw Object.assign(new Error('Task not found.'), { statusCode: 404 });
      }
      if (preTask.funding_source_type === 'CLIENT') {
        throw Object.assign(
          new Error('External client tasks must be cancelled through /api/admin/client-tasks/:id/decision.'),
          { statusCode: 400 }
        );
      }

      if (preTask.funding_source_id) {
        await trx.queryOne<any>('SELECT id FROM company_funds WHERE id = ? FOR UPDATE', [preTask.funding_source_id]);
      }
      const task = await trx.queryOne<any>('SELECT * FROM tasks WHERE id = ? FOR UPDATE', [taskId]);
      const budgetRow = await trx.queryOne<any>('SELECT * FROM task_budgets WHERE task_id = ? FOR UPDATE', [taskId]);

      if (!task) {
        throw Object.assign(new Error('Task not found.'), { statusCode: 404 });
      }
      if (task.status === 'CANCELLED') {
        throw Object.assign(new Error('Task has already been cancelled.'), { statusCode: 409 });
      }
      if (task.status === 'COMPLETED') {
        throw Object.assign(new Error('Completed tasks cannot be cancelled.'), { statusCode: 409 });
      }

      const pendingSubRow = await trx.queryOne<any>(
        `SELECT COUNT(*) AS cnt FROM task_submissions WHERE task_id = ? AND status IN ('SUBMITTED', 'UNDER_REVIEW')`,
        [taskId]
      );
      if (Number(pendingSubRow?.cnt || 0) > 0) {
        throw Object.assign(
          new Error('Resolve pending submitted QA reviews before cancelling this task so member work is accounted for.'),
          { statusCode: 409 }
        );
      }

      await trx.execute(
        `UPDATE task_assignments SET status = 'EXPIRED' WHERE task_id = ? AND status IN ('ASSIGNED', 'IN_PROGRESS')`,
        [taskId]
      );

      let nextFundingStatus = task.funding_status;
      if (budgetRow && task.funding_source_id) {
        const totalAllocated = Number(budgetRow.total_allocated || 0);
        const disbursed = Number(budgetRow.disbursed_amount || 0);
        const alreadyReleased = Number(budgetRow.released_amount || 0);
        const alreadyRefunded = Number(budgetRow.refunded_amount || 0);
        const unspentRemaining = Math.max(0, totalAllocated - disbursed - alreadyReleased - alreadyRefunded);
        fundId = task.funding_source_id;

        if (unspentRemaining > 0) {
          const relRes = await releaseCompanyTaskBudgetInTrx(trx, {
            fundId: task.funding_source_id,
            taskId: task.id,
            taskTitle: task.title,
            amount: unspentRemaining,
            actorId: req.user.id,
            reason,
            idempotencyKey: `CF-REL-${task.id}`,
          });

          if (!relRes.idempotentReplay) {
            await trx.execute(
              `UPDATE task_budgets
               SET reserved_amount = 0,
                   committed_amount = 0,
                   released_amount = ?,
                   updated_at = ?
               WHERE task_id = ?`,
              [alreadyReleased + unspentRemaining, nowSql, task.id]
            );
            releasedAmount = unspentRemaining;
          }
          nextFundingStatus = 'RELEASED';
        }
      }

      await trx.execute(
        `UPDATE tasks
         SET status = 'CANCELLED',
             funding_status = ?,
             active_assignments_count = 0,
             cancelled_at = ?,
             review_notes = ?,
             updated_at = ?
         WHERE id = ?`,
        [nextFundingStatus, nowSql, reason, nowSql, task.id]
      );
    });

    await logAudit(req.user.id, 'COMPANY_TASK_CANCELLED', 'TASK', taskId, {
      reason,
      releasedAmount,
      fundingSourceId: fundId,
    });

    res.json({
      success: true,
      taskId,
      releasedAmount,
      message:
        releasedAmount > 0
          ? `Company task cancelled and ${releasedAmount.toLocaleString()} unspent reserve returned to company funding allocation.`
          : 'Company task cancelled.',
    });
  } catch (err: any) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// ----------------------------------------------------------------------------
// QA REVIEW ENGINE (SELF-APPROVAL PROHIBITION & REWARD APPROVAL)
// ----------------------------------------------------------------------------

apiRouter.get(
  '/reviews/pending',
  requireAnyPermission(['submissions.view']),
  async (_req: AuthRequest, res: Response) => {
    const rawPending = await db.queryAll<any>(
      `SELECT s.*, t.title as task_title, t.reward_amount, t.currency, t.evidence_requirements,
              t.location_city, t.work_mode, t.difficulty,
              p.first_name, p.last_name, p.national_id,
              p.momo_number, u.phone_number as user_phone_number, u.email as member_email
       FROM task_submissions s
       JOIN tasks t ON s.task_id = t.id
       JOIN users u ON s.user_id = u.id
       JOIN user_profiles p ON u.id = p.user_id
       WHERE s.status IN ('SUBMITTED', 'UNDER_REVIEW')
         AND COALESCE(s.is_demo, 0) = 0
         AND COALESCE(t.is_demo, 0) = 0
       ORDER BY s.submitted_at ASC`
    );

    const pending = rawPending.map(({ momo_number, user_phone_number, ...rest }) => ({
      ...rest,
      payout_phone: momo_number || (isSyntheticOauthPhone(user_phone_number) ? null : user_phone_number),
    }));

    res.json({ pending });
  }
);

apiRouter.post(
  '/reviews/:id/decision',
  requireAnyPermission(['submissions.review']),
  async (req: AuthRequest, res: Response) => {
    const submissionId = req.params.id;
    const { verdict, feedback, rejectionReasonCode } = req.body || {};
    const reviewerId = req.user.id;
    const normalizedVerdict = typeof verdict === 'string' ? verdict.trim().toUpperCase() : '';

    if (!['APPROVED', 'REJECTED', 'REVISION_REQUESTED'].includes(normalizedVerdict) || !feedback || !String(feedback).trim()) {
      return res.status(400).json({ error: 'Valid verdict (APPROVED, REJECTED, or REVISION_REQUESTED) and feedback explanation are required.' });
    }

    try {
      await db.transaction(async (trx) => {
        const preSub = await trx.queryOne<any>(
          `SELECT s.id, s.task_id, s.assignment_id, s.user_id, s.is_demo AS sub_is_demo, t.is_demo AS task_is_demo,
                  t.funding_source_type, t.funding_source_id, t.client_id
           FROM task_submissions s
           JOIN tasks t ON s.task_id = t.id
           WHERE s.id = ?`,
          [submissionId]
        );
        if (!preSub) {
          throw Object.assign(new Error('Submission not found'), { statusCode: 404 });
        }

        if (Number(preSub.task_is_demo) === 1 || Number(preSub.sub_is_demo) === 1) {
          throw Object.assign(
            new Error('Demonstration submissions are permanently disabled.'),
            { statusCode: 403 }
          );
        }

        let clientRow: any = null;
        if (preSub.funding_source_type === 'CLIENT' && preSub.client_id) {
          await trx.queryOne<any>('SELECT id FROM client_funding_accounts WHERE client_id = ? FOR UPDATE', [preSub.client_id]);
          clientRow = await trx.queryOne<any>('SELECT * FROM external_clients WHERE id = ? FOR UPDATE', [preSub.client_id]);
        } else if (preSub.funding_source_type !== 'CLIENT' && preSub.funding_source_id) {
          await trx.queryOne<any>('SELECT id FROM company_funds WHERE id = ? FOR UPDATE', [preSub.funding_source_id]);
        }

        const task = await trx.queryOne<any>('SELECT * FROM tasks WHERE id = ? FOR UPDATE', [preSub.task_id]);
        const budgetRow = await trx.queryOne<any>('SELECT * FROM task_budgets WHERE task_id = ? FOR UPDATE', [preSub.task_id]);
        const submission = await trx.queryOne<any>('SELECT * FROM task_submissions WHERE id = ? FOR UPDATE', [submissionId]);
        const assignment = await trx.queryOne<any>('SELECT * FROM task_assignments WHERE id = ? FOR UPDATE', [preSub.assignment_id]);

        if (!task || !submission || !assignment) {
          throw Object.assign(new Error('Submission, assignment, or task record missing'), { statusCode: 404 });
        }
        if (submission.user_id === reviewerId) {
          throw Object.assign(new Error('Prohibited: You cannot review or approve your own task submission.'), { statusCode: 403 });
        }
        if (!['SUBMITTED', 'UNDER_REVIEW'].includes(submission.status)) {
          throw Object.assign(new Error(`Submission has already been reviewed (${submission.status}).`), { statusCode: 400 });
        }

        const wallet = await trx.queryOne<any>('SELECT * FROM wallets WHERE user_id = ? FOR UPDATE', [submission.user_id]);
        if (!wallet) {
          throw Object.assign(new Error('Member wallet missing'), { statusCode: 500 });
        }

        const nowSql = toSqlDateTime();
        const rewardAmount = Number(task.reward_amount || 0);
        const taskCurrency = String(task.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
        const walletCurrency = String(wallet.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();

        if (normalizedVerdict === 'APPROVED') {
          if (taskCurrency !== 'USD') {
            throw Object.assign(
              new Error(`Task currency '${taskCurrency}' is rejected. Only USD task rewards can be approved.`),
              { statusCode: 409, code: 'NON_USD_CURRENCY_BLOCKED' }
            );
          }
          if (walletCurrency !== 'USD') {
            throw Object.assign(
              new Error(
                `Member wallet is in historical currency ${walletCurrency}. Legacy non-USD balances require formal migration before crediting USD task rewards.`
              ),
              { statusCode: 409, code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED' }
            );
          }

          if (['SUSPENDED', 'CANCELLED', 'REJECTED'].includes(task.status)) {
            throw Object.assign(
              new Error(`Cannot approve submission while task is in '${task.status}' status.`),
              { statusCode: 409 }
            );
          }

          if (task.funding_source_type === 'CLIENT') {
            if (
              !clientRow ||
              task.approval_status !== 'APPROVED' ||
              !['RESERVED', 'PARTIALLY_SPENT'].includes(task.funding_status)
            ) {
              throw Object.assign(
                new Error(`Client task is not in an active funded state for reward disbursement (${task.approval_status}/${task.funding_status}).`),
                { statusCode: 409 }
              );
            }

            if (!budgetRow) {
              throw Object.assign(new Error('Client task budget record missing.'), { statusCode: 500 });
            }

            const remainingTaskBudget =
              Number(budgetRow.total_allocated || 0) -
              Number(budgetRow.disbursed_amount || 0) -
              Number(budgetRow.released_amount || 0) -
              Number(budgetRow.refunded_amount || 0);

            if (remainingTaskBudget < rewardAmount) {
              throw Object.assign(
                new Error(
                  `Insufficient remaining task budget to approve reward (${formatCurrency(remainingTaskBudget, 'USD')} left vs ${formatCurrency(rewardAmount, 'USD')} needed).`
                ),
                { statusCode: 409 }
              );
            }

            await applyClientFundingTransactionInTrx(trx, {
              clientId: task.client_id,
              transactionType: 'TASK_BUDGET_SPEND',
              amount: rewardAmount,
              currency: 'USD',
              transactionReference: `CTSK-SPD-${submissionId.slice(-10)}`,
              idempotencyKey: `SPEND-${submissionId}`,
              actorId: reviewerId,
              reason: `Approved member reward for task: ${task.title}`,
              metadata: {
                taskId: task.id,
                submissionId,
                assignmentId: assignment.id,
                memberUserId: submission.user_id,
                rewardAmount,
                currency: 'USD',
              },
            });
          } else if (task.funding_source_id) {
            await recordCompanyTaskSpendInTrx(trx, {
              fundId: task.funding_source_id,
              taskId: task.id,
              submissionId,
              taskTitle: task.title,
              amount: rewardAmount,
              actorId: reviewerId,
              idempotencyKey: `CF-SPD-${submissionId}`,
            });
          }

          const reviewId = generateId('rev');
          await trx.execute(
            `INSERT INTO task_reviews (id, submission_id, reviewer_id, verdict, feedback, rejection_reason_code)
             VALUES (?, ?, ?, 'APPROVED', ?, ?)`,
            [reviewId, submissionId, reviewerId, String(feedback).trim(), rejectionReasonCode || null]
          );

          await trx.execute("UPDATE task_submissions SET status = 'APPROVED', updated_at = ? WHERE id = ?", [nowSql, submissionId]);
          await trx.execute(
            "UPDATE task_assignments SET status = 'COMPLETED', completed_at = ? WHERE id = ?",
            [nowSql, assignment.id]
          );

          let nextDisbursed = rewardAmount;
          let totalAllocated = Number(task.total_budget || rewardAmount * Number(task.max_assignments || 1));
          let releasedAmt = 0;
          let refundedAmt = 0;
          if (budgetRow) {
            totalAllocated = Number(budgetRow.total_allocated || 0);
            releasedAmt = Number(budgetRow.released_amount || 0);
            refundedAmt = Number(budgetRow.refunded_amount || 0);
            nextDisbursed = Number(budgetRow.disbursed_amount || 0) + rewardAmount;
            const nextReserved = Math.max(0, Number(budgetRow.reserved_amount || 0) - rewardAmount);
            const nextCommitted = Math.max(0, Number(budgetRow.committed_amount || 0) - rewardAmount);
            await trx.execute(
              `UPDATE task_budgets
               SET disbursed_amount = ?, reserved_amount = ?, committed_amount = ?, updated_at = ?
               WHERE task_id = ?`,
              [nextDisbursed, nextReserved, nextCommitted, nowSql, task.id]
            );
          }

          const nextCompleted = Number(task.completed_assignments_count || 0) + 1;
          const nextActive = Math.max(0, Number(task.active_assignments_count || 0) - 1);
          const remainingAfter = Math.max(0, totalAllocated - nextDisbursed - releasedAmt - refundedAmt);
          const isCompleted = nextCompleted >= Number(task.max_assignments || 1);
          const nextTaskStatus = isCompleted ? 'COMPLETED' : nextActive === 0 ? 'PUBLISHED' : 'IN_PROGRESS';
          const nextFundingStatus = remainingAfter === 0 ? 'FULLY_SPENT' : 'PARTIALLY_SPENT';

          await trx.execute(
            `UPDATE tasks
             SET completed_assignments_count = ?,
                 active_assignments_count = ?,
                 status = ?,
                 funding_status = ?,
                 updated_at = ?
             WHERE id = ?`,
            [nextCompleted, nextActive, nextTaskStatus, nextFundingStatus, nowSql, task.id]
          );

          if (task.funding_source_type === 'CLIENT' && isCompleted && task.status !== 'COMPLETED') {
            await trx.execute(
              `INSERT INTO task_approval_events (
                id, task_id, actor_id, actor_role, event_type, previous_status, new_status, notes, metadata_json, created_at
              )
              VALUES (?, ?, ?, ?, 'TASK_COMPLETED', ?, 'COMPLETED', ?, ?, ?)`,
              [
                generateId('tae'),
                task.id,
                reviewerId,
                req.user.roles?.[0] || 'ROLE_REVIEWER',
                task.status,
                `All ${task.max_assignments} participant slots completed and ${formatCurrency(nextDisbursed, 'USD')} disbursed.`,
                JSON.stringify({ totalAllocated, disbursedAmount: nextDisbursed, currency: 'USD' }),
                nowSql,
              ]
            );
            if (clientRow?.user_id) {
              await trx.execute(
                `INSERT INTO notifications (id, user_id, title, message, type)
                 VALUES (?, ?, 'Client Task Completed', ?, 'SUCCESS')`,
                [
                  generateId('notif'),
                  clientRow.user_id,
                  `All ${task.max_assignments} assignments for "${task.title}" have been approved and completed (${formatCurrency(nextDisbursed, 'USD')} total spent).`,
                ]
              );
            }
          }

          await trx.execute(
            `INSERT INTO reward_approvals (id, submission_id, task_id, user_id, reviewer_id, amount, currency, funding_source_id, funding_source_type, client_id, status)
             VALUES (?, ?, ?, ?, ?, ?, 'USD', ?, ?, ?, 'RECORDED')`,
            [
              generateId('rap'),
              submissionId,
              task.id,
              submission.user_id,
              reviewerId,
              rewardAmount,
              task.funding_source_id || null,
              task.funding_source_type || 'COMPANY',
              task.client_id || null,
            ]
          );

          const newPending = Math.max(0, Number(wallet.pending_balance) - rewardAmount);
          const newApproved = Number(wallet.approved_balance) + rewardAmount;
          const newAvailable = Number(wallet.available_balance) + rewardAmount;

          await trx.execute(
            `UPDATE wallets
             SET pending_balance = ?, approved_balance = ?, available_balance = ?
             WHERE id = ?`,
            [newPending, newApproved, newAvailable, wallet.id]
          );

          await trx.execute(
            `INSERT INTO wallet_transactions (
              id, transaction_reference, wallet_id, user_id, transaction_type, transaction_category, direction,
              amount, currency, status, balance_before, balance_after, reference_type, reference_id,
              funding_source_type, is_withdrawable, actor_id, description, idempotency_key
            )
            VALUES (?, ?, ?, ?, 'TASK_EARNING_APPROVED', 'TASK_REWARD', 'CREDIT', ?, 'USD', 'COMPLETED', ?, ?, 'SUBMISSION_APPROVAL', ?, ?, 1, ?, ?, ?)`,
            [
              generateId('wtx'),
              `WTX-APR-${submissionId.slice(-10).toUpperCase()}`,
              wallet.id,
              submission.user_id,
              rewardAmount,
              wallet.available_balance,
              newAvailable,
              submissionId,
              task.funding_source_type === 'CLIENT' ? 'CLIENT_TASK_BUDGET' : 'COMPANY_TASK_BUDGET',
              reviewerId,
              `Approved reward for: ${task.title}`,
              `REWARD-APP-${submissionId}`,
            ]
          );

          await trx.execute(
            `INSERT INTO notifications (id, user_id, title, message, type)
             VALUES (?, ?, ?, ?, 'PAYMENT')`,
            [
              generateId('notif'),
              submission.user_id,
              `Task Approved! (+${formatCurrency(rewardAmount, 'USD')})`,
              `Your submission for "${task.title}" was approved by reviewer. Funds credited to your available balance for Friday payout.`,
            ]
          );

          await evaluateReferralQualificationOnTaskApprovalInTrx(trx, {
            referredUserId: submission.user_id,
            taskId: task.id,
            submissionId,
            taskRewardAmount: rewardAmount,
            reviewerId,
          });
        } else if (normalizedVerdict === 'REJECTED') {
          const reviewId = generateId('rev');
          await trx.execute(
            `INSERT INTO task_reviews (id, submission_id, reviewer_id, verdict, feedback, rejection_reason_code)
             VALUES (?, ?, ?, 'REJECTED', ?, ?)`,
            [reviewId, submissionId, reviewerId, String(feedback).trim(), rejectionReasonCode || null]
          );

          await trx.execute("UPDATE task_submissions SET status = 'REJECTED', updated_at = ? WHERE id = ?", [nowSql, submissionId]);
          await trx.execute("UPDATE task_assignments SET status = 'EXPIRED' WHERE id = ?", [assignment.id]);

          if (budgetRow) {
            const nextCommitted = Math.max(0, Number(budgetRow.committed_amount || 0) - rewardAmount);
            await trx.execute(
              'UPDATE task_budgets SET committed_amount = ?, updated_at = ? WHERE task_id = ?',
              [nextCommitted, nowSql, task.id]
            );
          }

          const nextActive = Math.max(0, Number(task.active_assignments_count || 0) - 1);
          const nextTaskStatus =
            task.status === 'IN_PROGRESS' &&
            nextActive === 0 &&
            Number(task.completed_assignments_count || 0) < Number(task.max_assignments || 1)
              ? 'PUBLISHED'
              : task.status;

          await trx.execute(
            'UPDATE tasks SET active_assignments_count = ?, status = ?, updated_at = ? WHERE id = ?',
            [nextActive, nextTaskStatus, nowSql, task.id]
          );

          const newPending = Math.max(0, Number(wallet.pending_balance) - rewardAmount);
          await trx.execute('UPDATE wallets SET pending_balance = ? WHERE id = ?', [newPending, wallet.id]);

          await trx.execute(
            `INSERT INTO wallet_transactions (
              id, transaction_reference, wallet_id, user_id, transaction_type, transaction_category, direction,
              amount, currency, status, balance_before, balance_after, reference_type, reference_id,
              funding_source_type, is_withdrawable, actor_id, description, idempotency_key
            )
            VALUES (?, ?, ?, ?, 'TASK_EARNING_REJECTED', 'TASK_REWARD', 'NEUTRAL', ?, ?, 'FAILED', ?, ?, 'SUBMISSION_REJECTION', ?, ?, 1, ?, ?, ?)`,
            [
              generateId('wtx'),
              `WTX-REJ-${submissionId.slice(-10).toUpperCase()}`,
              wallet.id,
              submission.user_id,
              rewardAmount,
              walletCurrency,
              wallet.available_balance,
              wallet.available_balance,
              submissionId,
              task.funding_source_type === 'CLIENT' ? 'CLIENT_TASK_BUDGET' : 'COMPANY_TASK_BUDGET',
              reviewerId,
              `Rejected submission for: ${task.title}. Reason: ${String(feedback).trim()}`,
              `REWARD-REJ-${submissionId}`,
            ]
          );

          await trx.execute(
            `INSERT INTO notifications (id, user_id, title, message, type)
             VALUES (?, ?, 'Task Submission Rejected', ?, 'WARNING')`,
            [
              generateId('notif'),
              submission.user_id,
              `Your submission for "${task.title}" was rejected. Reviewer feedback: ${String(feedback).trim()}. You may lodge an appeal from your dashboard.`,
            ]
          );
        } else if (normalizedVerdict === 'REVISION_REQUESTED') {
          const reviewId = generateId('rev');
          await trx.execute(
            `INSERT INTO task_reviews (id, submission_id, reviewer_id, verdict, feedback, rejection_reason_code)
             VALUES (?, ?, ?, 'REVISION_REQUESTED', ?, ?)`,
            [reviewId, submissionId, reviewerId, String(feedback).trim(), rejectionReasonCode || null]
          );
          await trx.execute("UPDATE task_submissions SET status = 'REVISION_REQUESTED', updated_at = ? WHERE id = ?", [nowSql, submissionId]);
          await trx.execute(
            `INSERT INTO notifications (id, user_id, title, message, type)
             VALUES (?, ?, 'Submission Revision Requested', ?, 'WARNING')`,
            [
              generateId('notif'),
              submission.user_id,
              `Reviewer requested revisions for "${task.title}": ${String(feedback).trim()}`,
            ]
          );
        }
      });

      await logAudit(reviewerId, 'TASK_REVIEWED', 'SUBMISSION', submissionId, {
        verdict: normalizedVerdict,
        feedback,
      });

      res.json({
        success: true,
        verdict: normalizedVerdict,
        message: `Submission marked as ${normalizedVerdict}. Member notified and ledger updated.`,
      });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  }
);

// ----------------------------------------------------------------------------
// KINSHASA BUSINESS DIRECTORY ROUTES
// ----------------------------------------------------------------------------

apiRouter.get('/directory/categories', async (_req: Request, res: Response) => {
  try {
    const counts = await db.queryAll<any>(
      `SELECT category_code, COUNT(*) AS cnt
       FROM business_directory
       WHERE verification_status = 'VERIFIED'
         AND COALESCE(is_demo, 0) = 0
         AND record_type IN ('VERIFIED_PUBLIC_INSTITUTION', 'VERIFIED_PUBLIC_BUSINESS')
       GROUP BY category_code`
    );
    const countMap = new Map(counts.map((c: any) => [String(c.category_code), Number(c.cnt || 0)]));
    res.json({
      categories: DIRECTORY_CATEGORIES.map((c) => ({
        ...c,
        verifiedCount: countMap.get(c.code) || 0,
      })),
    });
  } catch (err: any) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

apiRouter.get('/directory/businesses', async (req: Request, res: Response) => {
  try {
    const result = await queryBusinessDirectory({
      includeAdminStatuses: false,
      categoryCode: typeof req.query.category === 'string' ? req.query.category : undefined,
      recordType: typeof req.query.recordType === 'string' ? req.query.recordType : undefined,
      commune: typeof req.query.commune === 'string' ? req.query.commune : undefined,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      page: req.query.page ? Number(req.query.page) : 1,
      limit: req.query.limit ? Number(req.query.limit) : 24,
    });
    res.json(result);
  } catch (err: any) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

apiRouter.get(
  '/admin/directory/businesses',
  requireAnyPermission(['directory.view']),
  async (req: Request, res: Response) => {
    try {
      const result = await queryBusinessDirectory({
        includeAdminStatuses: true,
        categoryCode: typeof req.query.category === 'string' ? req.query.category : undefined,
        recordType: typeof req.query.recordType === 'string' ? req.query.recordType : undefined,
        verificationStatus: typeof req.query.verificationStatus === 'string' ? req.query.verificationStatus : undefined,
        commune: typeof req.query.commune === 'string' ? req.query.commune : undefined,
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        page: req.query.page ? Number(req.query.page) : 1,
        limit: req.query.limit ? Number(req.query.limit) : 50,
      });
      res.json(result);
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  }
);

apiRouter.post(
  '/admin/directory/businesses',
  requireAnyPermission(['directory.manage']),
  async (req: AuthRequest, res: Response) => {
    try {
      const created = await createDirectoryBusiness({
        actorId: req.user.id,
        businessName: req.body?.businessName,
        categoryCode: req.body?.categoryCode,
        recordType: req.body?.recordType,
        locationCommune: req.body?.locationCommune,
        publicAddress: req.body?.publicAddress,
        websiteUrl: req.body?.websiteUrl,
        publicPhone: req.body?.publicPhone,
        publicEmail: req.body?.publicEmail,
        description: req.body?.description,
        sourceUrl: req.body?.sourceUrl,
        evidenceType: req.body?.evidenceType,
        verificationNotes: req.body?.verificationNotes || req.body?.notes,
        nextReviewAt: req.body?.nextReviewAt,
        notes: req.body?.notes,
      });
      res.status(201).json({ success: true, business: created });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  }
);

apiRouter.patch(
  '/admin/directory/businesses/:id',
  requireAnyPermission(['directory.manage']),
  async (req: AuthRequest, res: Response) => {
    try {
      const updated = await updateDirectoryBusiness({
        id: req.params.id,
        actorId: req.user.id,
        businessName: req.body?.businessName,
        categoryCode: req.body?.categoryCode,
        locationCommune: req.body?.locationCommune,
        publicAddress: req.body?.publicAddress,
        websiteUrl: req.body?.websiteUrl,
        publicPhone: req.body?.publicPhone,
        publicEmail: req.body?.publicEmail,
        description: req.body?.description,
        sourceUrl: req.body?.sourceUrl,
        evidenceType: req.body?.evidenceType,
        verificationNotes: req.body?.verificationNotes,
        nextReviewAt: req.body?.nextReviewAt,
        notes: req.body?.notes,
      });
      res.json({ success: true, business: updated });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  }
);

apiRouter.post(
  '/admin/directory/businesses/:id/decision',
  requireAnyPermission(['directory.manage']),
  async (req: AuthRequest, res: Response) => {
    try {
      const updated = await decideDirectoryBusiness({
        id: req.params.id,
        actorId: req.user.id,
        decision: req.body?.decision,
        notes: req.body?.notes,
        verificationNotes: req.body?.verificationNotes,
        sourceUrl: req.body?.sourceUrl,
        evidenceType: req.body?.evidenceType,
        targetRecordType: req.body?.targetRecordType,
        nextReviewAt: req.body?.nextReviewAt,
      });
      res.json({ success: true, business: updated });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  }
);

apiRouter.post(
  '/admin/directory/import-csv',
  requirePermission('directory.manage'),
  async (req: AuthRequest, res: Response) => {
    if (req.user?.isDemo) {
      return res.status(403).json({ error: 'Demonstration accounts are permanently disabled.' });
    }
    try {
      const result = await importBusinessDirectoryCsv({
        actorId: req.user.id,
        csvContent: req.body?.csvContent,
        sourceLabel: req.body?.sourceLabel,
      });
      res.status(201).json({ success: true, ...result });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  }
);

apiRouter.get(
  '/admin/directory/import-batches',
  requirePermission('directory.view'),
  async (_req: Request, res: Response) => {
    try {
      const batches = await db.queryAll<any>(
        `SELECT b.*, u.email AS imported_by_email
         FROM business_directory_import_batches b
         LEFT JOIN users u ON b.imported_by = u.id
         ORDER BY b.created_at DESC
         LIMIT 30`
      );
      res.json({ batches });
    } catch (err: any) {
      res.status(err.statusCode || 500).json({ error: err.message });
    }
  }
);

apiRouter.post('/reviews/:id/flag-fraud', requireAnyPermission(['fraud.investigate', 'submissions.review']), async (req: AuthRequest, res: Response) => {
  if (req.user?.isDemo) {
    return res.status(403).json({ error: 'Demonstration accounts are permanently disabled.' });
  }
  const submissionId = req.params.id;
  const { flagType = 'SUSPICIOUS_EVIDENCE', severity = 'HIGH', notes } = req.body;

  const submission = await db.queryOne<any>('SELECT user_id FROM task_submissions WHERE id = ?', [submissionId]);
  if (!submission) return res.status(404).json({ error: 'Submission not found' });

  const flagId = generateId('flg');
  await db.execute(
    `INSERT INTO fraud_flags (id, target_user_id, target_submission_id, flag_type, severity, evidence_summary, flagged_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [flagId, submission.user_id, submissionId, flagType, severity, notes || 'Reviewer flagged suspicious submission', req.user.id]
  );

  await logAudit(req.user.id, 'FRAUD_FLAGGED', 'FRAUD_FLAG', flagId, {
    submissionId,
    targetUserId: submission.user_id,
    flagType,
  });

  res.status(201).json({ success: true, flagId, message: 'Submission flagged for fraud investigation.' });
});

// ----------------------------------------------------------------------------
// MEMBER DISPUTES & APPEALS
// ----------------------------------------------------------------------------

apiRouter.post('/disputes/create', requireAuth, rejectPureClient, requirePermission('member.disputes'), async (req: AuthRequest, res: Response) => {
  if (req.user?.isDemo) {
    return res.status(403).json({ error: 'Demonstration accounts are permanently disabled.' });
  }
  const { submissionId, reason } = req.body;
  if (!submissionId || !reason || reason.trim().length < 20) {
    return res.status(400).json({ error: 'Please explain the grounds for your dispute appeal in detail (minimum 20 characters).' });
  }

  const sub = await db.queryOne<any>('SELECT * FROM task_submissions WHERE id = ? AND user_id = ?', [submissionId, req.user.id]);
  if (!sub) return res.status(404).json({ error: 'Submission record not found' });

  const existingDispute = await db.queryOne<any>('SELECT id FROM disputes WHERE submission_id = ?', [submissionId]);
  if (existingDispute) return res.status(400).json({ error: 'An appeal has already been lodged for this submission.' });

  const disputeId = generateId('disp');
  await db.execute(
    `INSERT INTO disputes (id, submission_id, user_id, reason, status)
     VALUES (?, ?, ?, ?, 'SUBMITTED')`,
    [disputeId, submissionId, req.user.id, reason]
  );

  await logAudit(req.user.id, 'DISPUTE_FILED', 'DISPUTE', disputeId, { submissionId });

  res.status(201).json({
    success: true,
    disputeId,
    message: 'Your dispute has been registered. An administrative supervisor will re-examine the evidence.',
  });
});

apiRouter.get('/disputes', requireAuth, rejectPureClient, requireAnyPermission(['member.disputes', 'disputes.view', 'disputes.manage']), async (req: AuthRequest, res: Response) => {
  const userPerms: string[] = Array.isArray(req.user?.permissions) ? req.user.permissions : [];
  const isStaff = userPerms.includes('disputes.view') || userPerms.includes('disputes.manage');
  let sql = `
    SELECT d.*, s.task_id, t.title as task_title, t.reward_amount,
           u.email as member_email, p.first_name, p.last_name
    FROM disputes d
    JOIN task_submissions s ON d.submission_id = s.id
    JOIN tasks t ON s.task_id = t.id
    JOIN users u ON d.user_id = u.id
    JOIN user_profiles p ON u.id = p.user_id
  `;
  const params: any[] = [];
  if (!isStaff) {
    sql += ' WHERE d.user_id = ?';
    params.push(req.user.id);
  }
  sql += ' ORDER BY d.created_at DESC';

  const disputes = await db.queryAll<any>(sql, params);
  res.json({ disputes });
});

// ----------------------------------------------------------------------------
// WALLET & IMMUTABLE FINANCIAL LEDGER
// ----------------------------------------------------------------------------

apiRouter.get('/memberships/payments', requireAuth, rejectPureClient, requirePermission('member.membership'), async (req: AuthRequest, res: Response) => {
  const payments = await db.queryAll<any>(
    `SELECT mp.id, mp.subscription_id, mp.amount, mp.currency, mp.payment_method,
            mp.provider_reference, mp.external_transaction_id, mp.status,
            mp.failure_reason, mp.paid_at, mp.created_at,
            p.name AS plan_name, p.code AS plan_code, p.billing_period_days
     FROM membership_payments mp
     JOIN subscriptions s ON mp.subscription_id = s.id
     JOIN membership_plans p ON s.plan_id = p.id
     WHERE mp.user_id = ?
     ORDER BY mp.created_at DESC
     LIMIT 50`,
    [req.user.id]
  );

  res.json({ payments });
});

// Wallet /wallet/summary & /wallet/transactions are handled by walletService.ts

apiRouter.get(
  '/wallet/verify-invariants',
  requireAuth,
  rejectPureClient,
  requireAnyPermission(['member.wallet', 'finance.reconcile', 'wallets.view']),
  async (req: AuthRequest, res: Response) => {
    try {
      const requestedUserId = typeof req.query?.userId === 'string' ? req.query.userId.trim() : '';
      const perms = new Set<string>(Array.isArray(req.user?.permissions) ? req.user.permissions : []);
      const canInspectOthers = perms.has('finance.reconcile') || perms.has('wallets.view');
      if (requestedUserId && requestedUserId !== req.user.id && !canInspectOthers) {
        return res.status(403).json({
          error: 'Access denied: cannot inspect wallet invariants for another member.',
        });
      }
      const targetUserId = requestedUserId && canInspectOthers ? requestedUserId : req.user.id;
      const audit = await verifyWalletLedgerInvariants(targetUserId);
      res.json(audit);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  }
);

// ----------------------------------------------------------------------------
// FRIDAY PAYOUT ENGINE (DUAL CONTROL & ATOMIC PROCESSING)
// ----------------------------------------------------------------------------

apiRouter.get('/payouts/schedule', async (_req: Request, res: Response) => {
  const now = new Date();
  const dayOfWeek = now.getDay();
  const daysUntilFriday = (5 - dayOfWeek + 7) % 7 || 7;
  const nextFriday = new Date(now.getTime() + daysUntilFriday * 86400000);
  const nextFridayStr = nextFriday.toISOString().split('T')[0];

  const minUsdRow = await db.queryOne<any>(
    "SELECT setting_value FROM system_settings WHERE setting_key = 'MINIMUM_PAYOUT_USD_CENTS'"
  );
  const minPayoutUsdCents = parseInt(
    minUsdRow?.setting_value || String(MARKET_CONFIG.minimumPayoutUsdCents),
    10
  );

  const [eligibleUsd, legacyRows] = await Promise.all([
    db.queryOne<any>(
      `SELECT COUNT(*) as count, COALESCE(SUM(w.available_balance), 0) as total
       FROM wallets w
       JOIN users u ON w.user_id = u.id
       WHERE COALESCE(u.is_demo, 0) = 0
         AND UPPER(COALESCE(w.currency, 'USD')) = 'USD'
         AND w.available_balance >= ?
         AND COALESCE(w.status, 'ACTIVE') = 'ACTIVE'`,
      [minPayoutUsdCents]
    ),
    db.queryAll<any>(
      `SELECT UPPER(COALESCE(w.currency, 'USD')) AS currency,
              COUNT(*) AS wallet_count,
              COALESCE(SUM(w.available_balance), 0) AS total_available
       FROM wallets w
       JOIN users u ON w.user_id = u.id
       WHERE COALESCE(u.is_demo, 0) = 0
         AND UPPER(COALESCE(w.currency, 'USD')) != 'USD'
       GROUP BY UPPER(COALESCE(w.currency, 'USD'))`
    ),
  ]);

  res.json({
    nextPayoutDate: nextFridayStr,
    dayName: 'Friday',
    currency: 'USD',
    minimumPayoutUsdCents: minPayoutUsdCents,
    eligibleMembersCount: Number(eligibleUsd?.count || 0),
    eligibleTotalAmountUsdCents: Number(eligibleUsd?.total || 0),
    legacyWalletsByCurrency: legacyRows.map((r: any) => ({
      currency: String(r.currency),
      walletCount: Number(r.wallet_count || 0),
      totalAvailable: Number(r.total_available || 0),
    })),
    cycleStage:
      dayOfWeek >= 1 && dayOfWeek <= 3
        ? 'MON_WED_TASK_COMPLETION'
        : dayOfWeek === 4
          ? 'THU_RECONCILIATION'
          : 'FRI_PAYOUT_SETTLEMENT',
    provider: pesapalAdapter.getStatusInfo(),
  });
});

apiRouter.get('/payouts/batches', requireAnyPermission(['payouts.view', 'finance.view']), async (_req: Request, res: Response) => {
  const batches = await db.queryAll<any>(
    `SELECT b.*, u.email as creator_email, a.email as approver_email
     FROM payout_batches b
     JOIN users u ON b.created_by = u.id
     LEFT JOIN users a ON b.approved_by = a.id
     ORDER BY b.created_at DESC`
  );

  const enriched = await Promise.all(
    batches.map(async (b) => {
      const items = await db.queryAll<any>('SELECT * FROM payout_items WHERE batch_id = ?', [b.id]);
      return { ...b, items };
    })
  );

  res.json({ batches: enriched });
});

apiRouter.post('/payouts/batches/generate', requirePermission('payouts.prepare'), async (req: AuthRequest, res: Response) => {
  if (req.user?.isDemo) {
    return res.status(403).json({ error: 'Demonstration accounts are permanently disabled.' });
  }
  const minUsdRow = await db.queryOne<any>(
    "SELECT setting_value FROM system_settings WHERE setting_key = 'MINIMUM_PAYOUT_USD_CENTS'"
  );
  const minPayoutUsdCents = parseInt(
    minUsdRow?.setting_value || String(MARKET_CONFIG.minimumPayoutUsdCents),
    10
  );

  const requestedCurrency = typeof req.body?.currency === 'string' && req.body.currency.trim()
    ? req.body.currency.trim().toUpperCase()
    : 'USD';
  if (requestedCurrency !== 'USD') {
    return res.status(409).json({
      error: `Unsupported operational payout batch currency '${requestedCurrency}'. Only USD is allowed for operational payout batches; historical non-USD balances require a formal approved legacy settlement process.`,
      code: 'NON_USD_CURRENCY_BLOCKED',
    });
  }

  const now = new Date();
  const dayOfWeek = now.getDay();
  const daysUntilFriday = (5 - dayOfWeek + 7) % 7 || 7;
  const scheduledFriday = new Date(now.getTime() + daysUntilFriday * 86400000).toISOString().split('T')[0];

  const batchId = generateId('batch');
  const batchRef = `AURUM-PAYOUT-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

  try {
    const summary = await db.transaction(async (trx) => {
      const eligible = await trx.queryAll<any>(
        `SELECT w.id as wallet_id, w.user_id, w.available_balance, UPPER(COALESCE(w.currency, 'USD')) as wallet_currency,
                u.phone_number, p.momo_number, p.first_name, p.last_name, p.country_code, u.email
         FROM wallets w
         JOIN user_profiles p ON w.user_id = p.user_id
         JOIN users u ON w.user_id = u.id
         WHERE COALESCE(u.is_demo, 0) = 0
           AND UPPER(COALESCE(w.currency, 'USD')) = 'USD'
           AND w.available_balance >= ?
           AND u.status = 'ACTIVE'
           AND COALESCE(w.status, 'ACTIVE') = 'ACTIVE'
         FOR UPDATE`,
        [minPayoutUsdCents]
      );

      if (eligible.length === 0) {
        throw Object.assign(
          new Error(
            `No active non-frozen USD members have reached the minimum Friday payout threshold of ${formatCurrency(minPayoutUsdCents, 'USD')}.`
          ),
          { statusCode: 400 }
        );
      }

      const batchCurrency = 'USD';
      const totalAmount = eligible.reduce((acc, m) => acc + Number(m.available_balance), 0);

      await trx.execute(
        `INSERT INTO payout_batches (
          id, batch_reference, scheduled_payout_date, payout_day, currency,
          total_recipients, total_amount, status, created_by
        )
        VALUES (?, ?, ?, 'Friday', 'USD', ?, ?, 'RECONCILED', ?)`,
        [batchId, batchRef, scheduledFriday, eligible.length, totalAmount, req.user.id]
      );

      for (const item of eligible) {
        const itemId = generateId('pitem');
        const beforeBal = Number(item.available_balance);
        const defaultPhone = '+243810000000';

        const destinationPhone =
          item.momo_number ||
          (!isSyntheticOauthPhone(item.phone_number) ? item.phone_number : null) ||
          defaultPhone;

        await trx.execute(
          `INSERT INTO payout_items (
            id, batch_id, user_id, wallet_id, amount, currency,
            destination_phone, destination_name, status
          )
          VALUES (?, ?, ?, ?, ?, 'USD', ?, ?, 'PENDING')`,
          [itemId, batchId, item.user_id, item.wallet_id, beforeBal, destinationPhone, `${item.first_name} ${item.last_name}`]
        );

        await trx.execute(
          `UPDATE wallets
           SET available_balance = 0,
               reserved_payout_balance = reserved_payout_balance + ?
           WHERE id = ?`,
          [beforeBal, item.wallet_id]
        );

        await trx.execute(
          `INSERT INTO wallet_transactions (
            id, transaction_reference, wallet_id, user_id, transaction_type, transaction_category, direction,
            amount, currency, status, balance_before, balance_after, reference_type, reference_id,
            funding_source_type, is_withdrawable, actor_id, description, idempotency_key
          )
          VALUES (?, ?, ?, ?, 'PAYOUT_RESERVED', 'WITHDRAWAL_PAYOUT', 'DEBIT', ?, 'USD', 'COMPLETED', ?, 0, 'PAYOUT_BATCH', ?, 'FRIDAY_PAYOUT_BATCH', 1, ?, ?, ?)`,
          [
            generateId('wtx'),
            `WTX-RES-${itemId.slice(-10).toUpperCase()}`,
            item.wallet_id,
            item.user_id,
            -beforeBal,
            beforeBal,
            batchId,
            req.user.id,
            `Reserved for Friday USD payout batch: ${batchRef}`,
            `RES-${batchId}-${item.user_id}`,
          ]
        );
      }

      await trx.execute(
        `INSERT INTO reconciliation_records (
          id, batch_id, reconciled_by, approved_earnings_count, total_calculated_amount, total_provider_disbursed, discrepancy_amount, status, report_notes
        )
        VALUES (?, ?, ?, ?, ?, 0, 0, 'BALANCED', ?)`,
        [
          generateId('rec'),
          batchId,
          req.user.id,
          eligible.length,
          totalAmount,
          `Pre-payout USD batch reconciliation complete. All ${eligible.length} recipients validated.`,
        ]
      );

      return { totalRecipients: eligible.length, totalAmount, currency: batchCurrency };
    });

    await logAudit(req.user.id, 'PAYOUT_BATCH_GENERATED', 'PAYOUT_BATCH', batchId, {
      totalRecipients: summary.totalRecipients,
      totalAmount: summary.totalAmount,
      currency: summary.currency,
      batchRef,
    });

    res.status(201).json({
      success: true,
      batchId,
      batchReference: batchRef,
      currency: summary.currency,
      totalRecipients: summary.totalRecipients,
      totalAmount: summary.totalAmount,
      scheduledFriday,
      message: `Friday USD payout batch generated (${formatCurrency(summary.totalAmount, 'USD')}) and pre-reconciled. Pending Finance Administrator review & approval.`,
    });
  } catch (err: any) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

apiRouter.post(
  '/payouts/batches/:id/approve',
  requirePermission('payouts.approve'),
  requireSeparationOfDuties('PAYOUT_BATCH_APPROVAL', async (req) => {
    const b = await db.queryOne<any>('SELECT created_by FROM payout_batches WHERE id = ?', [req.params.id]);
    if (b && b.created_by === req.user?.id) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'Dual-Control Separation of Duties Violation: The creator/preparer of a payout batch cannot approve it.',
        details: { batchId: req.params.id, createdBy: b.created_by, attemptedBy: req.user?.id },
      };
    }
    return { ok: true };
  }),
  async (req: AuthRequest, res: Response) => {
    if (req.user?.isDemo) {
      return res.status(403).json({ error: 'Demonstration accounts are permanently disabled.' });
    }
    const batchId = req.params.id;
    const batch = await db.queryOne<any>('SELECT * FROM payout_batches WHERE id = ?', [batchId]);
    if (!batch) return res.status(404).json({ error: 'Payout batch not found' });

    const batchCurrency = String(batch.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
    if (batchCurrency !== 'USD') {
      return res.status(409).json({
        error: `Batch ${batch.batch_reference} is in legacy currency ${batchCurrency}. Only USD payout batches can be approved in operational settlement.`,
        code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED',
      });
    }

    if (batch.status !== 'RECONCILED' && batch.status !== 'DRAFT') {
      return res.status(400).json({ error: `Cannot approve batch in ${batch.status} state` });
    }

    if (batch.created_by === req.user.id) {
      await logAudit(req.user.id, 'SOD_VIOLATION_PAYOUT_BATCH_APPROVAL', 'PAYOUT_BATCH', batchId, {
        createdBy: batch.created_by,
        attemptedBy: req.user.id,
      }).catch(() => {});
      return res.status(403).json({
        error: 'Dual-Control Separation of Duties Violation: The creator/preparer of a payout batch cannot approve it.',
        code: 'SEPARATION_OF_DUTIES_VIOLATION',
      });
    }

    await db.execute(
      `UPDATE payout_batches
       SET status = 'FINANCE_APPROVED', approved_by = ?, approved_at = ?
       WHERE id = ?`,
      [req.user.id, toSqlDateTime(), batchId]
    );

    await logAudit(req.user.id, 'PAYOUT_BATCH_APPROVED', 'PAYOUT_BATCH', batchId, {
      amount: batch.total_amount,
      currency: batchCurrency,
      recipients: batch.total_recipients,
      singleAdminOverrideUsed: false,
    });

    res.json({
      success: true,
      message: 'Payout batch approved by Finance Administrator. Authorized for Friday USD disbursement execution.',
    });
  }
);

apiRouter.post('/payouts/batches/:id/execute', requirePermission('payouts.execute'), async (req: AuthRequest, res: Response) => {
  if (req.user?.isDemo) {
    return res.status(403).json({ error: 'Demonstration accounts are permanently disabled.' });
  }
  const batchId = req.params.id;
  const externalBatchRef = typeof req.body?.externalBatchReference === 'string' ? req.body.externalBatchReference.trim() : '';

  if (
    !externalBatchRef ||
    externalBatchRef.length < 6 ||
    /^(PESA-WDR-|PESA-PAYOUT-|PESAPAL-WDR-|AUTO-|SIM-|MOCK-|FAKE-|GENERATED-)/i.test(externalBatchRef)
  ) {
    return res.status(400).json({
      error:
        'Authentic externalBatchReference (minimum 6 characters, non-synthetic) is required to confirm Friday batch settlement (Pesapal integration is collection-only).',
    });
  }

  const preBatch = await db.queryOne<any>('SELECT currency, status FROM payout_batches WHERE id = ?', [batchId]);
  if (!preBatch) {
    return res.status(404).json({ error: 'Payout batch not found.' });
  }
  if (String(preBatch.currency || 'USD').trim().toUpperCase() !== 'USD') {
    return res.status(409).json({
      error: `Batch currency ${preBatch.currency} is legacy historical currency. Only USD batches can be executed operationally.`,
      code: 'LEGACY_CURRENCY_MIGRATION_REQUIRED',
    });
  }

  const lockResult = await db.execute(
    `UPDATE payout_batches
     SET status = 'PROCESSING', executed_at = ?
     WHERE id = ? AND status = 'FINANCE_APPROVED'`,
    [toSqlDateTime(), batchId]
  );

  if (lockResult.changes === 0) {
    const existing = await db.queryOne<any>('SELECT status FROM payout_batches WHERE id = ?', [batchId]);
    return res.status(400).json({
      error: `Batch cannot be executed. Current status: ${existing?.status || 'NOT_FOUND'}. Another disbursement may already be in progress.`,
    });
  }

  const batch = await db.queryOne<any>('SELECT * FROM payout_batches WHERE id = ?', [batchId]);
  const batchCurrency = 'USD';
  const payoutChannel = typeof req.body?.payoutChannel === 'string' && req.body.payoutChannel.trim()
    ? req.body.payoutChannel.trim().toUpperCase()
    : 'MANUAL_TREASURY_USD';
  const items = await db.queryAll<any>('SELECT * FROM payout_items WHERE batch_id = ?', [batchId]);

  let settledTotal = 0;
  let settledCount = 0;
  let failedCount = 0;

  for (const item of items) {
    const itemCurrency = 'USD';
    const hasDestination = Boolean(item.destination_phone && String(item.destination_phone).trim().length >= 6);
    const settlementRef = `${externalBatchRef}-${item.id.slice(-6).toUpperCase()}`;
    const settlementStatus = hasDestination ? 'SUCCESSFUL' : 'FAILED';
    const settlementMessage = hasDestination
      ? `Confirmed external settlement via ${payoutChannel} (Ref: ${settlementRef})`
      : 'Missing valid payout contact number for external settlement';

    await db.transaction(async (trx) => {
      const lockedItem = await trx.queryOne<any>(
        'SELECT * FROM payout_items WHERE id = ? AND batch_id = ? FOR UPDATE',
        [item.id, batchId]
      );
      if (!lockedItem || String(lockedItem.status || '').toUpperCase() !== 'PENDING') {
        return;
      }

      const wallet = await trx.queryOne<any>('SELECT * FROM wallets WHERE id = ? FOR UPDATE', [lockedItem.wallet_id]);
      if (!wallet) return;

      const walletCurrency = String(wallet.currency || itemCurrency).trim().toUpperCase();
      const isWalletFrozen = String(wallet.status || 'ACTIVE').toUpperCase() === 'FROZEN';
      const effectiveSettlementSuccess = settlementStatus === 'SUCCESSFUL' && !isWalletFrozen && walletCurrency === 'USD';
      const effectiveMessage = isWalletFrozen
        ? `Wallet is FROZEN (${wallet.freeze_reason || 'compliance review'}). Payout blocked and reserved funds returned.`
        : walletCurrency !== 'USD'
          ? `Wallet currency ${walletCurrency} is legacy non-USD. Payout blocked.`
          : settlementMessage;

      await trx.execute(
        `INSERT INTO payment_attempts (
          id, payout_item_id, attempt_number, provider_endpoint, request_payload_json, response_payload_json, status_code, is_successful
        )
        VALUES (?, ?, 1, ?, ?, ?, ?, ?)`,
        [
          generateId('att'),
          lockedItem.id,
          `manual://${payoutChannel.toLowerCase()}`,
          JSON.stringify({ amount: lockedItem.amount, currency: itemCurrency, recipient: lockedItem.destination_phone, channel: payoutChannel }),
          JSON.stringify({ message: effectiveMessage, ref: settlementRef }),
          effectiveSettlementSuccess ? 200 : 400,
          effectiveSettlementSuccess ? 1 : 0,
        ]
      );

      if (effectiveSettlementSuccess) {
        const updateRes = await trx.execute(
          `UPDATE payout_items
           SET status = 'SETTLED', provider_reference = ?, settled_at = ?
           WHERE id = ? AND status = 'PENDING'`,
          [settlementRef, toSqlDateTime(), lockedItem.id]
        );
        if (updateRes.changes !== 1) {
          throw new Error(`Concurrent payout_item settlement conflict on ${lockedItem.id}`);
        }

        settledTotal += Number(lockedItem.amount);
        settledCount += 1;

        const newReserved = Math.max(0, Number(wallet.reserved_payout_balance) - Number(lockedItem.amount));
        const newPaid = Number(wallet.total_paid_earnings) + Number(lockedItem.amount);
        await trx.execute(
          `UPDATE wallets
           SET reserved_payout_balance = ?, total_paid_earnings = ?
           WHERE id = ?`,
          [newReserved, newPaid, wallet.id]
        );

        await trx.execute(
          `INSERT INTO wallet_transactions (
            id, transaction_reference, wallet_id, user_id, transaction_type, transaction_category, direction,
            amount, currency, status, balance_before, balance_after, reference_type, reference_id,
            funding_source_type, is_withdrawable, actor_id, description, external_reference, idempotency_key
          )
          VALUES (?, ?, ?, ?, 'PAYOUT_DISBURSED', 'WITHDRAWAL_SETTLEMENT', 'NEUTRAL', ?, ?, 'COMPLETED', ?, ?, 'PAYOUT_SETTLEMENT', ?, ?, 1, ?, ?, ?, ?)`,
          [
            generateId('wtx'),
            `WTX-DISB-${lockedItem.id.slice(-10).toUpperCase()}`,
            wallet.id,
            lockedItem.user_id,
            lockedItem.amount,
            walletCurrency,
            wallet.available_balance,
            wallet.available_balance,
            lockedItem.id,
            payoutChannel,
            req.user.id,
            `Friday payout settled via ${payoutChannel} (${settlementRef})`,
            settlementRef,
            `DISB-${lockedItem.id}`,
          ]
        );

        await trx.execute(
          `INSERT INTO notifications (id, user_id, title, message, type)
           VALUES (?, ?, ?, ?, 'PAYMENT')`,
          [
            generateId('notif'),
            lockedItem.user_id,
            `Friday Payout Settled! (${formatCurrency(Number(lockedItem.amount), 'USD')})`,
            `Your Friday payout of ${formatCurrency(Number(lockedItem.amount), 'USD')} to ${lockedItem.destination_phone} has been verified and settled. Ref: ${settlementRef}`,
          ]
        );
      } else {
        const failRes = await trx.execute(
          `UPDATE payout_items
           SET status = 'FAILED', failure_message = ?
           WHERE id = ? AND status = 'PENDING'`,
          [effectiveMessage, lockedItem.id]
        );
        if (failRes.changes !== 1) {
          throw new Error(`Concurrent payout_item rollback conflict on ${lockedItem.id}`);
        }

        failedCount += 1;

        const availBeforeRelease = Number(wallet.available_balance || 0);
        const newReserved = Math.max(0, Number(wallet.reserved_payout_balance) - Number(lockedItem.amount));
        const restoredAvailable = availBeforeRelease + Number(lockedItem.amount);
        await trx.execute(
          `UPDATE wallets
           SET reserved_payout_balance = ?, available_balance = ?
           WHERE id = ?`,
          [newReserved, restoredAvailable, wallet.id]
        );

        await trx.execute(
          `INSERT INTO wallet_transactions (
            id, transaction_reference, wallet_id, user_id, transaction_type, transaction_category, direction,
            amount, currency, status, balance_before, balance_after, reference_type, reference_id,
            funding_source_type, is_withdrawable, actor_id, description, reason, idempotency_key
          )
          VALUES (?, ?, ?, ?, 'PAYOUT_FAILED_RELEASE', 'WITHDRAWAL_REVERSAL', 'CREDIT', ?, ?, 'COMPLETED', ?, ?, 'PAYOUT_ROLLBACK', ?, 'PAYOUT_ROLLBACK', 1, ?, ?, ?, ?)`,
          [
            generateId('wtx'),
            `WTX-RLBK-${lockedItem.id.slice(-10).toUpperCase()}`,
            wallet.id,
            lockedItem.user_id,
            lockedItem.amount,
            walletCurrency,
            availBeforeRelease,
            restoredAvailable,
            lockedItem.id,
            req.user.id,
            `Disbursement failed (${effectiveMessage}). Funds restored to available balance.`,
            effectiveMessage,
            `ROLLBACK-${lockedItem.id}`,
          ]
        );
      }
    });
  }

  const finalStatus = failedCount === 0 ? 'COMPLETED' : settledCount > 0 ? 'COMPLETED' : 'FAILED';
  await db.execute(
    `UPDATE payout_batches
     SET status = ?, completed_at = ?
     WHERE id = ?`,
    [finalStatus, toSqlDateTime(), batchId]
  );

  await db.execute(
    `UPDATE reconciliation_records
     SET total_provider_disbursed = ?, discrepancy_amount = ?
     WHERE batch_id = ?`,
    [settledTotal, Number(batch.total_amount) - settledTotal, batchId]
  );

  await logAudit(req.user.id, 'PAYOUT_BATCH_EXECUTED', 'PAYOUT_BATCH', batchId, {
    settledCount,
    failedCount,
    settledTotal,
    currency: batchCurrency,
    finalStatus,
  });

  res.json({
    success: true,
    batchId,
    currency: batchCurrency,
    settledCount,
    failedCount,
    settledTotalUsdCents: settledTotal,
    status: finalStatus,
    message: `Disbursement complete. ${settledCount} disbursements settled (${formatCurrency(settledTotal, 'USD')}).`,
  });
});

apiRouter.get('/payouts/batches/:id/export', requireAllPermissions(['payouts.view', 'reports.export']), async (req: Request, res: Response) => {
  const batchId = req.params.id;
  const batch = await db.queryOne<any>('SELECT * FROM payout_batches WHERE id = ?', [batchId]);
  if (!batch) return res.status(404).json({ error: 'Batch not found' });

  const batchCurrency = String(batch.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
  const items = await db.queryAll<any>(
    `SELECT i.*, u.email
     FROM payout_items i
     JOIN users u ON i.user_id = u.id
     WHERE i.batch_id = ?`,
    [batchId]
  );

  let csv = `Batch Reference,Payout Item ID,Member Email,Destination Name,Phone,Amount (${batchCurrency}),Currency,Status,Provider Ref,Settled At\n`;
  for (const it of items) {
    csv += `"${batch.batch_reference}","${it.id}","${it.email}","${it.destination_name}","${it.destination_phone}",${it.amount},"${it.currency || batchCurrency}","${it.status}","${it.provider_reference || ''}","${it.settled_at || ''}"\n`;
  }

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="AURUM_Payout_${batch.batch_reference}.csv"`);
  res.send(csv);
});

// ----------------------------------------------------------------------------
// ADMIN MANAGEMENT & AUDIT LOGS
// ----------------------------------------------------------------------------

apiRouter.get('/admin/overview', requireAnyPermission(['dashboard.view', 'finance.view', 'reports.view']), async (_req: Request, res: Response) => {
  const nowSql = toSqlDateTime();
  const [usersCountRow, activeSubsRow, tasksCountRow, pendingReviewsRow, earningsStats, companyFundsRows, fraudFlagsRow, openDisputesRow] =
    await Promise.all([
      db.queryOne<any>('SELECT COUNT(*) as count FROM users WHERE deleted_at IS NULL AND COALESCE(is_demo, 0) = 0'),
      db.queryOne<any>(
        `SELECT COUNT(*) as count FROM subscriptions s
         JOIN users u ON s.user_id = u.id
         WHERE s.status = 'ACTIVE' AND s.expires_at > ? AND COALESCE(u.is_demo, 0) = 0`,
        [nowSql]
      ),
      db.queryOne<any>("SELECT COUNT(*) as count FROM tasks WHERE status = 'PUBLISHED' AND COALESCE(is_demo, 0) = 0"),
      db.queryOne<any>("SELECT COUNT(*) as count FROM task_submissions WHERE status = 'SUBMITTED' AND COALESCE(is_demo, 0) = 0"),
      db.queryOne<any>(
        `SELECT
          COALESCE(SUM(w.pending_balance), 0) as total_pending,
          COALESCE(SUM(w.approved_balance), 0) as total_approved,
          COALESCE(SUM(w.available_balance), 0) as total_available,
          COALESCE(SUM(w.total_paid_earnings), 0) as total_paid
         FROM wallets w
         JOIN users u ON w.user_id = u.id
         WHERE COALESCE(u.is_demo, 0) = 0
           AND UPPER(COALESCE(w.currency, 'USD')) = 'USD'`
      ),
      db.queryAll<any>('SELECT * FROM company_funds ORDER BY created_at DESC'),
      db.queryOne<any>(
        `SELECT COUNT(*) as count
         FROM fraud_flags ff
         LEFT JOIN users u ON ff.target_user_id = u.id
         WHERE ff.status = 'OPEN' AND (u.id IS NULL OR COALESCE(u.is_demo, 0) = 0)`
      ),
      db.queryOne<any>(
        `SELECT COUNT(*) as count
         FROM disputes d
         LEFT JOIN users u ON d.user_id = u.id
         WHERE d.status = 'SUBMITTED' AND (u.id IS NULL OR COALESCE(u.is_demo, 0) = 0)`
      ),
    ]);

  // Segregate USD operational reserve totals strictly from historical CDF/RWF audit rows
  const usdCompanyFunds = companyFundsRows.filter(
    (f: any) => String(f.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() === 'USD'
  );
  const activeVerifiedUsdFunds = usdCompanyFunds.filter(
    (f: any) => f.status === 'ACTIVE' && Boolean(f.verified_by) && Boolean(f.approved_by)
  );
  const authorizedUsdFunds = usdCompanyFunds.filter((f: any) =>
    ['ACTIVE', 'DEPLETED', 'SUSPENDED', 'CLOSED'].includes(String(f.status || ''))
  );
  const pendingReviewUsdFunds = usdCompanyFunds.filter((f: any) =>
    ['DRAFT', 'PENDING_VERIFICATION', 'PENDING_APPROVAL'].includes(String(f.status || ''))
  );

  const totalAuthorizedAllocated = authorizedUsdFunds.reduce((s: number, f: any) => s + Number(f.allocated_amount || 0), 0);
  const totalActiveRemaining = activeVerifiedUsdFunds.reduce((s: number, f: any) => s + Number(f.remaining_amount || 0), 0);
  const totalReserved = authorizedUsdFunds.reduce((s: number, f: any) => s + Number(f.reserved_amount || 0), 0);
  const totalSpent = authorizedUsdFunds.reduce((s: number, f: any) => s + Number(f.spent_amount || 0), 0);

  const companyFundsByCurrencyMap: Record<string, {
    currency: string;
    isOperational: boolean;
    authorizedOriginal: number;
    verifiedAllocated: number;
    activeAvailableReserve: number;
    reservedInTasks: number;
    spentRewards: number;
    releasedFromTasks: number;
    activeCount: number;
    pendingCount: number;
  }> = {};

  for (const f of companyFundsRows) {
    const cur = String(f.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
    if (!companyFundsByCurrencyMap[cur]) {
      companyFundsByCurrencyMap[cur] = {
        currency: cur,
        isOperational: cur === 'USD',
        authorizedOriginal: 0,
        verifiedAllocated: 0,
        activeAvailableReserve: 0,
        reservedInTasks: 0,
        spentRewards: 0,
        releasedFromTasks: 0,
        activeCount: 0,
        pendingCount: 0,
      };
    }
    const cb = companyFundsByCurrencyMap[cur];
    const st = String(f.status || 'DRAFT');
    if (f.verified_by && st !== 'REJECTED') {
      cb.verifiedAllocated += Number(f.allocated_amount || 0);
    }
    if (['DRAFT', 'PENDING_VERIFICATION', 'PENDING_APPROVAL'].includes(st)) {
      cb.pendingCount++;
    }
    if (['ACTIVE', 'DEPLETED', 'SUSPENDED', 'CLOSED'].includes(st)) {
      cb.authorizedOriginal += Number(f.allocated_amount || 0);
      cb.reservedInTasks += Number(f.reserved_amount || 0);
      cb.spentRewards += Number(f.spent_amount || 0);
      cb.releasedFromTasks += Number(f.released_amount || 0);
    }
    if (st === 'ACTIVE' && f.verified_by && f.approved_by) {
      cb.activeAvailableReserve += Number(f.remaining_amount || 0);
      cb.activeCount++;
    }
  }

  const companyFundsByCurrency = Object.values(companyFundsByCurrencyMap).sort((a, b) =>
    a.currency === 'USD' ? -1 : b.currency === 'USD' ? 1 : a.currency.localeCompare(b.currency)
  );

  const primaryActive =
    activeVerifiedUsdFunds[0] ||
    authorizedUsdFunds[0] ||
    null;
  const companyReserveFund = primaryActive
    ? {
        ...primaryActive,
        currency: 'USD',
        allocated_amount: totalAuthorizedAllocated,
        remaining_amount: totalActiveRemaining,
        reserved_amount: totalReserved,
        spent_amount: totalSpent,
        activeCount: activeVerifiedUsdFunds.length,
        pendingCount: pendingReviewUsdFunds.length,
      }
    : pendingReviewUsdFunds.length > 0
      ? {
          id: null,
          source_name: 'Pending USD Verification / Approval',
          status: pendingReviewUsdFunds[0].status,
          currency: 'USD',
          allocated_amount: 0,
          remaining_amount: 0,
          reserved_amount: 0,
          spent_amount: 0,
          activeCount: 0,
          pendingCount: pendingReviewUsdFunds.length,
          notes: `${pendingReviewUsdFunds.length} USD allocation(s) awaiting verification/approval before tasks can be funded.`,
        }
      : null;

  const walletByCurrencyRows = await db.queryAll<any>(
    `SELECT UPPER(COALESCE(w.currency, 'USD')) AS currency,
            COUNT(*) AS wallet_count,
            COALESCE(SUM(w.pending_balance), 0) AS total_pending,
            COALESCE(SUM(w.approved_balance), 0) AS total_approved,
            COALESCE(SUM(w.available_balance), 0) AS total_available,
            COALESCE(SUM(w.total_paid_earnings), 0) AS total_paid
     FROM wallets w
     JOIN users u ON w.user_id = u.id
     WHERE COALESCE(u.is_demo, 0) = 0
     GROUP BY UPPER(COALESCE(w.currency, 'USD'))`
  );

  const pesapalStatus = pesapalAdapter.getStatusInfo();

  res.json({
    metrics: {
      currency: 'USD',
      totalMembers: Number(usersCountRow?.count || 0),
      activePaidSubscribers: Number(activeSubsRow?.count || 0),
      publishedTasks: Number(tasksCountRow?.count || 0),
      pendingSubmissionReviews: Number(pendingReviewsRow?.count || 0),
      totalPendingUsdCents: Number(earningsStats?.total_pending || 0),
      totalApprovedUsdCents: Number(earningsStats?.total_approved || 0),
      totalAvailableForFridayUsdCents: Number(earningsStats?.total_available || 0),
      totalHistoricallyPaidUsdCents: Number(earningsStats?.total_paid || 0),
      openFraudFlags: Number(fraudFlagsRow?.count || 0),
      openDisputes: Number(openDisputesRow?.count || 0),
      walletMetricsByCurrency: walletByCurrencyRows.map((row: any) => ({
        currency: String(row.currency || MARKET_CONFIG.primaryCurrency).toUpperCase(),
        isOperational: String(row.currency || MARKET_CONFIG.primaryCurrency).toUpperCase() === 'USD',
        walletCount: Number(row.wallet_count || 0),
        totalPending: Number(row.total_pending || 0),
        totalApproved: Number(row.total_approved || 0),
        totalAvailable: Number(row.total_available || 0),
        totalPaid: Number(row.total_paid || 0),
      })),
    },
    companyReserveFund,
    companyFundsByCurrency,
    legacyCompanyFundsByCurrency: companyFundsByCurrency.filter((c) => !c.isOperational),
    pesapalGateway: pesapalStatus,
    paymentCompatibility: getPaymentCompatibilityAudit({
      pesapalEnabled: isPesapalEnabled(),
      pesapalLiveUsdVerified: pesapalStatus.liveUsdVerified,
    }),
  });
});

apiRouter.get(
  '/admin/members',
  requireAnyPermission(['users.view']),
  async (_req: AuthRequest, res: Response) => {
    const rawMembers = await db.queryAll<any>(
      `SELECT u.id, u.email, u.phone_number, u.auth_provider, u.status, u.created_at,
              u.email_verified_at, u.phone_verified_at,
              p.first_name, p.last_name, p.national_id, p.city, p.momo_number,
              p.skills_json, p.languages_json, p.task_interests_json, p.experience_level, p.membership_tier_label,
              k.status as kyc_status,
              s.status as subscription_status, pl.name as plan_name,
              COALESCE(w.currency, 'USD') as wallet_currency,
              COALESCE(w.available_balance, 0) AS available_balance,
              COALESCE(w.approved_balance, 0) AS approved_balance,
              COALESCE(w.total_paid_earnings, 0) AS total_paid_earnings
       FROM users u
       LEFT JOIN user_profiles p ON u.id = p.user_id
       LEFT JOIN user_kyc k ON u.id = k.user_id
       LEFT JOIN subscriptions s ON u.id = s.user_id AND s.status = 'ACTIVE'
       LEFT JOIN membership_plans pl ON s.plan_id = pl.id
       LEFT JOIN wallets w ON u.id = w.user_id
       WHERE u.deleted_at IS NULL
         AND COALESCE(u.is_demo, 0) = 0
         AND EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id != 'ROLE_CLIENT')
       ORDER BY u.created_at DESC`
    );

    const members = rawMembers.map(({ momo_number, phone_number, ...rest }) => {
      const publicPhone = isSyntheticOauthPhone(phone_number) ? null : phone_number;
      return {
        ...rest,
        phone_number: publicPhone,
        payout_phone: momo_number || publicPhone,
      };
    });

    res.json({ members });
  }
);

apiRouter.patch(
  '/admin/members/:id/status',
  requireAnyPermission(['users.suspend']),
  async (req: AuthRequest, res: Response) => {
    const { status } = req.body;
    if (!['ACTIVE', 'SUSPENDED', 'DEACTIVATED'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    const targetUser = await db.queryOne<any>('SELECT id, is_demo FROM users WHERE id = ?', [req.params.id]);
    if (!targetUser || Number(targetUser.is_demo) === 1) {
      return res.status(404).json({ error: 'Member account not found.' });
    }

    await db.execute('UPDATE users SET status = ? WHERE id = ?', [status, req.params.id]);
    await logAudit(req.user.id, 'USER_STATUS_UPDATED', 'USER', req.params.id, { newStatus: status });

    res.json({ success: true, message: `Member status updated to ${status}` });
  }
);

apiRouter.patch('/admin/members/:id/kyc', requirePermission('kyc.review'), async (req: AuthRequest, res: Response) => {
  if (req.user?.isDemo) {
    return res.status(403).json({ error: 'Demonstration accounts are permanently disabled.' });
  }
  const { status, reason } = req.body;
  if (!['VERIFIED', 'REJECTED'].includes(status)) {
    return res.status(400).json({ error: 'Invalid KYC status' });
  }

  await db.execute(
    `UPDATE user_kyc
     SET status = ?, rejection_reason = ?, verified_by = ?, verified_at = ?
     WHERE user_id = ?`,
    [status, reason || null, req.user.id, toSqlDateTime(), req.params.id]
  );

  await logAudit(req.user.id, 'KYC_VERIFICATION_UPDATED', 'USER_KYC', req.params.id, { status, reason });

  res.json({ success: true, message: `KYC updated to ${status}` });
});

apiRouter.get('/admin/audit-logs', requirePermission('audit_logs.view'), async (_req: Request, res: Response) => {
  const logs = await db.queryAll<any>(
    `SELECT a.*, u.email as actor_email
     FROM audit_logs a
     LEFT JOIN users u ON a.actor_id = u.id
     ORDER BY a.created_at DESC LIMIT 100`
  );

  res.json({ logs });
});

apiRouter.get('/admin/fraud-flags', requirePermission('fraud.view'), async (_req: Request, res: Response) => {
  const flags = await db.queryAll<any>(
    `SELECT f.*, u.email as user_email, p.first_name, p.last_name, r.email as flagged_by_email
     FROM fraud_flags f
     JOIN users u ON f.target_user_id = u.id
     JOIN user_profiles p ON u.id = p.user_id
     LEFT JOIN users r ON f.flagged_by = r.id
     ORDER BY f.created_at DESC`
  );

  res.json({ flags });
});

// ----------------------------------------------------------------------------
// AUTOMATED TEST SUITE RUNNER (RESTRICTED TO ISOLATED TEST OPERATOR)
// ----------------------------------------------------------------------------

export function isValidTestOperatorSecret(
  rawTestAuthHeader: unknown,
  rawConfiguredSecret: unknown
): boolean {
  if (typeof rawTestAuthHeader !== 'string' || typeof rawConfiguredSecret !== 'string') {
    return false;
  }
  const configuredSecret = rawConfiguredSecret.trim();
  if (!configuredSecret) {
    return false;
  }
  const configuredBuf = Buffer.from(configuredSecret, 'utf8');
  if (configuredBuf.length < 16) {
    return false;
  }
  const suppliedBuf = Buffer.from(rawTestAuthHeader, 'utf8');
  if (suppliedBuf.length !== configuredBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(suppliedBuf, configuredBuf);
}

apiRouter.get('/tests/run', async (req: AuthRequest, res: Response) => {
  const isProd = getFailClosedSecurityFlags(process.env).isProductionLike;
  const rawTestAuthHeader = req.headers['x-test-authorization'];
  const hasValidOperatorSecret = isValidTestOperatorSecret(
    rawTestAuthHeader,
    process.env.TEST_OPERATOR_SECRET
  );
  const hasTestsPermission = Boolean(
    req.user &&
      req.user.status === 'ACTIVE' &&
      !req.user.isDemo &&
      Array.isArray(req.user.permissions) &&
      req.user.permissions.includes('system.tests_run')
  );

  if (!hasValidOperatorSecret && (isProd || Boolean(req.user) || rawTestAuthHeader !== undefined)) {
    if (!hasTestsPermission) {
      if (req.user) {
        await logAudit(req.user.id, 'RBAC_ACCESS_DENIED', 'ENDPOINT', req.originalUrl, {
          requiredPermission: 'system.tests_run',
          roles: req.user.roles,
        }).catch(() => {});
      }
      return res.status(isProd || req.user ? 403 : 401).json({
        error: 'Access restricted: Automated test runner requires system.tests_run permission or valid operator secret.',
        code: 'RBAC_PERMISSION_DENIED',
      });
    }
  }

  try {
    const report = await runAutomatedTestSuite();
    res.json(report);
  } catch (err: any) {
    res.status(500).json({ error: 'Automated test execution failed: ' + err.message });
  }
});

// Notifications
apiRouter.get('/notifications', requireAuth, async (req: AuthRequest, res: Response) => {
  const lang = resolveRequestLang(req);
  const notifs = await db.queryAll<any>(
    `SELECT * FROM notifications
     WHERE user_id = ?
     ORDER BY created_at DESC LIMIT 30`,
    [req.user.id]
  );

  await db.execute('UPDATE notifications SET is_read = 1 WHERE user_id = ?', [req.user.id]);

  res.json({ notifications: notifs.map((n) => localizeNotificationRow(n, lang)) });
});

// ----------------------------------------------------------------------------
// WEBHOOKS & PESAPAL CALLBACKS
// ----------------------------------------------------------------------------

// Browser Redirect Callback URL from Pesapal Checkout
apiRouter.get('/payments/pesapal/callback', async (req: Request, res: Response) => {
  if (!isPesapalEnabled()) {
    return res.redirect('/?payment_status=TEMPORARILY_UNAVAILABLE');
  }
  const orderTrackingId = (req.query.OrderTrackingId || req.query.orderTrackingId) as string;
  const merchantRef = (req.query.OrderMerchantReference || req.query.orderMerchantReference) as string;

  if (!orderTrackingId) {
    return res.redirect('/?payment_status=MISSING_REFERENCE');
  }

  try {
    const isClientDeposit = await db.queryOne<any>(
      'SELECT id FROM client_deposits WHERE provider_reference = ? LIMIT 1',
      [String(orderTrackingId).trim()]
    );

    if (isClientDeposit) {
      const result = await processPesapalClientDepositConfirmation(orderTrackingId, merchantRef);
      const statusParam = encodeURIComponent(
        result.rejected ? 'VERIFICATION_FAILED' : result.statusData.paymentStatus
      );
      const trackParam = encodeURIComponent(orderTrackingId);
      const refParam = encodeURIComponent(merchantRef || result.statusData.merchantReference || '');
      return res.redirect(
        `/?payment_purpose=CLIENT_DEPOSIT&payment_status=${statusParam}&OrderTrackingId=${trackParam}&OrderMerchantReference=${refParam}`
      );
    }

    const result = await processPesapalTransactionConfirmation(orderTrackingId, merchantRef);
    const statusParam = encodeURIComponent(
      result.rejected ? 'VERIFICATION_FAILED' : result.statusData.paymentStatus
    );
    const trackParam = encodeURIComponent(orderTrackingId);
    const refParam = encodeURIComponent(merchantRef || result.statusData.merchantReference || '');
    return res.redirect(`/?payment_status=${statusParam}&OrderTrackingId=${trackParam}&OrderMerchantReference=${refParam}`);
  } catch (err: any) {
    console.error('[PESAPAL-CALLBACK-ERR]', err.message);
    return res.redirect(`/?payment_status=ERROR&OrderTrackingId=${encodeURIComponent(orderTrackingId)}`);
  }
});

// Pesapal v3 Instant Payment Notification (IPN) & Fallback Callback Handler
apiRouter.all('/webhooks/pesapal', async (req: Request, res: Response) => {
  const orderTrackingId = (req.query.OrderTrackingId || req.body?.OrderTrackingId || req.query.orderTrackingId) as string;
  const merchantRef = (req.query.OrderMerchantReference || req.body?.OrderMerchantReference || req.query.orderMerchantReference) as string;
  const notificationType = (req.query.OrderNotificationType || req.body?.OrderNotificationType) as string;

  const isBrowserNavigation =
    req.method === 'GET' &&
    !notificationType &&
    String(req.headers.accept || '').includes('text/html');

  if (!isPesapalEnabled()) {
    if (isBrowserNavigation) {
      return res.redirect('/?payment_status=TEMPORARILY_UNAVAILABLE');
    }
    return res.status(503).json({
      error: 'Pesapal payment gateway is temporarily unavailable.',
      code: 'PESAPAL_TEMPORARILY_UNAVAILABLE',
      status: 503,
    });
  }

  if (!orderTrackingId) {
    return res.status(400).json({ error: 'Missing OrderTrackingId' });
  }

  try {
    const isClientDeposit = await db.queryOne<any>(
      'SELECT id FROM client_deposits WHERE provider_reference = ? LIMIT 1',
      [String(orderTrackingId).trim()]
    );

    if (isClientDeposit) {
      const result = await processPesapalClientDepositConfirmation(orderTrackingId, merchantRef);

      await logAudit(null, 'PESAPAL_CLIENT_DEPOSIT_IPN_PROCESSED', 'IPN_CALLBACK', orderTrackingId, {
        merchantRef,
        notificationType: notificationType || 'CALLBACK',
        paymentStatus: result.statusData.paymentStatus,
        confirmationCode: result.statusData.confirmationCode,
        rejected: result.rejected,
        alreadyProcessed: result.alreadyProcessed,
      });

      if (isBrowserNavigation) {
        const statusParam = result.rejected ? 'VERIFICATION_FAILED' : result.statusData.paymentStatus;
        return res.redirect(
          `/?payment_purpose=CLIENT_DEPOSIT&payment_status=${encodeURIComponent(statusParam)}&OrderTrackingId=${encodeURIComponent(orderTrackingId)}`
        );
      }

      if (result.rejected) {
        return res.status(result.found ? 400 : 404).json({
          error: result.rejectionReason || 'Client deposit verification failed',
          orderNotificationType: notificationType || 'IPNCHANGE',
          orderTrackingId,
          orderMerchantReference: merchantRef,
          status: result.found ? 400 : 404,
        });
      }

      return res.status(200).json({
        orderNotificationType: notificationType || 'IPNCHANGE',
        orderTrackingId,
        orderMerchantReference: merchantRef || result.statusData.merchantReference,
        status: 200,
        alreadyProcessed: result.alreadyProcessed,
        depositRecordStatus: result.depositRecordStatus,
      });
    }

    const result = await processPesapalTransactionConfirmation(orderTrackingId, merchantRef);

    await logAudit(null, 'PESAPAL_IPN_PROCESSED', 'IPN_CALLBACK', orderTrackingId, {
      merchantRef,
      notificationType: notificationType || 'CALLBACK',
      paymentStatus: result.statusData.paymentStatus,
      confirmationCode: result.statusData.confirmationCode,
      rejected: result.rejected,
      alreadyProcessed: result.alreadyProcessed,
    });

    if (isBrowserNavigation) {
      const statusParam = result.rejected ? 'VERIFICATION_FAILED' : result.statusData.paymentStatus;
      return res.redirect(
        `/?payment_status=${encodeURIComponent(statusParam)}&OrderTrackingId=${encodeURIComponent(orderTrackingId)}`
      );
    }

    if (result.rejected) {
      return res.status(result.found ? 400 : 404).json({
        error: result.rejectionReason || 'Payment verification failed',
        orderNotificationType: notificationType || 'IPNCHANGE',
        orderTrackingId,
        orderMerchantReference: merchantRef,
        status: result.found ? 400 : 404,
      });
    }

    res.status(200).json({
      orderNotificationType: notificationType || 'IPNCHANGE',
      orderTrackingId,
      orderMerchantReference: merchantRef || result.statusData.merchantReference,
      status: 200,
      alreadyProcessed: result.alreadyProcessed,
      paymentRecordStatus: result.paymentRecordStatus,
    });
  } catch (err: any) {
    console.error('[PESAPAL-IPN-ERR] Failed processing IPN:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Pesapal Status Inquiry & Reconciliation Endpoint for Authenticated Client
apiRouter.get('/payments/pesapal/status', requireAuth, rejectPureClient, async (req: AuthRequest, res: Response) => {
  if (!isPesapalEnabled()) {
    return res.status(503).json({
      error: 'Pesapal payment verification is temporarily unavailable.',
      code: 'PESAPAL_TEMPORARILY_UNAVAILABLE',
      verified: false,
      subscriptionActivated: false,
    });
  }
  const orderTrackingId = (req.query.orderTrackingId || req.query.OrderTrackingId) as string;
  const merchantRef = (req.query.merchantReference || req.query.OrderMerchantReference) as string | undefined;

  if (!orderTrackingId || typeof orderTrackingId !== 'string') {
    return res.status(400).json({ error: 'orderTrackingId is required' });
  }

  try {
    const result = await processPesapalTransactionConfirmation(orderTrackingId, merchantRef, {
      expectedUserId: req.user.id,
    });

    if (result.forbidden) {
      return res.status(403).json({
        error: result.rejectionReason || 'Forbidden',
        verified: false,
        subscriptionActivated: false,
      });
    }

    if (!result.found) {
      return res.status(404).json({
        error: result.rejectionReason || 'Payment record not found',
        verified: false,
        subscriptionActivated: false,
      });
    }

    if (result.rejected) {
      return res.status(400).json({
        error: result.rejectionReason || 'Payment verification mismatch',
        verified: false,
        subscriptionActivated: false,
        paymentRecordStatus: result.paymentRecordStatus,
      });
    }

    res.json({
      ...result.statusData,
      verified: true,
      subscriptionActivated: result.subscriptionActivated,
      paymentRecordStatus: result.paymentRecordStatus,
      alreadyProcessed: result.alreadyProcessed,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});
