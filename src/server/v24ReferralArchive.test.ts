import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MysqlDatabase } from './dbMysql.ts';
import {
  computeV24ArchiveRecordsDigest,
  inspectV24ArchiveState,
  normalizeExactNullableBigInt,
  parseV24CertificationMetadata,
  recoverAndCertifyV24Archive,
  V24ArchiveError,
  V24_ARCHIVE_COMPLETE_ID,
  V24_ARCHIVE_INCOMPLETE_ID,
  V24_ARCHIVE_STATE_TABLE,
  V24_ARCHIVE_TABLE,
  V24_MIGRATION_VERSION,
} from './v24ReferralArchive.ts';
import {
  assertReferralUsdDecisionAllowed,
  attachArchivedReferralHistory,
  normalizeHistoricalReferralRow,
} from './referralService.ts';
import {
  inspectStagingDatabaseReadOnly,
  type ReadOnlyQueryExecutor,
} from './stagingInspector.ts';
import { assertReadOnlySql } from './stagingCompatibility.ts';
import { initSqliteDevDatabase } from './db.ts';

function sha256File(relParts: string[]): string {
  return crypto
    .createHash('sha256')
    .update(fs.readFileSync(path.resolve(process.cwd(), ...relParts), 'utf8'), 'utf8')
    .digest('hex');
}

interface MockV24DbOptions {
  appliedOrders?: number[];
  partialRun?: {
    version: string;
    status: 'IN_PROGRESS' | 'FAILED';
    lastIdx: number;
    total: number;
    err: string | null;
  } | null;
  hasSchemaMigrations?: boolean;
  hasSchemaMigrationRuns?: boolean;
  campaignsTableExists?: boolean;
  referralsTableExists?: boolean;
  archiveTableExists?: boolean;
  archiveCurrencyMaxLen?: number;
  campaignCols?: string[];
  referralCols?: string[];
  campaigns?: Record<string, any>[];
  referrals?: Record<string, any>[];
  archiveRows?: Record<string, any>[];
  interruptOnDropStatementIndex?: number | null;
  interruptOnArchiveInsertIndex?: number | null;
  forceFailSqlGuard?: boolean;
}

