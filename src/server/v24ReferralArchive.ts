import crypto from 'node:crypto';
import { assertReadOnlySql } from './stagingCompatibility.ts';
import { isKnownProductionDatabaseName } from './runtimeConfig.ts';

export const V24_MIGRATION_VERSION = '2026.11.24_v24_clean_usd_referral_schema';
export const V24_ARCHIVE_TABLE = 'referral_legacy_history_archive';
export const V24_ARCHIVE_STATE_TABLE = '__ARCHIVE_STATE__';
export const V24_ARCHIVE_COMPLETE_ID = 'V24_ARCHIVE_COMPLETE';
export const V24_ARCHIVE_INCOMPLETE_ID = 'V24_ARCHIVE_INCOMPLETE';
export const V24_MIN_SIGNED_BIGINT = -9223372036854775808n;
export const V24_MAX_SIGNED_BIGINT = 9223372036854775807n;

export const V24_CAMPAIGN_DROPPED_COLUMNS = [
  'currency_review_status',
  'currency_review_notes',
  'bonus_amount_rwf',
  'min_qualifying_task_reward_rwf',
] as const;

export const V24_REFERRAL_DROPPED_COLUMNS = [
  'currency_review_status',
  'currency_review_notes',
  'bonus_amount_rwf',
] as const;

export const V24_CAMPAIGN_REQUIRED_LEGACY_COLUMNS = [
  'id',
  'currency',
  ...V24_CAMPAIGN_DROPPED_COLUMNS,
] as const;

export const V24_REFERRAL_REQUIRED_LEGACY_COLUMNS = [
  'id',
  'currency',
  ...V24_REFERRAL_DROPPED_COLUMNS,
] as const;

export const V24_SYSTEM_DEFAULT_CAMPAIGN_IDS = [
  'ref_camp_default',
  'ref_camp_usd_default',
] as const;

export const V24_SYSTEM_DEFAULT_MARKETING_ACCOUNT_IDS = [
  'mkt_ref_main',
  'ref_mkt_usd',
] as const;

/**
 * All V1-V23 customer, operational, financial, payout, task, client, company-fund,
 * referral, and audit tables that MUST exist and have strictly 0 rows before a database
 * can be independently verified as a fresh installation with zero historical records.
 */
export const V24_FRESH_INSTALL_REQUIRED_EMPTY_TABLES = [
  'users',
  'user_profiles',
  'user_kyc',
  'login_sessions',
  'external_clients',
  'wallets',
  'wallet_transactions',
  'wallet_deposit_requests',
  'wallet_deposit_events',
  'wallet_withdrawal_requests',
  'wallet_withdrawal_events',
  'wallet_adjustment_requests',
  'wallet_freeze_history',
  'wallet_statements',
  'subscriptions',
  'membership_payments',
  'subscription_events',
  'payment_attempts',
  'reconciliation_records',
  'tasks',
  'task_budgets',
  'task_reward_rules',
  'task_assignments',
  'task_submissions',
  'task_reviews',
  'task_approval_events',
  'reward_approvals',
  'payout_batches',
  'payout_items',
  'client_funding_accounts',
  'client_deposits',
  'client_funding_transactions',
  'company_funds',
  'company_fund_transactions',
  'company_fund_events',
  'referral_profiles',
  'referral_marketing_transactions',
  'referrals',
  'referral_rewards',
  'referral_events',
  'referral_purchase_commissions',
  'fraud_flags',
  'disputes',
  'audit_logs',
  'admin_audit_logs',
] as const;

export const V24_FRESH_INSTALL_REQUIRED_CONFIG_TABLES = [
  'referral_campaigns',
  'referral_marketing_accounts',
] as const;

export const V24_FRESH_INSTALL_OPTIONAL_EMPTY_TABLES = [
  'financial_idempotency_keys',
] as const;

export const V25_MIGRATION_VERSION = '2026.11.25_v25_wallet_hardening_idempotency_and_reversal_proof';
export const V26_MIGRATION_VERSION = '2026.11.29_v26_wallet_credit_approval_mode';
export const V27_MIGRATION_VERSION = '2026.12.08_v27_remove_wallet_credit_approval_mode';

export type V24ArchiveClassification =
  | 'NOT_APPLICABLE_PRE_V4'
  | 'ARCHIVE_COMPLETE_VERIFIED'
  | 'ARCHIVE_INCOMPLETE_RECOVERABLE'
  | 'ARCHIVE_INCOMPLETE_BACKUP_REQUIRED'
  | 'FRESH_INSTALL_NO_HISTORICAL_RECORDS'
  | 'V24_APPLIED_ARCHIVE_VERIFIED'
  | 'V24_APPLIED_FRESH_INSTALL_VERIFIED'
  | 'V24_APPLIED_ARCHIVE_UNCERTIFIED';

export interface V24FreshInstallVerification {
  verified: boolean;
  mode: 'TRULY_EMPTY' | 'DEFAULT_SYSTEM_CONFIG_ONLY' | 'NOT_FRESH';
  hasHistoricalRecords: boolean;
  missingRequiredTables: string[];
  nonEmptyHistoricalTables: Array<{ table: string; rowCount: number }>;
  unexpectedReferralCampaignIds: string[];
  defaultCampaignIdsPresent: string[];
  refCampDefaultVerifiedAsSystemDefault: boolean | null;
  unexpectedMarketingAccountIds: string[];
  nonZeroMarketingAccounts: Array<{
    id: string;
    totalAllocated: string;
    availableBalance: string;
    reservedBalance: string;
    disbursedBalance: string;
  }>;
  unexpectedArchiveRecordsCount: number;
  reasons: string[];
}

export interface V24SqlQueryable {
  query(sql: string, params?: any[]): Promise<[any, any] | any>;
}

export interface V24ArchiveConflict {
  sourceTable: 'referral_campaigns' | 'referrals';
  sourceId: string;
  column: string;
  archivedValue: string | number | null;
  sourceValue: string | number | null;
}

export interface V24TableArchiveAssessment {
  table: 'referral_campaigns' | 'referrals';
  tableExists: boolean;
  totalRows: number;
  archivedRowsCount: number;
  availableColumns: string[];
  missingLegacyColumns: string[];
  hasAllLegacyColumns: boolean;
  unarchivedRowIds: string[];
  unarchivedLegacyRowIds: string[];
  conflicts: V24ArchiveConflict[];
}

export interface V24ArchiveCertificationMetadata {
  version: 2;
  campaignsCount: number;
  referralsCount: number;
  recordsDigest: string;
  certifiedAt: string;
}

export interface V24ArchiveInspectionReport {
  classification: V24ArchiveClassification;
  v24RecordedInSchemaMigrations: boolean;
  v24PartialRunStatus: string | null;
  archiveTableExists: boolean;
  archiveCurrencyMaxLength: number | null;
  hasCompleteMarker: boolean;
  hasIncompleteMarker: boolean;
  certificationMetadata: V24ArchiveCertificationMetadata | null;
  digestVerified: boolean | null;
  canProceedWithV24Ddl: boolean;
  requiresBackupRestoration: boolean;
  freshInstallVerification: V24FreshInstallVerification;
  campaigns: V24TableArchiveAssessment;
  referrals: V24TableArchiveAssessment;
  conflicts: V24ArchiveConflict[];
  reasons: string[];
}

export interface V24ArchiveRecoveryResult {
  action: 'ALREADY_CERTIFIED' | 'RECOVERED_AND_CERTIFIED' | 'ARCHIVED_AND_CERTIFIED';
  insertedCampaignRows: number;
  insertedReferralRows: number;
  widenedArchiveCurrencyColumn: boolean;
  report: V24ArchiveInspectionReport;
}

export type V24ArchiveErrorCode =
  | 'V24_ARCHIVE_CONFLICT'
  | 'V24_ARCHIVE_BACKUP_REQUIRED'
  | 'V24_ARCHIVE_CERTIFICATION_FAILED';

export class V24ArchiveError extends Error {
  public readonly code: V24ArchiveErrorCode;
  public readonly report: V24ArchiveInspectionReport;

  constructor(code: V24ArchiveErrorCode, message: string, report: V24ArchiveInspectionReport) {
    super(message);
    this.name = 'V24ArchiveError';
    this.code = code;
    this.report = report;
  }
}

export interface V24ArchivedRecordRow {
  source_table: string;
  source_id: string;
  currency: string | null;
  currency_review_status: string | null;
  currency_review_notes: string | null;
  bonus_amount_rwf: string | number | bigint | null;
  min_qualifying_task_reward_rwf: string | number | bigint | null;
  archived_at?: string | Date | null;
}

export function extractQueryRows(queryResult: any): any[] {
  if (Array.isArray(queryResult)) {
    if (Array.isArray(queryResult[0])) {
      return queryResult[0];
    }
    if (
      queryResult.length === 2 &&
      (queryResult[0] === null ||
        (typeof queryResult[0] === 'object' && !Array.isArray(queryResult[0]))) &&
      Array.isArray(queryResult[1])
    ) {
      // mysql2 OkPacket / ResultSetHeader tuple ([headerObj, fieldsArr]) has zero result rows
      return [];
    }
    return queryResult;
  }
  return [];
}

function normalizeNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

/**
 * Strictly normalizes a signed 64-bit SQL BIGINT value into an exact canonical base-10 string
 * (or null) without ever routing large integers through IEEE-754 floating-point conversion.
 *
 * Rejects empty strings, whitespace, fractional numbers, exponential notation, unsafe JS numbers,
 * malformed strings, non-integer types, and out-of-range 64-bit signed values.
 */
export function normalizeExactNullableBigInt(
  value: unknown,
  contextLabel: string = 'BIGINT'
): string | null {
  if (value === null || value === undefined) {
    return null;
  }

  let parsed: bigint;
  if (typeof value === 'bigint') {
    parsed = value;
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new Error(
        `[AURUM-REFERRAL-ARCHIVE] Invalid non-integer numeric value for ${contextLabel}: ${String(value)}`
      );
    }
    if (!Number.isSafeInteger(value)) {
      throw new Error(
        `[AURUM-REFERRAL-ARCHIVE] Refusing unsafe JavaScript floating-point integer for ${contextLabel}: ${String(value)}. Read exact decimal strings from SQL instead.`
      );
    }
    parsed = Object.is(value, -0) ? 0n : BigInt(value);
  } else if (typeof value === 'string') {
    if (!/^-?\d+$/.test(value)) {
      throw new Error(
        `[AURUM-REFERRAL-ARCHIVE] Invalid decimal integer string for ${contextLabel}: ${JSON.stringify(value)}`
      );
    }
    parsed = BigInt(value);
  } else {
    throw new Error(
      `[AURUM-REFERRAL-ARCHIVE] Unsupported value type (${typeof value}) for ${contextLabel}`
    );
  }

  if (parsed < V24_MIN_SIGNED_BIGINT || parsed > V24_MAX_SIGNED_BIGINT) {
    throw new Error(
      `[AURUM-REFERRAL-ARCHIVE] Signed 64-bit BIGINT out of range for ${contextLabel}: ${parsed.toString(10)}`
    );
  }

  return parsed.toString(10);
}

function formatV24SelectColumn(col: string): string {
  if (col === 'bonus_amount_rwf' || col === 'min_qualifying_task_reward_rwf') {
    return `CAST(\`${col}\` AS CHAR) AS \`${col}\``;
  }
  return `\`${col}\``;
}

function parseSqlTimestampMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  const raw = String(value).trim();
  if (!raw) return null;
  const iso = raw.includes('T') || raw.endsWith('Z') ? raw : `${raw.replace(' ', 'T')}Z`;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function computeV24ArchiveRecordsDigest(
  archivedCampaigns: V24ArchivedRecordRow[],
  archivedReferrals: V24ArchivedRecordRow[]
): string {
  const combined = [...archivedCampaigns, ...archivedReferrals].sort((a, b) => {
    const tblCmp = a.source_table.localeCompare(b.source_table);
    return tblCmp !== 0 ? tblCmp : a.source_id.localeCompare(b.source_id);
  });

  const payload = combined
    .map((r) => {
      const ctxPrefix = `${r.source_table}#${r.source_id}`;
      const bonusToken =
        normalizeExactNullableBigInt(r.bonus_amount_rwf, `${ctxPrefix}.bonus_amount_rwf`) ?? 'null';
      const minRewardToken =
        normalizeExactNullableBigInt(
          r.min_qualifying_task_reward_rwf,
          `${ctxPrefix}.min_qualifying_task_reward_rwf`
        ) ?? 'null';
      return `[${JSON.stringify(r.source_table)},${JSON.stringify(r.source_id)},${JSON.stringify(
        normalizeNullableString(r.currency)
      )},${JSON.stringify(normalizeNullableString(r.currency_review_status))},${JSON.stringify(
        normalizeNullableString(r.currency_review_notes)
      )},${bonusToken},${minRewardToken}]`;
    })
    .join('\n');

  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

export function parseV24CertificationMetadata(
  rawNotes: unknown
): V24ArchiveCertificationMetadata | null {
  if (typeof rawNotes !== 'string' || !rawNotes.trim().startsWith('{')) {
    return null;
  }
  try {
    const parsed = JSON.parse(rawNotes);
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.version === 2 &&
      typeof parsed.campaignsCount === 'number' &&
      Number.isSafeInteger(parsed.campaignsCount) &&
      parsed.campaignsCount >= 0 &&
      typeof parsed.referralsCount === 'number' &&
      Number.isSafeInteger(parsed.referralsCount) &&
      parsed.referralsCount >= 0 &&
      typeof parsed.recordsDigest === 'string' &&
      /^[a-f0-9]{64}$/i.test(parsed.recordsDigest)
    ) {
      return {
        version: 2,
        campaignsCount: parsed.campaignsCount,
        referralsCount: parsed.referralsCount,
        recordsDigest: parsed.recordsDigest.toLowerCase(),
        certifiedAt: typeof parsed.certifiedAt === 'string' ? parsed.certifiedAt : '',
      };
    }
  } catch {
    // Non-JSON legacy note or corrupted certification metadata
  }
  return null;
}

async function tableExists(conn: V24SqlQueryable, tableName: string): Promise<boolean> {
  const rows = extractQueryRows(await conn.query(`SHOW TABLES LIKE '${tableName}'`));
  const target = tableName.toLowerCase();
  return rows.some((row) =>
    Object.values(row || {}).some((val) => String(val || '').trim().toLowerCase() === target)
  );
}

