/**
 * AURUM — Shared Safe MariaDB 11.4.13 Test Configuration, cPanel Policy & Cleanup Verification
 *
 * Used identically by BOTH:
 *   - scripts/verifyMariadb025Hardening.ts
 *   - src/server/tests.ts (TEST-163)
 *
 * Enforces fail-closed protection for:
 *   - Runtime environments (refuses production and staging)
 *   - Host allowlist (loopback + explicit non-prod allowlist)
 *   - Database usernames (rejects privileged/prod/staging users; allows cPanel-prefixed
 *     users ONLY when the suffix matches an explicitly approved test-user convention)
 *   - Explicit non-silent verification modes:
 *       Mode A: LOCAL_DISPOSABLE (creates and drops 3 isolated disposable DBs)
 *       Mode B: PREPROVISIONED_CPANEL (uses 3 distinct, pre-created, empty dedicated test DBs;
 *               never drops the DBs; cleans up only verifier-created objects)
 */

export type MariaDbVerificationMode = 'LOCAL_DISPOSABLE' | 'PREPROVISIONED_CPANEL';

export type MariaDbVerifierStatus = 'PASSED' | 'FAILED' | 'BLOCKED' | 'NOT_EXECUTED';

export interface MariaDbPreProvisionedDatabases {
  fresh: string;
  upgrade: string;
  interrupt: string;
}

export interface ResolvedMariaDbVerificationConfig {
  mode: MariaDbVerificationMode;
  modeLabel: string;
  host: string;
  port: number;
  user: string;
  password: string;
  isCpanelPrefixedUser: boolean;
  databases?: MariaDbPreProvisionedDatabases;
}

export interface DisposableMariaDbBasicConfig {
  host: string;
  port: number;
  user: string;
  password: string;
}

export interface DatabaseObjectInventory {
  tables: string[];
  views: string[];
  triggers: string[];
  procedures: string[];
  functions: string[];
  routines: string[];
  events: string[];
  totalObjects: number;
}

export type TrackedObjectKind = 'TABLE' | 'VIEW' | 'TRIGGER' | 'PROCEDURE' | 'FUNCTION' | 'EVENT';

export interface ModeBObjectOwnershipInventory {
  database: string;
  initialInventoryCaptured: boolean;
  initialObjectCount: number;
  ownershipComplete: boolean;
  incompleteReasons: string[];
  tables: string[];
  views: string[];
  triggers: string[];
  procedures: string[];
  functions: string[];
  events: string[];
  totalTrackedObjects: number;
  createdEvents: Array<{ type: TrackedObjectKind; name: string; phase: string }>;
}

export interface ModeBIsolationReport {
  isolated: boolean;
  activeDatabase: string;
  currentUser: string | null;
  approvedDatabases: string[];
  inspectedGrantLinesCount: number;
  inspectedRoles: string[];
  categoriesChecked: string[];
  matchedAllowlistDatabases: string[];
}

export interface ModeBCleanupResult {
  database: string;
  cleanupPassed: boolean;
  ownershipVerified: boolean;
  ownershipComplete: boolean;
  droppedTables: string[];
  droppedViews: string[];
  droppedTriggers: string[];
  droppedProcedures: string[];
  droppedFunctions: string[];
  droppedRoutines: string[];
  droppedEvents: string[];
  droppedObjectsCount: number;
  remainingObjectsCount: number;
  remainingOwnedObjects: DatabaseObjectInventory;
  unexpectedObjectsBeforeCleanup: DatabaseObjectInventory;
  unexpectedObjectsRemaining: DatabaseObjectInventory;
  unexpectedObjectsRemoved: DatabaseObjectInventory;
  sessionStateRestored: boolean;
  databaseStillExists: boolean;
  errors: string[];
}

const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const FORBIDDEN_HOST_PATTERN = /(aparthotel|cpanel|prod|production|live|staging|newsycpt|\*)/i;

const EXACT_FORBIDDEN_USERS = new Set([
  'root',
  'admin',
  'administrator',
  'master',
  'mysql',
  'mariadb',
  'mariadb.sys',
  'debian-sys-maint',
  'cpanel',
  'whm',
  'postgres',
  'sa',
  'dba',
  'sysadmin',
  'superadmin',
  'superuser',
  'operator',
  'owner',
  'aurum',
  'newsycpt',
]);

const FORBIDDEN_USER_SEGMENT_PATTERN =
  /(?:^|[_.\-])(root|admin|administrator|master|mysql|mariadb|superadmin|superuser|super|sysadmin|dba|cpanel|whm|prod|production|live|staging|staged|stage|paid)(?:[_.\-]|\d|$)/i;
const FORBIDDEN_USER_SUBSTRING_PATTERN = /(prod|production|staging|staged|live|paid|root|admin|master|mysql|mariadb)/i;

// Approved test-user suffixes for cPanel-prefixed DB users (<cpanel_acct>_<suffix>)
// e.g. newsycpt_test, newsycpt_test025, newsycpt_aurum_test, newsycpt_verify_025, newsycpt_disposable_1
const APPROVED_CPANEL_TEST_USER_SUFFIX_PATTERN =
  /^(?:aurum_)?(?:test|ci_test|qa_test|m25_test|verify|disposable)(?:_[a-z0-9]+|[0-9]+)*$/i;

// Approved non-cPanel local/CI test usernames (e.g. aurum_test_runner, ci_test_user, test_runner)
const APPROVED_LOCAL_TEST_USER_PATTERN =
  /^(?:aurum_)?(?:test|ci_test|qa_test|m25_test|verify|disposable)(?:_[a-z0-9]+|[0-9]+)*$/i;

const GENERIC_NON_CPANEL_PREFIXES = new Set([
  'aurum',
  'test',
  'ci',
  'qa',
  'local',
  'dev',
  'verify',
  'disposable',
  'm25',
]);

export const FORBIDDEN_DB_NAMES = new Set([
  'newsycpt_paid',
  'newsycpt_julius',
  'newsycpt_paidstaged',
  'aurum_production',
  'aurum_prod',
  'production',
  'staging',
  'aurum_staging',
  'aurum_staged',
  'aurum_stage',
  'aurum_live',
  'aurum',
  'mysql',
  'information_schema',
  'performance_schema',
  'sys',
  'phpmyadmin',
]);

const FORBIDDEN_DB_PATTERN =
  /(newsycpt_paid|newsycpt_julius|paidstaged|prod|production|staging|staged|stage|live|customer|client_live|backup|archive|master|admin|root)/i;

// Mode B pre-provisioned DBs must follow a strict test-only naming convention:
// optional <cpanel_user>_ prefix followed by (aurum_)?(test|m25_test|verify|disposable|qa_test)...
const STRICT_PREPROVISIONED_TEST_DB_PATTERN =
  /^(?:[a-z][a-z0-9]{2,15}_)?(?:aurum_)?(?:test|m25_test|verify|disposable|qa_test)(?:_[a-z0-9]+|[0-9]+)*$/i;

export class MariaDbDisposableConfigError extends Error {
  public readonly exitCode: number;
  public readonly verifierStatus: 'BLOCKED' | 'NOT_EXECUTED' | 'FAILED';

  constructor(
    message: string,
    exitCode: number,
    verifierStatus?: 'BLOCKED' | 'NOT_EXECUTED' | 'FAILED'
  ) {
    super(message);
    this.name = 'MariaDbDisposableConfigError';
    this.exitCode = exitCode;
    this.verifierStatus = verifierStatus ?? (exitCode === 3 ? 'FAILED' : 'BLOCKED');
  }
}

export function isExactMariaDb11413Version(versionString: string): boolean {
  const s = String(versionString || '').trim();
  return /mariadb/i.test(s) && /(?:^|[^\d])11\.4\.13(?:[^\d]|$)/.test(s);
}

export function validateMariaDbTestUsername(
  rawUser: string,
  env: Record<string, string | undefined> = {}
): { valid: boolean; reason?: string; isCpanelPrefixed: boolean } {
  const user = String(rawUser || '').trim();
  if (!user) {
    return { valid: false, reason: 'Database username is empty.', isCpanelPrefixed: false };
  }
  if (user.length > 80 || !/^[a-zA-Z0-9_.\-]+$/.test(user)) {
    return {
      valid: false,
      reason: `Database username '${user}' contains invalid characters or exceeds length limits.`,
      isCpanelPrefixed: false,
    };
  }

  const lower = user.toLowerCase();
  if (EXACT_FORBIDDEN_USERS.has(lower)) {
    return {
      valid: false,
      reason: `Refusing privileged or restricted DB user '${user}'.`,
      isCpanelPrefixed: false,
    };
  }

  if (FORBIDDEN_USER_SEGMENT_PATTERN.test(lower) || FORBIDDEN_USER_SUBSTRING_PATTERN.test(lower)) {
    return {
      valid: false,
      reason: `Refusing privileged, production, or staging DB user '${user}'.`,
      isCpanelPrefixed: false,
    };
  }

  const prodUser = String(env.MYSQL_PROD_USER || '').trim().toLowerCase();
  if (prodUser && lower === prodUser) {
    return {
      valid: false,
      reason: `Refusing DB user '${user}' matching MYSQL_PROD_USER.`,
      isCpanelPrefixed: false,
    };
  }

  const configuredCpanelAcct = String(env.AURUM_CPANEL_USER || env.CPANEL_USER || '').trim().toLowerCase();
  const underscoreIdx = lower.indexOf('_');
  if (underscoreIdx > 0) {
    const prefix = lower.slice(0, underscoreIdx);
    const suffix = lower.slice(underscoreIdx + 1);
    const isKnownCpanelPrefix =
      prefix === 'newsycpt' ||
      (configuredCpanelAcct !== '' && prefix === configuredCpanelAcct) ||
      !GENERIC_NON_CPANEL_PREFIXES.has(prefix);

    if (isKnownCpanelPrefix) {
      if (!/^[a-z][a-z0-9]{2,15}$/.test(prefix)) {
        return {
          valid: false,
          reason: `Invalid cPanel username prefix in '${user}'.`,
          isCpanelPrefixed: true,
        };
      }
      if (!suffix || !APPROVED_CPANEL_TEST_USER_SUFFIX_PATTERN.test(suffix)) {
        return {
          valid: false,
          reason: `Refusing cPanel-prefixed DB user '${user}': suffix '${suffix || ''}' does not match approved test-user convention (<cpanel>_test, <cpanel>_test_<suffix>, <cpanel>_aurum_test_<suffix>, <cpanel>_verify_<suffix>, <cpanel>_disposable_<suffix>, <cpanel>_m25_test_<suffix>).`,
          isCpanelPrefixed: true,
        };
      }
      return { valid: true, isCpanelPrefixed: true };
    }
  }

  // Non-cPanel prefixed username must still match an explicit test-user convention
  if (!APPROVED_LOCAL_TEST_USER_PATTERN.test(lower)) {
    return {
      valid: false,
      reason: `Refusing non-test DB user '${user}': username must follow an explicit test-user naming convention (e.g. aurum_test_runner, newsycpt_test025).`,
      isCpanelPrefixed: false,
    };
  }

  return { valid: true, isCpanelPrefixed: false };
}

