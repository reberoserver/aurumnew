import express, { RequestHandler, Response } from 'express';
import { db, IDatabaseExecutor, toSqlDateTime } from './db.ts';
import { requirePermission } from './rbacService.ts';
import { evaluateStagingDemoCompatibility } from './stagingCompatibility.ts';

export interface StagingDemoTaskItem {
  id: string;
  title: string;
  category_id: string | null;
  status: string;
  approval_status: string | null;
  reward_amount: number;
  currency: string;
  max_assignments: number;
  current_assignments: number;
  is_demo: number;
  is_demo_enabled: number;
  created_at: string | null;
}

export interface StagingDemoBusinessItem {
  id: string;
  business_name: string;
  category_code: string | null;
  record_type: string | null;
  verification_status: string | null;
  location_commune: string | null;
  is_demo: number;
  created_at: string | null;
}

export interface StagingFixturesReport {
  stagingOnly: true;
  readOnly: true;
  isolatedFromLiveLedger: boolean | null;
  environment: string;
  database: string;
  compatibilityReason: string;
  tasks: StagingDemoTaskItem[];
  taskTotalCount: number;
  taskStatusCounts: Array<{ status: string; count: number }>;
  businesses: StagingDemoBusinessItem[];
  businessTotalCount: number;
  businessStatusCounts: Array<{ recordType: string; verificationStatus: string; count: number }>;
  demoUsersCount: number | null;
  demoFinancialRecordsCount: number | null;
  taskListTruncated: boolean;
  businessListTruncated: boolean;
  isolation: {
    realMarketplaceExcludesDemo: boolean | null;
    publicDirectoryExcludesDemo: boolean | null;
    demoAccountsBlockedFromFinancialOps: boolean | null;
    demoTasksInRealFeedCount: number | null;
    demoBusinessesInPublicFeedCount: number | null;
    demoWalletTransactionsCount: number | null;
    demoClientDepositsCount: number | null;
    demoClientFundingAccountsCount: number | null;
    demoReferralPurchaseCommissionsCount: number | null;
    demoWalletWithdrawalRequestsCount: number | null;
    demoWalletDepositRequestsCount: number | null;
    demoPayoutItemsCount: number | null;
  };
}

