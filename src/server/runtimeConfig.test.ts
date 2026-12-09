import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearCachedRuntimeConfigForTests,
  getFailClosedSecurityFlags,
  getValidatedRuntimeConfig,
  initializeRuntimeConfig,
  isStagingOrProductionEnv,
  resolveAllowedHosts,
  resolveDatabaseDriverOrThrow,
  validateRuntimeConfig,
  validateViteEnvironment,
} from './runtimeConfig.ts';
import { MysqlDatabase } from './dbMysql.ts';
import { initSqliteDevDatabase } from './db.ts';

const VALID_PROD_ENV = {
  AURUM_ENV: 'production',
  NODE_ENV: 'production',
  DATABASE_DRIVER: 'mysql',
  MYSQL_HOST: '127.0.0.1',
  MYSQL_USER: 'aurum_prod_user',
  MYSQL_DATABASE: 'newsycpt_paid',
  MYSQL_PROD_DATABASE: 'newsycpt_paid',
};

const VALID_STAGING_ENV = {
  AURUM_ENV: 'staging',
  NODE_ENV: 'production',
  DATABASE_DRIVER: 'mysql',
  MYSQL_HOST: '127.0.0.1',
  MYSQL_USER: 'aurum_stage_user',
  MYSQL_DATABASE: 'newsycpt_paidstaged',
  AURUM_STAGING_DB_ALLOWLIST: 'newsycpt_paidstaged',
};

async function assertMysqlConnectFailsBeforePool(
  env: Record<string, string | undefined>,
  expectedPattern: RegExp
) {
  let poolFactoryCalls = 0;
  const db = new MysqlDatabase(undefined, {
    env,
    poolFactory: (() => {
      poolFactoryCalls++;
      throw new Error('poolFactory MUST NOT be invoked for invalid runtime config');
    }) as any,
  });

  await assert.rejects(() => db.connect(), expectedPattern);
  assert.equal(poolFactoryCalls, 0, 'Expected zero poolFactory/database calls on rejected config');
}

test('1. Valid combination: AURUM_ENV=production and NODE_ENV=production resolves mysql production config', () => {
  const cfg = validateRuntimeConfig(VALID_PROD_ENV);
  assert.equal(cfg.aurumEnv, 'production');
  assert.equal(cfg.nodeEnv, 'production');
  assert.equal(cfg.isProduction, true);
  assert.equal(cfg.isStaging, false);
  assert.equal(cfg.isProductionLike, true);
  assert.equal(cfg.databaseDriver, 'mysql');
  assert.equal(cfg.sqlitePermitted, false);
  assert.equal(cfg.mysql.database, 'newsycpt_paid');
  assert.equal(isStagingOrProductionEnv(VALID_PROD_ENV), true);
  assert.equal(resolveDatabaseDriverOrThrow(VALID_PROD_ENV), 'mysql');
});

test('2. Rejected combination: AURUM_ENV=production and NODE_ENV=development fails before database access', async () => {
  const env = { ...VALID_PROD_ENV, NODE_ENV: 'development' };
  assert.throws(() => validateRuntimeConfig(env), /Inconsistent environment combination/i);
  await assertMysqlConnectFailsBeforePool(env, /Inconsistent environment combination/i);
});

test('3. Valid combination: AURUM_ENV=staging and NODE_ENV=production resolves mysql staging config', () => {
  const cfg = validateRuntimeConfig(VALID_STAGING_ENV);
  assert.equal(cfg.aurumEnv, 'staging');
  assert.equal(cfg.nodeEnv, 'production');
  assert.equal(cfg.isProduction, false);
  assert.equal(cfg.isStaging, true);
  assert.equal(cfg.isProductionLike, true);
  assert.equal(cfg.databaseDriver, 'mysql');
  assert.equal(cfg.sqlitePermitted, false);
  assert.equal(cfg.mysql.database, 'newsycpt_paidstaged');
  assert.equal(isStagingOrProductionEnv(VALID_STAGING_ENV), true);
  assert.equal(resolveDatabaseDriverOrThrow(VALID_STAGING_ENV), 'mysql');
});

