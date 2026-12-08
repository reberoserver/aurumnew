import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openSqliteSyncOrWasm, SqliteAdapter } from './db.ts';

export type V22TestRegistrar = (
  id: string,
  category: string,
  name: string,
  fn: () => Promise<string | void>
) => Promise<void>;

export interface V22SqlHarnessStatements {
  rawSql: string;
  allStatements: string[];
  step2: string;
  step3Insert: string;
  step3Sub100Flag: string;
  step3CentsMigrate: string;
  step4CampaignClassify: string;
  step5CustomUsdFlag: string;
  step7aStatusClassify: string;
  step7bCurrencyNotes: string;
  step8AmbiguousFlag: string;
  step9VerifiedUsdMigrate: string;
}

export function splitMariaDbSqlStatements(sqlContent: string): string[] {
  const cleanedSql = sqlContent
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');

  return cleanedSql
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 5);
}

export function loadV22SqlStatements(): V22SqlHarnessStatements {
  const v22Path = path.resolve(process.cwd(), 'db', 'migrations', '022_usd_referral_accounting_and_hardening.sql');
  const rawSql = fs.readFileSync(v22Path, 'utf8');
  const allStatements = splitMariaDbSqlStatements(rawSql);

  const findUniqueStmt = (label: string, matcher: (stmt: string) => boolean): string => {
    const matches = allStatements.filter(matcher);
    assert.equal(matches.length, 1, `Expected exactly 1 statement for ${label}, found ${matches.length}`);
    return matches[0];
  };

  return {
    rawSql,
    allStatements,
    step2: findUniqueStmt(
      'Step 2 (ref_camp_default RWF preserve)',
      (s) => /^UPDATE\s+referral_campaigns\b/i.test(s) && s.includes("SET currency = 'RWF'")
    ),
    step3Insert: findUniqueStmt(
      'Step 3a (INSERT IGNORE ref_camp_usd_default)',
      (s) => /^INSERT\s+IGNORE\s+INTO\s+referral_campaigns\b/i.test(s)
    ),
    step3Sub100Flag: findUniqueStmt(
      'Step 3b (ref_camp_usd_default sub-100 flag)',
      (s) => /^UPDATE\s+referral_campaigns\b/i.test(s) && s.includes('bonus_amount_rwf < 100')
    ),
    step3CentsMigrate: findUniqueStmt(
      'Step 3c (ref_camp_usd_default cents migrate)',
      (s) => /^UPDATE\s+referral_campaigns\b/i.test(s) && s.includes('Migrated V21 integer USD cents')
    ),
    step4CampaignClassify: findUniqueStmt(
      'Step 4 (custom referral_campaigns classify)',
      (s) => /^UPDATE\s+referral_campaigns\s+rc\b/i.test(s)
    ),
    step5CustomUsdFlag: findUniqueStmt(
      'Step 5 (custom USD campaign flag)',
      (s) => /^UPDATE\s+referral_campaigns\b/i.test(s) && s.includes("id != 'ref_camp_usd_default'")
    ),
    step7aStatusClassify: findUniqueStmt(
      'Step 7a (referrals currency_review_status)',
      (s) =>
        /^UPDATE\s+referrals\s+r\b/i.test(s) &&
        /^SET\s+r\.currency_review_status\s*=\s*CASE/im.test(s)
    ),
    step7bCurrencyNotes: findUniqueStmt(
      'Step 7b (referrals currency & notes)',
      (s) => /^UPDATE\s+referrals\s+r\b/i.test(s) && /\bSET\s+r\.currency\s*=/i.test(s)
    ),
    step8AmbiguousFlag: findUniqueStmt(
      'Step 8 (ambiguous USD flag)',
      (s) => /^UPDATE\s+referrals\s+r\b/i.test(s) && s.includes("SET r.currency_review_status = 'REQUIRES_REVIEW'")
    ),
    step9VerifiedUsdMigrate: findUniqueStmt(
      'Step 9 (verified USD integer cents migrate)',
      (s) => /^UPDATE\s+referrals\s+r\b/i.test(s) && s.includes('SET r.bonus_amount_usd_cents = CASE')
    ),
  };
}

/**
 * Finds top-level keyword boundaries (outside single-quoted strings and parentheses)
 * so MariaDB `UPDATE tbl alias <joins> SET <assigns> [WHERE <pred>]` can be translated
 * losslessly into SQLite `UPDATE tbl SET ... FROM (SELECT ...) WHERE ...` while keeping
 * every SQL expression 100% identical to `db/migrations/022_usd_referral_accounting_and_hardening.sql`.
 */