async function readTableColumns(
  conn: V24SqlQueryable,
  tableName: string
): Promise<{ columns: Set<string>; currencyMaxLength: number | null }> {
  const rows = extractQueryRows(
    await conn.query(
      `SELECT COLUMN_NAME AS column_name, CHARACTER_MAXIMUM_LENGTH AS char_max_len
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
      [tableName]
    )
  );
  const columns = new Set<string>();
  let currencyMaxLength: number | null = null;
  for (const row of rows) {
    const col = String(row.column_name || row.COLUMN_NAME || row.col || row.COL || '')
      .trim()
      .toLowerCase();
    if (!col) continue;
    columns.add(col);
    if (col === 'currency') {
      const lenRaw = row.char_max_len ?? row.CHARACTER_MAXIMUM_LENGTH;
      if (lenRaw !== null && lenRaw !== undefined && Number.isFinite(Number(lenRaw))) {
        currencyMaxLength = Number(lenRaw);
      }
    }
  }
  return { columns, currencyMaxLength };
}

function compareSourceAndArchived(
  table: 'referral_campaigns' | 'referrals',
  sourceId: string,
  availableColumns: Set<string>,
  src: Record<string, any>,
  arch: V24ArchivedRecordRow
): V24ArchiveConflict[] {
  const conflicts: V24ArchiveConflict[] = [];

  const strCols = ['currency', 'currency_review_status', 'currency_review_notes'] as const;
  for (const col of strCols) {
    if (!availableColumns.has(col)) continue;
    const srcVal = normalizeNullableString(src[col]);
    const archVal = normalizeNullableString((arch as any)[col]);
    if (srcVal !== archVal) {
      conflicts.push({
        sourceTable: table,
        sourceId,
        column: col,
        archivedValue: archVal,
        sourceValue: srcVal,
      });
    }
  }

  const numCols =
    table === 'referral_campaigns'
      ? (['bonus_amount_rwf', 'min_qualifying_task_reward_rwf'] as const)
      : (['bonus_amount_rwf'] as const);
  for (const col of numCols) {
    if (!availableColumns.has(col)) continue;
    const srcVal = normalizeExactNullableBigInt(src[col], `${table}#${sourceId}.${col}[source]`);
    const archVal = normalizeExactNullableBigInt(
      (arch as any)[col],
      `${table}#${sourceId}.${col}[archive]`
    );
    if (srcVal !== archVal) {
      conflicts.push({
        sourceTable: table,
        sourceId,
        column: col,
        archivedValue: archVal,
        sourceValue: srcVal,
      });
    }
  }

  return conflicts;
}

function isLegacyOrPreV24UnarchivedRow(
  table: 'referral_campaigns' | 'referrals',
  src: Record<string, any>,
  availableColumns: Set<string>,
  opts: {
    hasCompleteMarker: boolean;
    hasIncompleteMarker: boolean;
    archivedTableRowCount: number;
    archiveCompletedAtMs: number | null;
  }
): boolean {
  if (!opts.hasCompleteMarker || opts.hasIncompleteMarker) {
    return true;
  }
  if (table === 'referral_campaigns' && opts.archivedTableRowCount === 0) {
    return true;
  }
  const id = String(src.id || '');
  if (table === 'referral_campaigns' && id === 'ref_camp_default') {
    return true;
  }
  if (availableColumns.has('currency')) {
    const curr = String(src.currency || '').trim().toUpperCase();
    if (curr !== 'USD') {
      return true;
    }
  }
  if (availableColumns.has('bonus_amount_usd_cents')) {
    if (src.bonus_amount_usd_cents === null || src.bonus_amount_usd_cents === undefined) {
      return true;
    }
  }
  if (availableColumns.has('created_at') && opts.archiveCompletedAtMs !== null) {
    const createdMs = parseSqlTimestampMs(src.created_at);
    if (createdMs !== null && createdMs < opts.archiveCompletedAtMs) {
      return true;
    }
  }
  return false;
}

async function listAllTables(conn: V24SqlQueryable): Promise<Set<string>> {
  const rows = extractQueryRows(await conn.query('SHOW TABLES'));
  const tables = new Set<string>();
  for (const row of rows) {
    for (const val of Object.values(row || {})) {
      const name = String(val || '').trim().toLowerCase();
      if (name) tables.add(name);
    }
  }
  return tables;
}

function parseExactCountRow(rows: any[]): number | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const first = rows[0];
  if (!first || typeof first !== 'object') return null;
  const raw =
    first.cnt ??
    first.CNT ??
    first.count ??
    first.COUNT ??
    Object.values(first)[0];
  if (raw === null || raw === undefined || raw === '') return null;
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 0) return null;
  return num;
}

/**
 * Strictly read-only verification proving whether the connected MariaDB/MySQL database
 * is a fresh installation containing zero customer, wallet, financial, task, client,
 * deposit, withdrawal, referral, or historical ledger records, and at most known
 * system default referral/marketing configuration singletons.
 *
 * Fail-closed: if ANY required V1-V23 table is missing from `SHOW TABLES` or fails to
 * return an exact row count, returns `verified: false`. Never assumes missing = empty.
 */
export async function verifyFreshInstallState(
  conn: V24SqlQueryable,
  context?: {
    v25RecordedInSchemaMigrations?: boolean;
    conflictsCount?: number;
    digestVerified?: boolean | null;
    archiveTableExists?: boolean;
    archivedCampaignRows?: V24ArchivedRecordRow[];
    archivedReferralRows?: V24ArchivedRecordRow[];
  }
): Promise<V24FreshInstallVerification> {
  const existingTables = await listAllTables(conn);
  const missingRequiredTables: string[] = [];
  const nonEmptyHistoricalTables: Array<{ table: string; rowCount: number }> = [];
  const unexpectedReferralCampaignIds: string[] = [];
  const defaultCampaignIdsPresent: string[] = [];
  let refCampDefaultVerifiedAsSystemDefault: boolean | null = null;
  const unexpectedMarketingAccountIds: string[] = [];
  const nonZeroMarketingAccounts: Array<{
    id: string;
    totalAllocated: string;
    availableBalance: string;
    reservedBalance: string;
    disbursedBalance: string;
  }> = [];
  const reasons: string[] = [];
  let hasHistoricalRecords = false;

  const requiredTables = [
    ...V24_FRESH_INSTALL_REQUIRED_EMPTY_TABLES,
    ...V24_FRESH_INSTALL_REQUIRED_CONFIG_TABLES,
    ...(context?.v25RecordedInSchemaMigrations ? V24_FRESH_INSTALL_OPTIONAL_EMPTY_TABLES : []),
  ];

  for (const tbl of requiredTables) {
    if (!existingTables.has(tbl)) {
      missingRequiredTables.push(tbl);
    }
  }

  if (missingRequiredTables.length > 0) {
    reasons.push(
      `Cannot verify fresh-install state: missing or uninspectable required table(s): ${missingRequiredTables.slice(0, 8).join(', ')}${missingRequiredTables.length > 8 ? ` (+${missingRequiredTables.length - 8} more)` : ''}.`
    );
  }

  const tablesToVerifyZero = [
    ...V24_FRESH_INSTALL_REQUIRED_EMPTY_TABLES.filter((tbl) => existingTables.has(tbl)),
    ...V24_FRESH_INSTALL_OPTIONAL_EMPTY_TABLES.filter((tbl) => existingTables.has(tbl)),
  ];

  for (const tbl of tablesToVerifyZero) {
    const countRows = extractQueryRows(
      await conn.query(`SELECT COUNT(*) AS cnt FROM \`${tbl}\``)
    );
    const cnt = parseExactCountRow(countRows);
    if (cnt === null) {
      missingRequiredTables.push(tbl);
      reasons.push(`Cannot verify row count for table '${tbl}'.`);
      continue;
    }
    if (cnt > 0) {
      nonEmptyHistoricalTables.push({ table: tbl, rowCount: cnt });
      hasHistoricalRecords = true;
    }
  }

  if (nonEmptyHistoricalTables.length > 0) {
    reasons.push(
      `Non-empty operational/financial/customer table(s) detected: ${nonEmptyHistoricalTables
        .slice(0, 6)
        .map((t) => `${t.table}(${t.rowCount})`)
        .join(', ')}.`
    );
  }

  // Verify referral_marketing_accounts only contains zero-balance system default singletons
  let marketingAccountCount = 0;
  if (existingTables.has('referral_marketing_accounts')) {
    const mktColsMeta = await readTableColumns(conn, 'referral_marketing_accounts');
    const selectFields = ['id'];
    if (mktColsMeta.columns.has('currency')) selectFields.push('currency');
    for (const balCol of [
      'total_allocated',
      'available_balance',
      'reserved_balance',
      'disbursed_balance',
    ]) {
      if (mktColsMeta.columns.has(balCol)) {
        selectFields.push(`CAST(\`${balCol}\` AS CHAR) AS \`${balCol}\``);
      }
    }
    const mktRows = extractQueryRows(
      await conn.query(`SELECT ${selectFields.join(', ')} FROM referral_marketing_accounts ORDER BY id ASC`)
    );
    marketingAccountCount = mktRows.length;
    for (const mkt of mktRows) {
      const mktId = String(mkt.id ?? '').trim();
      if (!(V24_SYSTEM_DEFAULT_MARKETING_ACCOUNT_IDS as readonly string[]).includes(mktId)) {
        unexpectedMarketingAccountIds.push(mktId || '(empty)');
        hasHistoricalRecords = true;
      }
      const totalAllocated = normalizeExactNullableBigInt(mkt.total_allocated ?? '0', `mkt#${mktId}.total_allocated`) ?? '0';
      const availableBalance = normalizeExactNullableBigInt(mkt.available_balance ?? '0', `mkt#${mktId}.available_balance`) ?? '0';
      const reservedBalance = normalizeExactNullableBigInt(mkt.reserved_balance ?? '0', `mkt#${mktId}.reserved_balance`) ?? '0';
      const disbursedBalance = normalizeExactNullableBigInt(mkt.disbursed_balance ?? '0', `mkt#${mktId}.disbursed_balance`) ?? '0';
      if (
        totalAllocated !== '0' ||
        availableBalance !== '0' ||
        reservedBalance !== '0' ||
        disbursedBalance !== '0'
      ) {
        nonZeroMarketingAccounts.push({
          id: mktId,
          totalAllocated,
          availableBalance,
          reservedBalance,
          disbursedBalance,
        });
        hasHistoricalRecords = true;
      }
    }
    if (unexpectedMarketingAccountIds.length > 0) {
      reasons.push(
        `Unexpected non-default referral_marketing_accounts row(s): ${unexpectedMarketingAccountIds.join(', ')}.`
      );
    }
    if (nonZeroMarketingAccounts.length > 0) {
      reasons.push(
        `Non-zero referral marketing budget balance(s) detected on account(s): ${nonZeroMarketingAccounts.map((a) => a.id).join(', ')}.`
      );
    }
  }

  // Verify referral_campaigns only contains known system default configuration singletons
  if (existingTables.has('referral_campaigns')) {
    const campColsMeta = await readTableColumns(conn, 'referral_campaigns');
    const campSelectable = [
      'id',
      'code',
      'currency',
      'bonus_amount_usd_cents',
      'min_qualifying_task_reward_usd_cents',
      'bonus_amount_rwf',
      'min_qualifying_task_reward_rwf',
      'currency_review_status',
      'currency_review_notes',
    ].filter((col) => campColsMeta.columns.has(col));

    if (!campSelectable.includes('id')) {
      missingRequiredTables.push('referral_campaigns');
      reasons.push('Table referral_campaigns is missing id column.');
    } else {
      const campRows = extractQueryRows(
        await conn.query(
          `SELECT ${campSelectable.map(formatV24SelectColumn).join(', ')} FROM referral_campaigns ORDER BY id ASC`
        )
      );
      for (const row of campRows) {
        const campId = String(row.id ?? '').trim();
        if (!(V24_SYSTEM_DEFAULT_CAMPAIGN_IDS as readonly string[]).includes(campId)) {
          unexpectedReferralCampaignIds.push(campId || '(empty)');
          hasHistoricalRecords = true;
          continue;
        }
        defaultCampaignIdsPresent.push(campId);

        if (campId === 'ref_camp_default') {
          let isValidDefault = true;
          if (campColsMeta.columns.has('code')) {
            const code = String(row.code ?? '').trim();
            if (code !== 'AURUM_ONE_LEVEL') isValidDefault = false;
          }
          if (campColsMeta.columns.has('currency')) {
            const curr = row.currency === null || row.currency === undefined ? '' : String(row.currency).trim().toUpperCase();
            if (curr !== '' && curr !== 'RWF') isValidDefault = false;
          }
          if (campColsMeta.columns.has('bonus_amount_usd_cents') && row.bonus_amount_usd_cents !== null && row.bonus_amount_usd_cents !== undefined) {
            isValidDefault = false;
          }
          if (campColsMeta.columns.has('bonus_amount_rwf') && row.bonus_amount_rwf !== null && row.bonus_amount_rwf !== undefined) {
            const bonusRwf = normalizeExactNullableBigInt(row.bonus_amount_rwf, 'ref_camp_default.bonus_amount_rwf');
            if (bonusRwf !== '2000') isValidDefault = false;
          }
          if (campColsMeta.columns.has('min_qualifying_task_reward_rwf') && row.min_qualifying_task_reward_rwf !== null && row.min_qualifying_task_reward_rwf !== undefined) {
            const minRwf = normalizeExactNullableBigInt(row.min_qualifying_task_reward_rwf, 'ref_camp_default.min_qualifying_task_reward_rwf');
            if (minRwf !== '1000') isValidDefault = false;
          }
          refCampDefaultVerifiedAsSystemDefault = isValidDefault;
          if (!isValidDefault) {
            hasHistoricalRecords = true;
            reasons.push("Campaign 'ref_camp_default' deviates from system default configuration.");
          }
        } else if (campId === 'ref_camp_usd_default') {
          let isValidUsdDefault = true;
          if (campColsMeta.columns.has('code')) {
            const code = String(row.code ?? '').trim();
            if (code !== 'AURUM_ONE_LEVEL_USD') isValidUsdDefault = false;
          }
          if (campColsMeta.columns.has('currency')) {
            const curr = row.currency === null || row.currency === undefined ? '' : String(row.currency).trim().toUpperCase();
            if (curr !== '' && curr !== 'USD') isValidUsdDefault = false;
          }
          if (campColsMeta.columns.has('bonus_amount_usd_cents') && row.bonus_amount_usd_cents !== null && row.bonus_amount_usd_cents !== undefined) {
            const cents = normalizeExactNullableBigInt(row.bonus_amount_usd_cents, 'ref_camp_usd_default.bonus_amount_usd_cents');
            if (cents !== '200') isValidUsdDefault = false;
          }
          if (campColsMeta.columns.has('min_qualifying_task_reward_usd_cents') && row.min_qualifying_task_reward_usd_cents !== null && row.min_qualifying_task_reward_usd_cents !== undefined) {
            const minCents = normalizeExactNullableBigInt(row.min_qualifying_task_reward_usd_cents, 'ref_camp_usd_default.min_qualifying_task_reward_usd_cents');
            if (minCents !== '100') isValidUsdDefault = false;
          }
          if (campColsMeta.columns.has('bonus_amount_rwf') && row.bonus_amount_rwf !== null && row.bonus_amount_rwf !== undefined) {
            const bonusRwf = normalizeExactNullableBigInt(row.bonus_amount_rwf, 'ref_camp_usd_default.bonus_amount_rwf');
            if (bonusRwf !== '0') isValidUsdDefault = false;
          }
          if (!isValidUsdDefault) {
            hasHistoricalRecords = true;
            reasons.push("Campaign 'ref_camp_usd_default' deviates from system default configuration.");
          }
        }
      }
      if (unexpectedReferralCampaignIds.length > 0) {
        reasons.push(
          `Non-default referral_campaigns row(s) detected: ${unexpectedReferralCampaignIds.join(', ')}.`
        );
      }
    }
  }

  // Verify any existing archive rows do not hold historical referrals or custom campaigns
  let unexpectedArchiveRecordsCount = 0;
  if (context?.archiveTableExists) {
    const archivedRefs = context.archivedReferralRows ?? [];
    const archivedCamps = context.archivedCampaignRows ?? [];
    const customArchivedCamps = archivedCamps.filter(
      (c) => !(V24_SYSTEM_DEFAULT_CAMPAIGN_IDS as readonly string[]).includes(String(c.source_id || ''))
    );
    unexpectedArchiveRecordsCount = archivedRefs.length + customArchivedCamps.length;
    if (unexpectedArchiveRecordsCount > 0) {
      hasHistoricalRecords = true;
      reasons.push(
        `Archive table ${V24_ARCHIVE_TABLE} contains ${archivedRefs.length} referral(s) and ${customArchivedCamps.length} non-default campaign record(s).`
      );
    }
  }

  if ((context?.conflictsCount ?? 0) > 0) {
    reasons.push('Archive-vs-source conflicts detected; fresh-install bypass prohibited.');
  }
  if (context?.digestVerified === false) {
    reasons.push('Existing archive certification digest verification failed; fresh-install bypass prohibited.');
  }

  const verified =
    missingRequiredTables.length === 0 &&
    !hasHistoricalRecords &&
    nonEmptyHistoricalTables.length === 0 &&
    unexpectedReferralCampaignIds.length === 0 &&
    refCampDefaultVerifiedAsSystemDefault !== false &&
    unexpectedMarketingAccountIds.length === 0 &&
    nonZeroMarketingAccounts.length === 0 &&
    unexpectedArchiveRecordsCount === 0 &&
    (context?.conflictsCount ?? 0) === 0 &&
    context?.digestVerified !== false;

  const mode: V24FreshInstallVerification['mode'] = !verified
    ? 'NOT_FRESH'
    : defaultCampaignIdsPresent.length === 0 && marketingAccountCount === 0
      ? 'TRULY_EMPTY'
      : 'DEFAULT_SYSTEM_CONFIG_ONLY';

  if (verified && reasons.length === 0) {
    reasons.push(
      mode === 'TRULY_EMPTY'
        ? 'Verified fresh installation: all operational, financial, wallet, deposit, withdrawal, client, task, and referral tables exist and contain 0 rows.'
        : `Verified fresh installation (system defaults only): all transactional/financial tables contain 0 rows; only verified default configuration exists (campaigns=[${defaultCampaignIdsPresent.join(', ') || 'none'}]).`
    );
  }

  return {
    verified,
    mode,
    hasHistoricalRecords,
    missingRequiredTables,
    nonEmptyHistoricalTables,
    unexpectedReferralCampaignIds,
    defaultCampaignIdsPresent,
    refCampDefaultVerifiedAsSystemDefault,
    unexpectedMarketingAccountIds,
    nonZeroMarketingAccounts,
    unexpectedArchiveRecordsCount,
    reasons,
  };
}