export function validatePreProvisionedTestDbName(
  rawDbName: string,
  env: Record<string, string | undefined> = {}
): { valid: boolean; reason?: string } {
  const dbName = String(rawDbName || '').trim();
  if (!dbName) {
    return { valid: false, reason: 'Database name is empty.' };
  }
  if (dbName.length > 64 || !/^[a-zA-Z0-9_]+$/.test(dbName)) {
    return {
      valid: false,
      reason: `Invalid MariaDB identifier '${dbName}'. Only alphanumeric and underscore characters (<= 64 chars) are permitted.`,
    };
  }

  const lower = dbName.toLowerCase();
  const dynamicProtected = new Set<string>(FORBIDDEN_DB_NAMES);
  for (const key of ['MYSQL_DATABASE', 'MYSQL_PROD_DATABASE', 'MYSQL_STAGING_DATABASE']) {
    const val = String(env[key] || '').trim().toLowerCase();
    if (val) dynamicProtected.add(val);
  }
  for (const part of String(env.AURUM_STAGING_DB_ALLOWLIST || '').split(/[;,]/)) {
    const clean = part.trim().toLowerCase();
    if (clean) dynamicProtected.add(clean);
  }

  if (dynamicProtected.has(lower) || FORBIDDEN_DB_PATTERN.test(lower)) {
    return {
      valid: false,
      reason: `Refusing production, staging, live, or protected operational database name '${dbName}'.`,
    };
  }

  if (!STRICT_PREPROVISIONED_TEST_DB_PATTERN.test(lower)) {
    return {
      valid: false,
      reason: `Refusing database '${dbName}': pre-provisioned Mode B database names must match strict test-only naming convention (e.g. newsycpt_test_fresh, aurum_test_upgrade).`,
    };
  }

  return { valid: true };
}

function normalizeModeToken(raw: string | undefined): MariaDbVerificationMode | null {
  const clean = String(raw || '').trim().toLowerCase();
  if (!clean) return null;
  if (clean === 'local-disposable' || clean === 'local_disposable' || clean === 'disposable') {
    return 'LOCAL_DISPOSABLE';
  }
  if (
    clean === 'preprovisioned' ||
    clean === 'pre-provisioned' ||
    clean === 'pre_provisioned' ||
    clean === 'cpanel-preprovisioned' ||
    clean === 'preprovisioned_cpanel'
  ) {
    return 'PREPROVISIONED_CPANEL';
  }
  throw new MariaDbDisposableConfigError(
    `[MARIADB-025-BLOCKED] Invalid verification mode '${raw}'. Expected 'local-disposable' or 'preprovisioned'.`,
    2,
    'BLOCKED'
  );
}

export function resolveMariaDbVerificationConfig(
  argv: string[],
  env: Record<string, string | undefined> = process.env
): ResolvedMariaDbVerificationConfig {
  const modeArg = argv.find((a) => a.startsWith('--mode='));
  const cliMode = modeArg ? normalizeModeToken(modeArg.slice('--mode='.length)) : null;
  const envMode = normalizeModeToken(env.AURUM_MARIADB_TEST_MODE || env.MARIADB_TEST_MODE);

  if (cliMode && envMode && cliMode !== envMode) {
    throw new MariaDbDisposableConfigError(
      `[MARIADB-025-ABORT] Conflicting mode flags: CLI --mode=${cliMode} vs env AURUM_MARIADB_TEST_MODE=${envMode}.`,
      3,
      'FAILED'
    );
  }

  const hasConfirmDisposable = argv.includes('--confirm-disposable');
  const hasConfirmPreprovisioned =
    argv.includes('--confirm-preprovisioned-test-dbs') ||
    argv.includes('--confirm-preprovisioned');

  if (hasConfirmDisposable && hasConfirmPreprovisioned) {
    throw new MariaDbDisposableConfigError(
      '[MARIADB-025-ABORT] Conflicting confirmation flags: cannot combine --confirm-disposable with --confirm-preprovisioned-test-dbs.',
      3,
      'FAILED'
    );
  }

  const dbFresh = String(env.AURUM_MARIADB_TEST_DB_FRESH || env.MARIADB_TEST_DB_FRESH || '').trim();
  const dbUpgrade = String(env.AURUM_MARIADB_TEST_DB_UPGRADE || env.MARIADB_TEST_DB_UPGRADE || '').trim();
  const dbInterrupt = String(env.AURUM_MARIADB_TEST_DB_INTERRUPT || env.MARIADB_TEST_DB_INTERRUPT || '').trim();
  const anyPreProvisionedDbSet = Boolean(dbFresh || dbUpgrade || dbInterrupt);

  let resolvedMode: MariaDbVerificationMode | null = cliMode || envMode;

  if (!resolvedMode) {
    if (hasConfirmDisposable && !hasConfirmPreprovisioned) {
      resolvedMode = 'LOCAL_DISPOSABLE';
    } else if (hasConfirmPreprovisioned && !hasConfirmDisposable) {
      resolvedMode = 'PREPROVISIONED_CPANEL';
    }
  }

  if (resolvedMode === 'LOCAL_DISPOSABLE' && hasConfirmPreprovisioned) {
    throw new MariaDbDisposableConfigError(
      '[MARIADB-025-ABORT] Mode conflict: local-disposable mode cannot be combined with --confirm-preprovisioned-test-dbs.',
      3,
      'FAILED'
    );
  }
  if (resolvedMode === 'PREPROVISIONED_CPANEL' && hasConfirmDisposable) {
    throw new MariaDbDisposableConfigError(
      '[MARIADB-025-ABORT] Mode conflict: preprovisioned mode cannot be combined with --confirm-disposable.',
      3,
      'FAILED'
    );
  }

  if (!resolvedMode) {
    if (anyPreProvisionedDbSet) {
      throw new MariaDbDisposableConfigError(
        '[MARIADB-025-BLOCKED] Pre-provisioned database variables detected without explicit Mode B selection (--mode=preprovisioned --confirm-preprovisioned-test-dbs). Refusing to silently switch modes.',
        2,
        'BLOCKED'
      );
    }
    throw new MariaDbDisposableConfigError(
      '[MARIADB-025-BLOCKED] Refusing to run without explicit mode confirmation: pass --confirm-disposable (Mode A) or --mode=preprovisioned --confirm-preprovisioned-test-dbs (Mode B).',
      2,
      'BLOCKED'
    );
  }

  if (resolvedMode === 'LOCAL_DISPOSABLE') {
    if (!hasConfirmDisposable) {
      throw new MariaDbDisposableConfigError(
        '[MARIADB-025-BLOCKED] Refusing to run Mode A (local-disposable) without --confirm-disposable flag.',
        2,
        'BLOCKED'
      );
    }
    if (anyPreProvisionedDbSet) {
      throw new MariaDbDisposableConfigError(
        '[MARIADB-025-ABORT] Mode A (local-disposable) refuses to execute while AURUM_MARIADB_TEST_DB_FRESH/UPGRADE/INTERRUPT are set. Refusing silent mode switch; either unset those variables or explicitly select Mode B (--mode=preprovisioned --confirm-preprovisioned-test-dbs).',
        3,
        'FAILED'
      );
    }
  } else {
    if (!hasConfirmPreprovisioned) {
      throw new MariaDbDisposableConfigError(
        '[MARIADB-025-BLOCKED] Refusing to run Mode B (preprovisioned cPanel test DBs) without --confirm-preprovisioned-test-dbs confirmation.',
        2,
        'BLOCKED'
      );
    }
  }

  // Protected runtime check (always fail closed)
  const aurumEnv = String(env.AURUM_ENV || '').trim().toLowerCase();
  const nodeEnv = String(env.NODE_ENV || '').trim().toLowerCase();
  if (aurumEnv === 'production' || aurumEnv === 'staging' || nodeEnv === 'production' || nodeEnv === 'staging') {
    throw new MariaDbDisposableConfigError(
      `[MARIADB-025-ABORT] Refusing protected runtime environment (AURUM_ENV=${aurumEnv || 'unset'}, NODE_ENV=${nodeEnv || 'unset'}).`,
      3,
      'FAILED'
    );
  }

  const host = String(env.AURUM_MARIADB_TEST_HOST || env.MARIADB_TEST_HOST || '').trim();
  const rawPort = String(env.AURUM_MARIADB_TEST_PORT || env.MARIADB_TEST_PORT || '3306').trim();
  const user = String(env.AURUM_MARIADB_TEST_USER || env.MARIADB_TEST_USER || '').trim();
  const password = String(env.AURUM_MARIADB_TEST_PASSWORD ?? env.MARIADB_TEST_PASSWORD ?? '');

  if (!host || !user || !password) {
    throw new MariaDbDisposableConfigError(
      '[MARIADB-025-BLOCKED] Missing disposable MariaDB test credentials (set AURUM_MARIADB_TEST_HOST, AURUM_MARIADB_TEST_PORT, AURUM_MARIADB_TEST_USER, AURUM_MARIADB_TEST_PASSWORD).',
      2,
      'NOT_EXECUTED'
    );
  }

  const port = Number.parseInt(rawPort, 10);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535 || String(port) !== rawPort) {
    throw new MariaDbDisposableConfigError(`[MARIADB-025-BLOCKED] Invalid port '${rawPort}'.`, 2, 'BLOCKED');
  }

  const allowedHosts = new Set(ALLOWED_HOSTS);
  const extraHosts = String(env.AURUM_MARIADB_TEST_ALLOWED_HOSTS || env.MARIADB_TEST_ALLOWED_HOSTS || '').trim();
  if (extraHosts) {
    for (const h of extraHosts.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (FORBIDDEN_HOST_PATTERN.test(h)) {
        throw new MariaDbDisposableConfigError(`[MARIADB-025-ABORT] Rejected unsafe host '${h}'.`, 3, 'FAILED');
      }
      allowedHosts.add(h);
    }
  }

  if (FORBIDDEN_HOST_PATTERN.test(host) || !allowedHosts.has(host)) {
    throw new MariaDbDisposableConfigError(`[MARIADB-025-ABORT] Refusing unapproved host '${host}'.`, 3, 'FAILED');
  }

  const userValidation = validateMariaDbTestUsername(user, env);
  if (!userValidation.valid) {
    throw new MariaDbDisposableConfigError(
      `[MARIADB-025-ABORT] ${userValidation.reason}`,
      3,
      'FAILED'
    );
  }

  for (const envKey of ['MYSQL_DATABASE', 'AURUM_MARIADB_TEST_DATABASE', 'MARIADB_TEST_DATABASE']) {
    const dbVal = String(env[envKey] || '').trim().toLowerCase();
    if (!dbVal) continue;
    if (FORBIDDEN_DB_NAMES.has(dbVal) || FORBIDDEN_DB_PATTERN.test(dbVal)) {
      throw new MariaDbDisposableConfigError(
        `[MARIADB-025-ABORT] Refusing shell environment targeting restricted schema '${dbVal}' via ${envKey}.`,
        3,
        'FAILED'
      );
    }
  }

  if (resolvedMode === 'PREPROVISIONED_CPANEL') {
    if (!dbFresh || !dbUpgrade || !dbInterrupt) {
      throw new MariaDbDisposableConfigError(
        '[MARIADB-025-BLOCKED] Mode B (preprovisioned cPanel test DBs) requires all three distinct database variables: AURUM_MARIADB_TEST_DB_FRESH, AURUM_MARIADB_TEST_DB_UPGRADE, AURUM_MARIADB_TEST_DB_INTERRUPT.',
        2,
        'BLOCKED'
      );
    }

    const distinctCheck = new Set([dbFresh.toLowerCase(), dbUpgrade.toLowerCase(), dbInterrupt.toLowerCase()]);
    if (distinctCheck.size !== 3) {
      throw new MariaDbDisposableConfigError(
        `[MARIADB-025-ABORT] Mode B requires 3 strictly distinct test databases (fresh='${dbFresh}', upgrade='${dbUpgrade}', interrupt='${dbInterrupt}').`,
        3,
        'FAILED'
      );
    }

    for (const [label, candidate] of [
      ['fresh-install', dbFresh],
      ['upgrade', dbUpgrade],
      ['interrupted-recovery', dbInterrupt],
    ] as const) {
      const check = validatePreProvisionedTestDbName(candidate, env);
      if (!check.valid) {
        throw new MariaDbDisposableConfigError(
          `[MARIADB-025-ABORT] Invalid Mode B ${label} database: ${check.reason}`,
          3,
          'FAILED'
        );
      }
    }

    return {
      mode: 'PREPROVISIONED_CPANEL',
      modeLabel: 'Mode B — Pre-provisioned cPanel test databases',
      host,
      port,
      user,
      password,
      isCpanelPrefixedUser: userValidation.isCpanelPrefixed,
      databases: {
        fresh: dbFresh,
        upgrade: dbUpgrade,
        interrupt: dbInterrupt,
      },
    };
  }

  return {
    mode: 'LOCAL_DISPOSABLE',
    modeLabel: 'Mode A — Local disposable databases',
    host,
    port,
    user,
    password,
    isCpanelPrefixedUser: userValidation.isCpanelPrefixed,
  };
}

