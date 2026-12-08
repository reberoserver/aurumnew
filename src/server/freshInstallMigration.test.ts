import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  evaluateStartupMigrationPolicy,
  MysqlDatabase,
  V24_MIGRATION_VERSION,
  V25_MIGRATION_VERSION,
  V26_MIGRATION_VERSION,
  V27_MIGRATION_VERSION,
  V24ArchiveError,
} from './dbMysql.ts';
import {
  inspectV24ArchiveState,
  planV24FreshInstallRecovery,
  V24_ARCHIVE_COMPLETE_ID,
  V24_ARCHIVE_INCOMPLETE_ID,
  V24_ARCHIVE_STATE_TABLE,
  V24_FRESH_INSTALL_OPTIONAL_EMPTY_TABLES,
  V24_FRESH_INSTALL_REQUIRED_EMPTY_TABLES,
  verifyFreshInstallState,
} from './v24ReferralArchive.ts';
import { attachArchivedReferralHistory } from './referralService.ts';
import { inspectStagingDatabaseReadOnly, type ReadOnlyQueryExecutor } from './stagingInspector.ts';
import { assertReadOnlySql } from './stagingCompatibility.ts';
import { initSqliteDevDatabase } from './db.ts';
import {
  MARKET_CONFIG,
  resolveCountryIso2,
} from '../config/market.ts';

function sha256File(relParts: string[]): string {
  return crypto
    .createHash('sha256')
    .update(fs.readFileSync(path.resolve(process.cwd(), ...relParts), 'utf8'), 'utf8')
    .digest('hex');
}

const DEFAULT_REF_CAMP_DEFAULT = {
  id: 'ref_camp_default',
  code: 'AURUM_ONE_LEVEL',
  name: 'AURUM One-Level Referral Programme (Legacy RWF Baseline)',
  is_active: 1,
  currency: 'RWF',
  bonus_amount_usd_cents: null,
  min_qualifying_task_reward_usd_cents: null,
  currency_review_status: 'VERIFIED',
  currency_review_notes: 'Legacy RWF baseline campaign preserved read-only',
  bonus_amount_rwf: 2000,
  min_qualifying_task_reward_rwf: 1000,
  created_at: '2026-04-01 00:00:00',
};

const DEFAULT_REF_CAMP_USD_DEFAULT = {
  id: 'ref_camp_usd_default',
  code: 'AURUM_ONE_LEVEL_USD',
  name: 'AURUM One-Level Referral Programme (USD)',
  is_active: 1,
  currency: 'USD',
  bonus_amount_usd_cents: 200,
  min_qualifying_task_reward_usd_cents: 100,
  currency_review_status: 'VERIFIED',
  currency_review_notes: 'Canonical USD referral campaign (200 USD cents bonus / 100 USD cents qualifying floor)',
  bonus_amount_rwf: 0,
  min_qualifying_task_reward_rwf: 0,
  created_at: '2026-11-23 00:00:00',
};

const DEFAULT_MARKETING_ACCOUNTS = [
  {
    id: 'mkt_ref_main',
    name: 'AURUM Marketing Referral Budget',
    currency: 'RWF',
    total_allocated: 0,
    available_balance: 0,
    reserved_balance: 0,
    disbursed_balance: 0,
  },
  {
    id: 'ref_mkt_usd',
    name: 'AURUM USD Referral Marketing Reserve',
    currency: 'USD',
    total_allocated: 0,
    available_balance: 0,
    reserved_balance: 0,
    disbursed_balance: 0,
  },
];

interface FullFreshPoolOptions {
  appliedOrders?: number[];
  omittedTables?: string[];
  tableRowCounts?: Record<string, number>;
  campaigns?: Record<string, any>[];
  marketingAccounts?: Record<string, any>[];
  referrals?: Record<string, any>[];
  campaignCols?: string[];
  referralCols?: string[];
  archiveTableExists?: boolean;
  archiveRows?: Record<string, any>[];
  partialRun?: {
    version: string;
    status: 'IN_PROGRESS' | 'FAILED';
    lastIdx: number;
    total: number;
    err: string | null;
  } | null;
  withdrawalRequestStatuses?: Array<string | null>;
  withdrawalEventRows?: Array<{
    action: string | null;
    from_status: string | null;
    to_status: string | null;
  }>;
}