async function getTableColumns(executor: IDatabaseExecutor, tableName: string): Promise<Set<string>> {
  // Resolve the dialect from the supplied executor, not the global db singleton.
  // The table name is internal and allowlisted by each caller.
  try {
    const rows = await executor.queryAll<{ column_name?: string; COLUMN_NAME?: string }>(
      `SELECT COLUMN_NAME AS column_name
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
      [tableName]
    );
    if (rows.length > 0) {
      return new Set(rows.map((r) => String(r.column_name || r.COLUMN_NAME || '').toLowerCase()).filter(Boolean));
    }
  } catch {
    // SQLite executors do not expose INFORMATION_SCHEMA; fall through to PRAGMA.
  }
  try {
    const rows = await executor.queryAll<{ name: string }>(`PRAGMA table_info(${tableName})`);
    return new Set(rows.map((r) => String(r.name || '').toLowerCase()).filter(Boolean));
  } catch {
    return new Set();
  }
}

export async function loadStagingFixturesReport(
  executor: IDatabaseExecutor = db,
  compatibility = evaluateStagingDemoCompatibility(process.env)
): Promise<StagingFixturesReport> {
  const tableNames = [
    'tasks', 'business_directory', 'users', 'wallet_transactions',
    'wallet_withdrawal_requests', 'wallet_deposit_requests', 'payout_items',
    'external_clients', 'login_sessions', 'client_deposits', 'client_funding_accounts', 'referral_purchase_commissions',
  ];
  const columnEntries = await Promise.all(
    tableNames.map(async (name) => [name, await getTableColumns(executor, name)] as const)
  );
  const columns = new Map(columnEntries);
  const taskCols = columns.get('tasks') || new Set<string>();
  const dirCols = columns.get('business_directory') || new Set<string>();
  const usersCols = columns.get('users') || new Set<string>();
  const externalClientCols = columns.get('external_clients') || new Set<string>();
  const hasTasksTable = taskCols.size > 0;
  const hasDirectoryTable = dirCols.size > 0;
  const hasUsersTable = usersCols.size > 0;

  const hasTaskIsDemo = taskCols.has('is_demo');
  const hasTaskIsDemoEnabled = taskCols.has('is_demo_enabled');
  const hasTaskApprovalStatus = taskCols.has('approval_status');
  const hasTaskCurrency = taskCols.has('currency');
  const assignmentCountExpr = taskCols.has('current_assignments')
    ? 'current_assignments'
    : taskCols.has('active_assignments_count')
    ? 'active_assignments_count AS current_assignments'
    : '0 AS current_assignments';

  let tasks: StagingDemoTaskItem[] = [];
  let taskStatusCounts: Array<{ status: string; count: number }> = [];
  let demoTasksTotal = 0;

  if (hasTasksTable && hasTaskIsDemo) {
    const taskPredicate = hasTaskIsDemoEnabled
      ? 'COALESCE(is_demo, 0) = 1 OR COALESCE(is_demo_enabled, 0) = 1'
      : 'COALESCE(is_demo, 0) = 1';

    const countRow = await executor.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM tasks WHERE ${taskPredicate}`
    );
    demoTasksTotal = Number(countRow?.cnt || 0);

    const statusRows = await executor.queryAll<{ status: string; cnt: number }>(
      `SELECT COALESCE(status, 'UNKNOWN') AS status, COUNT(*) AS cnt
       FROM tasks
       WHERE ${taskPredicate}
       GROUP BY COALESCE(status, 'UNKNOWN')
       ORDER BY cnt DESC, status ASC`
    );
    taskStatusCounts = statusRows.map((r) => ({
      status: String(r.status || 'UNKNOWN'),
      count: Number(r.cnt || 0),
    }));

    const taskRows = await executor.queryAll<any>(
      `SELECT id,
              title,
              category_id,
              status,
              ${hasTaskApprovalStatus ? 'approval_status' : 'NULL AS approval_status'},
              reward_amount,
              ${hasTaskCurrency ? "COALESCE(currency, 'USD')" : "'USD'"} AS currency,
              max_assignments,
              ${assignmentCountExpr},
              COALESCE(is_demo, 0) AS is_demo,
              ${hasTaskIsDemoEnabled ? 'COALESCE(is_demo_enabled, 0)' : '0'} AS is_demo_enabled,
              created_at
       FROM tasks
       WHERE ${taskPredicate}
       ORDER BY created_at DESC, id ASC
       LIMIT 201`
    );
    const visibleTaskRows = taskRows.slice(0, 200);
    tasks = visibleTaskRows.map((t) => ({
      id: String(t.id),
      title: String(t.title || ''),
      category_id: t.category_id ? String(t.category_id) : null,
      status: String(t.status || 'UNKNOWN'),
      approval_status: t.approval_status ? String(t.approval_status) : null,
      reward_amount: Number(t.reward_amount || 0),
      currency: String(t.currency || 'USD').toUpperCase(),
      max_assignments: Number(t.max_assignments || 0),
      current_assignments: Number(t.current_assignments || 0),
      is_demo: Number(t.is_demo || 0),
      is_demo_enabled: Number(t.is_demo_enabled || 0),
      created_at: t.created_at ? String(t.created_at) : null,
    }));
  }

  let businesses: StagingDemoBusinessItem[] = [];
  let businessTotalCount = 0;
  let businessStatusCounts: Array<{ recordType: string; verificationStatus: string; count: number }> = [];

  if (hasDirectoryTable) {
    const hasDirIsDemo = dirCols.has('is_demo');
    const hasDirRecordType = dirCols.has('record_type');
    const dirPredicate = hasDirIsDemo && hasDirRecordType
      ? "COALESCE(is_demo, 0) = 1 OR record_type = 'DEMO_BUSINESS'"
      : hasDirIsDemo
      ? 'COALESCE(is_demo, 0) = 1'
      : hasDirRecordType
      ? "record_type = 'DEMO_BUSINESS'"
      : '1 = 0';

    const dirCountRow = await executor.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM business_directory WHERE ${dirPredicate}`
    );
    businessTotalCount = Number(dirCountRow?.cnt || 0);

    const dirBreakdown = await executor.queryAll<{
      record_type: string;
      verification_status: string;
      cnt: number;
    }>(
      `SELECT ${hasDirRecordType ? "COALESCE(record_type, 'DEMO_BUSINESS')" : "'DEMO_BUSINESS'"} AS record_type,
              COALESCE(verification_status, 'UNKNOWN') AS verification_status,
              COUNT(*) AS cnt
       FROM business_directory
       WHERE ${dirPredicate}
       GROUP BY record_type, COALESCE(verification_status, 'UNKNOWN')`
    );
    businessStatusCounts = dirBreakdown.map((b) => ({
      recordType: String(b.record_type || 'DEMO_BUSINESS'),
      verificationStatus: String(b.verification_status || 'UNKNOWN'),
      count: Number(b.cnt || 0),
    }));

    const bizRows = await executor.queryAll<any>(
      `SELECT id,
              business_name,
              category_code,
              ${hasDirRecordType ? 'record_type' : "'DEMO_BUSINESS' AS record_type"},
              verification_status,
              location_commune,
              ${hasDirIsDemo ? 'COALESCE(is_demo, 0)' : '1'} AS is_demo,
              created_at
       FROM business_directory
       WHERE ${dirPredicate}
       ORDER BY business_name ASC
       LIMIT 101`
    );
    const visibleBusinessRows = bizRows.slice(0, 100);
    businesses = visibleBusinessRows.map((b) => ({
      id: String(b.id),
      business_name: String(b.business_name || ''),
      category_code: b.category_code ? String(b.category_code) : null,
      record_type: b.record_type ? String(b.record_type) : null,
      verification_status: b.verification_status ? String(b.verification_status) : null,
      location_commune: b.location_commune ? String(b.location_commune) : null,
      is_demo: Number(b.is_demo || 0),
      created_at: b.created_at ? String(b.created_at) : null,
    }));
  }

  const demoUserCountRow = hasUsersTable && usersCols.has('is_demo')
    ? await executor.queryOne<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM users WHERE COALESCE(is_demo, 0) = 1')
    : null;
  const demoUsersCount = demoUserCountRow ? Number(demoUserCountRow.cnt || 0) : null;

  const walletTxCols = columns.get('wallet_transactions') || new Set<string>();
  const demoWalletTxRow = hasUsersTable && usersCols.has('is_demo') &&
      walletTxCols.has('user_id') && walletTxCols.size > 0
    ? await executor.queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt
         FROM wallet_transactions wt
         JOIN users u ON wt.user_id = u.id
         WHERE COALESCE(u.is_demo, 0) = 1`
      )
    : null;
  const demoWalletTransactionsCount = demoWalletTxRow ? Number(demoWalletTxRow.cnt || 0) : null;

  const clientDepositCols = columns.get('client_deposits') || new Set<string>();
  const clientFundingCols = columns.get('client_funding_accounts') || new Set<string>();
  const externalClientsAvailable = externalClientCols.has('id') && externalClientCols.has('user_id') && usersCols.has('is_demo');
  const demoClientDepositsRow = externalClientsAvailable && clientDepositCols.has('client_id')
    ? await executor.queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM client_deposits cd
         JOIN external_clients ec ON cd.client_id = ec.id
         JOIN users u ON ec.user_id = u.id
         WHERE COALESCE(u.is_demo, 0) = 1`
      )
    : null;
  const demoClientFundingAccountsRow = externalClientsAvailable && clientFundingCols.has('client_id')
    ? await executor.queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM client_funding_accounts cfa
         JOIN external_clients ec ON cfa.client_id = ec.id
         JOIN users u ON ec.user_id = u.id
         WHERE COALESCE(u.is_demo, 0) = 1`
      )
    : null;
  const commissionCols = columns.get('referral_purchase_commissions') || new Set<string>();
  const demoReferralCommissionsRow = hasUsersTable && usersCols.has('is_demo') &&
      commissionCols.has('referrer_user_id') && commissionCols.has('referred_user_id')
    ? await executor.queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM referral_purchase_commissions rpc
         JOIN users ru ON rpc.referrer_user_id = ru.id
         JOIN users du ON rpc.referred_user_id = du.id
         WHERE COALESCE(ru.is_demo, 0) = 1 OR COALESCE(du.is_demo, 0) = 1`
      )
    : null;
  const demoClientDepositsCount = demoClientDepositsRow ? Number(demoClientDepositsRow.cnt || 0) : null;
  const demoClientFundingAccountsCount = demoClientFundingAccountsRow ? Number(demoClientFundingAccountsRow.cnt || 0) : null;
  const demoReferralPurchaseCommissionsCount = demoReferralCommissionsRow ? Number(demoReferralCommissionsRow.cnt || 0) : null;
  const withdrawalCols = columns.get('wallet_withdrawal_requests') || new Set<string>();
  const demoWalletWithdrawalsRow = hasUsersTable && usersCols.has('is_demo') && withdrawalCols.has('user_id')
    ? await executor.queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt
         FROM wallet_withdrawal_requests wr
         JOIN users u ON wr.user_id = u.id
         WHERE COALESCE(u.is_demo, 0) = 1`
      )
    : null;
  const depositRequestCols = columns.get('wallet_deposit_requests') || new Set<string>();
  const demoWalletDepositsRow = hasUsersTable && usersCols.has('is_demo') && depositRequestCols.has('user_id')
    ? await executor.queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt
         FROM wallet_deposit_requests dr
         JOIN users u ON dr.user_id = u.id
         WHERE COALESCE(u.is_demo, 0) = 1`
      )
    : null;
  const payoutItemCols = columns.get('payout_items') || new Set<string>();
  const demoPayoutItemsRow = hasUsersTable && usersCols.has('is_demo') && payoutItemCols.has('user_id')
    ? await executor.queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt
         FROM payout_items pi
         JOIN users u ON pi.user_id = u.id
         WHERE COALESCE(u.is_demo, 0) = 1`
      )
    : null;
  const demoWalletWithdrawalRequestsCount = demoWalletWithdrawalsRow ? Number(demoWalletWithdrawalsRow.cnt || 0) : null;
  const demoWalletDepositRequestsCount = demoWalletDepositsRow ? Number(demoWalletDepositsRow.cnt || 0) : null;
  const demoPayoutItemsCount = demoPayoutItemsRow ? Number(demoPayoutItemsRow.cnt || 0) : null;
  const financialCounts = [
    demoWalletTransactionsCount,
    demoClientDepositsCount,
    demoClientFundingAccountsCount,
    demoReferralPurchaseCommissionsCount,
    demoWalletWithdrawalRequestsCount,
    demoWalletDepositRequestsCount,
    demoPayoutItemsCount,
  ];
  const demoFinancialRecordsCount = financialCounts.every((value) => value !== null)
    ? financialCounts.reduce((sum, value) => sum + Number(value || 0), 0)
    : null;

  // Mirror the public /tasks base eligibility predicate, but select demo rows
  // instead of excluding them. Request-specific filters (category/search/sort/page)
  // are intentionally omitted because this count measures all otherwise eligible
  // demo rows that would enter the public feed.
  const nowSql = toSqlDateTime();
  const leakedDemoTaskRow = hasTasksTable && hasTaskIsDemo && hasTaskCurrency &&
      taskCols.has('funding_source_type') && taskCols.has('client_id') &&
      taskCols.has('approval_status') && taskCols.has('funding_status') &&
      taskCols.has('submission_deadline') && taskCols.has('expires_at') &&
      externalClientCols.has('id') && externalClientCols.has('account_status') &&
      externalClientCols.has('verification_status')
    ? await executor.queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt
         FROM tasks t
         JOIN task_categories c ON t.category_id = c.id
         LEFT JOIN company_funds cf ON t.funding_source_id = cf.id
         LEFT JOIN external_clients ec ON t.client_id = ec.id
         WHERE t.status IN ('PUBLISHED', 'IN_PROGRESS')
           AND ${hasTaskIsDemoEnabled ? '(COALESCE(t.is_demo, 0) = 1 OR COALESCE(t.is_demo_enabled, 0) = 1)' : 'COALESCE(t.is_demo, 0) = 1'}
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
           AND (t.expires_at IS NULL OR t.expires_at > ?)`,
        [nowSql, nowSql]
      )
    : null;
  const leakedDemoTaskCount = leakedDemoTaskRow ? Number(leakedDemoTaskRow.cnt || 0) : null;

  // Count demo-marked rows that otherwise qualify for the public verified directory.
  // This tests the leak condition rather than applying the exclusion being tested.
  const publicDirectoryLeakCount = hasDirectoryTable && dirCols.has('is_demo') &&
      dirCols.has('record_type') && dirCols.has('verification_status')
    ? Number((await executor.queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM business_directory
         WHERE COALESCE(is_demo, 0) = 1
           AND verification_status = 'VERIFIED'
           AND record_type IN ('VERIFIED_PUBLIC_INSTITUTION', 'VERIFIED_PUBLIC_BUSINESS')`
      ))?.cnt || 0)
    : null;

  const sessionCols = columns.get('login_sessions') || new Set<string>();
  const hasDemoUserStatus = hasUsersTable && usersCols.has('is_demo') && usersCols.has('status');
  const activeDemoUsersRow = hasDemoUserStatus
    ? await executor.queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM users
         WHERE COALESCE(is_demo, 0) = 1 AND UPPER(COALESCE(status, '')) = 'ACTIVE'`
      )
    : null;
  const activeDemoSessionsRow = hasUsersTable && usersCols.has('is_demo') &&
      sessionCols.has('user_id') && sessionCols.has('is_revoked')
    ? await executor.queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM login_sessions ls
         JOIN users u ON ls.user_id = u.id
         WHERE COALESCE(u.is_demo, 0) = 1 AND COALESCE(ls.is_revoked, 0) = 0`
      )
    : null;
  const activeDemoClientAccountsRow = externalClientsAvailable &&
      externalClientCols.has('account_status')
    ? await executor.queryOne<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM external_clients ec
         JOIN users u ON ec.user_id = u.id
         WHERE COALESCE(u.is_demo, 0) = 1
           AND UPPER(COALESCE(ec.account_status, '')) = 'ACTIVE'`
      )
    : null;
  const demoAccountChecks = [activeDemoUsersRow, activeDemoSessionsRow, activeDemoClientAccountsRow];
  const demoAccountsBlockedFromFinancialOps: boolean | null = demoAccountChecks.every((row) => row !== null)
    ? demoAccountChecks.every((row) => Number(row?.cnt || 0) === 0)
    : null;

  return {
    stagingOnly: true,
    readOnly: true,
    isolatedFromLiveLedger: leakedDemoTaskCount === 0 && publicDirectoryLeakCount === 0 && demoFinancialRecordsCount === 0 && demoAccountsBlockedFromFinancialOps === true ? true : (leakedDemoTaskCount === null || publicDirectoryLeakCount === null || demoFinancialRecordsCount === null || demoAccountsBlockedFromFinancialOps === null ? null : false),
    environment: compatibility.aurumEnv,
    database: compatibility.database,
    compatibilityReason: compatibility.reason,
    tasks,
    taskTotalCount: demoTasksTotal,
    taskStatusCounts,
    businesses,
    businessTotalCount,
    businessStatusCounts,
    demoUsersCount,
    demoFinancialRecordsCount,
    taskListTruncated: demoTasksTotal > tasks.length,
    businessListTruncated: businessTotalCount > businesses.length,
    isolation: {
      realMarketplaceExcludesDemo: leakedDemoTaskCount === null ? null : leakedDemoTaskCount === 0,
      publicDirectoryExcludesDemo: publicDirectoryLeakCount === null ? null : publicDirectoryLeakCount === 0,
      demoAccountsBlockedFromFinancialOps,
      demoTasksInRealFeedCount: leakedDemoTaskCount,
      demoBusinessesInPublicFeedCount: publicDirectoryLeakCount,
      demoWalletTransactionsCount,
      demoClientDepositsCount,
      demoClientFundingAccountsCount,
      demoReferralPurchaseCommissionsCount,
      demoWalletWithdrawalRequestsCount,
      demoWalletDepositRequestsCount,
      demoPayoutItemsCount,
    },
  };
}

export function createStagingFixturesRouter(deps: { requireAuth: RequestHandler }) {
  const router = express.Router();

  router.get(
    '/admin/staging/fixtures',
    deps.requireAuth,
    requirePermission('roles.manage'),
    async (req: any, res: Response) => {
      if (req.user?.isDemo) {
        return res.status(403).json({
          error: 'Demo identities cannot access staging administrative endpoints.',
          code: 'DEMO_IDENTITY_BLOCKED',
        });
      }

      // Strictly server-side evaluation; ignores headers, query params, cookies, or body flags.
      const compatibility = evaluateStagingDemoCompatibility(process.env);
      if (!compatibility.enabled) {
        return res.status(403).json({
          error: compatibility.reason,
          code: 'STAGING_ONLY_DISABLED',
        });
      }

      try {
        const report = await loadStagingFixturesReport(db, compatibility);
        res.json(report);
      } catch (err: any) {
        res.status(err?.statusCode || 500).json({ error: err?.message || 'Failed loading staging fixtures.' });
      }
    }
  );

  return router;
}