test('4. Rejected combination: AURUM_ENV=staging and NODE_ENV=development fails before database access', async () => {
  const env = { ...VALID_STAGING_ENV, NODE_ENV: 'development' };
  assert.throws(() => validateRuntimeConfig(env), /Inconsistent environment combination/i);
  await assertMysqlConnectFailsBeforePool(env, /Inconsistent environment combination/i);
});

test('5. Rejected combination: AURUM_ENV=development and NODE_ENV=production fails before database access', async () => {
  const env = {
    AURUM_ENV: 'development',
    NODE_ENV: 'production',
    DATABASE_DRIVER: 'sqlite',
  };
  assert.throws(() => validateRuntimeConfig(env), /Inconsistent environment combination/i);
  await assertMysqlConnectFailsBeforePool(env, /Inconsistent environment combination/i);
});

test('6. Valid combination: AURUM_ENV=development and NODE_ENV=development permits explicit sqlite or non-protected mysql only', async () => {
  const sqliteDev = validateRuntimeConfig({
    AURUM_ENV: 'development',
    NODE_ENV: 'development',
    DATABASE_DRIVER: 'sqlite',
  });
  assert.equal(sqliteDev.aurumEnv, 'development');
  assert.equal(sqliteDev.nodeEnv, 'development');
  assert.equal(sqliteDev.isDevelopment, true);
  assert.equal(sqliteDev.isProductionLike, false);
  assert.equal(sqliteDev.databaseDriver, 'sqlite');
  assert.equal(sqliteDev.sqlitePermitted, true);

  const mysqlDev = validateRuntimeConfig({
    AURUM_ENV: 'development',
    NODE_ENV: 'development',
    DATABASE_DRIVER: 'mysql',
    MYSQL_HOST: '127.0.0.1',
    MYSQL_USER: 'dev_user',
    MYSQL_DATABASE: 'aurum_local_dev',
  });
  assert.equal(mysqlDev.databaseDriver, 'mysql');
  assert.equal(mysqlDev.sqlitePermitted, false);

  // Development cannot bypass production or staging database protections
  await assertMysqlConnectFailsBeforePool(
    {
      AURUM_ENV: 'development',
      NODE_ENV: 'development',
      DATABASE_DRIVER: 'mysql',
      MYSQL_HOST: '127.0.0.1',
      MYSQL_USER: 'dev_user',
      MYSQL_DATABASE: 'newsycpt_paid',
    },
    /cannot connect to protected production\/staging database/i
  );
  await assertMysqlConnectFailsBeforePool(
    {
      AURUM_ENV: 'development',
      NODE_ENV: 'development',
      DATABASE_DRIVER: 'mysql',
      MYSQL_HOST: '127.0.0.1',
      MYSQL_USER: 'dev_user',
      MYSQL_DATABASE: 'newsycpt_paidstaged',
    },
    /cannot connect to protected production\/staging database/i
  );
});

test('7. Missing environment variables fail closed before database access', async () => {
  const cases = [
    { NODE_ENV: 'production', DATABASE_DRIVER: 'mysql' }, // missing AURUM_ENV
    { AURUM_ENV: 'production', DATABASE_DRIVER: 'mysql' }, // missing NODE_ENV
    { AURUM_ENV: 'development', NODE_ENV: 'development' }, // missing DATABASE_DRIVER (no silent sqlite default)
    {}, // all missing
  ];

  for (const env of cases) {
    assert.throws(() => validateRuntimeConfig(env), /Missing required/i);
    await assertMysqlConnectFailsBeforePool(env, /Missing required/i);
  }
});

test('8. Invalid environment values fail closed before database access', async () => {
  const cases = [
    { ...VALID_PROD_ENV, AURUM_ENV: 'prod' },
    { ...VALID_PROD_ENV, NODE_ENV: 'staging' },
    { AURUM_ENV: 'development', NODE_ENV: 'development', DATABASE_DRIVER: 'postgres' },
    { ...VALID_PROD_ENV, MYSQL_PORT: 'not-a-port' },
    { ...VALID_PROD_ENV, MYSQL_PORT: '70000' },
  ];

  for (const env of cases) {
    assert.throws(() => validateRuntimeConfig(env), /Invalid /i);
    await assertMysqlConnectFailsBeforePool(env, /Invalid /i);
  }
});

