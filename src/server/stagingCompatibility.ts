import {
  getValidatedRuntimeConfig,
  isKnownProductionDatabaseName,
  isKnownStagingDatabaseName,
  type ValidatedRuntimeConfig,
} from './runtimeConfig.ts';

export interface StagingCompatibilityChecks {
  runtimeValid: boolean;
  aurumEnvIsStaging: boolean;
  isStagingFlag: boolean;
  notProduction: boolean;
  mysqlDriver: boolean;
  databasePresent: boolean;
  inAllowlist: boolean;
  notKnownProdDb: boolean;
  notConfiguredProdDb: boolean;
  knownStagingMatch: boolean;
  notExplicitlyDisabled: boolean;
}

export interface StagingDemoCompatibilityDecision {
  enabled: boolean;
  reason: string;
  aurumEnv: string;
  database: string;
  allowlist: string[];
  checks: StagingCompatibilityChecks;
}

/**
 * Authoritative, fail-closed staging-only compatibility evaluator.
 *
 * Security invariants:
 * - Never relies on NODE_ENV alone (both production and staging run with NODE_ENV=production).
 * - Never accepts client/HTTP headers, cookies, query parameters, or browser flags.
 * - Fails closed (enabled = false) in production, development, test, SQLite mode,
 *   or whenever runtime configuration / staging allowlist checks fail.
 */
export function evaluateStagingDemoCompatibility(
  env: Record<string, string | undefined> = process.env
): StagingDemoCompatibilityDecision {
  const notExplicitlyDisabled =
    String(env.STAGING_DEMO_COMPATIBILITY ?? '').trim().toLowerCase() !== 'false';

  let cfg: ValidatedRuntimeConfig;
  try {
    cfg = getValidatedRuntimeConfig(env);
  } catch (err: any) {
    return {
      enabled: false,
      reason: err?.message || 'Runtime configuration invalid; failing closed.',
      aurumEnv: String(env.AURUM_ENV ?? 'invalid').trim().toLowerCase() || 'invalid',
      database: '',
      allowlist: [],
      checks: {
        runtimeValid: false,
        aurumEnvIsStaging: false,
        isStagingFlag: false,
        notProduction: false,
        mysqlDriver: false,
        databasePresent: false,
        inAllowlist: false,
        notKnownProdDb: false,
        notConfiguredProdDb: false,
        knownStagingMatch: false,
        notExplicitlyDisabled,
      },
    };
  }

  const database = cfg.mysql.database;
  const prodDatabase = cfg.mysql.prodDatabase;
  const allowlist = [...cfg.mysql.stagingAllowlist];

  const checks: StagingCompatibilityChecks = {
    runtimeValid: true,
    aurumEnvIsStaging: cfg.aurumEnv === 'staging',
    isStagingFlag: cfg.isStaging === true,
    notProduction: cfg.isProduction === false,
    mysqlDriver: cfg.databaseDriver === 'mysql',
    databasePresent: Boolean(database),
    inAllowlist: Boolean(database && allowlist.includes(database)),
    notKnownProdDb: !isKnownProductionDatabaseName(database),
    notConfiguredProdDb: !prodDatabase || database !== prodDatabase,
    knownStagingMatch: Boolean(
      database && (isKnownStagingDatabaseName(database) || allowlist.includes(database))
    ),
    notExplicitlyDisabled,
  };

  const enabled = Object.values(checks).every(Boolean);

  let reason = 'Staging demo marketplace compatibility enabled for verified staging database.';
  if (!checks.aurumEnvIsStaging || !checks.notProduction || !checks.isStagingFlag) {
    reason = `Disabled outside staging (AURUM_ENV=${cfg.aurumEnv}).`;
  } else if (!checks.mysqlDriver) {
    reason = `Disabled for non-MySQL driver (${cfg.databaseDriver}).`;
  } else if (!checks.notKnownProdDb || !checks.notConfiguredProdDb) {
    reason = `Refused on production database target '${database}'.`;
  } else if (!checks.databasePresent || !checks.inAllowlist) {
    reason = `Database '${database || '<empty>'}' is not present in AURUM_STAGING_DB_ALLOWLIST.`;
  } else if (!checks.notExplicitlyDisabled) {
    reason = 'Explicitly disabled by STAGING_DEMO_COMPATIBILITY=false.';
  }

  return {
    enabled,
    reason,
    aurumEnv: cfg.aurumEnv,
    database,
    allowlist,
    checks,
  };
}

