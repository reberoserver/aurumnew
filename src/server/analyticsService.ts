/**
 * AURUM — Server-Side Financial & Marketplace Analytics Service
 *
 * Provides verified, strictly separated, integer USD cents analytics aggregations
 * across Admin, Member, and External Client dashboards (with historical CDF/RWF read-only segregation):
 * - MariaDB / MySQL 8 AND SQLite (test/dev) dual-engine compatible SQL
 * - Strict date-range validation (`7d`, `30d`, `90d`, `12m`, `custom`) with HTTP 400 on invalid input
 * - Strict RBAC and ownership isolation (no member/client IDOR possible)
 * - Strict accounting separation:
 *   * Client prepaid deposits != Platform membership revenue
 *   * Reserved/approved withdrawals != Completed withdrawals
 *   * Promotional credits != Earned withdrawable income
 *   * Pending/failed payments != Verified revenue or deposits
 *   * Allocated task budgets != Actual verified rewards disbursed
 */

import express, { Request, Response, NextFunction } from 'express';
import { db, logAudit, toSqlDateTime } from './db.ts';
import { MARKET_CONFIG } from '../config/market.ts';
import { resolveRequestLang, ServerLanguage } from './i18n.ts';
import { requireAnyPermission, requirePermission } from './rbacService.ts';

export type AnalyticsRangeKey = '7d' | '30d' | '90d' | '12m' | 'custom';
export type AnalyticsGranularity = 'day' | 'month';

export interface ResolvedDateWindow {
  range: AnalyticsRangeKey;
  granularity: AnalyticsGranularity;
  startDate: string; // YYYY-MM-DD
  endDate: string;   // YYYY-MM-DD
  startSql: string;  // YYYY-MM-DD 00:00:00
  endSql: string;    // YYYY-MM-DD 23:59:59
  buckets: { key: string; label: string }[];
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function parseStrictUtcDate(raw: string, fieldName: string): Date {
  if (!DATE_RE.test(raw)) {
    throw Object.assign(new Error(`Invalid ${fieldName} '${raw}'. Expected YYYY-MM-DD format.`), { statusCode: 400 });
  }
  const [y, m, d] = raw.split('-').map((n) => Number.parseInt(n, 10));
  const dt = new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0));
  if (
    Number.isNaN(dt.getTime()) ||
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    throw Object.assign(new Error(`Invalid calendar date for ${fieldName}: '${raw}'.`), { statusCode: 400 });
  }
  return dt;
}

function formatIsoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function formatDayLabel(isoDay: string): string {
  const [, m, d] = isoDay.split('-').map((n) => Number.parseInt(n, 10));
  return `${MONTH_SHORT[(m - 1) % 12]} ${String(d).padStart(2, '0')}`;
}

function formatMonthLabel(isoMonth: string): string {
  const [y, m] = isoMonth.split('-').map((n) => Number.parseInt(n, 10));
  return `${MONTH_SHORT[(m - 1) % 12]} ${String(y).slice(-2)}`;
}

export function resolveAnalyticsDateWindow(query: Record<string, any>): ResolvedDateWindow {
  const rawRange = String(query.range || '30d').trim().toLowerCase();
  const allowedRanges: AnalyticsRangeKey[] = ['7d', '30d', '90d', '12m', 'custom'];
  if (!allowedRanges.includes(rawRange as AnalyticsRangeKey)) {
    throw Object.assign(
      new Error(`Invalid range '${rawRange}'. Allowed values: 7d, 30d, 90d, 12m, custom.`),
      { statusCode: 400 }
    );
  }
  const range = rawRange as AnalyticsRangeKey;

  const now = new Date();
  const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

  let startObj: Date;
  let endObj: Date;

  if (range === 'custom') {
    const rawStart = typeof query.startDate === 'string' ? query.startDate.trim() : '';
    const rawEnd = typeof query.endDate === 'string' ? query.endDate.trim() : '';
    if (!rawStart || !rawEnd) {
      throw Object.assign(new Error('Custom date range requires both startDate and endDate (YYYY-MM-DD).'), {
        statusCode: 400,
      });
    }
    startObj = parseStrictUtcDate(rawStart, 'startDate');
    endObj = parseStrictUtcDate(rawEnd, 'endDate');
    if (startObj.getTime() > endObj.getTime()) {
      throw Object.assign(new Error('startDate must be less than or equal to endDate.'), { statusCode: 400 });
    }
    const spanDays = Math.round((endObj.getTime() - startObj.getTime()) / 86400000) + 1;
    if (spanDays > 730) {
      throw Object.assign(new Error('Custom date range cannot exceed 730 days.'), { statusCode: 400 });
    }
  } else if (range === '7d') {
    endObj = todayUtc;
    startObj = new Date(todayUtc.getTime() - 6 * 86400000);
  } else if (range === '30d') {
    endObj = todayUtc;
    startObj = new Date(todayUtc.getTime() - 29 * 86400000);
  } else if (range === '90d') {
    endObj = todayUtc;
    startObj = new Date(todayUtc.getTime() - 89 * 86400000);
  } else {
    // 12m -> last 12 calendar months including current month
    endObj = todayUtc;
    startObj = new Date(Date.UTC(todayUtc.getUTCFullYear(), todayUtc.getUTCMonth() - 11, 1));
  }

  const startDate = formatIsoDay(startObj);
  const endDate = formatIsoDay(endObj);
  const spanDays = Math.round((endObj.getTime() - startObj.getTime()) / 86400000) + 1;
  const granularity: AnalyticsGranularity = range === '12m' || spanDays > 95 ? 'month' : 'day';

  const buckets: { key: string; label: string }[] = [];
  if (granularity === 'day') {
    for (let t = startObj.getTime(); t <= endObj.getTime(); t += 86400000) {
      const iso = formatIsoDay(new Date(t));
      buckets.push({ key: iso, label: formatDayLabel(iso) });
    }
  } else {
    let curY = startObj.getUTCFullYear();
    let curM = startObj.getUTCMonth();
    const endY = endObj.getUTCFullYear();
    const endM = endObj.getUTCMonth();
    while (curY < endY || (curY === endY && curM <= endM)) {
      const isoMonth = `${curY}-${String(curM + 1).padStart(2, '0')}`;
      buckets.push({ key: isoMonth, label: formatMonthLabel(isoMonth) });
      curM += 1;
      if (curM > 11) {
        curM = 0;
        curY += 1;
      }
    }
  }

  return {
    range,
    granularity,
    startDate,
    endDate,
    startSql: `${startDate} 00:00:00`,
    endSql: `${endDate} 23:59:59`,
    buckets,
  };
}

function sqlBucketExpr(columnExpr: string, granularity: AnalyticsGranularity): string {
  if (db.engine === 'mysql') {
    return granularity === 'month'
      ? `DATE_FORMAT(${columnExpr}, '%Y-%m')`
      : `DATE_FORMAT(${columnExpr}, '%Y-%m-%d')`;
  }
  return granularity === 'month'
    ? `strftime('%Y-%m', ${columnExpr})`
    : `strftime('%Y-%m-%d', ${columnExpr})`;
}