test('9. Missing or invalid production database configuration fails before database access', async () => {
  const missingHost = { ...VALID_PROD_ENV, MYSQL_HOST: '' };
  const missingUser = { ...VALID_PROD_ENV, MYSQL_USER: '' };
  const missingDb = { ...VALID_PROD_ENV, MYSQL_DATABASE: '' };
  const missingProdTarget = { ...VALID_PROD_ENV, MYSQL_PROD_DATABASE: '' };
  const mismatchedProdDb = { ...VALID_PROD_ENV, MYSQL_DATABASE: 'other_db' };
  const sqliteInProd = { ...VALID_PROD_ENV, DATABASE_DRIVER: 'sqlite' };

  for (const env of [missingHost, missingUser, missingDb, missingProdTarget]) {
    assert.throws(() => validateRuntimeConfig(env), /Missing required production database configuration/i);
    await assertMysqlConnectFailsBeforePool(env, /Missing required production database configuration/i);
  }

  assert.throws(() => validateRuntimeConfig(mismatchedProdDb), /does not match MYSQL_PROD_DATABASE/i);
  await assertMysqlConnectFailsBeforePool(mismatchedProdDb, /does not match MYSQL_PROD_DATABASE/i);

  assert.throws(() => validateRuntimeConfig(sqliteInProd), /sqlite is strictly prohibited/i);
  await assertMysqlConnectFailsBeforePool(sqliteInProd, /sqlite is strictly prohibited/i);
});

test('10. Missing or unmatched staging database allowlist fails before database access', async () => {
  const missingAllowlist = {
    ...VALID_STAGING_ENV,
    AURUM_STAGING_DB_ALLOWLIST: '',
  };
  const unapprovedTarget = {
    ...VALID_STAGING_ENV,
    MYSQL_DATABASE: 'aurum_other_db',
  };
  const sqliteInStaging = {
    ...VALID_STAGING_ENV,
    DATABASE_DRIVER: 'sqlite',
  };

  assert.throws(() => validateRuntimeConfig(missingAllowlist), /AURUM_STAGING_DB_ALLOWLIST/i);
  await assertMysqlConnectFailsBeforePool(missingAllowlist, /AURUM_STAGING_DB_ALLOWLIST/i);

  assert.throws(() => validateRuntimeConfig(unapprovedTarget), /unapproved staging database target/i);
  await assertMysqlConnectFailsBeforePool(unapprovedTarget, /unapproved staging database target/i);

  assert.throws(() => validateRuntimeConfig(sqliteInStaging), /sqlite is strictly prohibited/i);
  await assertMysqlConnectFailsBeforePool(sqliteInStaging, /sqlite is strictly prohibited/i);
});

test('11. Production database selected in staging fails before database access', async () => {
  const prodDbInStaging = {
    ...VALID_STAGING_ENV,
    MYSQL_DATABASE: 'newsycpt_paid',
  };
  const poisonedAllowlist = {
    ...VALID_STAGING_ENV,
    MYSQL_DATABASE: 'newsycpt_paid',
    AURUM_STAGING_DB_ALLOWLIST: 'newsycpt_paidstaged,newsycpt_paid',
  };
  const matchingProdEnvVar = {
    ...VALID_STAGING_ENV,
    MYSQL_DATABASE: 'custom_prod_db',
    MYSQL_PROD_DATABASE: 'custom_prod_db',
    AURUM_STAGING_DB_ALLOWLIST: 'newsycpt_paidstaged,custom_prod_db',
  };

  const juliusProdCfg = validateRuntimeConfig({
    AURUM_ENV: 'production',
    NODE_ENV: 'production',
    DATABASE_DRIVER: 'mysql',
    MYSQL_HOST: 'localhost',
    MYSQL_PORT: '3306',
    MYSQL_USER: 'newsycpt_julius',
    MYSQL_DATABASE: 'newsycpt_julius',
    MYSQL_PROD_DATABASE: 'newsycpt_julius',
  });
  assert.equal(juliusProdCfg.isProduction, true);
  assert.equal(juliusProdCfg.mysql.database, 'newsycpt_julius');

  const juliusDbInStaging = {
    ...VALID_STAGING_ENV,
    MYSQL_DATABASE: 'newsycpt_julius',
  };
  const juliusAllowlistInStaging = {
    ...VALID_STAGING_ENV,
    MYSQL_DATABASE: 'newsycpt_julius',
    AURUM_STAGING_DB_ALLOWLIST: 'newsycpt_paidstaged,newsycpt_julius',
  };

  for (const env of [
    prodDbInStaging,
    poisonedAllowlist,
    matchingProdEnvVar,
    juliusDbInStaging,
    juliusAllowlistInStaging,
  ]) {
    assert.throws(() => validateRuntimeConfig(env), /production database/i);
    await assertMysqlConnectFailsBeforePool(env, /production database/i);
  }
});

