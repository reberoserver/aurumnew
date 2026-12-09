const DEFAULT_DEV_ALLOWED_HOSTS = ['localhost', '127.0.0.1', '::1', '.run.app'];
const VALID_AURUM_ENVS = new Set(['production', 'staging', 'development', 'test']);
const VALID_NODE_ENVS = new Set(['production', 'development', 'test']);
const VALID_DATABASE_DRIVERS = new Set(['mysql', 'sqlite']);

const ALLOWED_ENV_PAIRS = {
  production: 'production',
  staging: 'production',
  development: 'development',
  test: 'test',
};

export const KNOWN_PRODUCTION_DATABASES = new Set([
  'aurum_production',
  'aurum_prod',
  'production',
  'aurum_live',
  'aurum',
  'newsycpt_paid',
  'newsycpt_julius',
]);

export const KNOWN_STAGING_DATABASES = new Set([
  'newsycpt_paidstaged',
  'aurum_staging',
  'aurum_staged',
  'staging',
  'aurum_stage',
]);

function normalizeToken(value) {
  return String(value ?? '').trim().toLowerCase();
}

export function parseDatabaseAllowlist(raw) {
  const seen = new Set();
  for (const part of String(raw ?? '').split(/[;,]/)) {
    const normalized = part.trim().toLowerCase();
    if (normalized) {
      seen.add(normalized);
    }
  }
  return Array.from(seen);
}

export function isKnownProductionDatabaseName(databaseName) {
  const normalized = normalizeToken(databaseName);
  return Boolean(normalized && KNOWN_PRODUCTION_DATABASES.has(normalized));
}

export function isKnownStagingDatabaseName(databaseName) {
  const normalized = normalizeToken(databaseName);
  if (!normalized) return false;
  return (
    KNOWN_STAGING_DATABASES.has(normalized) ||
    /(^|_)(staged|staging|stage)(_|$)/i.test(normalized)
  );
}

function parsePositiveInt(raw, fallback, varName, max) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return fallback;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`[AURUM-ENV-FATAL] Invalid ${varName} '${trimmed}'. Expected a positive integer.`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || (max !== undefined && parsed > max)) {
    throw new Error(
      `[AURUM-ENV-FATAL] Invalid ${varName} '${trimmed}'. Expected integer between 1 and ${max ?? 'MAX_SAFE_INTEGER'}.`
    );
  }
  return parsed;
}

/**
 * Validates AURUM_ENV and NODE_ENV presence, allowed values, and strict pair consistency.
 */
export function validateRuntimeEnvironmentMatrix(env) {
  const rawAurumEnv = normalizeToken(env.AURUM_ENV);
  const rawNodeEnv = normalizeToken(env.NODE_ENV);

  if (!rawAurumEnv) {
    throw new Error(
      '[AURUM-ENV-FATAL] Missing required AURUM_ENV. Expected one of: production, staging, development, test.'
    );
  }
  if (!VALID_AURUM_ENVS.has(rawAurumEnv)) {
    throw new Error(
      `[AURUM-ENV-FATAL] Invalid AURUM_ENV '${rawAurumEnv}'. Expected one of: production, staging, development, test.`
    );
  }

  if (!rawNodeEnv) {
    throw new Error(
      '[AURUM-ENV-FATAL] Missing required NODE_ENV. Expected one of: production, development, test.'
    );
  }
  if (!VALID_NODE_ENVS.has(rawNodeEnv)) {
    throw new Error(
      `[AURUM-ENV-FATAL] Invalid NODE_ENV '${rawNodeEnv}'. Expected one of: production, development, test.`
    );
  }

  const aurumEnv = rawAurumEnv;
  const nodeEnv = rawNodeEnv;
  const expectedNodeEnv = ALLOWED_ENV_PAIRS[aurumEnv];

  if (nodeEnv !== expectedNodeEnv) {
    throw new Error(
      `[AURUM-ENV-FATAL] Inconsistent environment combination: AURUM_ENV=${aurumEnv} requires NODE_ENV=${expectedNodeEnv}, got NODE_ENV=${nodeEnv}.`
    );
  }

  return { aurumEnv, nodeEnv };
}

/**
 * Authoritative fail-closed runtime configuration & database target validator.
 * Rejects missing, invalid, ambiguous, or unsafe configurations before any DB connection,
 * migration, background worker, or HTTP service starts.
 */