/**
 * Pure classification evaluator + DB reader (strictly read-only; never executes DDL or writes).
 * Safe to invoke during `verifyMigrationState()`, `--status`, `--dry-run`, and `inspectStagingDatabaseReadOnly`.
 */
export async function inspectV24ArchiveState(
  conn: V24SqlQueryable
): Promise<V24ArchiveInspectionReport> {
  const [
    schemaMigrationsExists,
    schemaMigrationRunsExists,
    archiveTableExists,
    campaignsTableFlag,
    referralsTableFlag,
  ] = await Promise.all([
    tableExists(conn, 'schema_migrations'),
    tableExists(conn, 'schema_migration_runs'),
    tableExists(conn, V24_ARCHIVE_TABLE),
    tableExists(conn, 'referral_campaigns'),
    tableExists(conn, 'referrals'),
  ]);

  let v24RecordedInSchemaMigrations = false;
  let v25RecordedInSchemaMigrations = false;
  if (schemaMigrationsExists) {
    const [v24RowsRaw, v25RowsRaw] = await Promise.all([
      conn.query('SELECT version FROM schema_migrations WHERE version = ? LIMIT 1', [
        V24_MIGRATION_VERSION,
      ]),
      conn.query('SELECT version FROM schema_migrations WHERE version = ? LIMIT 1', [
        V25_MIGRATION_VERSION,
      ]),
    ]);
    v24RecordedInSchemaMigrations = extractQueryRows(v24RowsRaw).length > 0;
    v25RecordedInSchemaMigrations = extractQueryRows(v25RowsRaw).length > 0;
  }

  let v24PartialRunStatus: string | null = null;
  if (schemaMigrationRunsExists) {
    const runRows = extractQueryRows(
      await conn.query(
        'SELECT status FROM schema_migration_runs WHERE version = ? LIMIT 1',
        [V24_MIGRATION_VERSION]
      )
    );
    if (runRows.length > 0 && runRows[0]?.status) {
      const status = String(runRows[0].status).trim().toUpperCase();
      if (status === 'IN_PROGRESS' || status === 'FAILED') {
        v24PartialRunStatus = status;
      }
    }
  }

  const [campColMeta, refColMeta, archColMeta] = await Promise.all([
    readTableColumns(conn, 'referral_campaigns'),
    readTableColumns(conn, 'referrals'),
    archiveTableExists
      ? readTableColumns(conn, V24_ARCHIVE_TABLE)
      : Promise.resolve({ columns: new Set<string>(), currencyMaxLength: null }),
  ]);

  const campaignsExists = campaignsTableFlag || campColMeta.columns.size > 0;
  const referralsExists = referralsTableFlag || refColMeta.columns.size > 0;

  if (!campaignsExists && !referralsExists && !v24RecordedInSchemaMigrations && !archiveTableExists) {
    const preV4Fresh: V24FreshInstallVerification = {
      verified: false,
      mode: 'NOT_FRESH',
      hasHistoricalRecords: false,
      missingRequiredTables: ['referral_campaigns', 'referrals'],
      nonEmptyHistoricalTables: [],
      unexpectedReferralCampaignIds: [],
      defaultCampaignIdsPresent: [],
      refCampDefaultVerifiedAsSystemDefault: null,
      unexpectedMarketingAccountIds: [],
      nonZeroMarketingAccounts: [],
      unexpectedArchiveRecordsCount: 0,
      reasons: ['Referral tables do not exist yet (pre-V4 schema).'],
    };
    return {
      classification: 'NOT_APPLICABLE_PRE_V4',
      v24RecordedInSchemaMigrations: false,
      v24PartialRunStatus,
      archiveTableExists: false,
      archiveCurrencyMaxLength: null,
      hasCompleteMarker: false,
      hasIncompleteMarker: false,
      certificationMetadata: null,
      digestVerified: null,
      canProceedWithV24Ddl: false,
      requiresBackupRestoration: false,
      freshInstallVerification: preV4Fresh,
      campaigns: {
        table: 'referral_campaigns',
        tableExists: false,
        totalRows: 0,
        archivedRowsCount: 0,
        availableColumns: [],
        missingLegacyColumns: [...V24_CAMPAIGN_REQUIRED_LEGACY_COLUMNS],
        hasAllLegacyColumns: false,
        unarchivedRowIds: [],
        unarchivedLegacyRowIds: [],
        conflicts: [],
      },
      referrals: {
        table: 'referrals',
        tableExists: false,
        totalRows: 0,
        archivedRowsCount: 0,
        availableColumns: [],
        missingLegacyColumns: [...V24_REFERRAL_REQUIRED_LEGACY_COLUMNS],
        hasAllLegacyColumns: false,
        unarchivedRowIds: [],
        unarchivedLegacyRowIds: [],
        conflicts: [],
      },
      conflicts: [],
      reasons: ['Referral tables do not exist yet (pre-V4 schema).'],
    };
  }

  // Read archive records (strictly read-only)
  const archiveCampaignMap = new Map<string, V24ArchivedRecordRow>();
  const archiveReferralMap = new Map<string, V24ArchivedRecordRow>();
  let completeMarkerRow: V24ArchivedRecordRow | null = null;
  let hasIncompleteMarker = false;

  if (archiveTableExists) {
    const archiveRows = extractQueryRows(
      await conn.query(
        `SELECT source_table, source_id, currency, currency_review_status,
                currency_review_notes,
                CAST(bonus_amount_rwf AS CHAR) AS bonus_amount_rwf,
                CAST(min_qualifying_task_reward_rwf AS CHAR) AS min_qualifying_task_reward_rwf,
                archived_at
         FROM ${V24_ARCHIVE_TABLE}
         ORDER BY source_table ASC, source_id ASC`
      )
    );

    for (const raw of archiveRows) {
      const sourceTable = String(raw.source_table || '');
      const sourceId = String(raw.source_id || '');
      const rowCtx = `${sourceTable}#${sourceId}`;
      const row: V24ArchivedRecordRow = {
        source_table: sourceTable,
        source_id: sourceId,
        currency: normalizeNullableString(raw.currency),
        currency_review_status: normalizeNullableString(raw.currency_review_status),
        currency_review_notes: normalizeNullableString(raw.currency_review_notes),
        bonus_amount_rwf: normalizeExactNullableBigInt(
          raw.bonus_amount_rwf,
          `${rowCtx}.bonus_amount_rwf[archive]`
        ),
        min_qualifying_task_reward_rwf: normalizeExactNullableBigInt(
          raw.min_qualifying_task_reward_rwf,
          `${rowCtx}.min_qualifying_task_reward_rwf[archive]`
        ),
        archived_at: raw.archived_at ?? null,
      };
      if (row.source_table === V24_ARCHIVE_STATE_TABLE) {
        if (row.source_id === V24_ARCHIVE_COMPLETE_ID) {
          completeMarkerRow = row;
        } else if (row.source_id === V24_ARCHIVE_INCOMPLETE_ID) {
          hasIncompleteMarker = true;
        }
      } else if (row.source_table === 'referral_campaigns') {
        archiveCampaignMap.set(row.source_id, row);
      } else if (row.source_table === 'referrals') {
        archiveReferralMap.set(row.source_id, row);
      }
    }
  }

  const hasCompleteMarker = Boolean(completeMarkerRow);
  const certificationMetadata = completeMarkerRow
    ? parseV24CertificationMetadata(completeMarkerRow.currency_review_notes)
    : null;
  const archivedCampaignsArr = [...archiveCampaignMap.values()];
  const archivedReferralsArr = [...archiveReferralMap.values()];
  let digestVerified: boolean | null = null;
  if (certificationMetadata) {
    const actualDigest = computeV24ArchiveRecordsDigest(archivedCampaignsArr, archivedReferralsArr);
    digestVerified =
      certificationMetadata.campaignsCount === archivedCampaignsArr.length &&
      certificationMetadata.referralsCount === archivedReferralsArr.length &&
      certificationMetadata.recordsDigest === actualDigest;
  }

  const archiveCompletedAtMs = completeMarkerRow
    ? parseSqlTimestampMs(certificationMetadata?.certifiedAt || completeMarkerRow.archived_at)
    : null;

  const inspectTable = async (
    table: 'referral_campaigns' | 'referrals',
    exists: boolean,
    availableColumns: Set<string>,
    requiredColumns: readonly string[],
    archiveMap: Map<string, V24ArchivedRecordRow>
  ): Promise<{ assessment: V24TableArchiveAssessment; rowIds: string[] }> => {
    const missingLegacyColumns = requiredColumns.filter((c) => !availableColumns.has(c));
    const hasAllLegacyColumns = exists && missingLegacyColumns.length === 0;
    if (!exists) {
      return {
        assessment: {
          table,
          tableExists: false,
          totalRows: 0,
          archivedRowsCount: archiveMap.size,
          availableColumns: [...availableColumns],
          missingLegacyColumns,
          hasAllLegacyColumns: false,
          unarchivedRowIds: [],
          unarchivedLegacyRowIds: [],
          conflicts: [],
        },
        rowIds: [],
      };
    }

    const selectableCandidates =
      table === 'referral_campaigns'
        ? [
            'id',
            'currency',
            'currency_review_status',
            'currency_review_notes',
            'bonus_amount_rwf',
            'min_qualifying_task_reward_rwf',
            'bonus_amount_usd_cents',
            'created_at',
          ]
        : [
            'id',
            'currency',
            'currency_review_status',
            'currency_review_notes',
            'bonus_amount_rwf',
            'bonus_amount_usd_cents',
            'created_at',
          ];
    const selectCols = selectableCandidates.filter((c) => availableColumns.has(c));
    if (!selectCols.includes('id')) {
      return {
        assessment: {
          table,
          tableExists: true,
          totalRows: 0,
          archivedRowsCount: archiveMap.size,
          availableColumns: [...availableColumns],
          missingLegacyColumns,
          hasAllLegacyColumns: false,
          unarchivedRowIds: [],
          unarchivedLegacyRowIds: [],
          conflicts: [],
        },
        rowIds: [],
      };
    }

    const sourceRows = extractQueryRows(
      await conn.query(
        `SELECT ${selectCols.map(formatV24SelectColumn).join(', ')} FROM \`${table}\` ORDER BY id ASC`
      )
    );

    const rowIds: string[] = [];
    const unarchivedRowIds: string[] = [];
    const unarchivedLegacyRowIds: string[] = [];
    const conflicts: V24ArchiveConflict[] = [];

    for (const src of sourceRows) {
      const sourceId = String(src.id ?? '');
      rowIds.push(sourceId);
      const arch = archiveMap.get(sourceId);
      if (arch) {
        const rowConflicts = compareSourceAndArchived(table, sourceId, availableColumns, src, arch);
        conflicts.push(...rowConflicts);
      } else {
        unarchivedRowIds.push(sourceId);
        if (
          isLegacyOrPreV24UnarchivedRow(table, src, availableColumns, {
            hasCompleteMarker,
            hasIncompleteMarker,
            archivedTableRowCount: archiveMap.size,
            archiveCompletedAtMs,
          })
        ) {
          unarchivedLegacyRowIds.push(sourceId);
        }
      }
    }

    return {
      assessment: {
        table,
        tableExists: true,
        totalRows: sourceRows.length,
        archivedRowsCount: archiveMap.size,
        availableColumns: [...availableColumns],
        missingLegacyColumns,
        hasAllLegacyColumns,
        unarchivedRowIds,
        unarchivedLegacyRowIds,
        conflicts,
      },
      rowIds,
    };
  };

  const [campaignsInspect, referralsInspect] = await Promise.all([
    inspectTable(
      'referral_campaigns',
      campaignsExists,
      campColMeta.columns,
      V24_CAMPAIGN_REQUIRED_LEGACY_COLUMNS,
      archiveCampaignMap
    ),
    inspectTable(
      'referrals',
      referralsExists,
      refColMeta.columns,
      V24_REFERRAL_REQUIRED_LEGACY_COLUMNS,
      archiveReferralMap
    ),
  ]);

  const campaigns = campaignsInspect.assessment;
  const referrals = referralsInspect.assessment;
  const conflicts = [...campaigns.conflicts, ...referrals.conflicts];
  const reasons: string[] = [];

  if (!campaigns.tableExists) reasons.push('Table referral_campaigns is missing.');
  if (!referrals.tableExists) reasons.push('Table referrals is missing.');
  if (!archiveTableExists) reasons.push(`Archive table ${V24_ARCHIVE_TABLE} does not exist.`);
  if (hasIncompleteMarker) {
    reasons.push(`Archive contains explicit incomplete marker '${V24_ARCHIVE_INCOMPLETE_ID}'.`);
  }
  if (!hasCompleteMarker && archiveTableExists) {
    reasons.push(`Archive is missing completion certification marker '${V24_ARCHIVE_COMPLETE_ID}'.`);
  }
  if (hasCompleteMarker && !certificationMetadata) {
    reasons.push(
      `Archive completion marker '${V24_ARCHIVE_COMPLETE_ID}' is missing valid v2 certification metadata.`
    );
  }
  if (digestVerified === false) {
    reasons.push(
      `Archive certification digest/count mismatch (expected campaigns=${certificationMetadata?.campaignsCount}, referrals=${certificationMetadata?.referralsCount}; actual campaigns=${campaigns.archivedRowsCount}, referrals=${referrals.archivedRowsCount}).`
    );
  }
  for (const c of conflicts) {
    reasons.push(
      `Conflict in ${c.sourceTable}#${c.sourceId}.${c.column}: archived=${JSON.stringify(c.archivedValue)} vs source=${JSON.stringify(c.sourceValue)}.`
    );
  }
  for (const tbl of [campaigns, referrals]) {
    if (tbl.unarchivedRowIds.length > 0) {
      reasons.push(
        `${tbl.table} has ${tbl.unarchivedRowIds.length} row(s) not present in ${V24_ARCHIVE_TABLE} (sample: ${tbl.unarchivedRowIds.slice(0, 5).join(', ')}).`
      );
    }
    if (!tbl.hasAllLegacyColumns && tbl.tableExists) {
      reasons.push(
        `${tbl.table} is missing legacy column(s): ${tbl.missingLegacyColumns.join(', ')}.`
      );
    }
  }

  const unexpectedReferralCampaignIdsFromSource = campaignsInspect.rowIds.filter(
    (id) => !(V24_SYSTEM_DEFAULT_CAMPAIGN_IDS as readonly string[]).includes(id)
  );
  const defaultCampaignIdsFromSource = campaignsInspect.rowIds.filter((id) =>
    (V24_SYSTEM_DEFAULT_CAMPAIGN_IDS as readonly string[]).includes(id)
  );
  const customArchivedCampaignsCount = archivedCampaignsArr.filter(
    (c) => !(V24_SYSTEM_DEFAULT_CAMPAIGN_IDS as readonly string[]).includes(String(c.source_id || ''))
  ).length;
  const unexpectedArchiveRecordsCount = archiveTableExists
    ? archivedReferralsArr.length + customArchivedCampaignsCount
    : 0;

  const freshInstallDisqualifiedByReferralOrArchiveData =
    referrals.totalRows > 0 ||
    unexpectedReferralCampaignIdsFromSource.length > 0 ||
    unexpectedArchiveRecordsCount > 0 ||
    conflicts.length > 0 ||
    digestVerified === false;

  const freshInstallVerification: V24FreshInstallVerification =
    freshInstallDisqualifiedByReferralOrArchiveData
      ? {
          verified: false,
          mode: 'NOT_FRESH',
          hasHistoricalRecords:
            referrals.totalRows > 0 ||
            unexpectedReferralCampaignIdsFromSource.length > 0 ||
            unexpectedArchiveRecordsCount > 0,
          missingRequiredTables: [],
          nonEmptyHistoricalTables:
            referrals.totalRows > 0 ? [{ table: 'referrals', rowCount: referrals.totalRows }] : [],
          unexpectedReferralCampaignIds: unexpectedReferralCampaignIdsFromSource,
          defaultCampaignIdsPresent: defaultCampaignIdsFromSource,
          refCampDefaultVerifiedAsSystemDefault: null,
          unexpectedMarketingAccountIds: [],
          nonZeroMarketingAccounts: [],
          unexpectedArchiveRecordsCount,
          reasons: [
            ...(referrals.totalRows > 0
              ? [`Table referrals contains ${referrals.totalRows} row(s); fresh-install bypass prohibited.`]
              : []),
            ...(unexpectedReferralCampaignIdsFromSource.length > 0
              ? [
                  `Non-default referral_campaigns row(s) detected: ${unexpectedReferralCampaignIdsFromSource.join(', ')}.`,
                ]
              : []),
            ...(unexpectedArchiveRecordsCount > 0
              ? [
                  `Archive table ${V24_ARCHIVE_TABLE} contains ${archivedReferralsArr.length} referral(s) and ${customArchivedCampaignsCount} non-default campaign record(s).`,
                ]
              : []),
            ...(conflicts.length > 0
              ? ['Archive-vs-source conflicts detected; fresh-install bypass prohibited.']
              : []),
            ...(digestVerified === false
              ? ['Existing archive certification digest verification failed; fresh-install bypass prohibited.']
              : []),
          ],
        }
      : await verifyFreshInstallState(conn, {
          v25RecordedInSchemaMigrations,
          conflictsCount: conflicts.length,
          digestVerified,
          archiveTableExists,
          archivedCampaignRows: archivedCampaignsArr,
          archivedReferralRows: archivedReferralsArr,
        });

  let classification: V24ArchiveClassification;
  let canProceedWithV24Ddl = false;
  let requiresBackupRestoration = false;

  if (v24RecordedInSchemaMigrations) {
    const standardArchiveVerified =
      campaigns.tableExists &&
      referrals.tableExists &&
      archiveTableExists &&
      hasCompleteMarker &&
      !hasIncompleteMarker &&
      certificationMetadata !== null &&
      digestVerified === true &&
      conflicts.length === 0 &&
      campaigns.unarchivedLegacyRowIds.length === 0 &&
      referrals.unarchivedLegacyRowIds.length === 0;

    if (standardArchiveVerified) {
      classification = 'V24_APPLIED_ARCHIVE_VERIFIED';
    } else if (
      freshInstallVerification.verified &&
      conflicts.length === 0 &&
      digestVerified !== false &&
      !hasIncompleteMarker
    ) {
      classification = 'V24_APPLIED_FRESH_INSTALL_VERIFIED';
      requiresBackupRestoration = false;
      reasons.push(
        `Verified fresh installation (${freshInstallVerification.mode}): V24 applied without historical records; no fabricated archive records or markers required.`
      );
    } else {
      classification = 'V24_APPLIED_ARCHIVE_UNCERTIFIED';
      requiresBackupRestoration = true;
    }
  } else {
    const tableBlocksRecovery = (tbl: V24TableArchiveAssessment): boolean => {
      if (!tbl.tableExists) return true;
      if (tbl.unarchivedRowIds.length > 0 && !tbl.hasAllLegacyColumns) return true;
      if (
        !tbl.hasAllLegacyColumns &&
        (!hasCompleteMarker || hasIncompleteMarker || !certificationMetadata || digestVerified !== true)
      ) {
        return true;
      }
      return false;
    };

    if (conflicts.length > 0 || digestVerified === false) {
      classification = 'ARCHIVE_INCOMPLETE_BACKUP_REQUIRED';
      canProceedWithV24Ddl = false;
      requiresBackupRestoration = true;
    } else if (
      archiveTableExists &&
      hasCompleteMarker &&
      !hasIncompleteMarker &&
      certificationMetadata !== null &&
      digestVerified === true &&
      campaigns.unarchivedRowIds.length === 0 &&
      referrals.unarchivedRowIds.length === 0
    ) {
      classification = 'ARCHIVE_COMPLETE_VERIFIED';
      canProceedWithV24Ddl = true;
      requiresBackupRestoration = false;
    } else if (tableBlocksRecovery(campaigns) || tableBlocksRecovery(referrals)) {
      if (freshInstallVerification.verified) {
        classification = 'FRESH_INSTALL_NO_HISTORICAL_RECORDS';
        canProceedWithV24Ddl = true;
        requiresBackupRestoration = false;
        reasons.push(
          `Verified fresh installation (${freshInstallVerification.mode}): V24 permitted without backup restoration or fabricated archive data.`
        );
      } else {
        classification = 'ARCHIVE_INCOMPLETE_BACKUP_REQUIRED';
        canProceedWithV24Ddl = false;
        requiresBackupRestoration = true;
      }
    } else {
      classification = 'ARCHIVE_INCOMPLETE_RECOVERABLE';
      canProceedWithV24Ddl = false;
      requiresBackupRestoration = false;
    }
  }

  if (reasons.length === 0) {
    reasons.push(`V24 referral history archive verified (${classification}).`);
  }

  return {
    classification,
    v24RecordedInSchemaMigrations,
    v24PartialRunStatus,
    archiveTableExists,
    archiveCurrencyMaxLength: archColMeta.currencyMaxLength,
    hasCompleteMarker,
    hasIncompleteMarker,
    certificationMetadata,
    digestVerified,
    canProceedWithV24Ddl,
    requiresBackupRestoration,
    freshInstallVerification,
    campaigns,
    referrals,
    conflicts,
    reasons,
  };
}