export function validateDisposableMariaDbConfig(
  argv: string[],
  env: Record<string, string | undefined> = process.env
): DisposableMariaDbBasicConfig {
  const resolved = resolveMariaDbVerificationConfig(argv, env);
  return {
    host: resolved.host,
    port: resolved.port,
    user: resolved.user,
    password: resolved.password,
  };
}

export interface SqlQueryable {
  query(sql: string, params?: any[]): Promise<[any, any] | any>;
}

function extractRows(queryResult: any): any[] {
  if (Array.isArray(queryResult) && Array.isArray(queryResult[0])) {
    return queryResult[0];
  }
  return Array.isArray(queryResult) ? queryResult : [];
}

function assertSafeIdentifier(name: string, label: string): void {
  if (!/^[a-zA-Z0-9_]+$/.test(name) || name.length > 64) {
    throw new Error(`[MARIADB-025-ABORT] Unsafe ${label} identifier '${name}'.`);
  }
}

export async function inspectDatabaseObjects(
  conn: SqlQueryable,
  dbName: string
): Promise<DatabaseObjectInventory> {
  assertSafeIdentifier(dbName, 'database');

  const tblRes = await conn.query(
    `SELECT TABLE_NAME, TABLE_TYPE
     FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = ?
     ORDER BY TABLE_NAME`,
    [dbName]
  );
  const tblRows = extractRows(tblRes);
  const tables: string[] = [];
  const views: string[] = [];
  for (const r of tblRows) {
    const name = String(r.TABLE_NAME || '');
    const type = String(r.TABLE_TYPE || '').toUpperCase();
    if (type.includes('VIEW')) views.push(name);
    else if (name) tables.push(name);
  }

  const trigRes = await conn.query(
    `SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY TRIGGER_NAME`,
    [dbName]
  );
  const triggers = extractRows(trigRes).map((r) => String(r.TRIGGER_NAME || '')).filter(Boolean);

  const routRes = await conn.query(
    `SELECT ROUTINE_NAME, ROUTINE_TYPE FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_NAME`,
    [dbName]
  );
  const procedures: string[] = [];
  const functions: string[] = [];
  const routines: string[] = [];
  for (const r of extractRows(routRes)) {
    const rName = String(r.ROUTINE_NAME || '').trim();
    if (!rName) continue;
    const rType = String(r.ROUTINE_TYPE || 'PROCEDURE').toUpperCase();
    if (rType === 'FUNCTION') {
      functions.push(rName);
      routines.push(`FUNCTION:${rName}`);
    } else {
      procedures.push(rName);
      routines.push(`PROCEDURE:${rName}`);
    }
  }

  const evtRes = await conn.query(
    `SELECT EVENT_NAME FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ? ORDER BY EVENT_NAME`,
    [dbName]
  );
  const events = extractRows(evtRes).map((r) => String(r.EVENT_NAME || '')).filter(Boolean);

  return {
    tables,
    views,
    triggers,
    procedures,
    functions,
    routines,
    events,
    totalObjects: tables.length + views.length + triggers.length + procedures.length + functions.length + events.length,
  };
}

function emptyInventory(): DatabaseObjectInventory {
  return {
    tables: [],
    views: [],
    triggers: [],
    procedures: [],
    functions: [],
    routines: [],
    events: [],
    totalObjects: 0,
  };
}

function stripLeadingSqlComments(sql: string): string {
  let s = String(sql || '').trim();
  while (s.length > 0) {
    if (s.startsWith('--')) {
      const nl = s.indexOf('\n');
      s = nl >= 0 ? s.slice(nl + 1).trimStart() : '';
      continue;
    }
    if (s.startsWith('/*')) {
      const end = s.indexOf('*/');
      s = end >= 0 ? s.slice(end + 2).trimStart() : '';
      continue;
    }
    break;
  }
  return s.trim();
}

export class ModeBOwnershipTracker {
  public readonly database: string;
  private readonly initialCaptured: boolean;
  private readonly initialCount: number;
  private complete: boolean;
  private readonly reasons: string[] = [];
  private readonly tables = new Map<string, string>();
  private readonly views = new Map<string, string>();
  private readonly triggers = new Map<string, string>();
  private readonly procedures = new Map<string, string>();
  private readonly functions = new Map<string, string>();
  private readonly events = new Map<string, string>();
  private readonly createdEvents: Array<{ type: TrackedObjectKind; name: string; phase: string }> = [];

  constructor(dbName: string, initialInventory: DatabaseObjectInventory) {
    assertSafeIdentifier(dbName, 'database');
    this.database = dbName;
    this.initialCaptured = Boolean(initialInventory);
    this.initialCount = Number(initialInventory?.totalObjects ?? -1);
    if (!this.initialCaptured || this.initialCount !== 0) {
      this.complete = false;
      this.reasons.push(
        `Initial empty database inventory not verified for '${dbName}' (totalObjects=${this.initialCount}).`
      );
    } else {
      this.complete = true;
    }
  }

  public markIncomplete(reason: string): void {
    this.complete = false;
    if (reason && !this.reasons.includes(reason)) {
      this.reasons.push(reason);
    }
  }