/**
 * Verifies the active environment strictly targets an explicitly allowlisted staging MariaDB/MySQL
 * database before running read-only inspection tooling. Refuses production and SQLite unconditionally.
 */
export function assertSafeStagingTarget(
  env: Record<string, string | undefined> = process.env
): ValidatedRuntimeConfig {
  const cfg = getValidatedRuntimeConfig(env);
  if (cfg.aurumEnv !== 'staging' || !cfg.isStaging || cfg.isProduction) {
    throw new Error(
      `[AURUM-STAGING-GUARD] Refused: AURUM_ENV must be 'staging' (got '${cfg.aurumEnv}').`
    );
  }
  if (cfg.databaseDriver !== 'mysql') {
    throw new Error(
      `[AURUM-STAGING-GUARD] Refused: staging inspector requires DATABASE_DRIVER=mysql (got '${cfg.databaseDriver}').`
    );
  }
  if (
    !cfg.mysql.database ||
    isKnownProductionDatabaseName(cfg.mysql.database) ||
    (cfg.mysql.prodDatabase && cfg.mysql.database === cfg.mysql.prodDatabase)
  ) {
    throw new Error(
      `[AURUM-STAGING-GUARD] Refused: unsafe or production database target '${cfg.mysql.database}'.`
    );
  }
  if (!cfg.mysql.stagingAllowlist.includes(cfg.mysql.database)) {
    throw new Error(
      `[AURUM-STAGING-GUARD] Refused: '${cfg.mysql.database}' is not in AURUM_STAGING_DB_ALLOWLIST.`
    );
  }
  return cfg;
}

type SqlToken = { value: string; kind: 'word' | 'symbol' };

function tokenizeReadOnlySql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (/\s/.test(ch)) { i += 1; continue; }

    // Ordinary comments are ignored. MariaDB executable comments are rejected.
    if (ch === '/' && sql[i + 1] === '*') {
      if (sql[i + 2] === '!') {
        throw new Error('[AURUM-READONLY-GUARD] MariaDB executable comments are forbidden.');
      }
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) throw new Error('[AURUM-READONLY-GUARD] Unterminated SQL comment rejected.');
      i = end + 2;
      continue;
    }
    if (ch === '#' || (ch === '-' && sql[i + 1] === '-' && (i + 2 >= sql.length || /\s/.test(sql[i + 2])))) {
      while (i < sql.length && sql[i] !== '\n' && sql[i] !== '\r') i += 1;
      continue;
    }

    // Quoted strings and identifiers are opaque. Delimiters are doubled to escape themselves.
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i += 1;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { i += 2; continue; }
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) throw new Error('[AURUM-READONLY-GUARD] Unterminated quoted SQL value rejected.');
      tokens.push({ value: '<quoted>', kind: 'symbol' });
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      const begin = i++;
      while (i < sql.length && /[A-Za-z0-9_$]/.test(sql[i])) i += 1;
      tokens.push({ value: sql.slice(begin, i).toUpperCase(), kind: 'word' });
      continue;
    }

    if (ch === ';') {
      tokens.push({ value: ';', kind: 'symbol' });
      i += 1;
      continue;
    }
    if (ch === '@') {
      tokens.push({ value: '@', kind: 'symbol' });
      i += sql[i + 1] === '@' ? 2 : 1;
      continue;
    }
    tokens.push({ value: ch, kind: 'symbol' });
    i += 1;
  }
  return tokens;
}

/**
 * Validates one read-only SQL statement. This is deliberately conservative:
 * ambiguous syntax and database-specific executable comments fail closed.
 */