export function validateRuntimeConfig(env = process.env) {
  const { aurumEnv, nodeEnv } = validateRuntimeEnvironmentMatrix(env);

  const rawDriver = normalizeToken(env.DATABASE_DRIVER);
  if (!rawDriver) {
    throw new Error(
      `[AURUM-ENV-FATAL] Missing required DATABASE_DRIVER for AURUM_ENV=${aurumEnv}. Expected 'mysql'${
        aurumEnv === 'development' || aurumEnv === 'test' ? " or 'sqlite'" : ''
      }.`
    );
  }
  if (!VALID_DATABASE_DRIVERS.has(rawDriver)) {
    throw new Error(
      `[AURUM-ENV-FATAL] Invalid DATABASE_DRIVER '${rawDriver}'. Expected 'mysql' or 'sqlite'.`
    );
  }
  const databaseDriver = rawDriver;

  const isProduction = aurumEnv === 'production';
  const isStaging = aurumEnv === 'staging';
  const isProductionLike = isProduction || isStaging;
  const isDevelopment = aurumEnv === 'development';
  const isTest = aurumEnv === 'test';

  const host = String(env.MYSQL_HOST ?? '').trim();
  const port = parsePositiveInt(env.MYSQL_PORT, 3306, 'MYSQL_PORT', 65535);
  const user = String(env.MYSQL_USER ?? '').trim();
  const password = String(env.MYSQL_PASSWORD ?? '');
  const database = normalizeToken(env.MYSQL_DATABASE);
  const prodDatabase = normalizeToken(env.MYSQL_PROD_DATABASE);
  const stagingAllowlist = parseDatabaseAllowlist(env.AURUM_STAGING_DB_ALLOWLIST);
  const poolSize = parsePositiveInt(env.MYSQL_POOL_SIZE, 10, 'MYSQL_POOL_SIZE', 500);
  const connectTimeoutMs = parsePositiveInt(
    env.MYSQL_CONNECT_TIMEOUT_MS,
    8000,
    'MYSQL_CONNECT_TIMEOUT_MS',
    120000
  );

  if (isProductionLike && databaseDriver === 'sqlite') {
    throw new Error(
      `[AURUM-ENV-FATAL] DATABASE_DRIVER=sqlite is strictly prohibited in ${aurumEnv} mode.`
    );
  }

  if (isProduction) {
    const missing = [];
    if (!host) missing.push('MYSQL_HOST');
    if (!user) missing.push('MYSQL_USER');
    if (!database) missing.push('MYSQL_DATABASE');
    if (!prodDatabase) missing.push('MYSQL_PROD_DATABASE');
    if (missing.length > 0) {
      throw new Error(
        `[AURUM-DB-GUARD] Missing required production database configuration: ${missing.join(', ')}. SQLite fallback is prohibited.`
      );
    }

    if (
      isKnownStagingDatabaseName(database) ||
      stagingAllowlist.includes(database) ||
      isKnownStagingDatabaseName(prodDatabase) ||
      stagingAllowlist.includes(prodDatabase)
    ) {
      throw new Error(
        `[AURUM-DB-GUARD] Staging database target '${database || prodDatabase}' is strictly prohibited in production mode.`
      );
    }

    if (database !== prodDatabase) {
      throw new Error(
        `[AURUM-DB-GUARD] Production MYSQL_DATABASE '${database}' does not match MYSQL_PROD_DATABASE '${prodDatabase}'.`
      );
    }
  } else if (isStaging) {
    const missing = [];
    if (!host) missing.push('MYSQL_HOST');
    if (!user) missing.push('MYSQL_USER');
    if (!database) missing.push('MYSQL_DATABASE');
    if (stagingAllowlist.length === 0) missing.push('AURUM_STAGING_DB_ALLOWLIST');
    if (missing.length > 0) {
      throw new Error(
        `[AURUM-DB-GUARD] Missing required staging database configuration: ${missing.join(', ')}. SQLite fallback is prohibited.`
      );
    }

    const allowlistContainsProd = stagingAllowlist.some(
      (entry) => isKnownProductionDatabaseName(entry) || (prodDatabase !== '' && entry === prodDatabase)
    );
    if (allowlistContainsProd) {
      throw new Error(
        '[AURUM-DB-GUARD] Production database name must not appear in AURUM_STAGING_DB_ALLOWLIST.'
      );
    }

    if (isKnownProductionDatabaseName(database) || (prodDatabase !== '' && database === prodDatabase)) {
      throw new Error(
        `[AURUM-DB-GUARD] Refusing to connect staging to production database '${database}'.`
      );
    }

    if (!stagingAllowlist.includes(database)) {
      throw new Error(
        `[AURUM-DB-GUARD] Refusing unapproved staging database target '${database}'. Must be listed in AURUM_STAGING_DB_ALLOWLIST.`
      );
    }
  } else {
    if (databaseDriver === 'mysql') {
      const missing = [];
      if (!host) missing.push('MYSQL_HOST');
      if (!user) missing.push('MYSQL_USER');
      if (!database) missing.push('MYSQL_DATABASE');
      if (missing.length > 0) {
        throw new Error(
          `[AURUM-DB-GUARD] DATABASE_DRIVER=mysql in ${aurumEnv} mode requires: ${missing.join(', ')}.`
        );
      }

      if (
        isKnownProductionDatabaseName(database) ||
        isKnownStagingDatabaseName(database) ||
        (prodDatabase !== '' && database === prodDatabase) ||
        stagingAllowlist.includes(database)
      ) {
        throw new Error(
          `[AURUM-DB-GUARD] ${aurumEnv} mode cannot connect to protected production/staging database '${database}'.`
        );
      }
    }
  }

  const sqlitePermitted = (isDevelopment || isTest) && databaseDriver === 'sqlite';

  return Object.freeze({
    aurumEnv,
    nodeEnv,
    isProduction,
    isStaging,
    isProductionLike,
    isDevelopment,
    isTest,
    databaseDriver,
    sqlitePermitted,
    mysql: Object.freeze({
      host,
      port,
      user,
      password,
      database,
      prodDatabase,
      stagingAllowlist: Object.freeze([...stagingAllowlist]),
      poolSize,
      connectTimeoutMs,
    }),
  });
}