test('12. Staging database selected in production fails before database access', async () => {
  const stagingDbInProd = {
    ...VALID_PROD_ENV,
    MYSQL_DATABASE: 'newsycpt_paidstaged',
  };
  const misconfiguredProdTarget = {
    ...VALID_PROD_ENV,
    MYSQL_DATABASE: 'newsycpt_paidstaged',
    MYSQL_PROD_DATABASE: 'newsycpt_paidstaged',
  };
  const allowlistedStagingDbInProd = {
    ...VALID_PROD_ENV,
    MYSQL_DATABASE: 'sandbox_clone_a',
    MYSQL_PROD_DATABASE: 'sandbox_clone_a',
    AURUM_STAGING_DB_ALLOWLIST: 'sandbox_clone_a',
  };

  for (const env of [stagingDbInProd, misconfiguredProdTarget, allowlistedStagingDbInProd]) {
    assert.throws(() => validateRuntimeConfig(env), /Staging database target .* prohibited in production/i);
    await assertMysqlConnectFailsBeforePool(env, /Staging database target .* prohibited in production/i);
  }
});

test('SQLite initializer and MysqlDatabase refuse cross-driver execution without touching files or sockets', async () => {
  const prevEnv = { ...process.env };
  try {
    clearCachedRuntimeConfigForTests();
    Object.assign(process.env, {
      AURUM_ENV: 'production',
      NODE_ENV: 'production',
      DATABASE_DRIVER: 'mysql',
      MYSQL_HOST: '127.0.0.1',
      MYSQL_USER: 'aurum_prod_user',
      MYSQL_DATABASE: 'newsycpt_paid',
      MYSQL_PROD_DATABASE: 'newsycpt_paid',
    });
    await assert.rejects(() => initSqliteDevDatabase(':memory:'), /SQLite initialization is strictly forbidden/i);

    Object.assign(process.env, {
      AURUM_ENV: 'development',
      NODE_ENV: 'development',
      DATABASE_DRIVER: 'sqlite',
    });
    await assertMysqlConnectFailsBeforePool(
      {
        AURUM_ENV: 'development',
        NODE_ENV: 'development',
        DATABASE_DRIVER: 'sqlite',
      },
      /Refusing MySQL\/MariaDB connection/i
    );
  } finally {
    clearCachedRuntimeConfigForTests();
    for (const k of Object.keys(process.env)) {
      if (!(k in prevEnv)) delete process.env[k];
    }
    Object.assign(process.env, prevEnv);
  }
});

test('Shared runtime flags fail closed on inconsistent env and Vite validates mode policy', () => {
  const validProd = initializeRuntimeConfig(VALID_PROD_ENV);
  assert.equal(validProd.isProductionLike, true);

  const mismatchedFlags = getFailClosedSecurityFlags({
    AURUM_ENV: 'production',
    NODE_ENV: 'development',
  });
  assert.equal(mismatchedFlags.isValid, false);
  assert.equal(mismatchedFlags.isProductionLike, true);

  assert.throws(
    () =>
      validateViteEnvironment('serve', {
        AURUM_ENV: 'production',
        NODE_ENV: 'development',
        DATABASE_DRIVER: 'mysql',
      }),
    /Inconsistent environment combination/i
  );
  assert.throws(
    () =>
      validateViteEnvironment('build', {
        AURUM_ENV: 'bogus',
        NODE_ENV: 'production',
      }),
    /Invalid AURUM_ENV/i
  );
  assert.throws(
    () =>
      validateViteEnvironment('build', {
        AURUM_ENV: 'development',
        NODE_ENV: 'production',
      }),
    /Inconsistent environment combination/i
  );
  assert.doesNotThrow(() =>
    validateViteEnvironment('build', { AURUM_ENV: 'production', NODE_ENV: 'production' })
  );
  assert.doesNotThrow(() =>
    validateViteEnvironment('build', { AURUM_ENV: 'staging', NODE_ENV: 'production' })
  );
  assert.doesNotThrow(() => validateViteEnvironment('build', { NODE_ENV: 'production' }));
  clearCachedRuntimeConfigForTests();
});