  public registerOwnedObject(type: TrackedObjectKind, rawName: string, phase: string): void {
    const name = String(rawName || '').trim();
    assertSafeIdentifier(name, type.toLowerCase());
    const key = name.toLowerCase();
    const targetMap =
      type === 'TABLE'
        ? this.tables
        : type === 'VIEW'
          ? this.views
          : type === 'TRIGGER'
            ? this.triggers
            : type === 'PROCEDURE'
              ? this.procedures
              : type === 'FUNCTION'
                ? this.functions
                : this.events;
    if (!targetMap.has(key)) {
      targetMap.set(key, name);
      this.createdEvents.push({ type, name, phase });
    }
  }

  public recordExecutedDdl(sql: string, phase: string): void {
    const clean = stripLeadingSqlComments(sql);
    if (!clean) return;
    if (!/^CREATE\b/i.test(clean)) {
      return;
    }
    if (/^CREATE\s+(?:UNIQUE\s+|FULLTEXT\s+|SPATIAL\s+)?INDEX\b/i.test(clean)) {
      return;
    }

    const definerClause =
      `(?:DEFINER\\s*=\\s*(?:CURRENT_USER(?:\\(\\))?|(?:` +
      "`[^`]+`|'[^']+'|[^\\s@]+)(?:\\s*@\\s*(?:`[^`]+`|'[^']+'|[^\\s]+))?)\\s+)?";
    const patterns: Array<{ type: TrackedObjectKind; regex: RegExp }> = [
      {
        type: 'TABLE',
        regex: /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMPORARY\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:`?([a-zA-Z0-9_]+)`?\.)?`?([a-zA-Z0-9_]+)`?(?=[\s(;]|$)/i,
      },
      {
        type: 'VIEW',
        regex: new RegExp(
          `^CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:ALGORITHM\\s*=\\s*\\w+\\s+)?${definerClause}(?:SQL\\s+SECURITY\\s+(?:DEFINER|INVOKER)\\s+)?VIEW\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:` +
            "`?([a-zA-Z0-9_]+)`?\\.)?`?([a-zA-Z0-9_]+)`?(?=[\\s(]|$)",
          'i'
        ),
      },
      {
        type: 'TRIGGER',
        regex: new RegExp(
          `^CREATE\\s+(?:OR\\s+REPLACE\\s+)?${definerClause}TRIGGER\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:` +
            "`?([a-zA-Z0-9_]+)`?\\.)?`?([a-zA-Z0-9_]+)`?(?=\\s|$)",
          'i'
        ),
      },
      {
        type: 'PROCEDURE',
        regex: new RegExp(
          `^CREATE\\s+(?:OR\\s+REPLACE\\s+)?${definerClause}PROCEDURE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:` +
            "`?([a-zA-Z0-9_]+)`?\\.)?`?([a-zA-Z0-9_]+)`?(?=[\\s(]|$)",
          'i'
        ),
      },
      {
        type: 'FUNCTION',
        regex: new RegExp(
          `^CREATE\\s+(?:OR\\s+REPLACE\\s+)?${definerClause}(?:AGGREGATE\\s+)?FUNCTION\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:` +
            "`?([a-zA-Z0-9_]+)`?\\.)?`?([a-zA-Z0-9_]+)`?(?=[\\s(]|$)",
          'i'
        ),
      },
      {
        type: 'EVENT',
        regex: new RegExp(
          `^CREATE\\s+(?:OR\\s+REPLACE\\s+)?${definerClause}EVENT\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:` +
            "`?([a-zA-Z0-9_]+)`?\\.)?`?([a-zA-Z0-9_]+)`?(?=\\s|$)",
          'i'
        ),
      },
    ];

    for (const { type, regex } of patterns) {
      const m = regex.exec(clean);
      if (m) {
        const schemaQual = m[1] ? String(m[1]).trim() : '';
        const objName = String(m[2] || '').trim();
        if (schemaQual && schemaQual.toLowerCase() !== this.database.toLowerCase()) {
          this.markIncomplete(
            `Verifier DDL in phase '${phase}' targeted unexpected schema '${schemaQual}.${objName}' outside '${this.database}'.`
          );
          return;
        }
        this.registerOwnedObject(type, objName, phase);
        return;
      }
    }

    this.markIncomplete(
      `Unrecognized CREATE DDL statement executed in phase '${phase}'; failing ownership tracking closed.`
    );
  }

  public hasOwnedObject(type: TrackedObjectKind, name: string): boolean {
    const key = String(name || '').trim().toLowerCase();
    if (type === 'TABLE') return this.tables.has(key);
    if (type === 'VIEW') return this.views.has(key);
    if (type === 'TRIGGER') return this.triggers.has(key);
    if (type === 'PROCEDURE') return this.procedures.has(key);
    if (type === 'FUNCTION') return this.functions.has(key);
    return this.events.has(key);
  }

  public toInventory(): ModeBObjectOwnershipInventory {
    const tables = [...this.tables.values()];
    const views = [...this.views.values()];
    const triggers = [...this.triggers.values()];
    const procedures = [...this.procedures.values()];
    const functions = [...this.functions.values()];
    const events = [...this.events.values()];
    return {
      database: this.database,
      initialInventoryCaptured: this.initialCaptured,
      initialObjectCount: this.initialCount,
      ownershipComplete: this.complete,
      incompleteReasons: [...this.reasons],
      tables,
      views,
      triggers,
      procedures,
      functions,
      events,
      totalTrackedObjects:
        tables.length + views.length + triggers.length + procedures.length + functions.length + events.length,
      createdEvents: this.createdEvents.map((e) => ({ ...e })),
    };
  }
}

export function createModeBOwnershipTracker(
  dbName: string,
  initialInventory: DatabaseObjectInventory
): ModeBOwnershipTracker {
  return new ModeBOwnershipTracker(dbName, initialInventory);
}

function sanitizeGrantText(rawGrant: string): string {
  return String(rawGrant || '')
    .replace(/\bIDENTIFIED\s+BY\s+PASSWORD\s+'(?:[^'\\]|\\.)*'/gi, "IDENTIFIED BY PASSWORD '[REDACTED]'")
    .replace(/\bIDENTIFIED\s+BY\s+'(?:[^'\\]|\\.)*'/gi, "IDENTIFIED BY '[REDACTED]'")
    .replace(/\bIDENTIFIED\s+VIA\s+[^\n]+/gi, 'IDENTIFIED VIA [REDACTED]');
}

function resolveModeBAllowlistSet(
  env: Record<string, string | undefined>,
  allowedDatabases?: Set<string> | MariaDbPreProvisionedDatabases
): { set: Set<string>; list: string[] } {
  let rawCandidates: string[] = [];
  if (allowedDatabases instanceof Set) {
    rawCandidates = [...allowedDatabases].map((s) => String(s || '').trim()).filter(Boolean);
  } else if (allowedDatabases && typeof allowedDatabases === 'object') {
    rawCandidates = [allowedDatabases.fresh, allowedDatabases.upgrade, allowedDatabases.interrupt]
      .map((s) => String(s || '').trim())
      .filter(Boolean);
  } else {
    const fresh = String(env.AURUM_MARIADB_TEST_DB_FRESH || env.MARIADB_TEST_DB_FRESH || '').trim();
    const upgrade = String(env.AURUM_MARIADB_TEST_DB_UPGRADE || env.MARIADB_TEST_DB_UPGRADE || '').trim();
    const interrupt = String(env.AURUM_MARIADB_TEST_DB_INTERRUPT || env.MARIADB_TEST_DB_INTERRUPT || '').trim();
    rawCandidates = [fresh, upgrade, interrupt].filter(Boolean);
  }

  const normalized = new Set(rawCandidates.map((d) => d.toLowerCase()));
  if (rawCandidates.length !== 3 || normalized.size !== 3) {
    throw new MariaDbDisposableConfigError(
      '[MARIADB-025-ABORT] Mode B database isolation requires the exact 3 distinct approved test databases (AURUM_MARIADB_TEST_DB_FRESH, AURUM_MARIADB_TEST_DB_UPGRADE, AURUM_MARIADB_TEST_DB_INTERRUPT).',
      3,
      'FAILED'
    );
  }

  for (const candidate of rawCandidates) {
    const check = validatePreProvisionedTestDbName(candidate, env);
    if (!check.valid) {
      throw new MariaDbDisposableConfigError(
        `[MARIADB-025-ABORT] Approved Mode B allowlist entry rejected: ${check.reason}`,
        3,
        'FAILED'
      );
    }
  }

  return { set: normalized, list: rawCandidates };
}