let cachedRuntimeDecision = null;

function computeEnvFingerprint(env) {
  return JSON.stringify([
    env.AURUM_ENV ?? '',
    env.NODE_ENV ?? '',
    env.DATABASE_DRIVER ?? '',
    env.MYSQL_HOST ?? '',
    env.MYSQL_PORT ?? '',
    env.MYSQL_USER ?? '',
    env.MYSQL_PASSWORD ?? '',
    env.MYSQL_DATABASE ?? '',
    env.MYSQL_PROD_DATABASE ?? '',
    env.AURUM_STAGING_DB_ALLOWLIST ?? '',
    env.MYSQL_POOL_SIZE ?? '',
    env.MYSQL_CONNECT_TIMEOUT_MS ?? '',
  ]);
}

export function initializeRuntimeConfig(env = process.env) {
  const config = validateRuntimeConfig(env);
  cachedRuntimeDecision = {
    fingerprint: computeEnvFingerprint(env),
    config,
  };
  return config;
}

export function getValidatedRuntimeConfig(env = process.env) {
  const fp = computeEnvFingerprint(env);
  if (cachedRuntimeDecision && cachedRuntimeDecision.fingerprint === fp) {
    return cachedRuntimeDecision.config;
  }
  return validateRuntimeConfig(env);
}

export function clearCachedRuntimeConfigForTests() {
  cachedRuntimeDecision = null;
}

export function getFailClosedSecurityFlags(env = process.env) {
  try {
    const cfg = getValidatedRuntimeConfig(env);
    return {
      isProduction: cfg.isProduction,
      isStaging: cfg.isStaging,
      isProductionLike: cfg.isProductionLike,
      aurumEnv: cfg.aurumEnv,
      nodeEnv: cfg.nodeEnv,
      isValid: true,
    };
  } catch {
    const rawAurum = normalizeToken(env.AURUM_ENV);
    return {
      isProduction: rawAurum === 'production',
      isStaging: rawAurum === 'staging',
      isProductionLike: true,
      aurumEnv: 'invalid',
      nodeEnv: 'invalid',
      isValid: false,
    };
  }
}

export function resolveDatabaseDriverOrThrow(env = process.env) {
  return getValidatedRuntimeConfig(env).databaseDriver;
}

export function isStagingOrProductionEnv(env = process.env) {
  return getValidatedRuntimeConfig(env).isProductionLike;
}

export function validateViteEnvironment(command, env = process.env) {
  if (command === 'serve') {
    validateRuntimeConfig(env);
    return;
  }

  const rawNodeEnv = normalizeToken(env.NODE_ENV);
  if (!rawNodeEnv || !VALID_NODE_ENVS.has(rawNodeEnv)) {
    throw new Error(
      `[AURUM-ENV-FATAL] Invalid or missing NODE_ENV '${rawNodeEnv || ''}' during Vite build.`
    );
  }
  const rawAurumEnv = normalizeToken(env.AURUM_ENV);
  if (rawAurumEnv) {
    if (!VALID_AURUM_ENVS.has(rawAurumEnv)) {
      throw new Error(
        `[AURUM-ENV-FATAL] Invalid AURUM_ENV '${rawAurumEnv}' during Vite build.`
      );
    }
    validateRuntimeEnvironmentMatrix(env);
  }
}

export function resolveAllowedHosts(env) {
  const hosts = new Set(DEFAULT_DEV_ALLOWED_HOSTS);

  const addHostToken = (raw) => {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed || trimmed === '*' || /[\s/\\?#]/.test(trimmed)) {
      return;
    }
    hosts.add(trimmed);
  };

  const appUrl = String(env.APP_URL || '').trim();
  if (appUrl) {
    try {
      const parsed = new URL(appUrl);
      if (parsed.hostname) {
        addHostToken(parsed.hostname);
      }
    } catch {
      const bare = appUrl.replace(/^https?:\/\//i, '').split('/')[0].split(':')[0];
      addHostToken(bare);
    }
  }

  const extraHosts = String(env.ALLOWED_HOSTS || '').trim();
  if (extraHosts) {
    for (const token of extraHosts.split(',')) {
      addHostToken(token);
    }
  }

  return Array.from(hosts);
}