export function assertReadOnlySql(sql: string): void {
  const raw = String(sql ?? '').trim();
  if (!raw) throw new Error('[AURUM-READONLY-GUARD] Empty SQL query rejected.');

  const tokens = tokenizeReadOnlySql(raw);
  if (!tokens.length) throw new Error('[AURUM-READONLY-GUARD] Empty SQL query rejected.');

  const semicolons = tokens.filter((token) => token.value === ';').length;
  if (semicolons > 1 || (semicolons === 1 && tokens[tokens.length - 1].value !== ';')) {
    throw new Error('[AURUM-READONLY-GUARD] Multi-statement SQL rejected in read-only inspector.');
  }
  const statement = semicolons ? tokens.slice(0, -1) : tokens;
  if (!statement.length) throw new Error('[AURUM-READONLY-GUARD] Empty SQL query rejected.');

  const first = statement[0].value;
  const allowed = ['SELECT', 'WITH', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN'];
  if (!allowed.includes(first)) {
    throw new Error(`[AURUM-READONLY-GUARD] Only SELECT/WITH/SHOW/DESCRIBE/EXPLAIN queries are allowed (got: ${first}).`);
  }

  const words = statement.filter((token) => token.kind === 'word').map((token) => token.value);
  if (first === 'WITH' && !words.includes('SELECT')) {
    throw new Error('[AURUM-READONLY-GUARD] WITH queries must terminate in SELECT.');
  }
  if (first === 'EXPLAIN' && !['SELECT', 'WITH', 'SHOW', 'DESCRIBE', 'DESC'].includes(statement[1]?.value || '')) {
    throw new Error('[AURUM-READONLY-GUARD] EXPLAIN is allowed only for read-only statements.');
  }

  const forbidden = new Set([
    'INSERT', 'UPDATE', 'DELETE', 'DROP', 'TRUNCATE', 'ALTER', 'CREATE',
    'RENAME', 'GRANT', 'REVOKE', 'LOCK', 'UNLOCK', 'CALL', 'DO',
    'HANDLER', 'LOAD', 'MERGE', 'SET', 'REPLACE',
  ]);
  for (let index = 0; index < statement.length; index += 1) {
    const token = statement[index];
    if (token.kind !== 'word') continue;
    if (token.value === 'REPLACE' && statement[index + 1]?.value === '(') continue;
    if (forbidden.has(token.value)) {
      // SHOW CREATE is a metadata read, not a CREATE statement.
      if (first === 'SHOW' && token.value === 'CREATE') continue;
      // Defer FOR UPDATE and LOCK IN SHARE MODE to the dedicated row-locking guard below.
      if (token.value === 'UPDATE' && statement[index - 1]?.value === 'FOR') continue;
      if (
        token.value === 'LOCK' &&
        statement[index + 1]?.value === 'IN' &&
        statement[index + 2]?.value === 'SHARE'
      ) {
        continue;
      }
      throw new Error('[AURUM-READONLY-GUARD] Forbidden write/DDL keyword detected in read-only SQL.');
    }
  }

  for (let index = 0; index < statement.length; index += 1) {
    const current = statement[index]?.value;
    const next = statement[index + 1]?.value;
    const after = statement[index + 2]?.value;
    if (current === 'INTO') {
      throw new Error('[AURUM-READONLY-GUARD] SELECT INTO and file-writing clauses are forbidden.');
    }
    if (current === '@') throw new Error('[AURUM-READONLY-GUARD] SQL user/system variables are forbidden.');
    if (current === 'FOR' && ['UPDATE', 'SHARE'].includes(next || '')) {
      throw new Error('[AURUM-READONLY-GUARD] Row-locking SELECT clauses are forbidden.');
    }
    if (current === 'LOCK' && next === 'IN' && after === 'SHARE') {
      throw new Error('[AURUM-READONLY-GUARD] Row-locking SELECT clauses are forbidden.');
    }
    if (current === 'NOWAIT' || (current === 'SKIP' && next === 'LOCKED')) {
      throw new Error('[AURUM-READONLY-GUARD] Row-locking SELECT clauses are forbidden.');
    }
    if (['SLEEP', 'BENCHMARK', 'GET_LOCK', 'RELEASE_LOCK', 'LOAD_FILE'].includes(current) && next === '(') {
      throw new Error('[AURUM-READONLY-GUARD] Side-effect or file-access functions are forbidden.');
    }
  }
}