function parseRoleNamesFromRoleGrantLine(grantLine: string): string[] | null {
  // Matches: GRANT `role_a`, `role_b` TO `user`@`host` [WITH ADMIN OPTION]
  const m = /^GRANT\s+(.+?)\s+TO\s+/i.exec(grantLine);
  if (!m) return null;
  if (/\s+ON\s+/i.test(m[1])) return null;
  const parts = m[1]
    .split(',')
    .map((p) => p.trim().replace(/^[`']|[`']$/g, ''))
    .filter(Boolean);
  return parts.length > 0 ? parts : null;
}

export interface ParsedMariaDbSchemaPattern {
  raw: string;
  hasWildcard: boolean;
  hasPercentWildcard: boolean;
  hasWildcardUnderscore: boolean;
  hasOtherWildcard: boolean;
  hasEscapedLiteralUnderscore: boolean;
  hasTrailingOrDanglingEscape: boolean;
  hasUnsafeLiteralChars: boolean;
  hasUnescapedUnderscore: boolean;
  normalized: string;
}

/**
 * Character-by-character parser for MariaDB/MySQL schema grant patterns (`ON <pattern>.*`
 * and `information_schema.SCHEMA_PRIVILEGES.TABLE_SCHEMA`).
 *
 * In MariaDB ACL LIKE matching (`wild_compare`):
 *   - `\_` is a literal `_` (exact database character)
 *   - `\\` is a literal `\`, so `\\_` is literal `\` followed by an UNESCAPED wildcard `_`
 *   - `_` (unescaped) matches ANY single character (including unrelated schemas)
 *   - `%` (unescaped) matches ZERO or more arbitrary characters (including future schemas)
 */
export function parseMariaDbSchemaPattern(rawSchema: string): ParsedMariaDbSchemaPattern {
  const s = String(rawSchema || '').trim();
  let hasPercentWildcard = false;
  let hasWildcardUnderscore = false;
  let hasOtherWildcard = false;
  let hasEscapedLiteralUnderscore = false;
  let hasTrailingOrDanglingEscape = false;
  const literalChars: string[] = [];

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') {
      if (i + 1 >= s.length) {
        hasTrailingOrDanglingEscape = true;
        break;
      }
      const next = s[i + 1];
      if (next === '_') {
        hasEscapedLiteralUnderscore = true;
        literalChars.push('_');
      } else if (next === '%') {
        literalChars.push('%');
      } else if (next === '\\') {
        literalChars.push('\\');
      } else {
        literalChars.push(next);
      }
      i++;
      continue;
    }

    if (ch === '_') {
      hasWildcardUnderscore = true;
      literalChars.push('_');
      continue;
    }
    if (ch === '%') {
      hasPercentWildcard = true;
      literalChars.push('%');
      continue;
    }
    if (ch === '*' || ch === '?') {
      hasOtherWildcard = true;
      literalChars.push(ch);
      continue;
    }
    literalChars.push(ch);
  }

  const normalized = literalChars.join('').toLowerCase();
  const hasUnsafeLiteralChars = normalized.length === 0 || !/^[a-z0-9_]+$/.test(normalized);
  const hasWildcard = hasPercentWildcard || hasWildcardUnderscore || hasOtherWildcard;

  return {
    raw: s,
    hasWildcard,
    hasPercentWildcard,
    hasWildcardUnderscore,
    hasOtherWildcard,
    hasEscapedLiteralUnderscore,
    hasTrailingOrDanglingEscape,
    hasUnsafeLiteralChars,
    hasUnescapedUnderscore: hasWildcardUnderscore,
    normalized,
  };
}

export function unescapeMariaDbSchemaPattern(rawSchema: string): ParsedMariaDbSchemaPattern {
  return parseMariaDbSchemaPattern(rawSchema);
}

export async function assertModeBDatabaseIsolation(
  conn: SqlQueryable,
  dbName: string,
  env: Record<string, string | undefined> = {},
  allowedDatabases?: Set<string> | MariaDbPreProvisionedDatabases
): Promise<ModeBIsolationReport> {
  assertSafeIdentifier(dbName, 'database');
  const { set: approvedSet, list: approvedList } = resolveModeBAllowlistSet(env, allowedDatabases);
  if (!approvedSet.has(dbName.toLowerCase())) {
    throw new MariaDbDisposableConfigError(
      `[MARIADB-025-ABORT] Connected target database '${dbName}' is not in the approved 3-database Mode B allowlist.`,
      3,
      'FAILED'
    );
  }

  const curRows = extractRows(await conn.query('SELECT DATABASE() AS db_name'));
  const activeDb = String(curRows[0]?.db_name || '').trim();
  if (!activeDb || activeDb.toLowerCase() !== dbName.toLowerCase()) {
    throw new MariaDbDisposableConfigError(
      `[MARIADB-025-ABORT] Connection database mismatch: expected '${dbName}', got '${activeDb || 'NULL'}'. Refusing to operate without proven isolation.`,
      3,
      'FAILED'
    );
  }

  let currentUserLabel: string | null = null;
  let currentRoleRaw = '';
  try {
    const idRows = extractRows(await conn.query('SELECT CURRENT_USER() AS cur_user, CURRENT_ROLE() AS cur_role'));
    if (idRows[0]?.cur_user) currentUserLabel = String(idRows[0].cur_user).trim();
    if (idRows[0]?.cur_role) currentRoleRaw = String(idRows[0].cur_role).trim();
  } catch {
    // Optional metadata query when driver/mock omits scalar select
  }

  let baseGrantRows: any[];
  try {
    baseGrantRows = extractRows(await conn.query('SHOW GRANTS FOR CURRENT_USER()'));
  } catch (err: any) {
    throw new MariaDbDisposableConfigError(
      `[MARIADB-025-BLOCKED] Cannot prove Mode B database isolation (SHOW GRANTS FOR CURRENT_USER() uninspectable: ${sanitizeGrantText(err?.message || err)}). Failing closed.`,
      2,
      'BLOCKED'
    );
  }

  if (!Array.isArray(baseGrantRows) || baseGrantRows.length === 0) {
    throw new MariaDbDisposableConfigError(
      '[MARIADB-025-BLOCKED] Cannot prove Mode B database isolation: SHOW GRANTS FOR CURRENT_USER() returned no rows.',
      2,
      'BLOCKED'
    );
  }

  let effectiveGrantRows: any[] = [];
  try {
    effectiveGrantRows = extractRows(await conn.query('SHOW GRANTS'));
  } catch (err: any) {
    throw new MariaDbDisposableConfigError(
      `[MARIADB-025-BLOCKED] Cannot prove Mode B effective privileges (SHOW GRANTS failed: ${sanitizeGrantText(err?.message || err)}). Failing closed.`,
      2,
      'BLOCKED'
    );
  }

  const categoriesChecked = [
    'GLOBAL_GRANTS',
    'DATABASE_GRANTS',
    'TABLE_GRANTS',
    'COLUMN_GRANTS',
    'ROUTINE_GRANTS',
    'WILDCARD_GRANTS',
    'ROLE_AND_INHERITED_GRANTS',
  ];

  // Inspect information_schema role & privilege metadata if exposed; fail closed if restricted by server
  const discoveredRoles = new Set<string>();
  if (currentRoleRaw && currentRoleRaw.toUpperCase() !== 'NONE' && currentRoleRaw.toUpperCase() !== 'NULL') {
    for (const r of currentRoleRaw.split(',').map((s) => s.trim().replace(/^[`']|[`']$/g, '')).filter(Boolean)) {
      discoveredRoles.add(r);
    }
  }

  try {
    const appRoles = extractRows(
      await conn.query('SELECT ROLE_NAME FROM information_schema.APPLICABLE_ROLES')
    );
    for (const r of appRoles) {
      const rName = String(r.ROLE_NAME || '').trim();
      if (rName) discoveredRoles.add(rName);
    }
  } catch (err: any) {
    throw new MariaDbDisposableConfigError(
      `[MARIADB-025-BLOCKED] cPanel/MariaDB restriction prevents inspecting information_schema.APPLICABLE_ROLES (${sanitizeGrantText(err?.message || err)}). Failing closed.`,
      2,
      'BLOCKED'
    );
  }

  const protectedDbs = new Set<string>(FORBIDDEN_DB_NAMES);
  for (const key of ['MYSQL_DATABASE', 'MYSQL_PROD_DATABASE', 'MYSQL_STAGING_DATABASE']) {
    const val = String(env[key] || '').trim().toLowerCase();
    if (val) protectedDbs.add(val);
  }
  for (const part of String(env.AURUM_STAGING_DB_ALLOWLIST || '').split(/[;,]/)) {
    const clean = part.trim().toLowerCase();
    if (clean) protectedDbs.add(clean);
  }

  for (const metaCheck of [
    {
      category: 'GLOBAL_GRANTS',
      sql: 'SELECT PRIVILEGE_TYPE FROM information_schema.USER_PRIVILEGES',
      validate: (rows: any[]) => {
        for (const r of rows) {
          const p = String(r.PRIVILEGE_TYPE || '').trim().toUpperCase();
          if (p && p !== 'USAGE') {
            throw new MariaDbDisposableConfigError(
              `[MARIADB-025-ABORT] Category GLOBAL_GRANTS: information_schema.USER_PRIVILEGES shows prohibited global privilege '${p}'.`,
              3,
              'FAILED'
            );
          }
        }
      },
    },
    {
      category: 'DATABASE_GRANTS',
      sql: 'SELECT TABLE_SCHEMA, PRIVILEGE_TYPE FROM information_schema.SCHEMA_PRIVILEGES',
      validate: (rows: any[]) => {
        for (const r of rows) {
          const rawSch = String(r.TABLE_SCHEMA || '');
          const parsedSchema = parseMariaDbSchemaPattern(rawSch);
          if (
            parsedSchema.hasWildcard ||
            parsedSchema.hasTrailingOrDanglingEscape ||
            parsedSchema.hasUnsafeLiteralChars
          ) {
            throw new MariaDbDisposableConfigError(
              `[MARIADB-025-ABORT] Category WILDCARD_GRANTS: SCHEMA_PRIVILEGES contains wildcard or ambiguous schema pattern '${rawSch}' (${parsedSchema.hasWildcardUnderscore ? 'unescaped _ wildcard' : parsedSchema.hasPercentWildcard ? '% wildcard' : 'wildcard/ambiguous pattern'}).`,
              3,
              'FAILED'
            );
          }
          if (!approvedSet.has(parsedSchema.normalized)) {
            const isKnownProtected =
              protectedDbs.has(parsedSchema.normalized) || FORBIDDEN_DB_PATTERN.test(parsedSchema.normalized);
            throw new MariaDbDisposableConfigError(
              `[MARIADB-025-ABORT] Category ${isKnownProtected ? 'PROTECTED_DATABASE_GRANT' : 'DATABASE_OUTSIDE_ALLOWLIST'}: SCHEMA_PRIVILEGES grants '${r.PRIVILEGE_TYPE || 'UNKNOWN'}' on unapproved schema '${rawSch}' outside the 3-database allowlist.`,
              3,
              'FAILED'
            );
          }
        }
      },
    },
    {
      category: 'TABLE_GRANTS',
      sql: 'SELECT TABLE_SCHEMA, TABLE_NAME, PRIVILEGE_TYPE FROM information_schema.TABLE_PRIVILEGES',
      validate: (rows: any[]) => {
        if (rows.length > 0) {
          const sample = rows[0];
          throw new MariaDbDisposableConfigError(
            `[MARIADB-025-ABORT] Category TABLE_GRANTS: unexpected table-level privilege '${sample.PRIVILEGE_TYPE || 'UNKNOWN'}' on '${sample.TABLE_SCHEMA}.${sample.TABLE_NAME}'. Mode B allows only schema-level privileges inside the 3 empty test databases.`,
            3,
            'FAILED'
          );
        }
      },
    },
    {
      category: 'COLUMN_GRANTS',
      sql: 'SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, PRIVILEGE_TYPE FROM information_schema.COLUMN_PRIVILEGES',
      validate: (rows: any[]) => {
        if (rows.length > 0) {
          const sample = rows[0];
          throw new MariaDbDisposableConfigError(
            `[MARIADB-025-ABORT] Category COLUMN_GRANTS: unexpected column-level privilege '${sample.PRIVILEGE_TYPE || 'UNKNOWN'}' on '${sample.TABLE_SCHEMA}.${sample.TABLE_NAME}(${sample.COLUMN_NAME})'.`,
            3,
            'FAILED'
          );
        }
      },
    },
  ]) {
    let rows: any[];
    try {
      rows = extractRows(await conn.query(metaCheck.sql));
    } catch (err: any) {
      throw new MariaDbDisposableConfigError(
        `[MARIADB-025-BLOCKED] cPanel/MariaDB restriction prevents inspecting ${metaCheck.category} metadata (${sanitizeGrantText(err?.message || err)}). Failing closed.`,
        2,
        'BLOCKED'
      );
    }
    metaCheck.validate(rows);
  }


  const matchedAllowlistDatabases = new Set<string>();
  const inspectedRoles: string[] = [];
  const visitedRoles = new Set<string>();
  let inspectedGrantLinesCount = 0;

  const inspectGrantLines = async (rows: any[], roleContext: string | null): Promise<void> => {
    const originPrefix = roleContext ? `Category INHERITED_ROLE_GRANTS (role '${roleContext}'): ` : '';
    for (const row of rows) {
      const rawLine = String(Object.values(row || {})[0] || '').trim();
      if (!rawLine) continue;
      inspectedGrantLinesCount++;
      const cleanLine = sanitizeGrantText(rawLine);

      if (/\bWITH\s+GRANT\s+OPTION\b/i.test(cleanLine)) {
        throw new MariaDbDisposableConfigError(
          `[MARIADB-025-ABORT] ${originPrefix}Category GRANT_OPTION: WITH GRANT OPTION is prohibited for Mode B isolation.`,
          3,
          'FAILED'
        );
      }

      // 1. Global grants (*.*)
      const globalMatch = /^GRANT\s+(.+?)\s+ON\s+\*\.\*\s+TO\s+/i.exec(cleanLine);
      if (globalMatch) {
        const privs = globalMatch[1].trim().toUpperCase();
        if (privs !== 'USAGE') {
          throw new MariaDbDisposableConfigError(
            `[MARIADB-025-ABORT] ${originPrefix}Category GLOBAL_GRANTS: user holds prohibited global *.* privilege '${privs}'. Only 'USAGE' is allowed globally.`,
            3,
            'FAILED'
          );
        }
        continue;
      }

      // 2. Proxy grants
      if (/^GRANT\s+PROXY\s+ON\s+/i.test(cleanLine)) {
        throw new MariaDbDisposableConfigError(
          `[MARIADB-025-ABORT] ${originPrefix}Category PROXY_GRANTS: PROXY privileges are prohibited under Mode B isolation.`,
          3,
          'FAILED'
        );
      }

      // 3. Routine-level grants (PROCEDURE / FUNCTION)
      const routineMatch =
        /^GRANT\s+(.+?)\s+ON\s+(PROCEDURE|FUNCTION)\s+(?:`([^`]+)`|([^\s.`]+))\.(?:`([^`]+)`|([^\s.`]+))\s+TO\s+/i.exec(
          cleanLine
        );
      if (routineMatch) {
        const schemaToken = routineMatch[3] || routineMatch[4] || '';
        const routineToken = routineMatch[5] || routineMatch[6] || '';
        throw new MariaDbDisposableConfigError(
          `[MARIADB-025-ABORT] ${originPrefix}Category ROUTINE_GRANTS: unexpected ${routineMatch[2].toUpperCase()} grant '${routineMatch[1].trim()}' on '${schemaToken}.${routineToken}'.`,
          3,
          'FAILED'
        );
      }

      // 4. Database-level grants (schema.*)
      const dbMatch = /^GRANT\s+(.+?)\s+ON\s+(?:`([^`]+)`|([^\s.`]+))\.\*\s+TO\s+/i.exec(cleanLine);
      if (dbMatch) {
        const privs = dbMatch[1].trim();
        if (/\([^)]*\)/.test(privs) || /\bON\b/i.test(privs)) {
          throw new MariaDbDisposableConfigError(
            `[MARIADB-025-BLOCKED] ${originPrefix}Category UNINSPECTABLE_GRANTS: ambiguous database-level grant syntax (${cleanLine}).`,
            2,
            'BLOCKED'
          );
        }
        const rawSchema = dbMatch[2] || dbMatch[3] || '';
        const parsedSchema = parseMariaDbSchemaPattern(rawSchema);
        if (parsedSchema.hasTrailingOrDanglingEscape) {
          throw new MariaDbDisposableConfigError(
            `[MARIADB-025-BLOCKED] ${originPrefix}Category UNINSPECTABLE_GRANTS: malformed or dangling escape in schema pattern '${rawSchema}'.`,
            2,
            'BLOCKED'
          );
        }
        if (parsedSchema.hasWildcard || parsedSchema.hasUnsafeLiteralChars) {
          const reasonDetail = parsedSchema.hasWildcardUnderscore
            ? 'unescaped single-character `_` wildcard (use literal `\\_`) can match schemas outside the exact 3-database allowlist'
            : parsedSchema.hasPercentWildcard
              ? '`%` multi-character wildcard can match future or unrelated schemas'
              : 'wildcard or non-literal schema pattern breaks exact 3-database isolation';
          throw new MariaDbDisposableConfigError(
            `[MARIADB-025-ABORT] ${originPrefix}Category WILDCARD_GRANTS: wildcard database grant '${rawSchema}.*' rejected (${reasonDetail}).`,
            3,
            'FAILED'
          );
        }
        if (!approvedSet.has(parsedSchema.normalized)) {
          const isKnownProtected =
            protectedDbs.has(parsedSchema.normalized) || FORBIDDEN_DB_PATTERN.test(parsedSchema.normalized);
          throw new MariaDbDisposableConfigError(
            `[MARIADB-025-ABORT] ${originPrefix}Category ${isKnownProtected ? 'PROTECTED_DATABASE_GRANT' : 'DATABASE_OUTSIDE_ALLOWLIST'}: user holds privileges on schema '${rawSchema}', which is outside the exact 3-database Mode B allowlist (${approvedList.join(', ')}).`,
            3,
            'FAILED'
          );
        }
        matchedAllowlistDatabases.add(parsedSchema.normalized);
        continue;
      }

      // 5. Table-level or Column-level grants (schema.table where table !== *)
      const tblMatch =
        /^GRANT\s+(.+?)\s+ON\s+(?:`([^`]+)`|([^\s.`]+))\.(?:`([^`]+)`|([^\s.`]+))\s+TO\s+/i.exec(cleanLine);
      if (tblMatch) {
        const privs = tblMatch[1].trim();
        const schemaToken = tblMatch[2] || tblMatch[3] || '';
        const tableToken = tblMatch[4] || tblMatch[5] || '';
        const parsedSchema = parseMariaDbSchemaPattern(schemaToken);
        const hasColumns = /\([^)]+\)/.test(privs);
        const category =
          parsedSchema.hasPercentWildcard || parsedSchema.hasOtherWildcard
            ? 'WILDCARD_GRANTS'
            : hasColumns
              ? 'COLUMN_GRANTS'
              : 'TABLE_GRANTS';
        const scopeDesc = approvedSet.has(parsedSchema.normalized)
          ? 'inside an empty Mode B database'
          : 'outside the 3-database Mode B allowlist';
        throw new MariaDbDisposableConfigError(
          `[MARIADB-025-ABORT] ${originPrefix}Category ${category}: unexpected ${hasColumns ? 'column-level' : 'table-level'} grant (${privs}) on '${schemaToken}.${tableToken}' (${scopeDesc}).`,
          3,
          'FAILED'
        );
      }

      // 6. Role assignment / default role statements (`GRANT role TO user` or `SET DEFAULT ROLE ...`)
      const roleNames = parseRoleNamesFromRoleGrantLine(cleanLine);
      if (roleNames) {
        for (const rName of roleNames) {
          discoveredRoles.add(rName);
        }
        continue;
      }

      const defaultRoleMatch = /^SET\s+DEFAULT\s+ROLE\s+(.+?)\s+FOR\s+/i.exec(cleanLine);
      if (defaultRoleMatch) {
        const defaultRoleVal = defaultRoleMatch[1].trim().replace(/^[`']|[`']$/g, '');
        if (!defaultRoleVal || defaultRoleVal.toUpperCase() === 'NONE') {
          continue;
        }
        discoveredRoles.add(defaultRoleVal);
        continue;
      }

      // 7. Ambiguous or uninspectable grant syntax -> FAIL CLOSED
      throw new MariaDbDisposableConfigError(
        `[MARIADB-025-BLOCKED] ${originPrefix}Category UNINSPECTABLE_GRANTS: unrecognized or ambiguous GRANT syntax cannot be safely verified as isolated (${cleanLine}).`,
        2,
        'BLOCKED'
      );
    }
  };

  await inspectGrantLines(baseGrantRows, null);
  if (effectiveGrantRows.length > 0) {
    await inspectGrantLines(effectiveGrantRows, null);
  }

  // Recursively inspect every discovered / enabled / applicable role
  const roleQueue = [...discoveredRoles];
  while (roleQueue.length > 0) {
    const roleName = roleQueue.shift()!;
    const roleKey = roleName.toLowerCase();
    if (visitedRoles.has(roleKey)) continue;
    visitedRoles.add(roleKey);
    inspectedRoles.push(roleName);

    if (!/^[a-zA-Z0-9_.\-@]+$/.test(roleName) || roleName.length > 80) {
      throw new MariaDbDisposableConfigError(
        `[MARIADB-025-BLOCKED] Category ROLE_GRANTS: role name '${roleName}' cannot be safely inspected.`,
        2,
        'BLOCKED'
      );
    }
    const safeRoleIdent = roleName.replace(/`/g, '');
    let roleRows: any[] = [];
    let inspectedRoleOk = false;

    for (const roleSql of [
      `SHOW GRANTS FOR CURRENT_USER() USING \`${safeRoleIdent}\``,
      `SHOW GRANTS FOR \`${safeRoleIdent}\``,
    ]) {
      try {
        const res = extractRows(await conn.query(roleSql));
        if (Array.isArray(res) && res.length > 0) {
          roleRows = res;
          inspectedRoleOk = true;
          break;
        }
      } catch {
        // Try next inspection syntax; fail closed below if neither proves scope
      }
    }

    if (!inspectedRoleOk || roleRows.length === 0) {
      throw new MariaDbDisposableConfigError(
        `[MARIADB-025-BLOCKED] Category ROLE_GRANTS: assigned or active role '${roleName}' cannot be inspected to prove database isolation (cPanel/MariaDB privilege restriction). Failing closed.`,
        2,
        'BLOCKED'
      );
    }

    await inspectGrantLines(roleRows, roleName);
    for (const r of discoveredRoles) {
      if (!visitedRoles.has(r.toLowerCase()) && !roleQueue.includes(r)) {
        roleQueue.push(r);
      }
    }
  }

  if (!matchedAllowlistDatabases.has(dbName.toLowerCase())) {
    throw new MariaDbDisposableConfigError(
      `[MARIADB-025-BLOCKED] Category DATABASE_GRANTS: no explicit schema-level grant found for target Mode B database '${dbName}'; cannot confirm effective privilege boundary.`,
      2,
      'BLOCKED'
    );
  }

  return {
    isolated: true,
    activeDatabase: activeDb,
    currentUser: currentUserLabel,
    approvedDatabases: approvedList,
    inspectedGrantLinesCount,
    inspectedRoles,
    categoriesChecked,
    matchedAllowlistDatabases: [...matchedAllowlistDatabases],
  };
}