test('Environment matrix: all 4 valid and 8 invalid (AURUM_ENV, NODE_ENV) combinations across runtimeConfig and Vite build/serve', () => {
  const aurumEnvs = ['production', 'staging', 'development', 'test'] as const;
  const nodeEnvs = ['production', 'development', 'test'] as const;
  const expectedValid = new Set([
    'production:production',
    'staging:production',
    'development:development',
    'test:test',
  ]);

  const buildBaseEnv = (aurumEnv: string, nodeEnv: string): Record<string, string> => {
    if (aurumEnv === 'production') {
      return { ...VALID_PROD_ENV, AURUM_ENV: aurumEnv, NODE_ENV: nodeEnv };
    }
    if (aurumEnv === 'staging') {
      return { ...VALID_STAGING_ENV, AURUM_ENV: aurumEnv, NODE_ENV: nodeEnv };
    }
    return {
      AURUM_ENV: aurumEnv,
      NODE_ENV: nodeEnv,
      DATABASE_DRIVER: 'sqlite',
    };
  };

  for (const aurumEnv of aurumEnvs) {
    for (const nodeEnv of nodeEnvs) {
      const pairKey = `${aurumEnv}:${nodeEnv}`;
      const env = buildBaseEnv(aurumEnv, nodeEnv);

      if (expectedValid.has(pairKey)) {
        const cfg = validateRuntimeConfig(env);
        assert.equal(cfg.aurumEnv, aurumEnv);
        assert.equal(cfg.nodeEnv, nodeEnv);
        assert.doesNotThrow(() => validateViteEnvironment('build', env));
        assert.doesNotThrow(() => validateViteEnvironment('serve', env));
      } else {
        assert.throws(
          () => validateRuntimeConfig(env),
          /Inconsistent environment combination/i,
          `Expected validateRuntimeConfig to reject ${pairKey}`
        );
        assert.throws(
          () => validateViteEnvironment('build', env),
          /Inconsistent environment combination/i,
          `Expected validateViteEnvironment('build') to reject ${pairKey}`
        );
        assert.throws(
          () => validateViteEnvironment('serve', env),
          /Inconsistent environment combination/i,
          `Expected validateViteEnvironment('serve') to reject ${pairKey}`
        );
      }
    }
  }

  for (const nodeEnv of nodeEnvs) {
    assert.doesNotThrow(() => validateViteEnvironment('build', { NODE_ENV: nodeEnv }));
  }
  assert.throws(() => validateViteEnvironment('build', {}), /Invalid or missing NODE_ENV/i);
  assert.throws(() => validateViteEnvironment('build', { NODE_ENV: 'staging' }), /Invalid or missing NODE_ENV/i);
});

test('Cache invalidation: mutating MYSQL_PASSWORD or other runtime inputs never returns stale configuration', () => {
  clearCachedRuntimeConfigForTests();
  try {
    const mutableEnv: Record<string, string | undefined> = {
      ...VALID_PROD_ENV,
      MYSQL_PASSWORD: 'initial-prod-secret-v1',
      MYSQL_POOL_SIZE: '10',
      MYSQL_CONNECT_TIMEOUT_MS: '8000',
    };

    const initialCfg = initializeRuntimeConfig(mutableEnv);
    assert.equal(initialCfg.mysql.password, 'initial-prod-secret-v1');
    assert.equal(getValidatedRuntimeConfig(mutableEnv).mysql.password, 'initial-prod-secret-v1');

    // Mutate only MYSQL_PASSWORD in place -> must invalidate cache and return updated password
    mutableEnv.MYSQL_PASSWORD = 'rotated-prod-secret-v2';
    const rotatedCfg = getValidatedRuntimeConfig(mutableEnv);
    assert.equal(rotatedCfg.mysql.password, 'rotated-prod-secret-v2');
    assert.notEqual(rotatedCfg, initialCfg);

    // Clear MYSQL_PASSWORD -> must invalidate cache and reflect empty password
    delete mutableEnv.MYSQL_PASSWORD;
    const clearedCfg = getValidatedRuntimeConfig(mutableEnv);
    assert.equal(clearedCfg.mysql.password, '');

    // Mutate other fields -> must also invalidate cache and re-validate fail-closed rules
    mutableEnv.MYSQL_PASSWORD = 'rotated-prod-secret-v2';
    mutableEnv.MYSQL_POOL_SIZE = '24';
    assert.equal(getValidatedRuntimeConfig(mutableEnv).mysql.poolSize, 24);

    mutableEnv.MYSQL_DATABASE = 'newsycpt_paidstaged';
    assert.throws(
      () => getValidatedRuntimeConfig(mutableEnv),
      /Staging database target .* prohibited in production/i
    );
  } finally {
    clearCachedRuntimeConfigForTests();
  }
});