function createV24MockPool(opts: MockV24DbOptions = {}) {
  const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
  const plan = runner.getMigrationPlan();

  let hasSchemaMigrations = opts.hasSchemaMigrations ?? true;
  let hasSchemaMigrationRuns = opts.hasSchemaMigrationRuns ?? true;
  let campaignsTableExists = opts.campaignsTableExists ?? true;
  let referralsTableExists = opts.referralsTableExists ?? true;
  let archiveTableExists = opts.archiveTableExists ?? false;
  let archiveCurrencyMaxLen = opts.archiveCurrencyMaxLen ?? 32;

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
  const referrals = (opts.referrals ?? []).map((r) => ({ ...r }));
  const archiveRows = (opts.archiveRows ?? []).map((r) => ({ ...r }));

  const appliedVersions = new Map<string, string>();
  for (const order of opts.appliedOrders ?? Array.from({ length: 23 }, (_, i) => i + 1)) {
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
    migrationRuns.set(opts.partialRun.version, {
      status: opts.partialRun.status,
      lastIdx: opts.partialRun.lastIdx,
      total: opts.partialRun.total,
      err: opts.partialRun.err,
    });
  }

  const executedDropStatements: string[] = [];
  let dropCount = 0;
  let archiveDataInsertCount = 0;
  let interruptArmed =
    opts.interruptOnDropStatementIndex !== undefined && opts.interruptOnDropStatementIndex !== null;
  let archiveInsertInterruptArmed =
    opts.interruptOnArchiveInsertIndex !== undefined && opts.interruptOnArchiveInsertIndex !== null;

  const projectSqlValue = (rawVal: any, col: string, useCastChar: boolean): any => {
    if (rawVal === undefined || rawVal === null) return null;
    if (useCastChar && (col === 'bonus_amount_rwf' || col === 'min_qualifying_task_reward_rwf')) {
      return typeof rawVal === 'bigint' ? rawVal.toString(10) : String(rawVal);
    }
    return rawVal;
  };

  const evaluateSqlGuard = () => {
    if (opts.forceFailSqlGuard) {
      const err: any = new Error('Simulated SQL guard rejection: Subquery returns more than 1 row');
      err.code = 'ER_SUBQUERY_NO_1_ROW';
      err.errno = 1242;
      throw err;
    }
    if (!archiveTableExists) {
      const err: any = new Error("Table 'aurum_test.referral_legacy_history_archive' doesn't exist");
      err.code = 'ER_NO_SUCH_TABLE';
      err.errno = 1146;
      throw err;
    }
    const completeMarker = archiveRows.find(
      (r) => r.source_table === V24_ARCHIVE_STATE_TABLE && r.source_id === V24_ARCHIVE_COMPLETE_ID
    );
    const archivedCampsCount = archiveRows.filter((r) => r.source_table === 'referral_campaigns').length;
    const archivedRefsCount = archiveRows.filter((r) => r.source_table === 'referrals').length;
    const meta = completeMarker
      ? parseV24CertificationMetadata(completeMarker.currency_review_notes)
      : null;
    const completeMarkerValid =
      Boolean(completeMarker) &&
      completeMarker!.currency === 'CERTIFIED' &&
      completeMarker!.currency_review_status === 'VERIFIED' &&
      meta !== null &&
      String(completeMarker!.bonus_amount_rwf ?? '') === String(archivedCampsCount) &&
      String(completeMarker!.min_qualifying_task_reward_rwf ?? '') === String(archivedRefsCount) &&
      meta.campaignsCount === archivedCampsCount &&
      meta.referralsCount === archivedRefsCount;
    const hasIncomplete = archiveRows.some(
      (r) => r.source_table === V24_ARCHIVE_STATE_TABLE && r.source_id === V24_ARCHIVE_INCOMPLETE_ID
    );
    const missingCamp = campaigns.some(
      (c) => !archiveRows.some((a) => a.source_table === 'referral_campaigns' && String(a.source_id) === String(c.id))
    );
    const missingRef = referrals.some(
      (r) => !archiveRows.some((a) => a.source_table === 'referrals' && String(a.source_id) === String(r.id))
    );
    if (!completeMarkerValid || hasIncomplete || missingCamp || missingRef) {
      const err: any = new Error('Subquery returns more than 1 row');
      err.code = 'ER_SUBQUERY_NO_1_ROW';
      err.errno = 1242;
      throw err;
    }
  };

  const handleSql = async (sql: string, params: any[] = []): Promise<[any, any]> => {
    const trimmed = sql.trim();

    if (/^SHOW TABLES LIKE '([^']+)'/i.test(trimmed)) {
      const tbl = /^SHOW TABLES LIKE '([^']+)'/i.exec(trimmed)![1].toLowerCase();
      const map: Record<string, boolean> = {
        schema_migrations: hasSchemaMigrations,
        schema_migration_runs: hasSchemaMigrationRuns,
        referral_campaigns: campaignsTableExists,
        referrals: referralsTableExists,
        referral_legacy_history_archive: archiveTableExists,
      };
      return [map[tbl] ? [{ Table: tbl }] : [], []];
    }

    if (/^SHOW TABLES$/i.test(trimmed)) {
      const rows: any[] = [];
      if (hasSchemaMigrations) rows.push({ Tables_in_staging: 'schema_migrations' });
      if (hasSchemaMigrationRuns) rows.push({ Tables_in_staging: 'schema_migration_runs' });
      if (campaignsTableExists) rows.push({ Tables_in_staging: 'referral_campaigns' });
      if (referralsTableExists) rows.push({ Tables_in_staging: 'referrals' });
      if (archiveTableExists) rows.push({ Tables_in_staging: 'referral_legacy_history_archive' });
      return [rows, []];
    }

    if (/INFORMATION_SCHEMA\.COLUMNS/i.test(trimmed)) {
      const tbl = String(params[0] || '').toLowerCase();
      if (tbl === 'referral_campaigns' && campaignsTableExists) {
        return [
          [...campaignCols].map((c) => ({
            column_name: c,
            col: c,
            char_max_len: c === 'currency' ? 32 : null,
          })),
          [],
        ];
      }
      if (tbl === 'referrals' && referralsTableExists) {
        return [
          [...referralCols].map((c) => ({
            column_name: c,
            col: c,
            char_max_len: c === 'currency' ? 32 : null,
          })),
          [],
        ];
      }
      if (tbl === V24_ARCHIVE_TABLE && archiveTableExists) {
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
          ].map((c) => ({
            column_name: c,
            col: c,
            char_max_len: c === 'currency' ? archiveCurrencyMaxLen : null,
          })),
          [],
        ];
      }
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
    if (/^CREATE TABLE IF NOT EXISTS referral_legacy_history_archive\b/i.test(trimmed)) {
      archiveTableExists = true;
      archiveCurrencyMaxLen = /currency VARCHAR\(16\)/i.test(trimmed) ? 16 : 32;
      return [[], []];
    }
    if (/^ALTER TABLE referral_legacy_history_archive MODIFY COLUMN currency VARCHAR\(32\)/i.test(trimmed)) {
      archiveCurrencyMaxLen = 32;
      return [[], []];
    }

    if (/v24_archive_preflight_guard/i.test(trimmed)) {
      evaluateSqlGuard();
      return [[{ v24_archive_preflight_guard: 'AURUM_V24_PREFLIGHT_OK' }], []];
    }

    if (/^ALTER TABLE referral_campaigns\b/i.test(trimmed)) {
      for (const m of trimmed.matchAll(/DROP COLUMN IF EXISTS\s+([a-z0-9_]+)/gi)) {
        dropCount++;
        if (interruptArmed && dropCount === opts.interruptOnDropStatementIndex) {
          interruptArmed = false;
          const err: any = new Error('Simulated mid-V24 connection loss during DDL');
          err.code = 'PROTOCOL_CONNECTION_LOST';
          throw err;
        }
        executedDropStatements.push(`referral_campaigns.${m[1].toLowerCase()}`);
        campaignCols.delete(m[1].toLowerCase());
      }
      return [[], []];
    }

    if (/^ALTER TABLE referrals\b/i.test(trimmed)) {
      for (const m of trimmed.matchAll(/DROP COLUMN IF EXISTS\s+([a-z0-9_]+)/gi)) {
        dropCount++;
        if (interruptArmed && dropCount === opts.interruptOnDropStatementIndex) {
          interruptArmed = false;
          const err: any = new Error('Simulated mid-V24 connection loss during DDL');
          err.code = 'PROTOCOL_CONNECTION_LOST';
          throw err;
        }
        executedDropStatements.push(`referrals.${m[1].toLowerCase()}`);
        referralCols.delete(m[1].toLowerCase());
      }
      return [[], []];
    }

    if (/^SELECT .* FROM referral_legacy_history_archive\b/is.test(trimmed)) {
      if (!archiveTableExists) {
        const err: any = new Error("Table 'referral_legacy_history_archive' doesn't exist");
        err.code = 'ER_NO_SUCH_TABLE';
        err.errno = 1146;
        throw err;
      }
      const useCastChar = /CAST\s*\(\s*`?bonus_amount_rwf`?\s+AS\s+CHAR\s*\)/i.test(trimmed);
      let out = [...archiveRows];
      if (/WHERE source_table IN/i.test(trimmed)) {
        out = out.filter((r) => r.source_table === 'referral_campaigns' || r.source_table === 'referrals');
      }
      out.sort((a, b) =>
        `${a.source_table}:${a.source_id}`.localeCompare(`${b.source_table}:${b.source_id}`)
      );
      return [
        out.map((r) => ({
          ...r,
          bonus_amount_rwf: projectSqlValue(r.bonus_amount_rwf, 'bonus_amount_rwf', useCastChar),
          min_qualifying_task_reward_rwf: projectSqlValue(
            r.min_qualifying_task_reward_rwf,
            'min_qualifying_task_reward_rwf',
            useCastChar
          ),
        })),
        [],
      ];
    }

    if (/^SELECT .* FROM `?referral_campaigns`?/is.test(trimmed)) {
      const useCastChar = /CAST\s*\(\s*`?bonus_amount_rwf`?\s+AS\s+CHAR\s*\)/i.test(trimmed);
      const sorted = [...campaigns].sort((a, b) => String(a.id).localeCompare(String(b.id)));
      return [
        sorted.map((row) => {
          const projected: Record<string, any> = {};
          for (const col of campaignCols) {
            projected[col] = projectSqlValue(row[col], col, useCastChar);
          }
          return projected;
        }),
        [],
      ];
    }

    if (/^SELECT .* FROM `?referrals`?\s+GROUP BY/is.test(trimmed)) {
      return [[], []];
    }

    if (/^SELECT .* FROM `?referrals`?/is.test(trimmed)) {
      if (/COUNT\(\*\)/i.test(trimmed)) {
        return [[{ cnt: referrals.length }], []];
      }
      const useCastChar = /CAST\s*\(\s*`?bonus_amount_rwf`?\s+AS\s+CHAR\s*\)/i.test(trimmed);
      const sorted = [...referrals].sort((a, b) => String(a.id).localeCompare(String(b.id)));
      return [
        sorted.map((row) => {
          const projected: Record<string, any> = {};
          for (const col of referralCols) {
            projected[col] = projectSqlValue(row[col], col, useCastChar);
          }
          return projected;
        }),
        [],
      ];
    }

    if (/^INSERT INTO referral_legacy_history_archive\b/i.test(trimmed)) {
      if (/ON DUPLICATE KEY UPDATE/i.test(trimmed)) {
        const [
          source_table,
          source_id,
          currency_review_notes,
          bonus_amount_rwf,
          min_qualifying_task_reward_rwf,
        ] = params;
        const idx = archiveRows.findIndex(
          (r) => r.source_table === source_table && r.source_id === source_id
        );
        const row = {
          source_table,
          source_id,
          currency: 'CERTIFIED',
          currency_review_status: 'VERIFIED',
          currency_review_notes,
          bonus_amount_rwf,
          min_qualifying_task_reward_rwf,
          archived_at: '2026-11-25 12:00:00',
        };
        if (idx >= 0) archiveRows[idx] = row;
        else archiveRows.push(row);
        return [[], []];
      }

      const [
        source_table,
        source_id,
        currency,
        currency_review_status,
        currency_review_notes,
        bonus_amount_rwf,
        min_qualifying_task_reward_rwf,
      ] = params;

      if (
        source_table !== V24_ARCHIVE_STATE_TABLE &&
        archiveInsertInterruptArmed
      ) {
        archiveDataInsertCount++;
        if (archiveDataInsertCount === opts.interruptOnArchiveInsertIndex) {
          archiveInsertInterruptArmed = false;
          const err: any = new Error('Simulated crash during archive row insertion');
          err.code = 'PROTOCOL_CONNECTION_LOST';
          throw err;
        }
      }

      if (currency !== null && currency !== undefined && String(currency).length > archiveCurrencyMaxLen) {
        const err: any = new Error(`Data too long for column 'currency' (max ${archiveCurrencyMaxLen})`);
        err.code = 'ER_DATA_TOO_LONG';
        err.errno = 1406;
        throw err;
      }

      if (archiveRows.some((r) => r.source_table === source_table && r.source_id === source_id)) {
        const err: any = new Error(`Duplicate entry '${source_table}-${source_id}' for key 'PRIMARY'`);
        err.code = 'ER_DUP_ENTRY';
        err.errno = 1062;
        throw err;
      }

      archiveRows.push({
        source_table,
        source_id,
        currency,
        currency_review_status,
        currency_review_notes,
        bonus_amount_rwf,
        min_qualifying_task_reward_rwf,
        archived_at: '2026-11-25 12:00:00',
      });
      return [[], []];
    }

    if (/^DELETE FROM referral_legacy_history_archive WHERE source_table = \? AND source_id = \?/i.test(trimmed)) {
      const [tbl, sid] = params;
      for (let i = archiveRows.length - 1; i >= 0; i--) {
        if (archiveRows[i].source_table === tbl && archiveRows[i].source_id === sid) {
          archiveRows.splice(i, 1);
        }
      }
      return [[], []];
    }

    if (/^SELECT version, name, applied_at, checksum FROM schema_migrations/i.test(trimmed)) {
      return [
        [...appliedVersions.entries()].map(([version, checksum]) => ({
          version,
          name: version,
          applied_at: '2026-11-24 00:00:00',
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
    if (/^SELECT version FROM schema_migrations WHERE version = \? LIMIT 1/i.test(trimmed)) {
      const ver = String(params[0] || '');
      return [appliedVersions.has(ver) ? [{ version: ver }] : [], []];
    }
    if (/^SELECT version, checksum FROM schema_migrations$/i.test(trimmed)) {
      return [
        [...appliedVersions.entries()].map(([version, checksum]) => ({ version, checksum })),
        [],
      ];
    }
    if (/^INSERT IGNORE INTO schema_migrations/i.test(trimmed)) {
      const [ver, , cs] = params;
      if (!appliedVersions.has(ver)) appliedVersions.set(ver, String(cs || ''));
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
          started_at: '2026-11-25 00:00:00',
          updated_at: '2026-11-25 00:00:00',
        }));
      return [rows, []];
    }
    if (/^SELECT version, status, last_statement_index, error_message FROM schema_migration_runs/i.test(trimmed)) {
      const rows = [...migrationRuns.entries()]
        .filter(([, r]) => r.status !== 'COMPLETED')
        .map(([version, r]) => ({
          version,
          status: r.status,
          last_statement_index: r.lastIdx,
          error_message: r.err,
        }));
      return [rows, []];
    }
    if (/^INSERT INTO schema_migration_runs/i.test(trimmed)) {
      const [ver, , , total] = params;
      migrationRuns.set(String(ver), { status: 'IN_PROGRESS', lastIdx: 0, total: Number(total), err: null });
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
    campaignCols,
    referralCols,
    campaigns,
    referrals,
    archiveRows,
    appliedVersions,
    migrationRuns,
    executedDropStatements,
  };
}

function buildCertifiedV24ArchiveRows(
  camps: Record<string, any>[],
  refs: Record<string, any>[],
  certifiedAt: string = '2026-11-25 10:00:00'
) {
  const archivedCamps = camps.map((c) => ({
    source_table: 'referral_campaigns',
    source_id: String(c.id),
    currency: c.currency ?? null,
    currency_review_status: c.currency_review_status ?? null,
    currency_review_notes: c.currency_review_notes ?? null,
    bonus_amount_rwf: c.bonus_amount_rwf ?? null,
    min_qualifying_task_reward_rwf: c.min_qualifying_task_reward_rwf ?? null,
    archived_at: certifiedAt,
  }));
  const archivedRefs = refs.map((r) => ({
    source_table: 'referrals',
    source_id: String(r.id),
    currency: r.currency ?? null,
    currency_review_status: r.currency_review_status ?? null,
    currency_review_notes: r.currency_review_notes ?? null,
    bonus_amount_rwf: r.bonus_amount_rwf ?? null,
    min_qualifying_task_reward_rwf: null,
    archived_at: certifiedAt,
  }));
  const digest = computeV24ArchiveRecordsDigest(archivedCamps as any, archivedRefs as any);
  const completeRow = {
    source_table: V24_ARCHIVE_STATE_TABLE,
    source_id: V24_ARCHIVE_COMPLETE_ID,
    currency: 'CERTIFIED',
    currency_review_status: 'VERIFIED',
    currency_review_notes: JSON.stringify({
      version: 2,
      campaignsCount: archivedCamps.length,
      referralsCount: archivedRefs.length,
      recordsDigest: digest,
      certifiedAt,
    }),
    bonus_amount_rwf: archivedCamps.length,
    min_qualifying_task_reward_rwf: archivedRefs.length,
    archived_at: certifiedAt,
  };
  return [completeRow, ...archivedCamps, ...archivedRefs];
}

const SAMPLE_CAMPAIGNS = [
  {
    id: 'ref_camp_default',
    code: 'AURUM_ONE_LEVEL',
    name: 'Legacy RWF Campaign',
    is_active: 0,
    currency: 'RWF',
    bonus_amount_usd_cents: null,
    min_qualifying_task_reward_usd_cents: null,
    currency_review_status: 'VERIFIED',
    currency_review_notes: 'Legacy RWF baseline campaign preserved read-only',
    bonus_amount_rwf: 2000,
    min_qualifying_task_reward_rwf: 1000,
    created_at: '2026-04-01 00:00:00',
  },
  {
    id: 'ref_camp_usd_default',
    code: 'AURUM_ONE_LEVEL_USD',
    name: 'AURUM One-Level USD',
    is_active: 1,
    currency: 'USD',
    bonus_amount_usd_cents: 200,
    min_qualifying_task_reward_usd_cents: 100,
    currency_review_status: 'VERIFIED',
    currency_review_notes: 'Canonical USD campaign',
    bonus_amount_rwf: 0,
    min_qualifying_task_reward_rwf: 0,
    created_at: '2026-11-23 00:00:00',
  },
  {
    id: 'camp_null_hist',
    code: 'CUSTOM_UNCLASSIFIED',
    name: 'Unclassified Custom',
    is_active: 0,
    currency: null,
    bonus_amount_usd_cents: null,
    min_qualifying_task_reward_usd_cents: null,
    currency_review_status: 'REQUIRES_REVIEW',
    currency_review_notes: null,
    bonus_amount_rwf: null,
    min_qualifying_task_reward_rwf: null,
    created_at: '2026-05-01 00:00:00',
  },
];

const SAMPLE_REFERRALS = [
  {
    id: 'ref-rwf-1',
    campaign_id: 'ref_camp_default',
    currency: 'RWF',
    bonus_amount_usd_cents: null,
    currency_review_status: 'LEGACY_READ_ONLY',
    currency_review_notes: 'Historical 2000 RWF bonus',
    bonus_amount_rwf: 2000,
    created_at: '2026-05-10 00:00:00',
  },
  {
    id: 'ref-cdf-1',
    campaign_id: 'camp_null_hist',
    currency: 'CDF',
    bonus_amount_usd_cents: null,
    currency_review_status: 'LEGACY_READ_ONLY',
    currency_review_notes: 'Historical 5000 CDF deposit bonus',
    bonus_amount_rwf: 5000,
    created_at: '2026-06-20 00:00:00',
  },
  {
    id: 'ref-unknown-1',
    campaign_id: 'camp_null_hist',
    currency: 'UNKNOWN',
    bonus_amount_usd_cents: null,
    currency_review_status: 'REQUIRES_REVIEW',
    currency_review_notes: 'Missing reward currency source in V22',
    bonus_amount_rwf: 0,
    created_at: '2026-07-01 00:00:00',
  },
  {
    id: 'ref-conflict-1',
    campaign_id: 'camp_null_hist',
    currency: 'REQUIRES_REVIEW',
    bonus_amount_usd_cents: null,
    currency_review_status: 'CONFLICT_REQUIRES_REVIEW',
    currency_review_notes: 'Reward said RWF while task said CDF',
    bonus_amount_rwf: 1500,
    created_at: '2026-07-05 00:00:00',
  },
  {
    id: 'ref-usd-1',
    campaign_id: 'ref_camp_usd_default',
    currency: 'USD',
    bonus_amount_usd_cents: 200,
    currency_review_status: 'VERIFIED',
    currency_review_notes: 'Clean USD referral',
    bonus_amount_rwf: 0,
    created_at: '2026-11-24 00:00:00',
  },
];

test('V24-01: Normal pre-V24 upgrade archives RWF/CDF/USD/NULL/UNKNOWN/conflict records verbatim with zero conversion', async () => {
  const state = createV24MockPool({
    appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
    campaigns: SAMPLE_CAMPAIGNS,
    referrals: SAMPLE_REFERRALS,
    archiveTableExists: false,
  });

  const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
  runner.attachPoolForTesting(state.pool);

  const preStatus = await runner.verifyMigrationState();
  assert.equal(preStatus.v24ArchiveStatus?.classification, 'ARCHIVE_INCOMPLETE_RECOVERABLE');
  assert.equal(preStatus.canSafelyMigrate, true);

  const res = await runner.runSchemaMigration({ dryRun: false });
  assert.equal(res.success, true);
  assert.ok(res.appliedVersions.includes(V24_MIGRATION_VERSION));
  assert.equal(res.verification.v24ArchiveStatus?.classification, 'V24_APPLIED_ARCHIVE_VERIFIED');
  assert.equal(res.verification.v24ArchiveStatus?.digestVerified, true);

  // Legacy columns dropped from live tables only AFTER archive certification
  assert.equal(state.campaignCols.has('bonus_amount_rwf'), false);
  assert.equal(state.campaignCols.has('min_qualifying_task_reward_rwf'), false);
  assert.equal(state.campaignCols.has('currency_review_status'), false);
  assert.equal(state.campaignCols.has('currency_review_notes'), false);
  assert.equal(state.referralCols.has('bonus_amount_rwf'), false);
  assert.equal(state.referralCols.has('currency_review_status'), false);
  assert.equal(state.referralCols.has('currency_review_notes'), false);

  // Archived evidence preserves NULLs, 0s, RWF amounts, CDF, UNKNOWN, notes verbatim
  const campNull = state.archiveRows.find(
    (r) => r.source_table === 'referral_campaigns' && r.source_id === 'camp_null_hist'
  );
  assert.equal(campNull?.currency, null);
  assert.equal(campNull?.currency_review_status, 'REQUIRES_REVIEW');
  assert.equal(campNull?.currency_review_notes, null);
  assert.equal(campNull?.bonus_amount_rwf, null);

  const refRwf = state.archiveRows.find(
    (r) => r.source_table === 'referrals' && r.source_id === 'ref-rwf-1'
  );
  assert.equal(refRwf?.currency, 'RWF');
  assert.equal(refRwf?.bonus_amount_rwf, '2000');
  assert.equal(refRwf?.currency_review_status, 'LEGACY_READ_ONLY');

  const refUnknown = state.archiveRows.find(
    (r) => r.source_table === 'referrals' && r.source_id === 'ref-unknown-1'
  );
  assert.equal(refUnknown?.currency, 'UNKNOWN');
  assert.equal(refUnknown?.bonus_amount_rwf, '0');
  assert.equal(refUnknown?.currency_review_notes, 'Missing reward currency source in V22');
});

test('V24-02: Repeated archive recovery runs are strictly idempotent without duplicating rows or changing timestamps', async () => {
  const state = createV24MockPool({
    appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
    campaigns: SAMPLE_CAMPAIGNS,
    referrals: SAMPLE_REFERRALS,
    archiveTableExists: false,
  });

  const conn = await state.pool.getConnection();
  const first = await recoverAndCertifyV24Archive(conn);
  assert.equal(first.action, 'ARCHIVED_AND_CERTIFIED');
  assert.equal(first.insertedCampaignRows, SAMPLE_CAMPAIGNS.length);
  assert.equal(first.insertedReferralRows, SAMPLE_REFERRALS.length);

  // Give existing data rows a sentinel timestamp to confirm second run doesn't touch/reinsert them
  for (const r of state.archiveRows) {
    if (r.source_table !== V24_ARCHIVE_STATE_TABLE) {
      r.archived_at = '2026-11-24 01:02:03';
    }
  }
  const countBefore = state.archiveRows.length;

  const second = await recoverAndCertifyV24Archive(conn);
  assert.equal(second.action, 'ALREADY_CERTIFIED');
  assert.equal(second.insertedCampaignRows, 0);
  assert.equal(second.insertedReferralRows, 0);
  assert.equal(state.archiveRows.length, countBefore);
  assert.ok(
    state.archiveRows
      .filter((r) => r.source_table !== V24_ARCHIVE_STATE_TABLE)
      .every((r) => r.archived_at === '2026-11-24 01:02:03')
  );
});

test('V24-03: Conflicts between surviving source columns and archive halt immediately without overwriting or running DDL', async () => {
  const conflictFields: Array<{
    target: 'campaign' | 'referral';
    field: string;
    archiveOverride: any;
  }> = [
    { target: 'campaign', field: 'currency', archiveOverride: 'CDF' },
    { target: 'campaign', field: 'bonus_amount_rwf', archiveOverride: 9999 },
    { target: 'campaign', field: 'min_qualifying_task_reward_rwf', archiveOverride: 555 },
    { target: 'referral', field: 'currency', archiveOverride: 'USD' },
    { target: 'referral', field: 'currency_review_status', archiveOverride: 'VERIFIED' },
    { target: 'referral', field: 'currency_review_notes', archiveOverride: 'Altered note' },
    { target: 'referral', field: 'bonus_amount_rwf', archiveOverride: 1234 },
  ];

  for (const tc of conflictFields) {
    const archiveRows = buildCertifiedV24ArchiveRows(SAMPLE_CAMPAIGNS, SAMPLE_REFERRALS);
    const targetRow = archiveRows.find(
      (r) =>
        r.source_table === (tc.target === 'campaign' ? 'referral_campaigns' : 'referrals') &&
        r.source_id === (tc.target === 'campaign' ? 'ref_camp_default' : 'ref-rwf-1')
    )!;
    (targetRow as any)[tc.field] = tc.archiveOverride;

    const state = createV24MockPool({
      appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
      campaigns: SAMPLE_CAMPAIGNS,
      referrals: SAMPLE_REFERRALS,
      archiveTableExists: true,
      archiveRows,
    });
    const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
    runner.attachPoolForTesting(state.pool);

    await assert.rejects(
      () => runner.runSchemaMigration({ dryRun: false }),
      (err: unknown) => {
        assert.ok(err instanceof V24ArchiveError);
        assert.equal(err.code, 'V24_ARCHIVE_CONFLICT');
        assert.ok(
          err.report.conflicts.some(
            (c) =>
              c.sourceTable === (tc.target === 'campaign' ? 'referral_campaigns' : 'referrals') &&
              c.column === tc.field
          )
        );
        return true;
      }
    );
    assert.equal(state.executedDropStatements.length, 0);
    // Neither archive nor source was overwritten
    assert.equal((targetRow as any)[tc.field], tc.archiveOverride);
  }
});

test('V24-04: Partial archive with intact source columns recovers missing rows even if stale COMPLETE or INCOMPLETE markers exist', async () => {
  // Archive has 1 campaign, stale V24_ARCHIVE_COMPLETE (for old subset), plus V24_ARCHIVE_INCOMPLETE
  const partialRows = [
    ...buildCertifiedV24ArchiveRows([SAMPLE_CAMPAIGNS[0]], []),
    {
      source_table: V24_ARCHIVE_STATE_TABLE,
      source_id: V24_ARCHIVE_INCOMPLETE_ID,
      currency: null,
      currency_review_status: 'PENDING',
      currency_review_notes: 'Simulated stale incomplete marker',
      bonus_amount_rwf: null,
      min_qualifying_task_reward_rwf: null,
    },
  ];
  // Remove digest metadata or mismatch -> wait: buildCertifiedV24ArchiveRows sets count=1,0 which mismatches actual? No, count matches [0] = 1,0!
  // So actual rows in archive match metadata (1,0), meaning digestVerified === true, while unarchived rows remain in live tables with intact columns!
  const state = createV24MockPool({
    appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
    campaigns: SAMPLE_CAMPAIGNS,
    referrals: SAMPLE_REFERRALS,
    archiveTableExists: true,
    archiveRows: partialRows,
  });

  const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
  runner.attachPoolForTesting(state.pool);

  const report = await runner.inspectV24ArchiveState();
  assert.equal(report.classification, 'ARCHIVE_INCOMPLETE_RECOVERABLE');
  assert.equal(report.hasIncompleteMarker, true);
  assert.deepEqual(report.campaigns.unarchivedRowIds, ['camp_null_hist', 'ref_camp_usd_default']);
  assert.equal(report.referrals.unarchivedRowIds.length, SAMPLE_REFERRALS.length);

  const res = await runner.runSchemaMigration({ dryRun: false });
  assert.equal(res.success, true);
  assert.equal(
    state.archiveRows.some((r) => r.source_id === V24_ARCHIVE_INCOMPLETE_ID),
    false,
    'V24_ARCHIVE_INCOMPLETE marker must be cleared after certified recovery'
  );
  assert.equal(res.verification.v24ArchiveStatus?.classification, 'V24_APPLIED_ARCHIVE_VERIFIED');
});

test('V24-05: Partial V24 DDL interruption after certified archive halts without allowPartialResume and resumes cleanly with it', async () => {
  // Drop interrupted on statement #4 (third DROP COLUMN in referral_campaigns)
  const state = createV24MockPool({
    appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
    campaigns: SAMPLE_CAMPAIGNS,
    referrals: SAMPLE_REFERRALS,
    archiveTableExists: false,
    interruptOnDropStatementIndex: 3,
  });

  const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
  runner.attachPoolForTesting(state.pool);

  // Attempt 1 archives cleanly, executes 2 campaign drops, then interrupts on drop #3
  await assert.rejects(
    () => runner.runSchemaMigration({ dryRun: false }),
    (err: any) => err?.name === 'MigrationExecutionError'
  );
  assert.equal(state.campaignCols.has('currency_review_status'), false);
  assert.equal(state.campaignCols.has('bonus_amount_rwf'), true);
  assert.equal(state.appliedVersions.has(V24_MIGRATION_VERSION), false);
  assert.equal(state.migrationRuns.get(V24_MIGRATION_VERSION)?.status, 'FAILED');

  // Inspect state: archive is certified complete even though referral_campaigns is missing 2 columns!
  const midVerify = await runner.verifyMigrationState();
  assert.equal(midVerify.v24ArchiveStatus?.classification, 'ARCHIVE_COMPLETE_VERIFIED');
  assert.equal(midVerify.partialMigrations.length, 1);
  assert.equal(midVerify.canSafelyMigrate, false);

  // Retry WITHOUT allowPartialResume must halt cleanly
  await assert.rejects(
    () => runner.runSchemaMigration({ dryRun: false }),
    /Partial\/failed migration run detected without explicit recovery flag/i
  );

  // Retry WITH allowPartialResume completes remaining V24 + V25 cleanly
  const resumed = await runner.runSchemaMigration({ dryRun: false, allowPartialResume: true });
  assert.equal(resumed.success, true);
  assert.ok(resumed.appliedVersions.includes(V24_MIGRATION_VERSION));
  assert.equal(resumed.verification.v24ArchiveStatus?.classification, 'V24_APPLIED_ARCHIVE_VERIFIED');
});

test('V24-06: Partial V24 DDL where referral_campaigns dropped after archival while referrals still has legacy cols & unarchived rows recovers referrals safely', async () => {
  // Archive only contains campaigns + old complete marker, while referral_campaigns already dropped 2 columns and referrals has intact cols + unarchived rows
  const archiveRows = buildCertifiedV24ArchiveRows(SAMPLE_CAMPAIGNS, []);
  const state = createV24MockPool({
    appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
    campaigns: SAMPLE_CAMPAIGNS,
    referrals: SAMPLE_REFERRALS,
    campaignCols: ['id', 'code', 'currency', 'bonus_amount_usd_cents', 'bonus_amount_rwf', 'created_at'],
    archiveTableExists: true,
    archiveRows,
  });

  const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
  runner.attachPoolForTesting(state.pool);

  const pre = await runner.verifyMigrationState();
  assert.equal(pre.v24ArchiveStatus?.classification, 'ARCHIVE_INCOMPLETE_RECOVERABLE');
  assert.deepEqual(pre.v24ArchiveStatus?.campaigns.unarchivedRowIds, []);
  assert.equal(pre.v24ArchiveStatus?.referrals.unarchivedRowIds.length, SAMPLE_REFERRALS.length);

  const res = await runner.runSchemaMigration({ dryRun: false, allowPartialResume: true });
  assert.equal(res.success, true);
  assert.equal(res.verification.v24ArchiveStatus?.referrals.archivedRowsCount, SAMPLE_REFERRALS.length);
  assert.equal(res.verification.v24ArchiveStatus?.classification, 'V24_APPLIED_ARCHIVE_VERIFIED');
});

test('V24-07: Partial V24 DDL where legacy columns were dropped WITHOUT complete archive requires backup and refuses DROP DDL even with allowPartialResume', async () => {
  const unrecoverableCases = [
    {
      label: 'missing_archive_table_after_drop',
      archiveTableExists: false,
      archiveRows: [],
      campaignCols: ['id', 'currency', 'bonus_amount_usd_cents', 'created_at'],
    },
    {
      label: 'unarchived_campaign_after_drop',
      archiveTableExists: true,
      archiveRows: buildCertifiedV24ArchiveRows(SAMPLE_CAMPAIGNS.slice(0, 1), SAMPLE_REFERRALS),
      campaignCols: ['id', 'currency', 'bonus_amount_usd_cents', 'created_at'],
    },
    {
      label: 'incomplete_marker_with_dropped_cols',
      archiveTableExists: true,
      archiveRows: [
        ...buildCertifiedV24ArchiveRows(SAMPLE_CAMPAIGNS, SAMPLE_REFERRALS),
        { source_table: V24_ARCHIVE_STATE_TABLE, source_id: V24_ARCHIVE_INCOMPLETE_ID },
      ],
      campaignCols: ['id', 'currency', 'bonus_amount_usd_cents', 'created_at'],
    },
  ];

  for (const c of unrecoverableCases) {
    const state = createV24MockPool({
      appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
      campaigns: SAMPLE_CAMPAIGNS,
      referrals: SAMPLE_REFERRALS,
      campaignCols: c.campaignCols,
      archiveTableExists: c.archiveTableExists,
      archiveRows: c.archiveRows,
    });
    const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
    runner.attachPoolForTesting(state.pool);

    const status = await runner.verifyMigrationState();
    assert.equal(status.v24ArchiveStatus?.classification, 'ARCHIVE_INCOMPLETE_BACKUP_REQUIRED', c.label);
    assert.equal(status.canSafelyMigrate, false, c.label);

    await assert.rejects(
      () => runner.runSchemaMigration({ dryRun: false, allowPartialResume: true }),
      (err: unknown) => err instanceof V24ArchiveError && err.code === 'V24_ARCHIVE_BACKUP_REQUIRED'
    );
    assert.equal(state.executedDropStatements.length, 0, `${c.label}: zero DROP statements may execute`);
  }
});

test('V24-08: Tampered or truncated archive failing SHA-256 certification digest triggers ARCHIVE_INCOMPLETE_BACKUP_REQUIRED and halts before DDL', async () => {
  const tamperedArchive = buildCertifiedV24ArchiveRows(SAMPLE_CAMPAIGNS, SAMPLE_REFERRALS);
  // Tamper with certification metadata digest (e.g. simulate missing/altered row count or hash)
  const certRow = tamperedArchive.find((r) => r.source_id === V24_ARCHIVE_COMPLETE_ID)!;
  const meta = JSON.parse(certRow.currency_review_notes);
  meta.recordsDigest = '0'.repeat(64);
  certRow.currency_review_notes = JSON.stringify(meta);

  const state = createV24MockPool({
    appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
    campaigns: SAMPLE_CAMPAIGNS,
    referrals: SAMPLE_REFERRALS,
    archiveTableExists: true,
    archiveRows: tamperedArchive,
  });

  const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
  runner.attachPoolForTesting(state.pool);

  const status = await runner.verifyMigrationState();
  assert.equal(status.v24ArchiveStatus?.digestVerified, false);
  assert.equal(status.v24ArchiveStatus?.classification, 'ARCHIVE_INCOMPLETE_BACKUP_REQUIRED');
  assert.equal(status.canSafelyMigrate, false);

  await assert.rejects(
    () => runner.runSchemaMigration({ dryRun: false }),
    (err: unknown) => err instanceof V24ArchiveError && err.code === 'V24_ARCHIVE_BACKUP_REQUIRED'
  );
  assert.equal(state.executedDropStatements.length, 0);
});

test('V24-09: Empty source tables recover and certify deterministically cleanly', async () => {
  const state = createV24MockPool({
    appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
    campaigns: [],
    referrals: [],
    archiveTableExists: false,
  });

  const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
  runner.attachPoolForTesting(state.pool);

  const res = await runner.runSchemaMigration({ dryRun: false });
  assert.equal(res.success, true);
  assert.equal(res.verification.v24ArchiveStatus?.classification, 'V24_APPLIED_ARCHIVE_VERIFIED');
  assert.equal(res.verification.v24ArchiveStatus?.certificationMetadata?.campaignsCount, 0);
  assert.equal(res.verification.v24ArchiveStatus?.certificationMetadata?.referralsCount, 0);
});

test('V24-10: Legacy VARCHAR(16) archive currency column is widened to VARCHAR(32) before archiving 24-char values like CONFLICT_REQUIRES_REVIEW', async () => {
  const state = createV24MockPool({
    appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
    campaigns: [
      {
        id: 'camp_long_curr',
        currency: 'CONFLICT_REQUIRES_REVIEW',
        currency_review_status: 'CONFLICT_REQUIRES_REVIEW',
        currency_review_notes: '24-char status in currency col',
        bonus_amount_rwf: 2000,
        min_qualifying_task_reward_rwf: 1000,
      },
    ],
    referrals: [],
    archiveTableExists: true,
    archiveCurrencyMaxLen: 16,
    archiveRows: [],
  });

  const conn = await state.pool.getConnection();
  const ddlLog: string[] = [];
  const res = await recoverAndCertifyV24Archive(conn, (sql) => ddlLog.push(sql));

  assert.equal(res.widenedArchiveCurrencyColumn, true);
  assert.ok(ddlLog.some((s) => /MODIFY COLUMN currency VARCHAR\(32\)/i.test(s)));
  assert.equal(res.report.archiveCurrencyMaxLength, 32);
  assert.equal(res.report.classification, 'ARCHIVE_COMPLETE_VERIFIED');
  const archived = state.archiveRows.find((r) => r.source_id === 'camp_long_curr');
  assert.equal(archived?.currency, 'CONFLICT_REQUIRES_REVIEW');
});

test('V24-11: Post-V24 schema_migrations verification distinguishes V24_APPLIED_ARCHIVE_VERIFIED (with new USD rows) vs V24_APPLIED_ARCHIVE_UNCERTIFIED', async () => {
  // Valid post-V24 state: historical rows are certified in archive, PLUS a new post-V24 USD row exists
  const postV24Camps = [
    ...SAMPLE_CAMPAIGNS.map(({ currency_review_status, currency_review_notes, bonus_amount_rwf, min_qualifying_task_reward_rwf, ...rest }) => rest),
  ];
  const postV24Refs = [
    ...SAMPLE_REFERRALS.map(({ currency_review_status, currency_review_notes, bonus_amount_rwf, ...rest }) => rest),
    {
      id: 'ref-new-post-v24-usd',
      campaign_id: 'ref_camp_usd_default',
      currency: 'USD',
      bonus_amount_usd_cents: 200,
      created_at: '2026-11-25 14:00:00', // after archive certifiedAt 2026-11-25 10:00:00
    },
  ];
  const validArchive = buildCertifiedV24ArchiveRows(SAMPLE_CAMPAIGNS, SAMPLE_REFERRALS, '2026-11-25 10:00:00');

  const okState = createV24MockPool({
    appliedOrders: Array.from({ length: 24 }, (_, i) => i + 1),
    campaigns: postV24Camps,
    referrals: postV24Refs,
    campaignCols: ['id', 'code', 'currency', 'bonus_amount_usd_cents', 'created_at'],
    referralCols: ['id', 'campaign_id', 'currency', 'bonus_amount_usd_cents', 'created_at'],
    archiveTableExists: true,
    archiveRows: validArchive,
  });

  const okRunner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
  okRunner.attachPoolForTesting(okState.pool);
  const okStatus = await okRunner.verifyMigrationState();
  assert.equal(okStatus.v24ArchiveStatus?.classification, 'V24_APPLIED_ARCHIVE_VERIFIED');
  assert.equal(okStatus.canSafelyMigrate, true);

  // Uncertified post-V24 state: V24 recorded, but archive table dropped/missing or unarchived RWF row exists
  const badState = createV24MockPool({
    appliedOrders: Array.from({ length: 24 }, (_, i) => i + 1),
    campaigns: postV24Camps,
    referrals: [
      ...postV24Refs,
      {
        id: 'ref-unarchived-rwf',
        campaign_id: 'ref_camp_default',
        currency: 'RWF',
        bonus_amount_usd_cents: null,
        created_at: '2026-11-25 14:00:00',
      },
    ],
    campaignCols: ['id', 'code', 'currency', 'bonus_amount_usd_cents', 'created_at'],
    referralCols: ['id', 'campaign_id', 'currency', 'bonus_amount_usd_cents', 'created_at'],
    archiveTableExists: true,
    archiveRows: validArchive,
  });

  const badRunner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
  badRunner.attachPoolForTesting(badState.pool);
  const badStatus = await badRunner.verifyMigrationState();
  assert.equal(badStatus.v24ArchiveStatus?.classification, 'V24_APPLIED_ARCHIVE_UNCERTIFIED');
  assert.equal(badStatus.canSafelyMigrate, false);
  await assert.rejects(
    () => badRunner.runSchemaMigration({ dryRun: false }),
    (err: unknown) => err instanceof V24ArchiveError && err.code === 'V24_ARCHIVE_CERTIFICATION_FAILED'
  );
});

test('V24-12: Direct manual SQL preflight guard in 024_clean_usd_referral_schema.sql blocks DROP COLUMN when archive, marker, or any row is missing', async () => {
  const sqlPath = path.resolve(process.cwd(), 'db', 'migrations', '024_clean_usd_referral_schema.sql');
  const rawSql = fs.readFileSync(sqlPath, 'utf8');
  const statements = (new MysqlDatabase() as any).splitSqlStatements(rawSql) as string[];
  assert.equal(statements.length, 8, 'Expected 1 preflight guard SELECT + 7 DROP COLUMN statements in 024 SQL');
  assert.match(statements[0], /v24_archive_preflight_guard/i);
  assert.match(rawSql, /Direct manual execution of this SQL file is PROHIBITED/i);

  // Guard blocks when archive table missing (ER_NO_SUCH_TABLE)
  {
    const state = createV24MockPool({ campaigns: SAMPLE_CAMPAIGNS, referrals: SAMPLE_REFERRALS, archiveTableExists: false });
    const conn = await state.pool.getConnection();
    await assert.rejects(() => conn.query(statements[0]), (err: any) => err?.errno === 1146);
  }

  // Guard blocks when V24_ARCHIVE_COMPLETE marker missing (ER_SUBQUERY_NO_1_ROW)
  {
    const rowsNoMarker = buildCertifiedV24ArchiveRows(SAMPLE_CAMPAIGNS, SAMPLE_REFERRALS).filter(
      (r) => r.source_id !== V24_ARCHIVE_COMPLETE_ID
    );
    const state = createV24MockPool({
      campaigns: SAMPLE_CAMPAIGNS,
      referrals: SAMPLE_REFERRALS,
      archiveTableExists: true,
      archiveRows: rowsNoMarker,
    });
    const conn = await state.pool.getConnection();
    await assert.rejects(() => conn.query(statements[0]), (err: any) => err?.errno === 1242);
  }

  // Guard blocks when V24_ARCHIVE_INCOMPLETE is present alongside V24_ARCHIVE_COMPLETE
  {
    const rowsIncomplete = [
      ...buildCertifiedV24ArchiveRows(SAMPLE_CAMPAIGNS, SAMPLE_REFERRALS),
      { source_table: V24_ARCHIVE_STATE_TABLE, source_id: V24_ARCHIVE_INCOMPLETE_ID },
    ];
    const state = createV24MockPool({
      campaigns: SAMPLE_CAMPAIGNS,
      referrals: SAMPLE_REFERRALS,
      archiveTableExists: true,
      archiveRows: rowsIncomplete,
    });
    const conn = await state.pool.getConnection();
    await assert.rejects(() => conn.query(statements[0]), (err: any) => err?.errno === 1242);
  }

  // Guard blocks when even 1 referral or campaign row is missing from archive
  {
    const rowsMissingOne = buildCertifiedV24ArchiveRows(SAMPLE_CAMPAIGNS, SAMPLE_REFERRALS.slice(0, 3));
    const state = createV24MockPool({
      campaigns: SAMPLE_CAMPAIGNS,
      referrals: SAMPLE_REFERRALS,
      archiveTableExists: true,
      archiveRows: rowsMissingOne,
    });
    const conn = await state.pool.getConnection();
    await assert.rejects(() => conn.query(statements[0]), (err: any) => err?.errno === 1242);
  }

  // Guard passes cleanly ONLY when complete & all rows archived
  {
    const state = createV24MockPool({
      campaigns: SAMPLE_CAMPAIGNS,
      referrals: SAMPLE_REFERRALS,
      archiveTableExists: true,
      archiveRows: buildCertifiedV24ArchiveRows(SAMPLE_CAMPAIGNS, SAMPLE_REFERRALS),
    });
    const conn = await state.pool.getConnection();
    const [rows] = await conn.query(statements[0]);
    assert.equal(rows[0].v24_archive_preflight_guard, 'AURUM_V24_PREFLIGHT_OK');
  }
});

test('V24-13: referralService archive retrieval preserves RWF/CDF/UNKNOWN/notes/0 values, rejects incomplete/conflict states, and validates post-V24 USD rows on SQLite', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aurum-v24-refsvc-'));
  const dbPath = path.join(tmpDir, `${crypto.randomUUID()}.db`);
  const prevDriver = process.env.DATABASE_DRIVER;
  process.env.DATABASE_DRIVER = 'sqlite';
  const sqliteDb = await initSqliteDevDatabase(dbPath);

  try {
    // 1. Seed archived historical RWF + UNKNOWN + 0-amount records (simulating post-V24 SQLite schema where dropped columns are absent on `referrals`)
    await sqliteDb.execute(
      `INSERT INTO referral_legacy_history_archive (source_table, source_id, currency, currency_review_status, currency_review_notes, bonus_amount_rwf, min_qualifying_task_reward_rwf)
       VALUES ('referrals', 'ref-hist-rwf', 'RWF', 'LEGACY_READ_ONLY', 'Preserved RWF evidence', 2000, NULL)`
    );
    await sqliteDb.execute(
      `INSERT INTO referral_legacy_history_archive (source_table, source_id, currency, currency_review_status, currency_review_notes, bonus_amount_rwf, min_qualifying_task_reward_rwf)
       VALUES ('referrals', 'ref-hist-zero-unknown', 'UNKNOWN', 'REQUIRES_REVIEW', 'Zero RWF review', 0, NULL)`
    );

    const attachedRwf = await attachArchivedReferralHistory(sqliteDb, {
      id: 'ref-hist-rwf',
      campaign_id: 'ref_camp_default',
      currency: 'RWF',
      bonus_amount_usd_cents: null,
    });
    assert.equal(attachedRwf.currency, 'RWF');
    assert.equal(attachedRwf.bonus_amount_rwf, 2000);
    assert.equal(attachedRwf.currency_review_status, 'LEGACY_READ_ONLY');
    assert.equal(attachedRwf.currency_review_notes, 'Preserved RWF evidence');
    assert.equal(attachedRwf.legacy_history_archived, true);

    const normalizedRwf = normalizeHistoricalReferralRow(attachedRwf);
    assert.equal(normalizedRwf.is_legacy_non_usd, true);
    assert.equal(normalizedRwf.payout_eligible_usd, false);
    assert.throws(
      () => assertReferralUsdDecisionAllowed(attachedRwf, { id: 'rw-1', currency: 'RWF', amount: 2000 }),
      (e: any) => e?.statusCode === 409 && e?.code === 'CURRENCY_REVIEW_REQUIRED'
    );

    // 0 bonus_amount_rwf must NOT be clobbered by fallback falsy `||`
    const attachedZero = await attachArchivedReferralHistory(sqliteDb, {
      id: 'ref-hist-zero-unknown',
      campaign_id: 'ref_camp_default',
      currency: 'UNKNOWN',
      bonus_amount_usd_cents: null,
    });
    assert.equal(attachedZero.bonus_amount_rwf, 0);
    assert.equal(attachedZero.currency_review_status, 'REQUIRES_REVIEW');

    // Clean post-V24 USD row (not in archive) passes when bonus_amount_usd_cents is present
    const cleanUsd = await attachArchivedReferralHistory(sqliteDb, {
      id: 'ref-post-v24-usd',
      campaign_id: 'ref_camp_usd_default',
      currency: 'USD',
      bonus_amount_usd_cents: 200,
    });
    assert.doesNotThrow(() =>
      assertReferralUsdDecisionAllowed(cleanUsd, { id: 'rw-usd', currency: 'USD', amount: 200 })
    );

    // Missing non-USD record fails closed with 409 LEGACY_REFERRAL_ARCHIVE_INCOMPLETE
    await assert.rejects(
      () =>
        attachArchivedReferralHistory(sqliteDb, {
          id: 'ref-missing-non-usd',
          campaign_id: 'ref_camp_default',
          currency: 'CDF',
          bonus_amount_usd_cents: null,
        }),
      (e: any) => e?.statusCode === 409 && e?.code === 'LEGACY_REFERRAL_ARCHIVE_INCOMPLETE'
    );

    // Conflict between surviving live currency and archive fails with 409 LEGACY_REFERRAL_ARCHIVE_CONFLICT
    await assert.rejects(
      () =>
        attachArchivedReferralHistory(sqliteDb, {
          id: 'ref-hist-rwf',
          campaign_id: 'ref_camp_default',
          currency: 'USD',
          bonus_amount_usd_cents: 200,
        }),
      (e: any) => e?.statusCode === 409 && e?.code === 'LEGACY_REFERRAL_ARCHIVE_CONFLICT'
    );

    // Adding V24_ARCHIVE_INCOMPLETE marker blocks ALL payout archive lookups even though V24_ARCHIVE_COMPLETE exists
    await sqliteDb.execute(
      `INSERT INTO referral_legacy_history_archive (source_table, source_id, currency_review_notes)
       VALUES ('__ARCHIVE_STATE__', 'V24_ARCHIVE_INCOMPLETE', 'Injected test incomplete marker')`
    );
    await assert.rejects(
      () =>
        attachArchivedReferralHistory(sqliteDb, {
          id: 'ref-post-v24-usd',
          campaign_id: 'ref_camp_usd_default',
          currency: 'USD',
          bonus_amount_usd_cents: 200,
        }),
      (e: any) => e?.statusCode === 409 && e?.code === 'LEGACY_REFERRAL_ARCHIVE_INCOMPLETE'
    );
  } finally {
    process.env.DATABASE_DRIVER = prevDriver;
    await sqliteDb.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V24-14: stagingInspector.ts reports accurate read-only V24 archive states across certified, recoverable, backup-required, and uncertified states', async () => {
  const STAGING_ENV = {
    AURUM_ENV: 'staging',
    NODE_ENV: 'production',
    DATABASE_DRIVER: 'mysql',
    MYSQL_HOST: '127.0.0.1',
    MYSQL_USER: 'newsycpt_aurum_stage',
    MYSQL_DATABASE: 'newsycpt_paidstaged',
    AURUM_STAGING_DB_ALLOWLIST: 'newsycpt_paidstaged',
    MYSQL_PROD_DATABASE: 'newsycpt_paid',
  };

  async function inspectWithPoolOpts(opts: MockV24DbOptions) {
    const state = createV24MockPool(opts);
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
    return inspectStagingDatabaseReadOnly(executor, STAGING_ENV, process.cwd());
  }

  // 1. Pre-V24 archive complete & verified
  const r1 = await inspectWithPoolOpts({
    appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
    campaigns: SAMPLE_CAMPAIGNS,
    referrals: SAMPLE_REFERRALS,
    archiveTableExists: true,
    archiveRows: buildCertifiedV24ArchiveRows(SAMPLE_CAMPAIGNS, SAMPLE_REFERRALS),
  });
  assert.equal(r1.schemaCapabilities.v24ArchiveStatus.classification, 'ARCHIVE_COMPLETE_VERIFIED');
  assert.equal(r1.schemaCapabilities.referralLegacyHistoryArchiveCertified, true);

  // 2. Archive missing but source columns intact -> recoverable
  const r2 = await inspectWithPoolOpts({
    appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
    campaigns: SAMPLE_CAMPAIGNS,
    referrals: SAMPLE_REFERRALS,
    archiveTableExists: false,
  });
  assert.equal(r2.schemaCapabilities.v24ArchiveStatus.classification, 'ARCHIVE_INCOMPLETE_RECOVERABLE');
  assert.equal(r2.schemaCapabilities.referralLegacyHistoryArchiveCertified, false);

  // 3. Columns dropped without archive -> backup required
  const r3 = await inspectWithPoolOpts({
    appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
    campaigns: SAMPLE_CAMPAIGNS,
    referrals: SAMPLE_REFERRALS,
    campaignCols: ['id', 'currency', 'bonus_amount_usd_cents', 'created_at'],
    archiveTableExists: false,
  });
  assert.equal(r3.schemaCapabilities.v24ArchiveStatus.classification, 'ARCHIVE_INCOMPLETE_BACKUP_REQUIRED');
  assert.equal(r3.schemaCapabilities.v24ArchiveStatus.requiresBackupRestoration, true);

  // 4. V24 applied + verified
  const r4 = await inspectWithPoolOpts({
    appliedOrders: Array.from({ length: 24 }, (_, i) => i + 1),
    campaigns: SAMPLE_CAMPAIGNS.map(({ currency_review_status, currency_review_notes, bonus_amount_rwf, min_qualifying_task_reward_rwf, ...rest }) => rest),
    referrals: SAMPLE_REFERRALS.map(({ currency_review_status, currency_review_notes, bonus_amount_rwf, ...rest }) => rest),
    campaignCols: ['id', 'code', 'currency', 'bonus_amount_usd_cents', 'created_at'],
    referralCols: ['id', 'campaign_id', 'currency', 'bonus_amount_usd_cents', 'created_at'],
    archiveTableExists: true,
    archiveRows: buildCertifiedV24ArchiveRows(SAMPLE_CAMPAIGNS, SAMPLE_REFERRALS),
  });
  assert.equal(r4.schemaCapabilities.v24ArchiveStatus.classification, 'V24_APPLIED_ARCHIVE_VERIFIED');
  assert.equal(r4.schemaCapabilities.referralLegacyHistoryArchiveCertified, true);

  // 5. V24 recorded in schema_migrations WITHOUT archive -> uncertified
  const r5 = await inspectWithPoolOpts({
    appliedOrders: Array.from({ length: 24 }, (_, i) => i + 1),
    campaigns: SAMPLE_CAMPAIGNS.map(({ currency_review_status, currency_review_notes, bonus_amount_rwf, min_qualifying_task_reward_rwf, ...rest }) => rest),
    referrals: SAMPLE_REFERRALS.map(({ currency_review_status, currency_review_notes, bonus_amount_rwf, ...rest }) => rest),
    campaignCols: ['id', 'code', 'currency', 'bonus_amount_usd_cents', 'created_at'],
    referralCols: ['id', 'campaign_id', 'currency', 'bonus_amount_usd_cents', 'created_at'],
    archiveTableExists: false,
  });
  assert.equal(r5.schemaCapabilities.v24ArchiveStatus.classification, 'V24_APPLIED_ARCHIVE_UNCERTIFIED');
  assert.equal(r5.schemaCapabilities.referralLegacyHistoryArchiveCertified, false);
});

test('V24-15: Exact BIGINT decimal-string preservation (0, NULL, negative/positive, safe-int boundary, MAX/MIN BIGINT, and floating-point collision proof)', async () => {
  // 1. Strict validator edge cases
  assert.equal(normalizeExactNullableBigInt(null), null);
  assert.equal(normalizeExactNullableBigInt(undefined), null);
  assert.equal(normalizeExactNullableBigInt(0), '0');
  assert.equal(normalizeExactNullableBigInt(-0), '0');
  assert.equal(normalizeExactNullableBigInt('0'), '0');
  assert.equal(normalizeExactNullableBigInt('-0'), '0');
  assert.equal(normalizeExactNullableBigInt('002000'), '2000');
  assert.equal(normalizeExactNullableBigInt('-002000'), '-2000');
  assert.equal(normalizeExactNullableBigInt(-5000n), '-5000');
  assert.equal(normalizeExactNullableBigInt('9007199254740991'), '9007199254740991'); // MAX_SAFE_INTEGER
  assert.equal(normalizeExactNullableBigInt('9007199254740992'), '9007199254740992'); // 2^53
  assert.equal(normalizeExactNullableBigInt('9007199254740993'), '9007199254740993'); // 2^53 + 1
  assert.equal(normalizeExactNullableBigInt('-9007199254740991'), '-9007199254740991');
  assert.equal(normalizeExactNullableBigInt('-9007199254740992'), '-9007199254740992');
  assert.equal(normalizeExactNullableBigInt('-9007199254740993'), '-9007199254740993');
  assert.equal(normalizeExactNullableBigInt('9223372036854775807'), '9223372036854775807'); // Max signed BIGINT
  assert.equal(normalizeExactNullableBigInt('-9223372036854775808'), '-9223372036854775808'); // Min signed BIGINT
  assert.notEqual(normalizeExactNullableBigInt('0'), normalizeExactNullableBigInt(null));

  // Reject invalid, fractional, exponential, whitespace, malformed, unsafe JS numbers, and out-of-range
  for (const invalid of [
    '',
    ' ',
    ' 2000 ',
    '12.34',
    '12.0',
    12.5,
    '1e5',
    '1E10',
    '+2000',
    '0x10',
    '1_000',
    '1,000',
    'abc',
    NaN,
    Infinity,
    -Infinity,
    9007199254740992, // unsafe JS number (>= 2^53)
    '9223372036854775808', // > MAX signed BIGINT
    '-9223372036854775809', // < MIN signed BIGINT
    true,
    {},
  ]) {
    assert.throws(() => normalizeExactNullableBigInt(invalid, 'test_field'), /AURUM-REFERRAL-ARCHIVE/);
  }

  // 2. Digest stability across equivalent representations (safe number, string, padded string, BigInt)
  const makeRow = (bonus: any, minRew: any) => [
    {
      source_table: 'referral_campaigns',
      source_id: 'camp-equiv',
      currency: 'RWF',
      currency_review_status: 'VERIFIED',
      currency_review_notes: 'Equivalence check',
      bonus_amount_rwf: bonus,
      min_qualifying_task_reward_rwf: minRew,
    },
  ];
  const d1 = computeV24ArchiveRecordsDigest(makeRow(2000, 0) as any, []);
  const d2 = computeV24ArchiveRecordsDigest(makeRow('2000', '0') as any, []);
  const d3 = computeV24ArchiveRecordsDigest(makeRow(2000n, -0) as any, []);
  const d4 = computeV24ArchiveRecordsDigest(makeRow('002000', '-0') as any, []);
  assert.equal(d1, d2);
  assert.equal(d2, d3);
  assert.equal(d3, d4);

  // NULL vs 0 produces distinct digest
  const dNull = computeV24ArchiveRecordsDigest(makeRow(2000, null) as any, []);
  assert.notEqual(d1, dNull);

  // 3. Proof that two distinct large integers that round to the SAME JS number (9007199254740992 vs 9007199254740993)
  //    never compare equal in digest OR source/archive comparison!
  assert.equal(Number('9007199254740992') === Number('9007199254740993'), true);
  const digestA = computeV24ArchiveRecordsDigest(makeRow('9007199254740992', '-9223372036854775808') as any, []);
  const digestB = computeV24ArchiveRecordsDigest(makeRow('9007199254740993', '-9223372036854775808') as any, []);
  assert.notEqual(digestA, digestB);

  const collisionCamps = [
    {
      id: 'camp-max-bigint',
      currency: 'RWF',
      currency_review_status: 'LEGACY_READ_ONLY',
      currency_review_notes: 'Boundary integers',
      bonus_amount_rwf: '9223372036854775807',
      min_qualifying_task_reward_rwf: '-9223372036854775808',
    },
    {
      id: 'camp-zero-vs-null',
      currency: 'RWF',
      currency_review_status: 'LEGACY_READ_ONLY',
      currency_review_notes: 'Zero vs Null',
      bonus_amount_rwf: '0',
      min_qualifying_task_reward_rwf: null,
    },
  ];
  const collisionRefs = [
    {
      id: 'ref-collision-boundary',
      currency: 'RWF',
      currency_review_status: 'LEGACY_READ_ONLY',
      currency_review_notes: '2^53 + 1 exact precision',
      bonus_amount_rwf: '9007199254740993',
    },
    {
      id: 'ref-negative-safe-boundary',
      currency: 'CDF',
      currency_review_status: 'LEGACY_READ_ONLY',
      currency_review_notes: 'Negative below -MAX_SAFE_INTEGER',
      bonus_amount_rwf: '-9007199254740992',
    },
  ];

  // Equal large values archive and verify cleanly as exact strings
  {
    const state = createV24MockPool({
      appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
      campaigns: collisionCamps,
      referrals: collisionRefs,
      archiveTableExists: false,
    });
    const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
    runner.attachPoolForTesting(state.pool);
    const res = await runner.runSchemaMigration({ dryRun: false });
    assert.equal(res.success, true);

    const archMax = state.archiveRows.find((r) => r.source_id === 'camp-max-bigint');
    assert.equal(archMax?.bonus_amount_rwf, '9223372036854775807');
    assert.equal(archMax?.min_qualifying_task_reward_rwf, '-9223372036854775808');

    const archZeroNull = state.archiveRows.find((r) => r.source_id === 'camp-zero-vs-null');
    assert.equal(archZeroNull?.bonus_amount_rwf, '0');
    assert.equal(archZeroNull?.min_qualifying_task_reward_rwf, null);

    const archCollision = state.archiveRows.find((r) => r.source_id === 'ref-collision-boundary');
    assert.equal(archCollision?.bonus_amount_rwf, '9007199254740993');
    const archNeg = state.archiveRows.find((r) => r.source_id === 'ref-negative-safe-boundary');
    assert.equal(archNeg?.bonus_amount_rwf, '-9007199254740992');
  }

  // Distinct colliding values (9007199254740992 in archive vs 9007199254740993 in source) MUST conflict!
  {
    const tamperedArchive = buildCertifiedV24ArchiveRows(collisionCamps, collisionRefs);
    const refArch = tamperedArchive.find((r) => r.source_id === 'ref-collision-boundary')!;
    refArch.bonus_amount_rwf = '9007199254740992';
    // Even recomputing digest for the altered archive row must NOT hide source/archive inequality
    const certRow = tamperedArchive.find((r) => r.source_id === V24_ARCHIVE_COMPLETE_ID)!;
    const archCamps = tamperedArchive.filter((r) => r.source_table === 'referral_campaigns');
    const archRefs = tamperedArchive.filter((r) => r.source_table === 'referrals');
    certRow.currency_review_notes = JSON.stringify({
      version: 2,
      campaignsCount: archCamps.length,
      referralsCount: archRefs.length,
      recordsDigest: computeV24ArchiveRecordsDigest(archCamps as any, archRefs as any),
      certifiedAt: '2026-11-25 10:00:00',
    });

    const state = createV24MockPool({
      appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
      campaigns: collisionCamps,
      referrals: collisionRefs,
      archiveTableExists: true,
      archiveRows: tamperedArchive,
    });
    const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
    runner.attachPoolForTesting(state.pool);

    await assert.rejects(
      () => runner.runSchemaMigration({ dryRun: false }),
      (err: unknown) => {
        assert.ok(err instanceof V24ArchiveError);
        assert.equal(err.code, 'V24_ARCHIVE_CONFLICT');
        assert.equal(err.report.conflicts.length, 1);
        assert.equal(err.report.conflicts[0].archivedValue, '9007199254740992');
        assert.equal(err.report.conflicts[0].sourceValue, '9007199254740993');
        return true;
      }
    );
    assert.equal(state.executedDropStatements.length, 0);
  }
});

test('V24-16: Empty archive table, missing completion marker, invalid/missing marker metadata, and wrong marker counts cannot certify or run DROP DDL', async () => {
  const sqlPath = path.resolve(process.cwd(), 'db', 'migrations', '024_clean_usd_referral_schema.sql');
  const guardStmt = (new MysqlDatabase() as any).splitSqlStatements(fs.readFileSync(sqlPath, 'utf8'))[0] as string;

  // 1. Empty archive table recovers cleanly when legacy columns remain intact
  {
    const state = createV24MockPool({
      appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
      campaigns: SAMPLE_CAMPAIGNS,
      referrals: SAMPLE_REFERRALS,
      archiveTableExists: true,
      archiveRows: [],
    });
    const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
    runner.attachPoolForTesting(state.pool);
    const pre = await runner.inspectV24ArchiveState();
    assert.equal(pre.classification, 'ARCHIVE_INCOMPLETE_RECOVERABLE');
    assert.equal(pre.canProceedWithV24Ddl, false);
    const res = await runner.runSchemaMigration({ dryRun: false });
    assert.equal(res.success, true);
    assert.equal(res.verification.v24ArchiveStatus?.classification, 'V24_APPLIED_ARCHIVE_VERIFIED');
  }

  // 2. All rows archived, missing V24_ARCHIVE_COMPLETE marker -> recoverable if cols intact, backup required if cols dropped
  {
    const rowsNoMarker = buildCertifiedV24ArchiveRows(SAMPLE_CAMPAIGNS, SAMPLE_REFERRALS).filter(
      (r) => r.source_id !== V24_ARCHIVE_COMPLETE_ID
    );
    const intactState = createV24MockPool({
      appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
      campaigns: SAMPLE_CAMPAIGNS,
      referrals: SAMPLE_REFERRALS,
      archiveTableExists: true,
      archiveRows: rowsNoMarker,
    });
    const intactRunner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
    intactRunner.attachPoolForTesting(intactState.pool);
    const pre = await intactRunner.inspectV24ArchiveState();
    assert.equal(pre.classification, 'ARCHIVE_INCOMPLETE_RECOVERABLE');
    assert.equal(pre.canProceedWithV24Ddl, false);
    const res = await intactRunner.runSchemaMigration({ dryRun: false });
    assert.equal(res.success, true);

    const droppedState = createV24MockPool({
      appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
      campaigns: SAMPLE_CAMPAIGNS,
      referrals: SAMPLE_REFERRALS,
      campaignCols: ['id', 'currency', 'bonus_amount_usd_cents', 'created_at'],
      archiveTableExists: true,
      archiveRows: rowsNoMarker,
    });
    const droppedRunner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
    droppedRunner.attachPoolForTesting(droppedState.pool);
    await assert.rejects(
      () => droppedRunner.runSchemaMigration({ dryRun: false, allowPartialResume: true }),
      (err: unknown) => err instanceof V24ArchiveError && err.code === 'V24_ARCHIVE_BACKUP_REQUIRED'
    );
    assert.equal(droppedState.executedDropStatements.length, 0);
  }

  // 3. Bare V24_ARCHIVE_COMPLETE marker with NULL/invalid/v1 metadata NEVER counts as certified!
  for (const badNotes of [null, '', 'plain text marker', JSON.stringify({ version: 1, recordsDigest: 'a'.repeat(64) })]) {
    const bareMarkerRows = buildCertifiedV24ArchiveRows(SAMPLE_CAMPAIGNS, SAMPLE_REFERRALS);
    const marker = bareMarkerRows.find((r) => r.source_id === V24_ARCHIVE_COMPLETE_ID)!;
    marker.currency_review_notes = badNotes as any;

    // 3a. SQL guard MUST fail on bare/invalid marker metadata
    {
      const state = createV24MockPool({
        campaigns: SAMPLE_CAMPAIGNS,
        referrals: SAMPLE_REFERRALS,
        archiveTableExists: true,
        archiveRows: bareMarkerRows.map((r) => ({ ...r })),
      });
      const conn = await state.pool.getConnection();
      await assert.rejects(() => conn.query(guardStmt), (err: any) => err?.errno === 1242);
    }

    // 3b. Pre-V24 intact cols: cannot proceed with DDL directly (`canProceedWithV24Ddl = false`), recovers & re-certifies v2 metadata
    {
      const state = createV24MockPool({
        appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
        campaigns: SAMPLE_CAMPAIGNS,
        referrals: SAMPLE_REFERRALS,
        archiveTableExists: true,
        archiveRows: bareMarkerRows.map((r) => ({ ...r })),
      });
      const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
      runner.attachPoolForTesting(state.pool);
      const report = await runner.inspectV24ArchiveState();
      assert.equal(report.classification, 'ARCHIVE_INCOMPLETE_RECOVERABLE');
      assert.equal(report.canProceedWithV24Ddl, false);
      assert.equal(report.certificationMetadata, null);

      const conn = await state.pool.getConnection();
      const rec = await recoverAndCertifyV24Archive(conn);
      assert.equal(rec.action, 'RECOVERED_AND_CERTIFIED');
      assert.equal(rec.report.digestVerified, true);
    }

    // 3c. Pre-V24 dropped cols: MUST require backup restoration and execute ZERO DROP DDL
    {
      const state = createV24MockPool({
        appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
        campaigns: SAMPLE_CAMPAIGNS,
        referrals: SAMPLE_REFERRALS,
        campaignCols: ['id', 'currency', 'bonus_amount_usd_cents', 'created_at'],
        archiveTableExists: true,
        archiveRows: bareMarkerRows.map((r) => ({ ...r })),
      });
      const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
      runner.attachPoolForTesting(state.pool);
      const report = await runner.inspectV24ArchiveState();
      assert.equal(report.classification, 'ARCHIVE_INCOMPLETE_BACKUP_REQUIRED');
      assert.equal(report.requiresBackupRestoration, true);
      await assert.rejects(
        () => runner.runSchemaMigration({ dryRun: false, allowPartialResume: true }),
        (err: unknown) => err instanceof V24ArchiveError && err.code === 'V24_ARCHIVE_BACKUP_REQUIRED'
      );
      assert.equal(state.executedDropStatements.length, 0);
    }

    // 3d. Post-V24 recorded in schema_migrations: MUST classify V24_APPLIED_ARCHIVE_UNCERTIFIED
    {
      const state = createV24MockPool({
        appliedOrders: Array.from({ length: 24 }, (_, i) => i + 1),
        campaigns: SAMPLE_CAMPAIGNS.map(({ currency_review_status, currency_review_notes, bonus_amount_rwf, min_qualifying_task_reward_rwf, ...rest }) => rest),
        referrals: SAMPLE_REFERRALS.map(({ currency_review_status, currency_review_notes, bonus_amount_rwf, ...rest }) => rest),
        campaignCols: ['id', 'code', 'currency', 'bonus_amount_usd_cents', 'created_at'],
        referralCols: ['id', 'campaign_id', 'currency', 'bonus_amount_usd_cents', 'created_at'],
        archiveTableExists: true,
        archiveRows: bareMarkerRows.map((r) => ({ ...r })),
      });
      const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
      runner.attachPoolForTesting(state.pool);
      const report = await runner.inspectV24ArchiveState();
      assert.equal(report.classification, 'V24_APPLIED_ARCHIVE_UNCERTIFIED');
      assert.equal(report.requiresBackupRestoration, true);
    }
  }

  // 4. Wrong row counts in marker columns / metadata MUST fail both digest verification and SQL guard
  {
    const badCountRows = buildCertifiedV24ArchiveRows(SAMPLE_CAMPAIGNS, SAMPLE_REFERRALS);
    const marker = badCountRows.find((r) => r.source_id === V24_ARCHIVE_COMPLETE_ID)!;
    const meta = JSON.parse(marker.currency_review_notes);
    meta.referralsCount = 99;
    marker.currency_review_notes = JSON.stringify(meta);
    marker.min_qualifying_task_reward_rwf = 99;

    const state = createV24MockPool({
      appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
      campaigns: SAMPLE_CAMPAIGNS,
      referrals: SAMPLE_REFERRALS,
      archiveTableExists: true,
      archiveRows: badCountRows,
    });
    const conn = await state.pool.getConnection();
    await assert.rejects(() => conn.query(guardStmt), (err: any) => err?.errno === 1242);

    const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
    runner.attachPoolForTesting(state.pool);
    const status = await runner.verifyMigrationState();
    assert.equal(status.v24ArchiveStatus?.digestVerified, false);
    assert.equal(status.v24ArchiveStatus?.classification, 'ARCHIVE_INCOMPLETE_BACKUP_REQUIRED');
    await assert.rejects(
      () => runner.runSchemaMigration({ dryRun: false, allowPartialResume: true }),
      (err: unknown) => err instanceof V24ArchiveError && err.code === 'V24_ARCHIVE_BACKUP_REQUIRED'
    );
    assert.equal(state.executedDropStatements.length, 0);
  }
});

test('V24-17: Destructive DDL recovery across all 7 DROP COLUMN boundaries, mid-archival crash safety, SQL guard failure, and connection-scoped certification enforcement', async () => {
  // 1. Test ALL 7 destructive DDL interruption boundaries (DROP COLUMN #1 through #7)
  for (let dropIdx = 1; dropIdx <= 7; dropIdx++) {
    const state = createV24MockPool({
      appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
      campaigns: SAMPLE_CAMPAIGNS,
      referrals: SAMPLE_REFERRALS,
      archiveTableExists: false,
      interruptOnDropStatementIndex: dropIdx,
    });
    const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
    runner.attachPoolForTesting(state.pool);

    await assert.rejects(
      () => runner.runSchemaMigration({ dryRun: false }),
      (err: any) => err?.name === 'MigrationExecutionError'
    );
    assert.equal(state.executedDropStatements.length, dropIdx - 1, `Boundary ${dropIdx}: drops prior to crash`);
    assert.equal(state.appliedVersions.has(V24_MIGRATION_VERSION), false);
    assert.equal(state.migrationRuns.get(V24_MIGRATION_VERSION)?.status, 'FAILED');

    // Without --resume-partial must halt
    await assert.rejects(
      () => runner.runSchemaMigration({ dryRun: false }),
      /Partial\/failed migration run detected/i
    );

    // --resume-partial performs full archive inspection + certification before finishing remaining DDL
    const resumed = await runner.runSchemaMigration({ dryRun: false, allowPartialResume: true });
    assert.equal(resumed.success, true, `Boundary ${dropIdx}: resume succeeds`);
    assert.equal(resumed.verification.v24ArchiveStatus?.classification, 'V24_APPLIED_ARCHIVE_VERIFIED');
    assert.equal(state.campaignCols.has('bonus_amount_rwf'), false);
    assert.equal(state.referralCols.has('bonus_amount_rwf'), false);
  }

  // 2. Crash mid-archival (after inserting 2nd source row, before digest certification)
  //    MUST leave V24_ARCHIVE_INCOMPLETE, MUST NOT leave V24_ARCHIVE_COMPLETE, MUST block DDL,
  //    and subsequent recovery MUST NOT duplicate already-inserted rows and MUST certify cleanly!
  {
    const staleCompleteRows = buildCertifiedV24ArchiveRows([SAMPLE_CAMPAIGNS[0]], []);
    const state = createV24MockPool({
      appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
      campaigns: SAMPLE_CAMPAIGNS,
      referrals: SAMPLE_REFERRALS,
      archiveTableExists: true,
      archiveRows: staleCompleteRows,
      interruptOnArchiveInsertIndex: 2,
    });
    const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
    runner.attachPoolForTesting(state.pool);

    await assert.rejects(
      () => runner.runSchemaMigration({ dryRun: false }),
      /Simulated crash during archive row insertion/i
    );
    assert.equal(state.executedDropStatements.length, 0, 'Zero DROP DDL may run after archival crash');
    assert.equal(
      state.archiveRows.some((r) => r.source_id === V24_ARCHIVE_INCOMPLETE_ID),
      true,
      'Explicit V24_ARCHIVE_INCOMPLETE marker must be recorded during mid-archive crash'
    );
    assert.equal(
      state.archiveRows.some((r) => r.source_id === V24_ARCHIVE_COMPLETE_ID),
      false,
      'Stale V24_ARCHIVE_COMPLETE marker must be removed before archival inserts'
    );

    const midReport = await runner.inspectV24ArchiveState();
    assert.equal(midReport.classification, 'ARCHIVE_INCOMPLETE_RECOVERABLE');
    assert.equal(midReport.canProceedWithV24Ddl, false);
    assert.equal(midReport.hasIncompleteMarker, true);
    assert.equal(midReport.hasCompleteMarker, false);

    // Retry cleanly without duplicating previously inserted rows
    const recovered = await runner.runSchemaMigration({ dryRun: false });
    assert.equal(recovered.success, true);
    assert.equal(
      state.archiveRows.some((r) => r.source_id === V24_ARCHIVE_INCOMPLETE_ID),
      false
    );
    assert.equal(recovered.verification.v24ArchiveStatus?.classification, 'V24_APPLIED_ARCHIVE_VERIFIED');
    assert.equal(recovered.verification.v24ArchiveStatus?.campaigns.archivedRowsCount, SAMPLE_CAMPAIGNS.length);
    assert.equal(recovered.verification.v24ArchiveStatus?.referrals.archivedRowsCount, SAMPLE_REFERRALS.length);
  }

  // 3. SQL preflight guard failure prevents DROP COLUMN from executing in runSchemaMigration
  {
    const state = createV24MockPool({
      appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
      campaigns: SAMPLE_CAMPAIGNS,
      referrals: SAMPLE_REFERRALS,
      archiveTableExists: false,
      forceFailSqlGuard: true,
    });
    const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
    runner.attachPoolForTesting(state.pool);

    await assert.rejects(
      () => runner.runSchemaMigration({ dryRun: false }),
      (err: any) => err?.name === 'MigrationExecutionError' && err.details.statementIndex === 1
    );
    assert.equal(state.executedDropStatements.length, 0);
  }

  // 4. Programmatic connection-scoped certification enforcement:
  //    Even if certified marker rows exist in the DB, an uncertified connection CANNOT execute
  //    V24 destructive DDL, and a failed certification clears connection certification.
  {
    const certifiedRows = buildCertifiedV24ArchiveRows(SAMPLE_CAMPAIGNS, SAMPLE_REFERRALS);
    const state = createV24MockPool({
      appliedOrders: Array.from({ length: 23 }, (_, i) => i + 1),
      campaigns: SAMPLE_CAMPAIGNS,
      referrals: SAMPLE_REFERRALS,
      archiveTableExists: true,
      archiveRows: certifiedRows,
    });
    const runner = new MysqlDatabase(undefined, { env: { AURUM_ENV: 'test', NODE_ENV: 'test' } });
    runner.attachPoolForTesting(state.pool);
    const uncertifiedConn = await state.pool.getConnection();

    assert.equal(runner.isConnectionCertifiedForV24Ddl(uncertifiedConn), false);
    await assert.rejects(
      () =>
        runner.executeV24MigrationStatement(
          uncertifiedConn,
          'ALTER TABLE referrals DROP COLUMN IF EXISTS bonus_amount_rwf'
        ),
      /programmatic archive certification has not completed on this migration connection/i
    );
    assert.equal(state.executedDropStatements.length, 0);

    // Certifying conn1 does NOT certify a different conn2
    const conn2 = await state.pool.getConnection();
    await runner.prepareV24ReferralArchive(uncertifiedConn);
    assert.equal(runner.isConnectionCertifiedForV24Ddl(uncertifiedConn), true);
    assert.equal(runner.isConnectionCertifiedForV24Ddl(conn2), false);
    await assert.rejects(
      () =>
        runner.executeV24MigrationStatement(
          conn2,
          'ALTER TABLE referrals DROP COLUMN IF EXISTS bonus_amount_rwf'
        ),
      /programmatic archive certification has not completed on this migration connection/i
    );

    // If archive becomes tampered before re-certifying uncertifiedConn, certification fails & is cleared
    const marker = state.archiveRows.find((r) => r.source_id === V24_ARCHIVE_COMPLETE_ID)!;
    marker.currency_review_notes = JSON.stringify({
      ...JSON.parse(marker.currency_review_notes),
      recordsDigest: 'f'.repeat(64),
    });
    await assert.rejects(
      () => runner.prepareV24ReferralArchive(uncertifiedConn),
      (err: unknown) => err instanceof V24ArchiveError && err.code === 'V24_ARCHIVE_BACKUP_REQUIRED'
    );
    assert.equal(runner.isConnectionCertifiedForV24Ddl(uncertifiedConn), false);
    assert.equal(state.executedDropStatements.length, 0);
  }

  // 5. OkPacket/ResultSetHeader-style `[ {}, [] ]` mock query tuples MUST never misclassify
  //    pre-V4/pre-V24 schemas as V24_APPLIED_ARCHIVE_UNCERTIFIED
  {
    const okPacketConn = {
      query: async (sql: string) => {
        if (/^SHOW TABLES LIKE 'schema_migrations'/i.test(sql.trim())) {
          return [[{ Tables_in_db: 'schema_migrations' }], []];
        }
        return [{}, []];
      },
    };
    const report = await inspectV24ArchiveState(okPacketConn);
    assert.equal(report.v24RecordedInSchemaMigrations, false);
    assert.equal(report.classification, 'NOT_APPLICABLE_PRE_V4');
    assert.equal(report.requiresBackupRestoration, false);
  }
});