export async function assertPreProvisionedDatabaseEmpty(
  conn: SqlQueryable,
  dbName: string,
  env: Record<string, string | undefined> = {},
  allowedDatabases?: Set<string> | MariaDbPreProvisionedDatabases
): Promise<{ inventory: DatabaseObjectInventory; isolation: ModeBIsolationReport }> {
  const isolation = await assertModeBDatabaseIsolation(conn, dbName, env, allowedDatabases);

  const inventory = await inspectDatabaseObjects(conn, dbName);
  if (inventory.totalObjects > 0) {
    const summaryParts: string[] = [];
    if (inventory.tables.length) summaryParts.push(`tables=${inventory.tables.slice(0, 6).join(',')}`);
    if (inventory.views.length) summaryParts.push(`views=${inventory.views.slice(0, 4).join(',')}`);
    if (inventory.triggers.length) summaryParts.push(`triggers=${inventory.triggers.slice(0, 4).join(',')}`);
    if (inventory.procedures.length) summaryParts.push(`procedures=${inventory.procedures.slice(0, 4).join(',')}`);
    if (inventory.functions.length) summaryParts.push(`functions=${inventory.functions.slice(0, 4).join(',')}`);
    if (inventory.events.length) summaryParts.push(`events=${inventory.events.slice(0, 4).join(',')}`);
    throw new MariaDbDisposableConfigError(
      `[MARIADB-025-BLOCKED] Pre-provisioned test database '${dbName}' is NOT empty before verification (${inventory.totalObjects} objects found: ${summaryParts.join('; ')}). Mode B refuses non-empty databases to protect existing data.`,
      2,
      'BLOCKED'
    );
  }

  return { inventory, isolation };
}