test('resolveAllowedHosts preserves safe defaults, parses APP_URL & ALLOWED_HOSTS, and excludes wildcards', () => {
  const hosts = resolveAllowedHosts({
    APP_URL: 'https://preview.example.com:8443/path',
    ALLOWED_HOSTS: '*, admin.local , .aurum.internal, bad host',
  });
  assert.ok(hosts.includes('localhost'));
  assert.ok(hosts.includes('127.0.0.1'));
  assert.ok(hosts.includes('::1'));
  assert.ok(hosts.includes('.run.app'));
  assert.ok(hosts.includes('preview.example.com'));
  assert.ok(hosts.includes('admin.local'));
  assert.ok(hosts.includes('.aurum.internal'));
  assert.ok(!hosts.includes('*'));
  assert.ok(!hosts.includes('bad host'));
});

test('csrfCookieProtection blocks cross-site/origin-mismatch cookie mutations and allows same-origin or Bearer requests', async () => {
  const { csrfCookieProtection } = await import('./routes.ts');

  const runGuard = (reqInit: {
    method: string;
    cookies?: Record<string, string>;
    headers?: Record<string, string>;
  }) => {
    let statusCode = 200;
    let body: any = null;
    let nextCalled = false;
    const headersLower: Record<string, string> = {};
    for (const [k, v] of Object.entries(reqInit.headers || {})) {
      headersLower[k.toLowerCase()] = v;
    }
    const req: any = {
      method: reqInit.method,
      cookies: reqInit.cookies || {},
      headers: headersLower,
      get(name: string) {
        return headersLower[name.toLowerCase()];
      },
    };
    const res: any = {
      status(code: number) {
        statusCode = code;
        return res;
      },
      json(payload: any) {
        body = payload;
        return res;
      },
    };
    csrfCookieProtection(req, res, () => {
      nextCalled = true;
    });
    return { statusCode, body, nextCalled };
  };

  // Cross-origin cookie-only POST must be blocked
  const crossOrigin = runGuard({
    method: 'POST',
    cookies: { aurum_session: 'sess_abc' },
    headers: { host: 'paid.newsplus.ink', origin: 'https://evil.example' },
  });
  assert.equal(crossOrigin.nextCalled, false);
  assert.equal(crossOrigin.statusCode, 403);

  // Sec-Fetch-Site: cross-site cookie-only POST must be blocked
  const secFetchCross = runGuard({
    method: 'DELETE',
    cookies: { aurum_session: 'sess_abc' },
    headers: { host: 'paid.newsplus.ink', 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(secFetchCross.nextCalled, false);
  assert.equal(secFetchCross.statusCode, 403);

  // Same-origin cookie-only POST behind proxy X-Forwarded-Host must succeed
  const sameOrigin = runGuard({
    method: 'POST',
    cookies: { aurum_session: 'sess_abc' },
    headers: { 'x-forwarded-host': 'paid.newsplus.ink', origin: 'https://paid.newsplus.ink' },
  });
  assert.equal(sameOrigin.nextCalled, true);

  // Explicit Bearer token API requests bypass cookie-only CSRF check
  const bearerReq = runGuard({
    method: 'POST',
    cookies: { aurum_session: 'sess_abc' },
    headers: { authorization: 'Bearer sess_abc', host: 'paid.newsplus.ink', origin: 'https://other.example' },
  });
  assert.equal(bearerReq.nextCalled, true);
});