function findTopLevelKeyword(sql: string, keyword: string, startPos = 0): number {
  const upper = sql.toUpperCase();
  const target = keyword.toUpperCase();
  let depth = 0;
  let inSingleQuote = false;

  for (let i = startPos; i <= sql.length - target.length; i++) {
    const ch = sql[i];
    if (inSingleQuote) {
      if (ch === "'" && sql[i + 1] === "'") {
        i++;
      } else if (ch === "'") {
        inSingleQuote = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingleQuote = true;
      continue;
    }
    if (ch === '(') {
      depth++;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && upper.startsWith(target, i)) {
      const prev = i === 0 ? ' ' : sql[i - 1];
      const next = i + target.length >= sql.length ? ' ' : sql[i + target.length];
      if (/[\s(]/.test(prev) && /[\s(]/.test(next)) {
        return i;
      }
    }
  }
  return -1;
}

function splitTopLevelCommas(segment: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inSingleQuote = false;
  let start = 0;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (inSingleQuote) {
      if (ch === "'" && segment[i + 1] === "'") {
        i++;
      } else if (ch === "'") {
        inSingleQuote = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingleQuote = true;
      continue;
    }
    if (ch === '(') {
      depth++;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && ch === ',') {
      parts.push(segment.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = segment.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

export function translateMariaDbUpdateJoinToSqlite(sql: string): string {
  const trimmed = sql.trim();
  if (/^INSERT\s+IGNORE\s+INTO/i.test(trimmed)) {
    return trimmed.replace(/^INSERT\s+IGNORE\s+INTO/i, 'INSERT OR IGNORE INTO');
  }

  const joinHeaderMatch = /^UPDATE\s+([a-z_][a-z0-9_]*)\s+([a-z_][a-z0-9_]*)\s+(LEFT\s+JOIN|JOIN)\b/i.exec(trimmed);
  if (!joinHeaderMatch) {
    return trimmed;
  }

  const targetTable = joinHeaderMatch[1];
  const targetAlias = joinHeaderMatch[2];
  const afterAliasIdx = trimmed.indexOf(targetAlias, joinHeaderMatch[1].length + 'UPDATE '.length) + targetAlias.length;

  const setIdx = findTopLevelKeyword(trimmed, 'SET', afterAliasIdx);
  if (setIdx === -1) {
    throw new Error(`Could not locate top-level SET in SQL: ${trimmed.slice(0, 120)}`);
  }

  const whereIdx = findTopLevelKeyword(trimmed, 'WHERE', setIdx + 3);
  const joinsClause = trimmed.slice(afterAliasIdx, setIdx).trim();
  const setBody = (whereIdx === -1 ? trimmed.slice(setIdx + 3) : trimmed.slice(setIdx + 3, whereIdx)).trim();
  const whereClause = whereIdx === -1 ? '' : trimmed.slice(whereIdx).trim();

  const assignments = splitTopLevelCommas(setBody);
  const selectExprs: string[] = [`${targetAlias}.id AS __v22_target_id`];
  const sqliteSets: string[] = [];

  assignments.forEach((assign, idx) => {
    const eqPos = assign.indexOf('=');
    if (eqPos === -1) {
      throw new Error(`Invalid SET assignment in SQL: ${assign}`);
    }
    const lhs = assign.slice(0, eqPos).trim();
    const rhs = assign.slice(eqPos + 1).trim();
    const lhsParts = lhs.split('.');
    const colName = lhsParts[lhsParts.length - 1].trim();
    const exprAlias = `__v22_val_${idx}`;
    selectExprs.push(`(${rhs}) AS ${exprAlias}`);
    sqliteSets.push(`${colName} = __v22_src.${exprAlias}`);
  });

  return [
    `UPDATE ${targetTable}`,
    `SET ${sqliteSets.join(', ')}`,
    `FROM (`,
    `  SELECT ${selectExprs.join(',\n    ')}`,
    `  FROM ${targetTable} ${targetAlias}`,
    `  ${joinsClause}`,
    `  ${whereClause}`,
    `) AS __v22_src`,
    `WHERE ${targetTable}.id = __v22_src.__v22_target_id`,
  ].join('\n');
}

async function createPreV22SqliteHarnessDb(): Promise<{ db: SqliteAdapter; cleanup: () => Promise<void> }> {
  const dbPath = path.resolve(os.tmpdir(), `aurum_v22_reg_${Date.now()}_${crypto.randomUUID()}.db`);
  const raw = await openSqliteSyncOrWasm(dbPath);
  raw.exec('PRAGMA journal_mode = MEMORY;');
  raw.exec('PRAGMA foreign_keys = OFF;');
  const db = new SqliteAdapter(raw);

  await db.exec(`
    CREATE TABLE referral_campaigns (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      name_fr TEXT NULL,
      name_en TEXT NULL,
      description TEXT NULL,
      description_fr TEXT NULL,
      description_en TEXT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      currency TEXT NULL DEFAULT NULL,
      bonus_amount_usd_cents INTEGER NULL,
      min_qualifying_task_reward_usd_cents INTEGER NULL,
      currency_review_status TEXT NULL DEFAULT NULL,
      currency_review_notes TEXT NULL,
      bonus_amount_rwf INTEGER NOT NULL DEFAULT 2000,
      min_qualifying_task_reward_rwf INTEGER NOT NULL DEFAULT 1000,
      min_qualifying_tasks INTEGER NOT NULL DEFAULT 1,
      max_total_bonuses INTEGER NULL,
      max_bonuses_per_referrer INTEGER NULL,
      require_verified_referrer INTEGER NOT NULL DEFAULT 1,
      require_referred_verified INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE referrals (
      id TEXT PRIMARY KEY,
      campaign_id TEXT NOT NULL,
      referrer_user_id TEXT NOT NULL DEFAULT 'usr_ref',
      referrer_type TEXT NOT NULL DEFAULT 'MEMBER',
      referred_user_id TEXT NOT NULL,
      referred_type TEXT NOT NULL DEFAULT 'MEMBER',
      referral_code_used TEXT NOT NULL DEFAULT 'CODE',
      status TEXT NOT NULL DEFAULT 'PENDING_ADMIN_REVIEW',
      qualifying_tasks_completed INTEGER NOT NULL DEFAULT 1,
      currency TEXT NULL DEFAULT NULL,
      bonus_amount_usd_cents INTEGER NULL,
      currency_review_status TEXT NULL DEFAULT NULL,
      currency_review_notes TEXT NULL,
      qualifying_task_id TEXT NULL,
      qualifying_deposit_id TEXT NULL,
      qualifying_reward_approval_id TEXT NULL,
      bonus_amount_rwf INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE referral_rewards (
      id TEXT PRIMARY KEY,
      referral_id TEXT NOT NULL UNIQUE,
      campaign_id TEXT NOT NULL,
      marketing_account_id TEXT NOT NULL DEFAULT 'mkt_main',
      referrer_user_id TEXT NOT NULL DEFAULT 'usr_ref',
      referred_user_id TEXT NOT NULL DEFAULT 'usr_referred',
      qualifying_task_id TEXT NULL,
      qualifying_deposit_id TEXT NULL,
      amount INTEGER NOT NULL,
      currency TEXT NULL
    );

    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      currency TEXT NULL
    );

    CREATE TABLE client_deposits (
      id TEXT PRIMARY KEY,
      currency TEXT NULL
    );

    CREATE TABLE reward_approvals (
      id TEXT PRIMARY KEY,
      currency TEXT NULL
    );

    CREATE TABLE referral_marketing_transactions (
      id TEXT PRIMARY KEY,
      referral_id TEXT NULL,
      amount INTEGER NOT NULL DEFAULT 0,
      currency TEXT NULL
    );

    CREATE TABLE referral_purchase_commissions (
      id TEXT PRIMARY KEY,
      referral_id TEXT NOT NULL,
      commission_amount INTEGER NOT NULL DEFAULT 0,
      commission_currency TEXT NULL
    );

    INSERT INTO referral_campaigns (
      id, code, name, is_active, bonus_amount_rwf, min_qualifying_task_reward_rwf
    ) VALUES
      ('ref_camp_default', 'AURUM_ONE_LEVEL', 'Legacy RWF', 0, 2000, 1000),
      ('ref_camp_usd_default', 'AURUM_ONE_LEVEL_USD', 'Canonical USD', 1, 200, 100),
      ('ref_camp_cdf', 'CAMP_CDF', 'Legacy CDF', 0, 50000, 25000),
      ('ref_camp_unknown', 'CAMP_UNKNOWN', 'Unattributed Historical', 0, 4500, 1000);
  `);

  return {
    db,
    cleanup: async () => {
      await db.close().catch(() => {});
      for (const suffix of ['', '-wal', '-shm']) {
        if (fs.existsSync(`${dbPath}${suffix}`)) fs.unlinkSync(`${dbPath}${suffix}`);
      }
    },
  };
}

async function executeV22Steps(db: SqliteAdapter, stmts: V22SqlHarnessStatements): Promise<void> {
  const ordered = [
    stmts.step2,
    stmts.step3Insert,
    stmts.step3Sub100Flag,
    stmts.step3CentsMigrate,
    stmts.step4CampaignClassify,
    stmts.step5CustomUsdFlag,
    stmts.step7aStatusClassify,
    stmts.step7bCurrencyNotes,
    stmts.step8AmbiguousFlag,
    stmts.step9VerifiedUsdMigrate,
  ];
  for (const sql of ordered) {
    const sqliteSql = translateMariaDbUpdateJoinToSqlite(sql);
    await db.execute(sqliteSql);
  }
}

async function seedStandardCampaignEvidence(db: SqliteAdapter): Promise<void> {
  // Give ref_camp_cdf one verified CDF reward/referral so Step 4 classifies ref_camp_cdf as CDF.
  await db.execute(
    `INSERT INTO referrals (id, campaign_id, referred_user_id, bonus_amount_rwf)
     VALUES ('ref_seed_cdf', 'ref_camp_cdf', 'u_seed_cdf', 50000)`
  );
  await db.execute(
    `INSERT INTO referral_rewards (id, referral_id, campaign_id, amount, currency)
     VALUES ('rw_seed_cdf', 'ref_seed_cdf', 'ref_camp_cdf', 50000, 'CDF')`
  );
}

interface ReferralSnapshot {
  id: string;
  currency: string | null;
  currency_review_status: string | null;
  currency_review_notes: string | null;
  bonus_amount_usd_cents: number | null;
  bonus_amount_rwf: number;
}

async function getRefSnapshot(db: SqliteAdapter, id: string): Promise<ReferralSnapshot> {
  const row = await db.queryOne<ReferralSnapshot>(
    `SELECT id, currency, currency_review_status, currency_review_notes, bonus_amount_usd_cents, bonus_amount_rwf
     FROM referrals WHERE id = ?`,
    [id]
  );
  assert.ok(row, `Missing referral ${id}`);
  return row;
}

export async function runV22MigrationTests(test: V22TestRegistrar): Promise<void> {
  const stmts = loadV22SqlStatements();

  await test(
    'V22-00',
    'DB_MIGRATIONS',
    'V22 SQL Uses Shared Two-Phase Conflict Predicate Across All 7 Sources & Matches MIGRATION_CHECKSUMS.sha256',
    async () => {
      const checksumFile = path.resolve(process.cwd(), 'db', 'MIGRATION_CHECKSUMS.sha256');
      const manifest = fs.readFileSync(checksumFile, 'utf8');
      const expectedHash = crypto.createHash('sha256').update(stmts.rawSql, 'utf8').digest('hex').toLowerCase();
      assert.ok(
        manifest.includes(`${expectedHash}  db/migrations/022_usd_referral_accounting_and_hardening.sql`),
        `db/MIGRATION_CHECKSUMS.sha256 out of sync for 022 (expected ${expectedHash})`
      );

      // Step 7a commits r.currency_review_status once using all 7 sources + rpc_agg.cnt > 1 + rmt_agg.cnt > 1
      assert.match(stmts.step7aStatusClassify, /SET\s+r\.currency_review_status\s*=/i);
      assert.doesNotMatch(stmts.step7aStatusClassify, /SET[\s\S]*\br\.currency\s*=/i);
      assert.ok(stmts.step7aStatusClassify.includes('COALESCE(rmt_agg.cnt, 0) > 1'));
      assert.ok(stmts.step7aStatusClassify.includes('COALESCE(rpc_agg.cnt, 0) > 1'));
      for (const token of ['rw.currency', 'rc.currency', 't.currency', 'cd.currency', 'ra.currency', 'rmt_agg.curr', 'rpc_agg.curr']) {
        assert.ok(stmts.step7aStatusClassify.includes(token), `Step 7a missing source ${token}`);
      }
      assert.ok(stmts.step7aStatusClassify.includes("IN ('', 'UNKNOWN', 'REQUIRES_REVIEW')"));

      // Step 7b derives both r.currency and r.currency_review_notes strictly from r.currency_review_status
      assert.ok(stmts.step7bCurrencyNotes.includes("WHEN r.currency_review_status = 'CONFLICT_REQUIRES_REVIEW'"));
      assert.ok(stmts.step7bCurrencyNotes.includes("WHEN r.currency_review_status = 'VERIFIED'"));
      assert.ok(stmts.step7bCurrencyNotes.includes('Conflicting multiple currencies in referral_purchase_commissions'));
      assert.ok(stmts.step7bCurrencyNotes.includes('Conflicting referral_purchase_commissions currency against other verified referral sources'));

      // Step 9 never uses rpc_agg for bonus amount migration
      assert.ok(!stmts.step9VerifiedUsdMigrate.includes('rpc_agg'), 'Step 9 must never read rpc_agg');

      return `sha256=${expectedHash.slice(0, 12)}, statements=${stmts.allStatements.length}`;
    }
  );

  await test(
    'V22-01',
    'V22_CURRENCY_CLASSIFICATION',
    'Scenario 1: All 7 Evidence Sources Agree on USD (Normalized Case/Whitespace) -> VERIFIED & Converted',
    async () => {
      const { db, cleanup } = await createPreV22SqliteHarnessDb();
      try {
        await seedStandardCampaignEvidence(db);
        await db.execute(`INSERT INTO tasks (id, currency) VALUES ('t_usd_1', ' usd ')`);
        await db.execute(`INSERT INTO client_deposits (id, currency) VALUES ('cd_usd_1', 'USD')`);
        await db.execute(`INSERT INTO reward_approvals (id, currency) VALUES ('ra_usd_1', 'Usd')`);
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, qualifying_task_id, qualifying_deposit_id, qualifying_reward_approval_id, bonus_amount_rwf)
           VALUES ('ref_s1', 'ref_camp_usd_default', 'u_s1', 't_usd_1', 'cd_usd_1', 'ra_usd_1', 200)`
        );
        await db.execute(
          `INSERT INTO referral_rewards (id, referral_id, campaign_id, amount, currency)
           VALUES ('rw_s1', 'ref_s1', 'ref_camp_usd_default', 200, 'USD ')`
        );
        await db.execute(
          `INSERT INTO referral_marketing_transactions (id, referral_id, amount, currency)
           VALUES ('rmt_s1a', 'ref_s1', 200, 'usd'), ('rmt_s1b', 'ref_s1', 200, ' USD ')`
        );
        await db.execute(
          `INSERT INTO referral_purchase_commissions (id, referral_id, commission_amount, commission_currency)
           VALUES ('rpc_s1a', 'ref_s1', 100, 'usd'), ('rpc_s1b', 'ref_s1', 150, ' USD ')`
        );

        await executeV22Steps(db, stmts);
        const snap = await getRefSnapshot(db, 'ref_s1');
        assert.equal(snap.currency, 'USD');
        assert.equal(snap.currency_review_status, 'VERIFIED');
        assert.equal(snap.bonus_amount_usd_cents, 200);
        assert.equal(snap.bonus_amount_rwf, 0);
      } finally {
        await cleanup();
      }
    }
  );

  await test(
    'V22-02',
    'V22_CURRENCY_CLASSIFICATION',
    'Scenario 2: Purchase Commissions Contain USD & RWF -> Conflict Flagged & Historical Amounts Preserved',
    async () => {
      const { db, cleanup } = await createPreV22SqliteHarnessDb();
      try {
        await seedStandardCampaignEvidence(db);
        // Case 2A: Mixed rpc alongside USD campaign/reward
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, bonus_amount_rwf)
           VALUES ('ref_s2a', 'ref_camp_usd_default', 'u_s2a', 200)`
        );
        await db.execute(
          `INSERT INTO referral_rewards (id, referral_id, campaign_id, amount, currency)
           VALUES ('rw_s2a', 'ref_s2a', 'ref_camp_usd_default', 200, 'USD')`
        );
        await db.execute(
          `INSERT INTO referral_purchase_commissions (id, referral_id, commission_amount, commission_currency)
           VALUES ('rpc_s2a_1', 'ref_s2a', 100, 'USD'), ('rpc_s2a_2', 'ref_s2a', 500, 'rwf')`
        );

        // Case 2B: Mixed rpc as the ONLY evidence source (no campaign/reward currency)
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, bonus_amount_rwf)
           VALUES ('ref_s2b', 'ref_camp_unknown', 'u_s2b', 4500)`
        );
        await db.execute(
          `INSERT INTO referral_purchase_commissions (id, referral_id, commission_amount, commission_currency)
           VALUES ('rpc_s2b_1', 'ref_s2b', 100, 'USD'), ('rpc_s2b_2', 'ref_s2b', 500, 'RWF')`
        );

        await executeV22Steps(db, stmts);

        for (const [id, expectedRwf] of [['ref_s2a', 200], ['ref_s2b', 4500]] as const) {
          const snap = await getRefSnapshot(db, id);
          assert.equal(snap.currency, 'REQUIRES_REVIEW');
          assert.equal(snap.currency_review_status, 'CONFLICT_REQUIRES_REVIEW');
          assert.match(String(snap.currency_review_notes), /referral_purchase_commissions/i);
          assert.equal(snap.bonus_amount_usd_cents, null);
          assert.equal(snap.bonus_amount_rwf, expectedRwf);
        }
      } finally {
        await cleanup();
      }
    }
  );

  await test(
    'V22-03',
    'V22_CURRENCY_CLASSIFICATION',
    'Scenario 3: Purchase Commissions USD Only vs Task Evidence RWF -> Conflict & Historical Amounts Untouched',
    async () => {
      const { db, cleanup } = await createPreV22SqliteHarnessDb();
      try {
        await seedStandardCampaignEvidence(db);
        await db.execute(`INSERT INTO tasks (id, currency) VALUES ('t_rwf_3', 'RWF')`);
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, qualifying_task_id, bonus_amount_rwf)
           VALUES ('ref_s3', 'ref_camp_unknown', 'u_s3', 't_rwf_3', 2000)`
        );
        await db.execute(
          `INSERT INTO referral_purchase_commissions (id, referral_id, commission_amount, commission_currency)
           VALUES ('rpc_s3', 'ref_s3', 100, 'USD')`
        );

        await executeV22Steps(db, stmts);
        const snap = await getRefSnapshot(db, 'ref_s3');
        assert.equal(snap.currency, 'REQUIRES_REVIEW');
        assert.equal(snap.currency_review_status, 'CONFLICT_REQUIRES_REVIEW');
        assert.match(String(snap.currency_review_notes), /referral_purchase_commissions/i);
        assert.equal(snap.bonus_amount_usd_cents, null);
        assert.equal(snap.bonus_amount_rwf, 2000);
      } finally {
        await cleanup();
      }
    }
  );

  await test(
    'V22-04',
    'V22_CURRENCY_CLASSIFICATION',
    'Scenario 4: Purchase Commissions RWF Only vs Referral Reward Evidence USD -> Conflict & Untouched',
    async () => {
      const { db, cleanup } = await createPreV22SqliteHarnessDb();
      try {
        await seedStandardCampaignEvidence(db);
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, bonus_amount_rwf)
           VALUES ('ref_s4', 'ref_camp_unknown', 'u_s4', 200)`
        );
        await db.execute(
          `INSERT INTO referral_rewards (id, referral_id, campaign_id, amount, currency)
           VALUES ('rw_s4', 'ref_s4', 'ref_camp_unknown', 200, 'USD')`
        );
        await db.execute(
          `INSERT INTO referral_purchase_commissions (id, referral_id, commission_amount, commission_currency)
           VALUES ('rpc_s4', 'ref_s4', 1000, 'RWF')`
        );

        await executeV22Steps(db, stmts);
        const snap = await getRefSnapshot(db, 'ref_s4');
        assert.equal(snap.currency, 'REQUIRES_REVIEW');
        assert.equal(snap.currency_review_status, 'CONFLICT_REQUIRES_REVIEW');
        assert.match(String(snap.currency_review_notes), /referral_purchase_commissions/i);
        assert.equal(snap.bonus_amount_usd_cents, null);
        assert.equal(snap.bonus_amount_rwf, 200);
      } finally {
        await cleanup();
      }
    }
  );

  await test(
    'V22-05',
    'V22_CURRENCY_CLASSIFICATION',
    'Scenario 5: Purchase Commissions USD Only vs Campaign Evidence RWF -> Conflict & Untouched',
    async () => {
      const { db, cleanup } = await createPreV22SqliteHarnessDb();
      try {
        await seedStandardCampaignEvidence(db);
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, bonus_amount_rwf)
           VALUES ('ref_s5', 'ref_camp_default', 'u_s5', 2000)`
        );
        await db.execute(
          `INSERT INTO referral_purchase_commissions (id, referral_id, commission_amount, commission_currency)
           VALUES ('rpc_s5', 'ref_s5', 100, 'USD')`
        );

        await executeV22Steps(db, stmts);
        const snap = await getRefSnapshot(db, 'ref_s5');
        assert.equal(snap.currency, 'REQUIRES_REVIEW');
        assert.equal(snap.currency_review_status, 'CONFLICT_REQUIRES_REVIEW');
        assert.match(String(snap.currency_review_notes), /referral_purchase_commissions/i);
        assert.equal(snap.bonus_amount_usd_cents, null);
        assert.equal(snap.bonus_amount_rwf, 2000);
      } finally {
        await cleanup();
      }
    }
  );

  await test(
    'V22-06',
    'V22_CURRENCY_CLASSIFICATION',
    'Scenario 6: Unanimous Purchase Commissions Agree Without Artificial Conflict; Any Later-Source Mismatch Fails Closed',
    async () => {
      const { db, cleanup } = await createPreV22SqliteHarnessDb();
      try {
        await seedStandardCampaignEvidence(db);
        await db.execute(
          `INSERT INTO tasks (id, currency) VALUES ('t_s6_ok', 'usd'), ('t_s6_unk', 'UNKNOWN'), ('t_s6_usd', 'USD')`
        );
        await db.execute(
          `INSERT INTO client_deposits (id, currency) VALUES ('cd_s6_req', 'REQUIRES_REVIEW'), ('cd_s6_rwf', 'RWF'), ('cd_s6_usd', 'USD')`
        );
        await db.execute(
          `INSERT INTO reward_approvals (id, currency) VALUES ('ra_s6_empty', '  '), ('ra_s6_cdf', 'CDF')`
        );

        // 6a: Unanimous USD across rw/rc/t/rpc while cd='REQUIRES_REVIEW', ra='  ', rmt='UNKNOWN' ignored -> VERIFIED
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, qualifying_task_id, qualifying_deposit_id, qualifying_reward_approval_id, bonus_amount_rwf)
           VALUES ('ref_s6_agree', 'ref_camp_usd_default', 'u_s6_agree', 't_s6_ok', 'cd_s6_req', 'ra_s6_empty', 200)`
        );
        await db.execute(
          `INSERT INTO referral_rewards (id, referral_id, campaign_id, amount, currency)
           VALUES ('rw_s6_agree', 'ref_s6_agree', 'ref_camp_usd_default', 200, 'USD')`
        );
        await db.execute(
          `INSERT INTO referral_marketing_transactions (id, referral_id, amount, currency)
           VALUES ('rmt_s6_unk', 'ref_s6_agree', 0, 'UNKNOWN')`
        );
        await db.execute(
          `INSERT INTO referral_purchase_commissions (id, referral_id, commission_amount, commission_currency)
           VALUES ('rpc_s6_agree', 'ref_s6_agree', 100, 'USD')`
        );

        // 6b: Later-source mismatches where rw and rc are absent/unknown:
        //   t=USD vs cd=RWF (even though t is first COALESCE!)
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, qualifying_task_id, qualifying_deposit_id, bonus_amount_rwf)
           VALUES ('ref_s6_t_cd', 'ref_camp_unknown', 'u_s6_t_cd', 't_s6_usd', 'cd_s6_rwf', 1500)`
        );
        //   cd=USD vs ra=CDF
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, qualifying_deposit_id, qualifying_reward_approval_id, bonus_amount_rwf)
           VALUES ('ref_s6_cd_ra', 'ref_camp_unknown', 'u_s6_cd_ra', 'cd_s6_usd', 'ra_s6_cdf', 3000)`
        );
        //   rpc=USD vs ra=CDF
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, qualifying_reward_approval_id, bonus_amount_rwf)
           VALUES ('ref_s6_ra_rpc', 'ref_camp_unknown', 'u_s6_ra_rpc', 'ra_s6_cdf', 4000)`
        );
        await db.execute(
          `INSERT INTO referral_purchase_commissions (id, referral_id, commission_amount, commission_currency)
           VALUES ('rpc_s6_ra_rpc', 'ref_s6_ra_rpc', 100, 'USD')`
        );

        await executeV22Steps(db, stmts);

        const ok = await getRefSnapshot(db, 'ref_s6_agree');
        assert.equal(ok.currency, 'USD');
        assert.equal(ok.currency_review_status, 'VERIFIED');
        assert.equal(ok.bonus_amount_usd_cents, 200);
        assert.equal(ok.bonus_amount_rwf, 0);

        for (const [id, expRwf] of [
          ['ref_s6_t_cd', 1500],
          ['ref_s6_cd_ra', 3000],
          ['ref_s6_ra_rpc', 4000],
        ] as const) {
          const snap = await getRefSnapshot(db, id);
          assert.equal(snap.currency, 'REQUIRES_REVIEW');
          assert.equal(snap.currency_review_status, 'CONFLICT_REQUIRES_REVIEW');
          assert.equal(snap.bonus_amount_usd_cents, null);
          assert.equal(snap.bonus_amount_rwf, expRwf);
        }
      } finally {
        await cleanup();
      }
    }
  );

  await test(
    'V22-07',
    'V22_CURRENCY_CLASSIFICATION',
    'Scenario 7: No Verified Evidence (NULL / Empty / UNKNOWN / REQUIRES_REVIEW Only) -> UNKNOWN / REQUIRES_REVIEW',
    async () => {
      const { db, cleanup } = await createPreV22SqliteHarnessDb();
      try {
        await seedStandardCampaignEvidence(db);
        await db.execute(`INSERT INTO tasks (id, currency) VALUES ('t_s7_unk', 'UNKNOWN')`);
        await db.execute(`INSERT INTO client_deposits (id, currency) VALUES ('cd_s7_rev', 'REQUIRES_REVIEW')`);
        await db.execute(`INSERT INTO reward_approvals (id, currency) VALUES ('ra_s7_empty', '')`);

        // 7a: Completely unattributed (no rw/rpc/src)
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, bonus_amount_rwf)
           VALUES ('ref_s7_none', 'ref_camp_unknown', 'u_s7_none', 4500)`
        );
        // 7b: Explicit sentinel values 'UNKNOWN' / 'REQUIRES_REVIEW' across all 7 tables
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, qualifying_task_id, qualifying_deposit_id, qualifying_reward_approval_id, bonus_amount_rwf)
           VALUES ('ref_s7_sentinels', 'ref_camp_unknown', 'u_s7_sent', 't_s7_unk', 'cd_s7_rev', 'ra_s7_empty', 4500)`
        );
        await db.execute(
          `INSERT INTO referral_rewards (id, referral_id, campaign_id, amount, currency)
           VALUES ('rw_s7_sent', 'ref_s7_sentinels', 'ref_camp_unknown', 4500, 'requires_review')`
        );
        await db.execute(
          `INSERT INTO referral_marketing_transactions (id, referral_id, amount, currency)
           VALUES ('rmt_s7_sent', 'ref_s7_sentinels', 4500, 'unknown')`
        );
        await db.execute(
          `INSERT INTO referral_purchase_commissions (id, referral_id, commission_amount, commission_currency)
           VALUES ('rpc_s7_sent', 'ref_s7_sentinels', 450, 'REQUIRES_REVIEW')`
        );

        await executeV22Steps(db, stmts);

        for (const id of ['ref_s7_none', 'ref_s7_sentinels']) {
          const snap = await getRefSnapshot(db, id);
          assert.equal(snap.currency, 'UNKNOWN');
          assert.equal(snap.currency_review_status, 'REQUIRES_REVIEW');
          assert.equal(snap.bonus_amount_usd_cents, null);
          assert.equal(snap.bonus_amount_rwf, 4500);
        }
      } finally {
        await cleanup();
      }
    }
  );

  await test(
    'V22-08',
    'V22_CURRENCY_CLASSIFICATION',
    'Scenario 8: Marketing Transactions Contain Multiple Currencies -> Conflict & Untouched',
    async () => {
      const { db, cleanup } = await createPreV22SqliteHarnessDb();
      try {
        await seedStandardCampaignEvidence(db);
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, bonus_amount_rwf)
           VALUES ('ref_s8', 'ref_camp_usd_default', 'u_s8', 200)`
        );
        await db.execute(
          `INSERT INTO referral_rewards (id, referral_id, campaign_id, amount, currency)
           VALUES ('rw_s8', 'ref_s8', 'ref_camp_usd_default', 200, 'USD')`
        );
        await db.execute(
          `INSERT INTO referral_marketing_transactions (id, referral_id, amount, currency)
           VALUES ('rmt_s8_1', 'ref_s8', 200, 'USD'), ('rmt_s8_2', 'ref_s8', 5000, 'CDF')`
        );

        await executeV22Steps(db, stmts);
        const snap = await getRefSnapshot(db, 'ref_s8');
        assert.equal(snap.currency, 'REQUIRES_REVIEW');
        assert.equal(snap.currency_review_status, 'CONFLICT_REQUIRES_REVIEW');
        assert.match(String(snap.currency_review_notes), /referral_marketing_transactions/i);
        assert.equal(snap.bonus_amount_usd_cents, null);
        assert.equal(snap.bonus_amount_rwf, 200);
      } finally {
        await cleanup();
      }
    }
  );

  await test(
    'V22-09',
    'V22_HISTORICAL_PROTECTION',
    'Scenario 9: Historical RWF & CDF Bonus Amounts Remain 100% Unchanged & bonus_amount_usd_cents Stays NULL',
    async () => {
      const { db, cleanup } = await createPreV22SqliteHarnessDb();
      try {
        await seedStandardCampaignEvidence(db);
        // RWF with reward, RWF without reward, RWF zero bonus, CDF without reward + matching CDF commission
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, bonus_amount_rwf)
           VALUES
             ('ref_s9_rwf_rw', 'ref_camp_default', 'u_s9_1', 2000),
             ('ref_s9_rwf_norw', 'ref_camp_default', 'u_s9_2', 2000),
             ('ref_s9_rwf_zero', 'ref_camp_default', 'u_s9_3', 0),
             ('ref_s9_cdf_pc', 'ref_camp_cdf', 'u_s9_4', 50000)`
        );
        await db.execute(
          `INSERT INTO referral_rewards (id, referral_id, campaign_id, amount, currency)
           VALUES ('rw_s9_1', 'ref_s9_rwf_rw', 'ref_camp_default', 2000, 'RWF')`
        );
        await db.execute(
          `INSERT INTO referral_purchase_commissions (id, referral_id, commission_amount, commission_currency)
           VALUES ('rpc_s9_4', 'ref_s9_cdf_pc', 5000, 'CDF')`
        );

        await executeV22Steps(db, stmts);

        const expected: Array<[string, string, number]> = [
          ['ref_s9_rwf_rw', 'RWF', 2000],
          ['ref_s9_rwf_norw', 'RWF', 2000],
          ['ref_s9_rwf_zero', 'RWF', 0],
          ['ref_s9_cdf_pc', 'CDF', 50000],
        ];
        for (const [id, curr, amt] of expected) {
          const snap = await getRefSnapshot(db, id);
          assert.equal(snap.currency, curr);
          assert.equal(snap.currency_review_status, 'VERIFIED');
          assert.equal(snap.bonus_amount_usd_cents, null);
          assert.equal(snap.bonus_amount_rwf, amt);
        }
      } finally {
        await cleanup();
      }
    }
  );

  await test(
    'V22-10',
    'V22_HISTORICAL_PROTECTION',
    'Scenario 10: Ambiguous USD Amounts Flagged & Unchanged; Verified USD Integer-Cent Edge Cases Protected',
    async () => {
      const { db, cleanup } = await createPreV22SqliteHarnessDb();
      try {
        await seedStandardCampaignEvidence(db);
        // Custom small-cent USD campaign (explicitly 50 cents)
        await db.execute(
          `INSERT INTO referral_campaigns (id, code, name, currency, bonus_amount_usd_cents, min_qualifying_task_reward_usd_cents, bonus_amount_rwf, min_qualifying_task_reward_rwf)
           VALUES ('ref_camp_usd_50c', 'USD_50C', 'Promo 50c', 'USD', 50, 50, 0, 0)`
        );

        // 10a: Small USD reward (< 100) disagreeing with campaign 200 cents -> FLAGGED, untouched
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, bonus_amount_rwf)
           VALUES ('ref_s10_sub100', 'ref_camp_usd_default', 'u_s10_1', 2)`
        );
        await db.execute(
          `INSERT INTO referral_rewards (id, referral_id, campaign_id, amount, currency)
           VALUES ('rw_s10_sub100', 'ref_s10_sub100', 'ref_camp_usd_default', 2, 'USD')`
        );

        // 10b: Mismatched referral bonus_amount_rwf vs rw.amount -> FLAGGED, untouched
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, bonus_amount_rwf)
           VALUES ('ref_s10_mismatch', 'ref_camp_usd_default', 'u_s10_2', 2500)`
        );
        await db.execute(
          `INSERT INTO referral_rewards (id, referral_id, campaign_id, amount, currency)
           VALUES ('rw_s10_mismatch', 'ref_s10_mismatch', 'ref_camp_usd_default', 200, 'USD')`
        );

        // 10c: Pre-existing bonus_amount_usd_cents mismatching bonus_amount_rwf -> FLAGGED, untouched
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, bonus_amount_usd_cents, bonus_amount_rwf)
           VALUES ('ref_s10_existing_bad', 'ref_camp_usd_default', 'u_s10_3', 200, 2000)`
        );

        // 10d: Missing rw, bonus_amount_rwf > 0, rmt amounts disagree (min != max) -> FLAGGED, untouched
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, bonus_amount_rwf)
           VALUES ('ref_s10_rmt_diff', 'ref_camp_usd_default', 'u_s10_4', 200)`
        );
        await db.execute(
          `INSERT INTO referral_marketing_transactions (id, referral_id, amount, currency)
           VALUES ('rmt_s10_a', 'ref_s10_rmt_diff', 200, 'USD'), ('rmt_s10_b', 'ref_s10_rmt_diff', 300, 'USD')`
        );

        // 10e: Positive control — missing rw, bonus_amount_rwf = 200, unanimous USD rmt with min=max=200 -> VERIFIED, converted
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, bonus_amount_rwf)
           VALUES ('ref_s10_rmt_ok', 'ref_camp_usd_default', 'u_s10_5', 200)`
        );
        await db.execute(
          `INSERT INTO referral_marketing_transactions (id, referral_id, amount, currency)
           VALUES ('rmt_s10_ok1', 'ref_s10_rmt_ok', 200, 'USD'), ('rmt_s10_ok2', 'ref_s10_rmt_ok', 200, 'USD')`
        );

        // 10f: Positive control — bonus_amount_rwf = 0 with missing rw on USD campaign -> VERIFIED, 0 cents
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, bonus_amount_rwf)
           VALUES ('ref_s10_zero', 'ref_camp_usd_default', 'u_s10_6', 0)`
        );

        // 10g: Positive control — explicit 50-cent campaign matches rw.amount = 50 -> VERIFIED, 50 cents
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, bonus_amount_rwf)
           VALUES ('ref_s10_50c_ok', 'ref_camp_usd_50c', 'u_s10_7', 50)`
        );
        await db.execute(
          `INSERT INTO referral_rewards (id, referral_id, campaign_id, amount, currency)
           VALUES ('rw_s10_50c_ok', 'ref_s10_50c_ok', 'ref_camp_usd_50c', 50, 'USD')`
        );

        // 10h: Positive control — existing bonus_amount_usd_cents matching bonus_amount_rwf -> VERIFIED, zeroes legacy column
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, bonus_amount_usd_cents, bonus_amount_rwf)
           VALUES ('ref_s10_existing_ok', 'ref_camp_usd_default', 'u_s10_8', 200, 200)`
        );

        await executeV22Steps(db, stmts);

        for (const [id, expCents, expRwf] of [
          ['ref_s10_sub100', null, 2],
          ['ref_s10_mismatch', null, 2500],
          ['ref_s10_existing_bad', 200, 2000],
          ['ref_s10_rmt_diff', null, 200],
        ] as const) {
          const snap = await getRefSnapshot(db, id);
          assert.equal(snap.currency, 'USD');
          assert.equal(snap.currency_review_status, 'REQUIRES_REVIEW');
          assert.equal(snap.bonus_amount_usd_cents, expCents);
          assert.equal(snap.bonus_amount_rwf, expRwf);
        }

        for (const [id, expCents] of [
          ['ref_s10_rmt_ok', 200],
          ['ref_s10_zero', 0],
          ['ref_s10_50c_ok', 50],
          ['ref_s10_existing_ok', 200],
        ] as const) {
          const snap = await getRefSnapshot(db, id);
          assert.equal(snap.currency, 'USD');
          assert.equal(snap.currency_review_status, 'VERIFIED');
          assert.equal(snap.bonus_amount_usd_cents, expCents);
          assert.equal(snap.bonus_amount_rwf, 0);
        }
      } finally {
        await cleanup();
      }
    }
  );

  await test(
    'V22-11',
    'V22_HISTORICAL_PROTECTION',
    'Scenario 11: Purchase Commission Currency Alone Never Authorizes Bonus Amount Conversion',
    async () => {
      const { db, cleanup } = await createPreV22SqliteHarnessDb();
      try {
        await seedStandardCampaignEvidence(db);
        // No reward row, unknown campaign, no rmt, only purchase commission = USD and bonus_amount_rwf = 200 (even >= 100!)
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, bonus_amount_rwf)
           VALUES
             ('ref_s11_200', 'ref_camp_unknown', 'u_s11_a', 200),
             ('ref_s11_2000', 'ref_camp_unknown', 'u_s11_b', 2000)`
        );
        await db.execute(
          `INSERT INTO referral_purchase_commissions (id, referral_id, commission_amount, commission_currency)
           VALUES
             ('rpc_s11_a', 'ref_s11_200', 100, 'USD'),
             ('rpc_s11_b', 'ref_s11_2000', 100, 'USD')`
        );

        await executeV22Steps(db, stmts);

        for (const [id, expRwf] of [['ref_s11_200', 200], ['ref_s11_2000', 2000]] as const) {
          const snap = await getRefSnapshot(db, id);
          assert.equal(snap.currency, 'USD');
          assert.equal(snap.currency_review_status, 'REQUIRES_REVIEW');
          assert.equal(snap.bonus_amount_usd_cents, null);
          assert.equal(snap.bonus_amount_rwf, expRwf);
        }
      } finally {
        await cleanup();
      }
    }
  );

  await test(
    'V22-12',
    'V22_IDEMPOTENCY',
    'Scenario 12: Re-Running Classification & Migration Logic (Including Partial Resume After Step 7a) Is Strictly Idempotent',
    async () => {
      const { db, cleanup } = await createPreV22SqliteHarnessDb();
      try {
        await seedStandardCampaignEvidence(db);
        await db.execute(`INSERT INTO tasks (id, currency) VALUES ('t_s12_rwf', 'RWF'), ('t_s12_usd', 'USD')`);
        await db.execute(
          `INSERT INTO referrals (id, campaign_id, referred_user_id, qualifying_task_id, bonus_amount_rwf)
           VALUES
             ('ref_s12_usd', 'ref_camp_usd_default', 'u_s12_1', 't_s12_usd', 200),
             ('ref_s12_rwf', 'ref_camp_default', 'u_s12_2', 't_s12_rwf', 2000),
             ('ref_s12_unk', 'ref_camp_unknown', 'u_s12_3', NULL, 4500),
             ('ref_s12_conflict', 'ref_camp_unknown', 'u_s12_4', 't_s12_rwf', 2000),
             ('ref_s12_ambig_usd', 'ref_camp_usd_default', 'u_s12_5', 't_s12_usd', 2500)`
        );
        await db.execute(
          `INSERT INTO referral_rewards (id, referral_id, campaign_id, amount, currency)
           VALUES
             ('rw_s12_usd', 'ref_s12_usd', 'ref_camp_usd_default', 200, 'USD'),
             ('rw_s12_ambig', 'ref_s12_ambig_usd', 'ref_camp_usd_default', 200, 'USD')`
        );
        await db.execute(
          `INSERT INTO referral_purchase_commissions (id, referral_id, commission_amount, commission_currency)
           VALUES
             ('rpc_s12_usd', 'ref_s12_usd', 100, 'USD'),
             ('rpc_s12_conflict', 'ref_s12_conflict', 100, 'USD')`
        );

        // Simulate crash immediately after Step 7a before Step 7b, then recover by running full V22 twice
        await db.execute(translateMariaDbUpdateJoinToSqlite(stmts.step2));
        await db.execute(translateMariaDbUpdateJoinToSqlite(stmts.step3Insert));
        await db.execute(translateMariaDbUpdateJoinToSqlite(stmts.step3Sub100Flag));
        await db.execute(translateMariaDbUpdateJoinToSqlite(stmts.step3CentsMigrate));
        await db.execute(translateMariaDbUpdateJoinToSqlite(stmts.step4CampaignClassify));
        await db.execute(translateMariaDbUpdateJoinToSqlite(stmts.step5CustomUsdFlag));
        await db.execute(translateMariaDbUpdateJoinToSqlite(stmts.step7aStatusClassify));

        // First full recovery pass
        await executeV22Steps(db, stmts);
        const afterFirstPass = await db.queryAll<ReferralSnapshot>(
          `SELECT id, currency, currency_review_status, currency_review_notes, bonus_amount_usd_cents, bonus_amount_rwf
           FROM referrals ORDER BY id`
        );
        const campaignsFirstPass = await db.queryAll<any>(
          `SELECT id, currency, currency_review_status, currency_review_notes, bonus_amount_usd_cents, bonus_amount_rwf
           FROM referral_campaigns ORDER BY id`
        );

        // Second full pass
        await executeV22Steps(db, stmts);
        const afterSecondPass = await db.queryAll<ReferralSnapshot>(
          `SELECT id, currency, currency_review_status, currency_review_notes, bonus_amount_usd_cents, bonus_amount_rwf
           FROM referrals ORDER BY id`
        );
        const campaignsSecondPass = await db.queryAll<any>(
          `SELECT id, currency, currency_review_status, currency_review_notes, bonus_amount_usd_cents, bonus_amount_rwf
           FROM referral_campaigns ORDER BY id`
        );

        assert.deepEqual(afterSecondPass, afterFirstPass);
        assert.deepEqual(campaignsSecondPass, campaignsFirstPass);

        // Spot-check key rows stayed completely consistent after both recovery + repeat passes
        const byId = Object.fromEntries(afterSecondPass.map((r) => [r.id, r]));
        assert.equal(byId.ref_s12_usd.currency, 'USD');
        assert.equal(byId.ref_s12_usd.currency_review_status, 'VERIFIED');
        assert.equal(byId.ref_s12_usd.bonus_amount_usd_cents, 200);
        assert.equal(byId.ref_s12_usd.bonus_amount_rwf, 0);

        assert.equal(byId.ref_s12_conflict.currency, 'REQUIRES_REVIEW');
        assert.equal(byId.ref_s12_conflict.currency_review_status, 'CONFLICT_REQUIRES_REVIEW');
        assert.equal(byId.ref_s12_conflict.bonus_amount_usd_cents, null);
        assert.equal(byId.ref_s12_conflict.bonus_amount_rwf, 2000);

        // Ambiguous USD row flagged by Step 8 must NOT be reverted to VERIFIED by Step 7a/7b on re-run
        assert.equal(byId.ref_s12_ambig_usd.currency, 'USD');
        assert.equal(byId.ref_s12_ambig_usd.currency_review_status, 'REQUIRES_REVIEW');
        assert.equal(byId.ref_s12_ambig_usd.bonus_amount_usd_cents, null);
        assert.equal(byId.ref_s12_ambig_usd.bonus_amount_rwf, 2500);
      } finally {
        await cleanup();
      }
    }
  );
}