function diffUnexpectedObjects(
  actual: DatabaseObjectInventory,
  ownedSets: {
    tables: Set<string>;
    views: Set<string>;
    triggers: Set<string>;
    procedures: Set<string>;
    functions: Set<string>;
    events: Set<string>;
  }
): { unexpected: DatabaseObjectInventory; ownedPresent: DatabaseObjectInventory } {
  const unexpected = emptyInventory();
  const ownedPresent = emptyInventory();

  for (const t of actual.tables) {
    if (ownedSets.tables.has(t.toLowerCase())) ownedPresent.tables.push(t);
    else unexpected.tables.push(t);
  }
  for (const v of actual.views) {
    if (ownedSets.views.has(v.toLowerCase())) ownedPresent.views.push(v);
    else unexpected.views.push(v);
  }
  for (const tr of actual.triggers) {
    if (ownedSets.triggers.has(tr.toLowerCase())) ownedPresent.triggers.push(tr);
    else unexpected.triggers.push(tr);
  }
  for (const p of actual.procedures) {
    if (ownedSets.procedures.has(p.toLowerCase())) {
      ownedPresent.procedures.push(p);
      ownedPresent.routines.push(`PROCEDURE:${p}`);
    } else {
      unexpected.procedures.push(p);
      unexpected.routines.push(`PROCEDURE:${p}`);
    }
  }
  for (const f of actual.functions) {
    if (ownedSets.functions.has(f.toLowerCase())) {
      ownedPresent.functions.push(f);
      ownedPresent.routines.push(`FUNCTION:${f}`);
    } else {
      unexpected.functions.push(f);
      unexpected.routines.push(`FUNCTION:${f}`);
    }
  }
  for (const e of actual.events) {
    if (ownedSets.events.has(e.toLowerCase())) ownedPresent.events.push(e);
    else unexpected.events.push(e);
  }

  unexpected.totalObjects =
    unexpected.tables.length +
    unexpected.views.length +
    unexpected.triggers.length +
    unexpected.procedures.length +
    unexpected.functions.length +
    unexpected.events.length;
  ownedPresent.totalObjects =
    ownedPresent.tables.length +
    ownedPresent.views.length +
    ownedPresent.triggers.length +
    ownedPresent.procedures.length +
    ownedPresent.functions.length +
    ownedPresent.events.length;

  return { unexpected, ownedPresent };
}

function summarizeInventory(inv: DatabaseObjectInventory): string {
  const parts: string[] = [];
  if (inv.tables.length) parts.push(`tables=[${inv.tables.join(',')}]`);
  if (inv.views.length) parts.push(`views=[${inv.views.join(',')}]`);
  if (inv.triggers.length) parts.push(`triggers=[${inv.triggers.join(',')}]`);
  if (inv.procedures.length) parts.push(`procedures=[${inv.procedures.join(',')}]`);
  if (inv.functions.length) parts.push(`functions=[${inv.functions.join(',')}]`);
  if (inv.events.length) parts.push(`events=[${inv.events.join(',')}]`);
  return parts.join('; ');
}