/**
 * Safely creates/widens `referral_legacy_history_archive`, detects conflicts without overwriting,
 * archives only missing records when all required legacy columns remain intact, and certifies
 * completion deterministically BEFORE any V24 destructive DDL runs.
 */
export async function recoverAndCertifyV24Archive(
  conn: V24SqlQueryable,
  onDdlExecuted?: (sql: string, context: { phase: string; version?: string; order?: number }) => void
): Promise<V24ArchiveRecoveryResult> {
  const createSql = `CREATE TABLE IF NOT EXISTS ${V24_ARCHIVE_TABLE} (
    source_table VARCHAR(40) NOT NULL,
    source_id VARCHAR(128) NOT NULL,
    currency VARCHAR(32) NULL,
    currency_review_status VARCHAR(64) NULL,
    currency_review_notes TEXT NULL,
    bonus_amount_rwf BIGINT NULL,
    min_qualifying_task_reward_rwf BIGINT NULL,
    archived_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (source_table, source_id),
    INDEX idx_referral_legacy_archive_currency (currency),
    INDEX idx_referral_legacy_archive_review (currency_review_status)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

  // Inspect BEFORE creating/mutating archive if possible so missing-archive + dropped-cols is detected accurately
  const preReport = await inspectV24ArchiveState(conn);

  if (preReport.conflicts.length > 0) {
    const sample = preReport.conflicts
      .slice(0, 5)
      .map(
        (c) =>
          `${c.sourceTable}#${c.sourceId}.${c.column} (archived=${JSON.stringify(c.archivedValue)}, source=${JSON.stringify(c.sourceValue)})`
      )
      .join('; ');
    throw new V24ArchiveError(
      'V24_ARCHIVE_CONFLICT',
      `[AURUM-REFERRAL-ARCHIVE] Conflicting historical referral data detected between ${V24_ARCHIVE_TABLE} and live source table(s): ${sample}. Halting before destructive V24 DDL; do not overwrite preserved records.`,
      preReport
    );
  }

  if (preReport.requiresBackupRestoration) {
    throw new V24ArchiveError(
      'V24_ARCHIVE_BACKUP_REQUIRED',
      `[AURUM-REFERRAL-ARCHIVE] Cannot certify V24 historical referral archive (${preReport.classification}). ${preReport.reasons.join(' ')} Restore/verify a pre-V24 backup before proceeding with V24 DDL.`,
      preReport
    );
  }

  let widenedArchiveCurrencyColumn = false;
  if (!preReport.archiveTableExists) {
    await conn.query(createSql);
    onDdlExecuted?.(createSql, {
      phase: 'migration_preflight_archive',
      version: V24_MIGRATION_VERSION,
      order: 24,
    });
  } else if (
    preReport.archiveCurrencyMaxLength !== null &&
    preReport.archiveCurrencyMaxLength < 32
  ) {
    const widenSql = `ALTER TABLE ${V24_ARCHIVE_TABLE} MODIFY COLUMN currency VARCHAR(32) NULL`;
    await conn.query(widenSql);
    widenedArchiveCurrencyColumn = true;
    onDdlExecuted?.(widenSql, {
      phase: 'migration_preflight_archive',
      version: V24_MIGRATION_VERSION,
      order: 24,
    });
  }

  if (
    preReport.classification === 'ARCHIVE_COMPLETE_VERIFIED' &&
    preReport.certificationMetadata &&
    preReport.digestVerified === true &&
    !widenedArchiveCurrencyColumn
  ) {
    return {
      action: 'ALREADY_CERTIFIED',
      insertedCampaignRows: 0,
      insertedReferralRows: 0,
      widenedArchiveCurrencyColumn: false,
      report: preReport,
    };
  }

  // Remove any stale completion marker and assert explicit IN_PROGRESS incomplete marker
  // BEFORE inserting any archive records, so any mid-archive crash cannot leave a certified state.
  if (preReport.hasCompleteMarker) {
    const deleteStaleCompleteSql = `DELETE FROM ${V24_ARCHIVE_TABLE} WHERE source_table = ? AND source_id = ?`;
    await conn.query(deleteStaleCompleteSql, [V24_ARCHIVE_STATE_TABLE, V24_ARCHIVE_COMPLETE_ID]);
    onDdlExecuted?.(deleteStaleCompleteSql, {
      phase: 'migration_preflight_archive',
      version: V24_MIGRATION_VERSION,
      order: 24,
    });
  }
  if (!preReport.hasIncompleteMarker) {
    const insertIncompleteSql = `INSERT INTO ${V24_ARCHIVE_TABLE} (
      source_table, source_id, currency, currency_review_status,
      currency_review_notes, bonus_amount_rwf, min_qualifying_task_reward_rwf
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`;
    await conn.query(insertIncompleteSql, [
      V24_ARCHIVE_STATE_TABLE,
      V24_ARCHIVE_INCOMPLETE_ID,
      'IN_PROGRESS',
      'PENDING',
      'V24 archival and SHA-256 digest certification in progress',
      null,
      null,
    ]);
    onDdlExecuted?.(insertIncompleteSql, {
      phase: 'migration_preflight_archive',
      version: V24_MIGRATION_VERSION,
      order: 24,
    });
  }

  let insertedCampaignRows = 0;
  let insertedReferralRows = 0;

  const insertMissingForTable = async (
    assessment: V24TableArchiveAssessment
  ): Promise<number> => {
    if (assessment.unarchivedRowIds.length === 0) return 0;
    if (!assessment.hasAllLegacyColumns) {
      throw new V24ArchiveError(
        'V24_ARCHIVE_BACKUP_REQUIRED',
        `[AURUM-REFERRAL-ARCHIVE] Cannot archive ${assessment.unarchivedRowIds.length} missing row(s) from ${assessment.table}; missing source column(s): ${assessment.missingLegacyColumns.join(', ')}. Restore/verify a pre-V24 backup before proceeding.`,
        preReport
      );
    }

    const selectCols =
      assessment.table === 'referral_campaigns'
        ? [
            'id',
            'currency',
            'currency_review_status',
            'currency_review_notes',
            'bonus_amount_rwf',
            'min_qualifying_task_reward_rwf',
          ]
        : ['id', 'currency', 'currency_review_status', 'currency_review_notes', 'bonus_amount_rwf'];

    const sourceRows = extractQueryRows(
      await conn.query(
        `SELECT ${selectCols.map(formatV24SelectColumn).join(', ')} FROM \`${assessment.table}\` ORDER BY id ASC`
      )
    );
    const missingIdSet = new Set(assessment.unarchivedRowIds);
    let inserted = 0;

    for (const row of sourceRows) {
      const sourceId = String(row.id ?? '');
      if (!missingIdSet.has(sourceId)) continue;

      const rowCtx = `${assessment.table}#${sourceId}`;
      const bonusStr = normalizeExactNullableBigInt(
        row.bonus_amount_rwf,
        `${rowCtx}.bonus_amount_rwf[source]`
      );
      const minRewardStr =
        assessment.table === 'referral_campaigns'
          ? normalizeExactNullableBigInt(
              row.min_qualifying_task_reward_rwf,
              `${rowCtx}.min_qualifying_task_reward_rwf[source]`
            )
          : null;

      const insertSql = `INSERT INTO ${V24_ARCHIVE_TABLE} (
        source_table, source_id, currency, currency_review_status,
        currency_review_notes, bonus_amount_rwf, min_qualifying_task_reward_rwf
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`;
      const params = [
        assessment.table,
        sourceId,
        normalizeNullableString(row.currency),
        normalizeNullableString(row.currency_review_status),
        normalizeNullableString(row.currency_review_notes),
        bonusStr,
        minRewardStr,
      ];
      await conn.query(insertSql, params);
      onDdlExecuted?.(insertSql, {
        phase: 'migration_preflight_archive',
        version: V24_MIGRATION_VERSION,
        order: 24,
      });
      inserted++;
    }
    return inserted;
  };

  insertedCampaignRows = await insertMissingForTable(preReport.campaigns);
  insertedReferralRows = await insertMissingForTable(preReport.referrals);

  // Re-read archive rows and verify completeness & zero conflicts before certification
  const afterDataReport = await inspectV24ArchiveState(conn);
  if (afterDataReport.conflicts.length > 0) {
    throw new V24ArchiveError(
      'V24_ARCHIVE_CONFLICT',
      `[AURUM-REFERRAL-ARCHIVE] Conflict detected during archive verification: ${afterDataReport.reasons.join(' ')}`,
      afterDataReport
    );
  }
  if (
    afterDataReport.campaigns.unarchivedRowIds.length > 0 ||
    afterDataReport.referrals.unarchivedRowIds.length > 0
  ) {
    throw new V24ArchiveError(
      'V24_ARCHIVE_CERTIFICATION_FAILED',
      `[AURUM-REFERRAL-ARCHIVE] Archive verification failed: unarchived source rows remain (${afterDataReport.campaigns.unarchivedRowIds.length} campaigns, ${afterDataReport.referrals.unarchivedRowIds.length} referrals).`,
      afterDataReport
    );
  }

  // Read exact archive rows (CAST BIGINT AS CHAR) for canonical SHA-256 digest computation
  const archiveDataRows = extractQueryRows(
    await conn.query(
      `SELECT source_table, source_id, currency, currency_review_status,
              currency_review_notes,
              CAST(bonus_amount_rwf AS CHAR) AS bonus_amount_rwf,
              CAST(min_qualifying_task_reward_rwf AS CHAR) AS min_qualifying_task_reward_rwf
       FROM ${V24_ARCHIVE_TABLE}
       WHERE source_table IN ('referral_campaigns', 'referrals')
       ORDER BY source_table ASC, source_id ASC`
    )
  ) as V24ArchivedRecordRow[];

  const archivedCamps = archiveDataRows.filter((r) => r.source_table === 'referral_campaigns');
  const archivedRefs = archiveDataRows.filter((r) => r.source_table === 'referrals');
  const certMeta: V24ArchiveCertificationMetadata = {
    version: 2,
    campaignsCount: archivedCamps.length,
    referralsCount: archivedRefs.length,
    recordsDigest: computeV24ArchiveRecordsDigest(archivedCamps, archivedRefs),
    certifiedAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
  };

  const upsertMarkerSql = `INSERT INTO ${V24_ARCHIVE_TABLE} (
    source_table, source_id, currency, currency_review_status,
    currency_review_notes, bonus_amount_rwf, min_qualifying_task_reward_rwf
  ) VALUES (?, ?, 'CERTIFIED', 'VERIFIED', ?, ?, ?)
  ON DUPLICATE KEY UPDATE
    currency = VALUES(currency),
    currency_review_status = VALUES(currency_review_status),
    currency_review_notes = VALUES(currency_review_notes),
    bonus_amount_rwf = VALUES(bonus_amount_rwf),
    min_qualifying_task_reward_rwf = VALUES(min_qualifying_task_reward_rwf)`;

  await conn.query(upsertMarkerSql, [
    V24_ARCHIVE_STATE_TABLE,
    V24_ARCHIVE_COMPLETE_ID,
    JSON.stringify(certMeta),
    normalizeExactNullableBigInt(certMeta.campaignsCount, 'V24_ARCHIVE_COMPLETE.campaignsCount'),
    normalizeExactNullableBigInt(certMeta.referralsCount, 'V24_ARCHIVE_COMPLETE.referralsCount'),
  ]);
  onDdlExecuted?.(upsertMarkerSql, {
    phase: 'migration_preflight_archive',
    version: V24_MIGRATION_VERSION,
    order: 24,
  });

  // Clear INCOMPLETE marker ONLY AFTER complete marker + v2 digest metadata are written
  const deleteIncompleteSql = `DELETE FROM ${V24_ARCHIVE_TABLE} WHERE source_table = ? AND source_id = ?`;
  await conn.query(deleteIncompleteSql, [V24_ARCHIVE_STATE_TABLE, V24_ARCHIVE_INCOMPLETE_ID]);
  onDdlExecuted?.(deleteIncompleteSql, {
    phase: 'migration_preflight_archive',
    version: V24_MIGRATION_VERSION,
    order: 24,
  });

  const finalReport = await inspectV24ArchiveState(conn);
  if (
    finalReport.classification !== 'ARCHIVE_COMPLETE_VERIFIED' ||
    !finalReport.canProceedWithV24Ddl ||
    !finalReport.certificationMetadata ||
    finalReport.digestVerified !== true
  ) {
    throw new V24ArchiveError(
      'V24_ARCHIVE_CERTIFICATION_FAILED',
      `[AURUM-REFERRAL-ARCHIVE] Post-archive certification failed (${finalReport.classification}): ${finalReport.reasons.join(' ')}`,
      finalReport
    );
  }

  const wasAlreadyPartial =
    preReport.archiveTableExists &&
    (preReport.campaigns.archivedRowsCount > 0 ||
      preReport.referrals.archivedRowsCount > 0 ||
      preReport.hasCompleteMarker ||
      preReport.hasIncompleteMarker);

  return {
    action:
      insertedCampaignRows === 0 &&
      insertedReferralRows === 0 &&
      preReport.hasCompleteMarker &&
      !preReport.hasIncompleteMarker &&
      Boolean(preReport.certificationMetadata) &&
      preReport.digestVerified === true
        ? 'ALREADY_CERTIFIED'
        : wasAlreadyPartial
          ? 'RECOVERED_AND_CERTIFIED'
          : 'ARCHIVED_AND_CERTIFIED',
    insertedCampaignRows,
    insertedReferralRows,
    widenedArchiveCurrencyColumn,
    report: finalReport,
  };
}