function createFullStatefulPool(opts: FullFreshPoolOptions = {}) {
  const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
  const plan = runner.getMigrationPlan();

  const omittedSet = new Set((opts.omittedTables ?? []).map((t) => t.toLowerCase()));
  const tableRowCounts = new Map<string, number>();
  for (const tbl of V24_FRESH_INSTALL_REQUIRED_EMPTY_TABLES) {
    if (!omittedSet.has(tbl)) {
      tableRowCounts.set(tbl, opts.tableRowCounts?.[tbl] ?? 0);
    }
  }
  for (const tbl of V24_FRESH_INSTALL_OPTIONAL_EMPTY_TABLES) {
    if (!omittedSet.has(tbl)) {
      tableRowCounts.set(tbl, opts.tableRowCounts?.[tbl] ?? 0);
    }
  }

  let hasSchemaMigrations = !omittedSet.has('schema_migrations');
  let hasSchemaMigrationRuns = !omittedSet.has('schema_migration_runs');
  let hasCampaigns = !omittedSet.has('referral_campaigns');
  let hasMarketing = !omittedSet.has('referral_marketing_accounts');
  let hasReferrals = !omittedSet.has('referrals');
  let hasArchive = opts.archiveTableExists ?? false;
  let hasWithdrawalRequests = !omittedSet.has('wallet_withdrawal_requests');
  let hasWithdrawalEvents = !omittedSet.has('wallet_withdrawal_events');
  let hasFinancialIdempotencyKeys =
    (opts.appliedOrders ?? []).includes(25) || !omittedSet.has('financial_idempotency_keys');

  const campaignCols = new Set(
    (
      opts.campaignCols ?? [
        'id',
        'code',
        'name',
        'is_active',
        'currency',
        'bonus_amount_usd_cents',
        'min_qualifying_task_reward_usd_cents',
        'currency_review_status',
        'currency_review_notes',
        'bonus_amount_rwf',
        'min_qualifying_task_reward_rwf',
        'created_at',
      ]
    ).map((c) => c.toLowerCase())
  );

  const referralCols = new Set(
    (
      opts.referralCols ?? [
        'id',
        'campaign_id',
        'referrer_user_id',
        'referred_user_id',
        'status',
        'currency',
        'bonus_amount_usd_cents',
        'currency_review_status',
        'currency_review_notes',
        'bonus_amount_rwf',
        'created_at',
      ]
    ).map((c) => c.toLowerCase())
  );

  const campaigns = (opts.campaigns ?? []).map((r) => ({ ...r }));
  const marketingAccounts = (opts.marketingAccounts ?? []).map((r) => ({ ...r }));
  const referrals = (opts.referrals ?? []).map((r) => ({ ...r }));
  const archiveRows = (opts.archiveRows ?? []).map((r) => ({ ...r }));

  if (referrals.length > 0 && hasReferrals) {
    tableRowCounts.set('referrals', Math.max(referrals.length, tableRowCounts.get('referrals') ?? 0));
  }

  const appliedVersions = new Map<string, string>();
  for (const order of opts.appliedOrders ?? []) {
    const step = plan.find((p) => p.order === order);
    if (step) {
      appliedVersions.set(step.version, sha256File(step.relativeParts));
    }
  }

  const migrationRuns = new Map<
    string,
    { status: 'IN_PROGRESS' | 'FAILED' | 'COMPLETED'; lastIdx: number; total: number; err: string | null }
  >();
  if (opts.partialRun) {
    migrationRuns.set(opts.partialRun.version, { ...opts.partialRun });
  }

  const executedDdlLog: string[] = [];

  const getAllExistingTables = (): string[] => {
    const set = new Set<string>();
    if (hasSchemaMigrations) set.add('schema_migrations');
    if (hasSchemaMigrationRuns) set.add('schema_migration_runs');
    if (hasCampaigns) set.add('referral_campaigns');
    if (hasMarketing) set.add('referral_marketing_accounts');
    if (hasReferrals) set.add('referrals');
    if (hasArchive) set.add('referral_legacy_history_archive');
    if (hasWithdrawalRequests) set.add('wallet_withdrawal_requests');
    if (hasWithdrawalEvents) set.add('wallet_withdrawal_events');
    if (hasFinancialIdempotencyKeys) set.add('financial_idempotency_keys');
    for (const tbl of tableRowCounts.keys()) {
      set.add(tbl);
    }
    return [...set];
  };

  const handleSql = async (sql: string, params: any[] = []): Promise<[any, any]> => {
    const trimmed = sql.trim();

    if (/^SHOW TABLES$/i.test(trimmed)) {
      return [getAllExistingTables().map((t) => ({ Tables_in_aurum: t })), []];
    }
    const likeMatch = /^SHOW TABLES LIKE '([^']+)'$/i.exec(trimmed);
    if (likeMatch) {
      const target = likeMatch[1].toLowerCase();
      const exists = getAllExistingTables().includes(target);
      return [exists ? [{ Tables_in_aurum: target }] : [], []];
    }

    if (/INFORMATION_SCHEMA\.COLUMNS/i.test(trimmed)) {
      const table = String(params[0] || '').toLowerCase();
      if (table === 'referral_campaigns' && hasCampaigns) {
        return [[...campaignCols].map((col) => ({ column_name: col, char_max_len: col === 'currency' ? 32 : null })), []];
      }
      if (table === 'referrals' && hasReferrals) {
        return [[...referralCols].map((col) => ({ column_name: col, char_max_len: col === 'currency' ? 32 : null })), []];
      }
      if (table === 'referral_marketing_accounts' && hasMarketing) {
        return [
          ['id', 'name', 'currency', 'total_allocated', 'available_balance', 'reserved_balance', 'disbursed_balance'].map(
            (col) => ({ column_name: col, char_max_len: col === 'currency' ? 16 : null })
          ),
          [],
        ];
      }
      if (table === 'referral_legacy_history_archive' && hasArchive) {
        return [
          [
            'source_table',
            'source_id',
            'currency',
            'currency_review_status',
            'currency_review_notes',
            'bonus_amount_rwf',
            'min_qualifying_task_reward_rwf',
            'archived_at',
          ].map((col) => ({ column_name: col, char_max_len: col === 'currency' ? 32 : null })),
          [],
        ];
      }
      if (table === 'wallet_withdrawal_requests' && hasWithdrawalRequests) {
        return [
          ['id', 'status', 'reversal_status', 'reversal_submitted_by', 'reversal_submitted_at', 'reversal_verified_by', 'reversal_verified_at', 'reversal_verification_notes', 'reversal_evidence_source', 'reversal_evidence_reference', 'reversal_evidence_file_path', 'reversal_evidence_original_name', 'reversal_evidence_mime_type', 'reversal_evidence_size_bytes', 'reversal_evidence_sha256', 'reversal_reconciled_by', 'reversal_reconciled_at', 'reversal_reconciliation_notes', 'reversed_at', 'reversed_payout_tx_id'].map((col) => ({
            column_name: col,
            char_max_len: col === 'status' ? 48 : null,
          })),
          [],
        ];
      }
      return [[], []];
    }

    // V25 status-column safety checks
    if (/FROM wallet_withdrawal_requests/i.test(trimmed) && /CHAR_LENGTH\(status\)/i.test(trimmed)) {
      const statuses = opts.withdrawalRequestStatuses ?? [];
      let emptyCnt = 0;
      let overlenCnt = 0;
      let maxLen = 0;
      for (const s of statuses) {
        if (s === null || s === undefined || String(s).trim() === '') {
          emptyCnt++;
        } else {
          const len = String(s).length;
          if (len > 48) overlenCnt++;
          if (len > maxLen) maxLen = len;
        }
      }
      return [[{ empty_cnt: emptyCnt, overlen_cnt: overlenCnt, max_len: maxLen }], []];
    }

    if (/FROM wallet_withdrawal_events/i.test(trimmed) && /CHAR_LENGTH\(action\)/i.test(trimmed)) {
      const evts = opts.withdrawalEventRows ?? [];
      let badAction = 0;
      let badFrom = 0;
      let badTo = 0;
      let maxLen = 0;
      for (const e of evts) {
        for (const [key, val] of [
          ['action', e.action],
          ['from_status', e.from_status],
          ['to_status', e.to_status],
        ] as const) {
          const isEmpty = val === null || val === undefined || String(val).trim() === '';
          const len = val ? String(val).length : 0;
          if (len > maxLen) maxLen = len;
          if (isEmpty || len > 48) {
            if (key === 'action') badAction++;
            if (key === 'from_status') badFrom++;
            if (key === 'to_status') badTo++;
          }
        }
      }
      return [[{ bad_action_cnt: badAction, bad_from_cnt: badFrom, bad_to_cnt: badTo, max_len: maxLen }], []];
    }

    const countMatch = /^SELECT COUNT\(\*\) AS cnt FROM `([^`]+)`$/i.exec(trimmed);
    if (countMatch) {
      const tbl = countMatch[1].toLowerCase();
      if (tbl === 'referrals') {
        return [[{ cnt: Math.max(referrals.length, tableRowCounts.get('referrals') ?? 0) }], []];
      }
      return [[{ cnt: tableRowCounts.get(tbl) ?? 0 }], []];
    }

    if (/FROM referral_marketing_accounts ORDER BY id ASC/i.test(trimmed)) {
      return [
        marketingAccounts.map((m) => ({
          id: m.id,
          currency: m.currency,
          total_allocated: String(m.total_allocated ?? '0'),
          available_balance: String(m.available_balance ?? '0'),
          reserved_balance: String(m.reserved_balance ?? '0'),
          disbursed_balance: String(m.disbursed_balance ?? '0'),
        })),
        [],
      ];
    }

    if (/FROM\s+`?referral_campaigns`?\s+ORDER BY id ASC/i.test(trimmed) && /^SELECT/i.test(trimmed)) {
      return [
        campaigns.map((c) => {
          const out: Record<string, any> = {};
          for (const k of Object.keys(c)) {
            if (campaignCols.has(k.toLowerCase()) || k === 'id') {
              out[k] =
                (k === 'bonus_amount_rwf' || k === 'min_qualifying_task_reward_rwf') &&
                c[k] !== null &&
                c[k] !== undefined
                  ? String(c[k])
                  : c[k];
            }
          }
          return out;
        }),
        [],
      ];
    }

    if (/FROM\s+`?referrals`?\s+ORDER BY id ASC/i.test(trimmed) && /^SELECT/i.test(trimmed)) {
      return [
        referrals.map((r) => {
          const out: Record<string, any> = {};
          for (const k of Object.keys(r)) {
            if (referralCols.has(k.toLowerCase()) || k === 'id') {
              out[k] =
                k === 'bonus_amount_rwf' && r[k] !== null && r[k] !== undefined ? String(r[k]) : r[k];
            }
          }
          return out;
        }),
        [],
      ];
    }

    if (/FROM referral_legacy_history_archive/i.test(trimmed) && /^SELECT/i.test(trimmed)) {
      const filtered = /WHERE source_table IN/i.test(trimmed)
        ? archiveRows.filter((r) => r.source_table === 'referral_campaigns' || r.source_table === 'referrals')
        : archiveRows;
      return [filtered.map((r) => ({ ...r })), []];
    }

    if (/^DELETE FROM referral_legacy_history_archive WHERE source_table = \? AND source_id = \?/i.test(trimmed)) {
      executedDdlLog.push(trimmed);
      const [tbl, sid] = params;
      for (let i = archiveRows.length - 1; i >= 0; i--) {
        if (archiveRows[i].source_table === tbl && archiveRows[i].source_id === sid) {
          archiveRows.splice(i, 1);
        }
      }
      return [[], []];
    }

    if (/^CREATE TABLE IF NOT EXISTS referral_legacy_history_archive\b/i.test(trimmed)) {
      executedDdlLog.push(trimmed);
      hasArchive = true;
      return [[], []];
    }
    if (/^CREATE TABLE IF NOT EXISTS schema_migrations\b/i.test(trimmed)) {
      hasSchemaMigrations = true;
      return [[], []];
    }
    if (/^CREATE TABLE IF NOT EXISTS schema_migration_runs\b/i.test(trimmed)) {
      hasSchemaMigrationRuns = true;
      return [[], []];
    }
    if (/^CREATE TABLE IF NOT EXISTS financial_idempotency_keys\b/i.test(trimmed)) {
      executedDdlLog.push(trimmed);
      hasFinancialIdempotencyKeys = true;
      tableRowCounts.set('financial_idempotency_keys', tableRowCounts.get('financial_idempotency_keys') ?? 0);
      return [[], []];
    }

    if (/^ALTER TABLE referral_campaigns\b/i.test(trimmed)) {
      executedDdlLog.push(trimmed);
      for (const m of trimmed.matchAll(/DROP COLUMN IF EXISTS\s+([a-z0-9_]+)/gi)) {
        campaignCols.delete(m[1].toLowerCase());
      }
      return [[], []];
    }
    if (/^ALTER TABLE referrals\b/i.test(trimmed)) {
      executedDdlLog.push(trimmed);
      for (const m of trimmed.matchAll(/DROP COLUMN IF EXISTS\s+([a-z0-9_]+)/gi)) {
        referralCols.delete(m[1].toLowerCase());
      }
      return [[], []];
    }
    if (/^ALTER TABLE wallet_withdrawal_requests\b/i.test(trimmed) || /^ALTER TABLE wallet_withdrawal_events\b/i.test(trimmed)) {
      executedDdlLog.push(trimmed);
      return [[], []];
    }

    if (/v24_archive_preflight_guard/i.test(trimmed)) {
      throw new Error('SQL v24_archive_preflight_guard must NOT be executed in fresh-install path (archive table does not exist)');
    }

    if (/^SELECT version FROM schema_migrations WHERE version = \? LIMIT 1/i.test(trimmed)) {
      const ver = String(params[0] || '');
      return [appliedVersions.has(ver) ? [{ version: ver }] : [], []];
    }
    if (/^SELECT version FROM schema_migrations WHERE version IN/i.test(trimmed)) {
      const wanted = new Set(params.map((p) => String(p)));
      const matched = [...appliedVersions.keys()]
        .filter((v) => wanted.has(v))
        .map((version) => ({ version }));
      return [matched, []];
    }
    if (/^SELECT version, name, applied_at, checksum FROM schema_migrations/i.test(trimmed)) {
      return [
        [...appliedVersions.entries()].map(([version, checksum]) => ({
          version,
          name: version,
          applied_at: '2026-11-26 00:00:00',
          checksum,
        })),
        [],
      ];
    }
    if (/^SELECT version, checksum FROM schema_migrations WHERE version = \?/i.test(trimmed)) {
      const ver = String(params[0] || '');
      const cs = appliedVersions.get(ver);
      return [cs !== undefined ? [{ version: ver, checksum: cs }] : [], []];
    }
    if (/^INSERT(?: IGNORE)? INTO schema_migrations/i.test(trimmed)) {
      const [ver, , cs] = params;
      if (ver) {
        if (!appliedVersions.has(String(ver))) {
          appliedVersions.set(String(ver), String(cs || ''));
        }
      } else {
        appliedVersions.set(V25_MIGRATION_VERSION, sha256File(['db', 'migrations', '025_wallet_hardening_idempotency_and_reversal_proof.sql']));
      }
      return [[], []];
    }
    if (/^SELECT status FROM schema_migration_runs WHERE version = \? LIMIT 1/i.test(trimmed)) {
      const cur = migrationRuns.get(String(params[0] || ''));
      return [cur ? [{ status: cur.status }] : [], []];
    }
    if (/^SELECT version, name, status, statements_executed/i.test(trimmed)) {
      const rows = [...migrationRuns.entries()]
        .filter(([, r]) => r.status === 'IN_PROGRESS' || r.status === 'FAILED')
        .map(([version, r]) => ({
          version,
          name: version,
          status: r.status,
          statements_executed: r.lastIdx,
          total_statements: r.total,
          last_statement_index: r.lastIdx,
          error_message: r.err,
          started_at: '2026-11-26 00:00:00',
          updated_at: '2026-11-26 00:00:00',
        }));
      return [rows, []];
    }
    if (/^INSERT INTO schema_migration_runs/i.test(trimmed)) {
      const [ver, , , total] = params;
      if (trimmed.includes("'COMPLETED'")) {
        migrationRuns.set(String(ver), { status: 'COMPLETED', lastIdx: Number(total), total: Number(total), err: null });
      } else {
        migrationRuns.set(String(ver), { status: 'IN_PROGRESS', lastIdx: 0, total: Number(total), err: null });
      }
      return [[], []];
    }
    if (/^UPDATE schema_migration_runs\s+SET statements_executed/is.test(trimmed)) {
      const [, idx, ver] = params;
      const cur = migrationRuns.get(String(ver));
      if (cur) cur.lastIdx = Number(idx);
      return [[], []];
    }
    if (/^UPDATE schema_migration_runs\s+SET status = 'FAILED'/is.test(trimmed)) {
      const [, idx, errMsg, ver] = params;
      const cur = migrationRuns.get(String(ver));
      if (cur) {
        cur.status = 'FAILED';
        cur.lastIdx = Number(idx);
        cur.err = String(errMsg || '');
      }
      return [[], []];
    }
    if (/^UPDATE schema_migration_runs\s+SET status = 'COMPLETED'/is.test(trimmed)) {
      const [, idx, ver] = params;
      const cur = migrationRuns.get(String(ver));
      if (cur) {
        cur.status = 'COMPLETED';
        cur.lastIdx = Number(idx);
        cur.err = null;
      }
      return [[], []];
    }

    return [[], []];
  };

  const pool: any = {
    query: handleSql,
    execute: handleSql,
    end: async () => {},
    getConnection: async () => ({
      query: handleSql,
      execute: handleSql,
      release: () => {},
    }),
  };

  return {
    pool,
    appliedVersions,
    migrationRuns,
    campaignCols,
    referralCols,
    archiveRows,
    executedDdlLog,
    hasArchive: () => hasArchive,
  };
}

test('FRESH-01: Truly empty fresh DB permits V24 & V25 without fabricating archive rows, digests, or markers, and fails closed if tables are missing', async () => {
  // 1a. Pre-V24 truly empty DB where V24 legacy columns were already dropped and no archive exists
  const state = createFullStatefulPool({
    appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
    campaigns: [],
    marketingAccounts: [],
    referrals: [],
    campaignCols: ['id', 'code', 'currency', 'bonus_amount_usd_cents', 'created_at'],
    referralCols: ['id', 'campaign_id', 'currency', 'bonus_amount_usd_cents', 'created_at'],
    archiveTableExists: false,
  });

  const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
  runner.attachPoolForTesting(state.pool);

  const preStatus = await runner.verifyMigrationState();
  assert.equal(preStatus.canSafelyMigrate, true);
  assert.equal(preStatus.v24ArchiveStatus?.classification, 'FRESH_INSTALL_NO_HISTORICAL_RECORDS');
  assert.equal(preStatus.v24ArchiveStatus?.freshInstallVerification.verified, true);
  assert.equal(preStatus.v24ArchiveStatus?.freshInstallVerification.mode, 'TRULY_EMPTY');
  assert.equal(preStatus.v24ArchiveStatus?.canProceedWithV24Ddl, true);
  assert.equal(preStatus.v24ArchiveStatus?.requiresBackupRestoration, false);

  const plan = await runner.planV24FreshInstallRecovery();
  assert.equal(plan.canApply, true);
  assert.deepEqual(plan.remainingCampaignLegacyColumns, []);
  assert.deepEqual(plan.remainingReferralLegacyColumns, []);

  // Run controlled migrations V24 + V25 + V26 + V27 cleanly without backup or fabricated archive
  const res = await runner.runSchemaMigration({ dryRun: false });
  assert.equal(res.success, true);
  assert.deepEqual(res.appliedVersions, [
    V24_MIGRATION_VERSION,
    V25_MIGRATION_VERSION,
    V26_MIGRATION_VERSION,
    V27_MIGRATION_VERSION,
  ]);
  assert.equal(res.verification.v24ArchiveStatus?.classification, 'V24_APPLIED_FRESH_INSTALL_VERIFIED');
  assert.equal(state.hasArchive(), false, 'Must NOT fabricate referral_legacy_history_archive table on verified fresh install');
  assert.equal(state.archiveRows.length, 0, 'Must NOT fabricate archive rows, digests, or certification markers');

  // 1b. Fail-closed: if ANY required V1-V23 table is missing from SHOW TABLES, fresh-install verification MUST fail
  const missingTblState = createFullStatefulPool({
    appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
    omittedTables: ['wallet_transactions'],
    campaignCols: ['id', 'code', 'currency', 'bonus_amount_usd_cents', 'created_at'],
    referralCols: ['id', 'campaign_id', 'currency', 'bonus_amount_usd_cents', 'created_at'],
    archiveTableExists: false,
  });
  const missingRunner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
  missingRunner.attachPoolForTesting(missingTblState.pool);
  const missingReport = await missingRunner.inspectV24ArchiveState();
  assert.equal(missingReport.freshInstallVerification.verified, false);
  assert.ok(missingReport.freshInstallVerification.missingRequiredTables.includes('wallet_transactions'));
  assert.equal(missingReport.classification, 'ARCHIVE_INCOMPLETE_BACKUP_REQUIRED');
  assert.equal(missingReport.requiresBackupRestoration, true);
});

test('FRESH-02: Fresh DB with ref_camp_default & default marketing config verifies system defaults, permits V24 without backup/fabrication, rejects tampered defaults, and works at runtime', async () => {
  // 2a. Staging-like state: V1-V23 applied, ref_camp_default + ref_camp_usd_default + zero-balance marketing accounts present,
  // legacy columns missing/dropped without archive table
  const state = createFullStatefulPool({
    appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
    campaigns: [DEFAULT_REF_CAMP_DEFAULT, DEFAULT_REF_CAMP_USD_DEFAULT],
    marketingAccounts: DEFAULT_MARKETING_ACCOUNTS,
    referrals: [],
    campaignCols: ['id', 'code', 'name', 'is_active', 'currency', 'bonus_amount_usd_cents', 'min_qualifying_task_reward_usd_cents', 'created_at'],
    referralCols: ['id', 'campaign_id', 'referrer_user_id', 'referred_user_id', 'status', 'currency', 'bonus_amount_usd_cents', 'created_at'],
    archiveTableExists: false,
  });

  const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
  runner.attachPoolForTesting(state.pool);

  const plan = await runner.planV24FreshInstallRecovery();
  assert.equal(plan.canApply, true);
  assert.equal(plan.freshInstallVerification.verified, true);
  assert.equal(plan.freshInstallVerification.mode, 'DEFAULT_SYSTEM_CONFIG_ONLY');
  assert.equal(plan.freshInstallVerification.refCampDefaultVerifiedAsSystemDefault, true);
  assert.deepEqual(plan.freshInstallVerification.defaultCampaignIdsPresent, [
    'ref_camp_default',
    'ref_camp_usd_default',
  ]);

  // Refuses recovery without explicit operator confirmation
  await assert.rejects(
    () => runner.applyV24FreshInstallRecovery({ approvedByOperator: false }),
    (err: unknown) => err instanceof V24ArchiveError && err.code === 'V24_ARCHIVE_BACKUP_REQUIRED'
  );

  // Applies fresh-install V24 recovery cleanly without fabricating archive records/digests/markers
  const applyRes = await runner.applyV24FreshInstallRecovery({ approvedByOperator: true });
  assert.equal(applyRes.applied, true);
  assert.equal(applyRes.recordedV24Migration, true);
  assert.equal(applyRes.postReport.classification, 'V24_APPLIED_FRESH_INSTALL_VERIFIED');
  assert.equal(state.hasArchive(), false);
  assert.equal(state.archiveRows.length, 0);

  // Apply remaining V25 + V26 + V27 cleanly
  const v25Res = await runner.runSchemaMigration({ dryRun: false });
  assert.equal(v25Res.success, true);
  assert.deepEqual(v25Res.appliedVersions, [
    V25_MIGRATION_VERSION,
    V26_MIGRATION_VERSION,
    V27_MIGRATION_VERSION,
  ]);
  assert.equal(v25Res.verification.isUpToDate, true);
  assert.equal(v25Res.verification.v24ArchiveStatus?.classification, 'V24_APPLIED_FRESH_INSTALL_VERIFIED');

  // Read-only staging inspector accurately distinguishes v24FreshInstallVerified=true and archiveCertified=false
  const executor: ReadOnlyQueryExecutor = {
    async queryAll<T = any>(sql: string, params: any[] = []): Promise<T[]> {
      assertReadOnlySql(sql);
      const [rows] = await state.pool.query(sql, params);
      return (Array.isArray(rows) ? rows : []) as T[];
    },
    async queryOne<T = any>(sql: string, params: any[] = []): Promise<T | null> {
      assertReadOnlySql(sql);
      const [rows] = await state.pool.query(sql, params);
      return (Array.isArray(rows) && rows.length > 0 ? rows[0] : null) as T | null;
    },
  };
  const stagingReport = await inspectStagingDatabaseReadOnly(
    executor,
    {
      AURUM_ENV: 'staging',
      NODE_ENV: 'production',
      DATABASE_DRIVER: 'mysql',
      MYSQL_HOST: '127.0.0.1',
      MYSQL_USER: 'newsycpt_aurum_stage',
      MYSQL_DATABASE: 'newsycpt_paidstaged',
      AURUM_STAGING_DB_ALLOWLIST: 'newsycpt_paidstaged',
      MYSQL_PROD_DATABASE: 'newsycpt_paid',
    },
    process.cwd()
  );
  assert.equal(stagingReport.schemaCapabilities.v24FreshInstallVerified, true);
  assert.equal(stagingReport.schemaCapabilities.referralLegacyHistoryArchiveCertified, false);
  assert.equal(stagingReport.schemaCapabilities.referralLegacyHistoryArchiveTableExists, false);

  // 2b. Modified/tampered ref_camp_default MUST fail verification
  const tamperedState = createFullStatefulPool({
    appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
    campaigns: [
      { ...DEFAULT_REF_CAMP_DEFAULT, bonus_amount_rwf: 9500 },
      DEFAULT_REF_CAMP_USD_DEFAULT,
    ],
    marketingAccounts: DEFAULT_MARKETING_ACCOUNTS,
    campaignCols: ['id', 'code', 'currency', 'bonus_amount_usd_cents', 'bonus_amount_rwf', 'min_qualifying_task_reward_rwf'],
    referralCols: ['id', 'campaign_id', 'currency', 'bonus_amount_usd_cents'],
  });
  const tamperedConn = await tamperedState.pool.getConnection();
  const tamperedCheck = await verifyFreshInstallState(tamperedConn);
  assert.equal(tamperedCheck.verified, false);
  assert.equal(tamperedCheck.refCampDefaultVerifiedAsSystemDefault, false);

  // 2c. Runtime referralService supports clean post-V24 USD referrals without fabricated archive table
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aurum-fresh-refsvc-'));
  const dbPath = path.join(tmpDir, `${crypto.randomUUID()}.db`);
  const prevDriver = process.env.DATABASE_DRIVER;
  process.env.DATABASE_DRIVER = 'sqlite';
  const sqliteDb = await initSqliteDevDatabase(dbPath);
  try {
    await sqliteDb.execute('DROP TABLE IF EXISTS referral_legacy_history_archive');
    await sqliteDb.execute(
      `INSERT OR IGNORE INTO referral_campaigns (id, code, name, is_active, currency, bonus_amount_usd_cents, min_qualifying_task_reward_usd_cents)
       VALUES ('ref_camp_usd_default', 'AURUM_ONE_LEVEL_USD', 'USD Default', 1, 'USD', 200, 100)`
    );

    const attached = await attachArchivedReferralHistory(sqliteDb, {
      id: 'ref-clean-fresh-usd',
      campaign_id: 'ref_camp_usd_default',
      currency: 'USD',
      bonus_amount_usd_cents: 200,
    });
    assert.equal(attached.currency, 'USD');
    assert.equal(attached.currency_review_status, 'VERIFIED');
    assert.equal(attached.legacy_history_archived, false);

    // Must still reject non-USD or ref_camp_default rows with 409 when archive does not exist
    await assert.rejects(
      () =>
        attachArchivedReferralHistory(sqliteDb, {
          id: 'ref-non-usd-rogue',
          campaign_id: 'ref_camp_default',
          currency: 'RWF',
          bonus_amount_usd_cents: null,
        }),
      (e: any) => e?.statusCode === 409 && e?.code === 'LEGACY_REFERRAL_ARCHIVE_UNAVAILABLE'
    );
  } finally {
    process.env.DATABASE_DRIVER = prevDriver;
    await sqliteDb.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FRESH-03: Database containing historical referral records MUST block fresh-install recovery and preserve V24 backup safeguards', async () => {
  const state = createFullStatefulPool({
    appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
    campaigns: [
      DEFAULT_REF_CAMP_DEFAULT,
      DEFAULT_REF_CAMP_USD_DEFAULT,
      { id: 'camp_custom_legacy', code: 'CUSTOM_LEGACY', currency: 'RWF', bonus_amount_usd_cents: null },
    ],
    marketingAccounts: DEFAULT_MARKETING_ACCOUNTS,
    referrals: [
      {
        id: 'ref_hist_1',
        campaign_id: 'camp_custom_legacy',
        currency: 'RWF',
        bonus_amount_usd_cents: null,
      },
    ],
    campaignCols: ['id', 'code', 'currency', 'bonus_amount_usd_cents'],
    referralCols: ['id', 'campaign_id', 'currency', 'bonus_amount_usd_cents'],
    archiveTableExists: false,
  });

  const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
  runner.attachPoolForTesting(state.pool);

  const report = await runner.inspectV24ArchiveState();
  assert.equal(report.classification, 'ARCHIVE_INCOMPLETE_BACKUP_REQUIRED');
  assert.equal(report.freshInstallVerification.verified, false);
  assert.equal(report.freshInstallVerification.hasHistoricalRecords, true);
  assert.ok(report.freshInstallVerification.unexpectedReferralCampaignIds.includes('camp_custom_legacy'));
  assert.equal(report.requiresBackupRestoration, true);

  const plan = await runner.planV24FreshInstallRecovery();
  assert.equal(plan.canApply, false);

  await assert.rejects(
    () => runner.applyV24FreshInstallRecovery({ approvedByOperator: true }),
    (err: unknown) => err instanceof V24ArchiveError && err.code === 'V24_ARCHIVE_BACKUP_REQUIRED'
  );
  await assert.rejects(
    () => runner.runSchemaMigration({ dryRun: false, allowPartialResume: true }),
    (err: unknown) => err instanceof V24ArchiveError && err.code === 'V24_ARCHIVE_BACKUP_REQUIRED'
  );
  assert.equal(state.executedDdlLog.length, 0, 'Must execute ZERO DDL when historical referral records exist');
});

test('FRESH-04: Incomplete/partially executed V24 recovers cleanly on verified fresh install and halts when historical records exist', async () => {
  // 4a. Partial V24 on verified fresh install:
  // - schema_migration_runs has V24 FAILED at 4/8
  // - 2 campaign columns dropped, 2 campaign columns + 3 referral columns remain
  // - stale V24_ARCHIVE_INCOMPLETE marker present in archive table with 0 archived data rows
  const partialFreshState = createFullStatefulPool({
    appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
    campaigns: [DEFAULT_REF_CAMP_DEFAULT, DEFAULT_REF_CAMP_USD_DEFAULT],
    marketingAccounts: DEFAULT_MARKETING_ACCOUNTS,
    referrals: [],
    campaignCols: [
      'id',
      'code',
      'currency',
      'bonus_amount_usd_cents',
      'bonus_amount_rwf',
      'min_qualifying_task_reward_rwf',
    ],
    referralCols: [
      'id',
      'campaign_id',
      'currency',
      'bonus_amount_usd_cents',
      'currency_review_status',
      'currency_review_notes',
      'bonus_amount_rwf',
    ],
    archiveTableExists: true,
    archiveRows: [
      {
        source_table: V24_ARCHIVE_STATE_TABLE,
        source_id: V24_ARCHIVE_INCOMPLETE_ID,
        currency: 'IN_PROGRESS',
        currency_review_status: 'PENDING',
        currency_review_notes: 'Interrupted V24 run',
        bonus_amount_rwf: null,
        min_qualifying_task_reward_rwf: null,
      },
    ],
    partialRun: {
      version: V24_MIGRATION_VERSION,
      status: 'FAILED',
      lastIdx: 4,
      total: 8,
      err: 'Simulated interruption mid-V24',
    },
  });

  const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
  runner.attachPoolForTesting(partialFreshState.pool);

  // Without --resume-partial, halts cleanly
  await assert.rejects(
    () => runner.applyV24FreshInstallRecovery({ approvedByOperator: true, allowPartialResume: false }),
    /Partial\/failed V24 run detected/i
  );

  // Read-only plan accurately identifies remaining 5 legacy columns and stale incomplete marker
  const plan = await runner.planV24FreshInstallRecovery();
  assert.equal(plan.canApply, true);
  assert.equal(plan.hasStaleIncompleteMarker, true);
  assert.deepEqual(plan.remainingCampaignLegacyColumns, [
    'bonus_amount_rwf',
    'min_qualifying_task_reward_rwf',
  ]);
  assert.deepEqual(plan.remainingReferralLegacyColumns, [
    'currency_review_status',
    'currency_review_notes',
    'bonus_amount_rwf',
  ]);

  // With --confirm-v24-fresh-install --resume-partial: clears ONLY stale INCOMPLETE marker, drops ONLY 5 remaining columns, never writes V24_ARCHIVE_COMPLETE
  const recovered = await runner.applyV24FreshInstallRecovery({
    approvedByOperator: true,
    allowPartialResume: true,
  });
  assert.equal(recovered.applied, true);
  assert.equal(recovered.clearedStaleIncompleteMarker, true);
  assert.equal(recovered.droppedStatementsCount, 5);
  assert.equal(recovered.recordedV24Migration, true);
  assert.equal(recovered.postReport.classification, 'V24_APPLIED_FRESH_INSTALL_VERIFIED');
  assert.equal(
    partialFreshState.archiveRows.some((r) => r.source_id === V24_ARCHIVE_COMPLETE_ID),
    false,
    'Must NOT fabricate V24_ARCHIVE_COMPLETE marker on fresh-install recovery'
  );
  assert.equal(partialFreshState.archiveRows.length, 0);

  // 4b. Partial V24 on database WITH historical records MUST refuse fresh-install recovery
  const partialHistState = createFullStatefulPool({
    appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
    campaigns: [DEFAULT_REF_CAMP_DEFAULT],
    referrals: [{ id: 'ref_existing_1', campaign_id: 'ref_camp_default', currency: 'RWF' }],
    campaignCols: ['id', 'code', 'currency', 'bonus_amount_usd_cents'],
    referralCols: ['id', 'campaign_id', 'currency', 'bonus_amount_usd_cents'],
    partialRun: {
      version: V24_MIGRATION_VERSION,
      status: 'FAILED',
      lastIdx: 3,
      total: 8,
      err: 'Partial V24 with history',
    },
  });
  const histRunner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
  histRunner.attachPoolForTesting(partialHistState.pool);
  await assert.rejects(
    () => histRunner.applyV24FreshInstallRecovery({ approvedByOperator: true, allowPartialResume: true }),
    (err: unknown) => err instanceof V24ArchiveError && err.code === 'V24_ARCHIVE_BACKUP_REQUIRED'
  );
});

test('FRESH-05: Database with existing wallet or financial records (even with 0 referrals) MUST reject fresh-install recovery', async () => {
  const financialTablesToTest: Array<{ label: string; opts: FullFreshPoolOptions }> = [
    { label: 'wallets non-empty', opts: { tableRowCounts: { wallets: 1 } } },
    { label: 'wallet_transactions non-empty', opts: { tableRowCounts: { wallet_transactions: 3 } } },
    { label: 'wallet_deposit_requests non-empty', opts: { tableRowCounts: { wallet_deposit_requests: 1 } } },
    { label: 'wallet_withdrawal_requests non-empty', opts: { tableRowCounts: { wallet_withdrawal_requests: 1 } } },
    { label: 'client_deposits non-empty', opts: { tableRowCounts: { client_deposits: 2 } } },
    { label: 'company_funds non-empty', opts: { tableRowCounts: { company_funds: 1 } } },
    {
      label: 'non-zero marketing reserve balance',
      opts: {
        marketingAccounts: [
          {
            ...DEFAULT_MARKETING_ACCOUNTS[1],
            total_allocated: 5000,
            available_balance: 5000,
          },
        ],
      },
    },
  ];

  for (const scenario of financialTablesToTest) {
    const state = createFullStatefulPool({
      appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
      campaigns: [DEFAULT_REF_CAMP_DEFAULT, DEFAULT_REF_CAMP_USD_DEFAULT],
      marketingAccounts: scenario.opts.marketingAccounts ?? DEFAULT_MARKETING_ACCOUNTS,
      tableRowCounts: scenario.opts.tableRowCounts,
      referrals: [],
      campaignCols: ['id', 'code', 'currency', 'bonus_amount_usd_cents'],
      referralCols: ['id', 'campaign_id', 'currency', 'bonus_amount_usd_cents'],
      archiveTableExists: false,
    });
    const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
    runner.attachPoolForTesting(state.pool);

    const report = await runner.inspectV24ArchiveState();
    assert.equal(report.freshInstallVerification.verified, false, `${scenario.label} must not verify as fresh`);
    assert.equal(report.freshInstallVerification.hasHistoricalRecords, true, `${scenario.label} must flag historical records`);
    assert.equal(report.classification, 'ARCHIVE_INCOMPLETE_BACKUP_REQUIRED', `${scenario.label} must require backup`);

    await assert.rejects(
      () => runner.applyV24FreshInstallRecovery({ approvedByOperator: true }),
      (err: unknown) => err instanceof V24ArchiveError && err.code === 'V24_ARCHIVE_BACKUP_REQUIRED'
    );
    await assert.rejects(
      () => runner.runSchemaMigration({ dryRun: false, allowPartialResume: true }),
      (err: unknown) => err instanceof V24ArchiveError && err.code === 'V24_ARCHIVE_BACKUP_REQUIRED'
    );
    assert.equal(state.executedDdlLog.length, 0, `${scenario.label}: zero DDL permitted`);
  }
});

test('FRESH-06: V25 status-column preflight safety guard, explicit startup migration policy, and DRC/Rwanda market configs', async () => {
  // 6a. V25 status-column check passes for valid statuses <= 48 chars
  const validV25State = createFullStatefulPool({
    appliedOrders: Array.from({ length: 24 }, (_, i) => i + 1),
    campaigns: [DEFAULT_REF_CAMP_DEFAULT, DEFAULT_REF_CAMP_USD_DEFAULT],
    marketingAccounts: DEFAULT_MARKETING_ACCOUNTS,
    campaignCols: ['id', 'code', 'currency', 'bonus_amount_usd_cents'],
    referralCols: ['id', 'campaign_id', 'currency', 'bonus_amount_usd_cents'],
    withdrawalRequestStatuses: ['PENDING_REVIEW', 'APPROVED', 'PAYOUT_SENT', 'REVERSED', 'REJECTED'],
    withdrawalEventRows: [
      { action: 'PAYOUT_REVERSAL_REQUESTED', from_status: 'PAYOUT_SENT', to_status: 'REVERSAL_PENDING_VERIFICATION' },
    ],
  });
  const validRunner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
  validRunner.attachPoolForTesting(validV25State.pool);
  const v25Safety = await validRunner.verifyV25StatusColumnSafety();
  assert.equal(v25Safety.safe, true);
  assert.ok(v25Safety.maxStatusLength <= 48);
  assert.ok(v25Safety.maxEventLength <= 48);

  const v25Res = await validRunner.runSchemaMigration({ dryRun: false });
  assert.equal(v25Res.success, true);
  assert.deepEqual(v25Res.appliedVersions, [
    V25_MIGRATION_VERSION,
    V26_MIGRATION_VERSION,
    V27_MIGRATION_VERSION,
  ]);

  // 6b. V25 halts BEFORE MODIFY COLUMN if status/action > 48 chars or NULL/empty exists
  const unsafeV25State = createFullStatefulPool({
    appliedOrders: Array.from({ length: 24 }, (_, i) => i + 1),
    campaigns: [DEFAULT_REF_CAMP_DEFAULT, DEFAULT_REF_CAMP_USD_DEFAULT],
    marketingAccounts: DEFAULT_MARKETING_ACCOUNTS,
    campaignCols: ['id', 'code', 'currency', 'bonus_amount_usd_cents'],
    referralCols: ['id', 'campaign_id', 'currency', 'bonus_amount_usd_cents'],
    withdrawalRequestStatuses: ['THIS_CUSTOM_STATUS_IS_WAY_LONGER_THAN_FORTY_EIGHT_CHARACTERS'],
  });
  const unsafeRunner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
  unsafeRunner.attachPoolForTesting(unsafeV25State.pool);
  await assert.rejects(
    () => unsafeRunner.runSchemaMigration({ dryRun: false }),
    /Refusing V25 status-column modification/i
  );
  assert.equal(
    unsafeV25State.executedDdlLog.some((s) => /MODIFY COLUMN status/i.test(s)),
    false,
    'V25 MODIFY COLUMN must never execute when status values exceed VARCHAR(48)'
  );

  // 6c. Startup policy prohibits AUTO_MIGRATE_ON_STARTUP=true in ALL environments & rejects pending migrations
  const autoBlocked = evaluateStartupMigrationPolicy({
    env: { AURUM_ENV: 'development', NODE_ENV: 'development', AUTO_MIGRATE_ON_STARTUP: 'true' },
  });
  assert.equal(autoBlocked.allowed, false);
  assert.equal(autoBlocked.errorCode, 'AUTO_MIGRATE_PROHIBITED');

  const upToDateVerification = await validRunner.verifyMigrationState();
  const allowedFreshPostV25 = evaluateStartupMigrationPolicy({
    env: { AURUM_ENV: 'staging', NODE_ENV: 'production' },
    verification: upToDateVerification,
  });
  assert.equal(allowedFreshPostV25.allowed, true);

  // 6d. Market configuration (DRC & USD operational, Rwanda/CDF legacy support, .env.example keys) preserved
  assert.equal(MARKET_CONFIG.countryCode, 'CD');
  assert.equal(MARKET_CONFIG.defaultLanguage, 'fr');
  assert.equal(MARKET_CONFIG.primaryCurrency, 'USD');
  assert.deepEqual([...MARKET_CONFIG.legacyCurrencies], ['CDF', 'RWF']);
  assert.equal(resolveCountryIso2('Rwanda'), 'RW');
  assert.equal(resolveCountryIso2('DRC'), 'CD');
  const envExample = fs.readFileSync(path.resolve(process.cwd(), '.env.example'), 'utf8');
  for (const requiredKey of ['PESAPAL_ENV=', 'PESAPAL_CONSUMER_KEY=', 'MYSQL_DATABASE=', 'AUTO_MIGRATE_ON_STARTUP=']) {
    assert.ok(envExample.includes(requiredKey), `.env.example must preserve ${requiredKey}`);
  }
});