export async function cleanupPreProvisionedDatabaseObjects(
  conn: SqlQueryable,
  dbName: string,
  allowedPreProvisionedDbs: Set<string>,
  ownershipInventory: ModeBObjectOwnershipInventory
): Promise<ModeBCleanupResult> {
  assertSafeIdentifier(dbName, 'database');
  const lower = dbName.toLowerCase();
  if (!allowedPreProvisionedDbs.has(lower) || FORBIDDEN_DB_NAMES.has(lower) || FORBIDDEN_DB_PATTERN.test(lower)) {
    throw new Error(`[MARIADB-025-ABORT] Refusing Mode B cleanup on unapproved database '${dbName}'.`);
  }

  const invBefore = await inspectDatabaseObjects(conn, dbName);
  const schemaRowsBefore = extractRows(
    await conn.query('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [dbName])
  );
  const existsBefore = schemaRowsBefore.some((r) => String(r.SCHEMA_NAME || '').toLowerCase() === lower);

  const hasValidMetadata =
    Boolean(ownershipInventory) &&
    typeof ownershipInventory === 'object' &&
    String(ownershipInventory.database || '').toLowerCase() === lower &&
    ownershipInventory.initialInventoryCaptured === true &&
    ownershipInventory.initialObjectCount === 0 &&
    ownershipInventory.ownershipComplete === true &&
    Array.isArray(ownershipInventory.tables) &&
    Array.isArray(ownershipInventory.views) &&
    Array.isArray(ownershipInventory.triggers) &&
    Array.isArray(ownershipInventory.procedures) &&
    Array.isArray(ownershipInventory.functions) &&
    Array.isArray(ownershipInventory.events);

  if (!hasValidMetadata) {
    const reasons = Array.isArray(ownershipInventory?.incompleteReasons)
      ? ownershipInventory.incompleteReasons.filter(Boolean)
      : [];
    const errorMsg =
      `[MARIADB-025-CLEANUP-BLOCKED] Missing or incomplete Mode B object ownership metadata for '${dbName}'; preserving all ${invBefore.totalObjects} objects untouched and failing cleanup verification.` +
      (reasons.length ? ` Reasons: ${reasons.join('; ')}` : '');
    return {
      database: dbName,
      cleanupPassed: false,
      ownershipVerified: false,
      ownershipComplete: false,
      droppedTables: [],
      droppedViews: [],
      droppedTriggers: [],
      droppedProcedures: [],
      droppedFunctions: [],
      droppedRoutines: [],
      droppedEvents: [],
      droppedObjectsCount: 0,
      remainingObjectsCount: invBefore.totalObjects,
      remainingOwnedObjects: emptyInventory(),
      unexpectedObjectsBeforeCleanup: invBefore,
      unexpectedObjectsRemaining: invBefore,
      unexpectedObjectsRemoved: emptyInventory(),
      sessionStateRestored: true,
      databaseStillExists: existsBefore,
      errors: [errorMsg],
    };
  }

  const ownedSets = {
    tables: new Set(ownershipInventory.tables.map((n) => n.toLowerCase())),
    views: new Set(ownershipInventory.views.map((n) => n.toLowerCase())),
    triggers: new Set(ownershipInventory.triggers.map((n) => n.toLowerCase())),
    procedures: new Set(ownershipInventory.procedures.map((n) => n.toLowerCase())),
    functions: new Set(ownershipInventory.functions.map((n) => n.toLowerCase())),
    events: new Set(ownershipInventory.events.map((n) => n.toLowerCase())),
  };

  const { unexpected: unexpectedBefore, ownedPresent: ownedToDrop } = diffUnexpectedObjects(invBefore, ownedSets);
  const droppedTables: string[] = [];
  const droppedViews: string[] = [];
  const droppedTriggers: string[] = [];
  const droppedProcedures: string[] = [];
  const droppedFunctions: string[] = [];
  const droppedRoutines: string[] = [];
  const droppedEvents: string[] = [];
  const errors: string[] = [];

  if (unexpectedBefore.totalObjects > 0) {
    errors.push(
      `Unexpected non-verifier-owned objects detected in '${dbName}' (${unexpectedBefore.totalObjects} preserved untouched): ${summarizeInventory(unexpectedBefore)}`
    );
  }

  let priorFkChecks: number | null = null;
  let changedFkChecks = false;
  let sessionStateRestored = true;

  if (ownedToDrop.totalObjects > 0) {
    const fkBeforeRows = extractRows(await conn.query('SELECT @@SESSION.FOREIGN_KEY_CHECKS AS fk_checks'));
    if (fkBeforeRows[0]?.fk_checks !== undefined && fkBeforeRows[0]?.fk_checks !== null) {
      priorFkChecks = Number(fkBeforeRows[0].fk_checks) === 0 ? 0 : 1;
    } else {
      priorFkChecks = 1;
    }

    try {
      if (priorFkChecks !== 0) {
        await conn.query('SET FOREIGN_KEY_CHECKS = 0');
        changedFkChecks = true;
      }

      for (const trig of ownedToDrop.triggers) {
        assertSafeIdentifier(trig, 'trigger');
        try {
          await conn.query(`DROP TRIGGER IF EXISTS \`${dbName}\`.\`${trig}\``);
          droppedTriggers.push(trig);
        } catch (err: any) {
          errors.push(`Failed dropping verifier trigger '${trig}': ${err?.message || err}`);
        }
      }
      for (const evt of ownedToDrop.events) {
        assertSafeIdentifier(evt, 'event');
        try {
          await conn.query(`DROP EVENT IF EXISTS \`${dbName}\`.\`${evt}\``);
          droppedEvents.push(evt);
        } catch (err: any) {
          errors.push(`Failed dropping verifier event '${evt}': ${err?.message || err}`);
        }
      }
      for (const proc of ownedToDrop.procedures) {
        assertSafeIdentifier(proc, 'procedure');
        try {
          await conn.query(`DROP PROCEDURE IF EXISTS \`${dbName}\`.\`${proc}\``);
          droppedProcedures.push(proc);
          droppedRoutines.push(`PROCEDURE:${proc}`);
        } catch (err: any) {
          errors.push(`Failed dropping verifier procedure '${proc}': ${err?.message || err}`);
        }
      }
      for (const fn of ownedToDrop.functions) {
        assertSafeIdentifier(fn, 'function');
        try {
          await conn.query(`DROP FUNCTION IF EXISTS \`${dbName}\`.\`${fn}\``);
          droppedFunctions.push(fn);
          droppedRoutines.push(`FUNCTION:${fn}`);
        } catch (err: any) {
          errors.push(`Failed dropping verifier function '${fn}': ${err?.message || err}`);
        }
      }
      for (const view of ownedToDrop.views) {
        assertSafeIdentifier(view, 'view');
        try {
          await conn.query(`DROP VIEW IF EXISTS \`${dbName}\`.\`${view}\``);
          droppedViews.push(view);
        } catch (err: any) {
          errors.push(`Failed dropping verifier view '${view}': ${err?.message || err}`);
        }
      }
      for (const tbl of ownedToDrop.tables) {
        assertSafeIdentifier(tbl, 'table');
        try {
          await conn.query(`DROP TABLE IF EXISTS \`${dbName}\`.\`${tbl}\``);
          droppedTables.push(tbl);
        } catch (err: any) {
          errors.push(`Failed dropping verifier table '${tbl}': ${err?.message || err}`);
        }
      }
    } finally {
      if (changedFkChecks) {
        try {
          await conn.query(`SET FOREIGN_KEY_CHECKS = ${priorFkChecks === 0 ? 0 : 1}`);
          const fkAfterRows = extractRows(await conn.query('SELECT @@SESSION.FOREIGN_KEY_CHECKS AS fk_checks'));
          if (
            fkAfterRows.length === 0 ||
            fkAfterRows[0]?.fk_checks === undefined ||
            fkAfterRows[0]?.fk_checks === null ||
            Number(fkAfterRows[0].fk_checks) !== priorFkChecks
          ) {
            sessionStateRestored = false;
            errors.push(
              `Session FOREIGN_KEY_CHECKS was not restored to ${priorFkChecks} (got ${fkAfterRows[0]?.fk_checks ?? 'EMPTY'}).`
            );
          }
        } catch (restoreErr: any) {
          sessionStateRestored = false;
          errors.push(`Failed restoring session FOREIGN_KEY_CHECKS=${priorFkChecks}: ${restoreErr?.message || restoreErr}`);
        }
      }
    }
  }

  const invAfter = await inspectDatabaseObjects(conn, dbName);
  const { unexpected: unexpectedRemaining, ownedPresent: remainingOwnedObjects } = diffUnexpectedObjects(
    invAfter,
    ownedSets
  );

  // Verify no unexpected object was removed
  const unexpectedRemoved = emptyInventory();
  const remSets = {
    tables: new Set(unexpectedRemaining.tables.map((n) => n.toLowerCase())),
    views: new Set(unexpectedRemaining.views.map((n) => n.toLowerCase())),
    triggers: new Set(unexpectedRemaining.triggers.map((n) => n.toLowerCase())),
    procedures: new Set(unexpectedRemaining.procedures.map((n) => n.toLowerCase())),
    functions: new Set(unexpectedRemaining.functions.map((n) => n.toLowerCase())),
    events: new Set(unexpectedRemaining.events.map((n) => n.toLowerCase())),
  };
  for (const t of unexpectedBefore.tables) if (!remSets.tables.has(t.toLowerCase())) unexpectedRemoved.tables.push(t);
  for (const v of unexpectedBefore.views) if (!remSets.views.has(v.toLowerCase())) unexpectedRemoved.views.push(v);
  for (const tr of unexpectedBefore.triggers) if (!remSets.triggers.has(tr.toLowerCase())) unexpectedRemoved.triggers.push(tr);
  for (const p of unexpectedBefore.procedures) {
    if (!remSets.procedures.has(p.toLowerCase())) {
      unexpectedRemoved.procedures.push(p);
      unexpectedRemoved.routines.push(`PROCEDURE:${p}`);
    }
  }
  for (const f of unexpectedBefore.functions) {
    if (!remSets.functions.has(f.toLowerCase())) {
      unexpectedRemoved.functions.push(f);
      unexpectedRemoved.routines.push(`FUNCTION:${f}`);
    }
  }
  for (const e of unexpectedBefore.events) if (!remSets.events.has(e.toLowerCase())) unexpectedRemoved.events.push(e);
  unexpectedRemoved.totalObjects =
    unexpectedRemoved.tables.length +
    unexpectedRemoved.views.length +
    unexpectedRemoved.triggers.length +
    unexpectedRemoved.procedures.length +
    unexpectedRemoved.functions.length +
    unexpectedRemoved.events.length;

  if (unexpectedRemoved.totalObjects > 0) {
    errors.push(`Unexpected object(s) missing after cleanup: ${summarizeInventory(unexpectedRemoved)}`);
  }
  if (remainingOwnedObjects.totalObjects > 0) {
    errors.push(`Verifier-owned object(s) remain after cleanup: ${summarizeInventory(remainingOwnedObjects)}`);
  }

  const schemaRows = extractRows(
    await conn.query(`SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?`, [dbName])
  );
  const databaseStillExists = schemaRows.some((r) => String(r.SCHEMA_NAME || '').toLowerCase() === lower);
  if (!databaseStillExists) {
    errors.push(`Pre-provisioned database '${dbName}' no longer exists in information_schema.SCHEMATA.`);
  }

  const droppedObjectsCount =
    droppedTables.length +
    droppedViews.length +
    droppedTriggers.length +
    droppedProcedures.length +
    droppedFunctions.length +
    droppedEvents.length;

  const cleanupPassed =
    databaseStillExists &&
    sessionStateRestored &&
    errors.length === 0 &&
    remainingOwnedObjects.totalObjects === 0 &&
    unexpectedBefore.totalObjects === 0 &&
    unexpectedRemoved.totalObjects === 0 &&
    invAfter.totalObjects === 0;

  return {
    database: dbName,
    cleanupPassed,
    ownershipVerified: true,
    ownershipComplete: true,
    droppedTables,
    droppedViews,
    droppedTriggers,
    droppedProcedures,
    droppedFunctions,
    droppedRoutines,
    droppedEvents,
    droppedObjectsCount,
    remainingObjectsCount: invAfter.totalObjects,
    remainingOwnedObjects,
    unexpectedObjectsBeforeCleanup: unexpectedBefore,
    unexpectedObjectsRemaining: unexpectedRemaining,
    unexpectedObjectsRemoved: unexpectedRemoved,
    sessionStateRestored,
    databaseStillExists,
    errors,
  };
}