export interface V24BackupSourceConfig {
  backupDatabaseName: string;
  targetDatabaseName: string;
  productionDatabaseName?: string;
}

export interface V24RecoveryIdEntry {
  sourceTable: 'referral_campaigns' | 'referrals';
  sourceId: string;
}

export interface V24BackupRecoveryPlan {
  mode: 'PLAN';
  backupDatabaseName: string;
  targetDatabaseName: string;
  canApply: boolean;
  requiresExplicitOperatorApproval: true;
  planDigest: string;
  backupReadOnlyEnforced: true;
  backupHasAllCampaignLegacyColumns: boolean;
  backupHasAllReferralLegacyColumns: boolean;
  backupCampaignsCount: number;
  backupReferralsCount: number;
  duplicateBackupIds: V24RecoveryIdEntry[];
  duplicateTargetArchiveIds: V24RecoveryIdEntry[];
  duplicateTargetSourceIds: V24RecoveryIdEntry[];
  missingFromBackupIds: V24RecoveryIdEntry[];
  extraBackupOnlyIds: V24RecoveryIdEntry[];
  conflicts: V24ArchiveConflict[];
  campaignsToArchive: V24ArchivedRecordRow[];
  referralsToArchive: V24ArchivedRecordRow[];
  alreadyArchivedCampaignsCount: number;
  alreadyArchivedReferralsCount: number;
  expectedFinalCampaignsCount: number;
  expectedFinalReferralsCount: number;
  expectedRecordsDigest: string;
  targetPreReport: V24ArchiveInspectionReport;
  blockers: string[];
  warnings: string[];
  summaryLines: string[];
}

export interface V24BackupRecoveryApplyOptions extends V24BackupSourceConfig {
  approvedByOperator: boolean;
  expectedPlanDigest: string;
  onDdlExecuted?: (
    sql: string,
    context: { phase: string; version?: string; order?: number }
  ) => void;
}

export interface V24BackupRecoveryApplyResult {
  mode: 'APPLY';
  applied: boolean;
  backupDatabaseName: string;
  targetDatabaseName: string;
  planDigest: string;
  insertedCampaignRows: number;
  insertedReferralRows: number;
  widenedArchiveCurrencyColumn: boolean;
  postReport: V24ArchiveInspectionReport;
  summaryLines: string[];
}

/**
 * Wraps any SQL queryable handle used for reading a pre-migration backup DB so every statement
 * passes strict read-only guard validation (never executes DML or DDL on backup).
 */
export function createReadOnlyBackupQueryable(backupConn: V24SqlQueryable): V24SqlQueryable {
  return {
    async query(sql: string, params?: any[]) {
      assertReadOnlySql(sql);
      return await backupConn.query(sql, params);
    },
  };
}