function toInt(val: unknown): number {
  const n = Number(val || 0);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

function computePercentages(items: { key: string; amountRwf: number }[]): Map<string, number> {
  const total = items.reduce((sum, i) => sum + Math.max(0, i.amountRwf), 0);
  const map = new Map<string, number>();
  if (total <= 0) {
    for (const i of items) map.set(i.key, 0);
    return map;
  }
  for (const i of items) {
    const pct = Math.round((Math.max(0, i.amountRwf) / total) * 1000) / 10;
    map.set(i.key, pct);
  }
  return map;
}

function isPositiveTaskAdjustmentTx(txType: string): boolean {
  return ['TASK_EARNING_APPROVED', 'REFERRAL_COMMISSION'].includes(txType);
}

// ============================================================================
// ADMIN ANALYTICS AGGREGATOR
// ============================================================================

export async function getAdminAnalyticsOverview(
  win: ResolvedDateWindow,
  lang: ServerLanguage = MARKET_CONFIG.defaultLanguage
) {
  const nowSql = toSqlDateTime();
  const depTs = 'COALESCE(cd.paid_at, cd.verified_at, cd.created_at)';
  const payTs = 'COALESCE(mp.paid_at, mp.created_at)';
  const depBucket = sqlBucketExpr(depTs, win.granularity);
  const payBucket = sqlBucketExpr(payTs, win.granularity);
  const rewBucket = sqlBucketExpr('ra.approved_at', win.granularity);
  const wtxBucket = sqlBucketExpr('wt.created_at', win.granularity);
  const userBucket = sqlBucketExpr('u.created_at', win.granularity);
  const subBucket = sqlBucketExpr('s.starts_at', win.granularity);

  const nonPureClientFilter = `
    u.deleted_at IS NULL
    AND COALESCE(u.is_demo, 0) = 0
    AND EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id != 'ROLE_CLIENT')
  `;

  const [
    clientDepositAllRow,
    clientDepositRangeRow,
    platformRevAllRow,
    platformRevRangeRow,
    taskEarnAllRow,
    taskEarnRangeRow,
    walletLiabilityRow,
    completedWdrReqRow,
    settledBatchItemRow,
    pendingWdrRow,
    activeMembersRow,
    registeredMembersRow,
    kycVerifiedMembersRow,
    suspendedMembersRow,
    activeClientsRow,
    fundingSeriesRows,
    revenueSeriesRows,
    taskEarningsSeriesRows,
    cashFlowRows,
    memberRegSeriesRows,
    subActSeriesRows,
    taskMarketplaceRow,
    budgetRows,
    categoryRows,
    withdrawalStatusRows,
    payoutBatchesSummaryRow,
    marketingAcctRow,
  ] = await Promise.all([
    // 1. Verified client funding (ALL TIME — strictly SUCCESSFUL USD deposits on live clients)
    db.queryOne<any>(
      `SELECT COALESCE(SUM(cd.amount), 0) AS total_rwf, COUNT(*) AS tx_count
       FROM client_deposits cd
       JOIN external_clients ec ON cd.client_id = ec.id
       WHERE cd.status = 'SUCCESSFUL' AND COALESCE(ec.is_demo, 0) = 0 AND COALESCE(cd.currency, 'USD') = 'USD'`
    ),
    db.queryOne<any>(
      `SELECT COALESCE(SUM(cd.amount), 0) AS total_rwf, COUNT(*) AS tx_count
       FROM client_deposits cd
       JOIN external_clients ec ON cd.client_id = ec.id
       WHERE cd.status = 'SUCCESSFUL' AND COALESCE(ec.is_demo, 0) = 0 AND COALESCE(cd.currency, 'USD') = 'USD' AND ${depTs} >= ? AND ${depTs} <= ?`,
      [win.startSql, win.endSql]
    ),
    // 2. Verified platform revenue (ALL TIME — strictly SUCCESSFUL USD membership_payments on live users)
    db.queryOne<any>(
      `SELECT COALESCE(SUM(mp.amount), 0) AS total_rwf, COUNT(*) AS tx_count
       FROM membership_payments mp
       JOIN users u ON mp.user_id = u.id
       WHERE mp.status = 'SUCCESSFUL' AND COALESCE(u.is_demo, 0) = 0 AND COALESCE(mp.currency, 'USD') = 'USD'`
    ),
    db.queryOne<any>(
      `SELECT COALESCE(SUM(mp.amount), 0) AS total_rwf, COUNT(*) AS tx_count
       FROM membership_payments mp
       JOIN users u ON mp.user_id = u.id
       WHERE mp.status = 'SUCCESSFUL' AND COALESCE(u.is_demo, 0) = 0 AND COALESCE(mp.currency, 'USD') = 'USD' AND ${payTs} >= ? AND ${payTs} <= ?`,
      [win.startSql, win.endSql]
    ),
    // 3. Verified member task earnings (ALL TIME — live USD reward_approvals)
    db.queryOne<any>(
      `SELECT COALESCE(SUM(ra.amount), 0) AS total_rwf, COUNT(*) AS tx_count
       FROM reward_approvals ra
       JOIN tasks t ON ra.task_id = t.id
       WHERE COALESCE(t.is_demo, 0) = 0 AND COALESCE(t.currency, 'USD') = 'USD'`
    ),
    db.queryOne<any>(
      `SELECT COALESCE(SUM(ra.amount), 0) AS total_rwf, COUNT(*) AS tx_count
       FROM reward_approvals ra
       JOIN tasks t ON ra.task_id = t.id
       WHERE COALESCE(t.is_demo, 0) = 0 AND COALESCE(t.currency, 'USD') = 'USD' AND ra.approved_at >= ? AND ra.approved_at <= ?`,
      [win.startSql, win.endSql]
    ),
    // 4. Member wallet liabilities (USD operational wallets only — historical CDF/RWF segregated in walletCurrencyBreakdown)
    db.queryOne<any>(
      `SELECT
         COUNT(*) AS wallet_count,
         COALESCE(SUM(w.available_balance), 0) AS total_available,
         COALESCE(SUM(w.reserved_payout_balance), 0) AS total_reserved,
         COALESCE(SUM(w.promotional_balance), 0) AS total_promotional,
         COALESCE(SUM(w.pending_balance), 0) AS total_pending,
         COALESCE(SUM(w.approved_balance), 0) AS total_approved_lifetime,
         COALESCE(SUM(w.total_paid_earnings), 0) AS total_paid_earnings
       FROM wallets w
       JOIN users u ON w.user_id = u.id
       WHERE COALESCE(u.is_demo, 0) = 0 AND COALESCE(w.currency, 'USD') = 'USD'`
    ),
    // 5. Completed USD withdrawals vs settled Friday batches (live users only)
    db.queryOne<any>(
      `SELECT COALESCE(SUM(wr.amount), 0) AS total_rwf, COUNT(*) AS cnt
       FROM wallet_withdrawal_requests wr
       JOIN users u ON wr.user_id = u.id
       WHERE wr.status IN ('COMPLETED', 'REVERSAL_PENDING', 'REVERSAL_RECONCILIATION_REQUIRED') AND COALESCE(u.is_demo, 0) = 0 AND COALESCE(wr.currency, 'USD') = 'USD'`
    ),
    db.queryOne<any>(
      `SELECT COALESCE(SUM(pi.amount), 0) AS total_rwf, COUNT(*) AS cnt
       FROM payout_items pi
       JOIN users u ON pi.user_id = u.id
       WHERE pi.status = 'SETTLED' AND COALESCE(u.is_demo, 0) = 0 AND COALESCE(pi.currency, 'USD') = 'USD'
         AND NOT EXISTS (
           SELECT 1 FROM wallet_withdrawal_requests w
           WHERE w.user_id = pi.user_id
             AND (w.payout_item_id = pi.id OR ((w.payout_item_id IS NULL OR w.payout_item_id = '') AND w.payout_batch_id = pi.batch_id))
         )`
    ),
    // 6. Pending/in-flight USD withdrawal value (live users only)
    db.queryOne<any>(
      `SELECT COALESCE(SUM(wr.amount), 0) AS total_rwf, COUNT(*) AS cnt
       FROM wallet_withdrawal_requests wr
       JOIN users u ON wr.user_id = u.id
       WHERE COALESCE(u.is_demo, 0) = 0 AND COALESCE(wr.currency, 'USD') = 'USD' AND wr.status IN ('PENDING', 'APPROVED', 'PROCESSING', 'BATCHED', 'RECONCILIATION_REQUIRED')`
    ),
    // 7. Active paying members vs registered vs KYC vs suspended (live users only)
    db.queryOne<any>(
      `SELECT COUNT(DISTINCT s.user_id) AS cnt
       FROM subscriptions s
       JOIN users u ON s.user_id = u.id
       WHERE s.status = 'ACTIVE' AND s.expires_at > ? AND u.deleted_at IS NULL AND u.status = 'ACTIVE' AND COALESCE(u.is_demo, 0) = 0`,
      [nowSql]
    ),
    db.queryOne<any>(
      `SELECT COUNT(*) AS cnt FROM users u WHERE ${nonPureClientFilter}`
    ),
    db.queryOne<any>(
      `SELECT COUNT(*) AS cnt
       FROM users u
       JOIN user_kyc k ON u.id = k.user_id
       WHERE ${nonPureClientFilter} AND k.status = 'VERIFIED'`
    ),
    db.queryOne<any>(
      `SELECT COUNT(*) AS cnt
       FROM users u
       WHERE ${nonPureClientFilter} AND u.status = 'SUSPENDED'`
    ),
    // 8. Active external clients (live clients only)
    db.queryOne<any>(
      `SELECT COUNT(*) AS cnt
       FROM external_clients
       WHERE account_status = 'ACTIVE' AND verification_status = 'VERIFIED' AND COALESCE(is_demo, 0) = 0`
    ),
    // Time-series: Client verified USD deposits (live only)
    db.queryAll<any>(
      `SELECT ${depBucket} AS bucket, COALESCE(SUM(cd.amount), 0) AS total_rwf
       FROM client_deposits cd
       JOIN external_clients ec ON cd.client_id = ec.id
       WHERE cd.status = 'SUCCESSFUL' AND COALESCE(ec.is_demo, 0) = 0 AND COALESCE(cd.currency, 'USD') = 'USD' AND ${depTs} >= ? AND ${depTs} <= ?
       GROUP BY ${depBucket}`,
      [win.startSql, win.endSql]
    ),
    // Time-series: Platform USD membership revenue (live only)
    db.queryAll<any>(
      `SELECT ${payBucket} AS bucket, COALESCE(SUM(mp.amount), 0) AS total_rwf
       FROM membership_payments mp
       JOIN users u ON mp.user_id = u.id
       WHERE mp.status = 'SUCCESSFUL' AND COALESCE(u.is_demo, 0) = 0 AND COALESCE(mp.currency, 'USD') = 'USD' AND ${payTs} >= ? AND ${payTs} <= ?
       GROUP BY ${payBucket}`,
      [win.startSql, win.endSql]
    ),
    // Time-series: Verified USD member task earnings (live only)
    db.queryAll<any>(
      `SELECT ${rewBucket} AS bucket, COALESCE(SUM(ra.amount), 0) AS total_rwf
       FROM reward_approvals ra
       JOIN tasks t ON ra.task_id = t.id
       WHERE COALESCE(t.is_demo, 0) = 0 AND COALESCE(t.currency, 'USD') = 'USD' AND ra.approved_at >= ? AND ra.approved_at <= ?
       GROUP BY ${rewBucket}`,
      [win.startSql, win.endSql]
    ),
    // Wallet Cash-Flow aggregated per bucket & transaction_type (USD operational wallets only)
    db.queryAll<any>(
      `SELECT ${sqlBucketExpr('wt.created_at', win.granularity)} AS bucket,
              wt.transaction_type,
              wt.direction,
              wt.status,
              COUNT(*) AS tx_count,
              COALESCE(SUM(ABS(wt.amount)), 0) AS abs_sum_rwf,
              COALESCE(SUM(wt.balance_after - wt.balance_before), 0) AS net_avail_delta_rwf
       FROM wallet_transactions wt
       JOIN users u ON wt.user_id = u.id
       WHERE COALESCE(u.is_demo, 0) = 0 AND COALESCE(wt.currency, 'USD') = 'USD' AND wt.created_at >= ? AND wt.created_at <= ?
       GROUP BY ${sqlBucketExpr('wt.created_at', win.granularity)}, wt.transaction_type, wt.direction, wt.status`,
      [win.startSql, win.endSql]
    ),
    // Member Acquisition series: new registrations (live only)
    db.queryAll<any>(
      `SELECT ${userBucket} AS bucket, COUNT(*) AS cnt
       FROM users u
       WHERE ${nonPureClientFilter} AND u.created_at >= ? AND u.created_at <= ?
       GROUP BY ${userBucket}`,
      [win.startSql, win.endSql]
    ),
    // Member Acquisition series: activated paid subscriptions (live only)
    db.queryAll<any>(
      `SELECT ${subBucket} AS bucket, COUNT(*) AS cnt
       FROM subscriptions s
       JOIN users u ON s.user_id = u.id
       WHERE COALESCE(u.is_demo, 0) = 0 AND s.status IN ('ACTIVE', 'EXPIRED') AND s.starts_at IS NOT NULL
         AND s.starts_at >= ? AND s.starts_at <= ?
       GROUP BY ${subBucket}`,
      [win.startSql, win.endSql]
    ),
    // Task Marketplace counts (strictly USD operational tasks, excluding any demo records)
    db.queryOne<any>(
      `SELECT
         COUNT(*) AS total_tasks,
         SUM(CASE WHEN status IN ('PUBLISHED', 'IN_PROGRESS') THEN 1 ELSE 0 END) AS published_tasks,
         SUM(CASE WHEN status IN ('PUBLISHED', 'IN_PROGRESS') AND max_assignments > (COALESCE(active_assignments_count, 0) + COALESCE(completed_assignments_count, 0)) THEN 1 ELSE 0 END) AS available_slot_tasks,
         SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) AS completed_tasks,
         SUM(CASE WHEN funding_source_type = 'CLIENT' AND approval_status = 'PENDING_APPROVAL' THEN 1 ELSE 0 END) AS client_awaiting_approval,
         SUM(CASE WHEN status IN ('CANCELLED', 'REJECTED', 'SUSPENDED') THEN 1 ELSE 0 END) AS closed_or_suspended_tasks
       FROM tasks
       WHERE COALESCE(is_demo, 0) = 0 AND COALESCE(currency, 'USD') = 'USD'`
    ),
    // Task budgets grouped by funding_source_type (USD operational tasks only)
    db.queryAll<any>(
      `SELECT t.funding_source_type,
              COUNT(*) AS task_count,
              COALESCE(SUM(tb.total_allocated), 0) AS total_allocated,
              COALESCE(SUM(tb.disbursed_amount), 0) AS total_disbursed,
              COALESCE(SUM(tb.released_amount), 0) AS total_released,
              COALESCE(SUM(tb.refunded_amount), 0) AS total_refunded
       FROM tasks t
       LEFT JOIN task_budgets tb ON t.id = tb.task_id
       WHERE COALESCE(t.is_demo, 0) = 0 AND COALESCE(t.currency, 'USD') = 'USD'
       GROUP BY t.funding_source_type`
    ),
    // Top Task Categories (live USD tasks only)
    db.queryAll<any>(
      `SELECT tc.id, tc.name, tc.name_fr, tc.name_en,
              COUNT(CASE WHEN COALESCE(t.is_demo, 0) = 0 AND COALESCE(t.currency, 'USD') = 'USD' THEN t.id ELSE NULL END) AS total_tasks,
              SUM(CASE WHEN COALESCE(t.is_demo, 0) = 0 AND COALESCE(t.currency, 'USD') = 'USD' AND t.status IN ('PUBLISHED', 'IN_PROGRESS') THEN 1 ELSE 0 END) AS active_tasks,
              SUM(CASE WHEN COALESCE(t.is_demo, 0) = 0 AND COALESCE(t.currency, 'USD') = 'USD' AND t.status = 'COMPLETED' THEN 1 ELSE 0 END) AS completed_tasks,
              COALESCE(SUM(CASE WHEN COALESCE(t.is_demo, 0) = 0 AND COALESCE(t.currency, 'USD') = 'USD' THEN tb.disbursed_amount ELSE 0 END), 0) AS disbursed_rwf
       FROM task_categories tc
       LEFT JOIN tasks t ON tc.id = t.category_id
       LEFT JOIN task_budgets tb ON t.id = tb.task_id
       GROUP BY tc.id, tc.name, tc.name_fr, tc.name_en
       ORDER BY total_tasks DESC, disbursed_rwf DESC
       LIMIT 6`
    ),
    // Withdrawal Monitoring grouped by status (USD withdrawals only)
    db.queryAll<any>(
      `SELECT wr.status, COUNT(*) AS cnt, COALESCE(SUM(wr.amount), 0) AS amount_rwf
       FROM wallet_withdrawal_requests wr
       JOIN users u ON wr.user_id = u.id
       WHERE COALESCE(u.is_demo, 0) = 0 AND COALESCE(wr.currency, 'USD') = 'USD'
       GROUP BY wr.status`
    ),
    // Friday batch summary (USD operational batches)
    db.queryOne<any>(
      `SELECT
         COUNT(*) AS total_batches,
         SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) AS completed_batches,
         SUM(CASE WHEN status IN ('DRAFT', 'RECONCILILED', 'RECONCILED', 'FINANCE_APPROVED', 'PROCESSING') THEN 1 ELSE 0 END) AS open_batches
       FROM payout_batches
       WHERE COALESCE(currency, 'USD') = 'USD'`
    ),
    // Referral marketing budget (USD operational account; kept isolated from member wallets)
    db.queryOne<any>(
      `SELECT total_allocated, available_balance, reserved_balance, disbursed_balance
       FROM referral_marketing_accounts
       WHERE id = 'ref_mkt_usd' OR currency = 'USD'
       ORDER BY CASE WHEN id = 'ref_mkt_usd' THEN 0 ELSE 1 END
       LIMIT 1`
    ),
  ]);

  const [submissionsAwaitingQaRow, walletCurrencyBreakdown] = await Promise.all([
    db.queryOne<any>(
      `SELECT COUNT(*) AS cnt
       FROM task_submissions ts
       JOIN tasks t ON ts.task_id = t.id
       WHERE COALESCE(ts.is_demo, 0) = 0 AND COALESCE(t.is_demo, 0) = 0 AND ts.status IN ('SUBMITTED', 'UNDER_REVIEW')`
    ),
    db.queryAll<any>(
      `SELECT COALESCE(w.currency, 'USD') AS currency,
              COUNT(*) AS wallet_count,
              COALESCE(SUM(w.available_balance), 0) AS available_total,
              COALESCE(SUM(w.promotional_balance), 0) AS promotional_total,
              COALESCE(SUM(w.reserved_payout_balance), 0) AS reserved_total,
              COALESCE(SUM(w.total_paid_earnings), 0) AS paid_total
       FROM wallets w
       JOIN users u ON w.user_id = u.id
       WHERE COALESCE(u.is_demo, 0) = 0
       GROUP BY COALESCE(w.currency, 'USD')`
    ),
  ]);

  // Build financial performance series (zero-filled for every bucket)
  const fundingMap = new Map(fundingSeriesRows.map((r: any) => [String(r.bucket), toInt(r.total_rwf)]));
  const revMap = new Map(revenueSeriesRows.map((r: any) => [String(r.bucket), toInt(r.total_rwf)]));
  const earnMap = new Map(taskEarningsSeriesRows.map((r: any) => [String(r.bucket), toInt(r.total_rwf)]));

  const financialPerformanceSeries = win.buckets.map((b) => ({
    bucket: b.key,
    label: b.label,
    verifiedClientFundingRwf: fundingMap.get(b.key) || 0,
    verifiedPlatformRevenueRwf: revMap.get(b.key) || 0,
    verifiedMemberTaskEarningsRwf: earnMap.get(b.key) || 0,
  }));

  // Build Wallet Cash-Flow Grouped Series & Totals (strictly separating 4 categories)
  const cfBucketMap = new Map<
    string,
    {
      verifiedCreditsRwf: number;
      verifiedCreditsCount: number;
      completedWithdrawalsRwf: number;
      completedWithdrawalsCount: number;
      approvedAdjustmentsRwf: number;
      approvedAdjustmentsCount: number;
      promotionalCreditsRwf: number;
      promotionalCreditsCount: number;
    }
  >();

  for (const b of win.buckets) {
    cfBucketMap.set(b.key, {
      verifiedCreditsRwf: 0,
      verifiedCreditsCount: 0,
      completedWithdrawalsRwf: 0,
      completedWithdrawalsCount: 0,
      approvedAdjustmentsRwf: 0,
      approvedAdjustmentsCount: 0,
      promotionalCreditsRwf: 0,
      promotionalCreditsCount: 0,
    });
  }

  const cfTotals = {
    verifiedCredits: { amountRwf: 0, txCount: 0 },
    completedWithdrawals: { amountRwf: 0, txCount: 0 },
    approvedAdjustments: { amountRwf: 0, netDeltaRwf: 0, txCount: 0 },
    promotionalCredits: { amountRwf: 0, txCount: 0 },
  };

  for (const row of cashFlowRows) {
    const bKey = String(row.bucket);
    const tType = String(row.transaction_type || '');
    const tStatus = String(row.status || 'COMPLETED');
    const dir = String(row.direction || '');
    const count = toInt(row.tx_count);
    const absSum = toInt(row.abs_sum_rwf);
    const netDelta = toInt(row.net_avail_delta_rwf);
    const entry = cfBucketMap.get(bKey);

    if (isPositiveTaskAdjustmentTx(tType) && tStatus === 'COMPLETED' && dir === 'CREDIT') {
      cfTotals.verifiedCredits.amountRwf += absSum;
      cfTotals.verifiedCredits.txCount += count;
      if (entry) {
        entry.verifiedCreditsRwf += absSum;
        entry.verifiedCreditsCount += count;
      }
    } else if (tType === 'PAYOUT_DISBURSED' && tStatus === 'COMPLETED') {
      cfTotals.completedWithdrawals.amountRwf += absSum;
      cfTotals.completedWithdrawals.txCount += count;
      if (entry) {
        entry.completedWithdrawalsRwf += absSum;
        entry.completedWithdrawalsCount += count;
      }
    } else if (
      [
        'REFUND_CREDIT',
        'PAYMENT_CORRECTION_CREDIT',
        'VERIFIED_EXTERNAL_FUNDING',
        'OTHER_AUTHORIZED_CREDIT',
        'MANUAL_DEBIT',
        'CORRECTION_ADJUSTMENT',
        'COMPENSATING_REVERSAL',
        'PAYOUT_FAILED_RELEASE',
      ].includes(tType)
    ) {
      cfTotals.approvedAdjustments.amountRwf += absSum;
      cfTotals.approvedAdjustments.netDeltaRwf += netDelta;
      cfTotals.approvedAdjustments.txCount += count;
      if (entry) {
        entry.approvedAdjustmentsRwf += absSum;
        entry.approvedAdjustmentsCount += count;
      }
    } else if (['PROMOTIONAL_CREDIT', 'PROMOTIONAL_DEBIT'].includes(tType) && tStatus === 'COMPLETED') {
      cfTotals.promotionalCredits.amountRwf += absSum;
      cfTotals.promotionalCredits.txCount += count;
      if (entry) {
        entry.promotionalCreditsRwf += absSum;
        entry.promotionalCreditsCount += count;
      }
    }
  }

  const walletCashFlowSeries = win.buckets.map((b) => {
    const v = cfBucketMap.get(b.key)!;
    return {
      bucket: b.key,
      label: b.label,
      ...v,
    };
  });

  // Wallet Distribution Donut (mutually exclusive & reconciled to wallets table)
  const availWallet = toInt(walletLiabilityRow?.total_available);
  const reservedWallet = toInt(walletLiabilityRow?.total_reserved);
  const promoWallet = toInt(walletLiabilityRow?.total_promotional);
  const pendingWallet = toInt(walletLiabilityRow?.total_pending);
  const totalWalletLiabilityRwf = availWallet + reservedWallet + promoWallet + pendingWallet;

  const distRaw = [
    { key: 'AVAILABLE', label: 'Available Balances', amountRwf: availWallet, color: '#10b981' },
    { key: 'RESERVED_WITHDRAWAL', label: 'Reserved Withdrawals', amountRwf: reservedWallet, color: '#38bdf8' },
    { key: 'PROMOTIONAL', label: 'Promotional Credits', amountRwf: promoWallet, color: '#d6b36a' },
    { key: 'PENDING_QA', label: 'Pending QA Earnings', amountRwf: pendingWallet, color: '#a855f7' },
  ];
  const distPctMap = computePercentages(distRaw);
  const walletDistribution = {
    totalRwf: totalWalletLiabilityRwf,
    withdrawableLiabilitiesRwf: availWallet + reservedWallet,
    walletCount: toInt(walletLiabilityRow?.wallet_count),
    segments: distRaw.map((s) => ({
      ...s,
      percentage: distPctMap.get(s.key) || 0,
    })),
  };

  // Member Acquisition Graph
  const regMap = new Map(memberRegSeriesRows.map((r: any) => [String(r.bucket), toInt(r.cnt)]));
  const subMap = new Map(subActSeriesRows.map((r: any) => [String(r.bucket), toInt(r.cnt)]));
  const memberAcquisitionSeries = win.buckets.map((b) => ({
    bucket: b.key,
    label: b.label,
    newRegistrations: regMap.get(b.key) || 0,
    activatedPaidSubscriptions: subMap.get(b.key) || 0,
  }));

  const memberAcquisitionSummary = {
    totalRegisteredMembers: toInt(registeredMembersRow?.cnt),
    activePayingMembers: toInt(activeMembersRow?.cnt),
    kycApprovedMembers: toInt(kycVerifiedMembersRow?.cnt),
    suspendedMembers: toInt(suspendedMembersRow?.cnt),
    periodRegistrations: memberAcquisitionSeries.reduce((s, d) => s + d.newRegistrations, 0),
    periodSubscriptionsActivated: memberAcquisitionSeries.reduce((s, d) => s + d.activatedPaidSubscriptions, 0),
  };

  // Task Marketplace & Budget Breakdown
  let companyBudget = { taskCount: 0, allocatedRwf: 0, disbursedRwf: 0, remainingRwf: 0, releasedOrRefundedRwf: 0 };
  let clientBudget = { taskCount: 0, allocatedRwf: 0, disbursedRwf: 0, remainingRwf: 0, releasedOrRefundedRwf: 0 };
  for (const br of budgetRows) {
    const alloc = toInt(br.total_allocated);
    const disb = toInt(br.total_disbursed);
    const relRef = toInt(br.total_released) + toInt(br.total_refunded);
    const rem = Math.max(0, alloc - disb - relRef);
    const target = String(br.funding_source_type || 'COMPANY') === 'CLIENT' ? clientBudget : companyBudget;
    target.taskCount += toInt(br.task_count);
    target.allocatedRwf += alloc;
    target.disbursedRwf += disb;
    target.releasedOrRefundedRwf += relRef;
    target.remainingRwf += rem;
  }

  const taskMarketplace = {
    totalTasks: toInt(taskMarketplaceRow?.total_tasks),
    tasksPublished: toInt(taskMarketplaceRow?.published_tasks),
    tasksWithAvailableSlots: toInt(taskMarketplaceRow?.available_slot_tasks),
    tasksCompleted: toInt(taskMarketplaceRow?.completed_tasks),
    clientTasksAwaitingApproval: toInt(taskMarketplaceRow?.client_awaiting_approval),
    submissionsAwaitingQaReview: toInt(submissionsAwaitingQaRow?.cnt),
    closedOrSuspendedTasks: toInt(taskMarketplaceRow?.closed_or_suspended_tasks),
    budgets: {
      totalAllocatedRwf: companyBudget.allocatedRwf + clientBudget.allocatedRwf,
      totalDisbursedRwf: companyBudget.disbursedRwf + clientBudget.disbursedRwf,
      totalRemainingRwf: companyBudget.remainingRwf + clientBudget.remainingRwf,
      totalReleasedOrRefundedRwf: companyBudget.releasedOrRefundedRwf + clientBudget.releasedOrRefundedRwf,
      company: companyBudget,
      client: clientBudget,
    },
    categories: categoryRows.map((c: any) => ({
      id: c.id,
      name: lang === 'en' ? c.name_en || c.name_fr || c.name : c.name_fr || c.name_en || c.name,
      totalTasks: toInt(c.total_tasks),
      activeTasks: toInt(c.active_tasks),
      completedTasks: toInt(c.completed_tasks),
      disbursedRwf: toInt(c.disbursed_rwf),
    })),
  };

  // Withdrawal Monitoring aligned cleanly to exact backend statuses
  const statusMap = new Map<string, { count: number; amountRwf: number }>();
  for (const row of withdrawalStatusRows) {
    statusMap.set(String(row.status), { count: toInt(row.cnt), amountRwf: toInt(row.amount_rwf) });
  }
  const getSt = (s: string) => statusMap.get(s) || { count: 0, amountRwf: 0 };

  const processingCombined = {
    count: getSt('PROCESSING').count + getSt('BATCHED').count,
    amountRwf: getSt('PROCESSING').amountRwf + getSt('BATCHED').amountRwf,
  };

  const completedRequests = {
    count:
      getSt('COMPLETED').count +
      getSt('REVERSAL_PENDING').count +
      getSt('REVERSAL_RECONCILIATION_REQUIRED').count,
    amountRwf:
      getSt('COMPLETED').amountRwf +
      getSt('REVERSAL_PENDING').amountRwf +
      getSt('REVERSAL_RECONCILIATION_REQUIRED').amountRwf,
  };
  const settledBatchItems = {
    count: toInt(settledBatchItemRow?.cnt),
    amountRwf: toInt(settledBatchItemRow?.total_rwf),
  };

  const withdrawalMonitoring = {
    statuses: [
      { status: 'PENDING', label: 'Pending Review', ...getSt('PENDING'), color: '#d6b36a' },
      { status: 'APPROVED', label: 'Approved (Awaiting Payout)', ...getSt('APPROVED'), color: '#38bdf8' },
      { status: 'PROCESSING', label: 'Processing / Batched', ...processingCombined, color: '#6366f1' },
      { status: 'RECONCILIATION_REQUIRED', label: 'Reconciliation Required', ...getSt('RECONCILIATION_REQUIRED'), color: '#f59e0b' },
      { status: 'REVERSAL_PENDING', label: 'Reversal Pending Verification', ...getSt('REVERSAL_PENDING'), color: '#a855f7' },
      { status: 'REVERSAL_RECONCILIATION_REQUIRED', label: 'Reversal Reconciliation Required', ...getSt('REVERSAL_RECONCILIATION_REQUIRED'), color: '#f97316' },
      { status: 'COMPLETED', label: 'Completed Withdrawals', ...getSt('COMPLETED'), color: '#10b981' },
      { status: 'REVERSED', label: 'Reversed Payouts', ...getSt('REVERSED'), color: '#c084fc' },
      { status: 'FAILED', label: 'Failed Withdrawals', ...getSt('FAILED'), color: '#ef4444' },
      { status: 'REJECTED', label: 'Rejected Requests', ...getSt('REJECTED'), color: '#94a3b8' },
      { status: 'CANCELLED', label: 'Cancelled by Member', ...getSt('CANCELLED'), color: '#64748b' },
    ],
    pendingValueRwf: toInt(pendingWdrRow?.total_rwf),
    pendingCount: toInt(pendingWdrRow?.cnt),
    completedRequestWithdrawalsRwf: completedRequests.amountRwf,
    completedBatchPayoutsRwf: settledBatchItems.amountRwf,
    totalHistoricalDisbursedRwf: toInt(walletLiabilityRow?.total_paid_earnings),
    fridayBatches: {
      totalBatches: toInt(payoutBatchesSummaryRow?.total_batches),
      completedBatches: toInt(payoutBatchesSummaryRow?.completed_batches),
      openBatches: toInt(payoutBatchesSummaryRow?.open_batches),
    },
  };

  const kpis = {
    totalVerifiedClientFundingRwf: toInt(clientDepositAllRow?.total_rwf),
    periodVerifiedClientFundingRwf: toInt(clientDepositRangeRow?.total_rwf),
    totalVerifiedPlatformRevenueRwf: toInt(platformRevAllRow?.total_rwf),
    periodVerifiedPlatformRevenueRwf: toInt(platformRevRangeRow?.total_rwf),
    totalVerifiedMemberTaskEarningsRwf: toInt(taskEarnAllRow?.total_rwf),
    periodVerifiedMemberTaskEarningsRwf: toInt(taskEarnRangeRow?.total_rwf),
    totalMemberWalletLiabilitiesRwf: totalWalletLiabilityRwf,
    withdrawableWalletLiabilitiesRwf: availWallet + reservedWallet,
    totalCompletedWithdrawalsRwf: toInt(walletLiabilityRow?.total_paid_earnings),
    pendingWithdrawalValueRwf: toInt(pendingWdrRow?.total_rwf),
    pendingWithdrawalCount: toInt(pendingWdrRow?.cnt),
    activeMembersCount: toInt(activeMembersRow?.cnt),
    totalRegisteredMembersCount: toInt(registeredMembersRow?.cnt),
    activeExternalClientsCount: toInt(activeClientsRow?.cnt),
    marketingBudgetAvailableRwf: toInt(marketingAcctRow?.available_balance),
    marketingBudgetDisbursedRwf: toInt(marketingAcctRow?.disbursed_balance),
  };

  const effectiveReportCurrency = MARKET_CONFIG.primaryCurrency;

  return {
    scope: 'ADMIN',
    currency: effectiveReportCurrency,
    primaryLaunchCurrency: effectiveReportCurrency,
    operationalCurrency: effectiveReportCurrency,
    walletCurrencyBreakdown: walletCurrencyBreakdown.map((w: any) => {
      const cur = String(w.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase();
      return {
        currency: cur,
        isLegacyReadOnly: cur !== MARKET_CONFIG.primaryCurrency,
        walletCount: toInt(w.wallet_count),
        availableTotal: toInt(w.available_total),
        reservedTotal: toInt(w.reserved_total),
        totalAvailable: toInt(w.available_total),
        totalPromotional: toInt(w.promotional_total),
        totalReserved: toInt(w.reserved_total),
        totalPaid: toInt(w.paid_total),
      };
    }),
    range: win.range,
    granularity: win.granularity,
    startDate: win.startDate,
    endDate: win.endDate,
    generatedAt: new Date().toISOString(),
    kpis,
    financialPerformanceSeries,
    walletCashFlowSeries,
    walletCashFlowTotals: cfTotals,
    walletDistribution,
    memberAcquisitionSeries,
    memberAcquisitionSummary,
    taskMarketplace,
    withdrawalMonitoring,
  };
}

// ============================================================================
// MEMBER PERSONAL ANALYTICS AGGREGATOR (STRICTLY AUTHENTICATED req.user.id)
// ============================================================================

export async function getMemberAnalyticsOverview(userId: string, win: ResolvedDateWindow) {
  const userFlag = await db.queryOne<any>('SELECT is_demo FROM users WHERE id = ?', [userId]);
  if (Number(userFlag?.is_demo) === 1) {
    throw Object.assign(new Error('Demo accounts have been permanently disabled on AURUM.'), { statusCode: 403 });
  }

  const wallet = await db.queryOne<any>('SELECT * FROM wallets WHERE user_id = ?', [userId]);
  if (!wallet) {
    throw Object.assign(new Error('Member wallet record not found.'), { statusCode: 404 });
  }
  const walletCurrency = String(wallet.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() || MARKET_CONFIG.primaryCurrency;

  const txBucket = sqlBucketExpr('created_at', win.granularity);
  const refBucket = sqlBucketExpr('COALESCE(paid_at, updated_at)', win.granularity);
  const monthlyBucket = sqlBucketExpr('created_at', 'month');
  const monthlyRefBucket = sqlBucketExpr('COALESCE(paid_at, updated_at)', 'month');

  // Last 12 months window for monthly earnings trend summary
  const now = new Date();
  const twelveMonthsStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1));
  const twelveMonthsStartSql = `${formatIsoDay(twelveMonthsStart)} 00:00:00`;
  const twelveMonthBuckets: { key: string; label: string }[] = [];
  let cy = twelveMonthsStart.getUTCFullYear();
  let cm = twelveMonthsStart.getUTCMonth();
  const ey = now.getUTCFullYear();
  const em = now.getUTCMonth();
  while (cy < ey || (cy === ey && cm <= em)) {
    const key = `${cy}-${String(cm + 1).padStart(2, '0')}`;
    twelveMonthBuckets.push({ key, label: formatMonthLabel(key) });
    cm += 1;
    if (cm > 11) {
      cm = 0;
      cy += 1;
    }
  }

  const [
    rangeTxRows,
    allRefPaidRows,
    rangeRefPaidRows,
    monthlyTxRows,
    monthlyRefRows,
    membershipFeeRow,
    assignmentStatsRow,
    submissionStatsRow,
    referralCountRow,
    allRefWalletCountRow,
  ] = await Promise.all([
    db.queryAll<any>(
      `SELECT ${txBucket} AS bucket,
              transaction_type,
              transaction_category,
              direction,
              status,
              COUNT(*) AS tx_count,
              COALESCE(SUM(ABS(amount)), 0) AS abs_sum_rwf,
              COALESCE(SUM(balance_after - balance_before), 0) AS net_avail_delta_rwf
       FROM wallet_transactions
       WHERE user_id = ? AND COALESCE(currency, 'USD') = ? AND created_at >= ? AND created_at <= ?
       GROUP BY ${txBucket}, transaction_type, transaction_category, direction, status`,
      [userId, walletCurrency, win.startSql, win.endSql]
    ),
    db.queryOne<any>(
      `SELECT COALESCE(SUM(amount), 0) AS total_rwf, COUNT(*) AS cnt
       FROM referral_rewards WHERE referrer_user_id = ? AND status = 'PAID' AND COALESCE(currency, 'USD') = ?`,
      [userId, walletCurrency]
    ),
    db.queryAll<any>(
      `SELECT ${refBucket} AS bucket, COALESCE(SUM(amount), 0) AS total_rwf, COUNT(*) AS cnt
       FROM referral_rewards
       WHERE referrer_user_id = ? AND status = 'PAID' AND COALESCE(currency, 'USD') = ?
         AND COALESCE(paid_at, updated_at) >= ? AND COALESCE(paid_at, updated_at) <= ?
       GROUP BY ${refBucket}`,
      [userId, walletCurrency, win.startSql, win.endSql]
    ),
    db.queryAll<any>(
      `SELECT ${monthlyBucket} AS bucket,
              transaction_type,
              COALESCE(SUM(ABS(amount)), 0) AS abs_sum_rwf
       FROM wallet_transactions
       WHERE user_id = ? AND status = 'COMPLETED' AND COALESCE(currency, 'USD') = ?
         AND transaction_type IN ('TASK_EARNING_APPROVED', 'REFERRAL_COMMISSION')
         AND created_at >= ?
       GROUP BY ${monthlyBucket}, transaction_type`,
      [userId, walletCurrency, twelveMonthsStartSql]
    ),
    db.queryAll<any>(
      `SELECT ${monthlyRefBucket} AS bucket, COALESCE(SUM(amount), 0) AS total_rwf
       FROM referral_rewards
       WHERE referrer_user_id = ? AND status = 'PAID' AND COALESCE(currency, 'USD') = ?
         AND COALESCE(paid_at, updated_at) >= ?
       GROUP BY ${monthlyRefBucket}`,
      [userId, walletCurrency, twelveMonthsStartSql]
    ),
    db.queryOne<any>(
      `SELECT COALESCE(SUM(amount), 0) AS total_rwf, COUNT(*) AS cnt
       FROM membership_payments WHERE user_id = ? AND status = 'SUCCESSFUL' AND COALESCE(currency, 'USD') = ?`,
      [userId, MARKET_CONFIG.primaryCurrency]
    ),
    db.queryOne<any>(
      `SELECT
         COUNT(*) AS total_assignments,
         SUM(CASE WHEN status IN ('IN_PROGRESS', 'ASSIGNED') THEN 1 ELSE 0 END) AS active_count,
         SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) AS completed_count
       FROM task_assignments WHERE user_id = ? AND COALESCE(is_demo, 0) = 0`,
      [userId]
    ),
    db.queryOne<any>(
      `SELECT
         COUNT(*) AS total_submissions,
         SUM(CASE WHEN status = 'APPROVED' THEN 1 ELSE 0 END) AS approved_count,
         SUM(CASE WHEN status IN ('SUBMITTED', 'UNDER_REVIEW') THEN 1 ELSE 0 END) AS pending_count,
         SUM(CASE WHEN status IN ('REJECTED', 'REVISION_REQUESTED') THEN 1 ELSE 0 END) AS rejected_count
       FROM task_submissions WHERE user_id = ? AND COALESCE(is_demo, 0) = 0`,
      [userId]
    ),
    db.queryOne<any>(
      `SELECT COUNT(*) AS total_referrals,
              SUM(CASE WHEN status = 'PAID' THEN 1 ELSE 0 END) AS paid_referrals
       FROM referrals WHERE referrer_user_id = ?`,
      [userId]
    ),
    db.queryOne<any>(
      `SELECT COALESCE(SUM(ABS(amount)), 0) AS total_rwf
       FROM wallet_transactions
       WHERE user_id = ? AND COALESCE(currency, 'USD') = ? AND transaction_type = 'REFERRAL_COMMISSION' AND status = 'COMPLETED'`,
      [userId, walletCurrency]
    ),
  ]);

  const hasWalletRefCommission = toInt(allRefWalletCountRow?.total_rwf) > 0;
  const totalReferralCommissionsRwf = hasWalletRefCommission
    ? toInt(allRefWalletCountRow?.total_rwf)
    : toInt(allRefPaidRows?.total_rwf);

  // Build Earnings Series & Wallet Activity Series
  const activityMap = new Map<
    string,
    {
      taskRewardsRwf: number;
      referralCommissionsRwf: number;
      creditsRwf: number;
      creditsCount: number;
      completedWithdrawalsRwf: number;
      completedWithdrawalsCount: number;
      reversalsRwf: number;
      reversalsCount: number;
      refundsRwf: number;
      refundsCount: number;
      adjustmentsRwf: number;
      adjustmentsCount: number;
      promotionalCreditsRwf: number;
      promotionalCreditsCount: number;
    }
  >();

  for (const b of win.buckets) {
    activityMap.set(b.key, {
      taskRewardsRwf: 0,
      referralCommissionsRwf: 0,
      creditsRwf: 0,
      creditsCount: 0,
      completedWithdrawalsRwf: 0,
      completedWithdrawalsCount: 0,
      reversalsRwf: 0,
      reversalsCount: 0,
      refundsRwf: 0,
      refundsCount: 0,
      adjustmentsRwf: 0,
      adjustmentsCount: 0,
      promotionalCreditsRwf: 0,
      promotionalCreditsCount: 0,
    });
  }

  const activityTotals = {
    credits: { amountRwf: 0, txCount: 0 },
    completedWithdrawals: { amountRwf: 0, txCount: 0 },
    reversals: { amountRwf: 0, txCount: 0 },
    refunds: { amountRwf: 0, txCount: 0 },
    adjustments: { amountRwf: 0, netDeltaRwf: 0, txCount: 0 },
    promotionalCredits: { amountRwf: 0, txCount: 0 },
  };

  for (const row of rangeTxRows) {
    const bKey = String(row.bucket);
    const tType = String(row.transaction_type || '');
    const tCat = String(row.transaction_category || '');
    const tStatus = String(row.status || 'COMPLETED');
    const dir = String(row.direction || '');
    const cnt = toInt(row.tx_count);
    const absSum = toInt(row.abs_sum_rwf);
    const netDelta = toInt(row.net_avail_delta_rwf);
    const target = activityMap.get(bKey);

    if (tType === 'TASK_EARNING_APPROVED' && tStatus === 'COMPLETED') {
      activityTotals.credits.amountRwf += absSum;
      activityTotals.credits.txCount += cnt;
      if (target) {
        target.taskRewardsRwf += absSum;
        target.creditsRwf += absSum;
        target.creditsCount += cnt;
      }
    } else if ((tType === 'REFERRAL_COMMISSION' || tCat === 'REFERRAL_COMMISSION') && tStatus === 'COMPLETED') {
      activityTotals.credits.amountRwf += absSum;
      activityTotals.credits.txCount += cnt;
      if (target) {
        target.referralCommissionsRwf += absSum;
        target.creditsRwf += absSum;
        target.creditsCount += cnt;
      }
    } else if (tType === 'PAYOUT_DISBURSED' && tStatus === 'COMPLETED') {
      activityTotals.completedWithdrawals.amountRwf += absSum;
      activityTotals.completedWithdrawals.txCount += cnt;
      if (target) {
        target.completedWithdrawalsRwf += absSum;
        target.completedWithdrawalsCount += cnt;
      }
    } else if (tType === 'COMPENSATING_REVERSAL' || tType === 'PAYOUT_FAILED_RELEASE') {
      activityTotals.reversals.amountRwf += absSum;
      activityTotals.reversals.txCount += cnt;
      if (target) {
        target.reversalsRwf += absSum;
        target.reversalsCount += cnt;
      }
    } else if (tType === 'REFUND_CREDIT' || tCat === 'REFUND') {
      activityTotals.refunds.amountRwf += absSum;
      activityTotals.refunds.txCount += cnt;
      if (target) {
        target.refundsRwf += absSum;
        target.refundsCount += cnt;
      }
    } else if (
      ['PAYMENT_CORRECTION_CREDIT', 'VERIFIED_EXTERNAL_FUNDING', 'OTHER_AUTHORIZED_CREDIT', 'MANUAL_DEBIT', 'CORRECTION_ADJUSTMENT'].includes(
        tType
      )
    ) {
      activityTotals.adjustments.amountRwf += absSum;
      activityTotals.adjustments.netDeltaRwf += netDelta;
      activityTotals.adjustments.txCount += cnt;
      if (target) {
        target.adjustmentsRwf += absSum;
        target.adjustmentsCount += cnt;
      }
    } else if (tType === 'PROMOTIONAL_CREDIT' && tStatus === 'COMPLETED') {
      activityTotals.promotionalCredits.amountRwf += absSum;
      activityTotals.promotionalCredits.txCount += cnt;
      if (target) {
        target.promotionalCreditsRwf += absSum;
        target.promotionalCreditsCount += cnt;
      }
    } else if (dir === 'CREDIT' && tStatus === 'COMPLETED' && tType === 'WITHDRAWAL_RESERVED') {
      // ignore internal reserve moves in credits
    }
  }

  // Merge marketing-budget settled referral bonuses if not already posted via wallet_transactions
  if (!hasWalletRefCommission) {
    for (const rr of rangeRefPaidRows) {
      const target = activityMap.get(String(rr.bucket));
      if (target) {
        target.referralCommissionsRwf += toInt(rr.total_rwf);
      }
    }
  }

  const earningsSeries = win.buckets.map((b) => {
    const d = activityMap.get(b.key)!;
    return {
      bucket: b.key,
      label: b.label,
      taskRewardsRwf: d.taskRewardsRwf,
      referralCommissionsRwf: d.referralCommissionsRwf,
      totalEarnedRwf: d.taskRewardsRwf + d.referralCommissionsRwf,
    };
  });

  const walletActivitySeries = win.buckets.map((b) => {
    const d = activityMap.get(b.key)!;
    return {
      bucket: b.key,
      label: b.label,
      creditsRwf: d.creditsRwf,
      creditsCount: d.creditsCount,
      completedWithdrawalsRwf: d.completedWithdrawalsRwf,
      completedWithdrawalsCount: d.completedWithdrawalsCount,
      reversalsRwf: d.reversalsRwf,
      reversalsCount: d.reversalsCount,
      refundsRwf: d.refundsRwf,
      refundsCount: d.refundsCount,
      adjustmentsRwf: d.adjustmentsRwf,
      adjustmentsCount: d.adjustmentsCount,
      promotionalCreditsRwf: d.promotionalCreditsRwf,
      promotionalCreditsCount: d.promotionalCreditsCount,
    };
  });

  // Personal Wallet Distribution (reconciled to wallets row)
  const availBal = toInt(wallet.available_balance);
  const reservedBal = toInt(wallet.reserved_payout_balance);
  const pendingBal = toInt(wallet.pending_balance);
  const promoBal = toInt(wallet.promotional_balance);
  const totalDistRwf = availBal + reservedBal + pendingBal + promoBal;
  const distRaw = [
    { key: 'AVAILABLE', label: 'Available Balance', amountRwf: availBal, color: '#10b981' },
    { key: 'RESERVED_WITHDRAWAL', label: 'Reserved Withdrawal', amountRwf: reservedBal, color: '#38bdf8' },
    { key: 'PENDING_QA', label: 'Pending QA Review', amountRwf: pendingBal, color: '#a855f7' },
    { key: 'PROMOTIONAL', label: 'Promotional Credits', amountRwf: promoBal, color: '#d6b36a' },
  ];
  const distPct = computePercentages(distRaw);
  const walletDistribution = {
    totalRwf: totalDistRwf,
    segments: distRaw.map((s) => ({
      ...s,
      percentage: distPct.get(s.key) || 0,
    })),
  };

  // Monthly Earnings Trend (12 months)
  const monthTaskMap = new Map<string, number>();
  const monthRefMap = new Map<string, number>();
  for (const r of monthlyTxRows) {
    const k = String(r.bucket);
    if (r.transaction_type === 'TASK_EARNING_APPROVED') {
      monthTaskMap.set(k, (monthTaskMap.get(k) || 0) + toInt(r.abs_sum_rwf));
    } else if (r.transaction_type === 'REFERRAL_COMMISSION') {
      monthRefMap.set(k, (monthRefMap.get(k) || 0) + toInt(r.abs_sum_rwf));
    }
  }
  if (!hasWalletRefCommission) {
    for (const rr of monthlyRefRows) {
      const k = String(rr.bucket);
      monthRefMap.set(k, (monthRefMap.get(k) || 0) + toInt(rr.total_rwf));
    }
  }
  const monthlyEarningsSeries = twelveMonthBuckets.map((b) => {
    const tRwf = monthTaskMap.get(b.key) || 0;
    const rRwf = monthRefMap.get(b.key) || 0;
    return {
      bucket: b.key,
      label: b.label,
      taskRewardsRwf: tRwf,
      referralCommissionsRwf: rRwf,
      totalEarnedRwf: tRwf + rRwf,
    };
  });

  return {
    scope: 'MEMBER',
    userId,
    currency: walletCurrency,
    isLegacyNonUsdWallet: walletCurrency !== MARKET_CONFIG.primaryCurrency,
    range: win.range,
    granularity: win.granularity,
    startDate: win.startDate,
    endDate: win.endDate,
    generatedAt: new Date().toISOString(),
    kpis: {
      availableBalanceRwf: availBal,
      pendingEarningsRwf: pendingBal,
      reservedForWithdrawalRwf: reservedBal,
      approvedLifetimeEarningsRwf: toInt(wallet.approved_balance) + totalReferralCommissionsRwf,
      approvedTaskEarningsRwf: toInt(wallet.approved_balance),
      referralCommissionsRwf: totalReferralCommissionsRwf,
      totalWithdrawnRwf: toInt(wallet.total_paid_earnings),
      promotionalCreditsBalanceRwf: promoBal,
      membershipPaymentsTotalRwf: toInt(membershipFeeRow?.total_rwf),
    },
    earningsSeries,
    walletActivitySeries,
    walletActivityTotals: activityTotals,
    walletDistribution,
    monthlyEarningsSeries,
    activitySummary: {
      totalAssignments: toInt(assignmentStatsRow?.total_assignments),
      activeAssignments: toInt(assignmentStatsRow?.active_count),
      completedAssignments: toInt(assignmentStatsRow?.completed_count),
      totalSubmissions: toInt(submissionStatsRow?.total_submissions),
      approvedSubmissions: toInt(submissionStatsRow?.approved_count),
      pendingSubmissions: toInt(submissionStatsRow?.pending_count),
      rejectedSubmissions: toInt(submissionStatsRow?.rejected_count),
      totalReferrals: toInt(referralCountRow?.total_referrals),
      paidReferrals: toInt(referralCountRow?.paid_referrals),
    },
  };
}

// ============================================================================
// CLIENT ANALYTICS AGGREGATOR (STRICTLY AUTHENTICATED EXTERNAL CLIENT)
// ============================================================================

export async function getClientAnalyticsOverview(
  clientId: string,
  win: ResolvedDateWindow,
  lang: ServerLanguage = MARKET_CONFIG.defaultLanguage
) {
  const client = await db.queryOne<any>('SELECT * FROM external_clients WHERE id = ?', [clientId]);
  if (!client) {
    throw Object.assign(new Error('External client profile not found.'), { statusCode: 404 });
  }

  if (Number(client.is_demo) === 1) {
    throw Object.assign(new Error('Demo accounts have been permanently disabled on AURUM.'), { statusCode: 403 });
  }

  const fundingAccount = await db.queryOne<any>('SELECT * FROM client_funding_accounts WHERE client_id = ?', [clientId]);
  if (!fundingAccount) {
    throw Object.assign(new Error('External client funding account not found.'), { statusCode: 404 });
  }
  const clientCurrency = String(fundingAccount?.currency || MARKET_CONFIG.primaryCurrency).trim().toUpperCase() || MARKET_CONFIG.primaryCurrency;

  const depTs = 'COALESCE(paid_at, verified_at, created_at)';
  const depBucket = sqlBucketExpr(depTs, win.granularity);
  const disbBucket = sqlBucketExpr('ra.approved_at', win.granularity);

  const [
    depositSeriesRows,
    depositTotalsRows,
    taskLifecycleRow,
    taskBudgetAggRow,
    topClientTasksRows,
    clientDisbursementSeriesRows,
    submissionOutcomesRow,
  ] = await Promise.all([
    db.queryAll<any>(
      `SELECT ${depBucket} AS bucket, status, COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total_rwf
       FROM client_deposits
       WHERE client_id = ? AND COALESCE(currency, 'USD') = ? AND ${depTs} >= ? AND ${depTs} <= ?
       GROUP BY ${depBucket}, status`,
      [clientId, clientCurrency, win.startSql, win.endSql]
    ),
    db.queryAll<any>(
      `SELECT status, COUNT(*) AS cnt, COALESCE(SUM(amount), 0) AS total_rwf
       FROM client_deposits
       WHERE client_id = ? AND COALESCE(currency, 'USD') = ?
       GROUP BY status`,
      [clientId, clientCurrency]
    ),
    db.queryOne<any>(
      `SELECT
         COUNT(*) AS total_tasks,
         SUM(CASE WHEN approval_status = 'DRAFT' THEN 1 ELSE 0 END) AS draft_tasks,
         SUM(CASE WHEN approval_status = 'PENDING_APPROVAL' THEN 1 ELSE 0 END) AS pending_approval_tasks,
         SUM(CASE WHEN status IN ('PUBLISHED', 'IN_PROGRESS') THEN 1 ELSE 0 END) AS active_published_tasks,
         SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) AS completed_tasks,
         SUM(CASE WHEN approval_status IN ('REJECTED', 'CHANGES_REQUESTED') THEN 1 ELSE 0 END) AS rejected_or_changes_tasks,
         SUM(CASE WHEN status IN ('CANCELLED', 'SUSPENDED') THEN 1 ELSE 0 END) AS cancelled_or_suspended_tasks
       FROM tasks
       WHERE client_id = ? AND funding_source_type = 'CLIENT' AND COALESCE(is_demo, 0) = 0 AND COALESCE(currency, 'USD') = ?`,
      [clientId, clientCurrency]
    ),
    db.queryOne<any>(
      `SELECT
         COALESCE(SUM(tb.total_allocated), 0) AS total_allocated,
         COALESCE(SUM(tb.disbursed_amount), 0) AS verified_rewards_paid,
         COALESCE(SUM(tb.released_amount), 0) AS total_released,
         COALESCE(SUM(tb.refunded_amount), 0) AS total_refunded
       FROM tasks t
       JOIN task_budgets tb ON t.id = tb.task_id
       WHERE t.client_id = ? AND t.funding_source_type = 'CLIENT' AND COALESCE(t.is_demo, 0) = 0 AND COALESCE(t.currency, 'USD') = ?`,
      [clientId, clientCurrency]
    ),
    db.queryAll<any>(
      `SELECT t.id, t.title, t.title_fr, t.title_en, t.status, t.approval_status, t.max_assignments, t.completed_assignments_count,
              COALESCE(tb.total_allocated, 0) AS allocated_rwf,
              COALESCE(tb.disbursed_amount, 0) AS disbursed_rwf,
              COALESCE(tb.released_amount, 0) + COALESCE(tb.refunded_amount, 0) AS released_or_refunded_rwf
       FROM tasks t
       LEFT JOIN task_budgets tb ON t.id = tb.task_id
       WHERE t.client_id = ? AND t.funding_source_type = 'CLIENT' AND COALESCE(t.is_demo, 0) = 0 AND COALESCE(t.currency, 'USD') = ?
       ORDER BY COALESCE(tb.total_allocated, 0) DESC, t.created_at DESC
       LIMIT 6`,
      [clientId, clientCurrency]
    ),
    db.queryAll<any>(
      `SELECT ${disbBucket} AS bucket, COALESCE(SUM(ra.amount), 0) AS total_rwf, COUNT(*) AS cnt
       FROM reward_approvals ra
       JOIN tasks t ON ra.task_id = t.id
       WHERE t.client_id = ? AND t.funding_source_type = 'CLIENT' AND COALESCE(t.is_demo, 0) = 0 AND COALESCE(t.currency, 'USD') = ?
         AND ra.approved_at >= ? AND ra.approved_at <= ?
       GROUP BY ${disbBucket}`,
      [clientId, clientCurrency, win.startSql, win.endSql]
    ),
    db.queryOne<any>(
      `SELECT
         COUNT(*) AS total_submissions,
         SUM(CASE WHEN ts.status = 'APPROVED' THEN 1 ELSE 0 END) AS approved_submissions,
         SUM(CASE WHEN ts.status IN ('SUBMITTED', 'UNDER_REVIEW') THEN 1 ELSE 0 END) AS pending_submissions,
         SUM(CASE WHEN ts.status = 'REJECTED' THEN 1 ELSE 0 END) AS rejected_submissions,
         SUM(CASE WHEN ts.status = 'REVISION_REQUESTED' THEN 1 ELSE 0 END) AS revision_submissions
       FROM task_submissions ts
       JOIN tasks t ON ts.task_id = t.id
       WHERE t.client_id = ? AND t.funding_source_type = 'CLIENT' AND COALESCE(t.is_demo, 0) = 0 AND COALESCE(t.currency, 'USD') = ?`,
      [clientId, clientCurrency]
    ),
  ]);

  const depMap = new Map<
    string,
    {
      initiatedPendingRwf: number;
      initiatedPendingCount: number;
      confirmedSuccessfulRwf: number;
      confirmedSuccessfulCount: number;
      failedOrRefundedRwf: number;
      failedOrRefundedCount: number;
    }
  >();
  for (const b of win.buckets) {
    depMap.set(b.key, {
      initiatedPendingRwf: 0,
      initiatedPendingCount: 0,
      confirmedSuccessfulRwf: 0,
      confirmedSuccessfulCount: 0,
      failedOrRefundedRwf: 0,
      failedOrRefundedCount: 0,
    });
  }

  for (const row of depositSeriesRows) {
    const target = depMap.get(String(row.bucket));
    if (!target) continue;
    const st = String(row.status || '');
    const amt = toInt(row.total_rwf);
    const cnt = toInt(row.cnt);
    if (st === 'SUCCESSFUL') {
      target.confirmedSuccessfulRwf += amt;
      target.confirmedSuccessfulCount += cnt;
    } else if (st === 'PENDING') {
      target.initiatedPendingRwf += amt;
      target.initiatedPendingCount += cnt;
    } else {
      target.failedOrRefundedRwf += amt;
      target.failedOrRefundedCount += cnt;
    }
  }

  const depositTotals = {
    initiatedPendingRwf: 0,
    initiatedPendingCount: 0,
    confirmedSuccessfulRwf: 0,
    confirmedSuccessfulCount: 0,
    failedOrRefundedRwf: 0,
    failedOrRefundedCount: 0,
  };
  for (const row of depositTotalsRows) {
    const st = String(row.status || '');
    const amt = toInt(row.total_rwf);
    const cnt = toInt(row.cnt);
    if (st === 'SUCCESSFUL') {
      depositTotals.confirmedSuccessfulRwf += amt;
      depositTotals.confirmedSuccessfulCount += cnt;
    } else if (st === 'PENDING') {
      depositTotals.initiatedPendingRwf += amt;
      depositTotals.initiatedPendingCount += cnt;
    } else {
      depositTotals.failedOrRefundedRwf += amt;
      depositTotals.failedOrRefundedCount += cnt;
    }
  }

  const disbMap = new Map(clientDisbursementSeriesRows.map((r: any) => [String(r.bucket), toInt(r.total_rwf)]));

  const depositHistorySeries = win.buckets.map((b) => ({
    bucket: b.key,
    label: b.label,
    ...depMap.get(b.key)!,
    verifiedRewardsDisbursedRwf: disbMap.get(b.key) || 0,
  }));

  const totalAllocatedRwf = toInt(taskBudgetAggRow?.total_allocated);
  const verifiedRewardsPaidRwf = toInt(taskBudgetAggRow?.verified_rewards_paid);
  const releasedOrRefundedRwf = toInt(taskBudgetAggRow?.total_released) + toInt(taskBudgetAggRow?.total_refunded);
  const remainingTaskBudgetRwf = Math.max(0, totalAllocatedRwf - verifiedRewardsPaidRwf - releasedOrRefundedRwf);

  const fundingDistRaw = [
    { key: 'AVAILABLE', label: 'Available Prepaid Balance', amountRwf: toInt(fundingAccount.available_balance), color: '#10b981' },
    { key: 'RESERVED', label: 'Reserved Task Budget', amountRwf: toInt(fundingAccount.reserved_task_budget), color: '#d6b36a' },
    { key: 'SPENT', label: 'Verified Rewards Paid', amountRwf: toInt(fundingAccount.spent_task_budget), color: '#38bdf8' },
  ];
  const fundingPct = computePercentages(fundingDistRaw);

  return {
    scope: 'CLIENT',
    clientId,
    businessName: client.business_name,
    currency: clientCurrency,
    isLegacyNonUsdAccount: clientCurrency !== MARKET_CONFIG.primaryCurrency,
    range: win.range,
    granularity: win.granularity,
    startDate: win.startDate,
    endDate: win.endDate,
    generatedAt: new Date().toISOString(),
    kpis: {
      totalVerifiedFundingRwf: toInt(fundingAccount.total_verified_deposits),
      availablePrepaidBalanceRwf: toInt(fundingAccount.available_balance),
      reservedTaskBudgetRwf: toInt(fundingAccount.reserved_task_budget),
      spentTaskBudgetRwf: toInt(fundingAccount.spent_task_budget),
      refundedTaskBudgetRwf: toInt(fundingAccount.refunded_funds),
      activeTasksCount: toInt(taskLifecycleRow?.active_published_tasks),
    },
    depositHistorySeries,
    depositSummary: depositTotals,
    fundingDistribution: {
      totalRwf:
        toInt(fundingAccount.available_balance) +
        toInt(fundingAccount.reserved_task_budget) +
        toInt(fundingAccount.spent_task_budget),
      segments: fundingDistRaw.map((s) => ({
        ...s,
        percentage: fundingPct.get(s.key) || 0,
      })),
    },
    taskSpendingBreakdown: {
      totalBudgetAllocatedRwf: totalAllocatedRwf,
      verifiedRewardsPaidRwf,
      remainingTaskBudgetRwf,
      releasedOrRefundedRwf,
      topTasks: topClientTasksRows.map((t: any) => {
        const alloc = toInt(t.allocated_rwf);
        const disb = toInt(t.disbursed_rwf);
        const relRef = toInt(t.released_or_refunded_rwf);
        return {
          id: t.id,
          title: lang === 'en' ? t.title_en || t.title_fr || t.title : t.title_fr || t.title_en || t.title,
          status: t.status,
          approvalStatus: t.approval_status,
          maxAssignments: toInt(t.max_assignments),
          completedAssignments: toInt(t.completed_assignments_count),
          allocatedRwf: alloc,
          disbursedRwf: disb,
          remainingRwf: Math.max(0, alloc - disb - relRef),
        };
      }),
    },
    taskPerformance: {
      totalTasksCreated: toInt(taskLifecycleRow?.total_tasks),
      draftTasks: toInt(taskLifecycleRow?.draft_tasks),
      pendingApprovalTasks: toInt(taskLifecycleRow?.pending_approval_tasks),
      publishedActiveTasks: toInt(taskLifecycleRow?.active_published_tasks),
      completedTasks: toInt(taskLifecycleRow?.completed_tasks),
      rejectedOrChangesTasks: toInt(taskLifecycleRow?.rejected_or_changes_tasks),
      cancelledOrSuspendedTasks: toInt(taskLifecycleRow?.cancelled_or_suspended_tasks),
      submissions: {
        total: toInt(submissionOutcomesRow?.total_submissions),
        approved: toInt(submissionOutcomesRow?.approved_submissions),
        pending: toInt(submissionOutcomesRow?.pending_submissions),
        rejected: toInt(submissionOutcomesRow?.rejected_submissions),
        revisionRequested: toInt(submissionOutcomesRow?.revision_submissions),
      },
    },
  };
}

// ============================================================================
// EXPRESS ROUTER
// ============================================================================

export function createAnalyticsRouter(deps: {
  requireAuth: (req: any, res: Response, next: NextFunction) => void;
  requireRole?: (roles: string[]) => (req: any, res: Response, next: NextFunction) => void;
  rejectPureClient: (req: any, res: Response, next: NextFunction) => void;
}) {
  const router = express.Router();

  // Admin Main Analytics Centre (USD operational ledger + segregated historical breakdown)
  router.get(
    '/admin/analytics/overview',
    requireAnyPermission(['dashboard.view', 'reports.view']),
    async (req: any, res: Response) => {
      if (req.user?.isDemo) {
        return res.status(403).json({ error: 'Demo accounts have been permanently disabled on AURUM.' });
      }
      try {
        const win = resolveAnalyticsDateWindow(req.query);
        const lang = resolveRequestLang(req);
        const data = await getAdminAnalyticsOverview(win, lang);
        res.json(data);
      } catch (err: any) {
        res.status(err.statusCode || 500).json({ error: err.message || 'Failed loading admin analytics' });
      }
    }
  );

  // Member Personal Analytics (Strictly authenticated req.user.id + member.dashboard permission)
  router.get(
    '/member/analytics',
    deps.requireAuth,
    deps.rejectPureClient,
    requirePermission('member.dashboard'),
    async (req: any, res: Response) => {
      if (req.user?.isDemo) {
        return res.status(403).json({ error: 'Demo accounts have been permanently disabled on AURUM.' });
      }
      try {
        const requestedTarget = String(req.query.userId || req.query.memberId || '').trim();
        if (requestedTarget && requestedTarget !== req.user.id) {
          await logAudit(req.user.id, 'ANALYTICS_IDOR_BLOCKED', 'MEMBER_ANALYTICS', requestedTarget, {
            authenticatedUserId: req.user.id,
          }).catch(() => {});
          return res.status(403).json({
            error: 'Forbidden: you may only access your own personal wallet and earnings analytics.',
          });
        }
        const win = resolveAnalyticsDateWindow(req.query);
        const data = await getMemberAnalyticsOverview(req.user.id, win);
        res.json(data);
      } catch (err: any) {
        res.status(err.statusCode || 500).json({ error: err.message || 'Failed loading member analytics' });
      }
    }
  );

  // External Client Performance Analytics (Strictly authenticated client ownership or platform admin report perm)
  router.get(
    '/client/analytics',
    deps.requireAuth,
    requireAnyPermission(['client.funding', 'reports.view']),
    async (req: any, res: Response) => {
      try {
        const client = await db.queryOne<any>(
          'SELECT id FROM external_clients WHERE user_id = ? LIMIT 1',
          [req.user.id]
        );
        const requestedClientId = String(req.query.clientId || '').trim();
        const canInspectAllClients =
          Boolean(req.user.isSuperAdmin) ||
          (Array.isArray(req.user.permissions) && req.user.permissions.includes('clients.view'));

        if (requestedClientId && !canInspectAllClients && (!client || requestedClientId !== client.id)) {
          await logAudit(req.user.id, 'ANALYTICS_IDOR_BLOCKED', 'CLIENT_ANALYTICS', requestedClientId, {
            authenticatedUserId: req.user.id,
          }).catch(() => {});
          return res.status(403).json({
            error: 'Forbidden: you may only access analytics for your own external client account.',
          });
        }

        const targetClientId = requestedClientId && canInspectAllClients ? requestedClientId : client?.id;
        if (!targetClientId) {
          return res.status(404).json({ error: 'External client profile not found for this account.' });
        }

        const win = resolveAnalyticsDateWindow(req.query);
        const lang = resolveRequestLang(req);
        const data = await getClientAnalyticsOverview(targetClientId, win, lang);
        res.json(data);
      } catch (err: any) {
        res.status(err.statusCode || 500).json({ error: err.message || 'Failed loading client analytics' });
      }
    }
  );

  return router;
}