export function assertSafeV24BackupSourceConfig(config: V24BackupSourceConfig): {
  backupDb: string;
  targetDb: string;
  prodDb: string;
} {
  const backupDb = String(config.backupDatabaseName ?? '').trim();
  const targetDb = String(config.targetDatabaseName ?? '').trim();
  const prodDb = String(config.productionDatabaseName ?? '').trim();

  if (!backupDb) {
    throw new Error(
      '[AURUM-V24-RECOVERY] Backup database name is required (separate restored copy of pre-V24 backup).'
    );
  }
  if (!/^[A-Za-z0-9_$-]{1,64}$/.test(backupDb)) {
    throw new Error(
      `[AURUM-V24-RECOVERY] Invalid backup database identifier '${backupDb}'. Expected 1..64 alphanumeric/underscore characters.`
    );
  }
  if (!targetDb) {
    throw new Error('[AURUM-V24-RECOVERY] Target database name is required.');
  }
  if (backupDb.toLowerCase() === targetDb.toLowerCase()) {
    throw new Error(
      `[AURUM-V24-RECOVERY] Refusing recovery: backup database '${backupDb}' must be a separate restored copy, never identical to target database '${targetDb}'.`
    );
  }
  if (isKnownProductionDatabaseName(backupDb) || (prodDb && backupDb.toLowerCase() === prodDb.toLowerCase())) {
    throw new Error(
      `[AURUM-V24-RECOVERY] Refusing recovery: backup database '${backupDb}' matches protected production database.`
    );
  }
  return { backupDb, targetDb, prodDb };
}

function computeV24RecoveryPlanDigest(input: {
  backupDatabaseName: string;
  targetDatabaseName: string;
  canApply: boolean;
  campaignsToArchive: V24ArchivedRecordRow[];
  referralsToArchive: V24ArchivedRecordRow[];
  expectedFinalCampaignsCount: number;
  expectedFinalReferralsCount: number;
  expectedRecordsDigest: string;
  blockers: string[];
}): string {
  const canonical = JSON.stringify({
    version: 1,
    backupDatabaseName: input.backupDatabaseName.toLowerCase(),
    targetDatabaseName: input.targetDatabaseName.toLowerCase(),
    canApply: input.canApply,
    expectedFinalCampaignsCount: input.expectedFinalCampaignsCount,
    expectedFinalReferralsCount: input.expectedFinalReferralsCount,
    expectedRecordsDigest: input.expectedRecordsDigest,
    blockers: input.blockers,
    campaignsToArchive: input.campaignsToArchive.map((r) => [
      r.source_table,
      r.source_id,
      r.currency,
      r.currency_review_status,
      r.currency_review_notes,
      r.bonus_amount_rwf,
      r.min_qualifying_task_reward_rwf,
    ]),
    referralsToArchive: input.referralsToArchive.map((r) => [
      r.source_table,
      r.source_id,
      r.currency,
      r.currency_review_status,
      r.currency_review_notes,
      r.bonus_amount_rwf,
      r.min_qualifying_task_reward_rwf,
    ]),
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function buildRecoverySummaryLines(plan: Omit<V24BackupRecoveryPlan, 'summaryLines'>): string[] {
  const lines: string[] = [
    `V24 Archive Backup Recovery Plan (${plan.canApply ? 'READY_FOR_APPROVAL' : 'BLOCKED'})`,
    `  Target DB              : ${plan.targetDatabaseName}`,
    `  Backup Copy DB (RO)    : ${plan.backupDatabaseName} (read-only SQL guard active)`,
    `  Target State           : ${plan.targetPreReport.classification}`,
    `  Backup Campaigns/Refs  : ${plan.backupCampaignsCount} / ${plan.backupReferralsCount}`,
    `  Already Archived       : ${plan.alreadyArchivedCampaignsCount} / ${plan.alreadyArchivedReferralsCount}`,
    `  Rows To Recover        : ${plan.campaignsToArchive.length} campaigns, ${plan.referralsToArchive.length} referrals`,
    `  Expected Final Counts  : ${plan.expectedFinalCampaignsCount} campaigns, ${plan.expectedFinalReferralsCount} referrals`,
    `  Expected Records SHA256: ${plan.expectedRecordsDigest}`,
    `  Plan Approval Digest   : ${plan.planDigest}`,
  ];
  if (plan.conflicts.length > 0) {
    lines.push(`  Conflicts Detected     : ${plan.conflicts.length}`);
  }
  if (plan.duplicateBackupIds.length > 0 || plan.duplicateTargetArchiveIds.length > 0 || plan.duplicateTargetSourceIds.length > 0) {
    lines.push(
      `  Duplicates Detected    : backup=${plan.duplicateBackupIds.length}, archive=${plan.duplicateTargetArchiveIds.length}, targetSource=${plan.duplicateTargetSourceIds.length}`
    );
  }
  if (plan.missingFromBackupIds.length > 0) {
    lines.push(`  Missing In Backup      : ${plan.missingFromBackupIds.length}`);
  }
  for (const b of plan.blockers) {
    lines.push(`  [BLOCKER] ${b}`);
  }
  for (const w of plan.warnings) {
    lines.push(`  [WARN] ${w}`);
  }
  if (plan.canApply) {
    lines.push(
      `  Operator Approval Cmd  : node migrate.js --recover-v24-apply --backup-db=${plan.backupDatabaseName} --confirm-v24-backup-recovery --plan-digest=${plan.planDigest}`
    );
  }
  return lines;
}

/**
 * Strictly read-only recovery planner reading from a SEPARATE restored copy of the pre-V24 backup DB
 * and comparing against the current staging/target DB without mutating either database.
 */
export async function planV24RecoveryFromBackup(
  targetConn: V24SqlQueryable,
  rawBackupConn: V24SqlQueryable,
  config: V24BackupSourceConfig
): Promise<V24BackupRecoveryPlan> {
  const { backupDb, targetDb } = assertSafeV24BackupSourceConfig(config);
  const backupConn = createReadOnlyBackupQueryable(rawBackupConn);

  const blockers: string[] = [];
  const warnings: string[] = [];

  const targetPreReport = await inspectV24ArchiveState(targetConn);

  const [
    backupCampaignsExists,
    backupReferralsExists,
    backupCampColsMeta,
    backupRefColsMeta,
    targetCampColsMeta,
    targetRefColsMeta,
  ] = await Promise.all([
    tableExists(backupConn, 'referral_campaigns'),
    tableExists(backupConn, 'referrals'),
    readTableColumns(backupConn, 'referral_campaigns'),
    readTableColumns(backupConn, 'referrals'),
    targetPreReport.campaigns.tableExists
      ? readTableColumns(targetConn, 'referral_campaigns')
      : Promise.resolve({ columns: new Set<string>(), currencyMaxLength: null }),
    targetPreReport.referrals.tableExists
      ? readTableColumns(targetConn, 'referrals')
      : Promise.resolve({ columns: new Set<string>(), currencyMaxLength: null }),
  ]);

  const backupHasAllCampaignLegacyColumns =
    backupCampaignsExists &&
    V24_CAMPAIGN_REQUIRED_LEGACY_COLUMNS.every((col) => backupCampColsMeta.columns.has(col));
  const backupHasAllReferralLegacyColumns =
    backupReferralsExists &&
    V24_REFERRAL_REQUIRED_LEGACY_COLUMNS.every((col) => backupRefColsMeta.columns.has(col));

  if (!backupCampaignsExists) {
    blockers.push(`Backup database '${backupDb}' is missing table 'referral_campaigns'.`);
  } else if (!backupHasAllCampaignLegacyColumns) {
    const missingCols = V24_CAMPAIGN_REQUIRED_LEGACY_COLUMNS.filter(
      (c) => !backupCampColsMeta.columns.has(c)
    );
    blockers.push(
      `Backup database '${backupDb}' table 'referral_campaigns' is missing V22 legacy column(s): ${missingCols.join(', ')}. Ensure backup is from before V24 column drops.`
    );
  }

  if (!backupReferralsExists) {
    blockers.push(`Backup database '${backupDb}' is missing table 'referrals'.`);
  } else if (!backupHasAllReferralLegacyColumns) {
    const missingCols = V24_REFERRAL_REQUIRED_LEGACY_COLUMNS.filter(
      (c) => !backupRefColsMeta.columns.has(c)
    );
    blockers.push(
      `Backup database '${backupDb}' table 'referrals' is missing V22 legacy column(s): ${missingCols.join(', ')}. Ensure backup is from before V24 column drops.`
    );
  }

  if (!targetPreReport.campaigns.tableExists) {
    blockers.push(`Target database '${targetDb}' is missing table 'referral_campaigns'.`);
  }
  if (!targetPreReport.referrals.tableExists) {
    blockers.push(`Target database '${targetDb}' is missing table 'referrals'.`);
  }

  // Read existing archive rows & detect any duplicate (source_table, source_id) in target archive
  const duplicateTargetArchiveIds: V24RecoveryIdEntry[] = [];
  const targetArchiveCampMap = new Map<string, V24ArchivedRecordRow>();
  const targetArchiveRefMap = new Map<string, V24ArchivedRecordRow>();
  if (targetPreReport.archiveTableExists) {
    const archRows = extractQueryRows(
      await targetConn.query(
        `SELECT source_table, source_id, currency, currency_review_status,
                currency_review_notes,
                CAST(bonus_amount_rwf AS CHAR) AS bonus_amount_rwf,
                CAST(min_qualifying_task_reward_rwf AS CHAR) AS min_qualifying_task_reward_rwf
         FROM ${V24_ARCHIVE_TABLE}
         WHERE source_table IN ('referral_campaigns', 'referrals')
         ORDER BY source_table ASC, source_id ASC`
      )
    );
    for (const raw of archRows) {
      const sourceTable = String(raw.source_table || '') as 'referral_campaigns' | 'referrals';
      const sourceId = String(raw.source_id || '');
      const rowCtx = `${sourceTable}#${sourceId}`;
      const row: V24ArchivedRecordRow = {
        source_table: sourceTable,
        source_id: sourceId,
        currency: normalizeNullableString(raw.currency),
        currency_review_status: normalizeNullableString(raw.currency_review_status),
        currency_review_notes: normalizeNullableString(raw.currency_review_notes),
        bonus_amount_rwf: normalizeExactNullableBigInt(
          raw.bonus_amount_rwf,
          `${rowCtx}.bonus_amount_rwf[target_archive]`
        ),
        min_qualifying_task_reward_rwf: normalizeExactNullableBigInt(
          raw.min_qualifying_task_reward_rwf,
          `${rowCtx}.min_qualifying_task_reward_rwf[target_archive]`
        ),
      };
      const targetMap = sourceTable === 'referral_campaigns' ? targetArchiveCampMap : targetArchiveRefMap;
      if (targetMap.has(sourceId)) {
        duplicateTargetArchiveIds.push({ sourceTable, sourceId });
      } else {
        targetMap.set(sourceId, row);
      }
    }
  }

  // Read surviving target source rows for conflict detection & duplicate ID detection
  const duplicateTargetSourceIds: V24RecoveryIdEntry[] = [];
  const targetSourceCampMap = new Map<string, Record<string, any>>();
  const targetSourceRefMap = new Map<string, Record<string, any>>();

  const loadTargetSourceMap = async (
    table: 'referral_campaigns' | 'referrals',
    cols: Set<string>,
    destMap: Map<string, Record<string, any>>
  ) => {
    if (!cols.has('id')) return;
    const candidates =
      table === 'referral_campaigns'
        ? [
            'id',
            'currency',
            'currency_review_status',
            'currency_review_notes',
            'bonus_amount_rwf',
            'min_qualifying_task_reward_rwf',
          ]
        : ['id', 'currency', 'currency_review_status', 'currency_review_notes', 'bonus_amount_rwf'];
    const selectCols = candidates.filter((c) => cols.has(c));
    const rows = extractQueryRows(
      await targetConn.query(
        `SELECT ${selectCols.map(formatV24SelectColumn).join(', ')} FROM \`${table}\` ORDER BY id ASC`
      )
    );
    for (const r of rows) {
      const id = String(r.id ?? '');
      if (destMap.has(id)) {
        duplicateTargetSourceIds.push({ sourceTable: table, sourceId: id });
      } else {
        destMap.set(id, r);
      }
    }
  };

  if (targetPreReport.campaigns.tableExists) {
    await loadTargetSourceMap('referral_campaigns', targetCampColsMeta.columns, targetSourceCampMap);
  }
  if (targetPreReport.referrals.tableExists) {
    await loadTargetSourceMap('referrals', targetRefColsMeta.columns, targetSourceRefMap);
  }

  // Read backup rows (read-only enforced) & detect duplicates
  const duplicateBackupIds: V24RecoveryIdEntry[] = [];
  const backupCampMap = new Map<string, V24ArchivedRecordRow>();
  const backupRefMap = new Map<string, V24ArchivedRecordRow>();

  const loadBackupRows = async (
    table: 'referral_campaigns' | 'referrals',
    hasAllCols: boolean,
    destMap: Map<string, V24ArchivedRecordRow>
  ): Promise<number> => {
    if (!hasAllCols) return 0;
    const selectCols =
      table === 'referral_campaigns'
        ? [
            'id',
            'currency',
            'currency_review_status',
            'currency_review_notes',
            'bonus_amount_rwf',
            'min_qualifying_task_reward_rwf',
          ]
        : ['id', 'currency', 'currency_review_status', 'currency_review_notes', 'bonus_amount_rwf'];
    const rows = extractQueryRows(
      await backupConn.query(
        `SELECT ${selectCols.map(formatV24SelectColumn).join(', ')} FROM \`${table}\` ORDER BY id ASC`
      )
    );
    for (const raw of rows) {
      const sourceId = String(raw.id ?? '');
      const rowCtx = `${table}#${sourceId}`;
      const normalized: V24ArchivedRecordRow = {
        source_table: table,
        source_id: sourceId,
        currency: normalizeNullableString(raw.currency),
        currency_review_status: normalizeNullableString(raw.currency_review_status),
        currency_review_notes: normalizeNullableString(raw.currency_review_notes),
        bonus_amount_rwf: normalizeExactNullableBigInt(
          raw.bonus_amount_rwf,
          `${rowCtx}.bonus_amount_rwf[backup]`
        ),
        min_qualifying_task_reward_rwf:
          table === 'referral_campaigns'
            ? normalizeExactNullableBigInt(
                raw.min_qualifying_task_reward_rwf,
                `${rowCtx}.min_qualifying_task_reward_rwf[backup]`
              )
            : null,
      };
      if (destMap.has(sourceId)) {
        duplicateBackupIds.push({ sourceTable: table, sourceId });
      } else {
        destMap.set(sourceId, normalized);
      }
    }
    return rows.length;
  };

  const [backupCampaignsCount, backupReferralsCount] = await Promise.all([
    loadBackupRows('referral_campaigns', backupHasAllCampaignLegacyColumns, backupCampMap),
    loadBackupRows('referrals', backupHasAllReferralLegacyColumns, backupRefMap),
  ]);

  const conflicts: V24ArchiveConflict[] = [...targetPreReport.conflicts];
  const missingFromBackupIds: V24RecoveryIdEntry[] = [];
  const extraBackupOnlyIds: V24RecoveryIdEntry[] = [];
  const campaignsToArchive: V24ArchivedRecordRow[] = [];
  const referralsToArchive: V24ArchivedRecordRow[] = [];

  const compareTwoArchiveRows = (
    table: 'referral_campaigns' | 'referrals',
    sourceId: string,
    targetArch: V24ArchivedRecordRow,
    backupRow: V24ArchivedRecordRow
  ) => {
    const strCols = ['currency', 'currency_review_status', 'currency_review_notes'] as const;
    for (const col of strCols) {
      const a = normalizeNullableString((targetArch as any)[col]);
      const b = normalizeNullableString((backupRow as any)[col]);
      if (a !== b) {
        conflicts.push({
          sourceTable: table,
          sourceId,
          column: col,
          archivedValue: a,
          sourceValue: b,
        });
      }
    }
    const numCols =
      table === 'referral_campaigns'
        ? (['bonus_amount_rwf', 'min_qualifying_task_reward_rwf'] as const)
        : (['bonus_amount_rwf'] as const);
    for (const col of numCols) {
      const a = normalizeExactNullableBigInt((targetArch as any)[col], `${table}#${sourceId}.${col}[target_archive]`);
      const b = normalizeExactNullableBigInt((backupRow as any)[col], `${table}#${sourceId}.${col}[backup]`);
      if (a !== b) {
        conflicts.push({
          sourceTable: table,
          sourceId,
          column: col,
          archivedValue: a,
          sourceValue: b,
        });
      }
    }
  };

  const reconcileTable = (
    table: 'referral_campaigns' | 'referrals',
    assessment: V24TableArchiveAssessment,
    targetCols: Set<string>,
    targetSourceMap: Map<string, Record<string, any>>,
    targetArchMap: Map<string, V24ArchivedRecordRow>,
    backupMap: Map<string, V24ArchivedRecordRow>,
    toArchiveOut: V24ArchivedRecordRow[]
  ) => {
    // 1. Check all rows in backup against target archive + surviving target source columns
    for (const [sourceId, backupRow] of backupMap.entries()) {
      const existingArch = targetArchMap.get(sourceId);
      const targetSrc = targetSourceMap.get(sourceId);
      if (targetSrc) {
        conflicts.push(...compareSourceAndArchived(table, sourceId, targetCols, targetSrc, backupRow));
      } else if (!existingArch) {
        extraBackupOnlyIds.push({ sourceTable: table, sourceId });
      }
      if (existingArch) {
        compareTwoArchiveRows(table, sourceId, existingArch, backupRow);
      } else {
        toArchiveOut.push(backupRow);
      }
    }

    // 2. Verify every unarchived target row that requires historical evidence exists in backup
    const requiredTargetIds = targetPreReport.v24RecordedInSchemaMigrations
      ? assessment.unarchivedLegacyRowIds
      : assessment.unarchivedRowIds;
    for (const sourceId of requiredTargetIds) {
      if (!targetArchMap.has(sourceId) && !backupMap.has(sourceId)) {
        missingFromBackupIds.push({ sourceTable: table, sourceId });
      }
    }
  };

  if (backupHasAllCampaignLegacyColumns && targetPreReport.campaigns.tableExists) {
    reconcileTable(
      'referral_campaigns',
      targetPreReport.campaigns,
      targetCampColsMeta.columns,
      targetSourceCampMap,
      targetArchiveCampMap,
      backupCampMap,
      campaignsToArchive
    );
  }
  if (backupHasAllReferralLegacyColumns && targetPreReport.referrals.tableExists) {
    reconcileTable(
      'referrals',
      targetPreReport.referrals,
      targetRefColsMeta.columns,
      targetSourceRefMap,
      targetArchiveRefMap,
      backupRefMap,
      referralsToArchive
    );
  }

  if (duplicateBackupIds.length > 0) {
    blockers.push(
      `Duplicate primary ID(s) detected in backup database '${backupDb}': ${duplicateBackupIds
        .slice(0, 5)
        .map((d) => `${d.sourceTable}#${d.sourceId}`)
        .join(', ')}.`
    );
  }
  if (duplicateTargetArchiveIds.length > 0) {
    blockers.push(
      `Duplicate record(s) detected in target '${V24_ARCHIVE_TABLE}': ${duplicateTargetArchiveIds
        .slice(0, 5)
        .map((d) => `${d.sourceTable}#${d.sourceId}`)
        .join(', ')}.`
    );
  }
  if (duplicateTargetSourceIds.length > 0) {
    blockers.push(
      `Duplicate ID(s) detected in target source tables: ${duplicateTargetSourceIds
        .slice(0, 5)
        .map((d) => `${d.sourceTable}#${d.sourceId}`)
        .join(', ')}.`
    );
  }
  if (conflicts.length > 0) {
    blockers.push(
      `Conflicting historical values detected between backup/archive/target (${conflicts.length} conflict(s), sample: ${conflicts
        .slice(0, 5)
        .map(
          (c) =>
            `${c.sourceTable}#${c.sourceId}.${c.column} (existing=${JSON.stringify(c.archivedValue)} vs source/backup=${JSON.stringify(c.sourceValue)})`
        )
        .join('; ')}). Refusing to overwrite existing records.`
    );
  }
  if (missingFromBackupIds.length > 0) {
    blockers.push(
      `${missingFromBackupIds.length} target row(s) requiring legacy evidence are missing from both '${backupDb}' and '${V24_ARCHIVE_TABLE}' (sample: ${missingFromBackupIds
        .slice(0, 5)
        .map((m) => `${m.sourceTable}#${m.sourceId}`)
        .join(', ')}). Refusing to invent historical records.`
    );
  }
  if (extraBackupOnlyIds.length > 0) {
    warnings.push(
      `${extraBackupOnlyIds.length} historical record(s) exist in backup '${backupDb}' and are absent from current target tables; they will be preserved in '${V24_ARCHIVE_TABLE}' without modifying target source tables.`
    );
  }
  if (
    targetPreReport.classification === 'V24_APPLIED_ARCHIVE_VERIFIED' ||
    targetPreReport.classification === 'ARCHIVE_COMPLETE_VERIFIED'
  ) {
    if (campaignsToArchive.length === 0 && referralsToArchive.length === 0) {
      warnings.push(
        `Target database '${targetDb}' is already ${targetPreReport.classification}; no missing rows require recovery.`
      );
    }
  }

  const finalCampaignRows = [...targetArchiveCampMap.values(), ...campaignsToArchive].sort((a, b) =>
    a.source_id.localeCompare(b.source_id)
  );
  const finalReferralRows = [...targetArchiveRefMap.values(), ...referralsToArchive].sort((a, b) =>
    a.source_id.localeCompare(b.source_id)
  );

  const expectedFinalCampaignsCount = finalCampaignRows.length;
  const expectedFinalReferralsCount = finalReferralRows.length;
  const expectedRecordsDigest = computeV24ArchiveRecordsDigest(finalCampaignRows, finalReferralRows);

  const canApply = blockers.length === 0;
  const planDigest = computeV24RecoveryPlanDigest({
    backupDatabaseName: backupDb,
    targetDatabaseName: targetDb,
    canApply,
    campaignsToArchive,
    referralsToArchive,
    expectedFinalCampaignsCount,
    expectedFinalReferralsCount,
    expectedRecordsDigest,
    blockers,
  });

  const planBase: Omit<V24BackupRecoveryPlan, 'summaryLines'> = {
    mode: 'PLAN',
    backupDatabaseName: backupDb,
    targetDatabaseName: targetDb,
    canApply,
    requiresExplicitOperatorApproval: true,
    planDigest,
    backupReadOnlyEnforced: true,
    backupHasAllCampaignLegacyColumns,
    backupHasAllReferralLegacyColumns,
    backupCampaignsCount,
    backupReferralsCount,
    duplicateBackupIds,
    duplicateTargetArchiveIds,
    duplicateTargetSourceIds,
    missingFromBackupIds,
    extraBackupOnlyIds,
    conflicts,
    campaignsToArchive,
    referralsToArchive,
    alreadyArchivedCampaignsCount: targetArchiveCampMap.size,
    alreadyArchivedReferralsCount: targetArchiveRefMap.size,
    expectedFinalCampaignsCount,
    expectedFinalReferralsCount,
    expectedRecordsDigest,
    targetPreReport,
    blockers,
    warnings,
  };

  return {
    ...planBase,
    summaryLines: buildRecoverySummaryLines(planBase),
  };
}

/**
 * Operator-approved recovery from a separate restored backup copy into `targetConn`'s
 * `referral_legacy_history_archive`. Never touches `backupConn`, never invents rows, never fakes
 * completion markers, and never runs V24 DROP COLUMN DDL or marks V24 applied in schema_migrations.
 */
export async function executeV24RecoveryFromBackup(
  targetConn: V24SqlQueryable,
  rawBackupConn: V24SqlQueryable,
  options: V24BackupRecoveryApplyOptions
): Promise<V24BackupRecoveryApplyResult> {
  if (options.approvedByOperator !== true) {
    const preReport = await inspectV24ArchiveState(targetConn);
    throw new V24ArchiveError(
      'V24_ARCHIVE_BACKUP_REQUIRED',
      '[AURUM-V24-RECOVERY] Refusing backup recovery: explicit operator approval (--confirm-v24-backup-recovery) is required.',
      preReport
    );
  }
  const providedDigest = String(options.expectedPlanDigest ?? '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(providedDigest)) {
    const preReport = await inspectV24ArchiveState(targetConn);
    throw new V24ArchiveError(
      'V24_ARCHIVE_CERTIFICATION_FAILED',
      '[AURUM-V24-RECOVERY] Refusing backup recovery: valid 64-character SHA-256 --plan-digest from --recover-v24-plan is required.',
      preReport
    );
  }

  const backupConn = createReadOnlyBackupQueryable(rawBackupConn);
  const plan = await planV24RecoveryFromBackup(targetConn, backupConn, {
    backupDatabaseName: options.backupDatabaseName,
    targetDatabaseName: options.targetDatabaseName,
    productionDatabaseName: options.productionDatabaseName,
  });

  if (!plan.canApply) {
    throw new V24ArchiveError(
      plan.conflicts.length > 0 ? 'V24_ARCHIVE_CONFLICT' : 'V24_ARCHIVE_BACKUP_REQUIRED',
      `[AURUM-V24-RECOVERY] Recovery halted due to blocker(s): ${plan.blockers.join(' ')}`,
      plan.targetPreReport
    );
  }

  if (plan.planDigest !== providedDigest) {
    throw new V24ArchiveError(
      'V24_ARCHIVE_CERTIFICATION_FAILED',
      `[AURUM-V24-RECOVERY] Plan digest mismatch: operator approved '${providedDigest}', but fresh inspection computed '${plan.planDigest}'. Re-run --recover-v24-plan and review changes before applying.`,
      plan.targetPreReport
    );
  }

  const createSql = `CREATE TABLE IF NOT EXISTS ${V24_ARCHIVE_TABLE} (
    source_table VARCHAR(40) NOT NULL,
    source_id VARCHAR(128) NOT NULL,
    currency VARCHAR(32) NULL,
    currency_review_status VARCHAR(64) NULL,
    currency_review_notes TEXT NULL,
    bonus_amount_rwf BIGINT NULL,
    min_qualifying_task_reward_rwf BIGINT NULL,
    archived_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (source_table, source_id),
    INDEX idx_referral_legacy_archive_currency (currency),
    INDEX idx_referral_legacy_archive_review (currency_review_status)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

  let widenedArchiveCurrencyColumn = false;
  if (!plan.targetPreReport.archiveTableExists) {
    await targetConn.query(createSql);
    options.onDdlExecuted?.(createSql, {
      phase: 'v24_backup_recovery_archive_table',
      version: V24_MIGRATION_VERSION,
      order: 24,
    });
  } else if (
    plan.targetPreReport.archiveCurrencyMaxLength !== null &&
    plan.targetPreReport.archiveCurrencyMaxLength < 32
  ) {
    const widenSql = `ALTER TABLE ${V24_ARCHIVE_TABLE} MODIFY COLUMN currency VARCHAR(32) NULL`;
    await targetConn.query(widenSql);
    widenedArchiveCurrencyColumn = true;
    options.onDdlExecuted?.(widenSql, {
      phase: 'v24_backup_recovery_archive_widen',
      version: V24_MIGRATION_VERSION,
      order: 24,
    });
  }

  if (
    plan.campaignsToArchive.length === 0 &&
    plan.referralsToArchive.length === 0 &&
    plan.targetPreReport.hasCompleteMarker &&
    !plan.targetPreReport.hasIncompleteMarker &&
    plan.targetPreReport.digestVerified === true &&
    (plan.targetPreReport.classification === 'ARCHIVE_COMPLETE_VERIFIED' ||
      plan.targetPreReport.classification === 'V24_APPLIED_ARCHIVE_VERIFIED')
  ) {
    return {
      mode: 'APPLY',
      applied: false,
      backupDatabaseName: plan.backupDatabaseName,
      targetDatabaseName: plan.targetDatabaseName,
      planDigest: plan.planDigest,
      insertedCampaignRows: 0,
      insertedReferralRows: 0,
      widenedArchiveCurrencyColumn,
      postReport: plan.targetPreReport,
      summaryLines: [
        ...plan.summaryLines,
        `  Result                 : NO_OP (Archive already ${plan.targetPreReport.classification})`,
      ],
    };
  }

  // Remove any stale completion marker and assert explicit INCOMPLETE marker before inserting
  if (plan.targetPreReport.hasCompleteMarker) {
    const deleteCompleteSql = `DELETE FROM ${V24_ARCHIVE_TABLE} WHERE source_table = ? AND source_id = ?`;
    await targetConn.query(deleteCompleteSql, [V24_ARCHIVE_STATE_TABLE, V24_ARCHIVE_COMPLETE_ID]);
    options.onDdlExecuted?.(deleteCompleteSql, {
      phase: 'v24_backup_recovery_marker',
      version: V24_MIGRATION_VERSION,
      order: 24,
    });
  }
  if (!plan.targetPreReport.hasIncompleteMarker) {
    const insertIncompleteSql = `INSERT INTO ${V24_ARCHIVE_TABLE} (
      source_table, source_id, currency, currency_review_status,
      currency_review_notes, bonus_amount_rwf, min_qualifying_task_reward_rwf
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`;
    await targetConn.query(insertIncompleteSql, [
      V24_ARCHIVE_STATE_TABLE,
      V24_ARCHIVE_INCOMPLETE_ID,
      'IN_PROGRESS',
      'PENDING',
      `V24 backup-copy recovery in progress from '${plan.backupDatabaseName}'`,
      null,
      null,
    ]);
    options.onDdlExecuted?.(insertIncompleteSql, {
      phase: 'v24_backup_recovery_marker',
      version: V24_MIGRATION_VERSION,
      order: 24,
    });
  }

  const insertRecoveredRows = async (rows: V24ArchivedRecordRow[]): Promise<number> => {
    let count = 0;
    for (const row of rows) {
      const insertSql = `INSERT INTO ${V24_ARCHIVE_TABLE} (
        source_table, source_id, currency, currency_review_status,
        currency_review_notes, bonus_amount_rwf, min_qualifying_task_reward_rwf
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`;
      await targetConn.query(insertSql, [
        row.source_table,
        row.source_id,
        row.currency,
        row.currency_review_status,
        row.currency_review_notes,
        normalizeExactNullableBigInt(
          row.bonus_amount_rwf,
          `${row.source_table}#${row.source_id}.bonus_amount_rwf[apply]`
        ),
        row.source_table === 'referral_campaigns'
          ? normalizeExactNullableBigInt(
              row.min_qualifying_task_reward_rwf,
              `${row.source_table}#${row.source_id}.min_qualifying_task_reward_rwf[apply]`
            )
          : null,
      ]);
      options.onDdlExecuted?.(insertSql, {
        phase: 'v24_backup_recovery_insert',
        version: V24_MIGRATION_VERSION,
        order: 24,
      });
      count++;
    }
    return count;
  };

  const insertedCampaignRows = await insertRecoveredRows(plan.campaignsToArchive);
  const insertedReferralRows = await insertRecoveredRows(plan.referralsToArchive);

  // Re-read archive rows from target DB and verify exact count & cryptographic SHA-256 digest
  const archiveDataRows = extractQueryRows(
    await targetConn.query(
      `SELECT source_table, source_id, currency, currency_review_status,
              currency_review_notes,
              CAST(bonus_amount_rwf AS CHAR) AS bonus_amount_rwf,
              CAST(min_qualifying_task_reward_rwf AS CHAR) AS min_qualifying_task_reward_rwf
       FROM ${V24_ARCHIVE_TABLE}
       WHERE source_table IN ('referral_campaigns', 'referrals')
       ORDER BY source_table ASC, source_id ASC`
    )
  ) as V24ArchivedRecordRow[];

  const archivedCamps = archiveDataRows.filter((r) => r.source_table === 'referral_campaigns');
  const archivedRefs = archiveDataRows.filter((r) => r.source_table === 'referrals');
  const actualDigest = computeV24ArchiveRecordsDigest(archivedCamps, archivedRefs);

  if (
    archivedCamps.length !== plan.expectedFinalCampaignsCount ||
    archivedRefs.length !== plan.expectedFinalReferralsCount ||
    actualDigest !== plan.expectedRecordsDigest
  ) {
    const errReport = await inspectV24ArchiveState(targetConn);
    throw new V24ArchiveError(
      'V24_ARCHIVE_CERTIFICATION_FAILED',
      `[AURUM-V24-RECOVERY] Post-insert archive digest/count verification failed (expected counts=${plan.expectedFinalCampaignsCount}/${plan.expectedFinalReferralsCount}, actual=${archivedCamps.length}/${archivedRefs.length}; expected digest=${plan.expectedRecordsDigest}, actual=${actualDigest}).`,
      errReport
    );
  }

  const certMeta: V24ArchiveCertificationMetadata = {
    version: 2,
    campaignsCount: archivedCamps.length,
    referralsCount: archivedRefs.length,
    recordsDigest: actualDigest,
    certifiedAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
  };

  const upsertMarkerSql = `INSERT INTO ${V24_ARCHIVE_TABLE} (
    source_table, source_id, currency, currency_review_status,
    currency_review_notes, bonus_amount_rwf, min_qualifying_task_reward_rwf
  ) VALUES (?, ?, 'CERTIFIED', 'VERIFIED', ?, ?, ?)
  ON DUPLICATE KEY UPDATE
    currency = VALUES(currency),
    currency_review_status = VALUES(currency_review_status),
    currency_review_notes = VALUES(currency_review_notes),
    bonus_amount_rwf = VALUES(bonus_amount_rwf),
    min_qualifying_task_reward_rwf = VALUES(min_qualifying_task_reward_rwf)`;

  await targetConn.query(upsertMarkerSql, [
    V24_ARCHIVE_STATE_TABLE,
    V24_ARCHIVE_COMPLETE_ID,
    JSON.stringify(certMeta),
    normalizeExactNullableBigInt(certMeta.campaignsCount, 'V24_ARCHIVE_COMPLETE.campaignsCount'),
    normalizeExactNullableBigInt(certMeta.referralsCount, 'V24_ARCHIVE_COMPLETE.referralsCount'),
  ]);
  options.onDdlExecuted?.(upsertMarkerSql, {
    phase: 'v24_backup_recovery_marker',
    version: V24_MIGRATION_VERSION,
    order: 24,
  });

  const deleteIncompleteSql = `DELETE FROM ${V24_ARCHIVE_TABLE} WHERE source_table = ? AND source_id = ?`;
  await targetConn.query(deleteIncompleteSql, [V24_ARCHIVE_STATE_TABLE, V24_ARCHIVE_INCOMPLETE_ID]);
  options.onDdlExecuted?.(deleteIncompleteSql, {
    phase: 'v24_backup_recovery_marker',
    version: V24_MIGRATION_VERSION,
    order: 24,
  });

  const postReport = await inspectV24ArchiveState(targetConn);
  const validPostClass =
    postReport.classification === 'ARCHIVE_COMPLETE_VERIFIED' ||
    postReport.classification === 'V24_APPLIED_ARCHIVE_VERIFIED';
  if (
    !validPostClass ||
    !postReport.hasCompleteMarker ||
    postReport.hasIncompleteMarker ||
    !postReport.certificationMetadata ||
    postReport.digestVerified !== true ||
    postReport.conflicts.length > 0
  ) {
    throw new V24ArchiveError(
      'V24_ARCHIVE_CERTIFICATION_FAILED',
      `[AURUM-V24-RECOVERY] Post-recovery inspection did not reach verified archive certification (${postReport.classification}): ${postReport.reasons.join(' ')}`,
      postReport
    );
  }

  return {
    mode: 'APPLY',
    applied: true,
    backupDatabaseName: plan.backupDatabaseName,
    targetDatabaseName: plan.targetDatabaseName,
    planDigest: plan.planDigest,
    insertedCampaignRows,
    insertedReferralRows,
    widenedArchiveCurrencyColumn,
    postReport,
    summaryLines: [
      `V24 Archive Backup Recovery Applied Successfully`,
      `  Target DB              : ${plan.targetDatabaseName}`,
      `  Backup Copy DB (RO)    : ${plan.backupDatabaseName}`,
      `  Plan Approval Digest   : ${plan.planDigest}`,
      `  Recovered Campaigns    : ${insertedCampaignRows}`,
      `  Recovered Referrals    : ${insertedReferralRows}`,
      `  Verified Records SHA256: ${actualDigest}`,
      `  Post-Recovery State    : ${postReport.classification}`,
      `  canProceedWithV24Ddl   : ${String(postReport.canProceedWithV24Ddl)}`,
      `  Next Step              : Run "node migrate.js --status" and "node migrate.js --dry-run" before "node migrate.js --apply".`,
    ],
  };
}

export const V24_ALLOWED_DROP_COLUMN_STATEMENTS = [
  'ALTER TABLE referral_campaigns DROP COLUMN IF EXISTS currency_review_status',
  'ALTER TABLE referral_campaigns DROP COLUMN IF EXISTS currency_review_notes',
  'ALTER TABLE referral_campaigns DROP COLUMN IF EXISTS bonus_amount_rwf',
  'ALTER TABLE referral_campaigns DROP COLUMN IF EXISTS min_qualifying_task_reward_rwf',
  'ALTER TABLE referrals DROP COLUMN IF EXISTS currency_review_status',
  'ALTER TABLE referrals DROP COLUMN IF EXISTS currency_review_notes',
  'ALTER TABLE referrals DROP COLUMN IF EXISTS bonus_amount_rwf',
] as const;

const V24_ALLOWED_DROP_COLUMN_NORMALIZED_SET = new Set(
  V24_ALLOWED_DROP_COLUMN_STATEMENTS.map((stmt) => stmt.replace(/\s+/g, ' ').trim().toLowerCase())
);

export function isAllowedV24DropColumnStatement(statement: string): boolean {
  const normalized = String(statement ?? '')
    .replace(/;\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return V24_ALLOWED_DROP_COLUMN_NORMALIZED_SET.has(normalized);
}

export interface V24FreshInstallRecoveryPlan {
  mode: 'FRESH_INSTALL_PLAN';
  canApply: boolean;
  requiresExplicitOperatorConfirmation: true;
  classification: V24ArchiveClassification;
  v24RecordedInSchemaMigrations: boolean;
  v24PartialRunStatus: string | null;
  remainingCampaignLegacyColumns: string[];
  remainingReferralLegacyColumns: string[];
  hasStaleIncompleteMarker: boolean;
  freshInstallVerification: V24FreshInstallVerification;
  blockers: string[];
  summaryLines: string[];
}

export interface V24FreshInstallRecoveryResult {
  mode: 'FRESH_INSTALL_APPLY';
  applied: boolean;
  clearedStaleIncompleteMarker: boolean;
  droppedStatementsCount: number;
  recordedV24Migration: boolean;
  postReport: V24ArchiveInspectionReport;
  summaryLines: string[];
}

/**
 * Strictly read-only planner evaluating whether the connected database is an independently
 * verified fresh installation (zero historical/customer/wallet/referral records; at most system
 * defaults `ref_camp_default`, `ref_camp_usd_default`, zero-balance marketing reserves) eligible
 * for V24 fresh-install completion without backup restoration or fabricated archive data.
 */
export async function planV24FreshInstallRecovery(
  conn: V24SqlQueryable
): Promise<V24FreshInstallRecoveryPlan> {
  const report = await inspectV24ArchiveState(conn);
  const blockers: string[] = [];

  if (report.classification === 'NOT_APPLICABLE_PRE_V4') {
    blockers.push(
      'Database is pre-V4 (referral tables do not exist yet). Run baseline V1-V23 migrations via "node migrate.js --apply" first.'
    );
  }
  if (!report.freshInstallVerification.verified || report.freshInstallVerification.hasHistoricalRecords) {
    blockers.push(
      ...report.freshInstallVerification.reasons.filter((r) => !blockers.includes(r))
    );
  }
  if (report.conflicts.length > 0) {
    blockers.push('Archive-vs-source conflicts detected; fresh-install recovery is prohibited.');
  }
  if (report.digestVerified === false) {
    blockers.push('Existing archive digest mismatch detected; fresh-install recovery is prohibited.');
  }

  const campColSet = new Set(report.campaigns.availableColumns);
  const refColSet = new Set(report.referrals.availableColumns);
  const remainingCampaignLegacyColumns = V24_CAMPAIGN_DROPPED_COLUMNS.filter((c) =>
    campColSet.has(c)
  );
  const remainingReferralLegacyColumns = V24_REFERRAL_DROPPED_COLUMNS.filter((c) =>
    refColSet.has(c)
  );

  const canApply =
    blockers.length === 0 &&
    report.classification !== 'NOT_APPLICABLE_PRE_V4' &&
    report.freshInstallVerification.verified &&
    !report.freshInstallVerification.hasHistoricalRecords &&
    report.conflicts.length === 0 &&
    report.digestVerified !== false;

  const summaryLines: string[] = [
    `V24 Fresh-Install Recovery Plan (${canApply ? 'VERIFIED_FRESH_INSTALL' : 'BLOCKED'})`,
    `  Classification         : ${report.classification}`,
    `  Fresh Install Mode     : ${report.freshInstallVerification.mode}`,
    `  V24 in schema_migrations: ${String(report.v24RecordedInSchemaMigrations)}`,
    `  V24 partial run status : ${report.v24PartialRunStatus ?? 'NONE'}`,
    `  ref_camp_default check : ${
      report.freshInstallVerification.refCampDefaultVerifiedAsSystemDefault === null
        ? 'ABSENT'
        : report.freshInstallVerification.refCampDefaultVerifiedAsSystemDefault
          ? 'SYSTEM_DEFAULT_VERIFIED'
          : 'DEVIATION_DETECTED'
    }`,
    `  Remaining Campaign Cols: ${remainingCampaignLegacyColumns.join(', ') || 'NONE'}`,
    `  Remaining Referral Cols: ${remainingReferralLegacyColumns.join(', ') || 'NONE'}`,
    `  Stale Incomplete Marker: ${String(report.hasIncompleteMarker)}`,
    `  Fabricated Archive Rows: NONE (strictly prohibited)`,
  ];

  for (const b of blockers) {
    summaryLines.push(`  [BLOCKER] ${b}`);
  }
  if (canApply) {
    const resumeFlag = report.v24PartialRunStatus ? ' --resume-partial' : '';
    summaryLines.push(
      `  Confirm Command        : node migrate.js --recover-v24-fresh-install --confirm-v24-fresh-install${resumeFlag}`
    );
  }

  return {
    mode: 'FRESH_INSTALL_PLAN',
    canApply,
    requiresExplicitOperatorConfirmation: true,
    classification: report.classification,
    v24RecordedInSchemaMigrations: report.v24RecordedInSchemaMigrations,
    v24PartialRunStatus: report.v24PartialRunStatus,
    remainingCampaignLegacyColumns,
    remainingReferralLegacyColumns,
    hasStaleIncompleteMarker: report.hasIncompleteMarker,
    freshInstallVerification: report.freshInstallVerification,
    blockers,
    summaryLines,
  };
}

